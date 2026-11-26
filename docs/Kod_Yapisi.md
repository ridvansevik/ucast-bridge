# Kod yapısı ve server.js'i parçalama planı

`server.js` her şeyi tek dosyada tutuyordu (3550 satır, ~60 konu, global değişkenler). Şu an 1777 satır. Dosya küçük ve
güvenli adımlarla katmanlara ayrılıyor. Her adımda davranış aynı kalıyor ve testler geçiyor.

## Katmanlar

```
server.js              Başlatma: hizmetleri kurar, ara katmanları (güvenlik, şifre) ve modülleri bağlar
src/core/              Çatı: AppContext (hizmet kabı), RouteModule (API uçları için temel sınıf), AppError
src/services/          İş mantığı. HTTP bilmez: req/res yok, Express yok
src/routes/            API uçları. Sadece girdi kontrolü + hizmeti çağırma + JSON cevap
src/*.js               Alan modülleri (Xtream, Epg, NetworkUtils, TranscodeEngine…). Zamanla services/'e taşınacak
```

Bağımlılık yönü tek taraflı: `routes → services → alan modülleri`. Bir hizmet asla `req`/`res`
almaz; bir uç asla başka bir ucu HTTP ile çağırmaz, ortak işi bir hizmete koyar.

### AppContext

Hizmetler adla kaydedilir, modüller global değişken yerine buradan ister:

```js
const appContext = new AppContext({ config: ConfigManager, logger: Logger, errors: { sendError, handleError, contextOf } });
appContext.register('xtream', new XtreamService());
appContext.get('xtream').xmltvUrl();
```

Testte gerçek hizmet yerine sahtesi kaydedilir (bkz. `test/routes.test.js`, `test/routes2.test.js`). Ağ, dosya ve TV gerekmez.

### AppError

Hizmetler HTTP bilmez ama "bu kullanıcı hatası" diyebilmelidir:

```js
throw new AppError('SLEEP_NO_END', 'Şu an sonu belli bir video oynatılmıyor.', { status: 409, hint: '…' });
```

RouteModule bunu olduğu gibi JSON'a çevirir (durum, kod, ipucu). Beklenmeyen hatalar (`Error`) genel
hata yolundan (`handleError`) geçer ve günlüğe yazılır.

### Bağımlılıkları dışarıdan alan hizmetler

Başka bir hizmetin durumuna (oynatma, TV) dokunan bir hizmet bunları kendisi okumaz, kurulurken fonksiyon olarak alır.
Örnek `SleepService`: `playback()`, `position(pb)`, `tvIp()`, `stopPlayback()`, `sendKey(ip, key)`
ve test için `now` ile `timers`. Böylece test sahte saatle saniyesinde çalışır ve TV'ye komut gitmez.

### RouteModule

```js
class OrnekRoutes extends RouteModule {
    routes(r) {
        r.get('/api/ornek', this.handle(this.liste));
    }
    async liste(req, res) {
        if (!req.query.q) return this.fail(res, 400, 'Arama boş.', { code: 'BAD_INPUT' });
        res.json({ success: true, items: await this.ctx.get('ornek').ara(req.query.q) });
    }
    // İsteğe bağlı: konuya özel hata cevabı
    onError(err, req, res) { super.onError(err, req, res); }
}
// server.js'de eski bloğun yerine:
new OrnekRoutes(appContext).mount(app);
```

- `handle()` async hataları yakalar, try/catch yazmaya gerek kalmaz.
- `mount()` uçları eski bloğun bulunduğu yere bağlar. Böylece güvenlik ve şifre ara katmanlarının
  sırası değişmez.

## Taşınanlar

