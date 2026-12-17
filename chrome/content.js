(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  // Kick removed the id "chatroom-messages" (Dec 2026), so rows are now found by structure, with several fallbacks:
  //  1. the old container id, 2. a virtualized row (data-index) that directly wraps a message block (group/message),
  //  3. a bare message block inside the chat panel, 4. rows tagged by tagFallbackRows() from the username buttons.
  const STD_MSG_SEL = '#chatroom-messages [data-index], [data-index]:has(> .group\\/message), #channel-chatroom .group\\/message:not([data-index] > .group\\/message):not(#kvx-feed *)';
  const MSG_SEL = STD_MSG_SEL + ', [data-kvx-row]';
  const LEGACY_MSG_SEL = '[data-chat-entry], .chat-entry';
  const CHAT_AREA_SEL = '#chatroom-messages, #channel-chatroom, #chatroom';
  const USER_BTN = 'button[data-prevent-expand], button.font-bold';
  const MOD_EVENT_RE = /ban(?:ned)?\b|\bunban|time(?:d)?[ -]?out|chat (?:was |has been )?cleared|clear(?:ed)? (?:the )?chat|slow ?mode|followers?[- ]only|subscribers?[- ]only|emote[- ]only|auto.?mod|(?:message|chat message).{0,60}(?:deleted|removed)|(?:deleted|removed).{0,40}\bby\b/i;
  // Kick keeps a deleted message in its row and swaps the text for a bold label such as "Deleted by a moderator".
  const URL_RE = /(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|tv|gg|io|ly|co|me|xyz|info|live|app|link|shop|store|site|online|ru|de|nl|uk|us|ai|to|cc|gl|fm|bio|page)\b(?:\/[^\s]*)?/gi;
  const DELETED_LABEL_RE = /^(?:message\s+)?(?:was\s+)?(?:deleted|removed)\b/i;
  const HEAD_RE = /^(following|recommended|for you|live channels|top categories|categories)\b/i;
  const SIDEBAR_SEL = 'aside, nav, [class*="sidebar"]';

  let S = kvxMerge(KVX_DEFAULTS, {});
  let rules = { words: [], keywords: [], users: new Set(), bots: new Set(), friends: new Set(), mention: null };
  let quietUntil = 0;
  // Chat-speed measurement for the diagnostics panel: rolling 10 s window of
  // feed arrivals, shown as messages/second. Nothing is gated on it.
  const FEED_RATE_WINDOW_MS = 10000;
  let feedRateTimes = [];
  function noteFeedArrival() {
    const now = Date.now();
    feedRateTimes.push(now);
    const cut = now - FEED_RATE_WINDOW_MS;
    while (feedRateTimes.length && feedRateTimes[0] < cut) feedRateTimes.shift();
  }
  function feedRate() {
    const now = Date.now(), cut = now - FEED_RATE_WINDOW_MS;
    while (feedRateTimes.length && feedRateTimes[0] < cut) feedRateTimes.shift();
    return feedRateTimes.length / (FEED_RATE_WINDOW_MS / 1000);
  }
  const stats = { seen: 0, noUser: 0, hidden: 0, highlighted: 0 };
  const badgeNames = new Set();

  // Kick keeps only the newest ~300 chat messages, so the data-index of the newest row stops rising
  // (each new message shifts every older one down). Identity therefore comes from content, never from the index.
  let knownCounts = new Map();   // fingerprint -> rendered rows with it, after the latest live pass
  let prevCounts = new Map();    // the same, one pass earlier
  let freshQueue = new Map();    // fingerprint -> new occurrences found by the latest pass (consumed by processEntry)
  const rowMem = new WeakMap();  // row element -> { idx, fp, user, text, deleted }
  // livePass still reconciles the complete rendered multiset (so virtualized
  // removals and duplicate fingerprints remain correct), but reuses extracted
  // message content for untouched DOM rows. Mutation records invalidate only
  // the affected row; data-index-only shifts do not require re-extracting text.
  const liveRowCache = new WeakMap();
  // (1.2.5) Duplicate diagnostics: see dupRowCheck / dupWatchRows. State only; counters live in `counters` (dup:*).
  const dupSched = new WeakSet();                              // (1.2.5) backlog rows already given the delayed 7TV hide + check
  const dupSeen = new Map();                                   // fingerprint -> { t, idx } of the last new row with that user+text
  const dupLogged = { inRowVisible: 0, inRowHidden: 0, rows: 0, ownRows: 0, feedRow: 0, ownFar: 0 }; // log samples written (capped, so spam cannot fill the report)

  // Live chat activity (for chatters/min) and the mentions list.
  const activity = [];
  let countQuietUntil = Date.now() + 2000; // ignore the chat backlog that loads with the page
  let activityStart = Date.now();
  const mentions = [];
  const MENTION_STORAGE_KEY = 'kvxMentionHistory';
  const MENTION_MAX = 100;
  const MENTION_TTL = 7 * 24 * 60 * 60 * 1000;
  let mentionSaveChain = Promise.resolve();
  let unread = 0;
  let mentionsDirty = false;

  // Session data: everything below lives in memory only and resets when the tab closes.
  const SESSION_MAX = 3000;
  const sessionLog = [];             // { t, user, text }
  const userLog = new Map();         // lowercase user -> { name, msgs: [{ t, text }] }
  const seenUsers = new Set();
  let maxIdx = -Infinity;        // highest data-index seen (diagnostics only)
  let totalMsgs = 0;
  let searchQuery = '';
  let channelInfo = null;

  // Diagnostics (read by the self-check; nothing here contains chat text or usernames).
  const loadedAt = Date.now();
  const counters = {};
  const perf = { rows: 0, total: 0, max: 0, batches: 0, batchTotal: 0, batchMax: 0, muts: 0 };
  const trail = [];
  let lastFreshAt = 0;
  let lastDeletionAt = 0;
  const modReported = new Set();
  function bump(k) { counters[k] = (counters[k] || 0) + 1; }
  function crumb(msg) {
    trail.push(new Date().toISOString().slice(11, 19) + 'Z ' + String(msg).slice(0, 120)); // UTC, same clock as the log
    if (trail.length > 80) trail.shift();
  }

  /* ---------- logging (read from the options page) ---------- */

  const RESERVED = new Set(['categories', 'browse', 'following', 'search', 'clips', 'videos', 'dashboard', 'settings', 'drops', 'campaigns', 'inventory', 'rewards', 'events', 'leaderboards', 'category', 'subscriptions', 'popout']);

  function pageKind() {
    const seg = location.pathname.split('/').filter(Boolean);
    if (seg.length === 0) return 'home';
    if (seg.includes('videos') || seg[0] === 'video') return 'video';
    if (seg.includes('clips') || seg[0] === 'clips') return 'clip';
    if (seg.length === 1 && !RESERVED.has(seg[0])) return 'channel';
    return 'other';
  }

  const logged = new Set();
  function log(level, msg, data, once) {
    const key = level + '|' + msg;
    if (level !== 'selfcheck' && level !== 'structure' && level !== 'note') crumb(level + ': ' + msg);
    if (once !== false) {
      if (logged.has(key)) return;
      logged.add(key);
    }
    try {
      const p = api.runtime.sendMessage({
        type: 'log',
        entry: { t: Date.now(), level, msg, page: pageKind(), data }
      });
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* extension was reloaded; nothing to do */ }
  }

  const guard = (name, fn) => (...args) => {
    try {
      return fn(...args);
    } catch (e) {
      bump('errors');
      crumb('error in ' + name + ': ' + e.message);
      log('error', name + ': ' + e.message, { stack: String(e.stack || '').split('\n').slice(0, 4).join(' | ') });
    }
  };

  window.addEventListener('error', (ev) => {
    if (ev.filename && (ev.filename.indexOf('moz-extension') !== -1 || ev.filename.indexOf('chrome-extension') !== -1)) {
      log('error', 'Uncaught: ' + ev.message, { where: ev.filename.split('/').pop() + ':' + ev.lineno });
    }
  });

  /* Structure descriptions for the log. These show how the page is built (tags, ids, classes,
     attribute names, link shapes) but never chat text, usernames or channel names:
     text is replaced by T(length) unless it is a known interface word. */

  const KEEP_CLASS = /chat|badge|user|name|content|entry|emote|message|sidebar|side|nav|video|player/i;
  const UI_WORDS = /^(following|recommended|for you|browse|home|show more|show less|clear all|chat|send|live|follow|subscribe|subscribed|share|about|videos|clips|schedule|events|categories|search|new|drops|more|less|close|settings|log in|login|sign up|sign in|gift|bits|emotes|rules|theater mode|fullscreen|mute|unmute|settings|quality|auto)$/i;
  const BADGE_WORDS = /moderator|subscriber|vip|\bog\b|founder|broadcaster|verified|staff|owner|sidekick/i;
  const KNOWN_SEGS = new Set(['browse', 'categories', 'category', 'following', 'videos', 'video', 'clips', 'clip',
    'chat', 'drops', 'events', 'schedule', 'about', 'search', 'dashboard', 'settings', 'subscriptions', 'popout']);

  function hrefShape(h) {
    try {
      const u = new URL(h, location.href);
      const segs = u.pathname.split('/').filter(Boolean).map((s) => (KNOWN_SEGS.has(s.toLowerCase()) ? s : ':x'));
      return (u.host !== location.host ? u.host : '') + '/' + segs.join('/');
    } catch (e) {
      return null;
    }
  }

  function classList(el, max) {
    const all = Array.from(el.classList);
    const keep = all.filter((c) => KEEP_CLASS.test(c));
    const rest = all.filter((c) => !KEEP_CLASS.test(c));
    return keep.concat(rest).slice(0, max).map((c) => c.slice(0, 32));
  }

  function attrList(el) {
    const inChat = !!el.closest(MSG_SEL) || !!el.closest(LEGACY_MSG_SEL);
    return Array.from(el.attributes).map((a) => {
      const n = a.name;
      if (n === 'class' || n === 'style' || n === 'id') return null;
      if (n === 'href') {
        const s = hrefShape(a.value);
        return s ? 'href="' + s + '"' : null;
      }
      if ((n === 'alt' || n === 'title' || n === 'aria-label') && a.value.length < 30 &&
          (inChat || BADGE_WORDS.test(a.value)) && /^(IMG|SVG|IMAGE|SPAN|DIV|BUTTON)$/i.test(el.tagName)) {
        return n + '="' + a.value + '"';
      }
      if (n === 'role' || n === 'type' || n === 'aria-live') return n + '="' + a.value.slice(0, 20) + '"';
      if (/^data-/.test(n)) {
        const safeValue = !/user|name|id|channel|stream|slug/i.test(n) && /^[a-z0-9_-]{1,20}$/i.test(a.value);
        return safeValue ? n + '="' + a.value + '"' : n;
      }
      if (/^aria-/.test(n)) return n;
      return null;
    }).filter(Boolean).slice(0, 8);
  }

  function textMark(el) {
    let t = '';
    el.childNodes.forEach((n) => { if (n.nodeType === 3) t += n.textContent; });
    t = t.replace(/\s+/g, ' ').trim();
    if (!t) return '';
    const showable = !el.closest(MSG_SEL) && !el.closest(LEGACY_MSG_SEL) &&
      ((/^(H[1-6]|BUTTON|LABEL|SUMMARY|TH)$/.test(el.tagName) && t.length < 25) || UI_WORDS.test(t));
    return showable ? ' "' + t + '"' : ' "T(' + t.length + ')"';
  }

  // opts: { maxDepth, budget: {n}, maxKids, maxClasses }
  function skel(el, depth, opts) {
    if (!el || el.nodeType !== 1) return '';
    const o = opts || {};
    const maxDepth = o.maxDepth === undefined ? 6 : o.maxDepth;
    const budget = o.budget || { n: Infinity };
    if (budget.n <= 0) return '';
    budget.n -= 1;
    const cls = classList(el, o.maxClasses || 5);
    const attrs = attrList(el);
    let line = '  '.repeat(depth) + el.tagName.toLowerCase() + (el.id ? '#' + el.id.slice(0, 40) : '') +
      (cls.length ? '.' + cls.join('.') : '') + (attrs.length ? ' [' + attrs.join(' ') + ']' : '') + textMark(el);
    if (depth < maxDepth) {
      const all = Array.from(el.children);
      const maxKids = o.maxKids || 10;
      const kids = all.slice(0, maxKids).map((k) => skel(k, depth + 1, o)).filter(Boolean);
      if (all.length > maxKids) kids.push('  '.repeat(depth + 1) + '… +' + (all.length - maxKids) + ' more siblings');
      if (kids.length) line += '\n' + kids.join('\n');
    }
    return line;
  }

  function describe(el) {
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id.slice(0, 40) : '') +
      (el.classList.length ? '.' + Array.from(el.classList).filter((c) => KEEP_CLASS.test(c)).slice(0, 4).join('.') : '');
  }

  function diagnose() {
    const kind = pageKind();
    const entries = document.querySelectorAll(MSG_SEL);
    const chatRoot = getChatRoot();
    const chatArea = document.querySelector(CHAT_AREA_SEL);
    const video = mainVideo();

    log('info', 'Diagnostics snapshot', {
      kind,
      chatEntriesFound: entries.length,
      chatRootFound: !!chatRoot,
      chatRootChildren: chatRoot ? chatRoot.children.length : 0,
      chatMode: chatMode(),
      chatAreaFound: chatArea ? describeFull(chatArea) : null,
      videoFound: !!video,
      videoLive: video ? isLive(video) : null,
      sectionsHidden: document.querySelectorAll('[data-kvx-section]').length,
      stats: Object.assign({}, stats),
      badgeLabelsSeen: Array.from(badgeNames)
    }, false);

    if (kind === 'channel') {
      if (!entries.length) {
        const cands = Array.from(document.querySelectorAll('[id*="chat" i], [class*="chat" i]')).slice(0, 12);
        const root = chatArea || cands[0];
        log('warn', 'No Kick virtualized chat rows matched', {
          selectorsTried: [STD_MSG_SEL, LEGACY_MSG_SEL, 'button[data-prevent-expand] (fallback tagging)'],
          chatArea: chatArea ? describeFull(chatArea) : 'not found',
          chatAreaChildren: chatArea ? chatArea.children.length : 0,
          chatAreaTextLength: chatArea ? (chatArea.textContent || '').trim().length : 0,
          usernameButtonsInArea: chatArea ? chatArea.querySelectorAll('button[data-prevent-expand]').length : 0,
          dataIndexElementsOnPage: document.querySelectorAll('[data-index]').length,
          groupMessageBlocksOnPage: document.querySelectorAll('.group\\/message').length,
          candidates: cands.map(describe),
          skeleton: root ? skel(root, 0, { maxDepth: 9, maxKids: 6, maxClasses: 8, budget: { n: 110 } }).split('\n').slice(0, 110).join('\n') : 'no chat-like element found'
        });
      } else {
        log('info', 'Chat entry structure sample', { skeleton: skel(entries[0], 0) });
        if (stats.seen >= 3 && stats.noUser === stats.seen) {
          log('warn', 'Username not found in any chat entry (username selector is outdated)', { skeleton: skel(entries[0], 0) });
        }
      }
      if (!video) log('warn', 'No <video> element found on channel page', {});
    }

    if (S.clutter.hideRecommended && !document.querySelector('[data-kvx-section]')) {
      const heads = new Set();
      document.querySelectorAll(SIDEBAR_SEL).forEach((side) => {
        side.querySelectorAll('*').forEach((e) => {
          const t = e.children.length ? '' : e.textContent.trim();
          if (t && UI_WORDS.test(t)) heads.add(t);
        });
      });
      log('info', 'Sidebar "Recommended" section not found', { interfaceWordsInSidebar: Array.from(heads).slice(0, 25) });
    }

    // One full structure capture per page load, once chat has had time to load.
    if (kind === 'channel') guard('captureStructure', captureStructure)(true);
  }

  /* ---------- full page structure capture ---------- */

  function chainOf(el, maxUp) {
    const out = [];
    let cur = el;
    for (let i = 0; i < maxUp && cur && cur !== document.documentElement; i++) {
      const cls = classList(cur, 8);
      out.push(cur.tagName.toLowerCase() + (cur.id ? '#' + cur.id.slice(0, 40) : '') +
        (cls.length ? '.' + cls.join('.') : '') + '  (children: ' + cur.children.length + ')');
      cur = cur.parentElement;
    }
    return out.join('\n  ↑ ');
  }

  function describeFull(el) {
    const cls = classList(el, 6);
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id.slice(0, 40) : '') + (cls.length ? '.' + cls.join('.') : '');
  }

  function scrollParent(el) {
    for (let p = el && el.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if (oy === 'auto' || oy === 'scroll') return p;
    }
    return null;
  }

  function topN(map, n) {
    return Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => k + ' ×' + v).join(', ');
  }

  function captureStructure(auto) {
    const out = {};
    const kind = pageKind();
    const all = Array.from(document.querySelectorAll('*')).slice(0, 8000);

    // Page + technology hints
    const hosts = (list, attr) => Array.from(new Set(Array.from(list).map((n) => {
      try { return new URL(n[attr], location.href).host; } catch (e) { return null; }
    }).filter(Boolean))).slice(0, 20);
    const tokens = {};
    const dataAttrs = {};
    const kw = {};
    let tailwindLike = 0;
    let totalTokens = 0;
    all.forEach((e) => {
      e.classList.forEach((c) => {
        totalTokens += 1;
        if (/^(flex|grid|px-|py-|p-|m-|mx-|my-|mt-|mb-|text-|bg-|w-|h-|gap-|items-|justify-|rounded)/.test(c)) tailwindLike += 1;
        if (/chat|badge|user|sidebar|player|video|emote|message|stream|channel|follow|recommend|banner|promo|ad-|overlay/i.test(c)) {
          tokens[c.slice(0, 40)] = (tokens[c.slice(0, 40)] || 0) + 1;
        }
      });
      Array.from(e.attributes).forEach((a) => {
        if (a.name.startsWith('data-')) dataAttrs[a.name] = (dataAttrs[a.name] || 0) + 1;
      });
    });
    out.page = {
      pageKind: kind,
      capturedAutomatically: !!auto,
      pathShape: hrefShape(location.href),
      viewport: window.innerWidth + 'x' + window.innerHeight,
      elementCount: document.querySelectorAll('*').length,
      rootElements: ['__next', '__nuxt', 'root', 'app', '__svelte'].filter((id) => document.getElementById(id)),
      frameworkMarkers: {
        nextData: !!document.getElementById('__NEXT_DATA__'),
        vueScopedAttrs: !!document.querySelector('[data-v-app]') || Object.keys(dataAttrs).some((k) => /^data-v-/.test(k)),
        angular: !!document.querySelector('[ng-version]'),
        reactRootAttr: !!document.querySelector('[data-reactroot]')
      },
      scriptHosts: hosts(document.scripts, 'src'),
      stylesheetHosts: hosts(document.querySelectorAll('link[rel="stylesheet"]'), 'href'),
      iframeHosts: hosts(document.querySelectorAll('iframe'), 'src'),
      generator: (document.querySelector('meta[name="generator"]') || {}).content || null,
      classTokens: totalTokens,
      tailwindLikeShare: totalTokens ? Math.round(100 * tailwindLike / totalTokens) + '%' : 'n/a'
    };

    // Selector probes
    const probes = ['[data-chat-entry]', '.chat-entry', '#chatroom', '#channel-chatroom', '#chatroom-messages', '#chatroom-messages [data-index]',
      '[data-index]', '.group\\/message', 'button[data-prevent-expand]', '[data-kvx-row]', STD_MSG_SEL, '[class*="chat-entry"]',
      '[class*="chat-entry-username"]', '[class*="chat-entry-content"]', '[class*="badge"]', 'aside', 'nav', 'main',
      '[class*="sidebar"]', 'video', 'iframe', '[role="log"]', '[role="list"]', '[data-testid]', 'textarea',
      '[contenteditable="true"]', '#kvx-feed .kvx-mrow-kick', '#kvx-feed .kvx-plat-kick', '#kvx-feed .kvx-plat-twitch'];
    out.selectorMatches = {};
    probes.forEach((p) => {
      try { out.selectorMatches[p] = document.querySelectorAll(p).length; } catch (e) { out.selectorMatches[p] = 'invalid'; }
    });
    out.dataAttributeNames = topN(dataAttrs, 30) || 'none';
    out.relevantClassTokens = topN(tokens, 40) || 'none';

    // Chat
    const entries = Array.from(document.querySelectorAll(MSG_SEL));
    out.chatRootFound = !!getChatRoot();
    out.chatRootChildren = getChatRoot()?.children.length || 0;
    out.chatMode = chatMode();
    out.chatArea = document.querySelector(CHAT_AREA_SEL) ? describeFull(document.querySelector(CHAT_AREA_SEL)) : 'not found';
    out.chatRowsFound = entries.length;
    if (entries.length) {
      const first = entries[0];
      out.chatEntryAncestors = chainOf(first, 12);
      out.chatRowDataIndex = first.getAttribute('data-index');
      out.chatScrollContainer = (scrollParent(first) && describeFull(scrollParent(first))) || 'none found';
      out.chatEntrySamples = [entries[0], entries[Math.floor(entries.length / 2)], entries[entries.length - 1]]
        .filter((e, i, a) => a.indexOf(e) === i)
        .map((e) => skel(e, 0, { maxDepth: 9, maxClasses: 8, budget: { n: 60 } }))
        .join('\n---\n');
    } else {
      const cands = Array.from(document.querySelectorAll('[id*="chat" i], [class*="chat" i]')).slice(0, 12);
      out.chatEntries = 'none matched';
      out.chatCandidates = cands.map(describeFull);
      const areaEl = document.querySelector(CHAT_AREA_SEL) || cands[0];
      if (areaEl) out.chatCandidateSkeleton = skel(areaEl, 0, { maxDepth: 9, maxKids: 6, maxClasses: 8, budget: { n: 110 } });
    }
    const input = document.querySelector('[contenteditable="true"], textarea');
    if (input) out.chatInput = chainOf(input, 5);

    // Player
    out.videos = Array.from(document.querySelectorAll('video')).slice(0, 3).map((v) => ({
      live: !Number.isFinite(v.duration),
      readyState: v.readyState,
      size: v.videoWidth + 'x' + v.videoHeight,
      sourceScheme: (v.currentSrc || '').split(':')[0] || 'none',
      controlsAttr: v.controls,
      ancestors: chainOf(v, 8)
    }));
    const v0 = mainVideo();
    if (v0) {
      const layers = [];
      let cur = v0.parentElement;
      for (let i = 0; i < 4 && cur; i++, cur = cur.parentElement) {
        layers.push('layer ' + (i + 1) + ' up, children: ' +
          Array.from(cur.children).slice(0, 14).map(describeFull).join(' | '));
      }
      out.playerLayers = layers.join('\n');
    }

    // Sidebar + page layout
    const side = document.querySelector('aside') || document.querySelector('nav') || document.querySelector('[class*="sidebar"]');
    out.sidebar = side ? skel(side, 0, { maxDepth: 8, maxClasses: 6, budget: { n: 140 } }) : 'no aside/nav/sidebar element found';
    out.layoutTop = skel(document.body, 0, { maxDepth: 5, maxKids: 8, maxClasses: 6, budget: { n: 140 } });

    // Keep the entry a sensible size
    Object.keys(out).forEach((k) => {
      if (typeof out[k] === 'string' && out[k].length > 9000) out[k] = out[k].slice(0, 9000) + '\n…(truncated)';
    });
    log('structure', 'Page structure capture', out, false);
    guard('selfCheck', selfCheck)();
    return true;
  }

  let diagTimer = null;
  let selfTimer = null;
  function scheduleDiagnose() {
    clearTimeout(diagTimer);
    clearTimeout(selfTimer);
    // Automatic self-check only runs with Advanced diagnostics on (options > Log).
    if (!S.diagnostics || !S.diagnostics.advanced) return;
    diagTimer = setTimeout(guard('diagnose', diagnose), 20000);
    selfTimer = setTimeout(guard('selfCheck', selfCheck), 180000);
  }

  /* ---------- helpers ---------- */

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // "/pattern/flags" lines become regexes, everything else is a case-insensitive substring.
  function compile(list) {
    return list.map((s) => {
      const m = /^\/(.+)\/([gimsuy]*)$/.exec(s);
      if (m) {
        try { return { re: new RegExp(m[1], m[2].replace('g', '')) }; } catch (e) { return null; }
      }
      return { t: s.toLowerCase() };
    }).filter(Boolean);
  }

  // Highlight keywords match whole words only ("ice" must not match "police"); letter case is ignored.
  // Muted words keep the looser compile() matching.
  function compileKeywords(list) {
    return compile(list).map((p) => {
      const word = p.re ? '' : p.t.trim();
      return p.re ? p : word && { re: new RegExp('(?<![\\p{L}\\p{M}\\p{N}_])' + escapeRe(word) + '(?![\\p{L}\\p{M}\\p{N}_])', 'iu') };
    }).filter(Boolean);
  }

  function hit(list, text) {
    const low = text.toLowerCase();
    return list.some((p) => (p.re ? p.re.test(text) : low.includes(p.t)));
  }

  // Chrome MV3: the service worker decides whether a mention may ping (mute,
  // viewing-chat, cooldown — one sound across all tabs), but it cannot play
  // audio, so this tab plays it and reports the outcome back.
  let kvxAudio = null, kvxAudioToken = 0;
  function stopMentionSound() {
    if (kvxAudio) { try { kvxAudio.pause(); } catch (_) { /* already gone */ } URL.revokeObjectURL(kvxAudio.src); kvxAudio = null; }
  }
  async function playMentionSound(id, volume) {
    stopMentionSound();
    const mine = ++kvxAudioToken;
    try {
      const custom = (await loadSounds()).find((c) => c.id === id);
      // A custom sound that is not on this device (synced choice) falls back to Digital Spark.
      const blob = custom ? await (await fetch(custom.data)).blob() : new Blob([kvxSoundWav(id)], { type: 'audio/wav' });
      if (mine !== kvxAudioToken) return { ok: false };
      const a = kvxAudio = new Audio(URL.createObjectURL(blob));
      a.volume = Math.max(0, Math.min(100, Number(volume) || 0)) / 100;
      const done = () => { if (kvxAudio === a) stopMentionSound(); };
      a.onended = done; a.onerror = done;
      await a.play();
      return { ok: true };
    } catch (e) {
      if (mine === kvxAudioToken) stopMentionSound();
      return { ok: false, error: String((e && e.name) || e) };
    }
  }
  async function requestMentionSound(active) {
    let res = null;
    try { res = await api.runtime.sendMessage({ type: 'kvxMentionSound', active }); } catch (_) { return; /* extension reloaded */ }
    if (!res || !res.play) return;
    const r = await playMentionSound(res.id, res.volume);
    send({ type: 'kvxSoundPlayed', ok: !!r.ok, error: r.error || null });
  }
  function mentionSound(row) {
    const onScreen = row.getClientRects().length > 0 || !!(feedEl && feedEl.getClientRects().length);
    const active = document.visibilityState === 'visible' && document.hasFocus() && onScreen;
    requestMentionSound(active).catch(() => {});
  }
  function send(msg) {
    try { const p = api.runtime.sendMessage(msg); if (p && p.catch) p.catch(() => {}); } catch (e) { /* extension reloaded */ }
  }

  /* ---------- chat ---------- */

  function extract(el) {
    // Current Kick chat: #chatroom-messages contains virtualized direct children
    // carrying data-index. The username/badges are grouped in .inline-flex and
    // the message body is the adjacent span with a leading-* utility class.
    const nameGroup = el.querySelector('.w-full > .inline-flex, .inline-flex');
    // Current Kick: the name group also holds a clock span, badges and the colon, so read the
    // username from its button (title attribute or text) and only fall back to the whole group.
    const nameBtn = el.querySelector('button[data-prevent-expand], button.font-bold, button[title]');
    const nameText = nameGroup ? (nameGroup.textContent || '') : '';
    const user = nameBtn
      ? ((nameBtn.getAttribute('title') || nameBtn.textContent || '').replace(/\s+/g, ' ').trim().replace(/:$/, ''))
      : nameText.replace(/\s+/g, ' ').trim().replace(/:$/, '');

    const body = el.querySelector('.w-full > span[class*="leading-"], span[class*="leading-"]');
    const legacyContent = el.querySelectorAll('[class*="chat-entry-content"]');
    let text = body ? (body.textContent || '') : legacyContent.length
      ? Array.from(legacyContent).map((n) => n.textContent).join(' ')
      : '';
    const emoteNodes = Array.from((body || el).querySelectorAll('img'));
    const emotes = emoteNodes.map((i) => i.getAttribute('alt') || i.getAttribute('data-emote-name') || '').filter(Boolean).join(',');
    if (emoteNodes.length) {
      const emoteText = emoteNodes.map((i) => i.getAttribute('alt') || i.getAttribute('data-emote-name') || '').filter(Boolean).join(' ');
      if (emoteText && !text.includes(emoteText)) text = (text + ' ' + emoteText).trim();
    }
    if (!body && !legacyContent.length) {
      const all = (el.textContent || '').replace(nameText, '');
      text = all;
    }
    text = text.replace(/\s+/g, ' ').trim();

    // Deleted message: the body carries a bold label instead of the text (structure, so viewers cannot fake it).
    let delLabel = '';
    if (body) {
      const lab = body.querySelector('span.font-semibold');
      const lt = lab ? (lab.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (lt && lt.length < 80 && DELETED_LABEL_RE.test(lt)) delLabel = lt;
      else if (body.classList.contains('text-neutral') && text.length < 80 && DELETED_LABEL_RE.test(text)) delLabel = text;
    }

    const badgeLabels = [];
    const badges = Array.from((nameGroup || el).querySelectorAll('img, svg, [class*="badge"], [aria-label], [title]'))
      .filter((n) => n !== nameBtn && !(nameBtn && nameBtn.contains(n)))
      .map((n) => {
        const t = n.querySelector && n.querySelector('title');
        const labels = [n.getAttribute('alt'), n.getAttribute('title'), n.getAttribute('aria-label'), t && t.textContent,
          n.getAttribute('data-ds-icon'), n.getAttribute('data-icon')].filter(Boolean);
        labels.forEach((l) => {
          if (l.length < 30 && badgeNames.size < 30) badgeNames.add(l);
          if (l.length < 30 && badgeLabels.length < 12) badgeLabels.push(l);
        });
        return labels.concat(typeof n.className === 'string' ? n.className : '').join(' ');
      }).join(' ').toLowerCase();

    const links = [];
    const addLink = (l) => {
      l = (l || '').trim().replace(/[.,;:!?)\]]+$/, '');
      if (l && !/^javascript:/i.test(l) && links.length < 5 && !links.some((x) => x.toLowerCase() === l.toLowerCase())) links.push(l.slice(0, 200));
    };
    if (body && !delLabel) {
      body.querySelectorAll('a[href]').forEach((a) => addLink(a.getAttribute('href')));
      (text.match(URL_RE) || []).forEach(addLink);
    }

    const spamKey = text.toLowerCase() + '|' + emotes;
    const fp = user ? user.toLowerCase() + '|' + spamKey : 's|' + spamKey;
    return {
      user, text, links, fp, delLabel, sig: (el.getAttribute('data-index') || '') + '|' + fp, badges,
      nameSrc: nameBtn ? 'button' : (nameGroup ? 'group' : 'none'),
      bodySrc: body ? 'span' : (legacyContent.length ? 'legacy' : 'fallback'),
      emoteCount: emoteNodes.length,
      badgeLabels
    };
  }

  function outermost(el) {
    let top = el;
    for (;;) {
      const up = top.parentElement && top.parentElement.closest(MSG_SEL);
      if (!up) return top;
      top = up;
    }
  }

  function clearEntry(el) {
    el.classList.remove(...Array.from(el.classList).filter((c) => c.startsWith('kvx-')));
    delete el.dataset.kvx;
    delete el.dataset.kvxWhy;
    delete el.dataset.kvxSig; // otherwise a settings change leaves rows unstyled: the re-scan would skip them
  }

  function processEntry(node) {
    const el = outermost(node);
    procFresh = false; procChanged = false;
    try { processEntryCore(el); } finally { const wasFresh = procFresh; try { mirrorKick(el, procFresh, procChanged); } catch (err) { bump('mirror:error'); } try { hideNativeDupEmotes(el); } catch (_) { bump('dup:hide-error'); } if (wasFresh) dupSchedule(el, false); else if (!dupSched.has(el)) { dupSched.add(el); dupSchedule(el, true); } }
  }

  function processEntryCore(el) {
    if (el.hasAttribute('data-kvx-preserved')) return;
    const { user, text, sig, badges, fp, delLabel, links } = extract(el);
    el.classList.add('kvx-kick-row');
    if (!user && !text) return; // not rendered yet; a later mutation will retry
    if (el.dataset.kvxSig === sig) return;

    // Kick recycles virtualized row elements. Re-process when data-index or
    // message content changes, while clearing styling from the previous occupant.
    const previousIndex = el.dataset.kvxLastIndex;
    clearEntry(el);
    procChanged = true;
    el.classList.add('kvx-kick-row'); // (1.12.26) clearEntry strips every kvx-* class, including the one added above — re-add it, or processed rows lose their marker and the self-check shows kvx "-"
    el.dataset.kvx = '1';
    el.dataset.kvxSig = sig;
    const currentIndex = el.getAttribute('data-index') || '';
    el.dataset.kvxLastIndex = currentIndex;
    stats.seen += 1;
    if (!user) stats.noUser += 1;

    const lowUser = user.toLowerCase();
    const complete = !!(user && text);
    const quiet = Date.now() < countQuietUntil;
    const idxNum = currentIndex === '' ? NaN : Number(currentIndex);
    const deleted = !!delLabel;

    // How does Kick reuse row elements? Counted here and shown in the self-check.
    const mem = rowMem.get(el);
    if (!mem) bump('row:new');
    else if (mem.idx !== idxNum) bump(mem.fp === fp ? 'row:shift' : 'row:swap');
    else if (mem.fp !== fp) bump('row:edit');

    // Live detection: consume one new occurrence found by livePass().
    let fresh = false;
    if (!deleted && text && !quiet) {
      const need = freshQueue.get(fp) || 0;
      if (need > 0) {
        fresh = true;
        if (need === 1) freshQueue.delete(fp); else freshQueue.set(fp, need - 1);
      }
    }
    procFresh = fresh;
    if (fresh) {
      lastFreshAt = Date.now();
      bump('fresh');
    }

    // Moderation: deleted rows keep their place; announcements (bans, timeouts...) are new rows without a username.
    let origText = '';
    let origLinks = [];
    if (deleted) {
      const r = handleDeletedRow(el, mem, user, delLabel, quiet);
      noteDelLabel(delLabel);
      origText = r.text;
      origLinks = r.links;
    }
    else {
      const stale = el.querySelector('[data-kvx-orig]');
      if (stale) stale.removeAttribute('data-kvx-orig');
      if (fresh && !user && text.length < 300 && MOD_EVENT_RE.test(text)) systemModNotice(el, text);
    }
    // (1.2.3) remember whether this row is a moderation announcement, so
    // mirrorKick can keep it out of the feed (it lives in the modal instead).
    let modNotice = '';
    if (!deleted && !user && text.length < 300 && MOD_EVENT_RE.test(text)) {
      const info = parseModNotice(text);
      if (info.action === 'timeout' || info.action === 'ban' || info.action === 'delete') modNotice = info.action;
    }
    rowMem.set(el, { idx: idxNum, fp, user, text: deleted ? origText : text, links: deleted ? origLinks : links, deleted, modNotice });

    if (complete && !deleted) {
      seenUsers.add(lowUser);
      if (fresh) recordMessage(user, lowUser, text, fp);
    }
    if (searchQuery && !matchesSearch(user, text)) el.classList.add('kvx-nosearch');
    const f = S.filters;
    const h = S.highlights;
    let hide = false;
    let why = '';

    if (f.enabled) {
      if (rules.users.has(lowUser)) { hide = true; why = 'muted-user'; }
      else if (f.hideBots && rules.bots.has(lowUser)) { hide = true; why = 'bot'; }
      else if (f.hideCommands && text.startsWith('!')) { hide = true; why = 'command'; }
      else if (f.hideLinks && /https?:\/\/|www\./i.test(text)) { hide = true; why = 'link'; }
      else if (hit(rules.words, text)) { hide = true; why = 'muted-word'; }
    }

    if (hide) {
      el.classList.add('kvx-hidden');
      el.dataset.kvxWhy = why;
      bump('hide:' + why);
      stats.hidden += 1;
      return;
    }

    // Mentions and keyword alerts are independent of the visual Highlights
    // master switch. That switch controls highlight styling only.

    const own = !!rules.mention && lowUser === myNameNow().toLowerCase();
    const isStreamer = /broadcaster|streamer|\bhost\b|hostbadge|owner/.test(badges);
    const isMod = /moderator|modbadge|\bmod\b/.test(badges);
    const isVip = /vip/.test(badges);
    const isFriend = rules.friends.has(lowUser);
    const kw = hit(rules.keywords, text);
    const mentionName = myNameNow();
    const plainNameMention = mentionName ? new RegExp('(^|[^a-z0-9_])' + escapeRe(mentionName) + '(?=$|[^a-z0-9_])', 'i').test(text) : false;
    const replyToMe = mentionName ? isReplyToMe(el, mentionName) : false;
    const men = !!(h.mentions && mentionName && !own && (plainNameMention || replyToMe));
    // (1.12.24) No first-time highlight on Kick rows: Kick has no first-time
    // signal, so the old session-first guess is gone. Twitch rows get it
    // instead, from Twitch's first-msg tag (see twitchFlags).

    if (h.enabled) {
      if (h.streamer && isStreamer) el.classList.add('kvx-hl-streamer');
      if (h.mods && isMod) el.classList.add('kvx-hl-mod');
      if (h.vips && isVip) el.classList.add('kvx-hl-vip');
      if (h.subs && /subscriber|founder/.test(badges)) el.classList.add('kvx-hl-sub');
      if (isFriend) el.classList.add('kvx-hl-friend');
      if (kw) el.classList.add('kvx-hl-keyword');
      if (men) el.classList.add('kvx-hl-mention');
      const hls = Array.from(el.classList).filter((c) => c.startsWith('kvx-hl-'));
      if (hls.length) stats.highlighted += 1;
      hls.forEach((c) => bump('highlight:' + c.slice(7)));
    }
    // Alerts/history are a separate feature: never gate them on Highlights.
    if (fresh && !own && (kw || men) && Date.now() > quietUntil) mentionSound(el);
    if (fresh && !own && (men || kw)) addMention(el, user, text, men ? 'mention' : 'keyword');

  }

  function recordMessage(user, lowUser, text, fp) {
    const now = Date.now();
    noteFeedArrival();
    totalMsgs += 1;
    activity.push({ t: now, user: lowUser });
    sessionLog.push({ t: now, user, text });
    if (sessionLog.length > SESSION_MAX) sessionLog.shift();
    let u = userLog.get(lowUser);
    if (!u) {
      u = { name: user, msgs: [], count: 0 };
      userLog.set(lowUser, u);
      if (userLog.size > 4000) userLog.delete(userLog.keys().next().value);
    }
    u.count += 1;
    u.msgs.push({ t: now, text: text.slice(0, 300) });
    if (u.msgs.length > 30) u.msgs.shift();
  }

  function matchesSearch(user, text) {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const from = /^from:@?(\S+)\s*(.*)$/.exec(q);
    if (from) {
      return user.toLowerCase().includes(from[1]) && (!from[2] || text.toLowerCase().includes(from[2]));
    }
    return user.toLowerCase().includes(q) || text.toLowerCase().includes(q);
  }

  function reapplySearch() {
    document.querySelectorAll(MSG_SEL).forEach((row) => {
      const el = outermost(row);
      const { user, text } = extract(el);
      el.classList.toggle('kvx-nosearch', !!searchQuery && !matchesSearch(user, text));
    });
  }

  const guardedProcess = guard('processEntry', processEntry);
  const safeProcess = (n) => {
    const t0 = performance.now();
    guardedProcess(n);
    const d = performance.now() - t0;
    perf.rows += 1;
    perf.total += d;
    if (d > perf.max) perf.max = d;
  };

  function scanChat() {
    tagFallbackRows(true);
    document.querySelectorAll(MSG_SEL).forEach((e) => safeProcess(e));
  }

  /* ---------- clutter ---------- */

  let clutterStyle = null;

  function applyCustomSelectors() {
    if (!clutterStyle) {
      clutterStyle = document.createElement('style');
      clutterStyle.id = 'kvx-clutter';
      document.documentElement.appendChild(clutterStyle);
    }
    const probe = document.createDocumentFragment();
    const valid = S.clutter.customSelectors.filter((sel) => {
      try { probe.querySelector(sel); return true; } catch (e) { return false; }
    });
    clutterStyle.textContent = valid.length
      ? valid.join(',\n') + ' { display: none !important; }'
      : '';
  }

  function countHeads(root) {
    let n = 0;
    root.querySelectorAll('*').forEach((e) => {
      if (e.children.length === 0 && e.textContent.trim().length < 40 && HEAD_RE.test(e.textContent.trim())) n += 1;
    });
    return n;
  }

  function sectionFor(heading) {
    let cur = heading;
    let best = null;
    for (let i = 0; i < 5 && cur.parentElement; i++) {
      cur = cur.parentElement;
      if (cur.matches(SIDEBAR_SEL)) break;
      if (cur.querySelector('video, #chatroom, [data-chat-entry]')) break;
      const heads = countHeads(cur);
      if (heads === 1) best = cur;
      else if (heads > 1) break;
    }
    return best;
  }

  function hideSections() {
    document.querySelectorAll('[data-kvx-section]').forEach((e) => {
      e.classList.remove('kvx-hidden');
      delete e.dataset.kvxSection;
    });
    if (!S.clutter.hideRecommended) return;
    document.querySelectorAll(SIDEBAR_SEL).forEach((side) => {
      side.querySelectorAll('*').forEach((e) => {
        if (e.children.length) return;
        const t = e.textContent.trim();
        if (t.length < 40 && /^recommended/i.test(t)) {
          const sec = sectionFor(e);
          if (sec) {
            sec.classList.add('kvx-hidden');
            sec.dataset.kvxSection = '1';
            // (1.2.0) Hide the stray line too: the row right after the
            // Recommended section holds its "Show More" / "Show Less"
            // buttons, each flanked by a 1px divider (h-px). With the
            // section gone that row is a lone horizontal line with no
            // section above it. Mark it the same way, so the restore
            // loop above brings it back when hideRecommended is off.
            hideRecommendedRow(sec);
          }
        }
      });
    });
  }

  // The row belonging to a hidden Recommended section: the next sibling(s)
  // after the section, up to the next <section> / headed block. It is the
  // "Show More" / "Show Less" row (testids
  // sidebar-show-more-recommended-*, sidebar-show-less-recommended), and
  // optionally a trailing 1px separator if it is the last thing in the
  // sidebar. Anything else is left alone — in particular the Following
  // section's own Show More row is never a sibling after Recommended.
  function hideRecommendedRow(sec) {
    const isRecRow = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const testid = (el.getAttribute && (el.getAttribute('data-testid') || '')) || '';
      const hasRecBtn = !!el.querySelector(
        '[data-testid*="recommended"], [data-testid*="Recommended"]');
      const txt = (el.textContent || '').trim();
      return hasRecBtn || /show (more|less)/i.test(txt);
    };
    const isSeparator = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.getAttribute && el.getAttribute('role') === 'separator') return true;
      if ((el.textContent || '').trim()) return false;
      return !!el.querySelector('.h-px, [class*="h-px"]') ||
        (el.className && typeof el.className === 'string' && /(^|\s)h-px(\s|$)/.test(el.className));
    };
    const markHidden = (el) => {
      el.classList.add('kvx-hidden');
      el.dataset.kvxSection = '1';
    };
    let cur = sec.nextElementSibling;
    for (let i = 0; i < 3 && cur; i++) {
      if (cur.tagName === 'SECTION') break;
      if (isRecRow(cur)) {
        markHidden(cur);
        // Trailing separator belonging to Recommended: only if it is the
        // last element in the sidebar, so it cannot belong to a section
        // that follows.
        const next = cur.nextElementSibling;
        if (next && isSeparator(next) && !next.nextElementSibling) markHidden(next);
        return;
      }
      if (isSeparator(cur)) { cur = cur.nextElementSibling; continue; }
      break;
    }
  }

  let clutterTimer = null;
  function scheduleClutter() {
    if (!S.clutter.hideRecommended) return;
    clearTimeout(clutterTimer);
    clutterTimer = setTimeout(guard('hideSections', hideSections), 400);
  }

  /* ---------- player ---------- */

  let ours = false;
  let lastTime = -1;
  let stuckSince = 0;

  function resetRate(v) {
    if (ours && v && v.playbackRate !== 1) v.playbackRate = 1;
    ours = false;
  }

  // Kick keeps several <video> elements on the page (main player, ad/preview players).
  // Pick the real one: the element with a picture, preferring #video-player, then the biggest.
  function mainVideo() {
    const vids = Array.from(document.querySelectorAll('video'));
    if (vids.length < 2) return vids[0] || null;
    const score = (v) => {
      const r = v.getBoundingClientRect();
      return (v.id === 'video-player' ? 1e9 : 0) + (v.videoWidth ? 1e6 : 0) + (v.readyState > 0 ? 1e5 : 0) + r.width * r.height / 100;
    };
    return vids.reduce((a, b) => (score(b) > score(a) ? b : a));
  }

  // Kick may expose a live HLS player with a huge finite duration (for
  // example, 2^53-ish milliseconds converted to seconds) rather than Infinity.
  // VOD/clip routes always win; on a channel route, trust explicit live stream
  // metadata first, then recognize the duration sentinel when a real player
  // has initialized. Ordinary finite VOD durations still require live evidence.
  function isLive(v) {
    if (!v) return false;
    if (/\/(videos|clips)\//.test(location.pathname) || /^\/(video|clips?)\//.test(location.pathname)) return false;
    if (v.duration === Infinity) return true;
    if (pageKind() !== 'channel') return false;
    if (channelInfo && channelInfo.live === true) return true;
    if (!Number.isFinite(v.duration)) return false;
    const duration = Number(v.duration);
    const initialized = (v.videoWidth > 0 && v.videoHeight > 0) || v.readyState > 0 || !!v.currentSrc;
    // Kick's known live sentinel is orders of magnitude beyond any plausible
    // VOD. Keep the threshold conservative so long recordings remain VODs.
    if (duration >= 86400 * 365 && initialized && !v.ended) return true;
    return !!(v.buffered && v.buffered.length);
  }

  function playerTick() {
    const p = S.player;
    if (!p.catchup) return;
    const v = mainVideo();
    if (!v || v.paused || v.ended) {
      stuckSince = 0;
      resetRate(v);
      return;
    }

    if (v.currentTime !== lastTime) {
      lastTime = v.currentTime;
      stuckSince = 0;
    } else {
      stuckSince = stuckSince || Date.now();
      if (Date.now() - stuckSince > 8000) { // (1.2.6) part of Live catch-up
        const b = v.buffered;
        if (b.length && b.end(b.length - 1) - v.currentTime > 0.5) v.currentTime = b.end(b.length - 1) - 0.5;
        log('info', 'Stall recovery triggered', { buffered: b.length }, false);
        const pr = v.play();
        if (pr && pr.catch) pr.catch(() => {});
        stuckSince = Date.now();
      }
    }

    if (!p.catchup || !isLive(v) || !v.buffered.length) {
      resetRate(v);
      return;
    }
    const end = v.buffered.end(v.buffered.length - 1);
    const ahead = end - v.currentTime;
    if (ahead > p.hardSeek) {
      log('info', 'Jumped to live edge', { aheadSeconds: Math.round(ahead) }, false);
      v.currentTime = end - 1.5;
    } else if (ahead > p.maxBuffer) {
      if (v.playbackRate === 1) {
        v.playbackRate = 1.08;
        ours = true;
        log('info', 'Started catch-up speed', { aheadSeconds: Math.round(ahead) }, false);
      }
    } else if (ahead < p.maxBuffer * 0.5) {
      resetRate(v);
    }
  }

  /* ---------- quick panel (K button in the top nav) ---------- */

  const TOGGLE_GROUPS = [
    ['Chat', [
      ['filters.enabled', 'Chat filtering'],
      ['highlights.enabled', 'Visual highlights'],
      ['chat.compact', 'Compact chat']
    ]],
    ['Filtering', [
      ['filters.hideBots', 'Hide known bots'],
      ['filters.hideCommands', 'Hide !commands'],
      ['filters.hideLinks', 'Hide messages with links']
    ]],
    ['Highlights', [
      ['highlights.mentions', '@mentions of you', 'Needs your username in All settings'],
      ['highlights.newChatters', 'Mark first-time chatters', 'Twitch only — Kick has no first-time signal']
    ]],
    ['Chat tools', [
      ['deletedMessages.enabled', 'Log deleted messages', 'In the moderation log, with the original text'],
      ['chat.moderationLog', 'Moderation log', 'Deletes, timeouts and bans move out of the feed into their own log'],
      ['chat.userLog', 'User history', 'Alt+click a message'],
      ['chat.combinedTwitchChat', 'Combined Twitch chat', 'Merge matching Twitch messages into Kick’s chat feed; read-only and off by default'],
      ['chat.twitchEvents', 'Twitch event rows', 'Subs, gifts and raids in the combined feed (moderation has its own log)'],
      ['chat.twitchColorblind', 'Colour-blind-safe Twitch names', 'High-contrast name palette and underlined names on Twitch rows'],
      ['combo.enabled', 'Emote combo (experimental)', 'Combined chat: combo badge when 10 people send the same emote in 2 seconds'],
      ['chat.collapseRepeats', 'Collapse repeated messages', 'Same message 5+ times in 10s shows once with a count'],
      ['translate.enabled', 'Tap to translate', 'Tap a message in the combined feed to translate it to English; tap again for the original (free, no key)'],
      ['summary.enabled', 'Chat summary', 'Pinned AI summary of the mood, topics and repeated questions in chat, refreshed every 2 min']
    ]],
    ['Player', [
      ['player.catchup', 'Live catch-up', 'Speeds up when behind live, jumps to live if far behind, restarts a frozen stream'],
      ['player.toolbar', 'Player toolbar', 'Hover the video']
    ]],
    ['Page', [
      ['clutter.hideRecommended', 'Hide "Recommended"'],
      ['ui.showStats', 'Stream stats overlay'],
      ['ui.hotkeys', 'Keyboard shortcuts', 'S  L  X  /  I'],
      ['ui.toasts', 'Pop-up confirmations']
    ]]
  ];

  const getP = (o, p) => p.split('.').reduce((a, k) => a[k], o);
  const setP = (o, p, v) => {
    const keys = p.split('.');
    const last = keys.pop();
    keys.reduce((a, k) => a[k], o)[last] = v;
  };

  let ui = null;

  /* mention sounds */

  async function loadSounds() {
    try { return kvxCleanSounds((await api.storage.local.get('kvxCustomSounds')).kvxCustomSounds); } catch (e) { return []; }
  }

  async function renderLastSound() {
    try {
      const last = (await api.storage.local.get('kvxSoundLast')).kvxSoundLast;
      if (ui && last) ui.root.getElementById('slast').textContent = 'Last mention (' + new Date(last.t).toTimeString().slice(0, 8) + '): ' + last.outcome;
    } catch (e) { /* extension reloaded */ }
  }

  let soundRender = 0;
  async function renderSounds() {
    const mine = ++soundRender;
    const custom = await loadSounds();
    if (!ui || mine !== soundRender) return;
    const host = ui.root.getElementById('slist');
    const all = KVX_SOUNDS.concat(custom);
    const chosen = all.some((s) => s.id === S.highlights.soundId) ? S.highlights.soundId : 'spark';
    const button = (text, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'play'; b.textContent = text; b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    host.textContent = '';
    all.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'snd';
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'kvx-sound'; radio.checked = s.id === chosen;
      radio.addEventListener('change', () => saveSoundChoice(s.id));
      label.append(radio, s.name);
      row.append(label, button('▶', 'Preview ' + s.name, () => playMentionSound(s.id, Number(ui.root.getElementById('sv').value))
        .then((r) => { if (r && r.error) flash('Could not play: ' + r.error); }, () => flash('Reload this tab and try again'))));
      if (s.data) row.append(button('×', 'Delete ' + s.name, async () => {
        await api.storage.local.set({ kvxCustomSounds: (await loadSounds()).filter((c) => c.id !== s.id) });
        if (S.highlights.soundId === s.id) saveSoundChoice('spark');
        renderSounds();
      }));
      host.appendChild(row);
    });
    ui.root.getElementById('smute').checked = !S.highlights.sound;
    renderLastSound();
  }

  /* mentions list */

  function updateBadge() {
    if (!ui) return;
    const b = ui.root.getElementById('badge');
    b.hidden = unread === 0 || ui.open;
    b.textContent = unread > 99 ? '99+' : String(unread);
    const mc = ui.root.getElementById('mcnt');
    if (mc) mc.textContent = mentions.length ? String(mentions.length) : '';
  }

  function renderMentions() {
    if (!ui) return;
    const list = ui.root.getElementById('mlist');
    list.textContent = '';
    if (!mentions.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Nothing yet';
      list.appendChild(empty);
    }
    const more = ui.root.getElementById('mmore');
    more.hidden = mentions.length <= 5;
    more.textContent = ui.allMentions ? 'Show latest 5' : 'Show all ' + mentions.length;
    mentions.slice(ui.allMentions ? 0 : -5).reverse().forEach((m) => {
      const row = document.createElement('div');
      row.className = 'm ' + m.kind + ' ' + (m.platform || 'kick');
      const time = new Date(m.t).toTimeString().slice(0, 5);
      const who = document.createElement('b');
      who.textContent = m.user || '?';
      row.append(time + ' ', who, (m.platform === 'twitch' ? ' (Twitch)' : '') + ': ' + m.text);
      row.addEventListener('click', () => {
        if (m.el && m.el.isConnected) {
          m.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          m.el.classList.add('kvx-flash');
          setTimeout(() => m.el.classList.remove('kvx-flash'), 1500);
        } else {
          flashMentionNote('This message is no longer in the current chat.');
        }
      });
      list.appendChild(row);
    });
    mentionsDirty = false;
  }

  function flashMentionNote(message) {
    if (!ui) return;
    const note = ui.root.getElementById('mention-note');
    if (!note) return;
    note.textContent = message;
    note.hidden = false;
    clearTimeout(note._timer);
    note._timer = setTimeout(() => { note.hidden = true; }, 2800);
  }

  function persistMentions() {
    const cutoff = Date.now() - MENTION_TTL;
    const serial = mentions.filter((m) => m.t >= cutoff).slice(-MENTION_MAX)
      .map(({ t, user, text, kind, channel, platform }) => ({ t, user, text, kind, channel: channel || '', platform: platform === 'twitch' ? 'twitch' : 'kick' }));
    mentionSaveChain = mentionSaveChain.then(() => api.storage.local.set({ [MENTION_STORAGE_KEY]: serial })).catch(() => {});
  }

  async function loadMentions() {
    try {
      const stored = await api.storage.local.get(MENTION_STORAGE_KEY);
      const cutoff = Date.now() - MENTION_TTL;
      const rows = Array.isArray(stored[MENTION_STORAGE_KEY]) ? stored[MENTION_STORAGE_KEY] : [];
      rows.filter((m) => m && Number.isFinite(m.t) && m.t >= cutoff && typeof m.text === 'string')
        .slice(-MENTION_MAX).forEach((m) => mentions.push({ t: m.t, user: String(m.user || '?'), text: m.text.slice(0, 200), kind: m.kind === 'mention' ? 'mention' : 'keyword', channel: String(m.channel || ''), platform: m.platform === 'twitch' ? 'twitch' : 'kick', el: null }));
      if (ui) { renderMentions(); updateBadge(); }
      if (rows.length !== mentions.length) persistMentions();
    } catch (_) {}
  }

  function addMention(el, user, text, kind, platform) {
    mentions.push({ t: Date.now(), user, text: text.slice(0, 200), kind, channel: location.pathname, platform: platform === 'twitch' ? 'twitch' : 'kick', el });
    if (mentions.length > MENTION_MAX) mentions.shift();
    persistMentions();
    unread += 1;
    mentionsDirty = true;
    if (ui) {
      if (ui.open) renderMentions();
      updateBadge();
    }
  }

  function clearMentions() {
    mentions.length = 0;
    unread = 0;
    mentionsDirty = true;
    persistMentions();
    if (ui) {
      renderMentions();
      updateBadge();
    }
  }

  /* chat rates + stats overlay */

  function chatRates() {
    const now = Date.now();
    while (activity.length && now - activity[0].t > 60000) activity.shift();
    const users = new Set();
    activity.forEach((a) => { if (a.user) users.add(a.user); });
    const elapsed = now - activityStart;
    return { chatters: users.size, msgs: activity.length, warm: elapsed < 60000 ? Math.round(elapsed / 1000) : 0 };
  }

  let statsUI = null;

  function mountStats() {
    if (!S.ui.showStats) {
      if (statsUI) {
        statsUI.host.remove();
        statsUI = null;
      }
      return;
    }
    if (statsUI) return;
    const host = document.createElement('div');
    host.id = 'kvx-stats';
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;pointer-events:none;left:12px;top:70px;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>pre{margin:0;padding:6px 8px;background:rgba(11,14,15,.78);color:#e6e6e6;' +
      'border-radius:6px;font:11px/1.45 ui-monospace,monospace;white-space:pre}</style><pre id="t"></pre>';
    document.documentElement.appendChild(host);
    statsUI = { host, pre: root.getElementById('t') };
    updateStats();
  }

  function updateStats() {
    if (!statsUI) return;
    const v = mainVideo();
    const fs = document.fullscreenElement;
    const parent = fs && fs !== v && fs.nodeType === 1 ? fs : document.documentElement;
    if (statsUI.host.parentNode !== parent) parent.appendChild(statsUI.host);

    const r = chatRates();
    const lines = [
      'Chatters/min  ' + r.chatters,
      'Messages/min  ' + r.msgs + (r.warm ? '  (warming up ' + r.warm + 's)' : ''),
      'Session msgs  ' + totalMsgs + '  (' + seenUsers.size + ' chatters)'
    ];
    if (channelInfo) {
      lines.unshift(channelInfo.live
        ? 'Uptime        ' + (channelInfo.startedAt ? fmtDur(Date.now() - channelInfo.startedAt) : '-') +
          '   Viewers ' + (channelInfo.viewers != null ? channelInfo.viewers : '-')
        : 'Channel offline');
    }
    let left = 12;
    let top = 70;
    if (v) {
      const res = v.videoWidth ? v.videoWidth + 'x' + v.videoHeight : '-';
      const buf = v.buffered.length ? (v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(1) + 's' : '-';
      let drop = '-';
      const q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality();
      if (q) {
        const pct = q.totalVideoFrames ? (100 * q.droppedVideoFrames / q.totalVideoFrames).toFixed(1) : '0.0';
        drop = q.droppedVideoFrames + ' / ' + q.totalVideoFrames + ' (' + pct + '%)';
      }
      lines.push('Resolution    ' + res, 'Buffer ahead  ' + buf, 'Dropped       ' + drop,
        'Speed         ' + v.playbackRate.toFixed(2) + 'x');
      const rect = v.getBoundingClientRect();
      if (rect.width > 0) {
        left = Math.max(4, rect.left + 8);
        top = Math.max(4, rect.top + 8);
      }
    }
    statsUI.host.style.left = left + 'px';
    statsUI.host.style.top = top + 'px';
    statsUI.pre.textContent = lines.join('\n');
  }

  // Writes only the keys this tab changed on top of what is stored now, so a stale copy in this tab (or in the options page)
  // can never overwrite another change. The storage listener then brings S back in line with what was stored.
  let savedFlat = null, saveChain = Promise.resolve();
  // Sound selection is a narrow update. Merge it into the latest stored
  // settings instead of writing a potentially stale in-memory Highlights
  // object over keywords that may have been edited in the Mentions panel.
  function saveSoundChoice(id) {
    S.highlights.soundId = id;
    saveChain = saveChain.then(async () => {
      const st = await api.storage.local.get('settings');
      const fresh = kvxMerge(KVX_DEFAULTS, st.settings);
      fresh.highlights.soundId = id;
      await api.storage.local.set({ settings: fresh });
      savedFlat = flatten(fresh, '', {});
    }).catch(() => {});
  }
  function saveSettings() {
    try {
      const cur = flatten(S, '', {});
      const base = savedFlat || flatten(KVX_DEFAULTS, '', {});
      const changed = Object.keys(cur).filter((k) => JSON.stringify(cur[k]) !== JSON.stringify(base[k]));
      savedFlat = cur;
      if (!changed.length) return;
      saveChain = saveChain.then(async () => {
        const st = await api.storage.local.get('settings');
        const fresh = kvxMerge(KVX_DEFAULTS, st.settings);
        changed.forEach((k) => { try { setP(fresh, k, cur[k]); } catch (e) { /* unknown key */ } });
        await api.storage.local.set({ settings: fresh });
      }).catch(() => {});
    } catch (e) { /* extension reloaded */ }
  }

  function refreshUI() {
    if (!ui) return;
    ui.root.querySelectorAll('input[type=checkbox][data-key]').forEach((cb) => {
      cb.checked = !!getP(S, cb.dataset.key);
    });
    const fsEl = ui.root.getElementById('fs');
    if (fsEl && ui.root.activeElement !== fsEl) { fsEl.value = String(S.chat.fontScale || 100); ui.root.getElementById('fsv').textContent = fsEl.value + '%'; }
    const svEl = ui.root.getElementById('sv');
    if (svEl && ui.root.activeElement !== svEl) {
      svEl.value = String(S.highlights.soundVolume);
      ui.root.getElementById('svv').textContent = svEl.value + '%';
    }
    ui.root.getElementById('smute').checked = !S.highlights.sound;
    ui.root.getElementById('stats').textContent =
      'Hidden ' + stats.hidden + '  ·  Highlighted ' + stats.highlighted;
    const top = Array.from(userLog.values()).sort((a, b) => b.count - a.count).slice(0, 3)
      .map((u) => u.name + ' ' + u.count).join(', ');
    ui.root.getElementById('sess').textContent = totalMsgs
      ? totalMsgs + ' msgs from ' + seenUsers.size + ' chatters' + (top ? '  ·  Top: ' + top : '')
      : 'Session: waiting for live chat';
  }

  // (1.2.0, nav gap) Fixed 32px host: the button must never stretch or
  // become a flex item that re-distributes a wide nav row.
  const UI_HOST_CSS = 'all:initial;position:relative;display:inline-flex;align-items:center;justify-content:flex-start;flex:0 0 32px;width:32px;height:32px;margin:0;padding:0;overflow:visible;';

  // (1.2.0, stray divider line) Kick puts a thin non-interactive divider
  // line between some nav items. That line can land between the K button
  // and the chest / "Claim your reward" button, looking like a stray
  // vertical line that does nothing when clicked. It is NOT inside our
  // wrapper (the wrapper holds only the K button and the anchor), so it
  // must be a sibling element next to the wrapper, or a border on an
  // element adjacent to it. Hide such a line while the K button is
  // mounted, and put it back when the button unmounts (theatre mode /
  // showButton off) — never delete it, never hide a button, and never
  // touch dividers elsewhere on the page (e.g. the left sidebar's
  // separators).
  function isDividerEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (ui && (el === ui.host || el === ui.wrap)) return false;
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return false;
    if (el.querySelector && el.querySelector('button,a,input,select,textarea')) return false;
    if ((el.textContent || '').trim()) return false;
    if (el.getAttribute && el.getAttribute('role') === 'separator') return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/(^|\s)(w-px|h-px|border-l|border-r|divide-x|divide-y)(\s|$)/.test(cls)) return true;
    if (cls.indexOf('bg-surface-fg-decorative') !== -1) return true;
    // Geometric fallback for a bare thin element (in a real browser; in jsdom
    // nav rects are stubbed to 100x40, so this simply does not fire there).
    try {
      const r = el.getBoundingClientRect();
      if (r && ((r.width > 0 && r.width <= 2 && r.height >= 16) || (r.height > 0 && r.height <= 2 && r.width >= 16))) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function hideAdjacentDividers() {
    if (!ui || !ui.wrap) return;
    if (!Array.isArray(ui.hiddenDividers)) ui.hiddenDividers = [];
    if (!Array.isArray(ui.dividerBorders)) ui.dividerBorders = [];
    // Drop entries Kick already removed from the page (re-rendered nav).
    ui.hiddenDividers = ui.hiddenDividers.filter((el) => el && el.isConnected);
    const wrap = ui.wrap;
    const candidates = [];
    const push = (el) => { if (el && candidates.indexOf(el) === -1) candidates.push(el); };
    // Inside the wrapper (between K and the anchor, if Kick ever renders one there).
    Array.from(wrap.children).forEach((c) => { if (c !== ui.host) push(c); });
    // Siblings of the wrapper (e.g. a divider inside div.relative next to it).
    push(wrap.previousElementSibling);
    push(wrap.nextElementSibling);
    // Siblings of the wrapper's parent (the div.relative) in the outer nav row.
    const parent = wrap.parentElement;
    if (parent && parent !== wrap) {
      push(parent.previousElementSibling);
      push(parent.nextElementSibling);
      Array.from(parent.children).forEach((c) => { if (c !== wrap) push(c); });
    }
    let hid = false;
    candidates.forEach((el) => {
      if (ui.hiddenDividers.indexOf(el) !== -1) return;
      if (!isDividerEl(el)) return;
      try {
        el.dataset.kvxDivider = '1';
        el.dataset.kvxDividerDisplay = el.style.display || '';
        el.style.display = 'none';
        ui.hiddenDividers.push(el);
        hid = true;
      } catch (_) { /* leave Kick's DOM alone */ }
    });
    // Border fallback: no divider element found, but the anchor carries a
    // visible right border (or the host a left border) — that border reads
    // as a line between the two buttons, since the K button now sits to
    // the RIGHT of the anchor. Neutralise it, remembering the original so
    // unmount can restore it.
    if (!hid && !ui.hiddenDividers.length) {
      try {
        const anchor = Array.from(wrap.childNodes).find((n) => n !== ui.host);
        [
          [anchor, 'borderRightWidth', 'borderRightStyle', 'borderRight'],
          [ui.host, 'borderLeftWidth', 'borderLeftStyle', 'borderLeft'],
        ].forEach(([el, wProp, sProp, cssProp]) => {
          if (!el || !el.style) return;
          if (ui.dividerBorders.some((b) => b.el === el && b.prop === cssProp)) return;
          const cs = getComputedStyle(el);
          const w = parseFloat(cs[wProp]);
          if (Number.isFinite(w) && w >= 1 && cs[sProp] && cs[sProp] !== 'none') {
            ui.dividerBorders.push({ el, prop: cssProp, value: el.style[cssProp] || '' });
            el.style[cssProp] = '0';
          }
        });
      } catch (_) { /* leave Kick's DOM alone */ }
    }
  }

  function restoreDividers() {
    if (!ui) return;
    try {
      (ui.hiddenDividers || []).forEach((el) => {
        try {
          if (el.isConnected) {
            el.style.display = el.dataset.kvxDividerDisplay || '';
            delete el.dataset.kvxDivider;
            delete el.dataset.kvxDividerDisplay;
          }
        } catch (_) { /* ignore */ }
      });
      (ui.dividerBorders || []).forEach((b) => {
        try { if (b.el && b.el.isConnected) b.el.style[b.prop] = b.value || ''; } catch (_) { /* ignore */ }
      });
    } catch (_) { /* ignore */ }
    ui.hiddenDividers = [];
    ui.dividerBorders = [];
  }

  // (1.2.0, chest<->K gap — the syncWrapperGap correction is GONE, see
  // below) The wrapper's gap is set by the VISIBLE-gap rule, derived
  // from the live geometry measured pixel by pixel from the user's
  // screenshot (2026-12-09 ~05:25, image-c4aab68b.png) — NOT from the
  // chest button's class name, and NOT from a live rect read:
  //
  //   7TV square x52-83 (32px) | chest glyph x100-115 (16px) |
  //   K square x118-149 (32px) | Get KICKs square x172-278.
  //   Square gaps: 7TV->chest 8px, chest->K 0px, K->Get KICKs 22px.
  //   Glyph distances: 7TV-square -> chest-glyph 16px,
  //   chest-glyph -> K-square 2px.
  //
  // The chest button is a 32px square with its 16px glyph centred in
  // it, so the glyph sits 8px inside the button on each side — NOT
  // 16px, and the button is NOT the 48px its next:size-12 class
  // suggests. Proof: Get KICKs sits at x172, exactly where a 32px
  // chest + 8px gaps puts it (52+32+8+32+8+32+8 = 172); a 48px chest
  // would put it at x188. The earlier 48px assumption (and the test
  // section built on it) was wrong for the live page.
  //
  // With a symmetric 8px inset, the visible distances are:
  //   7TV-square -> chest-glyph = outerGap + 8
  //   chest-glyph -> K-square   = 8 + wrapperGap
  // Those are equal exactly when wrapperGap = outerGap (8px here),
  // and K -> Get KICKs is then the outer gap too. So the visible-gap
  // rule IS the outer row gap — but it is derived from the visible
  // measurement, not assumed from it. That is the whole rule now, and
  // it is verifiable in the live DOM: wrap.style.gap reads "8px",
  // never "0px", and host margin-left reads "0px".
  //
  // Why the screenshot still looked tight even though the DOM already
  // read gap:8px / margin:0px: in that screenshot K ALONE is displaced
  // 14px left of its layout box (correct layout position x132, visual
  // box x118-149), while every other nav item is exactly at its gap-8
  // position — Get KICKs included. A wrong gap would have moved the
  // whole wrapper (and Get KICKs with it); a negative margin on K
  // would have shrunk the wrapper and moved Get KICKs too. Only a
  // visual-only offset (transform / translate / left) on the host
  // itself moves K alone without touching the layout. No current code
  // path writes such an offset, so it must be a stale inline style
  // from an older build still in the page's DOM (the browser keeps the old
  // content script running in already-open tabs until the page is
  // reloaded — re-loading the extension alone does not re-inject it).
  // ensureWrapperGap() therefore also clears any transform /
  // translate / left on the host every tick (below), so the K button
  // cannot stay displaced. That is static — no rects are read. And
  // the user must reload the Kick page itself after installing a new
  // build, or the old content script keeps running in that tab and no
  // code change in the new build can take effect there at all.
  //
  // Why the rect-based correction was removed (live failure 2026-12-09
  // ~04:58): syncWrapperGap measured the row gap from the rendered
  // layout and, when the anchor's invisible padding was wider than the
  // target, wrote wrapper gap 0px plus a negative host margin to
  // compensate. Its fallback target (Get KICKs left − wrapper right) was
  // measured against the wrapper's CURRENT width, so once the wrapper
  // was already narrow the measured "row gap" came out inflated by
  // exactly the missing gap (16px instead of 8px); need = 16 − 16 = 0,
  // so it wrote gap:0px AND margin-left:0px — and that state is a fixed
  // point: every later tick recomputes need=0 from the same corrupted
  // geometry and leaves it there (reproduced in the harness: gap 0 +
  // margin 0, stable across ticks, exactly the user's live paste). The
  // two target sources were also inconsistent (prev-side target =
  // rowGap + insetLeft, fallback = rowGap), so which branch won on a
  // given tick flipped the output, and a remount with stale rects once
  // produced gap 20px — the correction wrote whatever the rects said,
  // with no clamp. The margin half was additionally fragile: it lived
  // only as a longhand override on top of UI_HOST_CSS (margin:0), so any
  // host re-creation / setUIMode cssText reset could leave gap 0 without
  // its compensating margin. A rule that needs no rects cannot fail any
  // of those ways.
  //
  // The gap lives on the flex row that contains the wrapper — e.g.
  // div.flex.items-center.gap-2 (8px) — NOT on slot.parent, the anchor's
  // immediate parent (div.relative), which reports ~0px, and NOT on the
  // first flex ancestor found walking up: div.relative itself can be a
  // flex row with its own small column-gap (2px in one test) while
  // laying out only the wrapper. So only accept a flex ancestor that
  // actually lays out more than one nav item (≥2 element children, or a
  // direct child of <nav>); anything narrower is skipped and the walk
  // continues up. If no outer gap is readable, fall back to 8px so the
  // buttons never touch.
  function outerRowGap(fromEl) {
    try {
      let el = fromEl;
      while (el) {
        if (el.dataset && el.dataset.kvxWrap) { el = el.parentElement; continue; }
        const cs = getComputedStyle(el);
        if ((cs.display === 'flex' || cs.display === 'inline-flex')) {
          const laysOutRow = el.children.length >= 2 ||
            (el.parentElement && el.parentElement.tagName === 'NAV');
          if (laysOutRow) {
            const g = parseFloat(cs.columnGap);
            if (Number.isFinite(g) && g > 0) return g + 'px';
          }
        }
        el = el.parentElement;
      }
    } catch (_) { /* default gap */ }
    return '8px';
  }
  // Visible-gap rule as a plain static value: the wrapper gap is the
  // outer nav row's gap (8px in the user's layout), because — with the
  // measured symmetric 8px chest inset — that is exactly the value
  // that makes the visible distances equal (see the comment above:
  // 7TV-square -> chest-glyph and chest-glyph -> K-square are both
  // outerGap + 8px). Clamped so a misread row gap can never write
  // gap 0px (buttons touching) or a huge gap (K flying off): the
  // clamp only guards against a bad read, it does not change the
  // value in the user's layout (8px). No rects are read.
  function visibleWrapperGap(fromEl) {
    const row = parseFloat(outerRowGap(fromEl));
    const g = Number.isFinite(row) && row > 0 ? row : 8;
    return Math.min(24, Math.max(1, g)) + 'px';
  }
  // Plain, idempotent gap rule, applied on every placeUI() tick AFTER
  // setUIMode() (which resets the host's inline style via cssText, so
  // anything set here must come after it — and there is nothing fragile
  // to wipe any more: margin-left is always 0, part of UI_HOST_CSS).
  // Never writes gap 0px and never writes a negative margin.
  function ensureWrapperGap() {
    if (!ui || !ui.wrap || !ui.host || !ui.wrap.isConnected) return;
    const gap = visibleWrapperGap(ui.wrap.parentElement);
    if (ui.wrap.style.gap !== gap) ui.wrap.style.gap = gap;
    // (1.2.3) Overlap fix. The static gap above assumes the anchor's layout
    // box is its visible box. Live screenshot 2026-12-10: K was drawn 6px
    // ON TOP of the chest button (K 131-163, chest 105-137) — the chest's
    // visible background extends past its layout box (or K is shifted), so
    // gap:8px was not enough. Measure the real visible right edge of the
    // anchor (itself + descendants) against K's real left edge, and push K
    // right with a positive margin-left only as far as needed to leave a
    // visible gap. Relative measurement (both inside the wrapper), so it
    // does not depend on where the wrapper sits in the nav, and it is
    // computed from the margin-free position, so it cannot ratchet.
    let wantMargin = 0;
    try {
      const anchor = Array.from(ui.wrap.childNodes).find((n) => n !== ui.host && n.nodeType === 1);
      if (anchor) {
        let right = anchor.getBoundingClientRect().right;
        const kids = anchor.querySelectorAll('*');
        for (let i = 0; i < kids.length && i < 80; i++) {
          const r = kids[i].getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.right > right) right = r.right;
        }
        const curMl = parseFloat(ui.host.style.marginLeft) || 0;
        const fabEl = ui.root.querySelector('#fab');
        const inWrapEl = ui.root.querySelector('#wrap');
        // The host box and the drawn K button can differ (the live report showed the host
        // exactly 8px clear of the chest while K was drawn 14px to the left), so use the
        // button that is actually painted.
        const hostLeft = (fabEl ? fabEl.getBoundingClientRect() : ui.host.getBoundingClientRect()).left;
        const naturalLeft = hostLeft - curMl;
        const want = parseFloat(visibleWrapperGap(ui.wrap.parentElement)) || 8; // match the nav row's gap between the other buttons
        const need = want - (naturalLeft - right);
        if (Number.isFinite(need)) wantMargin = Math.min(32, Math.max(0, Math.round(need)));
        const rr = (el) => { const r = el.getBoundingClientRect(); return Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height); };
        const hcs = getComputedStyle(ui.host), acs = getComputedStyle(anchor), wcs = getComputedStyle(ui.wrap);
        ui.lastGapInfo = {
          build: (() => { try { return api.runtime.getManifest().version; } catch (e) { return '?'; } })(), fab: fabEl ? rr(fabEl) : '-', shadowWrap: inWrapEl ? rr(inWrapEl) : '-', want, anchorRight: Math.round(right), hostLeftNatural: Math.round(naturalLeft), appliedMargin: wantMargin,
          anchor: anchor.tagName.toLowerCase() + ' ' + rr(anchor) + ' mr=' + acs.marginRight + ' ml=' + acs.marginLeft + ' tf=' + acs.transform + ' flex=' + acs.flex,
          host: rr(ui.host) + ' ml=' + hcs.marginLeft + ' tf=' + hcs.transform + ' translate=' + hcs.translate + ' pos=' + hcs.position,
          wrap: rr(ui.wrap) + ' gap=' + wcs.gap + ' dir=' + wcs.flexDirection + ' tf=' + wcs.transform,
          wrapParent: ui.wrap.parentElement ? ui.wrap.parentElement.tagName.toLowerCase() + '.' + String(ui.wrap.parentElement.className).slice(0, 60) + ' ' + rr(ui.wrap.parentElement) + ' gap=' + getComputedStyle(ui.wrap.parentElement).gap : '-'
        };
      }
    } catch (_) { wantMargin = 0; }
    const mlStr = wantMargin + 'px';
    if (ui.host.style.marginLeft !== mlStr) ui.host.style.marginLeft = mlStr;
    // Clear any visual-only displacement on the host (see the comment
    // above: the live screenshot showed K's visual box 14px left of
    // its layout box, with the layout itself exactly at gap-8
    // positions). A transform / translate / left moves only the
    // visual box, so it is the only offset that can produce that
    // state — and our code never writes one, so any such inline style
    // is stale (an older build, still in the page's DOM). Clearing it
    // every tick is a no-op in normal operation (the host has none
    // of these set) and it can never move the layout, because it only
    // removes a visual offset. Static — no rects are read.
    try {
      if (ui.host.style.transform && ui.host.style.transform !== 'none') ui.host.style.transform = 'none';
      if (ui.host.style.getPropertyValue('translate')) ui.host.style.removeProperty('translate');
      if (ui.host.style.left) ui.host.style.left = '';
    } catch (_) { /* leave the host alone */ }
  }

  function unmountUI() {
    if (ui) {
      // Put back any nav divider line hidden while the button was mounted.
      restoreDividers();
      // Put the wrapped nav item back where it was, so no stray wrapper is
      // left in Kick's nav when the button goes away.
      try {
        const wrap = ui.wrap;
        if (wrap && wrap.isConnected) {
          const anchor = Array.from(wrap.childNodes).find((n) => n !== ui.host);
          if (anchor && wrap.parentNode) wrap.parentNode.insertBefore(anchor, wrap);
          if (anchor && anchor.style) {
            if (wrap.dataset.kvxMl) anchor.style.marginLeft = '';
            if (wrap.dataset.kvxMr) anchor.style.marginRight = '';
            if (wrap.dataset.kvxGrow) anchor.style.flexGrow = '';
          }
        }
      } catch (_) { /* leave Kick's DOM alone */ }
      ui.host.remove();
      // Now that the host is out, the wrapper is empty: drop it too, so no
      // stray div is left in Kick's nav.
      try {
        const wrap = ui.wrap;
        if (wrap && wrap.isConnected && !wrap.hasChildNodes()) wrap.remove();
      } catch (_) { /* leave Kick's DOM alone */ }
      ui = null;
    }
  }

  function mountUI() {
    if (!S.ui.showButton) {
      unmountUI();
      return;
    }
    if (ui) {
      refreshUI();
      return;
    }
    // (1.2.0) Nav-only: no visible nav (e.g. theatre mode hides the top bar)
    // means no K button at all — never fall back to a floating spot over the player.
    if (!navSlot()) return;

    const host = document.createElement('div');
    host.id = 'kvx-ui';
    host.style.cssText = UI_HOST_CSS;
    const root = host.attachShadow({ mode: 'open' });
    let version = '';
    try { version = api.runtime.getManifest().version; } catch (e) { /* ignore */ }
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const toggle = ([k, l, hint]) => `<label class="sw"><span class="lt">${esc(l)}${hint ? `<small>${esc(hint)}</small>` : ''}</span><input type="checkbox" data-key="${k}"><i class="track"></i></label>`;
    const groupsHtml = TOGGLE_GROUPS.map(([title, items]) => `
        <div class="g"><div class="grp">${esc(title)}</div>${items.map(toggle).join('')}</div>`).join('');
    root.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
        :host { --fg: #fff; --mut: #9c9c9d; --hair: rgba(255,255,255,.09); --hair2: rgba(255,255,255,.15);
                --kick: linear-gradient(100deg, #8dff5e 0%, #53fc18 45%, #1fae59 100%); }
        .mono, .chip { font-family: "Geist Mono", "GeistMono", ui-monospace, "SF Mono", Menlo, monospace; }
        #fab { width: 34px; height: 34px; border-radius: 50%; border: 0; cursor: pointer;
               background: #0b0c0e; color: #53fc18; font-weight: 700; font-size: 16px;
               opacity: .4; transition: opacity .15s; box-shadow: 0 0 0 1px rgba(83,252,24,.4); }
        #fab:hover, #fab.open { opacity: 1; }
        :host([data-nav]) #fab { width: 32px; height: 32px; border-radius: 6px; opacity: 1; box-shadow: none;
                                 background: #2b2f31; color: #f2f2f2; font-size: 14px; font-weight: 700;
                                 display: inline-flex; align-items: center; justify-content: center; padding: 0;
                                 transition: background .15s; }
        #fabk { width: 16px; height: 16px; display: block; flex: none; pointer-events: none; }
        :host([data-nav]) #fab:hover, :host([data-nav]) #fab.open { background: #3a3f42; opacity: 1; }
        :host([data-nav]) #fab.claim { color: #53fc18; box-shadow: none; background: #1a2b12; }
        :host([data-nav]) #badge { top: -4px; right: -4px; }
        #wrap { position: relative; flex: none; width: 32px; height: 32px; }
        :host([data-nav]) #fab { position: absolute; left: 0; top: 0; }
        #badge { position: absolute; top: -5px; right: -5px; min-width: 16px; padding: 0 4px; height: 16px;
                 border-radius: 8px; background: var(--kick); color: #111; font-size: 10px; font-weight: 700;
                 line-height: 16px; text-align: center; pointer-events: none; }
        #badge[hidden] { display: none; }
        #fab.claim { opacity: 1; color: #53fc18; box-shadow: 0 0 0 2px #53fc18; }

        #panel { position: absolute; left: 0; bottom: 42px; width: 348px; max-height: 80vh; display: flex; flex-direction: column;
                 background: rgba(9,10,12,.94); color: var(--fg); border: 1px solid var(--hair2); border-radius: 16px;
                 font-size: 13px; overflow: hidden; backdrop-filter: blur(18px) saturate(1.3);
                 box-shadow: 0 24px 70px -12px #000, 0 0 0 1px #000, inset 0 1px 0 rgba(255,255,255,.06); }
        #panel.nav { position: fixed; bottom: auto; z-index: 2147483647; }
        #panel[hidden] { display: none; }

        /* living aurora behind the header (pure CSS, 0% = full bloom) */
        .aur { position: absolute; left: 0; right: 0; top: 0; height: 150px; overflow: hidden; pointer-events: none; z-index: 0; }
        .aur i { position: absolute; top: -70px; width: 120px; height: 260px; border-radius: 50%; filter: blur(26px);
                 background: linear-gradient(180deg, #8dff5e, #53fc18 45%, #1fae59 70%, transparent);
                 transform: rotate(26deg); opacity: .5; mix-blend-mode: screen; }
        .aur i:nth-child(1) { left: -20px; animation: d1 17s ease-in-out infinite alternate, br 13s ease-in-out infinite; }
        .aur i:nth-child(2) { left: 90px; width: 80px; animation: d2 21s ease-in-out infinite alternate, br 16s ease-in-out -5s infinite; }
        .aur i:nth-child(3) { left: 190px; animation: d3 19s ease-in-out infinite alternate, br 18s ease-in-out -9s infinite; }
        .aur i:nth-child(4) { left: 290px; width: 90px; animation: d2 15s ease-in-out -3s infinite alternate, br 14s ease-in-out -2s infinite; }
        @keyframes d1 { to { translate: 26px 8px; rotate: 6deg; } }
        @keyframes d2 { to { translate: -22px 10px; rotate: -5deg; } }
        @keyframes d3 { to { translate: 20px -6px; rotate: 5deg; } }
        @keyframes br { 0%,100% { opacity: .5; scale: 1; } 50% { opacity: .28; scale: 1.08 1.03; } }
        .aur::before { content: ''; position: absolute; inset: 0; opacity: .25; mix-blend-mode: overlay;
          background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .9 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>"); }
        .aur::after { content: ''; position: absolute; inset: 0; background: linear-gradient(180deg, transparent 0%, rgba(9,10,12,.55) 55%, #090a0c 100%); }
        @media (prefers-reduced-motion: reduce) { .aur i { animation: none !important; } }

        .head, .tabs, .body, .foot { position: relative; z-index: 1; }
        .head { display: flex; align-items: center; gap: 10px; padding: 14px 12px 10px 14px; }
        .logo { width: 24px; height: 24px; border-radius: 7px; background: var(--kick); color: #0b0c0e; font-weight: 800;
                font-size: 13px; display: flex; align-items: center; justify-content: center; flex: none;
                box-shadow: 0 0 16px -2px rgba(83,252,24,.7); }
        .ttl { flex: 1; min-width: 0; font-weight: 600; font-size: 14px; line-height: 1.2; letter-spacing: -.01em; }
        .ttl small { display: block; font-weight: 400; font-size: 11px; color: rgba(255,255,255,.6); font-family: "Geist Mono", ui-monospace, monospace; }
        .ib { width: 28px; height: 28px; border: 0; border-radius: 8px; background: rgba(255,255,255,.06); color: #c9c9ca; cursor: pointer;
              font-size: 15px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; }
        .ib:hover { background: rgba(255,255,255,.14); color: #fff; }
        .tabs { display: flex; gap: 2px; margin: 0 10px; padding: 3px; border: 1px solid var(--hair); border-radius: 999px; background: rgba(0,0,0,.35); }
        .tab { position: relative; flex: 1; padding: 6px 4px; border: 0; background: transparent; color: var(--mut); cursor: pointer;
               font-size: 12px; font-weight: 500; border-radius: 999px; transition: background .15s, color .15s; }
        .tab:hover { color: #fff; }
        .tab.on { color: #fff; background: rgba(255,255,255,.12); }
        .tab .cnt { margin-left: 4px; padding: 0 5px; border-radius: 8px; background: var(--kick); color: #111; font-size: 10px; font-weight: 700; }
        .tab .cnt:empty { display: none; }
        .tab.dot::after { content: ''; position: absolute; top: 5px; right: 8px; width: 6px; height: 6px; border-radius: 50%; background: #53fc18; box-shadow: 0 0 8px #53fc18; }
        .body { flex: 1; min-height: 0; overflow: auto; padding: 10px 14px 12px; scrollbar-width: thin; scrollbar-color: #333 transparent; overscroll-behavior: contain; }
        .pane[hidden] { display: none; }
        .foot { min-height: 28px; padding: 6px 14px; border-top: 1px solid var(--hair); font-size: 11px; color: var(--mut);
                display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        #msg { color: #53fc18; }
        .chip { font-size: 10px; color: var(--mut); padding: 1px 6px; border: 1px solid var(--hair2); border-bottom-width: 2px; border-radius: 5px; background: rgba(255,255,255,.04); }

        #find { display: flex; align-items: center; gap: 8px; margin: 0 0 4px; padding: 0 10px; border: 1px solid var(--hair2); border-radius: 10px; background: rgba(0,0,0,.4); }
        #find:focus-within { border-color: #53fc18; box-shadow: 0 0 0 3px rgba(83,252,24,.16); }
        #find input { flex: 1; min-width: 0; height: 34px; border: 0; outline: 0; background: transparent; color: #fff; font-size: 13px; }
        #find input::placeholder { color: #6f7072; }
        #find svg { color: var(--mut); flex: none; }
        .grp { margin: 14px 0 3px; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--mut); font-weight: 600; }
        #nores { display: none; padding: 14px 0; text-align: center; color: var(--mut); font-size: 12px; }
        label.sw { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 12px;
                   padding: 7px 8px; margin: 0 -8px; border-radius: 9px; cursor: pointer; font-weight: 500; }
        label.sw:hover { background: rgba(255,255,255,.05); }
        .lt small { display: block; font-size: 11px; font-weight: 400; color: var(--mut); margin-top: 1px; }
        label.sw input { position: absolute; opacity: 0; pointer-events: none; }
        .track { flex: none; width: 32px; height: 19px; border-radius: 999px; background: rgba(255,255,255,.12); border: 1px solid var(--hair2); position: relative; transition: background .2s; }
        .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%;
                        background: #c9c9ca; transition: transform .2s, background .2s; }
        input:checked + .track { background: var(--kick); border-color: transparent; box-shadow: 0 0 14px -3px rgba(83,252,24,.7); }
        input:checked + .track::after { transform: translateX(13px); background: #fff; }
        input:focus-visible + .track { outline: 2px solid #53fc18; outline-offset: 2px; }

        .seg { display: flex; background: rgba(0,0,0,.4); border: 1px solid var(--hair); border-radius: 10px; padding: 3px; gap: 2px; margin: 6px 0 4px; }
        .seg button { flex: 1; padding: 6px 0; border: 0; border-radius: 7px; background: transparent; color: var(--mut);
                      font-size: 12px; font-weight: 500; cursor: pointer; }
        .seg button:hover { color: #fff; }
        .seg button.on { background: rgba(255,255,255,.14); color: #fff; box-shadow: inset 0 0 0 1px rgba(83,252,24,.55); }
        .hint { font-size: 11px; color: var(--mut); padding: 0 2px; line-height: 1.5; }
        .slider { padding: 6px 0 2px; }
        .slider .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-weight: 500; }
        .slider output { font-family: "Geist Mono", ui-monospace, monospace; font-size: 12px; color: #53fc18; }
        input[type=range] { width: 100%; accent-color: #53fc18; margin: 0; }
        #stats { margin: 14px 0 2px; font-size: 11.5px; color: var(--mut); font-family: "Geist Mono", ui-monospace, monospace; }
        #sess { font-size: 11.5px; color: var(--mut); font-family: "Geist Mono", ui-monospace, monospace; }

        .row { display: flex; gap: 6px; }
        input[type=text] { flex: 1; min-width: 0; padding: 8px 10px; font-size: 12.5px; color: #fff;
                           background: rgba(0,0,0,.4); border: 1px solid var(--hair2); border-radius: 9px; }
        input[type=text]:focus { outline: none; border-color: #53fc18; box-shadow: 0 0 0 3px rgba(83,252,24,.16); }
        /* keycap buttons */
        button.sm { padding: 7px 12px; font-size: 12px; font-weight: 500; color: #2f3031; background: #e6e6e6; border: 0; border-radius: 8px; cursor: pointer;
                    transition: transform .08s, box-shadow .08s;
                    box-shadow: 0 0 0 1px #000, 0 0 14px rgba(255,255,255,.12), 0 2px 0 #9a9a9b, 0 4px 8px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.95), inset 0 -2px 0 rgba(0,0,0,.18); }
        button.sm:hover { background: #f2f2f2; }
        button.sm:active { transform: translateY(2px); box-shadow: 0 0 0 1px #000, 0 0 10px rgba(255,255,255,.1), 0 0 0 #9a9a9b, 0 1px 3px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.8); }
        button.wide { width: 100%; margin-top: 9px; text-align: left; display: flex; align-items: center; gap: 8px; padding: 9px 12px; }
        button.wide[hidden] { display: none; }
        button.wide span { color: #6a6b6c; font-size: 11px; margin-left: auto; font-family: "Geist Mono", ui-monospace, monospace; }
        .sec { display: flex; justify-content: space-between; align-items: center; margin: 2px 0 8px; font-size: 12.5px; font-weight: 500; }
        #dlist { max-height: 300px; overflow: auto; }
        #mlist { margin-top: 6px; }
        .grp.act { display: flex; justify-content: space-between; align-items: center; }
        #mkeywords { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
        #mkeywords button, .play { border: 1px solid var(--hair2); border-radius: 999px; background: rgba(255,255,255,.06); color: #fff; font-size: 12px; padding: 4px 10px; cursor: pointer; }
        #mkeywords button:hover, .play:hover { background: rgba(255,255,255,.14); }
        .snd { display: flex; align-items: center; gap: 8px; padding: 5px 8px; margin: 0 -8px; border-radius: 9px; font-weight: 500; }
        .snd:hover { background: rgba(255,255,255,.05); }
        .snd label { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; cursor: pointer; white-space: nowrap; overflow: hidden; }
        .snd input { accent-color: #53fc18; margin: 0; }
        .m { padding: 7px 6px 7px 10px; margin-bottom: 4px; border-radius: 8px; background: rgba(255,255,255,.03); border: 1px solid var(--hair);
             border-left: 3px solid #53fc18; font-size: 12px; cursor: pointer; word-break: break-word; color: rgba(255,255,255,.88); }
        .m.mention { border-left-color: #8dff5e; }
        .m:hover { background: rgba(255,255,255,.07); }
        .m b { color: #fff; }
        .empty { font-size: 12px; color: var(--mut); padding: 12px 0; text-align: center; }
        .d { padding: 9px 10px; margin-bottom: 6px; border-radius: 10px; background: rgba(255,255,255,.03); border: 1px solid var(--hair); font-size: 12px; word-break: break-word; }
        .d.ready { border-color: rgba(83,252,24,.55); background: linear-gradient(90deg, rgba(83,252,24,.16), rgba(31,174,89,.05)); }
        .d .bar { height: 5px; margin: 6px 0; background: rgba(255,255,255,.1); border-radius: 3px; overflow: hidden; }
        .d .bar i { display: block; height: 100%; background: var(--kick); }
        .d .sub { color: var(--mut); }
        .dnote { color: #53fc18; font-size: 12px; padding: 4px 0; }
      </style>
      <div id="wrap"><button id="fab" title="Kick Companion" aria-label="Kick Companion"><svg id="fabk" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M3.4 1.5v13 M12.2 1.5L5.2 8.1 M6.9 7.2l5.6 7.3" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="miter"/></svg></button><span id="badge" hidden>0</span></div>
      <div id="panel" hidden role="dialog" aria-label="Kick Companion">
        <div class="aur" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <div class="head">
          <div class="logo">K</div>
          <div class="ttl">Kick Companion<small>${esc(version ? 'v' + version : 'Quick settings')}</small></div>
          <button class="ib" id="all" title="All settings &amp; log">&#9881;</button>
          <button class="ib" id="close" title="Close">&#10005;</button>
        </div>
        <div class="tabs" role="tablist">
          <button class="tab" id="tab-quick" data-tab="quick" role="tab">Settings</button>
          <button class="tab" id="tab-mentions" data-tab="mentions" role="tab">Mentions<span class="cnt" id="mcnt"></span></button>
          <button class="tab" id="tab-tools" data-tab="tools" role="tab">Tools</button>
        </div>
        <div class="body">
          <div class="pane" data-pane="quick">
            <div id="find"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input id="fq" type="text" placeholder="Search settings" autocomplete="off" spellcheck="false"><span class="chip">/</span></div>
            ${groupsHtml}
            <div class="g"><div class="grp">Chat text size</div><div class="slider"><div class="top"><span>Size</span><span><output id="fsv">100%</output> <button class="sm" id="fsr" title="Reset to 100%" style="padding:1px 7px">Reset</button></span></div><input type="range" id="fs" min="70" max="160" step="5" value="100"></div></div>
            <div id="nores">No setting matches.</div>
          </div>
          <div class="pane" data-pane="mentions" hidden>
            <div class="grp act"><span>Mention history</span><button class="sm" id="mclear">Clear</button></div>
            <div id="mention-note" class="hint" hidden></div>
            <div id="mlist"></div>
            <button class="sm wide" id="mmore" type="button" hidden></button>
            <div class="g"><div class="grp">Keywords</div><div class="row"><input type="text" id="mkeyword" placeholder="Add a keyword…" maxlength="60"><button class="sm" id="mkeywordadd">Add</button></div>
              <div class="hint">Keyword matches appear in the history and are highlighted in chat.</div><div id="mkeywords"></div></div>
            <div class="g"><div class="grp">Mention sounds</div>
              <label class="sw"><span class="lt">Mute mention sounds</span><input type="checkbox" id="smute"><i class="track"></i></label>
              <label class="sw"><span class="lt">Play while I’m viewing chat<small>Off: only when the chat or tab is inactive</small></span><input type="checkbox" data-key="highlights.soundWhileActive"><i class="track"></i></label>
              <div class="slider"><div class="top"><span>Volume</span><span><output id="svv">50%</output></span></div>
                <input type="range" id="sv" min="0" max="100" step="5" value="50"></div>
              <div id="slist"></div>
              <div class="hint" id="slast"></div>
              <button class="sm wide" id="supload" type="button">Upload audio…</button><input type="file" id="sfile" accept="audio/*" hidden>
              <div class="hint">Up to 1 MB per file. Uploaded files stay on this device.</div></div>
          </div>
          <div class="pane" data-pane="tools" hidden>
            <button class="sm wide" id="search">Search chat <span>this session</span></button>
            <button class="sm wide" id="modlog">Moderation log <span>this session</span></button>
            <button class="sm wide" id="export">Save chat log <span>.txt</span></button>
            <button class="sm wide" id="capture">Run self-check + capture <span>for the report</span></button>
            <div id="stats"></div><div id="sess"></div>
            <div class="grp" style="margin-top:14px">Add a note to the log</div>
            <div class="row"><input id="note" type="text" placeholder="Note for the log…" maxlength="300">
              <button class="sm" id="addNote">Add</button></div>
          </div>
        </div>
        <div class="foot"><span id="msg"></span></div>
      </div>`;

    const fab = root.getElementById('fab');
    const panel = root.getElementById('panel');
    const msg = root.getElementById('msg');
    const flash = (t) => { msg.textContent = t; setTimeout(() => { msg.textContent = ''; }, 1500); };

    ui = { host, root, panel, open: false, tab: 'quick', wrap: null, hiddenDividers: [], dividerBorders: [] };

    const setTab = (name) => {
      ui.tab = name;
      root.querySelectorAll('.tab').forEach((t) => {
        const on = t.dataset.tab === name;
        t.classList.toggle('on', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      root.querySelectorAll('.pane').forEach((pn) => { pn.hidden = pn.dataset.pane !== name; });
      root.querySelector('.body').scrollTop = 0;
      if (name === 'mentions') renderMentions();
      positionPanel();
    };
    ui.setTab = setTab;
    root.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));
    root.getElementById('close').addEventListener('click', () => setOpen(false));

    const setOpen = (open) => {
      ui.open = open;
      panel.hidden = !open;
      fab.classList.toggle('open', open);
      if (open) {
        unread = 0;
        setTab(ui.tab || 'quick');
        refreshUI();
        positionPanel();
      }
      updateBadge();
    };
    root.getElementById('mclear').addEventListener('click', clearMentions);
    root.getElementById('mmore').addEventListener('click', () => { ui.allMentions = !ui.allMentions; renderMentions(); });
    root.getElementById('search').addEventListener('click', () => { setOpen(false); openSearch(); });
    root.getElementById('modlog').addEventListener('click', () => { // (1.2.3) open the moderation log from the K panel
      setOpen(false);
      if (!feedEl || !modLogOn()) { toast(modLogOn() ? 'Turn on Combined Twitch chat to open the moderation log' : 'Moderation log is off — turn it on in Settings'); return; }
      toggleModLog(true);
    });
    root.getElementById('export').addEventListener('click', exportChat);
    ui.setOpen = setOpen;
    fab.addEventListener('click', () => setOpen(!ui.open));
    document.addEventListener('click', (e) => {
      if (ui && ui.open && !e.composedPath().includes(host)) setOpen(false);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (ui && ui.open && e.key === 'Escape') setOpen(false);
    }, true);

    root.querySelectorAll('input[type=checkbox][data-key]').forEach((cb) => {
      cb.addEventListener('change', () => {
        setP(S, cb.dataset.key, cb.checked);
        saveSettings();
        if (cb.dataset.key === 'combo.enabled' && !cb.checked) comboReset();
        if (cb.dataset.key === 'chat.combinedTwitchChat') {
          setupMergedPanel();
          refreshUI();
          flash(cb.checked ? 'Combined Twitch chat enabled' : 'Combined Twitch chat disabled');
        }
      });
    });

    const fs = root.getElementById('fs');
    const fsv = root.getElementById('fsv');
    let fsTimer = 0;
    fs.value = String(S.chat.fontScale || 100); fsv.textContent = fs.value + '%';
    fs.addEventListener('input', () => {
      fsv.textContent = fs.value + '%'; clearTimeout(fsTimer);
      fsTimer = setTimeout(() => { S.chat.fontScale = Number(fs.value); saveSettings(); applySettings(); }, 150);
    });
    root.getElementById('fsr').addEventListener('click', () => {
      fs.value = '100'; fsv.textContent = '100%'; S.chat.fontScale = 100; saveSettings(); applySettings();
    });

    const sv = root.getElementById('sv');
    const svv = root.getElementById('svv');
    let svTimer = 0;
    sv.addEventListener('input', () => {
      svv.textContent = sv.value + '%';
      clearTimeout(svTimer);
      svTimer = setTimeout(() => { S.highlights.soundVolume = Number(sv.value); saveSettings(); }, 150);
    });
    root.getElementById('smute').addEventListener('change', (e) => { S.highlights.sound = !e.target.checked; saveSettings(); });
    const sfile = root.getElementById('sfile');
    root.getElementById('supload').addEventListener('click', () => sfile.click());
    sfile.addEventListener('change', async () => {
      const f = sfile.files[0];
      sfile.value = '';
      if (!f) return;
      if (f.size > KVX_SOUND_MAX_BYTES) { flash('File is larger than 1 MB'); return; }
      if (!/^(audio\/|video\/(ogg|webm)|application\/ogg)/.test(f.type) || !new Audio().canPlayType(f.type)) { flash('This browser cannot play that file'); return; }
      try {
        const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
        const list = await loadSounds();
        let item = list.find((c) => c.data === data);
        if (!item) { item = { id: 'c_' + Date.now().toString(36), name: f.name.slice(0, 60), data }; list.push(item); await api.storage.local.set({ kvxCustomSounds: list }); }
        saveSoundChoice(item.id); renderSounds(); flash('Sound added');
      } catch (e) { flash('Could not save that file'); }
    });
    renderSounds();

    function renderMentionKeywords() {
      const host = root.getElementById('mkeywords');
      if (!host) return;
      host.textContent = '';
      (Array.isArray(S.highlights.keywords) ? S.highlights.keywords : []).forEach((word) => {
        const chip = document.createElement('button');
        chip.className = 'sm'; chip.type = 'button'; chip.textContent = word + ' ×';
        chip.title = 'Remove keyword ' + word;
        chip.addEventListener('click', () => {
          S.highlights.keywords = S.highlights.keywords.filter((x) => x.toLowerCase() !== word.toLowerCase());
          saveSettings(); applySettings(); renderMentionKeywords();
        });
        host.appendChild(chip);
      });
    }
    root.getElementById('mkeywordadd').addEventListener('click', () => {
      const input = root.getElementById('mkeyword');
      const word = input.value.trim();
      if (!word) return;
      if (!S.highlights.keywords.some((x) => x.toLowerCase() === word.toLowerCase())) S.highlights.keywords.push(word);
      input.value = ''; saveSettings(); applySettings(); renderMentionKeywords(); flash('Keyword added');
    });
    root.getElementById('mkeyword').addEventListener('keydown', (e) => { if (e.key === 'Enter') root.getElementById('mkeywordadd').click(); });
    ui.renderKeywords = renderMentionKeywords;
    renderMentionKeywords();

    // Settings search: hides non-matching switches and empty groups.
    const fq = root.getElementById('fq');
    const applyFind = () => {
      const q = fq.value.trim().toLowerCase();
      let shown = 0;
      root.querySelectorAll('[data-pane="quick"] .g').forEach((g) => {
        const title = (g.querySelector('.grp') || { textContent: '' }).textContent.toLowerCase();
        const labels = g.querySelectorAll('label.sw');
        let any = false;
        if (labels.length) {
          labels.forEach((l) => {
            const ok = !q || title.includes(q) || l.textContent.toLowerCase().includes(q);
            l.style.display = ok ? '' : 'none';
            any = any || ok;
          });
        } else any = !q || g.textContent.toLowerCase().includes(q);
        g.style.display = any ? '' : 'none';
        if (any) shown += 1;
      });
      root.getElementById('nores').style.display = shown ? 'none' : 'block';
    };
    fq.addEventListener('input', applyFind);
    ['keydown', 'keyup', 'keypress'].forEach((ev) => fq.addEventListener(ev, (e) => {
      e.stopPropagation(); // keep Kick's hotkeys from firing while typing
    }));

    const note = root.getElementById('note');
    const addNote = () => {
      const text = note.value.trim();
      if (!text) return;
      log('note', text, undefined, false);
      note.value = '';
      flash('Added to log');
    };
    root.getElementById('addNote').addEventListener('click', addNote);
    note.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keep Kick's hotkeys from firing while typing
      if (e.key === 'Enter') addNote();
    });
    note.addEventListener('keyup', (e) => e.stopPropagation());
    note.addEventListener('keypress', (e) => e.stopPropagation());

    root.getElementById('capture').addEventListener('click', () => {
      if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics in All settings first'); return; }
      guard('captureStructure', captureStructure)(false);
      flash('Captured + self-check. See All settings');
    });

    root.getElementById('all').addEventListener('click', () => {
      try {
        const p = api.runtime.sendMessage({ type: 'openOptions' });
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* ignore */ }
    });

    placeUI();
    refreshUI();
    renderMentions();
    updateBadge();
  }

  /* The K button lives inside Kick's top navigation bar (next to the 7TV button).
     Kick re-renders the bar now and then, so the tick below puts it back; if there is
     no bar on the page (e.g. theatre mode hides it) there is no button at all —
     (1.2.0) the old floating bottom-left fallback over the player is removed.
     (1.2.0, nav gap) The button is never inserted as a new flex item in a wide
     nav row: Kick's nav uses space-between / a flex spacer, so a new item in
     the row pushes the next button to the far end and leaves a wide gap.
     navSlot therefore returns the nav item the button sits next to (the
     anchor); placeUI wraps the anchor and the button together in a tight
     inline-flex wrapper that takes the anchor's exact slot, so the nav's
     flex distribution is exactly as it was without the K button. The K
     button sits to the RIGHT of the anchor inside the wrapper, and the
     wrapper's gap is the visible-gap value (see visibleWrapperGap /
     ensureWrapperGap): in the user's layout that is the outer nav
     row's gap (8px), which is exactly the value that makes the
     visible distances on both sides of the chest equal — the chest
     button is a 32px square with a 16px glyph centred in it (8px
     inset each side, measured live 2026-12-09), so 7TV-square ->
     chest-glyph and chest-glyph -> K-square are both outerGap + 8px.
     A rect-based correction of that gap (syncWrapperGap) was tried
     and REMOVED: it measured the row gap from the rendered layout,
     and once the wrapper was already narrow it measured the gap
     inflated by exactly the missing amount and wrote gap:0px +
     margin-left:0px into the live DOM — a state it then recomputed
     every tick and never left (live failure 2026-12-09 ~04:58). The
     rule now is plain and needs no rects: wrapper gap =
     visibleWrapperGap(), host margin-left = 0, and any transform /
     translate / left on the host is cleared (see ensureWrapperGap,
     applied on every placeUI() tick after setUIMode) — the live
     screenshot showed K's visual box 14px left of its layout box
     with the layout itself exactly at gap-8 positions, which only a
     visual-only offset can produce.
     (1.2.0) It used to sit to the LEFT, but
     Kick's chest icon is drawn as two separate white shapes with a gap —
     a thin vertical bar on the left plus the main gift box — and that left
     bar looked like a weird line between the K button and the chest.
     (1.2.0) The anchor is the LAST of the 7TV button and the chest /
     "Claim your reward" button in DOM order within the nav, so K sits
     after BOTH of them, immediately before "Get KICKs". Anchoring on 7TV
     first put K after 7TV but before the chest when both were present
     ([7TV] [K] [chest] in the user's screenshot) — 7TV loads later than
     the first DOM paste, so the earlier tests never saw both together. */
  function navSlot() {
    // Kick renders more than one <nav> (one is hidden), so only use a spot that is really on screen.
    const shown = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    // (1.2.3) The slot's "parent" is the nav row holding the slot. Once
    // placeUI has wrapped the anchor, the anchor's parentElement is our
    // kvxWrap wrapper — returning it as the parent would make placeUI's
    // already-placed check (wrap.parentNode === slot.parent) compare the
    // nav row against the wrapper, which can never pass, so every 1s tick
    // fell through to the re-wrap path and re-moved the host — and removing
    // the host (which holds the open K panel in its shadow DOM) resets the
    // panel's scroll to the top. Unwrap one level so the parent is the row.
    const slotFor = (el) => {
      if (!el || !el.parentElement) return null;
      let parent = el.parentElement;
      if (parent.dataset && parent.dataset.kvxWrap && parent.parentElement) parent = parent.parentElement;
      return { parent, anchor: el };
    };
    const navs = Array.from(document.querySelectorAll('nav')).filter(shown);
    for (const nav of navs) {
      // querySelectorAll returns document order, so the last candidate is
      // whichever of 7TV / chest comes later in the nav row.
      const cands = Array.from(nav.querySelectorAll('[class*="seventv-kick-settings-module"], button[aria-label="Claim your reward"]')).filter(shown);
      const last = cands[cands.length - 1];
      if (last) { const s = slotFor(last); if (s) return s; }
    }
    for (const nav of navs) {
      const link = Array.from(nav.querySelectorAll('a[href="/following"]')).find(shown);
      if (link) { const s = slotFor(link); if (s) return s; }
    }
    // Last resort: sit next to a real nav button, never as the first child of
    // the wide row itself — that put the button at the far left of the row
    // with the rest of the nav pushed to the far right (the gap in 1.2.0).
    for (const nav of navs) {
      const row = Array.from(nav.children).reverse().find((c) => c.tagName === 'DIV' && shown(c) && c.querySelector('button,a'));
      if (!row) continue;
      const btn = Array.from(row.querySelectorAll('button,a')).find(shown);
      if (btn) { const s = slotFor(btn); if (s) return s; }
    }
    return null;
  }

  function setUIMode(inNav) {
    if (!ui) return;
    ui.inNav = inNav;
    ui.host.toggleAttribute('data-nav', inNav);
    // (1.2.0) Nav-only: the button is always in the nav. There is no floating mode.
    ui.host.style.cssText = UI_HOST_CSS;
    ui.panel.classList.toggle('nav', inNav);
    if (ui.open) positionPanel();
  }

  function placeUI() {
    if (!ui) return;
    const slot = navSlot();
    if (!slot) {
      // (1.2.0) No visible nav (e.g. theatre mode): unmount the button instead of
      // floating it over the player. The 1s tick re-mounts it when the nav returns.
      unmountUI();
      return;
    }
    const anchor = slot.anchor;
    // Anchor changed since the button was placed (e.g. 7TV loaded after K
    // was placed on the chest, or the chest appeared after K was placed on
    // 7TV — the live [7TV] [K] [chest] case): the old wrapper holds the
    // wrong anchor, so the fast path below would never fire. Unwrap it
    // first — put its anchor back in its slot, restore any hidden divider,
    // drop the old wrapper — then fall through and wrap the new anchor.
    // The host inside the old wrapper is detached with it but is still
    // our element and is re-inserted into the new wrapper below.
    if (ui.wrap && ui.wrap.isConnected && !ui.wrap.contains(anchor)) {
      try {
        restoreDividers();
        const oldWrap = ui.wrap;
        const oldAnchor = Array.from(oldWrap.childNodes).find((n) => n !== ui.host);
        if (oldAnchor && oldWrap.parentNode) oldWrap.parentNode.insertBefore(oldAnchor, oldWrap);
        if (oldAnchor && oldAnchor.style) {
          if (oldWrap.dataset.kvxMl) oldAnchor.style.marginLeft = '';
          if (oldWrap.dataset.kvxMr) oldAnchor.style.marginRight = '';
          if (oldWrap.dataset.kvxGrow) oldAnchor.style.flexGrow = '';
        }
        oldWrap.remove();
        ui.wrap = null;
      } catch (_) { /* leave Kick's DOM alone */ }
    }
    // Already placed: the host sits in our wrapper with the current anchor,
    // and the wrapper sits where the anchor used to sit. The host must be
    // immediately AFTER the anchor — if an older build left it before the
    // anchor, move it to the right now.
    if (ui.wrap && ui.wrap.isConnected && ui.wrap.contains(anchor) &&
        ui.host.parentNode === ui.wrap && ui.wrap.parentNode === slot.parent) {
      if (ui.host.previousSibling !== anchor) ui.wrap.insertBefore(ui.host, anchor.nextSibling);
      hideAdjacentDividers();
      if (!ui.inNav) setUIMode(true);
      ensureWrapperGap();
      return;
    }
    // Reuse the wrapper the anchor already lives in (e.g. the nav came back
    // after theatre mode), otherwise build a tight one around it.
    let wrap = null;
    if (anchor.parentElement && anchor.parentElement.dataset && anchor.parentElement.dataset.kvxWrap) {
      wrap = anchor.parentElement;
    } else {
      wrap = document.createElement('div');
      wrap.dataset.kvxWrap = '1';
      // (1.2.0, even spacing) The gap inside the wrapper (K <-> anchor)
      // is the visible-gap value — see visibleWrapperGap(), which
      // derives it from the measured visible geometry (8px in the
      // user's layout: the outer row gap, which is exactly the value
      // that makes the visible distances on both sides of the chest
      // equal). A hardcoded 16px was only a stopgap and made the
      // spacing uneven.
      const gap = visibleWrapperGap(slot.parent);
      wrap.style.cssText = 'all:initial;display:inline-flex;align-items:center;gap:' + gap + ';flex:0 0 auto;width:auto;height:auto;margin:0;padding:0;';
      // The wrapper takes the anchor's exact slot in the nav: any auto margin
      // or flex-grow the anchor had (e.g. margin-left:auto pushing it to the
      // far right) moves to the wrapper, so the nav layout does not shift.
      try {
        const cs = getComputedStyle(anchor);
        if (cs.marginLeft === 'auto') { wrap.style.marginLeft = 'auto'; anchor.style.marginLeft = '0'; wrap.dataset.kvxMl = '1'; }
        if (cs.marginRight === 'auto') { wrap.style.marginRight = 'auto'; anchor.style.marginRight = '0'; wrap.dataset.kvxMr = '1'; }
        const grow = parseFloat(cs.flexGrow);
        if (Number.isFinite(grow) && grow > 0) { wrap.style.flexGrow = String(grow); anchor.style.flexGrow = '0'; wrap.dataset.kvxGrow = '1'; }
      } catch (_) { /* keep the anchor's own styles */ }
      slot.parent.insertBefore(wrap, anchor);
      wrap.appendChild(anchor);
    }
    // The host goes immediately AFTER the anchor inside the wrapper,
    // so the nav order is [anchor] [K] [next nav item]. Only move it when
    // it is not already there: moving it every tick removes the host from
    // the document and puts it back, which resets the open panel's scroll
    // to the top in a real browser (see navSlot's slotFor note).
    if (ui.host.parentNode !== wrap || ui.host.previousSibling !== anchor) {
      if (anchor.nextSibling) wrap.insertBefore(ui.host, anchor.nextSibling);
      else wrap.appendChild(ui.host);
    }
    ui.wrap = wrap;
    hideAdjacentDividers();
    if (!ui.inNav) setUIMode(true);
    ensureWrapperGap();
  }

  function positionPanel() {
    if (!ui || !ui.inNav) return;
    const panel = ui.panel;
    const r = ui.host.getBoundingClientRect();
    const w = panel.offsetWidth || 310;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 18));
    const top = r.bottom + 8;
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.style.maxHeight = Math.max(160, window.innerHeight - top - 12) + 'px';
    // If a parent bar has a transform/filter, "fixed" is relative to it; correct by the measured offset.
    const pr = panel.getBoundingClientRect();
    if (Math.abs(pr.left - left) > 1 || Math.abs(pr.top - top) > 1) {
      panel.style.left = (left - (pr.left - left)) + 'px';
      panel.style.top = (top - (pr.top - top)) + 'px';
    }
  }

  /* ---------- shared overlay helpers ---------- */

  function makeHost(id, css) {
    const host = document.createElement('div');
    host.id = id;
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;' + (css || '');
    return { host, root: host.attachShadow({ mode: 'open' }) };
  }

  const SHARED_CSS = `
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    button { padding: 4px 8px; font-size: 12px; color: #e6e6e6; background: #222a2d;
             border: 1px solid #2a3033; border-radius: 6px; cursor: pointer; }
    button:hover { background: #2c3639; }
    input[type=text] { width: 100%; padding: 5px 7px; font-size: 13px; color: #e6e6e6;
                       background: #0b0e0f; border: 1px solid #2a3033; border-radius: 6px; }
    .card { background: #14181a; color: #e6e6e6; border: 1px solid #2a3033; border-radius: 10px;
            box-shadow: 0 6px 24px #0008; font-size: 12px; }`;

  const hostParent = () => {
    const fs = document.fullscreenElement;
    return fs && fs.nodeType === 1 && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
  };

  let toastUI = null;
  let toastTimer = null;
  function toast(text) {
    if (S.ui.toasts === false) return;
    if (!toastUI) {
      const { host, root } = makeHost('kvx-toast', 'left:50%;bottom:90px;transform:translateX(-50%);pointer-events:none;');
      root.innerHTML = '<style>' + SHARED_CSS + '#t{padding:8px 14px;background:rgba(11,14,15,.92);color:#53fc18;' +
        'border:1px solid #53fc1844;border-radius:8px;font-size:13px;font-weight:600}</style><div id="t"></div>';
      toastUI = { host, el: root.getElementById('t') };
    }
    const parent = hostParent();
    if (toastUI.host.parentNode !== parent) parent.appendChild(toastUI.host);
    toastUI.el.textContent = text;
    toastUI.host.style.display = '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastUI.host.style.display = 'none'; }, 1800);
  }

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

  function channelSlug() {
    const seg = location.pathname.split('/').filter(Boolean);
    if (seg[0] === 'popout' && seg[1]) return seg[1].toLowerCase();
    return pageKind() === 'channel' ? seg[0].toLowerCase() : '';
  }

  /* ---------- chat search ---------- */

  let searchUI = null;

  function positionSearch() {
    if (!searchUI) return;
    const root = getChatRoot();
    const r = root ? root.getBoundingClientRect() : null;
    const w = r && r.width > 120 ? Math.min(340, r.width - 16) : 300;
    searchUI.host.style.width = w + 'px';
    searchUI.host.style.top = (r && r.height > 0 ? Math.max(4, r.top + 6) : 70) + 'px';
    searchUI.host.style.left = (r && r.width > 0 ? Math.max(4, r.left + 8) : 12) + 'px';
  }

  function renderSearchResults() {
    if (!searchUI) return;
    const list = searchUI.root.getElementById('res');
    list.textContent = '';
    const q = searchQuery.trim();
    if (!q) {
      searchUI.root.getElementById('count').textContent = 'Type to search this session. Use from:name to match a user.';
      return;
    }
    const hits = [];
    for (let i = sessionLog.length - 1; i >= 0 && hits.length < 40; i--) {
      const m = sessionLog[i];
      if (matchesSearch(m.user, m.text)) hits.push(m);
    }
    searchUI.root.getElementById('count').textContent = hits.length
      ? 'Newest ' + hits.length + (hits.length === 40 ? '+' : '') + ' matches this session'
      : 'No matches in ' + sessionLog.length + ' captured messages';
    hits.forEach((m) => {
      const row = document.createElement('div');
      row.className = 'r';
      const b = document.createElement('b');
      b.textContent = m.user;
      row.append(new Date(m.t).toTimeString().slice(0, 8) + ' ', b, ': ' + m.text);
      list.appendChild(row);
    });
  }

  function setSearch(q) {
    searchQuery = q;
    reapplySearch();
    renderSearchResults();
  }

  function closeSearch() {
    if (searchUI) searchUI.host.style.display = 'none';
    if (searchQuery) setSearch('');
    if (searchUI) searchUI.root.getElementById('q').value = '';
  }

  function openSearch(prefill) {
    crumb('search opened');
    if (!searchUI) {
      const { host, root } = makeHost('kvx-search');
      root.innerHTML = '<style>' + SHARED_CSS + `
        .card { padding: 8px; }
        #count { margin: 6px 0 2px; opacity: .65; }
        #res { max-height: 220px; overflow: auto; }
        .r { padding: 3px 2px; border-top: 1px solid #2a3033; word-break: break-word; }
        .r b { color: #53fc18; }
        .top { display: flex; gap: 6px; }
        .top input { flex: 1; }</style>
        <div class="card"><div class="top"><input id="q" type="text" placeholder="Search chat (Esc to close)" maxlength="120">
        <button id="x">Close</button></div><div id="count"></div><div id="res"></div></div>`;
      const q = root.getElementById('q');
      q.addEventListener('input', () => setSearch(q.value));
      ['keydown', 'keyup', 'keypress'].forEach((t) => q.addEventListener(t, (e) => {
        e.stopPropagation();
        if (t === 'keydown' && e.key === 'Escape') closeSearch();
      }));
      root.getElementById('x').addEventListener('click', closeSearch);
      searchUI = { host, root };
    }
    const parent = hostParent();
    if (searchUI.host.parentNode !== parent) parent.appendChild(searchUI.host);
    searchUI.host.style.display = '';
    positionSearch();
    const q = searchUI.root.getElementById('q');
    if (typeof prefill === 'string') {
      q.value = prefill;
      setSearch(prefill);
    } else renderSearchResults();
    q.focus();
  }

  /* ---------- user history popup (Alt+click a chat message) ---------- */

  let userUI = null;

  function addToList(path, value) {
    const list = getP(S, path);
    const v = value.trim().toLowerCase();
    if (!list.some((x) => x.trim().toLowerCase() === v)) {
      list.push(value);
      saveSettings();
    }
  }

  function showUser(name, x, y) {
    crumb('user popup opened');
    const low = name.toLowerCase();
    const u = userLog.get(low);
    if (!userUI) {
      const { host, root } = makeHost('kvx-user');
      root.innerHTML = '<style>' + SHARED_CSS + `
        .card { width: 300px; padding: 10px; }
        h4 { margin: 0 0 2px; font-size: 14px; color: #53fc18; word-break: break-all; }
        #meta { opacity: .65; margin-bottom: 6px; }
        #msgs { max-height: 200px; overflow: auto; margin-bottom: 8px; }
        .r { padding: 3px 0; border-top: 1px solid #2a3033; word-break: break-word; }
        .r span { opacity: .55; margin-right: 4px; }
        .btns { display: flex; gap: 6px; flex-wrap: wrap; }</style>
        <div class="card"><h4 id="n"></h4><div id="meta"></div><div id="msgs"></div>
        <div class="btns"><button id="mute">Mute user</button><button id="friend">Highlight user</button>
        <button id="find">Search</button><button id="close">Close</button></div></div>`;
      root.getElementById('close').addEventListener('click', () => { userUI.host.style.display = 'none'; });
      userUI = { host, root, name: '' };
      document.addEventListener('click', (e) => {
        if (userUI && userUI.host.style.display !== 'none' && !e.altKey && !e.composedPath().includes(userUI.host)) {
          userUI.host.style.display = 'none';
        }
      }, true);
    }
    userUI.name = name;
    const r = userUI.root;
    r.getElementById('n').textContent = name;
    r.getElementById('meta').textContent = u
      ? u.count + ' message' + (u.count === 1 ? '' : 's') + ' this session'
      : 'Nothing captured from this user yet (only messages seen live are kept)';
    const box = r.getElementById('msgs');
    box.textContent = '';
    if (u) u.msgs.slice().reverse().forEach((m) => {
      const d = document.createElement('div');
      d.className = 'r';
      const t = document.createElement('span');
      t.textContent = new Date(m.t).toTimeString().slice(0, 8);
      d.append(t, m.text);
      box.appendChild(d);
    });
    r.getElementById('mute').onclick = () => { addToList('filters.mutedUsers', name); toast('Muted ' + name); userUI.host.style.display = 'none'; };
    r.getElementById('friend').onclick = () => { addToList('highlights.users', name); toast('Highlighting ' + name); userUI.host.style.display = 'none'; };
    r.getElementById('find').onclick = () => { userUI.host.style.display = 'none'; openSearch('from:' + name); };
    const parent = hostParent();
    if (userUI.host.parentNode !== parent) parent.appendChild(userUI.host);
    userUI.host.style.display = '';
    userUI.host.style.left = Math.max(4, Math.min(x, window.innerWidth - 320)) + 'px';
    userUI.host.style.top = Math.max(4, Math.min(y, window.innerHeight - 340)) + 'px';
  }

  function onAltClick(e) {
    if (!e.altKey || !S.chat.userLog || !(e.target instanceof Element)) return;
    const row = e.target.closest(MSG_SEL);
    if (!row) return;
    const { user } = extract(outermost(row));
    if (!user) return;
    e.preventDefault();
    e.stopPropagation();
    showUser(user, e.clientX + 8, e.clientY + 8);
  }

  /* ---------- chat export ---------- */

  function exportChat() {
    if (!sessionLog.length) {
      toast('No messages captured yet');
      return;
    }
    const slug = channelSlug() || 'kick';
    const lines = sessionLog.map((m) => '[' + new Date(m.t).toISOString().replace('T', ' ').slice(0, 19) + '] ' + m.user + ': ' + m.text);
    saveBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/plain' }), slug + '-chat-' + stamp() + '.txt');
    toast('Saved ' + sessionLog.length + ' messages');
  }

  /* ---------- player: screenshot, live edge ---------- */

  function goLive() {
    const v = mainVideo();
    if (!v || !isLive(v) || !v.buffered.length) {
      toast('Nothing to jump to');
      return;
    }
    v.currentTime = v.buffered.end(v.buffered.length - 1) - 0.5;
    const pr = v.play();
    if (pr && pr.catch) pr.catch(() => {});
    toast('Jumped to live');
    crumb('jumped to live edge');
  }

  function screenshot() {
    const v = mainVideo();
    if (!v || !v.videoWidth) {
      toast('No video to capture');
      return;
    }
    try {
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob((b) => {
        if (!b) {
          toast('Capture failed');
          return;
        }
        crumb('screenshot saved ' + b.size + ' bytes');
        saveBlob(b, (channelSlug() || 'kick') + '-' + stamp() + '.png');
        toast('Screenshot saved');
      }, 'image/png');
    } catch (e) {
      toast('Capture blocked by the page');
      log('warn', 'Screenshot failed: ' + e.message, {});
    }
  }

  /* ---------- player toolbar (appears when the mouse moves over the video) ---------- */


  let tb = null;
  let tbShownAt = 0;

  function unmountToolbar() {
    if (tb) {
      tb.host.remove();
      tb = null;
    }
  }

  function mountToolbar() {
    crumb('toolbar mounted');
    const root0 = makeHost('kvx-toolbar', 'top:0;right:0;');
    const { host, root } = root0;
    root.innerHTML = '<style>' + SHARED_CSS + `
      #wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
      #bar { display: flex; gap: 4px; padding: 4px; background: rgba(11,14,15,.85); border: 1px solid #2a3033;
             border-radius: 8px; opacity: 0; pointer-events: none; transition: opacity .2s; }
      #bar.show { opacity: 1; pointer-events: auto; }
      </style>
      <div id="wrap"><div id="bar">
        <button id="snap" title="Save a screenshot of the video (S)">Snap</button>
        <button id="live" title="Jump to the live edge (L)">Live</button></div>
        </div></div>`;
    tb = { host, root, bar: root.getElementById('bar') };

    root.getElementById('snap').addEventListener('click', screenshot);
    root.getElementById('live').addEventListener('click', () => { feedResume(); goLive(); });
  }


  function positionToolbar(v) {
    const r = v.getBoundingClientRect();
    if (r.width < 200) return false;
    const parent = hostParent();
    if (tb.host.parentNode !== parent) parent.appendChild(tb.host);
    // (1.2.5) No toolbar on the minimized (mini) player: it sits over the X (close) button in the top-right corner. The mini player is the one that
    // floats on any page that is not a channel page, or a small video on a channel page.
    if (pageKind() !== 'channel' || r.width < 480) return false;
    tb.host.style.top = Math.max(4, r.top + 8) + 'px';
    tb.host.style.right = Math.max(4, window.innerWidth - r.right + 8) + 'px';
    tb.host.style.left = 'auto';
    tb.host.style.transform = '';
    return true;
  }

  function onMouseMove(e) {
    if (!tb) return;
    const v = mainVideo();
    if (!v) return;
    const r = v.getBoundingClientRect();
    if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
      if (positionToolbar(v)) {
        tbShownAt = Date.now();
        tb.bar.classList.add('show');
      }
    }
  }

  function playerUiTick() {
    const v = mainVideo();
    if (!v) {
      unmountToolbar();
      return;
    }
    if (!S.player.toolbar) {
      unmountToolbar();
      return;
    }
    if (!tb) mountToolbar();
    if (tb.bar.classList.contains('show')) {
      if (!positionToolbar(v)) tb.bar.classList.remove('show'); // went to the mini player
      if (Date.now() - tbShownAt > 2500) tb.bar.classList.remove('show');
    }
  }

  /* ---------- hotkeys ---------- */

  function onKeyDown(e) {
    if (!S.ui.hotkeys || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.composedPath()[0];
    // Typing (including sliders, which are INPUTs, and selects, where a
    // letter jumps to an option) always wins. Escape is never handled
    // here, so panel Escape-to-close keeps working.
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // (1.2.7) no hotkeys while one of our panels/popups is open: S used to
    // screenshot behind the K panel. Swallow the hotkey keys so Kick's own
    // shortcuts do not fire behind the panel either.
    const panelOpen = (ui && ui.open) || feedDiagOpen || modLogOpen || feedEditing ||
      (searchUI && searchUI.host.isConnected && searchUI.host.style.display !== 'none') ||
      (userUI && userUI.host.isConnected && userUI.host.style.display !== 'none');
    if (panelOpen && k.length === 1 && 'sli/'.includes(k)) {
      e.stopPropagation();
      if (k === '/') e.preventDefault(); // no browser quick-find behind the panel
      return;
    }
    // (1.2.7) a focused button/slider owns the keyboard: pressing S with a
    // slider or button focused must not screenshot.
    if (t && (t.tagName === 'BUTTON' || (t.getAttribute && t.getAttribute('role') === 'slider'))) return;
    if ('sli/'.includes(k) && k.length === 1) { bump('key:' + k); crumb('hotkey ' + k); }
    if (k === 's' && mainVideo()) screenshot();
    else if (k === 'l' && (feedPaused || mainVideo())) { if (feedPaused) feedResume(); if (mainVideo()) goLive(); } // (1.2.4) L also resumes a paused combined feed
    else if (k === 'i') {
      S.ui.showStats = !S.ui.showStats;
      saveSettings();
    } else if (k === '/' && getChatRoot()) {
      e.preventDefault();
      openSearch();
    } else return;
    if (k !== '/') e.stopPropagation();
  }

  /* ---------- stream info (fetched in this tab) ---------- */

  let infoAt = 0;
  /* Chrome MV3 (Option A): the Kick channel lookup used to live in the background;
     the background is now a service worker, so this fetch runs in the Kick tab
     itself, where Kick's cookies are already present. Same shape as the old
     background fetchChannel. */
  function parseChannelStart(v) {
    if (!v) return null;
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(' ', 'T') + 'Z';
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  async function fetchChannelLocal(slug) {
    const key = String(slug || '').toLowerCase();
    const res = await fetch('https://kick.com/api/v2/channels/' + encodeURIComponent(key), { credentials: 'include', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const ls = j && j.livestream;
    return {
      slug: key,
      name: (j && j.user && j.user.username) || slug,
      live: !!ls,
      viewers: ls ? ls.viewer_count : null,
      title: ls ? ls.session_title : null,
      category: ls && ls.categories && ls.categories[0] ? ls.categories[0].name : null,
      startedAt: ls ? parseChannelStart(ls.created_at || ls.start_time) : null,
      followers: Number.isFinite(Number(j && (j.followers_count != null ? j.followers_count : j.followersCount))) ? Number(j.followers_count != null ? j.followers_count : j.followersCount) : null,
      avatar: (j && j.user && (j.user.profile_pic || j.user.profilePic)) || null,
      userId: (j && j.user && j.user.id) || (j && j.user_id) || null,
      channelId: (j && j.id) || null,
      chatroomId: (j && j.chatroom && j.chatroom.id) || null,
      verified: !!(j && j.verified),
      language: ls && ls.language ? String(ls.language) : null,
      mature: !!(ls && ls.is_mature),
      thumbnail: (() => { const th = ls && ls.thumbnail; if (!th) return null; const u = typeof th === 'string' ? th : (th.url || th.src || String(th.srcset || '').split(' ')[0]); return /^https:\/\//.test(u || '') ? u : null; })()
    };
  }

  function refreshChannelInfo() {
    const slug = channelSlug();
    if (!slug || !S.ui.showStats || Date.now() - infoAt < 30000) return;
    infoAt = Date.now();
    fetchChannelLocal(slug).then((data) => { channelInfo = data; }).catch(() => { channelInfo = null; });
  }

  /* ---------- combined viewers: Kick's "17,162 watching" line gets "(Kick + Twitch)" ---------- */
  let cvData = null, cvSlug = '', cvAt = 0, cvLabel = null, cvEl = null, cvError = '';
  let cvValue = null, cvTarget = null, cvRaf = 0; // the number on screen, where it is heading, the running animation
  // Kick's own word "watching" below the player. Chat is skipped, and so are copies Kick keeps hidden for other screen sizes.
  const cvVisible = (n) => !!(n.parentElement && n.parentElement.getClientRects().length);
  function cvFindLabel() {
    if (cvLabel && cvLabel.isConnected && /^\s*watching\s*$/i.test(cvLabel.textContent) && cvVisible(cvLabel)) return cvLabel;
    cvLabel = null;
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walk.nextNode())) {
      if (!/^\s*watching\s*$/i.test(n.nodeValue) || !cvVisible(n) || n.parentElement.closest('#channel-chatroom, #kvx-feed')) continue;
      cvLabel = n; break;
    }
    return cvLabel;
  }
  // for the report: what came back and whether the total is on screen (no page text)
  function cvDiag() {
    return { combinedChat: !!S.chat.combinedTwitchChat, answered: !!cvData, twitch: cvData ? cvData.twitch : null, kickApi: cvData ? cvData.kick : null, error: cvError || '-', labelFound: !!(cvLabel && cvLabel.isConnected), shown: cvEl && cvEl.isConnected ? cvEl.textContent : '-' };
  }
  function cvHide() {
    cancelAnimationFrame(cvRaf);
    cvValue = cvTarget = null;
    if (cvEl) cvEl.remove();
  }
  const cvPaint = (n) => { cvValue = n; if (cvEl) cvEl.textContent = '(' + n.toLocaleString('en-US') + ')'; };
  // counts from the old total to the new one over a second, slowing down at the end
  function cvCountTo(total) {
    if (total === cvTarget) return;
    cvTarget = total;
    cancelAnimationFrame(cvRaf);
    if (cvValue == null || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) { cvPaint(total); return; }
    const from = cvValue, start = performance.now();
    const step = (now) => {
      const k = Math.min(1, Math.max(0, (now - start) / 1000));
      cvPaint(Math.round(from + (total - from) * (1 - Math.pow(1 - k, 3))));
      if (k < 1) cvRaf = requestAnimationFrame(step);
    };
    cvRaf = requestAnimationFrame(step);
  }
  function cvRender() {
    const slug = mergedChannel();
    const label = slug && slug === cvSlug && S.chat.combinedTwitchChat && cvData && cvData.twitch != null ? cvFindLabel() : null;
    if (!label) { cvHide(); return; }
    // the label may have its own element; the total goes before that element, right after the number
    const box = label.parentElement;
    const at = box.childNodes.length === 1 ? box : label;
    const prev = cvEl && at.previousSibling === cvEl ? cvEl.previousSibling : at.previousSibling;
    const shown = prev ? String(prev.textContent).replace(/[,\s]/g, '') : '';
    const kick = /^\d+$/.test(shown) ? Number(shown) : cvData.kick;
    if (kick == null) { cvHide(); return; }
    if (!cvEl) {
      cvEl = document.createElement('span'); cvEl.setAttribute('data-kvx-viewers', '1');
      cvEl.style.cssText = 'color:#fff;font-weight:700;margin:0 .25em;font-variant-numeric:tabular-nums;';
    }
    cvCountTo(kick + cvData.twitch);
    if (at.previousSibling !== cvEl) at.parentNode.insertBefore(cvEl, at);
  }
  function cvTick() {
    const slug = mergedChannel();
    if (slug !== cvSlug) { cvSlug = slug; cvData = null; cvAt = 0; cvLabel = null; cvHide(); }
    if (slug && S.chat.combinedTwitchChat && Date.now() - cvAt >= 30000) {
      cvAt = Date.now();
      try {
        // Chrome: the Twitch module runs in this tab, so ask it directly
        // (Firefox sends a kvxViewers message to its background page).
        const p = (typeof KvxMerged !== 'undefined' && KvxMerged.combinedViewers)
          ? KvxMerged.combinedViewers(slug, twitchOverrideFor(slug))
          : Promise.reject(new Error('Twitch module not loaded'));
        p.then((data) => { if (slug === cvSlug) { cvData = data || null; cvError = data ? '' : 'no reply'; cvRender(); } })
          .catch((e) => { if (slug === cvSlug) { cvData = null; cvError = String((e && e.message) || e); cvRender(); } });
      } catch (e) { /* extension reloaded */ }
    }
    cvRender();
  }

  const fmtDur = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = (n) => String(n).padStart(2, '0');
    return Math.floor(s / 3600) + ':' + p(Math.floor((s % 3600) / 60)) + ':' + p(s % 60);
  };

  function resetSession() {
    sessionLog.length = 0;
    userLog.clear();
    seenUsers.clear();
    twitchSeenUsers.clear();
    diagReset();
    knownCounts = new Map();
    prevCounts = new Map();
    freshQueue = new Map();
    maxIdx = -Infinity;
    lastDeletionAt = 0;
    modReported.clear();
    modSentAt.clear();
    vanished = [];
    prevOrder = [];
    totalMsgs = 0;
    channelInfo = null;
    infoAt = 0;
    if (searchQuery) closeSearch();
  }

  /* ---------- self-check: one structured snapshot of every feature, for the report ---------- */

  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
  };

  function flatten(o, pre, out) {
    Object.keys(o).forEach((k) => {
      const v = o[k];
      const p = pre ? pre + '.' + k : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, p, out);
      else out[p] = v;
    });
    return out;
  }

  function settingsDiff() {
    const a = flatten(S, '', {});
    const b = flatten(KVX_DEFAULTS, '', {});
    const d = {};
    Object.keys(a).forEach((k) => {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) d[k] = (k === 'summary.geminiKey') ? '(set, hidden)' : a[k]; // (1.12.31) never print secrets into a report: the Gemini key was leaking here via settingsChangedFromDefaults
    });
    return d;
  }

  function selfCheck() {
    const kind = pageKind();
    const now = Date.now();
    const health = [];
    const ok = (m) => health.push('OK    ' + m);
    const warn = (m) => health.push('WARN  ' + m);
    const fail = (m) => health.push('FAIL  ' + m);
    const info = (m) => health.push('INFO  ' + m);
    const out = { health };
    const uptime = Math.round((now - loadedAt) / 1000);
    // (1.2.6) A background tab, a session that has only just started, or a stream that is not playing (offline channel) explains a silent chat by itself.
    // Those cases are an INFO line, not a WARN. A WARN means something looks wrong while you are actually watching.
    const quietReason = document.hidden ? 'this tab is in the background' : uptime < 120 ? 'the page only just loaded' : (() => { const mv = mainVideo(); return !(mv && !mv.paused && !mv.ended && mv.readyState >= 3) ? 'the stream is not playing (channel offline or paused)' : ''; })();

    // ----- chat -----
    const root = getChatRoot();
    const rows = Array.from(document.querySelectorAll(MSG_SEL));
    let withUser = 0;
    let withText = 0;
    let viaButton = 0;
    let maxRowIdx = -1;
    let hiddenWithHeight = 0;
    let noUserRow = null;
    let systemRows = 0;
    const badgeKinds = {};
    const emoteOnly = { n: 0 };
    const perRow = rows.map((r) => {
      const el = outermost(r);
      const x = extract(el);
      const idx = Number(el.getAttribute('data-index'));
      if (x.user) withUser += 1;
      else {
        systemRows += 1; // dividers, event banners: rows without a username button
        if (!noUserRow) noUserRow = skel(el, 0, { maxDepth: 8, maxClasses: 8, budget: { n: 40 } });
      }
      if (x.text) withText += 1;
      if (x.nameSrc === 'button') viaButton += 1;
      if (!x.text && x.emoteCount) emoteOnly.n += 1;
      if (Number.isFinite(idx) && idx > maxRowIdx) maxRowIdx = idx;
      x.badgeLabels.forEach((l) => { const k = l.replace(/\d+/g, 'N'); badgeKinds[k] = (badgeKinds[k] || 0) + 1; });
      const h = el.getBoundingClientRect().height;
      if (el.classList.contains('kvx-hidden') && h > 1) hiddenWithHeight += 1;
      return {
        idx: el.getAttribute('data-index'),
        user: x.user.length + ' chars (' + x.nameSrc + ')',
        text: x.text.length + ' chars (' + x.bodySrc + ')',
        emotes: x.emoteCount,
        badges: x.badgeLabels.join(' | ') || '-',
        kvx: Array.from(el.classList).filter((c) => c.startsWith('kvx-')).join(' ') || '-',
        why: el.dataset.kvxWhy || '-',
        height: Math.round(h),
        style: (el.getAttribute('style') || '').slice(0, 90) || '-'
      };
    });
    const step = Math.max(1, Math.floor(perRow.length / 10));
    out.chat = {
      rootFound: !!root,
      mode: chatMode(),
      rootIs: root ? describeFull(root) : null,
      rows: rows.length,
      withUser,
      systemRows,
      withText,
      userViaButton: viaButton,
      emoteOnlyRows: emoteOnly.n,
      maxRenderedIndex: maxRowIdx,
      trackedMaxIndex: Number.isFinite(maxIdx) ? maxIdx : null,
      scroll: root ? { top: Math.round(root.scrollTop), height: root.scrollHeight, view: root.clientHeight,
        atBottom: root.scrollHeight - root.scrollTop - root.clientHeight < 40 } : null,
      innerContainer: root && root.firstElementChild
        ? { tag: describeFull(root.firstElementChild), style: (root.firstElementChild.getAttribute('style') || '').slice(0, 120) } : null,
      badgeKinds,
      hiddenRowsStillTakingSpace: hiddenWithHeight
    };
    out.rowSamples = perRow.filter((_, i) => i % step === 0).slice(0, 10);
    if (noUserRow) out.noUserRowStructure = noUserRow;

    const chatPage = kind === 'channel' || /^\/popout\//.test(location.pathname);
    if (chatPage) {
      const area = document.querySelector(CHAT_AREA_SEL);
      if (!root && !area) fail('Chat panel not found (no #chatroom-messages, #channel-chatroom or message rows)');
      else if (!root) warn('Chat panel found (' + describeFull(area) + ') but no message rows matched (chat collapsed, still loading, or Kick changed its markup again; see the structure capture)');
      else if (chatMode() === 'fallback-tagged') warn('Chat rows are detected through the fallback (username buttons); Kick changed its markup, the standard selectors no longer match');
      else if (!rows.length) warn('No chat rows rendered (chat collapsed or hidden, or the channel is offline)');
      else ok(rows.length + ' chat rows rendered');
      if (rows.length >= 3) {
        if (withUser / rows.length < 0.8) warn(rows.length - withUser + ' of ' + rows.length + ' rows have no username extracted (see noUserRowStructure)');
        else ok('Usernames extracted for ' + withUser + ' of ' + rows.length + ' rows' + (systemRows ? ' (' + systemRows + ' system/event row' + (systemRows === 1 ? '' : 's') + ' without a username)' : ''));
        if (withText / rows.length < 0.9) warn(rows.length - withText + ' of ' + rows.length + ' rows have no message text (emote-only rows: ' + emoteOnly.n + ')');
        else ok('Message text extracted for ' + withText + ' of ' + rows.length + ' rows');
      }
      if (uptime > 60 && rows.length) {
        if (!lastFreshAt) {
          if (quietReason) info('No live message yet (' + quietReason + '; nothing to worry about)');
          else warn('No live message detected since the page loaded (chat idle, paused by scrolling up, or content detection not matching; see liveDetection)');
        }
        else ok('Live messages detected: ' + (counters.fresh || 0) + ', latest ' + Math.round((now - lastFreshAt) / 1000) + 's ago');
        if ((counters['live:resync'] || 0) > 3) { const m = 'Live detection resynced ' + counters['live:resync'] + ' times (large jumps between passes)'; if (document.hidden) info(m + '; normal while the tab is in the background'); else warn(m); }
      }
      {
        const cnt = (pre) => Object.keys(counters).reduce((a, k) => a + (k.indexOf(pre) === 0 ? counters[k] : 0), 0);
        const inRow = cnt('dup:in-row-visible:'), ownTwice = cnt('dup:second-row:repeat:own') + cnt('dup:second-row:same-pass:own'), others = cnt('dup:second-row:') - ownTwice, feed2 = counters['dup:feed-second-row'] || 0;
        if (inRow) warn('Duplicates: text repeated inside one row, both copies painted, ' + inRow + ' time(s) (native ' + (counters['dup:in-row-visible:native'] || 0) + ', feed ' + (counters['dup:in-row-visible:feed'] || 0) + '). See the "Duplicate suspect" log entries');
        if (ownTwice) warn('Duplicates: your own message appeared in two rows ' + ownTwice + ' time(s). See the "Duplicate suspect: YOUR message" log entries');
        if (feed2) warn('Duplicates: ' + feed2 + ' second feed row(s) created for the same user and text. See the log entries');
        if (!inRow && !ownTwice && !feed2) ok('Duplicates: none detected' + ((counters['dup:own-far-repeat'] || 0) ? ' (your own message was sent twice, not adjacent: ' + counters['dup:own-far-repeat'] + ' time(s), normal)' : '') + (others ? ' (' + others + ' other user(s) sent the same text twice within 20 s, which can be normal spam)' : ''));
      }
      if (hiddenWithHeight) warn(hiddenWithHeight + ' hidden rows still occupy height (Kick may override display:none)');
    }
    if (counters.errors) fail(counters.errors + ' script error(s) were caught (see trail)');
    const avgRow = perf.rows ? perf.total / perf.rows : 0;
    if (avgRow > 3 || perf.batchMax > 80) warn('Slow processing: ' + avgRow.toFixed(2) + ' ms per row, worst batch ' + perf.batchMax.toFixed(0) + ' ms');
    else ok('Processing is fast: ' + avgRow.toFixed(2) + ' ms per row, worst batch ' + perf.batchMax.toFixed(0) + ' ms');

    // ----- player -----
    const vids = Array.from(document.querySelectorAll('video'));
    const main = mainVideo();
    const ahead = (v) => (v.buffered.length ? +(v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(1) : null);
    out.videos = vids.map((v) => ({
      id: v.id || '-',
      main: v === main,
      size: v.videoWidth + 'x' + v.videoHeight,
      readyState: v.readyState,
      paused: v.paused,
      muted: v.muted,
      volume: +v.volume.toFixed(2),
      duration: Number.isFinite(v.duration) ? Math.round(v.duration) + 's' : 'Infinity',
      live: isLive(v),
      durationKind: v.duration === Infinity ? 'infinite-live' : (Number.isNaN(v.duration) ? 'unavailable' : (v.duration >= 86400 * 365 ? 'large-finite-sentinel' : 'finite')),
      ahead: ahead(v),
      rect: rectOf(v),
      source: (v.currentSrc || '').split(':')[0] || 'none'
    }));
    if (main) {
      const q = main.getVideoPlaybackQuality && main.getVideoPlaybackQuality();
      out.player = {
        playbackRate: main.playbackRate,
        catchUpEngaged: ours,
        droppedFrames: q ? q.droppedVideoFrames + '/' + q.totalVideoFrames : '-',
        toolbar: tb ? { mounted: true, visible: tb.bar.classList.contains('show'), rect: rectOf(tb.host) } : { mounted: false }
      };
    }
    {
      if (kind === 'channel') {
        if (!vids.length) warn('No <video> element on the channel page');
        else if (!main) fail('Could not pick a main video');
        else {
          ok('Main video: ' + (main.id ? 'id ' + main.id + ', ' : '') + main.videoWidth + 'x' + main.videoHeight + ', readyState ' + main.readyState + (main.paused ? (document.hidden ? ', paused (tab in background)' : ', paused') : ', playing'));
          if (S.highlights.mentions && !myNameNow()) warn('Mention detection is on but your Kick name is unknown: set it in Highlights options');
          if (!isLive(main)) warn('Main video is not treated as live (jump-to-live and catch-up are off)');
          const a = ahead(main);
          if (a !== null && a > S.player.maxBuffer * 3 && !ours && S.player.catchup) warn('Buffer ahead is ' + a + 's but catch-up is not engaged');
          if (S.player.toolbar && main.getBoundingClientRect().width > 200 && !tb) warn('Player toolbar is enabled but not mounted');
        }
      }
    }

    // ----- overlays, page, other add-ons -----
    out.overlays = {};
    ['kvx-ui', 'kvx-stats', 'kvx-toolbar', 'kvx-search', 'kvx-user', 'kvx-toast'].forEach((id) => {
      const el = document.getElementById(id);
      out.overlays[id] = el ? { display: el.style.display || 'shown', rect: rectOf(el), parent: el.parentElement ? el.parentElement.tagName.toLowerCase() : '-', gap: (id === 'kvx-ui' && ui && ui.lastGapInfo) ? ui.lastGapInfo : undefined } : 'not mounted';
    });
    // (1.2.0) Only a real problem when a nav is visible: in theatre mode the
    // button is intentionally unmounted, so no nav means no warning.
    if (S.ui.showButton && navSlot() && !document.getElementById('kvx-ui')) warn('K button is enabled but not mounted');
    const theatre = document.querySelector('[data-theatre]');
    const seven = document.querySelectorAll('[class*="seventv"]').length;
    out.page = {
      pageKind: kind,
      path: hrefShape(location.href),
      viewport: window.innerWidth + 'x' + window.innerHeight + ' @' + window.devicePixelRatio + 'x',
      theatreMode: theatre ? theatre.getAttribute('data-theatre') : '-',
      chatOpen: theatre ? theatre.getAttribute('data-chat') : '-',
      fullscreen: document.fullscreenElement ? document.fullscreenElement.tagName.toLowerCase() : 'no',
      tabVisible: document.visibilityState,
      tabFocused: document.hasFocus(),
      language: navigator.language,
      sevenTvElements: seven
    };
    if (seven) ok('7TV detected on the page (' + seven + ' elements); both should coexist');

    // ----- session + counters -----
    out.session = {
      uptimeS: uptime,
      messagesSeen: totalMsgs,
      chatters: seenUsers.size,
      sessionLogSize: sessionLog.length,
      trackedUsers: userLog.size,
      lastFreshAgoS: lastFreshAt ? Math.round((now - lastFreshAt) / 1000) : null,
      searchActive: !!searchQuery,
      streamInfo: channelInfo ? { live: channelInfo.live, viewers: channelInfo.viewers, uptime: channelInfo.startedAt ? fmtDur(now - channelInfo.startedAt) : '-' } : 'not fetched (turn on the stats overlay)',
      combinedViewers: cvDiag(),
    };
    out.stats = Object.assign({}, stats);
    out.liveDetection = {
      passes: counters['live:pass'] || 0,
      newMessages: counters.fresh || 0,
      pausedPasses: counters['live:paused'] || 0,
      resyncs: counters['live:resync'] || 0,
      newestRowIndex: counters['idx:capped'] ? 'stays constant (buffer capped)' : counters['idx:growing'] ? 'rises' : 'unknown',
      rowReuse: { new: counters['row:new'] || 0, shift: counters['row:shift'] || 0, swap: counters['row:swap'] || 0, edit: counters['row:edit'] || 0 },
      deleteLabelsSeen: Object.fromEntries(delLabels),
      deletedRowsOnScreen: document.querySelectorAll('.kvx-deleted-row').length,
      originalTextShown: document.querySelectorAll('[data-kvx-orig]').length
    };
    out.counters = Object.assign({}, counters);
    out.combinedTwitch = { enabled: !!S.chat.combinedTwitchChat, active: !!feedEl && feedEl.isConnected, feed: 'shared feed over the native Kick list (no iframe, no floating panel)', channel: mergedChannel() || '-', connection: mergedConn, feedEntries: feedEntries.length, twitchEntries: feedEntries.filter((e) => e.kind === 'twitch').length, twitchSysEntries: feedEntries.filter((e) => e.kind === 'twitch-sys').length, twitchLagMs: twitchLag.n ? Math.round(twitchLag.ema) : null, twitchLagMaxMs: twitchLag.max || null, twitchEventsOn: !!S.chat.twitchEvents, twitchColorblindOn: !!S.chat.twitchColorblind, twitchEmoteMapSize: twitchEmoteMap.size, kickEmoteMapSize: kickEmoteMap.size, pinned: feedPinned, feedScroll: (() => { const st = feedViewportStats(); return st ? { top: st.top, height: st.height, view: st.viewH, rowsInView: st.inView, maxRowH: st.maxH, totalRowH: st.totalH, nativeTop: st.nativeTop, nativeHeight: st.nativeHeight, nativeView: st.nativeView, nativeRows: st.nativeRows, nativeMaxH: st.nativeMaxH } : null; })(), combo: { tracked: comboMap.size, active: Array.from(comboMap.values()).filter((c) => c.active).map((c) => c.name + ' x' + c.count) }, diagnostics: mergedDiagnostics || null,
      live: feedDiag ? { ...feedDiag, twitchHidden: { ...feedDiag.twitchHidden }, twitchSys: { ...feedDiag.twitchSys }, twitchEvents: { ...feedDiag.twitchEvents } } : null, warnings: feedDiagWarnings().map((w) => (w.level === 'warn' ? 'WARN ' : 'INFO ') + w.text) };
    if (S.chat.combinedTwitchChat) {
      const d = mergedDiagnostics;
      if (!feedEl || !feedEl.isConnected) warn('Combined chat is on but the shared feed is not mounted (Kick chat area not found yet)');
      else if (mergedConn.state === 'connected') ok('Combined chat: Twitch connected as ' + (mergedConn.login || mergedChannel()) + ', ' + out.combinedTwitch.twitchEntries + ' Twitch / ' + (feedEntries.length - out.combinedTwitch.twitchEntries) + ' Kick rows in the feed');
      else warn('Combined chat: Twitch ' + mergedConn.state + (mergedConn.error ? ' - ' + mergedConn.error : '') + (d && d.stage ? ' [stage: ' + d.stage + ']' : ''));
      // (1.12.25) The panel's warnings, in the report too: each one names the
      // cause, so a pasted report is enough to fix it without guessing.
      out.combinedTwitch.warnings.forEach((w) => { if (w.startsWith('WARN')) warn('Combined chat: ' + w.slice(5)); else ok('Combined chat: ' + w.slice(5)); });
      if (d) {
        if ((d.badgeErrors || []).length) warn('Twitch badges: ' + d.badgeErrors.join('; '));
        if ((d.badgeUnmatched || []).length) warn('Twitch badges: ' + d.badgeUnmatched.length + ' tag(s) without an image: ' + d.badgeUnmatched.slice(0, 6).join(', '));
        const e7 = (d.sevenTvErrors || []).filter((x) => !/has no 7TV emote set/.test(x));
        if (e7.length) warn('Twitch 7TV: ' + e7.join('; '));
        else if ((d.sevenTvErrors || []).length) ok('Twitch 7TV: global set loaded (' + d.sevenTvGlobalEmotes + '); this streamer has no channel set');
        else if (d.sevenTvConnected === false && d.stage !== 'lookup') warn('Twitch 7TV: no emote set loaded');
        const ffzOnlyFail = (d.extraErrors || []).length && d.extraErrors.every((x) => /^ffz/i.test(x)) && (d.bttvGlobalEmotes || 0) > 0;
        if (ffzOnlyFail) ok('Twitch BTTV: ' + d.bttvGlobalEmotes + ' global + ' + d.bttvChannelEmotes + ' channel; FFZ unavailable (' + d.extraErrors.join('; ') + ') — only FFZ-only emote names are missing');
        else if ((d.extraErrors || []).length) warn('Twitch BTTV/FFZ: ' + d.extraErrors.join('; '));
        else if (d.bttvGlobalEmotes !== undefined) ok('Twitch BTTV: ' + d.bttvGlobalEmotes + ' global + ' + d.bttvChannelEmotes + ' channel; FFZ: ' + d.ffzGlobalEmotes + ' global + ' + d.ffzChannelEmotes + ' channel');
        if (d.emoteMap) ok('Twitch emote map: ' + d.emoteMap.sent + ' of ' + d.emoteMap.available + ' names sent' + (d.emoteMap.capped ? ' (CAPPED at ' + d.emoteMap.cap + ' — some channel emotes will not render in Kick rows)' : ''));
        if (d.irc) ok('Twitch IRC: ' + d.irc.lines + ' lines (' + d.irc.privmsg + ' chat, ' + d.irc.usernotice + ' notices, ' + d.irc.clearchat + ' clearchat, ' + d.irc.clearmsg + ' clearmsg, ' + d.irc.roomstate + ' roomstate) · ' + d.irc.reconnects + ' reconnect(s) · last message ' + (d.irc.lastAt ? Math.round((Date.now() - d.irc.lastAt) / 1000) + 's ago (' + d.irc.lastCommand + ')' : 'never'));
      }
    }
    out.timing = {
      rowsProcessed: perf.rows,
      avgMsPerRow: +(perf.rows ? perf.total / perf.rows : 0).toFixed(3),
      maxMsPerRow: +perf.max.toFixed(2),
      mutationBatches: perf.batches,
      mutationsTotal: perf.muts,
      avgMsPerBatch: +(perf.batches ? perf.batchTotal / perf.batches : 0).toFixed(3),
      maxMsPerBatch: +perf.batchMax.toFixed(1),
      mutationProfile: feedDiag && feedDiag.mutationProfile ? JSON.parse(JSON.stringify(feedDiag.mutationProfile)) : null
    };
    out.settingsChangedFromDefaults = settingsDiff();
    out.trail = trail.slice();
    log('selfcheck', 'Self-check', out, false);
    return out;
  }

  function isReplyToMe(row, username) {
    if (!row || !username) return false;
    const name = username.replace(/^@/, '').toLowerCase();
    const candidates = row.querySelectorAll('[aria-label*="reply" i], [title*="reply" i], [data-testid*="reply" i], [class*="reply"]');
    for (const node of candidates) {
      const value = ((node.getAttribute('aria-label') || '') + ' ' + (node.getAttribute('title') || '') + ' ' + (node.textContent || '')).toLowerCase();
      if (/reply|replied/.test(value) && new RegExp('(^|[^a-z0-9_@])@?' + escapeRe(name) + '(?=$|[^a-z0-9_])', 'i').test(value)) return true;
    }
    return false;
  }

  /* ---------- settings + wiring ---------- */

  function applySettings() {
    const f = S.filters;
    const h = S.highlights;
    rules = {
      words: compile(f.mutedWords),
      keywords: compileKeywords(h.keywords),
      users: new Set(f.mutedUsers.map((u) => u.trim().toLowerCase()).filter(Boolean)),
      bots: new Set(f.botNames.map((u) => u.trim().toLowerCase()).filter(Boolean)),
      friends: new Set(h.users.map((u) => u.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)),
      mention: myNameNow() ? new RegExp('@' + escapeRe(myNameNow()) + '\\b', 'i') : null
    };
    crumb('settings applied');
    quietUntil = Date.now() + 1500;
    Object.keys(stats).forEach((k) => { stats[k] = 0; });
    document.querySelectorAll(MSG_SEL).forEach((r) => {
      clearEntry(r);
    });
    scanChat();
    applyCustomSelectors();
    hideSections();
    mountUI();
    mountStats();
    const html = document.documentElement;
    html.classList.toggle('kvx-compact', !!S.chat.compact);
    html.classList.toggle('kvx-fs', S.chat.fontScale !== 100);
    html.style.setProperty('--kvx-fs', String(S.chat.fontScale / 100));
    // (1.12.23, item 14) colour-blind-safe Twitch rows; (items 9/10) turning
    // Twitch event rows off removes the ones already in the feed.
    if (feedEl) feedEl.classList.toggle('kvx-cb', !!S.chat.twitchColorblind);
    if (!S.chat.twitchEvents && feedEl) {
      feedEntries.filter((e) => e.kind === 'twitch-sys').forEach((e) => feedDrop(e));
      feedEntries = feedEntries.filter((e) => e.kind !== 'twitch-sys');
    }
    if (searchQuery) reapplySearch();
  }


  // The element that holds the rows: the old id if it exists, otherwise the scrolling ancestor of the first row.
  let chatRootCache = null;
  function getChatRoot() {
    const direct = document.getElementById('chatroom-messages');
    if (direct) return direct;
    if (chatRootCache && chatRootCache.isConnected && chatRootCache.querySelector(MSG_SEL)) return chatRootCache;
    const row = document.querySelector(MSG_SEL);
    chatRootCache = row ? (scrollParent(row) || row.parentElement) : null;
    return chatRootCache;
  }

  function chatMode() {
    if (document.querySelector('#chatroom-messages [data-index]')) return 'legacy-id';
    if (document.querySelector(STD_MSG_SEL)) return 'structure';
    if (document.querySelector('[data-kvx-row]')) return 'fallback-tagged';
    return 'none';
  }

  // Last resort when Kick changes its markup again: every chat row has exactly one username button, so the row is the
  // largest ancestor that contains only that one button. Tagged with data-kvx-row so the normal pipeline picks it up.
  let rowTagAt = 0;
  let fallbackLogged = false;
  function tagFallbackRows(force) {
    const now = Date.now();
    if (!force && now - rowTagAt < 300) return;
    rowTagAt = now;
    if (document.querySelector(STD_MSG_SEL)) return;
    const area = document.querySelector('#channel-chatroom, #chatroom') || (/^\/popout\//.test(location.pathname) ? document.body : null);
    if (!area) return;
    let tagged = 0;
    area.querySelectorAll('button[data-prevent-expand]').forEach((btn) => {
      if (btn.closest('[data-kvx-row]') || btn.closest(OWN_UI)) return;
      let el = btn;
      for (let i = 0; i < 8 && el.parentElement && el.parentElement !== area &&
        el.parentElement.querySelectorAll('button[data-prevent-expand]').length === 1; i++) el = el.parentElement;
      if (el === btn || el === area) return;
      el.setAttribute('data-kvx-row', '1');
      tagged += 1;
    });
    if (tagged && !fallbackLogged) {
      fallbackLogged = true;
      bump('chat:fallback-rows');
      const first = area.querySelector('[data-kvx-row]');
      log('warn', 'Chat rows found only through fallback detection (Kick changed its chat markup)', {
        tagged,
        area: describeFull(area),
        rowSkeleton: first ? skel(first, 0, { maxDepth: 8, maxClasses: 8, budget: { n: 50 } }) : '-'
      });
    }
  }

  function directChatRow(root, node) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!root || !el || el === root || !root.contains(el)) return null;
    while (el.parentElement && el.parentElement !== root) el = el.parentElement;
    return el.parentElement === root ? el : null;
  }



  /* ---------- live message detection (content based) ---------- */

  /* ---------- duplicate diagnostics (1.2.5) ----------
     Two kinds of duplicate are watched, and both write privacy-safe samples
     (structure and counts, never chat text or names) into the report:
     1. Text repeated INSIDE one row ("water usage <emote> water usage <emote>"):
        the row body's words and emote images are listed in DOM order; if the
        second half repeats the first half, the row is logged with whether each
        half is actually painted (7TV keeps hidden copies in the DOM on purpose,
        so a repeat that is not visible is only counted, not a bug).
     2. The same user + text arriving as a NEW row a second time within 20 s
        (a message that "sends twice" on screen): logged with the gap, whether
        it was your own message, whether the first row was still shown when the
        second appeared (true for a double render, false for a row that was
        replaced) and the structure of both rows. */
  // Pure: does the second half of a token list repeat the first half? (half >= 2: "lol lol" is a normal message)
  function dupHalfRepeat(vals) {
    const n = vals.length;
    if (n < 4 || n % 2) return false;
    const h = n / 2;
    for (let i = 0; i < h; i++) if (vals[i] !== vals[i + h]) return false;
    return true;
  }
  function dupBodyTokens(body) {
    const toks = [];
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
    let n;
    while ((n = walk.nextNode())) {
      if (n.nodeType === 3) (n.nodeValue || '').split(/\s+/).filter(Boolean).forEach((w) => toks.push({ k: 'w', v: w.toLowerCase(), n }));
      else if (n.tagName === 'IMG') toks.push({ k: 'e', v: 'img:' + (n.getAttribute('alt') || n.getAttribute('data-emote-name') || '').toLowerCase(), n });
    }
    return toks;
  }
  function dupPainted(node, underNative) {
    const el = node.nodeType === 3 ? node.parentElement : node;
    if (!el || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (!(cs.display !== 'none' && cs.fontSize !== '0px' && (underNative || cs.visibility !== 'hidden') && cs.opacity !== '0')) return false;
    if (node.nodeType === 3) { // (1.2.5) a text node counts only if the words really take up room: 7TV can hide Kick's original text without touching the parent's own style
      try {
        const rg = document.createRange(); rg.selectNodeContents(node);
        const rects = rg.getClientRects();
        for (let i = 0; i < rects.length; i++) if (rects[i].width > 0.5 && rects[i].height > 0.5) return true;
        return false;
      } catch (_) { return true; }
    }
    return true;
  }
  function dupRowCheck(row, where) {
    if (!row || !row.querySelector || (where === 'feed' && row.__kvxDup)) return;
    const body = row.querySelector('.w-full > span[class*="leading-"], span[class*="leading-"]');
    if (!body) return;
    const toks = dupBodyTokens(body);
    if (!dupHalfRepeat(toks.map((t) => t.v))) return;
    if (where === 'native' && !body.querySelector('.seventv-kick-emote-render')) { bump('dup:in-row-no-7tv'); return; } // (1.2.5) Kick draws a native row once; without 7TV's render span a repeated emote or phrase is the sender's own (4x the same emote)
    if (!toks.some((t) => t.k === 'e') && !body.querySelector('.seventv-kick-emote-render')) { bump('dup:in-row-text-only'); return; } // (1.2.6) plain words only, no emotes, no 7TV: we cannot have doubled it (someone typing "yes yes yes yes")
    // (1.2.5) everything sits inside ONE 7TV render span and nothing outside it: the sender repeated an emote or phrase themselves (6x the same emote), not a doubled render
    { const r0 = toks[0].n.parentElement && toks[0].n.parentElement.closest('.seventv-kick-emote-render') || (toks[0].n.closest && toks[0].n.closest('.seventv-kick-emote-render'));
      if (r0 && toks.every((t) => { const el = t.n.nodeType === 3 ? t.n.parentElement : t.n; return el && r0.contains(el); })) { bump('dup:in-row-single-render'); return; } }
    const h = toks.length / 2;
    const underNative = !!row.closest('.kvx-native-under'); // the native list is hidden on purpose while the combined feed is on
    const firstPainted = toks.slice(0, h).some((t) => dupPainted(t.n, underNative));
    const secondPainted = toks.slice(h).some((t) => dupPainted(t.n, underNative));
    const visible = firstPainted && secondPainted;
    bump('dup:in-row:' + where);
    if (visible) { bump('dup:in-row-visible:' + where); if (where === 'feed') row.__kvxDup = 1; }
    const capKey = visible ? 'inRowVisible' : 'inRowHidden';
    if (dupLogged[capKey] >= (visible ? 6 : 2)) return;
    dupLogged[capKey] += 1;
    log('info', visible ? 'Duplicate suspect: text repeated inside one row (both copies painted)' : 'Duplicate note: text repeated inside one row in the DOM but only one copy painted', {
      where, tokens: toks.length, kinds: toks.map((t) => t.k).join(''), firstHalfPainted: firstPainted, secondHalfPainted: secondPainted,
      sevenTvRender: !!body.querySelector('.seventv-kick-emote-render'), kickEmoteSpans: body.querySelectorAll('[data-emote-id]').length,
      translated: !!row.querySelector('.kvx-tr-chip'), combinedFeedOn: !!feedEl,
      skeleton: skel(row, 0, { maxDepth: 7, maxClasses: 6, budget: { n: 40 } })
    }, false);
  }
  // A new native row gets checked once, after 7TV has had time to draw its emotes into it.
  // backlog = the row was already on screen when the page loaded (not a new message): it used to get a single immediate hide, before 7TV had drawn, and no retry.
  function dupSchedule(el, backlog) {
    const hideNow = () => {
      const before = counters['dup:hidden-native-original'] || 0;
      hideNativeDupEmotes(el);
      if (backlog && (counters['dup:hidden-native-original'] || 0) > before) bump('dup:hidden-backlog');
    };
    setTimeout(guard('dupHideOrig', () => { if (el && el.isConnected) hideNow(); }), 700); // (1.2.5) 7TV has usually drawn by now
    setTimeout(guard('dupRowCheck', () => { if (el && el.isConnected) { hideNow(); dupRowCheck(el, 'native'); } }), 1500);
  }
  // (1.2.5) 7TV can draw (or redraw) a row at any time, also after the timers above. Watch for its render spans / images appearing and hide the original then.
  const dupLateRows = new Set();
  let dupLateTimer = 0;
  function dupLateScan(muts) {
    for (let i = 0; i < muts.length; i++) {
      const m = muts[i];
      if (m.type !== 'childList' || !m.addedNodes.length) continue;
      const tg = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
      if (!tg || (tg.closest && tg.closest('#kvx-feed'))) continue;
      let hit = !!(tg.closest && tg.closest('.seventv-kick-emote-render'));
      if (!hit) for (let j = 0; j < m.addedNodes.length && !hit; j++) {
        const n = m.addedNodes[j];
        if (n.nodeType === 1 && ((n.classList && n.classList.contains('seventv-kick-emote-render')) || (n.querySelector && n.querySelector('.seventv-kick-emote-render')))) hit = true;
      }
      if (!hit) continue;
      const r = tg.closest && tg.closest(MSG_SEL);
      if (r) dupLateRows.add(outermost(r));
    }
    if (dupLateRows.size && !dupLateTimer) {
      dupLateTimer = setTimeout(guard('dupLate', () => {
        dupLateTimer = 0;
        const rows = Array.from(dupLateRows); dupLateRows.clear();
        rows.forEach((r) => {
          if (!r.isConnected) return;
          const before = counters['dup:hidden-native-original'] || 0;
          hideNativeDupEmotes(r);
          if ((counters['dup:hidden-native-original'] || 0) > before) bump('dup:hidden-late-render');
        });
      }), 60); // after 7TV has put the image in
    }
  }
  function dupWatchRows(root, order, queue) {
    const now = Date.now();
    dupSeen.forEach((v, k) => { if (now - v.t > 20000) dupSeen.delete(k); });
    if (dupSeen.size > 300) dupSeen.clear();
    const me = (myNameNow() || '').toLowerCase();
    queue.forEach((d, fp) => {
      const idxs = order.filter((o) => o.fp === fp).map((o) => o.idx);
      const prev = dupSeen.get(fp);
      dupSeen.set(fp, { t: now, idx: idxs.length ? Math.max.apply(null, idxs) : -1 });
      if (!(d >= 2 || prev)) return;
      const own = !!me && fp.indexOf(me + '|') === 0;
      const kind = d >= 2 ? 'same-pass' : 'repeat';
      // (1.2.5) Kick's double delivery shows as adjacent rows (a system/hidden row may sit between: gap <= 2). Rows further apart are a message you really sent twice.
      const allIdx = idxs.concat(prev && prev.idx >= 0 ? [prev.idx] : []);
      const indexGap = allIdx.length > 1 ? Math.max.apply(null, allIdx) - Math.min.apply(null, allIdx) : 0;
      const backlog = (Date.now() - loadedAt) < 8000;
      const lateRepeat = !!(prev && now - prev.t > 3000); // Kick's double delivery is immediate; the newest row also keeps one index while the list is capped, so indexGap alone can read 0
      if (own && (indexGap > 2 || lateRepeat)) {
        bump('dup:own-far-repeat');
        if (dupLogged.ownFar < 3) {
          dupLogged.ownFar += 1;
          log('info', 'Duplicate note: your own message appears in two rows that are not adjacent or far apart in time (likely sent twice, not a glitch)', { kind, indexGap, backlog, gapMs: prev ? now - prev.t : 0, indexes: idxs.slice(0, 4), tabHidden: document.hidden, combinedFeedOn: !!feedEl }, false);
        }
        return;
      }
      if (!own && backlog && indexGap > 2) { bump('dup:backlog-far-repeat'); return; } // (1.2.6) rows that were already on screen at load, far apart: an old repeat, not a glitch
      bump('dup:second-row:' + kind + (own ? ':own' : ''));
      const capKey = own ? 'ownRows' : 'rows';
      if (dupLogged[capKey] >= (own ? 6 : 3)) return;
      dupLogged[capKey] += 1;
      const rows = [];
      root.querySelectorAll(MSG_SEL).forEach((r) => { const el = outermost(r); const x = liveRowCache.get(el); if (x && x.fp === fp && !rows.includes(el)) rows.push(el); });
      log('info', own ? 'Duplicate suspect: YOUR message appeared in two rows' : 'Duplicate suspect: same user and text in two rows', {
        kind, own, indexGap, backlog, gapMs: prev ? now - prev.t : 0, firstRowStillShown: !!(prev && idxs.indexOf(prev.idx) >= 0),
        indexes: idxs.slice(0, 4), renderedRowsWithThisMessage: rows.length, tabHidden: document.hidden, combinedFeedOn: !!feedEl,
        skeletons: rows.slice(0, 2).map((el) => skel(el, 0, { maxDepth: 7, maxClasses: 6, budget: { n: 40 } }))
      }, false);
    });
  }

  function liveRowData(el, dirty) {
    let x = !dirty ? liveRowCache.get(el) : null;
    if (!x) {
      x = extract(el);
      liveRowCache.set(el, x);
      bump('live:extract');
    } else bump('live:cache-hit');
    return x;
  }

  function liveDirtyRows(muts, root) {
    const dirty = new WeakSet();
    if (!muts) return dirty;
    muts.forEach((m) => {
      // data-index changes only affect ordering, not the extracted message.
      if (m.type === 'attributes') return;
      const target = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
      if (target && target !== root && root.contains(target)) {
        const row = target.matches && target.matches(MSG_SEL) ? target : target.closest && target.closest(MSG_SEL);
        if (row && root.contains(row)) dirty.add(outermost(row));
      }
      if (m.addedNodes) Array.from(m.addedNodes).forEach((node) => {
        if (!node || node.nodeType !== 1) return;
        if (node.matches && node.matches(MSG_SEL)) dirty.add(outermost(node));
        if (node.querySelectorAll) node.querySelectorAll(MSG_SEL).forEach((row) => dirty.add(outermost(row)));
      });
    });
    return dirty;
  }

  // Compare the multiset of rendered message fingerprints with the previous pass. A fingerprint that
  // appears more often than before is a new message; shifting indices, recycled rows and scrolling
  // out of the rendered window do not create new fingerprints.
  function livePass(muts) {
    const root = getChatRoot();
    if (!root) return;
    if (muts && !muts.some((m) => root.contains(m.target))) return;
    const counts = new Map();
    const done = new Set();
    const order = [];
    const dirtyRows = liveDirtyRows(muts, root);
    let maxRendered = -1;
    root.querySelectorAll(MSG_SEL).forEach((r) => {
      const el = outermost(r);
      if (done.has(el)) return;
      done.add(el);
      const idx = Number(el.getAttribute('data-index'));
      if (Number.isFinite(idx) && idx > maxRendered) maxRendered = idx;
      const x = liveRowData(el, dirtyRows.has(el));
      if (!x.text || x.delLabel) return;
      counts.set(x.fp, (counts.get(x.fp) || 0) + 1);
      order.push({ idx: Number.isFinite(idx) ? idx : 0, fp: x.fp, user: x.user, text: x.text, links: x.links });
    });
    order.sort((a, b) => a.idx - b.idx);
    const atBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 150;

    freshQueue = new Map();
    bump('live:pass');
    // (1.2.0) A burst of new rows must not be dropped. When Kick renders its
    // backlog on load (28 rows at once in the live reports), or fast chat /
    // a hidden tab delivers >15 new messages between passes, the old code
    // only bumped 'live:resync' and left freshQueue empty — and mirrorKick
    // then dropped every one of those rows (not fresh, after the quiet
    // window), with their signature already stored so they were never
    // retried, not even on a later re-render. Those rows never entered the
    // feed, so their Kick logos never appeared anywhere: reproduced in
    // jsdom with the exact real row structure (28-row burst after the
    // quiet window -> 0 burst rows in the feed, and touching one later
    // still did not recover it). A burst seen while pinned to the bottom
    // IS new content: scroll-up history takes the live:paused branch
    // instead (atBottom false), and a reflow re-renders the same
    // fingerprints (total 0). So the resync branch now marks the burst
    // fresh too. Likewise, if the previous pass saw no rows at all (chat
    // had not rendered yet at the baseline pass, or the list was emptied),
    // rows appearing now are new, not the initial backlog — livePassSeen
    // distinguishes the baseline pass from later ones.
    if ((knownCounts.size || livePassSeen) && Date.now() >= countQuietUntil) {
      if (!atBottom) {
        bump('live:paused');
        // (1.2.7) scrolled up reading history: rows Kick loads above are old
        // messages and must stay non-fresh (no false mention alerts, no
        // history rows mirrored as live), but a genuinely new message
        // appended below still has to reach mention detection. New
        // messages are the ones past every data-index seen before this
        // pass (maxIdx is only advanced at the end of the pass), so queue
        // fresh occurrences for those only, capped by the fingerprint
        // increase. knownCounts is updated below either way, so scrolling
        // back down cannot count the same message a second time.
        const newByFp = new Map();
        order.forEach((o) => { if (o.idx > maxIdx) newByFp.set(o.fp, (newByFp.get(o.fp) || 0) + 1); });
        counts.forEach((n, fp) => {
          const d = Math.min(n - (knownCounts.get(fp) || 0), newByFp.get(fp) || 0);
          if (d > 0) freshQueue.set(fp, d);
        });
      }
      else {
        let total = 0;
        const found = [];
        counts.forEach((n, fp) => {
          const d = n - (knownCounts.get(fp) || 0);
          if (d > 0) {
            found.push([fp, d]);
            total += d;
          }
        });
        if (total > 15) {
          bump('live:resync'); // a burst, not scroll-up history (that is live:paused, atBottom false)
          found.forEach(([fp, d]) => freshQueue.set(fp, d));
        }
        else {
          found.forEach(([fp, d]) => freshQueue.set(fp, d));
          if (prevBottom) {
            // Which messages disappeared from somewhere other than the old end of the list?
            let goneTotal = 0;
            const gone = [];
            knownCounts.forEach((n, fp) => {
              const d = n - (counts.get(fp) || 0);
              if (d > 0) { gone.push([fp, n]); goneTotal += d; }
            });
            if (goneTotal > 0 && goneTotal <= 5) {
              gone.forEach(([fp, before]) => {
                let rank = -1;
                prevOrder.forEach((o, i) => { if (rank < 0 && o.fp === fp) rank = i; }); // oldest copy: scrolling drops that one
                // Scrolling drops rows from the top, and a tall new message can push out several. Only the lower
                // half of the rendered list, in a visible tab, counts as a real mid-list removal.
                const lowHalf = Math.ceil(prevOrder.length / 2);
                if (!document.hidden && Date.now() - visibleSince > 8000 && Date.now() >= removedOffUntil &&
                    prevOrder.length >= 8 && rank >= Math.max(total + 2, lowHalf)) {
                  const o = prevOrder[rank];
                  vanished.push({ fp, user: o.user, text: o.text, links: o.links || [], before, t: Date.now(), claimed: false });
                  bump('mod:vanished-mid-list');
                }
              });
              if (vanished.length) {
                if (vanished.length > 20) vanished = vanished.slice(-20);
                setTimeout(guard('sweepVanished', sweepVanished), 1800);
              }
            }
          }
        }
      }
    }
    if (freshQueue.size) bump(maxRendered <= maxIdx ? 'idx:capped' : 'idx:growing');
    if (freshQueue.size) { try { dupWatchRows(root, order, freshQueue); } catch (_) { bump('dup:watch-error'); } } // (1.2.5)
    if (maxRendered > maxIdx) maxIdx = maxRendered;
    prevCounts = knownCounts;
    knownCounts = counts;
    prevOrder = order;
    prevBottom = atBottom;
    livePassSeen = true;
  }

  /* ---------- moderation events (local display) ---------- */

  const UNITS = { s: 'seconds', m: 'minutes', h: 'hours', d: 'days', w: 'weeks' };
  const NOT_A_NAME = /^(?:a|an|the|moderator|moderators|mod|ai|automod|kick|moderation|staff|you|someone|broadcaster|chat|message|slow|followers?|subscribers?|emote)$/i;

  function parseModNotice(t) {
    const s = t.replace(/\s+/g, ' ').trim();
    const out = { action: 'other', target: '', moderator: '', duration: '', mode: '', state: '' };
    let m;
    if (/\bun-?ban(?:ned)?\b/i.test(s)) out.action = 'unban';
    else if (/\bban(?:ned)?\b/i.test(s)) out.action = 'ban';
    else if (/un-?time(?:d)?[ -]?out|time(?:d)?[ -]?out (?:was |has been )?(?:removed|lifted|ended|cleared)/i.test(s)) out.action = 'untimeout';
    else if (/time(?:d)?[ -]?out/i.test(s)) out.action = 'timeout';
    else if (/chat (?:was |has been )?cleared|clear(?:ed)? (?:the )?chat/i.test(s)) out.action = 'clear';
    else if ((m = /(slow ?mode|followers?[- ]only|subscribers?[- ]only|emote[- ]only)/i.exec(s))) {
      out.action = 'mode';
      out.mode = m[1].toLowerCase().replace(/\s+/g, ' ');
      out.state = /\b(?:disabled|off|ended|removed|turned off)\b/i.test(s) ? 'off' : 'on';
    } else if (/auto.?mod|auto.?moderation/i.test(s)) out.action = 'automod';
    else if (/deleted|removed/i.test(s)) out.action = 'delete';

    const dur = /(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|[smhdw])\b/i.exec(s);
    if (dur) {
      const u = dur[2].toLowerCase();
      out.duration = dur[1] + ' ' + (UNITS[u[0]] || u);
    } else if (/permanent/i.test(s)) out.duration = 'permanent';

    const by = /\bby\s+@?([A-Za-z0-9_-]{2,25})\b/i.exec(s);
    if (by && !NOT_A_NAME.test(by[1])) out.moderator = by[1];
    const tgt = /^@?([A-Za-z0-9_-]{2,25})\s+(?:was|has been|got|is|were)\b/i.exec(s) ||
      /\b(?:banned|timed out|unbanned|timeout(?:ed)?)\s+(?:user\s+)?@?([A-Za-z0-9_-]{2,25})\b/i.exec(s);
    if (tgt && /^(?:ban|unban|timeout|untimeout|automod)$/.test(out.action) && !NOT_A_NAME.test(tgt[1]) &&
        tgt[1].toLowerCase() !== out.moderator.toLowerCase()) out.target = tgt[1];
    return out;
  }

  // Notice text with names masked, so diagnostics show the wording without naming anyone.
  function noticeShape(ev) {
    let t = ev.notice || '';
    [[ev.target, '<user>'], [ev.moderator, '<mod>'], [ev.deletedUser, '<user>']].forEach(([n, r]) => {
      if (n) t = t.split(n).join(r);
    });
    return t.replace(/\s+/g, ' ').slice(0, 160);
  }

  // The same moderation event is never reported twice: deletes prefer the
  // mirrored entry / native row identity; anonymous fallback deletes use a
  // short dedupe window so repeated identical messages are not conflated.
  // Other moderation events use their full description for 90 seconds.
  const modSentAt = new Map();
  function modKey(ev) {
    const who = (ev.target || ev.deletedUser || '').toLowerCase();
    if (ev.action === 'delete') {
      const t = (ev.deletedText || '').toLowerCase().replace(/\s+/g, ' ').trim();
      // Same author + same text is not a unique message: people can send
      // identical copies repeatedly. Prefer the actual mirrored entry or
      // Kick row fingerprint/index; only use a short fallback window when
      // the native message identity is unavailable.
      const mapped = ev.el ? feedSrc.get(ev.el) : null;
      const mem = ev.el ? rowMem.get(ev.el) : null;
      const identity = mapped && mapped.seq ? 'entry:' + mapped.seq : mem && mem.fp ? 'row:' + (mem.idx == null ? '?' : mem.idx) + ':' + mem.fp : '';
      return 'delete|' + who + '|' + (identity || ((t || (ev.notice || '').toLowerCase()) + '|fallback:' + Math.floor(Date.now() / 5000)));
    }
    return [ev.action, who, (ev.moderator || '').toLowerCase(), ev.duration || '', ev.mode || '', ev.state || '',
      ev.action === 'other' ? (ev.notice || '').toLowerCase() : ''].join('|');
  }
  function moderationDedupeTtl(ev) {
    const hasIdentity = ev.action === 'delete' && ev.el && (feedSrc.get(ev.el) || (rowMem.get(ev.el) && rowMem.get(ev.el).fp));
    return ev.action === 'delete' ? (hasIdentity ? 600000 : 5000) : 90000;
  }
  function moderationDuplicate(ev, nowT) {
    const key = modKey(ev);
    const ttl = moderationDedupeTtl(ev);
    const last = modSentAt.get(key) || 0;
    if (nowT - last < ttl) return { duplicate: true, key, ttl };
    modSentAt.set(key, nowT);
    if (modSentAt.size > 300) modSentAt.delete(modSentAt.keys().next().value);
    return { duplicate: false, key, ttl };
  }
  function modNormText(value) {
    return String(value || '').normalize('NFC').replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }
  function applyKickDeleteToFeed(ev) {
    if (!ev || ev.action !== 'delete') return null;
    const text = modNormText(ev.deletedText);
    const who = String(ev.target || ev.deletedUser || '').trim().toLowerCase();
    const row = ev.el || null;
    const rowData = row ? rowMem.get(row) : null;
    let hit = row ? feedSrc.get(row) : null;
    let method = hit ? 'native-row' : '';
    const valid = (e) => e && e.kind === 'kick' && e.live !== false &&
      (!e.dead || (e.group && !e.group.disposed && !e.groupDeleted && (e.group.closed || e.group.members.includes(e)))) &&
      (!who || String(e.user || '').toLowerCase() === who) &&
      (!text || modNormText(e.text || '') === text);
    if (!valid(hit)) { hit = null; method = ''; }

    // A native row can be re-created by Kick between the notice and the
    // MutationObserver pass. Its row fingerprint is stronger than text-only
    // matching, but is accepted only when it resolves to one candidate.
    const candidates = [];
    const add = (e) => { if (valid(e) && !candidates.includes(e)) candidates.push(e); };
    if (!hit && rowData && rowData.fp) {
      feedEntries.forEach((e) => { if (e && e.kind === 'kick' && e.fp === rowData.fp) add(e); });
      repeatGroups.forEach((g) => (g.members || []).forEach((e) => { if (e && e.fp === rowData.fp) add(e); }));
      if (candidates.length === 1) { hit = candidates[0]; method = 'row-fingerprint'; }
    }

    // Final fallback: author + normalized message body. Search open folded
    // members as well as visible representatives. Never guess between copies.
    if (!hit && who && text) {
      if (!candidates.length) {
        feedEntries.forEach(add);
        repeatGroups.forEach((g) => (g.members || []).forEach(add));
      }
      if (candidates.length === 1) { hit = candidates[0]; method = 'author-text'; }
      else if (candidates.length > 1 && feedDiag) feedDiag.modDeleteAmbiguous += 1;
    }

    if (!hit) {
      if (feedDiag) {
        feedDiag.modDeleteUnmatched += 1;
        if (!row) feedDiag.modDeleteNoNativeRow += 1;
        if (!rowData || !rowData.fp) feedDiag.modDeleteNoFingerprint += 1;
        if (!text) feedDiag.modDeleteNoText += 1;
        if (!who) feedDiag.modDeleteNoUser += 1;
      }
      return null;
    }
    if (feedDiag) {
      feedDiag.modDeleteMatched += 1;
      const k = 'modDeleteMatch' + (method === 'native-row' ? 'NativeRow' : method === 'row-fingerprint' ? 'Fingerprint' : 'AuthorText');
      feedDiag[k] = (feedDiag[k] || 0) + 1;
    }
    if (hit.group && !hit.group.disposed && !hit.groupDeleted && (hit.group.closed || hit.group.members.includes(hit))) {
      repeatDeleteMember(hit.group, hit);
      if (feedDiag) feedDiag.modDeleteGroupMember += 1;
    } else if (!hit.group && !hit.dead) {
      feedDropMod(hit);
      if (feedDiag) feedDiag.modDeleteRow += 1;
    }
    if (row) feedSrc.delete(row);
    return hit;
  }

  function reportMod(ev) {
    bump('mod:received');
    const nowT = Date.now();
    const dedupe = moderationDuplicate(ev, nowT);
    if (dedupe.duplicate) {
      bump('mod:duplicate-skipped');
      bump('mod:duplicate:' + (ev.action || 'unknown'));
      return;
    }
    bump('mod:accepted');
    bump('mod:dedupe-window:' + (ev.action === 'delete' ? (dedupe.ttl > 5000 ? 'identified-10m' : 'anonymous-5s') : 'other-90s'));
    bump('mod:' + ev.action + ':' + ev.how);
    log('info', 'Moderation event detected', {
      how: ev.how, action: ev.action, source: ev.source || '-', duration: ev.duration || '-', mode: ev.mode || '-',
      hasDeletedMessage: !!ev.deletedText, hadLinks: (ev.links || []).length, noticeShape: noticeShape(ev) || '-'
    }, false);
    if (ev.el) log('info', 'Moderation notice structure (' + ev.how + ')', { skeleton: skel(ev.el, 0, { maxDepth: 6, maxClasses: 8, budget: { n: 30 } }) });
    // (1.2.3) the same event goes into the moderation modal (one combined
    // log). Deletes/timeouts/bans only — mode changes, whole-chat clears and
    // un-timeouts/unbans stay out of the modal. The modal is filtered by the
    // deletedMessages settings, and it never invents a reason (Kick notices
    // and single-message deletes carry none).
    if (ev.action === 'delete' || ev.action === 'timeout' || ev.action === 'ban') {
      // (1.2.3) a deleted Kick message keeps its rendered body (emotes as
      // images) in the modal: capture it from the feed row before it
      // leaves. A message folded into a repeat group has no own row any
      // more — the group row shows the same text, so fall back to that.
      let html = '';
      if (ev.action === 'delete') {
        const exact = ev.el ? feedSrc.get(ev.el) : null;
        const who = String(ev.target || ev.deletedUser || '').toLowerCase();
        const txt = feedNorm(ev.deletedText || '').toLowerCase();
        const candidates = feedEntries.filter((e) => e.kind === 'kick' && !e.dead && String(e.user || '').toLowerCase() === who && (!txt || feedNorm(e.text || '').toLowerCase() === txt));
        const hit = exact || (candidates.length === 1 ? candidates[0] : null);
        if (hit) html = modLogBodyHtml(hit);
      }
      modLogAdd({ platform: 'kick', action: ev.action, user: ev.target || ev.deletedUser || '', duration: ev.duration || '', reason: '', text: ev.action === 'delete' ? (ev.deletedText || '') : '', html, source: ev.source || 'unknown' });
    }
    if (ev.action === 'delete' && modLogOn()) applyKickDeleteToFeed(ev);
  }

  function systemModNotice(el, text) {
    const key = text + '|' + Math.floor(Date.now() / 4000);
    if (modReported.has(key)) return;
    modReported.add(key);
    if (modReported.size > 500) modReported.delete(modReported.keys().next().value);
    const info = parseModNotice(text);
    const base = Object.assign(info, { how: 'notice', source: moderationSource(text), notice: text, el });
    if (info.action === 'delete') {
      // A bare "message deleted" row; the in-place report carries the text, so only send this one if none did.
      setTimeout(() => { if (Date.now() - lastDeletionAt > 6000) guard('reportMod', reportMod)(base); }, 3000);
      return;
    }
    reportMod(base);
  }

  function moderationSource(text) {
    if (/automod|auto.?moderation|ai moderation|automated moderation|moderation bot|by ai|\bai\b/i.test(text)) return 'ai';
    if (/moderator|\bmod\b|by staff|streamer|broadcaster|owner|host/i.test(text)) return 'moderator';
    return 'unknown';
  }

  // A row that now shows Kick's "Deleted by ..." label. Returns the original message text when known.
  // The wording Kick uses for deleted messages ("Deleted by a moderator", AutoMod...), shown in the report.
  const delLabels = new Map();
  function noteDelLabel(l) {
    const k = String(l || '').toLowerCase().replace(/\s+/g, ' ').trim()
      .replace(/\bby (?!a |an |the |auto|ai\b|kick|moderators?\b|streamer|broadcaster)\S+/, 'by (name)').slice(0, 60);
    if (!k || (delLabels.size >= 20 && !delLabels.has(k))) return;
    delLabels.set(k, (delLabels.get(k) || 0) + 1);
  }

  function handleDeletedRow(el, mem, user, label, quiet) {
    const who = user || (mem && mem.user) || '';
    let orig = '';
    let links = [];
    const src0 = moderationSource(label);
    const send = (text, lk, via) => {
      lastDeletionAt = Date.now();
      if (!quiet) {
        reportMod({
          how: via, action: 'delete', source: src0, target: who, deletedUser: who,
          deletedText: text, links: lk, notice: label, el
        });
      }
    };
    if (mem && (!user || mem.user === user)) {
      if (mem.deleted) { orig = mem.text; links = mem.links || []; } // already reported; re-apply the display after a re-read
      else if (mem.text && (knownCounts.get(mem.fp) || 0) < (prevCounts.get(mem.fp) || 0)) {
        // The old message vanished from the rendered rows in this pass, so this row really was deleted
        // (a row that was merely reused for another message leaves the old one visible elsewhere).
        orig = mem.text;
        links = mem.links || [];
        vanished.forEach((v) => { if (v.fp === mem.fp) v.claimed = true; });
        send(orig, links, 'in-place');
      }
    }
    if (!orig && who) {
      // Kick may have replaced the whole row element: match it with a message that just disappeared.
      const v = vanished.find((x) => !x.claimed && x.user === who && Date.now() - x.t < 8000);
      if (v) {
        v.claimed = true;
        orig = v.text;
        links = v.links || [];
        send(orig, links, 'in-place');
      }
    }
    el.classList.add('kvx-deleted-row');
    const d = S.deletedMessages || {};
    const src = src0;
    const allowed = d.enabled && orig && !(src === 'ai' && !d.showAI) && !(src === 'moderator' && !d.showModerators) &&
      !(src === 'unknown' && !d.showUnknown);
    const body = el.querySelector('span[class*="leading-"]');
    if (body) {
      if (allowed) body.setAttribute('data-kvx-orig', orig.slice(0, 500));
      else body.removeAttribute('data-kvx-orig');
    }
    return { text: orig, links };
  }

  // Messages that disappeared from the middle of the rendered list while chat was pinned to the bottom
  // (scrolling only ever drops the oldest rows). If no "Deleted by ..." row claims them, they were removed outright.
  let vanished = [];
  let visibleSince = Date.now();
  let removedOffUntil = 0;
  let removedLog = [];
  document.addEventListener('visibilitychange', () => { if (!document.hidden) visibleSince = Date.now(); });
  let prevBottom = false;
  let prevOrder = [];
  let livePassSeen = false; // (1.2.0) the baseline livePass() at init must not mark the backlog fresh; later passes may
  function sweepVanished() {
    const now = Date.now();
    vanished = vanished.filter((v) => now - v.t < 8000);
    for (const v of vanished) {
      if (v.claimed || now - v.t < 1700 || !v.user || !v.text) continue;
      v.claimed = true;
      const still = knownCounts.get(v.fp) || 0;
      if (still >= v.before) { bump('mod:removed-ignored:duplicate-still-visible'); if (feedDiag) feedDiag.modVanishedStillVisible += 1; continue; } // the same text was sent again; cannot tell, stay quiet
      // Kick marks deletions in place with a label; a row that just vanishes is only trusted for messages with a link.
      // Text-only disappearance is common during virtualization/recycling, so do not turn it into a moderation event.
      if (!(v.links && v.links.length)) { bump('mod:removed-ignored:no-links'); if (feedDiag) feedDiag.modVanishedNoLinks += 1; continue; }
      removedLog = removedLog.filter((t) => now - t < 600000);
      if (removedLog.length >= 3) {
        removedOffUntil = now + 1800000;
        vanished = [];
        log('warn', 'Removed-row detection paused for 30 minutes: too many rows vanished on this page', { recent: removedLog.length }, false);
        return;
      }
      removedLog.push(now);
      lastDeletionAt = now;
      guard('reportMod', reportMod)({
        how: 'removed', action: 'delete', source: 'unknown', target: v.user, deletedUser: v.user,
        deletedText: v.text, links: v.links, notice: 'The message disappeared from chat without a label'
      });
    }
  }

  function onMutations(muts) {
    const profile = feedDiag && feedDiag.mutationProfile;
    const phases = {};
    let phaseAt = performance.now();
    tagFallbackRows(false);
    phases.tagFallbackRows = performance.now() - phaseAt;
    phaseAt = performance.now();
    livePass(muts);
    phases.livePass = performance.now() - phaseAt;
    phaseAt = performance.now();
    for (const m of muts) {
      if (m.type === 'attributes' && m.target instanceof Element) {
        const row = m.target.matches(MSG_SEL) ? m.target : m.target.closest(MSG_SEL);
        if (row) safeProcess(row);
        continue;
      }
      if (m.type === 'characterData') {
        const row = m.target.parentElement && m.target.parentElement.closest(MSG_SEL);
        if (row) safeProcess(row);
        continue;
      }
      if (m.type === 'childList' && m.target instanceof Element) {
        for (const n of m.addedNodes) {
          if (n.nodeType === 3) {
            const textRow = m.target.closest(MSG_SEL);
            if (textRow) safeProcess(textRow);
            break;
          }
        }
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(MSG_SEL)) safeProcess(n);
        else {
          const par = n.closest(MSG_SEL);
          if (par) safeProcess(par);
          else n.querySelectorAll(MSG_SEL).forEach((e) => safeProcess(e));
        }
      }
    }
    phases.mutationWalk = performance.now() - phaseAt;
    phaseAt = performance.now();
    scheduleClutter();
    phases.scheduleClutter = performance.now() - phaseAt;
    if (profile) {
      profile.batches += 1;
      const total = Object.values(phases).reduce((a, b) => a + b, 0);
      Object.keys(phases).forEach((k) => { profile.max[k] = Math.max(profile.max[k] || 0, phases[k]); });
      const types = { childList: 0, attributes: 0, characterData: 0 };
      muts.forEach((m) => { if (types[m.type] !== undefined) types[m.type] += 1; });
      const sample = { totalMs: +total.toFixed(2), records: muts.length, types, phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, +v.toFixed(2)])), at: Date.now() };
      profile.last = sample;
      if (!profile.worst || sample.totalMs > profile.worst.totalMs) profile.worst = sample;
    }
  }


  // Your Kick name for @mention highlights: the one set in options, else the logged-in account (best effort).
  let detectedName = '';
  function myNameNow() {
    return ((S.highlights && S.highlights.myName) || '').trim() || detectedName;
  }
  async function detectMyName() {
    if (myNameNow()) return;
    try {
      const r = await fetch(location.origin + '/api/v1/user', { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('status ' + r.status);
      const j = await r.json();
      const n = j && (j.username || (j.streamer_channel && j.streamer_channel.slug) || '');
      if (n && /^[\w-]{2,40}$/.test(n)) {
        detectedName = n;
        log('info', 'Found your Kick name for mention highlights', { name: n }, false);
        guard('applySettings', applySettings)();
      }
    } catch (e) {
      log('info', 'Could not read your Kick name automatically; set it in options for mention highlights', { why: String(e.message || e) }, false);
    }
  }


  /* ---------- Combined chat (optional, off by default) ----------
     One shared feed in Kick's own chat column. Kick's virtualized list stays mounted underneath (invisible, same size), so Kick's own
     rendering, the extension's filtering / highlighting / deleted-message handling and the chat input keep working exactly as
     before. The feed shows a copy of every processed Kick row plus the Twitch rows, ordered by true message time: Twitch rows carry
     Twitch's tmi-sent-ts, Kick rows the time they were noticed (Kick exposes no server timestamp in the row). A Twitch row that
     arrives late is inserted in time order, not appended at the bottom.
     Twitch rows carry a Twitch logo and a data-kvx-platform attribute; Kick rows in the combined feed carry the same small Kick logo
     (green K, same size and spot as the Twitch logo) and data-kvx-platform="kick", so you can tell at a glance which chat a message came from.
     No text label, no edge or tint on either. */
  const FEED_PAUSE_BUFFER = 5000; // (1.2.4) while paused: newest rows held in memory, not shown; the oldest of them go first past this
  const FEED_MAX = 500;           // newest rows kept in the shared feed (older ones are removed from the page)
  // (1.2.1) Collapse repeated messages: in fast chat the same emote or
  // copypasta from hundreds of people drowns the feed, so identical live
  // messages collapse into one row with a live count ("× N") instead of
  // N rows. REPEAT_MIN identical messages arriving inside
  // REPEAT_WINDOW_MS form a group; the group stays open REPEAT_OPEN_MS
  // from the first message, then closes with its final count and a later
  // wave forms a new group. 5-in-10s is ~0.5/s of identical text: a flood
  // hits it in under a second, while slow chat (two people saying "lol")
  // never does. Grouping is per exact normalised text, ACROSS platforms:
  // a Kick "KEKW" and a Twitch "KEKW" are the same spam to the reader.
  const REPEAT_MIN = 5;
  const REPEAT_WINDOW_MS = 10000;
  const REPEAT_OPEN_MS = 30000;
  let repeatRecent = new Map(); // repeat key -> groupable entries arrived inside the window, oldest first
  let repeatGroups = new Map(); // repeat key -> open group { key, firstT, count, entry, members, closed }
  let repeatByMsgId = new Map(); // Twitch message id -> grouped member entry (so a delete can decrement its group)
  let feedEl = null, feedList = null, feedStatusEl = null, feedPill = null, feedRoot = null, feedParent = null, feedResize = null;
  let feedDiagEl = null, feedDiagBtn = null, feedRetryBtn = null, feedDiagOpen = false; // (1.12.25) in-feed diagnostics panel
  let modLogEl = null, feedModBtn = null, modLogOpen = false; // (1.2.3) moderation modal: one combined log for Twitch + Kick deletes/timeouts/bans
  let modLog = []; // (1.2.3) newest last in the array; rendered newest first; capped at MOD_LOG_MAX
  const MOD_LOG_MAX = 150; // (1.2.3) user decision: 150 entries, oldest drops off; session only, never written to storage
  let modFilter = 'all'; // (1.2.3) user decision: filter the modal by action type — 'all' | 'delete' | 'timeout' | 'ban' (no platform filter)
  let modSearch = ''; // (1.2.3) username lookup: lowercase substring, filters as you type; combines with the action-type filter
  let modSearchEl = null; // (1.2.3) the search input is one persistent node, re-appended on each render, so typing never loses focus or the caret
  const modLoggedIds = new Set(); // (1.2.3) dedupe for Twitch moderation events, by their event id
  const twitchSeenMsgIds = new Set(); // (1.2.5) every Twitch chat message id the feed has accepted: survives repeat-group folding and trimming, so a redelivered message is never added twice
  let sumEl = null, sumTextEl = null, sumMetaEl = null, sumDetailEl = null, sumHidden = false, sumDetailOpen = false; // (1.12.29) pinned chat summary bar; sumHidden was dropped by the 1.12.37 edit and broke every feed mount in Firefox strict mode (fixed 1.12.38)
  let sumLastAt = 0, sumBusy = false, sumLastLines = []; // last summary time; a summary is already being written
  let sumRunGen = 0; // (1.2.7) bumped on feed unmount: a summary run from before the unmount (previous channel) must discard its result instead of rendering/saving it on the new channel
  let sumPrevExtract = null; // (1.2.2) the previous window's extraction, in memory only: the AI is told how the mood changed since the last summary. Never stored — the saved-summary rule (last summary per channel only) stands.
  let sumRateBaseline = 0, sumLastSpikeAt = 0; // (1.2.0) rolling chat-speed baseline for spike detection
  let feedPending = [], feedIO = null, feedTwitchIds = new Map();   // rows waiting to be attached in the next frame; observer that pauses animated emotes outside the view
  let feedEntries = [];            // sorted by t (true message time): { t, arrival, kind:'kick'|'twitch'|'twitch-sys'|'combo', node, fp, src, m, seq }
  let feedSeeding = false, feedSeq = 0, feedDragging = false, feedHover = false, feedLastTop = 0, feedPinned = true, feedPaused = false, feedUnread = 0, feedFlushQueued = false, feedStart = 0, feedFontAt = 0;
  // (1.12.23) True-time ordering: Twitch latency (arrival - tmi-sent-ts), smoothed, for the status line. Kick has no server time.
  let twitchLag = { ema: 0, n: 0, last: 0, max: 0 };
  // (1.12.25) Combined-chat diagnostics: live counters for the in-feed panel
  // and the self-check, so a silent failure is visible instead of looking like
  // "combined chat doesn't work": rows arriving but hidden by a filter, the
  // emote map truncated, no first-msg tags, IRC connected but quiet, and so on.
  // Counts are per feed mount (reset when the Twitch channel changes or the
  // panel stops); "last ago" times tell idle chat apart from a stuck feed.
  let feedDiag = null;
  let blankRecoveryPending = null;
  function diagReset() {
    feedDiag = { startedAt: Date.now(), kickLive: 0, kickLastAt: 0, twitchLive: 0, twitchLastAt: 0, twitchHidden: {}, twitchFirst1: 0, twitchFirst0: 0, twitchFirstMissing: 0, twitchFirstHl: 0, twitchSys: {}, twitchEvents: {}, twitchDeletedMarked: 0, lateInserts: 0, lateInsertDistanceTotal: 0, lateInsertDistanceMax: 0, lateInsertAgeTotalMs: 0, lateInsertAgeMaxMs: 0, lateInsertBuckets: { near: 0, medium: 0, far: 0, veryFar: 0 }, insertComparisons: 0, sameTimestampInserts: 0, futureClamped: 0, uniKickInTwitch: 0, uniTwitchInKick: 0, uniEmoteFallback: 0, feedDropped: 0, feedTrimmed: 0, comboRows: 0, blankRecovered: 0, blankStartupIgnored: 0, blankRecoveryFailed: 0, blankRecoveryAttempts: 0, blankLastAt: 0, blankKind: '', blankMaxH: 0, blankPinned: false, blankCollapsedCount: 0, blankLastCollapsedAt: 0, blankLastEscalationAt: 0, blankClampCount: 0, blankClampSmall: 0, blankClampLarge: 0, blankClampMaxPx: 0, blankEmptyListAttempts: 0, blankZeroHeightSamples: 0, blankDetachedRows: 0, blankListReattached: 0, blankRealRecovered: 0, blankRealKind: '', blankRealLastAt: 0, blankRealMaxH: 0, blankRealPinned: false, blankFontRejected: 0, blankFontLastBad: '', blankFontReset: 0, repeatGroupsFormed: 0, repeatCollapsed: 0, repeatDeletedMembers: 0, repeatClosedGroupDeletes: 0, repeatInvariantChecks: 0, repeatInvariantFailures: 0, modRemoved: 0, modDeleteMatched: 0, modDeleteUnmatched: 0, modDeleteAmbiguous: 0, modDeleteGroupMember: 0, modDeleteRow: 0, modDeleteMatchNativeRow: 0, modDeleteMatchFingerprint: 0, modDeleteMatchAuthorText: 0, modDeleteNoNativeRow: 0, modDeleteNoFingerprint: 0, modDeleteNoText: 0, modDeleteNoUser: 0, modVanishedNoLinks: 0, modVanishedStillVisible: 0, modVanishedNoIdentity: 0, blankFontMissing: 0, blankFontBadSources: {}, mutationProfile: { batches: 0, last: null, worst: null, max: {} } };
  }
  diagReset();
  // (1.12.24) Twitch first-time fallback: users seen on Twitch this session,
  // only used when Twitch omits the first-msg tag (normally it is present).
  let twitchSeenUsers = new Set();
  // (1.12.23) Unified emotes: Twitch/7TV/BTTV/FFZ names sent by the background (name -> {url, src, anim}), and Kick emote
  // names learned from Kick rows seen this session (name -> {url}). Both are used to render emote words in the other feed.
  let twitchEmoteMap = new Map(), kickEmoteMap = new Map();
  const feedSrc = new WeakMap();   // native row element -> entry
  let mergedStartedFor = '', mergedStartedTwitch = '', feedEditEl = null, feedEditing = false, mergedDiagnostics = null, mergedConn = { state: 'off', error: '', login: '' }, mergedConnectedHideAt = 0;
  let procFresh = false, procChanged = false; // set by processEntry for the mirror hook

  // Saved Kick channel -> Twitch channel names (Settings: chat.twitchChannels, [{kick, twitch}]). Empty = default (same name as the Kick channel).
  function twitchOverrideFor(kick) {
    const list = Array.isArray(S.chat.twitchChannels) ? S.chat.twitchChannels : [];
    const hit = list.find((x) => x && String(x.kick || '').toLowerCase() === kick);
    const t = hit ? String(hit.twitch || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 25) : '';
    return t;
  }
  function saveTwitchOverride(kick, twitch) {
    const list = (Array.isArray(S.chat.twitchChannels) ? S.chat.twitchChannels : []).filter((x) => x && x.kick && String(x.kick).toLowerCase() !== kick);
    if (twitch) list.push({ kick, twitch });
    S.chat.twitchChannels = list.slice(-500);
    saveSettings();
    mergedStartedFor = ''; mergedTick(); // reconnect right away with the new name
  }
  function parseTwitchName(raw) {
    let v = String(raw || '').trim().toLowerCase();
    const m = /twitch\.tv\/([a-z0-9_]+)/.exec(v); if (m) v = m[1];
    v = v.replace(/^@/, '');
    return /^[a-z0-9_]{1,25}$/.test(v) ? v : '';
  }
  function mergedChannel() { return pageKind() === 'channel' ? (location.pathname.split('/').filter(Boolean)[0] || '').toLowerCase() : ''; }

  // Rows are added to feedEntries at once (so de-duplication sees them) but attached to the page in ONE batch per frame.
  function feedAttachPending() {
    if (!feedPending.length || !feedList) return;
    let list = feedPending.filter((e) => !e.dead && !e.attached);
    // (1.2.4) paused: the view is frozen, so new rows stay in feedPending; only rows the blank guard asked to re-attach (e.recover) go through
    if (feedPaused) { feedPending = list.filter((e) => !e.recover); list = list.filter((e) => e.recover); } else feedPending = [];
    if (!list.length) return;
    list.forEach((e) => { e.recover = false; });
    const tail = feedEntries.length - list.length;
    let suffix = tail >= 0;
    for (let i = 0; suffix && i < list.length; i++) if (feedEntries[tail + i] !== list[i]) suffix = false;
    if (suffix) { // the usual burst: all rows are the newest ones, in order -> a single fragment append
      const frag = document.createDocumentFragment();
      list.forEach((e) => { frag.appendChild(e.node); e.attached = true; });
      feedList.appendChild(frag);
    } else {
      // Index the sorted entries once per batch; avoid repeated indexOf scans.
      const positions = new Map();
      feedEntries.forEach((e, i) => positions.set(e, i));
      list.forEach((e) => {
        if (!e.node || e.dead) return;
        if (e.node.parentNode === feedList) { e.attached = true; return; }
        let ref = null;
        const at = positions.get(e);
        for (let i = (at == null ? 0 : at + 1); i < feedEntries.length; i++) {
          const next = feedEntries[i];
          if (next && !next.dead && next.attached && next.node && next.node.parentNode === feedList) { ref = next.node; break; }
        }
        if (ref && ref.parentNode !== feedList) ref = null;
        feedList.insertBefore(e.node, ref); e.attached = true;
      });
    }
    if (feedIO) list.forEach((e) => feedIO.observe(e.node));
  }
  function feedFlush() {
    feedFlushQueued = false;
    if (!feedEl) return;
    feedAttachPending();
    if (blankRecoveryPending && feedDiag) {
      const pending = blankRecoveryPending; blankRecoveryPending = null;
      const st = feedViewportStats();
      const recovered = !!(st && st.kids > 0 && (pending.kind === 'empty-list' ? st.kids > 0 : pending.kind === 'clamp' ? st.top <= Math.max(0, st.height - st.viewH) + 1 : pending.kind === 'gap' ? st.inView > 0 : pending.kind === 'detached-rows' ? st.kids > 0 : st.maxH >= 12));
      if (recovered) {
        feedDiag.blankRecovered += 1; feedDiag.blankLastAt = Date.now(); feedDiag.blankKind = pending.kind; feedDiag.blankMaxH = st.maxH || 0; feedDiag.blankPinned = pending.pinned;
        const startupEmpty = pending.kind === 'empty-list' && (pending.at - (feedDiag.startedAt || pending.at)) < 5000; // (1.2.4) the list simply was not populated yet on first mount: still a verified recovery, but not a layout collapse
        if (startupEmpty) feedDiag.blankStartupIgnored = (feedDiag.blankStartupIgnored || 0) + 1;
        if (pending.kind !== 'clamp' && !startupEmpty) { feedDiag.blankRealRecovered += 1; feedDiag.blankRealKind = pending.kind; feedDiag.blankRealLastAt = Date.now(); feedDiag.blankRealMaxH = st.maxH || 0; feedDiag.blankRealPinned = pending.pinned; }
      } else feedDiag.blankRecoveryFailed += 1;
    }
    if (feedPinned) { feedEl.scrollTop = feedEl.scrollHeight; feedUnread = 0; }
    if (feedPill) {
      // (1.2.4) hard pause: the pill is always there while paused, and its count is the number of rows held back
      if (feedPaused) { const n = feedBufferedCount(); feedPill.style.display = 'block'; feedPill.textContent = 'Paused \u2014 \u2193 Resume (' + (n >= FEED_PAUSE_BUFFER ? FEED_PAUSE_BUFFER + '+' : n) + ' new)'; }
      else feedPill.style.display = 'none';
    }
  }
  // requestAnimationFrame never fires in a hidden tab, so fall back to a timer there (the feed would otherwise fall behind while you are on another tab)
  function feedQueueFlush() {
    if (feedFlushQueued) return;
    feedFlushQueued = true;
    if (document.hidden) setTimeout(feedFlush, 250); else requestAnimationFrame(feedFlush);
  }
  const feedBottomGap = () => feedEl ? feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight : 0;
  // Only the person scrolling up may unpin the feed. Layout changes (a tall ASCII-art row, late emotes, rows trimmed from the top,
  // a tab coming back from the background) never do, so the feed can no longer get stuck on "N new messages".
  function feedUserUp() {
    if (!feedEl || feedPaused || feedEl.scrollHeight <= feedEl.clientHeight) return;
    feedPinned = false; feedPaused = true; // (1.2.4) a hard pause: scrolling back down no longer resumes, only the pill or the L key does
    if (feedDiag) { feedDiag.pauseCount = (feedDiag.pauseCount || 0) + 1; feedDiag.pauseStartedAt = Date.now(); }
    feedQueueFlush();
  }
  // (1.2.4) Rows held back while paused: inserted in feedEntries (dedupe, repeat groups and moderation still see them) but not attached.
  function feedBufferedCount() { let n = 0; for (let i = 0; i < feedPending.length; i++) { const e = feedPending[i]; if (e && !e.dead && !e.attached) n++; } return n; }
  function feedTrim() { while (feedEntries.length > FEED_MAX) { if (feedDiag) feedDiag.feedTrimmed += 1; feedDrop(feedEntries.shift()); } }
  // Paused: nothing visible is ever trimmed (the view stays static); only the unseen backlog is capped, oldest first, in batches.
  function feedCapBuffer() {
    if (feedPending.length <= FEED_PAUSE_BUFFER + 250) return;
    const live = feedPending.filter((e) => e && !e.dead && !e.attached);
    const excess = live.length - FEED_PAUSE_BUFFER;
    if (excess <= 0) { feedPending = live; return; }
    const drop = live.slice(0, excess);
    feedPending = live.slice(excess);
    if (feedDiag) feedDiag.pauseDropped = (feedDiag.pauseDropped || 0) + drop.length;
    drop.forEach((e) => feedDrop(e));
  }
  function feedResume() {
    if (!feedPaused) return;
    const n = feedBufferedCount();
    feedPaused = false; feedPinned = true; feedUnread = 0;
    if (feedDiag) { feedDiag.resumeCount = (feedDiag.resumeCount || 0) + 1; feedDiag.pauseMaxBuffered = Math.max(feedDiag.pauseMaxBuffered || 0, n); }
    feedTrim(); // oldest (already shown) rows leave first; the held rows are the newest, so they stay
    feedFlush(); // one batched attach, then pinned to the bottom
  }
  // Feed viewport measurement, shared by the blank guard and the
  // diagnostics report (so the next report can prove which container was
  // blank and whether the guard fired).
  function feedViewportStats() {
    if (!feedEl || !feedList) return null;
    const kids = feedList.children;
    const viewH = feedEl.clientHeight || 0;
    const top = feedEl.scrollTop || 0;
    const bottom = top + viewH;
    let inView = 0, totalH = 0, maxH = 0, firstBelow = -1, laidOut = false;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      const h = el.offsetHeight || 0;
      if (h > 0) laidOut = true;
      const t = el.offsetTop, b = t + h;
      const intersects = b > top && t < bottom;
      const zeroHeightInside = h === 0 && t >= top && t < bottom;
      if (intersects || zeroHeightInside) { inView++; totalH += Math.max(0, Math.min(b, bottom) - Math.max(t, top)); if (h > maxH) maxH = h; }
      else if (firstBelow < 0 && t >= bottom) firstBelow = i;
    }
    const root = getChatRoot();
    let nativeRows = 0, nativeMaxH = 0;
    if (root) {
      const rows = root.querySelectorAll('[data-index]');
      nativeRows = rows.length;
      for (let i = 0; i < Math.min(rows.length, 50); i++) { const h = rows[i].offsetHeight || 0; if (h > nativeMaxH) nativeMaxH = h; }
    }
    const detachedEntries = feedEntries.reduce((n, e) => n + (e && !e.dead && e.attached && e.node && e.node.parentNode !== feedList ? 1 : 0), 0);
    return { kids: kids.length, viewH, top, height: feedEl.scrollHeight || 0, bottom, inView, totalH, maxH, firstBelow, laidOut, listAttached: feedList.parentNode === feedEl, detachedEntries,
      nativeTop: root ? root.scrollTop || 0 : 0, nativeHeight: root ? root.scrollHeight || 0 : 0, nativeView: root ? root.clientHeight || 0 : 0,
      nativeRows, nativeMaxH };
  }

  // (1.2.0, blank-guard fix 2) The first guard only ran while scrolled up
  // (it returned early when feedPinned) and only detected a viewport with
  // NO row intersecting it. The live blank on 2026-12-09 happened while
  // pinned (report: pinned true, native atBottom true, no pill), with rows
  // in the viewport that had collapsed to their padding height — the
  // screenshot showed exactly two 8px tinted bands (a mod-highlighted
  // Twitch row and a system row, both 4px top + 4px bottom padding, content
  // height 0) and nothing else. Those rows intersect the viewport, so the
  // old guard saw them and did nothing, and blankRecovered stayed 0. This
  // version therefore:
  //  - runs pinned AND unpinned (pinned recovery scrolls to the live edge;
  //    unpinned recovery never re-pins — it only fixes layout or moves to
  //    the nearest real row),
  //  - treats "rows in view but the tallest is under 12px" as blank (a
  //    real chat row is ~30px tall), and
  //  - forces a layout reflow (display toggle + font re-sync) for
  //    collapsed rows, with a 5s cooldown so it retries while the collapse
  //    persists without toggling every second, and re-clones the visible
  //    Kick rows after 3 collapsed recoveries in case the clones went stale.
  function feedBlankGuard() {
    if (!feedEl || !feedList) return;
    if (feedList.parentNode !== feedEl) { feedEl.appendChild(feedList); if (feedDiag) feedDiag.blankListReattached += 1; }
    const kids = feedList.children;
    const queueRecovery = (kind, maxH) => {
      if (feedDiag) feedDiag.blankRecoveryAttempts += 1;
      blankRecoveryPending = { kind, maxH: maxH || 0, pinned: feedPinned, at: Date.now() };
    };
    const detached = feedEntries.filter((e) => e && !e.dead && e.attached && e.node && e.node.parentNode !== feedList);
    if (detached.length) {
      detached.forEach((e) => { e.attached = false; e.recover = true; if (!feedPending.includes(e)) feedPending.push(e); });
      if (feedDiag) feedDiag.blankDetachedRows += detached.length;
      queueRecovery('detached-rows', 0); feedQueueFlush(); return;
    }
    if (!kids.length) {
      if (feedEntries.length) {
        const now = Date.now();
        if (feedDiag && now - (feedDiag.blankEmptyListLastAt || 0) < 1000) return;
        if (feedDiag) { feedDiag.blankEmptyListLastAt = now; feedDiag.blankEmptyListAttempts += 1; }
        feedEntries.forEach((e) => {
          if (!e.dead && e.node && e.node.parentNode !== feedList && !feedPending.includes(e)) { e.attached = false; e.recover = true; feedPending.push(e); }
        });
        if (feedPending.length) { queueRecovery('empty-list', 0); feedQueueFlush(); }
      }
      return;
    }
    const st = feedViewportStats();
    if (!st || !st.viewH) return;
    const maxTop = Math.max(0, st.height - st.viewH);
    if (st.top > maxTop) {
      const delta = st.top - maxTop;
      feedEl.scrollTop = maxTop;
      if (feedDiag) {
        feedDiag.blankClampCount += 1; feedDiag.blankClampMaxPx = Math.max(feedDiag.blankClampMaxPx || 0, delta);
        if (delta > 8) feedDiag.blankClampLarge += 1; else feedDiag.blankClampSmall += 1;
      }
      if (delta > 8) { queueRecovery('clamp', st.maxH); feedQueueFlush(); }
      return;
    }
    if (st.inView === 0 && st.laidOut) {
      const target = st.firstBelow >= 0 ? kids[st.firstBelow].offsetTop : maxTop;
      feedEl.scrollTop = Math.min(target, maxTop); queueRecovery('gap', 0); feedQueueFlush(); return;
    }
    if (!st.laidOut || st.maxH < 12) {
      const now = Date.now();
      if (feedDiag) feedDiag.blankZeroHeightSamples += 1;
      if (feedDiag && now - (feedDiag.blankLastCollapsedAt || 0) < 5000) return;
      feedEl.style.fontSize = feedFontGood || FEED_FONT_DEFAULT; feedFontAt = 0;
      if (feedDiag) feedDiag.blankFontReset += 1;
      feedList.style.display = 'none'; void feedList.offsetHeight; feedList.style.display = '';
      feedSyncFont();
      if (feedDiag) { feedDiag.blankLastCollapsedAt = now; feedDiag.blankCollapsedCount += 1; }
      let st2 = feedViewportStats();
      if (st2 && (!st2.laidOut || st2.maxH < 12)) { feedRebuildVisibleRows(); st2 = feedViewportStats(); if (feedDiag) feedDiag.blankLastEscalationAt = now; }
      if (st2 && st2.laidOut && st2.maxH >= 12) queueRecovery('collapsed', st2.maxH);
      else if (feedDiag) feedDiag.blankRecoveryFailed += 1;
      if (feedPinned) feedEl.scrollTop = feedEl.scrollHeight;
      feedQueueFlush();
    }
  }

  // (1.2.1) Rebuild the rows currently in view from their source data:
  // Kick rows re-cloned from the native list (kickRefresh), Twitch rows
  // rebuilt from the stored message (twitchNode + flags + translation
  // state). Used by the blank guard when a collapse survives a font reset
  // + reflow — the attached nodes themselves are stale, so refreshing the
  // font is not enough. The entry objects (and their order) are kept;
  // only the DOM node is swapped in place, so no message is lost or
  // duplicated.
  function feedRebuildVisibleRows() {
    if (!feedEl || !feedList) return;
    const top = feedEl.scrollTop || 0, bottom = top + (feedEl.clientHeight || 0);
    const before = feedViewportStats();
    const rebuildAll = !!(before && before.kids && before.maxH < 12);
    feedEntries.forEach((e) => {
      if (!e.attached || !e.node || e.dead) return;
      const t = e.node.offsetTop, b = t + (e.node.offsetHeight || 0);
      if (!rebuildAll && (b <= top || t >= bottom)) return; // normally only visible rows; all rows if the feed collapsed completely
      if (e.kind === 'kick' && e.src && e.src.isConnected) { kickRefresh(e, e.src); return; }
      if (e.kind === 'twitch' && e.m) {
        const wasOff = !!e.node.__kvxOff;
        const fresh = twitchNode(e.m);
        if (feedIO) feedIO.unobserve(e.node);
        e.node.replaceWith(fresh);
        e.node = fresh;
        twitchApplyFlags(e);
        if (e.trText) trApplyTranslated(e); else trMarkBody(e);
        if (wasOff) rowActive(fresh, false);
        if (feedIO) feedIO.observe(fresh);
        repeatBadgeSync(e); // (1.2.1) the rebuild replaced the node: put the repeat-count badge back
      }
      if (e.kind === 'twitch-sys' && e.ev) {
        const fresh = twitchSysNode(e.ev);
        e.node.replaceWith(fresh); e.node = fresh;
      }
    });
  }

  // (1.2.1) Feed font-size guard: Kick's chat font sizes live in this
  // range; anything outside it (0px, empty, absurd) is a poisoned sample
  // from the live DOM, never a real chat size. FEED_FONT_DEFAULT is Kick's
  // default chat size, used until a good sample is seen.
  const FEED_FONT_MIN_PX = 10, FEED_FONT_MAX_PX = 24, FEED_FONT_DEFAULT = '13px';
  let feedFontGood = ''; // last sampled size inside the sane range

  function feedSyncFont() {
    if (!feedEl || Date.now() - feedFontAt < 2000) return;
    feedFontAt = Date.now();
    // Only sample a real native chat-message body. Falling back to the page
    // body or an empty chat container measures unrelated typography and was
    // responsible for noisy rejected samples in short diagnostic sessions.
    const sample = feedRoot && feedRoot.querySelector(MSG_SEL + ' span[class*="leading-"]');
    if (!sample || !sample.isConnected) {
      if (feedDiag) feedDiag.blankFontMissing = (feedDiag.blankFontMissing || 0) + 1;
      return;
    }
    const cs = getComputedStyle(sample);
    // (1.2.1) Never adopt a poisoned font size. The size is sampled from
    // Kick's live DOM, and the live 2026-12-09 Firefox report proved that
    // sample can come back ~0px (a font-size:0 ancestor in the live page):
    // with .kvx-mrow { max-height: 11em } that caps every row's content
    // height to ~0, so Twitch rows render as 8px padding bands, Kick rows
    // as 0px, and the feed goes black — reproduced exactly in a real
    // browser (font 0px -> Twitch 8px, Kick 0px, avg 5.1px, matching the
    // live maxRowH 8 / ~6px avg). The old code applied the sample blindly,
    // and the guard's recovery called feedSyncFont() again, so the poisoned
    // size was re-applied on every Twitch message and no recovery could
    // hold (9 collapses in 3 minutes). A sample outside the sane chat
    // range [10px, 24px] is rejected: the last good size stays, and the
    // rejection is counted so a future report shows the poisoning attempt
    // instead of a silent collapse.
    const px = parseFloat(cs.fontSize);
    if (Number.isFinite(px) && px >= FEED_FONT_MIN_PX && px <= FEED_FONT_MAX_PX) {
      feedFontGood = cs.fontSize;
      feedEl.style.fontSize = cs.fontSize;
    } else {
      if (feedDiag) {
        feedDiag.blankFontRejected = (feedDiag.blankFontRejected || 0) + 1;
        const source = (sample.tagName || 'node').toLowerCase() + (typeof sample.className === 'string' && sample.className ? '.' + sample.className.split(/\s+/).slice(0, 3).join('.') : '');
        const bad = (cs.fontSize || '(empty)') + ' @ ' + source.slice(0, 80);
        feedDiag.blankFontLastBad = bad;
        feedDiag.blankFontBadSources[bad] = (feedDiag.blankFontBadSources[bad] || 0) + 1;
      }
      feedEl.style.fontSize = feedFontGood || FEED_FONT_DEFAULT;
      if (!feedFontGood) feedFontGood = FEED_FONT_DEFAULT;
    }
    feedEl.style.fontFamily = cs.fontFamily; feedEl.style.color = cs.color;
  }

  function setFeedStatus() {
    if (!feedStatusEl) return;
    // (1.2.3) the moderation button only shows while the feature is on; if
    // the toggle is turned off while the modal is open, close it.
    if (feedModBtn) feedModBtn.style.display = modLogOn() ? '' : 'none';
    if (!modLogOn() && modLogOpen) toggleModLog(false);
    const s = mergedConn.state, d = mergedDiagnostics || {};
    let text = '', cls = 'kvx-fs-info';
    if (s === 'connected') {
      if (Date.now() > mergedConnectedHideAt) { // after a few seconds: a slim line that stays, so the channel name can still be edited
        feedStatusEl.style.display = feedEditing ? 'none' : 'flex'; feedStatusEl.className = 'kvx-feed-status kvx-fs-slim';
        feedStatusEl.firstChild.textContent = 'Twitch: ' + (mergedConn.login || mergedChannel()) + (twitchOverrideFor(mergedChannel()) ? ' (custom)' : '') + twitchLagText();
        feedStatusEl.title = 'Click to change the Twitch channel for this Kick channel'; if (feedRetryBtn) feedRetryBtn.style.display = 'none'; return;
      }
      text = 'Twitch chat connected' + (mergedConn.login ? ' (' + mergedConn.login + ')' : '') + (twitchOverrideFor(mergedChannel()) ? ' · custom' : '') + twitchLagText();
    } else if (s === 'error' || s === 'reconnecting' || s === 'disconnected') {
      text = 'Twitch: ' + (mergedConn.error || s); cls = 'kvx-fs-err';
    } else text = 'Twitch chat: connecting' + (d.stage ? ' (' + d.stage + ')' : '') + '…';
    feedStatusEl.style.display = feedEditing ? 'none' : 'flex';
    feedStatusEl.className = 'kvx-feed-status ' + cls;
    feedStatusEl.firstChild.textContent = text;
    feedStatusEl.title = text;
    if (feedRetryBtn) feedRetryBtn.style.display = cls === 'kvx-fs-err' ? '' : 'none';
  }

  // (1.12.25) In-feed diagnostics panel: click ⓘ in the feed status line.
  // Shows live combined-chat state — per-platform counts, last-message times,
  // first-msg tags, hidden-row reasons, emote-map coverage, IRC counts — plus
  // computed warnings that name the likely cause, and a Copy button so the
  // whole thing can be pasted into a report. Rebuilt while open (mergedTick
  // runs every second); closed costs nothing.
  const diagAgo = (t) => {
    if (!t) return '—';
    const s = (Date.now() - t) / 1000;
    if (s < 60) return Math.round(s) + 's ago';
    return Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's ago';
  };
  const diagBreakdown = (obj) => {
    const ks = Object.keys(obj || {});
    if (!ks.length) return '0';
    return ks.map((k) => k + ': ' + obj[k]).join(', ');
  };
  function feedDiagWarnings() {
    const w = [];
    const s = mergedConn.state, d = mergedDiagnostics || {}, dg = feedDiag || {};
    const uptimeS = (Date.now() - (dg.startedAt || Date.now())) / 1000;
    if (s !== 'connected') w.push({ level: 'warn', text: 'Twitch is not connected (' + s + (mergedConn.error ? ': ' + mergedConn.error : '') + ').' });
    else if (dg.twitchLive === 0 && uptimeS > 30) w.push({ level: document.hidden ? 'info' : 'warn', text: 'Twitch is connected but no Twitch messages have arrived in ' + Math.round(uptimeS) + 's — the Twitch channel may be offline, or its chat is quiet.' });
    if (uptimeS > 60 && (!dg.kickLastAt || Date.now() - dg.kickLastAt > 60000)) {
      // (1.2.6) Only a WARN when Kick messages were flowing and then stopped while you are watching a playing stream; otherwise the chat is just quiet or the channel is offline.
      const mv = mainVideo(), playing = !!(mv && !mv.paused && !mv.ended && mv.readyState >= 3);
      const expected = document.hidden || !playing || (!dg.kickLastAt && uptimeS < 180);
      w.push({ level: expected ? 'info' : 'warn', text: expected ? 'No live Kick messages in over 60s — the chat is quiet, the channel is offline, or this tab is in the background.' : 'No live Kick messages in over 60s — chat may be quiet, or Kick stopped rendering new rows (scroll the native chat to check).' });
    }
    const hidden = Object.values(dg.twitchHidden || {}).reduce((a, b) => a + b, 0);
    if (hidden) w.push({ level: 'info', text: hidden + ' Twitch row(s) arrived but were hidden: ' + diagBreakdown(dg.twitchHidden) + ' — check Filters if the feed looks empty.' });
    if (d.emoteMap && d.emoteMap.capped) w.push({ level: 'warn', text: 'Emote map capped: ' + d.emoteMap.sent + ' of ' + d.emoteMap.available + ' Twitch/7TV/BTTV/FFZ names sent — some channel emotes will not render in Kick rows.' });
    if (dg.twitchFirstMissing) w.push({ level: 'info', text: dg.twitchFirstMissing + ' Twitch message(s) arrived without a first-msg tag — the session fallback marked first-seen users instead.' });
    if (twitchLag.ema > 2000) w.push({ level: 'warn', text: 'Twitch lag is high (~' + (twitchLag.ema / 1000).toFixed(1) + 's) — rows may slot in late; see Late inserts below.' });
    if ((d.badgeUnmatched || []).length) w.push({ level: 'info', text: 'Twitch badge tags with no image: ' + d.badgeUnmatched.slice(0, 5).join(', ') + '.' });
    const errs = [...(d.badgeErrors || []), ...(d.extraErrors || []), ...(d.sevenTvErrors || [])];
    const real7 = (d.sevenTvErrors || []).filter((x) => !/has no 7TV emote set/.test(x));
    const ffzOnly = (d.extraErrors || []).length && d.extraErrors.every((x) => /^ffz/i.test(x)) && !(d.badgeErrors || []).length && !real7.length && (d.bttvGlobalEmotes || 0) > 0;
    if (ffzOnly) w.push({ level: 'info', text: 'FrankerFaceZ emotes unavailable (' + d.extraErrors[0] + ') — BTTV and 7TV are loaded, so only FFZ-only emote names will not render.' });
    else if (errs.length) w.push({ level: 'warn', text: 'Emote/badge load error: ' + errs[0] });
    if (d.initError) w.push({ level: 'warn', text: 'Setup problem: ' + d.initError });
    if (!S.chat.twitchEvents) w.push({ level: 'info', text: 'Twitch event rows are off — subs, raids and room-state rows will not appear.' + (modLogOn() ? ' Moderation (deletes, timeouts, bans) is in the moderation log.' : ' Moderation rows will not appear either.') });
    if (s === 'connected' && !twitchEmoteMap.size) w.push({ level: 'warn', text: 'No Twitch emote map received yet — unified emotes in Kick rows cannot render.' });
    if ((dg.blankRealRecovered || 0)) w.push({ level: 'warn', text: 'Blank chat guard recovered ' + dg.blankRealRecovered + ' time(s) — last ' + diagAgo(dg.blankRealLastAt) + ' (' + (dg.blankRealKind || '?') + (dg.blankRealPinned ? ', pinned' : ', scrolled up') + ', tallest row in view ' + (dg.blankRealMaxH || 0) + 'px). If this keeps growing, the feed layout is collapsing repeatedly.' });
    if ((dg.blankRecoveryFailed || 0)) w.push({ level: 'warn', text: 'Blank-feed recovery failed ' + dg.blankRecoveryFailed + ' time(s); inspect feed container and row dimensions.' });
    if ((dg.repeatInvariantFailures || 0)) w.push({ level: 'warn', text: 'Repeat-group integrity check found ' + dg.repeatInvariantFailures + ' inconsistent group state(s).' });
    if ((dg.modDeleteUnmatched || 0) || (dg.modDeleteAmbiguous || 0)) w.push({ level: 'info', text: 'Kick deletion matching: ' + (dg.modDeleteUnmatched || 0) + ' unmatched and ' + (dg.modDeleteAmbiguous || 0) + ' ambiguous; only unique matches are removed automatically.' });
    return w;
  }
  function feedDiagSections() {
    const d = mergedDiagnostics || {}, dg = feedDiag || {};
    const irc = d.irc || {};
    const feedCounts = { kick: 0, twitch: 0, sys: 0 };
    feedEntries.forEach((e) => { if (e.kind === 'kick') feedCounts.kick += 1; else if (e.kind === 'twitch') feedCounts.twitch += 1; else feedCounts.sys += 1; });
    const em = d.emoteMap || {};
    return [
      { sec: 'Connection', rows: [
        ['Kick channel', mergedChannel() || '—'],
        ['Twitch channel', (mergedConn.login || mergedChannel()) + (twitchOverrideFor(mergedChannel()) ? ' (custom)' : ' (same name)')],
        ['State', mergedConn.state + (d.stage ? ' · stage ' + d.stage : '') + (mergedConn.error ? ' · ' + mergedConn.error : '')],
        ['Channel ID', d.channelId || '—'],
        ['IRC lines', String(irc.lines || 0) + ' (chat ' + (irc.privmsg || 0) + ' · notices ' + (irc.usernotice || 0) + ' · clear ' + ((irc.clearchat || 0) + (irc.clearmsg || 0)) + ' · roomstate ' + (irc.roomstate || 0) + ')'],
        ['Last IRC message', diagAgo(irc.lastAt) + (irc.lastCommand ? ' (' + irc.lastCommand + ')' : '')],
        ['Reconnects', String(irc.reconnects || 0) + ' · attempt ' + (d.attempt || 0)],
        ['Uptime', Math.round((Date.now() - (dg.startedAt || Date.now())) / 1000) + 's'],
      ] },
      { sec: 'Messages', rows: [
        ['Rows in feed', feedEntries.length + ' (Kick ' + feedCounts.kick + ' · Twitch ' + feedCounts.twitch + ' · system ' + feedCounts.sys + ')'],
        ['Kick live', dg.kickLive + ' · last ' + diagAgo(dg.kickLastAt)],
        ['Twitch live', dg.twitchLive + ' · last ' + diagAgo(dg.twitchLastAt)],
        ['Twitch hidden', diagBreakdown(dg.twitchHidden)],
        ['Chat speed', feedRate().toFixed(1) + '/s'],
        ['Dropped / trimmed', dg.feedDropped + ' / ' + dg.feedTrimmed],
        ['Pause', (feedPaused ? 'PAUSED · ' + feedBufferedCount() + ' held' : 'live (pinned to bottom)') + ' · ' + (dg.pauseCount || 0) + ' pauses, ' + (dg.resumeCount || 0) + ' resumes, max held ' + (dg.pauseMaxBuffered || 0) + ', dropped past cap ' + (dg.pauseDropped || 0)],
        ['Repeated messages', (dg.repeatGroupsFormed || 0) + ' groups formed · ' + (dg.repeatCollapsed || 0) + ' messages folded into groups · ' + repeatGroups.size + ' open now' + (repeatOn() ? '' : ' · off (setting)')],
        ['Blank guard', (dg.blankRecovered || 0) + ' verified recoveries · ' + (dg.blankRecoveryAttempts || 0) + ' attempts · ' + (dg.blankRecoveryFailed || 0) + ' failed' + (dg.blankRecovered ? ' · last ' + diagAgo(dg.blankLastAt) + ' (' + (dg.blankKind || '?') + (dg.blankPinned ? ', pinned' : ', scrolled up') + ', tallest row ' + (dg.blankMaxH || 0) + 'px)' : ' · none verified') + ((dg.blankClampCount || 0) ? ' · clamp adjustments: ' + dg.blankClampCount + ' (small ' + (dg.blankClampSmall || 0) + ', large ' + (dg.blankClampLarge || 0) + ', max ' + (dg.blankClampMaxPx || 0) + 'px)' : '') + ((dg.blankEmptyListAttempts || 0) ? ' · empty-list attempts: ' + dg.blankEmptyListAttempts : '') + ((dg.blankDetachedRows || 0) ? ' · detached rows requeued: ' + dg.blankDetachedRows : '') + ((dg.blankListReattached || 0) ? ' · feed list reattached: ' + dg.blankListReattached : '') + ((dg.blankZeroHeightSamples || 0) ? ' · zero-height samples: ' + dg.blankZeroHeightSamples : '') + ((dg.blankFontRejected || 0) ? ' · bad font samples rejected: ' + dg.blankFontRejected + (dg.blankFontLastBad ? ' (last: ' + dg.blankFontLastBad + ')' : '') : '') + ((dg.blankFontMissing || 0) ? ' · no native font sample: ' + dg.blankFontMissing : '') + ((dg.blankFontReset || 0) ? ' · font resets: ' + dg.blankFontReset : '')],
        ['Feed scroll', (() => { const st = feedViewportStats(); return st ? 'top ' + st.top + ' / height ' + st.height + ' · view ' + st.viewH + ' · rows in view ' + st.inView + ' · tallest ' + st.maxH + 'px · list attached ' + (st.listAttached ? 'yes' : 'no') + ' · detached entries ' + st.detachedEntries : '—'; })()],
        ['Mutation profile', (() => { const p = dg.mutationProfile || {}; const w = p.worst; return p.batches ? p.batches + ' batches · worst ' + (w ? w.totalMs + 'ms / ' + w.records + ' records (' + Object.entries(w.phases || {}).map(([k,v]) => k + ' ' + v + 'ms').join(', ') + ')' : '—') : 'not sampled'; })()],
        ['Live-pass extraction cache', 'extracted ' + (counters['live:extract'] || 0) + ' · reused ' + (counters['live:cache-hit'] || 0) + ' · cache reuse ' + (((counters['live:extract'] || 0) + (counters['live:cache-hit'] || 0)) ? Math.round(100 * (counters['live:cache-hit'] || 0) / ((counters['live:extract'] || 0) + (counters['live:cache-hit'] || 0))) : 0) + '%'],
      ] },
      { sec: 'First-time chatters (Twitch only)', rows: [
        ['first-msg=1', String(dg.twitchFirst1)],
        ['first-msg=0', String(dg.twitchFirst0)],
        ['tag missing', String(dg.twitchFirstMissing)],
        ['Highlighted green', String(dg.twitchFirstHl)],
        ['Setting', 'newChatters ' + (S.highlights.newChatters ? 'on' : 'off') + ' · Highlights master ' + (S.highlights.enabled ? 'on' : 'off') + ' (first-time does not need the master switch)'],
      ] },
      { sec: 'Latency & ordering', rows: [
        ['Twitch lag', 'EMA ' + Math.round(twitchLag.ema) + 'ms · last ' + twitchLag.last + 'ms · max ' + twitchLag.max + 'ms · ' + twitchLag.n + ' messages'],
        ['Late inserts', String(dg.lateInserts) + ' · avg distance ' + (dg.lateInserts ? (dg.lateInsertDistanceTotal / dg.lateInserts).toFixed(1) : '0') + ' rows · max ' + (dg.lateInsertDistanceMax || 0) + ' · avg age ' + (dg.lateInserts ? Math.round(dg.lateInsertAgeTotalMs / dg.lateInserts) : 0) + 'ms · max age ' + (dg.lateInsertAgeMaxMs || 0) + 'ms'],
        ['Insertion distances', '1–5: ' + (dg.lateInsertBuckets.near || 0) + ' · 6–25: ' + (dg.lateInsertBuckets.medium || 0) + ' · 26–100: ' + (dg.lateInsertBuckets.far || 0) + ' · 100+: ' + (dg.lateInsertBuckets.veryFar || 0) + ' · comparisons ' + (dg.insertComparisons || 0) + ' · equal-time ' + (dg.sameTimestampInserts || 0)],
        ['Future-clamped', String(dg.futureClamped) + ' (clock skew)'],
      ] },
      { sec: 'Emotes', rows: [
        ['Unified map sent', (em.sent || twitchEmoteMap.size) + (em.available ? ' of ' + em.available + ' names' + (em.capped ? ' — CAPPED at ' + em.cap : '') : '')],
        ['Sources', '7TV ' + (d.sevenTvChannelEmotes || 0) + ' channel + ' + (d.sevenTvGlobalEmotes || 0) + ' global · BTTV ' + (d.bttvChannelEmotes || 0) + ' + ' + (d.bttvGlobalEmotes || 0) + ' · FFZ ' + (d.ffzChannelEmotes || 0) + ' + ' + (d.ffzGlobalEmotes || 0)],
        ['Rendered in Twitch rows (Kick emotes)', String(dg.uniKickInTwitch) + ' · Kick emotes known this session: ' + kickEmoteMap.size],
        ['Rendered in Kick rows (Twitch/7TV/BTTV/FFZ)', String(dg.uniTwitchInKick)],
        ['Emote images saved by the fallback', String(dg.uniEmoteFallback) + ' (Kick built-in emotes whose 7TV image failed)'],
      ] },
      { sec: 'Events & moderation', rows: [
        ['Moderation rows', diagBreakdown(dg.twitchSys)],
        ['Event rows', diagBreakdown(dg.twitchEvents)],
        ['Twitch deleted rows removed', String(dg.twitchDeletedMarked)],
        ['Kick delete matching', 'matched ' + (dg.modDeleteMatched || 0) + ' · unmatched ' + (dg.modDeleteUnmatched || 0) + ' · ambiguous ' + (dg.modDeleteAmbiguous || 0)],
        ['Kick delete effects', 'group members ' + (dg.modDeleteGroupMember || 0) + ' · feed rows ' + (dg.modDeleteRow || 0)],
        ['Kick match methods', 'native row ' + (dg.modDeleteMatchNativeRow || 0) + ' · fingerprint ' + (dg.modDeleteMatchFingerprint || 0) + ' · author+text ' + (dg.modDeleteMatchAuthorText || 0)],
        ['Kick unmatched reasons', 'no row ' + (dg.modDeleteNoNativeRow || 0) + ' · no fingerprint ' + (dg.modDeleteNoFingerprint || 0) + ' · no text ' + (dg.modDeleteNoText || 0) + ' · no user ' + (dg.modDeleteNoUser || 0)],
        ['Vanished rows ignored', 'no links ' + (dg.modVanishedNoLinks || 0) + ' · still visible/duplicate ' + (dg.modVanishedStillVisible || 0) + ' · missing identity ' + (dg.modVanishedNoIdentity || 0)],
        ['Repeat integrity', (dg.repeatInvariantChecks || 0) + ' checks · ' + (dg.repeatInvariantFailures || 0) + ' failures · ' + (dg.repeatDeletedMembers || 0) + ' deleted members (' + (dg.repeatClosedGroupDeletes || 0) + ' after group close) · ' + repeatByMsgId.size + ' Twitch delete IDs tracked'], // (1.2.3) renamed: deletes leave the feed now, they are not marked in place any more
        ['Moderation event accounting', 'received ' + (counters['mod:received'] || 0) + ' · accepted ' + (counters['mod:accepted'] || 0) + ' · duplicates skipped ' + (counters['mod:duplicate-skipped'] || 0) + ' · identified deletes use 10m identity dedupe; anonymous deletes 5s'],
        ['Moderation log', modLog.length + ' entries (newest first) · ' + (dg.modRemoved || 0) + ' rows removed from the feed'],
        ['Combo rows', String(dg.comboRows || 0)],
        ['Room state', d.roomState ? Object.entries(d.roomState).filter(([, v]) => v).map(([k, v]) => k + '=' + v).join(', ') || 'all modes off' : '—'],
      ] },
    ];
  }
  function feedDiagText() {
    const lines = ['Kick Companion — combined chat diagnostics', 'Kick: ' + (mergedChannel() || '—') + '  Twitch: ' + (mergedConn.login || mergedChannel()) + '  State: ' + mergedConn.state, ''];
    feedDiagSections().forEach((s) => { lines.push('[' + s.sec + ']'); s.rows.forEach((r) => lines.push(r[0] + ': ' + r[1])); lines.push(''); });
    const ws = feedDiagWarnings();
    lines.push('[Warnings]'); lines.push(ws.length ? ws.map((w) => (w.level === 'warn' ? 'WARN ' : 'INFO ') + w.text).join('\n') : 'none');
    return lines.join('\n');
  }
  function renderFeedDiag() {
    if (!feedDiagEl || !feedDiagOpen) return;
    feedDiagEl.textContent = '';
    const head = document.createElement('div'); head.className = 'kvx-fd-head';
    const title = document.createElement('span'); title.textContent = 'Combined chat diagnostics';
    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = 'Copy';
    copy.addEventListener('click', () => {
      const txt = feedDiagText();
      const done = () => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, () => fallbackCopy(txt, done));
      else fallbackCopy(txt, done);
    });
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '✕'; close.title = 'Close diagnostics';
    close.addEventListener('click', () => toggleFeedDiag());
    head.append(title, copy, close);
    feedDiagEl.appendChild(head);
    const ws = feedDiagWarnings();
    ws.forEach((w) => {
      const r = document.createElement('div'); r.className = 'kvx-fd-row kvx-fd-' + w.level;
      const k = document.createElement('span'); k.className = 'kvx-fd-k'; k.textContent = w.level === 'warn' ? '⚠' : 'ℹ';
      const v = document.createElement('span'); v.className = 'kvx-fd-v'; v.textContent = w.text;
      r.append(k, v); feedDiagEl.appendChild(r);
    });
    feedDiagSections().forEach((s) => {
      const h = document.createElement('div'); h.className = 'kvx-fd-sec'; h.textContent = s.sec; feedDiagEl.appendChild(h);
      s.rows.forEach((row) => {
        const r = document.createElement('div'); r.className = 'kvx-fd-row';
        const k = document.createElement('span'); k.className = 'kvx-fd-k'; k.textContent = row[0];
        const v = document.createElement('span'); v.className = 'kvx-fd-v'; v.textContent = row[1];
        r.append(k, v); feedDiagEl.appendChild(r);
      });
    });
  }
  function fallbackCopy(txt, done) {
    try {
      const ta = document.createElement('textarea'); ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      if (document.execCommand('copy')) done(); else toast('Copy failed — select the panel text manually');
      ta.remove();
    } catch (_) { toast('Copy failed — select the panel text manually'); }
  }
  function toggleFeedDiag() {
    if (!feedDiagEl) return;
    feedDiagOpen = !feedDiagOpen;
    feedDiagEl.style.display = feedDiagOpen ? 'block' : 'none';
    if (feedDiagOpen) {
      if (modLogOpen) { modLogOpen = false; if (modLogEl) modLogEl.style.display = 'none'; } // (1.2.3) one sticky panel at a time
      feedUserUp(); // opening diagnostics unpins the feed (like scrolling up) so live rows stop pulling it back to the bottom
      if (feedEl) feedEl.scrollTop = 0;
      renderFeedDiag();
    }
    if (sumEl) sumEl.style.display = (feedDiagOpen || modLogOpen || sumHidden || !S.summary || !S.summary.enabled) ? 'none' : ''; // (1.12.29) the summary bar hides while diagnostics is open, so the two sticky bars never overlap
  }

  /* ----- Moderation modal (1.2.3) -----
     One combined log for Twitch + Kick moderation (deletes, timeouts, bans),
     like the combined chat feed. The feed stays clean chat only: a deleted
     row is removed entirely (no "Deleted by a moderator" placeholder) and
     timeout/ban event rows never enter the feed. The modal opens only when
     the user taps the ⚖ button in the feed status line, never on its own.
     When chat.moderationLog is off, everything behaves as in 1.2.2. */
  const modLogOn = () => !!(S.chat && S.chat.moderationLog !== false);
  function modLogAllowed(source) {
    // (1.2.3) the deletedMessages settings keep working as filters for what
    // gets logged, so no setting becomes dead. Twitch CLEARMSG deletes have
    // no source signal -> 'unknown'; CLEARCHAT timeouts/bans -> 'moderator'.
    const d = S.deletedMessages || {};
    if (!d.enabled) return false;
    if (source === 'ai' && !d.showAI) return false;
    if (source === 'moderator' && !d.showModerators) return false;
    if (source === 'unknown' && !d.showUnknown) return false;
    return true;
  }
  function modLogBodyHtml(entry) {
    // (1.2.3) the message's rendered body, exactly as the feed row showed
    // it — emotes as images, not text codes. The row's own built DOM is
    // serialised: Twitch bodies are built from parts (text nodes + emote
    // <img>), Kick clones are Kick's own DOM. Text inside was inserted as
    // text nodes, so serialising escapes it; emote images are plain <img>
    // from the provider CDNs, the same as the feed shows. A translated row
    // keeps its original HTML, so the modal shows what was actually said.
    // '' when there is no body — the caller falls back to the plain text.
    if (!entry || !entry.node) return '';
    if (entry.trOrigHtml != null) return entry.trOrigHtml;
    const body = trBodyOf(entry);
    return body ? body.innerHTML : '';
  }
  function modLogGapText(gapMs, action) {
    // (1.2.3) how long before the timeout/ban the message was sent — real
    // data, so a message 4s before the timeout reads very differently from
    // one 8m before it. Never a claim about which message caused it.
    const s = Math.max(0, Math.round(gapMs / 1000));
    const word = action === 'ban' ? 'ban' : 'timeout';
    if (s < 60) return s + 's before ' + word;
    const m = Math.round(s / 60);
    if (m < 60) return m + 'm before ' + word;
    return Math.round(m / 60) + 'h before ' + word;
  }
  function modLogRecentContext(user, t) {
    // (1.2.3) timeout/ban context: Twitch CLEARCHAT (and Kick timeout
    // notices) carry no message, so look back in this tab's own feed and
    // attach the user's last 3 messages before the event, newest first,
    // with their time gaps. Labelled as recent messages, never as the
    // offending one — the platform never says which message caused it.
    // No messages in the feed -> no context at all, never invented.
    const low = String(user || '').toLowerCase();
    const out = [];
    if (!low) return out;
    for (let i = feedEntries.length - 1; i >= 0 && out.length < 3; i--) {
      const e = feedEntries[i];
      if (!e || e.dead || (e.kind !== 'kick' && e.kind !== 'twitch') || !e.t || e.t > t) continue;
      const text = String(summaryEntryText(e) || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const eu = String(summaryEntryUser(e) || '').toLowerCase();
      let mine = eu === low;
      if (!mine && e.group && e.group.users) { // a folded repeat is still their message
        for (const u of e.group.users) { if (String(u).toLowerCase() === low) { mine = true; break; } }
      }
      if (!mine) continue;
      out.push({ text, gap: t - e.t, html: modLogBodyHtml(e) }); // (1.2.3) the context message renders its emotes too, exactly as the feed showed it
    }
    return out;
  }
  function modLogAdd(e) {
    if (!e || !e.user || !modLogOn()) return;
    if (!modLogAllowed(e.source || 'unknown')) return;
    const t = e.t || Date.now();
    const entry = { t, platform: e.platform || 'kick', action: e.action, user: e.user, duration: e.duration || '', reason: e.reason || '', text: e.text || '', html: e.html || '' }; // (1.2.3) html is the rendered body (emotes as images); '' falls back to the plain text
    if (e.action === 'timeout' || e.action === 'ban') entry.context = modLogRecentContext(e.user, t); // single-message deletes already quote the deleted text
    modLog.push(entry);
    if (modLog.length > MOD_LOG_MAX) modLog.splice(0, modLog.length - MOD_LOG_MAX);
    if (modLogOpen) renderModLog();
    else if (feedModBtn) { // (1.2.3) the ⚖ button pulses on a new event so the user notices — the modal itself never opens on its own
      feedModBtn.classList.remove('kvx-mod-pulse');
      void feedModBtn.offsetWidth; // restart the animation for back-to-back events
      feedModBtn.classList.add('kvx-mod-pulse');
    }
  }
  function modLogTime(t) {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function modLogDurText(e) {
    if (e.action !== 'timeout' || !e.duration) return '';
    if (typeof e.duration === 'number') {
      if (e.duration < 60) return e.duration + 's';
      if (e.duration < 3600) return Math.round(e.duration / 60) + ' min';
      return (e.duration / 3600) + ' h';
    }
    return String(e.duration); // Kick parseModNotice already gives a human string ("10 minutes")
  }
  function modLogActionText(e) {
    if (e.action === 'delete') return 'message deleted';
    if (e.action === 'timeout') { const d = modLogDurText(e); return d ? 'timed out for ' + d : 'timed out'; }
    if (e.action === 'ban') return 'banned';
    return e.action;
  }
  function modLogVisible(e) {
    // (1.2.3) an entry shows when it passes BOTH filters: the action-type
    // filter and the username search (case-insensitive substring).
    if (modFilter !== 'all' && e.action !== modFilter) return false;
    if (modSearch && e.user.toLowerCase().indexOf(modSearch) < 0) return false;
    return true;
  }
  function renderModLog() {
    if (!modLogEl || !modLogOpen) return;
    // (1.2.3) the search input is a persistent node, but clearing the
    // panel detaches it and drops focus — save and restore both, so typing
    // a name never loses the caret mid-word.
    const searchHadFocus = modSearchEl && document.activeElement === modSearchEl;
    const searchSel = modSearchEl ? [modSearchEl.selectionStart, modSearchEl.selectionEnd] : null;
    modLogEl.textContent = '';
    const head = document.createElement('div'); head.className = 'kvx-mod-head';
    const title = document.createElement('span'); title.textContent = 'Moderation';
    const shown = modLog.filter(modLogVisible).length;
    const count = document.createElement('span'); count.className = 'kvx-mod-count';
    count.textContent = shown + (shown === 1 ? ' event' : ' events') + ((modFilter === 'all' && !modSearch) ? '' : ' · ' + modLog.length + ' total');
    const clear = document.createElement('button'); clear.type = 'button'; clear.textContent = 'Clear';
    clear.addEventListener('click', () => { modLog = []; renderModLog(); });
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '✕'; close.title = 'Close moderation log'; close.className = 'kvx-mod-close';
    close.addEventListener('click', () => toggleModLog(false));
    head.append(title, count, clear, close);
    modLogEl.appendChild(head);
    // (1.2.3) filter by action type — one combined list, filtered in place.
    const filterRow = document.createElement('div'); filterRow.className = 'kvx-mod-filter';
    [['all', 'All'], ['delete', 'Deletes'], ['timeout', 'Timeouts'], ['ban', 'Bans']].forEach(([key, label]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      if (modFilter === key) b.classList.add('kvx-mod-f-on');
      b.addEventListener('click', () => { modFilter = key; renderModLog(); });
      filterRow.appendChild(b);
    });
    modLogEl.appendChild(filterRow);
    // (1.2.3) username lookup: filters as you type, combines with the
    // type filter above, and the count in the header shows how many events
    // match — a repeat offender's history at a glance.
    const searchRow = document.createElement('div'); searchRow.className = 'kvx-mod-searchrow';
    if (!modSearchEl) {
      modSearchEl = document.createElement('input');
      modSearchEl.type = 'search';
      modSearchEl.className = 'kvx-mod-search';
      modSearchEl.placeholder = 'Search a username…';
      modSearchEl.setAttribute('aria-label', 'Search moderation by username');
      modSearchEl.addEventListener('input', () => { modSearch = modSearchEl.value.trim().toLowerCase(); renderModLog(); });
    }
    searchRow.appendChild(modSearchEl);
    const clearSearch = document.createElement('button'); clearSearch.type = 'button'; clearSearch.textContent = '✕'; clearSearch.title = 'Clear search'; clearSearch.className = 'kvx-mod-search-clear';
    clearSearch.addEventListener('click', () => { modSearch = ''; modSearchEl.value = ''; renderModLog(); modSearchEl.focus(); });
    searchRow.appendChild(clearSearch);
    modLogEl.appendChild(searchRow);
    if (!shown) {
      const empty = document.createElement('div'); empty.className = 'kvx-mod-empty';
      empty.textContent = modSearch
        ? 'No moderation for “' + modSearch + '” yet.'
        : modFilter === 'all'
          ? 'No moderation yet — deletes, timeouts and bans from Kick and Twitch will show here.'
          : 'No ' + (modFilter === 'delete' ? 'deletes' : modFilter === 'timeout' ? 'timeouts' : 'bans') + ' yet.';
      modLogEl.appendChild(empty);
    } else {
      for (let i = modLog.length - 1; i >= 0; i--) { // newest first
        const e = modLog[i];
        if (!modLogVisible(e)) continue;
        const entry = document.createElement('div'); entry.className = 'kvx-mod-entry';
        const row = document.createElement('div'); row.className = 'kvx-mod-row';
        const logo = document.createElement('span'); logo.className = 'kvx-plat kvx-plat-' + (e.platform === 'twitch' ? 'twitch' : 'kick'); logo.title = e.platform === 'twitch' ? 'Twitch' : 'Kick'; logo.setAttribute('role', 'img'); logo.setAttribute('aria-label', e.platform === 'twitch' ? 'Twitch' : 'Kick');
        const user = document.createElement('span'); user.className = 'kvx-mod-user'; user.textContent = e.user;
        const act = document.createElement('span'); act.className = 'kvx-mod-act'; act.textContent = modLogActionText(e);
        const time = document.createElement('span'); time.className = 'kvx-mod-time'; time.textContent = modLogTime(e.t);
        row.append(logo, user, act, time);
        entry.appendChild(row);
        if (e.reason) { const r = document.createElement('div'); r.className = 'kvx-mod-reason'; r.textContent = 'Reason: ' + e.reason; entry.appendChild(r); }
        if (e.html) { const q = document.createElement('div'); q.className = 'kvx-mod-text'; q.innerHTML = e.html; entry.appendChild(q); } // (1.2.3) the rendered body: emotes as images, exactly as the feed showed them — the HTML is the row's own built DOM (see modLogBodyHtml), never user-typed markup
        else if (e.text) { const q = document.createElement('div'); q.className = 'kvx-mod-text'; q.textContent = '“' + e.text + '”'; entry.appendChild(q); }
        if (e.context && e.context.length) { // (1.2.3) recent messages before the timeout/ban, with their time gaps — context, never a claim about which message caused it
          const ctx = document.createElement('div'); ctx.className = 'kvx-mod-context';
          const label = document.createElement('div'); label.className = 'kvx-mod-ctx-label';
          label.textContent = 'Recent messages before the ' + (e.action === 'ban' ? 'ban' : 'timeout') + ':';
          ctx.appendChild(label);
          e.context.forEach((c) => {
            const line = document.createElement('div'); line.className = 'kvx-mod-ctx-item';
            if (c.html) { const h = document.createElement('span'); h.innerHTML = c.html; line.appendChild(h); } // (1.2.3) the context message renders its emotes too
            else { const q = document.createElement('span'); q.className = 'kvx-mod-ctx-text'; q.textContent = '“' + c.text + '”'; line.appendChild(q); }
            const g = document.createElement('span'); g.className = 'kvx-mod-ctx-gap'; g.textContent = modLogGapText(c.gap, e.action);
            line.appendChild(document.createTextNode(' ')); line.appendChild(g);
            ctx.appendChild(line);
          });
          entry.appendChild(ctx);
        }
        modLogEl.appendChild(entry);
      }
    }
    if (searchHadFocus && modSearchEl) { // typing must keep the caret
      modSearchEl.focus();
      if (searchSel) { try { modSearchEl.setSelectionRange(searchSel[0], searchSel[1]); } catch (_) { /* jsdom / odd input types */ } }
    }
  }
  function toggleModLog(force) {
    if (!modLogEl) return;
    const open = typeof force === 'boolean' ? force : !modLogOpen;
    if (open && (!modLogOn() || !feedEl)) return; // never auto-opens, and nothing to open when the feature is off
    if (open && feedDiagOpen) toggleFeedDiag(); // one sticky panel at a time
    modLogOpen = open;
    modLogEl.style.display = open ? 'block' : 'none';
    if (open) {
      if (feedModBtn) feedModBtn.classList.remove('kvx-mod-pulse'); // opened: the user has seen it
      feedUserUp();
      if (feedEl) feedEl.scrollTop = 0;
      renderModLog();
    }
    if (sumEl) sumEl.style.display = (feedDiagOpen || modLogOpen || sumHidden || !S.summary || !S.summary.enabled) ? 'none' : '';
  }
  function modLogTwitchEvent(ev) {
    if (!modLogOn()) return;
    if (ev.id) { if (modLoggedIds.has(ev.id)) return; modLoggedIds.add(ev.id); if (modLoggedIds.size > 500) modLoggedIds.delete(modLoggedIds.keys().next().value); }
    if (ev.mod === 'delete') {
      // (1.2.3) the row leaves the feed entirely — no dimmed "deleted on
      // Twitch" marker any more. A grouped repeat shrinks first (same as
      // before); at count 0 the group row is dropped by that path.
      const grouped = ev.targetMsgId ? repeatByMsgId.get(ev.targetMsgId) : null;
      const hit = ev.targetMsgId ? feedEntries.find((e) => e.kind === 'twitch' && e.m && e.m.id === ev.targetMsgId) : null;
      const html = modLogBodyHtml(hit || grouped); // (1.2.3) the row's own rendered body, emotes as images — captured before the row leaves the feed
      if (grouped && grouped.group && !grouped.groupDeleted) repeatDeleteMember(grouped.group, grouped);
      if (hit && !hit.dead && !(hit.group && hit.group.count > 0)) { if (feedDiag) feedDiag.twitchDeletedMarked += 1; feedDropMod(hit); }
      if (feedDiag) feedDiag.twitchSys['mod:delete'] = (feedDiag.twitchSys['mod:delete'] || 0) + 1;
      modLogAdd({ platform: 'twitch', action: 'delete', user: ev.user || '', text: ev.deletedText || '', html, source: 'unknown', t: Number(ev.time) || Date.now() });
    } else if (ev.mod === 'timeout' || ev.mod === 'ban') {
      if (feedDiag) feedDiag.twitchSys['mod:' + ev.mod] = (feedDiag.twitchSys['mod:' + ev.mod] || 0) + 1;
      modLogAdd({ platform: 'twitch', action: ev.mod, user: ev.user || '', duration: ev.duration || '', reason: ev.reason || '', source: 'moderator', t: Number(ev.time) || Date.now() });
    }
  }
  function feedDropMod(old) {
    // (1.2.3) a moderation removal: the row leaves the feed, but it is not
    // a drop/trim, so it must not inflate the diagnostics "dropped" count.
    const before = feedDiag ? feedDiag.feedDropped : 0;
    feedDrop(old);
    if (feedDiag) { feedDiag.feedDropped = before; feedDiag.modRemoved = (feedDiag.modRemoved || 0) + 1; }
  }

  /* ----- Chat summary (1.12.29, upgraded 1.2.0, rebuilt 1.2.2) -----
     Pinned bar at the top of the combined feed: 3-6 sentences on the mood of
     chat, the main topics and the question chat keeps repeating, refreshed
     every 2 minutes (plus a manual refresh button, and an immediate refresh
     when chat speed suddenly jumps). Two stages: the tab first extracts
     structured facts from the last 2 minutes (topics with counts, the top
     repeated question, the mood and how it changed, the top emote, the pace)
     — counting real messages, not rows, so a repeat group stands for every
     copy folded into it, and Twitch messages count too (their text lives in
     entry.m.text, not entry.text) — and then, with a Gemini key, the AI
     writes the sentences from those facts only, never inventing anything.
     Usernames are stripped before anything is sent: the prompt carries no
     chatter's name. The stream's title/category are passed to the AI as
     background context only and are never written into the summary text.
     The repeated question is bold in the bar and the top emote is shown as
     its real emote image (7TV/BTTV/FFZ/Kick). Without a key the bar shows
     the simple local template summary with a friendly note that a free
     Gemini key unlocks the full AI version. If the key is invalid the bar
     says so; if the AI call itself fails it says to try again later. The
     last summary per channel is saved, so when the stream is offline the
     bar still shows the recap of the last session. */
  const SUMMARY_EVERY_MS = 2 * 60 * 1000; // (1.2.0) was 5 min: summarise the last 2 minutes, every 2 minutes
  const SUMMARY_WINDOW_MS = 2 * 60 * 1000;
  const SUMMARY_SPIKE_MIN_RATE = 6; // (1.2.0) spike: chat speed in messages/second that counts as a jump
  const SUMMARY_SPIKE_RATIO = 2; // …and at least twice the recent baseline speed
  const SUMMARY_SPIKE_MIN_GAP_MS = 30 * 1000; // at least this long since the last summary before a spike refresh
  const SUMMARY_SPIKE_COOLDOWN_MS = 60 * 1000; // at least this long between spike refreshes
  const SUMMARY_STALE_MS = 30 * 60 * 1000; // a saved summary older than this is labelled "last session", not just stale
  const SUMMARY_MIN_LINES = 5;
  // (1.2.2) one place for an entry's message text and sender. Twitch
  // entries never set .text — their text and user live on entry.m — so
  // reading e.text directly silently dropped every Twitch message from the
  // summary (and from the raw counts). Kick entries carry .text/.user.
  function summaryEntryText(e) { return (e && e.kind === 'twitch') ? (e.m && e.m.text) || '' : (e && e.text) || ''; }
  function summaryEntryUser(e) { return (e && e.kind === 'twitch') ? (e.m && e.m.user) || '' : (e && e.user) || ''; }
  function summaryCollect() {
    const since = Date.now() - SUMMARY_WINDOW_MS;
    const lines = [];
    for (let i = feedEntries.length - 1, n = 0; i >= 0 && n < 250; i--) {
      const e = feedEntries[i];
      if (!e || (e.kind !== 'kick' && e.kind !== 'twitch') || !e.t || e.t < since) continue;
      const t = String(summaryEntryText(e) || '').replace(/\s+/g, ' ').trim();
      if (!t || t.startsWith('!')) continue;
      // (1.2.1) a group row stands for every copy folded into it: count
      // it up to the de-duplication cap (3) below, so the topics, the AI
      // prompt and the detail panel see the same shape as before grouping.
      const reps = Math.min(repeatMessageCount(e), 3);
      for (let k = 0; k < reps && n < 250; k++) { lines.push(t); n++; }
    }
    lines.reverse();
    const seen = new Map(); // the same spam line over and over drowns the topics: keep at most 3 of each
    return lines.filter((l) => { const c = (seen.get(l) || 0) + 1; seen.set(l, c); return c <= 3; });
  }
  const SUMMARY_STOP = new Set('the a an and or to of in is it you i im ive id ill youre your we us our they them he she his her this that these those for on with at by from as are was were be been not no so but just like when what how why who all any can could will would should do does did get got go going come see know think really very much more most now then here there out up down over under about into than too also dont cant wont isnt arent didnt doesnt couldnt shouldnt wouldnt wasnt werent havent hasnt hadnt aint thats theres heres whats lets mhm hmm yeah yep ok okay yes lol lmao'.split(' ')); // (1.12.33) added the apostrophe-less contractions chatters actually type, so "dont" stops showing up as a topic; (1.2.2) filler words added — mood/filler, never topics
  const SUMMARY_GENERIC = new Set('chat stream clip live video watching watch'.split(' ')); // (1.2.2) words that describe the stream itself, never a subject — 'chat'/'stream' spam is never a topic
  const SUMMARY_MOOD = {
    hyped: ['pog', 'poggers', 'pogu', 'lets go', 'letsgo', 'hype', 'hyped', 'insane', 'crazy', 'kek', 'omg', 'wtf', 'clutch', 'gg', 'ggs', 'pogchamp', 'letsgoo'], // (1.2.2) 'lol', 'lmao' and 'w' dropped: too constant in chat to tell one mood from another
    frustrated: ['rip', 'sad', 'unlucky', 'boring', 'dead', 'scam', 'rigged', 'trash', 'worst', 'cringe', 'f'],
    warm: ['love', 'cute', 'wholesome', 'best', 'goat', 'beautiful', 'amazing', 'great', 'nice', 'happy', 'blessed']
  };
  // (1.2.2) mood words as one token -> mood map, built ONCE at load: the
  // extraction tokenizes each distinct message once and does O(1) Map
  // lookups per token — no regex per mood word per message. Single-token
  // words and two-token phrases ('lets go') share the map; the bigram
  // check reads the token and the next one.
  const SUMMARY_MOOD_TOKEN = new Map();
  for (const [mood, words] of Object.entries(SUMMARY_MOOD)) for (const w of words) SUMMARY_MOOD_TOKEN.set(w, mood);
  // (1.2.2) the lowercase emote-name lookup, built ONCE and cached: the
  // topics filter and the top-emote counter share it (O(1) lookups, never
  // a scan per message). Rebuilt only when a map changes — a
  // kvxMergedTwitchEmotes message, or a new Kick emote learned — via
  // emoteLookupInvalidate() at those two sites.
  let emoteLookupCache = null;
  function emoteLookup() {
    if (emoteLookupCache) return emoteLookupCache;
    const canonical = new Map(); // lowercase name -> the map's canonical key (original case), so the image lookup resolves
    for (const m of [twitchEmoteMap, kickEmoteMap]) for (const k of m.keys()) { const low = String(k).toLowerCase(); if (!canonical.has(low)) canonical.set(low, k); }
    emoteLookupCache = { set: new Set(canonical.keys()), canonical };
    return emoteLookupCache;
  }
  function emoteLookupInvalidate() { emoteLookupCache = null; }
  function summaryRawWindow() {
    // (1.2.2) the raw window: every real message in the last 2 minutes,
    // with repeat groups expanded to every copy folded into them (a group
    // row stands for its full count, so a KEKW storm reads as a storm, not
    // one KEKW), and the senders seen in the window (for username
    // stripping). Commands (!) are not chat.
    const texts = [], users = new Set();
    const since = Date.now() - SUMMARY_WINDOW_MS;
    for (let i = feedEntries.length - 1; i >= 0 && texts.length < 1000; i--) {
      const e = feedEntries[i];
      if (!e || (e.kind !== 'kick' && e.kind !== 'twitch') || !e.t || e.t < since) continue;
      const tt = String(summaryEntryText(e) || '').replace(/\s+/g, ' ').trim();
      if (!tt || tt.startsWith('!')) continue;
      const u = summaryEntryUser(e);
      if (u) users.add(u);
      // (1.2.2) a group row stands for every copy folded into it, and the
      // folded members left the feed — their senders only survive on the
      // group itself (kept after the group closes, so a storm still counts
      // every person who sent it, not just the first sender).
      if (e.group && e.group.users) e.group.users.forEach((mu) => { if (mu) users.add(mu); });
      const reps = repeatMessageCount(e);
      for (let k = 0; k < reps && texts.length < 1000; k++) texts.push(tt);
    }
    return { texts, users: Array.from(users) };
  }
  function summaryExtract(lines, raw, ctx) {
    // (1.2.2) stage one of the AI summary: structured facts counted from
    // the window, so the AI writes from data instead of guessing. Counts
    // use the raw window (every real message); topics use the de-duplicated
    // lines, so one spam line cannot become a "topic" on its own. Plain
    // data only — safe to send to the AI, and safe to test without a key.
    // (1.2.2) emote names, from the cached lookup shared by the topics
    // filter and the top-emote counter below: a word only counts as an
    // emote when it is in one of the maps — shouting or a made-up
    // all-caps word never does. The cache is built once and rebuilt only
    // when a map changes, never per extraction.
    const emoteCanonical = emoteLookup().canonical; // lowercase name -> canonical key (original case), so the image lookup resolves
    // Mood: count per DISTINCT message text, not raw occurrences — one
    // spammed line must not decide the mood. Each distinct text is
    // tokenized once and every token (plus each adjacent pair, for
    // two-word phrases like 'lets go') is one O(1) lookup in the
    // prebuilt mood map — linear in the window, no regex per mood word.
    // Tokenizing per text also keeps a phrase from matching across two
    // different messages, which the old joined-text scan could do.
    const counts = { hyped: 0, frustrated: 0, warm: 0 };
    for (const text of new Set(raw.texts)) {
      const toks = String(text).toLowerCase().match(/[a-z0-9_]+/g);
      if (!toks) continue;
      for (let i = 0; i < toks.length; i++) {
        const m1 = SUMMARY_MOOD_TOKEN.get(toks[i]);
        if (m1) counts[m1] += 1;
        if (i + 1 < toks.length) {
          const m2 = SUMMARY_MOOD_TOKEN.get(toks[i] + ' ' + toks[i + 1]);
          if (m2) counts[m2] += 1;
        }
      }
    }
    // A mood wins only when it has at least 3 distinct-message hits and
    // clearly beats the runner-up (≥ 1.5×; a 0 runner-up always loses to a
    // ≥ 3 best). Otherwise the chat reads as relaxed, not hyped /
    // frustrated / warm on the strength of one or two stray words.
    let mood = 'relaxed';
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const bestCount = ranked[0] ? ranked[0][1] : 0;
    const secondCount = ranked[1] ? ranked[1][1] : 0;
    if (bestCount >= 3 && bestCount >= secondCount * 1.5) mood = ranked[0][0];
    const pace = raw.texts.length > 60 ? 'very fast' : raw.texts.length > 24 ? 'fast' : raw.texts.length > 6 ? 'steady' : 'quiet';
    const catWords = new Set(ctx && ctx.category ? String(ctx.category).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4) : []); // category words (e.g. 'just chatting' -> just, chatting)
    // Topics: generic words ('chat', 'stream', ...) can never be a topic,
    // and an emote name only counts when it appears inside a real sentence
    // — a line of ≥3 words that also says something real (at least one
    // word that is neither a stop word nor an emote name). Standalone
    // emote spam never becomes a topic. When in doubt, exclude.
    const words = {};
    lines.forEach((line) => {
      const lineWords = String(line).toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
      const saysSomething = lineWords.length >= 3 && lineWords.some((w) => w.length >= 3 && !SUMMARY_STOP.has(w) && !emoteCanonical.has(w));
      lineWords.forEach((w) => {
        if (w.length < 3 || SUMMARY_STOP.has(w)) return;
        if (catWords.has(w)) return;
        if (SUMMARY_GENERIC.has(w)) return; // 'chat'/'stream' spam is never a subject
        if (emoteCanonical.has(w) && !saysSomething) return; // emote spam is not a topic
        words[w] = (words[w] || 0) + 1;
      });
    });
    const topics = Object.entries(words).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, c]) => ({ word: w, count: c }));
    // Top emote: tokenize the raw texts and count only tokens that are
    // real emotes in the maps (case-insensitive). The old regex counted
    // ANY all-caps word and missed lowercase emotes entirely.
    const emoteCounts = {};
    (raw.texts.join(' ').toLowerCase().match(/[a-z0-9_]+/g) || []).forEach((tok) => {
      if (!emoteCanonical.has(tok)) return;
      const name = emoteCanonical.get(tok);
      emoteCounts[name] = (emoteCounts[name] || 0) + 1;
    });
    const topEmoteEntry = Object.entries(emoteCounts).sort((a, b) => b[1] - a[1])[0];
    const topEmote = topEmoteEntry ? { name: topEmoteEntry[0], count: topEmoteEntry[1] } : null;
    const lineCounts = {};
    raw.texts.forEach((l) => { lineCounts[l] = (lineCounts[l] || 0) + 1; });
    const stripEnd = (s) => String(s || '').replace(/[.!?\s]+$/, '').trim();
    let example = '';
    for (const [l, c] of Object.entries(lineCounts).sort((a, b) => b[1] - a[1])) {
      if (c < 2) break; // only quote something chat actually repeated
      if (l.split(/\s+/).filter((w) => /[a-zA-Z]{3,}/.test(w)).length >= 3 && l.length <= 90) { example = stripEnd(l.length > 80 ? l.slice(0, 77) + '…' : l).replace(/"/g, "'"); break; }
    }
    // the question chat keeps repeating: a line ending in '?' that appears at least twice,
    // with at least one real word (3+ letters, same guard as the example quote) — a bare
    // '?' or '??' typed by 2+ people is not a question (1.2.2 fix)
    const qCounts = {};
    raw.texts.forEach((l) => { if (/\?\s*$/.test(l) && l.split(/\s+/).some((w) => /[a-zA-Z]{3,}/.test(w))) qCounts[l] = (qCounts[l] || 0) + 1; });
    const topQEntry = Object.entries(qCounts).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])[0];
    const question = topQEntry ? { text: stripEnd(topQEntry[0]).replace(/"/g, "'"), count: topQEntry[1] } : null;
    // mood change vs the previous window (in memory only): the AI gets
    // one line of trend, never a stored history.
    let moodChange = null;
    if (sumPrevExtract) {
      const prevTotal = (sumPrevExtract.moodCounts.hyped || 0) + (sumPrevExtract.moodCounts.frustrated || 0) + (sumPrevExtract.moodCounts.warm || 0);
      const curTotal = (counts.hyped || 0) + (counts.frustrated || 0) + (counts.warm || 0);
      if (sumPrevExtract.mood !== mood) moodChange = 'changed from ' + sumPrevExtract.mood + ' to ' + mood;
      else if (prevTotal > 0 && curTotal >= prevTotal * 1.5) moodChange = 'even more ' + mood + ' than the last window';
      else if (prevTotal > 0 && curTotal <= prevTotal * 0.67) moodChange = 'less ' + mood + ' than the last window';
      else moodChange = 'steady';
    }
    return { messageCount: raw.texts.length, chatters: raw.users.length, ratePerMin: Math.max(1, Math.round(raw.texts.length / 2)), pace, mood, moodCounts: counts, moodChange, topics, topEmote, question, example };
  }
  function summaryLocal(ex) {
    // (1.2.2) the simple local summary for no-key users, written from the
    // same extraction as the AI one: mood, pace, top emote with its real
    // count, topics, the question chat keeps repeating, and one real quoted
    // message. Nothing is invented: every quote and every question is
    // copied from the messages in this window.
    const s = [];
    s.push('Chat is ' + ex.mood + ' and moving ' + ex.pace + '.');
    s.push(ex.topEmote && ex.topEmote.count >= 5 ? ex.topEmote.name + ' is the top emote, used ' + ex.topEmote.count + ' times.' : 'No single emote dominates the chat.');
    s.push(ex.topics.length ? 'The main topics are ' + (ex.topics.length > 1 ? ex.topics.slice(0, -1).map((t) => t.word).join(', ') + ' and ' + ex.topics[ex.topics.length - 1].word : ex.topics[0].word) + '.' : 'Most messages are emotes and short reactions.');
    if (ex.question) s.push('Chat keeps asking "' + ex.question.text + '" (×' + ex.question.count + ').');
    else if (ex.example) s.push('One message that sums it up: "' + ex.example + '".');
    else s.push('No one question is being repeated.');
    if (ex.question && ex.example) s.push('For example: "' + ex.example + '".');
    else s.push('Chat sent about ' + ex.ratePerMin + ' messages a minute.');
    return { text: s.slice(0, 5).join(' '), kind: 'local' };
  }
  function summaryAiFailureNote(error) {
    const retained = 'Showing a local summary; your last saved recap is unchanged.';
    switch (error) {
      case 'rate-limited': return 'Gemini rate limit reached. ' + retained;
      case 'network': return 'Could not reach Gemini. Check your connection or content blocker. ' + retained;
      case 'timeout': return 'Gemini timed out. ' + retained;
      case 'blocked': return 'Gemini could not provide a response. ' + retained;
      case 'bad-response':
      case 'empty': return 'Gemini returned no usable response. ' + retained;
      default: {
        const status = String(error || '').match(/^http-(\d+)$/);
        return (status ? 'Gemini request failed with HTTP ' + status[1] + '. ' : 'Gemini is unavailable. ') + retained;
      }
    }
  }
  function summaryStripUsernames(lines, users) {
    // (1.2.2) usernames never reach Gemini: drop every whole-token
    // occurrence of a sender seen in this window (3+ chars, so a short
    // name cannot eat ordinary words). The messages stay readable; the
    // names are gone.
    const names = (users || []).map((u) => String(u || '').trim()).filter((u) => u.length >= 3);
    if (!names.length) return lines.slice();
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|[^A-Za-z0-9_])(' + names.map(esc).join('|') + ')(?![A-Za-z0-9_])', 'gi');
    return lines.map((l) => String(l || '').replace(re, '$1').replace(/\s+/g, ' ').trim()).filter(Boolean);
  }
  function summaryEmoteImage(name) {
    // (1.2.2) the top emote's picture, from the emote maps the feed
    // already uses (unified Twitch/7TV/BTTV/FFZ map, then Kick's). Null
    // when the emote has no loaded image: the bar falls back to text.
    if (!name) return null;
    const hit = twitchEmoteMap.get(name) || kickEmoteMap.get(name);
    if (hit && hit.url) return hit.url;
    const low = String(name).toLowerCase();
    for (const m of [twitchEmoteMap, kickEmoteMap]) {
      for (const [k, v] of m) { if (String(k).toLowerCase() === low && v && v.url) return v.url; }
    }
    return null;
  }
  function summaryRenderText(text, question, emoteImg) {
    // (1.2.2) the bar text as real DOM, not one text blob: the top emote
    // is its picture, and the repeated question is bold. The AI is told to
    // wrap the question in **...**; if it did not, the question is bolded
    // here by matching the extraction's exact question text (a trailing '?'
    // counts as part of it). Text is only ever added as text nodes, never
    // as HTML, so a message can never inject markup into the bar.
    if (!sumTextEl) return;
    sumTextEl.textContent = '';
    if (emoteImg) {
      const img = document.createElement('img');
      img.className = 'kvx-sum-emote'; img.src = emoteImg; img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      sumTextEl.appendChild(img);
    }
    const q = String(question || '').trim();
    const addText = (t, bold) => {
      if (!t) return;
      if (bold) { const b = document.createElement('strong'); b.textContent = t; sumTextEl.appendChild(b); }
      else sumTextEl.appendChild(document.createTextNode(t));
    };
    let boldedQ = false;
    for (const p of String(text || '').split(/(\*\*[^*]+\*\*)/g)) {
      if (!p) continue;
      if (p.length > 4 && p.startsWith('**') && p.endsWith('**')) {
        const inner = p.slice(2, -2);
        addText(inner, true);
        if (q && inner.toLowerCase().indexOf(q.toLowerCase()) >= 0) boldedQ = true;
        continue;
      }
      if (q && !boldedQ) {
        const idx = p.toLowerCase().indexOf(q.toLowerCase());
        if (idx >= 0) {
          let end = idx + q.length;
          if (p[end] === '?') end += 1; // the '?' belongs to the question
          addText(p.slice(0, idx), false);
          addText(p.slice(idx, end), true);
          addText(p.slice(end), false);
          boldedQ = true;
          continue;
        }
      }
      addText(p, false);
    }
  }
  function summaryRender(text, kind, at, note, extra) {
    if (!sumEl || !sumTextEl || !sumMetaEl) return;
    summaryRenderText(text, extra && extra.question, extra && extra.emoteImg);
    sumMetaEl.textContent = (kind === 'ai' ? 'AI summary' : 'Local summary') + (at ? ' · ' + diagAgo(at) : '') + (note ? ' · ' + note : '');
    sumEl.style.display = (S.summary && S.summary.enabled && !sumHidden && !feedDiagOpen && !modLogOpen) ? '' : 'none';
  }
  function summaryDetailRender() { // (1.12.37) expandable bar: the messages the summary was built from
    if (!sumDetailEl) return;
    sumDetailEl.textContent = '';
    const head = document.createElement('div'); head.className = 'kvx-sum-detail-head';
    if (!sumLastLines.length) {
      head.textContent = 'The messages behind this summary weren\'t kept.';
      sumDetailEl.append(head);
      return;
    }
    const counts = {};
    sumLastLines.forEach((l) => { counts[l] = (counts[l] || 0) + 1; });
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
    head.textContent = 'Top messages · ' + sumLastLines.length + ' messages in the last 2 min';
    sumDetailEl.append(head);
    top.forEach(([l, c]) => {
      const row = document.createElement('div'); row.className = 'kvx-sum-detail-line';
      const t = document.createElement('span'); t.textContent = l;
      row.append(t);
      if (c > 1) { const n = document.createElement('span'); n.className = 'kvx-sum-detail-count'; n.textContent = '×' + c; row.append(n); }
      sumDetailEl.append(row);
    });
  }
  function summaryApply() {
    if (!feedEl) { sumEl = sumTextEl = sumMetaEl = sumDetailEl = null; sumDetailOpen = false; sumLastLines = []; return; }
    if (!S.summary || !S.summary.enabled) { if (sumEl) sumEl.style.display = 'none'; return; }
    if (!sumEl) {
      sumEl = document.createElement('div'); sumEl.className = 'kvx-feed-summary';
      const head = document.createElement('div'); head.className = 'kvx-sum-head';
      const lab = document.createElement('span'); lab.className = 'kvx-sum-label'; lab.textContent = 'Chat summary';
      sumMetaEl = document.createElement('span'); sumMetaEl.className = 'kvx-sum-meta';
      const ref = document.createElement('button'); ref.type = 'button'; ref.className = 'kvx-sum-btn'; ref.textContent = '↻'; ref.title = 'Refresh the summary now';
      ref.addEventListener('click', (e) => { e.stopPropagation(); summaryRun(true); });
      const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'kvx-sum-btn'; cp.textContent = 'Copy'; cp.title = 'Copy the summary text';
      cp.addEventListener('click', (e) => { e.stopPropagation(); const txt = sumTextEl ? sumTextEl.textContent : ''; if (!txt) return; const done = () => { cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1500); }; if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, () => fallbackCopy(txt, done)); else fallbackCopy(txt, done); });
      const det = document.createElement('button'); det.type = 'button'; det.className = 'kvx-sum-btn'; det.textContent = '▾'; det.title = 'Show the messages behind this summary';
      det.addEventListener('click', (e) => { e.stopPropagation(); sumDetailOpen = !sumDetailOpen; det.textContent = sumDetailOpen ? '▴' : '▾'; det.title = sumDetailOpen ? 'Hide the messages behind this summary' : 'Show the messages behind this summary'; if (sumDetailOpen) summaryDetailRender(); if (sumDetailEl) sumDetailEl.style.display = sumDetailOpen ? '' : 'none'; });
      const hide = document.createElement('button'); hide.type = 'button'; hide.className = 'kvx-sum-btn'; hide.textContent = '×'; hide.title = 'Hide the summary bar for now';
      hide.addEventListener('click', (e) => { e.stopPropagation(); sumHidden = true; if (sumEl) sumEl.style.display = 'none'; });
      head.append(lab, sumMetaEl, det, ref, cp, hide);
      sumTextEl = document.createElement('div'); sumTextEl.className = 'kvx-sum-text'; sumTextEl.textContent = 'Collecting chat…';
      sumDetailEl = document.createElement('div'); sumDetailEl.className = 'kvx-sum-detail'; sumDetailEl.style.display = 'none';
      sumEl.append(head, sumTextEl, sumDetailEl);
      feedEl.insertBefore(sumEl, feedEditEl);
      summaryLoadSaved();
    }
    sumEl.style.display = (sumHidden || feedDiagOpen || modLogOpen) ? 'none' : '';
  }
  async function summaryLoadSaved() {
    try {
      const ch = mergedChannel(); if (!ch) return;
      const gen = sumRunGen; // (1.2.7) capture mount + channel: a load that lands after a channel switch must not paint the old channel's recap on the new bar
      const o = await api.storage.local.get('kvxSummaryLast');
      if (gen !== sumRunGen || mergedChannel() !== ch) return;
      const saved = (o.kvxSummaryLast || {})[ch];
      if (saved && saved.text) {
        sumLastAt = saved.at || 0;
        summaryRender(saved.text, saved.kind || 'local', saved.at, Date.now() - (saved.at || 0) > SUMMARY_STALE_MS ? 'last session' : '',
          { question: saved.question || null, emoteImg: summaryEmoteImage(saved.topEmote || null) });
      }
    } catch (_) { /* no saved summary */ }
  }
  async function summarySave(text, kind, extra, channel) {
    try {
      // (1.2.7) save under the channel the run started on, and only while
      // it is still the current channel — never under the new channel
      // after a switch mid-run.
      const ch = channel || mergedChannel(); if (!ch) return;
      if (mergedChannel() !== ch) return;
      const o = await api.storage.local.get('kvxSummaryLast');
      if (mergedChannel() !== ch) return;
      const all = o.kvxSummaryLast || {};
      // (1.2.2) the saved recap keeps the top emote and the repeated
      // question too, so the offline bar still shows the image and the bold
      // question. Old saved entries simply lack the fields.
      all[ch] = { text, kind, at: Date.now(), topEmote: (extra && extra.topEmote) || null, question: (extra && extra.question) || null };
      const keys = Object.keys(all);
      if (keys.length > 5) keys.slice(0, keys.length - 5).forEach((k) => delete all[k]);
      await api.storage.local.set({ kvxSummaryLast: all });
    } catch (_) { /* saving the summary is best-effort */ }
  }
  let sumInfoPromise = null;
  function summaryChannelContext() {
    // (1.2.0) stream title/category as background context only — never printed
    // in the summary. Uses the channel info already available in the tab:
    // Chrome fetches it in-tab (fetchChannelLocal); Firefox asks the background
    // (channelInfo), which already has that lookup. Best-effort and never slow:
    // a lookup that takes over 2s is skipped for this run and retried next time.
    if (channelInfo && (channelInfo.title || channelInfo.category)) return Promise.resolve({ title: channelInfo.title || null, category: channelInfo.category || null });
    if (sumInfoPromise) return sumInfoPromise;
    const slug = mergedChannel();
    if (!slug) return Promise.resolve(null);
    sumInfoPromise = (async () => {
      try {
        let data = null;
        if (typeof fetchChannelLocal === 'function') data = await fetchChannelLocal(slug);
        else { const p = api.runtime.sendMessage({ type: 'channelInfo', slug }); const res = p && p.then ? await p : null; data = res && res.ok ? res.data : null; }
        if (data) channelInfo = data;
        return data ? { title: data.title || null, category: data.category || null } : null;
      } catch (_) { return null; }
    })();
    return Promise.race([sumInfoPromise, new Promise((resolve) => setTimeout(() => resolve(null), 2000))]).then((v) => { if (!v) sumInfoPromise = null; return v; });
  }
  async function summaryRun(manual) {
    if (!feedEl || !S.summary || !S.summary.enabled || sumBusy) return;
    const lines = summaryCollect();
    if (lines.length < SUMMARY_MIN_LINES) {
      if (manual && sumTextEl) { sumTextEl.textContent = 'Not enough chat yet — the summary needs a few messages first.'; if (sumMetaEl) sumMetaEl.textContent = ''; }
      return;
    }
    sumBusy = true;
    // (1.2.7) capture the channel and mount generation up front: if the
    // user switches channel while this run is awaiting, the result is
    // discarded silently — never rendered on, or saved under, the new
    // channel — and it must not clear sumBusy under a newer run.
    const ch = mergedChannel();
    const gen = sumRunGen;
    const stale = () => gen !== sumRunGen || mergedChannel() !== ch;
    sumLastLines = lines.slice(); // (1.12.37) kept for the expandable detail view
    const raw = summaryRawWindow();
    const ctx = await summaryChannelContext(); // (1.2.0) stream context for the AI; never printed in the summary
    if (stale()) { if (gen === sumRunGen) sumBusy = false; return; }
    const ex = summaryExtract(lines, raw, ctx);
    if (sumMetaEl) sumMetaEl.textContent = 'Updating…';
    const key = String((S.summary && S.summary.geminiKey) || '').trim();
    const renderExtra = { question: ex.question && ex.question.text, emoteImg: summaryEmoteImage(ex.topEmote && ex.topEmote.name) };
    const saveExtra = { topEmote: ex.topEmote && ex.topEmote.name, question: ex.question && ex.question.text };
    if (!key) {
      // (1.2.2) no key: the simple local summary, plus the friendly note
      // the user picked word for word. No AI call is made at all.
      const local = summaryLocal(ex);
      sumLastAt = Date.now();
      sumPrevExtract = ex;
      summaryRender(local.text, 'local', sumLastAt, 'This is the basic local summary. It\'s much simpler than the AI one — a free Gemini key unlocks the full version.', renderExtra);
      summarySave(local.text, 'local', saveExtra, ch);
    } else {
      // (1.2.2) the sample is anonymised first: usernames never leave the
      // tab. The background gets the counted facts plus the sample.
      // (1.2.7) the extraction's quoted example/question are chat text too
      // and were sent verbatim: strip sender names from them (and drop
      // any topic that is just a sender's name) before anything is sent.
      // The local render/save above keeps the original quotes.
      const sample = summaryStripUsernames(lines, raw.users);
      const stripOne = (s) => summaryStripUsernames([s || ''], raw.users)[0] || '';
      const senderNames = new Set(raw.users.map((u) => String(u || '').toLowerCase()));
      const exAi = Object.assign({}, ex, {
        example: stripOne(ex.example),
        question: ex.question ? Object.assign({}, ex.question, { text: stripOne(ex.question.text) }) : null,
        topics: (ex.topics || []).filter((t) => !senderNames.has(String(t.word || '').toLowerCase()))
      });
      let res = null;
      try { res = await api.runtime.sendMessage({ type: 'kvxChatSummary', channel: ch, extraction: exAi, sample, model: String((S.summary && S.summary.model) || 'fast'), context: ctx }); } catch (_) { res = null; }
      if (stale()) { if (gen === sumRunGen) sumBusy = false; return; }
      if (res && res.ok && res.text) {
        sumLastAt = Date.now();
        sumPrevExtract = ex;
        summaryRender(res.text, 'ai', sumLastAt, '', renderExtra);
        summarySave(res.text, 'ai', saveExtra, ch);
      } else if (res && res.error === 'bad-key') {
        // the key they entered does not work: say so plainly. No local
        // summary here, and the error is never saved over a good one.
        sumLastAt = Date.now();
        summaryRender('The Gemini API key was rejected — put a valid API key in Options.', 'ai', null, 'error');
      } else {
        // Keep a useful summary visible, but do not replace the last
        // successful recap in storage with this transient fallback.
        const local = summaryLocal(ex);
        sumLastAt = Date.now();
        sumPrevExtract = ex;
        summaryRender(local.text, 'local', sumLastAt, summaryAiFailureNote(res && res.error), renderExtra);
      }
    }
    if (sumDetailOpen) summaryDetailRender(); // keep the expanded view in step with the new summary
    if (gen === sumRunGen) sumBusy = false; // (1.2.7) a stale run must not clear the flag under a newer run
  }
  function summaryTick() {
    if (!S.summary || !S.summary.enabled || !feedEl) return;
    if (!sumEl) { summaryApply(); return; }
    if (sumBusy) return;
    if (!sumLastAt) { if (feedEntries.length >= SUMMARY_MIN_LINES) summaryRun(false); return; }
    // (1.2.0) spike: chat speed jumped — refresh right away instead of waiting
    // for the 2-minute timer. Baseline is a slow EMA of the recent speed, so a
    // channel that is normally fast does not count as spiking all the time.
    const rate = feedRate();
    sumRateBaseline = sumRateBaseline ? sumRateBaseline * 0.95 + rate * 0.05 : rate;
    if (rate >= SUMMARY_SPIKE_MIN_RATE && rate >= SUMMARY_SPIKE_RATIO * sumRateBaseline
      && Date.now() - sumLastAt >= SUMMARY_SPIKE_MIN_GAP_MS && Date.now() - sumLastSpikeAt >= SUMMARY_SPIKE_COOLDOWN_MS) {
      // (1.2.1) fresh counts messages, not rows: a burst folded into one
      // group row still counts as a burst, so a spike still refreshes.
      const fresh = feedEntries.reduce((n, e) => n + (e.t && e.t > sumLastAt ? repeatMessageCount(e) : 0), 0);
      if (fresh >= SUMMARY_MIN_LINES) { sumLastSpikeAt = Date.now(); summaryRun(false); return; }
    }
    if (Date.now() - sumLastAt >= SUMMARY_EVERY_MS) {
      const fresh = feedEntries.reduce((n, e) => n + (e.t && e.t > sumLastAt ? repeatMessageCount(e) : 0), 0);
      if (fresh >= SUMMARY_MIN_LINES) summaryRun(false);
    }
  }

  function feedDrop(old) {
    if (!old) return;
    const wasDead = !!old.dead;
    old.dead = true;
    if (old.group && old.group.entry === old) repeatCloseGroup(old.group);
    if (feedDiag && !wasDead) feedDiag.feedDropped += 1;
    if (feedIO && old.attached && old.node) feedIO.unobserve(old.node);
    if (old.node && old.node.parentNode) old.node.remove();
    old.attached = false;
    // Moderation and empty groups must leave the canonical sorted index too.
    const at = feedEntries.indexOf(old);
    if (at >= 0) feedEntries.splice(at, 1);
    if (old.src && feedSrc.get(old.src) === old) feedSrc.delete(old.src);
    if (old.m && old.m.id && repeatByMsgId.get(old.m.id) === old) repeatByMsgId.delete(old.m.id);
    if (old.m && old.m.id && feedTwitchIds.get(old.m.id) === old) feedTwitchIds.delete(old.m.id);
  }
  function feedUpperBound(entries, t, seq, onCompare) {
    let lo = 0, hi = entries.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (onCompare) onCompare(); const e = entries[mid]; const beforeOrEqual = e.t < t || (e.t === t && (seq == null || (e.seq || 0) <= seq)); if (beforeOrEqual) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function feedInsert(entry) {
    const oldLength = feedEntries.length;
    const i = feedUpperBound(feedEntries, entry.t, entry.seq, () => { if (feedDiag) feedDiag.insertComparisons += 1; }); // stable O(log n) insertion point
    if (feedDiag && ((i > 0 && feedEntries[i - 1].t === entry.t) || (i < oldLength && feedEntries[i].t === entry.t))) feedDiag.sameTimestampInserts += 1;
    const distance = oldLength - i;
    feedEntries.splice(i, 0, entry);
    if (distance > 0 && feedDiag) {
      feedDiag.lateInserts += 1; feedDiag.lateInsertDistanceTotal += distance;
      feedDiag.lateInsertDistanceMax = Math.max(feedDiag.lateInsertDistanceMax, distance);
      if (distance <= 5) feedDiag.lateInsertBuckets.near += 1;
      else if (distance <= 25) feedDiag.lateInsertBuckets.medium += 1;
      else if (distance <= 100) feedDiag.lateInsertBuckets.far += 1;
      else feedDiag.lateInsertBuckets.veryFar += 1;
      const age = Math.max(0, (entry.arrival || Date.now()) - entry.t);
      feedDiag.lateInsertAgeTotalMs += age; feedDiag.lateInsertAgeMaxMs = Math.max(feedDiag.lateInsertAgeMaxMs, age);
    }
    feedPending.push(entry);
    const arr = entry.arrival || entry.t;
    if (arr >= Date.now() - 2000 && !feedPinned) feedUnread += 1;
    if (feedPaused) feedCapBuffer(); else feedTrim();
    feedQueueFlush();
  }

  /* ----- Collapse repeated messages (1.2.1) -----
     In fast chat the same emote or copypasta from hundreds of people
     drowns the feed, so identical live messages collapse into one row
     with a live count ("× N") instead of N rows. This replaces the old
     collapse-spam (removed in 1.1.0 for hiding messages people wanted
     to see): it only ever collapses TRUE repeats — identical text after
     normalising case and whitespace — and never swallows distinct
     messages, mentions of you, translated rows, or system/combo rows.
     - The first messages show normally, then collapse retroactively
       into one row when the threshold is hit; nothing is held back, so
       no message is ever delayed waiting to be grouped.
     - A group counts as ONE row toward the 500-row cap. Members keep
       their (detached) nodes while grouped, so turning the setting off
       dissolves groups back into individual rows.
     - The group row keeps the first message's node, platform logo and
       time position; the count badge is an absolutely-positioned pill,
       so updating it never reflows the row. */
  const repeatOn = () => !!(S.chat && S.chat.collapseRepeats);
  const repeatKeyOf = (text) => feedNorm(text).toLowerCase();
  // How many chat messages one feed entry stands for: a group row stands
  // for every copy folded into it. The summary and the spike detector
  // count messages, not rows, so a collapsed burst still reads as a
  // burst. (1.2.1)
  function repeatMessageCount(e) { return (e && e.group) ? e.group.count : 1; }
  function repeatEligible(entry, text, user) {
    if (!repeatOn()) return false;
    if (!entry || !entry.live) return false; // backlog rows are history, not a live wave
    if (entry.kind !== 'kick' && entry.kind !== 'twitch') return false; // no system/combo rows
    if (entry.trText) return false; // a row you translated keeps its own row
    if (entry.node && entry.node.classList && entry.node.classList.contains('kvx-hidden')) return false; // filtered out already
    if (entry.src && entry.src.classList && entry.src.classList.contains('kvx-hidden')) return false;
    // a message @mentioning you is never swallowed into a group
    if (rules.mention && rules.mention.test(text || '') && (user || '').toLowerCase() !== myNameNow().toLowerCase()) return false;
    return true;
  }
  function repeatBadgeSync(entry) {
    // (Re)attach the count badge to a group row's node. kickRefresh
    // replaces the row's children and the blank-guard rebuild replaces
    // Twitch nodes outright, so the badge is re-applied after both.
    if (!entry || !entry.group || !entry.node) return;
    const g = entry.group;
    let b = entry.node.querySelector(':scope > .kvx-repeat-badge');
    if (!b) { b = document.createElement('span'); b.className = 'kvx-repeat-badge'; entry.node.appendChild(b); }
    b.textContent = '× ' + g.count;
    b.title = g.count + ' identical messages';
    b.style.display = g.count > 1 ? '' : 'none';
  }
  function repeatCloseGroup(g, retainForModeration) {
    if (!g || g.disposed) return;
    if (!g.closed) { g.closed = true; repeatGroups.delete(g.key); }
    if (retainForModeration) {
      // A closed group remains visible until its row is trimmed. Keep only
      // lightweight message identities so late deletes can still decrement
      // its count without retaining thousands of detached DOM nodes.
      (g.members || []).forEach((e) => {
        if (e.m && e.m.id) {
          repeatByMsgId.set(e.m.id, { kind: e.kind, group: g, groupDeleted: false, m: { id: e.m.id }, user: e.m.user || '', text: e.m.text || e.text || '', seq: e.seq, dead: false, node: null, src: null, attached: false });
        }
        if (e !== g.entry) {
          e.node = null; e.src = null; e.attached = false;
          if (e.m) e.m = { id: e.m.id, user: e.m.user, text: e.m.text };
        }
      });
      g.members = [];
      return;
    }
    g.disposed = true;
    (g.memberIds || new Set()).forEach((id) => { const mapped = repeatByMsgId.get(id); if (mapped && mapped.group === g) repeatByMsgId.delete(id); });
    if (g.members) g.members.forEach((e) => { if (e.m && e.m.id && repeatByMsgId.get(e.m.id) === e) repeatByMsgId.delete(e.m.id); });
    if (g.memberIds) g.memberIds.clear();
    if (g.deletedKeys) g.deletedKeys.clear();
    g.members = [];
  }

  function repeatAddMember(g, entry) {
    // A new identical message while the group is open: count it in
    // place. No new row, no re-animation — only the badge text
    // changes, which cannot reflow anything (absolute pill).
    g.members.push(entry);
    entry.group = g;
    if (g.users) { const u = (entry.kind === 'twitch' ? (entry.m && entry.m.user) : entry.user) || ''; if (u) g.users.add(u); }
    if (entry.m && entry.m.id) { repeatByMsgId.set(entry.m.id, entry); if (g.memberIds) g.memberIds.add(entry.m.id); }
    g.count += 1;
    if (feedDiag) feedDiag.repeatCollapsed = (feedDiag.repeatCollapsed || 0) + 1;
    repeatBadgeSync(g.entry);
  }
  function repeatRemoveMember(e) {
    // Take a member's row out of the feed WITHOUT counting it as
    // dropped/trimmed (it is folded into its group, not lost) and WITHOUT
    // dropping the feedSrc mapping: the native Kick row still shows this
    // message, and a re-render must find this (grouped) entry instead of
    // mirroring it a second time.
    e.dead = true;
    if (feedIO && e.attached) feedIO.unobserve(e.node);
    if (e.node) e.node.remove();
    e.attached = false;
    const i = feedEntries.indexOf(e);
    if (i >= 0) feedEntries.splice(i, 1);
  }
  function repeatFormGroup(key, members) {
    const first = members[0];
    const g = { key, firstT: first.repeatAt, count: members.length, entry: first, members: members.slice(), closed: false, disposed: false, memberIds: new Set(), deletedKeys: new Set() };
    // (1.2.2) the group's senders, for the summary's chatter count: the
    // folded members leave the feed, and repeatCloseGroup clears the
    // member list — but the senders stay on the group, so a closed storm
    // still counts every person who sent it.
    g.users = new Set();
    members.forEach((e) => { const u = (e.kind === 'twitch' ? (e.m && e.m.user) : e.user) || ''; if (u) g.users.add(u); });
    members.forEach((e) => { e.group = g; if (e.m && e.m.id) { repeatByMsgId.set(e.m.id, e); g.memberIds.add(e.m.id); } });
    // Every member after the first leaves the feed; the first member's
    // row becomes the group row (same node, same position, same time).
    for (let i = 1; i < members.length; i++) repeatRemoveMember(members[i]);
    // The pill counted the removed rows as new messages; the group row is
    // one new row, so take the folded ones back out of the unread count.
    const now = Date.now();
    let foldedRecent = 0;
    for (let i = 1; i < members.length; i++) if (now - members[i].repeatAt < 2000) foldedRecent += 1;
    if (!feedPinned && foldedRecent) feedUnread = Math.max(0, feedUnread - foldedRecent);
    repeatGroups.set(key, g);
    if (feedDiag) { feedDiag.repeatGroupsFormed = (feedDiag.repeatGroupsFormed || 0) + 1; feedDiag.repeatCollapsed = (feedDiag.repeatCollapsed || 0) + (members.length - 1); }
    repeatBadgeSync(first);
    return g;
  }
  function repeatMaybeCollapse(entry, key) {
    if (!repeatOn()) return;
    const now = Date.now();
    let arr = repeatRecent.get(key);
    if (!arr) { arr = []; repeatRecent.set(key, arr); }
    while (arr.length && now - arr[0].repeatAt > REPEAT_WINDOW_MS) arr.shift();
    arr.push(entry);
    if (arr.length < REPEAT_MIN) return;
    // Only entries still in the feed can collapse: one trimmed by the
    // 500-cap while the wave was building is already gone from view.
    const members = arr.filter((e) => !e.dead && feedEntries.includes(e));
    if (members.length < REPEAT_MIN) { if (members.length) repeatRecent.set(key, members); else repeatRecent.delete(key); return; }
    repeatRecent.delete(key);
    repeatFormGroup(key, members);
  }
  function repeatDeleteMember(g, member) {
    if (!g || g.disposed || g.count <= 0 || !member) return;
    const id = member.m && member.m.id ? member.m.id : member.id || '';
    const key = id ? 'id:' + id : (member.seq != null ? 'seq:' + member.seq : '');
    if (g.closed) {
      if (member.groupDeleted || (key && g.deletedKeys.has(key))) return;
      if (key) g.deletedKeys.add(key);
      member.groupDeleted = true;
      if (id) {
        g.memberIds.delete(id);
        const mapped = repeatByMsgId.get(id);
        if (mapped && mapped.group === g) repeatByMsgId.delete(id);
      }
      g.count = Math.max(0, g.count - 1);
      if (feedDiag) { feedDiag.repeatCollapsed = Math.max(0, (feedDiag.repeatCollapsed || 0) - 1); feedDiag.repeatDeletedMembers += 1; feedDiag.repeatClosedGroupDeletes += 1; }
      if (g.count <= 0) {
        const row = g.entry;
        if (row) feedDropMod(row);
        return;
      }
      // The old representative may itself have been deleted. Keep its
      // identical visible row as a display shell for the surviving copies.
      repeatBadgeSync(g.entry);
      return;
    }
    const mi = g.members ? g.members.indexOf(member) : -1;
    if (mi < 0 || member.groupDeleted) return; // duplicate notices never decrement twice
    const wasRepresentative = g.entry === member;
    member.groupDeleted = true;
    g.members.splice(mi, 1);
    member.dead = true; member.attached = false;
    if (id) { g.memberIds.delete(id); if (repeatByMsgId.get(id) === member) repeatByMsgId.delete(id); }
    repeatRecent.forEach((arr, rkey) => { const at = arr.indexOf(member); if (at >= 0) { arr.splice(at, 1); if (!arr.length) repeatRecent.delete(rkey); } });
    g.count = g.members.length;
    if (feedDiag) { feedDiag.repeatCollapsed = Math.max(0, (feedDiag.repeatCollapsed || 0) - 1); feedDiag.repeatDeletedMembers += 1; }
    if (g.count <= 0) {
      const row = g.entry;
      repeatCloseGroup(g, false);
      if (row) feedDropMod(row);
      return;
    }
    if (wasRepresentative) {
      // The deleted first copy cannot remain the group's representative:
      // promote the next live member, including its correct platform logo.
      const next = g.members[0];
      const oldNode = member.node;
      if (feedIO && oldNode && member.attached) feedIO.unobserve(oldNode);
      if (oldNode && oldNode.parentNode && next.node) oldNode.replaceWith(next.node);
      else if (next.node && feedList) {
        const oldAt = feedEntries.indexOf(member);
        let ref = null;
        if (oldAt >= 0) for (let i = oldAt + 1; i < feedEntries.length; i++) if (feedEntries[i] !== member && feedEntries[i].attached && feedEntries[i].node && feedEntries[i].node.parentNode === feedList) { ref = feedEntries[i].node; break; }
        feedList.insertBefore(next.node, ref);
      }
      const oldAt = feedEntries.indexOf(member);
      if (oldAt >= 0) feedEntries.splice(oldAt, 1);
      const insertAt = feedUpperBound(feedEntries, next.t, next.seq);
      feedEntries.splice(insertAt, 0, next);
      next.dead = false; next.attached = !!(next.node && next.node.parentNode === feedList);
      member.attached = false;
      g.entry = next;
      if (feedList && next.node) {
        if (next.node.parentNode === feedList) next.node.remove();
        let ref = null;
        for (let i = feedEntries.indexOf(next) + 1; i < feedEntries.length; i++) {
          const later = feedEntries[i];
          if (later && !later.dead && later.attached && later.node && later.node.parentNode === feedList) { ref = later.node; break; }
        }
        feedList.insertBefore(next.node, ref); next.attached = true;
      }
      if (feedIO && next.attached) feedIO.observe(next.node);
    }
    repeatBadgeSync(g.entry);
  }

  function repeatSweep() {
    // Once a second (from mergedTick): close groups past their open
    // window — the row stays in the feed with its final count. Keep only
    // lightweight Twitch message IDs until the visible group row is trimmed,
    // so late moderation deletes can still correct a closed group's count.
    const now = Date.now();
    repeatGroups.forEach((g) => { if (!g.closed && now - g.firstT > REPEAT_OPEN_MS) repeatCloseGroup(g, true); });
    repeatRecent.forEach((arr, key) => {
      while (arr.length && now - arr[0].repeatAt > REPEAT_WINDOW_MS) arr.shift();
      if (!arr.length) repeatRecent.delete(key);
    });
    repeatCheckInvariants();
  }
  function repeatCheckInvariants() {
    if (!feedDiag) return;
    feedDiag.repeatInvariantChecks += 1;
    repeatGroups.forEach((g) => {
      if (!g || g.closed) return;
      const valid = Array.isArray(g.members) && g.count === g.members.length && g.entry && !g.entry.dead &&
        g.members.every((e) => e && e.group === g && (!e.m || !e.m.id || repeatByMsgId.get(e.m.id) === e));
      if (!valid) feedDiag.repeatInvariantFailures += 1;
    });
  }
  function repeatDissolveAll() {
    // Turning the setting off: every open group dissolves back into its
    // individual messages (members kept their nodes while grouped, so
    // they re-insert as normal rows in time order). No group rows left.
    const groups = Array.from(repeatGroups.values());
    groups.forEach((g) => {
      const row = g.entry;
      const members = g.members.slice();
      repeatCloseGroup(g);
      if (row) { row.group = null; if (row.node) { const b = row.node.querySelector(':scope > .kvx-repeat-badge'); if (b) b.remove(); } }
      members.forEach((e) => {
        if (e === row) return;
        e.group = null; e.groupDeleted = false;
        if (e.dead) { e.dead = false; e.attached = false; }
        feedInsert(e);
      });
    });
    repeatRecent.clear();
    // Closed groups are history — their folded copies are already gone
    // from the feed — but a closed group row still in view must not keep
    // looking like a group once the setting is off: strip its badge so
    // it reads as one normal message, with no group row left behind.
    feedEntries.forEach((e) => {
      if (e.group && e.group.closed && e.group.entry === e) {
        const g = e.group; repeatCloseGroup(g, false); e.group = null;
        if (e.node) { const bb = e.node.querySelector(':scope > .kvx-repeat-badge'); if (bb) bb.remove(); }
      }
    });
  }
  // Every live chat row enters the feed through here (Kick in mirrorKick,
  // Twitch in mergedAddMessage); system and combo rows go straight to
  // feedInsert and never group.
  function feedAddEntry(entry) {
    const text = entry.kind === 'twitch' ? (entry.m && entry.m.text) || '' : entry.text || '';
    const user = entry.kind === 'twitch' ? (entry.m && entry.m.user) || '' : entry.user || '';
    const key = repeatKeyOf(text);
    entry.repeatKey = key;
    entry.repeatAt = Date.now();
    const ok = key && repeatEligible(entry, text, user);
    if (ok) {
      const g = repeatGroups.get(key);
      if (g && !g.closed) { repeatAddMember(g, entry); return; }
    }
    feedInsert(entry);
    if (ok) repeatMaybeCollapse(entry, key);
  }
  // Twitch lag, from tmi-sent-ts: smoothed over recent messages, shown in the status line only when it is noticeable.
  function twitchLagText() {
    if (!twitchLag.n || twitchLag.ema < 750) return '';
    return ' · lag ~' + (twitchLag.ema >= 10000 ? Math.round(twitchLag.ema / 1000) + 's' : (twitchLag.ema / 1000).toFixed(1) + 's');
  }

  /* ----- animated emotes: only rows in (or near) the view animate ----- */
  const BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  function emotePause(img) {
    if (img.dataset.kvxSrc) return;
    const w = img.offsetWidth, h = img.offsetHeight;
    if (!w || !h) return; // not laid out: leave it alone
    img.dataset.kvxSrc = img.currentSrc || img.src;
    if (img.hasAttribute('srcset')) { img.dataset.kvxSet = img.getAttribute('srcset'); img.removeAttribute('srcset'); }
    img.style.setProperty('width', w + 'px', 'important'); img.style.setProperty('height', h + 'px', 'important');
    img.src = BLANK_IMG;
  }
  function emoteResume(img) {
    const src = img.dataset.kvxSrc;
    if (!src) return;
    delete img.dataset.kvxSrc;
    if (img.dataset.kvxSet) { img.setAttribute('srcset', img.dataset.kvxSet); delete img.dataset.kvxSet; }
    img.style.removeProperty('width'); img.style.removeProperty('height');
    img.src = src;
  }
  function rowActive(node, on) {
    node.__kvxOff = !on;
    const imgs = node.querySelectorAll('img[data-kvx-anim]');
    for (let i = 0; i < imgs.length; i++) on ? emoteResume(imgs[i]) : emotePause(imgs[i]);
  }
  function feedObserve() {
    if (feedIO || typeof IntersectionObserver !== 'function' || !feedEl) return;
    feedIO = new IntersectionObserver((list) => { list.forEach((x) => rowActive(x.target, x.isIntersecting)); }, { root: feedEl, rootMargin: '300px 0px 300px 0px' });
  }

  /* ----- Kick rows ----- */
  function kickWrapSync(w, el) {
    w.className = 'kvx-mrow kvx-mrow-kick ' + Array.from(el.classList).filter((c) => c.startsWith('kvx-') && c !== 'kvx-kick-row').join(' ');
    w.setAttribute('data-kvx-platform', 'kick'); // (1.2.0) Kick rows carry the platform attribute, like Twitch rows
    ['data-kvx', 'data-kvx-why'].forEach((a) => {
      const v = el.getAttribute(a);
      if (v === null) w.removeAttribute(a); else w.setAttribute(a, v);
    });
  }
  /* ----- (1.2.5) Original-vs-7TV emote duplicates -----
     7TV draws a message into <span class="seventv-kick-emote-render"> and
     hides Kick's own copy (its emote element and text) inside the same body.
     Our emote-size rules (width/height/display auto !important) and the
     unified-emote word replacement can bring that hidden copy back, so each
     emote showed twice ("ew ew"). dupOriginals finds the originals that a
     DRAWN render span has replaced; nothing is reported until 7TV has put an
     image in the render span, so Kick's own emote is never hidden for an
     empty placeholder. Only emote elements whose name 7TV rendered are
     originals: a Kick-only emote that 7TV did not draw is kept. */
  function dupEmoteNames(n) { // every name the original emote element goes by (lowercase), or null when n is not an emote
    const nat = n.matches('[data-emote-id]') ? n : n.querySelector('[data-emote-id]');
    if (!nat) return null;
    const im = nat.querySelector('img');
    const out = [nat.getAttribute('data-emote-name'), nat.getAttribute('alt'), im && im.getAttribute('alt')].filter(Boolean).map((x) => x.toLowerCase());
    return out.length ? out : [''];
  }
  function dupOriginals(body) {
    const renders = Array.from(body.children).filter((r) => r.classList.contains('seventv-kick-emote-render') && r.querySelector('img'));
    if (!renders.length) return null;
    const names = new Set();
    let renderImgs = 0;
    // (1.2.5) 7TV's image can carry its own emote name in data-emote-name (an alias) while alt keeps Kick's name: accept every name it has
    renders.forEach((r) => r.querySelectorAll('img').forEach((im) => {
      renderImgs++;
      ['data-emote-name', 'alt', 'data-fallback-name'].forEach((a) => { const v = im.getAttribute(a); if (v) names.add(v.toLowerCase()); });
    }));
    const cand = [], texts = [];
    let keep = false;
    Array.from(body.childNodes).forEach((n) => {
      if (renders.indexOf(n) >= 0) return;
      if (n.nodeType === 3) { if (n.nodeValue.trim()) texts.push(n); return; }
      if (n.nodeType !== 1 || n.classList.contains('seventv-kick-emote-render')) return;
      const nm = dupEmoteNames(n);
      if (nm !== null) cand.push({ n, hit: nm.some((x) => names.has(x)) }); else keep = true; // a link, ...: leave it
    });
    // (1.2.5) 7TV drew exactly one image per original emote but under another name: they are the same emotes, positionally
    const allHit = cand.length > 0 && cand.length === renderImgs;
    const els = [];
    cand.forEach((c) => { if (c.hit || allHit) els.push(c.n); else keep = true; }); // a Kick-only emote 7TV did not draw is kept
    return { els, texts: (renders.length === 1 && !keep) ? texts : [] };
  }
  // Native row: hide with a class (never remove React's nodes); idempotent, so mutation loops settle.
  function hideNativeDupEmotes(row) {
    if (!row || !row.querySelectorAll || !row.querySelector('.seventv-kick-emote-render')) return;
    const bodies = new Set();
    row.querySelectorAll('.seventv-kick-emote-render').forEach((r) => { if (r.parentElement) bodies.add(r.parentElement); });
    bodies.forEach((b) => {
      const o = dupOriginals(b);
      if (!o) return;
      o.els.forEach((n) => { if (!n.classList.contains('kvx-dup-orig')) { n.classList.add('kvx-dup-orig'); bump('dup:hidden-native-original'); } });
    });
  }
  // Feed copy: we own the clone, so remove the originals outright (before words are turned into unified emotes).
  function stripCloneDupOriginals(c) {
    const bodies = new Set();
    c.querySelectorAll('.seventv-kick-emote-render').forEach((r) => { if (r.parentElement) bodies.add(r.parentElement); });
    bodies.forEach((b) => {
      const o = dupOriginals(b);
      if (!o) return;
      o.els.forEach((n) => { n.remove(); bump('dup:stripped-clone-original'); });
      o.texts.forEach((n) => { n.remove(); bump('dup:stripped-clone-text'); });
    });
  }
  // In the copy only the emote picture may show: not Kick's own emote element next to 7TV's, not the emote name (alt text / hidden label).
  function kickCleanClone(c) {
    c.querySelectorAll('.seventv-kick-emote-render').forEach((r) => {
      const im = r.querySelector('img');
      if (!im) return; // (1.12.31) 7TV created the render span but has not drawn the image yet (empty container): keep Kick's own emote image, do not strip it for a placeholder that shows nothing. The re-copy once 7TV draws dedupes then.
      const name = im.getAttribute('data-emote-name') || im.getAttribute('alt') || '';
      // (1.12.35) Kick built-in emotes (e.g. collectibles like collectiblesGoldenLULW) were invisible in the feed: 7TV renders them too, but its primary image fails for Kick's own emotes and 7TV only recovers with its own JS fallback swap — which does not survive cloneNode. The copy kept the broken 7TV image, deleted Kick's working one, and blanked the alt text, so nothing showed at all. Give the clone its own fallback: use data-fallback-image-url when the image has no source yet, and swap to it if the primary fails to load. The emote name stays as alt text, so a still-broken image degrades to visible text instead of nothing.
      const fb = im.getAttribute('data-fallback-image-url') || '';
      if (fb) {
        if (!im.getAttribute('src') && !im.getAttribute('srcset')) { im.setAttribute('src', fb); if (feedDiag) feedDiag.uniEmoteFallback += 1; }
        else im.addEventListener('error', () => { if (im.getAttribute('src') !== fb) { im.setAttribute('src', fb); if (feedDiag) feedDiag.uniEmoteFallback += 1; } }, { once: true });
      }
      im.setAttribute('data-kvx-anim', '1');
      ['previousSibling', 'nextSibling'].forEach((dir) => {
        for (let step = 0, n = r[dir]; n && step < 4; step++, n = r[dir]) { // nearest neighbours that only repeat this emote
          if (n.nodeType === 3) { if (name && n.nodeValue.trim() === name) { n.remove(); continue; } break; }
          if (n.nodeType !== 1 || n.classList.contains('seventv-kick-emote-render')) break;
          const nat = n.matches('[data-emote-id]') ? n : n.querySelector('[data-emote-id]');
          if (nat && (!name || (nat.getAttribute('data-emote-name') || nat.getAttribute('alt') || '') === name)) { n.remove(); continue; }
          break;
        }
      });
    });
    stripCloneDupOriginals(c); // (1.2.5) whatever of Kick's original copy the neighbour pass above did not catch
  }
  /* ----- Unified emotes (1.12.23, item 8) -----
     Two directions, one size (2em tall, 4em wide, aspect preserved — the same
     cap Kick emotes already have; Twitch emotes were 6em wide, now 4em):
     - Twitch rows: a word that is a Kick emote (learned from Kick rows seen
       this session — Kick exposes no emote list to the extension, so an emote
       only resolves once it has appeared in Kick chat) renders as that emote.
     - Kick rows: a word that is a Twitch / 7TV / BTTV / FFZ emote (map sent by
       the background, which owns those sets) renders as that emote in the copy.
     Only whole words in the message body are replaced, never usernames, links
     or text inside a link/button; the native Kick row is never touched, so the
     copy is rebuilt from the native row each time and the replacement is
     idempotent. Zero-width emotes are skipped: they need the emote before
     them as an overlay anchor, which a word replacement does not have. */
  function learnKickEmotes(el) {
    if (!el || kickEmoteMap.size >= 500) return;
    el.querySelectorAll('img').forEach((im) => {
      const src = im.getAttribute('src') || (im.getAttribute('srcset') || '').split(',')[0].trim().split(/\s+/)[0] || ''; // (1.12.33) Kick's own emote images are srcset-only (no src): the knut report showed 27 emote elements but only 5 learned, so Kick emotes never resolved in Twitch rows
      if (!/cdn\.7tv\.app\/emote\/|files\.kick\.com\/emotes\//.test(src)) return;
      const name = im.getAttribute('data-emote-name') || im.getAttribute('alt') || '';
      if (name && !kickEmoteMap.has(name)) { kickEmoteMap.set(name, { name, url: src, src: /7tv/.test(src) ? '7tv' : 'kick' }); emoteLookupInvalidate(); } // (1.2.2) a new Kick emote: the cached emote-name lookup must be rebuilt
    });
  }
  function replaceEmoteWords(container, map, counter) {
    if (!container || !map || !map.size) return 0;
    const nodes = [];
    const walk = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement && n.parentElement.closest('a, button')) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    while (walk.nextNode()) nodes.push(walk.currentNode);
    let replaced = 0;
    nodes.forEach((tn) => {
      const text = tn.nodeValue || '';
      if (!text.trim()) return;
      const bits = text.split(/(\s+)/);
      if (!bits.some((b) => map.has(b))) return;
      const frag = document.createDocumentFragment();
      bits.forEach((b) => {
        const em = map.get(b);
        if (!em) { frag.appendChild(document.createTextNode(b)); return; }
        const img = document.createElement('img');
        img.className = 'kvx-tw-emote kvx-uni-emote'; img.src = em.url; img.alt = em.name;
        img.title = em.name + (em.src ? ' (' + em.src + ')' : ''); img.loading = 'lazy'; img.decoding = 'async';
        if (em.anim) img.setAttribute('data-kvx-anim', '1');
        frag.appendChild(img); replaced += 1;
      });
      tn.parentNode.replaceChild(frag, tn);
    });
    if (counter && feedDiag) feedDiag[counter] += replaced;
    return replaced;
  }
  // count = only count the first copy of a Kick row (kickNode). Re-copies from
  // kickRefresh / reunifyKickRows re-render the same message and must not
  // inflate the unified-emote counts.
  function unifyKickClone(c, count) {
    const body = c.querySelector('.w-full > span[class*="leading-"], span[class*="leading-"]') || c.querySelector('[class*="chat-entry-content"]');
    if (body) replaceEmoteWords(body, twitchEmoteMap, count ? 'uniTwitchInKick' : '');
  }
  function reunifyKickRows() {
    // the background just sent a new emote map: re-copy the Kick rows on screen so their new unified emotes appear
    for (let i = feedEntries.length - 1, n = 0; i >= 0 && n < 100; i--) {
      const e = feedEntries[i];
      if (e.kind !== 'kick' || !e.src || !e.src.isConnected) continue;
      n++;
      try { kickRefresh(e, e.src); } catch (_) { /* row gone */ }
    }
  }
  // (1.2.0) Kick logo, combined chat only: a Kick row in the shared feed
  // carries a small green Kick logo, Kick green #53fc18 on a transparent
  // background, as an inline SVG shape (the blocky K from Kick's own logo,
  // traced from the green-K image; the WebP has a solid black background
  // and would show a black square in the row). No text label, no edge or
  // tint. The spec, per the user (2026-12-09): the SAME size and spot as
  // the Twitch logo. So the logo is in-flow, the first item of the row's
  // header line (before the timestamp), at the Twitch logo's size (1.05em,
  // shared .kvx-plat, 5px gap), inside the row's background — and the
  // timestamp, badges, username, colon and message shift right by the
  // logo's width, exactly as Twitch rows shift for their logo. That
  // supersedes the earlier zero-layout-shift goal. Real Kick rows have
  // TWO nested inline-flexes (2026-12-09 04:45Z report, chatEntrySamples):
  // an outer header line [timestamp span, username group, colon span] and
  // the inner username group [badges, username button]. The username
  // group is the inline-flex whose DIRECT child is the username button,
  // so that is what is matched here; its parent is the header line, and
  // the logo goes first in that line. Why not the gutter: the previous
  // version put an 11px logo absolutely at left -14px against the header
  // line — 3px border + 8px px-2 + 8px px-2 - 14px = 5px from the wrapper
  // edge, while the Twitch logo sits at 3 + 9 + 8 = 20px — so the K sat
  // ~15px left of the Twitch column and outside the row's hover
  // background (which starts at 11px), as the user's 2026-12-09
  // screenshot (image-0407f274.png) showed plainly: K at x=18px, Twitch
  // logo at x=27px, K ~half the Twitch logo's width. The viewBox is NOT
  // the cause of the "too tall" look: '0 0 198 224' matches the traced K's
  // bounds exactly, x 2-195, y 0-223, so the SVG is not stretched; the K
  // really is taller than wide, 198x224 in the source image too. The logo
  // only exists in the combined feed, so turning combined chat off removes
  // it with the feed, and it is re-added on every re-copy (kickRefresh),
  // so late 7TV renders cannot wipe it.
  function kickLogoEl() {
    const logo = document.createElement('span');
    logo.className = 'kvx-plat kvx-plat-kick';
    logo.title = 'Kick'; logo.setAttribute('role', 'img'); logo.setAttribute('aria-label', 'Kick');
    return logo;
  }
  function kickMarkRow(c) {
    if (!c || c.querySelector('.kvx-plat-kick')) return;
    // The username group is the inline-flex whose DIRECT child is the
    // username button (the outer header line has no direct button child,
    // its button is nested inside the username group).
    const groups = c.querySelectorAll('.inline-flex');
    let nameGroup = null;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      for (let j = 0; j < g.children.length; j++) {
        if (g.children[j].tagName === 'BUTTON') { nameGroup = g; break; }
      }
      if (nameGroup) break;
    }
    if (nameGroup && nameGroup.parentElement) {
      const parent = nameGroup.parentElement;
      // Real Kick rows: the username group's parent is the outer header
      // line (an inline-flex). The logo goes IN-FLOW as the header line's
      // first child, before the timestamp — the same column the Twitch
      // logo sits in on Twitch rows (first child of .kvx-tw-line), at the
      // same size (1.05em, shared .kvx-plat) and gap (5px). Left inset:
      // Kick rows are the reference — their logo sits at 3px border + 8px
      // group/message px-2 + 8px w-full px-2 from the wrapper edge. Twitch
      // rows were 5px left of that in the user's 2026-12-09 screenshot
      // (Twitch logo glyph x=5 vs Kick K glyph x=10), so Twitch rows now
      // have 14px left padding instead of 9px (content.css, .kvx-mrow-twitch),
      // shifting them right by exactly the measured gap. Do not re-derive
      // the two insets from a paper model here: an earlier "Kick 19px vs
      // Twitch 20px, line up within 1px" claim was proved wrong by that
      // same screenshot, so the alignment is calibrated to the measured
      // live gap, not the model. Both logos sit inside their row's
      // background (the hover background starts at 11px). The timestamp, badges, username,
      // colon and message all shift right by the logo's width + gap —
      // that is correct, Twitch rows shift by the same amount for their
      // logo. (The earlier gutter version put an 11px logo at left -14px
      // against the header line, i.e. 5px from the wrapper edge: 15px
      // left of the Twitch column and outside the hover background,
      // which the 2026-12-09 screenshot showed plainly.)
      if (parent.classList.contains('inline-flex')) {
        parent.insertBefore(kickLogoEl(), parent.firstChild);
        return;
      }
      // Simplified/legacy rows: no outer header line, so there is no
      // timestamp to sit after — the logo goes in-flow immediately
      // before the username group, first in the line, same size.
      parent.insertBefore(kickLogoEl(), nameGroup);
      return;
    }
    // Legacy rows with no username group: put it just before the message body.
    const body = c.querySelector('span[class*="leading-"], [class*="chat-entry-content"]');
    if (body && body.parentElement) { body.parentElement.insertBefore(kickLogoEl(), body); return; }
    // Last resort: first child of the clone's inner content — never the
    // clone itself, whose first child is a block wrapper (a logo there
    // renders on its own line above the row).
    const inner = c.querySelector('.w-full, [class*="chat-entry"]');
    if (inner) { inner.insertBefore(kickLogoEl(), inner.firstChild); }
  }
  function kickNode(el) {
    const w = document.createElement('div');
    kickWrapSync(w, el);
    const inner = el.firstElementChild;
    if (inner) { const c = inner.cloneNode(true); c.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id')); kickCleanClone(c); unifyKickClone(c, true); kickMarkRow(c); w.appendChild(c); }
    return w;
  }
  function kickRefresh(entry, el) {
    kickWrapSync(entry.node, el);
    const inner = el.firstElementChild;
    if (!inner) return;
    const c = inner.cloneNode(true); c.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    kickCleanClone(c);
    unifyKickClone(c);
    kickMarkRow(c); // re-copy wipes the row's children, logo included: put it back first
    entry.node.replaceChildren(c);
    // (1.12.39) a re-copy wipes a translated body: re-apply it when the source
    // text is unchanged; if the source changed, the old translation is stale
    if (entry.trText && entry.trSrcText === entry.text) trApplyTranslated(entry);
    else { if (entry.trText) { entry.trText = ''; entry.trOrigHtml = null; entry.trSrcText = ''; } trMarkBody(entry); }
    if (entry.node.__kvxOff) rowActive(entry.node, false);
    repeatBadgeSync(entry); // (1.2.1) the re-copy wiped the repeat-count badge: put it back
    try { dupRowCheck(entry.node, 'feed'); } catch (_) { bump('dup:watch-error'); } // (1.2.5)
  }
  const feedNorm = (t) => String(t || '').replace(/\[emote:\d+:([^\]]*)\]/g, '$1').replace(/\s+/g, ' ').trim();
  // (1.12.28) Same message, words in a different order: 7TV/Kick rendering a
  // row late moves the emote word — the text node "hello KEKLEO world" becomes
  // "hello world" plus the emote image, whose alt text extract() appends at
  // the end ("hello world KEKLEO"). The fingerprint changes, live detection
  // thinks it is a new message, and the feed gets a duplicate row while the
  // stale text-only copy stays on screen — which is why Kick/7TV emotes
  // seemed missing from Kick rows. The word multiset is unchanged, so that
  // identifies the same message even though the order moved. Deliberately
  // strict: same user, same words, same count — a reworded message from the
  // same user does not match.
  function sameWordSet(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const words = (s) => s.split(' ').map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '').toLowerCase()).filter(Boolean).sort();
    const aw = words(a), bw = words(b);
    return aw.length === bw.length && aw.every((w, i) => w === bw[i]);
  }
  function mirrorKick(el, fresh, changed) {
    if (!feedEl || !feedList || !changed) return;
    const mem = rowMem.get(el);
    if (!mem || (!mem.text && !mem.user)) return;
    learnKickEmotes(el); // Kick emotes seen here become usable in Twitch rows (item 8)
    let entry = feedSrc.get(el);
    // (1.2.0) unmountFeed() clears feedEntries but not feedSrc: after
    // toggling combined chat off and back on, the re-seed found the stale
    // entry for a row, refreshed its detached node and returned — so the
    // row never came back and the feed remounted empty. A live entry is
    // always in feedEntries (feedInsert splices it in synchronously, even
    // before its node is attached), so an entry missing from feedEntries
    // is stale: drop it and fall through to creating a fresh entry.
    if (entry && !feedEntries.includes(entry) && !entry.group) { feedSrc.delete(el); entry = null; } // (1.2.1) grouped members are deliberately NOT in feedEntries — they are folded into their group row — so their feedSrc mapping must stay: a re-render finds the grouped entry instead of mirroring the same message a second time
    // same message whose emotes/badges were drawn after the first pass (the fingerprint changes, the message does not)
    const norm = feedNorm(mem.text);
    const age = entry ? Date.now() - entry.t : 0;
    const idx0 = Number(el.getAttribute('data-index'));
    // same message whose text was re-rendered (emote tokens -> names, late 7TV swap): same row, same user, within a few seconds
    const sameMsg = entry && entry.user === mem.user && (mem.text.startsWith(entry.text) || entry.text.startsWith(mem.text) || norm === entry.norm || norm.startsWith(entry.norm) || entry.norm.startsWith(norm) || sameWordSet(norm, entry.norm) || (age < 1500 && entry.idx === idx0));
    if (entry && (entry.fp === mem.fp || mem.deleted || sameMsg)) {
      entry.fp = mem.fp; entry.text = mem.text; entry.norm = norm; entry.idx = idx0;
      // (1.2.1) a moderation delete for a message folded into a group
      // shrinks the group by one instead of leaving its count wrong
      if (mem.deleted && entry.group && !entry.groupDeleted) repeatDeleteMember(entry.group, entry);
      // (1.2.1) a deleted group member must not paint the deleted label
      // onto the group row: the row still stands for the live copies,
      // whose text is identical. Skip the re-copy (and the combo count)
      // for a deleted grouped message; the count above already moved.
      if (mem.deleted && entry.group) return;
      // Closed repeat members keep only lightweight identity data for late
      // moderation matching; they no longer own a rendered node to refresh.
      if (entry.group && entry.group.closed && entry !== entry.group.entry) return;
      if (mem.deleted && modLogOn()) { if (!entry.dead) feedDropMod(entry); return; } // (1.2.3) a deleted Kick row leaves the feed entirely; the deletion is in the moderation modal
      kickRefresh(entry, el); comboKick(entry); return;
    }
    // (1.2.3) moderation never enters the feed: a deleted row and a
    // timeout/ban/delete announcement have no feed entry (they live in the
    // moderation modal). When the toggle is off, 1.2.2 behaviour applies.
    if (modLogOn() && (mem.deleted || mem.modNotice === 'timeout' || mem.modNotice === 'ban' || mem.modNotice === 'delete')) { feedSrc.delete(el); return; }
    if (!fresh && !feedSeeding && Date.now() >= countQuietUntil) { feedSrc.delete(el); return; } // not new: a recycled row showing an older message
    const idx = Number(el.getAttribute('data-index'));
    // backlog (before the feed opened) keeps Kick's own order; live rows are stamped with the time they were noticed
    const t = fresh ? Date.now() : feedStart - 1000000 + (Number.isFinite(idx) ? idx : 0);
    // the same message can reappear in a different row element (Kick recycles rows): copy it only once
    if (fresh) {
      for (let i = feedEntries.length - 1, n = 0; i >= 0 && n < 12; i--) {
        const e = feedEntries[i]; if (e.kind !== 'kick') continue; n++;
        if (Date.now() - e.t > 2500) break;
        if (e.user === mem.user && e.norm === norm && e.src !== el) {
          const om = e.src && e.src.isConnected ? rowMem.get(e.src) : null;
          if (!om || om.fp !== e.fp) { feedSrc.set(el, e); e.src = el; e.fp = mem.fp; return; } // old row no longer shows it: the message just moved
          // (1.2.5) your own message arriving as two native rows within moments (Kick delivers it twice): the feed shows it once.
          // Only your own name, only identical text, only inside the 2.5 s window of this loop; other people's repeats stay genuine.
          if (myNameNow() && mem.user.toLowerCase() === myNameNow().toLowerCase()) {
            bump('dup:feed-own-suppressed');
            feedSrc.set(el, e);
            return;
          }
          // (1.2.5) the first row still shows the same user + text and a second row just appeared: this becomes a second feed row. Record it.
          const feedGap = Math.abs(idx0 - e.idx);
          if (Number.isFinite(feedGap) && feedGap > 2) bump('dup:feed-far-repeat'); // (1.2.5) two native rows apart: two real messages, not one delivered twice
          else bump('dup:feed-second-row');
          if (!(Number.isFinite(feedGap) && feedGap > 2) && dupLogged.feedRow < 4) {
            dupLogged.feedRow += 1;
            log('info', 'Duplicate suspect: a second feed row was created for the same user and text', {
              ageMs: Date.now() - e.t, firstRowIndex: e.idx, secondRowIndex: idx0, firstRowConnected: !!(e.src && e.src.isConnected), own: !!myNameNow() && mem.user.toLowerCase() === myNameNow().toLowerCase(),
              firstRow: e.src && e.src.isConnected ? skel(e.src, 0, { maxDepth: 7, maxClasses: 6, budget: { n: 40 } }) : '-',
              secondRow: skel(el, 0, { maxDepth: 7, maxClasses: 6, budget: { n: 40 } })
            }, false);
          }
        }
      }
    }
    // (1.2.0) A message already in the feed must not be mirrored a second
    // time when its row reappears (scrolling back down, a re-render, a
    // resync burst): re-point the existing entry at the row that shows it
    // now, and refresh it — but only when the entry's old row no longer
    // shows that message (disconnected, or recycled to another message).
    // If the old row still shows it, this is a genuine repeat (same user,
    // same text, sent twice) and it gets its own entry below.
    for (let i = feedEntries.length - 1; i >= 0; i--) {
      const e = feedEntries[i];
      if (e.kind !== 'kick' || e.fp !== mem.fp) continue;
      const om = e.src && e.src.isConnected ? rowMem.get(e.src) : null;
      if (!om || om.fp !== e.fp) {
        feedSrc.set(el, e); e.src = el; e.fp = mem.fp; e.idx = idx0;
        kickRefresh(e, el); comboKick(e); return;
      }
      break; // still shown by its original row: a genuine repeat, add a new entry
    }
    entry = { t, seq: ++feedSeq, kind: 'kick', node: kickNode(el), fp: mem.fp, user: mem.user, text: mem.text, norm, idx: idx0, src: el, sig: '', live: !!fresh && !feedSeeding };
    feedSrc.set(el, entry);
    feedAddEntry(entry); // (1.2.1) identical live messages may collapse into a group row
    trMarkBody(entry);
    if (entry.live && feedDiag) { feedDiag.kickLive += 1; feedDiag.kickLastAt = Date.now(); } // live Kick rows only: the seeded backlog is not "new"
    comboKick(entry);
    // 7TV (and Kick) finish drawing emotes, badges and links after the row first appears: re-copy while the row still shows this message
    [250, 900, 2500].forEach((ms) => setTimeout(() => { try { kickResync(entry); } catch (err) { /* feed gone */ } }, ms));
  }
  function kickResync(entry) {
    const el = entry.src;
    if (!feedEl || !el || !el.isConnected || !entry.node.isConnected) return;
    const mem = rowMem.get(el);
    if (!mem || mem.fp !== entry.fp) return;
    const inner = el.firstElementChild;
    if (!inner) return;
    const sig = inner.innerHTML.length + ':' + (el.className || '').length;
    if (entry.sig === sig) return;
    entry.sig = sig;
    kickRefresh(entry, el);
    comboKick(entry);
  }
  function seedFromKick() {
    if (!feedRoot) return;
    const rows = [];
    const done = new Set();
    feedRoot.querySelectorAll(MSG_SEL).forEach((r) => { const el = outermost(r); if (!done.has(el)) { done.add(el); rows.push(el); } });
    rows.sort((a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index')));
    feedSeeding = true;
    try { rows.forEach((el) => mirrorKick(el, false, true)); } finally { feedSeeding = false; }
  }
  /* ----- Tap to translate (1.12.39) -----
     Tap a message body in the combined feed to translate it to English via
     MyMemory (free, no key); tap again to show the original. Only messages
     you tap are sent — nothing is translated automatically. The translated
     state lives on the feed entry, so a Kick row re-copy (late 7TV render)
     re-applies it instead of silently reverting to the original. */
  const TR_MAX_CHARS = 500; // MyMemory's query-length limit; chat messages are short
  const TR_NON_ASCII_RE = /[^\x00-\x7F]/;
  // (1.0.0) Latin-script languages often have no accents (e.g. Spanish "Hola como estas"), so the hint also fires on common non-English words (greetings and frequent words in French, German, Dutch, Spanish, Portuguese, Italian). Wordlist only — no API call. Excludes lookalikes that are also English words (die, con, per, van, met, um, com, plus, al, dat, son, was, war, will, bin, bent, gut, come, hai, even, ta).
  const TR_FOREIGN_WORD_RE = /\b(au|aux|avec|ces|dans|des|du|est|il|je|les|nous|pas|pour|qui|sur|tu|une|vous|salut|bonjour|merci|oui|non|bien|tout|tous|auch|das|der|ein|eine|haben|ich|ist|mit|nicht|sein|und|von|zu|guten|morgen|danke|bitte|hallo|ja|nein|sehr|heute|alles|klar|liebe|leute|schon|mal|noch|wie|bist|sind|wird|kann|muss|soll|als|bij|het|ik|maar|naar|ook|voor|goed|allemaal|dank|wel|vandaag|leuk|mooi|echt|geen|moet|wil|zijn|como|del|esta|este|las|los|para|por|unas|unos|hola|que|gracias|muy|hoy|todos|claro|vale|venga|mira|oye|buenos|dias|buenas|noches|amigo|amigos|mais|muito|uma|oi|tudo|bem|obrigado|obrigada|valeu|cara|gente|hoje|bom|dia|boa|noite|sim|nao|voce|beleza|legal|galera|anche|che|della|di|nella|questo|sono|ciao|stai|bene|grazie|prego|buongiorno|buonasera|sei|molto|tutto|oggi)\b/i;
  const trOn = () => !!(S.translate && S.translate.enabled);
  const trNorm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  function trTextOf(entry) { return entry.kind === 'twitch' ? (entry.m && entry.m.text) || '' : entry.text || ''; }
  function trBodyOf(entry) {
    if (!entry.node) return null;
    if (entry.kind === 'twitch') return entry.node.querySelector('.kvx-tw-body');
    return entry.node.querySelector('.w-full > span[class*="leading-"], span[class*="leading-"]') || entry.node.querySelector('[class*="chat-entry-content"]');
  }
  function trMarkBody(entry) { // discoverability: a non-English-looking row hints that it can be tapped
    if (!trOn() || entry.trText || !entry.node) return;
    const body = trBodyOf(entry);
    if (!body || body.classList.contains('kvx-tr-hint')) return;
    if (TR_NON_ASCII_RE.test(trTextOf(entry)) || TR_FOREIGN_WORD_RE.test(trTextOf(entry))) { body.classList.add('kvx-tr-hint'); body.title = 'Tap to translate'; }
  }
  function trApplyTranslated(entry) {
    const body = trBodyOf(entry);
    if (!body || !entry.trText) return;
    body.textContent = '';
    body.appendChild(document.createTextNode(entry.trText));
    body.appendChild(document.createTextNode(' '));
    const chip = document.createElement('span'); chip.className = 'kvx-tr-chip'; chip.textContent = 'Translated · tap for original';
    body.appendChild(chip);
    body.classList.remove('kvx-tr-hint'); body.title = 'Tap to show the original';
  }
  function trRestore(entry) {
    const body = trBodyOf(entry);
    if (body && entry.trOrigHtml != null) body.innerHTML = entry.trOrigHtml;
    entry.trText = ''; entry.trOrigHtml = null; entry.trSrcText = '';
    if (entry.node && entry.node.__kvxOff) rowActive(entry.node, false); // the restored images were paused while the row was off-screen
    trMarkBody(entry);
  }
  async function trToggle(entry) {
    if (!trOn() || !entry || entry.trBusy || entry.kind === 'twitch-sys' || entry.kind === 'combo') return;
    if (entry.trText) { trRestore(entry); return; }
    const src = trTextOf(entry);
    if (!src.trim()) return;
    const body = trBodyOf(entry);
    if (!body) return;
    entry.trBusy = true; entry.trOrigHtml = body.innerHTML; entry.trSrcText = src;
    body.textContent = '';
    const busy = document.createElement('span'); busy.className = 'kvx-tr-busy'; busy.textContent = 'Translating…';
    body.appendChild(busy);
    let res = null;
    try { res = await api.runtime.sendMessage({ type: 'kvxTranslate', text: src.slice(0, TR_MAX_CHARS) }); } catch (_) { res = null; }
    entry.trBusy = false;
    if (!entry.node || !entry.node.isConnected) return; // the row scrolled out of the feed while translating
    if (!res || !res.ok) {
      trRestore(entry);
      toast(res && res.error === 'quota' ? 'Translation unavailable — daily free limit reached' : 'Translation unavailable — try again');
      return;
    }
    const out = String(res.text || '').trim();
    if (!out || trNorm(out) === trNorm(src)) { trRestore(entry); toast('Already in English'); return; }
    entry.trText = out;
    trApplyTranslated(entry);
  }

  // Clicks on a copied Kick row are handed to the real row while it still shows that message (reply, user card).
  function onFeedClick(e) {
    // (1.12.23) Twitch system rows are collapsed by default: click toggles the detail line.
    const sys = e.target.closest && e.target.closest('.kvx-mrow-sys');
    if (sys && !e.target.closest('button, a, input')) { sys.classList.toggle('kvx-expanded'); return; }
    // (1.12.39) Tap to translate: a tap on a message body translates it (tap
    // again for the original). Links/buttons inside the body keep their own
    // behaviour, Alt+click still opens the user log, and a tap on the name
    // area still expands a clamped row — only the body itself translates.
    if (!e.altKey && trOn() && e.target.closest && !e.target.closest('a, button, input')) {
      const mrow = e.target.closest('.kvx-mrow-kick, .kvx-mrow-twitch');
      if (mrow) {
        const tEntry = feedEntries.find((x) => x.node === mrow);
        if (tEntry && (tEntry.kind === 'kick' || tEntry.kind === 'twitch')) {
          const tBody = trBodyOf(tEntry);
          if (tBody && tBody.contains(e.target)) { trToggle(tEntry); return; }
        }
      }
    }
    const any = e.target.closest && e.target.closest('.kvx-mrow');
    if (any && !e.target.closest('button, a, input') && (any.classList.contains('kvx-expanded') || any.scrollHeight > any.clientHeight + 2)) { any.classList.toggle('kvx-expanded'); return; }
    const row = e.target.closest && e.target.closest('.kvx-mrow-kick');
    if (!row) return;
    const entry = feedEntries.find((x) => x.node === row);
    if (!entry || !entry.src || !entry.src.isConnected) return;
    const mem = rowMem.get(entry.src);
    if (!mem || mem.fp !== entry.fp) return;
    const reply = e.target.closest('button[aria-label="Reply"]');
    const user = e.target.closest('button[data-prevent-expand]');
    const target = reply ? entry.src.querySelector('button[aria-label="Reply"]') : user ? entry.src.querySelector('button[data-prevent-expand]') : null;
    if (target) { e.preventDefault(); target.click(); }
  }

  /* ----- Twitch rows ----- */
  function twitchColor(c, name) {
    // (1.12.23, item 14) Colour-blind-safe mode: names use the Okabe-Ito
    // palette (designed to stay distinct under the common colour-vision
    // deficiencies) instead of the sender's Twitch colour, which can be
    // near-invisible or confusable. Otherwise the sender's colour is used
    // when it is readable, and lightened when it is too dark.
    if (S.chat.twitchColorblind) {
      const pal = [[0, 114, 178], [230, 159, 0], [0, 158, 115], [204, 121, 167], [86, 180, 233], [213, 94, 0], [240, 228, 66]];
      let h = 0; for (let i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
      let [r, g, b] = pal[h % pal.length];
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (lum < 0.35) { const k = 0.35; r = Math.round(r + (255 - r) * k); g = Math.round(g + (255 - g) * k); b = Math.round(b + (255 - b) * k); }
      return 'rgb(' + r + ',' + g + ',' + b + ')';
    }
    let rgb = /^#([0-9a-f]{6})$/i.exec(c || '');
    let r, g, b;
    if (rgb) { const n = parseInt(rgb[1], 16); r = n >> 16; g = (n >> 8) & 255; b = n & 255; }
    else { let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0; const pal = [[255, 99, 71], [30, 144, 255], [0, 200, 120], [178, 34, 34], [255, 127, 80], [154, 205, 50], [255, 69, 0], [46, 139, 87], [218, 165, 32], [210, 105, 30], [95, 158, 160], [255, 105, 180]]; [r, g, b] = pal[h % pal.length]; }
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (lum < 0.45) { const k = 0.45; r = Math.round(r + (255 - r) * k); g = Math.round(g + (255 - g) * k); b = Math.round(b + (255 - b) * k); }
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }
  function twitchNode(m) {
    const w = document.createElement('div'); w.className = 'kvx-mrow kvx-mrow-twitch'; w.setAttribute('data-kvx', '1'); w.setAttribute('data-kvx-platform', 'twitch');
    const line = document.createElement('div'); line.className = 'kvx-tw-line';
    const logo = document.createElement('span'); logo.className = 'kvx-plat kvx-plat-twitch'; logo.title = 'Twitch'; logo.setAttribute('role', 'img'); logo.setAttribute('aria-label', 'Twitch');
    line.appendChild(logo);
    // (1.12.23, item 14) Twitch rows carry the logo and this platform
    // attribute. The purple edge and tint were removed in 1.12.27, and the
    // "Twitch" text label in 1.12.26: the logo alone marks the row.
    const bw = document.createElement('span'); bw.className = 'kvx-tw-badges';
    (m.badges || []).forEach((b) => {
      const img = document.createElement('img'); img.src = b.url; img.alt = b.description || b.name; img.title = (b.description || b.name) + ' (' + b.name + '/' + b.version + ')'; img.loading = 'lazy'; bw.appendChild(img);
    });
    const ROLE = { broadcaster: 'HOST', moderator: 'MOD', vip: 'VIP', subscriber: 'SUB', founder: 'FOUNDER', staff: 'STAFF', admin: 'ADMIN', global_mod: 'GMOD', partner: 'PARTNER', verified: 'VERIFIED' };
    (m.unmatchedBadges || []).forEach((raw) => { // badge image not available: keep the roles that mean something as a small label
      const label = ROLE[String(raw).split('/')[0]];
      if (label) { const c = document.createElement('span'); c.className = 'kvx-tw-chip'; c.textContent = label; c.title = raw; bw.appendChild(c); }
    });
    if (bw.childNodes.length) line.appendChild(bw);
    const name = document.createElement('b'); name.className = 'kvx-tw-name'; name.textContent = m.user; name.style.color = twitchColor(m.color, m.user || '');
    line.appendChild(name);
    if (Number(m.bits) > 0) { const chip = document.createElement('span'); chip.className = 'kvx-tw-chip kvx-tw-bits'; chip.textContent = Number(m.bits) + ' bits'; chip.title = m.user + ' cheered ' + Number(m.bits) + ' bits'; line.appendChild(chip); }
    const colon = document.createElement('span'); colon.className = 'kvx-tw-colon'; colon.textContent = m.action ? ' ' : ': '; line.appendChild(colon);
    const body = document.createElement('span'); body.className = 'kvx-tw-body' + (m.action ? ' kvx-tw-action' : '');
    (m.parts && m.parts.length ? m.parts : [{ t: 'text', v: m.text || '' }]).forEach((p) => {
      if (p.t === 'emote') {
        const img = document.createElement('img'); img.className = 'kvx-tw-emote'; img.src = p.url; img.alt = p.name; img.title = p.name + (p.src === '7tv' ? ' (7TV)' : p.src === 'bttv' ? ' (BTTV)' : p.src === 'ffz' ? ' (FFZ)' : ''); img.loading = 'lazy'; img.decoding = 'async'; if (p.anim) img.setAttribute('data-kvx-anim', '1');
        if (p.zw) { // zero-width 7TV emote: drawn over the emote before it (only that pair gets a wrapper)
          let prev = body.lastChild, gap = null;
          if (prev && prev.nodeType === 3 && !prev.nodeValue.trim()) { gap = prev; prev = prev.previousSibling; }
          if (prev && prev.nodeType === 1 && (prev.tagName === 'IMG' || prev.classList.contains('kvx-tw-ew'))) {
            if (gap) body.removeChild(gap);
            let w = prev;
            if (prev.tagName === 'IMG') { w = document.createElement('span'); w.className = 'kvx-tw-ew'; body.replaceChild(w, prev); w.appendChild(prev); }
            img.className += ' kvx-tw-zw'; w.appendChild(img);
            return;
          }
        }
        body.appendChild(img);
      }
      else body.appendChild(document.createTextNode(String(p.v).replace(/(\p{M}{3})\p{M}+/gu, '$1')));
    });
    // (1.12.23, item 8) Kick emotes in a Twitch row: words the background did
    // not already render as an emote, that match a Kick emote seen this session.
    replaceEmoteWords(body, kickEmoteMap, 'uniKickInTwitch');
    line.appendChild(body);
    w.appendChild(line);
    return w;
  }
  // Same rules as Kick rows: filters and highlights (badge names are Twitch's set names).
  function twitchFlags(m) {
    const text = m.text || '', low = (m.user || '').toLowerCase();
    const names = (m.badges || []).map((b) => b.name).concat((m.unmatchedBadges || []).map((r) => String(r).split('/')[0]));
    const has = (n) => names.includes(n);
    const f = S.filters, h = S.highlights;
    const out = { hide: false, why: '', hl: [] };
    if (f.enabled) {
      if (rules.users.has(low)) { out.hide = true; out.why = 'muted-user'; }
      else if (f.hideBots && rules.bots.has(low)) { out.hide = true; out.why = 'bot'; }
      else if (f.hideCommands && text.startsWith('!')) { out.hide = true; out.why = 'command'; }
      else if (f.hideLinks && /https?:\/\/|www\./i.test(text)) { out.hide = true; out.why = 'link'; }
      else if (hit(rules.words, text)) { out.hide = true; out.why = 'muted-word'; }
    }
    if (out.hide) return out;
    const isStreamer = has('broadcaster'), isMod = has('moderator'), isVip = has('vip');
    const own = !!rules.mention && low === myNameNow().toLowerCase();
    const isFriend = rules.friends.has(low);
    const kw = hit(rules.keywords, text);
    const mentionName = myNameNow();
    const plainNameMention = mentionName ? new RegExp('(^|[^a-z0-9_])' + escapeRe(mentionName) + '(?=$|[^a-z0-9_])', 'i').test(text) : false;
    // (1.2.7) the background forwards Twitch's reply-parent login: a reply
    // to you is a personal mention even when the text never repeats your name.
    const replyParent = typeof m.replyParentUser === 'string' ? m.replyParentUser.replace(/^@/, '').toLowerCase() : '';
    const replyToMe = !!(mentionName && replyParent && replyParent === mentionName.replace(/^@/, '').toLowerCase());
    const men = !!(h.mentions && mentionName && !own && (plainNameMention || replyToMe));
    // Mention/keyword sound is handled on fresh Twitch PRIVMSG arrivals,
    // not in twitchApplyFlags(), which also runs during settings re-filtering.
    const sound = !!(!own && (kw || men));
    // (1.12.24) First-time chatters, Twitch only: m.firstMsg is Twitch's
    // first-msg tag ('1' = this user's first message in this channel).
    // Kick has no such signal, so Kick rows are never marked (see
    // processEntryCore). The flag lives on m, so re-filtering keeps it.
    const firstTime = h.newChatters && m.firstMsg === true;
    // (1.12.25) The first-time highlight is NOT gated by the Highlights master
    // switch: the user turns this one highlight on by itself, and the 1.12.24
    // report proved the trap — newChatters on, master off, highlighted: 0.
    // Streamer/mod/VIP/sub/keyword/mention highlights stay master-gated.
    if (firstTime) out.hl.push('new');
    if (h.enabled) {
      if (h.streamer && isStreamer) out.hl.push('streamer');
      if (h.mods && isMod) out.hl.push('mod');
      if (h.vips && isVip) out.hl.push('vip');
      if (h.subs && (has('subscriber') || has('founder'))) out.hl.push('sub');
      if (isFriend) out.hl.push('friend');
      if (kw) out.hl.push('keyword');
      if (men) out.hl.push('mention');
    }
    out.sound = sound;
    out.men = men; out.kw = kw; // (1.2.7) mergedAddMessage records these in mention history, like Kick rows
    return out;
  }
  function twitchApplyFlags(entry) {
    const fl = twitchFlags(entry.m);
    const n = entry.node;
    Array.from(n.classList).filter((c) => c.startsWith('kvx-hl-') || c === 'kvx-hidden').forEach((c) => n.classList.remove(c));
    if (fl.hide) { n.classList.add('kvx-hidden'); n.setAttribute('data-kvx-why', fl.why); } else { n.removeAttribute('data-kvx-why'); fl.hl.forEach((c) => n.classList.add('kvx-hl-' + c)); }
  }
  function twitchRefilterAll() { feedEntries.forEach((e) => { if (e.kind === 'twitch') twitchApplyFlags(e); }); }
  function mergedAddMessage(m) {
    if (!S.chat.combinedTwitchChat || m.channel !== mergedChannel()) return;
    // An offline Kick channel may not render a native chat list, so there is
    // no combined-feed element to receive rows. Still evaluate fresh Twitch
    // messages for mention sounds while the Twitch IRC connection is active.
    if (!feedEl) {
      const flags = twitchFlags(m);
      if (flags.sound) addMention(null, m.user || '?', m.text || '', flags.men ? 'mention' : 'keyword', 'twitch'); // (1.2.7) history + unread badge, not just the sound
      if (flags.sound && Date.now() > quietUntil) {
        requestMentionSound(document.visibilityState === 'visible' && document.hasFocus()).catch(() => {});
      }
      return;
    }
    // (1.2.4) id lookup instead of scanning every row: the scan was O(rows) per message, and a paused feed holds up to ~5,500 rows
    if (m.id) {
      // (1.2.5) A row folded into a repeat group is marked dead on purpose (it leaves the feed), and a trimmed row is gone from the
      // map, so a copy delivered again slipped past the old `!seen.dead` test and showed as a new row. Folded members count as seen
      // (seen.group / repeatByMsgId), and twitchSeenMsgIds remembers every accepted id even after the row is trimmed.
      const seen = feedTwitchIds.get(m.id);
      if ((seen && (!seen.dead || seen.group)) || repeatByMsgId.has(m.id) || twitchSeenMsgIds.has(m.id)) { bump('twitch:duplicate-skipped'); return; }
      if (feedTwitchIds.size > 3 * (FEED_MAX + FEED_PAUSE_BUFFER)) { feedTwitchIds.clear(); feedEntries.forEach((e) => { if (e.kind === 'twitch' && e.m && e.m.id && !e.dead) feedTwitchIds.set(e.m.id, e); }); }
      twitchSeenMsgIds.add(m.id);
      if (twitchSeenMsgIds.size > 3 * (FEED_MAX + FEED_PAUSE_BUFFER)) twitchSeenMsgIds.delete(twitchSeenMsgIds.values().next().value);
    }
    // (1.12.24) First-msg fallback: only when Twitch omitted the tag. The
    // result is stored on m, so a later re-filter still marks the same row.
    const twLow = (m.user || '').toLowerCase();
    const firstMsgMissing = m.firstMsg === undefined;
    if (firstMsgMissing) m.firstMsg = !twitchSeenUsers.has(twLow);
    twitchSeenUsers.add(twLow);
    noteFeedArrival();
    feedSyncFont();
    // (1.12.23, item 4) m.time is now Twitch's tmi-sent-ts, not arrival.
    // Clamp a future-dated message (clock skew) so it cannot sort above live chat.
    const rawT = Number(m.time) || Date.now();
    if (feedDiag && rawT > Date.now()) feedDiag.futureClamped += 1;
    const t = Math.min(rawT, Date.now());
    const arrival = Number(m.arrival) || Date.now();
    if (Number(m.latencyMs) >= 0) { // smoothed Twitch delivery lag for the status line
      twitchLag.ema = twitchLag.n ? twitchLag.ema * 0.8 + Number(m.latencyMs) * 0.2 : Number(m.latencyMs);
      twitchLag.n += 1; twitchLag.last = Number(m.latencyMs); if (Number(m.latencyMs) > twitchLag.max) twitchLag.max = Number(m.latencyMs);
      if (twitchLag.n % 20 === 0) setFeedStatus();
    }
    const entry = { t, arrival, seq: ++feedSeq, kind: 'twitch', node: twitchNode(m), m, fp: '', src: null, live: true }; // Twitch privmsg is always a live arrival: no backlog
    if (m.id) feedTwitchIds.set(m.id, entry);
    const twitchHighlightFlags = twitchFlags(m);
    twitchApplyFlags(entry);
    // Match Kick's sound behavior: only fresh, visible messages from other
    // users trigger it; muted/filtered rows and our own messages stay silent.
    // (1.2.7) the same hits also enter mention history + the unread badge,
    // like Kick mentions; history is not gated on the quiet window, the
    // sound is — exactly as on the Kick path.
    if (!entry.node.classList.contains('kvx-hidden') && twitchHighlightFlags.sound) {
      addMention(entry.node, m.user || '?', m.text || '', twitchHighlightFlags.men ? 'mention' : 'keyword', 'twitch');
      if (Date.now() > quietUntil) mentionSound(entry.node);
    }
    trMarkBody(entry);
    // Combo tracking sees every real message. Filter-hidden rows never feed combos.
    if (!entry.node.classList.contains('kvx-hidden')) comboTwitch(m);
    if (feedDiag) {
      feedDiag.twitchLive += 1; feedDiag.twitchLastAt = Date.now();
      if (firstMsgMissing) feedDiag.twitchFirstMissing += 1;
      else if (m.firstMsg) feedDiag.twitchFirst1 += 1; else feedDiag.twitchFirst0 += 1;
      if (entry.node.classList.contains('kvx-hidden')) {
        const why = entry.node.getAttribute('data-kvx-why') || 'hidden';
        feedDiag.twitchHidden[why] = (feedDiag.twitchHidden[why] || 0) + 1;
      } else if (entry.node.classList.contains('kvx-hl-new')) {
        feedDiag.twitchFirstHl += 1; stats.highlighted += 1; bump('highlight:new');
      }
    }
    feedAddEntry(entry); // (1.2.1) identical live messages may collapse into a group row
  }

  /* ----- Twitch system rows (1.12.23, items 9 + 10) -----
     Moderation (timeout / ban / delete / clear / slow / subs-only / emote-only)
     and events (sub / resub / gift / mystery gift / raid / ritual / Bits badge)
     arrive as kvxMergedTwitchEvent from the Twitch module in this tab. They are one-line rows,
     collapsed by default: click to expand the full detail (system message,
     deleted text, counts). They are never hidden by the word/user filters — like Kick's own system rows, they are about the chat, not a message.
     A CLEARMSG also marks the deleted Twitch row in the feed (dimmed + a note),
     the same way Kick deletions keep their row with the original text. */
  function twitchSysNode(ev) {
    const w = document.createElement('div'); w.className = 'kvx-mrow kvx-mrow-twitch kvx-mrow-sys'; w.setAttribute('data-kvx', '1'); w.setAttribute('data-kvx-platform', 'twitch');
    const line = document.createElement('div'); line.className = 'kvx-tw-line';
    const logo = document.createElement('span'); logo.className = 'kvx-plat kvx-plat-twitch'; logo.title = 'Twitch'; logo.setAttribute('role', 'img'); logo.setAttribute('aria-label', 'Twitch');
    line.appendChild(logo);
    // (1.12.26) No "Twitch" text label here either, and no purple edge since
    // 1.12.27: the logo alone identifies the row, same as chat rows.
    const kind = document.createElement('span'); kind.className = 'kvx-sys-kind'; kind.textContent = ev.kind === 'mod' ? 'Mod' : 'Event'; line.appendChild(kind);
    const sum = document.createElement('span'); sum.className = 'kvx-sys-text';
    sum.textContent = ev.text || (ev.kind === 'mod' ? 'Twitch moderation' : 'Twitch event');
    line.appendChild(sum);
    const detailText = [];
    if (ev.mod === 'timeout' && ev.duration) detailText.push('Duration: ' + ev.duration + 's');
    if (ev.months) detailText.push('Months: ' + ev.months);
    if (ev.recipient) detailText.push('To: ' + ev.recipient);
    if (ev.giftCount) detailText.push('Gifts: ' + ev.giftCount);
    if (ev.viewers) detailText.push('Viewers: ' + ev.viewers);
    if (ev.deletedText) detailText.push('Deleted: "' + ev.deletedText + '"');
    if (detailText.length) {
      const more = document.createElement('span'); more.className = 'kvx-sys-more'; more.textContent = ' ▸ details'; line.appendChild(more);
      const det = document.createElement('div'); det.className = 'kvx-sys-detail'; det.textContent = detailText.join(' · '); w.appendChild(line); w.appendChild(det);
    } else w.appendChild(line);
    return w;
  }
  function mergedAddTwitchEvent(ev) {
    if (!S.chat.combinedTwitchChat || ev.channel !== mergedChannel() || !feedEl) return;
    // (1.2.3) deletes/timeouts/bans never enter the feed any more: they go
    // into the moderation modal instead — regardless of the twitchEvents
    // setting, which now only governs subs/raids/room-state rows. When the
    // moderation-log toggle is off, the 1.2.2 behaviour applies (feed rows
    // per twitchEvents, in-place "deleted on Twitch" marking).
    if (ev.kind === 'mod' && (ev.mod === 'delete' || ev.mod === 'timeout' || ev.mod === 'ban') && modLogOn()) { modLogTwitchEvent(ev); return; }
    if (!S.chat.twitchEvents) return;
    if (ev.id && feedEntries.some((e) => e.kind === 'twitch-sys' && e.ev && e.ev.id === ev.id)) return;
    feedSyncFont();
    const t = Math.min(Number(ev.time) || Date.now(), Date.now());
    const entry = { t, arrival: Number(ev.arrival) || Date.now(), seq: ++feedSeq, kind: 'twitch-sys', node: twitchSysNode(ev), ev, fp: '', src: null };
    feedInsert(entry);
    if (feedDiag) {
      if (ev.kind === 'mod') feedDiag.twitchSys['mod:' + (ev.mod || '?')] = (feedDiag.twitchSys['mod:' + (ev.mod || '?')] || 0) + 1;
      else feedDiag.twitchEvents[ev.event || 'notice'] = (feedDiag.twitchEvents[ev.event || 'notice'] || 0) + 1;
    }
    if (ev.mod === 'delete' && ev.targetMsgId) {
      const hit = feedEntries.find((e) => e.kind === 'twitch' && e.m && e.m.id === ev.targetMsgId);
      // (1.2.1) the deleted message may be folded into a repeat group:
      // shrink that group first, so the row below is only painted as
      // "deleted" when it no longer stands for any live copy. A group row
      // whose first member was deleted but which still has live copies
      // keeps showing the (identical) message with the smaller count.
      const grouped = repeatByMsgId.get(ev.targetMsgId);
      if (grouped && grouped.group && !grouped.groupDeleted) { grouped.groupDeleted = true; repeatDeleteMember(grouped.group, grouped); }
      if (hit && !hit.dead && !(hit.group && hit.group.count > 0) && !hit.node.classList.contains('kvx-tw-deleted')) {
        hit.node.classList.add('kvx-tw-deleted');
        if (feedDiag) feedDiag.twitchDeletedMarked += 1;
        const note = document.createElement('span'); note.className = 'kvx-tw-deleted-note'; note.textContent = ' · deleted on Twitch';
        const body = hit.node.querySelector('.kvx-tw-body'); if (body) body.appendChild(note);
      }
    }
  }

  /* ----- Emote combo: the same emote from enough different people in a short time -----
     Emotes are matched by name (Kick, 7TV and Twitch together). A person is the lower-cased user name and counts once per combo.
     Before a combo: needs 10 different people inside 2 seconds (hard-coded). During a combo: only people not yet counted raise the
     counter, and each of them restarts the 5-second countdown. When it runs out the badge shows its final count and fades, and one
     row is added to the combined feed with the emote, its name and the final count. */
  /* combo:begin */
  const COMBO_MIN_USERS = 10; // (1.1.0) hard-coded: 10 different people inside 2 s, 5 s end countdown
  const COMBO_WINDOW_MS = 2000;
  const COMBO_END_MS = 5000;
  const COMBO_SLACK = 3000;      // Kick rows can be scanned up to ~2.5 s after they arrived (7TV draws late); events keep their arrival time
  const COMBO_MILES = [10, 25, 50, 100];
  const COMBO_SPARKS = [2, 5, 8, 12];   // ambient particles around the emote per tier
  const COMBO_CONFETTI = [12, 18, 26, 36];
  let comboMap = new Map();      // emote name -> { name, url, events: Map(user -> arrival time), active, users: Set, count, last, badge, mile, tier }
  let comboStack = null, comboTimer = 0;
  const comboCfg = () => {
    const c = (S && S.combo) || {};
    return { on: c.enabled !== false, min: COMBO_MIN_USERS, win: COMBO_WINDOW_MS, end: COMBO_END_MS };
  };
  function comboTier(n) { return n >= 60 ? 4 : n >= 40 ? 3 : n >= 20 ? 2 : 1; }
  function comboEnsureStack() {
    if (comboStack && comboStack.isConnected) return comboStack;
    if (!feedParent) return null;
    if (!comboStack) { comboStack = document.createElement('div'); comboStack.id = 'kvx-combo-stack'; comboStack.setAttribute('aria-live', 'off'); }
    feedParent.appendChild(comboStack);
    return comboStack;
  }
  function comboBadge(c) {
    const stack = comboEnsureStack();
    if (!stack) return null;
    const b = document.createElement('div'); b.className = 'kvx-combo kvx-combo-t1'; b.title = c.name + ' combo';
    const em = document.createElement('span'); em.className = 'kvx-combo-emote';
    const ring = document.createElement('span'); ring.className = 'kvx-combo-ring';
    const burst = document.createElement('span'); burst.className = 'kvx-combo-burst';
    const sparks = document.createElement('span'); sparks.className = 'kvx-combo-sparks';
    em.append(ring, burst, sparks);
    if (c.url) { const im = document.createElement('img'); im.src = c.url; im.alt = c.name; im.decoding = 'async'; em.appendChild(im); }
    else { const t = document.createElement('span'); t.className = 'kvx-combo-name'; t.textContent = c.name; em.appendChild(t); }
    const x = document.createElement('span'); x.className = 'kvx-combo-x'; x.textContent = 'x' + c.count;
    const bar = document.createElement('span'); bar.className = 'kvx-combo-bar';
    b.append(em, x, bar);
    stack.appendChild(b);
    return { el: b, em, x, bar, sparks };
  }
  // Rebuilds the ambient particles when the tier changes: more of them, and wider, the bigger the combo.
  function comboSparks(c, tier) {
    const sp = c.badge.sparks, n = COMBO_SPARKS[tier - 1];
    if (sp.replaceChildren) sp.replaceChildren(); else sp.textContent = '';
    for (let i = 0; i < n; i++) {
      const s = document.createElement('span'); s.className = 'kvx-combo-spark';
      s.style.setProperty('--a', Math.round((360 / n) * i + Math.random() * 22) + 'deg');
      s.style.setProperty('--dl', (-(i / n) * 1.7).toFixed(2) + 's');
      s.style.setProperty('--sd', (1.3 + Math.random() * 0.8).toFixed(2) + 's');
      sp.appendChild(s);
    }
  }
  // Bigger burst for 10 / 25 / 50 / 100 people: extra rings, a pulse on the whole badge and confetti.
  function comboMilestone(c, lvl) {
    const b = c.badge; if (!b) return;
    b.el.style.setProperty('--kvx-bl', (3 + lvl * 0.7).toFixed(1));
    // (1.2.4) restart without a forced reflow: alternate between twin classes whose keyframes only differ by name
    c.mileFlip = !c.mileFlip;
    const bigK = c.mileFlip ? 'kvx-combo-big' : 'kvx-combo-big-b', mileK = c.mileFlip ? 'kvx-combo-mile' : 'kvx-combo-mile-b';
    b.em.classList.remove('kvx-combo-big', 'kvx-combo-big-b'); b.el.classList.remove('kvx-combo-mile', 'kvx-combo-mile-b');
    b.em.classList.add(bigK); b.el.classList.add(mileK);
    setTimeout(() => { b.em.classList.remove(bigK); b.el.classList.remove(mileK); }, 1100);
    const n = COMBO_CONFETTI[lvl], reach = 60 + lvl * 18;
    for (let i = 0; i < n; i++) {
      const p = document.createElement('span'); p.className = 'kvx-combo-conf kvx-combo-conf' + (i % 3);
      const ang = (Math.PI * 2 * i) / n + Math.random() * 0.5, d = reach * (0.55 + Math.random() * 0.45);
      p.style.setProperty('--dx', Math.round(Math.cos(ang) * d) + 'px');
      p.style.setProperty('--dy', Math.round(Math.sin(ang) * d - 10) + 'px');
      p.style.setProperty('--rot', Math.round(Math.random() * 540 - 270) + 'deg');
      b.sparks.appendChild(p);
      setTimeout(() => { if (p.parentNode) p.remove(); }, 1100);
    }
  }
  // (1.2.4) Visual updates are batched: many hits inside one frame cost one render per combo, not one per hit.
  let comboDirty = new Set(), comboRaf = 0;
  function comboQueueRender(c) {
    comboDirty.add(c);
    if (comboRaf) return;
    const run = () => {
      comboRaf = 0;
      const list = Array.from(comboDirty); comboDirty.clear();
      list.forEach((o) => { if (o.active && o.badge) comboRender(o, true); });
    };
    comboRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
  }
  function comboRender(c, bumped) {
    if (!c.badge) return;
    const cfg = comboCfg(), { el, x, bar } = c.badge;
    x.textContent = 'x' + c.count;
    const tier = comboTier(c.count);
    el.className = el.className.replace(/kvx-combo-t\d/, 'kvx-combo-t' + tier);
    // the emote grows with the count: 1x at the start, about 1.7x for a very long combo
    const es = 1 + 0.7 * (1 - Math.exp(-Math.max(0, c.count - cfg.min) / 30));
    el.style.setProperty('--kvx-es', es.toFixed(3));
    el.style.setProperty('--kvx-fs', (1 + (es - 1) * 0.45).toFixed(3));
    if (c.tier !== tier) { c.tier = tier; comboSparks(c, tier); }
    const left = Math.max(0, cfg.end - (Date.now() - c.last)); // the countdown runs from the arrival of the newest counted person
    // (1.2.4) Restart the countdown bar and the count pop WITHOUT forcing layout. The old `animation = 'none'; void el.offsetWidth`
    // pattern made the browser lay out the whole 500-row feed on every emote hit (about half of all CPU at 300 msgs/s). Instead
    // alternate between two identically defined keyframes (kvx-combo-bar / -b, kvx-combo-pop / -b): a changed animation-name restarts it.
    c.barFlip = !c.barFlip;
    bar.style.animation = 'kvx-combo-bar' + (c.barFlip ? '-b ' : ' ') + left + 'ms linear forwards';
    if (bumped) { c.popFlip = !c.popFlip; x.classList.remove('kvx-combo-pop', 'kvx-combo-pop-b'); x.classList.add(c.popFlip ? 'kvx-combo-pop' : 'kvx-combo-pop-b'); }
    let hit = -1;
    while (c.mile < COMBO_MILES.length && c.count >= COMBO_MILES[c.mile]) { hit = c.mile; c.mile += 1; }
    if (hit >= 0) comboMilestone(c, hit);
  }
  function comboStart(c) {
    let last = 0; c.events.forEach((t) => { if (t > last) last = t; });
    c.active = true; c.users = new Set(c.events.keys()); c.count = c.users.size; c.last = last || Date.now(); c.events.clear(); c.mile = 0; c.tier = 0;
    // one combo on screen at a time: while another is running, this one waits and keeps counting
    if (Array.from(comboMap.values()).some((o) => o !== c && o.active)) { c.active = false; c.waiting = true; return; }
    comboShow(c);
  }
  function comboShow(c) {
    c.active = true; c.waiting = false;
    if (comboStack) comboStack.textContent = ''; // drop a badge that is still fading out
    c.badge = comboBadge(c);
    if (c.badge) { c.badge.el.classList.add('kvx-combo-in'); comboRender(c, false); }
    if (!comboTimer) comboTimer = setInterval(comboTick, 250);
  }
  // The running combo ended: show the biggest waiting one that is still being spammed.
  function comboNext() {
    const end = comboCfg().end, now = Date.now();
    const next = Array.from(comboMap.values()).filter((o) => o.waiting && now - o.last < end).sort((a, b) => b.count - a.count)[0];
    if (next) comboShow(next);
  }
  function comboEnd(c, quick) {
    c.active = false;
    const b = c.badge; c.badge = null;
    if (!quick) comboFeedRow(c); // a finished combo leaves one row in the feed
    comboMap.delete(c.name);
    if (!b) { comboNext(); return; }
    b.el.classList.add(quick ? 'kvx-combo-gone' : 'kvx-combo-out');
    b.bar.style.animation = 'none';
    setTimeout(() => { if (b.el.parentNode) b.el.remove(); }, quick ? 250 : 900);
    comboNext();
  }
  // (1.1.0) A finished combo leaves one row in the combined feed: the emote,
  // its name and the final count. It is a system row, not a message: it is never
  // hidden by filters, never translated, never counted as a message, and never
  // feeds combo tracking (comboKick/comboTwitch only run on kick/twitch entries).
  // It slots into time order through feedInsert like any other row.
  function comboFeedRow(c) {
    if (!S.chat.combinedTwitchChat || !feedEl || !feedEl.isConnected || !c || !c.count) return;
    const w = document.createElement('div');
    w.className = 'kvx-mrow kvx-mrow-sys kvx-mrow-combo kvx-combo-row-t' + comboTier(c.count);
    w.setAttribute('data-kvx', '1');
    const line = document.createElement('div'); line.className = 'kvx-tw-line';
    const kind = document.createElement('span'); kind.className = 'kvx-sys-kind'; kind.textContent = 'Combo'; line.appendChild(kind);
    if (c.url) { const im = document.createElement('img'); im.className = 'kvx-combo-row-emote'; im.src = c.url; im.alt = c.name; im.loading = 'lazy'; line.appendChild(im); }
    const t = document.createElement('span'); t.className = 'kvx-sys-text';
    t.textContent = c.name + ' \u00d7' + c.count;
    line.appendChild(t);
    w.appendChild(line);
    const now = Date.now();
    const entry = { t: now, arrival: now, seq: ++feedSeq, kind: 'combo', node: w, fp: '', src: null };
    feedInsert(entry);
    if (feedDiag) feedDiag.comboRows = (feedDiag.comboRows || 0) + 1;
  }
  function comboTick() {
    const cfg = comboCfg(), now = Date.now();
    if (!cfg.on || !feedEl) { comboReset(); return; }
    comboMap.forEach((c) => {
      if (c.active) { if (now - c.last >= cfg.end) comboEnd(c, false); }
      else if (c.waiting) { if (now - c.last >= cfg.end) comboMap.delete(c.name); }
      else { for (const [u, t] of c.events) if (now - t >= cfg.win + COMBO_SLACK) c.events.delete(u); if (!c.events.size) comboMap.delete(c.name); }
    });
    if (!comboMap.size && comboTimer) { clearInterval(comboTimer); comboTimer = 0; }
  }
  function comboReset() {
    if (comboTimer) { clearInterval(comboTimer); comboTimer = 0; }
    comboMap = new Map(); comboDirty.clear();
    if (comboStack) { comboStack.remove(); comboStack = null; }
  }
  // One person sent one emote. `at` is when the message ARRIVED (a late scan must not push it later).
  function comboHit(name, url, user, at) {
    const cfg = comboCfg();
    if (!cfg.on || !feedEl || !name || !user) return;
    const now = Date.now();
    at = Math.min(now, Number(at) || now);
    let c = comboMap.get(name);
    if (!c) { c = { name, url: url || '', events: new Map(), active: false, users: null, count: 0, last: 0, badge: null, mile: 0, tier: 0 }; comboMap.set(name, c); }
    if (url && (!c.url || /7tv/.test(url))) c.url = url;
    if (c.active || c.waiting) {
      if (c.users.has(user)) return; // already counted in this combo: neither raises the counter nor extends it
      if (now - at >= cfg.end + COMBO_SLACK) return;
      c.users.add(user); c.count += 1; if (at > c.last) c.last = at;
      if (c.active) comboQueueRender(c); // (1.2.4) at most one visual update per combo per frame; count and last are already current
      return;
    }
    c.events.set(user, Math.max(at, c.events.get(user) || 0));
    for (const [u, t] of c.events) if (now - t >= cfg.win + COMBO_SLACK) c.events.delete(u);
    // a combo needs `min` different people whose ARRIVAL times fit inside the window
    const ts = Array.from(c.events.values()).sort((a, b) => a - b);
    for (let i = 0; i + cfg.min - 1 < ts.length; i++) {
      if (ts[i + cfg.min - 1] - ts[i] < cfg.win) {
        const hi = ts[i + cfg.min - 1];
        for (const [u, t] of c.events) if (t < ts[i] || hi - t >= cfg.win) c.events.delete(u); // only people inside the winning window start it
        comboStart(c);
        return;
      }
    }
    if (!comboTimer) comboTimer = setInterval(comboTick, 250);
  }
  // Twitch row: the parts already say which emotes it holds. Zero-width emotes are overlays, not emotes sent on their own.
  function comboTwitch(m) {
    if (!comboCfg().on || !m || !m.user || !m.parts) return;
    const at = Number(m.time) || Date.now();
    if (Date.now() - at > 5000) return;
    const user = String(m.user).toLowerCase(), seen = new Set();
    m.parts.forEach((p) => { if (p && p.t === 'emote' && !p.zw && p.name && !seen.has(p.name)) { seen.add(p.name); comboHit(p.name, p.url, user, at); } });
  }
  // Kick row: read the emotes from the real row (the copy has its alt texts removed). Called when the row is copied and again
  // while 7TV draws its emotes; each emote counts once per row, stamped with the time the row first appeared (entry.t).
  function comboKick(entry) {
    if (!entry || !entry.live || !comboCfg().on) return;
    const el = entry.src;
    if (!el || !el.isConnected || el.classList.contains('kvx-hidden')) return;
    const mem = rowMem.get(el);
    if (!mem || mem.fp !== entry.fp || !mem.user) return;
    const user = String(mem.user).toLowerCase();
    if (!entry.cSeen) entry.cSeen = new Set();
    const found = new Map();
    el.querySelectorAll('img').forEach((im) => {
      const src = im.getAttribute('src') || '';
      const holder = im.closest('[data-emote-name], [data-emote-id], .seventv-kick-emote-render');
      if (!holder && !/cdn\.7tv\.app\/emote\/|files\.kick\.com\/emotes\//.test(src)) return;
      const name = im.getAttribute('data-emote-name') || (holder && holder.getAttribute && holder.getAttribute('data-emote-name')) || im.getAttribute('alt') || '';
      if (name && (!found.has(name) || /7tv/.test(src))) found.set(name, src);
    });
    const re = /\[emote:(\d+):([^\]]*)\]/g; let t;
    while ((t = re.exec(mem.text || ''))) if (t[2] && !found.has(t[2])) found.set(t[2], 'https://files.kick.com/emotes/' + t[1] + '/fullsize');
    found.forEach((url, name) => { if (entry.cSeen.has(name)) return; entry.cSeen.add(name); comboHit(name, url, user, entry.t); });
  }
  /* combo:end */

  /* ----- lifecycle ----- */
  function feedPointerUp() { feedDragging = false; }
  // (1.2.0) Keyboard scroll-up unpins even when the feed is not focused
  // (it usually is not — focus is on the page or the chat input, so the
  // feed's own keydown listener never fires). This window handler only
  // fires while the pointer is over the feed or focus is inside it, and
  // never while typing in an input, textarea or the chat box.
  // (1.2.2) Scroll-up pause, wheel safety net: the feed's own wheel
  // listener only fires when the wheel target is inside the overlay, but
  // on a real Kick page the pointer can be over the native list area (the
  // overlay does not cover every pixel of the chat column, e.g. after a
  // Kick layout change) — the feed still scrolls up under the pointer,
  // nothing unpins, and the next messages pull it straight back to the
  // bottom. Catch wheel-up over the whole chat column at the window
  // (capture, passive): if the target is inside the chat column it is a
  // chat scroll-up, not a page scroll. contains() walks the tree — no
  // layout read, nothing per-message, and the listener is passive.
  function feedWindowWheel(e) {
    if (!e || e.deltaY >= 0 || !feedEl || !feedParent) return;
    const t = e.target;
    if (t && feedParent.contains(t)) feedUserUp();
  }
  function feedKeyUp(e) {
    if (e.key !== 'PageUp' && e.key !== 'ArrowUp' && e.key !== 'Home') return;
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, [contenteditable="true"]')) return;
    if (feedEl && (feedHover || feedEl.contains(document.activeElement))) feedUserUp();
  }
  function unmountFeed() {
    if (feedResize) { try { feedResize.disconnect(); } catch (_) { /* ignore */ } feedResize = null; }
    if (feedIO) { try { feedIO.disconnect(); } catch (_) { /* ignore */ } feedIO = null; }
    feedPending = []; blankRecoveryPending = null; feedPaused = false; feedTwitchIds.clear();
    window.removeEventListener('pointerup', feedPointerUp, true);
    window.removeEventListener('wheel', feedWindowWheel, true); // (1.2.2) the scroll-up safety net goes away with the feed
    window.removeEventListener('keydown', feedKeyUp);
    feedHover = false;
    if (feedEl) feedEl.remove();
    if (feedPill) feedPill.remove();
    if (feedRoot) feedRoot.classList.remove('kvx-native-under');
    comboReset();
    feedEl = feedList = feedStatusEl = feedEditEl = feedPill = feedRoot = feedParent = null; feedEditing = false;
    feedDiagEl = feedDiagBtn = feedRetryBtn = null; feedDiagOpen = false;
    modLogEl = feedModBtn = null; modLogOpen = false; modLog = []; // (1.2.3) the log is per feed mount (a new channel starts a fresh log)
    sumEl = sumTextEl = sumMetaEl = sumDetailEl = null; sumHidden = false; sumDetailOpen = false; sumLastAt = 0; sumBusy = false; sumLastLines = [];
    sumRunGen += 1; // (1.2.7) any summary still in flight belongs to the old mount/channel: its result is discarded when it lands
    // (1.2.7) clear per-entry group state before dropping the groups: the
    // stale-entry guard in mirrorKick exempts grouped entries (folded
    // members are deliberately not in feedEntries), so a grouped entry
    // that kept its .group across the unmount refreshed its detached node
    // on remount and never re-entered the feed — grouped Kick rows
    // vanished after toggling combined chat. With .group cleared, the
    // guard drops the stale entry and re-seeding creates a fresh one.
    // Closed-group representatives live in feedEntries, open-group folded
    // members only in g.members, and repeatRecent holds not-yet-grouped
    // entries: clear all three shapes.
    const ungroup = (e) => { if (e) { e.group = null; e.groupDeleted = false; } };
    feedEntries.forEach(ungroup);
    repeatGroups.forEach((g) => { ungroup(g.entry); (g.members || []).forEach(ungroup); });
    repeatRecent.forEach((arr) => arr.forEach(ungroup));
    feedEntries = [];
    repeatGroups.clear(); repeatRecent.clear(); repeatByMsgId.clear(); // (1.2.1) no open groups survive a feed remount
    twitchSeenMsgIds.clear(); // (1.2.5)
  }
  function mountFeed() {
    const root = getChatRoot();
    if (!root || !root.parentElement) return false;
    if (feedEl && feedEl.isConnected && feedRoot === root) return true;
    unmountFeed();
    feedRoot = root; feedParent = root.parentElement; feedStart = Date.now(); feedPinned = true; feedPaused = false; feedUnread = 0;
    feedEl = document.createElement('div'); feedEl.id = 'kvx-feed'; feedEl.tabIndex = 0; feedEl.setAttribute('role', 'log'); feedEl.setAttribute('aria-label', 'Combined Kick and Twitch chat');
    if (S.chat.twitchColorblind) feedEl.classList.add('kvx-cb');
    feedStatusEl = document.createElement('div'); feedStatusEl.className = 'kvx-feed-status';
    const st = document.createElement('span'); const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry';
    retry.addEventListener('click', () => { mergedStartedFor = ''; mergedTick(); });
    feedRetryBtn = retry;
    const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'kvx-fs-edit-btn'; edit.textContent = '✎'; edit.title = 'Change the Twitch channel for this Kick channel';
    const diag = document.createElement('button'); diag.type = 'button'; diag.className = 'kvx-fs-diag-btn'; diag.textContent = 'ⓘ'; diag.title = 'Combined chat diagnostics — what is arriving, what is hidden, and why';
    diag.addEventListener('click', (e) => { e.stopPropagation(); toggleFeedDiag(); });
    feedDiagBtn = diag;
    const modBtn = document.createElement('button'); modBtn.type = 'button'; modBtn.className = 'kvx-fs-mod-btn'; modBtn.textContent = '⚖'; modBtn.title = 'Moderation log — deletions, timeouts and bans from Kick and Twitch';
    modBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleModLog(); });
    feedModBtn = modBtn;
    feedStatusEl.append(st, modBtn, diag, edit, retry);
    feedStatusEl.addEventListener('click', (e) => { if (e.target === retry || e.target === diag || e.target === modBtn) return; openTwitchEdit(); });
    feedEditEl = document.createElement('div'); feedEditEl.className = 'kvx-feed-status kvx-fs-editor'; feedEditEl.style.display = 'none';
    feedDiagEl = document.createElement('div'); feedDiagEl.className = 'kvx-feed-diag'; feedDiagEl.style.display = 'none';
    modLogEl = document.createElement('div'); modLogEl.className = 'kvx-feed-mod'; modLogEl.style.display = 'none';
    feedList = document.createElement('div'); feedList.className = 'kvx-feed-list';
    feedPill = document.createElement('button'); feedPill.type = 'button'; feedPill.id = 'kvx-feed-pill'; feedPill.style.display = 'none';
    feedPill.addEventListener('click', () => { feedResume(); });
    feedPill.addEventListener('wheel', (e) => { if (e.deltaY < 0) feedUserUp(); }, { passive: true }); // the pill sits outside the feed: wheel over it must unpin too
    feedEl.append(feedStatusEl, feedEditEl, feedDiagEl, modLogEl, feedList);
    feedLastTop = 0; feedDragging = false; feedHover = false;
    feedEl.addEventListener('wheel', (e) => { if (e.deltaY < 0) feedUserUp(); }, { passive: true });
    window.addEventListener('wheel', feedWindowWheel, { capture: true, passive: true }); // (1.2.2) wheel over the native list area unpins too — the feed's own listener never sees it
    feedEl.addEventListener('touchmove', () => { feedDragging = true; }, { passive: true });
    feedEl.addEventListener('touchend', () => { feedDragging = false; }, { passive: true });
    feedEl.addEventListener('pointerdown', (e) => { if (e.target === feedEl) feedDragging = true; }, { passive: true }); // scrollbar drag
    window.addEventListener('pointerup', feedPointerUp, true);
    feedEl.addEventListener('pointerenter', () => { feedHover = true; });
    feedEl.addEventListener('pointerleave', () => { feedHover = false; });
    window.addEventListener('keydown', feedKeyUp);
    feedEl.addEventListener('scroll', () => {
      const top = feedEl.scrollTop, movedUp = top < feedLastTop - 1, movedDown = top > feedLastTop + 1;
      feedLastTop = top;
      // (1.2.0) Re-pin only when the user scrolls DOWN to the bottom. Before
      // this, any scroll ending within 30px of the bottom re-pinned — so a
      // trackpad nudge or a small wheel notch UP (gap still < 30) unpinned
      // and then instantly re-pinned, and the feed looked like it never
      // paused. An upward scroll can never re-pin now; a layout change
      // (trim / late emote / reflow) that moves the top up cannot re-pin
      // either, because it did not move down.
      // (1.2.4) hard pause: reaching the bottom no longer resumes. Only the pill or the L key does (feedResume).
      if (feedDragging && movedUp) feedUserUp();
    }, { passive: true });
    feedEl.addEventListener('click', onFeedClick, true);
    feedObserve();
    // keep the bottom pinned when emotes/images finish loading or the column is resized
    if (typeof ResizeObserver === 'function') { feedResize = new ResizeObserver(() => { if (feedPinned && feedEl) feedEl.scrollTop = feedEl.scrollHeight; }); feedResize.observe(feedList); feedResize.observe(feedEl); }
    feedParent.appendChild(feedEl); feedParent.appendChild(feedPill);
    feedRoot.classList.add('kvx-native-under');
    feedSyncFont(); setFeedStatus(); summaryApply();
    seedFromKick();
    feedQueueFlush();
    return true;
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && feedEl) { feedFlushQueued = false; feedFlush(); feedBlankGuard(); } });
  function stopMergedPanel() {
    if (mergedStartedFor) { try { if (typeof KvxMerged !== 'undefined') KvxMerged.stop(); } catch (_) { /* extension reloaded */ } }
    mergedStartedFor = ''; mergedStartedTwitch = ''; mergedDiagnostics = null; mergedConn = { state: 'off', error: '', login: '' };
    twitchSeenUsers.clear(); twitchSeenMsgIds.clear(); diagReset();
    if (feedPill) feedPill.remove();
    unmountFeed();
  }
  function setupMergedPanel() {
    if (!S.chat.combinedTwitchChat || !mergedChannel()) { stopMergedPanel(); return; }
    mergedTick();
  }
  function openTwitchEdit() {
    const kick = mergedChannel(); if (!feedEditEl || !kick) return;
    const cur = twitchOverrideFor(kick);
    feedEditing = true; feedEditEl.textContent = ''; feedEditEl.style.display = 'flex'; if (feedStatusEl) feedStatusEl.style.display = 'none';
    const label = document.createElement('span'); label.textContent = 'Twitch channel:';
    const input = document.createElement('input'); input.type = 'text'; input.value = cur; input.placeholder = kick.replace(/-/g, '_') + ' (default)'; input.maxLength = 60; input.spellcheck = false; input.autocomplete = 'off';
    const msg = document.createElement('span'); msg.className = 'kvx-fs-msg';
    const mk = (t, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = t; b.addEventListener('click', fn); return b; };
    const close = () => { feedEditing = false; if (feedEditEl) { feedEditEl.style.display = 'none'; feedEditEl.textContent = ''; } setFeedStatus(); };
    const save = () => {
      const raw = input.value.trim();
      if (!raw) { saveTwitchOverride(kick, ''); close(); return; }
      const name = parseTwitchName(raw);
      if (!name) { msg.textContent = 'Use a Twitch name (letters, digits, _), or a twitch.tv link'; return; }
      saveTwitchOverride(kick, name === kick.replace(/-/g, '_') ? '' : name); close();
    };
    const row = [label, input, mk('Save', save)];
    if (cur) row.push(mk('Reset', () => { saveTwitchOverride(kick, ''); close(); }));
    row.push(mk('Cancel', close), msg);
    feedEditEl.append(...row);
    // typing must not reach Kick's hotkeys, this extension's hotkeys, or the feed's own scroll keys
    ['keydown', 'keyup', 'keypress'].forEach((t) => input.addEventListener(t, (e) => {
      e.stopPropagation();
      if (t === 'keydown') { if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape') { e.preventDefault(); close(); } }
    }));
    setTimeout(() => { try { input.focus(); input.select(); } catch (_) { /* gone */ } }, 0);
  }
  // Called every second and on settings changes: (re)mounts the feed, follows channel changes, keeps the status line honest.
  function mergedTick() {
    if (!S.chat.combinedTwitchChat || !mergedChannel()) { if (feedEl || mergedStartedFor) stopMergedPanel(); return; }
    const mounted = mountFeed();
    const ch = mergedChannel();
    const ov = twitchOverrideFor(ch);
    // Start Twitch IRC from the channel page even when Kick is offline and
    // has not mounted its native chat DOM. The feed can mount later without
    // requiring a new connection.
    if (ch && (mergedStartedFor !== ch || mergedStartedTwitch !== ov)) {
      mergedStartedFor = ch; mergedStartedTwitch = ov; mergedDiagnostics = null; mergedConn = { state: 'connecting', error: '', login: '' };
      twitchSeenUsers.clear(); twitchSeenMsgIds.clear(); diagReset(); // new Twitch channel: first-seen fallback and diagnostics start over
      feedEntries.filter((e) => e.kind === 'twitch' || e.kind === 'twitch-sys' || e.kind === 'combo').forEach((e) => feedDrop(e));
      feedEntries = feedEntries.filter((e) => e.kind !== 'twitch' && e.kind !== 'twitch-sys' && e.kind !== 'combo');
      try { if (typeof KvxMerged === 'undefined') throw new Error('Twitch module not loaded'); KvxMerged.start(ch, ov, mergedHooks); }
      catch (e) { mergedConn = { state: 'error', error: 'Twitch module failed to start: ' + (e.message || e), login: '' }; }
    }
    setFeedStatus();
    if (feedDiagOpen) renderFeedDiag(); // panel refreshes live while open (mergedTick runs every second)
    if (modLogOpen) renderModLog(); // (1.2.3) same for the moderation modal: new entries appear while it is open
    if (mounted) feedBlankGuard(); // blank-window recovery, once a second (runs pinned and unpinned; no-op without layout)
    if (mounted) repeatSweep(); // (1.2.1) close repeat groups past their open window
    // Kick's own (hidden) list must stay at the bottom or it stops rendering new messages and the feed would only get Twitch rows
    if (mounted && feedRoot && feedRoot.scrollHeight - feedRoot.scrollTop - feedRoot.clientHeight > 150) feedRoot.scrollTop = feedRoot.scrollHeight;
    for (let i = feedEntries.length - 1, n = 0; i >= 0 && n < 40; i--, n++) { const e = feedEntries[i]; if (e.kind === 'kick' && Date.now() - e.t < 15000) kickResync(e); }
  }
  function mergedHandleStatus(msg) {
    if (!S.chat.combinedTwitchChat || msg.channel !== mergedChannel()) return;
    const prev = mergedConn.state;
    mergedConn = { state: msg.status, error: msg.error || '', login: (mergedDiagnostics && mergedDiagnostics.login) || mergedConn.login };
    if (msg.status === 'connected' && prev !== 'connected') mergedConnectedHideAt = Date.now() + 4000;
    setFeedStatus();
  }

  /* Chrome MV3 (Option A): the Twitch module runs in this tab, so its messages
     arrive as direct calls through these hooks instead of runtime messages
     from the background. Same handlers as the old onMessage branches. */
  const mergedHooks = {
    onMessage: mergedAddMessage,
    onEvent: mergedAddTwitchEvent,
    onEmotes: (msg) => {
      if (msg.channel === mergedChannel() && Array.isArray(msg.emotes)) {
        twitchEmoteMap = new Map(msg.emotes.filter((e) => e && e.name && e.url).map((e) => [e.name, e]));
        emoteLookupInvalidate(); // (1.2.2) new Twitch/7TV/BTTV/FFZ emotes: the cached emote-name lookup must be rebuilt
        reunifyKickRows();
      }
    },
    onDiagnostics: (msg) => {
      if (msg.channel === mergedChannel()) {
        mergedDiagnostics = msg.diagnostics || {};
        if (mergedDiagnostics.login) mergedConn.login = mergedDiagnostics.login;
        if (feedStatusEl) { const d = mergedDiagnostics; feedStatusEl.title = 'Channel ID: ' + (d.channelId || 'unavailable') + '; badges: ' + d.badgeGlobalSets + ' global / ' + d.badgeChannelSets + ' channel sets; 7TV: ' + d.sevenTvGlobalEmotes + ' global + ' + d.sevenTvChannelEmotes + ' channel + ' + d.sevenTvUserEmotes + ' user emotes; BTTV: ' + d.bttvGlobalEmotes + ' global + ' + d.bttvChannelEmotes + ' channel; FFZ: ' + d.ffzGlobalEmotes + ' global + ' + d.ffzChannelEmotes + ' channel; errors: ' + ([...(d.badgeErrors || []), ...(d.sevenTvErrors || []), ...(d.extraErrors || [])].join(' | ') || 'none'); }
      }
    },
    onStatus: mergedHandleStatus
  };

  async function init() {
    try {
      const stored = await api.storage.local.get('settings');
      S = kvxMerge(KVX_DEFAULTS, stored.settings);
    } catch (e) { /* defaults */ }
    savedFlat = flatten(S, '', {});
    loadMentions();
    guard('applySettings', applySettings)();
    setupMergedPanel();
    detectMyName();
    const guardedMut = guard('onMutations', onMutations);
    const safeMerged = guard('mergedTick', mergedTick);
    const safeMutations = (muts) => {
      const t0 = performance.now();
      guardedMut(muts);
      try { dupLateScan(muts); } catch (_) { bump('dup:late-error'); }
      const d = performance.now() - t0;
      perf.batches += 1;
      perf.muts += muts.length;
      perf.batchTotal += d;
      if (d > perf.batchMax) perf.batchMax = d;
    };
    new MutationObserver(safeMutations).observe(document.documentElement, {
      childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-index']
    });
    guard('livePass', livePass)(); // baseline: what is rendered now is not new

    api.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) {
        const wasRepeatOn = repeatOn();
        const next = kvxMerge(KVX_DEFAULTS, changes.settings.newValue);
        const soundChanged = S.highlights.soundId !== next.highlights.soundId;
        S = next;
        if (soundChanged) renderSounds();
        if (ui && ui.renderKeywords) ui.renderKeywords();
        if (wasRepeatOn && !repeatOn()) repeatDissolveAll(); // (1.2.1) collapse turned off: groups dissolve back into individual rows
        savedFlat = flatten(S, '', {});
        setupMergedPanel();
        guard('applySettings', applySettings)();
        guard('summaryApply', summaryApply)();
        guard('twitchRefilter', twitchRefilterAll)();
        if (ui) refreshUI();
      }
    });

    api.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.kvxCustomSounds) renderSounds(); if (area === 'local' && changes.kvxSoundLast) renderLastSound(); });

    api.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'selfCheck') {
        if (S.diagnostics && S.diagnostics.advanced) guard('selfCheck', selfCheck)();
        return Promise.resolve({ ok: true });
      }
      if (msg && msg.type === 'captureStructure') {
        if (S.diagnostics && S.diagnostics.advanced) guard('captureStructure', captureStructure)(false);
        return Promise.resolve({ ok: true });
      }
      return undefined;
    });

    document.addEventListener('keydown', guard('hotkeys', onKeyDown), true);
    document.addEventListener('click', guard('altClick', onAltClick), true);
    document.addEventListener('mousemove', guard('mouseMove', onMouseMove), { capture: true, passive: true });
    const safeUi = guard('playerUiTick', playerUiTick);
    const safeInfo = guard('channelInfo', refreshChannelInfo);
    const safeTick = guard('playerTick', playerTick);
    const safeViewers = guard('combinedViewers', cvTick);
    const safeStats = guard('updateStats', updateStats);
    const safeSummary = guard('summaryTick', summaryTick);
    let dropTick = 0;
    let href = location.href;
    setInterval(() => {
      if (location.href !== href) {
        href = location.href;
        stopMergedPanel(); setupMergedPanel();
        quietUntil = Date.now() + 2000;
        countQuietUntil = Date.now() + 2000;
        activityStart = Date.now();
        activity.length = 0;
        crumb('page changed to ' + hrefShape(location.href));
        resetSession();
        unread = 0;
        updateBadge(); // mention history is kept across channel changes
        feedRateTimes.length = 0;
        scheduleClutter();
        scheduleDiagnose();
      }
      safeTick();
      safeMerged();
      safeSummary();
      safeUi();
      safeInfo();
      safeViewers();
      safeStats();
      dropTick += 1;
      if (searchUI && searchUI.host.style.display !== 'none') positionSearch();
      // (1.2.0) Nav-only K button: re-mount when the nav returns (e.g. leaving
      // theatre mode), re-place when Kick re-renders the bar.
      if (S.ui.showButton) { mountUI(); if (ui) placeUI(); }
      if (ui && ui.open) refreshUI();
    }, 1000);
    scheduleDiagnose();
  }

  init();
})();
