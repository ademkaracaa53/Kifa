package com.kifa.transkript

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineWhisperModelConfig
import com.k2fsa.sherpa.onnx.EndpointConfig
import com.k2fsa.sherpa.onnx.EndpointRule
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizerResult
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

private const val TAG = "Transkript"
private const val SR = 16000
private const val WIN = 512            // Silero penceresi (32 ms)
private const val PRE = SR * 2 / 5     // konuşma başından önce modele verilen ses

class Settings(
    val model: String, val lang: String, val diar: Boolean,
    val cloud: Boolean = false, val url: String = "", val code: String = "",
    val nemo: Boolean = false, val tiny: Boolean = false,
) {
    fun same(o: Settings?) = o != null && o.model == model && o.lang == lang && o.diar == diar && o.cloud == cloud &&
        o.url == url && o.code == code && o.nemo == nemo && o.tiny == tiny
}

/**
 * Kayıt → konuşma algılama (Silero VAD) → TinyASR / Whisper / Nemotron / bulut → konuşmacı ses izi.
 * İki iş parçacığı: biri mikrofonu okuyup cümleleri ayırır, diğeri modelleri çalıştırır.
 * Sonuçlar ana iş parçacığına [Listener] ile bildirilir.
 */
object Engine {
    interface Listener {
        fun onText(text: String, emb: FloatArray?, dur: Float, session: Int)
        fun onInterim(text: String?)
        fun onLevel(level: Float)
        fun onStatus(text: String, error: Boolean = false)
        fun onStateChanged()
    }

    private val main = Handler(Looper.getMainLooper())
    var listener: Listener? = null

    @Volatile var recording = false; private set
    @Volatile var working = false; private set      // model iş parçacığı hâlâ çalışıyor (kalan cümleler)
    @Volatile var modelReady = false; private set
    /** Hâlâ ses teslim eden mikrofon iş parçacıkları: bitmeden model iş parçacığı kapanmasın (son cümle kaybolur). */
    private val mics = AtomicInteger(0)
    private var micThread: Thread? = null
    var startedAt = 0L; private set
    var session = 0; private set

    private var recognizer: OfflineRecognizer? = null
    private var online: OnlineRecognizer? = null   // NVIDIA Nemotron (akışlı)
    @Volatile private var vad: Vad? = null
    private var extractor: SpeakerEmbeddingExtractor? = null
    private var loadedKey = ""
    private var tinyOpen = false

    /** end = true: konuşma bitti (Nemotron'da cümleyi kapat), samples boş. */
    private class Job(val samples: FloatArray, val session: Int, val end: Boolean = false)
    private val finals = LinkedBlockingQueue<Job>()
    private val curLock = Any()
    private val cur = ArrayList<FloatArray>()   // süren konuşmanın sesi (ara metin için)
    private var curLen = 0

    private fun post(f: () -> Unit) { main.post { f() } }
    private fun status(s: String, err: Boolean = false) = post { listener?.onStatus(s, err) }

    val pending get() = finals.size

    private var lastSettings: Settings? = null
    private val life = Any()

    /** false dönerse başlatılamadı (önceki kaydın kalan cümleleri farklı ayarla işleniyor). */
    fun start(ctx: Context, s: Settings): Boolean {
        if (recording) return true
        val app = ctx.applicationContext
        var reuse = false
        synchronized(life) {
            val prev = lastSettings
            reuse = working   // önceki kaydın model iş parçacığı hâlâ çalışıyorsa onu kullanmaya devam et
            if (reuse && !s.same(prev)) {
                status("Önceki kaydın kalan cümleleri çevriliyor; ayar değişikliği için biraz bekleyin.", true)
                return false
            }
            lastSettings = s
            active = s
            session++
            recording = true; working = true
            mics.incrementAndGet()
        }
        startedAt = SystemClock.elapsedRealtime()
        synchronized(curLock) { cur.clear(); curLen = 0 }
        post { listener?.onStateChanged() }
        val sess = session
        if (!reuse) Thread({ workerLoop(app, s) }, "transkript-model").start()
        val prev = micThread
        micThread = Thread({
            try {
                prev?.join()   // önceki kayıt son sesini teslim etsin (aynı VAD'ı kullanıyorlar)
                recordLoop(sess)
            } catch (e: Throwable) {
                Log.e(TAG, "mic", e)
                recording = false
                status("Mikrofon hatası: ${e.message}", true)
                post { listener?.onStateChanged() }
            } finally { mics.decrementAndGet() }
        }, "transkript-mic").also { it.start() }
        return true
    }

