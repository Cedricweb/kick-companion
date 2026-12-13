// Collects log entries from content scripts and the options page.
// Handled one at a time so several Kick tabs can't overwrite each other.
const MAX_LOG = 200;
let queue = Promise.resolve();

// Advanced diagnostics (off by default): the stored log (kvxLog) is only written
// when diagnostics.advanced is on.
let diagOn = false;
function refreshDiagFlag() {
  return getSettings().then((s) => { diagOn = !!(s.diagnostics && s.diagnostics.advanced); }).catch(() => {});
}
const diagReady = refreshDiagFlag();
browser.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.settings) refreshDiagFlag(); });

async function addEntry(entry) {
  await diagReady;
  if (!diagOn) return;
  const { kvxLog = [] } = await browser.storage.local.get('kvxLog');
  const key = entry.level + '|' + entry.msg;
  const existing = kvxLog.find((e) => e.level + '|' + e.msg === key);
  if (existing && entry.level !== 'note') {
    existing.count = (existing.count || 1) + 1;
    existing.t = entry.t;
    existing.data = entry.data;
  } else {
    kvxLog.push(entry);
  }
  await browser.storage.local.set({ kvxLog: kvxLog.slice(-MAX_LOG) });
}


/* ---------- channel status (uptime for the stats overlay) ---------- */

