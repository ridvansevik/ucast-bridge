/**
 * SourceResolver — gönderilen bağlantının TV'nin açabileceği bir adrese çevrilmesi.
 *
 * Her kaynak türü ayrı bir sınıftır:
 *   MediaSiteSource  YouTube, Twitch, X… ve yt-dlp'nin tanıdığı siteler (src/MediaExtractor.js)
 *   PageSource       yt-dlp'nin tanımadığı web sayfası: görünmez tarayıcı videoyu arar (src/VideoSniffer.js)
 *   DirectSource     doğrudan video: HLS (.m3u8), DASH, MP4, IPTV akışı veya bilgisayardaki dosya
 *
 * Gönderme hattı (server.js `deliverCast`) bir "iş" nesnesi hazırlar, türü seçer ve `resolve(job)`
 * çağırır. Çözücü işi yerinde günceller:
 *   girdi:  videoUrl, title, duration, startTime, referer, streamType, useFfmpeg, mode, kalite
 *           (targetHeight, maxrate, bufsize), altyazı (localSubtitlePath, imageSubIndex, subSize,
 *           subStyle, subDelay), ses (audioIndex, audioUrl, audioLang, dialogBoost, audioDelay),
 *           encoder, preset, localIp, fromBrowser, preStreams (yt-dlp'nin önceden çözdüğü akışlar)
 *   çıktı:  videoUrl (TV'nin açacağı adres), seekable, vodStarted, recordSource / recordReferer,
 *           syncSource (altyazı hizalaması için ses kaynağı), localPlan / localInfo (yerel dosya)
 *
 * Kullanıcı hataları AppError olarak fırlatılır (castError).
 *
 * Bağımlılıklar (`env`) dışarıdan verilir; testte sahteleri takılır:
 *   mediaExtractor, videoSniffer, transcodeEngine, proxyManager, hlsBridge, vod (VodService),
 *   config, logger, port, explainError, explainedError, qualityParams, localFileUrl, fmtClock,
 *   isPrivateHost, HlsTools, MediaInfo
 */
const { AppError } = require('../../core/AppError');

/** Sürekli akışın (pipe) proxy adı: TV http://…/proxy/stream.ts açar */
const STATIC_STREAM_ID = 'stream.ts';

/** Kullanıcıya gösterilecek hata (HTTP ucu bunu JSON'a çevirir) */
function castError(status, message, extra = {}) {
    return new AppError(extra.code || 'ERROR', message, { status, hint: extra.hint, detail: extra.detail });
}

class SourceResolver {
    /** @param {object} env bağımlılıklar (bkz. dosya başı) */
    constructor(env) {
        if (new.target === SourceResolver) throw new TypeError('SourceResolver doğrudan kullanılmaz; türetin.');
        this.env = env;
    }

    /** Kaynak türünün adı (günlük ve test için) */
    get kind() { return this.constructor.name; }

    /** @param {object} job  @returns {Promise<void>} job yerinde güncellenir */
    async resolve(job) { // eslint-disable-line no-unused-vars
        throw new Error(`${this.kind}.resolve() yazılmamış`);
    }

    /** FFmpeg verisini sürekli akış (pipe) olarak yayına koyar, TV adresini döndürür */
    pipeUrl(data, localIp) {
        this.env.proxyManager.store(STATIC_STREAM_ID, data);
        return `http://${localIp}:${this.env.port}/proxy/${STATIC_STREAM_ID}`;
    }

    /**
     * Film (canlı değil, süresi belli) ise VOD olarak başlatmayı dener. Başarılıysa işi günceller
     * (adres, başlangıç parçası) ve oturumu döndürür; olmazsa null (çağıran sürekli akışa düşer).
     */
    async tryVod(job, data, len, { localPath = null, fallbackNote } = {}) {
        const v = await this.env.vod.tryStart(data, { duration: len, startTime: job.startTime, localPath, localIp: job.localIp }, fallbackNote);
        if (!v) return null;
        job.vodStarted = v.session;
        job.videoUrl = v.url;
        job.startTime = v.session.startSec; // parça başına yuvarlandı: konum tahmini doğru başlasın
        return v.session;
    }
}

module.exports = { SourceResolver, castError, STATIC_STREAM_ID };
