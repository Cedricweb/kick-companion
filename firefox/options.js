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

  function flash(msg) {
    const s = document.getElementById('status');
    s.textContent = msg;
    setTimeout(() => { s.textContent = ''; }, 1500);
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

  document.getElementById('export').addEventListener('click', () => {
    const safe = JSON.parse(JSON.stringify(S));
    safe.summary.geminiKey = ''; // secret: not written to backup files
    const blob = new Blob([JSON.stringify(safe, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'kick-companion-settings.json';
    a.click();
    URL.revokeObjectURL(a.href);
  });

  const file = document.getElementById('file');
  document.getElementById('import').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    try {
      const text = await file.files[0].text();
      const keepKey = S.summary.geminiKey;
      S = kvxMerge(KVX_DEFAULTS, JSON.parse(text));
      if (!S.summary.geminiKey) S.summary.geminiKey = keepKey;
      render();
      await save();
    } catch (e) {
      flash('Import failed: not a valid settings file');
    }
    file.value = '';
  });

  document.getElementById('reset').addEventListener('click', async () => {
    S = kvxMerge(KVX_DEFAULTS, {});
    render();
    await save();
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
    URL.revokeObjectURL(a.href);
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
    const keys = btn.dataset.resetKeys.split(',').map((s) => s.trim()).filter(Boolean);
    keys.forEach((k) => {
      const def = getPath(KVX_DEFAULTS, k);
      setPath(S, k, def === undefined ? undefined : JSON.parse(JSON.stringify(def)));
    });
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
