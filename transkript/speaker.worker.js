// Transkript — konuşmacı ses izi (WeSpeaker CAM++, speaker.onnx, Android uygulamasıyla aynı model).
// Gelen: load · split { id, audio }  → Giden: ready · turns { id, turns } · error { id, message }
'use strict';
importScripts('engine.js', 'fbank.js', 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.js');
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
ort.env.wasm.numThreads = 1;   // hafif model; çekirdekler konuşma tanımaya kalsın
let session = null;
const open = () => (session ||= ort.InferenceSession.create('speaker.onnx', { executionProviders: ['wasm'] }));

async function embed(x) {
  const F = kaldiFbank().push(x), T = F.length, B = 80, d = new Float32Array(T * B);
  for (let b = 0; b < B; b++) {   // bant ortalamasını çıkar
    let m = 0; for (let t = 0; t < T; t++) m += F[t][b] / T;
    for (let t = 0; t < T; t++) d[t * B + b] = F[t][b] - m;
  }
  return Array.from((await (await open()).run({ feats: new ort.Tensor('float32', d, [1, T, B]) })).embs.data);
}
let chain = Promise.resolve();
self.onmessage = ({ data: m }) => {
  chain = chain.then(async () => {
    if (m.type === 'load') { await open(); self.postMessage({ type: 'ready' }); }
    else self.postMessage({ type: 'turns', id: m.id, turns: await TK.turns(m.audio, embed) });
  }).catch((e) => { if (m.type === 'load') session = null; self.postMessage({ type: 'error', id: m.id, message: String((e && e.message) || e) }); });
};
