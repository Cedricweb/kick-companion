'use strict';
/* Kick Companion 1.1.0 — Chrome MV3 service worker (Option A).
   Thin by design: the Twitch IRC connection and emote loading live in the Kick
   tab now (twitch-merged.js, loaded by the content script), so this worker
   holds no chat state and can sleep without dropping anything. It keeps:
   diagnostics log collection, the Gemini chat-summary fetch, tap-to-translate
   (MyMemory), the action button, and the first-run welcome page.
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

/* ---------- Chat summary (1.12.29) ----------
   The tab collects the last 5 minutes of chat and asks for a 2-3 sentence
   summary of the mood and the main topics. With a free Gemini key (Google
   AI Studio, no card) the summary is written by gemini-3.5-flash-lite; without a
   key the tab writes a local template summary instead and never calls this.
   One call every 5 minutes per tab is far inside the free tier. */
// (1.12.34) gemini-2.5-flash was retired in Nov 2026: new keys get HTTP 404 "no longer available to new users". gemini-3.5-flash-lite is Google's named replacement on the free tier (same price as 2.5 Flash); gemini-3.8-flash is the fallback if the first model 404s too
const GEMINI_SUMMARY_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const GEMINI_SUMMARY_URL = (m) => 'https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent';

async function summarizeChat(channel, messages) {
  let key = '';
  try { const S = await getSettings(); key = String((S.summary && S.summary.geminiKey) || '').trim(); } catch (_) { /* no key */ }
  if (!key) return { ok: false, error: 'no-key' };
  const lines = (Array.isArray(messages) ? messages : []).map((m) => String(m || '').trim()).filter(Boolean).slice(0, 250);
  const joined = lines.join('\n').slice(0, 12000);
  if (!joined) return { ok: false, error: 'no-messages' };
  const prompt = 'Summarize a livestream\'s live chat in 2-3 short sentences. Cover the mood of the chat and the main topics people are discussing. If one emote dominates the chat, name it (for example "mostly KEKLEO") instead of writing "spamming emotes". Include one short real example: copy a short quote or the exact question chat keeps repeating (under 15 words). Only quote what is actually in the messages — never invent a quote; if there is no good example, leave it out. Use only what the messages say; do not invent events, names or scores. If the chat is mostly emotes or spam, say so in one sentence. Write in plain English, no bullet points, no hashtags.\n\nMessages (oldest first, one per line):\n' + joined; // (1.12.37) name the top emote and give one concrete example instead of abstract topics
  let res;
  for (let mi = 0; mi < GEMINI_SUMMARY_MODELS.length; mi++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60000); // (1.12.33) was 30s: a call from here took ~15s, so a slow connection could abort and look like "AI unavailable"
      res = await fetch(GEMINI_SUMMARY_URL(GEMINI_SUMMARY_MODELS[mi]) + '?key=' + encodeURIComponent(key), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 250 } }), // (1.12.37) was 200: the example quote adds words
        signal: ctrl.signal
      });
      clearTimeout(timer);
    } catch (e) {
      return { ok: false, error: (e && e.name === 'AbortError') ? 'timeout' : 'network' }; // (1.12.33) say which: a timeout, a blocked/failed request, or an HTTP status — the bar used to collapse all of these into "AI unavailable"
    }
    if (res.status === 404 && mi + 1 < GEMINI_SUMMARY_MODELS.length) continue; // (1.12.34) retired model: try the next one instead of failing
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
  return { ok: true, text: text.slice(0, 700), kind: 'ai' }; // (1.12.37) was 600: the example quote adds length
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


api.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'openOptions') {
    api.runtime.openOptionsPage();
  } else if (msg && msg.type === 'log' && msg.entry) {
    queue = queue.then(() => addEntry(msg.entry)).catch(() => {});
  } else if (msg && msg.type === 'kvxChatSummary' && msg.channel && Array.isArray(msg.messages)) {
    return summarizeChat(String(msg.channel), msg.messages);
  } else if (msg && msg.type === 'kvxTranslate' && typeof msg.text === 'string') {
    return translateText(String(msg.text));
  }
  return undefined;
});

api.action.onClicked.addListener(() => {
  api.runtime.openOptionsPage();
});

/* ---------- First-run welcome page (1.0.0) ----------
   Shown once, on a fresh install only — never on update. */
api.runtime.onInstalled.addListener((details) => {
  if (details && details.reason === 'install') {
    api.tabs.create({ url: api.runtime.getURL('welcome.html') }).catch(() => {});
  }
});
