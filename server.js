/**
 * SunGate Cast — Express Backend
 * 
 * UCast alıcısı olan TV kutularına / uydu alıcılarına (denendiği cihaz: Sungate VIP Star Plus HD)
 * video gönderen web uygulamasının sunucusu.
 * 
 * Tüm iş mantığı src/ altındaki modüler sınıflara devredilmiştir:
 *   - Crypto           : UCast XOR şifreleme (Tersine mühendislik ile kırılmış)
 *   - MediaExtractor   : YouTube/Twitch/Twitter link çözme (yt-dlp)
 *   - TranscodeEngine  : FFMPEG canlı transcoding motoru
 *   - VideoSniffer     : Puppeteer bot (web sitelerinden video yakalama)
 *   - ProxyManager     : Proxy store + route yönetimi
 *   - NetworkUtils     : Ağ yardımcıları + UDP gönderimi + IR kumanda komutları
 *   - M3uParser        : IPTV kanal listesi ayrıştırıcı
 *   - FileBrowser      : Yerel dosya gezgini
 * 
 * Endpoints:
 *   POST /api/cast           — Video URL'sini şifreler ve TV'ye gönderir
 *   POST /api/remote         — TV'ye kumanda komutu gönderir (play/pause/seek/stop vb.)
 *   GET  /api/remote/commands — Kullanılabilir kumanda komutlarını listeler
 *   GET  /api/playback       — Şu anki oynatma durumunu döndürür
 *   POST /api/seek           — Oynatılan videoyu istenen dakikadan yeniden başlatır
 *   POST /api/parse-m3u      — M3U listesini ayrıştırır
 *   GET  /api/drives         — Windows disk sürücülerini listeler
 *   GET  /api/files          — Dizin içeriğini listeler
 *   GET  /proxy/:id          — Video proxy akışı (ProxyManager yönetir)
 */

// Çalışırken oluşan dosyalar veri/ klasöründe (src/Paths.js). Eski sürümün proje klasörüne yazdıkları
// ilk açılışta oraya taşınır; ayar dosyası okunmadan önce yapılmalı.
const Paths = require('./src/Paths');
const movedToData = Paths.migrate();

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');

const NetworkUtils = require('./src/NetworkUtils');
const MediaExtractor = require('./src/MediaExtractor');
const TranscodeEngine = require('./src/TranscodeEngine');
const VideoSniffer = require('./src/VideoSniffer');
const MediaHeaders = require('./src/MediaHeaders');
const ProxyManager = require('./src/ProxyManager');
const Logger = require('./src/Logger');
if (movedToData.length) Logger.info('SERVER', `📁 Ayarlar ve kayıtlar veri/ klasörüne taşındı: ${movedToData.join(', ')}`);
const FileBrowser = require('./src/FileBrowser');

const Crypto = require('./src/Crypto');
const TorrentEngine = require('./src/TorrentEngine');
const M3uParser = require('./src/M3uParser');
const ConfigManager = require('./src/ConfigManager');
const { explainError, sendError, handleError } = require('./src/ApiError');
const { Readable } = require('stream');
const { parseRangeHeader } = require('./src/RangeParser');

// Aracı program (Chocolatey / Scoop) atlanır: film ve sarma daha çabuk başlar. Arka planda; bulunana dek eskisi kullanılır.
require('./src/FfmpegPath').useReal(Logger);

// ─── Sınıf Örnekleri ───
const mediaExtractor = new MediaExtractor();
const transcodeEngine = new TranscodeEngine();
const videoSniffer = new VideoSniffer({ timeout: 20000 });
const proxyManager = new ProxyManager(transcodeEngine);
const HlsTools = require('./src/HlsTools');
const { VodSession } = require('./src/VodHls');
const hlsBridge = new HlsTools.Bridge();
const torrentEngine = new TorrentEngine();

// ─── Oynatma durumu (src/services/PlaybackService.js) ───
// Şu an oynatılan yayın, son gönderim, altyazı hizalama ve kayıt kaynağı. Olay yayar:
// 'started', 'ended', 'paused', 'resumed' (kaldığın yer kaydı bunları dinler).
const { PlaybackService } = require('./src/services/PlaybackService');
const playbackService = new PlaybackService({
    logger: Logger,
    // Film VOD olarak gidiyorsa TV'nin istediği parçalar gerçek konumu sınırlar: TV kendi
    // kumandasıyla duraklatılsa bile tahmin ileri kaçmaz (kaldığın yer doğru kalır, duraklatılmış
    // filmde "sonraki bölüm" yanlışlıkla açılmaz).
    positionLimit: (pb) => vodService.positionLimit(pb),
    // Sonraki bölüm geri sayımı arayüzde görünsün
    decorate: (pb) => ({ autoNext: autoNextService.countdown(pb) || queueService.countdown(pb) })
});


/** Saniye → "1:05:30" / "0:40" (saat yoksa dakika:saniye) */
function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s2 = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}


// TV'den gelecek asenkron cevaplar için global hafıza
let latestDvbChannels = null;


// ─── Altyazı Kaydırma Mantığı TranscodeEngine'e Taşındı ───

/** İsteğin yoluna göre hata açıklama bağlamı (ApiError.explainError için) */
function contextOf(req) {
    const p = req.path || '';
    if (p.startsWith('/api/torrent')) return 'torrent';
    if (p.startsWith('/api/files') || p.startsWith('/api/drives')) return 'files';
    if (p.startsWith('/api/parse-m3u')) return 'm3u';
    if (p.startsWith('/api/dvb')) return 'dvb';
    if (p.startsWith('/api/remote') || p.startsWith('/api/discover') || p.startsWith('/api/cast/')) return 'tv';
    if (p.startsWith('/api/cast')) return 'cast';
    return '';
}

/** Kalite adı → hedef yükseklik ve bit hızı sınırları */
function qualityParams(q) {
    // Cihaz testindeki bit hızı adımı geçtiyse tavan yükselir (src/DeviceProfile.js)
    return require('./src/DeviceProfile').qualityParams(q, deviceCaps());
}

// ─── Express Kurulumu ───
const app = express();
// Kalıcı günlük ve sorun raporu (src/LogFile.js, src/Diagnostics.js): her istekten önce kurulur
const LogFile = require('./src/LogFile');
const { Diagnostics } = require('./src/Diagnostics');
const logFile = new LogFile({ dir: Paths.data('logs') });
Logger.attach(logFile);
process.on('exit', () => logFile.close());
const diagnostics = new Diagnostics({
    logger: Logger, file: logFile, version: require('./package.json').version,
    config: () => ConfigManager.getAll(),
    devices: () => tvService.devices(),
    ffmpegCount: () => TranscodeEngine._activeProcesses.size,
    state: () => {
        const { playback, history, ...pb } = playbackService.view() || {};
        return {
            oynatma: playback || pb, tv: tvService.devices().map(d => ({ ip: d.ip, ad: d.name, sonSinyalSn: Math.round((Date.now() - d.lastSeen) / 1000) })),
            ffmpeg: { acik: TranscodeEngine._activeProcesses.size, encoder: TranscodeEngine._encoderSupport }, ytdlp: ytdlpState.version,
            kayit: !!recorder.current, bosEkran: ambient.active, bellekMB: Math.round(process.memoryUsage().rss / 1048576)
        };
    }
});
app.use(diagnostics.requests());
const PORT = process.env.PORT || ConfigManager.get('serverPort');
// Film sitesi HLS'i FFmpeg'e bu aracıyla verilir: 429'da bekleyip yeniden dener, parça atlanmaz (src/HlsRelay.js)
const hlsRelay = new (require('./src/HlsRelay').HlsRelay)({ port: PORT, logger: Logger, mediaHeaders: require('./src/MediaHeaders') });
// YouTube dosyaları: site tek parça isteği yavaşlatıyor, aracı parça parça ister (src/RangeRelay.js)
const rangeRelay = new (require('./src/RangeRelay').RangeRelay)({ port: PORT, logger: Logger, mediaHeaders: require('./src/MediaHeaders') });

// ─── Bekleme Videosu Oluşturucu ───
function ensureLoadingVideo() {
    const loadingPath = path.join(__dirname, 'public', 'loading.mp4');
    if (fs.existsSync(loadingPath)) return;

    Logger.info('SERVER', '⏳ Bekleme ekranı videosu (loading.mp4) oluşturuluyor...');
    const { spawn } = require('child_process');
    const ffmpegArgs = [
        '-f', 'lavfi',
        '-i', 'color=c=black:s=1280x720:d=30',
        '-vf', "drawtext=text='SunGate Cast hazirlaniyor':fontcolor=white:fontsize=40:x=(w-text_w)/2:y=(h-text_h)/2",
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        // Kutunun kesin açabildiği biçim (8 bit, Main 3.1, 25 kare) + hızlı başlangıç
        '-pix_fmt', 'yuv420p', '-profile:v', 'main', '-level:v', '3.1', '-r', '25',
        '-movflags', '+faststart',
        '-y', loadingPath
    ];
    const child = spawn('ffmpeg', ffmpegArgs, { windowsHide: true });
    child.on('error', (err) => {
        Logger.warn('SERVER', `Bekleme videosu oluşturulamadı: ${err.code === 'ENOENT' ? 'ffmpeg bulunamadı' : err.message}`);
    });
    child.on('close', (code) => {
        if (code === 0) Logger.success('SERVER', '✅ Bekleme ekranı videosu başarıyla oluşturuldu.');
    });
}
ensureLoadingVideo();
TranscodeEngine.probeEncoders().catch(() => {});
// Önceki çalışmadan (kapanma/çökme) kalan film parçaları diski doldurmasın
setTimeout(() => { try { require('./src/VodHls').VodSession.cleanupDirs(Paths.data('hls_output')); } catch (e) { } }, 3000).unref();
// readrate desteği ilk film gönderiminde beklenmesin diye şimdiden öğrenilir

// ═══════════════════════════════════════════════
// Güvenlik: Sadece ev ağından erişim + başka sitelerden gelen istekleri engelle
// ═══════════════════════════════════════════════

const { isLanAddress, isTrustedHost, signPath, verifyPath, hashPin, checkPin, sessionToken, LoginLimiter, isLoopback, isWebUrl, isCrossSiteLoad, isInternetShare, isProxied } = require('./src/Security');

/** TV'ye verilecek yerel dosya adresi (imzalı: ağdaki başka cihaz başka dosya isteyemez) */
/** Cihaz testinde TV'nin açtığı ek biçimler (H.265, 1080p 60 kare); test yapılmadıysa hepsi kapalı */
function deviceCaps() {
    const DeviceProfile = require('./src/DeviceProfile');
    try { return DeviceProfile.caps(DeviceProfile.normalize(ConfigManager.get('tvProfile'))); } catch (e) { return {}; }
}

function localFileUrl(host, filePath) {
    return `http://${host}:${PORT}/api/stream-local?path=${encodeURIComponent(filePath)}&t=${signPath(filePath)}`;
}

// ── Panel şifresi (isteğe bağlı; guvenlik.json'da, scrypt ile) ──
const JsonFile = require('./src/JsonFile');
const AUTH_FILE = Paths.data('guvenlik.json');
const Auth = {
    pinHash: null,
    limiter: new LoginLimiter(),
    load() {
        let s = {};
        try { s = JsonFile.read(AUTH_FILE) || {}; } catch (e) {
            // Şifre var mıydı bilinmiyor: güvenli taraf, ağdaki cihazlara kapalı kalmak (bu bilgisayardan her zaman girilir)
            s = { pinHash: 'okunamadi' };
            Logger.error('SECURITY', `guvenlik.json okunamadı; panel ağdaki cihazlara kapatıldı: ${e.message}. Bu bilgisayarda Ayarlar › Güvenlik'ten şifreyi yeniden koyun.`);
        }
        this.pinHash = s.pinHash || null;
        this.castKey = typeof s.castKey === 'string' ? s.castKey : '';
    },
    save() {
        JsonFile.write(AUTH_FILE, { pinHash: this.pinHash, ...(this.castKey ? { castKey: this.castKey } : {}) });
    },
    /** Yer iminin (bookmarklet) içindeki anahtar: ilk istendiğinde üretilir, sunucu yeniden başlasa da aynı kalır */
    bookmarkKey() {
        if (!this.castKey) {
            this.castKey = crypto.randomBytes(18).toString('base64url');
            try { this.save(); } catch (e) { Logger.warn('SECURITY', `Yer imi anahtarı kaydedilemedi: ${e.message}`); }
        }
        return this.castKey;
    },
    get enabled() { return !!this.pinHash; },
    token() { return sessionToken(this.pinHash); },
    cookie(req) {
        const m = /(?:^|;\s*)sg_auth=([^;]+)/.exec(req.headers.cookie || '');
        try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
    },
    /** Bu istek şifre engelinden geçer mi? */
    ok(req) {
        if (!this.enabled || isLoopback(req.socket.remoteAddress)) return true;
        const tok = this.token();
        const c = this.cookie(req);
        const a = Buffer.from(c), b = Buffer.from(tok);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
        const h = req.headers['x-sungate-pin'];
        if (typeof h !== 'string' || !h || h.length > 64) return false;
        // Başlıkla deneme de giriş sayfasıyla aynı sınıra tabi (tahminle şifre kırılamasın)
        const ip = String(req.socket.remoteAddress || '');
        if (this.limiter.waitMs(ip)) return false;
        if (checkPin(h, this.pinHash)) { this.limiter.ok(ip); return true; }
        this.limiter.fail(ip);
        return false;
    }
};
Auth.load();
// Misafir modu: şifreyi bilmeyen telefon karekodla yalnız küçük kumandaya ulaşır (src/GuestAccess.js)
const { GuestAccess } = require('./src/GuestAccess');
const guests = new GuestAccess({ file: Paths.data('misafir.json'), pinEnabled: () => Auth.enabled });
// TV'nin (şifre giremeyen cihaz) okuduğu adresler ve giriş sayfası: şifre sorulmaz.
// Bunlar ya imzalı/rastgele adreslerdir (stream-local, down, media, kayıt) ya da sadece o an
// TV'ye gönderilen yayını verir (proxy, hls).
// /relay/: FFmpeg'in film sitesine aracısı; kendisi sadece bu bilgisayardan gelen isteği kabul eder
const AUTH_FREE = [/^\/proxy\//, /^\/hls\//, /^\/relay\//, /^\/vod\//, /^\/down\//, /^\/media\//, /^\/ambient\//, /^\/zaman\//, /^\/yarisma\//, /^\/dortlu\//, /^\/live\//, /^\/api\/stream-local$/, /^\/api\/dvb\/stream\//,
    /^\/api\/torrent\/stream\//, /^\/api\/dvb\/playlist\.m3u$/, /^\/dvb\//, /^\/api\/health$/, /^\/api\/login$/, /^\/giris$/, /^\/misafir$/, /^\/oyun$/, /^\/api\/yeargame\/play$/,
    /^\/(app\.js|style\.css|giris\.js|misafir\.js|oyun\.js|i18n\/(en|i18n)\.js|favicon\.ico|loading\.mp4|manifest\.webmanifest|icon[\w-]*\.(png|svg)|SunGate-Mobil\.apk)$/];
const SubtitlePrep = require('./src/SubtitlePrep');
const MediaInfo = require('./src/MediaInfo');
const { IntroStore } = require('./src/IntroDetect');
const SceneSearch = require('./src/SceneSearch');
const SubSync = require('./src/SubSync');
// Dizi bölümlerinin intro / kapanış jeneriği (komşu bölümlerin sesi karşılaştırılarak bulunur)
const Intro = new IntroStore();
const introDeps = { duration: async (f) => (await MediaInfo.probe(f)).duration };

