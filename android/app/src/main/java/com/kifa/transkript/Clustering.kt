package com.kifa.transkript

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

// Web sürümündeki (transkript/engine.js) konuşmacı mantığının Kotlin karşılığı.

fun norm(v: FloatArray): FloatArray {
    var s = 0.0
    for (x in v) s += x * x
    val d = sqrt(s).toFloat().takeIf { it > 0f } ?: 1f
    return FloatArray(v.size) { v[it] / d }
}

fun cos(a: FloatArray, b: FloatArray): Float {
    var s = 0f
    for (i in a.indices) s += a[i] * b[i]
    return s
}

class Centroid(val id: Int, var v: FloatArray, var n: Int)

/**
 * Canlı konuşmacı ataması. Yanlışlıkla yeni konuşmacı açmamak için:
 *  • benzerlik ≥ eşik → o konuşmacı
 *  • önceki konuşmacı en iyiye çok yakınsa onu tercih et (insanlar art arda konuşur)
 *  • eşiğin biraz altı (belirsiz bölge) → en yakın konuşmacı, ortalamayı bozmadan
 *  • yeni konuşmacıyı yalnızca ≥ 2 sn ve açıkça farklı bir bölüm açabilir
 */
class Speakers(var threshold: Float = 0.5f, var max: Int = 8) {
    val cents = mutableListOf<Centroid>()
    var last = 0

    fun nextId() = (cents.maxOfOrNull { it.id } ?: 0) + 1

    fun assign(emb: FloatArray?, dur: Float): Int {
        if (emb == null || emb.isEmpty()) return if (last > 0) last else newSpk(null)
        val v = norm(emb)
        var best: Centroid? = null
        var bestS = -2f
        var lastS = -2f
        for (c in cents) {
            val s = cos(v, c.v)
            if (s > bestS) { bestS = s; best = c }
            if (c.id == last) lastS = s
        }
        if (best == null) return newSpk(v)
        val soft = threshold - 0.1f
        var pick: Centroid = best
        var pickS = bestS
        if (last > 0 && best.id != last && lastS >= soft && lastS >= bestS - 0.04f) {
            cents.firstOrNull { it.id == last }?.let { pick = it; pickS = lastS }
        }
        val canCreate = dur >= 2f && cents.size < max
        if (pickS >= soft || !canCreate) {
            if (pickS >= threshold && dur >= 1.5f) update(pick, v)
            last = pick.id
            return last
        }
        return newSpk(v)
    }

    private fun newSpk(v: FloatArray?): Int {
        val id = nextId()
        if (v != null) cents.add(Centroid(id, v, 1))
        last = id
        return id
    }

    private fun update(c: Centroid, v: FloatArray) {
        val w = min(c.n, 20).toFloat()
        c.v = norm(FloatArray(v.size) { (c.v[it] * w + v[it]) / (w + 1) })
        c.n++
    }

    fun reset(centroids: List<FloatArray>, lastId: Int) {
        cents.clear()
        centroids.forEachIndexed { i, v -> cents.add(Centroid(i + 1, v, 10)) }
        last = lastId
    }
}

class Item(val v: FloatArray, val w: Float)
class ReclusterResult(val labels: IntArray, val centroids: List<FloatArray>)

/**
 * Toplu yeniden gruplama (ortalama bağlantılı hiyerarşik kümeleme): en benzer iki grup, benzerlik eşiğin altına
 * inene kadar birleşir; k > 0 ise geriye k tane kayda değer grup kaldığı son an kullanılır.
 * Tek cümlelik ya da çok küçük gruplar ayrı "konuşmacı" sayılmaz, en yakın büyük gruba katılır.
 */
