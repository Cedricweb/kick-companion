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

        document.getElementById('openSettings').addEventListener('click', function () {
          try {
            if (window.chrome && chrome.runtime && chrome.runtime.openOptionsPage) { chrome.runtime.openOptionsPage(); return; }
            if (window.browser && browser.runtime && browser.runtime.openOptionsPage) { browser.runtime.openOptionsPage(); return; }
          } catch (e) { /* fall through to the note */ }
          showToast('In the extension, this button opens the Settings page.');
        });
      })();