| Konu | Uçlar | Dosyalar |
|---|---|---|
| IPTV | `/api/parse-m3u`, `/api/iptv/check` | `routes/IptvRoutes.js`, `services/StreamProbe.js` |
| Xtream Codes | `/api/xtream*` | `routes/XtreamRoutes.js`, `services/XtreamService.js` |
| TV rehberi | `/api/epg/*` | `routes/EpgRoutes.js` (+ `src/Epg.js`) |
| İstatistik | `/api/stats` | `routes/StatsRoutes.js` (+ `src/WatchStats.js`) |
| Favoriler | `/api/favorites` | `routes/FavoritesRoutes.js` (+ `src/FavoritesStore.js`) |
| Zamanlı yayın, uyku | `/api/schedules*`, `/api/sleep` | `routes/ScheduleRoutes.js`, `services/SleepService.js` |
| Film katalogları | `/api/films/search`, `/api/archive/*` | `routes/CatalogRoutes.js` |
| Öneriler (TMDB) | `/api/recs/*` | `routes/RecsRoutes.js` |
| İnternetten altyazı | `/api/subs/*` | `routes/SubsRoutes.js` |
| Oynatma durumu | (`/api/playback`, kumanda, uyku, dakikaya git… hepsi okur) | `services/PlaybackService.js` |
| Video gönderme | `/api/cast` | `routes/CastRoutes.js`, `services/CastService.js` (istek), `services/CastPipeline.js` (gönderme hattı), kaynak türleri `services/sources/` |
| Dakikaya git, ses / altyazı değiştir | `/api/seek` | `routes/SeekRoutes.js`, `services/SeekService.js` |
| Film (VOD) yayını | `/vod/:id/*` | `routes/VodRoutes.js`, `services/VodService.js` (+ `src/VodHls.js`) |
| TV ile konuşma | `/api/devices`, `/api/discover`, `/api/cast/music|image|m3u`, `/api/remote*` | `routes/TvRoutes.js`, `services/TvService.js`, kumanda `services/RemoteService.js` (+ `src/NetworkUtils.js`, protokol: `docs/TV_Protokolu.md`) |
| Oynatma çevresi | `/api/playback`, `/api/seek/preview`, `/api/intro*`, `/api/autonext/cancel`, `/api/subsync` | `routes/PlaybackRoutes.js`, `services/IntroService.js`, `services/AutoNextService.js`, `services/SubSyncService.js` |
| Bilgisayardaki dosyalar, kaldığın yer | `/api/drives`, `/api/files`, `/api/files/neighbors`, `/api/media/info`, `/api/media/thumb`, `/api/resume*` | `routes/FilesRoutes.js`, `services/MediaFileService.js` (+ `src/FileBrowser.js`, `src/MediaInfo.js`, `src/ResumeStore.js`) |
| Canlı yayın kaydı | `/api/record*` | `routes/RecordRoutes.js`, `services/RecordService.js` (+ `src/Recorder.js`; zamanlı kayıt da `recordService.record()` çağırır) |

## Sıradaki adımlar (riski azdan çoğa)

Her adım ayrı yapılır ve davranışı değiştirmez. Önce testi yazılır, sonra taşınır.

1. ~~Kendi başına duran konular~~ (yapıldı). Kalanlar: günlük, sağlık, yt-dlp güncelleme, YouTube
   "Yansıt". Sağlık ucu birçok hizmetin durumunu topladığı için en sona kalır.
2. **Dosyalar:** ~~dosya gezgini, video bilgisi, kaldığın yer~~ (yapıldı: `MediaFileService` + `FilesRoutes`,
   `test/files-routes.test.js`). ~~Kayıtlar~~ (yapıldı: `RecordService` + `RecordRoutes`, `test/record-routes.test.js`).
   Kalanlar: yükleme (`/api/upload*`, `/media/:file`), slayt gösterisi.
3. ~~**TV ile konuşma:** `TvService`~~ (yapıldı). TV adresi seçimi, keşif, kumanda ve bütün TV
   komutları `TvService`'ten geçer; `global.LAST_TV_IP` kalktı (`tvService.lastIp`). `NetworkUtils`
   artık yalnızca "taşıyıcı": dışarıdan verilir, testte sahtesi takılır. Kumandanın oynatma durumuna
   etkisi şimdilik server.js'deki `'playback'` köprüsünde; 4. adımda `PlaybackService` olur.
4. ~~**Oynatma durumu:** `PlaybackService`~~ (yapıldı). Global `AppState` kalktı. Oynatılan yayın, son
   gönderim, konum tahmini, duraklat / devam tek sınıfta ve olay yayıyor (`started`, `ended`,
   `paused`, `resumed`). "Kaldığın yer" kaydı ve intro bilgisi bu olayları dinliyor; kumanda ve uyku
   zamanlayıcısı durumu doğrudan değiştirmek yerine `applyKey()` / `stop()` çağırıyor.
   Intro atlama ve otomatik sonraki bölüm 6. adımda hizmet oldu.