const ResumeStore = require('./src/ResumeStore');
const resumeStore = new ResumeStore();
const { Tmdb } = require('./src/Tmdb');
const { Recommender } = require('./src/Recommender');
const tmdb = new Tmdb({ key: () => ConfigManager.get('tmdbKey') });
const recommender = new Recommender({ tmdb, resumeStore, folders: () => ConfigManager.get('libraryFolders') });
const { OpenSubtitles, langOrder, langOfFile } = require('./src/OpenSubtitles');
const subs = new OpenSubtitles({ key: () => ConfigManager.get('osKey'), user: () => ConfigManager.get('osUser'), pass: () => ConfigManager.get('osPass') });

/** Oynatılan filmin konumunu "kaldığın yer" olarak kaydeder (canlı yayınlarda değil) */
function saveResume(pb = playbackService.current) {
    if (!pb || !pb.seekable || !pb.resumeKey) return;
    // Başlıksız gönderilen dosyada listede "SunGate Video" yerine dosya adı görünsün
    const title = pb.title && pb.title !== 'SunGate Video' ? pb.title : path.basename(String(pb.resumeKey)).replace(/\.[^.]+$/, '');
    const pos = playbackService.position(pb);
    const r = resumeStore.update(pb.resumeKey, pos, { duration: pb.duration, title });
    if (r === 'finished') Logger.info('RESUME', `🏁 "${pb.title}" bitmiş sayıldı; kaldığın yer silindi.`);
    // Öneriler için izleme günlüğü (10 dk+ izlenen veya biten)
    recommender.noteProgress({ key: pb.resumeKey, title, pos, duration: pb.duration, finished: r === 'finished' });
}
// Durdurulunca, duraklatılınca, başka video açılınca, uyku zamanlayıcısı kapatınca
playbackService.on('ended', (pb) => saveResume(pb));
playbackService.on('paused', (pb) => saveResume(pb));
// Yerel dosyanın intro / jenerik bilgisi (yoksa arka planda bulunur)
playbackService.on('started', (pb) => setImmediate(() => introService.attach(pb)));
// Çökme / elektrik kesintisinde en fazla 30 sn kaybolsun
setInterval(() => { if (playbackService.current && playbackService.current.isPlaying) saveResume(); }, 30000).unref();
// İzleme istatistikleri: oynatma sürdükçe süre eklenir (stats.json, sadece bu bilgisayarda)
const { WatchStats } = require('./src/WatchStats');
const { Epg } = require('./src/Epg');
const { AppContext } = require('./src/core/AppContext');
const { XtreamService } = require('./src/services/XtreamService');
const { StreamProbe } = require('./src/services/StreamProbe');
const { IptvRoutes } = require('./src/routes/IptvRoutes');
const { XtreamRoutes } = require('./src/routes/XtreamRoutes');
const { EpgRoutes } = require('./src/routes/EpgRoutes');
const { StatsRoutes } = require('./src/routes/StatsRoutes');
const { SleepService } = require('./src/services/SleepService');
const { AmbientScreen, phoneUrl } = require('./src/AmbientScreen');
const QrCode = require('./src/QrCode');
const { CityPhotos } = require('./src/CityPhotos');
const { AmbientFeeds } = require('./src/AmbientFeeds');
const { QuakeWatch } = require('./src/QuakeWatch');
const { FavoritesRoutes } = require('./src/routes/FavoritesRoutes');
const { GuestRoutes } = require('./src/routes/GuestRoutes');
const { TimeMachine } = require('./src/TimeMachine');
const { TimeMachineCatalog } = require('./src/TimeMachineCatalog');
const { TimeMachineRoutes } = require('./src/routes/TimeMachineRoutes');
const { YearGame } = require('./src/YearGame');
const { YearGameRoutes } = require('./src/routes/YearGameRoutes');
const { MultiView } = require('./src/MultiView');
const { MultiViewRoutes } = require('./src/routes/MultiViewRoutes');
const { ScheduleRoutes } = require('./src/routes/ScheduleRoutes');
const { CatalogRoutes } = require('./src/routes/CatalogRoutes');
const { RecsRoutes } = require('./src/routes/RecsRoutes');
const { SubsRoutes } = require('./src/routes/SubsRoutes');
const { TvService } = require('./src/services/TvService');
const { TvRoutes } = require('./src/routes/TvRoutes');
const { CastService } = require('./src/services/CastService');
const { CastRoutes } = require('./src/routes/CastRoutes');
const { VodService } = require('./src/services/VodService');
const { VodRoutes } = require('./src/routes/VodRoutes');
const { MediaSiteSource } = require('./src/services/sources/MediaSiteSource');
const { BlackBars } = require('./src/BlackBars');
const { PageSource } = require('./src/services/sources/PageSource');
const { DirectSource } = require('./src/services/sources/DirectSource');
const { CastPipeline } = require('./src/services/CastPipeline');
const { SeekService } = require('./src/services/SeekService');
const { SeekRoutes } = require('./src/routes/SeekRoutes');
const { RemoteService } = require('./src/services/RemoteService');
const { AutoNextService } = require('./src/services/AutoNextService');
const { IntroService } = require('./src/services/IntroService');
const { SubSyncService } = require('./src/services/SubSyncService');
const { PhoneAudio } = require('./src/PhoneAudio');
const { PlaybackRoutes } = require('./src/routes/PlaybackRoutes');
const { FilesRoutes } = require('./src/routes/FilesRoutes');
const { RecordRoutes } = require('./src/routes/RecordRoutes');
const { RecordService } = require('./src/services/RecordService');
const { SponsorBlockService } = require('./src/services/SponsorBlockService');
const { YouTubeSubtitleService } = require('./src/services/YouTubeSubtitleService');
const { ChapterService } = require('./src/services/ChapterService');
const { MediaFileService } = require('./src/services/MediaFileService');
const { AppError } = require('./src/core/AppError');
const watchStats = new WatchStats();

// ─── Hizmet kabı (src/core/AppContext.js) ───
// server.js parça parça modüllere ayrılıyor: src/services (iş mantığı, HTTP'den bağımsız) ve
// src/routes (API uçları, RouteModule'den türer). Yeni modüller hizmetleri global'den değil buradan alır.
const appContext = new AppContext({ config: ConfigManager, logger: Logger, errors: { sendError, handleError, explainError, contextOf } });
appContext.register('castKey', () => Auth.bookmarkKey());
appContext.register('mediaExtractor', mediaExtractor);
appContext.register('archive', require('./src/ArchiveCatalog'));
appContext.register('tmdb', tmdb);
appContext.register('recommender', recommender);
appContext.register('subs', subs);
appContext.register('stats', watchStats);
appContext.register('playback', playbackService);
// TV ile konuşmanın tek kapısı (src/services/TvService.js). Taşıyıcı bugün NetworkUtils (UCast UDP).
const tvService = appContext.register('tv', new TvService({ transport: NetworkUtils, config: ConfigManager, logger: Logger }));
appContext.register('m3u', M3uParser);
appContext.register('streamProbe', new StreamProbe());
const xtreamService = appContext.register('xtream', new XtreamService());
// Rehber adresi girilmemişse Xtream hesabının kendi rehberi (xmltv.php) kullanılır
appContext.register('epg', new Epg({ url: () => ConfigManager.get('epgUrl') || xtreamService.xmltvUrl() }));
setInterval(() => {
    const pb = playbackService.current;
    // Boşta ekran izleme sayılmaz
    try { watchStats.tick(pb && !pb.ambient ? pb : null, pb && !pb.ambient ? playbackService.position(pb) : undefined); } catch (e) { Logger.warn('STATS', e.message); }
}, 30000).unref();

// ─── TV gerçekten izliyor mu? (src/services/TvPresence.js) ───
// TV kendi kumandasıyla kapatılınca sunucu bilmez: TV yayını çekmeyi bırakınca ya da "açığım" sinyali
// kesilince oynatma duraklatılmış sayılır (istatistik saymaz), TV dönerse sürer, 30 dk dönmezse biter.
const { TvPresence } = require('./src/services/TvPresence');
const tvPresence = appContext.register('tvPresence', new TvPresence({
    playback: playbackService, logger: Logger,
    devices: () => tvService.devices(), resolveIp: () => tvService.resolveIp(''),
    // TV dönmedi: bilgisayardaki işler de durur (FFmpeg, parça parça film, aktarıcı, torrent)
    onGone: () => {
        transcodeEngine.stopHls();
        vodService.stop();
        proxyManager.remove('stream.ts');
        torrentEngine.stop();
    }
}));
app.disable('x-powered-by');
app.use((req, res, next) => {
    // Panel başka bir sitenin içinde (görünmez çerçevede) açılıp tıklama çaldırılamasın; dosya türü tahmin edilmesin
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
});
let proxyWarnedAt = 0;
app.use((req, res, next) => {
    // Sunucu internete açılmak için hazır değil: tünelden gelen istek, şifre olsa da olmasa da içeri alınmaz (TV adresleri dahil)
    if (!isProxied(req)) return next();
    if (Date.now() - proxyWarnedAt > 60000) {
        proxyWarnedAt = Date.now();
        Logger.warn('SECURITY', '⛔ Tünel / vekil sunucu üzerinden gelen istek reddedildi: SunGate yalnız ev ağından kullanılabilir.');
    }
    res.status(403).send('Forbidden');
});
app.use((req, res, next) => { tvPresence.track(req, res); next(); });
// Panel / telefon uygulaması kullanılıyor: bilgisayar uyumasın (bilgisayarın kendi tarayıcısında açık
// kalan panel sayılmaz; başında biri varsa zaten klavye/fareden anlaşılır)
app.use((req, res, next) => {
    if (req.path.startsWith('/api/') && !/^(::1|127\.|::ffff:127\.)/.test(String(req.socket.remoteAddress || '')) && appContext.has('pcPower')) appContext.get('pcPower').touch();
    next();
});
tvPresence.start(15000);

app.use((req, res, next) => {
    if (!isLanAddress(req.socket.remoteAddress)) {
        Logger.warn('SECURITY', `⛔ Ev ağı dışından istek reddedildi: ${req.socket.remoteAddress} ${req.method} ${req.path}`);
        return res.status(403).send('Forbidden');
    }
    // DNS rebinding koruması: sunucuya yabancı bir alan adıyla bağlanılamaz (ayrıntı: src/Security.js)
    if (!isTrustedHost(req.headers.host)) {
        Logger.warn('SECURITY', `⛔ Yabancı alan adıyla gelen istek reddedildi (Host: ${String(req.headers.host).slice(0, 80)}): ${req.method} ${req.path}`);
        return res.status(403).send('Forbidden');
    }
    // Panel şifresi açıksa: giriş yapılmamış ev ağı cihazı sadece TV adreslerine ve giriş sayfasına ulaşır
    if (Auth.enabled && !AUTH_FREE.some(re => re.test(req.path)) && !Auth.ok(req)) {
        const guest = guests.ok(req);
        if (guest && GuestAccess.allows(req.path)) return next();
        if (req.path.startsWith('/api/')) {
            return sendError(res, 401, 'Panel şifresi gerekiyor.', { code: 'AUTH_REQUIRED', hint: 'Giriş sayfasından şifreyi girin.' });
        }
        if (req.method === 'GET' && (req.path === '/' || /\.html?$/.test(req.path))) return res.redirect(302, guest ? '/misafir' : '/giris');
        return res.status(401).send('Şifre gerekiyor');
    }
    next();
});


