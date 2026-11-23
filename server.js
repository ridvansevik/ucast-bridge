/**
 * SunGate Cast — Express Backend
 * 
 * Sungate VIP Star Plus HD cihazına video push eden web uygulamasının sunucusu.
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

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const NetworkUtils = require('./src/NetworkUtils');
const MediaExtractor = require('./src/MediaExtractor');
const TranscodeEngine = require('./src/TranscodeEngine');
const VideoSniffer = require('./src/VideoSniffer');
const ProxyManager = require('./src/ProxyManager');
const Logger = require('./src/Logger');
const FileBrowser = require('./src/FileBrowser');

const Crypto = require('./src/Crypto');
const TorrentEngine = require('./src/TorrentEngine');
const M3uParser = require('./src/M3uParser');
const ConfigManager = require('./src/ConfigManager');
const { explainError, sendError, handleError } = require('./src/ApiError');
const { Readable } = require('stream');
const { parseRangeHeader } = require('./src/RangeParser');

// ─── Sınıf Örnekleri ───
const mediaExtractor = new MediaExtractor();
const transcodeEngine = new TranscodeEngine();
const videoSniffer = new VideoSniffer({ timeout: 20000 });
const proxyManager = new ProxyManager(transcodeEngine);
const HlsTools = require('./src/HlsTools');
const { VodSession } = require('./src/VodHls');
const hlsBridge = new HlsTools.Bridge();
const torrentEngine = new TorrentEngine();

// ─── Uygulama Durumu (State) ───
const AppState = {
    /** @type {{ videoUrl: string, title: string, tvIp: string, startedAt: number, isPlaying: boolean } | null} */
    currentPlayback: null,
    /** Son gönderilen (canlı olmayan) videonun istek parametreleri: "şu dakikaya git" için yeniden gönderilir */
    lastCast: null,
};

/** Şu an TV'ye parça parça (VOD) giden film oturumu @type {import('./src/VodHls').VodSession|null} */
let vodSession = null;

/** Oynatmanın yaklaşık konumu (sn): başlangıç dakikası + geçen süre − duraklatılan süre */
function playbackPosition(pb) {
    if (!pb) return 0;
    const until = pb.isPlaying ? Date.now() : (pb.pausedAt || Date.now());
    const est = Math.max(0, (pb.startOffset || 0) + (until - pb.startedAt - (pb.pausedMs || 0)) / 1000);
    // Film VOD olarak gidiyorsa TV'nin istediği parçalar gerçek konumu sınırlar: TV kendi
    // kumandasıyla duraklatılsa bile tahmin ileri kaçmaz (kaldığın yer doğru kalır, duraklatılmış
    // filmde "sonraki bölüm" yanlışlıkla açılmaz).
    if (pb.vodId && vodSession && vodSession.id === pb.vodId) {
        return Math.min(est, vodSession.requestedEnd());
    }
    return est;
}

/** Aynı dosya mı? (C:/a/b.mkv ile C:\a\B.mkv Windows'ta aynıdır) */
function samePath(x, y) {
    const n = (p) => path.resolve(p);
    return process.platform === 'win32' ? n(x).toLowerCase() === n(y).toLowerCase() : n(x) === n(y);
}

/** Saniye → "1:05:30" / "0:40" (saat yoksa dakika:saniye) */
function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s2 = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}

/** Arayüze giden oynatma durumu (konum her seferinde yeniden hesaplanır) */
function playbackView() {
    const pb = AppState.currentPlayback;
    if (!pb) return null;
    const an = AutoNext.pending && AutoNext.pending.startedAt === pb.startedAt ? AutoNext.pending : null;
    return {
        ...pb, positionSec: Math.round(playbackPosition(pb)),
        autoNext: an ? { inSec: Math.max(0, Math.ceil((an.dueAt - Date.now()) / 1000)), name: an.next.name } : null
    };
}

// ═══════════════════════════════════════════════
// Otomatik sonraki bölüm (Ayarlar'dan açılır): bilgisayardaki bir video bitince klasördeki
// sıradaki video aynı ayarlarla (altyazı boyutu, konuşma netleştirme…) açılır.
// Konum tahminidir (TV'nin kendi kumandasıyla yapılan duraklatmayı bilemeyiz); bu yüzden
// bitişten sonra 20 sn geri sayılır ve arayüzde "İptal" düğmesi gösterilir.
// ═══════════════════════════════════════════════
const AutoNext = {
    COUNTDOWN_MS: 20000,
    pending: null,      // { startedAt, key, next, dueAt }
    handled: null,      // bu oynatma için karar verildi (sonraki yok / iptal / başlatıldı)
    async tick() {
        const pb = AppState.currentPlayback;
        if (!pb || !ConfigManager.get('autoNextEpisode')) { this.pending = null; return; }
        if (SleepTimer.untilEnd) { this.pending = null; return; } // "bu bölüm bitince kapat" seçili
        if (this.handled === pb.startedAt) return;
        const key = pb.resumeKey;
        if (!pb.isPlaying || !pb.seekable || !pb.duration || !key || /^[a-z][a-z0-9+.-]*:\/\//i.test(key)) return;
        if (this.pending && this.pending.startedAt === pb.startedAt) {
            if (Date.now() >= this.pending.dueAt) await this.fire(pb);
            return;
        }
        const pos = playbackPosition(pb);
        // Bitime 2 dk kala sonraki bölümün bilgileri arka planda okunsun: açılışı hızlı olsun
        if (pos > Math.min(pb.duration, pb.credits || Infinity) - 120 && this.warmed !== pb.startedAt) {
            this.warmed = pb.startedAt;
            FileBrowser.listDirectory(path.dirname(key)).then((all) => {
                const list = all.filter(f => f.type === 'video');
                const next = list[list.findIndex(f => samePath(f.path, key)) + 1];
                if (!next || list.findIndex(f => samePath(f.path, key)) === -1) return;
                Logger.debug('AUTONEXT', `Sonraki bölüm önceden hazırlanıyor: ${next.name}`);
                return MediaInfo.probe(next.path).then(() => MediaInfo.keyframes(next.path))
                    .then(() => Intro.ensure(next.path, introDeps)); // açılınca intro hemen atlanabilsin
            }).catch(() => {});
        }
        // Kapanış jeneriği biliniyorsa jenerik başlayınca (yayın platformlarındaki gibi), yoksa bitince
        const endAt = pb.credits && pb.credits > pb.duration * 0.6 ? pb.credits : pb.duration + 5;
        if (pos < endAt) return; // henüz bitmedi
        this.handled = pb.startedAt;
        try {
            const list = (await FileBrowser.listDirectory(path.dirname(key))).filter(f => f.type === 'video');
            const i = list.findIndex(f => samePath(f.path, key));
            const next = i !== -1 ? list[i + 1] : null;
            if (!next) { Logger.info('AUTONEXT', 'Video bitti; klasörde sonraki bölüm yok.'); return; }
            this.pending = { startedAt: pb.startedAt, key, next, dueAt: Date.now() + this.COUNTDOWN_MS };
            this.handled = null; // geri sayım sürüyor
            Logger.info('AUTONEXT', `⏭️ ${this.COUNTDOWN_MS / 1000} sn sonra sonraki bölüm açılacak: ${next.name}`);
        } catch (e) { Logger.warn('AUTONEXT', `Klasör okunamadı: ${e.message}`); }
    },
    cancel() {
        if (!this.pending) return false;
        this.handled = this.pending.startedAt;
        this.pending = null;
        Logger.info('AUTONEXT', 'Sonraki bölüm iptal edildi.');
        return true;
    },
    async fire(pb) {
        const { next } = this.pending;
        this.handled = pb.startedAt;
        this.pending = null;
        const last = AppState.lastCast || {};
        const body = {
            ...last, videoUrl: next.path, title: next.name.replace(/\.[^.]+$/, ''), startTime: 0, resume: true,
            duration: undefined, subtitleUrl: undefined
        };
        // Önceki bölümde yanındaki dosyadan altyazı kullanıldıysa: yeni bölümün kendi altyazısı
        if (last.subtitleUrl && !/^https?:/i.test(last.subtitleUrl)) {
            const best = (await MediaInfo.nearbySubtitles(next.path)).find(x => x.match);
            if (best) body.subtitleUrl = best.path;
            // Yanında yoksa: önceki bölümün dilinde internetten (en fazla 20 sn beklenir)
            else if (subs.configured() && ConfigManager.get('subtitleAutoFind') !== false) {
                const lang = langOfFile(last.subtitleUrl);
                try {
                    const got = await Promise.race([
                        subs.autoFind(next.path, lang ? [lang] : langOrder(ConfigManager.get('subtitleLang'))),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('20 sn içinde bulunamadı')), 20000))
                    ]);
                    if (got) body.subtitleUrl = got.path;
                } catch (e) { Logger.warn('AUTONEXT', `Sonraki bölüm için altyazı bulunamadı: ${e.message}`); }
            }
        }
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/api/cast`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000)
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.success) throw new Error(data.error || `HTTP ${r.status}`);
            Logger.success('AUTONEXT', `⏭️ Sonraki bölüm açıldı: ${next.name}`);
        } catch (e) {
            Logger.error('AUTONEXT', `Sonraki bölüm açılamadı: ${e.message}`);
        }
    }
};
setInterval(() => { AutoNext.tick().catch(e => Logger.warn('AUTONEXT', e.message)); }, 5000).unref();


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
    if (q === '1080p') return { targetHeight: 1080, maxrate: '4000k', bufsize: '8000k' };
    if (q === '480p') return { targetHeight: 480, maxrate: '1000k', bufsize: '2000k' };
    return { targetHeight: 720, maxrate: '2000k', bufsize: '4000k' };
}

// ─── Express Kurulumu ───
const app = express();
const PORT = process.env.PORT || ConfigManager.get('serverPort');

// ─── Bekleme Videosu Oluşturucu ───
function ensureLoadingVideo() {
    const loadingPath = path.join(__dirname, 'public', 'loading.mp4');
    if (fs.existsSync(loadingPath)) return;

    Logger.info('SERVER', '⏳ Bekleme ekranı videosu (loading.mp4) oluşturuluyor...');
    const { spawn } = require('child_process');
    const ffmpegArgs = [
        '-f', 'lavfi',
        '-i', 'color=c=black:s=1280x720:d=30',
        '-vf', "drawtext=text='Ridvan Sevik Calisiyor':fontcolor=white:fontsize=40:x=(w-text_w)/2:y=(h-text_h)/2",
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
setTimeout(() => { try { require('./src/VodHls').VodSession.cleanupDirs(path.join(__dirname, 'hls_output')); } catch (e) { } }, 3000).unref();
// readrate desteği ilk film gönderiminde beklenmesin diye şimdiden öğrenilir
setTimeout(() => { try { TranscodeEngine.supportsReadRate(); } catch (e) { } }, 5000).unref();

// ═══════════════════════════════════════════════
// Güvenlik: Sadece ev ağından erişim + başka sitelerden gelen istekleri engelle
// ═══════════════════════════════════════════════

const { isLanAddress, isTrustedHost, signPath, verifyPath, hashPin, checkPin, sessionToken, LoginLimiter, isLoopback } = require('./src/Security');

/** TV'ye verilecek yerel dosya adresi (imzalı: ağdaki başka cihaz başka dosya isteyemez) */
function localFileUrl(host, filePath) {
    return `http://${host}:${PORT}/api/stream-local?path=${encodeURIComponent(filePath)}&t=${signPath(filePath)}`;
}

// ── Panel şifresi (isteğe bağlı; guvenlik.json'da, scrypt ile) ──
const AUTH_FILE = path.join(__dirname, 'guvenlik.json');
const Auth = {
    pinHash: null,
    limiter: new LoginLimiter(),
    load() {
        try { this.pinHash = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')).pinHash || null; } catch (e) { this.pinHash = null; }
    },
    save() {
        const tmp = AUTH_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ pinHash: this.pinHash }), 'utf8');
        fs.renameSync(tmp, AUTH_FILE);
    },
    get enabled() { return !!this.pinHash; },
    token() { return sessionToken(this.pinHash); },
    cookie(req) {
        const m = /(?:^|;\s*)sg_auth=([^;]+)/.exec(req.headers.cookie || '');
        return m ? decodeURIComponent(m[1]) : '';
    },
    /** Bu istek şifre engelinden geçer mi? */
    ok(req) {
        if (!this.enabled || isLoopback(req.socket.remoteAddress)) return true;
        const tok = this.token();
        const c = this.cookie(req);
        if (c && c.length === tok.length && crypto.timingSafeEqual(Buffer.from(c), Buffer.from(tok))) return true;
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
// TV'nin (şifre giremeyen cihaz) okuduğu adresler ve giriş sayfası: şifre sorulmaz.
// Bunlar ya imzalı/rastgele adreslerdir (stream-local, down, media, kayıt) ya da sadece o an
// TV'ye gönderilen yayını verir (proxy, hls).
const AUTH_FREE = [/^\/proxy\//, /^\/hls\//, /^\/vod\//, /^\/down\//, /^\/media\//, /^\/api\/stream-local$/, /^\/api\/dvb\/stream\//,
    /^\/api\/torrent\/stream\//, /^\/api\/dvb\/playlist\.m3u$/, /^\/dvb\//, /^\/api\/health$/, /^\/api\/login$/, /^\/giris$/,
    /^\/(app\.js|style\.css|giris\.js|favicon\.ico|loading\.mp4|manifest\.webmanifest|icon[\w-]*\.(png|svg)|SunGate-Mobil\.apk)$/];
const SubtitlePrep = require('./src/SubtitlePrep');
const MediaInfo = require('./src/MediaInfo');
const { IntroStore } = require('./src/IntroDetect');
const SceneSearch = require('./src/SceneSearch');
// Dizi bölümlerinin intro / kapanış jeneriği (komşu bölümlerin sesi karşılaştırılarak bulunur)
const Intro = new IntroStore();
const introDeps = { duration: async (f) => (await MediaInfo.probe(f)).duration };

/** Oynatılan yerel dosyanın intro/jenerik bilgisini oynatmaya ekler (yoksa arka planda bulunur) */
function attachIntro(pb) {
    const key = pb && pb.resumeKey;
    if (!key || /^[a-z][a-z0-9+.-]*:\/\//i.test(key) || !fs.existsSync(key)) return;
    const apply = (r) => {
        if (!r || AppState.currentPlayback !== pb) return;
        pb.intro = r.intro || null;
        pb.credits = r.credits || null;
        // Film introdan sonra başlatıldıysa (kaldığın yer, dakikaya git) intro atlanmaz
        if (r.intro && (pb.startOffset || 0) > Math.max(0, r.intro.start - 1)) pb.introDone = true;
    };
    const have = Intro.lookup(key);
    if (have && have.done) return apply(have);
    Intro.ensure(key, introDeps).then(apply).catch(e => Logger.warn('INTRO', `${path.basename(key)}: ${e.message}`));
}

// Intro'yu atla: oynatma introya girince sona sarılır (VOD'da birkaç saniye; ayarlardan kapatılabilir)
const IntroSkip = {
    busy: false,
    async tick() {
        const pb = AppState.currentPlayback;
        if (this.busy || !pb || !pb.intro || pb.introDone || !pb.isPlaying || !ConfigManager.get('autoSkipIntro')) return;
        const pos = playbackPosition(pb);
        if (pos < pb.intro.start || pos > pb.intro.end - 4) return;
        pb.introDone = true;
        await this.skip(pb, 'otomatik');
    },
    async skip(pb, why) {
        this.busy = true;
        try {
            Logger.info('INTRO', `⏭️ Intro atlanıyor (${why}): ${pb.title}`);
            const r = await fetch(`http://127.0.0.1:${PORT}/api/seek`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seconds: Math.ceil(pb.intro.end) }), signal: AbortSignal.timeout(190000)
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.success) throw new Error(data.error || `HTTP ${r.status}`);
            if (AppState.currentPlayback) AppState.currentPlayback.introDone = true;
            return data;
        } finally { this.busy = false; }
    }
};
setInterval(() => { IntroSkip.tick().catch(e => Logger.warn('INTRO', `Intro atlanamadı: ${e.message}`)); }, 1000).unref();
const ResumeStore = require('./src/ResumeStore');
const resumeStore = new ResumeStore();
const { Tmdb } = require('./src/Tmdb');
const { Recommender, MOODS } = require('./src/Recommender');
const tmdb = new Tmdb({ key: () => ConfigManager.get('tmdbKey') });
const recommender = new Recommender({ tmdb, resumeStore, folders: () => ConfigManager.get('libraryFolders') });
const { OpenSubtitles, OsError, langOrder, langOfFile } = require('./src/OpenSubtitles');
const subs = new OpenSubtitles({ key: () => ConfigManager.get('osKey'), user: () => ConfigManager.get('osUser'), pass: () => ConfigManager.get('osPass') });