    fun stop() {
        if (!recording) return
        recording = false
        post { listener?.onStateChanged() }
    }

    // ---------- modeller ----------
    /**
     * onnxruntime iş parçacıkları iş beklerken varsayılan olarak çekirdeği boşa döndürür; kapatınca aynı işi
     * ~%40 daha az işlemciyle yapar (3 iş parçacığında ölçüldü). Ayar sherpa-onnx'e dosyayla verilir.
     */
    private fun provider(ctx: Context) = File(ctx.filesDir, "ort.cfg").let {
        it.writeText("SessionConfig.session.intra_op.allow_spinning=0\n")
        "cpu:${it.absolutePath}"
    }

    @Synchronized
    private fun ensureModels(ctx: Context, s: Settings) {
        active = s
        val key = "${s.model}|${s.lang}"
        val threads = min(4, max(1, Runtime.getRuntime().availableProcessors() / 2))
        // kullanılmayan büyük modeli bellekten bırak (ikisi birden telefonu zorlar)
        if (!s.nemo && online != null) { online?.release(); online = null }
        if ((s.nemo || s.cloud || s.tiny) && recognizer != null) { recognizer?.release(); recognizer = null; loadedKey = "" }
        if (s.tiny) { status("TinyASR modeli yükleniyor…"); Tiny.open(ctx.assets) } else if (tinyOpen) Tiny.close()   // tinyOpen: motor hiç seçilmediyse kütüphanesi yüklenmesin
        tinyOpen = s.tiny
        if (s.nemo && online == null) {
            status("NVIDIA Nemotron modeli yükleniyor…")
            online = OnlineRecognizer(
                null,
                OnlineRecognizerConfig(
                    featConfig = FeatureConfig(sampleRate = SR, featureDim = 80), // model kendi boyutunu kullanır
                    modelConfig = OnlineModelConfig(
                        transducer = OnlineTransducerModelConfig(
                            encoder = Models.path(ctx, Models.NEMO, 0),
                            decoder = Models.path(ctx, Models.NEMO, 1),
                            joiner = Models.path(ctx, Models.NEMO, 2),
                        ),
                        tokens = Models.path(ctx, Models.NEMO, 3),
                        // akışlı model sürekli çalışır: az çekirdek = az ısınma (güçlü telefonda 3)
                        numThreads = if (Runtime.getRuntime().availableProcessors() >= 8) 3 else 2,
                        provider = provider(ctx),
                    ),
                    // cümle sonu: konuşmadan sonra 0,8 sn sessizlik. Uzun konuşmayı Silero 14 sn'den sonra ilk kısa
                    // duraklamada böler; 30 sn yalnızca hiç duraklama yoksa (15 sn sözcük ortasından kesiyordu)
                    endpointConfig = EndpointConfig(
                        rule1 = EndpointRule(false, 2.4f, 0.0f),
                        rule2 = EndpointRule(true, 0.8f, 0.0f),
                        rule3 = EndpointRule(false, 0.0f, 30.0f),
                    ),
                    enableEndpoint = true,
                    decodingMethod = "greedy_search",
                ),
            )
        }
        if (!s.cloud && !s.nemo && !s.tiny && (recognizer == null || loadedKey != key)) {
            recognizer?.release(); recognizer = null; modelReady = false
            status("Model yükleniyor…")
            val cfg = OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = SR, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    whisper = OfflineWhisperModelConfig(
                        encoder = Models.path(ctx, s.model, 0),
                        decoder = Models.path(ctx, s.model, 1),
                        language = if (s.lang == "auto") "" else s.lang,
                        task = "transcribe",
                    ),
                    tokens = Models.path(ctx, s.model, 2),
                    modelType = "whisper",
                    numThreads = threads,
                    provider = provider(ctx),
                ),
            )
            recognizer = OfflineRecognizer(null, cfg)
            loadedKey = key
        }
        if (vad == null) {
            vad = Vad(
                ctx.assets,
                VadModelConfig(
                    sileroVadModelConfig = SileroVadModelConfig(
                        model = Models.VAD_ASSET, threshold = 0.3f,   // 0,5 uzaktaki konuşmayı sessizlik sayabiliyor
                        minSilenceDuration = 0.5f, minSpeechDuration = 0.25f,
                        windowSize = 512, maxSpeechDuration = 14f,
                    ),
                    sampleRate = SR, numThreads = 1,
                ),
            )
        }
        if (s.diar && extractor == null) {
            extractor = SpeakerEmbeddingExtractor(ctx.assets, SpeakerEmbeddingExtractorConfig(model = Models.SPK_ASSET, numThreads = 1))
        }
        modelReady = true
    }

    @Volatile private var active: Settings? = null

    private fun transcribe(samples: FloatArray, live: Boolean = false): String {
        val s = active
        if (s != null && s.cloud) return Cloud.transcribe(s, samples)
        if (s != null && s.tiny) return Tiny.words(samples, live).joinToString(" ") { it.t }
        val r = recognizer ?: return ""
        val st = r.createStream()
        st.acceptWaveform(samples, SR)
        r.decode(st)
        val text = r.getResult(st).text
        st.release()
        return text
    }

    /** Bağlantı kopunca cümle kaybolmasın: internet gelene kadar aralıklarla yeniden dene. */
    private fun transcribeRetry(samples: FloatArray): String {
        var tries = 0
        while (true) {
            try { return transcribe(samples) } catch (e: java.io.IOException) {
                if ((e as? Cloud.CloudError)?.fatal == true || ++tries > (if (recording) 20 else 5)) throw e
                status("Bulut: ${e.message} · ${finals.size + 1} cümle bekliyor, yeniden denenecek", true)
                Thread.sleep(min(15000L, 3000L * tries))
            }
        }
    }

    private fun embed(samples: FloatArray): FloatArray? {
        val ex = extractor ?: return null
        // ses izi için 6 sn yeterli; uzun bölümde ortadaki kısmı al
        val maxN = SR * 6
        val a = if (samples.size > maxN) { val s0 = (samples.size - maxN) / 2; samples.copyOfRange(s0, s0 + maxN) } else samples
        val st = ex.createStream()
        st.acceptWaveform(a, SR)
        st.inputFinished()
        val out = if (ex.isReady(st)) ex.compute(st) else null
        st.release()
        return out
    }

    /** Parçayı kişi değişimlerinden böl; ses izi çıkarılamazsa bölmeden döner. */
    private fun split(s: Settings, x: FloatArray): List<Turn> {
        val whole = listOf(Turn(0f, x.size / SR.toFloat(), null))
        if (!s.diar) return whole
        return try { turns(x, ::embed) } catch (e: Throwable) { Log.e(TAG, "turns", e); whole }
    }

    // ---------- model iş parçacığı ----------
    private fun workerLoop(ctx: Context, s: Settings) {
        try {
            ensureModels(ctx, s)
            status("Dinleniyor…")
            post { listener?.onStateChanged() }
        } catch (e: Throwable) {
            Log.e(TAG, "model load", e)
            synchronized(life) { recording = false; working = false; finals.clear() }
            status("Model yüklenemedi: ${e.message}", true)
            post { listener?.onStateChanged() }
            return
        }
        if (s.nemo) { nemoLoop(s); return }
        var lastInterim = 0L
        var interimGap = 700L
        var errMsg: String? = null
        while (true) {
            synchronized(life) { if (!recording && mics.get() == 0 && finals.isEmpty()) working = false }
            if (!working) break
            val job = finals.poll(150, TimeUnit.MILLISECONDS)
            if (job != null) {
                try {
                    val t0 = SystemClock.elapsedRealtime()
                    val dur = job.samples.size / SR.toFloat()
                    val parts = split(s, job.samples)
                    // TinyASR cümleyi bütün çevirir, sözcükler zamanına göre kişilere dağıtılır (parça parça çevirmek
                    // uzak seste hatayı ikiye katlıyordu); diğerlerinde sözcük zamanı yok, her kişinin sesi ayrı çevrilir
                    val texts = if (s.tiny) splitWords(Tiny.words(job.samples, false), parts) else null
                    parts.forEachIndexed { i, p ->
                        val text = texts?.get(i) ?: transcribeRetry(job.samples.copyOfRange((p.from * SR).toInt(), min(job.samples.size, (p.to * SR).toInt())))
                        post {
                            listener?.onInterim(null)
                            listener?.onText(text, p.emb, p.to - p.from, job.session)
                        }
                    }
                    val took = (SystemClock.elapsedRealtime() - t0) / 1000f
                    errMsg = null
                    val left = finals.size
                    status(
                        (if (recording) "Dinleniyor" else "Kalan konuşmalar çevriliyor") +
                            " · son parça: %.1f sn ses → %.1f sn işlem".format(dur, took) +
                            (if (left > 1) " · $left parça sırada" else "")
                    )
                } catch (e: Cloud.CloudError) {
                    Log.e(TAG, "cloud", e)
                    errMsg = "Bulut: ${e.message}"; status(errMsg!!, true)
                    // kod yanlış / kota doldu: kaydı sürdürmek anlamsız, durdur ki konuşmalar boşa gitmesin
                    if (e.fatal) { stop(); finals.clear() }
                } catch (e: java.io.IOException) {
                    Log.e(TAG, "cloud io", e)
                    errMsg = "Bulut sunucusuna ulaşılamadı (internet?): ${e.message}"; status(errMsg!!, true)
                } catch (e: Throwable) {
                    Log.e(TAG, "decode", e)
                }
                continue
            }
            // boştayken: süren konuşmanın o ana kadarki kısmını çevir (ara metin)
            val now = SystemClock.elapsedRealtime()
            if (recording && !s.cloud && now - lastInterim > interimGap) {
                val snap = synchronized(curLock) {
                    if (curLen < SR) null else {
                        val out = FloatArray(curLen); var o = 0
                        for (c in cur) { System.arraycopy(c, 0, out, o, c.size); o += c.size }
                        out
                    }
                }
                if (snap != null) {
                    lastInterim = now
                    try {
                        val t = cleanText(transcribe(snap, live = true))
                        if (t.isNotEmpty() && finals.isEmpty()) post { listener?.onInterim(t) }
                    } catch (e: Throwable) { Log.e(TAG, "interim", e) }
                    // ara metin her seferinde baştan çevrilir: işlemci en az yarı zamanda dinlensin (ısınma)
                    interimGap = max(700L, 2 * (SystemClock.elapsedRealtime() - now))
                }
            }
        }
        status(errMsg ?: "", errMsg != null)
        post { listener?.onInterim(null); listener?.onStateChanged() }
    }

    // ---------- NVIDIA Nemotron: akışlı tanıma ----------
    // Ses kesintisiz modele verilir; metin konuşurken büyür (ara metin), cümle sonunda (endpoint) kesinleşir.
    private val TR = java.util.Locale("tr", "TR")

    /** Modelin çıktısını cümleye çevir: baş harf büyük, sonda noktalama yoksa nokta. */
    private fun sentence(t: String): String {
        var x = t.replace(Regex("\\s+"), " ").trim()
        if (x.isEmpty()) return x
        x = x.substring(0, 1).uppercase(TR) + x.substring(1)
        if (x.last() !in ".?!…") x += "."
        return x
    }

    private fun nemoLoop(s: Settings) {
        val rec = online ?: return
        fun newStream() = rec.createStream().also { it.setOption("language", s.lang) }
        var st = newStream()
        status("Dinleniyor · anlık (NVIDIA Nemotron)")
        post { listener?.onStateChanged() }
        val seg = ArrayList<FloatArray>()
        var segLen = 0
        var sess = session
        var last = ""

        fun emit(res: OnlineRecognizerResult) {
            val text = cleanText(res.text)
            val audio = FloatArray(segLen)
            var o = 0
            for (c in seg) { System.arraycopy(c, 0, audio, o, c.size); o += c.size }
            seg.clear(); segLen = 0; last = ""
            val parts = if (text.isEmpty()) emptyList() else split(s, audio)
            val texts = if (parts.size > 1) splitWords(words(res.tokens, res.timestamps), parts).map { cleanText(it) } else listOf(text)
            val ss = sess
            post {
                listener?.onInterim(null)
                parts.forEachIndexed { i, p -> if (texts[i].isNotEmpty()) listener?.onText(sentence(texts[i]), p.emb, p.to - p.from, ss) }
            }
        }

        // cümle sonunda modelin elindeki son parça da çözülsün diye eklenen kısa sessizlik
        val tail = FloatArray(SR * 6 / 10)
        fun close() {
            if (segLen == 0) return
            st.acceptWaveform(tail, SR)
            while (rec.isReady(st)) rec.decode(st)
            emit(rec.getResult(st))
            // reset() yerine yeni akış: artan sessizlik sonraki cümlenin sözcük zamanlarını kaydırmasın
            st.release(); st = newStream()
        }
        val batch = ArrayList<Job>()
        var warned = false
        try {
            while (true) {
                synchronized(life) { if (!recording && mics.get() == 0 && finals.isEmpty()) working = false }
                if (!working) break
                val first = finals.poll(150, TimeUnit.MILLISECONDS) ?: continue
                batch.clear(); batch.add(first); finals.drainTo(batch)
                // telefon yetişiyor mu? (sırada bekleyen ses)
                val backlog = finals.sumOf { it.samples.size } + batch.sumOf { it.samples.size }
                if (backlog > SR * 3 && !warned) { warned = true; status("Telefon yetişemiyor; metin gecikebilir. Whisper ya da Bulut motorunu deneyin.", true) }
                else if (backlog < SR && warned) { warned = false; status("Dinleniyor · anlık (NVIDIA Nemotron)") }
                var fed = false
                for (job in batch) {
                    if (job.session != sess) { close(); sess = job.session }
                    if (job.end) {
                        if (fed) { while (rec.isReady(st)) rec.decode(st); fed = false }
                        close()
                        continue
                    }
                    st.acceptWaveform(job.samples, SR)
                    seg.add(job.samples); segLen += job.samples.size
                    fed = true
                }
                if (!fed) continue
                while (rec.isReady(st)) rec.decode(st)
                val res = rec.getResult(st)
                val text = res.text.trim()
                if (rec.isEndpoint(st)) {
                    emit(res)   // modelin kendi cümle sonu (yedek; 30 sn duraksız konuşmada). shortcut: sonraki parçada sözcük zamanı ~0,5 sn kayabilir
                    rec.reset(st)
                } else if (text != last) {
                    last = text
                    val shown = sentence(text).trimEnd('.')
                    if (shown.isNotEmpty()) post { listener?.onInterim(shown) }
                }
            }
            // kayıt bitti: son cümleyi tamamla
            close()
        } catch (e: Throwable) {
            Log.e(TAG, "nemotron", e)
            status("Nemotron hatası: ${e.message}", true)
            synchronized(life) { recording = false; working = false; finals.clear() }
        } finally {
            st.release()
        }
        status("")
        post { listener?.onInterim(null); listener?.onStateChanged() }
    }

    // ---------- mikrofon iş parçacığı ----------
    @SuppressLint("MissingPermission")
    private fun openMic(): AudioRecord? {
        // VOICE_RECOGNITION: görüşme modu işlemesi (yankı engelleme vb.) olmadan ham ses
        val minBuf = AudioRecord.getMinBufferSize(SR, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        // 4 sn'lik tampon: telefon bir an meşgul olsa da ses atlanmasın
        val ar = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SR, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, max(minBuf, SR * 2 * 4))
        } catch (e: Throwable) { return null }
        if (ar.state != AudioRecord.STATE_INITIALIZED) { ar.release(); return null }
        ar.startRecording()
        return ar
    }

    private fun recordLoop(sess: Int) {
        var ar = openMic() ?: run {
            recording = false
            status("Mikrofon açılamadı. Mikrofon iznini kontrol edin.", true)
            post { listener?.onStateChanged() }
            return
        }
        // modeller yüklenene kadar konuşmalar bekletilir (kaybolmaz)
        val early = ArrayDeque<FloatArray>()
        val gate = Gate(sess, active?.nemo == true)
        val buf = ShortArray(SR / 10)   // 100 ms
        var lastLevel = 0L
        var zeros = 0
        var muted = false
        try {
            while (recording) {
                val n = ar.read(buf, 0, buf.size)
                if (n < 0) {
                    // ses aygıtı değişti/koptu (ör. kulaklık çıkarıldı): yeniden aç
                    Log.w(TAG, "AudioRecord.read = $n")
                    ar.release()
                    Thread.sleep(300)
                    ar = openMic() ?: throw IllegalStateException("mikrofon bağlantısı kesildi")
                    continue
                }
                if (n == 0) continue
                val x = FloatArray(n) { buf[it] / 32768f }
                var e = 0.0; for (v in x) e += v * v
                // Android, mikrofonu başka uygulama (arama, toplantı) alınca bize tam sessizlik verir
                if (e == 0.0) zeros += n else zeros = 0
                if (!muted && zeros > SR * 4) { muted = true; status("Mikrofondan ses gelmiyor: başka bir uygulama (arama, toplantı) kullanıyor olabilir.", true) }
                else if (muted && zeros == 0) { muted = false; status("Dinleniyor…") }
                val now = SystemClock.elapsedRealtime()
                if (now - lastLevel > 80) { lastLevel = now; val lv = sqrt(e / n).toFloat(); post { listener?.onLevel(lv) } }
                early.addLast(x)
                if (vad != null && modelReady) while (early.isNotEmpty()) gate.push(early.removeFirst())
            }
        } finally {
            try { ar.stop() } catch (_: Throwable) {}
            ar.release()
            post { listener?.onLevel(0f) }
            // model yüklenmeden durdurulduysa o ana kadarki konuşma atılmasın: yüklenince işle
            while (working && !(vad != null && modelReady)) Thread.sleep(100)
            if (working) { while (early.isNotEmpty()) gate.push(early.removeFirst()); gate.finish() }
        }
    }

    /** Sesi 32 ms'lik pencerelerle Silero'ya verir; konuşmaları model kuyruğuna gönderir. */
    private class Gate(private val sess: Int, private val nemo: Boolean) {
        private val v get() = vad!!
        private var rest = FloatArray(0)
        private val pre = ArrayDeque<FloatArray>()   // konuşma başlangıcından önceki ses
        private var preLen = 0
        private var on = false

        fun push(x: FloatArray) {
            val a = if (rest.isEmpty()) x else rest + x
            var off = 0
            while (a.size - off >= WIN) { window(a.copyOfRange(off, off + WIN)); off += WIN }
            rest = a.copyOfRange(off, a.size)
        }

        private fun window(w: FloatArray) {
            v.acceptWaveform(w)
            if (v.isSpeechDetected()) {
                if (nemo) {
                    // Nemotron: konuşma başlayınca önceki sesi, sonra her parçayı hemen modele ver
                    if (!on) { on = true; for (p in pre) finals.offer(Job(p, sess)); pre.clear(); preLen = 0 }
                    finals.offer(Job(w, sess))
                } else synchronized(curLock) {
                    if (!on) { on = true; cur.clear(); curLen = 0; for (p in pre) { cur.add(p); curLen += p.size } }
                    cur.add(w); curLen += w.size
                }
            } else {
                pre.addLast(w); preLen += w.size
                while (preLen > PRE) preLen -= pre.removeFirst().size
            }
            drain()
        }

        private fun drain() {
            while (!v.empty()) {
                val seg = v.front(); v.pop()
                // Nemotron sesi zaten aldı: yalnızca "cümle bitti" işareti gönder
                finals.offer(if (nemo) Job(FloatArray(0), sess, end = true) else Job(seg.samples, sess))
                synchronized(curLock) { on = false; cur.clear(); curLen = 0 }
            }
        }

        fun finish() {
            if (rest.isNotEmpty()) window(rest.copyOf(WIN))
            v.flush(); drain()
            if (nemo) finals.offer(Job(FloatArray(0), sess, end = true))
            v.reset()
            synchronized(curLock) { cur.clear(); curLen = 0 }
        }
    }
}
