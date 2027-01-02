# Teknoloji rehberi

Bu proje hangi dillerle yazıldı, hangi araçları kullanıyor, içinde hangi algoritmalar var ve kodu hangi sırayla okumalı?
Satır sayıları Aralık 2026'ya aittir. Projenin klasör düzeni için [Kod_Yapisi.md](Kod_Yapisi.md), TV'nin dili için
[TV_Protokolu.md](TV_Protokolu.md) dosyasına bakın.

## 1. Tek bakışta

SunGate, bilgisayarda çalışan bir **aracı sunucudur**. Telefon ya da tarayıcı "şunu aç" der; sunucu videoyu bulur,
TV'nin anlayacağı biçime çevirir ve TV'ye "şu adresi oynat" komutunu yollar. Videoyu TV sunucudan kendisi çeker.

```
Telefon / tarayıcı ──HTTP──►  Node.js sunucusu  ──UDP 9098 (şifreli komut)──►  TV kutusu
 (kumanda, panel)               │        ▲                                        │
                                │        └────────HTTP (video parçaları)──────────┘
                                ▼
                  FFmpeg (çevirme) · yt-dlp (adres bulma) · Chrome (sayfa açma)
```

## 2. Kurulum

`Baslat.bat` (macOS ve Linux'ta `mac-linux/`) eksikleri kendisi kurar; ayrıntısı [README](../README.md#kurulum-tek-tık) içinde.
Elle kurmak için: `npm ci`, sonra `npm start`, sonra tarayıcıda `http://localhost:3000`.

| Gerekli mi? | Program | Nerede aranır |
|---|---|---|
| Zorunlu | Node.js 18 veya üstü (testler için 24) | `PATH` |
| Zorunlu | FFmpeg (`ffprobe` ile birlikte) | `PATH` |
| YouTube ve benzeri siteler için | yt-dlp | Önce `vendor/`, sonra `PATH` |
| yt-dlp'nin tanımadığı sayfalar için | Chrome ya da Edge | Bilinen kurulum klasörleri; `PATH` gerekmez. Yoksa Puppeteer'ın indirdiği Chrome |

`.env` dosyası yoktur. Ayarlar `veri/config.json` içindedir; dosya ilk açılışta oluşur ve panelden değiştirilir. Geliştirirken işe
yarayan ortam değişkenleri: `PORT` (kapı numarası), `SUNGATE_DATA` (veri klasörünün yeri), `DEBUG` (ayrıntılı günlük),
`SUNGATE_BROWSER` (tarayıcının yolu).

> Aynı klasörden ikinci bir sunucu açmayın: açılışta `veri/hls_output` içindeki eski film parçaları silinir, oynayan film bozulur.
> Denemek için `SUNGATE_DATA` ile ayrı bir veri klasörü ve `PORT` ile ayrı bir kapı verin.

## 3. Diller

| Dil | Nerede | Yaklaşık satır |
|---|---|---|
| JavaScript (Node.js 24) | Sunucu: `server.js` ve `src/` (116 dosya) | 23.500 |
| JavaScript, HTML, CSS | Panel: `public/app.js`, `index.html`, `style.css` | 9.200 |
| JavaScript | Testler: `test/` | 10.600 |
| Java | Android uygulaması: `mobil/` | 3.900 |
| JavaScript, HTML, CSS | Android uygulamasının ekranları: `mobil/app/src/main/assets/` | 2.400 |
| JavaScript | Chrome / Edge eklentisi: `tarayici-eklentisi/` | 800 |
| Python | Yalnız yapay zekâ modellerini hazırlamak için: `scripts/*.py`. Program çalışırken gerekmez | 100 |
| Batch, VBScript, Shell | Tek tıkla başlatma: `Baslat.bat`, `mac-linux/` | az |

Panelde React ya da Vue gibi bir çatı yoktur; düz JavaScript'tir ve derleme adımı istemez. Dosyayı değiştirip sayfayı
yenilemek yeter.

## 4. Hazır araçlar ve kütüphaneler

**Dış programlar**

| Araç | Ne yapar |
|---|---|
| [FFmpeg](https://ffmpeg.org) | Bütün görüntü ve ses işi: çözme, boyutlandırma, netleştirme, altyazı yazma, kodlama |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | YouTube, Twitch, X gibi sitelerden videonun gerçek adresini bulur |
| Chrome / Edge | yt-dlp'nin tanımadığı sayfaları görünmez pencerede açıp videoyu yakalar |

**Node.js paketleri** (`package.json`, toplam 7 tane)

| Paket | Ne için |
|---|---|
| `express`, `cors` | Web sunucusu ve API |
| `puppeteer`, `puppeteer-extra`, `puppeteer-extra-plugin-stealth` | Tarayıcıyı koddan yönetmek |
| `torrent-stream` | Torrenti inerken oynatmak |
| `iptv-playlist-parser` | IPTV (M3U) listesini okumak |

Karekod, altyazı hizalama, ses tanıma gibi işler için paket kurulmadı; bunlar projede sıfırdan yazıldı (bölüm 7).

**İnternetten bilgi alınan servisler:** TMDB (film bilgisi), OpenSubtitles (altyazı), SponsorBlock (reklam atlama), AFAD ve
EMSC (deprem), Aladhan (namaz vakti), TCMB ve gold-api (döviz, altın), TheSportsDB (maç), Wikimedia Commons (fotoğraf),
Internet Archive (eski filmler).

## 5. Bir video TV'ye nasıl gider?

1. **İstek gelir.** Panel `POST /api/cast` çağırır → [CastService.js](../src/services/CastService.js) isteği denetler.
2. **Kaynak çözülür.** [sources/](../src/services/sources/) altındaki üç sınıftan biri seçilir: bilinen site (yt-dlp), bilinmeyen
   sayfa (görünmez tarayıcı) ya da doğrudan video / dosya.
3. **En ucuz yol seçilir.** TV dosyayı açabiliyorsa olduğu gibi gider. Yalnız kabı uymuyorsa görüntü kopyalanır.
   O da olmazsa yeniden kodlanır. Kopyalama kaliteyi hiç bozmaz ve işlemciyi yormaz.
4. **FFmpeg çalışır.** Komutu [TranscodeEngine.js](../src/TranscodeEngine.js) kurar. Hedef: H.264 görüntü, AAC ses.
5. **Yayın hazırlanır.** Film parçalara bölünür (HLS), canlı yayın tek sürekli akış olarak verilir (MPEG-TS).
6. **TV'ye komut gider.** [NetworkUtils.js](../src/NetworkUtils.js) şifreli UDP paketi yollar, TV adresi açar.

**Ekran kartı yoksa ne olur?** Sunucu açılırken her kodlayıcıyı kısa bir denemeyle sınar. Seçilen çalışmıyorsa işlemciye geçer ve günlüğe yazar.

| Bilgisayar | Kodlama | Çözme | Maçta ara kare üretme |
|---|---|---|---|
| NVIDIA kart | NVENC (Ayarlar'dan seçilirse) | Ekran kartı | Var (uygun FFmpeg 9.1+ sürümüyle) |
| Intel | Quick Sync (Ayarlar'dan seçilirse) | İşlemci | Yok |
| AMD ya da yalnız işlemci | İşlemci (`libx264`) | İşlemci | Yok |

İşlemciyle de her şey çalışır; fark hız ve ısınmadır. AMD kartların kodlayıcısı (AMF) desteklenmez.

## 6. Bilmen gereken kavramlar

| Kavram | Kısaca |
|---|---|
| **Codec** (H.264, H.265) | Görüntüyü sıkıştırma yöntemi. Kutu H.264 açar; H.265, "Cihaz testi"nde açıldığı onaylanmadıkça H.264'e çevrilir |
| **Kap** (MP4, MKV, TS) | Görüntü, ses ve altyazıyı bir arada tutan dosya biçimi |
| **Anahtar kare** | Tek başına çözülebilen tam kare. Aradaki kareler yalnız farkı taşır; bu yüzden film ancak anahtar kareden başlayabilir |
| **HLS** (`.m3u8`) | Videoyu birkaç saniyelik parçalara bölüp parçaların listesini vermek |
| **Bit hızı** | Saniyede harcanan veri. Fazlası netlik, ama kutunun ve Wi-Fi'nin bir tavanı var |
| **NVENC** | NVIDIA ekran kartının içindeki video kodlama devresi; işlemciyi boşaltır |
| **UDP / HTTP** | UDP: küçük, onaysız, hızlı paket (kumanda). HTTP: güvenilir aktarım (video) |

## 7. Algoritmalar

### Görüntü

**Netleştirme: Lanczos + CAS** · `enhanceParts`, [TranscodeEngine.js](../src/TranscodeEngine.js)\
*Görüntü yeniden kodlanırken · küçük ya da bulanık kare → TV boyunda net kare*\
Lanczos, yeni pikseli komşularının ağırlıklı toplamından (sinc eğrisi) hesaplar; basit büyütmeden daha keskindir. AMD'nin CAS
yöntemi ise her noktada çevredeki kontrasta bakar: zaten keskin kenara az, bulanık yere çok dokunur, böylece kenarlarda
beyaz hale oluşmaz. Yalnız parlaklık kanalına uygulanır. Ölçülen kazanç: 360p kaynakta VMAF 76 → 84.

**HDR → SDR renk çevirme: BT.2390 + 3B renk tablosu** · [HdrTonemap.js](../src/HdrTonemap.js)\
*HDR filmde · geniş renkli kare → TV'nin gösterebildiği renkler*\
HDR filmin parlak yerleri TV'nin sınırına yumuşak bir eğriyle sıkıştırılır. Hesap her piksel için tekrarlanmaz: 33×33×33'lük
bir tabloya bir kez yazılır, FFmpeg yalnız tabloya bakar. Pahalı hesabı önceden yapıp saklama fikrine iyi bir örnektir.

**Ara kare üretme: optik akış** · `frucFilter`, [TranscodeEngine.js](../src/TranscodeEngine.js)\
*Akıcı maç kipinde · 25 kare/sn → 50 kare/sn*\
Maçlarda iki kare arasında nesnelerin nereye gittiği hesaplanır ve araya yeni kare çizilir. Hesabı NVIDIA kartı yapar.

**Siyah şerit bulma** · [BlackBars.js](../src/BlackBars.js)\
*Film açılırken · birkaç örnek kare → kırpma alanı*\
Filmin birkaç yerinden örnek alınır, görüntü olan alanların **birleşimi** tutulur. Böylece tek karanlık sahne yüzünden film kesilmez.

### Ses ve yapay zekâ

**Altyazıyı sese hizalama: FFT ile çapraz ilinti** · [SubSync.js](../src/SubSync.js)\
*"Altyazıyı sese hizala"ya basınca · film sesi + altyazı → kayma (saniye) ve hız oranı*\
Filmin sesi 50 ms'lik "konuşma var / yok" dizisine, altyazı da "yazı var / yok" dizisine çevrilir. İki dizi birbiri üstünde kaydırılıp en çok
örtüştükleri yer aranır. Tek tek denemek O(n²) sürerdi; FFT ile O(n log n) olur. Kare hızı farkları (23,976 ↔ 25 gibi) için 7 oran denenir.

**Konuşma algılama: Silero VAD** · [SileroVad.js](../src/SileroVad.js)\
*Altyazı hizalanırken · 32 ms ses → konuşma olasılığı (0–1)*\
Küçük bir sinir ağı: STFT → 4 evrişim katmanı → LSTM → 0–1 olasılık. Hazır çalıştırıcı kullanılmadı, matematiği JavaScript ile yazıldı.
Yapay zekânın içini görmek için projedeki en iyi dosyadır (244 satır).

**Maç algılama: YAMNet + lojistik bağlanım** · [Yamnet.js](../src/Yamnet.js), [MatchDetect.js](../src/MatchDetect.js)\
*Canlı kanalda aralıklarla · ~10 sn ses → maç / maç değil*\
Google'ın YAMNet ağı (MobileNet v1) sesi 521 türe ayırır: tezahürat, konuşma, müzik… Bizim eğittiğimiz küçük model bunlardan
"maç mı?" kararını verir. Karar son 5 örneğin 4'üne bakar; tek yanlış örnek yayını oynatmaz (histerezis).

**Dizi jeneriğini bulma: ses parmak izi (Haitsma–Kalker)** · [IntroDetect.js](../src/IntroDetect.js)\
*Dizi bölümü açılınca · iki bölümün sesi → intronun başı ve sonu*\
Sesin 33 frekans bandındaki enerji değişiminden, yaklaşık her 93 ms için 32 bitlik bir iz çıkar. İki bölümde ortak olan 15–150 saniyelik parça introdur.
Shazam benzeri uygulamalarla aynı aileden bir fikirdir. İzler bit farkıyla (Hamming uzaklığı) karşılaştırılır.

### Yayın ve ağ

**İstendikçe üretilen film** · [VodHls.js](../src/VodHls.js)\
*Süresi belli videoda · TV'nin istediği parça numarası → o birkaç saniyelik video*\
TV'ye baştan filmin tamamının listesi verilir ama parçalar istendiğinde kodlanır. TV ileri sararsa FFmpeg o parçadan yeniden başlar.

**Siteyi yormadan yeniden deneme: katlanan bekleme** · [HlsRelay.js](../src/HlsRelay.js)\
*Film sitesinin HLS yayınında · 429 / 503 hatası → biraz geç gelen ama eksiksiz parça*\
Site "çok hızlısın" (429) derse, istediği süre kadar ya da her seferinde iki katına çıkan aralıklarla (1, 2, 4… sn) beklenir. Aynı anda en fazla 2 istek gider.

**Geri basınç** · [RangeRelay.js](../src/RangeRelay.js), [MultiView.js](../src/MultiView.js)\
*Alıcı kaynaktan yavaşken · dolan tampon → duraklatılan kaynak*\
Alıcı yavaşlarsa gönderici de yavaşlar; veri bellekte birikmez. Çoklu ekranda 50 kare hazırsa o kanalın çözücüsü bekletilir.

**Kesintisiz kanal** · [LiveChannel.js](../src/LiveChannel.js), [SegmentStream.js](../src/SegmentStream.js)\
*Zaman makinesi ve yarışmada · ayrı videolar → tek sürekli yayın*\
Zaman makinesi ve yıl yarışması, ayrı ayrı kodlanan videoların zaman damgalarını uç uca ekler; TV tek bir yayın görür.

**Telefonla TV'yi eşleme** · [PhoneAudio.js](../src/PhoneAudio.js), `public/app.js`\
*"Kulaklıkla dinle"de · iki konum arasındaki fark → çalma hızı*\
"Kulaklıkla dinle"de telefon geride kalınca ses atlatılmaz, hızı en fazla %8 değiştirilir. Öne geçerse kısa süre bekler; fark büyükse ses yeni yerden istenir.

### Diğer

| İş | Yöntem | Dosya |
|---|---|---|
| Karekod üretme | GF(256) üzerinde Reed–Solomon hata düzeltme, 8 maskeden en az cezalısı | [QrCode.js](../src/QrCode.js) |
| Replik arama | Türkçe harfleri sadeleştirme, ek toleransı, 1 harf yanlış payı | [SceneSearch.js](../src/SceneSearch.js) |
| Film önerisi | İzlenen filmlerden gelen ağırlıklı oy; listede geride kalanın oyu düşer | [Recommender.js](../src/Recommender.js) |
| Deprem uzaklığı | Haversine (küre üstünde iki nokta arası); büyüklük arttıkça geniş alan | [QuakeWatch.js](../src/QuakeWatch.js) |
| Yarışma puanı | Üstel azalma: `1000 · e^(−fark/7)` | [YearGame.js](../src/YearGame.js) |
| Altyazı bulma | Dosya parmak izi: boyut + ilk ve son 64 KB | [OpenSubtitles.js](../src/OpenSubtitles.js) |
| Bilgisayarı uyandırma | Wake-on-LAN sihirli paketi | `mobil/…/PcLink.java` |

## 8. Veriler nerede durur?

Veritabanı yoktur. Kalıcı her şey `veri/` klasöründeki **JSON dosyalarındadır** ve GitHub'a gönderilmez. Tek ev, az veri ve tek
sunucu için bu yeterlidir; dosyalar elle açılıp okunabilir ve kopyalanarak yedeklenir.

| Dosya | İçinde ne var |
|---|---|
| `config.json` | Ayarlar, API anahtarları (düz metin) |
| `guvenlik.json` | Panel şifresinin tuzlu özeti (şifre konmuşsa) ve yer iminin anahtarı |
| `resume.json`, `watched.json`, `stats.json` | Kaldığın yer, izlenenler (öneriler buna bakar), istatistik |
| `queue.json`, `favorites.json`, `schedules.json` | İzleme sırası, favoriler, zamanlı yayınlar |
| `intro.json`, `epg-cache.json`, `tmdb-cache.json` | Önbellek; silinirse yeniden oluşur |
| `kayitlar/`, `uploads/`, `hls_output/` | Kayıtlar, telefondan gelenler, geçici film parçaları |

Ayarlar, favoriler ve şifre gibi dosyalar önce `.tmp` olarak yazılıp sonra adı değiştirilir: elektrik yazma sırasında kesilirse eski dosya
sağlam kalır. Bir önceki hali `.bak` olarak durur; dosya yine de bozulursa açılışta oradan geri alınır
([JsonFile.js](../src/JsonFile.js)). O an oynayan yayın yalnız bellektedir; filmin konumu ise 30 saniyede bir diske yazılır.

## 9. Bir şey bozulunca

**Hata nasıl gösterilir?** Ham hata [ApiError.js](../src/ApiError.js) içindeki `explainError` ile çevrilir. Panel her zaman aynı dört bilgiyi alır:
ne oldu (`error`), ne yapmalı (`hint`), kod (`code`), teknik ayrıntı (`detail`).

| Olay | Program ne yapar |
|---|---|
| Film sırasında internet kopar | Hazır parçalar oynar; bağlantı 3 saniyede bir denenir, gelince film aynı yerden sürer. TV'nin isteği en çok 60 saniye bekletilir |
| Canlı yayın koptu ya da FFmpeg çöktü | TV bağlantısı açık kalır; giderek uzayan aralıklarla (en çok 5 sn) 30 kez yeniden bağlanır |
| Filmde FFmpeg durdu | TV'nin istediği parçadan yeniden başlatılır |
| YouTube adresi öldü (403) | yt-dlp'den yeni adres alınır |
| YouTube bot doğrulaması istedi | Panelde `YTDLP_BOT_CHECK` ve "motoru güncelle" önerisi çıkar |
| Ekran kartı kodlayıcısı çalışmıyor | İşlemciye geçilir |
| Sunucu çöktü | Arka plan kipinde [bekçi](../scripts/bekci.js) 2, 4, 8… en çok 30 sn bekleyip yeniden başlatır |

**Günlük nerede?** Son 500 kayıt bellekte durur; paneldeki **Günlük** düğmesi bunları gösterir. Hepsi, ayrıntılarıyla (hata yığını, FFmpeg
komutları ve hızı, istekler), `veri/logs/gunluk-TARİH.log` dosyalarına da yazılır ([LogFile.js](../src/LogFile.js); 14 gün, en çok 150 MB) ve
panelde **Günlük › Geçmiş** ile aranır. Arka plan kipinde konsol çıktısı ayrıca `sunucu.log` dosyasındadır (Node'un kendisi çökerse nedeni burada).

**Takılmanın nedeni:** `FFMPEG` satırlarında `speed=` 1x'in altındaysa bilgisayar yetişemiyordur; `HTTP error` / `Kaynak koptu` varsa sorun
sitededir; `TV ağdan kayboldu` varsa Wi-Fi'dadır; `sn takıldı` varsa bilgisayar meşguldür.

**Hata ayıklama sırası:** Günlük'te kırmızı satırı bul → köşeli parantezdeki modül adına bak (`[FFMPEG]`, `[SECURITY]`…) →
**Ayarlar › Sistem durumu**'ndan araçları denetle → yetmezse sunucuyu `DEBUG=1` ile aç.

## 10. Süreçler nasıl temizlenir?

Sunucu her video için ayrı FFmpeg açar; kapanınca bunların arkada kalmaması gerekir.

- **Normal kapanış:** Kapatma sinyali gelince önce konum ve istatistik diske yazılır, sonra çıkılır; çıkarken FFmpeg'ler kapatılır.
- **Alt süreçler:** `killTree` ([Processes.js](../src/Processes.js)) Windows'ta bütün süreç ağacını kapatır. Bazı kurulumlarda `ffmpeg` asıl programı başlatan
  küçük bir aracıdır; yalnız aracı kapatılsa asıl FFmpeg çalışmayı sürdürürdü.
- **TV izlemeyi bırakınca:** [TvPresence.js](../src/services/TvPresence.js) TV'nin gittiğini anlar; FFmpeg, film oturumu ve torrent durur.
- **Ani kapanış (elektrik, zorla kapatma):** Bir sonraki açılışta boşta ekranın yetim FFmpeg'i bulunup kapatılır, eski parçalar silinir.
- **Tarayıcı:** Sayfa taraması bitince, hata olsa bile `finally` içinde kapatılır.

## 11. Güvenlik

| Konu | Yöntem |
|---|---|
| Başka sitenin gizlice istek yollaması | `Origin`, `Sec-Fetch-Site` ve `Referer` başlıklarına bakılır; panel başka sitenin çerçevesinde açılmaz |
| İnternetteki ağ klasörü (`\\site.com\x`) | Açılmaz: Windows bağlanmayı denerken oturum özetini karşıya yollar. Evdeki NAS serbesttir |
| Günlükteki IPTV hesabı | Kullanıcı adı ve şifre `***` olarak yazılır |
| Panel şifresi | scrypt + rastgele tuz; şifrenin kendisi hiçbir yerde durmaz |
| Misafir oturumu, dosya adresleri | HMAC-SHA256 imzası: adres değiştirilirse geçersiz olur |
| Şifre ve imza karşılaştırma | Sabit süreli karşılaştırma (`timingSafeEqual`), süreden tahmin edilemez |
| Dışarıdan erişim | Yalnız ev ağı; `Host` başlığı da denetlenir (DNS rebinding). Tünelden (ngrok, Cloudflare…) gelen istek reddedilir; başlık eklemeyen düz TCP tüneli ayırt edilemez, kullanılmamalı |
| Şifreyi değiştirme / kaldırma | Başka cihazdan yapılırken mevcut şifre de istenir |
| SponsorBlock gizliliği | Video kimliği değil, SHA-256 özetinin ilk 4 harfi gönderilir |

**Kim ne yapabilir?** Panel şifresi isteğe bağlıdır ve başta kapalıdır.

| Kim | Şifre kapalıyken | Şifre açıkken |
|---|---|---|
| Bu bilgisayar | Her şey | Her şey |
| Ev ağındaki telefon | Her şey, `POST /api/cast` dahil | Önce giriş ister (yoksa `401`) |
| Misafir (karekodla) | Zaten her şey açık | Yalnız duraklat, ses ve izin verilirse favori kanallar |
| Başka bir web sitesi | Hiçbir şey. Yer imi, içindeki anahtarla `/api/cast`'e internet linki gönderebilir | Aynı |
| Ev ağı dışı | `403` | `403` |

**Evde misafir ya da güvenmediğin bir cihaz varsa Ayarlar › Güvenlik'ten şifre koy.** Bilgisayardaki dosyaları başka bir site hiçbir durumda açtıramaz.

**İstek sınırı:** Yanlış şifrede vardır: 5 hatadan sonra adres başına 30 sn'den başlayıp 15 dk'ya kadar katlanan bekleme. Diğer uçlarda genel bir sınır yoktur; TV film izlerken
sürekli parça istediği için kör bir sınır yayını keserdi.

TV'ye giden komutlardaki XOR yöntemi ([Crypto.js](../src/Crypto.js)) **gerçek bir şifreleme değildir**: anahtar paketin içinde gider.
Kutunun kendi protokolü böyle olduğu için kullanılır, güvenlik sağlamaz.

## 12. Kodun düzeni ve testler

- **Katmanlar:** `routes` (API ucu) → `services` (iş kuralı) → `src/*.js` (alan modülleri). Bağımlılık tek yönlüdür.
- **Bağımlılık enjeksiyonu:** Hizmetler ihtiyaçlarını dışarıdan alır ([AppContext.js](../src/core/AppContext.js)). Bu sayede testte gerçek TV yerine sahtesi takılır.
- **Worker iş parçacığı:** Yapay zekâ hesapları, büyük IPTV listeleri ve TV rehberi ([HeavyJobs.js](../src/HeavyJobs.js)) ayrı iş parçacığında çalışır; panel ve TV'ye giden yayın donmaz.
- **Sıkıştırılmış cevaplar:** Telefona giden büyük listeler gzip ile küçülür ([JsonGzip.js](../src/JsonGzip.js); 15 bin kanalda 1,9 MB → 0,17 MB).
- **Testler:** 75 dosya, 500'den fazla test. Node'un kendi test aracıyla çalışır: `npm test`. GitHub her gönderimde bunları Windows'ta ve Linux'ta yeniden çalıştırır. Linux'ta FFmpeg de kurulur, gerçek FFmpeg isteyen testler orada atlanmaz.

## 13. En çok nerede bozulur?

Kod değişmese de bozulabilen yerler, dış dünyaya bağlı olanlardır. Sorun çıkınca bu sırayla bak:

1. **YouTube açılmıyor:** Neredeyse her zaman yt-dlp eskimiştir. `Islemler.bat` › "YouTube motorunu güncelle". Kod: [MediaExtractor.js](../src/MediaExtractor.js),
   [MediaSiteSource.js](../src/services/sources/MediaSiteSource.js).
2. **Bir film sitesi açılmıyor:** Site sayfasını değiştirmiş ya da botu tanımıştır. Önce tarayıcı eklentisiyle dene. Kod: [VideoSniffer.js](../src/VideoSniffer.js),
   [PageSource.js](../src/services/sources/PageSource.js), eklentide `tarayici-eklentisi/detect.js`.
3. **X canlı yayın takibi:** X'in sayfa yapısına bağlıdır. Kod: [XLiveSearch.js](../src/XLiveSearch.js).
4. **Boşta ekranda bir bilgi eksik:** İlgili ücretsiz servis (kur, namaz vakti, maç) değişmiştir. Kod: [AmbientFeeds.js](../src/AmbientFeeds.js).

Buna karşılık `QrCode.js`, `SileroVad.js`, `Yamnet.js` ve `SubSync.js` dışarıya bağlı değildir. Standartları ve model dosyaları sabit olduğundan kendiliğinden bozulmazlar.

## 14. İnceleme sırası

Kolaydan zora. Her adımda dosyanın en üstündeki açıklamayı oku, sonra `test/` içinde aynı konunun testine bak:
testler kodun ne yapması gerektiğini en kısa yoldan gösterir.

1. [Crypto.js](../src/Crypto.js): TV'ye giden paket nasıl hazırlanıyor? Küçük ve kendi başına anlaşılır.
2. [QueueRoutes.js](../src/routes/QueueRoutes.js) ve [QueueService.js](../src/services/QueueService.js): bir özelliğin uçtan servise yolu.
3. [CastService.js](../src/services/CastService.js) → [CastPipeline.js](../src/services/CastPipeline.js): projenin ana yolu.
4. [SceneSearch.js](../src/SceneSearch.js) ve [QuakeWatch.js](../src/QuakeWatch.js): anlaşılması kolay algoritmalar.
5. [VodHls.js](../src/VodHls.js): video yayını nasıl çalışır?
6. [SubSync.js](../src/SubSync.js): FFT'nin gerçek bir işe yaradığı yer.
7. [SileroVad.js](../src/SileroVad.js): bir sinir ağının içi.
8. [TranscodeEngine.js](../src/TranscodeEngine.js): en uzun ve en karmaşık modül, sona bırak.

**Araştırırken aranacak kelimeler:** "Node.js Express REST API", "HLS m3u8 explained", "FFmpeg filter graph", "H.264 keyframe GOP",
"cross-correlation FFT", "audio fingerprinting", "Reed-Solomon QR code", "voice activity detection", "tone mapping BT.2390",
"contrast adaptive sharpening".
