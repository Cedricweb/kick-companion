/* Keeps Kick's keyboard shortcuts (C = clip, M = mute, ...) from firing while you type in one of the
   extension's own text boxes. They live in shadow roots, so the page does not see them as text fields.
   Loaded at document_start so these listeners run before any of the page's. */
(() => {
  'use strict';
  const PASS = new Set(['Enter', 'Escape', 'Tab']); // the boxes and the panel use these themselves
  const TEXT_TYPES = new Set(['text', 'search', 'number', 'url', 'email', 'password']);
  function guard(e) {
    if (PASS.has(e.key)) return;
    const path = e.composedPath();
    const t = path[0];
    const typing = t && (t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && TEXT_TYPES.has(t.type)));
    // Only the extension's boxes (inside an element whose id starts with kvx); typing still works.
    if (typing && path.some((n) => typeof n.id === 'string' && n.id.startsWith('kvx'))) e.stopImmediatePropagation();
  }
  ['keydown', 'keyup', 'keypress'].forEach((type) => window.addEventListener(type, guard, true));
})();
