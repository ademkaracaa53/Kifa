// Log-mel ses özellikleri (Web Worker'lar importScripts ile alır): nemoFbank() ve konuşmacı modeli için kaldiFbank()
'use strict';
const SR = 16000, NFFT = 512, WIN = 400, HOP = 160;
function melBank(n, lo, hi, toMel, toHz, slaney) {
  const a = toMel(lo), b = toMel(hi), mel = Array.from({ length: n + 2 }, (_, i) => a + ((b - a) * i) / (n + 1)), hz = mel.map(toHz);
  return Array.from({ length: n }, (_, m) => {
    // NeMo (librosa): üçgenler Hz ekseninde, alan normalizasyonlu; Kaldi: mel ekseninde
    const [l, c, r] = (slaney ? hz : mel).slice(m, m + 3), g = slaney ? 2 / (r - l) : 1, w = [];
    let from = -1;
    for (let k = 0; k <= NFFT / 2; k++) {
      const f = (k * SR) / NFFT, x = slaney ? f : toMel(f), v = Math.min((x - l) / (c - l), (r - x) / (r - c));
      if (v > 0) { if (from < 0) from = k; w.push(v * g); }
    }
    return { from: Math.max(0, from), w };
  });
}
const cosT = Float64Array.from({ length: NFFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / NFFT));
const sinT = Float64Array.from({ length: NFFT / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / NFFT));
const bitRev = Uint16Array.from({ length: NFFT }, (_, i) => { let r = 0; for (let b = 1; b < NFFT; b <<= 1) { r = (r << 1) | (i & 1); i >>= 1; } return r; });
const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
function fft() {
  for (let i = 0; i < NFFT; i++) { const j = bitRev[i]; if (j > i) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
  im.fill(0);
  for (let n = 2; n <= NFFT; n <<= 1) {
    const h = n >> 1, step = NFFT / n;
    for (let i = 0; i < NFFT; i += n) for (let k = 0; k < h; k++) {
      const a = i + k, b = a + h, c = cosT[k * step], s = sinT[k * step];
      const xr = re[b] * c - im[b] * s, xi = re[b] * s + im[b] * c;
      re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
    }
  }
}
class Fbank {
  constructor(o) { this.o = o; this.x = new Float32Array(0); this.base = 0; this.n = 0; this.len = 0; }
  // Yeni ses ekle; hazır olan çerçeveleri ([128] dizileri) döndür
  push(s) {
    const x = new Float32Array(this.x.length + s.length); x.set(this.x); x.set(s, this.x.length);
    this.x = x; this.len += s.length;
    const out = [];
    for (;;) {
      const at = this.n * HOP + (HOP - WIN) / 2;   // çerçeve ortası (n + ½)·hop
      if (at + WIN > this.len) break;
      out.push(this._frame(at)); this.n++;
    }
    const drop = Math.max(0, this.n * HOP + (HOP - WIN) / 2 - this.base);
    if (drop) { this.x = this.x.slice(drop); this.base += drop; }
    return out;
  }
  _frame(at) {
    const { bank, win, dc, scale, eps, floor } = this.o;
    re.fill(0);
    let mean = 0;
    for (let i = 0; i < WIN; i++) { const k = at + i; re[i] = this.x[(k < 0 ? -k - 1 : k) - this.base] * scale; mean += re[i] / WIN; }
    if (dc) for (let i = 0; i < WIN; i++) re[i] -= mean;
    for (let i = WIN - 1; i > 0; i--) re[i] = (re[i] - 0.97 * re[i - 1]) * win[i];
    re[0] = 0;   // iki pencerenin de ilk değeri 0
    fft();
    const f = new Float32Array(bank.length);
    for (let b = 0; b < bank.length; b++) {
      const { from, w } = bank[b];
      let e = 0;
      for (let i = 0; i < w.length; i++) { const k = from + i; e += w[i] * (re[k] * re[k] + im[k] * im[k]); }
      f[b] = Math.log(Math.max(e + eps, floor));
    }
    return f;
  }
}
const NEMO = {
  bank: melBank(128, 0, SR / 2, (f) => (f < 1000 ? f * 3 / 200 : 15 + Math.log(f / 1000) * 27 / Math.log(6.4)), (m) => (m < 15 ? m * 200 / 3 : 1000 * Math.exp((m - 15) * Math.log(6.4) / 27)), true),
  win: Float64Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN)),
  dc: false, scale: 1, eps: 5.960464477539063e-8, floor: 0,
};
const KALDI = {
  bank: melBank(80, 20, SR / 2 - 400, (f) => 1127 * Math.log(1 + f / 700), (m) => 700 * (Math.exp(m / 1127) - 1), false),
  win: Float64Array.from({ length: WIN }, (_, i) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)), 0.85)),
  dc: true, scale: 32768, eps: 0, floor: 1.1920928955078125e-7,
};
const nemoFbank = () => new Fbank(NEMO), kaldiFbank = () => new Fbank(KALDI);