// Yer imi (bookmarklet) başka sitelerin içinden /api/cast çağırır → sadece orada CORS açık.
// Diğer API'ler (dosya gezgini, yerel dosya akışı, ayarlar, iç proxy) başka sitelerden çağrılamaz;
// aksi halde ziyaret ettiğin herhangi bir web sitesi diskindeki dosyaları okuyabilirdi.
const CROSS_ORIGIN_ALLOWED = new Set(['/api/cast']);
// Tampermonkey eklentisi istekleri GM_xmlhttpRequest ile gönderir (CORS dışında) ve bu başlığı ekler.
// Normal bir web sitesi bu özel başlığı başka bir adrese gönderemez: tarayıcı önce izin (preflight)
// ister, sunucu reddeder. Böylece kumanda vb. sadece eklentiye açılır, rastgele sitelere değil.
const USERSCRIPT_ALLOWED = new Set(['/api/cast', '/api/remote', '/api/health', '/api/playback', '/api/livefollow/session']);
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || CROSS_ORIGIN_ALLOWED.has(req.path)) return next();
    // Tarayıcı eklentisi (Chrome/Edge) de aynı başlığı 'extension' değeriyle gönderir
    if ((req.headers['x-sungate-client'] === 'userscript' || req.headers['x-sungate-client'] === 'extension') && req.method !== 'OPTIONS' && USERSCRIPT_ALLOWED.has(req.path)) return next();
    let originHost = null;
    try { originHost = new URL(origin).host; } catch (e) { }
    if (originHost && originHost === req.headers.host) return next();
    Logger.warn('SECURITY', `⛔ Başka siteden (${origin}) gelen istek engellendi: ${req.method} ${req.path}`);
    return sendError(res, 403, 'Bu istek başka bir web sitesinden geldiği için engellendi.', {
        code: 'CROSS_ORIGIN',
        hint: 'Güvenlik nedeniyle dosya ve ayar işlemleri sadece SunGate arayüzünden yapılabilir.'
    });
});
// Origin'siz istekler (<img>, <script>, link): başka bir site API'yi bu yolla da tetikleyemesin
app.use((req, res, next) => {
    if (!/^\/api\//i.test(req.path)) return next(); // Express büyük/küçük harf ayırmaz: /API/ de aynı uçtur
    const client = req.headers['x-sungate-client'];
    if (!CROSS_ORIGIN_ALLOWED.has(req.path) && !AUTH_FREE.some(re => re.test(req.path)) && client !== 'userscript' && client !== 'extension' && isCrossSiteLoad(req)) {
        Logger.warn('SECURITY', `⛔ Başka bir siteden gelen istek engellendi: ${req.method} ${req.path}`);
        return sendError(res, 403, 'Bu istek başka bir web sitesinden geldiği için engellendi.', { code: 'CROSS_ORIGIN', hint: 'Güvenlik nedeniyle dosya ve ayar işlemleri sadece SunGate arayüzünden yapılabilir.' });
    }
    if (Object.values(req.query).some(v => [].concat(v).some(x => typeof x === 'string' && isInternetShare(x)))) {
        Logger.warn('SECURITY', `⛔ İnternetteki bir ağ klasörü açılmak istendi, engellendi: ${req.path}`);
        return sendError(res, 403, 'İnternetteki bir ağ klasörü açılamaz.', { code: 'REMOTE_PATH', hint: 'Yalnız bu bilgisayardaki ve ev ağındaki klasörler açılabilir.' });
    }
    next();
});
// Ön sorguda yalnız Content-Type'a izin: bir site eklentinin başlığını (X-SunGate-Client) taklit edemesin
// Telefona giden büyük listeler sıkıştırılır (src/JsonGzip.js)
app.use('/api', require('./src/JsonGzip').jsonGzip());
app.use('/api/cast', cors({ methods: ['POST'], allowedHeaders: ['Content-Type'] }));
// Şifre girmeden ulaşılan uçlar: küçük gövde yeter (dev istekle sunucu meşgul edilemesin)
app.use(['/api/login', '/api/yeargame/play', '/api/guest'], express.json({ limit: '16kb' }), express.urlencoded({ extended: false, limit: '16kb' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// ─── Kullanıcı Script'i Dinamik Sunumu (Localhost Yerine Gerçek IP) ───
app.get('/sungate.user.js', (req, res) => {
    const scriptPath = path.join(__dirname, 'public', 'sungate.user.js');
    if (fs.existsSync(scriptPath)) {
        let scriptContent = fs.readFileSync(scriptPath, 'utf-8');
        // Sürüm denetimi yapan eklenti yöneticileri (Tampermonkey) için değişiklik zamanı
        try { res.setHeader('Last-Modified', fs.statSync(scriptPath).mtime.toUTCString()); } catch (e) { }
        // Host başlığı betiğin içine yazıldığı için sadece güvenli karakterlere izin ver
        const rawHost = String(req.get('host') || '');
        const host = /^[\w.\-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : `localhost:${PORT}`;
        scriptContent = scriptContent.replace(/http:\/\/localhost:3000/g, `http://${host}`);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.send(scriptContent);
    } else {
        res.status(404).send('Script bulunamadı');
    }
});

// HLS Yayınları için kesinlikle Cache yapılmamasını sağla (TV'nin takılmasını önler)
app.use('/hls', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

// Panel dosyaları sıkıştırılarak gönderilir (≈380 KB → ≈95 KB; telefonda daha hızlı açılır).
// Sıkıştırılmış hali dosya değişene kadar bellekte tutulur; tarayıcı değişmediyse 304 alır.
const PUBLIC_DIR = path.join(__dirname, 'public');
const GZIP_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml' };
const gzipCache = new Map(); // dosya → { key, etag, buf }
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
    const rel = req.path === '/' ? '/index.html' : req.path;
    const type = GZIP_TYPES[path.extname(rel).toLowerCase()];
    if (!type) return next();
    let file;
    try { file = path.join(PUBLIC_DIR, decodeURIComponent(rel)); } catch (e) { return next(); }
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return next();
    fs.stat(file, (err, st) => {
        if (err || !st.isFile() || st.size > 8 * 1048576) return next();
        const key = `${st.size}-${st.mtimeMs}`;
        let c = gzipCache.get(file);
        const send = () => {
            res.setHeader('Content-Type', type);
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Cache-Control', 'no-cache'); // her açılışta değişti mi diye sorar (değişmediyse 304)
            res.setHeader('ETag', c.etag);
            if (req.headers['if-none-match'] === c.etag) return res.status(304).end();
            res.setHeader('Content-Length', c.buf.length);
            return req.method === 'HEAD' ? res.end() : res.end(c.buf);
        };
        if (c && c.key === key) return send();
        fs.readFile(file, (rerr, raw) => {
            if (rerr) return next();
            zlib.gzip(raw, { level: 9 }, (zerr, buf) => {
                if (zerr) return next();
                c = { key, etag: `W/"gz-${key}"`, buf };
                gzipCache.set(file, c);
                send();
            });
        });
    });
});
app.use(express.static(PUBLIC_DIR));

// ─── Ayarlar (Settings) API ───
// ── Giriş / panel şifresi ──
app.get('/giris', (req, res) => res.sendFile(path.join(__dirname, 'public', 'giris.html')));
app.post('/api/login', (req, res) => {
    const ip = String(req.socket.remoteAddress || '');
    const wait = Auth.limiter.waitMs(ip);
    if (wait) return sendError(res, 429, `Çok fazla yanlış deneme. ${Math.ceil(wait / 1000)} sn sonra tekrar deneyin.`, { code: 'TOO_MANY' });
    if (!Auth.enabled) return res.json({ success: true });
    const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin : '';
    if (!checkPin(pin, Auth.pinHash)) {
        Auth.limiter.fail(ip);
        Logger.warn('SECURITY', `⛔ Yanlış panel şifresi: ${ip}`);
        return sendError(res, 401, 'Şifre yanlış.', { code: 'BAD_PIN' });
    }
    Auth.limiter.ok(ip);
    res.setHeader('Set-Cookie', `sg_auth=${encodeURIComponent(Auth.token())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 24 * 3600}`);
    Logger.info('SECURITY', `🔓 Panele giriş yapıldı: ${ip}`);
    res.json({ success: true });
});
app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', 'sg_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    res.json({ success: true });
});
app.get('/api/security', (req, res) => res.json({ success: true, security: { pin: Auth.enabled, local: isLoopback(req.socket.remoteAddress) } }));
/** { pin: "yeni", current } → şifre koy / değiştir; { pin: "", current } → kaldır. Başka cihazdan değiştirirken mevcut şifre de istenir. */
app.post('/api/security', (req, res) => {
    const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : null;
    if (pin === null) return sendError(res, 400, 'Şifre belirtilmedi.', { code: 'MISSING_INPUT' });
    // Açık kalmış ya da ele geçmiş bir telefon şifreyi kaldıramasın. Unutulursa bu bilgisayardan değiştirilir.
    const ip = String(req.socket.remoteAddress || '');
    if (Auth.enabled && !isLoopback(ip)) {
        const wait = Auth.limiter.waitMs(ip);
        if (wait) return sendError(res, 429, `Çok fazla yanlış deneme. ${Math.ceil(wait / 1000)} sn sonra tekrar deneyin.`, { code: 'TOO_MANY' });
        if (!checkPin(req.body.current, Auth.pinHash)) {
            Auth.limiter.fail(ip);
            return sendError(res, 403, 'Mevcut şifre yanlış.', { code: 'BAD_PIN', hint: 'Unuttuysanız SunGate\'in çalıştığı bilgisayarda Ayarlar › Güvenlik\'ten yenisini koyun.' });
        }
        Auth.limiter.ok(ip);
    }
    if (pin && (pin.length < 6 || pin.length > 64)) return sendError(res, 400, 'Şifre en az 6 karakter olmalı.', { code: 'BAD_INPUT', hint: 'Tahmin edilmesi zor, en az 6 karakterli bir şifre seçin (ör. harf + rakam).' });
    try {
        Auth.pinHash = pin ? hashPin(pin) : null;
        Auth.save();
    } catch (e) { return handleError(res, e, contextOf(req)); }
    Logger.success('SECURITY', pin ? '🔒 Panel şifresi ayarlandı.' : '🔓 Panel şifresi kaldırıldı.');
    // Şifreyi koyan cihaz çıkış yapmış olmasın
    if (pin) res.setHeader('Set-Cookie', `sg_auth=${encodeURIComponent(Auth.token())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 24 * 3600}`);
    res.json({ success: true, security: { pin: Auth.enabled, local: isLoopback(ip) } });
});

// OpenSubtitles şifresi panele geri gönderilmez; sadece kayıtlı olup olmadığı söylenir
const publicSettings = (s) => {
    const { osPass, ...rest } = s || {};
    return { ...rest, osPassSet: !!osPass };
};
app.get('/api/settings', (req, res) => {
    res.json({ success: true, settings: publicSettings(ConfigManager.getAll()) });
});

app.post('/api/settings', (req, res) => {
    try {
        const newSettings = { ...(req.body || {}) };
        // Kullanıcı adı silindiyse şifre de silinsin; boş şifre "değiştirme" demek
        if (newSettings.osUser === '') newSettings.osPass = '';
        else if (newSettings.osPass === '' || newSettings.osPass === undefined) delete newSettings.osPass;
        const updated = ConfigManager.update(newSettings);
        // Şehir / deprem ayarı değişti: sıradaki dakika beklenmesin
        if (['ambientCity', 'quakeAlert', 'quakeMin'].some(k => newSettings[k] !== undefined)) quakes.poll();
        // Boşta ekranın şehri değiştiyse fotoğrafları şimdiden insin (ilk açılış beklemesin)
        if ((newSettings.ambientCity !== undefined || newSettings.ambientPlaces !== undefined) && updated.ambientCity && updated.ambientCityPhotos !== false) {
            cityPhotos.get(updated.ambientCity, { waitMs: 0, places: updated.ambientPlaces || '' }).catch(() => { });
        }
        // Ayarlardan TV adresi değiştiyse hemen geçerli olsun (eklentiden gelen IP'siz gönderimler de)
        if (newSettings && typeof newSettings.defaultTvIp === 'string' && updated.defaultTvIp) tvService.lastIp = updated.defaultTvIp;
        res.json({ success: true, settings: publicSettings(updated) });
    } catch (err) {
        // Doğrulama hataları (geçersiz port/IP) kullanıcı hatasıdır → 400
        sendError(res, 400, err.message, { code: 'BAD_SETTINGS', hint: 'Değeri düzeltip tekrar kaydedin.' });
    }
});

// ─── UCast Cihaz Keşif API: /api/devices, /api/discover → src/routes/TvRoutes.js ───

// ─── Proxy Route Kaydı ───
proxyManager.registerRoute(app);
hlsBridge.registerRoutes(app);
hlsRelay.registerRoutes(app);
rangeRelay.registerRoutes(app);

// ═══════════════════════════════════════════════
// API: IPTV — M3U ayrıştırma, kanal kontrolü (src/routes/IptvRoutes.js)
// ═══════════════════════════════════════════════
new IptvRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Xtream Codes — canlı / film / dizi, geriye dönük izleme (src/routes/XtreamRoutes.js)
// ═══════════════════════════════════════════════
new XtreamRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Bilgisayardaki dosyalar, video bilgisi, kaldığın yer
//   (src/routes/FilesRoutes.js, src/services/MediaFileService.js)
// ═══════════════════════════════════════════════
appContext.register('mediaFiles', new MediaFileService({ browser: FileBrowser, mediaInfo: MediaInfo, config: ConfigManager, caps: deviceCaps }));
// Okumadan önce şu an oynayan filmin en güncel konumu kaydedilir
appContext.register('resume', {
    get: (key) => { saveResume(); return resumeStore.get(key); },
    list: (limit) => { saveResume(); return resumeStore.list(limit); },
    remove: (key) => resumeStore.remove(key)
});
new FilesRoutes(appContext).mount(app);


// ═══════════════════════════════════════════════
// API: Torrent to TV
// ═══════════════════════════════════════════════
app.post('/api/torrent/start', async (req, res) => {
    try {
        const { magnet } = req.body;
        if (!magnet) return sendError(res, 400, 'Magnet linki girilmedi.', { code: 'MISSING_INPUT', hint: 'magnet:?xt=urn:btih:... biçiminde bir link yapıştırın.' });
        if (!/^magnet:\?/i.test(String(magnet).trim())) return sendError(res, 400, 'Bu bir magnet linki değil.', { code: 'TORRENT_INVALID', hint: 'Link "magnet:?xt=urn:btih:" ile başlamalı.' });

        const metadata = await torrentEngine.start(magnet);
        res.json({ success: true, metadata });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

app.get('/api/torrent/status', (req, res) => {
    res.json({ success: true, status: torrentEngine.getStatus() });
});

app.get('/api/torrent/stream/:infoHash', (req, res) => {
    const file = torrentEngine.getFile(req.params.infoHash);
    if (!file) {
        return res.status(404).send('Torrent dosyası bulunamadı veya hazır değil.');
    }

    const fileSize = file.length;
    const range = parseRangeHeader(req.headers.range, fileSize);
    const baseHeaders = {
        'Accept-Ranges': 'bytes',
        'Content-Type': TorrentEngine.getMimeType(file.name),
        'Connection': 'keep-alive',
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
    };

    if (range === 'invalid') {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        return res.end();
    }

    let stream;
    if (range) {
        const { start, end } = range;
        res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Content-Length': (end - start) + 1
        });
        stream = file.createReadStream({ start, end });
    } else {
        res.writeHead(200, { ...baseHeaders, 'Content-Length': fileSize });
        stream = file.createReadStream();
    }

    stream.on('error', (err) => {
        Logger.warn('TORRENT', `Akış hatası: ${err.message}`);
        res.destroy();
    });
    // TV bağlantıyı keserse (sarma/durdurma) torrent okumasını bırak
    res.on('close', () => stream.destroy());
    stream.pipe(res);
});

// parseRangeHeader → src/RangeParser.js (testlerde kullanılabilsin diye ayrıldı)

// ═══════════════════════════════════════════════
// API: Doğrudan Yerel Dosya Akışı (Direct Stream)
// ═══════════════════════════════════════════════
const STREAMABLE_EXTS = new Set([
    '.mp4', '.m4v', '.mkv', '.avi', '.ts', '.mov', '.wmv', '.flv', '.webm', '.mpg', '.mpeg',
    '.mp3', '.aac', '.m4a', '.flac', '.wav', '.ogg'
]);
app.get('/api/stream-local', (req, res) => {
    const videoPath = req.query.path;

    if (!videoPath || typeof videoPath !== 'string') {
        return res.status(404).send('Video bulunamadı');
    }

    // Sadece sunucunun TV'ye verdiği (imzalı) dosya açılır: ağdaki başka bir cihaz
    // "?path=" ile diskteki başka bir videoyu indiremez
    if (!verifyPath(videoPath, req.query.t)) {
        Logger.warn('SECURITY', `⛔ İmzasız yerel dosya isteği reddedildi: ${req.socket.remoteAddress} ${videoPath}`);
        return res.status(403).send('Bu dosya bağlantısı geçersiz');
    }
    // Sadece medya dosyaları sunulur
    const ext = path.extname(videoPath).toLowerCase();
    if (!STREAMABLE_EXTS.has(ext)) {
        Logger.warn('SECURITY', `⛔ Medya olmayan dosya isteği reddedildi: ${videoPath}`);
        return res.status(403).send('Sadece video/ses dosyaları sunulabilir');
    }

    let stat;
    try { stat = fs.statSync(videoPath); } catch (e) { }
    if (!stat || !stat.isFile()) {
        return res.status(404).send('Video bulunamadı');
    }

    // Express.js'in dahili sendFile metodu, 'Range' (ileri/geri sarma) 
    // ve DLNA cihazlarının parça parça indirme taleplerini kusursuz yönetir.
    res.sendFile(path.resolve(videoPath), {
        // Yolunda "." ile başlayan klasör olan dosyalar (ör. C:\Users\Ali\.filmler) eskiden 404 veriyordu
        dotfiles: 'allow',
        headers: {
            'Accept-Ranges': 'bytes',
            'Connection': 'keep-alive',
            // TV'nin akışı daha iyi algılaması için DLNA başlıkları eklendi
            'transferMode.dlna.org': 'Streaming',
            'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
        }
    }, (err) => {
        // TV sararken / durdurunca bağlantıyı keser: bu normaldir, hata sayfasına düşmesin
        if (err && !res.headersSent && err.code !== 'ECONNABORTED') res.status(err.status || 500).end();
    });
});

// ═══════════════════════════════════════════════
// API: HLS Yayın Modu (Remote Control Support)
// ═══════════════════════════════════════════════

app.get('/hls/playlist.m3u8', (req, res) => {
    const hlsDir = transcodeEngine.getHlsDir();
    const playlistPath = path.join(hlsDir, 'playlist.m3u8');

    if (!fs.existsSync(playlistPath)) {
        return res.status(404).send('Playlist not ready');
    }

    Logger.debug('HLS', 'TV listeyi istedi: playlist.m3u8');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Access-Control-Allow-Origin', '*');

    res.sendFile(playlistPath);
});

app.get('/hls/:segment', (req, res) => {
    const hlsDir = transcodeEngine.getHlsDir();
    // basename: "..%2F" ile klasör dışındaki .ts dosyalarına çıkılamasın
    const segmentName = path.basename(String(req.params.segment));
    const segmentPath = path.join(hlsDir, segmentName);

    if (!segmentName.endsWith('.ts') || !fs.existsSync(segmentPath)) {
        return res.status(404).send('Segment not found');
    }

    Logger.debug('HLS', 'TV parça istedi: ' + segmentName);
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Connection', 'keep-alive');
    // TV uyumluluğu için DLNA başlıkları
    res.setHeader('transferMode.dlna.org', 'Streaming');
    res.sendFile(segmentPath);
});

// ═══════════════════════════════════════════════
// Film (VOD) yayını: TV'ye baştan tam uzunlukta liste; parçalar istendikçe hazırlanır
// ═══════════════════════════════════════════════
// Oturum: src/services/VodService.js, uçlar (/vod/:id/…): src/routes/VodRoutes.js
const vodService = appContext.register('vod', new VodService({
    Session: VodSession, engine: transcodeEngine, port: PORT, logger: Logger,
    keyframes: (file) => MediaInfo.keyframes(file),
    relayStats: () => hlsRelay.stats,
    // Yeni film başlarken eski HLS / sürekli akış boşa çalışmasın
    beforeStart: () => { transcodeEngine.stopHls(); proxyManager.remove('stream.ts'); },
    // TV kendi kumandasıyla sardı: konum tahmini (kaldığın yer, sonraki bölüm) yeni noktaya taşınsın
    onSeek: (session, sec) => {
        const pb = playbackService.current;
        if (!pb || pb.vodId !== session.id) return;
        playbackService.setPosition(pb, sec);
        Logger.info('VOD', `📍 Konum güncellendi: ${fmtClock(sec)}`);
    }
}));
new VodRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Video Gönder (Cast) — POST /api/cast → src/routes/CastRoutes.js, src/services/CastService.js
// İsteği okuma/doğrulama CastService.normalize'da; gönderme hattı src/services/CastPipeline.js:
// altyazı → kaynağı çöz (src/services/sources/) → TV'ye gönder → oynatma durumu.
// Zamanlı yayın, dakikaya git, altyazı hizalama ve sonraki bölüm de castService.cast() çağırır.
// ═══════════════════════════════════════════════
/** Beklenmeyen hatayı açıklayıp günlüğe yazar ve AppError'a çevirir (handleError'ın HTTP'siz hali) */
function explainedError(err, context, logModule = 'SERVER', status = 500) {
    const info = explainError(err, context);
    Logger.error(logModule, `${info.message}${info.detail && info.detail !== info.message ? ` (${info.detail.split('\n')[0]})` : ''}`);
    return new AppError(info.code || 'ERROR', info.message, { status, hint: info.hint, detail: info.detail });
}

/** Kaynak türleri (src/services/sources/): ortak bağımlılıklarla bir kez kurulur */
const castSources = (() => {
    const env = {
        mediaExtractor, videoSniffer, transcodeEngine, proxyManager, hlsBridge, hlsRelay, rangeRelay, vod: vodService, config: ConfigManager, logger: Logger, port: PORT,
        explainError, explainedError, qualityParams, localFileUrl, fmtClock, isPrivateHost: (h) => VideoSniffer.isPrivateHost(h), HlsTools, MediaInfo,
        deviceCaps, blackBars: new BlackBars({ logger: Logger }), streamCheck: require('./src/StreamCheck'), segmentIndex: require('./src/SegmentIndex')
    };
    return { media: new MediaSiteSource(env), page: new PageSource(env), direct: new DirectSource(env) };
})();

// Uzun video adresleri (> 700 karakter): TV adresi /down/<token>'dan okur
const downCache = new Map();

/** Gönderme hattı (src/services/CastPipeline.js) */
const youtubeSubs = appContext.register('youtubeSubs', new YouTubeSubtitleService({ extractor: mediaExtractor, config: ConfigManager, logger: Logger }));
const castPipeline = new CastPipeline({
    tv: tvService, playback: playbackService, vod: vodService, sources: castSources,
    mediaExtractor, videoSniffer, config: ConfigManager, logger: Logger, port: PORT, qualityParams, localFileUrl,
    MediaHeaders, MediaInfo, SubtitlePrep, SubSync, downCache, youtubeSubs,
    workDir: Paths.data('gecici'), loadingVideo: path.join(__dirname, 'public', 'loading.mp4'),
    afterPlay: () => SlideShow.stop() // video açıldıysa slayt gösterisi TV'yi ele geçirmeye devam etmesin
});

const castService = appContext.register('cast', new CastService({
    deliver: (request) => castPipeline.deliver(request), config: ConfigManager, resume: resumeStore, isWebUrl, logger: Logger,
    explain: (err, context) => explainedError(err, context)
}));
new CastRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: TV — keşif, müzik / resim / M3U, kumanda (src/routes/TvRoutes.js)
// ═══════════════════════════════════════════════
// Kumanda tuşunun bilgisayardaki yan etkileri (oynatma durumunu PlaybackService.applyKey günceller)
const remoteService = appContext.register('remote', new RemoteService({ tv: tvService, playback: playbackService, logger: Logger, hooks: {
    // Durdurunca arka plandaki dönüştürme de dursun (kaynak tasarrufu)
    beforeKey(command) {
        if (command === 'stop') { transcodeEngine.stopHls(); vodService.stop(); }
    },
    afterKey(command) {
        if (command === 'stop') SlideShow.stop();
    }
} }));
new TvRoutes(appContext).mount(app);

// Şu anki oynatma durumunu döndür
// ═══════════════════════════════════════════════
// TV rehberi (src/routes/EpgRoutes.js) ve izleme istatistikleri (src/routes/StatsRoutes.js)
// ═══════════════════════════════════════════════
new EpgRoutes(appContext).mount(app);
new StatsRoutes(appContext).mount(app);

// Oynatma durumu, dakikaya git önizlemesi, intro, sonraki bölüm, altyazı hizalama (src/routes/PlaybackRoutes.js)
new PlaybackRoutes(appContext).mount(app);


// Replik ara: filmin altyazı metninde arayıp sahnenin dakikasını bulur.
//   ?q=seni seviyorum            → oynatılan film (seçili altyazısı, altyazı kayması hesaba katılır)
//   ?q=...&path=C:\film.mkv&subtitleUrl=…|subtitleTrack=N → Dosya sekmesinde seçili video
app.get('/api/scenes', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 200);
    if (q.length < 2) return sendError(res, 400, 'En az iki harf yazın.', { code: 'BAD_INPUT' });
    let file = String(req.query.path || ''), pick, offsetSec = 0;
    if (file) {
        const tr = req.query.subtitleTrack;
        pick = { subtitleUrl: typeof req.query.subtitleUrl === 'string' ? req.query.subtitleUrl : undefined,
            subtitleTrack: tr === undefined || tr === '' ? null : Number(tr) };
        offsetSec = Number(req.query.subDelay) || 0;
    } else {
        const pb = playbackService.current;
        file = pb && pb.resumeKey;
        if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file)) {
            return sendError(res, 409, 'Replik arama bilgisayardaki filmlerde çalışır.', { code: 'SCENES_UNSUPPORTED', hint: 'Bilgisayardan bir film açın; arama altyazısının metninde yapılır.' });
        }
        pick = pb.tracks || {};
        offsetSec = Number(playbackService.lastCast && playbackService.lastCast.subDelay) || 0;
    }
    if (!fs.existsSync(file)) return sendError(res, 404, 'Dosya bulunamadı.', { code: 'FILE_NOT_FOUND' });
    try {
        const src = await SceneSearch.cuesFor(file, pick, MediaInfo);
        if (!src) {
            return sendError(res, 404, 'Bu video için aranabilecek altyazı bulunamadı.', {
                code: 'NO_SUBTITLE', hint: 'Arama altyazı metninde yapılır. Videoyla aynı adlı bir .srt dosyası koyun ya da altyazılı (yazı altyazısı olan) bir dosya seçin.'
            });
        }
        const results = SceneSearch.search(src.cues, q, { offsetSec });
        res.json({ success: true, source: src.source, lines: src.cues.length, results });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// Telefonda altyazı / "Ne dedi?": oynatılan filmin altyazı satırlarının tamamı (sıkıştırılmış:
// [başlangıç sn, bitiş sn, metin]). Kumanda konumu bilerek o anki satırı kendisi gösterir.
app.get('/api/transcript', async (req, res) => {
    const pb = playbackService.current;
    const file = pb && pb.resumeKey;
    if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file) || !fs.existsSync(file)) {
        return sendError(res, 409, 'Telefonda altyazı bilgisayardaki filmlerde çalışır.', { code: 'TRANSCRIPT_UNSUPPORTED' });
    }
    try {
        const src = await SceneSearch.cuesFor(file, pb.tracks || {}, MediaInfo);
        if (!src) {
            return sendError(res, 404, 'Bu film için altyazı bulunamadı.', {
                code: 'NO_SUBTITLE', hint: 'Videoyla aynı adlı bir .srt dosyası koyun ya da altyazılı bir dosya seçin.'
            });
        }
        const off = Number(playbackService.lastCast && playbackService.lastCast.subDelay) || 0;
        const rate = Number(playbackService.lastCast && playbackService.lastCast.subRate) || 1;
        const r1 = (ms) => Math.round((ms / 1000 * rate + off) * 100) / 100;
        res.set('Cache-Control', 'no-store').json({
            success: true, key: `${file}|${pb.startedAt}`, source: src.source,
            cues: src.cues.map(c => [r1(c.start), r1(c.end), c.text])
        });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});


// "Bu kareyi kaydet": oynatılan filmin o anki karesi tam boy JPEG olarak indirilir
app.get('/api/snapshot', async (req, res) => {
    const pb = playbackService.current;
    const file = pb && pb.seekable && pb.resumeKey;
    if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file) || !fs.existsSync(file)) {
        return sendError(res, 409, 'Kare kaydetme bilgisayardaki filmlerde çalışır.', { code: 'SNAPSHOT_UNSUPPORTED' });
    }
    let t = req.query.t !== undefined ? Number(req.query.t) : playbackService.position(pb);
    if (!Number.isFinite(t) || t < 0) t = 0;
    if (pb.duration) t = Math.min(t, Math.max(0, pb.duration - 1));
    try {
        const jpg = await MediaInfo.thumbnail(file, t, { full: true });
        const name = `${String(pb.title || 'SunGate').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80)} ${fmtClock(t).replace(/:/g, '-')}.jpg`;
        res.set({
            'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`
        }).end(jpg);
    } catch (err) {
        sendError(res, 422, 'Bu kare alınamadı.', { code: 'SNAPSHOT_FAILED', detail: err.message });
    }
});


