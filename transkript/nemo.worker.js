// Transkript — NVIDIA Nemotron 3.5 (akışlı, Türkçe dahil çok dilli) tarayıcıda, bir Web Worker içinde.
// Ses parça parça gelir, metin konuşurken büyür. Android uygulamasındaki (sherpa-onnx) int8 modelin aynısı:
// https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b · sherpa-onnx'in çözücüsü örnek alındı.
//
// Gelen: load {} · audio { samples, lang } · end { id }  → Giden: download · ready · partial { text } · final { id, text } · error
'use strict';
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const HOST = 'https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11/resolve/main/';
const FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];
const CACHE = 'nemotron-v1';

// ---------- ses özellikleri (NeMo log-mel, 128 bant) ----------
const SR = 16000, NFFT = 512, WIN = 400, HOP = 160, MEL = 128, CHUNK = 65, SHIFT = 56;
const hann = Float64Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN));
const melBank = (() => {   // librosa/slaney ölçeği, alan normalizasyonlu üçgenler
  const hz2mel = (f) => (f < 1000 ? f * 3 / 200 : 15 + Math.log(f / 1000) * 27 / Math.log(6.4));
  const mel2hz = (m) => (m < 15 ? m * 200 / 3 : 1000 * Math.exp((m - 15) * Math.log(6.4) / 27));
  const top = hz2mel(SR / 2), pts = Array.from({ length: MEL + 2 }, (_, i) => mel2hz((top * i) / (MEL + 1)));
  return Array.from({ length: MEL }, (_, b) => {
    const [l, c, r] = pts.slice(b, b + 3), w = [];
    let from = -1;
    for (let k = 0; k <= NFFT / 2; k++) {
      const f = (k * SR) / NFFT, v = Math.min((f - l) / (c - l), (r - f) / (r - c));
      if (v > 0) { if (from < 0) from = k; w.push((v * 2) / (r - l)); }
    }
    return { from: Math.max(0, from), w };
  });
})();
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
  constructor() { this.x = new Float32Array(0); this.base = 0; this.n = 0; this.len = 0; }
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
    re.fill(0);
    for (let i = 0; i < WIN; i++) { const k = at + i; re[i] = this.x[(k < 0 ? -k - 1 : k) - this.base]; }
    for (let i = WIN - 1; i > 0; i--) re[i] = (re[i] - 0.97 * re[i - 1]) * hann[i];
    re[0] = 0;   // pencerenin ilk değeri 0
    fft();
    const f = new Float32Array(MEL);
    for (let b = 0; b < MEL; b++) {
      const { from, w } = melBank[b];
      let e = 0;
      for (let i = 0; i < w.length; i++) { const k = from + i; e += w[i] * (re[k] * re[k] + im[k] * im[k]); }
      f[b] = Math.log(e + 5.960464477539063e-8);
    }
    return f;
  }
}

// ---------- model ----------
let enc, dec, join, tokens, blank, st = null;
const PROMPT = { en: 0, tr: 18, auto: 101 };   // model dosyasındaki prompt_dictionary
const F = (d, dims) => new ort.Tensor('float32', d || new Float32Array(dims.reduce((a, b) => a * b)), dims);
const I64 = (v) => new ort.Tensor('int64', BigInt64Array.of(BigInt(v)), [1]);
const I32 = (v, dims) => new ort.Tensor('int32', Int32Array.of(v), dims);

