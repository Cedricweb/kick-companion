'use strict';
/* Kick Companion 1.2.7 — Chrome MV3 service worker (Option A).
   Thin by design: the Twitch IRC connection and emote loading live in the Kick
   tab now (twitch-merged.js, loaded by the content script), so this worker
   holds no chat state and can sleep without dropping anything. It keeps:
   diagnostics log collection, the Gemini chat-summary fetch, tap-to-translate
   (MyMemory), mention-sound coordination (the tab plays the sound; this
   worker gates it so only one tab pings), sound-preference sync, the action
   button, and the first-run welcome page.
   No channel lookup here any more: the content script fetches Kick channel
   info itself (fetchChannelLocal), where Kick's cookies are already present.
   No merged-Twitch start/stop, no tabs.onRemoved, no in-memory chat Maps. */
const api = typeof browser !== 'undefined' ? browser : chrome;
try { importScripts('defaults.js'); } catch (e) { /* defaults.js is bundled next to this file */ }

// Collects log entries from content scripts and the options page.
// Handled one at a time so several Kick tabs can't overwrite each other.
const MAX_LOG = 200;
let queue = Promise.resolve();

// Advanced diagnostics (off by default): the stored log (kvxLog) is only written
// when diagnostics.advanced is on.
let diagOn = false;
function refreshDiagFlag() {
  getSettings().then((s) => { diagOn = !!(s.diagnostics && s.diagnostics.advanced); }).catch(() => {});
}
refreshDiagFlag();
api.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.settings) refreshDiagFlag(); });

async function addEntry(entry) {
  if (!diagOn) return;
  const { kvxLog = [] } = await api.storage.local.get('kvxLog');
  const key = entry.level + '|' + entry.msg;
  const existing = kvxLog.find((e) => e.level + '|' + e.msg === key);
  if (existing && entry.level !== 'note') {
    existing.count = (existing.count || 1) + 1;
    existing.t = entry.t;
    existing.data = entry.data;
  } else {
    kvxLog.push(entry);
  }
  await api.storage.local.set({ kvxLog: kvxLog.slice(-MAX_LOG) });
}



async function getSettings() {
  const { settings } = await api.storage.local.get('settings');
  return kvxMerge(KVX_DEFAULTS, settings);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  catch (e) { throw new Error(e && e.name === 'AbortError' ? 'timed out after ' + Math.round(timeoutMs / 1000) + ' s' : (e && e.message) || String(e)); }
  finally { clearTimeout(timer); }
}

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



/* ---------- Mention sounds (1.2.6, coordinated here, played in the tab) ----------
   Firefox plays the sound from its background page (sound-bg.js). A Chrome
   MV3 service worker cannot play audio, so the split is: the tab asks
   {type:'kvxMentionSound', active} and awaits the answer; this worker applies
   the same gating as Firefox (muted / viewing chat / busy / 3 s cooldown),
   records the same outcome note, and on approval answers
   {play:true, id, volume} and marks busy. The tab then plays the sound
   itself and reports {type:'kvxSoundPlayed', ok, error}; the worker writes
   the played/failed note and clears busy. Busy also clears after 6 s in case
   the tab dies mid-play. Busy/cooldown live in memory (3 s / 6 s windows, so
   the worker sleeping between mentions loses nothing that matters); the
   outcome note persists in storage.local (kvxSoundLast) exactly as Firefox.
   Preview sounds are played by the tab directly and never reach here. */
const SOUND_COOLDOWN = 3000;
const SOUND_BUSY_TIMEOUT = 6000;
const SOUND_SYNC_KEY = 'kvxSoundPrefs';
const SOUND_PREFS = ['sound', 'soundId', 'soundVolume', 'soundWhileActive'];
let soundBusy = false, soundLastAt = 0, soundPending = null, soundToken = 0, soundBusyTimer = null;
let soundGate = Promise.resolve(); // mentions are gated one at a time, so two tabs cannot both pass the busy check

// Every mention records why it did or did not ping: shown in the Mentions tab and in the report.
async function soundNote(outcome) {
  await api.storage.local.set({ kvxSoundLast: { t: Date.now(), outcome } });
  const entry = { t: Date.now(), level: 'info', page: 'sound', msg: 'Mention sound: ' + outcome };
  queue = queue.then(() => addEntry(entry)).catch(() => {});
}

async function mentionSoundInner(active) {
  const h = (await getSettings()).highlights;
  if (!h.sound) { await soundNote('not played, sounds are muted'); return { play: false }; }
  if (active && !h.soundWhileActive) { await soundNote('not played, you were viewing chat'); return { play: false }; }
  // Never interrupt a playing sound; at most one every 3 seconds.
  if (soundBusy || Date.now() - soundLastAt < SOUND_COOLDOWN) { await soundNote('not played, another sound had just played'); return { play: false }; }
  soundLastAt = Date.now();
  soundBusy = true;
  const mine = ++soundToken;
  soundPending = { token: mine, volume: h.soundVolume };
  clearTimeout(soundBusyTimer);
  soundBusyTimer = setTimeout(() => {
    if (!soundPending || soundPending.token !== mine) return;
    soundPending = null; soundBusy = false;
    soundNote('playback failed (no reply from the tab)').catch(() => {});
  }, SOUND_BUSY_TIMEOUT);
  return { play: true, id: h.soundId, volume: h.soundVolume };
}
function mentionSound(active) {
  const run = () => mentionSoundInner(active);
  const p = soundGate.then(run, run);
  soundGate = p.catch(() => {});
  return p;
}

