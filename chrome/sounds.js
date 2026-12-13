/* Built-in mention sounds, synthesized in code (no audio files shipped). Shared by background, content and options. */
// Each note: [start s, length s, from Hz, to Hz, wave, gain]
const KVX_SOUNDS = [
  { id: 'spark', name: 'Digital Spark', notes: [[0, .09, 1047, 1047, 'tri', .7], [.06, .09, 1568, 1568, 'tri', .7], [.12, .25, 2093, 2093, 'tri', .8]] },
  { id: 'chime', name: 'Glass Chime', notes: [[0, .8, 1319, 1319, 'sine', .5], [0, .5, 3320, 3320, 'sine', .12], [.14, .8, 1976, 1976, 'sine', .4]] },
  { id: 'pop', name: 'Soft Pop', notes: [[0, .14, 280, 760, 'sine', .9]] },
  { id: 'coin', name: 'Arcade Coin', notes: [[0, .08, 988, 988, 'square', .3], [.08, .35, 1319, 1319, 'square', .3]] },
  { id: 'knock', name: 'Wood Knock', notes: [[0, .09, 420, 240, 'sine', .9], [0, .03, 1150, 900, 'sine', .3], [.15, .1, 360, 200, 'sine', .9], [.15, .03, 980, 800, 'sine', .3]] },
  { id: 'sonar', name: 'Sonar Ping', notes: [[0, .5, 880, 860, 'sine', .8], [.28, .4, 880, 860, 'sine', .28], [.56, .3, 880, 860, 'sine', .1]] }
];
const KVX_SOUND_MAX_BYTES = 1024 * 1024;

function kvxSoundWav(id) {
  const s = KVX_SOUNDS.find((x) => x.id === id) || KVX_SOUNDS[0];
  const rate = 22050;
  const len = Math.ceil(Math.max(...s.notes.map((n) => n[0] + n[1])) * rate);
  const mix = new Float32Array(len);
  for (const [at, dur, f0, f1, wave, gain] of s.notes) {
    const start = Math.floor(at * rate), count = Math.floor(dur * rate);
    let ph = 0;
    for (let i = 0; i < count && start + i < len; i++) {
      const p = i / count;
      ph += (f0 + (f1 - f0) * p) / rate;
      const sin = Math.sin(2 * Math.PI * ph);
      const v = wave === 'square' ? Math.sign(sin) : wave === 'tri' ? (2 / Math.PI) * Math.asin(sin) : sin;
      const env = Math.min(1, i / (rate * .004)) * Math.exp(-4.5 * p) * Math.min(1, (count - i) / (rate * .01));
      mix[start + i] += v * env * gain;
    }
  }
  const out = new Uint8Array(44 + len * 2), d = new DataView(out.buffer);
  const tag = (o, t) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i); };
  tag(0, 'RIFF'); d.setUint32(4, 36 + len * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
  tag(36, 'data'); d.setUint32(40, len * 2, true);
  for (let i = 0; i < len; i++) d.setInt16(44 + i * 2, Math.max(-1, Math.min(1, mix[i] * .8)) * 32767, true);
  return out;
}

// Keeps only well-formed custom sounds (storage or a backup file).
function kvxCleanSounds(list) {
  return (Array.isArray(list) ? list : []).filter((c) => c && /^c_[a-z0-9]+$/.test(c.id) && typeof c.name === 'string' &&
    typeof c.data === 'string' && /^data:(audio\/|video\/|application\/ogg)/.test(c.data) && c.data.length <= KVX_SOUND_MAX_BYTES * 1.4)
    .map((c) => ({ id: c.id, name: c.name.slice(0, 60), data: c.data }));
}