function fresh() {
  return { fb: new Fbank(), frames: [], c: F(null, [1, 24, 56, 1024]), t: F(null, [1, 24, 1024, 8]), l: I64(0), h1: F(null, [2, 1, 640]), h2: F(null, [2, 1, 640]), d: null, ids: [], fed: 0 };
}
async function predict(s, y) {
  const o = await dec.run({ targets: I32(y, [1, 1]), target_length: I32(1, [1]), 'states.1': s.h1, 'onnx::Slice_3': s.h2 });
  s.d = o.outputs; s.h1 = o.states; s.h2 = o['162'];
}
async function decodeChunks(s, lang) {
  while (s.frames.length >= CHUNK) {
    const x = new Float32Array(MEL * CHUNK);
    for (let t = 0; t < CHUNK; t++) for (let b = 0; b < MEL; b++) x[b * CHUNK + t] = s.frames[t][b];
    s.frames.splice(0, SHIFT);
    const o = await enc.run({ audio_signal: F(x, [1, MEL, CHUNK]), length: I64(CHUNK), cache_last_channel: s.c, cache_last_time: s.t, cache_last_channel_len: s.l, prompt_index: I64(PROMPT[lang] ?? PROMPT.auto) });
    s.c = o.cache_last_channel_next; s.t = o.cache_last_time_next; s.l = o.cache_last_channel_next_len;
    const E = o.outputs.data, D = o.outputs.dims[1], T = o.outputs.dims[2];
    if (!s.d) await predict(s, blank);
    for (let t = 0; t < T; t++) {
      const e = new Float32Array(D); for (let k = 0; k < D; k++) e[k] = E[k * T + t];
      for (let q = 0; q < 10; q++) {
        const p = (await join.run({ encoder_outputs: F(e, [1, D, 1]), decoder_outputs: s.d })).outputs.data;
        let y = 0; for (let k = 1; k <= blank; k++) if (p[k] > p[y]) y = k;
        if (y === blank) break;
        s.ids.push(y);
        await predict(s, y);
      }
    }
  }
}
// "▁" boşluk demektir; <tr-TR> gibi dil etiketleri atılır
const textOf = (ids) => ids.map((i) => tokens[i]).filter((t) => !/^<[^>]+>$/.test(t)).join('').replace(/▁/g, ' ').replace(/\s+/g, ' ').trim();

// ---------- indirme (tarayıcı önbelleğinde kalır) ----------
async function fetchAll() {
  const cache = await caches.open(CACHE).catch(() => null);   // gizli pencerede olmayabilir
  const got = {}, sizes = {};
  let last = 0;
  const report = () => {
    const now = Date.now(); if (now - last < 250) return; last = now;
    self.postMessage({ type: 'download', loaded: Object.values(got).reduce((a, b) => a + b, 0), total: Object.values(sizes).reduce((a, b) => a + b, 0) });
  };
  return Promise.all(FILES.map(async (f) => {
    const url = HOST + f, hit = cache && await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Model indirilemedi (${r.status})`);
    sizes[f] = +r.headers.get('content-length') || 0; got[f] = 0;
    const parts = [], rd = r.body.getReader();
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got[f] += value.length; report(); }
    if (sizes[f] && !r.headers.get('content-encoding') && got[f] !== sizes[f]) throw new Error('Model eksik indi, yeniden deneyin');
    const blob = new Blob(parts);
    if (cache) await cache.put(url, new Response(blob, { headers: { 'content-length': String(got[f]) } })).catch(() => {});   // yer yoksa yine de çalış
    return new Uint8Array(await blob.arrayBuffer());
  }));
}
async function load() {
  importScripts(ORT + 'ort.wasm.min.js');
  const threads = self.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1;
  ort.env.wasm.wasmPaths = ORT; ort.env.wasm.numThreads = threads;
  const [e, d, j, t] = await fetchAll();
  self.postMessage({ type: 'status', text: 'NVIDIA modeli belleğe yükleniyor…' });
  tokens = new TextDecoder().decode(t).trimEnd().split('\n').map((l) => l.slice(0, l.lastIndexOf(' ')));
  blank = tokens.indexOf('<blk>');
  const opt = { executionProviders: ['wasm'] };
  [dec, join, enc] = [await ort.InferenceSession.create(d, opt), await ort.InferenceSession.create(j, opt), await ort.InferenceSession.create(e, opt)];
  self.postMessage({ type: 'ready', device: 'wasm', threads });
}

// Mesajlar sırayla işlenir
let chain = Promise.resolve();
self.onmessage = ({ data: m }) => { chain = chain.then(() => handle(m)).catch((e) => self.postMessage({ type: 'error', message: String((e && e.message) || e) })); };
async function handle(m) {
  if (m.type === 'load') return load();
  if (m.type === 'audio') {
    st ||= fresh();
    st.fed += m.samples.length;
    st.frames.push(...st.fb.push(m.samples));
    const n = st.ids.length;
    await decodeChunks(st, m.lang);
    if (st.ids.length !== n) self.postMessage({ type: 'partial', text: textOf(st.ids) });
    self.postMessage({ type: 'fed', n: m.samples.length });
  } else if (m.type === 'end') {
    const s = st; st = null;
    if (s) {   // son sözcükler için kısa sessizlik ekleyip çöz
      s.frames.push(...s.fb.push(new Float32Array(SR * 0.7)));
      await decodeChunks(s, m.lang);
    }
    self.postMessage({ type: 'final', id: m.id, text: s ? textOf(s.ids) : '' });
  }
}
