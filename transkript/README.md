# eFAM Transkript

Toplantı, konferans ve sunumlarda konuşmayı **noktalamalı, akan metne** çeviren ve **konuşmacıları ayıran** tarayıcı uygulaması. Sunucu ya da ücretli API gerekmez; her şey kullanıcının cihazında çalışır, ses hiçbir yere gönderilmez. Mikrofon için sayfanın `https` üzerinden açılması gerekir (GitHub Pages uygundur).

## Motorlar
- **Türkçe · TinyASR (varsayılan, telefonda da):** `tiny.worker.js`, Telegram'ın [TinyASR](https://github.com/dkaraush/tinyasr) modelini (Apache-2.0) kendi WebAssembly sürümüyle çalıştırır. Dosyaları `tiny/` klasöründe (~35 MB, bir kez iner). Yalnızca Türkçe: başka dilde ve İngilizceden çeviride kendiliğinden Nemotron, telefonda ve zayıf bilgisayarda Whisper kullanılır.
- **Anlık · NVIDIA Nemotron:** `nemo.worker.js`, Nemotron 3.5 streaming 0.6B (int8, ~650 MB, bir kez iner) modelini onnxruntime-web ile tarayıcıda akışlı çalıştırır; metin konuşurken ~0,5 sn'de bir büyür. En az 4 çekirdek ister, telefonda sunulmaz.
- **Whisper (bu cihazda):** Whisper tarayıcıda çalışır, ses dışarı çıkmaz.
- **Bulut · Cloudflare:** konuşma parçaları kendi Cloudflare Worker'ınıza gider, Whisper large-v3-turbo ile çevrilir (kurulum: `cloudflare/README.md`). Konuşma algılama ve konuşmacı ayrımı yine cihazda yapılır.

