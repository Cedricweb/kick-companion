(() => {
  'use strict';
  const api = typeof browser !== 'undefined' ? browser : chrome;
  let S = kvxMerge(KVX_DEFAULTS, {});
  let saveTimer = null;

  const getPath = (o, p) => p.split('.').reduce((a, k) => a[k], o);
  const setPath = (o, p, v) => {
    const keys = p.split('.');
    const last = keys.pop();
    keys.reduce((a, k) => a[k], o)[last] = v;
  };

  function applyDiagGate() {
    const on = !!(S.diagnostics && S.diagnostics.advanced);
    ['structCapture', 'logCopy', 'logDownload', 'logClear', 'noteAdd'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = !on;
    });
    const note = document.getElementById('noteText');
    if (note) note.disabled = !on;
  }

  function render() {
    applyDiagGate();
    document.querySelectorAll('[data-key]').forEach((el) => {
      const v = getPath(S, el.dataset.key);
      if (el.type === 'checkbox') el.checked = !!v;
      else if (Array.isArray(v)) el.value = v.join('\n');
      else el.value = v;
    });
  }

  function readField(el) {
    const cur = getPath(S, el.dataset.key);
    if (el.type === 'checkbox') return el.checked;
    if (Array.isArray(cur)) return el.value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (el.type === 'number') {
      const n = Number(el.value);
      return Number.isFinite(n) && el.value !== '' ? n : cur;
    }
    return el.value;
  }

  let flashTimer = null;
  function flash(msg, ms) {
    const s = document.getElementById('status');
    s.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { s.textContent = ''; }, ms || 1500);
  }

  async function save() {
    await api.storage.local.set({ settings: S });
    flash('Saved');
  }

  document.addEventListener('input', (e) => {
    if (!e.target.dataset || !e.target.dataset.key) return;
    const v = readField(e.target);
    setPath(S, e.target.dataset.key, v);
    // The Quick tab holds copies of settings that also live in their own
    // tab. The storage-change listener skips render() when the in-memory
    // settings already match (they do — this handler just set them), so
    // sync the other copies here, immediately, instead of waiting for a
    // reload. render() is not used here: it would reset the field being
    // typed in.
    document.querySelectorAll('[data-key="' + e.target.dataset.key + '"]').forEach((el) => {
      if (el === e.target) return;
      if (el.type === 'checkbox') el.checked = !!v;
      else if (Array.isArray(v)) el.value = v.join('\n');
      else el.value = v;
    });
    applyDiagGate();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 300);
  });

  /* ---------- backup: stamped export, import migration + validation, preview, undo (1.2.3) ---------- */
  const KVX_BACKUP_FORMAT = 'kick-companion-settings';
  // (1.2.3) keys renamed in an earlier version map to their current names
  // here. Verified against the shipped history (1.0.0–1.2.3, Chrome and
  // Firefox): no settings key was ever renamed — the schema only grew (new
  // keys) or lost removed features (collapseSpam, focusMode, timestamps,
  // spamWindow, combo minUsers/windowSec/endSec) — so this table is empty
  // today. When a key is renamed in future, add one line here and old
  // backups keep working.
  const KVX_BACKUP_MIGRATIONS = {};
  // Array-valued settings and what their items must be: 'string' keeps
  // only string items, 'mapping' keeps only {kick, twitch} string pairs.
  const KVX_BACKUP_ARRAY_ITEMS = {
    'filters.mutedWords': 'string', 'filters.mutedUsers': 'string', 'filters.botNames': 'string',
    'highlights.keywords': 'string', 'highlights.users': 'string',
    'chat.twitchChannels': 'mapping', 'clutter.customSelectors': 'string',
  };

  function migrateBackupSettings(obj) {
    // Moves values from old key paths to their current names. Returns the
    // migrations applied, e.g. ['chat.oldKey → chat.newKey']. A value the
    // file already has under the new name always wins.
    const moved = [];
    for (const [from, to] of Object.entries(KVX_BACKUP_MIGRATIONS)) {
      const fromKeys = from.split('.');
      let src = obj, ok = true;
      for (let i = 0; i < fromKeys.length - 1; i++) { src = src[fromKeys[i]]; if (!src || typeof src !== 'object') { ok = false; break; } }
      if (!ok || src[fromKeys[fromKeys.length - 1]] === undefined) continue;
      const value = src[fromKeys[fromKeys.length - 1]];
      delete src[fromKeys[fromKeys.length - 1]];
      const toKeys = to.split('.');
      let dst = obj;
      for (let i = 0; i < toKeys.length - 1; i++) { if (!dst[toKeys[i]] || typeof dst[toKeys[i]] !== 'object') dst[toKeys[i]] = {}; dst = dst[toKeys[i]]; }
      if (dst[toKeys[toKeys.length - 1]] === undefined) dst[toKeys[toKeys.length - 1]] = value;
      moved.push(from + ' → ' + to);
    }
    return moved;
  }

  function validateBackupSettings(raw) {
    // Walks the defaults tree: a value with the wrong shape falls back to
    // its default instead of being trusted. Missing keys are NOT failures
    // — old backups predate newer settings. Returns { settings, failed,
    // cleaned }: failed lists leaf paths reset to defaults (wrong type, or
    // an enum outside its values); cleaned lists array paths where
    // non-conforming items were dropped.
    const failed = [], cleaned = [];
    function walk(def, val, path) {
      if (val === undefined) return Array.isArray(def) ? def.slice() : (def && typeof def === 'object' ? JSON.parse(JSON.stringify(def)) : def);
      if (Array.isArray(def)) {
        if (!Array.isArray(val)) { failed.push(path); return def.slice(); }
        const kind = KVX_BACKUP_ARRAY_ITEMS[path];
        if (kind === 'string') {
          const kept = val.filter((x) => typeof x === 'string');
          if (kept.length !== val.length) cleaned.push(path);
          return kept;
        }
        if (kind === 'mapping') {
          const kept = val.filter((x) => x && typeof x === 'object' && typeof x.kick === 'string' && x.kick && typeof x.twitch === 'string' && x.twitch);
          if (kept.length !== val.length) cleaned.push(path);
          return kept.map((x) => ({ kick: x.kick, twitch: x.twitch }));
        }
        return val.slice();
      }
      if (def && typeof def === 'object') {
        if (!val || typeof val !== 'object' || Array.isArray(val)) { failed.push(path); return JSON.parse(JSON.stringify(def)); }
        const out = {};
        for (const k of Object.keys(def)) out[k] = walk(def[k], val[k], path ? path + '.' + k : k);
        return out;
      }
      if (typeof val !== typeof def) { failed.push(path); return def; }
      if (typeof def === 'number' && !Number.isFinite(val)) { failed.push(path); return def; }
      if (path === 'summary.model' && val !== 'fast' && val !== 'smart') { failed.push(path); return def; }
      if (path === 'translate.target' && !val) { failed.push(path); return def; }
      return val;
    }
    return { settings: walk(KVX_DEFAULTS, raw, ''), failed, cleaned };
  }

  function parseBackupFile(text) {
    // Reads a backup file. Returns { ok, meta, settings } or { ok: false,
    // error } with one of the specific errors — never the generic one.
    // Two shapes are accepted: the stamped export { meta, settings } and
    // the legacy bare settings object (1.2.2 and earlier).
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: 'Import failed: this file is not valid JSON.' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'Import failed: this is not a Kick Companion settings backup.' };
    let meta = null, raw = parsed;
    if (parsed.settings !== undefined || parsed.meta !== undefined) {
      if (parsed.meta && parsed.meta.format && parsed.meta.format !== KVX_BACKUP_FORMAT) return { ok: false, error: 'Import failed: this is not a Kick Companion settings backup.' };
      if (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings)) return { ok: false, error: 'Import failed: this is not a Kick Companion settings backup.' };
      meta = parsed.meta || null;
      raw = parsed.settings;
    }
    const hasKnown = Object.keys(KVX_DEFAULTS).some((k) => raw[k] !== undefined);
    if (!hasKnown && !meta) return { ok: false, error: 'Import failed: this is not a Kick Companion settings backup.' };
    return { ok: true, meta, settings: raw, customSounds: kvxCleanSounds(parsed.customSounds) };
  }

  // (1.2.7) Plain names for the import preview, so it can list the actual
  // values that will change instead of only counts. A backup is a file
  // another person can hand you: you should see exactly what you are
  // agreeing to before you click Apply. summary.geminiKey is deliberately
  // absent — it never changes on import.
  const KVX_SECTION_NAMES = {
    filters: 'Filtering', highlights: 'Highlights', chat: 'Chat', combo: 'Emote combo',
    deletedMessages: 'Deleted messages', clutter: 'Page clean-up', ui: 'Interface',
    diagnostics: 'Diagnostics', summary: 'AI summary', translate: 'Translation', player: 'Player',
  };
  const KVX_SETTING_NAMES = {
    'filters.enabled': 'Enable filtering',
    'filters.mutedWords': 'Muted words / patterns',
    'filters.mutedUsers': 'Muted users',
    'filters.hideCommands': 'Hide bot commands',
    'filters.hideBots': 'Hide messages from known bots',
    'filters.botNames': 'Bot names',
    'filters.hideLinks': 'Hide messages containing links',
    'highlights.enabled': 'Enable visual highlights',
    'highlights.myName': 'Your Kick username',
    'highlights.mentions': 'Highlight @mentions of you',
    'highlights.mods': 'Highlight moderators',
    'highlights.vips': 'Highlight VIPs',
    'highlights.subs': 'Highlight subscribers / founders',
    'highlights.streamer': 'Highlight the streamer',
    'highlights.keywords': 'Highlight keywords',
    'highlights.sound': 'Play a sound on mentions and keywords',
    'highlights.soundId': 'Mention sound',
    'highlights.soundVolume': 'Mention sound volume',
    'highlights.soundWhileActive': 'Also play sound while viewing chat',
    'highlights.users': 'Always highlight these users',
    'highlights.newChatters': 'Mark first-time chatters',
    'chat.fontScale': 'Chat text size (percent)',
    'chat.compact': 'Compact chat',
    'chat.userLog': 'Alt+click a message for user history',
    'chat.combinedTwitchChat': 'Combined chat',
    'chat.twitchChannels': 'Twitch channel mappings',
    'chat.twitchEvents': 'Twitch event rows',
    'chat.twitchColorblind': 'Colour-blind-safe Twitch rows',
    'chat.collapseRepeats': 'Collapse repeated messages',
    'chat.moderationLog': 'Moderation log',
    'combo.enabled': 'Emote combo (experimental)',
    'deletedMessages.enabled': 'Log deleted messages in the moderation log',
    'deletedMessages.showAI': 'Log deletes by AI / automated moderation',
    'deletedMessages.showModerators': 'Log deletes by a moderator or the streamer',
    'deletedMessages.showUnknown': 'Log deletes when Kick does not say who removed it',
    'clutter.hideRecommended': 'Hide the "Recommended" section',
    'clutter.customSelectors': 'Extra CSS selectors to hide',
    'ui.showButton': 'Show the K button',
    'ui.showStats': 'Show the stream stats overlay',
    'ui.hotkeys': 'Keyboard shortcuts',
    'ui.toasts': 'Toast messages',
    'diagnostics.advanced': 'Advanced diagnostics',
    'summary.enabled': 'Chat summary',
    'summary.model': 'Summary AI model',
    'translate.enabled': 'Tap to translate',
    'translate.target': 'Translation target language',
    'player.catchup': 'Live catch-up',
    'player.maxBuffer': 'Start catching up when buffer exceeds (seconds)',
    'player.hardSeek': 'Jump to live edge when buffer exceeds (seconds)',
    'player.toolbar': 'Player toolbar on hover',
  };

  function previewValue(path, v) {
    if (typeof v === 'boolean') return v ? 'on' : 'off';
    if (path === 'summary.model') return v === 'smart' ? 'Smart' : 'Fast';
    if (typeof v === 'string') return v === '' ? '(empty)' : '"' + v + '"';
    return String(v);
  }

  function previewEntries(entries, cap) {
    // Long lists are capped with "+N more" so the preview stays readable.
    const shown = entries.slice(0, cap);
    if (entries.length > cap) shown.push('+' + (entries.length - cap) + ' more');
    return shown.join(', ');
  }

  function previewListLine(path, oldList, newList, format) {
    // One line describing a list change by what is added and removed, or
    // null when the entries are the same (a pure reorder is not listed).
    // Selectors get a higher cap: they can hide parts of the Kick page, so
    // each one should be visible before you agree to it.
    const cap = path === 'clutter.customSelectors' ? 25 : 10;
    const fmt = format || ((e) => '"' + e + '"');
    const added = newList.filter((x) => !oldList.includes(x));
    const removed = oldList.filter((x) => !newList.includes(x));
    if (!added.length && !removed.length) return null;
    const parts = [];
    if (added.length) parts.push('adds ' + previewEntries(added.map(fmt), cap));
    if (removed.length) parts.push('removes ' + previewEntries(removed.map(fmt), cap) + (newList.length ? '' : ' (list becomes empty)'));
    return (KVX_SETTING_NAMES[path] || path) + ': ' + parts.join('; ');
  }

  function previewKeywordsLine(next, hasKeywords, kwMode) {
    // Mirrors the Apply logic: a backup without keywords never touches
    // yours; merging only adds (letter case ignored); replacing swaps.
    if (!hasKeywords) return null;
    const incoming = next.highlights.keywords;
    const mine = S.highlights.keywords;
    if (kwMode === 'replace') return previewListLine('highlights.keywords', mine, incoming);
    const have = new Set(mine.map((w) => w.toLowerCase()));
    const added = [];
    incoming.forEach((w) => { if (!have.has(w.toLowerCase())) { have.add(w.toLowerCase()); added.push(w); } });
    if (!added.length) return null;
    return KVX_SETTING_NAMES['highlights.keywords'] + ': adds ' + previewEntries(added.map((w) => '"' + w + '"'), 10);
  }

  function backupChangeDetails(next, hasKeywords, kwMode) {
    // [{ section, lines }] — one plain line per setting that will change,
    // with the actual values. The Gemini key never appears: it is forced
    // to the current key before this runs.
    const out = [];
    for (const section of Object.keys(KVX_DEFAULTS)) {
      const lines = [];
      for (const key of Object.keys(KVX_DEFAULTS[section])) {
        const path = section + '.' + key;
        if (path === 'summary.geminiKey') continue;
        const oldV = S[section][key];
        const newV = next[section][key];
        if (path === 'highlights.keywords') {
          const line = previewKeywordsLine(next, hasKeywords, kwMode);
          if (line) lines.push(line);
        } else if (path === 'chat.twitchChannels') {
          const pairs = (list) => list.map((m) => m.kick + ' → ' + m.twitch);
          const line = previewListLine(path, pairs(oldV), pairs(newV), (e) => e);
          if (line) lines.push(line);
        } else if (Array.isArray(oldV)) {
          const line = previewListLine(path, oldV, newV);
          if (line) lines.push(line);
        } else if (JSON.stringify(oldV) !== JSON.stringify(newV)) {
          lines.push((KVX_SETTING_NAMES[path] || path) + ': ' + previewValue(path, oldV) + ' → ' + previewValue(path, newV));
        }
      }
      if (lines.length) out.push({ section, lines });
    }
    return out;
  }

  let pendingImport = null; // { settings, customSounds, hasKeywords, meta, failed, cleaned, migrated } — set when a file is picked, cleared on Apply/Cancel
  let importSnapshot = null; // settings before the last applied import, for Undo

  function showImportPreview(resetKwMode) {
    const box = document.getElementById('importPreview');
    const p = pendingImport;
    if (!p) { box.hidden = true; return; }
    const when = p.meta && p.meta.exportedAt ? new Date(p.meta.exportedAt) : null;
    const whenText = when && !isNaN(when) ? when.toLocaleString() : 'unknown date';
    const verText = p.meta && p.meta.version ? 'Kick Companion ' + p.meta.version : 'Legacy backup (no version stamp, from 1.2.2 or earlier)';
    document.getElementById('importMeta').textContent = 'Backup from ' + verText + ', exported ' + whenText + '.';
    document.getElementById('kwMode').hidden = !p.hasKeywords;
    if (resetKwMode !== false) document.querySelector('input[name=kwmode][value=merge]').checked = true;
    const kwMode = document.querySelector('input[name=kwmode]:checked').value;
    const details = backupChangeDetails(p.settings, p.hasKeywords, kwMode);
    const changesEl = document.getElementById('importChanges');
    changesEl.textContent = '';
    if (!details.length) {
      const li = document.createElement('li');
      li.textContent = 'No settings would change — this backup matches what you have now.';
      changesEl.appendChild(li);
    } else {
      details.forEach(({ section, lines }) => {
        const li = document.createElement('li');
        li.textContent = (KVX_SECTION_NAMES[section] || section) + ': ' + lines.length + ' setting' + (lines.length === 1 ? '' : 's') + ' will change';
        const ul = document.createElement('ul');
        lines.forEach((line) => {
          const item = document.createElement('li');
          item.textContent = line;
          ul.appendChild(item);
        });
        li.appendChild(ul);
        changesEl.appendChild(li);
      });
    }
    const notes = [];
    if (p.migrated.length) notes.push('Migrated from older names: ' + p.migrated.join(', ') + '.');
    if (p.failed.length) notes.push('These values were not valid and will use defaults instead: ' + p.failed.join(', ') + '.');
    if (p.cleaned.length) notes.push('Some entries were dropped from these lists because they were not valid: ' + p.cleaned.join(', ') + '.');
    notes.push('Your Gemini key is not in this file and stays unchanged.');
    if (p.customSounds.length) notes.push(p.customSounds.length + ' uploaded sound(s) will be added or updated.');
    document.getElementById('importNotes').textContent = notes.join(' ');
    box.hidden = false;
  }

  const storedSounds = async () => kvxCleanSounds((await api.storage.local.get('kvxCustomSounds')).kvxCustomSounds);
  let soundSnapshot = null;

  document.getElementById('export').addEventListener('click', async () => {
    // Read the latest persisted settings at export time. The Mentions panel
    // can update keywords while this Options page is open; exporting its
    // older in-memory copy would otherwise omit recently added keywords.
    try {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; await save(); }
      const latest = await api.storage.local.get('settings');
      S = kvxMerge(KVX_DEFAULTS, latest.settings);
    } catch (e) { /* retain the current in-memory settings */ }
    const safe = JSON.parse(JSON.stringify(S));
    safe.summary.geminiKey = ''; // secret: not written to backup files, ever — no opt-in, no toggle
    const version = api.runtime.getManifest().version;
    const stamped = {
      meta: { format: KVX_BACKUP_FORMAT, version, exportedAt: new Date().toISOString() },
      settings: safe,
      customSounds: await storedSounds(),
    };
    const blob = new Blob([JSON.stringify(stamped, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    a.download = 'kick-companion-settings-' + version + '-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  const file = document.getElementById('file');
  document.getElementById('import').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    pendingImport = null;
    showImportPreview();
    const f = file.files[0];
    if (!f) { file.value = ''; return; }
    let text = '';
    try { text = await f.text(); } catch (e) { flash('Import failed: could not read this file.', 6000); file.value = ''; return; }
    const parsed = parseBackupFile(text);
    if (!parsed.ok) { flash(parsed.error, 6000); file.value = ''; return; }
    const migrated = migrateBackupSettings(parsed.settings);
    const validated = validateBackupSettings(parsed.settings);
    // The key never travels in a backup: the current in-browser key always
    // stays, even if the file was hand-edited to contain one.
    validated.settings.summary.geminiKey = S.summary.geminiKey;
    pendingImport = {
      settings: validated.settings,
      customSounds: parsed.customSounds,
      hasKeywords: !!(parsed.settings.highlights && Array.isArray(parsed.settings.highlights.keywords)),
      meta: parsed.meta,
      failed: validated.failed.filter((k) => k !== 'summary.geminiKey'),
      cleaned: validated.cleaned,
      migrated,
    };
    showImportPreview();
    file.value = '';
  });

  document.getElementById('importApply').addEventListener('click', async () => {
    if (!pendingImport) return;
    importSnapshot = JSON.parse(JSON.stringify(S));
    const p = pendingImport;
    pendingImport = null;
    // A backup without keywords never wipes yours; merging ignores letter case.
    const mode = document.querySelector('input[name=kwmode]:checked').value;
    const words = !p.hasKeywords ? S.highlights.keywords
      : mode === 'replace' ? p.settings.highlights.keywords
      : S.highlights.keywords.concat(p.settings.highlights.keywords);
    const seen = new Set();
    p.settings.highlights.keywords = words.filter((w) => !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
    soundSnapshot = await storedSounds();
    const byId = new Map(soundSnapshot.map((c) => [c.id, c]));
    p.customSounds.forEach((c) => {
      for (const [id, old] of byId) if (old.data === c.data) byId.delete(id);
      byId.set(c.id, c);
    });
    await api.storage.local.set({ kvxCustomSounds: Array.from(byId.values()) });
    S = p.settings;
    showImportPreview();
    document.getElementById('importUndo').hidden = false;
    render();
    await save();
    flash('Import applied');
  });

  document.getElementById('importCancel').addEventListener('click', () => {
    pendingImport = null;
    showImportPreview();
  });

  // The keyword line in the preview depends on merge vs replace, so
  // re-render it (without resetting the choice) when the radio changes.
  document.querySelectorAll('input[name=kwmode]').forEach((r) => r.addEventListener('change', () => showImportPreview(false)));

  document.getElementById('importUndo').addEventListener('click', async () => {
    if (!importSnapshot) return;
    S = importSnapshot;
    if (soundSnapshot) await api.storage.local.set({ kvxCustomSounds: soundSnapshot });
    importSnapshot = null;
    document.getElementById('importUndo').hidden = true;
    render();
    await save();
    flash('Import undone');
  });

  /* ---------- reset: confirmation + undo (1.2.7) ---------- */
  // Resetting used to happen on one click with no way back. Both resets now
  // ask first and keep a snapshot for Undo, like import does. The Gemini
  // key is never reset: re-creating one is painful, and reset is about
  // settings, not secrets.
  let resetSnapshot = null; // settings before the last reset, for Undo

  document.getElementById('resetUndo').addEventListener('click', async () => {
    if (!resetSnapshot) return;
    S = resetSnapshot;
    resetSnapshot = null;
    document.getElementById('resetUndo').hidden = true;
    render();
    await save();
    flash('Reset undone');
  });

  document.getElementById('reset').addEventListener('click', async () => {
    if (!confirm('Reset all settings to their defaults?\n\nThis removes your keywords, Twitch channel mappings, muted lists and every other setting. Your Gemini key is kept, and you can undo this afterwards.')) return;
    resetSnapshot = JSON.parse(JSON.stringify(S));
    const key = S.summary.geminiKey;
    S = kvxMerge(KVX_DEFAULTS, {});
    S.summary.geminiKey = key;
    document.getElementById('resetUndo').hidden = false;
    render();
    await save();
    flash('All settings reset to defaults');
  });

  /* ---------- log ---------- */

  function fmtEntry(e) {
    const t = new Date(e.t).toISOString().replace('T', ' ').slice(0, 19);
    let s = '[' + t + '] ' + e.level.toUpperCase() + ' (' + (e.page || '-') + ') ' + e.msg +
      (e.count > 1 ? '  x' + e.count : '');
    if (e.data && Object.keys(e.data).length) {
      const body = Object.entries(e.data).map(([k, v]) => {
        if (typeof v === 'string' && v.includes('\n')) {
          return '  ' + k + ':\n' + v.split('\n').map((l) => '    ' + l).join('\n');
        }
        if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
          return '  ' + k + ':\n' + v.map((l) => '    ' + l).join('\n');
        }
        if (v && typeof v === 'object') {
          const compact = JSON.stringify(v);
          if (compact.length < 110) return '  ' + k + ': ' + compact;
          return '  ' + k + ':\n' + JSON.stringify(v, null, 2).split('\n').map((l) => '    ' + l).join('\n');
        }
        return '  ' + k + ': ' + v;
      });
      s += '\n' + body.join('\n');
    }
    return s;
  }

  async function buildReport() {
    const { kvxLog = [] } = await api.storage.local.get(['kvxLog']);
    try { S = kvxMerge(KVX_DEFAULTS, (await api.storage.local.get('settings')).settings); } catch (e) { /* keep the copy in memory */ }
    const selfs = kvxLog.filter((e) => e.level === 'selfcheck');
    const latest = selfs[selfs.length - 1];
    const byLevel = {};
    kvxLog.forEach((e) => { byLevel[e.level] = (byLevel[e.level] || 0) + 1; });
    const lines = [
      'Kick Companion report',
      'Version: ' + api.runtime.getManifest().version,
      'Date: ' + new Date().toISOString(),
      'Browser: ' + navigator.userAgent,
      'Log entries: ' + JSON.stringify(byLevel),
      '',
      '=== HEALTH SUMMARY (from the latest self-check' + (latest ? ' at ' + new Date(latest.t).toISOString().replace('T', ' ').slice(0, 19) + ', page: ' + latest.page : '') + ') ===',
      ...(latest && latest.data && latest.data.health && latest.data.health.length
        ? latest.data.health
        : ['No self-check yet. Open a Kick channel for about 3 minutes, or press "Run self-check" in the K panel.']),
      '',
      'Settings:',
      JSON.stringify(S, (k, v) => (k === 'geminiKey' && v ? '(set, hidden)' : v), 2),
      '',
      '--- Log (oldest first, ' + kvxLog.length + ' entries) ---'
    ];
    return lines.concat(kvxLog.map(fmtEntry)).join('\n');
  }

  async function renderLog() {
    const { kvxLog = [] } = await api.storage.local.get('kvxLog');
    document.getElementById('logView').textContent = kvxLog.length
      ? kvxLog.slice().reverse().map(fmtEntry).join('\n\n')
      : (S.diagnostics && S.diagnostics.advanced ? 'No log entries yet. Open a Kick channel for about 20 seconds and check again.' : 'Advanced diagnostics are off, so nothing is logged. Turn them on above to collect a report.');
  }

  document.getElementById('logCopy').addEventListener('click', async () => {
    if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics first'); return; }
    try {
      await navigator.clipboard.writeText(await buildReport());
      flash('Report copied');
    } catch (e) {
      flash('Copy failed: use Download report instead');
    }
  });

  document.getElementById('logDownload').addEventListener('click', async () => {
    if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics first'); return; }
    const blob = new Blob([await buildReport()], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'kick-companion-report.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  document.getElementById('structCapture').addEventListener('click', async () => {
    if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics first'); return; }
    try {
      const urls = ['*://kick.com/*', '*://*.kick.com/*'];
      let tabs = await api.tabs.query({ url: urls, active: true });
      if (!tabs.length) tabs = await api.tabs.query({ url: urls });
      if (!tabs.length) {
        flash('Open a Kick page in a tab first');
        return;
      }
      await api.tabs.sendMessage(tabs[0].id, { type: 'captureStructure' });
      flash('Captured from the Kick tab');
    } catch (e) {
      flash('Could not reach the Kick tab. Reload it and try again');
    }
  });

  document.getElementById('showWelcome').addEventListener('click', (e) => {
    e.preventDefault();
    api.tabs.create({ url: api.runtime.getURL('welcome.html') }).catch(() => window.open(api.runtime.getURL('welcome.html'), '_blank'));
  });

  document.getElementById('logClear').addEventListener('click', async () => {
    if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics first'); return; }
    await api.storage.local.set({ kvxLog: [] });
    flash('Log cleared');
  });

  document.getElementById('noteAdd').addEventListener('click', async () => {
    if (!S.diagnostics || !S.diagnostics.advanced) { flash('Turn on Advanced diagnostics first'); return; }
    const box = document.getElementById('noteText');
    const text = box.value.trim();
    if (!text) return;
    await api.runtime.sendMessage({
      type: 'log',
      entry: { t: Date.now(), level: 'note', msg: text, page: 'options' }
    });
    box.value = '';
    flash('Note added');
  });

  /* ---------- tabs, search, per-section reset (1.2.0 redesign) ---------- */

  let currentTab = 'quick';
  function switchTab(name) {
    currentTab = name;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.dataset.panel === name);
    });
  }
  document.querySelectorAll('.tab-btn').forEach((b) => b.addEventListener('click', () => {
    clearSearch();
    switchTab(b.dataset.tab);
  }));

  const searchInput = document.getElementById('optSearch');
  const searchCount = document.getElementById('searchCount');
  function applySearch(q) {
    q = String(q || '').trim().toLowerCase();
    if (!q) {
      document.body.classList.remove('searching');
      document.querySelectorAll('.setting').forEach((s) => s.classList.remove('search-hidden'));
      document.querySelectorAll('details.lists').forEach((d) => { d.open = false; });
      if (searchCount) searchCount.textContent = '';
      switchTab(currentTab);
      return;
    }
    document.body.classList.add('searching');
    let n = 0;
    document.querySelectorAll('.setting').forEach((s) => {
      // Quick-tab copies are duplicates of settings that live in their own
      // tab; search shows the real home only, so results are not doubled.
      const hay = (s.dataset.search || s.textContent || '').toLowerCase();
      const match = !s.classList.contains('quick-copy') && hay.includes(q);
      s.classList.toggle('search-hidden', !match);
      if (match) n++;
    });
    document.querySelectorAll('details.lists').forEach((d) => { d.open = true; });
    if (searchCount) searchCount.textContent = n
      ? n + ' setting' + (n === 1 ? '' : 's') + ' found'
      : 'No settings match "' + q + '"';
  }
  function clearSearch() {
    if (searchInput && searchInput.value) { searchInput.value = ''; applySearch(''); }
  }
  if (searchInput) searchInput.addEventListener('input', () => applySearch(searchInput.value));

  document.querySelectorAll('[data-reset-keys]').forEach((btn) => btn.addEventListener('click', async () => {
    // A section reset never touches the Gemini key, even if a future edit
    // puts it back in a data-reset-keys list.
    const keys = btn.dataset.resetKeys.split(',').map((s) => s.trim()).filter((k) => k && k !== 'summary.geminiKey');
    const panel = btn.closest('.tab-panel');
    const title = panel && panel.querySelector('h2') ? panel.querySelector('h2').textContent : 'this section';
    const hasLists = keys.some((k) => Array.isArray(getPath(KVX_DEFAULTS, k)));
    let msg = 'Reset the "' + title + '" settings to their defaults?';
    if (hasLists) msg += '\n\nThis includes the lists in this section, such as muted words, keywords or selectors.';
    if (panel && panel.dataset.panel === 'ai') msg += '\n\nYour Gemini key is kept.';
    msg += '\n\nYou can undo this afterwards.';
    if (!confirm(msg)) return;
    resetSnapshot = JSON.parse(JSON.stringify(S));
    keys.forEach((k) => {
      const def = getPath(KVX_DEFAULTS, k);
      setPath(S, k, def === undefined ? undefined : JSON.parse(JSON.stringify(def)));
    });
    document.getElementById('resetUndo').hidden = false;
    render();
    await save();
    flash('Section reset to defaults');
  }));

  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.kvxLog) renderLog();
    // Another tab (the in-page K panel, hotkeys) changed a setting: follow it so this page never shows or saves stale values.
    if (area === 'local' && changes.settings) {
      const next = kvxMerge(KVX_DEFAULTS, changes.settings.newValue);
      if (JSON.stringify(next) !== JSON.stringify(S)) { S = next; try { render(); } catch (e) { /* page not ready */ } }
    }
  });

  (async () => {
    try {
      const stored = await api.storage.local.get('settings');
      S = kvxMerge(KVX_DEFAULTS, stored.settings);
    } catch (e) { /* defaults */ }
    render();
    renderLog();
    switchTab('quick');
  })();
})();
