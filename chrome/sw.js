/* Chrome MV3 service worker entry. Classic scripts share one global scope here, like the old background page. */
if (typeof browser === 'undefined') { self.browser = chrome; }
importScripts('defaults.js', 'sounds.js', 'sound-bg.js', 'background.js');
