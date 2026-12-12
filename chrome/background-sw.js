// Manifest V3 service worker entry (Chrome). Firefox loads defaults.js + background.js as a persistent background page instead.
importScripts('chrome-shim.js', 'defaults.js', 'background.js');
// The Twitch connection lives in this worker. A Kick tab holds a port open and pings it while the combined chat is on,
// which keeps Chrome from stopping the worker; if the worker is restarted anyway, the tab sees the port close and reconnects.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'kvx-keepalive') port.onMessage.addListener(() => {});
});
