// Transkript — NVIDIA Nemotron 3.5 (akışlı, Türkçe dahil çok dilli) tarayıcıda, bir Web Worker içinde.
// Ses parça parça gelir, metin konuşurken büyür. Android uygulamasındaki (sherpa-onnx) int8 modelin aynısı:
// https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b · sherpa-onnx'in çözücüsü örnek alındı.
//
// Gelen: load {} · audio { samples, lang } · end { id }  → Giden: download · ready · partial { text } · final { id, text, words } · error
'use strict';
importScripts('fbank.js');
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const HOST = 'https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11/resolve/main/';
const FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];
const CACHE = 'nemotron-v1';

const MEL = 128, CHUNK = 65, SHIFT = 56;

// ---------- model ----------
let enc, dec, join, tokens, blank, st = null;
const PROMPT = { en: 0, tr: 18, auto: 101 };   // model dosyasındaki prompt_dictionary
const F = (d, dims) => new ort.Tensor('float32', d || new Float32Array(dims.reduce((a, b) => a * b)), dims);
const I64 = (v) => new ort.Tensor('int64', BigInt64Array.of(BigInt(v)), [1]);
const I32 = (v, dims) => new ort.Tensor('int32', Int32Array.of(v), dims);

function fresh() {
  return { fb: nemoFbank(), frames: [], c: F(null, [1, 24, 56, 1024]), t: F(null, [1, 24, 1024, 8]), l: I64(0), h1: F(null, [2, 1, 640]), h2: F(null, [2, 1, 640]), d: null, ids: [], at: [], n: 0 };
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
        s.ids.push(y); s.at.push((s.n + t) * 0.08);
        await predict(s, y);
      }
    }
    s.n += T;
  }
}
// Sözcükler ve başlangıç zamanları (sn): metni konuşmacı değişiminden bölmek için
function wordsOf(s) {
  const out = [];
  s.ids.forEach((id, i) => {
    const t = tokens[id];
    if (/^<[^>]+>$/.test(t)) return;
    if (t.startsWith('▁') || !out.length) out.push({ t: t.replace(/▁/g, ' ').trim(), at: s.at[i] });
    else out[out.length - 1].t += t.replace(/▁/g, ' ');
  });
  return out;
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
    if (f.endsWith('.onnx') && got[f] < sizes[f]) throw new Error('Model eksik indi, yeniden deneyin');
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
    self.postMessage({ type: 'final', id: m.id, text: s ? textOf(s.ids) : '', words: s ? wordsOf(s) : [] });
  }
}
