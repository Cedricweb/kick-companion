      (function () {
        var btn = document.getElementById('turnOn');
        var stateLine = document.getElementById('stateLine');
        var stateText = document.getElementById('stateText');
        var ctaNote = document.getElementById('ctaNote');
        var goKick = document.getElementById('goKick');
        var turnOff = document.getElementById('turnOff');
        var toast = document.getElementById('toast');
        var toastTimer = null;
        var isOn = false;

        function showTab(name) {
          ['feat', 'new'].forEach(function (n) {
            document.getElementById('pane-' + n).hidden = n !== name;
            document.getElementById('tab-' + n).setAttribute('aria-selected', String(n === name));
          });
        }
        ['feat', 'new'].forEach(function (n) {
          document.getElementById('tab-' + n).addEventListener('click', function () { showTab(n); });
        });
        showTab(location.hash === '#new' ? 'new' : 'feat');

        function showToast(msg) {
          toast.textContent = msg;
          toast.classList.add('show');
          clearTimeout(toastTimer);
          toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 3400);
        }

        // Read/write the real setting: the extension keeps all settings
        // nested under the 'settings' key (settings.chat.combinedTwitchChat),
        // merged over KVX_DEFAULTS from defaults.js. A top-level
        // 'combinedTwitchChat' key would be a dead write the content script
        // never sees.
        function readSettings() {
          return new Promise(function (resolve) {
            try {
              var api = (window.chrome && chrome.storage && chrome.storage.local)
                ? chrome.storage.local
                : (window.browser && browser.storage && browser.storage.local)
                  ? browser.storage.local : null;
              if (!api) { resolve(typeof KVX_DEFAULTS !== 'undefined' ? kvxMerge(KVX_DEFAULTS, undefined) : { chat: { combinedTwitchChat: false } }); return; }
              var done = function (r) {
                var stored = (r && r.settings) || undefined;
                if (typeof KVX_DEFAULTS !== 'undefined' && typeof kvxMerge === 'function') resolve(kvxMerge(KVX_DEFAULTS, stored));
                else resolve(stored || { chat: { combinedTwitchChat: false } });
              };
              var got = api.get('settings', done);
              if (got && typeof got.then === 'function') got.then(done, function () { done({}); });
            } catch (e) { resolve({ chat: { combinedTwitchChat: false } }); }
          });
        }
        function storageGet(key) {
          return readSettings().then(function (s) {
            return s && s.chat ? s.chat.combinedTwitchChat : undefined;
          });
        }
        function storageSet(obj) {
          return readSettings().then(function (s) {
            s.chat = s.chat || {};
            if (obj && typeof obj.combinedTwitchChat === 'boolean') s.chat.combinedTwitchChat = obj.combinedTwitchChat;
            return new Promise(function (resolve) {
              try {
                var api = (window.chrome && chrome.storage && chrome.storage.local)
                  ? chrome.storage.local
                  : (window.browser && browser.storage && browser.storage.local)
                    ? browser.storage.local : null;
                if (!api) { resolve(false); return; }
                var done = function () { resolve(!(window.chrome && chrome.runtime && chrome.runtime.lastError)); };
                var p = api.set({ settings: s }, done);
                if (p && typeof p.then === 'function') p.then(function () { resolve(true); }, function () { resolve(false); });
              } catch (e) { resolve(false); }
            });
          });
        }
        function setOnUI() {
          isOn = true;
          stateLine.classList.add('on');
          stateText.textContent = 'Combined chat is ON';
          btn.classList.add('done');
          btn.textContent = 'It\u2019s on \u2713';
          btn.setAttribute('aria-disabled', 'true');
          ctaNote.textContent = 'Nice. You stay on this page. When you are ready, tap Go to Kick.';
          goKick.classList.add('show');
          turnOff.classList.add('show');
        }

        function setOffUI() {
          isOn = false;
          stateLine.classList.remove('on');
          stateText.textContent = 'Combined chat is OFF right now';
          btn.classList.remove('done');
          btn.textContent = 'Turn on combined chat';
          btn.removeAttribute('aria-disabled');
          ctaNote.textContent = 'One tap. That is all. It turns on right here \u2014 no settings hunt.';
          goKick.classList.remove('show');
          turnOff.classList.remove('show');
        }

        storageGet('combinedTwitchChat').then(function (val) {
          if (val === true) setOnUI();
        });

        btn.addEventListener('click', function () {
          if (isOn) return;
          btn.textContent = 'Turning it on\u2026';
          storageSet({ combinedTwitchChat: true }).then(function () {
            // Stay on this page — the reader taps Go to Kick when they are ready.
            setOnUI();
            showToast('Combined chat is on. Have fun!');
          });
        });

        turnOff.addEventListener('click', function () {
          if (!isOn) return;
          storageSet({ combinedTwitchChat: false }).then(function () {
            setOffUI();
            showToast('Combined chat is off again.');
          });
        });

        function openSettingsPage() {
          try {
            if (window.chrome && chrome.runtime && chrome.runtime.openOptionsPage) { chrome.runtime.openOptionsPage(); return; }
            if (window.browser && browser.runtime && browser.runtime.openOptionsPage) { browser.runtime.openOptionsPage(); return; }
          } catch (e) { /* fall through to the note */ }
          showToast('In the extension, this button opens the Settings page.');
        }
        document.getElementById('openSettings').addEventListener('click', function () {
          var btn = this;
          if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { openSettingsPage(); return; }
          var colors = ['#53fc18', '#b58cff', '#ffd23f', '#ffffff'];
          for (var i = 0; i < 24; i++) { // confetti burst, then open settings
            var p = document.createElement('i'), angle = i / 24 * Math.PI * 2, far = 50 + Math.random() * 60;
            p.style.background = colors[i % 4];
            p.style.setProperty('--x', Math.cos(angle) * far + 'px');
            p.style.setProperty('--y', Math.sin(angle) * far + 'px');
            btn.appendChild(p);
            setTimeout(p.remove.bind(p), 700);
          }
          setTimeout(openSettingsPage, 500);
        });
      })();