// ═══════════════════════════════════════════════
// API: Dakikaya git — oynatılan (canlı olmayan) videoyu istenen yerden yeniden başlatır.
// TV'nin kendi sarma tuşları her akış türünde çalışmadığı için video, FFmpeg'e o saniyeden
// başlaması söylenerek yeniden gönderilir (birkaç saniye sürer).
//   { seconds: 2700 }  → 45. dakikaya git
//   { delta: -600 }    → bulunulan yerden 10 dk geri
// ═══════════════════════════════════════════════
const seekService = appContext.register('seek', new SeekService({
    playback: playbackService, vod: vodService, tv: tvService, cast: castService, saveResume, logger: Logger
}));
new SeekRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// Oynatma çevresi: intro atlama, otomatik sonraki bölüm, altyazı hizalama (uçlar: src/routes/PlaybackRoutes.js)
// ═══════════════════════════════════════════════
appContext.register('frames', { thumbnail: (file, sec) => MediaInfo.thumbnail(file, sec) });
const introService = appContext.register('intro', new IntroService({
    playback: playbackService, config: ConfigManager, seek: seekService, store: Intro, storeDeps: introDeps, logger: Logger
}));
introService.start(1000);
// YouTube'da sponsor / tanıtım / "abone olun" kısımlarını atla (SponsorBlock; ayarlardan kapatılabilir)
const sponsorBlock = appContext.register('sponsorBlock', new SponsorBlockService({ playback: playbackService, config: ConfigManager, seek: seekService, logger: Logger }));
playbackService.on('started', (pb) => setImmediate(() => sponsorBlock.attach(pb).catch(e => Logger.warn('SPONSOR', e.message))));
sponsorBlock.start(1000);
// Bölümler (film dosyası ya da YouTube): oynarken panelde "bölüme git"
const chapterService = appContext.register('chapters', new ChapterService({
    playback: playbackService, probe: (f) => MediaInfo.probe(f), extractor: mediaExtractor, exists: (f) => fs.existsSync(f), logger: Logger
}));
playbackService.on('started', (pb) => { chapterService.attach(pb); }); // önceden bulunduysa hemen (cevaba girsin)
const autoNextService = appContext.register('autoNext', new AutoNextService({
    playback: playbackService, config: ConfigManager, cast: castService, logger: Logger,
    listDir: (dir) => FileBrowser.listDirectory(dir),
    // Bitime 2 dk kala: sonraki bölümün bilgileri, anahtar kareleri ve introsu (açılınca hemen atlanabilsin)
    warm: (file) => MediaInfo.probe(file).then(() => MediaInfo.keyframes(file)).then(() => Intro.ensure(file, introDeps)),
    nearbySubtitles: (file) => MediaInfo.nearbySubtitles(file),
    // Yanında altyazı yoksa önceki bölümün dilinde internetten (OpenSubtitles ayarlıysa)
    autoFindSubtitle: (file, previousSub) => {
        if (!subs.configured() || ConfigManager.get('subtitleAutoFind') === false) return null;
        const lang = langOfFile(previousSub);
        return subs.autoFind(file, lang ? [lang] : langOrder(ConfigManager.get('subtitleLang'))).then(got => (got ? got.path : null));
    },
    sleepUntilEnd: () => !!sleepService.untilEnd, // "bu bölüm bitince kapat" seçiliyse sonraki açılmaz
    queued: () => queueService.size() > 0          // izleme sırasında video varsa sıra öncelikli
}));
autoNextService.start(5000);
// İzleme sırası: video bitince sıradaki açılır (queue.json, bütün cihazlarda ortak)
const { QueueService } = require('./src/services/QueueService');
const queueService = appContext.register('queue', new QueueService({
    playback: playbackService, cast: castService, file: Paths.data('queue.json'),
    sleepUntilEnd: () => !!sleepService.untilEnd, logger: Logger,
    // YouTube vb. linkin gerçek adı (aynı bilgi açılırken altyazı / bölümler için de kullanılır)
    titleOf: (u) => (mediaExtractor.supports(u) ? mediaExtractor.videoInfo(u).then(i => i.title) : null)
}));
queueService.start(5000);
// YouTube oynatma listesi / Mix linki: listenin kalanı sıraya girer, şarkı bitince sıradaki açılır
const { YouTubePlaylistService } = require('./src/services/YouTubePlaylistService');
const ytPlaylist = new YouTubePlaylistService({
    playback: playbackService, queue: queueService, logger: Logger,
    fetchList: (u) => mediaExtractor.playlist(u, { limit: 50 }),
    // Sıradaki şarkı bitime 1 dk kala yt-dlp ile önceden çözülür (sıra açarken aynı kalite kullanılır)
    warm: (u) => mediaExtractor.prefetch(u, { maxHeight: qualityParams((playbackService.lastCast || {}).quality || ConfigManager.get('defaultQuality')).targetHeight })
});
ytPlaylist.start(5000);
playbackService.on('started', (pb) => {
    const fromQueue = queueService.busy; // sıradan açıldıysa (playNext gönderirken 'started' yayılır)
    setImmediate(() => ytPlaylist.onStarted(pb, { fromQueue }).catch(e => Logger.warn('QUEUE', e.message)));
});
new (require('./src/routes/QueueRoutes').QueueRoutes)(appContext).mount(app);
// Cihaz testi: TV'de test videoları açılır, açtığı biçimler kaydedilir (dönüştürme yerine kopyalama)
const { DeviceProfileService } = require('./src/services/DeviceProfileService');
appContext.register('deviceProfile', new DeviceProfileService({
    tv: tvService, playback: playbackService, config: ConfigManager, logger: Logger, port: PORT,
    workDir: path.join(require('os').tmpdir(), 'sungate-cihaz-testi'),
    runFfmpeg: (args) => new Promise((resolve, reject) => {
        require('child_process').execFile('ffmpeg', args, { windowsHide: true, timeout: 120000 }, (err, so, se) => (err ? reject(new Error(String(se || err.message).trim().split('\n').pop())) : resolve()));
    })
}));
new (require('./src/routes/ProfileRoutes').ProfileRoutes)(appContext).mount(app);
appContext.register('subSync', new SubSyncService({ playback: playbackService, cast: castService, analyzer: SubSync, logger: Logger }));
// Kulaklıkla dinle: oynayan filmin sesi telefona (src/PhoneAudio.js); yayın değişince eski ses akışları kapanır
const phoneAudio = appContext.register('phoneAudio', new PhoneAudio({ logger: Logger }));
playbackService.on('ended', () => phoneAudio.stopAll());

