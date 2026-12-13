/* Mention sound player (one for all tabs) and browser sync for sound preferences.
   Chrome MV3: this runs in the service worker, which cannot play audio, so playback is handed to offscreen.html. */
(() => {
  'use strict';
  const COOLDOWN = 3000;
  const SYNC_KEY = 'kvxSoundPrefs';
  const PREFS = ['sound', 'soundId', 'soundVolume', 'soundWhileActive'];
  let busy = false, lastAt = 0, creating = null;

  const settings = async () => kvxMerge(KVX_DEFAULTS, (await browser.storage.local.get('settings')).settings);

  async function ensureOffscreen() {
    const url = chrome.runtime.getURL('offscreen.html');
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (existing.length) return;
    if (!creating) {
      creating = chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['AUDIO_PLAYBACK'], justification: 'Play the mention sound' })
        .finally(() => { creating = null; });
    }
    await creating;
  }

  async function play(id, volume) {
    busy = true;
    try {
      const { kvxCustomSounds } = await browser.storage.local.get('kvxCustomSounds');
      const custom = kvxCleanSounds(kvxCustomSounds).find((c) => c.id === id);
      // A custom sound that is not on this device (synced choice) falls back to Digital Spark (the player's default).
      await ensureOffscreen();
      const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'play', id: custom ? custom.id : id, dataUrl: custom ? custom.data : '', volume });
      if (!r || !r.ok) busy = false;
      return r || { ok: false, error: 'no answer from the audio page' };
    } catch (e) {
      busy = false;
      return { ok: false, error: String((e && e.name) || (e && e.message) || e) };
    }
  }

  // Every mention records why it did or did not ping: shown in the Mentions tab and in the report.
  async function note(outcome) {
    await browser.storage.local.set({ kvxSoundLast: { t: Date.now(), outcome } });
    const entry = { t: Date.now(), level: 'info', page: 'sound', msg: 'Mention sound: ' + outcome };
    queue = queue.then(() => addEntry(entry)).catch(() => {}); // from background.js
  }

  async function mention(active) {
    const h = (await settings()).highlights;
    if (!h.sound) return note('not played, sounds are muted');
    if (active && !h.soundWhileActive) return note('not played, you were viewing chat');
    // Never interrupt a playing sound; at most one every 3 seconds.
    if (busy || Date.now() - lastAt < COOLDOWN) return note('not played, another sound had just played');
    lastAt = Date.now();
    const r = await play(h.soundId, h.soundVolume);
    return note(r.ok ? 'played at ' + h.soundVolume + '%' : 'playback failed (' + (r.error || 'replaced by a preview') + ')');
  }

  browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'kvxMentionSound') { mention(!!msg.active); return undefined; }
    if (msg && msg.type === 'kvxPreviewSound') { play(msg.id, msg.volume).then(sendResponse); return true; }
    if (msg && msg.type === 'kvxSoundEnded') { busy = false; return undefined; }
    return undefined;
  });

  const pick = (h) => Object.fromEntries(PREFS.map((k) => [k, h[k]]));
  const same = (a, b) => PREFS.every((k) => a && b && a[k] === b[k]);

  async function fromSync(prefs) {
    if (!prefs) return;
    const s = await settings();
    const next = Object.assign({}, s.highlights);
    PREFS.forEach((k) => { if (typeof prefs[k] === typeof next[k]) next[k] = prefs[k]; });
    if (same(next, s.highlights)) return;
    s.highlights = next;
    await browser.storage.local.set({ settings: s });
  }

  browser.storage.onChanged.addListener(async (changes, area) => {
    try {
      if (area === 'sync' && changes[SYNC_KEY]) await fromSync(changes[SYNC_KEY].newValue);
      if (area !== 'local' || !changes.settings) return;
      // Only a real change is pushed, so a fresh install cannot overwrite synced choices with defaults.
      const before = pick(kvxMerge(KVX_DEFAULTS, changes.settings.oldValue).highlights);
      const after = pick(kvxMerge(KVX_DEFAULTS, changes.settings.newValue).highlights);
      if (same(before, after)) return;
      const stored = (await browser.storage.sync.get(SYNC_KEY))[SYNC_KEY];
      if (!same(stored, after)) await browser.storage.sync.set({ [SYNC_KEY]: after });
    } catch (e) { /* sync unavailable: local settings still work */ }
  });

  browser.storage.sync.get(SYNC_KEY).then((o) => fromSync(o[SYNC_KEY])).catch(() => {});
})();