## Nasıl çalışır
1. **Ses alma:** canlı modda mikrofon (AudioWorklet), dosya modunda ses/video dosyası 16 kHz monoya çevrilir.
2. **Bölütleme (`engine.js` → `Segmenter`):** Silero VAD (`silero_vad.onnx`, MIT; sayfada onnxruntime-web ile) konuşmayı bulur, sesi kısa duraklamalardan cümlelere ayırır (en fazla ~14 sn; akışlı motorda 12 sn'den sonra ilk kısa duraklama, en çok 30 sn). Silero yüklenemezse ses enerjisine bakılır.
3. **Metne çevirme (`worker.js`):** her parça [Whisper](https://github.com/openai/whisper) ile [transformers.js](https://github.com/huggingface/transformers.js) üzerinden yazıya dökülür. Whisper noktalama ve büyük harfleri kendisi koyar. “Otomatik” dil seçeneğinde her parça için yalnızca Türkçe ve İngilizce puanları karşılaştırılır.
4. **Konuşmacı ayrımı (`speaker.worker.js`):** ses izi [WeSpeaker CAM++](https://github.com/wenet-e2e/wespeaker) (`speaker.onnx`, 28 MB, Android'le aynı model) ile çıkarılır. Konuşma parçası önce kişi değişimlerinden bölünür (`turns`): art arda 1,5 sn'lik pencerelerin ses izi benzemiyorsa en yakın sessiz andan kesilir. TinyASR ve Nemotron'da metin sözcük zamanlarına göre dağıtılır, diğer motorlarda her bölüm ayrı çevrilir.
   - *Canlı karar* (`Speakers.assign`): benzerlik eşiği + belirsiz bölgede en yakın kişi, önceki konuşmacıya öncelik; 2 sn'den kısa cümle yeni konuşmacı açamaz.
   - *Toplu yeniden düzenleme* (`recluster`): en benzer gruplar, benzerlik eşiğin altına inene kadar (kişi sayısı verildiyse o kadar kayda değer grup kalana kadar) birleşir; tek cümlelik/çok küçük gruplar en yakın kişiye katılır. Canlı kayıtta her 8 cümlede bir ve durdurunca, dosyada bitince kendiliğinden çalışır (elle konuşmacı değiştirildiyse çalışmaz; “Konuşmacıları düzenle” düğmesiyle istenebilir).
   - Ayar: Toleranslı / Normal / Hassas (eşik 0,32 / 0,40 / 0,48; canlı kararda +0,1). Ses izleri 8 bit sıkıştırılarak saklanır.
5. **Metin:** aynı konuşmacının cümleleri tek paragrafta birleşir. Whisper'ın sessizlikte uydurduğu bilinen kalıplar (“Altyazı M.K.” vb.) süzülür.

Konuşmacı adına tıklayınca: başka konuşmacıya atama, yeni konuşmacı, yeniden adlandırma (ör. “Ahmet”) ya da bir konuşmacının tümünü başkasına aktarma.

## Hız
- **Ekran kartı (WebGPU):** varsa kullanılır. Telefonda yalnızca Hızlı/Dengeli modellerde açılır; hata verirse kendiliğinden işlemciye (WASM) geçilir ve bu hatırlanır.
- **Çok çekirdek:** GitHub Pages COOP/COEP başlıklarını göndermediği için [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) (MIT) sayfayı “cross-origin isolated” yapar; WASM 4 çekirdeğe kadar paralel çalışır. İlk ziyarette sayfa bir kez kendiliğinden yenilenir.
- **Ara metin:** cihaz boştayken, süren konuşmanın o ana kadarki kısmı da çevrilip gri olarak gösterilir; cümle bitince kesin metin gelir.
- Cümle sonu için 0,6 sn sessizlik beklenir. Konuşmacı ses izi en çok 6 sn'lik kısımdan çıkarılır. “Otomatik” dilde dil her 4 cümlede bir yeniden algılanır.

## Dışa aktarma
TXT (UTF-8) ve PDF ([pdfmake](https://github.com/bpampuch/pdfmake), Türkçe karakterler tam). Biçim:

```
Konuşmacı 1: Merhaba, hoş geldiniz. Bugün bütçeyi konuşacağız.

Konuşmacı 2: Teşekkürler. Ben ilk olarak…
```

## Dosyalar
- `index.html` — arayüz, mikrofon, iş kuyruğu, dışa aktarma
- `engine.js` — modelden bağımsız mantık (bölütleme, yeniden örnekleme, konuşmacı gruplama, metin temizliği)
- `tiny.worker.js`, `tiny/` — TinyASR (Türkçe): WebAssembly, model ve lisansı
- `nemo.worker.js` — NVIDIA Nemotron akışlı tanıma (kodlayıcı önbelleği, RNN-T çözücü)
- `speaker.worker.js` — konuşmacı ses izi ve kişi değişimi
- `fbank.js` — iki çalışanın ortak log-mel özellikleri
- `test.js` — bölütleme ve konuşmacı gruplama denetimi (`node transkript/test.js`)
- `worker.js` — Whisper modelleri (Web Worker)
- `coi-serviceworker.js` — çok çekirdek için gerekli başlıkları ekleyen service worker (MIT, değiştirilmedi)
- Kütüphaneler sabit sürümle jsDelivr'den yüklenir: `@huggingface/transformers@4.3.2`, `pdfmake@0.2.20`, `onnxruntime-web@1.22.0`.

## Model seçimi
| Ayar | Model | Not |
|---|---|---|
| Hızlı | whisper-tiny | zayıf telefonlar |
| Dengeli | whisper-base | WebGPU yoksa varsayılan |
| Doğru | whisper-small | WebGPU varsa varsayılan |
| En doğru | whisper-large-v3-turbo | güçlü ekran kartı gerekir |

Canlı modda cihaz yetişemezse sırada bekleyen parça sayısı gösterilir; daha hızlı bir ayar seçin.

## Ölçümler
FLEURS test kayıtları (okunan haber metni) toplantı gibi arka arkaya dizilip ses kısılarak (RMS ~0,003) ölçüldü; kelime hata oranı, sherpa-onnx int8 modelleriyle, bulut makinesinde:

| Türkçe, kısık ses | Kelime hatası |
|---|---|
| Enerji VAD + whisper-base (eski web) | %91 |
| Silero + whisper-base | %35 |
| Silero + whisper-small | %21 (küçük örneklem, 112 kelime) |
| Silero + Nemotron | %16 (433 kelime) |

Uzaklık ölçümü (14 Türkçe cümle, 155 kelime, yapay yankı; TinyASR + yeni Silero, Chromium'da): yakın %5, uzak %21, çok uzak %32. Aynı uzak seste Nemotron ~%78.

Nemotron 560 ms, 4 çekirdekli makinede tarayıcıda gerçek zamanın ~0,6 katı sürede işler. 160 ms'lik sürümü yaklaşık 3 kat işlemci ister, bu yüzden kullanılmadı.

Konuşmacı ayrımı: 13 farklı kişinin (dil × cinsiyet) FLEURS kayıtlarından kurulan, 1–5 kişilik, 0,1–1 sn arayla söz değişen 30 yapay toplantı (üst üste konuşma yok; aynı dil ve cinsiyetten kişiler gerçekte daha zor ayrılır):

| | Yanlış kişiye yazılan süre | Doğru kişi sayısı |
|---|---|---|
| Eski Android (ResNet34, cümle bölünmeden) | %35,6 | 9/30 |
| Yeni (CAM++, kişi değişiminden bölme, yeni gruplama) | %2,9 | 29/30 |

Android'in işlemci yükü (3 iş parçacığı, bulut makinesinde, 1 sn ses için): 0,64 → 0,40 çekirdek-saniye. Farkın çoğu, onnxruntime iş parçacıklarının boşta dönerek beklemesinin kapatılmasından gelir. Telefonda ölçülmedi.