async function soundPlayed(msg) {
  const pending = soundPending;
  if (!pending) return undefined; // late reply after the 6 s timeout already noted the failure
  soundPending = null; soundBusy = false;
  clearTimeout(soundBusyTimer);
  await soundNote(msg && msg.ok ? 'played at ' + pending.volume + '%' : 'playback failed (' + ((msg && msg.error) || 'replaced by a preview') + ')');
  return undefined;
}

/* Sound preferences sync through chrome.storage.sync (Firefox Sync on
   Firefox). Uploaded sound files stay on the device; only these four
   preferences travel. Same guarded push/pull as Firefox sound-bg.js. */
const soundPick = (h) => Object.fromEntries(SOUND_PREFS.map((k) => [k, h[k]]));
const soundSame = (a, b) => SOUND_PREFS.every((k) => a && b && a[k] === b[k]);

async function soundFromSync(prefs) {
  if (!prefs) return;
  const s = await getSettings();
  const next = Object.assign({}, s.highlights);
  SOUND_PREFS.forEach((k) => { if (typeof prefs[k] === typeof next[k]) next[k] = prefs[k]; });
  if (soundSame(next, s.highlights)) return;
  s.highlights = next;
  await api.storage.local.set({ settings: s });
}

api.storage.onChanged.addListener(async (changes, area) => {
  try {
    if (area === 'sync' && changes[SOUND_SYNC_KEY]) await soundFromSync(changes[SOUND_SYNC_KEY].newValue);
    if (area !== 'local' || !changes.settings) return;
    // Only a real change is pushed, so a fresh install cannot overwrite synced choices with defaults.
    const before = soundPick(kvxMerge(KVX_DEFAULTS, changes.settings.oldValue).highlights);
    const after = soundPick(kvxMerge(KVX_DEFAULTS, changes.settings.newValue).highlights);
    if (soundSame(before, after)) return;
    const stored = (await api.storage.sync.get(SOUND_SYNC_KEY))[SOUND_SYNC_KEY];
    if (!soundSame(stored, after)) await api.storage.sync.set({ [SOUND_SYNC_KEY]: after });
  } catch (e) { /* sync unavailable: local settings still work */ }
});

api.storage.sync.get(SOUND_SYNC_KEY).then((o) => soundFromSync(o[SOUND_SYNC_KEY])).catch(() => {});

api.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'openOptions') {
    api.runtime.openOptionsPage();
  } else if (msg && msg.type === 'log' && msg.entry) {
    queue = queue.then(() => addEntry(msg.entry)).catch(() => {});
  } else if (msg && msg.type === 'kvxChatSummary' && msg.channel && (Array.isArray(msg.messages) || msg.extraction || Array.isArray(msg.sample))) {
    return summarizeChat(String(msg.channel), { extraction: msg.extraction || null, sample: msg.sample || null, messages: msg.messages || null }, { model: msg.model, context: msg.context });
  } else if (msg && msg.type === 'kvxTranslate' && typeof msg.text === 'string') {
    return translateText(String(msg.text));
  } else if (msg && msg.type === 'kvxMentionSound') {
    return mentionSound(!!msg.active);
  } else if (msg && msg.type === 'kvxSoundPlayed') {
    return soundPlayed(msg);
  }
  return undefined;
});

api.action.onClicked.addListener(() => {
  api.runtime.openOptionsPage();
});

/* ---------- First-run welcome page (1.0.0, 1.2.0) ----------
   Shown once on a fresh install, and once when a major update lands
   (major/minor version change, e.g. 1.1.0 -> 1.2.0) so the user sees
   what's new. Never on a patch update, and never on browser restart
   (onInstalled doesn't fire for those). Same semantics as Firefox. */
function parseMajorMinor(v) {
  const parts = String(v || '').split('.');
  if (parts.length < 2) return null;
  const major = parseInt(parts[0], 10), minor = parseInt(parts[1], 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) return null;
  return [major, minor];
}
function openWelcome(hash) {
  api.tabs.create({ url: api.runtime.getURL('welcome.html') + (hash || '') }).catch(() => {});
}
api.runtime.onInstalled.addListener((details) => {
  if (!details) return;
  if (details.reason === 'install') { openWelcome(); return; }
  if (details.reason === 'update' && details.previousVersion) {
    let current = '';
    try { current = api.runtime.getManifest().version; } catch (_) { /* no manifest in some contexts */ }
    const prev = parseMajorMinor(details.previousVersion);
    const cur = parseMajorMinor(current);
    if (prev && cur && (cur[0] !== prev[0] || cur[1] !== prev[1])) openWelcome('#new');
  }
});