const CACHE_MS = 30000;
const channelCache = new Map();
function parseStart(v) {
  if (!v) return null;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(' ', 'T') + 'Z';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

async function fetchChannel(slug) {
  const key = slug.toLowerCase();
  const hit = channelCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const res = await fetch('https://kick.com/api/v2/channels/' + encodeURIComponent(key), {
    credentials: 'include',
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  const ls = j && j.livestream;
  const data = {
    slug: key,
    name: (j && j.user && j.user.username) || slug,
    live: !!ls,
    viewers: ls ? ls.viewer_count : null,
    title: ls ? ls.session_title : null,
    category: ls && ls.categories && ls.categories[0] ? ls.categories[0].name : null,
    startedAt: ls ? parseStart(ls.created_at || ls.start_time) : null,
    followers: Number.isFinite(Number(j && (j.followers_count != null ? j.followers_count : j.followersCount))) ? Number(j.followers_count != null ? j.followers_count : j.followersCount) : null,
    avatar: (j && j.user && (j.user.profile_pic || j.user.profilePic)) || null,
    userId: (j && j.user && j.user.id) || (j && j.user_id) || null,
    channelId: (j && j.id) || null,
    chatroomId: (j && j.chatroom && j.chatroom.id) || null,
    verified: !!(j && j.verified),
    language: ls && ls.language ? String(ls.language) : null,
    mature: !!(ls && ls.is_mature),
    thumbnail: (() => {
      const th = ls && ls.thumbnail;
      if (!th) return null;
      const u = typeof th === 'string' ? th : (th.url || th.src || String(th.srcset || '').split(' ')[0]);
      return /^https:\/\//.test(u || '') ? u : null;
    })()
  };
  channelCache.set(key, { at: Date.now(), data });
  return data;
}

async function getSettings() {
  const { settings } = await browser.storage.local.get('settings');
  return kvxMerge(KVX_DEFAULTS, settings);
}

let failedOnce = false;
const okLogged = new Set();

/* ---------- Combined chat: read-only Twitch chat for Kick tabs (1.12.9) ----------
   One connection per Kick tab. Everything is reported to the tab (status, stage, readable errors); nothing is swallowed.
   Stages: lookup -> badges + 7TV -> IRC. A failure in one stage never prevents the next one from running. */
const mergedTwitch = new Map(); // tabId -> conn
const TWITCH_GQL_CLIENT = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const twitchMergedCache = new Map();
const MAX_SET = 400;

function ircUnescape(value) {
  return String(value || '').replace(/\\:/g, ';').replace(/\\s/g, ' ').replace(/\\\\/g, '\\').replace(/\\r/g, '\r').replace(/\\n/g, '\n');
}
function ircParse(line) {
  const out = { tags: {}, prefix: '', command: '', params: [] };
  let rest = line;
  if (rest.startsWith('@')) {
    const i = rest.indexOf(' '); if (i < 0) return out;
    rest.slice(1, i).split(';').forEach(x => { const j = x.indexOf('='); out.tags[j < 0 ? x : x.slice(0, j)] = j < 0 ? '' : ircUnescape(x.slice(j + 1)); });
    rest = rest.slice(i + 1);
  }
  if (rest.startsWith(':')) { const i = rest.indexOf(' '); if (i < 0) return out; out.prefix = rest.slice(1, i); rest = rest.slice(i + 1); }
  const i = rest.indexOf(' :'); const head = i < 0 ? rest : rest.slice(0, i);
  out.params = head.split(' ').slice(1); if (i >= 0) out.params.push(rest.slice(i + 2));
  out.command = head.split(' ')[0] || ''; return out;
}
function mergedSend(tabId, msg) { try { browser.tabs.sendMessage(tabId, msg).catch(() => {}); } catch (_) { /* tab gone */ } }
async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  catch (e) { throw new Error(e && e.name === 'AbortError' ? 'timed out after ' + Math.round(timeoutMs / 1000) + ' s' : (e && e.message) || String(e)); }
  finally { clearTimeout(timer); }
}
async function twitchGql(query, variables) {
  const res = await fetchWithTimeout('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': TWITCH_GQL_CLIENT, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  if (!res.ok) throw new Error('Twitch GQL HTTP ' + res.status);
  const json = await res.json();
  if (json && json.errors && json.errors.length && !json.data) throw new Error('Twitch GQL: ' + (json.errors[0].message || 'error'));
  return json && json.data;
}
// Live viewers on both sides. twitch is null when that channel is not live there.
async function combinedViewers(slug, override) {
  const user = await twitchResolveChannel(override || slug, !!override);
  const [data, kick] = await Promise.all([
    twitchGql('query($l:String!){user(login:$l){stream{viewersCount}}}', { l: user.login }),
    fetchChannel(slug).catch(() => null)
  ]);
  const stream = data && data.user && data.user.stream;
  return { twitch: stream ? Number(stream.viewersCount) : null, kick: kick ? kick.viewers : null };
}
// Kick writes an underscore of a Twitch name as a hyphen.
function twitchLoginCandidates(slug) {
  const s = String(slug || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!s) return [];
  const u = s.replace(/-/g, '_');
  return u === s ? [s] : [u, s];
}
async function twitchResolveChannel(slug, exact) {
  // exact = a Twitch name typed by the user (kept as typed); otherwise the Kick name, where a hyphen may stand for an underscore
  const cands = exact ? [String(slug || '').toLowerCase().replace(/[^a-z0-9_]/g, '')].filter(Boolean) : twitchLoginCandidates(slug);
  if (!cands.length) throw new Error('the Kick channel name cannot be a Twitch login');
  let lastErr = null;
  for (const login of cands) {
    const cached = twitchMergedCache.get(login);
    if (cached && cached.until > Date.now()) return cached.user;
    try {
      const data = await twitchGql('query($l:String!){user(login:$l){id login}}', { l: login });
      const user = data && data.user;
      if (user && user.id) { twitchMergedCache.set(login, { user, until: Date.now() + 30 * 60000 }); return user; }
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  throw new Error('no Twitch channel named ' + cands.join(' or '));
}

/* Badges. badges.twitch.tv no longer resolves, so Twitch's own GQL is the source (global + channel in one request).
   The global list is large and rarely changes: cached for 12 h and reused for every channel. Shape: { set: { versions: { ver: { image_url_2x, title } } } }. */
const globalBadgeCache = { at: 0, sets: null };
function gqlBadgesToSets(list) {
  const sets = {};
  (list || []).forEach(b => {
    if (!b || !b.setID || b.version === undefined || b.version === null) return;
    const s = sets[b.setID] || (sets[b.setID] = { versions: {} });
    s.versions[b.version] = { image_url_2x: b.imageURL, title: b.title || b.setID };
  });
  return sets;
}
async function twitchBadgeSets(login, channelId) {
  const result = { global: {}, channel: {}, errors: [] };
  const haveGlobal = globalBadgeCache.sets && Date.now() - globalBadgeCache.at < 12 * 3600000;
  const run = async (size) => {
    const fields = 'setID version title imageURL(size:' + size + ')';
    const q = haveGlobal ? 'query($l:String!){user(login:$l){broadcastBadges{' + fields + '}}}' : 'query($l:String!){badges{' + fields + '}user(login:$l){broadcastBadges{' + fields + '}}}';
    return twitchGql(q, { l: login });
  };
  let data = null;
  try { data = await run('DOUBLE'); }
  catch (e1) { try { data = await run('NORMAL'); result.errors.push('badges: 2x images unavailable (' + e1.message + '), using 1x'); } catch (e2) { result.errors.push('badges: ' + e2.message); } }
  if (data) {
    if (Array.isArray(data.badges)) { globalBadgeCache.sets = gqlBadgesToSets(data.badges); globalBadgeCache.at = Date.now(); }
    if (data.user && Array.isArray(data.user.broadcastBadges)) result.channel = gqlBadgesToSets(data.user.broadcastBadges);
    else if (channelId) result.errors.push('channel badges: Twitch returned none for ' + login + ' (global badges still work)');
  }
  result.global = globalBadgeCache.sets || {};
  if (!Object.keys(result.global).length) result.errors.push('global badges: none loaded - role badges will show as text labels');
  return result;
}
function twitchBadgeImage(set, version) {
  const item = set && set.versions && set.versions[version]; if (!item) return null;
  return item.image_url_2x || item.image_url_1x || item.image_url_4x || null;
}
function parseBadgeTags(raw, sets) {
  const tags = String(raw || '').split(',').filter(Boolean).map(part => { const i = part.lastIndexOf('/'); return { name: i < 0 ? part : part.slice(0, i), version: i < 0 ? '' : part.slice(i + 1), raw: part }; });
  const matched = [], unmatched = [];
  tags.forEach(tag => {
    // channel set first (custom sub/bits badges), then global; exact set name + exact version
    const candidates = [sets.channel[tag.name], sets.global[tag.name]].filter(Boolean);
    let hit = null, url = null;
    for (const c of candidates) { const image = twitchBadgeImage(c, tag.version); if (image) { hit = c; url = image; break; } }
    if (url) matched.push({ ...tag, url, description: (hit.versions[tag.version] || {}).title || tag.name }); else unmatched.push(tag);
  });
  return { tags, matched, unmatched };
}

/* 7TV */
function sevenTvImage(emote) {
  const host = emote && emote.data && emote.data.host || emote && emote.host;
  if (host && host.url) {
    const files = Array.isArray(host.files) ? host.files : [];
    const f = files.find(x => x.name === '2x.webp') || files.find(x => x.name === '3x.webp') || files.find(x => x.name === '1x.webp') || files.find(x => x.name === '4x.webp') || files.find(x => x.name === '2x.gif') || files.find(x => x.name === '2x.avif') || files[0];
    if (f && f.name) { const base = String(host.url).startsWith('//') ? 'https:' + host.url : host.url.startsWith('http') ? host.url : 'https://' + host.url; return base.replace(/\/+$/, '') + '/' + f.name; }
  }
  return emote && emote.id ? 'https://cdn.7tv.app/emote/' + emote.id + '/2x.webp' : null;
}
function addSevenTvSet(target, set) {
  const emotes = Array.isArray(set && set.emotes) ? set.emotes : [];
  emotes.forEach(e => { const url = sevenTvImage(e); if (e && e.name && url) target.set(e.name, { name: e.name, url, id: e.id || '', animated: !!(e.data && e.data.animated || e.animated), zw: !!((Number(e.flags) & 1) || (e.data && (Number(e.data.flags) & 256))) }); });
  return emotes.length;
}
async function fetchSevenTvUserSet(twitchId) {
  const userRes = await fetchWithTimeout('https://7tv.io/v3/users/twitch/' + encodeURIComponent(twitchId), { headers: { Accept: 'application/json' } });
  if (userRes.status === 404) return null; // no 7TV account for this Twitch user
  if (!userRes.ok) throw new Error('user lookup HTTP ' + userRes.status);
  const user = await userRes.json();
  // v3 answer: { emote_set_id, emote_set: { id, emotes: [...] }, user: { connections: [...] } }. (Reading only `connections` at the top level,
  // as before, found nothing, so every channel looked like it had no 7TV set.)
  const connections = (user.connections || (user.user && user.user.connections) || []);
  const connection = connections.find(c => String(c.platform || '').toUpperCase() === 'TWITCH' && String(c.id) === String(twitchId)) || connections.find(c => String(c.platform || '').toUpperCase() === 'TWITCH');
  const embedded = user.emote_set || (connection && connection.emote_set);
  if (embedded && Array.isArray(embedded.emotes) && embedded.emotes.length) return embedded;
  const setId = user.emote_set_id || (embedded && embedded.id) || (connection && connection.emote_set_id);
  if (!setId) return null;
  const setRes = await fetchWithTimeout('https://7tv.io/v3/emote-sets/' + encodeURIComponent(setId), { headers: { Accept: 'application/json' } });
  if (!setRes.ok) throw new Error('emote-set lookup HTTP ' + setRes.status);
  return await setRes.json();
}
function newSevenTv() { return { global: new Map(), channel: new Map(), users: new Map(), errors: [], loaded: { global: false, channel: false }, counts: { global: 0, channel: 0 } }; }
async function twitchSevenTv(userId) {
  const result = newSevenTv();
  const jobs = [['global', async () => { const r = await fetchWithTimeout('https://7tv.io/v3/emote-sets/global', { headers: { Accept: 'application/json' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }]];
  if (userId) jobs.push(['channel', () => fetchSevenTvUserSet(userId)]);
  await Promise.all(jobs.map(async ([kind, load]) => {
    try {
      const set = await load();
      if (!set) { if (kind === 'channel') result.errors.push('channel: this streamer has no 7TV emote set (global set only)'); return; }
      result.counts[kind] = addSevenTvSet(result[kind], set); result.loaded[kind] = true;
    } catch (e) { result.errors.push(kind + ': ' + (e.message || String(e))); }
  }));
  return result;
}

/* BTTV + FFZ (1.12.17). Same shape as the 7TV maps: name -> { name, url, animated, zw, src }. Lookup order in a message is
   7TV channel > 7TV global > BTTV channel > BTTV global > FFZ channel > FFZ global (see buildParts). */
const BTTV_ZERO_WIDTH = new Set(['cvMask', 'cvHazmat', 'SoSnowy', 'IceCold', 'SantaHat', 'TopHat', 'ReinDeer', 'CandyCane']);
function newExtraEmotes() { return { bttv: { global: new Map(), channel: new Map() }, ffz: { global: new Map(), channel: new Map() }, errors: [], loaded: { bttvGlobal: false, bttvChannel: false, ffzGlobal: false, ffzChannel: false } }; }
function addBttv(target, list) {
  (Array.isArray(list) ? list : []).forEach(e => {
    if (!e || !e.id || !e.code) return;
    const animated = !!e.animated || e.imageType === 'gif';
    target.set(e.code, { name: e.code, url: 'https://cdn.betterttv.net/emote/' + encodeURIComponent(e.id) + '/2x.webp', animated, zw: BTTV_ZERO_WIDTH.has(e.code), src: 'bttv' });
  });
}
function ffzUrl(u) { u = String(u || ''); return u.startsWith('//') ? 'https:' + u : u; }
function addFfz(target, set) {
  (set && Array.isArray(set.emoticons) ? set.emoticons : []).forEach(e => {
    if (!e || !e.name) return;
    const anim = e.animated && typeof e.animated === 'object' ? (e.animated['2'] || e.animated['1'] || e.animated['4']) : '';
    const still = e.urls && (e.urls['2'] || e.urls['1'] || e.urls['4']);
    const url = ffzUrl(anim || still);
    if (url.startsWith('https://')) target.set(e.name, { name: e.name, url, animated: !!anim, zw: false, src: 'ffz' });
  });
}
async function extraJson(url, allow404, timeoutMs) {
  const r = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, timeoutMs || 12000);
  if (allow404 && r.status === 404) return null;
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function twitchExtraEmotes(userId, opts) {
  opts = opts || {}; // (1.2.4) only: job keys to (re)load; timeoutMs: per-request timeout (the background retry is generous because nothing waits on it)
  const T = opts.timeoutMs || 12000;
  const res = newExtraEmotes();
  const jobs = [
    ['bttvGlobal', async () => { addBttv(res.bttv.global, await extraJson('https://api.betterttv.net/3/cached/emotes/global', false, T)); return true; }],
    ['ffzGlobal', async () => {
      const j = await extraJson('https://api.frankerfacez.com/v1/set/global', false, T);
      const ids = (j && j.default_sets) || []; ids.forEach(id => addFfz(res.ffz.global, j.sets && j.sets[id])); return true;
    }]
  ];
  if (userId) {
    jobs.push(['bttvChannel', async () => {
      const j = await extraJson('https://api.betterttv.net/3/cached/users/twitch/' + encodeURIComponent(userId), true, T);
      if (!j) return 'none'; addBttv(res.bttv.channel, j.channelEmotes); addBttv(res.bttv.channel, j.sharedEmotes); return true;
    }]);
    jobs.push(['ffzChannel', async () => {
      const j = await extraJson('https://api.frankerfacez.com/v1/room/id/' + encodeURIComponent(userId), true, T);
      if (!j) return 'none'; const sid = j.room && j.room.set; if (sid && j.sets) addFfz(res.ffz.channel, j.sets[sid]); return true;
    }]);
  }
  await Promise.all(jobs.filter(([key]) => !opts.only || opts.only.includes(key)).map(async ([key, load]) => {
    try { const r = await load(); res.loaded[key] = r === true || r === 'none'; if (r === 'none') res.loaded[key + 'None'] = true; }
    catch (e) { res.errors.push(key + ': ' + (e.message || String(e))); }
  }));
  return res;
}

/* Message text -> parts [{t:'text',v} | {t:'emote',url,name,src}]. Twitch emote ranges count code points, not UTF-16 units. */
function buildParts(text, rawEmotes, sets, userSet, diag, extra) {
  const chars = Array.from(String(text || ''));
  const ranges = [];
  String(rawEmotes || '').split('/').forEach(group => {
    const colon = group.indexOf(':'); if (colon < 1) return;
    const id = group.slice(0, colon);
    group.slice(colon + 1).split(',').forEach(r => {
      const m = /^(\d+)-(\d+)$/.exec(r); if (!m) return;
      const start = Number(m[1]), end = Number(m[2]);
      if (end >= start && end < chars.length) ranges.push({ id, start, end });
    });
  });
  ranges.sort((a, b) => a.start - b.start);
  const parts = [];
  const pushText = (s) => {
    if (!s) return;
    s.split(/(\s+)/).forEach(piece => {
      if (!piece) return;
      if (/^\s+$/.test(piece)) { parts.push({ t: 'text', v: piece }); return; }
      const lookup = (w) => (userSet && userSet.get(w)) || sets.channel.get(w) || sets.global.get(w) || (extra && (extra.bttv.channel.get(w) || extra.bttv.global.get(w) || extra.ffz.channel.get(w) || extra.ffz.global.get(w)));
      let em = lookup(piece), pre = '', post = '', core = piece;
      if (!em) {
        const m = /^([^\w:-]*)([\w:-]+)([^\w:-]*)$/.exec(piece);
        if (m) { pre = m[1]; core = m[2]; post = m[3]; em = lookup(core); }
      }
      diag.emoteCandidates.add(core); if (diag.emoteCandidates.size > MAX_SET) diag.emoteCandidates.clear();
      if (em) {
        diag.emoteMatched.add(core); diag.emoteUnmatched.delete(core);
        if (pre) parts.push({ t: 'text', v: pre });
        parts.push({ t: 'emote', url: em.url, name: em.name, src: em.src || '7tv', zw: !!em.zw, anim: !!em.animated });
        if (post) parts.push({ t: 'text', v: post });
      } else { if (diag.emoteUnmatched.size < MAX_SET) diag.emoteUnmatched.add(core); parts.push({ t: 'text', v: piece }); }
    });
  };
  let cursor = 0;
  ranges.forEach(r => {
    if (r.start < cursor) return;
    pushText(chars.slice(cursor, r.start).join(''));
    parts.push({ t: 'emote', url: 'https://static-cdn.jtvnw.net/emoticons/v2/' + encodeURIComponent(r.id) + '/default/dark/2.0', name: chars.slice(r.start, r.end + 1).join(''), src: 'twitch' });
    cursor = r.end + 1;
  });
  pushText(chars.slice(cursor).join(''));
  return parts;
}

// MV3: the service worker is stopped after ~30 s without extension API activity. While a Twitch connection is open,
// a cheap API call every 20 s keeps it alive; the content script also re-sends a start request (kvxMergedTwitchPing)
// so a worker that was restarted anyway reconnects by itself.
let keepAliveTimer = null;
function updateKeepAlive() {
  if (mergedTwitch.size && !keepAliveTimer) keepAliveTimer = setInterval(() => { try { chrome.runtime.getPlatformInfo(() => {}); } catch (_) { /* ignore */ } }, 20000);
  else if (!mergedTwitch.size && keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

function stopMerged(tabId) {
  const c = mergedTwitch.get(tabId); mergedTwitch.delete(tabId);
  if (!c) return;
  c.stopped = true; clearTimeout(c.connectTimer); clearTimeout(c.retryTimer); clearTimeout(c.sevenTvTimer); clearTimeout(c.extraRetryTimer);
  try { c.ws && c.ws.close(); } catch (_) { /* already closed */ }
  updateKeepAlive();
}

async function startMerged(tabId, slug, twitchName) {
  stopMerged(tabId);
  slug = String(slug || '').toLowerCase().replace(/[^a-z0-9_-]/g, ''); if (!slug) return;
  // custom Twitch channel saved for this Kick channel (empty = the default: same name as the Kick channel)
  const custom = String(twitchName || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 25);
  const conn = {
    tabId, slug, login: '', stopped: false, ws: null, attempt: 0, connectTimer: null, retryTimer: null, queue: Promise.resolve(), roomState: null,
    // (1.12.25) IRC diagnostics: raw counts so the panel can tell "IRC is
    // quiet" apart from "IRC is dead". lastAt/lastCommand say when Twitch
    // last spoke at all; reconnects counts dropped sockets, not retries.
    irc: { lines: 0, privmsg: 0, usernotice: 0, clearchat: 0, clearmsg: 0, roomstate: 0, notice: 0, reconnects: 0, lastAt: 0, lastCommand: '' },
    state: { connectionState: 'initializing', stage: 'lookup', initError: null, userId: null, badgeSets: { global: {}, channel: {}, errors: [] }, sevenTv: newSevenTv(), extra: newExtraEmotes(), custom, userSetCache: new Map(),
      diagnostics: { badgeTags: new Set(), badgeMatched: new Set(), badgeUnmatched: new Set(), emoteCandidates: new Set(), emoteDetected: new Set(), emoteMatched: new Set(), emoteUnmatched: new Set() } }
  };
  mergedTwitch.set(tabId, conn);
  updateKeepAlive();
  const st = conn.state;
  const alive = () => !conn.stopped && mergedTwitch.get(tabId) === conn;
  const report = () => {
    if (!alive()) return;
    try {
      const s7 = st.sevenTv;
      mergedSend(tabId, { type: 'kvxMergedTwitchDiagnostics', channel: slug, diagnostics: {
        connectionState: st.connectionState, stage: st.stage, login: conn.login || null, channelId: st.userId || null,
        badgeGlobalSets: Object.keys(st.badgeSets.global || {}).length, badgeChannelSets: Object.keys(st.badgeSets.channel || {}).length,
        badgeTags: [...st.diagnostics.badgeTags], rawBadgeTags: [...st.diagnostics.badgeTags], badgeMatched: [...st.diagnostics.badgeMatched], badgeUnmatched: [...st.diagnostics.badgeUnmatched],
        badgeErrors: st.badgeSets.errors || [],
        sevenTvConnected: !!(s7.loaded.global || s7.loaded.channel), sevenTvGlobalLoaded: s7.loaded.global, sevenTvChannelLoaded: s7.loaded.channel,
        sevenTvGlobalEmotes: s7.global.size, sevenTvChannelEmotes: s7.channel.size, sevenTvUserSets: s7.users.size,
        sevenTvUserEmotes: [...s7.users.values()].reduce((n, m) => n + (m ? m.size : 0), 0),
        bttvGlobalEmotes: st.extra.bttv.global.size, bttvChannelEmotes: st.extra.bttv.channel.size, ffzGlobalEmotes: st.extra.ffz.global.size, ffzChannelEmotes: st.extra.ffz.channel.size, extraErrors: st.extra.errors || [], customChannel: conn.custom || '',
        sevenTvDetected: [...st.diagnostics.emoteDetected], sevenTvCandidates: [...st.diagnostics.emoteCandidates].slice(0, 60), sevenTvMatched: [...st.diagnostics.emoteMatched].slice(0, 60),
        sevenTvUnmatchedCandidates: [...st.diagnostics.emoteUnmatched].slice(0, 60), sevenTvErrors: s7.errors || [], initError: st.initError || null, attempt: conn.attempt,
        irc: { ...conn.irc },
        roomState: conn.roomState,
        emoteMap: { sent: st.emoteMapSent || 0, available: st.emoteMapAvailable || 0, cap: 2000, capped: (st.emoteMapAvailable || 0) > 2000 } } });
    } catch (e) { mergedSend(tabId, { type: 'kvxMergedTwitchStatus', channel: slug, status: 'error', error: 'diagnostics failed: ' + (e.message || e) }); }
  };
  const status = (s, error) => { if (alive()) mergedSend(tabId, { type: 'kvxMergedTwitchStatus', channel: slug, status: s, error: error || '', stage: st.stage }); };
  const fail = (stage, text) => { st.connectionState = 'error'; st.stage = stage; st.initError = stage + ': ' + text; status('error', st.initError); report(); };

  st.connectionState = 'initializing'; status('connecting'); report();

  // Stage 1: which Twitch channel? A failure here is reported and ends the attempt (there is nothing to join).
  try {
    const user = await twitchResolveChannel(custom || slug, !!custom);
    if (!alive()) return;
    st.userId = String(user.id); conn.login = String(user.login || custom || slug).toLowerCase();
  } catch (e) {
    if (!alive()) return;
    const msg = (e && e.message) || String(e);
    // A missing channel is final; a network problem still lets us try the IRC join by name below.
    if (/no Twitch channel named|cannot be a Twitch login/.test(msg)) { fail('channel lookup', msg + (custom ? ' (custom name: click the status line to change it, or Reset)' : ' (Combined Chat needs a Twitch channel with the same name; click the status line to enter another)')); return; }
    st.initError = 'channel lookup: ' + msg + ' (continuing without badges/7TV channel set)';
    st.badgeSets.errors.push(st.initError); conn.login = custom || twitchLoginCandidates(slug)[0]; report();
  }

  // Stage 2: badges and emotes. Each part reports its own error and never blocks the chat itself.
  st.stage = 'badges+7tv'; report();
  try {
    const [badges, emotes, extra] = await Promise.all([twitchBadgeSets(conn.login, st.userId), twitchSevenTv(st.userId), twitchExtraEmotes(st.userId).catch(() => newExtraEmotes())]);
    if (!alive()) return;
    st.badgeSets = badges; st.sevenTv = emotes; st.extra = extra;
    sendEmoteMap();
    // (1.2.4) BTTV/FFZ: one background retry of just the parts that failed (FFZ's API is often slow). Never blocks stage 2 or the chat.
    if ((extra.errors || []).length) conn.extraRetryTimer = setTimeout(async () => {
      if (!alive()) return;
      const map = { bttvGlobal: ['bttv', 'global'], bttvChannel: ['bttv', 'channel'], ffzGlobal: ['ffz', 'global'], ffzChannel: ['ffz', 'channel'] };
      const failed = (st.extra.errors || []).map((e) => String(e).split(':')[0]).filter((k) => map[k]);
      if (!failed.length) return;
      let ne; try { ne = await twitchExtraEmotes(st.userId, { only: failed, timeoutMs: 25000 }); } catch (e) { return; }
      if (!alive()) return;
      const cur = st.extra;
      failed.forEach((k) => { if (ne.loaded[k]) { const [a, b] = map[k]; cur[a][b] = ne[a][b]; cur.loaded[k] = true; if (ne.loaded[k + 'None']) cur.loaded[k + 'None'] = true; } });
      cur.errors = (cur.errors || []).filter((e) => !failed.includes(String(e).split(':')[0])).concat(ne.errors || []);
      sendEmoteMap(); report();
    }, 2500);
  } catch (e) { if (!alive()) return; st.badgeSets.errors.push('loading: ' + ((e && e.message) || e)); }
  report();

  // 7TV channel + global sets: retried quickly when a load failed, refreshed every 10 minutes so new emotes appear without reconnecting.
  const refresh7tv = async () => {
    if (!alive()) return;
    let next;
    try { next = await twitchSevenTv(st.userId); } catch (e) { next = null; }
    if (!alive()) return;
    try { // BTTV / FFZ ride on the same timer; a part that failed this time keeps what it had
      const ne = await twitchExtraEmotes(st.userId), pe = st.extra;
      [['bttvGlobal', 'bttv', 'global'], ['bttvChannel', 'bttv', 'channel'], ['ffzGlobal', 'ffz', 'global'], ['ffzChannel', 'ffz', 'channel']].forEach(([k, a, b]) => { if (!ne.loaded[k] && pe.loaded[k]) { ne[a][b] = pe[a][b]; ne.loaded[k] = true; } });
      if (alive()) st.extra = ne;
    } catch (e) { /* keep the previous sets */ }
    if (!alive()) return;
    if (next) {
      const prev = st.sevenTv;
      // keep what we had for a part that failed this time
      ['global', 'channel'].forEach(k => { if (!next.loaded[k] && prev.loaded[k]) { next[k] = prev[k]; next.loaded[k] = true; next.counts[k] = prev.counts[k]; } });
      next.users = prev.users; next.errors = next.errors.filter(e => !(e.startsWith('channel: this streamer has no 7TV') && next.loaded.channel));
      st.sevenTv = next; report(); sendEmoteMap();
    }
    const ok = st.sevenTv.loaded.global && (st.sevenTv.loaded.channel || st.sevenTv.errors.some(e => /no 7TV emote set/.test(e)));
    clearTimeout(conn.sevenTvTimer);
    conn.sevenTvTimer = setTimeout(refresh7tv, ok ? 600000 : 30000);
  };
  conn.sevenTvTimer = setTimeout(refresh7tv, st.sevenTv.loaded.global && (st.sevenTv.loaded.channel || st.sevenTv.errors.some(e => /no 7TV emote set/.test(e))) ? 600000 : 20000);

  // Stage 3: IRC, with automatic reconnects.
  // Personal 7TV sets (paid feature, rare): looked up in the background, never awaited, 2 at a time, only for chatters who post a word that
  // looks like an emote name and is not already known. A message never waits for this; later messages from that chatter use the result.
  const personal = new Map();   // userId -> Map | null (resolved), bounded
  const pQueue = []; let pActive = 0;
  const pump = () => {
    while (pActive < 2 && pQueue.length) {
      const userId = pQueue.shift(); pActive++;
      (async () => {
        try {
          const set = await fetchSevenTvUserSet(userId);
          const map = new Map(); if (set) addSevenTvSet(map, set);
          personal.set(userId, map.size ? map : null); if (map.size) st.sevenTv.users.set(userId, map);
        } catch (e) { personal.set(userId, null); }
      })().finally(() => { pActive--; pump(); });
    }
  };
  const wantPersonal = (userId) => { if (!userId || personal.has(userId) || pQueue.includes(userId) || pQueue.length >= 40) return; personal.set(userId, null); pQueue.push(userId); if (personal.size > 4000) personal.delete(personal.keys().next().value); pump(); };
  const EMOTEISH = /^[A-Za-z0-9_]{3,25}$/;

  // (1.12.23) True message time: Twitch tags every PRIVMSG with tmi-sent-ts
  // (ms since epoch, Twitch's clock). Use it as the message time so the shared
  // feed sorts by when the message was sent, not when IRC delivered it here.
  // Arrival is kept separately: latency = arrival - sent, for the lag indicator.
  // A sent time more than 5 s in the future is clock skew, not a real message:
  // clamp it to now instead of letting it sort above everything else.
  function twitchSentTs(m) {
    const raw = Number(m.tags && m.tags['tmi-sent-ts']);
    if (!Number.isFinite(raw) || raw <= 0) return Date.now();
    return raw > Date.now() + 5000 ? Date.now() : raw;
  }

  async function handlePrivmsg(m) {
    if (!alive()) return;
    let body = m.params[m.params.length - 1] || '';
    let action = false;
    const am = /^\u0001ACTION ([\s\S]*?)\u0001?$/.exec(body);
    if (am) { action = true; body = am[1]; }
    const user = m.tags['display-name'] || m.prefix.split('!')[0] || 'unknown';
    const badges = parseBadgeTags(m.tags.badges, st.badgeSets);
    badges.tags.forEach(x => st.diagnostics.badgeTags.add(x.raw));
    badges.matched.forEach(x => st.diagnostics.badgeMatched.add(x.raw));
    badges.unmatched.forEach(x => st.diagnostics.badgeUnmatched.add(x.raw));
    const userId = m.tags['user-id'];
    const userSet = userId ? personal.get(userId) || null : null;
    const parts = buildParts(body, m.tags.emotes, st.sevenTv, userSet, st.diagnostics, st.extra);
    if (userId && !personal.has(userId) && parts.some(p => p.t === 'text' && EMOTEISH.test(p.v) && /[a-z][A-Z]|^[A-Z0-9]{3,}$|\d/.test(p.v))) wantPersonal(userId);
    if (Date.now() - (conn.lastReport || 0) > 15000) { conn.lastReport = Date.now(); report(); } // keep the self-check's badge/7TV match lists current
    const sent = twitchSentTs(m), arrival = Date.now();
    mergedSend(tabId, { type: 'kvxMergedTwitchMessage', channel: slug, id: m.tags.id || '', user, userId: userId || '', color: m.tags.color || '', action, text: body, parts,
      badges: badges.matched.map(b => ({ name: b.name, version: b.version, url: b.url, description: b.description })), unmatchedBadges: badges.unmatched.map(b => b.raw),
      bits: Number(m.tags.bits) || 0,
      // (1.12.24) Twitch's own first-time signal: the first-msg tag is '1' on a
      // user's first message in this channel, '0' otherwise. Kick has no
      // equivalent signal, so first-time highlighting is Twitch-only now.
      // Left undefined when Twitch omits the tag, so the content script can
      // fall back to first-seen-this-session instead of calling it not-first.
      firstMsg: m.tags['first-msg'] === '1' ? true : m.tags['first-msg'] === '0' ? false : undefined,
      time: sent, arrival, latencyMs: Math.max(0, arrival - sent) });
  }

  /* (1.12.23) Unified emotes, Twitch -> Kick direction: the content script
     cannot see the 7TV/BTTV/FFZ sets loaded here, so send it a compact
     name -> image map (priority 7TV channel > 7TV global > BTTV channel >
     BTTV global > FFZ channel > FFZ global, first win per name, capped).
     Sent after the sets load and again whenever they refresh. Zero-width
     emotes are left out: they only make sense as an overlay on the emote
     before them, which the Kick-side replacement does not track. */
  function buildEmoteMap() {
    const out = new Map();
    const add = (map, src) => { if (!map) return; map.forEach((e) => { if (e && e.name && !out.has(e.name) && !e.zw) out.set(e.name, { name: e.name, url: e.url, src, anim: !!e.animated }); }); };
    add(st.sevenTv.channel, '7tv'); add(st.sevenTv.global, '7tv');
    add(st.extra.bttv.channel, 'bttv'); add(st.extra.bttv.global, 'bttv');
    add(st.extra.ffz.channel, 'ffz'); add(st.extra.ffz.global, 'ffz');
    // (1.12.25) Cap raised 800 -> 2000. The 1.12.24 report proved the old cap
    // truncated real channels: xqc has 955 7TV channel emotes alone, so the
    // map was full before global/BTTV/FFZ names were even considered.
    st.emoteMapAvailable = out.size;
    const list = Array.from(out.values()).slice(0, 2000);
    st.emoteMapSent = list.length;
    return list;
  }
  function sendEmoteMap() {
    if (!alive()) return;
    try { mergedSend(tabId, { type: 'kvxMergedTwitchEmotes', channel: slug, emotes: buildEmoteMap() }); } catch (_) { /* tab gone */ }
  }

  /* (1.12.23) Twitch moderation + event rows (items 9 + 10). Anonymous IRC
     only carries a subset of Twitch: CLEARCHAT / CLEARMSG / ROOMSTATE /
     USERNOTICE. Hype trains, polls and predictions are not on IRC at all —
     they need an authenticated EventSub connection, which a read-only
     anonymous client cannot open — so they are not faked here. */
  function sendTwitchEvent(ev) {
    if (!alive()) return;
    const t = Number(ev.time) || Date.now();
    mergedSend(tabId, { type: 'kvxMergedTwitchEvent', channel: slug, ...ev, time: t, arrival: Date.now(), id: ev.id || ('ev-' + t + '-' + Math.floor(Math.random() * 1e9)) });
  }
  function handleClearChat(m) {
    const target = m.params[1] || '';
    const dur = Number(m.tags['ban-duration']);
    if (!target) { sendTwitchEvent({ kind: 'mod', mod: 'clear', text: 'Twitch chat was cleared', time: twitchSentTs(m) }); return; }
    const reason = m.tags['ban-reason'] || ''; // (1.2.3) shown in the moderation modal when Twitch sends one
    if (Number.isFinite(dur) && dur > 0) sendTwitchEvent({ kind: 'mod', mod: 'timeout', user: target, duration: dur, reason, text: target + ' was timed out for ' + dur + 's', time: twitchSentTs(m) });
    else sendTwitchEvent({ kind: 'mod', mod: 'ban', user: target, reason, text: target + ' was banned', time: twitchSentTs(m) });
  }
  function handleClearMsg(m) {
    const login = m.tags.login || '';
    const targetMsgId = m.tags['target-msg-id'] || '';
    const text = (m.params[1] || '').slice(0, 200);
    sendTwitchEvent({ kind: 'mod', mod: 'delete', user: login, targetMsgId, text: login ? login + "'s message was deleted" : 'A message was deleted', deletedText: text, time: twitchSentTs(m) });
  }
  function handleRoomState(m) {
    const cur = {
      slow: Number(m.tags.slow) || 0,
      subsOnly: m.tags['subs-only'] === '1',
      emoteOnly: m.tags['emote-only'] === '1',
      followersOnly: m.tags['followers-only'],
      r9k: m.tags.r9k === '1'
    };
    const prev = conn.roomState;
    conn.roomState = cur;
    report(); // (1.12.25) room state is diagnostics the panel shows: report now, while it is fresh, instead of waiting for the next 15 s tick
    if (!prev) return; // first ROOMSTATE (on join) just records the current state; only changes are events
    const t = twitchSentTs(m);
    if (cur.slow !== prev.slow) sendTwitchEvent({ kind: 'mod', mod: cur.slow > 0 ? 'slow' : 'slow-off', text: cur.slow > 0 ? 'Slow mode on (' + cur.slow + 's)' : 'Slow mode off', time: t });
    if (cur.subsOnly !== prev.subsOnly) sendTwitchEvent({ kind: 'mod', mod: cur.subsOnly ? 'subs-only' : 'subs-off', text: cur.subsOnly ? 'Subscribers-only mode on' : 'Subscribers-only mode off', time: t });
    if (cur.emoteOnly !== prev.emoteOnly) sendTwitchEvent({ kind: 'mod', mod: cur.emoteOnly ? 'emote-only' : 'emote-off', text: cur.emoteOnly ? 'Emote-only mode on' : 'Emote-only mode off', time: t });
    if (cur.r9k !== prev.r9k) sendTwitchEvent({ kind: 'mod', mod: cur.r9k ? 'r9k' : 'r9k-off', text: cur.r9k ? 'Unique-chat (r9k) mode on' : 'Unique-chat (r9k) mode off', time: t });
    if (String(cur.followersOnly) !== String(prev.followersOnly)) sendTwitchEvent({ kind: 'mod', mod: 'followers-only', text: cur.followersOnly && cur.followersOnly !== '-1' ? 'Followers-only mode on (' + cur.followersOnly + 'm)' : 'Followers-only mode off', time: t });
  }
  function handleUserNotice(m) {
    const msgId = m.tags['msg-id'] || '';
    const sys = m.tags['system-msg'] || '';
    const user = m.tags['display-name'] || m.tags.login || '';
    const t = twitchSentTs(m);
    const base = { kind: 'event', event: msgId || 'notice', user, text: sys, id: m.tags.id ? 'un-' + m.tags.id : undefined, time: t };
    const months = Number(m.tags['msg-param-cumulative-months']) || Number(m.tags['msg-param-months']) || 0;
    const recipient = m.tags['msg-param-recipient-display-name'] || m.tags['msg-param-recipient-user-name'] || '';
    const giftCount = Number(m.tags['msg-param-mass-gift-count']) || 0;
    const viewers = Number(m.tags['msg-param-viewerCount']) || 0;
    if (msgId === 'sub' || msgId === 'resub' || msgId === 'primepaidupgrade') sendTwitchEvent({ ...base, months, text: sys || (user + ' subscribed' + (months ? ' (' + months + ' months)' : '')) });
    else if (msgId === 'subgift' || msgId === 'anonsubgift') sendTwitchEvent({ ...base, recipient, months, text: sys || (user + ' gifted a sub to ' + recipient) });
    else if (msgId === 'submysterygift' || msgId === 'communitypayforward' || msgId === 'standardpayforward') sendTwitchEvent({ ...base, recipient, giftCount, text: sys || (user + ' gifted ' + (giftCount || 'some') + ' subs') });
    else if (msgId === 'giftpaidupgrade') sendTwitchEvent({ ...base, recipient, text: sys || (recipient + ' continued a gifted sub') });
    else if (msgId === 'raid') sendTwitchEvent({ ...base, viewers, text: sys || (user + ' raided with ' + viewers + ' viewers') });
    else if (msgId === 'unraid') sendTwitchEvent({ ...base, text: sys || (user + ' ended a raid') });
    else if (msgId === 'ritual') sendTwitchEvent({ ...base, text: sys || (user + ' is new here') });
    else if (msgId === 'bitsbadgetier') sendTwitchEvent({ ...base, text: sys || (user + ' earned a new Bits badge') });
    else if (sys) sendTwitchEvent(base);
    // msg-ids with no system message and no known meaning are dropped, not shown as a blank row.
  }

  const connect = () => {
    if (!alive()) return;
    st.stage = 'irc'; st.connectionState = 'connecting'; status('connecting'); report();
    let ws;
    try { ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443'); }
    catch (e) { fail('irc', 'WebSocket could not be created: ' + (e.message || e)); scheduleRetry(); return; }
    conn.ws = ws;
    clearTimeout(conn.connectTimer);
    conn.connectTimer = setTimeout(() => {
      if (!alive() || conn.ws !== ws || st.connectionState === 'connected') return;
      st.connectionState = 'timeout'; st.initError = 'irc: no join confirmation from Twitch within 18 s'; status('error', st.initError); report();
      try { ws.close(); } catch (_) { /* ignore */ }
    }, 18000);
    ws.onopen = () => {
      if (!alive() || conn.ws !== ws) { try { ws.close(); } catch (_) { /* ignore */ } return; }
      st.connectionState = 'joining'; report();
      const nick = 'justinfan' + Math.floor(10000 + Math.random() * 80000);
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE'); ws.send('NICK ' + nick); ws.send('JOIN #' + conn.login);
    };
    ws.onmessage = (e) => {
      if (!alive() || conn.ws !== ws) return;
      String(e.data).split('\r\n').filter(Boolean).forEach(raw => {
        let m; try { m = ircParse(raw); } catch (_) { return; }
        conn.irc.lines += 1; conn.irc.lastAt = Date.now(); conn.irc.lastCommand = m.command || '';
        if (m.command === 'PRIVMSG') conn.irc.privmsg += 1;
        else if (m.command === 'USERNOTICE') conn.irc.usernotice += 1;
        else if (m.command === 'CLEARCHAT') conn.irc.clearchat += 1;
        else if (m.command === 'CLEARMSG') conn.irc.clearmsg += 1;
        else if (m.command === 'ROOMSTATE') conn.irc.roomstate += 1;
        else if (m.command === 'NOTICE') conn.irc.notice += 1;
        if (m.command === 'PING') { try { ws.send('PONG :tmi.twitch.tv'); } catch (_) { /* closing */ } }
        else if (m.command === 'RECONNECT') { try { ws.close(); } catch (_) { /* ignore */ } }
        else if (m.command === '366') { clearTimeout(conn.connectTimer); conn.attempt = 0; st.connectionState = 'connected'; st.initError = null; status('connected'); report(); }
        else if (m.command === 'PRIVMSG') { conn.queue = conn.queue.then(() => handlePrivmsg(m)).catch(err => { st.initError = 'message: ' + ((err && err.message) || err); report(); }); }
        else if (m.command === 'CLEARCHAT') { conn.queue = conn.queue.then(() => handleClearChat(m)).catch(() => {}); }
        else if (m.command === 'CLEARMSG') { conn.queue = conn.queue.then(() => handleClearMsg(m)).catch(() => {}); }
        else if (m.command === 'ROOMSTATE') { conn.queue = conn.queue.then(() => handleRoomState(m)).catch(() => {}); }
        else if (m.command === 'USERNOTICE') { conn.queue = conn.queue.then(() => handleUserNotice(m)).catch(() => {}); }
        else if (m.command === 'NOTICE') { const notice = m.params[m.params.length - 1] || 'Twitch IRC notice'; st.initError = 'irc notice: ' + notice; if (st.connectionState !== 'connected') st.connectionState = 'notice'; status(st.connectionState === 'connected' ? 'connected' : 'error', st.initError); report(); }
      });
    };
    ws.onerror = () => { if (!alive() || conn.ws !== ws) return; st.initError = 'irc: connection to irc-ws.chat.twitch.tv failed (network, firewall or content blocker?)'; };
    ws.onclose = () => {
      if (!alive() || conn.ws !== ws) return;
      clearTimeout(conn.connectTimer);
      conn.irc.reconnects += 1;
      st.connectionState = 'disconnected'; status('disconnected', st.initError || ''); report();
      scheduleRetry();
    };
  };
  function scheduleRetry() {
    if (!alive()) return;
    conn.attempt += 1;
    const wait = Math.min(30000, 1500 * Math.pow(2, Math.min(conn.attempt, 5)));
    st.connectionState = 'reconnecting'; status('reconnecting', (st.initError || 'disconnected') + ' - retry ' + conn.attempt + ' in ' + Math.round(wait / 1000) + ' s'); report();
    clearTimeout(conn.retryTimer);
    conn.retryTimer = setTimeout(connect, wait);
  }
  connect();
}
browser.tabs.onRemoved.addListener((tabId) => stopMerged(tabId));

/* ---------- Chat summary (1.12.29, rebuilt 1.2.2) ----------
   The tab collects the last 2 minutes of chat and asks for a 3-6 sentence
   summary of the mood, the main topics and the question chat keeps
   repeating. Two stages: the tab first counts structured facts (topics
   with counts, the top repeated question, the mood and how it changed, the
   top emote, the pace — real messages, not rows) and sends those plus a
   small anonymised sample (usernames stripped in the tab); this function
   then asks Gemini to write the sentences from those facts only, so
   nothing is invented. With a free Gemini key (Google AI Studio, no card)
   the summary is written by the model picked in Options: Fast
   (gemini-3.5-flash-lite, default) or Smart (gemini-3.8-flash). The
   stream's title/category are passed in as background context only and are
   never written into the summary. One call every 2 minutes per tab (plus a
   spike refresh) is far inside the free tier. The old call shape
   ({messages}) still works and gets the previous single-stage prompt, so
   older tabs and tests keep working. */
// (1.12.34) gemini-2.5-flash was retired in Nov 2026: new keys get HTTP 404 "no longer available to new users". gemini-3.5-flash-lite is Google's named replacement on the free tier (same price as 2.5 Flash); gemini-3.8-flash is the fallback if the first model 404s too
const GEMINI_SUMMARY_MODEL_FAST = 'gemini-3.5-flash-lite'; // (1.2.0) Fast, the default
const GEMINI_SUMMARY_MODEL_SMART = 'gemini-3.8-flash'; // (1.2.0) Smart, the larger model
const GEMINI_SUMMARY_URL = (m) => 'https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent';

function summaryPromptLead(ex) {
  // (1.2.2) variety: the prompt used to lead with the mood every time, so
  // summaries read the same. Lead with the strongest signal of this
  // window instead, picked deterministically from the counted facts:
  // scores are comparable across signals and ties break in the fixed
  // order question > emote > topic > mood change > mood (Array.sort is
  // stable), so the same window always leads the same way. Content-driven
  // only — the lead is always one of the facts, never a canned style.
  const signals = [];
  if (ex.question && ex.question.count >= 3) signals.push({ score: ex.question.count * 3, text: 'chat keeps asking "' + ex.question.text + '?" (' + ex.question.count + ' times)' });
  if (ex.topEmote && ex.topEmote.count >= 10) signals.push({ score: ex.topEmote.count, text: 'the emote ' + ex.topEmote.name + ' dominates (' + ex.topEmote.count + ' uses)' });
  if (ex.topics && ex.topics[0] && ex.topics[0].count >= 4) signals.push({ score: ex.topics[0].count * 2, text: "'" + ex.topics[0].word + "' is the main topic (" + ex.topics[0].count + " mentions)" });
  if (ex.moodChange && ex.moodChange !== 'steady') signals.push({ score: 12, text: 'the mood ' + ex.moodChange });
  if (ex.mood && ex.mood !== 'relaxed') signals.push({ score: 8, text: 'chat is ' + ex.mood });
  if (!signals.length) return 'no single fact dominates — chat is ' + (ex.pace || 'steady') + ' and ' + (ex.mood || 'relaxed');
  signals.sort((a, b) => b.score - a.score);
  return signals[0].text;
}

function summaryBuildPrompt(ex, sample, ctx) {
  // (1.2.2) stage two: the facts are authoritative — the sample only shows
  // the tone. The model is told to use nothing else, to quote the repeated
  // question exactly and wrap it in **...** (the bar bolds it), and never
  // to mention the game, category or title.
  const lines = [];
  lines.push('You write a live chat summary. First read the facts below, then write 3-6 sentences in plain, neutral English: the mood of the chat, the main topics people are discussing, and the question chat keeps repeating (if any). Use ONLY the facts below — never invent a quote, a question, an event, a name, a score or a number. If a fact is missing, leave it out instead of guessing. Do not take sides, do not use slang or hype, and do not add political opinions. Do not mention the game, category or stream title in the summary. When you mention the repeated question, quote it EXACTLY as given below and wrap it in double asterisks, like **what time does it start?**. When you mention the top emote, use its name as given. If the chat is mostly emotes or spam, say so in one sentence. Vary your sentence structure and openings from summary to summary — let the most notable fact below shape the opening, and do not start every summary the same way. No bullet points, no hashtags.');
  lines.push('Facts (counted from the last 2 minutes of chat):');
  lines.push('- Most notable this window: ' + summaryPromptLead(ex) + '.');
  lines.push('- Messages: ' + (ex.messageCount || 0) + ' (about ' + (ex.ratePerMin || 0) + ' a minute), pace: ' + (ex.pace || 'steady') + '.');
  if (typeof ex.chatters === 'number') lines.push('- Chatters: ' + ex.chatters + ' different people sent messages in this window.');
  lines.push('- Mood: ' + (ex.mood || 'relaxed') + ' (hyped words ' + ((ex.moodCounts && ex.moodCounts.hyped) || 0) + ', frustrated words ' + ((ex.moodCounts && ex.moodCounts.frustrated) || 0) + ', warm words ' + ((ex.moodCounts && ex.moodCounts.warm) || 0) + ')' + (ex.moodChange ? '; mood change: ' + ex.moodChange : '') + '.');
  if (ex.topEmote) lines.push('- Top emote: ' + ex.topEmote.name + ', used ' + ex.topEmote.count + ' times.');
  else lines.push('- Top emote: none dominates.');
  if (ex.topics && ex.topics.length) lines.push('- Main topics: ' + ex.topics.map((t) => t.word + ' (' + t.count + ')').join(', ') + '.');
  else lines.push('- Main topics: none clear — mostly emotes and short reactions.');
  if (ex.question) lines.push('- Question chat keeps repeating: "' + ex.question.text + '?" (asked ' + ex.question.count + ' times).');
  else lines.push('- Question chat keeps repeating: none.');
  if (ex.example) lines.push('- Example of a repeated message: "' + ex.example + '".');
  const sampleLines = (Array.isArray(sample) ? sample : []).map((m) => String(m || '').trim()).filter(Boolean).slice(0, 60);
  if (sampleLines.length) lines.push('Sample messages (anonymous, no usernames — they only show the tone; the facts above are what to write about):\n' + sampleLines.join('\n').slice(0, 4000));
  return lines.join('\n');
}

async function summarizeChat(channel, input, opts) {
  let key = '';
  try { const S = await getSettings(); key = String((S.summary && S.summary.geminiKey) || '').trim(); } catch (_) { /* no key */ }
  if (!key) return { ok: false, error: 'no-key' };
  const ex = (input && input.extraction) || null;
  const lines = (input && Array.isArray(input.sample) ? input.sample : (input && Array.isArray(input.messages) ? input.messages : [])).map((m) => String(m || '').trim()).filter(Boolean).slice(0, 250);
  const joined = lines.join('\n').slice(0, 12000);
  if (!ex && !joined) return { ok: false, error: 'no-messages' };
  const modelPick = (opts && opts.model === 'smart') ? 'smart' : 'fast'; // (1.2.0) Options: Fast or Smart; anything else falls back to Fast
  const models = modelPick === 'smart' ? [GEMINI_SUMMARY_MODEL_SMART, GEMINI_SUMMARY_MODEL_FAST] : [GEMINI_SUMMARY_MODEL_FAST, GEMINI_SUMMARY_MODEL_SMART];
  const ctx = (opts && opts.context) || null; // stream title/category: background context only, never printed in the summary
  const contextLine = ctx && (ctx.title || ctx.category) ? 'Stream context (background only — do NOT mention the game, category or stream title in the summary; it only helps you understand what chat is reacting to): ' + [ctx.category ? 'category "' + String(ctx.category).replace(/"/g, "'") + '"' : '', ctx.title ? 'title "' + String(ctx.title).replace(/"/g, "'") + '"' : ''].filter(Boolean).join(', ') + '.\n' : '';
  // (1.2.2) new shape: facts + sample. Old shape ({messages} only) keeps
  // the previous single-stage prompt, so older tabs and tests keep working.
  const prompt = ex
    ? summaryBuildPrompt(ex, lines, ctx) + (contextLine ? '\n' + contextLine : '')
    : 'Summarize a livestream\'s live chat in 4-5 sentences. Write in plain, neutral English: state the mood of the chat, the main topics people are discussing, and the question chat keeps repeating (if any). Do not take sides, do not use slang or hype, and do not add political opinions. If one emote dominates the chat, name it (for example "mostly KEKLEO") instead of writing "spamming emotes". Include one short real example: copy a short quote or the exact question chat keeps repeating (under 15 words). Only quote what is actually in the messages — never invent a quote, a question, an event, a name or a score; if there is no good example, leave it out. If the chat is mostly emotes or spam, say so in one sentence. No bullet points, no hashtags.\n' + contextLine + '\nMessages (oldest first, one per line):\n' + joined; // (1.2.0) 4-5 sentences, mood + topics + repeated question, neutral tone; (1.12.37) name the top emote and give one concrete example instead of abstract topics
  let res;
  for (let mi = 0; mi < models.length; mi++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60000); // (1.12.33) was 30s: a call from here took ~15s, so a slow connection could abort and look like "AI unavailable"
      res = await fetch(GEMINI_SUMMARY_URL(models[mi]) + '?key=' + encodeURIComponent(key), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.5, maxOutputTokens: 400 } }), // (1.2.0) was 0.7/250: neutral and factual, and 4-5 sentences need more room; (1.2.2) 0.3 -> 0.5 for variety — the prompt now leads with the strongest fact of the window, and the corpus tests show distinct prompts per scenario; live variety still unproven (no live Gemini in tests)
        signal: ctrl.signal
      });
      clearTimeout(timer);
    } catch (e) {
      return { ok: false, error: (e && e.name === 'AbortError') ? 'timeout' : 'network' }; // (1.12.33) say which: a timeout, a blocked/failed request, or an HTTP status — the bar used to collapse all of these into "AI unavailable"
    }
    if (res.status === 404 && mi + 1 < models.length) continue; // (1.12.34) retired model: try the next one instead of failing
    break;
  }
  if (res.status === 400 || res.status === 403) return { ok: false, error: 'bad-key' };
  if (res.status === 429) return { ok: false, error: 'rate-limited' };
  if (!res.ok) return { ok: false, error: 'http-' + res.status };
  let data;
  try { data = await res.json(); } catch (_) { return { ok: false, error: 'bad-response' }; }
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.map((p) => p.text || '').join(' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    const reason = data.candidates && data.candidates[0] && data.candidates[0].finishReason;
    return { ok: false, error: reason === 'SAFETY' ? 'blocked' : 'empty' };
  }
  return { ok: true, text: text.slice(0, 1100), kind: 'ai' }; // (1.2.0) was 700: 4-5 sentences need more room
}

/* ---------- Tap to translate (1.12.39) ----------
   MyMemory is free with no key (anonymous: 5000 chars/day per IP) — the
   LibreTranslate public servers the user picked now all need an API key, so
   they cannot be used keyless any more. Tap-only use keeps the volume low:
   one short message per tap. MyMemory answers quota problems inside the
   reply: translatedText carries an ALL-CAPS warning and/or quotaFinished is
   true — that is never shown as a translation. */
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';
const MYMEMORY_WARNING_RE = /^(MYMEMORY WARNING|QUERY LENGTH|PLEASE SELECT|INVALID|TOO MANY REQUESTS)/i;
async function translateText(text) {
  const t = String(text || '').trim().slice(0, 500); // MyMemory has a query-length limit; chat messages are short
  if (!t) return { ok: false, error: 'empty' };
  let res;
  try {
    res = await fetchWithTimeout(MYMEMORY_URL + '?q=' + encodeURIComponent(t) + '&langpair=Autodetect|en', {}, 15000);
  } catch (e) {
    return { ok: false, error: (e && /timed out/.test(e.message || '')) ? 'timeout' : 'network' };
  }
  if (res.status === 429) return { ok: false, error: 'quota' };
  if (!res.ok) return { ok: false, error: 'bad-response' };
  let data;
  try { data = await res.json(); } catch (_) { return { ok: false, error: 'bad-response' }; }
  const out = data && data.responseData && String(data.responseData.translatedText || '').trim();
  if (data && data.quotaFinished) return { ok: false, error: 'quota' };
  if (!out) return { ok: false, error: 'empty' };
  if (MYMEMORY_WARNING_RE.test(out)) return { ok: false, error: 'quota' }; // the daily free limit (or a rejected query) came back as warning text, not a translation
  return { ok: true, text: out.slice(0, 2000) };
}

browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const answer = (promise) => { Promise.resolve(promise).then(sendResponse, (e) => sendResponse({ ok: false, error: (e && e.message) || String(e) })); return true; };
  if (msg && msg.target === 'offscreen') return undefined; // for the audio page, not for us
  if (msg && msg.type === 'kvxMergedTwitchStart' && sender.tab) { startMerged(sender.tab.id, msg.channel, msg.twitch); sendResponse({ ok: true }); return undefined;
  } else if (msg && msg.type === 'kvxMergedTwitchPing' && sender.tab) {
    // heartbeat from the tab: reconnect if the worker was restarted and lost the connection
    const c = mergedTwitch.get(sender.tab.id);
    if (!c || c.slug !== String(msg.channel || '').toLowerCase().replace(/[^a-z0-9_-]/g, '')) startMerged(sender.tab.id, msg.channel, msg.twitch);
    sendResponse({ ok: true }); return undefined;
  } else if (msg && msg.type === 'kvxMergedTwitchStop' && sender.tab) { stopMerged(sender.tab.id); sendResponse({ ok: true }); return undefined;
  } else if (msg && msg.type === 'openOptions') {
    browser.runtime.openOptionsPage(); return undefined;
  } else if (msg && msg.type === 'log' && msg.entry) {
    queue = queue.then(() => addEntry(msg.entry)).catch(() => {}); return undefined;
  } else if (msg && msg.type === 'kvxChatSummary' && msg.channel && (Array.isArray(msg.messages) || msg.extraction || Array.isArray(msg.sample))) {
    return answer(summarizeChat(String(msg.channel), { extraction: msg.extraction || null, sample: msg.sample || null, messages: msg.messages || null }, { model: msg.model, context: msg.context }));
  } else if (msg && msg.type === 'kvxTranslate' && typeof msg.text === 'string') {
    return answer(translateText(String(msg.text)));
  } else if (msg && msg.type === 'kvxViewers' && msg.slug) {
    return answer(combinedViewers(String(msg.slug), String(msg.twitch || '')).then((data) => ({ ok: true, data }), (e) => ({ ok: false, error: e.message })));
  } else if (msg && msg.type === 'channelInfo' && msg.slug) {
    return answer(fetchChannel(String(msg.slug)).then((data) => ({ ok: true, data }), (e) => ({ ok: false, error: e.message })));
  }
  return undefined;
});

browser.action.onClicked.addListener(() => {
  browser.runtime.openOptionsPage();
});

/* ---------- First-run welcome page (1.0.0, 1.2.0) ----------
   Shown once on a fresh install, and once when a major update lands
   (major/minor version change, e.g. 1.1.0 -> 1.2.0) so the user sees
   what's new. Never on a patch update, and never on browser restart
   (onInstalled doesn't fire for those). */
function parseMajorMinor(v) {
  const parts = String(v || '').split('.');
  if (parts.length < 2) return null;
  const major = parseInt(parts[0], 10), minor = parseInt(parts[1], 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) return null;
  return [major, minor];
}
function openWelcome(hash) {
  browser.tabs.create({ url: browser.runtime.getURL('welcome.html') + (hash || '') }).catch(() => {});
}
browser.runtime.onInstalled.addListener((details) => {
  if (!details) return;
  if (details.reason === 'install') { openWelcome(); return; }
  if (details.reason === 'update' && details.previousVersion) {
    let current = '';
    try { current = browser.runtime.getManifest().version; } catch (_) { /* no manifest in some contexts */ }
    const prev = parseMajorMinor(details.previousVersion);
    const cur = parseMajorMinor(current);
    if (prev && cur && (cur[0] !== prev[0] || cur[1] !== prev[1])) openWelcome('#new');
  }
});