fun recluster(items: List<Item>, threshold: Float, k: Int): ReclusterResult {
    class Cl(var idx: List<Int>, var v: FloatArray, var w: Float, var on: Boolean = true)
    val vs = items.map { norm(it.v) }
    // 1 sn'den kısa cümlenin ses izi güvenilmez: gruplamaya katma, sonunda en yakın gruba ver
    val base = items.indices.filter { items[it].w >= 1f }.ifEmpty { items.indices.toList() }
    val cl = base.map { Cl(listOf(it), vs[it], max(items[it].w, 0.1f)) }
    val m = cl.size
    val s = Array(m) { FloatArray(m) }
    for (i in 0 until m) for (j in i + 1 until m) { val x = cos(cl[i].v, cl[j].v); s[i][j] = x; s[j][i] = x }
    val least = max(3f, cl.sumOf { it.w.toDouble() }.toFloat() * 0.015f)
    fun big() = cl.filter { it.on && it.idx.size >= 2 && it.w >= least }.map { Cl(it.idx, it.v, it.w) }
    var groups: List<Cl>? = null
    var atT: List<Cl>? = null
    // her grubun en yakın komşusu saklanır: uzun toplantıda her adımda bütün çiftleri taramamak için
    val near = IntArray(m)
    fun scan(i: Int) { var b = -1; for (j in 0 until m) if (j != i && cl[j].on && (b < 0 || s[i][j] > s[i][b])) b = j; near[i] = b }
    if (m > 1) for (i in 0 until m) scan(i)
    for (alive in m downTo 2) {
        var bi = -1
        for (i in 0 until m) if (cl[i].on && (bi < 0 || s[i][near[i]] > s[bi][near[bi]])) bi = i
        val bj = near[bi]; val a = cl[bi]; val c = cl[bj]
        if (s[bi][bj] < threshold && atT == null) { atT = big(); if (k <= 0) break }
        c.on = false
        val na = a.idx.size; val nc = c.idx.size
        // ortalama bağlantı: grupların tüm çiftlerinin ortalama benzerliği
        for (j in 0 until m) if (cl[j].on && j != bi) { val x = (s[bi][j] * na + s[bj][j] * nc) / (na + nc); s[bi][j] = x; s[j][bi] = x }
        val av = a.v
        a.v = norm(FloatArray(av.size) { av[it] * a.w + c.v[it] * c.w }); a.w += c.w; a.idx = a.idx + c.idx
        scan(bi)
        for (j in 0 until m) if (cl[j].on && j != bi) { if (near[j] == bi || near[j] == bj) scan(j) else if (s[j][bi] > s[j][near[j]]) near[j] = bi }
        if (k > 0) big().let { if (it.size == k) groups = it }
    }
    val g = (groups ?: atT ?: big()).ifEmpty { listOf(cl.maxByOrNull { it.w }!!) }
    val order = LinkedHashMap<Int, Int>()
    val labels = IntArray(items.size) { i ->
        val own = g.indexOfFirst { i in it.idx }
        order.getOrPut(if (own >= 0) own else g.indices.maxByOrNull { cos(vs[i], g[it].v) }!!) { order.size + 1 }
    }
    return ReclusterResult(labels, order.keys.map { g[it].v })
}

/** Bir parçanın tek kişiye ait bölümü (sn) ve ses izi. */
class Turn(val from: Float, val to: Float, val emb: FloatArray?)
class Word(var t: String, val at: Float)

/**
 * Konuşma parçasını kişi değişimlerinden böl. Art arda 1,5 sn'lik pencerelerin ses izi benzemiyorsa
 * kişi değişmiştir; kesim, o civardaki en sessiz ana kaydırılır.
 */
