// Transkript — TinyASR (Telegram, Apache-2.0) ile Türkçe tanıma, tarayıcıda, bir Web Worker içinde. Ses cihazdan çıkmaz.
// tiny/ klasörü: https://github.com/dkaraush/tinyasr (c2e03f2) deposundaki hazır WebAssembly ve Türkçe model.
//
// Mesajlar worker.js ile aynı: load · utt { id, audio, interim } → download · status · ready · result { text, words } · error
'use strict';
const CACHE = 'tiny-v1';
let x, M;
const mem = () => new Uint8Array(x.memory.buffer);   // bellek büyüyünce eski görünüm geçersizleşir
const put = (b) => { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return p; };
const str = (p) => { const m = mem(); return new TextDecoder().decode(m.slice(p, m.indexOf(0, p))); };

async function get(name) {   // indirilen dosya tarayıcı önbelleğinde kalır
  const cache = await caches.open(CACHE).catch(() => null);   // gizli pencerede olmayabilir
  const hit = cache && await cache.match(name);
  if (hit) return hit.arrayBuffer();
  const r = await fetch(name);
  if (!r.ok) throw new Error(`Model indirilemedi (${r.status})`);
  const total = +r.headers.get('content-length') || 0, parts = [], rd = r.body.getReader();
  let loaded = 0, last = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    parts.push(value); loaded += value.length;
    if (total > 1e7 && Date.now() - last > 250) { last = Date.now(); self.postMessage({ type: 'download', loaded, total }); }
  }
  if (loaded < total) throw new Error('Model eksik indi, yeniden deneyin');
  const blob = new Blob(parts);
  if (cache) await cache.put(name, new Response(blob)).catch(() => {});   // yer yoksa yine de çalış
  return blob.arrayBuffer();
}
async function load() {
  let wasm = await get('tiny/tinyasr-relaxed.wasm');   // aynı sonuç, daha hızlı; desteklemeyen tarayıcıda düz sürüm
  if (!WebAssembly.validate(wasm)) wasm = await get('tiny/tinyasr.wasm');
  x = (await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } })).instance.exports;
  const [gz, vad] = [await get('tiny/tr.tzf.gz'), new Uint8Array(await get('silero_vad.onnx'))];
  self.postMessage({ type: 'status', text: 'Türkçe modeli belleğe yükleniyor…' });
  const asr = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const a = put(asr), v = put(vad), err = x.tinyasr_alloc(256);
  M = x.tinyasr_load(a, asr.length, v, vad.length, err, 256);
  if (!M) throw new Error(str(err));
  x.tinyasr_dealloc(a, asr.length); x.tinyasr_dealloc(v, vad.length); x.tinyasr_dealloc(err, 256);
  self.postMessage({ type: 'ready', device: 'wasm', threads: 1 });
}
// Sözcükler ve zamanları. fast: ara metin; daha az işlemciyle, biraz daha az doğru.
function decode(pcm, fast) {
  const lang = put(new TextEncoder().encode('tr\0')), err = x.tinyasr_alloc(256);
  const f = x.tinyasr_file_new(M, lang, fast ? 1 : 0, err, 256), msg = f ? '' : str(err);
  x.tinyasr_dealloc(lang, 3); x.tinyasr_dealloc(err, 256);
  if (!f) throw new Error(msg);
  const p = put(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  x.tinyasr_file_push(f, p, pcm.length); x.tinyasr_dealloc(p, pcm.byteLength);
  x.tinyasr_file_finish(f);
  const out = [];
  // zaman: sözcüğün ortası (+0,1: splitWords'ün geç işaretleme payı)
  for (let r; (r = x.tinyasr_file_next(f));) for (const w of JSON.parse(str(r))) out.push({ t: w.text, at: (w.start + w.end) / 2 + 0.1 });
  x.tinyasr_file_free(f);
  return out;
}
let chain = Promise.resolve();
self.onmessage = ({ data: m }) => {
  chain = chain.then(async () => {
    if (m.type === 'load') return load();
    const words = decode(m.audio, m.interim);
    self.postMessage({ type: 'result', id: m.id, interim: !!m.interim, text: words.map((w) => w.t).join(' '), words });
  }).catch((e) => self.postMessage({ type: 'error', id: m.id, interim: !!m.interim, message: String((e && e.message) || e) }));
};