/** Oynatılan filmin konumunu "kaldığın yer" olarak kaydeder (canlı yayınlarda değil) */
function saveResume(pb = AppState.currentPlayback) {
    if (!pb || !pb.seekable || !pb.resumeKey) return;
    // Başlıksız gönderilen dosyada listede "SunGate Video" yerine dosya adı görünsün
    const title = pb.title && pb.title !== 'SunGate Video' ? pb.title : path.basename(String(pb.resumeKey)).replace(/\.[^.]+$/, '');
    const pos = playbackPosition(pb);
    const r = resumeStore.update(pb.resumeKey, pos, { duration: pb.duration, title });
    if (r === 'finished') Logger.info('RESUME', `🏁 "${pb.title}" bitmiş sayıldı; kaldığın yer silindi.`);
    // Öneriler için izleme günlüğü (10 dk+ izlenen veya biten)
    recommender.noteProgress({ key: pb.resumeKey, title, pos, duration: pb.duration, finished: r === 'finished' });
}
// Çökme / elektrik kesintisinde en fazla 30 sn kaybolsun
setInterval(() => { if (AppState.currentPlayback && AppState.currentPlayback.isPlaying) saveResume(); }, 30000).unref();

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
        if (req.path.startsWith('/api/')) {
            return sendError(res, 401, 'Panel şifresi gerekiyor.', { code: 'AUTH_REQUIRED', hint: 'Giriş sayfasından şifreyi girin.' });
        }
        if (req.method === 'GET' && (req.path === '/' || /\.html?$/.test(req.path))) return res.redirect(302, '/giris');
        return res.status(401).send('Şifre gerekiyor');
    }
    next();
});

/**
 * Komutun gideceği TV adresi: istekte verilen → son kullanılan/keşfedilen → ayarlardaki.
 * (Eskiden her uç nokta bunu ayrı ayrı yapıyordu; bazıları ayarlardaki adresi unutuyordu.)
 */
function resolveTvIp(requested) {
    const ip = typeof requested === 'string' ? requested.trim() : '';
    return ip || global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '';
}

// Yer imi (bookmarklet) başka sitelerin içinden /api/cast çağırır → sadece orada CORS açık.
// Diğer API'ler (dosya gezgini, yerel dosya akışı, ayarlar, iç proxy) başka sitelerden çağrılamaz;
// aksi halde ziyaret ettiğin herhangi bir web sitesi diskindeki dosyaları okuyabilirdi.
const CROSS_ORIGIN_ALLOWED = new Set(['/api/cast']);
// Tampermonkey eklentisi istekleri GM_xmlhttpRequest ile gönderir (CORS dışında) ve bu başlığı ekler.
// Normal bir web sitesi bu özel başlığı başka bir adrese gönderemez: tarayıcı önce izin (preflight)
// ister, sunucu reddeder. Böylece kumanda vb. sadece eklentiye açılır, rastgele sitelere değil.
const USERSCRIPT_ALLOWED = new Set(['/api/cast', '/api/remote', '/api/health', '/api/playback']);
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || CROSS_ORIGIN_ALLOWED.has(req.path)) return next();
    if (req.headers['x-sungate-client'] === 'userscript' && req.method !== 'OPTIONS' && USERSCRIPT_ALLOWED.has(req.path)) return next();
    let originHost = null;
    try { originHost = new URL(origin).host; } catch (e) { }
    if (originHost && originHost === req.headers.host) return next();
    Logger.warn('SECURITY', `⛔ Başka siteden (${origin}) gelen istek engellendi: ${req.method} ${req.path}`);
    return sendError(res, 403, 'Bu istek başka bir web sitesinden geldiği için engellendi.', {
        code: 'CROSS_ORIGIN',
        hint: 'Güvenlik nedeniyle dosya ve ayar işlemleri sadece SunGate arayüzünden yapılabilir.'
    });
});
app.use('/api/cast', cors());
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

app.use(express.static(path.join(__dirname, 'public')));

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
/** { pin: "yeni" } → şifre koy / değiştir; { pin: "" } → kaldır. Değiştirmek için mevcut oturum yeterli. */
app.post('/api/security', (req, res) => {
    const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : null;
    if (pin === null) return sendError(res, 400, 'Şifre belirtilmedi.', { code: 'MISSING_INPUT' });
    if (pin && (pin.length < 6 || pin.length > 64)) return sendError(res, 400, 'Şifre en az 6 karakter olmalı.', { code: 'BAD_INPUT', hint: 'Tahmin edilmesi zor, en az 6 karakterli bir şifre seçin (ör. harf + rakam).' });
    try {
        Auth.pinHash = pin ? hashPin(pin) : null;
        Auth.save();
    } catch (e) { return handleError(res, e, contextOf(req)); }
    Logger.success('SECURITY', pin ? '🔒 Panel şifresi ayarlandı.' : '🔓 Panel şifresi kaldırıldı.');
    // Şifreyi koyan cihaz çıkış yapmış olmasın
    if (pin) res.setHeader('Set-Cookie', `sg_auth=${encodeURIComponent(Auth.token())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 24 * 3600}`);
    res.json({ success: true, security: { pin: Auth.enabled } });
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
        // Ayarlardan TV adresi değiştiyse hemen geçerli olsun (eklentiden gelen IP'siz gönderimler de)
        if (newSettings && typeof newSettings.defaultTvIp === 'string' && updated.defaultTvIp) global.LAST_TV_IP = updated.defaultTvIp;
        res.json({ success: true, settings: publicSettings(updated) });
    } catch (err) {
        // Doğrulama hataları (geçersiz port/IP) kullanıcı hatasıdır → 400
        sendError(res, 400, err.message, { code: 'BAD_SETTINGS', hint: 'Değeri düzeltip tekrar kaydedin.' });
    }
});

// ─── UCast Cihaz Keşif API ───
app.get('/api/devices', (req, res) => {
    const devices = NetworkUtils.getDiscoveredDevices();
    res.json({ success: true, count: devices.length, devices });
});