5. **Gönderme hattı (`/api/cast`, ~600 satır).** Parça parça yapılıyor:
   - ~~5a. HTTP'den ayırma~~ (yapıldı). `CastService.cast(istek)` tek giriş. İsteği okuma ve doğrulama
     (`normalize`) saf ve testli; başka siteden gelen isteğin güvenlik kuralları da burada. Hatalar
     `AppError` olarak çıkar. Zamanlı yayın, dakikaya git, altyazı hizalama ve sonraki bölüm artık
     loopback HTTP yerine `castService.cast()` çağırıyor.
   - ~~5b. Kaynak çözme~~ (yapıldı). Film oturumu `VodService` oldu (global `vodSession` kalktı; `/vod/*`
     uçları `VodRoutes`). `deliverCast` içindeki üç dal `src/services/sources/` altında ayrı sınıflar:
     `MediaSiteSource` (yt-dlp), `PageSource` (görünmez tarayıcı), `DirectSource` (HLS / DASH / link /
     dosya). Hepsi `SourceResolver`'dan türer, bağımlılıkları dışarıdan alır, sahtelerle testlidir
     (`test/sources.test.js`). Hat bir "iş" nesnesi hazırlar, türü seçer, `resolve(job)` çağırır.
     Torrent ayrı bir dal değil: torrent akışı `/api/torrent/stream/` linki olarak `DirectSource`'tan geçer.
   - ~~5c. Gönderme hattı ve dakikaya git~~ (yapıldı). `deliverCast` server.js'den çıktı: `CastPipeline`
     adım adım metotlar (altyazı, kaynak türü, bekleme ekranı, TV'ye gönderme, oynatma durumu), sahtelerle
     testli (`test/pipeline.test.js`). Dakikaya git `SeekService` oldu (hızlı VOD yolu + yeniden gönderme,
     `test/seek-service.test.js`); intro atlama ve YouTube "Yansıt" artık `/api/cast` ve `/api/seek`'i
     HTTP ile değil doğrudan hizmetle çağırıyor.
6. ~~**Oynatma çevresi**~~ (yapıldı). Kumanda tuşu `RemoteService` (TV'ye gönder → oynatma durumu →
   bilgisayardaki yan etkiler; `/api/remote` ve YouTube "Yansıt" aynı yoldan). Intro atlama
   `IntroService`, otomatik sonraki bölüm `AutoNextService`, altyazı hizalama `SubSyncService`.
   Zamanlayıcılı ikisi `start()` / `stop()` ile çalışır, saat ve zamanlayıcı dışarıdan verilir
   (`test/playback-extras.test.js`). Uçları `PlaybackRoutes`: `/api/playback`, `/api/seek/preview`,
   `/api/intro`, `/api/intro/skip`, `/api/autonext/cancel`, `/api/subsync`.
   Artık hiçbir modül kendi sunucusuna HTTP isteği atmıyor (loopback kalmadı).
   Kalan oynatma uçları server.js'de: replik arama (`/api/scenes`), "Ne dedi?" (`/api/transcript`),
   kare kaydetme (`/api/snapshot`).

## Telefondan doğrudan gönderme (sunucusuz) için

Android uygulaması Java'dır, Node kodu telefonda çalışmaz. Ortak olan şey **TV protokolüdür**: UCast
komutları, port 9098, keşif yayını 8998. Bugün bu protokol iki yerde ayrı ayrı yazılı:

- bilgisayarda `src/NetworkUtils.js`,
- telefonda `mobil/.../Ucast.java` ve `TvLink.java`.

Telefonda `MediaServer.java` ve `TsMuxer.java` da zaten var.

Hedef:

1. `TvService` protokolün tek "sözleşmesi"dir: hangi komut hangi biçimde gider. Sözleşme
   [docs/TV_Protokolu.md](TV_Protokolu.md) dosyasında; Java tarafı aynı sözleşmeyi uygular.
2. Telefonun kendi başına yapabildikleri (telefondaki dosya, doğrudan oynayan IPTV / m3u8 linki,
   Xtream listesi, kumanda) sunucu gerektirmez. Xtream ve rehber mantığı zaten HTTP'den bağımsız
   (`XtreamService`, `Epg`), Java'ya birebir çevrilebilecek kadar sade.
3. Dönüştürme (FFmpeg), YouTube çözme (yt-dlp) ve torrent bilgisayarda kalır. Telefon bunları
   bulduğu bir SunGate sunucusuna devreder (bugünkü `scanForPc` yolu).
