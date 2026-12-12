// Chrome (Manifest V3) build: gives background.js the Firefox-style `browser` API it was written against.
// Chrome's callback-or-promise APIs already return promises; the two differences are handled here:
// an onMessage listener that returns a Promise must answer through sendResponse, and browserAction is `action`.
(function () {
  // Newer Chrome versions may already define a `browser` alias without browserAction or promise-returning onMessage, so always install ours.
  const wrap = (fn) => (msg, sender, sendResponse) => {
    let r;
    try { r = fn(msg, sender); } catch (_) { return false; }
    if (r && typeof r.then === 'function') {
      r.then((v) => { try { sendResponse(v); } catch (_) { /* sender gone */ } },
             (e) => { try { sendResponse({ ok: false, error: String((e && e.message) || e) }); } catch (_) { /* sender gone */ } });
      return true;
    }
    return false;
  };
  const shim = {
    storage: chrome.storage,
    tabs: chrome.tabs,
    browserAction: chrome.action,
    runtime: {
      onMessage: { addListener: (fn) => chrome.runtime.onMessage.addListener(wrap(fn)) },
      onInstalled: chrome.runtime.onInstalled,
      openOptionsPage: () => chrome.runtime.openOptionsPage(),
      getURL: (p) => chrome.runtime.getURL(p),
      getManifest: () => chrome.runtime.getManifest(),
    },
  };
  try { Object.defineProperty(globalThis, 'browser', { value: shim, configurable: true, writable: true }); }
  catch (_) { try { globalThis.browser = shim; } catch (__) { /* read-only: background.js then sees Chrome's own object */ } }
})();