fun turns(x: FloatArray, embed: (FloatArray) -> FloatArray?): List<Turn> {
    val sr = 16000; val w = sr * 3 / 2; val q = 480; val r = sr * 2 / 5; val n = x.size
    val cuts = mutableListOf(0)
    if (n >= 2 * w) {
        val seen = HashMap<Int, FloatArray?>()
        fun e(o: Int) = seen.getOrPut(o) { embed(x.copyOfRange(o, o + w))?.let { norm(it) } }
        val at = (w..n - w step w / 2).toList()
        val sim = at.map { i -> val a = e(i - w); val b = e(i); if (a == null || b == null) 1f else cos(a, b) }
        for (i in at.indices) {
            if (sim[i] >= 0.4f || sim[i] > (sim.getOrNull(i - 1) ?: 2f) || sim[i] >= (sim.getOrNull(i + 1) ?: 2f)) continue
            var best = at[i]; var low = Float.MAX_VALUE
            for (o in at[i] - r..at[i] + r - q step q) {
                var p = 0f
                for (j in o until o + q) p += x[j] * x[j]
                if (p < low) { low = p; best = o + q / 2 }
            }
            cuts.add(best)
        }
    }
    cuts.add(n)
    return cuts.zipWithNext { a, b -> Turn(a / sr.toFloat(), b / sr.toFloat(), if (b - a >= sr * 2 / 5) embed(x.copyOfRange(a, b)) else null) }
}

/** Model parçacıklarını sözcüklere birleştir (boşlukla başlayan parçacık yeni sözcüktür). */
fun words(tokens: Array<String>, times: FloatArray): List<Word> {
    val out = mutableListOf<Word>()
    tokens.forEachIndexed { i, t ->
        if (out.isEmpty() || t.startsWith(" ") || t.startsWith("▁")) out += Word(t.trim(' ', '▁'), times.getOrElse(i) { 0f }) else out.last().t += t
    }
    return out
}

/** Sözcükleri bölümlere dağıt. Model sözcüğü ~0,1 sn geç işaretler. */
fun splitWords(words: List<Word>, parts: List<Turn>): List<String> = parts.mapIndexed { i, p ->
    words.filter { (i == 0 || it.at - 0.1f >= p.from) && (i == parts.size - 1 || it.at - 0.1f < p.to) }.joinToString(" ") { it.t }
}

// Whisper'ın sessizlik/gürültüde uydurduğu bilinen kalıplar
private val HALLU = listOf(
    Regex("^[^a-zçğıöşü]*alt ?yaz[ıi]"), Regex("izledi[ğg]iniz i[çc]in te[şs]ekk[üu]r"), Regex("abone ol"),
    Regex("kanal[ıi]ma abone"), Regex("thanks? (you )?for watching"), Regex("please subscribe"),
    Regex("^[^a-zçğıöşü]*(music|müzik|alkış|applause)[^a-zçğıöşü]*$"),
    Regex("^[\\s.,!?♪♫*\\-–—…\"'()\\[\\]]*$"), Regex("^\\W*(\\[.*]|\\(.*\\))\\W*$"),
)
private val TR = java.util.Locale("tr", "TR")
private val REPEAT = Regex("(\\b[^.!?]{4,}?[.!?]?)(\\s+\\1){2,}", RegexOption.IGNORE_CASE)

fun cleanText(raw: String): String {
    var t = raw.replace(Regex("\\s+"), " ").trim()
    if (t.isEmpty()) return ""
    val low = t.lowercase(TR)
    if (HALLU.any { it.containsMatchIn(low) }) return ""
    t = REPEAT.replace(t) { it.groupValues[1] }
    return t
}

/** Ses izini 8 bit sıkıştır (512 sayı → ~700 karakter) — kayıt dosyası şişmesin. */
fun packEmb(e: FloatArray): String {
    val v = norm(e)
    var m = 1e-9f
    for (x in v) m = max(m, abs(x))
    val q = ByteArray(v.size) { Math.round(v[it] / m * 127f).toByte() }
    return m.toString() + ":" + android.util.Base64.encodeToString(q, android.util.Base64.NO_WRAP)
}

fun unpackEmb(s: String): FloatArray? = try {
    val (m, b) = s.split(":", limit = 2)
    val scale = m.toFloat()
    val q = android.util.Base64.decode(b, android.util.Base64.NO_WRAP)
    FloatArray(q.size) { q[it] * scale / 127f }
} catch (e: Exception) { null }
