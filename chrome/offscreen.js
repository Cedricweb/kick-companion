/* Audio player for mention sounds. A Chrome service worker has no Audio, so the worker asks this hidden page to play.
   The worker sends the sound id (built-in, synthesized here by sounds.js) or, for custom sounds, the data: URL. */
(() => {
  'use strict';
  let audio = null, token = 0;

  function stop() {
    if (audio) { audio.pause(); try { URL.revokeObjectURL(audio.src); } catch (_) { /* ignore */ } audio = null; }
  }

  async function play(msg) {
    stop();
    const mine = ++token;
    try {
      const blob = msg.dataUrl ? await (await fetch(msg.dataUrl)).blob() : new Blob([kvxSoundWav(msg.id)], { type: 'audio/wav' });
      if (mine !== token) return { ok: false };
      const a = audio = new Audio(URL.createObjectURL(blob));
      a.volume = Math.max(0, Math.min(100, Number(msg.volume) || 0)) / 100;
      const done = () => {
        if (audio === a) { stop(); try { chrome.runtime.sendMessage({ type: 'kvxSoundEnded' }).catch(() => {}); } catch (_) { /* worker asleep */ } }
      };
      a.onended = done; a.onerror = done;
      await a.play();
      return { ok: true };
    } catch (e) {
      if (mine === token) stop();
      return { ok: false, error: String((e && e.name) || e) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen' || msg.type !== 'play') return undefined;
    play(msg).then(sendResponse);
    return true;
  });
})();
