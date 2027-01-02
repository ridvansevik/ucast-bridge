/**
 * YouTube, Twitch, X… ve yt-dlp'nin tanıdığı siteler. yt-dlp akış adreslerini verir, FFmpeg
 * bunları TV'ye uygun hale getirir. Kayıtlı video VOD olarak (sarılabilir), canlı yayın sürekli
 * akış olarak gider.
 */
const { SourceResolver, castError } = require('./SourceResolver');

const REFRESH_TIMEOUT_MS = 25000; // oynatırken: TV parçayı en çok 60 sn bekler

class MediaSiteSource extends SourceResolver {
    /** Görüntü ya da ses adresi ölü mü: HTTP kodu, değilse 0 */
    async deadStatus(streams, referer) {
        const { streamCheck } = this.env;
        if (!streamCheck) return 0;
        const s = await Promise.all([streams.video, streams.audio].filter(Boolean).map(u => streamCheck.dead(u, { referer })));
        return s.find(Boolean) || 0;
    }

    /**
     * yt-dlp bazen baştan ölü adres verir (YouTube'da HTTP 403): gönderilmeden bakılır, ölüyse yeniden alınır.
     * YouTube'da en çok üç kez (ölçümde ilk adreslerin yaklaşık üçte biri ölüydü), başka sitede bir kez (orada ret çoğu zaman sitenin kendi korumasıdır).
     * @returns {Promise<{ streams: object, dead: number }>} dead: son adres de ölüyse HTTP kodu
     */
    async openable(streams, pageUrl, { referer, maxHeight }) {
        const { mediaExtractor, logger: Logger } = this.env;
        let dead = await this.deadStatus(streams, referer);
        const tries = /googlevideo\.com/i.test(streams.video) ? 3 : 1;
        for (let i = 1; dead && i <= tries; i++) {
            Logger.warn('EXTRACTOR', `Site çalışmayan bir video adresi verdi (HTTP ${dead}); yeni adres alınıyor (${i}/${tries})…`);
            let next;
            try { next = await mediaExtractor.resolve(pageUrl, { referer, maxHeight, fresh: true }); } catch (e) { break; }
            streams = next;
            dead = await this.deadStatus(streams, referer);
            if (!dead) Logger.success('EXTRACTOR', '✅ Yeni adres çalışıyor.');
        }
        return { streams, dead };
    }

    /**
     * Oynatırken adres geçersiz olunca (uzun duraklatma) yenisi: { video, audio }; alınamazsa null.
     * live: canlı yayındı. Site artık canlı demiyorsa { ended: true } (yeni adres kayıttır, en baştan oynardı)
     */
    async refreshed(pageUrl, { referer, maxHeight, copy, audio, live = false }) {
        const { mediaExtractor, MediaInfo, logger: Logger } = this.env;
        try {
            const s = await mediaExtractor.resolve(pageUrl, { referer, maxHeight, fresh: true, timeoutMs: REFRESH_TIMEOUT_MS });
            if (live && !s.isLive) return { ended: true };
            // Yayın aynı düzende sürmeli: görüntü kopyalanıyorsa yenisi de kopyalanabilmeli, ses yine ayrı / birleşik olmalı
            if (!!s.audio !== audio) return null;
            if (copy && !MediaInfo.remoteCopyOk(s, this.env.deviceCaps ? this.env.deviceCaps() : {})) return null;
            return { video: this.fast(s.video, referer), audio: this.fast(s.audio, referer) };
        } catch (e) {
            Logger.warn('EXTRACTOR', 'Yeni video adresi alınamadı.');
            return null;
        }
    }

    /** YouTube dosyası FFmpeg'e aracı üzerinden verilir (src/RangeRelay.js: site tek parça isteği yavaşlatıyor) */
    fast(url, referer) {
        const { rangeRelay } = this.env;
        return url && rangeRelay ? rangeRelay.wrap(url, { referer }) : url;
    }

