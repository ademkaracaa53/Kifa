package com.kifa.transkript

import android.content.res.AssetManager
import org.json.JSONArray
import java.nio.ByteBuffer
import java.nio.channels.FileChannel

/** TinyASR (Telegram, Apache-2.0): telefonda Türkçe tanıma. Modeli APK'nın içinde gelir, indirme gerekmez. */
object Tiny {
    init { System.loadLibrary("tinyjni") }
    private external fun load(asr: ByteBuffer, vad: ByteBuffer): Long
    private external fun free(h: Long)
    private external fun decode(h: Long, pcm: FloatArray, beam: Int): ByteArray
    private var h = 0L

    private fun map(a: AssetManager, name: String): ByteBuffer = a.openFd(name).use { fd ->
        fd.createInputStream().use { it.channel.map(FileChannel.MapMode.READ_ONLY, fd.startOffset, fd.length) }
    }

    fun open(a: AssetManager) { if (h == 0L) h = load(map(a, "tiny-tr.tzf"), map(a, Models.VAD_ASSET)) }
    fun close() { if (h != 0L) { free(h); h = 0L } }

    /** live: ara metin; daha az işlemciyle, biraz daha az doğru. Zaman: sözcüğün ortası (+0,1: splitWords'ün geç işaretleme payı). */
    fun words(pcm: FloatArray, live: Boolean): List<Word> =
        String(decode(h, pcm, if (live) 1 else 0), Charsets.UTF_8).lines().filter { it.isNotEmpty() }
            .flatMap { l -> JSONArray(l).let { a -> (0 until a.length()).map { i -> a.getJSONObject(i).let { Word(it.getString("text"), ((it.getDouble("start") + it.getDouble("end")) / 2).toFloat() + 0.1f) } } } }
}
