// TinyASR C API'si (tinyasr.h) ile Tiny.kt arasındaki köprü.
#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include "tinyasr.h"

static void fail(JNIEnv *env, const char *msg) {
    (*env)->ThrowNew(env, (*env)->FindClass(env, "java/lang/IllegalStateException"), msg);
}

JNIEXPORT jlong JNICALL Java_com_kifa_transkript_Tiny_load(JNIEnv *env, jobject self, jobject asr, jobject vad) {
    char err[512] = "model okunamadı";
    void *a = (*env)->GetDirectBufferAddress(env, asr), *v = (*env)->GetDirectBufferAddress(env, vad);
    tinyasr_models *m = a && v ? tinyasr_load(a, (size_t) (*env)->GetDirectBufferCapacity(env, asr),
                                              v, (size_t) (*env)->GetDirectBufferCapacity(env, vad), err, sizeof err) : NULL;
    if (!m) fail(env, err);
    return (jlong) (intptr_t) m;
}

JNIEXPORT void JNICALL Java_com_kifa_transkript_Tiny_free(JNIEnv *env, jobject self, jlong h) {
    tinyasr_free((tinyasr_models *) (intptr_t) h);
}

// Satır başına bir JSON dizisi döner (UTF-8). beam 0: varsayılan (en doğru), 1: en hızlı.
JNIEXPORT jbyteArray JNICALL Java_com_kifa_transkript_Tiny_decode(JNIEnv *env, jobject self, jlong h, jfloatArray pcm, jint beam) {
    char err[512] = "tanıma başlatılamadı";
    tinyasr_file *f = tinyasr_file_new((tinyasr_models *) (intptr_t) h, "tr", (uint32_t) beam, err, sizeof err);
    if (!f) { fail(env, err); return NULL; }
    jfloat *x = (*env)->GetFloatArrayElements(env, pcm, NULL);
    if (!x) { tinyasr_file_free(f); return NULL; }
    tinyasr_file_push(f, x, (size_t) (*env)->GetArrayLength(env, pcm));
    (*env)->ReleaseFloatArrayElements(env, pcm, x, JNI_ABORT);
    tinyasr_file_finish(f);
    char *out = NULL;
    size_t n = 0;
    for (const char *s; (s = tinyasr_file_next(f)) != NULL;) {
        size_t k = strlen(s);
        char *p = realloc(out, n + k + 1);
        if (!p) break;
        out = p;
        memcpy(out + n, s, k);
        out[n + k] = '\n';
        n += k + 1;
    }
    tinyasr_file_free(f);
    jbyteArray r = (*env)->NewByteArray(env, (jsize) n);
    if (r && n) (*env)->SetByteArrayRegion(env, r, 0, (jsize) n, (const jbyte *) out);
    free(out);
    return r;
}