// Looping example chat on the welcome page. Made-up messages; nothing is sent anywhere.
(function () {
  var box = document.getElementById('mx'), feed = document.getElementById('mxF'), combo = document.getElementById('mxC');
  if (!box) return;
  // Each group stays together when shuffled, so combo spam arrives as a burst.
  var groups = [
    [["k", "streamfan", "wait both chats in one?? {s}"]],
    [["t", "nightowl", "bro i closed my second tab {b}"]],
    [["k", "jorrit", "my alt tab key is unemployed now"]],
    [["t", "pixelcat", "kick ppl i can SEE u {f}"]],
    [["k", "maxpower", "hello twitch frens {s}"]],
    [["t", "mossy", "who let the green names in {b}"]],
    [["k", "dex", "ngl this goes kinda hard"]],
    [["t", "vinylcat", "no twitch acc needed?? W"]],
    [["k", "ratking", "one feed to rule them all {s}"]],
    [["t", "soupy", "my 2nd monitor feels useless now {b}"]],
    [["k", "kayo", "i was reading 2 chats like a maniac b4"]],
    [["t", "lumen", "teh emotes actually load omg {f}"]],
    [["k", "bigtoe", "7tv bttv ffz all here sheeesh"]],
    [["t", "crumb", "chat is so fsat rn {b}"]],
    [["k", "noodle", "scroll up and it pauses, goated"]],
    [["t", "gremlin", "i paused chat to read my own joke"]],
    [["k", "vex", "summary says chat is \"very excited\" lol"]],
    [["t", "oatmilk", "the summary caught us spamming {b}"]],
    [["k", "tofu", "screenshot button go brrr"]],
    [["t", "beanz", "stream stalled n fixed itself?? {f}"]],
    [["k", "plum", "hide bots = peace and quiet"]],
    [["t", "sprout", "nightbot has left the chat {b}"]],
    [["k", "yuki", "tap to translate is so usefull"]],
    [["t", "frog", "i can finaly read the french guy"]],
    [["k", "momo", "combo or riot {s}"]],
    [["t", "ziggy", "my emotes look same size in both {f}"]],
    [["k", "hex", "free?? whats the catch"]],
    [["t", "owlet", "no tracking either, based {s}"]],
    [["k", "drift", "installed 5 sec ago, never going bak"]],
    [["t", "newfriend", "first time here, y r there 2 chats {f}", "first"]],
    [["t", "tiny", "hi!! what is this magic", "first"]],
    [["t", "quietguy", "ok i had to type smth for this {s}", "first"]],
    [["t", "lurker99", "3 yrs lurking, this got me out", "first"]],
    [["k", "lucia", "ahora puedo leer los dos chats", "tr", "now I can read both chats"]],
    [["t", "pierre", "mon deuxième onglet est mort", "tr", "my second tab is dead"]],
    [["k", "sanne", "wacht, dit is echt handig", "tr", "wait, this is really handy"]],
    [["t", "jonas", "endlich nur noch ein Chat", "tr", "finally just one chat"]],
    [["k", "bruno", "os emotes ficaram muito bons", "tr", "the emotes look really good"]],
    [["t", "haru", "これ便利すぎる", "tr", "this is way too handy"]],
    [["k", "giulia", "la chat va troppo veloce", "tr", "the chat is going too fast"]],
    [["t", "emotegoblin", "{s} {s} {s}"]],
    [["k", "blip", "{b}"]],
    [["t", "wumbo", "{f} {f}"]],
    [["k", "zed", "{b} {b} {b}"]],
    [["k", "ace", "{s}", "combo"], ["t", "bolt", "{s} {s}", "combo"], ["k", "cleo", "{s}", "combo"], ["t", "dune", "{s} {s}", "combo"]],
    [["k", "echo", "{s}", "combo"], ["t", "fizz", "{s} {s}", "combo"], ["k", "goob", "{s}", "combo"], ["t", "hana", "{s} {s}", "combo"]]
  ];
  var script = [];
  function shuffle() {
    for (var i = groups.length - 1; i > 0; i--) {
      var k = Math.floor(Math.random() * (i + 1)), t = groups[i]; groups[i] = groups[k]; groups[k] = t;
    }
    script = [].concat.apply([], groups);
  }
  shuffle();
  var next = 0, count = 10, hover = false;
  function el(tag, cls, text) { var e = document.createElement(tag); e.className = cls; if (text) e.textContent = text; return e; }
  function push(list, row, max) { list.appendChild(row); while (list.children.length > max) list.firstChild.remove(); }
  // One emote per provider, from their public global sets. Until (or unless) they load, the name shows as text.
  var emotes = { s: { name: 'EZ' }, b: { name: 'monkaS' }, f: { name: 'LilZ' } };
  function load(key, url, read) {
    fetch(url).then(function (r) { return r.json(); }).then(function (data) {
      var list = read(data), want = emotes[key].name;
      var hit = list.filter(function (e) { return e.name === want; })[0] || list[0];
      if (hit) emotes[key] = hit;
    }).catch(function () { /* keep the text name */ });
  }
  load('s', 'https://7tv.io/v3/emote-sets/global', function (d) {
    return d.emotes.filter(function (e) { return !(e.flags & 1); }) // skip overlay emotes
      .map(function (e) { return { name: e.name, url: 'https://cdn.7tv.app/emote/' + e.id + '/2x.webp' }; });
  });
  load('b', 'https://api.betterttv.net/3/cached/emotes/global', function (d) {
    return d.map(function (e) { return { name: e.code, url: 'https://cdn.betterttv.net/emote/' + e.id + '/2x' }; });
  });
  load('f', 'https://api.frankerfacez.com/v1/set/global', function (d) {
    var out = [];
    d.default_sets.forEach(function (id) {
      d.sets[id].emoticons.forEach(function (e) {
        if (!e.modifier && !e.hidden) { var u = e.urls['2'] || e.urls['1']; if (u && u.indexOf('//') === 0) u = 'https:' + u; out.push({ name: e.name, url: u }); }
      });
    });
    return out;
  });
  function emote(key) {
    var e = emotes[key];
    if (!e.url) return document.createTextNode(e.name);
    var im = el('img', 'mx-em'); im.src = e.url; im.alt = e.name; im.title = e.name;
    return im;
  }
  function fill(node, text) {
    text.split(/\{([sbf])\}/).forEach(function (part, i) {
      if (i % 2) node.appendChild(emote(part)); else if (part) node.appendChild(document.createTextNode(part));
    });
  }
  function row(m, full) {
    var tr = full && m[3] === 'tr';
    var r = el(tr ? 'button' : 'div', 'mx-row ' + m[0] + (full && m[3] === 'first' ? ' first' : ''));
    if (full) r.appendChild(box.querySelector('.mx-box.' + m[0] + ' .plat').cloneNode(true));
    r.appendChild(el('b', '', m[1]));
    var text = el('span', '');
    fill(text, m[2]);
    if (full && m[3] === 'first') r.appendChild(el('span', 'mx-tag', 'First time'));
    if (tr) {
      r.type = 'button';
      var tag = el('span', 'mx-tag', 'Translate');
      var translate = function () { text.textContent = m[4]; tag.textContent = 'Translated'; };
      r.addEventListener('click', translate);
      setTimeout(translate, 1500); // shows the feature even if nobody taps
      r.appendChild(tag);
    }
    r.appendChild(text);
    return r;
  }
  function step() {
    var m = script[next];
    next = (next + 1) % script.length;
    if (!next) shuffle(); // a new order every round
    push(document.getElementById(m[0] === 'k' ? 'mxK' : 'mxT'), row(m, false), 3);
    push(feed, row(m, true), 12);
    if (m[3] === 'combo') { count += 7; combo.hidden = false; combo.textContent = ''; combo.appendChild(emote('s')); combo.appendChild(document.createTextNode(' \u00d7' + count)); }
    else { count = 10; combo.hidden = true; }
  }
  box.addEventListener('mouseenter', function () { hover = true; });
  box.addEventListener('mouseleave', function () { hover = false; });
  for (var i = 0; i < 12; i++) step(); // start filled
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    setInterval(function () { if (!hover && !document.hidden && box.offsetParent) step(); }, 600);
  } else { while (next) step(); }
})();