// ═══════════════════════════════════════════════
// API: UCast Uzun URL (> 700 Karakter) Downloader
// (WebPlayActivity.java: use: "down" ve GET /down/<token>)
// ═══════════════════════════════════════════════
app.get('/down/:token', (req, res) => {
    const token = req.params.token;
    const jsonStr = downCache.get(token);
    if (!jsonStr) {
        Logger.warn('SERVER', `⚠️ /down/${token} bulunamadı (404)!`);
        return res.status(404).send('Error 404, down not found.');
    }
    Logger.info('SERVER', `📥 TV /down/${token} isteğinde bulundu, stream bilgisi iletiliyor.`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', Buffer.byteLength(jsonStr));
    res.send(jsonStr);
});

// ==========================================
// DVB (UYDU) YAYINLARI VE KANAL LİSTESİ (REVERSE SHELL)
// ==========================================

// Frontend'in TV'den kanal listesi istemesini tetikleyen uç nokta
app.get('/api/dvb/fetch_channels', (req, res) => {
    const targetIp = tvService.resolveIp(req.query.tvIp);
    
    if (!targetIp) {
        return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });
    }

    // Orijinal UCast bu özelliği sadece TV sinyalinde "dvb_s_port" varsa açar
    const dev = tvService.device(targetIp);
    if (dev && !dev.dvb_s_port && req.query.force !== '1') {
        return sendError(res, 422, 'Bu cihaz uydu kanal listesini ağ üzerinden paylaşmıyor.', {
            code: 'DVB_UNSUPPORTED',
            hint: `TV'nin yayın sinyalinde uydu portu (dvb_s_port) yok; orijinal UCast uygulaması da bu cihazda kanal listesini göstermez. Bunun yerine "İnternetten ulusal kanallar" bölümünü kullanabilirsiniz.`,
            detail: `TV sinyali: name=${dev.name}, s_port=${dev.s_port}, dvb_s_port=yok, appstore=${dev.appstore || 'yok'}`
        });
    }

    try {
        // Node.js sunucumuzun çalıştığı IP'yi bulmalıyız.
        const interfaces = require('./src/LocalNet').interfaces();
        let myIp = '192.168.1.50'; // Fallback
        let possibleIps = [];
        
        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    possibleIps.push(iface.address);
                }
            }
        }

        // TV'nin olduğu ağ bloğunu bul (Örn: 192.168.1.x)
        const targetPrefix = targetIp.split('.').slice(0, 3).join('.');
        const matchingIp = possibleIps.find(ip => ip.startsWith(targetPrefix));
        
        if (matchingIp) {
            myIp = matchingIp; // TV ile aynı ağdaki IP'yi seç
        } else if (possibleIps.length > 0) {
            myIp = possibleIps[possibleIps.length - 1];
        }

        const myPort = PORT; // ayarlardaki port (eskiden ayar yok sayılıp 3000 kullanılıyordu)
        const callbackUrl = `http://${myIp}:${myPort}/dvb/channel_list`;

        // Payload 1: DVB Tüm Kanal Listesi (h() metodu - i() çağrısı)
        const payloadStr1 = JSON.stringify({
            name: "/json/channel/list",
            url: callbackUrl
        });

        // Payload 2: DVB Grup/Kategori Kanal Listesi (k() metodu - j() çağrısı)
        const payloadStr2 = JSON.stringify({
            name: "",
            use: "post",
            type: "ch_list",
            len: 64,
            url: callbackUrl
        });

        // Payload 3: DVB Grup Listesi (l() metodu)
        const payloadStr3 = JSON.stringify({
            name: "",
            use: "post",
            type: "group_list",
            len: 64,
            url: callbackUrl
        });

        // Şifrele
        const encrypted1 = Crypto.encrypt(payloadStr1);
        const encrypted2 = Crypto.encrypt(payloadStr2);
        const encrypted3 = Crypto.encrypt(payloadStr3);
        
        const dgram = require('dgram');
        const client = dgram.createSocket('udp4');
        client.on('error', (err) => {
            Logger.warn('DVB', `Kanal listesi UDP soketi hatası: ${err.message}`);
            try { client.close(); } catch (e) { }
        });
        const msg1 = Buffer.from(encrypted1);
        const msg2 = Buffer.from(encrypted2);
        const msg3 = Buffer.from(encrypted3);
        
        // Cihaz uydu portunu bildiriyorsa önce oraya gönder (orijinal uygulamanın yaptığı gibi)
        let uniquePorts = [dev && dev.dvb_s_port, tvService.portOf(targetIp), 9098, 9203, 9028, 8080, 8090, 8888, 9998, 9891, 9898].filter(Boolean);
        uniquePorts = [...new Set(uniquePorts)];
        
        let delayMs = 0;
        uniquePorts.forEach(targetPort => {
            setTimeout(() => {
                client.send(msg1, 0, msg1.length, targetPort, targetIp, (err) => {
                    if (err) Logger.error('SERVER', `UDP Gönderim Hatası 1 (${targetPort}): ${err.message}`);
                });
            }, delayMs);
            delayMs += 100;

            setTimeout(() => {
                client.send(msg2, 0, msg2.length, targetPort, targetIp, (err) => {
                    if (err) Logger.error('SERVER', `UDP Gönderim Hatası 2 (${targetPort}): ${err.message}`);
                });
            }, delayMs);
            delayMs += 100;

            setTimeout(() => {
                client.send(msg3, 0, msg3.length, targetPort, targetIp, (err) => {
                    if (err) Logger.error('SERVER', `UDP Gönderim Hatası 3 (${targetPort}): ${err.message}`);
                });
            }, delayMs);
            delayMs += 100;
        });

        // İşi bitince kapat
        setTimeout(() => client.close(), delayMs + 500);

        latestDvbChannels = null; // Eski listeyi temizle
        Logger.success('SERVER', `Kanal listesi talebi TV'ye iletildi (${targetIp} - Portlar: ${uniquePorts.join(',')}). Dönüş adresi: ${callbackUrl}`);
        res.json({ success: true, message: 'İstek gönderildi, TV bekleniyor...' });

    } catch (err) {
        Logger.error('SERVER', `Kanal listesi talebi hatası: ${err.message}`);
        handleError(res, err, 'dvb', 'DVB');
    }
});

// TV'nin kanal listesini bize POST edeceği tersine (reverse) uç nokta
// limit: binlerce kanallı uydu listesi varsayılan 100 KB sınırını aşıp sessizce reddediliyordu
app.post(['/dvb/channel_list', '/dvb/:token'], express.text({ type: '*/*', limit: '20mb' }), (req, res) => {
    Logger.success('SERVER', '🔥 TV\'den DVB Kanal Listesi POST isteği geldi!');
    try {
        let rawBody = req.body;
        if (rawBody && typeof rawBody === 'object') {
            // Form olarak gönderildiyse gövde { json: "<şifreli>" } diye ayrışmıştır; form çözümü
            // Base64'teki "+" işaretlerini boşluğa çevirir → geri al ve "json=" biçimine döndür
            rawBody = typeof rawBody.json === 'string'
                ? 'json=' + rawBody.json.replace(/ /g, '+')
                : JSON.stringify(rawBody);
        }
        rawBody = String(rawBody || '');
        
        let decrypted = rawBody;
        if (rawBody.includes('json=')) {
            try {
                decrypted = Crypto.decrypt(rawBody) || rawBody;
            } catch (e) {
                Logger.error('SERVER', 'TV kanal listesi şifre çözme hatası: ' + e.message);
            }
        }
        
        Logger.debug('SERVER', 'DVB Çözülen Yanıt: ' + decrypted.substring(0, 300) + '...');
        
        const targetTvIp = tvService.resolveIp('', { fallback: '192.168.1.52' });
        const myIp = tvService.localIpFor(targetTvIp);
        const myPort = PORT;

        // UCast çoklu liste ayracı kontrolü (==UCAST_NEXT_LIST==)
        const parts = decrypted.split('==UCAST_NEXT_LIST==');
        let combinedChannels = [];

        for (const part of parts) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            try {
                const parsed = JSON.parse(trimmed);
                let list = [];
                if (parsed.chnlist && Array.isArray(parsed.chnlist)) {
                    list = parsed.chnlist;
                } else if (parsed.main && Array.isArray(parsed.main)) {
                    list = parsed.main;
                } else if (Array.isArray(parsed)) {
                    list = parsed;
                }

                list.forEach(ch => {
                    combinedChannels.push({
                        id: ch.id,
                        name: ch.name || `Kanal ${ch.id}`,
                        handle: ch.handle || 0,
                        tp: ch.tp || 0,
                        encrypt: !!ch.encrypt,
                        serviceType: ch.serviceType || 1,
                        streamUrl: `http://${targetTvIp}:9891/live/${ch.id}`,
                        proxyUrl: `http://${myIp}:${myPort}/api/dvb/stream/${ch.id}`
                    });
                });
            } catch (jsonErr) {
                Logger.debug('SERVER', 'Parça JSON parse hatası, ham kaydediliyor.');
            }
        }

        if (combinedChannels.length > 0) {
            latestDvbChannels = {
                success: true,
                count: combinedChannels.length,
                channels: combinedChannels
            };
            Logger.success('SERVER', `✅ Toplam ${combinedChannels.length} uydu kanalı ayrıştırıldı!`);
        } else {
            latestDvbChannels = { raw: decrypted };
        }

        res.status(200).send('OK');
    } catch (err) {
        Logger.error('SERVER', 'DVB POST hatası: ' + err.message);
        res.status(500).send('ERROR');
    }
});

// Frontend'in kanal listesini sorguladığı uç nokta
app.get('/api/dvb/get_channels', (req, res) => {
    if (latestDvbChannels) {
        res.json({ success: true, data: latestDvbChannels });
    } else {
        res.json({ success: false, message: 'Henüz kanal listesi gelmedi. TV açıkken istek gönderin.' });
    }
});

// ─── DVB Kanal Değiştirme / Kilitleme (Tuner Switch) ───
app.post('/api/dvb/tune', async (req, res) => {
    try {
        const { channelId, handle, tp, name, tvIp } = req.body;
        const targetIp = tvService.resolveIp(tvIp);
        if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });

        const myIp = tvService.localIpFor(targetIp);
        const myPort = PORT;
        const callbackUrl = `http://${myIp}:${myPort}/dvb/tune_${Date.now()}`;

        // 1. Switch Tuner TP
        const switchPayload = JSON.stringify({
            name: "/json/channel/handle/switch",
            cid: String(channelId || 1),
            cname: name || "",
            handle: String(handle || 0),
            tp: String(tp || 0),
            url: callbackUrl
        });

        // 2. Lock / Check Lock
        const lockPayload = JSON.stringify({
            name: "/json/channel/check/lock",
            cid: String(channelId || 1),
            cname: name || "",
            handle: String(handle || 0),
            tp: String(tp || 0),
            url: callbackUrl
        });

        const encSwitch = Crypto.encrypt(switchPayload);
        const encLock = Crypto.encrypt(lockPayload);
        // Kanal değiştirme komutları uydu portuna gider (biliniyorsa)
        const dvbDev = tvService.device(targetIp);
        const targetPort = (dvbDev && dvbDev.dvb_s_port) || tvService.portOf(targetIp);

        await tvService.sendRaw(targetIp, encSwitch, targetPort);
        await new Promise(r => setTimeout(r, 200));
        await tvService.sendRaw(targetIp, encLock, targetPort);

        const directStreamUrl = `http://${targetIp}:9891/live/${channelId}`;
        const proxyStreamUrl = `http://${myIp}:${myPort}/api/dvb/stream/${channelId}`;

        Logger.success('SERVER', `📡 Kanal tuner kilidi gönderildi: ${name || channelId} → ${directStreamUrl}`);
        res.json({
            success: true,
            message: 'Kanal tuner kilidi gönderildi.',
            directStreamUrl,
            proxyStreamUrl
        });
    } catch (e) {
        Logger.error('SERVER', `Tuner switch hatası: ${e.message}`);
        handleError(res, e, 'dvb', 'DVB');
    }
});

// ─── DVB M3U Playlist Dışa Aktarma (VLC / IPTV Oynatıcılar İçin) ───
app.get('/api/dvb/playlist.m3u', (req, res) => {
    const targetIp = tvService.resolveIp(req.query.tvIp, { fallback: '192.168.1.52' });
    
    if (!latestDvbChannels || !latestDvbChannels.channels || latestDvbChannels.channels.length === 0) {
        return res.status(404).send('#EXTM3U\n# Henüz TV\'den kanal listesi çekilmedi.');
    }

    let m3uContent = '#EXTM3U name="SunGate Satellite DVB-to-IP"\n\n';
    latestDvbChannels.channels.forEach(ch => {
        const streamUrl = `http://${targetIp}:9891/live/${encodeURIComponent(ch.id)}`;
        // Kanal adındaki tırnak / satır sonu M3U satırını bozmasın
        const name = String(ch.name).replace(/[\r\n]+/g, ' ').replace(/"/g, "'").trim();
        m3uContent += `#EXTINF:-1 tvg-id="${ch.id}" tvg-name="${name}" group-title="Uydu Kanalları",${name}\n`;
        m3uContent += `${streamUrl}\n\n`;
    });

    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sungate_channels.m3u"');
    res.send(m3uContent);
});

// ─── DVB Canlı Akış Proxy (PC Tarayıcısı ve VLC İçin) ───
app.get('/api/dvb/stream/:chId', async (req, res) => {
    const chId = req.params.chId;
    const targetIp = tvService.resolveIp(req.query.tvIp, { fallback: '192.168.1.52' });
    if (!VideoSniffer.isPrivateHost(String(targetIp)) || !/^[\w-]+$/.test(chId)) {
        return res.status(400).send('Geçersiz TV IP veya kanal');
    }
    const streamUrl = `http://${targetIp}:9891/live/${chId}`;

    Logger.info('DVB', `📡 Canlı uydu yayını talep edildi (Kanal ${chId}): ${streamUrl}`);

    try {
        const fetchHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UCast/5.0',
            'Accept': '*/*',
            'Connection': 'keep-alive'
        };

        if (req.headers.range) {
            fetchHeaders['Range'] = req.headers.range;
        }

        const controller = new AbortController();
        req.on('close', () => controller.abort());

        const tvStreamRes = await fetch(streamUrl, {
            headers: fetchHeaders,
            signal: controller.signal
        });

        if (!tvStreamRes.ok) {
            Logger.warn('DVB', `⚠️ TV yayın akışı yanıt vermedi (HTTP ${tvStreamRes.status}). TV açık ve kanal yayında mı?`);
            return res.status(tvStreamRes.status).send('TV akış hatası');
        }

        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('transferMode.dlna.org', 'Streaming');

        // Akış ortasında TV koparsa hata olayı yakalanmalı (yoksa "yakalanamayan hata" olarak düşer)
        Readable.fromWeb(tvStreamRes.body).on('error', () => res.destroy()).pipe(res);
    } catch (e) {
        if (e.name !== 'AbortError') {
            Logger.error('DVB', `Stream proxy hatası: ${e.message}`);
        }
        if (!res.headersSent) {
            res.status(500).send('DVB akış hatası: ' + e.message);
        }
    }
});

