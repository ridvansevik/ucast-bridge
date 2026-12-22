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
 *           cropMode (siyah şerit: 'auto' | 'fill' | 'off'), encoder, preset, localIp, fromBrowser, preStreams (yt-dlp'nin önceden çözdüğü akışlar)
 *   çıktı:  videoUrl (TV'nin açacağı adres), seekable, vodStarted, recordSource / recordReferer,
 *           cropped (şeritler kırpıldı mı), syncSource (altyazı hizalaması için ses kaynağı), localPlan / localInfo (yerel dosya)
 *
 * Kullanıcı hataları AppError olarak fırlatılır (castError).
 *
 * Bağımlılıklar (`env`) dışarıdan verilir; testte sahteleri takılır:
 *   mediaExtractor, videoSniffer, transcodeEngine, proxyManager, hlsBridge, vod (VodService),
 *   config, logger, port, explainError, explainedError, qualityParams, localFileUrl, fmtClock,
 *   isPrivateHost, HlsTools, MediaInfo
 */
const { AppError } = require('../../core/AppError');
const DeviceProfile = require('../../DeviceProfile');
const BlackBars = require('../../BlackBars');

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

    /** Canlı yayın 50/60 kare (akıcı) gidebilir mi: cihaz testinde TV 720p 50 kareyi (1080p'de 60 kareyi) açtıysa */
    smoothLive(isLive, height) {
        if (!isLive || !this.env.deviceCaps) return false;
        try { return DeviceProfile.smoothLive(this.env.deviceCaps(), height); } catch (e) { return false; }
    }

    /**
     * Canlı yayın dönüştürülecekse kaynağın görüntüsüne bir kez bakılır (~0,2 sn): kare hızı (bilinmiyorsa) ve akıcı
     * yayında geçmeli mi (1080i: alan alan 50 kare olur). Kare hızı bilinmeyen 50 karelik kanal 30'a düzensiz iniyordu
     * (takılma); bilinince 25'e düzenli iner. Okunamazsa geçmeli sayılmaz (kareler çoğaltılmasın).
     */
    async probeLive(data) {
        const { MediaInfo, logger: Logger } = this.env;
        if (!data.isLive || data.videoCopy || data.audioOnly || !MediaInfo.remoteVideoFormat || !/^https?:\/\//i.test(String(data.video || ''))) return;
        if (!data.smoothLive && Number(data.sourceFps) > 0) return;
        const isHls = !!data.isHls || /m3u8/i.test(data.video);
        const f = await MediaInfo.remoteVideoFormat(data.video, { referer: data.referer, isHls, timeoutMs: 6000 });
        data.interlaced = f.interlaced === true;
        if (!(Number(data.sourceFps) > 0) && f.fps > 0) data.sourceFps = f.fps;
        if (!data.smoothLive) return;
        const out = data.interlaced ? Math.round(f.fps * 2) || 50 : Math.round(f.fps) || 0;
        Logger.info('SERVER', `⚽ Akıcı canlı yayın: ${data.interlaced ? `geçmeli kaynak (${f.height || '?'}i) alan alan açılacak` : 'kaynağın kare hızı korunacak'}${out ? `, TV'ye ${out} kare` : ''}.`);
    }

    /**
     * Görüntüye gömülü siyah şeritler kırpılacaksa kırpma alanı, yoksa null. Ölçülemeyen film olduğu gibi gider.
     * Resim altyazıda (Blu-ray PGS) kırpılmaz: o altyazılar çoğu zaman alttaki şeride yazılır, kesilirdi.
     */
    async cropFor(job, input, opts) {
        const { blackBars, logger: Logger } = this.env;
        const mode = job.cropMode || 'auto';
        if (!blackBars || mode === 'off' || job.imageSubIndex !== undefined) return null;
        try {
            const c = BlackBars.plan(await blackBars.analyze(input, { ...opts, mode }), mode);
            if (!c) return null;
            job.cropped = true;
            Logger.info('CROP', `🔲 ${mode === 'fill' ? 'Ekranı doldur' : 'Siyah şeritler kırpılıyor'}: görüntünün ${c.w}x${c.h} bölümü gösterilecek.`);
            return c;
        } catch (e) {
            Logger.warn('CROP', `Siyah şeritler ölçülemedi: ${e.message}`);
            return null;
        }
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
