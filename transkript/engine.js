// Transkript — modelden bağımsız yardımcılar: konuşma bölütleme (VAD), konuşmacı gruplama, metin temizliği.
// Hem sayfada (window.TK) hem Node testlerinde (module.exports) kullanılır.
(function (root) {
  'use strict';
  const SR = 16000;

  // Konuşma bölütleyici. 16 kHz mono örnekleri parça parça alır, sessizlikle biten konuşma
  // bölümlerini (utterance) onUtt ile verir. "Konuşma mı?" kararı Silero'dan (Vad) gelir;
  // Silero yüklenemezse ses enerjisine bakılır (kısık ve gürültülü ortamda çok şey kaçırır).
  class Segmenter {
    constructor(onUtt, opts = {}) {
      this.onUtt = onUtt;
      this.onFrame = opts.onFrame;                          // süren bölüme eklenen her çerçeve (akışlı motor için)
      this.onDrop = opts.onDrop;                            // bölüm çok kısaydı, onUtt gelmeyecek
      this.frame = opts.frame || 480;                       // 30 ms
      this.endSilence = opts.endSilence ?? 0.7;             // bu kadar sessizlik bölümü bitirir (sn)
      this.maxLen = opts.maxLen ?? 14;                      // daha uzun bölüm en sessiz yerden kesilir (sn)
      this.minSpeech = opts.minSpeech ?? 0.35;              // daha kısa sesler gürültü sayılır (sn)
      this.preRoll = opts.preRoll ?? 0.5;                   // konuşma başından önce tutulan ses (sn)
      this.shortLen = opts.shortLen ?? 2;                   // bundan kısa bölüm hemen kesilmesin:
      this.shortSilence = opts.shortSilence ?? 1.0;         // kısa bölümde bu kadar sessizlik bekle (bağlam için)
      this.softLen = opts.softLen ?? Infinity;              // bundan uzun bölüm ilk kısa duraklamada (0,25 sn) biter
      this.absMin = opts.absMin ?? 0.004;                   // mutlak eşik (RMS)
      this.ratio = opts.ratio ?? 3;                         // gürültü tabanının kaç katı konuşma sayılır
      this.noise = opts.noise ?? 0.004;
      this.pos = 0;                                         // işlenen toplam örnek
      this.pending = new Float32Array(0);
      this.history = [];                                    // ön-dolgu için son çerçeveler
      this.cur = null;                                      // { start, frames:[], energies:[], speech, silence }
      this.level = 0;
    }
    push(samples) {
      let buf = samples;
      if (this.pending.length) { buf = new Float32Array(this.pending.length + samples.length); buf.set(this.pending); buf.set(samples, this.pending.length); }
      const F = this.frame;
      let i = 0;
      for (; i + F <= buf.length; i += F) this._frame(buf.slice(i, i + F));
      this.pending = buf.slice(i);
    }
    // Tek çerçeve (this.frame uzunluğunda) ve Silero'nun konuşma olasılığı
    pushProb(f, prob) { this._frame(f, prob); }
    _frame(f, prob) {
      let e = 0;
      for (let k = 0; k < f.length; k++) e += f[k] * f[k];
      const rms = Math.sqrt(e / f.length);
      this.level = rms;
      const thr = Math.max(this.absMin, this.noise * this.ratio);
      // Silero: 0,3'te başlar (0,5 uzaktaki konuşmayı sessizlik sayabiliyor), 0,15'in altına inince biter (kelime sonları kesilmesin)
      const speech = prob == null ? rms > thr : prob > (this.cur ? 0.15 : 0.3);
      // gürültü tabanı: sessizken hızlı, konuşurken çok yavaş uyum
      if (!speech) this.noise = this.noise * 0.95 + rms * 0.05;
      else this.noise = Math.min(this.noise * 1.002, rms);
      const fs = this.frame / SR;
      const start = this.pos;
      this.pos += f.length;
      if (!this.cur) {
        this.history.push(f);
        const keep = Math.ceil(this.preRoll / fs);
        while (this.history.length > keep) this.history.shift();
        if (speech) {
          const pre = this.history.slice(0, -1);
          this.cur = { start: start - pre.length * this.frame, frames: [...pre, f], energies: [...pre.map(() => 0), rms], speech: fs, silence: 0 };
          this.history = [];
          if (this.onFrame) this.cur.frames.forEach(this.onFrame);
        }
        return;
      }
      const c = this.cur;
      c.frames.push(f); c.energies.push(rms);
      if (this.onFrame) this.onFrame(f);
      if (speech) { c.speech += fs; c.silence = 0; } else c.silence += fs;
      const len = c.frames.length * fs;
      const need = len > this.softLen ? 0.25 : (c.frames.length * fs - c.silence) < this.shortLen ? Math.max(this.endSilence, this.shortSilence) : this.endSilence;
      if (c.silence >= need) this._emit(c.frames.length - Math.floor(c.silence / fs) + 2);
      else if (len >= this.maxLen) this._cutLongest();
    }
    _cutLongest() {
      // son 4 saniyedeki en sessiz çerçeveden kes, kalan konuşma yeni bölüm olarak devam etsin
      const c = this.cur, fs = this.frame / SR;
      if (this.onFrame) return this._emit(c.frames.length, true);   // akışlı motor buraya kadarını zaten çözdü
      const from = Math.max(1, c.frames.length - Math.round(4 / fs));
      let best = c.frames.length - 1, bestE = Infinity;
      for (let k = from; k < c.frames.length; k++) if (c.energies[k] < bestE) { bestE = c.energies[k]; best = k; }
      const restF = c.frames.slice(best), restE = c.energies.slice(best);
      const restStart = c.start + best * this.frame;
      this._emit(best, true);
      this.cur = { start: restStart, frames: restF, energies: restE, speech: restF.length * fs, silence: 0 };
    }
    _emit(nFrames, forced) {
      const c = this.cur; this.cur = null;
      nFrames = Math.min(Math.max(nFrames, 1), c.frames.length);
      if (!forced) this.history = c.frames.slice(nFrames);   // hemen başlayan sonraki cümlenin ön sesi olsun
      if (c.speech < this.minSpeech && !forced) { if (this.onDrop) this.onDrop(); return; }
      const audio = new Float32Array(nFrames * this.frame);
      for (let k = 0; k < nFrames; k++) audio.set(c.frames[k], k * this.frame);
      this.onUtt({ start: c.start / SR, end: (c.start + audio.length) / SR, audio });
    }
    // Henüz bitmemiş (konuşma sürerken) bölümün sesi — ara metin göstermek için
    current() {
      const c = this.cur;
      if (!c) return null;
      const audio = new Float32Array(c.frames.length * this.frame);
      for (let k = 0; k < c.frames.length; k++) audio.set(c.frames[k], k * this.frame);
      return { start: c.start / SR, audio };
    }
    flush() {
      if (this.pending.length) { const p = new Float32Array(this.frame); p.set(this.pending); this.pending = new Float32Array(0); this._frame(p); }
      if (this.cur) this._emit(this.cur.frames.length - Math.floor(this.cur.silence / (this.frame / SR)));
    }
  }

  // Silero VAD (silero_vad.onnx, MIT) + Segmenter. Sesler sırayla işlenir; push hemen döner.
  class Vad {
    static FRAME = 512;                                     // Silero 16 kHz'de 32 ms'lik pencere ister
    // load: { ort, session } veren söz; model yüklenirken gelen ses sırada bekler, null dönerse enerjiye bakılır
    constructor(load, seg) {
      this.load = load; this.seg = seg;
      this.state = new Float32Array(256); this.ctx = new Float32Array(64);   // Silero önceki pencerenin son 64 örneğini de ister
      this.rest = new Float32Array(0); this.chain = Promise.resolve();
    }
    async prob(f) {
      const m = await this.load;
      if (!m) return null;
      const T = m.ort.Tensor, x = new Float32Array(64 + f.length);
      x.set(this.ctx); x.set(f, 64); this.ctx = f.slice(-64);
      const o = await m.session.run({ input: new T('float32', x, [1, x.length]), state: new T('float32', this.state, [2, 1, 128]), sr: new T('int64', BigInt64Array.of(BigInt(SR)), []) });
      this.state = o.stateN.data;
      return o.output.data[0];
    }
    push(samples) {
      const x = samples.slice();
      return (this.chain = this.chain.then(async () => {
        const F = Vad.FRAME, buf = new Float32Array(this.rest.length + x.length);
        buf.set(this.rest); buf.set(x, this.rest.length);
        let i = 0;
        for (; i + F <= buf.length; i += F) {
          const f = buf.slice(i, i + F);
          let p = null;
          try { p = await this.prob(f); } catch { /* bu pencerede enerjiye bak */ }
          this.seg.pushProb(f, p);
        }
        this.rest = buf.slice(i);
      }));
    }
    // Sıradaki tüm ses işlendikten sonra son bölümü kapat
    async flush() {
      if (this.rest.length) await this.push(new Float32Array(Vad.FRAME - this.rest.length));
      await this.chain; this.seg.flush();
    }
    get level() { return this.seg.level; }
    current() { return this.seg.current(); }
  }

  // Herhangi bir örnekleme hızından 16 kHz'e (ortalama alarak) indirger; parça parça çağrılabilir.
  class Resampler {
    constructor(fromRate) { this.r = fromRate / SR; this.t = 0; this.acc = 0; this.n = 0; }
    push(x) {
      if (this.r === 1) return x.slice();
      const out = new Float32Array(Math.ceil(x.length / this.r) + 1);
      let o = 0;
      for (let i = 0; i < x.length; i++) {
        this.acc += x[i]; this.n++; this.t += 1;
        if (this.t >= this.r) { out[o++] = this.acc / this.n; this.acc = 0; this.n = 0; this.t -= this.r; }
      }
      return out.subarray(0, o);
    }
  }

  // Konuşmacı ses izlerini (embedding) çevrimiçi kümeler: yeterince benzer → aynı konuşmacı.
  class Speakers {
    constructor(opts = {}) {
      this.threshold = opts.threshold ?? 0.5;
      this.max = opts.max ?? 8;
      this.cents = opts.cents || [];   // [{ id, v:number[], n }]
      this.last = opts.last || 0;
    }
    static norm(v) {
      let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i];
      s = Math.sqrt(s) || 1;
      return Array.from(v, (x) => x / s);
    }
    static cos(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
    nextId() { return this.cents.reduce((m, c) => Math.max(m, c.id), 0) + 1; }
    // Bir bölümü konuşmacıya ata. Kurallar (yanlışlıkla yeni konuşmacı açmamak için):
    //  • benzerlik ≥ eşik → o konuşmacı
    //  • bir önceki konuşmacı en iyiye çok yakınsa onu tercih et (insanlar art arda konuşur)
    //  • eşiğin biraz altı (belirsiz bölge) → en yakın konuşmacı, ama ortalamasını bozma
    //  • yeni konuşmacıyı yalnızca yeterince uzun (≥ 2 sn) ve açıkça farklı bir bölüm açabilir
    assign(emb, dur) {
      if (!emb || !emb.length) return this.last || this._new(null);
      const v = Speakers.norm(emb);
      let best = null, bestS = -2, lastS = -2;
      for (const c of this.cents) {
        const sc = Speakers.cos(v, c.v);
        if (sc > bestS) { bestS = sc; best = c; }
        if (c.id === this.last) lastS = sc;
      }
      if (!best) return this._new(v);
      const T = this.threshold, soft = T - 0.1;
      let pick = best, pickS = bestS;
      if (this.last && best.id !== this.last && lastS >= soft && lastS >= bestS - 0.04) {
        pick = this.cents.find((c) => c.id === this.last); pickS = lastS;
      }
      const canCreate = dur >= 2 && this.cents.length < this.max;
      if (pickS >= T || (pickS >= soft) || !canCreate) {
        if (pickS >= T && dur >= 1.5) this._update(pick, v);
        return (this.last = pick.id);
      }
      return this._new(v);
    }
    _new(v) {
      const id = this.nextId();
      if (v) this.cents.push({ id, v, n: 1 });
      return (this.last = id);
    }
    _update(c, v) {
      const w = Math.min(c.n, 20);
      c.v = Speakers.norm(c.v.map((x, i) => (x * w + v[i]) / (w + 1)));
      c.n++;
    }
    // Kullanıcı iki konuşmacıyı birleştirdiğinde
    merge(from, to) {
      const a = this.cents.find((c) => c.id === from), b = this.cents.find((c) => c.id === to);
      if (a && b) { b.v = Speakers.norm(b.v.map((x, i) => x * b.n + a.v[i] * a.n)); b.n += a.n; }
      this.cents = this.cents.filter((c) => c.id !== from);
      if (this.last === from) this.last = to;
    }
    toJSON() { return { cents: this.cents, last: this.last }; }
  }

  // Toplu yeniden gruplama (ortalama bağlantılı hiyerarşik kümeleme): en benzer iki grup, benzerlik eşiğin
  // altına inene kadar birleşir; k verilirse geriye k tane kayda değer grup kaldığı son an kullanılır.
  // Tek cümlelik ya da çok küçük gruplar ayrı "konuşmacı" sayılmaz, en yakın büyük gruba katılır.
  // items: [{ v (ses izi), w (süre, sn) }]. Etiketler 1'den başlar, ilk görünme sırasıyla numaralanır.
  function recluster(items, opts = {}) {
    const T = opts.threshold ?? 0.4, n = items.length;
    const V = items.map((it) => Speakers.norm(it.v));
    // 1 sn'den kısa cümlenin ses izi güvenilmez: gruplamaya katma, sonunda en yakın gruba ver
    let base = V.map((_, i) => i).filter((i) => items[i].w >= 1);
    if (!base.length) base = V.map((_, i) => i);
    const cl = base.map((i) => ({ idx: [i], v: V[i], w: items[i].w || 1, on: true })), m = cl.length, k = opts.k || 0;
    const least = Math.max(3, cl.reduce((t, c) => t + c.w, 0) * 0.015);
    const big = () => cl.filter((c) => c.on && c.idx.length >= 2 && c.w >= least).map((c) => ({ ...c }));
    let groups = null, atT = null;
    const S = new Float32Array(m * m);
    for (let i = 0; i < m; i++) for (let j = i + 1; j < m; j++) S[i * m + j] = S[j * m + i] = Speakers.cos(cl[i].v, cl[j].v);
    // her grubun en yakın komşusu saklanır: uzun toplantıda her adımda bütün çiftleri taramamak için
    const near = new Int32Array(m);
    const scan = (i) => { let b = -1; for (let j = 0; j < m; j++) if (j !== i && cl[j].on && (b < 0 || S[i * m + j] > S[i * m + b])) b = j; near[i] = b; };
    for (let i = 0; i < m; i++) scan(i);
    for (let alive = m; alive > 1; alive--) {
      let bi = -1;
      for (let i = 0; i < m; i++) if (cl[i].on && (bi < 0 || S[i * m + near[i]] > S[bi * m + near[bi]])) bi = i;
      const bj = near[bi], a = cl[bi], c = cl[bj];
      if (S[bi * m + bj] < T && !atT) { atT = big(); if (!k) break; }
      c.on = false;
      // ortalama bağlantı: grupların tüm çiftlerinin ortalama benzerliği
      for (let j = 0; j < m; j++) if (cl[j].on && j !== bi) S[bi * m + j] = S[j * m + bi] = (S[bi * m + j] * a.idx.length + S[bj * m + j] * c.idx.length) / (a.idx.length + c.idx.length);
      a.v = Speakers.norm(a.v.map((x, d) => x * a.w + c.v[d] * c.w)); a.w += c.w; a.idx = a.idx.concat(c.idx);
      scan(bi);
      for (let j = 0; j < m; j++) if (cl[j].on && j !== bi && (near[j] === bi || near[j] === bj)) scan(j); else if (cl[j].on && j !== bi && S[j * m + bi] > S[j * m + near[j]]) near[j] = bi;
      if (k) { const g = big(); if (g.length === k) groups = g; }
    }
    groups = groups || atT || big();
    if (!groups.length) groups = [cl.reduce((a, c) => (c.w > a.w ? c : a))];
    const lab = V.map((v, i) => {
      const own = groups.findIndex((g) => g.idx.includes(i));
      return own >= 0 ? own : groups.reduce((b, g, gi) => (Speakers.cos(v, g.v) > Speakers.cos(v, groups[b].v) ? gi : b), 0);
    });
    const order = new Map();
    const labels = lab.map((l) => { if (!order.has(l)) order.set(l, order.size + 1); return order.get(l); });
    return { labels, centroids: [...order.keys()].map((l) => groups[l].v) };
  }

  // Bir konuşma parçasını kişi değişimlerinden böl. Art arda 1,5 sn'lik pencerelerin ses izi benzemiyorsa
  // kişi değişmiştir; kesim, o civardaki en sessiz ana kaydırılır. embed(ses) → ses izi (async).
  // Dönen: [{ from, to (sn), emb }]
  async function turns(x, embed) {
    const W = 1.5 * SR, H = 0.75 * SR, T = 0.4, R = 0.4 * SR, Q = 480, n = x.length, cuts = [0];
    if (n >= 2 * W) {
      const E = new Map(), e = async (o) => { if (!E.has(o)) E.set(o, Speakers.norm(await embed(x.subarray(o, o + W)))); return E.get(o); };
      const at = [], sim = [];
      for (let i = W; i <= n - W; i += H) { at.push(i); sim.push(Speakers.cos(await e(i - W), await e(i))); }
      sim.forEach((s, i) => {
        if (s >= T || s > (sim[i - 1] ?? 2) || s >= (sim[i + 1] ?? 2)) return;
        let best = at[i], low = Infinity;
        for (let o = at[i] - R; o + Q <= at[i] + R; o += Q) { let p = 0; for (let j = o; j < o + Q; j++) p += x[j] * x[j]; if (p < low) { low = p; best = o + Q / 2; } }
        cuts.push(best);
      });
    }
    cuts.push(n);
    const out = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      let a = x.subarray(cuts[i], cuts[i + 1]);
      if (a.length > 6 * SR) { const o = (a.length - 6 * SR) >> 1; a = a.subarray(o, o + 6 * SR); }   // ses izi için 6 sn yeter
      out.push({ from: cuts[i] / SR, to: cuts[i + 1] / SR, emb: a.length >= SR * 0.4 ? await embed(a) : null });
    }
    return out;
  }
  // Sözcükleri ({ t, at }) bölümlere dağıt. Model sözcüğü ~0,1 sn geç işaretler.
  const splitWords = (words, parts) => parts.map((p, i) => words.filter((w) => (i === 0 || w.at - 0.1 >= p.from) && (i === parts.length - 1 || w.at - 0.1 < p.to)).map((w) => w.t).join(' '));

  // Whisper'ın sessizlik/gürültüde uydurduğu bilinen kalıplar
  const HALLU = [
    /^[^a-zçğıöşü]*alt ?yaz[ıi]/, /izledi[ğg]iniz i[çc]in te[şs]ekk[üu]r/, /abone ol/, /kanal[ıi]ma abone/,
    /thanks? (you )?for watching/, /please subscribe/, /^[^a-zçğıöşü]*(music|müzik|alkış|applause)[^a-zçğıöşü]*$/,
    /^[\s.,!?♪♫*\-–—…"'()[\]]*$/, /^\W*(\[.*\]|\(.*\))\W*$/,
  ];
  function cleanText(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    const low = t.toLocaleLowerCase('tr');
    if (HALLU.some((r) => r.test(low))) return '';
    // aynı ifadenin art arda tekrarını (Whisper döngüsü) tek sefere indir
    t = t.replace(/(\b[^.!?]{4,}?[.!?]?)(\s+\1){2,}/gi, '$1');
    return t;
  }

  const api = { SR, Segmenter, Vad, Resampler, Speakers, recluster, turns, splitWords, cleanText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TK = api;
})(typeof self !== 'undefined' ? self : this);