// ═══════════════════════════════════════════════
// API: Telefondan / tarayıcıdan dosya yükleme (fotoğraf, video, müzik)
// ═══════════════════════════════════════════════
const UPLOAD_DIR = Paths.data('uploads');
const UPLOAD_MAX_BYTES = 4 * 1024 ** 3;        // dosya başına 4 GB
const UPLOAD_DIR_MAX_BYTES = 10 * 1024 ** 3;   // klasör toplamı 10 GB (aşarsa en eskiler silinir)
const UPLOAD_KEEP_MS = 24 * 3600 * 1000;       // 24 saatten eski yüklemeler silinir
const UPLOAD_PART_STALE_MS = 30 * 60 * 1000;   // 30 dk'dır büyümeyen yarım (.part) yükleme terk edilmiştir
const UPLOAD_KINDS = {
    video: ['.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm', '.3gp', '.ts', '.mpg', '.mpeg', '.wmv'],
    image: ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'],
    audio: ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.flac']
};
const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp' };

function uploadKind(ext) {
    return Object.keys(UPLOAD_KINDS).find(k => UPLOAD_KINDS[k].includes(ext)) || null;
}

/** Eski ve fazla yüklemeleri temizler */
function cleanUploads() {
    try {
        if (!fs.existsSync(UPLOAD_DIR)) return;
        const files = fs.readdirSync(UPLOAD_DIR)
            .map(name => {
                const p = path.join(UPLOAD_DIR, name);
                try { const st = fs.statSync(p); return st.isFile() ? { p, size: st.size, mtime: st.mtimeMs } : null; }
                catch (e) { return null; } // bu arada silinmiş / taşınmış
            })
            .filter(Boolean)
            .sort((a, b) => a.mtime - b.mtime);
        let total = files.reduce((s, f) => s + f.size, 0);
        let removed = 0;
        const now = Date.now();
        for (const f of files) {
            const age = now - f.mtime;
            // Yarım (.part) dosya o an yüklenmekte olabilir (ör. telefondan art arda iki dosya):
            // sadece uzun süredir büyümüyorsa sil. Eskiden her temizlikte silinip süren yükleme bozuluyordu.
            const isPart = f.p.endsWith('.part');
            const expired = isPart ? age > UPLOAD_PART_STALE_MS : (age > UPLOAD_KEEP_MS || total > UPLOAD_DIR_MAX_BYTES);
            if (expired) {
                try { fs.unlinkSync(f.p); total -= f.size; removed++; } catch (e) { }
            }
        }
        if (removed) Logger.info('UPLOAD', `🧹 ${removed} eski yükleme silindi.`);
    } catch (e) {
        Logger.warn('UPLOAD', `Yükleme klasörü temizlenemedi: ${e.message}`);
    }
}
cleanUploads();
setInterval(cleanUploads, 3600 * 1000).unref();

app.post('/api/upload', (req, res) => {
    const original = path.basename(String(req.query.name || 'dosya')).slice(0, 120);
    const ext = path.extname(original).toLowerCase();
    const kind = uploadKind(ext);
    if (!kind) {
        const hint = ext === '.heic' || ext === '.heif'
            ? 'iPhone HEIC fotoğrafları TV\'de açılmaz. iPhone\'da Ayarlar › Kamera › Biçimler › "En Uyumlu" seçin veya fotoğrafı JPEG olarak paylaşın.'
            : `Desteklenen türler: ${Object.values(UPLOAD_KINDS).flat().join(' ')}`;
        req.resume();
        return sendError(res, 415, `Bu dosya türü desteklenmiyor (${ext || 'uzantı yok'}).`, { code: 'UNSUPPORTED_TYPE', hint });
    }
    const declared = Number(req.headers['content-length']) || 0;
    if (declared > UPLOAD_MAX_BYTES) {
        req.resume();
        return sendError(res, 413, 'Dosya çok büyük (en fazla 4 GB).', { code: 'TOO_LARGE' });
    }

    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const safeBase = original.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _.-]+/gu, '_').trim() || 'dosya';
    // Rastgele sayı: /media/ şifresiz açılır (TV okur); fotoğrafın adresi yükleme saatinden tahmin edilemesin
    const fileName = `${Date.now()}${String(crypto.randomInt(2 ** 47)).padStart(15, '0')}_${safeBase}${ext}`;
    const finalPath = path.join(UPLOAD_DIR, fileName);
    const tmpPath = finalPath + '.part';
    const out = fs.createWriteStream(tmpPath);
    let bytes = 0, failed = false;

    const fail = (status, message, extra) => {
        if (failed) return;
        failed = true;
        out.destroy();
        fs.unlink(tmpPath, () => { });
        if (!res.headersSent) sendError(res, status, message, extra);
    };

    req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > UPLOAD_MAX_BYTES) { fail(413, 'Dosya çok büyük (en fazla 4 GB).', { code: 'TOO_LARGE' }); req.destroy(); }
    });
    // ('aborted' olayı Node'da kullanımdan kalktı: bağlantı, istek tamamlanmadan kapandıysa yarıda kesilmiştir)
    req.on('close', () => { if (!req.complete) { Logger.warn('UPLOAD', `Yükleme yarıda kesildi: ${original}`); fail(400, 'Yükleme yarıda kesildi.', { code: 'UPLOAD_ABORTED' }); } });
    out.on('error', (e) => fail(500, `Dosya kaydedilemedi: ${e.message}`, { code: 'DISK_ERROR', hint: 'Diskte yer kalmamış olabilir.' }));
    out.on('finish', () => {
        if (failed) return;
        if (!bytes) { fs.unlink(tmpPath, () => { }); return sendError(res, 400, 'Boş dosya gönderildi.', { code: 'EMPTY_FILE' }); }
        fs.rename(tmpPath, finalPath, (e) => {
            if (e) return fail(500, `Dosya kaydedilemedi: ${e.message}`, { code: 'DISK_ERROR' });
            Logger.success('UPLOAD', `📥 ${kind === 'image' ? 'Fotoğraf' : kind === 'audio' ? 'Müzik' : 'Video'} alındı: ${original} (${(bytes / 1048576).toFixed(1)} MB)`);
            cleanUploads();
            res.json({ success: true, file: { name: original, fileName, kind, size: bytes, path: finalPath } });
        });
    });
    req.pipe(out);
});

// Yüklenen dosyaları TV'ye sun (fotoğraf/müzik doğrudan; videolar /api/cast üzerinden yerel dosya olarak)
app.get('/media/:file', (req, res) => {
    const fileName = path.basename(req.params.file);
    const p = path.join(UPLOAD_DIR, fileName);
    const ext = path.extname(fileName).toLowerCase();
    if (!uploadKind(ext) || !fs.existsSync(p)) return res.status(404).send('Dosya bulunamadı');
    // Başlığa "undefined" verilirse Node hata fırlatır ve cevap asılı kalır → sadece bilinenleri ekle
    const headers = { 'Cache-Control': 'no-cache' };
    if (IMAGE_TYPES[ext]) headers['Content-Type'] = IMAGE_TYPES[ext];
    res.sendFile(p, { headers }, (err) => {
        if (err && !res.headersSent) res.status(err.statusCode || 500).send('Dosya gönderilemedi');
    });
});

// ═══════════════════════════════════════════════
// Fotoğraf slayt gösterisi: yüklenen fotoğraflar belirli aralıklarla TV'de sırayla açılır.
// TV'nin kendi fotoğraf görüntüleyicisi kullanılır (döndürme, ölçekleme TV'de yapılır).
//   POST /api/slideshow          { files: [yükleme adları], seconds, loop, shuffle, tvIp }
//   POST /api/slideshow/control  { action: 'next' | 'prev' | 'pause' | 'resume' | 'stop' }
// ═══════════════════════════════════════════════
const SlideShow = {
    items: [], index: 0, seconds: 8, loop: true, paused: false, timer: null, tvIp: null, nextAt: 0,
    get active() { return this.items.length > 0; },
    status() {
        return this.active ? {
            active: true, index: this.index, total: this.items.length, seconds: this.seconds, paused: this.paused, loop: this.loop,
            title: this.items[this.index] && this.items[this.index].title,
            nextInSec: this.paused ? null : Math.max(0, Math.ceil((this.nextAt - Date.now()) / 1000))
        } : { active: false };
    },
    async show(i) {
        const it = this.items[i];
        if (!it) return;
        this.index = i;
        try {
            const url = `http://${tvService.localIpFor(this.tvIp)}:${PORT}/media/${encodeURIComponent(it.fileName)}`;
            await tvService.showImage(this.tvIp, url, it.title);
            Logger.info('SLIDESHOW', `🖼️ ${i + 1}/${this.items.length}: ${it.title}`);
        } catch (e) {
            Logger.warn('SLIDESHOW', `Fotoğraf gönderilemedi (${it.title}): ${e.message}`);
        }
    },
    schedule() {
        clearTimeout(this.timer);
        if (!this.active || this.paused) return;
        this.nextAt = Date.now() + this.seconds * 1000;
        this.timer = setTimeout(async () => {
            let n = this.index + 1;
            if (n >= this.items.length) {
                if (!this.loop) { Logger.info('SLIDESHOW', 'Slayt gösterisi bitti.'); return this.stop(); }
                n = 0;
            }
            await this.show(n);
            this.schedule();
        }, this.seconds * 1000);
    },
    async start({ files, seconds, loop = true, shuffle = false, tvIp }) {
        const items = (Array.isArray(files) ? files : [])
            .map(f => path.basename(String(f)))
            .filter(f => uploadKind(path.extname(f).toLowerCase()) === 'image' && fs.existsSync(path.join(UPLOAD_DIR, f)))
            .map(fileName => ({ fileName, title: fileName.replace(/^\d+_/, '').replace(/\.[^.]+$/, '') }));
        if (!items.length) throw Object.assign(new Error('Slayt gösterisi için fotoğraf bulunamadı.'), { code: 'BAD_INPUT' });
        if (shuffle) for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
        this.stop(true);
        Object.assign(this, { items, seconds: Math.max(3, Math.min(300, Math.round(Number(seconds) || 8))), loop: !!loop, paused: false, tvIp });
        Logger.success('SLIDESHOW', `🖼️ Slayt gösterisi başladı: ${items.length} fotoğraf, ${this.seconds} sn arayla`);
        await this.show(0);
        this.schedule();
    },
    async control(action) {
        if (!this.active) return;
        if (action === 'stop') return this.stop();
        if (action === 'pause') { this.paused = true; clearTimeout(this.timer); return; }
        if (action === 'resume') { this.paused = false; return this.schedule(); }
        const n = this.items.length;
        if (action === 'next') await this.show((this.index + 1) % n);
        if (action === 'prev') await this.show((this.index - 1 + n) % n);
        this.schedule();
    },
    stop(silent = false) {
        clearTimeout(this.timer);
        if (this.active && !silent) Logger.info('SLIDESHOW', 'Slayt gösterisi durduruldu.');
        this.items = []; this.index = 0; this.paused = false;
    }
};

app.post('/api/slideshow', async (req, res) => {
    const targetIp = tvService.resolveIp(req.body && req.body.tvIp);
    if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın." });
    try {
        await SlideShow.start({ ...req.body, tvIp: targetIp });
        res.json({ success: true, slideshow: SlideShow.status() });
    } catch (e) {
        if (e.code === 'BAD_INPUT') return sendError(res, 400, e.message, { code: e.code });
        handleError(res, e, contextOf(req));
    }
});
app.post('/api/slideshow/control', async (req, res) => {
    const action = String((req.body && req.body.action) || '');
    if (!['next', 'prev', 'pause', 'resume', 'stop'].includes(action)) return sendError(res, 400, 'Geçersiz komut.', { code: 'BAD_INPUT' });
    await SlideShow.control(action);
    res.json({ success: true, slideshow: SlideShow.status() });
});
app.get('/api/slideshow', (req, res) => res.json({ success: true, slideshow: SlideShow.status() }));

/** Yüklenen dosyanın TV'nin erişebileceği adresi */
app.get('/api/upload/url', (req, res) => {
    const fileName = path.basename(String(req.query.file || ''));
    if (!fs.existsSync(path.join(UPLOAD_DIR, fileName))) return sendError(res, 404, 'Yüklenen dosya bulunamadı.', { code: 'FILE_NOT_FOUND' });
    const tvIp = tvService.resolveIp('') || null;
    res.json({ success: true, url: `http://${tvService.localIpFor(tvIp)}:${PORT}/media/${encodeURIComponent(fileName)}` });
});

// ═══════════════════════════════════════════════
// yt-dlp sürüm takibi ve otomatik güncelleme
// Siteler sık değiştiği için eski yt-dlp sürümleri video çözemez hale gelir.
// ═══════════════════════════════════════════════
const YTDLP_MAX_AGE_DAYS = 14;
const ytdlpState = { version: null, ageDays: null, lastResult: '', lastCheckAt: 0 };

async function refreshYtdlpVersion() {
    if (!fs.existsSync(mediaExtractor.ytDlpPath)) { ytdlpState.version = null; return; }
    try {
        ytdlpState.version = await mediaExtractor.version();
        ytdlpState.ageDays = MediaExtractor.ageDays(ytdlpState.version);
    } catch (e) {
        Logger.warn('EXTRACTOR', `yt-dlp sürümü okunamadı: ${e.message}`);
    }
}

async function runYtdlpUpdate(reason) {
    Logger.info('EXTRACTOR', `yt-dlp güncellemesi başlıyor (${reason})…`);
    const out = await mediaExtractor.update();
    const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
    ytdlpState.lastResult = (lines.find(l => /Updated yt-dlp|up to date|güncel/i.test(l)) || lines.pop() || '').slice(0, 200);
    ytdlpState.lastCheckAt = Date.now();
    await refreshYtdlpVersion();
    return ytdlpState.lastResult;
}

async function autoUpdateYtdlpIfOld() {
    await refreshYtdlpVersion();
    // SUNGATE_NO_AUTOUPDATE=1: test/geliştirme çalıştırmalarında yt-dlp'ye dokunma
    if (process.env.SUNGATE_NO_AUTOUPDATE) return;
    if (!ytdlpState.version || ConfigManager.get('autoUpdateYtdlp') === false) return;
    if (ytdlpState.ageDays === null || ytdlpState.ageDays <= YTDLP_MAX_AGE_DAYS) return;
    if (Date.now() - ytdlpState.lastCheckAt < 20 * 3600 * 1000) return; // günde en fazla bir kez dene
    try {
        await runYtdlpUpdate(`sürüm ${ytdlpState.ageDays} günlük`);
    } catch (e) {
        ytdlpState.lastCheckAt = Date.now();
        ytdlpState.lastResult = `Güncellenemedi: ${String(e.message).split('\n')[0].slice(0, 160)}`;
        Logger.warn('EXTRACTOR', `yt-dlp otomatik güncellemesi başarısız: ${e.message}`);
    }
}
// Bir yt-dlp açık bekler: YouTube linki gelince programın açılışı (~1,5 sn) beklenmez
setTimeout(() => { if (fs.existsSync(mediaExtractor.ytDlpPath)) mediaExtractor.keepWarm(() => qualityParams(ConfigManager.get('defaultQuality')).targetHeight); }, 3000).unref();
// Açılışı yavaşlatmamak için biraz bekle, sonra her gün kontrol et
setTimeout(() => autoUpdateYtdlpIfOld().catch(() => { }), 15000).unref();
setInterval(() => autoUpdateYtdlpIfOld().catch(() => { }), 24 * 3600 * 1000).unref();