    async resolve(job) {
        const { mediaExtractor, logger: Logger, HlsTools, MediaInfo, explainedError } = this.env;
        const { referer, localIp, targetHeight, preset, maxrate, bufsize, encoder, dialogBoost, audioDelay,
            localSubtitlePath, imageSubIndex, subSize, subStyle, subDelay } = job;
        try {
            const pageUrl = job.videoUrl;
            const { streams, dead } = await this.openable(job.preStreams || await mediaExtractor.resolve(pageUrl, { referer, maxHeight: targetHeight }),
                pageUrl, { referer, maxHeight: targetHeight });
            // Canlı yayın mı (Twitch, YouTube canlı)? Canlıda "dakikadan başlat" olmaz: FFmpeg o kadar süre bekler.
            let mediaLive = !!streams.isLive;
            if (!mediaLive && !streams.audio && /\.m3u8(\?|$)/i.test(streams.video)) {
                try { mediaLive = (await HlsTools.resolve(streams.video, { maxHeight: 4320, referer })).isLive; } catch (e) { }
            }
            if (mediaLive) {
                job.startTime = 0;
                // Canlı yayın (X/Twitter, Twitch, YouTube): tek adresli akış kaydedilebilir
                if (!streams.audio) { job.recordSource = streams.video; job.recordReferer = referer; }
                Logger.info('SERVER', `🔴 Canlı yayın${streams.audioOnly ? ' (sadece ses: TV\'de ses dalgası görünecek)' : ''}: kopmalarda kendiliğinden yeniden bağlanılır.`);
            }
            job.seekable = !mediaLive;
            if (!job.title) job.title = streams.title || 'Desteklenen Medya Yayını';
            if (!(Number(job.duration) > 0) && streams.duration) job.duration = streams.duration;
            const mediaData = {
                type: 'youtube',
                video: mediaLive ? streams.video : this.fast(streams.video, referer),
                audio: mediaLive ? streams.audio : this.fast(streams.audio, referer),
                isLive: mediaLive,
                audioOnly: !!streams.audioOnly,
                referer: /^https?:\/\//i.test(referer || '') ? referer : undefined,
                subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
                subDelay,
                encoder,
                dialogBoost,
                audioDelay,
                startTime: job.startTime,
                height: targetHeight,
                preset, maxrate, bufsize,
                title: job.title
            };
            job.syncSource = { input: streams.video, audio: streams.audio, referer: mediaData.referer };
            // Canlı yayında yt-dlp görüntü biçimini bilmiyorsa (X'te hep böyle) akış kendisi okunur: H.264 ise kopyalanabilir
            if (mediaLive && !streams.vcodec && !streams.audio && !streams.audioOnly && !localSubtitlePath && imageSubIndex === undefined
                && /^https?:\/\//i.test(streams.video) && MediaInfo.remoteVideoFormat) {
                const f = await MediaInfo.remoteVideoFormat(streams.video, { referer: mediaData.referer });
                // Seçilen kaliteden büyükse (yt-dlp tek boy bulup onu almış olabilir) kopyalanmaz, küçültülür
                if (f.vcodec && !(Number(targetHeight) > 0 && f.height > Number(targetHeight))) Object.assign(streams, f);
            }
            // Canlı yayın takibi: yayınlar aynı TV bağlantısında art arda değişebilsin diye görüntü hep aynı boyut ve
            // kare hızında kodlanır (kopyalanmaz). Boyutu değişen akış ortasında kutunun kod çözücüsü bozulabilir.
            if (job.seamless && mediaLive) {
                const h = Number(targetHeight) > 0 ? Math.min(Number(targetHeight), 1080) : 720;
                mediaData.fixedFrame = { w: Math.round((h * 16) / 9 / 2) * 2, h, fps: 30 };
            }
            // Anahtar kareler (görüntü kopyalanırsa): sarınca ses görüntüyle birlikte başlasın. Diğer ölçümlerle aynı anda okunur
            const { segmentIndex } = this.env;
            const keyframes = !mediaLive && streams.audio && Number(job.duration) > 30 && segmentIndex && !/\.m3u8(\?|$)/i.test(streams.video)
                ? segmentIndex.remoteKeyframes(mediaData.video) : null;
            // Gömülü siyah şeritler (eski filmler). Anahtar sayfa adresi: yt-dlp'nin verdiği adres her seferinde değişir
            if (!mediaLive && !streams.audioOnly) {
                mediaData.crop = await this.cropFor(job, mediaData.video, { duration: Number(job.duration), key: `${job.videoUrl}|${targetHeight}`, referer: mediaData.referer });
            }
            // Kutunun açabildiği H.264 ise görüntü kopyalanır (altyazı yazılmayacaksa)
            if (!mediaData.fixedFrame && !mediaData.crop && !localSubtitlePath && imageSubIndex === undefined && !streams.audioOnly && MediaInfo.remoteCopyOk(streams, this.env.deviceCaps ? this.env.deviceCaps() : {})) {
                mediaData.videoCopy = true;
                mediaData.keyframes = await keyframes;
                Logger.info('SERVER', `🎞️ Görüntü kopyalanacak (${streams.vcodec}, ${streams.height}p): yeniden kodlama yok.`);
            }
            // Kaynağın kare hızı (60 kare 30'a düzenli iner) ve maç / spor için akıcı canlı yayın (cihaz testi)
            if (Number(streams.fps) > 0) mediaData.sourceFps = Number(streams.fps);
            if (!streams.audioOnly && !mediaData.fixedFrame && this.smoothLive(mediaLive, targetHeight)) mediaData.smoothLive = true;
            if (!mediaData.audio) await this.probeLive(mediaData);
            mediaData.refresh = () => this.refreshed(pageUrl, { referer, maxHeight: targetHeight, copy: !!mediaData.videoCopy, audio: !!mediaData.audio, live: !!streams.isLive });
            // Film/kayıtlı video: baştan tam liste (TV kumandasıyla sarılabilir)
            if (!mediaLive && Number(job.duration) > 30) {
                if (await this.tryVod(job, { ...mediaData, isLive: false }, Number(job.duration))) {
                    Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${job.videoUrl}`);
                }
            }
            // Adres ölü, film de hazırlanamadı: TV'ye siyah ekran göndermek yerine söylenir
            if (dead && !job.vodStarted && !mediaLive && Number(job.duration) > 30) {
                throw castError(502, `Site bu videoyu vermedi (HTTP ${dead}).`, {
                    code: 'STREAM_DENIED', hint: 'Biraz sonra yeniden deneyin. Sürerse Islemler.bat › "YouTube motorunu güncelle" ile yt-dlp\'yi güncelleyin.'
                });
            }
            if (!job.vodStarted) {
                job.videoUrl = this.pipeUrl(mediaData, localIp);
                // TV zaten aynı boyutta kodlanan bir canlı yayını okuyorsa: kaynak o bağlantıda değiştirilir (TV'ye komut yok)
                const Engine = this.env.transcodeEngine && this.env.transcodeEngine.constructor;
                if (mediaData.fixedFrame && Engine && typeof Engine.swapLive === 'function') job.swapped = Engine.swapLive(mediaData);
                Logger.success('SERVER', `✅ Medya Proxy linki oluşturuldu: ${job.videoUrl}`);
            }
        } catch (e) {
            throw e && e.code === 'STREAM_DENIED' ? e : explainedError(e, 'ytdlp', 'EXTRACTOR');
        }
    }
}

module.exports = { MediaSiteSource };
