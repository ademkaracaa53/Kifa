// Bölütleyici denetimi: node transkript/test.js
const assert = require('assert');
const { SR, Segmenter, Vad } = require('./engine.js');
const F = Vad.FRAME, sec = (n) => Math.round((n * SR) / F);
// [konuşma mı, saniye] dizisini Silero olasılığı olarak oynat
function play(plan, opts = {}) {
  const utts = [], ev = { frames: 0, drops: 0 };
  const s = new Segmenter((u) => utts.push(u), { frame: F, endSilence: 0.6, maxLen: 14, onFrame: opts.stream && (() => ev.frames++), onDrop: () => ev.drops++, ...opts });
  for (const [on, t] of plan) for (let i = 0; i < sec(t); i++) s.pushProb(new Float32Array(F).fill(0.0005), on ? 0.9 : 0.05);
  s.flush();
  return { utts, ev, dur: utts.map((u) => u.audio.length / SR) };
}
(async () => {
  // kısık ses (enerji eşiğinin çok altında) Silero ile yakalanır
  let r = play([[0, 1], [1, 3], [0, 2], [1, 3], [0, 2]]);
  assert.equal(r.utts.length, 2); assert.ok(r.dur.every((d) => d >= 3 && d < 4.2), r.dur);
  // çok kısa ses atılır, akışlı motora bildirilir
  r = play([[0, 1], [1, 0.1], [0, 2]], { stream: true });
  assert.equal(r.utts.length, 0); assert.equal(r.ev.drops, 1);
  // akışlı: cümledeki her çerçeve motora verilmiş olmalı
  r = play([[0, 1], [1, 4], [0, 2]], { stream: true });
  assert.ok(r.ev.frames * F >= r.utts[0].audio.length);
  // 12 sn'den uzun konuşma ilk kısa duraklamada biter; duraklama yoksa 30 sn'de, ses kaybolmadan
  r = play([[1, 13], [0, 0.35], [1, 5], [0, 2]], { stream: true, maxLen: 30, softLen: 12 });
  assert.equal(r.utts.length, 2);
  r = play([[1, 65], [0, 2]], { stream: true, maxLen: 30, softLen: 12 });
  assert.equal(r.utts.length, 3); assert.ok(r.dur.reduce((a, b) => a + b) > 64.8);
  // akışsız uzun konuşma da ses kaybetmeden bölünür
  r = play([[1, 30], [0, 2]]); assert.ok(r.dur.reduce((a, b) => a + b) > 29.8); assert.ok(r.dur.every((d) => d <= 14.1));
  // Silero yüklenemezse enerjiye düşer; yükleme sırasında gelen ses kaybolmaz
  const u = [], v = new Vad(new Promise((res) => setTimeout(() => res(null), 20)), new Segmenter((x) => u.push(x), { frame: F }));
  v.push(new Float32Array(SR)); v.push(Float32Array.from({ length: SR * 2 }, (_, i) => 0.2 * Math.sin(i / 10))); v.push(new Float32Array(SR * 2));
  await v.flush(); assert.equal(u.length, 1);
  console.log('tamam');
})();