app.post('/api/ytdlp/update', async (req, res) => {
    if (!fs.existsSync(mediaExtractor.ytDlpPath)) return sendError(res, 404, 'yt-dlp bulunamadı.', { code: 'YTDLP_MISSING' });
    if (mediaExtractor.updating) return sendError(res, 409, 'Güncelleme zaten sürüyor, biraz bekleyin.', { code: 'BUSY' });
    try {
        const result = await runYtdlpUpdate('elle');
        res.json({ success: true, result, version: ytdlpState.version });
    } catch (e) {
        handleError(res, e, 'ytdlp', 'EXTRACTOR');
    }
});

// ═══════════════════════════════════════════════
// API: Canlı yayın kaydı (src/routes/RecordRoutes.js, src/services/RecordService.js)
// ═══════════════════════════════════════════════
const Recorder = require('./src/Recorder');
// Ayarlardaki "kayıt klasörü sınırı" (GB, 0 = sınırsız): aşılınca en eski kayıtlar silinir
const recorder = new Recorder({ maxBytes: () => (Number(ConfigManager.get('recordMaxGb')) || 0) * 1024 ** 3 });
/** Ayarlardaki varsayılan kalite → kayıt çözünürlüğü (720p ≈ saatte 2 GB) */
const qualityHeight = () => ({ '1080p': 1080, '720p': 720, '480p': 480 })[ConfigManager.get('defaultQuality')] || 720;

const recordService = appContext.register('record', new RecordService({ recorder, playback: playbackService, maxHeight: qualityHeight }));
new RecordRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Canlı yayın takibi (X) — yayın bitince aynı aramayla sıradaki canlı yayın açılır
// ═══════════════════════════════════════════════
const { XLiveSearch } = require('./src/XLiveSearch');
const { LiveFollowService } = require('./src/services/LiveFollowService');
const { LiveFollowRoutes } = require('./src/routes/LiveFollowRoutes');
const xLive = appContext.register('xLive', new XLiveSearch({
    profileDir: Paths.data('x-tarayici'), findBrowser: () => VideoSniffer.findBrowser(), logger: Logger,
    // Giriş yapılınca bekleyen takip dakikayı beklemeden arasın
    onLogin: () => appContext.get('liveFollow').retryNow()
}));
appContext.register('liveFollow', new LiveFollowService({
    playback: playbackService, cast: castService, logger: Logger, engineEvents: TranscodeEngine.events,
    search: (q) => xLive.search(q), isLive: (u) => mediaExtractor.isLiveNow(u),
    // Takip bitince TV'deki bekleme ekranı kapanır
    releaseHold: () => TranscodeEngine.endLiveHold(),
    // Tercih edilen / engellenen hesaplar (ayarlarda saklanır)
    lists: () => ({ prefer: ConfigManager.get('liveFollowPrefer'), block: ConfigManager.get('liveFollowBlock') })
}));
// Yayın bitince takip yenisini arıyorsa TV bağlantısı kapatılmaz, bekleme ekranı gösterilir
TranscodeEngine.liveHold = () => appContext.get('liveFollow').holdInfo();
new LiveFollowRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Zamanlı yayın ("her gün 21:45'te TRT Spor'u aç")
// ═══════════════════════════════════════════════
const Scheduler = require('./src/Scheduler');
const scheduler = new Scheduler(async (s) => {
    // Zamanlı KAYIT: TV'de açmadan doğrudan kaydet
    if (s.action === 'record') {
        await recordService.record({ url: s.url, title: s.title, maxMinutes: s.durationMin });
        return;
    }
    const ip = tvService.resolveIp('', { fallback: TvService.BROADCAST });
    if (s.powerOn) {
        // Bekleme modundaki kutuyu açmayı dene, açılması için bekle
        await tvService.sendKey(ip, 'power');
        Logger.info('SCHEDULE', 'TV\'ye güç tuşu gönderildi, açılması için 20 sn bekleniyor…');
        await new Promise(r => setTimeout(r, 20000));
    }
    // Elle göndermeyle birebir aynı yol: kalite seçimi, sürekli akış, hata kontrolleri
    await castService.cast({ videoUrl: s.url, title: s.title, useFfmpeg: s.useFfmpeg });
});
scheduler.start();

// ═══════════════════════════════════════════════
// API: Favori kanallar (tüm cihazlarda ortak) — src/routes/FavoritesRoutes.js
// ═══════════════════════════════════════════════
const FavoritesStore = require('./src/FavoritesStore');
const favorites = appContext.register('favorites', new FavoritesStore());
appContext.register('scheduler', scheduler);
new FavoritesRoutes(appContext).mount(app);

