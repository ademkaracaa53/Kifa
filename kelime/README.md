# eFAM English

Kişisel kullanım için İngilizce kelime öğrenme uygulaması (PWA). Telefona “Ana ekrana ekle” ile kurulur, internetsiz çalışır, ilerleme yalnızca cihazda saklanır.

- **5.298 kelime**, CEFR seviyelerine göre: A1 892 · A2 799 · B1 1026 · B2 1452 · C1 1129. Her kelimede Türkçe anlam, tür ve örnek cümle var.
- **Aralıklı tekrar (Leitner kutuları):** tekrarlar 1 → 3 → 7 → 16 → 35 gün arayla gelir. 35 günlük son sınavı da geçen kelime “öğrenildi” sayılır ve bir daha sorulmaz. Yanlış cevap kelimeyi 2 kutu geri gönderir.
- **Soru türleri kutuya göre zorlaşır:** çoktan seçmeli (EN→TR, TR→EN) → cümlede boşluğa uyan kelimeyi seç → eksik harfleri tamamla → boşluk doldurma (yazarak) → İngilizcesini elle yaz.
- **Dinleme sorusu:** kelime sesli okunur, duyduğunu yazarsın (3. ve 4. kutuda; normal ve yavaş dinleme).
- **Seviye testi ve “Bildiklerimi ayıkla”:** test her seviyeden 8 kelime sorar, uygun başlangıç seviyesini önerir. Ayıklamada “Biliyorum” dediğin kelime öğrenildi sayılır.
- **Zor kelimeler:** en az 2 kez yanlış yapılan kelimelerle pratik turu (tekrar takvimini değiştirmez).
- **Kendi kelimelerin ve anlam düzeltme:** Kelimeler sekmesinden eklenir/düzenlenir, yedeğe dahildir.
- **Yedek hatırlatıcı:** haftada bir; telefonda paylaşım menüsüyle Drive/Dosyalar’a kaydedilir.
- **Takip:** öğrenildi / öğreniliyor / yeni sayıları, seviye ilerlemesi, kutu dağılımı, son 14 gün, önümüzdeki 7 günün tekrar yükü, seri, toplam çalışma süresi ve son 30 günde öğrenilen kelime grafiği.

## Kelime listesi
`data/A1.txt` … `data/C1.txt`, satır başına bir kelime:

```
kelime|tür|Türkçe anlam|Örnek cümle, [boşlukta sorulacak biçim] köşeli parantez içinde.
```

## Sürüm numarası
Biçim `BÜYÜK.ORTA.KÜÇÜK` (ör. 1.4.1). Numara logonun yanında görünür, sürüm notları ☰ menüsündedir.

- **Büyük:** köklü değişiklik (yapı ya da veri biçimi değişir)
- **Orta:** yeni özellik
- **Küçük:** düzeltme ve ufak ayar

Her güncellemede üç yeri birlikte değiştir: `index.html` içindeki `APP_VERSION` ve `CHANGELOG`, `sw.js` içindeki `VERSION` (`kelime-v` + aynı numara). Böylece telefonlar yeni sürümü alır.

## Android APK
`kelime-android/` klasörü, aynı web uygulamasını APK içinde internetsiz açan küçük bir Android kabuğu. `kelime/` her değiştiğinde GitHub Actions (“eFAM English APK”) APK'yı yeniden derler. Ana daldaki derleme şu adrese konur:

https://github.com/ademkaracaa53/Kifa/releases/download/efam-english-latest/eFAM-English.apk

APK sürüm adı `APP_VERSION`'dan okunur. Seslendirme Android'in kendi sesiyle, yedek paylaşma menüsüyle yapılır. APK'daki ilerleme tarayıcıdaki sürümden ayrıdır; taşımak için yedek al ve diğerine yükle.