app.post('/api/discover', async (req, res) => {
    try {
        const devices = await NetworkUtils.discoverTVs(3000);
        res.json({ success: true, count: devices.length, devices });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// ─── Proxy Route Kaydı ───
proxyManager.registerRoute(app);
hlsBridge.registerRoutes(app);

// ═══════════════════════════════════════════════
// API: M3U Ayrıştırma (IPTV & Canlı Yayınlar)
// ═══════════════════════════════════════════════
app.post('/api/parse-m3u', async (req, res) => {
    try {
        const { m3uUrl } = req.body;
        if (!m3uUrl) {
            return sendError(res, 400, 'M3U liste linki girilmedi.', { code: 'MISSING_INPUT', hint: 'http:// veya https:// ile başlayan bir .m3u linki yapıştırın.' });
        }

        const channels = await M3uParser.fetchAndParse(m3uUrl);
        res.json({ success: true, count: channels.length, channels });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// ═══════════════════════════════════════════════
// API: Yerel Dosya Gezgini (Sürücüler ve Dosyalar)
// ═══════════════════════════════════════════════
app.get('/api/drives', async (req, res) => {
    try {
        const drives = await FileBrowser.getDrives();
        res.json({ success: true, drives });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// ═══════════════════════════════════════════════
// API: Kaldığın yerden devam
//   GET    /api/resume?key=<yol|adres>  → { item: { pos, duration, title } | null }
//   GET    /api/resume/list            → son izlenen yarım filmler
//   DELETE /api/resume?key=...          → "baştan izleyeceğim"
// ═══════════════════════════════════════════════
app.get('/api/resume', (req, res) => {
    saveResume(); // şu an oynayan film için en güncel konum
    res.json({ success: true, item: resumeStore.get(String(req.query.key || '')) });
});
app.get('/api/resume/list', (req, res) => {
    saveResume();
    res.json({ success: true, items: resumeStore.list(Math.min(50, Number(req.query.limit) || 20)) });
});
app.delete('/api/resume', (req, res) => {
    resumeStore.remove(String(req.query.key || ''));
    res.json({ success: true });
});

// Klasördeki önceki / sonraki video (dizi bölümleri: "Bölüm 2" → "Bölüm 3", doğal sıralama)
app.get('/api/files/neighbors', async (req, res) => {
    const file = String(req.query.path || '');
    try {
        const list = (await FileBrowser.listDirectory(path.dirname(file))).filter(f => f.type === 'video');
        const i = list.findIndex(f => f.path === file || f.name === path.basename(file));
        res.json({ success: true, prev: i > 0 ? list[i - 1] : null, next: i !== -1 && i < list.length - 1 ? list[i + 1] : null });
    } catch (err) {
        res.json({ success: true, prev: null, next: null }); // klasör okunamadı: düğme gösterilmez
    }
});

// Yerel video hakkında bilgi: süre, ses dilleri, gömülü altyazılar, yanındaki altyazı dosyaları
app.get('/api/media/info', async (req, res) => {
    const file = String(req.query.path || '');
    if (!file || !fs.existsSync(file)) return sendError(res, 404, 'Dosya bulunamadı.', { code: 'FILE_NOT_FOUND', detail: file });
    try {
        const [info, nearby] = await Promise.all([
            MediaInfo.probe(file).catch(e => ({ error: e.message, duration: 0, video: null, audio: [], subtitles: [] })),
            MediaInfo.nearbySubtitles(file)
        ]);
        // Altyazısız, baştan oynatınca nasıl gideceği (arayüzde bilgi olarak gösterilir)
        const plan = info.error ? null : MediaInfo.planLocal(info, {
            ext: path.extname(file), burnSubtitle: false,
            forceFfmpeg: ConfigManager.localMode() !== 'direct', forceTranscode: ConfigManager.localMode() === 'transcode'
        });
        // Gönder'e basılmadan anahtar kareler arka planda okunsun: kopyalanarak gidecek filmde
        // TV'ye anında, sarılabilir tam liste verilebilsin (sonuç önbelleğe alınır)
        if (plan && plan.mode !== 'transcode') MediaInfo.keyframes(file).catch(() => {});
        res.json({ success: true, ...info, nearby, plan });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// Zaman çubuğu önizlemesi: videonun istenen saniyesindeki kare (JPEG)
app.get('/api/media/thumb', async (req, res) => {
    const file = String(req.query.path || '');
    if (!file || !fs.existsSync(file)) return sendError(res, 404, 'Dosya bulunamadı.', { code: 'FILE_NOT_FOUND' });
    try {
        const buf = await MediaInfo.thumbnail(file, req.query.t);
        res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(buf);
    } catch (err) {
        sendError(res, 422, 'Bu dakikanın karesi alınamadı.', { code: 'THUMB_FAILED', detail: err.message });
    }
});

app.get('/api/files', async (req, res) => {
    try {
        const dir = req.query.dir;
        if (!dir) return sendError(res, 400, 'Klasör belirtilmedi.', { code: 'MISSING_INPUT' });

        const files = await FileBrowser.listDirectory(dir);
        res.json({ success: true, files });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});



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
/**
 * İnternetteki HLS yayını (IPTV kanalı, film listesi) görüntüsü yeniden kodlanmadan gidebilir mi?
 * Ana listedeki CODECS / RESOLUTION / FRAME-RATE bilgisine bakılır; bilinmiyorsa dönüştürülür.
 * @param {object|null} hlsInfo - HlsTools.resolve sonucu
 * @param {boolean} blocked - yerel dosya veya altyazı yazılacaksa kopyalama yok
 */
function hlsCopyOk(hlsInfo, blocked) {
    if (blocked || !hlsInfo || !hlsInfo.chosen) return false;
    const c = hlsInfo.chosen;
    const vcodec = (String(c.codecs || '').match(/avc1\.[0-9a-f]{6}/i) || [''])[0];
    const ok = MediaInfo.remoteCopyOk({ vcodec, height: c.height, fps: c.fps });
    if (ok) Logger.info('SERVER', `🎞️ Yayın görüntüsü kopyalanacak (${vcodec}, ${c.height}p${c.fps ? ' ' + c.fps + ' kare' : ''}): yeniden kodlama yok, işlemci boşta.`);
    return ok;
}

function stopVod() {
    if (vodSession) { vodSession.stop(); vodSession = null; }
}

/**
 * Filmi VOD olarak hazırlar, ilk parça hazır olunca TV adresini döndürür.
 * @param {object} data - FFmpeg verisi
 * @param {number} duration - toplam süre (sn)
 * @param {number} startTime - başlangıç dakikası (sn)
 * @param {string|null} localPath - yerel dosya (kopyalamada anahtar kareler için)
 * @param {string} localIp
 */
async function startVod(data, duration, startTime, localPath, localIp) {
    stopVod();
    transcodeEngine.stopHls();
    proxyManager.remove('stream.ts');
    let keyframes = null;
    if (data.videoCopy && localPath) {
        // Dosya seçilirken arka planda başlatılan tarama genelde hazırdır; değilse en fazla 4 sn beklenir
        keyframes = await Promise.race([MediaInfo.keyframes(localPath).catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))]);
        if (!keyframes || keyframes.length < 2) Logger.info('VOD', 'Anahtar kare taraması yetişmedi; parçalar yaklaşık sürelerle kesilecek.');
    }
    const baseDir = transcodeEngine.getHlsDir();
    fs.mkdirSync(baseDir, { recursive: true });
    VodSession.cleanupDirs(baseDir);
    const s = new VodSession({
        engine: transcodeEngine, data: { ...data, startTime: 0 }, baseDir, duration, keyframes, startTime,
        // TV kendi kumandasıyla sardı: konum tahmini (kaldığın yer, sonraki bölüm) yeni noktaya taşınsın
        onSeek: (sec) => {
            const pb = AppState.currentPlayback;
            if (!pb || pb.vodId !== s.id) return;
            const until = pb.isPlaying ? Date.now() : (pb.pausedAt || Date.now());
            pb.startOffset = sec - (until - pb.startedAt - (pb.pausedMs || 0)) / 1000;
            Logger.info('VOD', `📍 Konum güncellendi: ${fmtClock(sec)}`);
        }
    });
    vodSession = s;
    const first = await s.segment(s.first);
    if (!first || vodSession !== s) {
        if (vodSession === s) stopVod();
        throw new Error('Filmin ilk parçası hazırlanamadı.');
    }
    Logger.success('VOD', '✅ Film hazır, TV\'ye gönderiliyor.');
    return { url: `http://${localIp}:${PORT}/vod/${s.id}/index.m3u8`, session: s };
}

app.get('/vod/:id/index.m3u8', (req, res) => {
    const s = vodSession;
    if (!s || s.id !== req.params.id) return res.status(404).send('Yayın bitti');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(s.playlist());
});

app.get('/vod/:id/:seg', async (req, res) => {
    const name = String(req.params.seg);
    // "Dakikaya git": aynı filmin başka parçadan başlayan listesi (adı farklı → TV yeniden açar)
    const from = /^from(\d+)\.m3u8$/.exec(name);
    if (from) {
        const s = vodSession;
        if (!s || s.id !== req.params.id) return res.status(404).send('Yayın bitti');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Access-Control-Allow-Origin', '*');
        return res.send(s.playlist(Number(from[1])));
    }
    const m = /^(\d+)\.ts$/.exec(name);
    const s = vodSession;
    if (!m || !s || s.id !== req.params.id) return res.status(404).end();
    let gone = false;
    res.on('close', () => { gone = true; });
    const file = await s.segment(Number(m[1]));
    if (gone) return;
    if (!file) return res.status(404).end();
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('transferMode.dlna.org', 'Streaming');
    res.sendFile(file, (err) => {
        if (err && !res.headersSent && err.code !== 'ECONNABORTED') res.status(404).end();
    });
});

// ═══════════════════════════════════════════════
// API: Video Gönder (Cast)
// ═══════════════════════════════════════════════
app.post('/api/cast', async (req, res) => {
    try {
        let { videoUrl, subtitleUrl, subtitleTrack, subSize, subStyle, dialogBoost, audioDelay, audioIndex, subDelay, encoder, startTime, duration, title, tvIp, useFfmpeg, quality, preset = 'superfast', referer, mode, streamType } = req.body;
        // Eklentinin içeriğe bakarak bildirdiği akış türü (adresten anlaşılamayan durumlar için)
        if (!['hls', 'dash', 'file', 'page'].includes(streamType)) streamType = undefined;

        // ConfigManager varsayılanları kullan
        if (useFfmpeg === undefined) useFfmpeg = ConfigManager.get('useFfmpeg');
        if (!quality) quality = ConfigManager.get('defaultQuality');
        if (!encoder) encoder = ConfigManager.get('defaultEncoder');
        if (!mode) mode = ConfigManager.get('defaultMode');
        // Metin olmayan değerler (sayı, dizi…) aşağıdaki .trim()/.includes() çağrılarını çökertmesin
        tvIp = typeof tvIp === 'string' ? tvIp.trim() : '';
        if (videoUrl !== undefined && typeof videoUrl !== 'string') {
            return sendError(res, 400, 'Video linki metin olmalı.', { code: 'BAD_INPUT' });
        }
        if (typeof videoUrl === 'string') videoUrl = videoUrl.trim();
        if (typeof subtitleUrl !== 'string') subtitleUrl = undefined;
        // "Şu dakikaya git" yeniden gönderebilsin diye isteğin özgün hali saklanır (aşağıda değişkenler dönüştürülüyor)
        dialogBoost = dialogBoost === true;
        // Ses kayması (sn, ±10): ses görüntüden önce/sonra geliyorsa
        audioDelay = Number(audioDelay);
        if (!(Number.isFinite(audioDelay) && Math.abs(audioDelay) <= 10)) audioDelay = 0;
        audioDelay = Math.round(audioDelay * 100) / 100;
        if (!['outline', 'box', 'yellow'].includes(subStyle)) subStyle = 'outline';
        const castRequest = { videoUrl, subtitleUrl, subtitleTrack, subSize, subStyle, dialogBoost, audioDelay, audioIndex, subDelay, duration, title, quality, preset, referer, streamType,
            encoder: req.body.encoder, mode: req.body.mode, useFfmpeg: req.body.useFfmpeg };
        // Başlangıç saniyesi (videoyu ortasından başlatma). Geçersiz/aşırı değerler yok sayılır.
        startTime = Number(startTime);
        if (!(startTime > 0 && startTime < 24 * 3600)) startTime = 0;
        // "Kaldığın yerden devam": başlangıç verilmediyse kayıtlı konumdan, 5 sn geriden başla
        let resumedFrom = 0;
        if (!startTime && req.body.resume === true && typeof videoUrl === 'string') {
            const r = resumeStore.get(videoUrl);
            if (r) {
                startTime = resumedFrom = Math.max(0, r.pos - 5);
                Logger.info('RESUME', `⏯️ Kaldığın yerden devam: ${fmtClock(startTime)} — ${r.title || videoUrl}`);
            }
        }
        startTime = Math.floor(startTime);
        let vodStarted = null; // film VOD olarak hazırlandıysa oturumu
        let seekable = false; // canlı olmayan, FFmpeg ile istenen dakikadan başlatılabilen içerik mi?

        // Eklentiden geliyorsa ve IP yoksa son bilinen IP'yi kullan (Veya ConfigManager defaultTvIp)
        if (!tvIp) {
            tvIp = global.LAST_TV_IP || ConfigManager.get('defaultTvIp');
        } else if (tvIp && tvIp !== '255.255.255.255') {
            try {
                // Yeni IP'yi kaydet. Bu bilgisayarın kendi adresi (127.x, deneme) asla TV adresi olarak
                // kaydedilmez: kaydedilirse sonraki tüm gönderimler TV yerine bilgisayara gider.
                if (/^127\./.test(tvIp)) Logger.warn('SERVER', `TV adresi ${tvIp} bu bilgisayarın kendisi; ayarlara kaydedilmedi.`);
                else { ConfigManager.update({ defaultTvIp: tvIp }); global.LAST_TV_IP = tvIp; }
            } catch (e) {
                return sendError(res, 400, `Geçersiz TV adresi: ${tvIp}`, { code: 'BAD_TV_IP', hint: 'TV adresi 192.168.1.52 gibi bir IPv4 adresi olmalı.' });
            }
        }

        // Eğer IP hala boşsa veya broadcast ise, ağda TV aramayı dene
        if (!tvIp || tvIp === '255.255.255.255') {
            Logger.info('SERVER', '🔍 Hedef TV IP belirtilmemiş. Ağda UCast TV aranıyor (UDP 8998)...');
            let discovered = await NetworkUtils.discoverTVs(2000);

            if (discovered && discovered.length > 0) {
                const targetDev = discovered[0];
                tvIp = targetDev.ip || targetDev;
                global.LAST_TV_IP = tvIp;
                ConfigManager.update({ defaultTvIp: tvIp });
                Logger.success('SERVER', `🎯 TV bulundu ve kaydedildi: ${tvIp} (${targetDev.name || 'SunGate'})`);
            } else {
                Logger.warn('SERVER', '⚠️ TV bulunamadı! UDP Kör Atış (Sweep) yöntemine dönülüyor...');
            }
        }

        if (!videoUrl) {
            return sendError(res, 400, 'Video linki girilmedi.', { code: 'MISSING_INPUT', hint: 'Bir video linki (http/https) veya yerel dosya seçin.' });
        }

        // Link değilse (C:\\...\\film.mkv gibi) dosya gerçekten var olmalı
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(videoUrl) && !fs.existsSync(videoUrl)) {
            return sendError(res, 404, 'Seçilen dosya bulunamadı.', { code: 'FILE_NOT_FOUND', hint: 'Dosya taşınmış veya silinmiş olabilir. Dosyayı yeniden seçin.', detail: videoUrl });
        }

        // --- Eski temp altyazı dosyalarını temizle (disk şişmesini önle) ---
        try {
            const tempFiles = fs.readdirSync(__dirname).filter(f => f.startsWith('temp_subtitle_') || f.startsWith('temp_sub_range_'));
            for (const tf of tempFiles) {
                try { fs.unlinkSync(path.join(__dirname, tf)); } catch (e) { }
            }
            if (tempFiles.length > 0) Logger.info('SERVER', `🧹 ${tempFiles.length} eski temp altyazı dosyası temizlendi.`);
        } catch (e) { }

        // --- Altyazı: indir / oku / videonun içinden çıkar, sonra FFmpeg'e uygun hale getir ---
        // Kodlama (Windows-1254 Türkçe), VTT STYLE blokları, <v>/<c> etiketleri, uzantısı yanlış
        // dosyalar burada düzeltilir; ayrıntı: src/SubtitlePrep.js
        let localSubtitlePath = null;
        let imageSubIndex;                 // resim tabanlı gömülü altyazı (PGS/DVD): görüntüye bindirilir
        const subtitleWarnings = [];
        let isLocalFile = !/^[a-z][a-z0-9+.-]*:\/\//i.test(videoUrl);
        let localInfo = null, localPlan = null; // yerel dosyanın içeriği ve TV'ye gönderme planı
        const subTrack = subtitleTrack === undefined || subtitleTrack === null || subtitleTrack === '' ? null : Number(subtitleTrack);
        if (subtitleUrl || subTrack !== null) {
            try {
                let buf;
                if (subTrack !== null) {
                    if (!isLocalFile || !Number.isInteger(subTrack) || subTrack < 0) throw new Error('Gömülü altyazı sadece bilgisayardaki dosyalarda seçilebilir.');
                    const info = await MediaInfo.probe(videoUrl);
                    const track = info.subtitles[subTrack];
                    if (!track) throw new Error(`Videoda ${subTrack + 1}. altyazı parçası yok.`);
                    if (track.image) {
                        imageSubIndex = subTrack;
                        Logger.info('SERVER', `💬 Gömülü resim altyazı (${track.codec}${track.langName ? ', ' + track.langName : ''}) görüntüye bindirilecek.`);
                    } else {
                        Logger.info('SERVER', `💬 Gömülü altyazı çıkarılıyor (${track.codec}${track.langName ? ', ' + track.langName : ''})…`);
                        buf = await MediaInfo.extractTextSubtitle(videoUrl, subTrack, track.codec);
                    }
                } else if (/^https?:/i.test(subtitleUrl)) {
                    Logger.info('SERVER', `📥 Harici altyazı indiriliyor (Hotlink Bypass)...`);
                    let origin = '';
                    try { origin = new URL(referer || subtitleUrl).origin; } catch (e) { }
                    // Yanıt vermeyen altyazı sunucusu göndermeyi sonsuza kadar bekletmesin
                    const subRes = await fetch(subtitleUrl, {
                        headers: {
                            'Referer': referer || subtitleUrl, 'Origin': origin, 'Accept': '*/*',
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                        },
                        signal: AbortSignal.timeout(15000)
                    });
                    if (!subRes.ok) throw new Error(`altyazı sunucusu HTTP ${subRes.status} döndürdü`);
                    // Metin olarak değil bayt olarak al: kodlamayı (UTF-8 / Windows-1254) kendimiz çözüyoruz
                    buf = Buffer.from(await subRes.arrayBuffer());
                } else {
                    if (!fs.existsSync(subtitleUrl)) throw new Error('altyazı dosyası bulunamadı: ' + subtitleUrl);
                    if (fs.statSync(subtitleUrl).size > 20 * 1048576) throw new Error('altyazı dosyası çok büyük (20 MB üstü).');
                    buf = fs.readFileSync(subtitleUrl);
                }
                if (buf) {
                    if (buf.length > 30 * 1048576) throw new Error('altyazı çok büyük.');
                    const prep = SubtitlePrep.prepare(buf, __dirname);
                    localSubtitlePath = prep.path;
                    Logger.success('SERVER', `✅ Altyazı hazır: ${prep.cues} satır (${prep.format.toUpperCase()}, ${prep.encoding})`);
                }
            } catch (e) {
                Logger.warn('SERVER', `⚠️ Altyazı eklenemedi, altyazısız devam ediliyor: ${e.message}`);
                subtitleWarnings.push(`Altyazı eklenemedi: ${e.message}`);
            }
        }
        // Altyazı görüntüye yazılacaksa FFmpeg şart (TV'ye doğrudan verilen videoya altyazı eklenemez)
        if ((localSubtitlePath || imageSubIndex !== undefined) && !useFfmpeg) useFfmpeg = true;
        // Altyazı boyutu (TV uzaktan izlendiği için varsayılan biraz büyük)
        if (!['small', 'normal', 'large', 'xlarge'].includes(subSize)) subSize = ConfigManager.get('subtitleSize') || 'large';
        subDelay = Math.max(-600, Math.min(600, Number(subDelay) || 0));

        // Çözünürlüğe göre bitrate ayarları
        let { targetHeight, maxrate, bufsize } = qualityParams(quality);

        Logger.info('SERVER', `🎬 Video bağlantısı alındı: ${videoUrl}`);

        const localIp = NetworkUtils.getLocalIp(tvIp);
        const STATIC_STREAM_ID = 'stream.ts';

        // TV "localhost" adresine ulaşamaz (o adres TV'nin kendisidir).
        // Arayüz localhost'tan açıldığında gelen linkleri (örn. torrent akışı) bilgisayarın ağ IP'sine çevir.
        try {
            const u = new URL(videoUrl);
            if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname)) {
                u.hostname = localIp;
                videoUrl = u.toString();
                Logger.info('SERVER', `🔁 localhost linki TV için yerel IP'ye çevrildi: ${videoUrl}`);
            }
        } catch (e) { /* URL değil (yerel dosya yolu) */ }

        let isMediaSite = mediaExtractor.supports(videoUrl);
        // Akış türü bilinen (hls/dash/file) linkler bota gönderilmez; "page" ise mutlaka taranır
        let shouldSniff = streamType === 'page' || (!isMediaSite
            && !['hls', 'dash', 'file'].includes(streamType)
            && !videoUrl.includes('/api/torrent/stream/')
            && await videoSniffer.needsSniffing(videoUrl));

        // ─── PRE-CAST (Bekleme Ekranı) ───
        // Eğer işlem zaman alacaksa (HLS veya Puppeteer Bot Yakalaması) TV'ye bekleme ekranı at
        // Canlı görünen uzak yayınlar (m3u8, uzantısız IPTV) anında hazır olur → bekleme ekranı gereksiz.
        // (Ayrıca bekleme ekranı ile asıl komut üst üste gelince TV ikincisini yok sayıyordu.)
        const looksLive = /^https?:\/\//i.test(videoUrl) && !/\.(mp4|m4v|mkv|avi|mov|webm|wmv|flv|mpg|mpeg)(\?|$)/i.test(videoUrl);
        let willWait = (mode === 'hls' && (useFfmpeg || startTime > 0) && !looksLive) || shouldSniff;
        let loadingSentAt = 0;
        if (willWait) {
            const loadingPath = path.join(__dirname, 'public', 'loading.mp4');
            if (fs.existsSync(loadingPath)) {
                Logger.info('SERVER', '⏳ TV bekleme ekranına geçiriliyor...');
                const loadingUrl = localFileUrl(localIp, loadingPath);
                try {
                    await NetworkUtils.castToTV(tvIp, loadingUrl, 'SunGate Cast - Yükleniyor...');
                    loadingSentAt = Date.now();
                } catch (e) { }
            }
        }

        // ── Web sayfası: bota göndermeden önce yt-dlp'ye sor ──
        // yt-dlp 1800'den fazla siteyi tanır (haber/video siteleri, Vimeo, Dailymotion, Instagram…);
        // tanırsa birkaç saniyede çözer. Tanımazsa görünmez tarayıcı (bot) devreye girer.
        // Kayıt için: canlı yayının asıl adresi (TV'ye giden yerel adres değil). Sadece canlıysa dolar.
        let recordSource = null, recordReferer = referer;

        let preStreams = null;
        if (shouldSniff && /^https?:\/\//i.test(videoUrl) && fs.existsSync(mediaExtractor.ytDlpPath)) {
            try {
                preStreams = await mediaExtractor.resolve(videoUrl, { referer, timeoutMs: 40000, maxHeight: targetHeight });
                Logger.success('SERVER', '✅ Sayfa yt-dlp ile çözüldü (bot gerekmedi).');
                isMediaSite = true;
                shouldSniff = false;
            } catch (e) {
                const why = String((e && (e.stderr || e.message)) || '').split('\n').find(l => /ERROR/.test(l)) || 'tanınmadı';
                Logger.info('SERVER', `yt-dlp bu sayfayı çözemedi (${why.slice(0, 140)}); görünmez tarayıcı deneniyor…`);
            }
        }

        // 📺 1) Twitch, YouTube, Twitter vb. (MediaExtractor) 📺
        if (isMediaSite) {
            try {
                const streams = preStreams || await mediaExtractor.resolve(videoUrl, { referer, maxHeight: targetHeight });
                // Canlı yayın mı (Twitch, YouTube canlı)? Canlıda "dakikadan başlat" olmaz: FFmpeg o kadar süre bekler.
                let mediaLive = !!streams.isLive;
                if (!mediaLive && !streams.audio && /\.m3u8(\?|$)/i.test(streams.video)) {
                    try { mediaLive = (await HlsTools.resolve(streams.video, { maxHeight: 4320, referer })).isLive; } catch (e) { }
                }
                if (mediaLive) {
                    startTime = 0;
                    // Canlı yayın (X/Twitter, Twitch, YouTube): tek adresli akış kaydedilebilir
                    if (!streams.audio) { recordSource = streams.video; recordReferer = referer; }
                    Logger.info('SERVER', `🔴 Canlı yayın${streams.audioOnly ? ' (sadece ses: TV\'de ses dalgası görünecek)' : ''}: kopmalarda kendiliğinden yeniden bağlanılır.`);
                }
                seekable = !mediaLive;
                if (!title) title = streams.title || 'Desteklenen Medya Yayını';
                if (!(Number(duration) > 0) && streams.duration) duration = streams.duration;
                const mediaData = {
                    type: 'youtube',
                    video: streams.video,
                    audio: streams.audio,
                    isLive: mediaLive,
                    audioOnly: !!streams.audioOnly,
                    referer: /^https?:\/\//i.test(referer || '') ? referer : undefined,
                    subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
                    subDelay: subDelay,
                    encoder: encoder,
                    dialogBoost,
                    audioDelay,
                    startTime: startTime,
                    height: targetHeight,
                    preset, maxrate, bufsize,
                    title
                };
                // Kutunun açabildiği H.264 ise görüntü kopyalanır (altyazı yazılmayacaksa)
                if (!localSubtitlePath && imageSubIndex === undefined && !streams.audioOnly && MediaInfo.remoteCopyOk(streams)) {
                    mediaData.videoCopy = true;
                    Logger.info('SERVER', `🎞️ Görüntü kopyalanacak (${streams.vcodec}, ${streams.height}p): yeniden kodlama yok.`);
                }
                // Film/kayıtlı video: baştan tam liste (TV kumandasıyla sarılabilir)
                if (!mediaLive && Number(duration) > 30) {
                    try {
                        const v = await startVod({ ...mediaData, isLive: false }, Number(duration), startTime, null, localIp);
                        vodStarted = v.session;
                        videoUrl = v.url;
                        startTime = v.session.startSec;
                        Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${videoUrl}`);
                    } catch (e) {
                        Logger.warn('VOD', `Film listesi hazırlanamadı (${e.message}); sürekli akışla gönderiliyor.`);
                    }
                }
                if (!vodStarted) {
                    proxyManager.store(STATIC_STREAM_ID, mediaData);
                    videoUrl = `http://${localIp}:${PORT}/proxy/${STATIC_STREAM_ID}`;
                    Logger.success('SERVER', `✅ Medya Proxy linki oluşturuldu: ${videoUrl}`);
                }
            } catch (e) {
                return handleError(res, e, 'ytdlp', 'EXTRACTOR');
            }

            // ── 2) Web Sitesi (Puppeteer Sniffer) ──
        } else if (shouldSniff) {
            Logger.info('SERVER', '🕵️‍♂️ Web sitesi algılandı! Bot tarayıcı (Puppeteer) sayfaya sızıyor...');
            // Oynatıcı sayfası genelde sadece ana siteden açılınca çalışır → ana sayfayı referer ver
            const pageUrl = videoUrl;
            const sniffedUrl = await videoSniffer.sniff(pageUrl, undefined, referer);

            if (sniffedUrl) {
                if (!title) title = 'SunGate Web Caster';
                // Bulunan video HTTPS/bağlantı korumalı olabilir; TV doğrudan açamaz → her zaman FFmpeg
                let source = sniffedUrl, sniffLive = false, sniffDuration = 0;
                if (/\.m3u8(\?|$)/i.test(sniffedUrl)) {
                    try {
                        const info = await HlsTools.resolve(sniffedUrl, { maxHeight: targetHeight, referer: pageUrl });
                        source = info.variantUrl; sniffLive = info.isLive; sniffDuration = info.duration || 0;
                    } catch (e) { Logger.warn('SERVER', `Bulunan HLS listesi incelenemedi: ${e.message}`); }
                }
                if (sniffLive) { recordSource = sniffedUrl; recordReferer = pageUrl; startTime = 0; }
                seekable = !sniffLive;
                Logger.info('SERVER', '🛠️ Bulunan video FFMPEG ile TV\'ye hazırlanıyor...');
                transcodeEngine.stopHls();
                stopVod();
                const sniffData = {
                    type: 'generic_ffmpeg',
                    video: source,
                    isLive: sniffLive,
                    referer: pageUrl,
                    subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
                    subDelay: subDelay,
                    encoder: encoder,
                    audioIndex: audioIndex,
                    dialogBoost,
                    audioDelay,
                    startTime: startTime,
                    duration: duration,
                    height: targetHeight,
                    preset, maxrate, bufsize,
                    title: title
                };
                const filmLen = Number(duration) > 0 ? Number(duration) : sniffDuration;
                if (!sniffLive && filmLen > 30) {
                    try {
                        const v = await startVod(sniffData, filmLen, startTime, null, localIp);
                        vodStarted = v.session;
                        videoUrl = v.url;
                        startTime = v.session.startSec;
                        if (!(Number(duration) > 0)) duration = filmLen;
                        Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${videoUrl}`);
                    } catch (e) {
                        Logger.warn('VOD', `Film listesi hazırlanamadı (${e.message}); sürekli akışla gönderiliyor.`);
                    }
                }
                if (!vodStarted) {
                    proxyManager.store(STATIC_STREAM_ID, sniffData);
                    videoUrl = `http://${localIp}:${PORT}/proxy/${STATIC_STREAM_ID}`;
                }
            } else {
                Logger.error('SERVER', '❌ Bot sayfadan video çıkaramadı.');
                return sendError(res, 422, 'Sayfada oynatılabilir video bulunamadı.', {
                    code: 'SNIFF_NOT_FOUND',
                    hint: 'Hem yt-dlp hem görünmez tarayıcı denendi. Video kopya korumalı (DRM) olabilir, oynatmak için giriş/tıklama gerektiriyor olabilir ya da site otomatik erişimi engelliyor olabilir. Videoyu tarayıcıda başlatıp eklentinin bulduğu kaynağı (veya Tanılama\'yı) deneyin.'
                });
            }

            // 📺 3) Standart M3U8, MP4 veya Yerel Video (FFMPEG İsteğe Bağlı) 📺
        } else {
            // ── HLS (.m3u8) ise: TV'ye uygun tek kaliteyi seç, canlı mı öğren ──
            const isRemote = /^https?:\/\//i.test(videoUrl);
            let hlsInfo = null;
            // (Ev ağındaki yayınlar zaten düz HTTP ve küçük; onlara dokunma)
            // streamType=hls: eklenti içeriğe bakarak HLS olduğunu anladı (adı .m3u8 ile bitmese de)
            const looksHls = /\.m3u8(\?|$)/i.test(videoUrl.split('#')[0]) || streamType === 'hls';
            if (isRemote && looksHls && !VideoSniffer.isPrivateHost(new URL(videoUrl).hostname)) {
                try {
                    hlsInfo = await HlsTools.resolve(videoUrl, { maxHeight: targetHeight, referer });
                    const q = hlsInfo.chosen ? `${hlsInfo.chosen.height || '?'}p (${hlsInfo.variantCount} seçenekten)` : 'tek kalite';
                    Logger.info('SERVER', `📡 HLS yayını: ${hlsInfo.isLive ? 'CANLI' : 'kayıtlı'}, ${q}, kaynak listede ${hlsInfo.segmentCount} parça`);
                } catch (e) {
                    // Kaynağa hiç ulaşılamıyorsa (adres yok, HTTP hata, zaman aşımı) TV'ye boşuna komut gönderme:
                    // aksi halde arayüz "Gönderildi" der, FFmpeg/TV ise sessizce başarısız olur.
                    const info = explainError(e, 'cast');
                    if (info.code !== 'UNKNOWN') {
                        Logger.error('SERVER', `Yayın kaynağına ulaşılamadı: ${info.message} (${videoUrl})`);
                        return sendError(res, 502, `Yayın kaynağına ulaşılamadı: ${info.message}`, {
                            code: info.code,
                            hint: `${info.hint} Kanalın adresi değişmiş olabilir; güncel bir link deneyin.`,
                            detail: `${videoUrl}\n${info.detail}`
                        });
                    }
                    Logger.warn('SERVER', `HLS listesi incelenemedi (${e.message}); link olduğu gibi kullanılacak.`);
                }
            }
            // Canlı mı? HLS incelemesi söylüyorsa onu kullan; değilse dosya uzantısı olmayan uzak akışları (IPTV .ts) canlı say
            const isLive = hlsInfo ? hlsInfo.isLive
                : streamType === 'file' ? false
                : isRemote && !/\.(mp4|m4v|mkv|avi|mov|webm|wmv|flv|mpg|mpeg)(\?|$)/i.test(videoUrl);
            if (isLive && isRemote) recordSource = videoUrl; // henüz TV adresine çevrilmedi: asıl yayın
            seekable = !isLive;
            if (startTime > 0 && isLive) {
                Logger.info('SERVER', 'Canlı yayında başlangıç dakikası yok sayıldı.');
                startTime = 0;
            } else if (startTime > 0 && !useFfmpeg) {
                // TV'ye doğrudan verilen dosyada başlangıç noktası seçilemez; bunu ancak FFmpeg yapabilir
                useFfmpeg = true;
                Logger.info('SERVER', `⏩ ${Math.floor(startTime / 60)}. dakikadan başlatmak için FFmpeg kullanılacak.`);
            }
            // ── Yerel dosya: içine bakıp TV'ye en ucuz yoldan gönder ──
            // Doğrudan (dosya olduğu gibi) → kopyalama (görüntü aynen, ses çevrilir) → dönüştürme.
            // Eskiden ya hep doğrudan gidiyordu (TV'nin açamadığı HEVC/10 bit/4K dosyada siyah ekran,
            // DTS/E-AC3 seste sessiz film) ya da hep baştan kodlanıyordu (işlemci yükü, kalite kaybı).
            if (!isRemote && fs.existsSync(videoUrl)) {
                isLocalFile = true;
                try { localInfo = await MediaInfo.probe(videoUrl); } catch (e) {
                    // Yarım inmiş / bozuk dosya TV'de sessizce açılmıyordu: kullanıcıya hemen söyle
                    if (/yarım indirilmiş|bozuk/.test(e.message)) {
                        return sendError(res, 422, e.message, { code: 'FILE_BROKEN', hint: 'Bu dosya TV\'de de açılmaz. İndirme tamamlanmamış olabilir; dosyanın boyutunu kontrol edip yeniden indirin.' });
                    }
                    Logger.warn('SERVER', `Dosya incelenemedi (${e.message}); varsayılan yolla gönderiliyor.`);
                }
                if (localInfo && !(Number(duration) > 0)) duration = localInfo.duration;
                localPlan = MediaInfo.planLocal(localInfo, {
                    ext: path.extname(videoUrl),
                    burnSubtitle: !!(localSubtitlePath || imageSubIndex !== undefined),
                    audioIndex: audioIndex === undefined || audioIndex === null || audioIndex === '' ? undefined : Number(audioIndex),
                    startTime,
                    // Ayarlar › Bilgisayardaki dosyalar: doğrudan / parça parça / her zaman dönüştür
                    // (Konuşma netleştirme sesi işlemeyi gerektirir → doğrudan değil, kopyalama)
                    forceFfmpeg: ConfigManager.localMode() !== 'direct' || dialogBoost || !!audioDelay,
                    forceTranscode: ConfigManager.localMode() === 'transcode'
                });
                // Dosyalar için ayrı kalite (yerel ağda bant genişliği derdi yok; kutu 1080p açar)
                if (ConfigManager.get('localQuality')) ({ targetHeight, maxrate, bufsize } = qualityParams(ConfigManager.get('localQuality')));
                useFfmpeg = localPlan.mode !== 'direct';
                Logger.info('SERVER', `🎞️ Yerel dosya: ${{ direct: 'doğrudan akış', remux: 'kopyalama (remux)', transcode: 'dönüştürme' }[localPlan.mode]} — ${localPlan.reason}`);
            }
            if (startTime > 0 && Number(duration) > 0 && startTime >= Number(duration) - 5) {
                return sendError(res, 400, 'Başlangıç dakikası videonun süresinden uzun.', {
                    code: 'BAD_INPUT', hint: `Video ${fmtClock(Number(duration))} uzunluğunda. Daha küçük bir dakika yazın.`
                });
            }
            // DASH (.mpd) yayınları TV doğrudan açamaz → her zaman FFmpeg ile dönüştür
            if ((streamType === 'dash' || /\.mpd(\?|$)/i.test(videoUrl)) && !useFfmpeg) {
                useFfmpeg = true;
                Logger.info('SERVER', 'DASH (.mpd) yayını: TV doğrudan açamadığı için FFmpeg ile dönüştürülecek.');
            }

            if (useFfmpeg) {
                const proxyData = {
                    type: 'generic_ffmpeg',
                    // Ana liste yerine seçilen tek kaliteyi ver: FFmpeg aksi halde TÜM kaliteleri birden indirir
                    video: hlsInfo ? hlsInfo.variantUrl : videoUrl,
                    isLive,
                    subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
                    // Yerel dosya: görüntü kopyalanacak mı, kaynak kare hızı (filmler 24 kare; 30'a zorlanmasın)
                    videoCopy: !!(localPlan && localPlan.mode === 'remux') || hlsCopyOk(hlsInfo, localPlan || localSubtitlePath || imageSubIndex !== undefined),
                    isFile: !!localPlan,
                    sourceFps: (localInfo && localInfo.video && localInfo.video.fps) || 0,
                    dialogBoost,
                    audioDelay,
                    // Seçilen ses parçasının kanal sayısı (5.1'de konuşma orta kanaldan alınır)
                    audioChannels: (() => {
                        const a = localInfo && localInfo.audio;
                        if (!a || !a.length) return 0;
                        const i = audioIndex === undefined || audioIndex === null || audioIndex === '' ? a.findIndex(x => x.default) : Number(audioIndex);
                        return (a[i] || a[0]).channels || 0;
                    })(),
                    subDelay: subDelay,
                    encoder: encoder,
                    audioIndex: audioIndex,
                    startTime: startTime,
                    duration: duration,
                    height: targetHeight,
                    preset, maxrate, bufsize,
                    referer,
                    title: title || 'SunGate Video'
                };

                // ── Film (canlı değil, süresi belli): baştan tam liste, her yere sarılabilir ──
                // Pipe modunda film sarılamıyordu; eski HLS modunda liste büyüdükçe TV başa sarıyordu.
                const vodDuration = Number(duration) > 0 ? Number(duration) : ((hlsInfo && hlsInfo.duration) || 0);
                if (!isLive && vodDuration > 30) {
                    try {
                        const v = await startVod(proxyData, vodDuration, startTime, isLocalFile ? videoUrl : null, localIp);
                        vodStarted = v.session;
                        videoUrl = v.url;
                        startTime = v.session.startSec; // parça başına yuvarlandı: konum tahmini doğru başlasın
                        if (!(Number(duration) > 0)) duration = vodDuration;
                    } catch (e) {
                        Logger.warn('VOD', `Film listesi hazırlanamadı (${e.message}); eski yöntemle gönderiliyor.`);
                    }
                }
                // Canlı yayında HLS çıktısı TV'de başa sarmaya yol açıyor; sürekli akış (pipe) kullan.
                // HLS sadece kayıtlı videolarda (ileri/geri sarma işe yarar) kullanılır.
                if (vodStarted) {
                    Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${videoUrl}`);
                } else if (mode === 'hls' && isLive) {
                    Logger.info('SERVER', 'ℹ️ Canlı yayın: HLS yerine sürekli akış (pipe) kullanılıyor (TV başa sarmasın diye).');
                }
                if (vodStarted) {
                    // yukarıda hazırlandı
                } else if (mode === 'hls' && !isLive) {
                    Logger.info('SERVER', '🛠️ FFMPEG HLS motoruna devrediliyor (Kumanda Destekli)...');
                    // HLS moduna geçerken eski Pipe proxy'yi temizle
                    // (TV eski stream.ts'e istek atarsa boşa FFMPEG başlatılmasın)
                    proxyManager.remove(STATIC_STREAM_ID);
                    try {
                        await transcodeEngine.startHls(proxyData);
                        videoUrl = `http://${localIp}:${PORT}/hls/playlist.m3u8`;
                        Logger.success('SERVER', `✅ HLS Proxy linki oluşturuldu: ${videoUrl}`);
                    } catch (e) {
                        return handleError(res, e, 'cast', 'FFMPEG');
                    }
                } else {
                    Logger.info('SERVER', '🛠️ FFMPEG Pipe motoruna devrediliyor (Düşük Gecikme)...');
                    // Mevcut HLS varsa durdur ki sistem yorulmasın
                    transcodeEngine.stopHls();
                    proxyManager.store(STATIC_STREAM_ID, proxyData);
                    videoUrl = `http://${localIp}:${PORT}/proxy/${STATIC_STREAM_ID}`;
                    Logger.success('SERVER', `✅ FFMPEG Pipe linki oluşturuldu: ${videoUrl}`);
                }
            } else {
                // FFMPEG kullanılmıyorsa ve yerel dosyaysa Direct Stream URL oluştur
                if (fs.existsSync(videoUrl)) {
                    Logger.info('SERVER', '⚡ Doğrudan akış (Direct Stream) kullanılıyor...');
                    videoUrl = localFileUrl(localIp, videoUrl);
                    Logger.success('SERVER', `✅ Doğrudan Akış linki oluşturuldu: ${videoUrl}`);
                } else if (hlsInfo) {
                    // FFmpeg'siz HLS: TV'ye küçük, düz HTTP bir liste ver (köprü)
                    const id = hlsBridge.create({ variantUrl: hlsInfo.variantUrl, referer, isLive: hlsInfo.isLive, title: title || 'Yayın' });
                    // Canlı → kesintisiz TS akışı (TV'nin canlı liste takibi bozuk, başa sarıyor)
                    // Kayıtlı → küçük HTTP liste (sarılabilsin)
                    const useRelay = hlsInfo.isLive && hlsInfo.canRelay;
                    videoUrl = `http://${localIp}:${PORT}/live/${id}/${useRelay ? 'stream.ts' : 'index.m3u8'}`;
                    Logger.success('SERVER', `✅ ${useRelay ? 'Sürekli canlı akış' : 'HLS köprüsü'} hazır (FFmpeg'siz): ${videoUrl}`);
                } else {
                    Logger.info('SERVER', '⚡ Harici URL, doğrudan gönderiliyor...');
                }
            }
        }

        Logger.info('SERVER', `📺 Hedef TV IP: ${tvIp || 'Otomatik Yayın (Broadcast)'}`);

        let downUrl = null;
        if (videoUrl.length > 700) {
            const crypto = require('crypto');
            const token = crypto.createHash('md5').update(videoUrl).digest('hex');
            downCache.set(token, JSON.stringify({ url: videoUrl }));
            // Önbellek sınırsız büyümesin: en fazla 50 kayıt tut
            while (downCache.size > 50) downCache.delete(downCache.keys().next().value);
            downUrl = `http://${localIp}:${PORT}/down/${token}`;
            Logger.info('SERVER', `🔗 Video URL'si 700 karakteri aşıyor (${videoUrl.length} bayt). UCast /down/ yönlendirmesi devrede: ${downUrl}`);
        }

        // Bekleme ekranı az önce gönderildiyse TV onu açmakla meşgul; asıl komutu yok saymasın diye bekle
        const sinceLoading = loadingSentAt ? Date.now() - loadingSentAt : Infinity;
        if (sinceLoading < 4000) {
            await new Promise(r => setTimeout(r, 4000 - sinceLoading));
        }

        // Film VOD olarak gitmiyorsa önceki filmin kodlayıcısı boşa çalışmasın
        if (!vodStarted) stopVod();

        // Dinamik şifreleme ile videoyu TV'ye fırlat (UDP 9098)
        await NetworkUtils.castToTV(tvIp, videoUrl, title || 'SunGate Video', null, downUrl);
        Logger.success('SERVER', '✅ Video başarıyla TV\'ye gönderildi!');

        const warnings = [...subtitleWarnings];
        if (!tvIp || tvIp === '255.255.255.255') {
            warnings.push('TV adresi bilinmediği için komut ağdaki tüm cihazlara gönderildi. Ayarlar\'dan TV IP adresini kaydedin.');
        }

        // Önceki filmin konumunu sakla (başka bir şey açılınca kaldığı yer kaybolmasın)
        saveResume();
        SlideShow.stop(); // video açıldıysa slayt gösterisi TV'yi ele geçirmeye devam etmesin

        // Oynatma durumunu güncelle
        setImmediate(() => attachIntro(AppState.currentPlayback));
        AppState.currentPlayback = {
            videoUrl,
            // "Kaldığın yer" anahtarı: gönderilen özgün adres / dosya yolu (TV adresi değil)
            resumeKey: seekable && typeof castRequest.videoUrl === 'string' ? castRequest.videoUrl : null,
            // Gönderilen özgün adres (canlı yayınlarda da): YouTube yansıtma "bu benim videom mu" diye bakar
            sourceUrl: typeof castRequest.videoUrl === 'string' ? castRequest.videoUrl : null,
            resumedFrom,
            title: title || 'SunGate Video',
            tvIp: tvIp || '255.255.255.255',
            startedAt: Date.now(),
            isPlaying: true,
            // Canlı yayınsa kaydedilebilir (arayüz "Kaydet" düğmesini gösterir)
            recordable: !!recordSource,
            // Canlı değilse istenen dakikaya atlanabilir (arayüz "Dakikaya git" kutusunu gösterir)
            seekable,
            // Yerel dosya nasıl gönderildi (doğrudan / kopyalama / dönüştürme) ve neden
            delivery: localPlan || undefined,
            startOffset: startTime,           // videonun kaçıncı saniyesinden başlatıldı
            duration: Number(duration) > 0 ? Math.floor(Number(duration)) : 0, // biliniyorsa toplam süre (sn)
            pausedAt: 0, pausedMs: 0,         // konum tahmini için duraklatma takibi
            vodId: vodStarted ? vodStarted.id : undefined, // TV kendi kumandasıyla sararsa konum düzeltilir
            // Seçili ses dili / altyazı (kumandadaki "Ses / altyazı değiştir" mevcut seçimi göstersin)
            tracks: {
                audioIndex: castRequest.audioIndex === undefined || castRequest.audioIndex === '' ? null : Number(castRequest.audioIndex),
                subtitleUrl: typeof castRequest.subtitleUrl === 'string' && castRequest.subtitleUrl ? castRequest.subtitleUrl : null,
                subtitleTrack: castRequest.subtitleTrack === undefined || castRequest.subtitleTrack === null || castRequest.subtitleTrack === '' ? null : Number(castRequest.subtitleTrack)
            }
        };
        AppState.lastCast = seekable ? { ...castRequest, tvIp } : null;
        AppState.recordSource = recordSource ? { url: recordSource, referer: recordReferer, title: title || 'Kayıt' } : null;

        res.json({
            success: true,
            message: 'Video TV\'ye gönderildi ve oynatılıyor!',
            videoUrl,
            device: tvIp === '255.255.255.255' ? 'Ağdaki Tüm TV\'ler (Broadcast)' : tvIp,
            playback: playbackView(),
            warnings,
            // UDP tek yönlüdür: TV'nin komutu aldığını doğrulayamayız
            note: 'Komut TV\'ye iletildi. 15 saniye içinde TV\'de görüntü gelmezse Günlük\'e bakın.'
        });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// ═══════════════════════════════════════════════
// API: Diğer Medya Tipleri (Müzik, Resim, M3U)
// ═══════════════════════════════════════════════
app.post('/api/cast/music', async (req, res) => {
    try {
        let { url, title, tvIp } = req.body;
        if (!url) return sendError(res, 400, 'Medya linki girilmedi.', { code: 'MISSING_INPUT' });
        const targetIp = resolveTvIp(tvIp);
        if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });
        await NetworkUtils.castMusicToTV(targetIp, url, title);
        res.json({ success: true, message: 'Müzik TV\'ye gönderildi.' });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

app.post('/api/cast/image', async (req, res) => {
    try {
        let { url, title, tvIp } = req.body;
        if (!url) return sendError(res, 400, 'Medya linki girilmedi.', { code: 'MISSING_INPUT' });
        const targetIp = resolveTvIp(tvIp);
        if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });
        await NetworkUtils.castImageToTV(targetIp, url, title);
        res.json({ success: true, message: 'Resim TV\'ye gönderildi.' });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

app.post('/api/cast/m3u', async (req, res) => {
    try {
        let { url, title, tvIp } = req.body;
        if (!url) return sendError(res, 400, 'Medya linki girilmedi.', { code: 'MISSING_INPUT' });
        const targetIp = resolveTvIp(tvIp);
        if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });
        await NetworkUtils.castM3uToTV(targetIp, url, title);
        res.json({ success: true, message: 'IPTV (M3U) listesi TV\'ye gönderildi.' });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});


// ═══════════════════════════════════════════════
// API: TV Kumanda Kontrolü (IR Komutları)
// ═══════════════════════════════════════════════
app.post('/api/remote', async (req, res) => {
    try {
        const { command, tvIp } = req.body;

        // Eğer STOP komutu geldiyse arka plandaki HLS'i de durdur (kaynak tasarrucu)
        if (command === 'stop') {
            transcodeEngine.stopHls();
            stopVod();
        }

        if (!command) {
            return sendError(res, 400, 'Kumanda komutu belirtilmedi.', { code: 'MISSING_INPUT' });
        }
        if (!NetworkUtils.IR_COMMANDS[command]) {
            return sendError(res, 400, `Bilinmeyen kumanda komutu: ${String(command).slice(0, 40)}`, { code: 'UNKNOWN_COMMAND', hint: 'Geçerli komutların listesi: /api/remote/commands' });
        }

        // TV IP'yi belirle: istek gövdesinden, mevcut oynatmadan veya broadcast
        const targetIp = tvIp
            || (AppState.currentPlayback && AppState.currentPlayback.tvIp)
            || global.LAST_TV_IP
            || ConfigManager.get('defaultTvIp')
            || '255.255.255.255';
            
        await NetworkUtils.sendKeyToTV(targetIp, command);

        // Oynatma durumunu güncelle
        const pb = AppState.currentPlayback;
        if (pb && (command === 'stop' || command === 'pause')) saveResume(pb);
        if (command === 'stop') SlideShow.stop();
        if (pb && command === 'stop') {
            // Durdurulan yayın bitmiştir: diğer cihazlardaki kumandalar da "oynatılmıyor" göstersin
            // (eskiden "duraklatıldı" diye kalıyordu)
            AppState.currentPlayback = null;
            AppState.lastCast = null;
        } else if (pb) {
            if (command === 'pause' && pb.isPlaying) {
                pb.isPlaying = false;
                pb.pausedAt = Date.now(); // konum sayacı dursun
            } else if (command === 'play' && !pb.isPlaying) {
                pb.isPlaying = true;
                if (pb.pausedAt) pb.pausedMs = (pb.pausedMs || 0) + (Date.now() - pb.pausedAt);
                pb.pausedAt = 0;
            }
        }

        Logger.success('REMOTE', `✅ Kumanda komutu başarıyla gönderildi: ${command}`);
        res.json({
            success: true,
            command,
            device: targetIp,
            playback: playbackView()
        });
    } catch (err) {
        Logger.error('REMOTE', `❌ Kumanda hatası: ${err.message}`);
        handleError(res, err, contextOf(req));
    }
});

// Kullanılabilir kumanda komutlarını listele
app.get('/api/remote/commands', (req, res) => {
    res.json({
        success: true,
        commands: Object.keys(NetworkUtils.IR_COMMANDS)
    });
});

// Şu anki oynatma durumunu döndür
app.get('/api/playback', (req, res) => {
    res.json({
        success: true,
        playback: playbackView()
    });
});

// ═══════════════════════════════════════════════
// API: Dakikaya git önizlemesi — oynatılan yerel dosyadan o saniyenin küçük karesi (JPEG).
// Yazdığın dakikada hangi sahnenin olduğunu görmeden atlamayasın diye.
// ═══════════════════════════════════════════════
app.get('/api/seek/preview', async (req, res) => {
    const pb = AppState.currentPlayback;
    const file = pb && pb.seekable && pb.resumeKey;
    const t = Math.max(0, Math.floor(Number(req.query.t) || 0));
    if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file) || !fs.existsSync(file)) return res.status(404).end();
    if (pb.duration && t >= pb.duration) return res.status(404).end();
    // 5 sn hassasiyet: yakın değerler aynı kareyi paylaşır
    const jpg = await MediaInfo.thumbnail(file, Math.floor(t / 5) * 5).catch(() => null);
    if (!jpg) return res.status(404).end();
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }).end(jpg);
});

// Dizi bölümünün intro / jenerik bilgisi (yoksa hesaplanmaya başlanır; birkaç saniye sürer)
app.get('/api/intro', async (req, res) => {
    const file = String(req.query.path || '');
    if (!file || !fs.existsSync(file)) return sendError(res, 404, 'Dosya bulunamadı.', { code: 'FILE_NOT_FOUND' });
    const have = Intro.lookup(file);
    if (have && have.done) return res.json({ success: true, status: 'done', intro: have.intro, credits: have.credits });
    const job = Intro.ensure(file, introDeps).catch(() => null);
    // Kısa bekle: sonuç hemen çıkarsa tek istekte dönsün, çıkmazsa arayüz tekrar sorar
    const r = await Promise.race([job, new Promise(ok => setTimeout(() => ok(undefined), Number(req.query.wait) > 0 ? Math.min(20000, Number(req.query.wait)) : 0))]);
    if (r === undefined) return res.json({ success: true, status: 'pending' });
    res.json({ success: true, status: r ? 'done' : 'none', intro: r ? r.intro : null, credits: r ? r.credits : null });
});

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
        const pb = AppState.currentPlayback;
        file = pb && pb.resumeKey;
        if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file)) {
            return sendError(res, 409, 'Replik arama bilgisayardaki filmlerde çalışır.', { code: 'SCENES_UNSUPPORTED', hint: 'Bilgisayardan bir film açın; arama altyazısının metninde yapılır.' });
        }
        pick = pb.tracks || {};
        offsetSec = Number(AppState.lastCast && AppState.lastCast.subDelay) || 0;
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
    const pb = AppState.currentPlayback;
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
        const off = Number(AppState.lastCast && AppState.lastCast.subDelay) || 0;
        const r1 = (ms) => Math.round((ms / 1000 + off) * 100) / 100;
        res.set('Cache-Control', 'no-store').json({
            success: true, key: `${file}|${pb.startedAt}`, source: src.source,
            cues: src.cues.map(c => [r1(c.start), r1(c.end), c.text])
        });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// Kumandadaki "Intro'yu atla" düğmesi
app.post('/api/intro/skip', async (req, res) => {
    const pb = AppState.currentPlayback;
    if (!pb || !pb.intro) return sendError(res, 409, 'Şu an atlanacak bir intro yok.', { code: 'NO_INTRO' });
    try {
        pb.introDone = true;
        const data = await IntroSkip.skip(pb, 'düğme');
        res.json({ success: true, playback: data.playback || playbackView() });
    } catch (err) {
        handleError(res, err, contextOf(req));
    }
});

// "Bu kareyi kaydet": oynatılan filmin o anki karesi tam boy JPEG olarak indirilir
app.get('/api/snapshot', async (req, res) => {
    const pb = AppState.currentPlayback;
    const file = pb && pb.seekable && pb.resumeKey;
    if (!file || /^[a-z][a-z0-9+.-]*:\/\//i.test(file) || !fs.existsSync(file)) {
        return sendError(res, 409, 'Kare kaydetme bilgisayardaki filmlerde çalışır.', { code: 'SNAPSHOT_UNSUPPORTED' });
    }
    let t = req.query.t !== undefined ? Number(req.query.t) : playbackPosition(pb);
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

app.post('/api/autonext/cancel', (req, res) => res.json({ success: true, cancelled: AutoNext.cancel() }));

// ═══════════════════════════════════════════════
// API: Dakikaya git — oynatılan (canlı olmayan) videoyu istenen yerden yeniden başlatır.
// TV'nin kendi sarma tuşları her akış türünde çalışmadığı için video, FFmpeg'e o saniyeden
// başlaması söylenerek yeniden gönderilir (birkaç saniye sürer).
//   { seconds: 2700 }  → 45. dakikaya git
//   { delta: -600 }    → bulunulan yerden 10 dk geri
// ═══════════════════════════════════════════════
app.post('/api/seek', async (req, res) => {
    const last = AppState.lastCast;
    const pb = AppState.currentPlayback;
    if (!last || !pb || !pb.seekable) {
        return sendError(res, 409, 'Şu an istenen dakikaya atlanabilecek bir video oynatılmıyor.', {
            code: 'SEEK_UNSUPPORTED',
            hint: 'Dakikaya gitme sadece filmler ve kayıtlı videolarda çalışır; canlı yayınlarda çalışmaz. Önce videoyu TV\'de açın.'
        });
    }
    const body = req.body || {};
    // Ses dili / altyazı değiştirme: aynı film, aynı dakikadan, yeni seçimle (kodlama değiştiği için
    // hazır parçalar kullanılamaz; film o noktadan yeniden hazırlanır)
    let trackOverride = null;
    if (body.tracks && typeof body.tracks === 'object') {
        const t = body.tracks;
        const idx = (v) => v === null || v === undefined || v === '' ? undefined : (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) < 100 ? Number(v) : NaN);
        trackOverride = { audioIndex: idx(t.audioIndex), subtitleTrack: idx(t.subtitleTrack), subtitleUrl: typeof t.subtitleUrl === 'string' && t.subtitleUrl ? t.subtitleUrl : undefined };
        if (Number.isNaN(trackOverride.audioIndex) || Number.isNaN(trackOverride.subtitleTrack)) {
            return sendError(res, 400, 'Ses/altyazı seçimi anlaşılamadı.', { code: 'BAD_INPUT' });
        }
        if (trackOverride.subtitleUrl && trackOverride.subtitleTrack !== undefined) trackOverride.subtitleTrack = undefined;
    }
    let target = body.delta !== undefined ? playbackPosition(pb) + Number(body.delta) : Number(body.seconds);
    if (!Number.isFinite(target)) return sendError(res, 400, 'Gidilecek süre anlaşılamadı.', { code: 'BAD_INPUT', hint: 'Dakika olarak (45) veya saat:dakika (1:20) biçiminde yazın.' });
    target = Math.max(0, Math.floor(target));
    if (pb.duration && target >= pb.duration - 5) {
        return sendError(res, 400, 'Bu süre videonun sonundan ileride.', { code: 'BAD_INPUT', hint: `Video ${fmtClock(pb.duration)} uzunluğunda.` });
    }
    if (target >= 24 * 3600) return sendError(res, 400, 'Süre çok büyük.', { code: 'BAD_INPUT' });
    // ── Hızlı yol: film VOD olarak gidiyorsa yeniden hazırlamaya gerek yok ──
    // Hazır parçalar kullanılır, gerekirse kodlayıcı o parçadan başlar; TV'ye aynı filmin o
    // noktadan başlayan listesi gönderilir (eskiden film baştan yeniden hazırlanıyordu: 5–20 sn).
    const vs = vodSession;
    if (vs && pb.vodId === vs.id && !vs.closed && !trackOverride) {
        try {
            const i = vs.segmentAt(target);
            Logger.info('VOD', `⏩ ${fmtClock(vs.starts[i])} konumuna gidiliyor (hazır film): ${pb.title}`);
            saveResume(pb);
            const ready = await vs.segment(i);
            if (!ready) throw new Error('O noktanın parçası hazırlanamadı.');
            if (vodSession !== vs) throw new Error('Bu sırada başka bir video açıldı.');
            const localIp = NetworkUtils.getLocalIp(pb.tvIp);
            const url = `http://${localIp}:${PORT}/vod/${vs.id}/from${i}.m3u8`;
            await NetworkUtils.castToTV(pb.tvIp, url, pb.title, null, null);
            Object.assign(pb, {
                videoUrl: url, startOffset: vs.starts[i], startedAt: Date.now(),
                isPlaying: true, pausedAt: 0, pausedMs: 0
            });
            return res.json({ success: true, positionSec: vs.starts[i], fast: true, playback: playbackView() });
        } catch (e) {
            Logger.warn('VOD', `Hızlı gitme olmadı (${e.message}); film yeniden hazırlanıyor.`);
        }
    }
    try {
        Logger.info('SERVER', `⏩ ${Math.floor(target / 3600)}:${String(Math.floor(target / 60) % 60).padStart(2, '0')}:${String(target % 60).padStart(2, '0')} konumuna gidiliyor: ${pb.title}`);
        // Elle göndermeyle birebir aynı yol (zamanlı yayın da böyle yapar)
        const r = await fetch(`http://127.0.0.1:${PORT}/api/cast`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...last, ...(trackOverride || {}), ...(trackOverride ? { useFfmpeg: true } : {}), startTime: target }),
            signal: AbortSignal.timeout(180000)
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.success) {
            return sendError(res, r.status >= 400 ? r.status : 502, data.error || 'Video yeniden başlatılamadı.', { code: data.code || 'SEEK_FAILED', hint: data.hint, detail: data.detail });
        }
        res.json({ success: true, positionSec: target, playback: playbackView() });
    } catch (err) {
        handleError(res, err, 'cast');
    }
});

// ═══════════════════════════════════════════════
// API: UCast Uzun URL (> 700 Karakter) Downloader
// (WebPlayActivity.java: use: "down" ve GET /down/<token>)
// ═══════════════════════════════════════════════
const downCache = new Map();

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
    const targetIp = resolveTvIp(req.query.tvIp);
    
    if (!targetIp) {
        return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });
    }

    // Orijinal UCast bu özelliği sadece TV sinyalinde "dvb_s_port" varsa açar
    const dev = NetworkUtils.discoveredDevices.get(targetIp);
    if (dev && !dev.dvb_s_port && req.query.force !== '1') {
        return sendError(res, 422, 'Bu cihaz uydu kanal listesini ağ üzerinden paylaşmıyor.', {
            code: 'DVB_UNSUPPORTED',
            hint: `TV'nin yayın sinyalinde uydu portu (dvb_s_port) yok; orijinal UCast uygulaması da bu cihazda kanal listesini göstermez. Bunun yerine "İnternetten ulusal kanallar" bölümünü kullanabilirsiniz.`,
            detail: `TV sinyali: name=${dev.name}, s_port=${dev.s_port}, dvb_s_port=yok, appstore=${dev.appstore || 'yok'}`
        });
    }

    try {
        // Node.js sunucumuzun çalıştığı IP'yi bulmalıyız.
        const os = require('os');
        const interfaces = os.networkInterfaces();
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
        let uniquePorts = [dev && dev.dvb_s_port, NetworkUtils.resolveTvPort(targetIp), 9098, 9203, 9028, 8080, 8090, 8888, 9998, 9891, 9898].filter(Boolean);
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
        
        const targetTvIp = global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '192.168.1.52';
        const myIp = NetworkUtils.getLocalIp(targetTvIp);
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
        const targetIp = resolveTvIp(tvIp);
        if (!targetIp) return sendError(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });

        const myIp = NetworkUtils.getLocalIp(targetIp);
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
        const dvbDev = NetworkUtils.discoveredDevices.get(targetIp);
        const targetPort = (dvbDev && dvbDev.dvb_s_port) || NetworkUtils.resolveTvPort(targetIp);

        await NetworkUtils.sendRawPayload(targetIp, encSwitch, targetPort);
        await new Promise(r => setTimeout(r, 200));
        await NetworkUtils.sendRawPayload(targetIp, encLock, targetPort);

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
    const targetIp = req.query.tvIp || global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '192.168.1.52';
    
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
    const targetIp = req.query.tvIp || global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '192.168.1.52';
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
const UPLOAD_DIR = path.join(__dirname, 'uploads');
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
    const fileName = `${Date.now()}_${safeBase}${ext}`;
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
    req.on('aborted', () => { Logger.warn('UPLOAD', `Yükleme yarıda kesildi: ${original}`); fail(400, 'Yükleme yarıda kesildi.', { code: 'UPLOAD_ABORTED' }); });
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
            const url = `http://${NetworkUtils.getLocalIp(this.tvIp)}:${PORT}/media/${encodeURIComponent(it.fileName)}`;
            await NetworkUtils.castImageToTV(this.tvIp, url, it.title);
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
    const targetIp = resolveTvIp(req.body && req.body.tvIp);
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
    const tvIp = global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || null;
    res.json({ success: true, url: `http://${NetworkUtils.getLocalIp(tvIp)}:${PORT}/media/${encodeURIComponent(fileName)}` });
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
    // SUNGATE_NO_AUTOUPDATE=1: test/geliştirme çalıştırmalarında yt-dlp.exe'ye dokunma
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
// API: Canlı yayın kaydı (sadece canlı yayınlar; görüntü dönüştürülmeden kopyalanır)
// ═══════════════════════════════════════════════
const Recorder = require('./src/Recorder');
// Ayarlardaki "kayıt klasörü sınırı" (GB, 0 = sınırsız): aşılınca en eski kayıtlar silinir
const recorder = new Recorder({ maxBytes: () => (Number(ConfigManager.get('recordMaxGb')) || 0) * 1024 ** 3 });
/** Ayarlardaki varsayılan kalite → kayıt çözünürlüğü (720p ≈ saatte 2 GB) */
const qualityHeight = () => ({ '1080p': 1080, '720p': 720, '480p': 480 })[ConfigManager.get('defaultQuality')] || 720;

app.get('/api/record', (req, res) => {
    res.json({ success: true, status: recorder.status(), recordings: recorder.list(), recordable: !!AppState.recordSource });
});

app.post('/api/record/start', async (req, res) => {
    const src = AppState.recordSource;
    if (!src) {
        return sendError(res, 400, 'Şu an kaydedilebilecek bir canlı yayın açık değil.', {
            code: 'RECORD_UNSUPPORTED',
            hint: 'Kayıt sadece canlı yayınlarda (TV kanalları, IPTV) çalışır. Önce bir canlı kanalı TV\'de açın.'
        });
    }
    try {
        const status = await recorder.start({ url: src.url, title: src.title, referer: src.referer, maxMinutes: req.body && req.body.maxMinutes, maxHeight: qualityHeight() });
        res.json({ success: true, status });
    } catch (e) {
        if (['RECORD_BUSY', 'RECORD_UNSUPPORTED', 'DISK_FULL'].includes(e.code)) return sendError(res, 409, e.message, { code: e.code });
        handleError(res, e, 'cast', 'RECORD');
    }
});

app.post('/api/record/stop', (req, res) => {
    if (!recorder.stop()) return sendError(res, 400, 'Süren bir kayıt yok.', { code: 'NOT_RECORDING' });
    res.json({ success: true });
});

// Kaydı telefona/bilgisayara indir (sarma destekli)
app.get('/api/record/file/:file', (req, res) => {
    const p = recorder.resolveFile(req.params.file);
    if (!p) return sendError(res, 404, 'Kayıt bulunamadı.', { code: 'NOT_FOUND' });
    res.download(p, path.basename(p), (err) => {
        if (err && !res.headersSent) sendError(res, 500, 'Kayıt gönderilemedi.', { code: 'IO_ERROR', detail: err.message });
    });
});

// .ts kaydını her cihazda açılan .mp4'e çevir (yeniden kodlamadan, birkaç saniye)
app.post('/api/record/:file/mp4', async (req, res) => {
    try {
        const fileName = await recorder.remux(req.params.file);
        res.json({ success: true, fileName, recordings: recorder.list() });
    } catch (e) {
        const status = { BAD_REQUEST: 400, NOT_FOUND: 404, RECORD_BUSY: 409 }[e.code];
        if (status) return sendError(res, status, e.message, { code: e.code });
        handleError(res, e, 'cast', 'RECORD');
    }
});

// Kayıttan kesit: { start, end (sn), format: 'copy' | 'vertical' | 'blur' }
app.post('/api/record/:file/clip', async (req, res) => {
    try {
        const b = req.body || {};
        const fileName = await recorder.clip(req.params.file, { start: b.start, end: b.end, format: b.format || 'copy' });
        res.json({ success: true, fileName, recordings: recorder.list() });
    } catch (e) {
        const status = { BAD_REQUEST: 400, NOT_FOUND: 404, RECORD_BUSY: 409 }[e.code];
        if (status) return sendError(res, status, e.message, { code: e.code });
        handleError(res, e, 'cast', 'RECORD');
    }
});

app.delete('/api/record/:file', (req, res) => {
    if (!recorder.remove(req.params.file)) return sendError(res, 404, 'Kayıt bulunamadı veya şu an yazılıyor.', { code: 'NOT_FOUND' });
    res.json({ success: true, recordings: recorder.list() });
});

// ═══════════════════════════════════════════════
// API: Zamanlı yayın ("her gün 21:45'te TRT Spor'u aç")
// ═══════════════════════════════════════════════
const Scheduler = require('./src/Scheduler');
const scheduler = new Scheduler(async (s) => {
    // Zamanlı KAYIT: TV'de açmadan doğrudan kaydet
    if (s.action === 'record') {
        await recorder.start({ url: s.url, title: s.title, maxMinutes: s.durationMin, maxHeight: qualityHeight() });
        return;
    }
    const ip = global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '255.255.255.255';
    if (s.powerOn) {
        // Bekleme modundaki kutuyu açmayı dene, açılması için bekle
        await NetworkUtils.sendKeyToTV(ip, 'power');
        Logger.info('SCHEDULE', 'TV\'ye güç tuşu gönderildi, açılması için 20 sn bekleniyor…');
        await new Promise(r => setTimeout(r, 20000));
    }
    // Elle göndermeyle birebir aynı yol: kalite seçimi, sürekli akış, hata kontrolleri
    const r = await fetch(`http://127.0.0.1:${PORT}/api/cast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoUrl: s.url, title: s.title, useFfmpeg: s.useFfmpeg }),
        signal: AbortSignal.timeout(180000)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.success) throw new Error(data.error || `HTTP ${r.status}`);
});
scheduler.start();

// ═══════════════════════════════════════════════
// API: Favori kanallar (tüm cihazlarda ortak)
// ═══════════════════════════════════════════════
const FavoritesStore = require('./src/FavoritesStore');
const favorites = new FavoritesStore();

app.get('/api/favorites', (req, res) => res.json({ success: true, ...favorites.get() }));

app.put('/api/favorites', (req, res) => {
    const body = req.body || {};
    // Başka cihaz arada değiştirdiyse üzerine yazma; arayüz güncel listeyi çekip tekrar dener
    if (body.baseVersion !== undefined && Number(body.baseVersion) !== favorites.version) {
        return sendError(res, 409, 'Favoriler başka bir cihazda değişti.', { code: 'FAVORITES_CONFLICT', hint: 'Liste yenilendi, tekrar deneyin.' });
    }
    try {
        res.json({ success: true, ...favorites.set(body.items) });
    } catch (e) {
        if (/liste olmalı/.test(e.message)) return sendError(res, 400, e.message, { code: 'BAD_REQUEST' });
        handleError(res, e, 'config', 'FAVORITES');
    }
});

app.get('/api/schedules', (req, res) => res.json({ success: true, schedules: scheduler.list() }));

app.post('/api/schedules', (req, res) => {
    try {
        const item = scheduler.upsert(req.body || {});
        res.json({ success: true, schedule: item, schedules: scheduler.list() });
    } catch (e) {
        sendError(res, 400, e.message, { code: 'BAD_SCHEDULE' });
    }
});

app.delete('/api/schedules/:id', (req, res) => {
    if (!scheduler.remove(req.params.id)) return sendError(res, 404, 'Program bulunamadı.', { code: 'NOT_FOUND' });
    res.json({ success: true, schedules: scheduler.list() });
});

// Programı şimdi dene (saatini beklemeden)
app.post('/api/schedules/:id/run', async (req, res) => {
    const s = scheduler.items.find(x => x.id === req.params.id);
    if (!s) return sendError(res, 404, 'Program bulunamadı.', { code: 'NOT_FOUND' });
    try {
        await scheduler.runner({ ...s, powerOn: false });
        res.json({ success: true });
    } catch (e) {
        handleError(res, e, 'cast');
    }
});

// ═══════════════════════════════════════════════
// API: Uyku zamanlayıcısı (sunucuda çalışır; tarayıcı kapansa da işler)
// ═══════════════════════════════════════════════
// untilEnd: "Bu bölüm bitince" — süre değil, oynatılan videonun sonu (jenerik biliniyorsa jenerik başı)
const SleepTimer = { timer: null, endsAt: 0, powerOff: false, minutes: 0, untilEnd: null };

/** "Bu bölüm bitince" için durma noktası (sn) ve kalan süre; video değiştiyse null */
function sleepEndInfo() {
    const pb = AppState.currentPlayback, u = SleepTimer.untilEnd;
    if (!u || !pb || pb.resumeKey !== u.key || !pb.duration) return null;
    const at = pb.credits && pb.credits > pb.duration * 0.6 ? pb.credits : pb.duration;
    return { at, credits: at !== pb.duration, remainingSec: Math.max(0, at - playbackPosition(pb)), title: pb.title };
}

function sleepState() {
    const active = !!SleepTimer.timer;
    const end = active && SleepTimer.untilEnd ? sleepEndInfo() : null;
    return {
        active,
        minutes: active ? SleepTimer.minutes : 0,
        untilEnd: !!(active && SleepTimer.untilEnd),
        atCredits: !!(end && end.credits),
        endsAt: active ? (end ? Date.now() + end.remainingSec * 1000 : SleepTimer.endsAt) : 0,
        remainingSec: active ? Math.round(end ? end.remainingSec : Math.max(0, (SleepTimer.endsAt - Date.now()) / 1000)) : 0,
        powerOff: active && SleepTimer.powerOff
    };
}

/** "Bu bölüm bitince": oynatma takip edilir (duraklatınca süre de durur) */
function checkSleepAtEnd() {
    const end = sleepEndInfo();
    if (!end) {
        // Başka bir video açıldı ya da yayın durdu: "bu bölüm" artık yok
        clearInterval(SleepTimer.timer);
        SleepTimer.timer = null; SleepTimer.untilEnd = null;
        Logger.info('SLEEP', 'Bölüm sonunda kapatma iptal edildi (oynatılan video değişti).');
        return;
    }
    if (end.remainingSec <= 0) {
        clearInterval(SleepTimer.timer);
        SleepTimer.untilEnd = null;
        fireSleepTimer();
    }
}

async function fireSleepTimer() {
    SleepTimer.timer = null;
    const ip = (AppState.currentPlayback && AppState.currentPlayback.tvIp) || global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '255.255.255.255';
    Logger.info('SLEEP', `⏰ Uyku zamanlayıcısı doldu: yayın durduruluyor${SleepTimer.powerOff ? ' ve TV kapatılıyor' : ''}.`);
    // Bilgisayardaki işleri durdur (FFmpeg, HLS, torrent)
    transcodeEngine.stopHls();
    stopVod();
    proxyManager.remove('stream.ts');
    torrentEngine.stop();
    saveResume(); // uyuyakalınan filmin kaldığı yer
    AppState.currentPlayback = null;
    AppState.lastCast = null;
    try {
        await NetworkUtils.sendKeyToTV(ip, 'stop');
        if (SleepTimer.powerOff) {
            await new Promise(r => setTimeout(r, 1500));
            await NetworkUtils.sendKeyToTV(ip, 'power');
        }
        Logger.success('SLEEP', 'Uyku zamanlayıcısı tamamlandı. İyi geceler! 🌙');
    } catch (e) {
        Logger.error('SLEEP', `Uyku zamanlayıcısı TV'ye komut gönderemedi: ${e.message}`);
    }
}

app.get('/api/sleep', (req, res) => res.json({ success: true, sleep: sleepState() }));

app.post('/api/sleep', (req, res) => {
    const untilEnd = !!(req.body && req.body.untilEnd);
    const minutes = untilEnd ? 0 : Number(req.body && req.body.minutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 600) {
        return sendError(res, 400, 'Süre 0 ile 600 dakika arasında olmalı.', { code: 'BAD_INPUT' });
    }
    clearTimeout(SleepTimer.timer);
    clearInterval(SleepTimer.timer);
    SleepTimer.timer = null;
    SleepTimer.untilEnd = null;
    if (untilEnd) {
        const pb = AppState.currentPlayback;
        if (!pb || !pb.seekable || !pb.duration || !pb.resumeKey) {
            return sendError(res, 409, 'Şu an sonu belli bir video oynatılmıyor.', { code: 'SLEEP_NO_END', hint: '"Bu bölüm bitince" film, dizi bölümü veya YouTube videosu oynarken çalışır; canlı yayında dakika seçin.' });
        }
        SleepTimer.untilEnd = { key: pb.resumeKey };
        SleepTimer.minutes = 0;
        SleepTimer.powerOff = !!req.body.powerOff;
        SleepTimer.timer = setInterval(checkSleepAtEnd, 2000);
        const end = sleepEndInfo();
        Logger.info('SLEEP', `🌙 "${pb.title}" ${end.credits ? 'kapanış jeneriği başlayınca' : 'bitince'} (≈ ${fmtClock(end.remainingSec)} sonra) ${SleepTimer.powerOff ? 'yayın durdurulup TV kapatılacak' : 'yayın durdurulacak'}.`);
        return res.json({ success: true, sleep: sleepState() });
    }
    if (minutes === 0) {
        Logger.info('SLEEP', 'Uyku zamanlayıcısı iptal edildi.');
        return res.json({ success: true, sleep: sleepState() });
    }
    SleepTimer.minutes = minutes;
    SleepTimer.powerOff = !!req.body.powerOff;
    SleepTimer.endsAt = Date.now() + minutes * 60000;
    SleepTimer.timer = setTimeout(fireSleepTimer, minutes * 60000);
    Logger.info('SLEEP', `🌙 Uyku zamanlayıcısı kuruldu: ${minutes} dk sonra ${SleepTimer.powerOff ? 'yayın durdurulup TV kapatılacak' : 'yayın durdurulacak'}.`);
    res.json({ success: true, sleep: sleepState() });
});

// ═══════════════════════════════════════════════
// API: IPTV kanal kontrolü (hangi kanallar çalışıyor?)
// ═══════════════════════════════════════════════
/** Tek bir yayın adresini yoklar: sadece başlıklara bakar, gövdeyi indirmez */
async function probeStream(url, timeoutMs = 6000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const r = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Range': 'bytes=0-2047' },
            redirect: 'follow',
            signal: controller.signal
        });
        const type = (r.headers.get('content-type') || '').toLowerCase();
        controller.abort(); // canlı yayınsa sonsuza kadar inmesin
        if (r.status >= 400) return { ok: false, reason: `HTTP ${r.status}` };
        if (type.includes('text/html')) return { ok: false, reason: 'web sayfası döndü' };
        return { ok: true };
    } catch (e) {
        const code = e.cause && e.cause.code;
        return { ok: false, reason: e.name === 'AbortError' ? 'zaman aşımı' : code === 'ENOTFOUND' ? 'adres yok' : code || 'bağlanamadı' };
    } finally {
        clearTimeout(timer);
    }
}

app.post('/api/iptv/check', async (req, res) => {
    const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.filter(u => /^https?:\/\//i.test(String(u))).slice(0, 300) : [];
    if (!urls.length) return sendError(res, 400, 'Kontrol edilecek kanal yok.', { code: 'MISSING_INPUT' });
    const results = {};
    let index = 0;
    // Aynı anda en fazla 16 kanal yoklanır (ağı boğmamak için)
    const worker = async () => {
        while (index < urls.length) {
            const u = urls[index++];
            results[u] = await probeStream(u);
        }
    };
    await Promise.all(Array.from({ length: Math.min(16, urls.length) }, worker));
    const dead = Object.values(results).filter(r => !r.ok).length;
    Logger.info('IPTV', `📶 ${urls.length} kanal kontrol edildi: ${urls.length - dead} çalışıyor, ${dead} çalışmıyor.`);
    res.json({ success: true, results });
});

// ═══════════════════════════════════════════════
// API: Yeşilçam / Türk filmi arama (YouTube, yt-dlp ile)
// ═══════════════════════════════════════════════
app.get('/api/films/search', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 120);
    if (!q) return sendError(res, 400, 'Arama metni girilmedi.', { code: 'MISSING_INPUT' });
    try {
        // "türk filmi" eki sonuçları tam filmlere yöneltir (fragman, sahne, röportaj yerine)
        const query = /film/i.test(q) ? q : `${q} türk filmi full`;
        const items = await mediaExtractor.search(query, { limit: 30, minMinutes: 55 });
        res.json({ success: true, query, count: items.length, items });
    } catch (err) {
        handleError(res, err, 'ytdlp', 'EXTRACTOR');
    }
});

// ═══════════════════════════════════════════════
// API: Ücretsiz ve yasal klasikler (Internet Archive, 1930 ve öncesi kamu malı filmler)
// ═══════════════════════════════════════════════
const ArchiveCatalog = require('./src/ArchiveCatalog');
const archiveError = (res, err) => {
    if (err.code === 'BAD_INPUT' || err.code === 'ARCHIVE_NOT_ALLOWED') return sendError(res, 400, err.message, { code: err.code });
    if (err.code === 'ARCHIVE_NO_VIDEO') return sendError(res, 404, err.message, { code: err.code, hint: 'Listeden başka bir film deneyin.' });
    const info = explainError(err, 'cast');
    Logger.warn('ARCHIVE', `Internet Archive'a ulaşılamadı: ${info.detail || err.message}`);
    return sendError(res, 502, 'Internet Archive (archive.org) şu an yanıt vermiyor.', {
        code: 'ARCHIVE_UNREACHABLE', hint: 'Biraz sonra yeniden deneyin. Site internet sağlayıcınızda yavaş veya erişilemez olabilir.', detail: info.detail || err.message
    });
};

// ═══════════════════════════════════════════════
// API: Öneriler (TMDB) — "Ne izlesem?"
// ═══════════════════════════════════════════════
const recsError = (res, err) => {
    const map = {
        TMDB_NO_KEY: [409, 'TMDB API anahtarı girilmemiş.', 'Öneriler sekmesindeki adımlarla ücretsiz anahtar alıp kaydedin.'],
        TMDB_BAD_KEY: [401, 'TMDB API anahtarı geçersiz.', 'themoviedb.org → Ayarlar → API sayfasındaki "API Anahtarı"nı (veya "API Okuma Erişim Jetonu"nu) eksiksiz kopyalayın.'],
        TMDB_UNREACHABLE: [502, 'TMDB\'ye (themoviedb.org) ulaşılamadı.', 'İnternet bağlantınızı kontrol edin. TMDB bazı internet sağlayıcılarında yavaş açılabiliyor; biraz sonra yeniden deneyin.'],
        TMDB_NOT_FOUND: [404, 'Bu film TMDB\'de bulunamadı.', ''],
        BAD_INPUT: [400, err.message, '']
    };
    const m = map[err.code];
    if (m) return sendError(res, m[0], m[1], { code: err.code, hint: m[2] || undefined });
    Logger.warn('RECS', `Öneri hatası: ${err.message}`);
    return sendError(res, 502, 'Öneriler alınamadı.', { code: 'RECS_FAILED', detail: err.message, hint: 'Biraz sonra yeniden deneyin.' });
};
const recsType = (t) => (t === 'tv' ? 'tv' : 'movie');

app.get('/api/recs/status', async (req, res) => {
    const out = { success: true, configured: tmdb.configured(), folders: recommender.folders(), customFolders: (ConfigManager.get('libraryFolders') || []).length > 0, moods: Object.fromEntries(Object.entries(MOODS).map(([k, v]) => [k, v.label])), watchedCount: recommender.watched.size };
    if (req.query.check && out.configured) {
        try { await tmdb.check(); out.keyOk = true; } catch (err) { return recsError(res, err); }
    }
    res.json(out);
});
app.get('/api/recs/library', async (req, res) => {
    try { res.json({ success: true, ...(await recommender.library({ refresh: req.query.refresh === '1' })) }); } catch (err) { recsError(res, err); }
});
app.get('/api/recs/foryou', async (req, res) => {
    try { res.json({ success: true, ...(await recommender.forYou()) }); } catch (err) { recsError(res, err); }
});
app.get('/api/recs/tonight', async (req, res) => {
    try {
        res.json({ success: true, ...(await recommender.tonight({
            mood: String(req.query.mood || ''), max: Number(req.query.max) || 0, turkish: req.query.tr === '1',
            onlyLocal: req.query.local === '1', page: Math.max(1, Math.min(20, Number(req.query.page) || 1))
        })) });
    } catch (err) { recsError(res, err); }
});
app.get('/api/recs/title', async (req, res) => {
    try { res.json({ success: true, item: await recommender.title(recsType(req.query.type), req.query.id) }); } catch (err) { recsError(res, err); }
});
app.get('/api/recs/similar', async (req, res) => {
    try { res.json({ success: true, ...(await recommender.similar(recsType(req.query.type), req.query.id)) }); } catch (err) { recsError(res, err); }
});
app.post('/api/recs/forget', async (req, res) => {
    try { res.json({ success: true, removed: await recommender.forget(String((req.body && req.body.key) || '')) }); } catch (err) { recsError(res, err); }
});

// ═══════════════════════════════════════════════
// API: İnternetten altyazı (OpenSubtitles.com)
// ═══════════════════════════════════════════════
const subsError = (res, err) => {
    const map = {
        OS_NO_KEY: [409, 'OpenSubtitles API anahtarı girilmemiş.', 'Ayarlar › İnternetten altyazı bölümündeki adımlarla ücretsiz anahtar alıp girin.'],
        OS_BAD_KEY: [401, 'OpenSubtitles API anahtarı geçersiz.', 'opensubtitles.com → API Consumers sayfasındaki "API Key"i eksiksiz kopyalayın.'],
        OS_BAD_LOGIN: [401, 'OpenSubtitles kullanıcı adı veya şifresi yanlış.', 'Ayarlar\'da düzeltin ya da boş bırakın (oturumsuz da indirilebilir, günlük hak daha az olur).'],
        OS_QUOTA: [429, err.message, 'Ayarlar\'a OpenSubtitles kullanıcı adı ve şifreni girersen günlük hak artar.'],
        OS_UNREACHABLE: [502, 'OpenSubtitles\'a ulaşılamadı.', 'İnternet bağlantınızı kontrol edip biraz sonra yeniden deneyin.'],
        FILE_NOT_FOUND: [404, 'Video bulunamadı.', ''],
        BAD_INPUT: [400, err.message, '']
    };
    const m = map[err.code];
    if (m) return sendError(res, m[0], m[1], { code: err.code, hint: m[2] || undefined });
    Logger.warn('SUBS', `Altyazı hatası: ${err.message}`);
    return sendError(res, 502, 'Altyazı alınamadı.', { code: 'SUBS_FAILED', detail: err.message, hint: 'Biraz sonra yeniden deneyin.' });
};
const subsLang = (l) => (l === 'en' ? 'en' : l === 'tr' ? 'tr' : null);
const subsFile = (p) => {
    const f = String(p || '');
    if (!f || !path.isAbsolute(f) || !fs.existsSync(f)) throw new OsError('FILE_NOT_FOUND', 'Video bulunamadı.');
    return f;
};

app.get('/api/subs/status', async (req, res) => {
    const out = {
        success: true, configured: subs.configured(), login: !!ConfigManager.get('osUser'),
        langs: langOrder(ConfigManager.get('subtitleLang')), auto: ConfigManager.get('subtitleAutoFind') !== false, quota: subs.quota
    };
    if (req.query.check && out.configured) {
        try { Object.assign(out, await subs.check(), { keyOk: true }); } catch (err) { return subsError(res, err); }
    }
    res.json(out);
});
app.get('/api/subs/search', async (req, res) => {
    try {
        const lang = subsLang(req.query.lang);
        if (!lang) throw new OsError('BAD_INPUT', 'Dil tr veya en olmalı.');
        res.json({ success: true, lang, ...(await subs.search({ file: subsFile(req.query.path), lang })), quota: subs.quota });
    } catch (err) { subsError(res, err); }
});
app.post('/api/subs/download', async (req, res) => {
    try {
        const b = req.body || {};
        const lang = subsLang(b.lang);
        if (!lang) throw new OsError('BAD_INPUT', 'Dil tr veya en olmalı.');
        res.json({ success: true, lang, ...(await subs.download({ fileId: b.fileId, file: subsFile(b.path), lang })) });
    } catch (err) { subsError(res, err); }
});
// Kendiliğinden bul: ayardaki dil sırasıyla (ya da verilen tek dille) arar, en iyisini indirir
app.post('/api/subs/auto', async (req, res) => {
    try {
        const b = req.body || {};
        const one = subsLang(b.lang);
        const got = await subs.autoFind(subsFile(b.path), one ? [one] : langOrder(ConfigManager.get('subtitleLang')));
        res.json({ success: true, found: !!got, ...(got || {}) });
    } catch (err) { subsError(res, err); }
});

app.get('/api/archive/search', async (req, res) => {
    try {
        const items = await ArchiveCatalog.search(String(req.query.q || ''));
        res.json({ success: true, count: items.length, maxYear: ArchiveCatalog.MAX_YEAR, items });
    } catch (err) { archiveError(res, err); }
});

app.get('/api/archive/resolve', async (req, res) => {
    try {
        res.json({ success: true, film: await ArchiveCatalog.resolve(String(req.query.id || '')) });
    } catch (err) { archiveError(res, err); }
});

// ═══════════════════════════════════════════════
// API: Sunucu Günlüğü (Arayüzdeki "Günlük" çekmecesi için)
// ═══════════════════════════════════════════════
app.get('/api/logs', (req, res) => {
    const since = parseInt(req.query.since, 10) || 0;
    const level = ['warn', 'error'].includes(req.query.level) ? req.query.level : null;
    res.json({ success: true, entries: Logger.getEntries(since, level) });
});

// ═══════════════════════════════════════════════
// API: Sistem Durumu (FFmpeg, yt-dlp, encoder, TV)
// ═══════════════════════════════════════════════
app.get('/api/health', (req, res) => {
    // Şifre açıkken girişsiz cihaz sadece "SunGate burada" bilgisini alır (telefon uygulaması bilgisayarı böyle bulur)
    if (Auth.enabled && !Auth.ok(req)) return res.json({ success: true, app: 'sungate', auth: 'required' });
    const tvIp = global.LAST_TV_IP || ConfigManager.get('defaultTvIp') || '';
    const devices = NetworkUtils.getDiscoveredDevices();
    const now = Date.now();
    const tvDevice = devices.find(d => d.ip === tvIp) || devices[0] || null;
    res.json({
        success: true,
        server: {
            localIp: NetworkUtils.getLocalIp(tvIp || null),
            port: Number(PORT),
            node: process.version,
            uptimeSec: Math.round(process.uptime())
        },
        ffmpeg: {
            available: TranscodeEngine._ffmpegAvailable, // null = henüz test ediliyor
            encoders: TranscodeEngine._encoderSupport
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
        playback: playbackView(),
        recording: recorder.status(),
        slideshow: SlideShow.status(),
        favoritesVersion: favorites.version,
        sleep: sleepState()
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
    getPlayback: () => AppState.currentPlayback,
    positionOf: (pb) => playbackPosition(pb)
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
            hint: ytCast.status.available === false ? 'SunGate klasöründeki YouTube_Yansitma_Kur.bat dosyasını çalıştırıp SunGate\'i yeniden başlatın.' : 'Ayarlar\'dan "YouTube yansıtma"yı açın.'
        });
    }
    if (req.body && req.body.on === false) ytCast.stopPairing(); else ytCast.startPairing();
    res.json({ success: true, ytcast: ytCast.view() });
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
    if (err && err.type === 'entity.parse.failed') {
        return sendError(res, 400, 'İstek gövdesi okunamadı (geçersiz JSON).', { code: 'BAD_JSON', detail: err.message });
    }
    handleError(res, err, contextOf(req));
});

// ─── Sunucuyu Başlat ───
const server = app.listen(PORT, () => {
    // Şifreleme motorunu doğrula
    const cryptoOk = Crypto.selfTest();

    Logger.success('SERVER', `
  ╔═══════════════════════════════════════════════╗
  ║                                               ║
  ║   🚀  SunGate Cast Sunucusu Çalışıyor!       ║
  ║                                               ║
  ║   🌐  http://localhost:${PORT}                  ║
  ║   📺  Hedef: Sungate VIP Star Plus HD         ║
  ║   🔌  Mod: TELEFON BAĞLANTISIZ (Dinamik XOR)  ║
  ║   🎮  Kumanda: ${Object.keys(NetworkUtils.IR_COMMANDS).length} IR komutu hazır              ║
  ║   🔐  Crypto: ${cryptoOk ? '✅ Sağlıklı' : '❌ HATALI!'}                        ║
  ║                                               ║
  ╚═══════════════════════════════════════════════╝
  📱  Telefondan açmak için: http://${NetworkUtils.getLocalIp(ConfigManager.get('defaultTvIp') || null)}:${PORT}
  `);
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
process.on('SIGINT', () => {
    Logger.warn('SERVER', '🛑 Kapatılma sinyali alındı (CTRL+C). Açık bağlantılar koparılıyor...');
    try { saveResume(); resumeStore.saveNow(); } catch (e) { }
    // server.close() açık kalan video stream bağlantılarının bitmesini bekler.
    // Video uzun bir dosya olduğu için bu işlem sonsuza kadar sürebilir.
    // Bu yüzden direkt force exit atıyoruz:
    process.exit(0);
});

// ─── Yakalanamayan Hata Güvenlik Ağı ───
process.on('uncaughtException', (err) => {
    Logger.error('SERVER', `⚠️ Yakalanamayan hata: ${err.message}`, err);
});

process.on('unhandledRejection', (reason) => {
    Logger.error('SERVER', `⚠️ İşlenmemiş Promise hatası: ${reason}`);
});