// API: Misafir modu — src/routes/GuestRoutes.js
appContext.register('guests', guests);
appContext.register('panel', {
    isOwner: (req) => Auth.ok(req), port: PORT, page: path.join(__dirname, 'public', 'misafir.html'),
    localIp: () => tvService.localIpFor(ConfigManager.get('defaultTvIp') || null)
});
new GuestRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// Uyku zamanlayıcısı (src/services/SleepService.js) + zamanlı yayın uçları (src/routes/ScheduleRoutes.js)
// ═══════════════════════════════════════════════
const sleepService = appContext.register('sleep', new SleepService({
    playback: () => playbackService.current,
    position: (pb) => playbackService.position(pb),
    tvIp: () => tvService.resolveIp(playbackService.current && playbackService.current.tvIp, { fallback: TvService.BROADCAST }),
    // Bilgisayardaki işleri durdur (FFmpeg, HLS, torrent); uyuyakalınan filmin kaldığı yeri kaydet
    stopPlayback: () => {
        transcodeEngine.stopHls();
        vodService.stop();
        proxyManager.remove('stream.ts');
        torrentEngine.stop();
        playbackService.stop('sleep'); // kaldığın yer 'ended' olayıyla kaydedilir
    },
    sendKey: (ip, key) => tvService.sendKey(ip, key),
    logger: Logger
}));
new ScheduleRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// Boşta ekran (src/AmbientScreen.js): saat, tarih, hava durumu ve telefondan yüklenen fotoğraflar
//   GET  /ambient/live.m3u8, /ambient/seg_N.ts   TV'nin çektiği canlı yayın
//   GET  /api/ambient                            durum
//   POST /api/ambient/start { tvIp }             TV'de aç
//   POST /api/ambient/stop                       kapat (TV'ye durdur tuşu gider)
//   POST /api/ambient/quake-demo                 deprem uyarısının nasıl göründüğünü 1 dk gösterir
// ═══════════════════════════════════════════════
/** Telefondan yüklenen fotoğraflar (yenisi önce) */
function uploadedImages() {
    try {
        return fs.readdirSync(UPLOAD_DIR)
            .filter(f => uploadKind(path.extname(f).toLowerCase()) === 'image')
            .map(f => { const p = path.join(UPLOAD_DIR, f); try { return { p, t: fs.statSync(p).mtimeMs }; } catch (e) { return null; } })
            .filter(Boolean).sort((a, b) => b.t - a.t).map(x => x.p);
    } catch (e) { return []; }
}
/** Ekranın üstünde sırayla görünen bilgiler: bugünkü zamanlı yayınlar, yeni bölümler */
async function ambientInfo() {
    const out = [];
    const now = Date.now();
    for (const s of scheduler.list()) {
        if (s.next && s.next - now < 12 * 3600000) out.push(`${s.action === 'record' ? 'Kayıt' : 'Yayın'} ${s.time} · ${s.title}`);
    }
    try {
        const r = await Promise.race([recommender.newEpisodes(), new Promise(resolve => setTimeout(() => resolve(null), 8000))]);
        for (const it of ((r && r.items) || []).slice(0, 4)) {
            const d = it.days;
            const when = it.state === 'aired' ? (d === 0 ? 'bugün çıktı' : d === -1 ? 'dün çıktı' : `${-d} gün önce çıktı`)
                : (d === 0 ? 'bugün çıkıyor' : d === 1 ? 'yarın çıkıyor' : `${d} gün sonra çıkıyor`);
            out.push(`Yeni bölüm: ${it.title} ${it.season}. sezon ${it.episode}. bölüm · ${when}`);
        }
    } catch (e) { /* öneriler kapalı */ }
    if (!uploadedImages().length && !cityPhotos.cached(ConfigManager.get('ambientCity')).length) out.push('Telefondan fotoğraf gönder, burada sırayla görünsün');
    return out;
}
// Şehrin fotoğrafları (Wikimedia Commons): Ayarlar'dan şehir yazılınca arka planda iner
const cityPhotos = new CityPhotos({ dir: Paths.data('gecici', 'ambient', 'sehir'), logger: Logger });
// Namaz vakitleri, döviz / altın, maçlar, radyo (src/AmbientFeeds.js)
const ambientFeeds = new AmbientFeeds({ logger: Logger });
// Çevredeki depremler (src/QuakeWatch.js): ekranda uyarı, panelde bildirim
const quakes = new QuakeWatch({ geo: () => ambient.locate(), config: ConfigManager, logger: Logger });
const ambient = appContext.register('ambient', new AmbientScreen({
    workDir: Paths.data('gecici', 'ambient'),
    photos: uploadedImages,
    cityPhotos,
    feeds: ambientFeeds,
    quakes,
    guests,
    gpu: () => ConfigManager.get('defaultEncoder') === 'nvenc' && TranscodeEngine._encoderSupport.nvenc === true,
    tv: tvService, playback: playbackService, port: PORT, config: ConfigManager, logger: Logger,
    info: ambientInfo
}));
app.get('/ambient/:file', (req, res) => {
    const f = ambient.file(req.params.file);
    if (!f) return res.status(404).send('Yayın yok');
    ambient.hit();
    const isList = f.endsWith('.m3u8');
    res.setHeader('Content-Type', isList ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (!isList) res.setHeader('transferMode.dlna.org', 'Streaming');
    res.sendFile(f, (err) => { if (err && !res.headersSent) res.status(404).end(); });
});
app.get('/api/ambient', (req, res) => res.json({ success: true, ambient: ambient.status() }));
app.post('/api/ambient/start', async (req, res) => {
    const targetIp = tvService.resolveIp(req.body && req.body.tvIp);
    if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın." });
    try {
        SlideShow.stop(true);
        res.json({ success: true, ambient: await ambient.start(targetIp) });
    } catch (e) {
        if (e.code === 'NO_FONT') return sendError(res, 500, e.message, { code: e.code });
        handleError(res, e, contextOf(req));
    }
});
/** Kumandayı telefonda açan karekod (Ayarlar › Telefondan kullanım) */
app.get('/api/phone-qr.svg', (req, res) => {
    const ip = tvService.localIpFor(ConfigManager.get('defaultTvIp') || null);
    res.setHeader('Cache-Control', 'no-store');
    res.type('image/svg+xml').send(QrCode.toSvg(phoneUrl(ip, PORT)));
});
app.post('/api/ambient/quake-demo', (req, res) => {
    if (!ambient.demoQuake()) return sendError(res, 409, 'Boşta ekran açık değil.', { code: 'NOT_ACTIVE', hint: 'Önce kumandadan boşta ekranı TV\'de açın, sonra deneyin.' });
    res.json({ success: true });
});
app.post('/api/ambient/stop', async (req, res) => {
    const pb = playbackService.current;
    const ip = pb && pb.ambient ? pb.tvIp : null;
    ambient.stop('remote');
    if (ip) { try { await tvService.sendKey(ip, 'stop'); } catch (e) { /* TV kapalı olabilir */ } }
    res.json({ success: true, ambient: ambient.status() });
});

// Zaman makinesi (src/TimeMachine.js): seçilen yılın televizyonu, kesintisiz kanal
const archiveCatalog = new TimeMachineCatalog({ search: (q) => mediaExtractor.find(q), file: Paths.data('gecici', 'zaman', 'arsiv.json'), logger: Logger });
const archiveStreams = async (url) => {
    const opts = { referer: '', maxHeight: 720 };
    const { streams, dead } = await castSources.media.openable(await mediaExtractor.resolve(url, opts), url, opts);
    if (dead || streams.isLive || streams.audioOnly) throw new Error(dead ? `HTTP ${dead}` : 'kayıtlı video değil');
    return { video: castSources.media.fast(streams.video), audio: castSources.media.fast(streams.audio) };
};
const timeMachine = appContext.register('timeMachine', new TimeMachine({
    workDir: Paths.data('gecici', 'zaman'),
    catalog: archiveCatalog,
    resolve: archiveStreams,
    tv: tvService, playback: playbackService, port: PORT, burst: () => TranscodeEngine.supportsReadRate(), logger: Logger
}));
new TimeMachineRoutes(appContext).mount(app);

// "Hangi yıl?" yarışması (src/YearGame.js): TV eski görüntü oynatır, telefonlar yılı tahmin eder
const yearGame = appContext.register('yearGame', new YearGame({
    workDir: Paths.data('gecici', 'yarisma'), catalog: archiveCatalog, resolve: archiveStreams,
    tv: tvService, playback: playbackService, port: PORT, logger: Logger
}));
new YearGameRoutes(appContext).mount(app);

// Çoklu ekran (src/MultiView.js): 2–4 canlı kanal aynı anda, ses seçilen kanaldan
const multiView = appContext.register('multiView', new MultiView({
    workDir: Paths.data('gecici', 'dortlu'),
    resolve: async (url, height) => {
        if (!/m3u8/i.test(url)) return { video: url };
        const r = await HlsTools.resolve(url, { maxHeight: height > 480 ? 720 : 480 });
        return { video: r.variantUrl, audio: r.audioUrl, isHls: true };
    },
    quality: () => qualityParams(ConfigManager.get('defaultQuality')),
    encoder: () => TranscodeEngine.resolveEncoder(ConfigManager.get('defaultEncoder')),
    tv: tvService, playback: playbackService, port: PORT, logger: Logger
}));
new MultiViewRoutes(appContext).mount(app);

// Ayarlardan açıldıysa: bilgisayardaki film sonuna kadar oynayıp bitince (sonraki bölüm / sıra açılmadıysa)
// 1 dk sonra boşta ekran açılır. Sadece TV'nin son parçayı gerçekten istediği filmlerde (VOD): TV'nin kendi
// kumandasıyla çıkılıp uydu kanalına geçildiyse onun üstüne açılmasın.
const ambientAuto = { key: null, endedAt: 0 };
setInterval(() => {
    const pb = playbackService.current;
    if (!ConfigManager.get('ambientAuto') || !pb || pb.ambient || ambient.active || ambient.starting || sleepService.active) { ambientAuto.key = null; return; }
    const limit = vodService.positionLimit(pb);
    const ended = pb.vodId && pb.duration > 60 && typeof limit === 'number' && limit >= pb.duration - 3
        && playbackService.position(pb) >= pb.duration - 1 && pb.isPlaying !== false
        && !autoNextService.countdown(pb) && !queueService.countdown(pb);
    if (!ended) { ambientAuto.key = null; return; }
    if (ambientAuto.key !== pb.startedAt) { ambientAuto.key = pb.startedAt; ambientAuto.endedAt = Date.now(); return; }
    if (Date.now() - ambientAuto.endedAt < 60000) return;
    ambientAuto.key = null;
    Logger.info('AMBIENT', `🏁 "${pb.title}" bitti; boşta ekran açılıyor.`);
    ambient.start(pb.tvIp).catch(e => Logger.warn('AMBIENT', `Boşta ekran açılamadı: ${e.message}`));
}, 10000).unref();

// ═══════════════════════════════════════════════
// API: Film katalogları (Yeşilçam, Internet Archive), öneriler (TMDB), internetten altyazı
//   src/routes/CatalogRoutes.js, RecsRoutes.js, SubsRoutes.js
// ═══════════════════════════════════════════════
new CatalogRoutes(appContext).mount(app);
new RecsRoutes(appContext).mount(app);
new SubsRoutes(appContext).mount(app);

// ═══════════════════════════════════════════════
// API: Sunucu Günlüğü (Arayüzdeki "Günlük" çekmecesi için)
// ═══════════════════════════════════════════════
app.get('/api/logs', (req, res) => {
    const since = parseInt(req.query.since, 10) || 0;
    const level = ['warn', 'error'].includes(req.query.level) ? req.query.level : null;
    res.json({ success: true, entries: Logger.getEntries(since, level) });
});
// Diskteki günlük: hangi günler var, bir günün kayıtları (arama + yalnız sorunlar), tek dosyalık sorun raporu
app.get('/api/logs/days', (req, res) => res.json({ success: true, days: logFile.days() }));
app.get('/api/logs/archive', async (req, res) => {
    const day = String(req.query.day || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return sendError(res, 400, 'Gün belirtilmedi.', { code: 'BAD_INPUT' });
    try {
        const entries = await logFile.read({ day, problems: req.query.problems === '1', q: String(req.query.q || '').slice(0, 100), limit: 500 });
        res.json({ success: true, entries });
    } catch (e) { handleError(res, e, contextOf(req)); }
});
app.get('/api/logs/report', async (req, res) => {
    try {
        const text = await diagnostics.report();
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(text);
    } catch (e) { handleError(res, e, contextOf(req)); }
});
app.post('/api/logs/mark', (req, res) => {
    diagnostics.mark(req.body && typeof req.body.note === 'string' ? req.body.note : '');
    res.json({ success: true });
});
// Paneldeki / telefondaki hatalar da dosyaya yazılır (dakikada en fazla 60: döngüye giren sayfa günlüğü doldurmasın)
let clientLog = { at: 0, n: 0 };
app.post('/api/logs/client', (req, res) => {
    if (Date.now() - clientLog.at > 60000) clientLog = { at: Date.now(), n: 0 };
    const list = req.body && Array.isArray(req.body.entries) ? req.body.entries.slice(0, 20) : [];
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    for (const e of list) {
        if (!e || typeof e.message !== 'string' || ++clientLog.n > 60) continue;
        const at = new Date(e.time);
        Logger.trace(e.level === 'warn' ? 'warn' : 'error', 'ARAYÜZ', `${who}${Number.isFinite(at.getTime()) ? ` (${at.toLocaleTimeString('tr-TR')})` : ''}: ${e.message.slice(0, 500)}${typeof e.detail === 'string' && e.detail ? `\n${e.detail.slice(0, 1500)}` : ''}`);
    }
    res.json({ success: true });
});

// ═══════════════════════════════════════════════
// API: Sistem Durumu (FFmpeg, yt-dlp, encoder, TV)
// ═══════════════════════════════════════════════
// Chrome/Edge eklentisinin klasörü ("Paketlenmemiş öğe yükle" ile seçilir)
app.get('/api/extension/info', (req, res) => {
    const dir = path.join(__dirname, 'tarayici-eklentisi');
    let version = '';
    try { version = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version; } catch (e) { }
    res.json({ success: true, dir, version, castKey: Auth.bookmarkKey() });
});

const { PcPower } = require('./src/PcPower');
app.get('/api/health', (req, res) => {
    // Şifre açıkken girişsiz cihaz sadece "SunGate burada" bilgisini alır (telefon uygulaması bilgisayarı böyle bulur)
    // Uyandırma adresleri (MAC) şifresiz de verilir: telefon bilgisayarı uykudan uyandırabilsin
    const wake = () => ({ macs: PcPower.macs(undefined, tvService.localIpFor(tvService.resolveIp('') || null)).map(m => m.mac) });
    if (Auth.enabled && !Auth.ok(req)) return res.json({ success: true, app: 'sungate', auth: 'required', wake: wake() });
    const tvIp = tvService.resolveIp('');
    const devices = tvService.devices();
    const now = Date.now();
    const tvDevice = devices.find(d => d.ip === tvIp) || devices[0] || null;
    res.json({
        success: true,
        server: {
            localIp: tvService.localIpFor(tvIp || null),
            port: Number(PORT),
            node: process.version,
            uptimeSec: Math.round(process.uptime())
        },
        ffmpeg: {
            available: TranscodeEngine._ffmpegAvailable, // null = henüz test ediliyor
            encoders: TranscodeEngine._encoderSupport,
            fruc: TranscodeEngine._fruc // maçlarda ara kare ekleme hazır mı (null = denenmedi)
        },
        ytdlp: {
            available: fs.existsSync(mediaExtractor.ytDlpPath), path: mediaExtractor.ytDlpPath,
            version: ytdlpState.version, ageDays: ytdlpState.ageDays, updating: mediaExtractor.updating,
            lastResult: ytdlpState.lastResult, autoUpdate: ConfigManager.get('autoUpdateYtdlp') !== false
        },
        tv: {
            ip: tvIp,
            device: tvDevice,
            // TV her 2-3 sn'de bir sinyal yollar; 15 sn'den yeniyse çevrimiçi say
            online: !!(tvDevice && now - tvDevice.lastSeen < 15000),
            lastSeenSec: tvDevice ? Math.round((now - tvDevice.lastSeen) / 1000) : null
        },
        hls: { running: transcodeEngine.isHlsRunning() },
        torrent: { active: !!torrentEngine.getStatus() },
        playback: playbackService.view(),
        recording: recorder.status(),
        slideshow: SlideShow.status(),
        ambient: ambient.status(),
        timeMachine: timeMachine.status(),
        yearGame: yearGame.status(),
        multiView: multiView.status(),
        quake: quakes.alert(),
        favoritesVersion: favorites.version,
        queueVersion: queueService.version,
        sleep: sleepService.state(),
        wake: wake(),
        power: appContext.has('pcPower') ? appContext.get('pcPower').status() : null
    });
});

// ═══════════════════════════════════════════════
// YouTube "Yansıt" düğmesi: telefondaki YouTube uygulamasında SunGate bir TV gibi listelenir
// (DIAL + YouTube Lounge; src/YouTubeCast.js). Video seçilince /api/cast ile TV'ye gider.
//   GET  /api/ytcast              → durum (açık mı, bağlı telefonlar, oynayan video)
//   POST /api/ytcast {enabled}    → aç / kapat (Ayarlar'a kaydedilir)
//   POST /api/ytcast/pair {on}    → "TV koduyla bağla" kodu (keşif çalışmazsa)
// ═══════════════════════════════════════════════
const YouTubeCast = require('./src/YouTubeCast');
const ytCast = new YouTubeCast({
    port: PORT,
    dialPort: Number(process.env.SUNGATE_DIAL_PORT) || 8009,
    name: 'SunGate',
    getPlayback: () => playbackService.current,
    positionOf: (pb) => playbackService.position(pb),
    handlers: {
        '/api/cast': (body) => castService.cast(body),
        '/api/seek': (body) => seekService.seek(body),
        '/api/remote': (body) => remoteService.press(body.command, { tvIp: body.tvIp })
    }
});
async function applyYtCast() {
    const want = ConfigManager.get('youtubeCast') !== false && !process.env.SUNGATE_NO_YTCAST;
    ytCast.status.enabled = want;
    if (want && !ytCast.status.running) await ytCast.start();
    else if (!want && ytCast.status.running) await ytCast.stop();
}
app.get('/api/ytcast', (req, res) => res.json({ success: true, ytcast: ytCast.view() }));
app.post('/api/ytcast', async (req, res) => {
    try {
        ConfigManager.update({ youtubeCast: req.body && req.body.enabled === true });
        await applyYtCast();
        res.json({ success: true, ytcast: ytCast.view() });
    } catch (err) { handleError(res, err, contextOf(req)); }
});
app.post('/api/ytcast/pair', (req, res) => {
    if (!ytCast.status.running) {
        return sendError(res, 409, ytCast.status.available === false ? 'YouTube yansıtma bileşeni kurulu değil.' : 'YouTube yansıtma kapalı.', {
            code: 'YTCAST_OFF',
            hint: ytCast.status.available === false ? 'SunGate klasöründeki Islemler.bat ile "YouTube Yansıt bileşenini kur"u çalıştırıp SunGate\'i yeniden başlatın.' : 'Ayarlar\'dan "YouTube yansıtma"yı açın.'
        });
    }
    if (req.body && req.body.on === false) ytCast.stopPairing(); else ytCast.startPairing();
    res.json({ success: true, ytcast: ytCast.view() });
});

// ═══════════════════════════════════════════════
// Bilgisayar boştayken uyusun (src/PcPower.js); telefon uygulaması ağdan uyandırır (Wake-on-LAN)
//   GET  /api/power         durum: kaç dk sonra uyuyacak, neden uyumuyor, uyandırma adresleri (MAC)
//   POST /api/power/sleep   şimdi uyu
// ═══════════════════════════════════════════════
const pcPower = appContext.register('pcPower', new PcPower({
    minutes: () => Number(ConfigManager.get('pcSleepMin')) || 0,
    busy: () => {
        const out = [];
        const pb = playbackService.current;
        if (pb && !pb.ambient) out.push('yayın açık');
        if (recorder.current) out.push('kayıt sürüyor');
        try { if (appContext.get('liveFollow').status().active) out.push('canlı yayın takibi'); } catch (e) { /* yok */ }
        if (!pb && torrentEngine.getStatus()) out.push('torrent');
        return out;
    },
    nextSchedules: () => scheduler.list().filter(s => s.enabled).map(s => s.next).filter(Boolean),
    // Boşta ekran açıksa kapatılır: bilgisayar uyuyunca TV'de donmuş görüntü kalmasın
    beforeSleep: async () => {
        const pb = playbackService.current;
        if (ambient.active || ambient.starting) {
            const ip = pb && pb.ambient ? pb.tvIp : null;
            ambient.stop('pc-sleep');
            if (ip) { try { await tvService.sendKey(ip, 'stop'); } catch (e) { /* TV kapalı olabilir */ } }
        }
        try { saveResume(); } catch (e) { }
        try { resumeStore.saveNow(); } catch (e) { }
        try { watchStats.saveNow(); } catch (e) { }
    },
    logger: Logger
}));
pcPower.start();
app.get('/api/power', (req, res) => res.json({ success: true, power: pcPower.status() }));
app.post('/api/power/sleep', (req, res) => {
    const st = pcPower.status();
    if (!st.supported) return sendError(res, 400, 'Bu bilgisayarda uyku desteklenmiyor.', { code: 'NOT_SUPPORTED' });
    if (st.busy.length && !(req.body && req.body.force)) {
        return sendError(res, 409, `Şu an uyutulmadı: ${st.busy.join(', ')}.`, { code: 'BUSY', hint: 'Yine de uyutmak için "Yine de uyut"a basın.', busy: st.busy });
    }
    res.json({ success: true });
    // Cevap telefona ulaşsın diye biraz beklenir
    setTimeout(() => pcPower.sleepNow('telefondan istendi').catch(() => { }), 1500);
});

// Bilinmeyen API adresleri: HTML yerine anlaşılır JSON hata
app.all('/api/*', (req, res) => {
    sendError(res, 404, `Böyle bir API yok: ${req.method} ${req.path}`, {
        code: 'API_NOT_FOUND',
        hint: 'Arayüz ile sunucu sürümleri uyuşmuyor olabilir. Sayfayı yenileyin (Ctrl+F5).'
    });
});

// SPA fallback
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Express hata yakalayıcı (bozuk JSON gövdesi vb.) ───
app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return sendError(res, 413, 'İstek çok büyük.', { code: 'TOO_LARGE' });
    if (err && err.type === 'entity.parse.failed') {
        return sendError(res, 400, 'İstek gövdesi okunamadı (geçersiz JSON).', { code: 'BAD_JSON', detail: err.message });
    }
    handleError(res, err, contextOf(req));
});

// ─── Sunucuyu Başlat ───
const server = app.listen(PORT, () => {
    // Şifreleme motorunu doğrula
    const cryptoOk = Crypto.selfTest();
    // FFmpeg özelliklerini arka planda öğren (ilk yayında takılmasın)
    TranscodeEngine.warmUp().catch(() => { });

    Logger.success('SERVER', `
  ╔═══════════════════════════════════════════════╗
  ║                                               ║
  ║   🚀  SunGate Cast Sunucusu Çalışıyor!       ║
  ║                                               ║
  ║   🌐  http://localhost:${PORT}                  ║
  ║   📺  Hedef: UCast alıcısı (TV kutusu)        ║
  ║   🔌  Mod: TELEFON BAĞLANTISIZ (Dinamik XOR)  ║
  ║   🎮  Kumanda: ${tvService.commands().length} IR komutu hazır              ║
  ║   🔐  Crypto: ${cryptoOk ? '✅ Sağlıklı' : '❌ HATALI!'}                        ║
  ║                                               ║
  ╚═══════════════════════════════════════════════╝
  📱  Telefondan açmak için: http://${tvService.localIpFor(ConfigManager.get('defaultTvIp') || null)}:${PORT}
  `);
    diagnostics.start();
    // Aniden kapanmış bir önceki sunucudan kalan boşta ekran yayını; sonra deprem izleme
    ambient.killOrphans().catch(() => { });
    quakes.start();
    applyYtCast().catch(e => Logger.warn('YTCAST', `YouTube yansıtma başlatılamadı: ${e.message}`));
});

// Port doluysa (ör. Baslat.bat iki kez açıldıysa) anlaşılır mesaj ver
server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        Logger.error('SERVER', `Port ${PORT} zaten kullanımda. SunGate büyük ihtimalle başka bir pencerede zaten çalışıyor; o pencereyi kullanın veya kapatıp yeniden deneyin.`);
    } else if (err.code === 'EACCES') {
        Logger.error('SERVER', `Port ${PORT} için izin yok. Ayarlardan 1024 üzeri bir port seçin.`);
    } else {
        Logger.error('SERVER', `Sunucu başlatılamadı: ${err.message}`);
    }
    // 3 = bekçiye "yeniden başlatma" (aynı hata tekrar olur; ör. başka bir SunGate zaten açık)
    process.exit(3);
});

// ─── Graceful Shutdown (Temiz Kapanış) ───
// CTRL+C, pencere kapatma (SIGHUP) ve sistem kapanışı (SIGTERM): önce kayıtlar yazılır, sonra çıkılır.
// (FFmpeg'leri TranscodeEngine kendi dinleyicisinde kapatır; çıkışı burası yapar.)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
        Logger.warn('SERVER', `🛑 Kapatılma sinyali alındı (${sig === 'SIGINT' ? 'CTRL+C' : sig}). Açık bağlantılar koparılıyor...`);
        try { saveResume(); } catch (e) { }
        try { resumeStore.saveNow(); } catch (e) { }
        try { watchStats.saveNow(); } catch (e) { }
        // server.close() açık kalan video bağlantılarının bitmesini bekler (film boyunca sürebilir): doğrudan çık
        process.exit(0);
    });
}

// ─── Yakalanamayan Hata Güvenlik Ağı ───
process.on('uncaughtException', (err) => {
    Logger.error('SERVER', `⚠️ Yakalanamayan hata: ${err.message}`, err);
});

process.on('unhandledRejection', (reason) => {
    Logger.error('SERVER', `⚠️ İşlenmemiş Promise hatası: ${reason}`, reason instanceof Error ? reason : null);
});
// Node'un kendi uyarıları (sızan dinleyici, kullanımdan kalkan özellik…)
process.on('warning', (w) => Logger.trace('warn', 'NODE', w.stack || `${w.name}: ${w.message}`));

