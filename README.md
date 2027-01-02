# UCast Bridge

**Türkçe** · [English](README.en.md)

[![Tests](https://github.com/ridvansevik/ucast-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/ridvansevik/ucast-bridge/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![Node.js 18+](https://img.shields.io/badge/node-18%2B-339933)

**UCast alıcılı TV kutunuza bilgisayardan ya da telefondan her şeyi gönderin:** web videoları, canlı yayınlar, IPTV, bilgisayardaki filmler ve uydu kanalları. Gerekirse görüntü anında dönüştürülür, altyazı eklenir, TV kumanda edilir.

Artık desteklenmeyen **UCast** telefon uygulamasının yerine yazıldı; UCast alıcısı olan TV kutuları ve uydu alıcılarıyla çalışır. Bilgisayarda çalışan bir paneldir (uygulamanın adı **SunGate Cast**): tarayıcıdan (bilgisayar veya telefon) video, IPTV, yerel dosya ve uydu kanalı gönderir, TV'yi kumanda eder.

### Öne çıkanlar

- 🎬 **Her şeyi gönderin:** YouTube, Twitch, X ve Vimeo linkleri, doğrudan yayın adresleri, bilgisayardaki filmler, telefondan yüklenen fotoğraf ve videolar
- 📺 **IPTV:** M3U listeleri, Xtream Codes hesapları, TV rehberi, favoriler
- 🔁 **Canlı yayın takibi:** izlenen yayın bitince X'te sıradaki canlı yayına kendiliğinden geçer
- 💬 **Altyazı ve kaldığın yer:** gömülü / dış / OpenSubtitles altyazıları, kaldığı yerden devam, intro atlama, sonraki bölüm
- 📱 **Her yerden kumanda:** Android uygulaması, Chrome / Edge eklentisi, telefonun tarayıcısı
- 🔒 **Kendi bilgisayarınızda:** üyelik ve bulut yok; ayarlar, geçmiş ve istatistikler bilgisayarınızda kalır

### Hızlı başlangıç

1. Kodu indirip açın (**Code › Download ZIP** ya da [son sürüm](https://github.com/ridvansevik/ucast-bridge/releases/latest)).
2. Çift tıklayın: `Baslat.bat` (Windows) · `mac-linux/Baslat.command` (macOS) · `mac-linux/baslat.sh` (Linux). Node.js, FFmpeg ve yt-dlp eksikse önce sorup kendisi kurar.
3. Panel `http://localhost:3000` adresinde açılır. **Ayarlar › TV'yi bul**'a basın ve bir video gönderin.

Ayrıntılar: [Kurulum](#kurulum-tek-tık).

## Hangi cihazlarla çalışır?

Uygulamanın adı (SunGate Cast) Sungate'ten gelir, ama **Sungate'e özel değildir.** Cihazın içindeki **UCast alıcısıyla** konuşur. Bu alıcı birçok uydu alıcısında ve Android TV kutusunda aynı yazılımla gelir. Kod cihazın markasına ya da adına bakmaz. Orijinal UCast uygulaması da bakmıyordu.

| Durum | Cihaz |
|---|---|
| Denendi, çalışıyor | Sungate VIP Star Plus HD (UCast alıcısı `dvb_ucast_512M`) |
| Çalışması beklenir | Menüsünde veya ayarlarında **UCast** geçen, orijinal UCast telefon uygulamasının bulup video gönderebildiği her cihaz |
| Çalışmaz | UCast alıcısı olmayan cihazlar: Chromecast, Miracast, DLNA, AirPlay ayrı protokollerdir |

**Kendi cihazınız uyumlu mu?** Bilgisayar ve TV aynı ağdayken SunGate'i başlatıp **Ayarlar › TV'yi bul**'a basın. Cihaz listede çıkıyorsa UCast alıcısı vardır. Çıkmıyorsa TV'nin IP adresini elle girip bir video gönderin.

Cihaza göre değişebilenler:

- **Uydu kanalları** (kanal listesi, kanal değiştirme, uydu yayınını izleme) sadece uydu alıcılarında olur. Cihaz bunu kendi duyurusunda (`dvb_s_port`) bildirir; bildirmeyen cihazda bu bölüm boş kalır.
- **Resim gönderme:** orijinal uygulama adı `512M` ile biten cihazlarda resim göndermeyi kapatıyordu. Sungate'te çalışıyor; başka cihazlarda çalışmayabilir.
- **Video biçimi:** dönüştürme kararları Sungate'in açabildiklerine göre (8 bit H.264, en fazla 1080p; ses AAC / MP3 / AC3). Bu en güvenli ortak biçim olduğu için başka cihazlarda da oynar; HEVC açabilen daha güçlü bir cihazda video bazen gerekmediği hâlde dönüştürülür.
- **Kumanda tuşlarından** bazıları (ör. uyduya özel tuşlar) cihazda karşılığı yoksa bir şey yapmaz.

Başka bir cihazda denediyseniz sonucu bir issue olarak yazarsanız listeye eklenir. Protokolün ayrıntısı: [docs/TV_Protokolu.md](docs/TV_Protokolu.md).

## Özellikler

- **Ana sayfa:** Açılışta Netflix tarzı bir ekran gelir: TV'de o an oynayan şey (posteri, ilerlemesi, kumanda ve durdur düğmeleriyle), link yapıştırma kutusu ve posterli şeritler: **İzlemeye devam et**, **Sıradaki bölümler** (yarıda bıraktığın dizilerin sonraki bölümü), **Yeni bölümler** (izlediğin dizilerin yeni çıkan ve bu hafta çıkacak bölümleri), **Canlı TV** (favori kanalların, yoksa ulusal kanallar; şu an hangi programın oynadığıyla) ve **Senin için** önerileri. Menü dört bölümdür: Ana sayfa, Film & Dizi, Canlı TV, Daha fazla. Telefonda menü ekranın altına iner.
- **TV rehberi (EPG):** Kanal kartlarında "şu an / sırada" programı ve ilerleme çubuğu görünür; takvim simgesi kanalın günlük yayın akışını açar. Rehber XMLTV dosyasından gelir (varsayılan: epgshare01 Türkiye rehberi), günde iki kez yenilenir ve `epg-cache.json`'da saklanır. Ayarlar > TV rehberi'nden başka bir XMLTV adresi girilebilir; boş bırakılırsa rehber kapanır. Kanallar tvg-id'den ya da adından eşleştirilir (ör. "TRT 1 HD" = "TRT1.tr"). Programların kısa açıklaması, bölüm numarası (S2 B5) ve resmi de gösterilir. Listedeki **TV rehberi** düğmesi tam ekran bir ızgara açar: kanallar alt alta, saatler yan yana, kırmızı "şimdi" çizgisi; ‹ 3 sa / 3 sa › ile ileri geri gidilir, programa tıklayınca açıklaması ve **Canlı izle / ⏪ Baştan izle** düğmeleri çıkar.
- **İzleme istatistikleri:** TV'de oynayan şey her 30 saniyede bir sayılır (duraklatma sayılmaz). TV kendi kumandasıyla kapatılırsa sunucu bunu TV'nin yayını çekmeyi bırakmasından ya da ağa attığı "açığım" sinyalinin kesilmesinden anlar: oynatma o andan itibaren duraklatılmış sayılır (panelde "TV kapalı görünüyor" yazar), TV yayını yeniden çekerse sürer, 30 dakika dönmezse biter. Sayılan süre `veri/stats.json`'a yazılır. Daha fazla > İstatistik sayfasında toplam süre, günlük ortalama, art arda izlenen gün, günlere göre grafik, en çok izlenenler, dizi/film/canlı/web dağılımı ve günün saatleri görünür. Veriler sadece bu bilgisayarda kalır; 400 günden eskileri silinir.
- **Chrome / Edge eklentisi** (`tarayici-eklentisi/`): Video sitelerinde videoyu sayfada başlatın, araç çubuğundaki SunGate simgesine basın, **TV'de aç**. Eklenti sekmenin bütün ağ trafiğini görür: gömülü oynatıcılar (iframe), Web Worker'lar ve adı `.m3u8` ile bitmeyen listeler dahil. Reklam ve önizleme videolarını geriye atar, altyazıları listeler, sayfadaki dakikadan devam ettirir. Çok dilli filmlerde ses dili seçilir (varsayılan: dublaj değil orijinal); sitedeki oynatıcının açtığı altyazı metin olarak yakalanıp TV görüntüsüne yazılır. Sitenin videoyu verirken istediği oturum çerezi ve Referer başlığı da sunucuya iletilir; sunucu o adrese giderken aynısını gönderir (sadece bellekte, birkaç saat). Eklenti bu bilgileri yalnızca kendi ayarladığınız SunGate sunucusuna (varsayılan: bu bilgisayar, `localhost:3000`) gönderir; başka hiçbir yere veri göndermez. Bütün sitelerde ağ trafiğini görme izni bu yüzden gerekir: video adresi sayfanın içindeki oynatıcılardan da yakalanır. Kurulum: `chrome://extensions` › Geliştirici modu › **Paketlenmemiş öğe yükle** › `tarayici-eklentisi` klasörü (ayrıntılar panelde Daha fazla › Eklenti).
- **Gönder:** Video linki yapıştırın; türü otomatik algılanır.
  - YouTube, Twitch, Vimeo ve X linkleri `yt-dlp` ile çözülür.
  - **X (Twitter) canlı yayınları:** Canlı yayının tweet linki ya da `x.com/i/broadcasts/…` linki yapıştırılır. Canlı yayın kendiliğinden tanınır: kopunca yeniden bağlanır ve "Kaydet" ile kaydedilebilir. Sadece ses olan **X Spaces** (ve radyo/podcast linkleri) TV'de hareketli ses dalgasıyla oynar. Giriş isteyen bir yayın açılmazsa tarayıcıdan dışa aktarılan çerez dosyası `veri/` klasörüne `cookies.txt` adıyla konur (ör. "Get cookies.txt LOCALLY" eklentisi); yt-dlp onu kullanır.
  - **Canlı yayın takibi (X):** "Linkten aç" sayfasında bir arama yazılır (ör. `cumhurbaşkanı canlı yayın`). İzlenen yayın kapanınca X'te aynı arama yapılır ve sonuçlardaki ilk açık canlı yayın TV'de kendiliğinden açılır; biten yayınlar atlanır, açık yayın yoksa dakikada bir yeniden aranır. İzlerken birkaç dakikada bir arka planda bir **yedek yayın** bulunur (görüntüsü indirilmez, sadece canlı olduğu sorulur); yayın kapanınca aranmadan önce yedeğe geçilir. Yeni yayın aranırken TV bağlantısı kapatılmaz: ekranda "Sıradaki canlı yayın aranıyor" yazar, yeni yayın aynı bağlantıda başlar (bilgi çubuğu açılmaz). Panelde son aramada bulunan yayınlar listelenir: listeden biri açılabilir, **Sıradakine geç** ile izlenen yayın bırakılabilir (başka açık yayın yoksa izlenen yayında kalınır). **Hesap tercihleri** bölümünde önce denenecek ve hiç açılmayacak hesaplar yazılır (@kullanıcı ya da görünen ad); listedeki **Engelle** düğmesi de hesabı engeller. Arama sayfasındaki resim ve videolar indirilmez. X araması giriş istediği için bilgisayarda bir kez "X'e giriş yap" ile açılan pencereden giriş yapılır (oturum `veri/x-tarayici` klasöründe kalır). X'e Google ile giriliyorsa o pencere kabul edilmez: bilgisayardaki Chrome'da x.com açıkken SunGate eklentisindeki **X oturumunu SunGate'e aktar** düğmesi kullanılır (eklenti güncellenince chrome://extensions'tan yeniden yüklenmeli). X doğrulama isterse takip durur ve kumandada yazar.
  - YouTube'da H.264 görüntü seçilir (AV1 yerine): kutunun açabildiği biçimdeyse görüntü yeniden kodlanmadan kopyalanır; işlemci neredeyse boşta kalır, kalite kaybı olmaz.
  - Doğrudan `.m3u8`/`.mp4` akışları olduğu gibi gönderilir.
  - Film sitesi sayfalarında görünmez bir tarayıcı (Puppeteer) videoyu bulur.
- **İstenen dakikadan başlatma:** Gönder ve Dosya sekmelerindeki "Başlangıç dakikası" kutusuna `45` (45. dakika) veya `1:20` (1 saat 20. dakika) yazınca video oradan başlar. Film oynarken kumandadaki **Dakikaya git** kutusu ve −10 / −1 / +1 / +10 dk düğmeleri videoyu o noktadan yeniden başlatır (5–20 sn sürer; altyazı da doğru yerden devam eder). Yalnızca canlı olmayan videolarda görünür. Kumandadaki konum yaklaşıktır.
- **Filmde TV kumandasıyla sarma (VOD):** FFmpeg ile giden filmler (bilgisayardaki dosya, YouTube, film siteleri) TV'ye baştan **tam uzunlukta, sonu belli** bir liste olarak verilir. TV kendi kumandasıyla filmin her yerine ileri/geri sarabilir; henüz hazırlanmamış bir dakikaya sarılınca o noktadan saniyeler içinde (kopyalamada ~1 sn) hazırlanır. Liste büyümediği için TV başa dönmez, süre çubuğu baştan doğrudur. TV'nin sardığı yer "Kaldığın yer" ve sonraki bölüm için konum olarak kullanılır. Kodlayıcı gerçek zamanın en fazla 3 katı hızla çalışır (işlemci ve disk boşa yorulmaz), 3 dk duraklatmada dinlenir, 6 dk geride kalan parçalar silinir. Böyle giden filmde arayüzdeki **Dakikaya git** filmi yeniden hazırlamaz, hazır parçaları kullanır (birkaç sn). Konum, TV'nin istediği son parçayla sınırlanır: TV kendi kumandasıyla duraklatılsa bile "kaldığın yer" kaymaz, duraklatılmış filmde sonraki bölüm yanlışlıkla açılmaz. Sonraki bölüm, bitime 2 dk kala arka planda hazırlanır.
- **Uydu & TV:** Cihazdaki uydu kanal listesini çeker, TV'de kanal değiştirir, kanalları M3U olarak dışa aktarır. İnternetten ulusal kanallar da açılabilir.
- **IPTV:** M3U listesi yükler, kanallar arasında arama ve grup filtresi yapar, tek tıkla TV'de açar.
- **Xtream Codes hesabı:** IPTV › Xtream hesabı sekmesine sağlayıcının verdiği sunucu adresi, kullanıcı adı ve şifre (ya da `get.php?username=…` linki) yazılır. Canlı kanallar, filmler ve diziler ayrı sekmelerde, sağlayıcının kategorileriyle gelir; arama tüm kategorilerde yapılır. Filmler sarılabilir video olarak açılır (süre sağlayıcıdan alınır), diziler sezon/bölüm penceresinden seçilir. Abonelik bitiş tarihi ve bağlantı sayısı gösterilir. Ayarlarda başka bir rehber adresi yoksa TV rehberi hesabın kendi rehberinden alınır. Arşivi açık kanallarda (⏪ işareti) biten programlar rehber ızgarasından **baştan izlenebilir** (catch-up). Şifre sadece `xtream-account.json`'da durur (git'e girmez) ve panele geri gönderilmez.
- **Yerel dosya ve telefon:** Bilgisayardaki filmleri oynatır (altyazı görüntüye yazılır). Video seçilince yanındaki altyazı dosyası (`Film.srt`, `Film.tr.vtt`…) otomatik bulunur; videonun içindeki ses dilleri (Türkçe dublaj / orijinal) ve gömülü altyazılar (yazı veya Blu-ray resim altyazı) listeden seçilir. Altyazı boyutu ve kayması (sn) ayarlanabilir. Gönderirken dosyanın içine bakılır: TV'nin açabildiği dosya **doğrudan** gider (işlemci harcamaz); dakika veya ses dili seçildiyse görüntü **kopyalanır**, sadece ses çevrilir (kalite kaybı yok, saniyeler içinde hazır); HEVC, 10 bit, 4K, dik telefon videosu veya altyazı varsa **dönüştürülür**. Hangisinin uygulanacağı dosya seçilince yazar. `.srt`, `.vtt` ve `.ass` desteklenir; Windows'ta kaydedilmiş Türkçe altyazılar (ş, ğ, ı) ve YouTube/Netflix'ten çıkan VTT'ler de doğru okunur. Telefondan fotoğraf, video veya müzik yükleyip TV'de açar; yüklemeler 24 saat sonra silinir.
- **Kaldığın yerden devam:** Yarım bırakılan filmlerin konumu (`veri/resume.json`) saklanır; Dosya bölümündeki **İzlemeye devam et** listesinden, Geçmiş'ten veya dosyayı yeniden seçince kaldığı yerden açılır. İlk dakika kaydedilmez, sonuna 3 dakikadan az kalan film izlenmiş sayılır.
- **Siyah şerit kırpma:** Bazı eski filmler ekranın ortasında dört yanı siyah küçük bir görüntü olarak gelir. Bilgisayardaki dosyalarda ve YouTube gibi sitelerdeki 20 dakikadan uzun videolarda şeritler kendiliğinden bulunur, görüntü büyütülür. **Ekranı doldur** üstü altı siyah sinema filmlerini de büyütür (iki yandan biraz kesilir); film sitelerinde ve doğrudan bağlantılarda yalnız bu seçiliyken bakılır. Ayarlar › Dosyalar'dan, dosya seçerken ya da film oynarken kumandadan değiştirilir. Kırpılan görüntü yeniden kodlanır; Blu-ray resim altyazısı seçiliyken kırpılmaz.
- **Netleştirme:** Dönüştürülen görüntü Lanczos ile ölçeklenir ve uyarlamalı keskinleştirmeden (AMD CAS) geçer; 720p'den küçük kaynak TV'ye bırakılmadan bilgisayarda büyütülür. Beş TRT kanalının görüntüsüyle, kodlama dahil VMAF puanı (720p, 2 Mbps): 360p kaynak 76 → 84, 480p 86 → 92, 1080p 90 → 94. Ayarlar'daki "Görüntüyü netleştir" ile kapatılır.
- **Ses / altyazı / görüntü değiştir:** Bilgisayardaki film oynarken kumandadaki "Ses / altyazı / görüntü değiştir" bölümünden ses dili ve altyazı (yanındaki dosya veya videonun içindeki) değiştirilir; film bulunduğu dakikanın birkaç saniye gerisinden yeni seçimle devam eder.
- **Bozuk dosya uyarısı:** Yarım inmiş (MP4 bilgisi olmayan) veya bozuk dosya gönderilince TV'de sessizce açılmamak yerine nedeni yazar. Film bilgisi dosyanın sonunda olan MP4'ler doğrudan değil, kopyalanarak gider (kutu geç açmasın).
- **Bu bölüm bitince kapat:** Kumandadaki uyku zamanlayıcısında dakika yerine "Bu bölüm bitince" seçilir; film ya da bölüm bitince (kapanış jeneriği biliniyorsa jenerik başlayınca) yayın durur, istenirse TV de kapanır ve sonraki bölüm açılmaz. Duraklatınca kalan süre de durur; başka bir video açılırsa kural kendiliğinden iptal olur.
- **Ne izlesem? (TMDB):** Yeni "Ne izlesem?" sekmesi bilgisayardaki filmleri ve dizileri (İndirilenler, Videolar, Masaüstü veya seçilen klasörler) afiş, konu, tür, süre ve puanla bir vitrine dizer. "Mr.Robot.S01E03.1080p.WEB-DL.mkv", "Küçük Kadınlar izle _ Film izle" gibi dağınık dosya adlarından asıl ad bulunur, bir dizinin bölümleri tek kartta toplanır ve kart sıradaki bölümü açar. "Bu akşam ne izlesem?" ruh haline (gülmek, gerilim, bilim kurgu…), süreye ve "sadece yerli" seçimine göre önce bilgisayardakileri, sonra başka filmleri önerir. "Sana göre" son izlediklerine benzeyenleri getirir. Ayrıntı penceresinde fragman tek dokunuşla TV'de açılır, benzer filmler ve Türkiye'de hangi platformda olduğu görünür. Ücretsiz TMDB API anahtarı gerekir (sekmedeki adımlar). TMDB'ye sadece film adları gider; izleme günlüğü (`watched.json`) bu bilgisayarda kalır.
- **Altyazıyı sese hizala (otomatik senkron):** Altyazılı bir film oynarken kumandadaki "🎯 Altyazıyı sese hizala" düğmesi filmin birkaç bölümünden sesi dinler, konuşulan anları altyazı satırlarıyla karşılaştırır. Konuşmayı [Silero VAD v6](https://github.com/snakers4/silero-vad) sinir ağı bulur; müzik, patlama ve kalabalık uğultusunu konuşmadan ayırdığı için gürültülü sahnelerde eşleşme belirgin şekilde daha güvenilirdir. Model (2 MB, MIT) bilgisayarda, ek paket olmadan saf JavaScript ile çalışır ([ffsubsync](https://github.com/smacke/ffsubsync) / [alass](https://github.com/kaegi/alass) yaklaşımı) ve kaymayı bulur; altyazı başka kare hızlı bir sürüme aitse (23,976 ↔ 25 / 24 fps: film ilerledikçe giderek kayan altyazı) bunu da düzeltir. Film bulunduğu dakikadan düzeltilmiş altyazıyla sürer (15–60 sn). Eşleşmeden emin olunamazsa (altyazı başka bir kesime ya da dublaja aitse) hiçbir şey değiştirilmez. Ek program gerekmez; bilgisayardaki dosyalarda, eklentiden ve sitelerden açılan filmlerde çalışır.
- **İnternetten altyazı (OpenSubtitles):** Dosya sekmesinde videonun altındaki "🌐 İnternetten altyazı bul: Türkçe / İngilizce" düğmeleri OpenSubtitles.com'da arar; sonuçlarda dosyaya tam uyanlar ("✓ bu dosyaya tam uyuyor", dosya parmak izinden), indirilme sayısı ve makine çevirisi görünür, "Kullan" altyazıyı indirip seçer. Yanında altyazı olmayan film seçilince Ayarlar'daki dilde (Türkçe, İngilizce ya da "Türkçe, yoksa İngilizce") kendiliğinden bulunup seçilir; videonun içinde o dilde altyazı varsa internete çıkılmaz. İndirilen altyazı videonun yanına `<video adı>.tr.srt` / `.en.srt` olarak kaydedilir (yazılamazsa `altyazilar/`), bir dahaki sefere internete gerek kalmaz. "Bölüm bitince sonrakini aç"ta sonraki bölümün altyazısı da aynı dilde bulunur. Ücretsiz OpenSubtitles API anahtarı gerekir (Ayarlar › İnternetten altyazı); kullanıcı adı ve şifre isteğe bağlıdır, girilirse günlük indirme hakkı artar. OpenSubtitles'a film adı, yıl, sezon/bölüm ve dosyanın parmak izi gider; dosya yolu gitmez.
- **Bu kareyi kaydet:** Bilgisayardaki film oynarken kumandadaki "📸 Bu kareyi kaydet" filmin o anki karesini tam boy (en fazla 1920 px) JPEG olarak telefona/bilgisayara indirir; dosya adı film adı ve dakikasıdır.
- **Telefonda altyazı / "Ne dedi?":** Bilgisayardaki film oynarken kumandadaki "💬 Telefonda altyazı" bölümünde o an söylenen replik canlı akar, üstünde son söylenen 4 satır durur (dokununca TV oraya sarar); "↺ 10 sn geri" ile kaçırılan yer tekrar dinlenir. Film altyazı görüntüye yazılmadan (doğrudan, işlemci harcamadan) gönderilse de altyazı telefondan okunur; işitme güçlüğü olan biri için ikinci ekran olur. TV'nin açılış gecikmesine göre ±0,5 sn senkron ayarı yapılır (telefonda hatırlanır). "⛶ Tam ekran" telefonu siyah zeminli, büyük yazılı altyazı ekranına çevirir ve ekranın kararmasını engeller.
- **Kulaklıkla dinle:** Film, dizi ya da kayıtlı video oynarken kumandadaki "🎧 Kulaklıkla dinle" bölümünde "▶ Dinle"ye basınca görüntü TV'de kalır, ses telefona gelir. Gece kimseyi uyandırmadan izlemek için. Ses bilgisayarda filmin kaynağından TV'nin o anki dakikasından okunur (MP3); telefon iki saniyede bir (kumandadan duraklatınca hemen) TV'nin konumunu sorar, küçük farkı sesi biraz hızlandırıp yavaşlatarak, sarma ya da duraklatma gibi büyük farkı sesi yeni yerden isteyerek kapatır. Dudak hareketi tutmazsa ±0,1 / ±0,5 sn gecikme ayarı yapılır (telefonda hatırlanır). "🔇 TV'nin sesi" TV'ye sessiz tuşunu gönderir. Canlı yayında çalışmaz (TV'nin ne kadar geride olduğu bilinmez).
- **Yeni bölümler:** Ana sayfadaki "Yeni bölümler" şeridi, izlediğin dizilerin (bilgisayarda başladığın ya da sitelerden izlediğin) sende olmayan, son 3 haftada çıkmış bölümlerini ve bu hafta çıkacak bölümlerini gösterir ("2. sezon 6. bölüm · dün çıktı", "3 gün sonra"). Yayın tarihleri TMDB'den yarım saatte bir alınır; diziyi yakından takip etmiyorsan (elindeki son bölüm iki sezon gerideyse) gösterilmez. Yeni bir bölüm çıkınca panel açıldığında bir kez haber verir. TMDB anahtarı gerekir.
- **Replik ara (sahneyi bul):** Bilgisayardaki film oynarken kumandadaki "🔍 Replik ara" kutusuna hatırlanan bir söz yazılır ("seni seviyorum", "bu gece istanbul"); film altyazısında aranır, geçtiği sahneler zamanı ve o anın küçük resmiyle listelenir, tıklayınca TV repliğin birkaç saniye öncesine sarar. Türkçe harflere (ş=s, ı=i), ek almış kelimelere ("kalem" → "kalemini") ve tek harflik yazım hatasına duyarsızdır; iki satıra bölünmüş cümleleri de bulur, altyazı kaymasını hesaba katar. Seçili altyazı, yanındaki altyazı dosyası veya videonun içindeki yazı altyazısı (MKV) kullanılır. Dosya sekmesindeki "Replikten bul" ile film o sahneden başlatılır.
- **Introyu atla / jenerikte sonraki bölüm (diziler):** Aynı klasördeki bölümlerin sesi karşılaştırılır (ses parmak izi; ek program gerekmez) ve iki bölümde de tekrar eden açılış müziği ile kapanış jeneriği bulunur. İlk seferde bölüm başına birkaç saniye sürer, sonuç `intro.json`'a yazılır. Oynatma introya girince film kendiliğinden introdan sonraya sarılır (Ayarlar'dan kapatılırsa kumandada **Introyu atla** düğmesi çıkar). "Bölüm bitince sonrakini aç" açıksa sonraki bölümün geri sayımı kapanış jeneriği başlayınca başlar. Dosya sekmesinde bulunan intro/jenerik zamanları yazar; "Introdan sonra başlat" bağlantısı vardır. Film introdan sonra başlatıldıysa (kaldığın yer, dakikaya git) atlama yapılmaz.
- **YouTube'da sponsor kısımlarını atla (SponsorBlock):** YouTube videosu TV'ye gönderilince [SponsorBlock](https://github.com/ajayyy/SponsorBlock) topluluğunun işaretlediği reklam (sponsor), kanalın kendi tanıtımı ve "abone olun / beğenin" kısımları kendiliğinden atlanır. Oynatma o kısma girince video kısmın sonuna sarılır; her kısım bir kez atlanır, 3 saniyeden kısa kısımlar atlanmaz. Gizlilik için video kimliği gönderilmez: kimliğin SHA-256 özetinin ilk 4 karakteri gider, doğru video bilgisayarda seçilir. Bölüm bulunamazsa ya da internet yoksa video normal oynar. Ayarlar'dan kapatılabilir; atlananlar **Günlük**'te görünür.
- **YouTube altyazısı:** Ayarlar'da "YouTube videolarına altyazı ekle" açıksa YouTube videosu TV'ye **Altyazı dili** ayarındaki dilde altyazıyla gider. Sıra: videoya yüklenmiş gerçek altyazı → YouTube'un o dildeki otomatik altyazısı → otomatik çeviri (YouTube çevirileri sık sık reddettiği için en son denenir). "Türkçe, yoksa İngilizce" seçiliyse Türkçe çeviri yerine İngilizce gerçek altyazı tercih edilir. Altyazı görüntüye yazıldığı için video dönüştürülür (işlemci daha çok çalışır), bu yüzden varsayılan kapalıdır. Altyazı bulunamazsa video altyazısız açılır; elle altyazı seçtiyseniz o kullanılır.
- **Oynarken bölümler:** YouTube videosunun (açıklamadaki zaman damgalarından çıkanlar dahil) ya da film dosyasının (MKV/MP4 içindeki) bölümleri varsa, oynatma sırasında kumandadaki "dakikaya git" kutusunun altında bölüm listesi görünür. Listeden seçerek ya da ⏮ / ⏭ ile bölüme atlanır; ⏮ bölümün ilk 5 saniyesindeyken bir önceki bölüme gider. Konum satırında o an hangi bölümde olunduğu yazar.
- **İzleme sırası:** Ana sayfadaki link kutusunda ya da Dosyalar'da **Sıraya ekle** ile linkler (YouTube, film sitesi, .m3u8…) ve bilgisayardaki videolar sıraya eklenir. YouTube linklerinde videonun gerçek adı kendiliğinden bulunur. Çalan video bitince (kapanış jeneriği biliniyorsa jenerikte) 20 saniyelik geri sayımla sıradaki açılır; geri sayım kumandadan iptal edilebilir. Sıra ana sayfada görünür: öne alınabilir, çıkarılabilir, istenen video hemen açılabilir. Sıra bilgisayarda tutulur (queue.json), telefondan bakınca da aynıdır. Sırada video varsa klasördeki "otomatik sonraki bölüm" yerine sıra kullanılır; canlı yayınlarda sıraya kendiliğinden geçilmez.
- **Cihaz testi:** Ayarlar › Cihaz testi, TV'de 12 saniyelik yedi test videosu açar (H.264 1080p kontrol, H.264 720p 50 kare, 720p 5 Mbps, 1080p 7 Mbps, H.264 1080p 60 kare, H.265 1080p, H.265 10 bit) ve her birinde görüntünün düzgün gelip gelmediğini sorar. TV'nin açtığı biçimler kaydedilir (config.json `tvProfile`): bu biçimdeki film dosyaları ve 60 karelik YouTube videoları artık yeniden kodlanmadan kopyalanarak gider; bilgisayar daha az çalışır, görüntü kaybı olmaz. Kontrol videosu bile açılmazsa sonuç kaydedilmez (sorun bağlantıdadır). Test yapılmadıysa eski güvenli kurallar geçerlidir; sonuç Ayarlar'dan silinebilir.
- **HDR filmler:** 4K / H.265 10 bit film sürümlerinin çoğu HDR'dir (HDR10, HLG). TV HDR göstermediği için bu görüntü olduğu gibi çevrilince soluk ve gri görünüyordu. Artık HDR otomatik tanınır ve renkler TV'nin anladığı normal (SDR) renge doğru çevrilir: renk alanı daraltılır, parlak bölgeler ITU-R BT.2390 eğrisiyle yumuşakça sıkıştırılır, koyu ve orta tonlar olduğu gibi kalır. Hesap bir kez renk tablosuna yazılır (lut3d), bu sayede 4K HDR film de gerçek zamandan hızlı dönüştürülür. TV'nin açabildiği HDR dosyalar da kopyalanmaz, renkleri çevrilerek gider. (Dolby Vision profil 5 bu yolla çevrilemez.)
- **YouTube açılışı ve sarması hızlı:** YouTube, dosyanın tamamı tek istekte istenince hızı videonun bit hızına yakın bir düzeye indirir (FFmpeg böyle ister). Dosya bu yüzden bilgisayardaki bir aracıyla (src/RangeRelay.js) sınırlı aralıklar hâlinde istenir: ölçümde 0,25 yerine 1,5–2,9 MB/sn. Ayrıca bir yt-dlp açık bekler (~66 MB bellek), link gelince programın kendi açılışı beklenmez. İlk parçanın hazır olması ortanca 8,3 saniyeden 3,6 saniyeye indi. YouTube ölü adres verirse (403) yeni adres için ~2,5 saniye daha geçer. Görüntü ve ses kalitesi değişmez.
- **Sarınca ses görüntüyle birlikte başlar:** görüntü kopyalanırken yayın ancak bir anahtar kareden başlayabilir; ses ise tam istenen saniyeden başlıyordu, arada 1–5 saniye sessizlik oluyordu. YouTube'da anahtar kareler dosyanın başındaki tablodan okunur (src/SegmentIndex.js), tek dosyalı videolarda ses de anahtar kareden alınır. Parça sınırları da listeyle birebir aynıdır: 24 ve 30 karelik filmlerde bazı parçalar listede yazandan uzun çıkıyordu.
- **Film sitesi "çok fazla istek" (429) dediğinde parça atlanmaz:** FFmpeg reddedilen parçayı beklemeden art arda ister, sonra atlıyordu (film ileri sıçrıyordu). Artık film/dizi sitesi HLS'i FFmpeg'e bilgisayardaki bir aracıyla (src/HlsRelay.js) verilir: istekler seyreltilir (alan adı başına en fazla 2 eşzamanlı), 429 / 503 gelince sitenin istediği kadar ya da artan aralıklarla beklenip yeniden denenir, film listesi önbellekte tutulur. Aracı sadece bu bilgisayardan gelen isteği kabul eder. Site sunucunun kendi isteklerini reddediyorsa (çoğu zaman Cloudflare 403) aracı kullanılmaz; FFmpeg siteye doğrudan, daha yavaş okuyarak gider. Tarayıcı filmin süresini bildirmezse süre FFmpeg ile listeden okunur, böylece film canlı yayın sanılıp sarılamayan sürekli akışla gönderilmez. Site 45 saniye bekledikten sonra da vermezse parça atlanır ve Günlük'te yazar; tarayıcıda sitenin kendi oynatıcısı açıksa kapatmak sınırı aşmamaya yardım eder.
- **Ayrı ses listesi olan filmlerde ses ile görüntü aynı anda gelir:** Bazı sitelerde görüntü ve ses listeleri farklı zaman damgasından başlar (ör. görüntü 10.6, ses 10.0 sn). FFmpeg her girdiyi kendi başlangıcından saydığı için bu fark kayboluyor, görüntü sesten erken geliyordu. Artık iki listenin başlangıcı FFmpeg ile ölçülür (40 ms – 5 sn arası fark) ve ses girdisi o kadar kaydırılır (`-itsoffset`); sarmada ve otomatik altyazı hizalamasında da geçerlidir. Günlük'te "Ses listesi görüntüden … farklı başlıyor" yazar.
- **Aracısız sitelerde de film atlamaz:** Site bir parçayı vermeyince (429) FFmpeg onu birkaç denemeden sonra atlıyor, boşluğu donmuş kareyle dolduruyordu. Artık bu an FFmpeg'in kendi uyarısından yakalanır: kodlayıcı durdurulur, o parçalar atılır, 6 / 12 / 20 sn beklenip film o noktadan yeniden hazırlanır. Üç denemede de alınamazsa o birkaç saniye atlanır ve film sürer. Film genelde TV'nin önünde hazırlandığı için bekleme çoğu zaman fark edilmez. Aracı kullanılan sitelerde de, aracı 45 sn bekleyip vazgeçtiğinde aynı şekilde çalışır.
- **Görüntü ekran kartıyla çözülür:** NVIDIA kartı olan bilgisayarda çözme karta verilir (`-hwaccel cuda`): bilgisayardaki dosyalar, internet videoları ve canlı yayınlar. Çıkan görüntü işlemciyle çözülenle birebir aynıdır; internetteki 1080p H.264 videoda işlemci yükü yaklaşık yarıya iner. 4K dosyada kart kareyi hedefin 1,5 katına indirir, son adımı işlemcinin süzgeçli küçültmesi yapar: kartın tek adımda küçültmesi ince desenleri bozup titretiyordu (4K → 720p denemesinde VMAF 88,6 → 90,8, veri yarısı). 1080p kaynak bu yüzden kartta küçültülmez. Kodlayıcı NVIDIA değilse kart yalnız ağır dosyalarda (4K, HEVC, VP9) kullanılır. Kartın açamadığı biçimde ya da hatada görüntü kendiliğinden işlemciyle çözülür.
- **Aynı bant genişliğinde daha net görüntü:** Varsayılan dönüştürme hızı "Dengeli" (x264 `veryfast`) oldu; film ve dosyalarda kalite hedefi crf 21. Gerçek bir 1080p filmde ölçüldü: `superfast`'la aynı hız ve işlemci yüküyle %14–25 daha az veri harcayıp biraz daha iyi görüntü veriyor; crf 21 bu payı TV'nin bant tavanını (720p 2 Mbps, 1080p 4 Mbps) aşmadan netliğe çeviriyor. Canlı yayın ayarları değişmedi; panelden başka hız seçilirse o geçerli.
- **NVIDIA kodlayıcıda daha iyi görüntü:** Ayarlar'da kodlayıcı NVIDIA seçiliyse film ve dosyalarda yeni nesil ayarlar kullanılır (`p5` + `hq` + kalite hedefi `cq 23` + uyarlamalı nicemleme, tavan yine maxrate). Gerçek bir filmde eski ayara göre 720p'de +0.7 dB, 1080p'de +0.3 dB SSIM; 720p'de x264'ten de iyi, işlemci yükü ~1/4. Sunucu açılırken kart bu ayarlarla sınanır, desteklemezse eski ayar kalır. Canlı yayında değişiklik yok.
- **Kutuya göre görüntü kalitesi (VMAF ölçümü):** Kodlama ayarları 5 videoda (maç, dizi, belgesel, çizgi film, karanlık film) Netflix'in kalite ölçütü VMAF (NEG) ve bant ölçütü CAMBI ile, TV'nin 720p'yi 1080p'ye büyütmesi de hesaba katılarak ölçüldü. Sonuçlar:
  - Canlı yayın artık `-tune zerolatency` ile kodlanmıyor. O ayar B-karelerini kapatıyordu. Aynı 2 Mbps'de maç 59,6 → 66,4, dizi 64,4 → 67,5, belgesel 41,7 → 44,0 puan; bedeli ilk görüntüde yaklaşık 0,4 sn.
  - En büyük kazanç bit hızında: 720p'de 2 → 4 Mbps +6–16 puan. Cihaz testindeki "720p 5 Mbps" ve "1080p 7 Mbps" adımları kutunun ve ev ağının bunu kaldırıp kaldırmadığını sabit bit hızlı gürültülü videoyla dener. Geçerse tavan 720p'de 2 → 4 Mbps, 1080p'de 4 → 6 Mbps olur; geçmediyse ya da test yapılmadıysa eski değerler kalır.
  - 1080p, 720p'yi 3 Mbps ve üstünde geçiyor (dizide 3 Mbps'de 80,0'a karşı 74,0); 2 Mbps'de geride kalıyor. Bu yüzden Ayarlar'da 1080p kalite seçmek, ancak bit hızı testi geçtiyse işe yarar.
  - Bant (renk basamağı) ölçümünde `deband` filtresi ve `aq-mode=3` fayda vermedi, maçta bandı artırdı; uygulanmıyor. Bandı azaltan şey bit hızının kendisi (maç CAMBI 5,5 → 3,4).
  - Kalite hedefi artık her yerde crf 19 (film, dosya ve canlı yayın; eskiden filmde 21, canlı yayında 23). crf 23, 4 Mbps tavanı dolduramıyordu: maç 2,9 Mbps'le 72,2 puan; crf 19 ile 4,2 Mbps'le 76,2 (5 video ortalaması 63,3 → 66,3). İşlemci yükü ~%5–10 artar.
  - NVIDIA kodlayıcı seçiliyse canlı yayında da yeni nesil ayar (`p5` + `hq` + uyarlamalı nicemleme) kullanılır: 5 video ortalaması 67,7 puan, x264'ün yarısından az işlemciyle (eski "fast" ayarla maç 73,8 → 77,1). İlk görüntü eski ayardan geç gelmez (kartın açılışı iki ayarda da ~1,7–2,1 sn; x264'te ~0,7 sn).
- **Akıcı maç yayını (50 kare):** Spor kanalları 50 kare ya da geçmeli (1080i, saniyede 50 alan) yayınlar; canlı yayın eskiden 25 kareye indiriliyordu ve top, kamera dönüşü ve kayan yazılar takılarak akıyordu. Ayarlar › Cihaz testi'ndeki "H.264 720p 50 kare" testinde TV görüntüyü düzgün gösterirse canlı yayınlar (IPTV, uydu/ağ kanalları, YouTube/Twitch/X canlı) 720p'de akıcı gider: yayın başında kaynağa bir kez bakılır (~0,2 sn), geçmeli yayının her alanı ayrı kare olur (25 → 50 kare), 50/60 karelik kaynak yarıya indirilmez. 1080p kalitede bunun için "1080p 60 kare" testi gerekir. Test geçmediyse eskisi gibi; yalnız kare hızı bilinmeyen 50 karelik kanallar artık 30'a düzensiz değil 25'e düzenli iner (takılmaz). Ölçüm (720p, NVIDIA): geçmeli ve 50 karelik kaynak 50 kare, 59,94 kare kaynak 59,94 kare, kopya kare yok; dönüştürme gerçek zamanın 6–9 katı hızda.
- **Maçlarda ara kare (25 → 50 kare):** Akıcı yayın açıksa 25 ya da 30 karelik progresif maç yayınlarına NVIDIA ekran kartı ara kare ekler (FFmpeg 9.1'in `fruc_vulkan` filtresi, optik akış) ve TV'ye 50/60 kare gider. Bunun için [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) FFmpeg 9.1 full build'deki `ffmpeg.exe` dosyası `vendor/ffmpeg/` klasörüne konur (sistemdeki FFmpeg değişmez); sunucu açılışta kısa bir denemeyle hazır olup olmadığına bakar, Ayarlar › Durum'da görünür. Ayarlar'daki "Maçlarda ara kare ekle" ile kapatılabilir.
  - **Maç olduğunu sesinden anlar:** TV'ye giden yayının sesinden 20–30 sn'de bir 10 sn'lik örnek alınır (IPTV'ye ek bağlantı açılmaz) ve Google'ın YAMNet ses sınıflandırıcısından geçer (Apache-2.0, `models/yamnet.bin`, saf JavaScript; TensorFlow gerekmez). Çıkan 521 ses türü olasılığını küçük bir model "maç mı" kararına çevirir: seyirci uğultusu, spiker, düdük ve top sesi maç; haber, dizi, film, konser, alkışlı şov maç değil. Son 5 örneğin 4'ü maç diyorsa ara kare açılır, 4'ü maç değil diyorsa kapanır; kapalıyken kareler tekrarlanır, böylece TV'ye giden kare hızı hiç değişmez. Her kanalın kararı `veri/mac-kanallari.json` dosyasında hatırlanır; kanal yeniden açılınca ara kare baştan açık ya da kapalı başlar (bilinmeyen kanalda addaki "spor", "sport", "bein"… ipucu kullanılır). Ölçüm: 61 videodan (25 maç: futbol, basketbol, voleybol, hentbol, tenis; 36 maç olmayan) her biri eğitimden çıkarılıp sınandığında 61'i de doğru sınıflandı; 10 sn'lik örneklerin %94'ü doğru. Tenis gibi sessiz seyircili maçlar her zaman tanınmayabilir. Geçmeli ve zaten 50/60 karelik yayınlara dokunulmaz; yayında çalışmazsa kendiliğinden ara karesiz sürer. Ölçüm (RTX 3060, 720p, perf=medium): kodlamayla birlikte gerçek zamanın 1,5 katı.
- **X canlı yayını kopyalanarak gider:** yt-dlp X canlı yayınlarında görüntü biçimini bildirmiyor; bu yüzden görüntü H.264 olsa da hep yeniden kodlanıyordu. Artık akışın kendisine bakılır: TV'nin açabildiği H.264 ve seçilen kaliteden büyük değilse görüntü kopyalanır (işlemci boşta, kalite kaybı yok). Okunamazsa eskisi gibi dönüştürülür.
- **Biten canlı yayın baştan oynamaz:** X'te canlı yayın bitince liste baştan sona kayda dönüşüyor. Sürekli akış bunu "kopma" sanıp yeniden bağlanıyor ve biten yayını en baştan, 30 kez oynatıyordu. Artık canlı yayın temiz kapanınca kaynağın bitip bitmediğine bakılır; bittiyse gönderim biter (Günlük'te "🏁 Canlı yayın sona erdi"), gerçek kopmada eskisi gibi yeniden bağlanılır.
- **Film daha çabuk açılır:** Sunucu listeyi okuyamadığında (Cloudflare) filmin süresi ve ayrı ses listesinin başlangıç farkı artık aynı anda, görüntü listesi tek kez açılarak okunur (sahte sitede 2.5 → 1.3 sn).
- **Film özeti:** Film durdurulunca ya da yenisi açılınca Günlük'e kısa bir özet yazılır: TV'ye ne kadar gönderildiği, kaç kez sarıldığı, sitenin kaç kez parça vermediği (kaçı yeniden alındı, kaçı atlandı), aracının bekleme sayıları, sesin kaydırılıp kaydırılmadığı, HDR çevrimi ve kodlayıcının beklenmedik kapanmaları. Sorun yoksa "Atlanan parça olmadı" yazar.
- **Nereden başlasın:** Dosya sekmesinde filmin istenen yerinden başlatmak için zaman çubuğu kaydırılır (o dakikanın görüntüsü yanında önizlenir), −10/−1/+1/+10 dk düğmeleri veya MKV/MP4 içindeki **film bölümleri** (chapter) listesi kullanılır; dakika elle de yazılabilir. Filmin süresini aşan değer gönderilmeden uyarılır.
- **Ses kayması:** Ses ile dudak hareketi uyuşmayan dosyalarda ses ±10 sn öne/geri alınır (görüntü kopyalanmaya devam eder, kalite kaybı olmaz).
- **Bilgisayardaki dosyalar ayarları** (Ayarlar): gönderim yöntemi (*mümkünse doğrudan* · işlemci kullanmaz / *parça parça* · kumandayla sarma en doğru / *her zaman dönüştür* · en uyumlu), dönüştürmede ayrı kalite (ör. ev ağında 1080p), tercih edilen ses dili (Türkçe dublaj / orijinal / dosyanın varsayılanı), altyazıyı otomatik seçme ve yarım kalan filmi kendiliğinden kaldığı yerden açma (kapalıysa "Kaldığın yerden devam" düğmesi çıkar). Dosya sekmesinde altyazı görünümü seçilir: beyaz kenarlı, **siyah kutulu** (en okunaklı) veya sarı. Dosyanın TV'ye nasıl gideceği altyazı, ses ve başlangıç seçtikçe anında güncellenir.
- **Sonraki bölüm:** Bilgisayardaki bir dosya oynarken kumandada klasördeki sıradaki video için düğme çıkar ("Bölüm 2" → "Bölüm 3"); altyazı, ses dili ve boyut ayarlarıyla açılır.
- **Bölüm bitince sonrakini aç** (Ayarlar): bilgisayardaki video bitince klasördeki sıradaki video aynı ayarlarla ve kendi altyazısıyla açılır; başlamadan 20 sn önce kumandada "İptal" düğmesi çıkar.
- **Dakikaya git önizlemesi:** Bilgisayardaki dosyada gidilecek dakikayı yazınca o andaki sahnenin küçük karesi görünür.
- **Fotoğraf slayt gösterisi:** Telefondan birden fazla fotoğraf seçilince sırayla yüklenir ve TV'de 5 sn – 1 dk arayla döner (karışık sıra, başa dönme). Önceki / duraklat / sonraki / bitir düğmeleri her cihazda görünür; bir video açılınca gösteri kendiliğinden biter.
- **Kayıttan kesit:** Kayıtlar listesinde "✂ Kesit" ile kaydın bir bölümü ayrı MP4 olur: yatay ve aynen (saniyeler içinde) ya da dikey 9:16 (ortadan kırpılmış veya tamamı + bulanık arka plan; telefon/Shorts/Reels için). Uydu kayıtlarındaki geçmeli görüntü dikey kesitte düzeltilir.
- **Dokunmatik kumanda:** Telefonda yön tuşlarının yerine parmakla kaydırılan bir yüzey: kaydır = yön (parmak kalkmazsa tekrarlar), dokun = OK, basılı tut = Geri. Kumandadaki "Dokunmatik" ile açılıp kapanır.
- **Konuşmaları netleştir:** 5.1 seste konuşmaları orta kanaldan öne alır, stereo seste konuşma seslerini yükseltip patlama ile fısıltı arasındaki farkı azaltır.
- **Kanal gezme ve favoriler:** Listeden açılan kanallarda kumandadaki KNL +/− ve rakam tuşları listede gezer. Kumandada çıkan "↩ önceki kanal" düğmesi (klavyede Geri tuşu) bir önceki izlenen kanala döner. Kanallar yıldızlanıp "Favorilerim" listesi oluşturulur; favoriler sunucuda (`favorites.json`) saklandığı için bilgisayarda ve telefonda aynı liste görünür. Açılmayan IPTV kaynağında aynı kanalın diğer kaynağı otomatik denenir.
- **Canlı kanalda yeniden kodlama yok:** IPTV / internet kanalının listesi kutunun açabildiği H.264 görüntüyü bildiriyorsa (ör. TRT 1 720p 50 kare) görüntü kopyalanarak gider: işlemci neredeyse boşta kalır, kalite ve kare akıcılığı korunur. Bilinmeyen veya uyumsuz biçimler eskisi gibi dönüştürülür.
- **Kendini onaran canlı yayın:** Kaynak koparsa veya FFmpeg donarsa TV bağlantısı kapanmadan yayın yeniden bağlanır.
- **Uyku zamanlayıcısı:** 30/60/90 dk sonra yayını durdurur (isteğe bağlı TV'yi kapatır); sunucuda çalışır.
- **Boşta ekran:** TV'de bir şey oynamıyorken büyük saat, tarih, hava durumu (Ayarlar'dan şehir; simgesiyle birlikte "Yağmurlu", "Karlı", "Rüzgarlı" gibi büyük yazılır, hissedilen sıcaklık, yağış olasılığı ve "Yağmur bekleniyor: saat 17:00 civarı" uyarısıyla) ve telefondan gönderdiğin fotoğraflar 2 saniyelik yumuşak geçişlerle döner; fotoğraflar durmaz, yavaşça yakınlaşıp uzaklaşır ve kayar. Şehrin manzara fotoğrafları (30'a kadar) ve köy / kırsal manzaralar (15'e kadar; şehrin köyleri, fotoğraf azsa Türkiye'nin kırsalı) da internetten (Wikimedia Commons, özgür lisanslı, fotoğrafçının adıyla) kendiliğinden getirilir. Ayarlar'daki "Yakındaki yerler"e ilçe ve köy adları yazılırsa (ör. "Yenice, Çan") onların fotoğrafları da Commons'taki kategorilerinden ve adlarıyla aranıp eklenir; Commons'ta fotoğrafı olmayan köyler için kendi fotoğraflarını telefondan gönderebilirsin. Fotoğraflar bir kez iner; liste ayda bir yenilenir ve yalnız yeni giren fotoğraflar indirilir. TV'ye giden yayın yaklaşık 1,5 Mbit/sn'dir (ev ağı; internet kullanmaz). Ekran sessizdir (internet radyosu kutuda hızlı ve tekrarlayarak çaldığı için kaldırıldı). Sağ üstte sıradaki namaz vaktine kalan süre (Ramazan'da iftar / sahur sayacı), üstteki bilgi satırında dolar, euro, gram altın ve tuttuğun takımın son ve sıradaki maçı döner. Kumandadaki "Boşta ekran › TV'de aç" ile açılır; TV başka bir şeye geçince kendiliğinden kapanır. İstersen film bitince kendiliğinden açılır.
- **Zaman makinesi:** Ana sayfadaki kadrandan bir yıl seçilir (1968–2015); TV o yılın reklam kuşakları, haber bültenleri, maçları, şarkıları, yılbaşı programları ve dizileriyle kesintisiz bir kanala dönüşür. Videolar YouTube'dan gelir (başlığında o yıl yazanlar; yeni yorum ve yapay zekâ videoları elenir, az video çıkan yılda komşu yıllara da bakılır ve yılı kartta yazar). Aralarında TV beklemez: hepsi tek bir canlı yayına art arda yazılır, araya dönemin havasında tanıtım kartları girer. "Sıradaki program" atlar, yıl değiştirmek karlı ekranla kanal çevirmek gibidir; ikisi de TV'de yaklaşık 10 saniyede görünür. "Eski TV görüntüsü" tarama çizgileri, soluk renk ve eski hoparlör sesi ekler. Haber, spor ve müzik birkaç dakikada, dizi en çok bir saatte kesilir. Yayın 720p'dir, sarılamaz.
- **"Hangi yıl?" yarışması:** TV'de eski bir görüntü oynar (reklam, haber, maç, TRT arşivi; YouTube'dan), herkes kendi telefonundan yılını tahmin eder. Ana sayfadan açılır; TV'deki karekodu okutan adını yazıp katılır (en çok 12 kişi, uygulama ve panel şifresi gerekmez, sayfa yalnız oyuna yarar). Her soru 20 saniye; tahmin süre bitene kadar değiştirilebilir. Tam yıl 1000 puan, uzaklaştıkça azalır. Yıl açıklanınca telefonda ve TV'de puan durumu çıkar, sonda kazanan yazılır. 5, 8 ya da 12 soru. İlk soru hazırlanana kadar TV'de bekleme ekranı durur.
- **Çoklu ekran:** Ana sayfada Canlı TV'nin yanındaki "Çoklu ekran"a basılıp 2–4 kanal seçilir; TV hepsini aynı anda gösterir. Paneldeki küçük ekranda dokunulan kanalın sesi TV'ye gelir (turuncu çerçeve). Kanallar yayın kesilmeden değişir; biri koparsa yalnız onun karosu bekler, kendi başına yeniden bağlanır. Dört kanal aynı anda indirildiği için internet ve işlemci daha çok kullanılır; bazı IPTV hesapları aynı anda tek kanala izin verir.
- **Karekodla bağlanma:** Boşta ekranın sağ üstünde ve Ayarlar › Telefondan kullanım bölümünde bir karekod durur; aynı Wi-Fi'deki telefonun kamerasıyla okutunca kumanda açılır (uygulama gerekmez). Karekodda yalnız panelin adresi vardır: panel şifresi koyduysanız telefonda yine sorulur. TV'deki karekod Ayarlar'dan kapatılabilir.
- **Misafir modu:** Panel şifresi açıkken Ayarlar › Güvenlik'ten açılır. Boşta ekrandaki karekodu okutan misafir yalnız küçük bir kumanda görür: duraklat / devam, ses ve (isterseniz) favori kanallarınız. Dosyalara, ayarlara ve panele ulaşamaz; bunu sunucu denetler. Giriş 24 saat geçerlidir, "Karekodu yenile" herkesi hemen çıkarır. Panele girmiş kendi telefonunuz aynı karekodla tam kumandayı açar.
- **Deprem bildirimi:** Boşta ekran için yazılan şehrin çevresinde deprem olunca ekranda büyük yazıyla büyüklüğü, yeri, uzaklığı ve saati çıkar (30 dk; 5 ve üstünde 2 saat), açık panelde de bildirim görünür. Kaynak AFAD ve EMSC, dakikada bir sorulur. 150 km içinde Ayarlar'daki büyüklükten (varsayılan 3) itibaren, 300 km içinde 4,5 ve 600 km içinde 5,5'ten itibaren haber verir. **Erken uyarı değildir:** kurumlar kaydı depremden birkaç dakika sonra yayımlar. TV'de film ya da kanal açıkken görüntünün üstüne yazılmaz. Ayarlar'daki "Uyarıyı TV'de dene" örnek uyarı gösterir.
- **Zamanlı yayın:** "Hafta içi 21:45'te TRT Spor'u aç" gibi programlar (Uydu & TV bölümü). `veri/schedules.json`'da saklanır, tarayıcı kapalıyken de çalışır. Bilgisayar tam o dakikada uykudaysa veya sunucu yeniden başlıyorsa program kaçmaz: 5 dakika içinde uyanırsa gecikmeyle çalıştırılır.
- **Ses dengeleme:** Ayarlardan açılırsa kanallar arası ses farkı otomatik azaltılır.
- **Canlı yayın kaydı:** TV'de açık canlı yayını (TV kanalları, IPTV) kumandadaki "Kaydet" ile `kayitlar/` klasörüne kaydeder; görüntü dönüştürülmeden kopyalanır (720p ≈ saatte 2 GB). Zamanlı yayında "TV'de açmadan kaydet" seçeneğiyle belirli saatte kayıt da yapılabilir. Sadece canlı yayınlar kaydedilir. Kayıtlar tek tıkla **MP4'e çevrilir** (yeniden kodlamadan, birkaç saniye) ve telefona **indirilebilir**. Ayarlar'daki **kayıt klasörü sınırı** (GB) aşılınca en eski kayıtlar otomatik silinir (0 = sınırsız). Kayıt sürerken diskin bu hızla ne kadar yeteceği gösterilir; 400 MB'tan az yer kalırsa kayıt güvenle durdurulur.
- **yt-dlp otomatik güncelleme:** Sürüm 14 günden eskiyse sunucu günde bir kez günceller (Ayarlar'dan kapatılabilir; "Şimdi güncelle" düğmesi de var).
- **Çökünce yeniden başlama:** Arka plan modunda bekçi (`scripts/bekci.js`) sunucu kapanırsa birkaç saniye içinde yeniden başlatır.
- **Telefonda uygulama gibi:** `http://<bilgisayar-IP>:3000/#kumanda` adresini telefonda "Ana ekrana ekle" ile ekleyince SunGate simgesinden doğrudan kumanda açılır (adres Ayarlar'da yazar).
- **Yeşilçam filmleri:** Yapımcıların resmi YouTube kanallarındaki tam filmler.
- **Ücretsiz & yasal filmler:** IPTV bölümündeki "Ücretsiz & yasal" sekmesi. Internet Archive'daki kamu malı klasikler (1930 ve öncesi: Chaplin, Buster Keaton, Nosferatu…) aranır ve tek tıkla TV'de açılır; ayrıca tabii, puhutv, DMAX gibi ücretsiz yasal platformların bağlantıları listelenir.
- **Torrent:** Magnet linkini indirme bitmeden oynatır.
- **Kumanda:** Tüm tuşlar, renk ve numara tuşları; klavye kısayolları.
- **Dönüştürme:** FFmpeg ile TV'nin açamadığı formatlar dönüştürülür. NVIDIA/Intel donanım hızlandırması çalışmıyorsa otomatik olarak işlemciye (CPU) geçilir.
- **Anlaşılır hatalar:** Her hata "ne oldu → ne yapmalı → teknik detay" olarak gösterilir. Sağ üstteki **Günlük** düğmesi sunucu kayıtlarını canlı gösterir; **Ayarlar › Sistem durumu** FFmpeg, yt-dlp, kodlayıcı ve TV bağlantısını kontrol eder.
- **Kalıcı kayıt ve sorun raporu:** Her şey `veri/logs/gunluk-TARİH.log` dosyalarına da yazılır ve 14 gün saklanır (en çok 150 MB): hatalar ve nedenleri, FFmpeg komutları ve hızı, başarısız istekler, paneldeki / telefondaki hatalar, TV'nin ağdan kaybolması, bellek ve disk durumu, düzgün kapanmayan sunucu. Günlük'te **Geçmiş** ile gün seçilip aranır. TV'de aksaklık olunca **Şu an sorun var** o anı işaretler; **Sorun raporu al** tek dosya verir (tam adresler, hesaplar ve kullanıcı adı gizlenir).

## Dil (Türkçe / English)

Panel Türkçe ve İngilizce. İlk açılışta tarayıcının dili kullanılır (tarayıcı İngilizce ise İngilizce, yoksa Türkçe); **Ayarlar › Dil / Language**'den değiştirilir, seçim tarayıcıda saklanır. Tek tık başlatıcı sistem diline göre konuşur (`SUNGATE_LANG=en` veya `tr` ile zorlanabilir).

- Panel: `public/i18n/i18n.js` (çeviri katmanı) ve `public/i18n/en.js` (İngilizce sözlük). Anahtar Türkçe metnin kendisidir; değişken yerler `{0}`, `{1}`… Türkçe seçiliyken sayfaya hiç dokunulmaz. İngilizcede sözlükte olmayan metin Türkçe kalır ve konsola uyarı yazılır.
- Sunucunun hata mesajları API'de Türkçe kalır (telefon uygulaması ve eklenti bunlara güvenir); panel bunları aynı sözlükle çevirir.
- Başlatıcı: `scripts/sungate.en.js`.
- Çevirisi eksik metinler: `node scripts/i18n-extract.js`. Panelde veya sunucu hata mesajlarında çevirisi olmayan yeni bir Türkçe metin eklenirse `npm test` düşer.
- Telefon uygulaması (`mobil/`) ve tarayıcı eklentisi (`tarayici-eklentisi/`) henüz sadece Türkçe.

## Telefon uygulaması (bilgisayarsız)

`mobil/` klasöründe Android uygulaması **SunGate Mobil** var; hazır kurulum dosyası `public/SunGate-Mobil.apk` (panelde Ayarlar › Telefondan kullanım › "SunGate Mobil'i indir"). Telefon TV'ye doğrudan komut gönderir, bilgisayar açık olmak zorunda değildir.

| Bilgisayarsız çalışır | Bilgisayar gerekir |
|---|---|
| Kumanda (tüm tuşlar, dokunmatik yüzey) | YouTube / Twitch / film sitesi linkleri |
| Telefondaki fotoğraf, video, müzik; slayt gösterisi | TV'nin açamadığı videoları dönüştürme, altyazı yazma |
| IPTV listeleri, favoriler, KNL +/− ile listede gezme | Dakikadan başlatma, kaldığın yerden devam |
| Doğrudan linkler (.mp4, .m3u8), "Paylaş → SunGate" | Kayıt, zamanlı yayın, uydu kanal listesi |
| Bilgisayarı uyandırma / uyutma | Uygulama içi tarayıcıdan site videoları |

### Telefondan site açmak (uygulama içi tarayıcı)

Link sekmesindeki **Tarayıcıyı aç**, Chrome eklentisinin telefondaki karşılığıdır. Film / dizi sitesi uygulamanın içinde açılır, video sayfada başlatılır, altta çıkan **TV'de aç**'a basılır. Tarayıcı sayfanın bütün isteklerini izler (sayfanın içindeki oynatıcılar dahil) ve video adreslerini eklentideki kurallarla tanır (`VideoDetect.java` = `detect.js`). Site videoyu çerez ya da Referer istiyorsa onlar da bilgisayara gider. Video izlenen dakikadan sürer. Oynatıcı Türkçe altyazı indirdiyse altyazı da gider. Reklam açılır pencereleri ve uygulama mağazasına yönlendirmeler engellenir. Kopya korumalı (DRM) videolar gönderilemez; tarayıcı bunu söyler. YouTube, X, Twitch gibi sitelerde video yakalamaya gerek yoktur: sayfanın kendisi gönderilir.

### Bilgisayar boştayken uyusun, telefon uyandırsın

Panelde Ayarlar › **Boştayken bilgisayarı uyut (dk)** ayarlanırsa bilgisayar şu koşullarda uyku moduna geçer: yayın, kayıt, X canlı yayın takibi ya da torrent sürmüyorsa, panel ve telefon uygulaması o kadar dakika kullanılmamışsa ve bilgisayarın başında kimse yoksa (klavye / fare de o kadar süredir kullanılmıyorsa). Boşta ekran açıksa önce kapatılır. Sunucu kapanmaz, bilgisayarla birlikte uyur.

Telefon uygulaması bilgisayar açıkken ağ kartının adresini (MAC) öğrenir. Bilgisayar uykudayken video gönderilince, tam panel açılınca ya da **Bilgisayarı uyandır**'a basılınca ağdan "uyan" paketi (Wake-on-LAN) gönderir. Bilgisayar birkaç saniyede uyanır ve video açılır. **Bilgisayarı uyut** ile telefondan hemen uyutulabilir. Zamanlı yayın / kayıt varsa bilgisayar o saatten 2 dakika önce kendiliğinden uyanır (Windows görevi "SunGate Uyandirma"; yönetici izni gerekmez).

Bir kez yapılacak ayar (Windows, **yönetici** PowerShell): Wi-Fi kartının bilgisayarı uyandırmasına izin verin:

```powershell
powercfg /deviceenablewake "Intel(R) Wi-Fi 6 AX201 160MHz"
```

Kart adı bilgisayara göre değişir: `powercfg /devicequery wake_programmable` listeler. Aygıt Yöneticisi › ağ kartı › Güç Yönetimi'nde "Bu aygıtın bilgisayarı uyandırmasına izin ver" ve "Yalnızca sihirli paket" işaretli olmalı. Kablolu bağlantı Wi-Fi'den daha güvenilir uyanır. Bilgisayar tamamen kapatılırsa ya da hazırda bekletmeye geçerse Wi-Fi'den uyandırılamaz.

Kurulum: APK'yı telefonda açın; Android "bilinmeyen kaynak" izni ister (Ayarlar › Uygulamalar › özel erişim). TV açıksa uygulama onu kendiliğinden bulur.

Yeniden derlemek için (Android SDK gerekir): `mobil` klasöründe `gradle assembleRelease`. Güncellemelerin eskisinin üzerine kurulabilmesi için `mobil/sungate-release.keystore` dosyasını saklayın; kaybolursa telefondaki uygulamayı silip yeniden kurmak gerekir. İmza şifreleri `mobil/keystore.properties` dosyasındadır; GitHub'a gönderilmez. Yeni bir bilgisayarda `mobil/keystore.properties.example` dosyasını bu adla kopyalayıp doldurun.

## Kurulum (tek tık)

Klasörü bilgisayara kopyalayın ve **Baslat** dosyasına çift tıklayın:

| Sistem | Çift tıklanacak dosya |
|---|---|
| Windows | `Baslat.bat` |
| macOS | `mac-linux/Baslat.command` |
| Linux | `mac-linux/baslat.sh` (dosya yöneticisi sorarsa "Çalıştır" / "Terminalde çalıştır") |

İlk açılışta eksik olanları kendisi bulur ve kurar; her biri için önce sorar (Enter = evet):

- **Node.js** (18 veya üstü). Windows'ta winget, macOS'ta Homebrew, Linux'ta apt / dnf / pacman / zypper ile. Bunlar yoksa nodejs.org sayfasını açar.
- **Paketler** (`npm ci`). Sonraki açılışlarda sadece `package-lock.json` değiştiyse yeniden kurar.
- **FFmpeg.** Windows'ta winget (`Gyan.FFmpeg`), macOS'ta `brew install ffmpeg`, Linux'ta paket yöneticisi. Linux'ta bilgisayarın şifresi istenebilir.
- **yt-dlp.** GitHub'daki resmi sürüm, bu sistem ve işlemci için olan dosya `vendor/` klasörüne indirilir. Sistemde zaten kuruluysa (brew, apt, pip) o kullanılır.
- **Ayar dosyası.** `veri/config.json` yoksa `veri/config.example.json`'dan oluşturulur.

Sonra sunucuyu başlatır, tarayıcıda paneli açar ve telefondan açılacak adresi yazar (ör. `http://192.168.1.20:3000`). Sunucu zaten çalışıyorsa sadece paneli açar.

| Windows | macOS (`mac-linux/`) | Linux (`mac-linux/`) | Ne yapar |
|---|---|---|---|
| `Baslat.bat` | `Baslat.command` | `baslat.sh` | Eksikleri kurar, başlatır, paneli açar. Pencere açık kaldıkça çalışır. |
| `Durdur.bat` | `Durdur.command` | `durdur.sh` | Bu klasördeki sunucuyu, bekçisini ve FFmpeg'lerini kapatır. |
| `Islemler.bat` | `Islemler.command` | `islemler.sh` | Menü: arka planda başlat, durum, YouTube motorunu güncelle (YouTube çalışmazsa), bilgisayar açılınca başlat (aç/kapat), YouTube "Yansıt" bileşenini kur. |

Otomatik başlatma: Windows'ta Başlangıç klasörüne kısayol, macOS'ta `~/Library/LaunchAgents/com.sungate.cast.plist`, Linux'ta `~/.config/autostart/sungate-cast.desktop`. Linux'ta ilk açılışta uygulama menüsüne "SunGate Cast" da eklenir.

Arka planda çalışırken sunucu çıktısı `veri/logs/sunucu.log` dosyasına yazılır; aynı kayıtlar arayüzdeki **Günlük** düğmesinde de görünür.

Bütün dosyalar aynı betiği çağırır: `node scripts/sungate.js <komut>` (`baslat`, `durdur`, `durum`, `guncelle`, `otomatik ac|kapat`, `youtube-kur`, `islemler`). Terminalden de kullanılabilir; `npm start` ise sadece sunucuyu çalıştırır.

**macOS'ta ilk açılış:** internetten indirilen `.command` dosyasını macOS ilk seferde engelleyebilir. Dosyaya sağ tıklayıp **Aç** deyin (bir kez yeterli).
**Çift tıklama çalışmazsa** (ZIP açılırken çalıştırma izni kaybolduysa): Terminal'de klasöre girip `chmod +x mac-linux/* scripts/*.sh` çalıştırın ya da doğrudan `bash scripts/calistir.sh` yazın.

> İlk açılışta **Ayarlar › TV'yi bul** ile TV'nin adresini kaydedin. Güvenlik duvarı sorarsa Node.js'e **Özel ağ** izni verin; aksi halde TV bilgisayara bağlanamaz.

## Proje yapısı

```
sungate/
├── server.js              Express sunucusu (API + TV'ye akış)
├── Baslat.bat             Tek tık: eksikleri kurar, başlatır, paneli açar
├── Durdur.bat             Sunucuyu kapatır
├── Islemler.bat           Menü: güncelle, bilgisayar açılınca başlat, YouTube "Yansıt" kurulumu…
├── mac-linux/             Aynı üç dosyanın macOS (.command) ve Linux (.sh) karşılıkları
├── veri/                  Çalışırken oluşan her şey (GitHub'a gönderilmez; eski sürümden geçişte kendiliğinden taşınır):
│   ├── config.json        Ayarlar (arayüzden değiştirilir; ilk açılışta config.example.json'dan oluşur)
│   ├── config.example.json Ayarların örneği (anahtar ve şifre alanları boş; depoda bu var)
│   ├── resume.json, watched.json, stats.json, favorites.json, queue.json, schedules.json …  Kaldığın yerler, izleme geçmişi, favoriler…
│   ├── kayitlar/          Canlı yayın kayıtları
│   ├── uploads/           Telefondan gönderilenler
│   ├── logs/              Kalıcı günlük (14 gün) ve arka plan çıktısı
│   ├── cookies.txt        (isteğe bağlı) Giriş isteyen yayınlar için tarayıcı çerezleri
│   └── hls_output/, gecici/  Geçici dosyalar
├── vendor/                İndirilen araçlar: yt-dlp(.exe), YouTube "Yansıt" bileşeni (depoda yok)
├── scripts/               Başlatıcıların ortak yöneticisi (sungate.js), arka plan başlatıcısı (arkaplan.vbs), Node.js bulucular
├── public/                Web arayüzü
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   ├── i18n/              Çeviri katmanı (i18n.js) ve İngilizce sözlük (en.js)
│   ├── loading.mp4        TV'de gösterilen bekleme ekranı
│   └── sungate.user.js    Tampermonkey eklentisi
├── tarayici-eklentisi/    Chrome/Edge eklentisi (ağ izleyici, açılır pencere, adres tanıma kuralları: detect.js)
├── src/                   Sunucu modülleri
│   ├── core/              AppContext (hizmet kabı), RouteModule (API uçları için temel sınıf)
│   ├── services/          HTTP'den bağımsız iş mantığı (CastService, CastPipeline, SeekService, VodService, TvService, RemoteService, PlaybackService, MediaFileService, RecordService, IntroService, SponsorBlockService, YouTubeSubtitleService, ChapterService, QueueService, DeviceProfileService, AutoNextService, SubSyncService, XtreamService, StreamProbe, SleepService)
│   │   └── sources/       Kaynak çözme: YouTube/yt-dlp (MediaSiteSource), web sayfası (PageSource), doğrudan video/HLS/dosya (DirectSource)
│   ├── routes/            API uçları konu konu (TV/kumanda, IPTV, Xtream, rehber, favoriler, zamanlı yayın, öneriler, altyazı…) — bkz. docs/Kod_Yapisi.md
│   ├── Crypto.js          UCast paket şifrelemesi
│   ├── NetworkUtils.js    TV keşfi (UDP 8998) ve komut gönderimi (UDP 9098)
│   ├── Security.js        Ev ağı ve Host başlığı denetimleri
│   ├── ApiError.js        Hataları anlaşılır mesaja çevirir
│   ├── Scheduler.js       Zamanlı yayın programları
│   ├── Recorder.js        Canlı yayın kaydı, MP4'e çevirme, klasör sınırı
│   ├── FavoritesStore.js  Cihazlar arası ortak favoriler
│   ├── RangeParser.js     TV'nin sarma (HTTP Range) istekleri
│   ├── Logger.js          Konsol + arayüz günlüğü
│   ├── FfmpegPath.js      Windows'ta asıl FFmpeg'i bulur (Chocolatey / Scoop aracısını atlar)
│   ├── HeavyJobs.js       Büyük kanal listesi ve TV rehberini ayrı iş parçacığında çözer
│   ├── JsonGzip.js        Telefona giden büyük API cevaplarını sıkıştırır
│   ├── LocalNet.js        Bilgisayarın ağ kartları (kısa süreli bellekle)
│   ├── LogFile.js         Kalıcı günlük dosyaları (günlük dosya, sınır, arama)
│   ├── Diagnostics.js     Tanı kayıtları (istekler, TV, uyku, bellek, disk) ve sorun raporu
│   ├── TranscodeEngine.js FFmpeg dönüştürme (pipe / HLS)
│   ├── BlackBars.js       Görüntüye gömülü siyah şeritleri bulma ve kırpma hesabı
│   ├── HdrTonemap.js      HDR → SDR renk çevirme (BT.2390 eğrisi, .cube renk tablosu)
│   ├── SegmentIndex.js    İnternet videosunun anahtar kareleri (sarınca ses gecikmesin)
│   ├── RangeRelay.js      YouTube dosyaları için aracı (sınırlı aralıklarla ister, site yavaşlatmaz)
│   ├── HlsRelay.js        Film sitesi HLS aracısı (429'da bekleyip yeniden dener, parça atlanmaz)
│   ├── HlsTools.js        Canlı HLS: kalite seçimi + TV'ye kesintisiz akış
│   ├── VodHls.js          Film yayını: tam uzunlukta liste, istenen parçadan kodlama (TV kumandasıyla sarma)
│   ├── IntroDetect.js     Dizi intro / kapanış jeneriği bulma (ses parmak izi)
│   ├── SceneSearch.js     Replik ara: altyazı metninde sahne bulma
│   ├── Tmdb.js            TMDB istemcisi, dosya adından film/dizi tanıma
│   ├── Recommender.js     Ne izlesem?: kütüphane, izleme günlüğü, öneriler
│   ├── StreamCheck.js     Site adresi açılıyor mu (403): ölü adres yeniden alınır
│   ├── MediaHeaders.js    Eklentinin bildirdiği tarayıcı başlıkları (çerez/Referer), alan adına göre
│   ├── Epg.js             TV rehberi: XMLTV indirme, kanal eşleştirme, şu an / sırada, ızgara
│   ├── Xtream.js          Xtream Codes istemcisi: canlı / film / dizi, rehber, geriye dönük izleme
│   ├── WatchStats.js      İzleme istatistikleri (stats.json)
│   ├── OpenSubtitles.js   İnternetten altyazı: arama, parmak izi, indirme
│   ├── MediaExtractor.js  yt-dlp entegrasyonu ve film arama
│   ├── ArchiveCatalog.js  Internet Archive'daki kamu malı klasikler
│   ├── SubSync.js         Altyazıyı sese hizalar (konuşma algılama + FFT ile kayma ve kare hızı farkı)
│   ├── SileroVad.js       Silero VAD v6 konuşma algılayıcısı (saf JavaScript, models/silero_vad.onnx)
│   ├── AmbientScreen.js   Boşta ekran: saat, hava durumu, fotoğraflar (FFmpeg ile canlı yayın)
│   ├── AmbientFeeds.js    Boşta ekranın bilgileri: namaz vakitleri, döviz / altın, maçlar
│   ├── GuestAccess.js     Misafir modu: karekodla verilen 24 saatlik kısıtlı oturum
│   ├── MultiView.js       Çoklu ekran: 2–4 canlı kanal tek görüntüde, ses seçilen kanaldan
│   ├── SegmentStream.js   Üretilen canlı parçaları TV'ye kesintisiz tek akış olarak verir
│   ├── LiveChannel.js     Art arda üretilen bölümlerden kesintisiz TV yayını (zaman makinesi ve yarışma)
│   ├── YearGame.js        "Hangi yıl?" yarışması: sorular, puanlar, TV yayını, telefonlar
│   ├── TimeMachine.js     Zaman makinesi: seçilen yılın televizyonu, kesintisiz kanal
│   ├── TimeMachineCatalog.js  Zaman makinesinin arşivi: yıla göre arama, ayıklama, yayın akışı
│   ├── QrCode.js          Karekod üretici (kumanda adresi: TV ekranı ve Ayarlar)
│   ├── QuakeWatch.js      Şehrin çevresindeki depremler (AFAD, EMSC): boşta ekranda uyarı, panelde bildirim
│   ├── CityPhotos.js      Boşta ekran için şehrin, yakındaki yerlerin ve köy / kırsal manzara fotoğrafları (Wikimedia Commons)
│   ├── SubtitlePrep.js    Altyazıları (SRT/VTT/ASS, Türkçe kodlama) FFmpeg'e hazırlar
│   ├── MediaInfo.js       Video içindeki ses/altyazı parçaları, yanındaki altyazılar
│   ├── VideoSniffer.js    Sayfadan video yakalama (görünmez tarayıcı, yedek yol; yüklü Chrome/Edge kullanır)
│   ├── PcPower.js         Boştayken bilgisayarı uyutma, zamanlı yayın için uyandırma, uyandırma adresleri (MAC)
│   ├── ProxyManager.js    TV için akış vekili
│   ├── TorrentEngine.js   Torrent akışı
│   ├── M3uParser.js       IPTV listesi ayrıştırıcı
│   ├── FileBrowser.js     Yerel dosya gezgini
│   └── ConfigManager.js   Ayar dosyası
└── docs/                  Teknoloji rehberi (Teknoloji_Rehberi.md), kod yapısı (Kod_Yapisi.md) ve TV protokolü (TV_Protokolu.md)
```

## Testler

```bash
npm test
```

Şifreleme, HLS liste işleme, hata açıklamaları, ayar doğrulama, zamanlayıcı, güvenlik denetimleri, dosya sıralaması ve Tampermonkey eklentisi için otomatik testler (`test/` klasörü) çalışır. TV'ye hiçbir komut göndermez, `config.json`'a yazmaz. Kod değiştirdikten sonra çalıştırın.

## UCast protokolü (özet)

TV'ye komutlar UDP **9098** portundan `json=<şifreli veri>` biçiminde gider. TV kendini UDP **8998** üzerinden periyodik yayınla duyurur.

Şifreleme:

1. Her paket için **rastgele 11 karakterlik** bir anahtar üretilir.
2. JSON'un UTF-8 baytları bu anahtarla döngüsel XOR'lanır ve Base64'e çevrilir.
3. Anahtar Base64 metninin sonuna eklenir.
4. Karakter takası yapılır: `[0] ↔ [son]` ve `[2] ↔ [son-2]`.
5. Başına `json=` eklenir.

Çözme işlemi bu adımların tersidir. Ayrıntılar için [docs/TV_Protokolu.md](docs/TV_Protokolu.md) dosyasına bakın.

## Güvenlik

Sunucu yalnızca ev ağından (192.168.x.x, 10.x.x.x vb.) gelen isteklere cevap verir. Ayrıca yalnızca IP adresi, `localhost` veya bilgisayarın ağ adıyla açıldığında çalışır; yabancı bir alan adı üzerinden gelen istekler (DNS rebinding saldırısı) reddedilir. Dosya, ayar ve vekil API'leri başka web sitelerinden çağrılamaz. Yerel dosya akışı sadece video/ses dosyalarını sunar. Yine de sunucuyu internete açık bir ağda çalıştırmayın.

## Lisans ve sorumluluk

[MIT lisansı](LICENSE) ile yayınlanır.

Bu proje Sungate, UCast ya da başka bir üreticiyle bağlantılı değildir. Onlar tarafından desteklenmez. Marka adları yalnızca hangi cihazlarla uyumlu olduğunu belirtmek için geçer. Cihazla konuşan kod, birlikte çalışabilmek için bağımsız olarak yazılmıştır ve üreticinin hiçbir kodunu ya da dosyasını içermez.

SunGate Cast yalnızca bir aktarma aracıdır, içerik sağlamaz. Gönderdiğiniz video, kanal listesi ve dosyaları izleme hakkınız olduğundan emin olmak sizin sorumluluğunuzdadır.
