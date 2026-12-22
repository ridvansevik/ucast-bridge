/**
 * yt-dlp'nin tanımadığı web sayfası: görünmez tarayıcı (bot) sayfayı açıp videonun asıl adresini
 * yakalar. Bulunan video HTTPS / bağlantı korumalı olabildiği için her zaman FFmpeg'den geçer.
 */
const { SourceResolver, castError } = require('./SourceResolver');

class PageSource extends SourceResolver {
    async resolve(job) {
        const { videoSniffer, transcodeEngine, vod, logger: Logger, HlsTools } = this.env;
        const { referer, localIp, targetHeight, preset, maxrate, bufsize, encoder, audioIndex, dialogBoost, audioDelay,
            localSubtitlePath, imageSubIndex, subSize, subStyle, subDelay } = job;
        Logger.info('SERVER', '🕵️‍♂️ Web sitesi algılandı! Bot tarayıcı (Puppeteer) sayfaya sızıyor...');
        // Oynatıcı sayfası genelde sadece ana siteden açılınca çalışır → ana sayfayı referer ver
        const pageUrl = job.videoUrl;
        const sniffed = await videoSniffer.sniff(pageUrl, undefined, referer);
        const sniffedUrl = sniffed && sniffed.url;
        // Videoyu isteyen pencerenin (gömülü oynatıcı) adresi: bağlantı korumalı yayınlar bunu bekler
        const sniffReferer = (sniffed && sniffed.referer) || pageUrl;

        if (!sniffedUrl) {
            Logger.error('SERVER', '❌ Bot sayfadan video çıkaramadı.');
            throw castError(422, 'Sayfada oynatılabilir video bulunamadı.', {
                code: 'SNIFF_NOT_FOUND',
                hint: 'Hem yt-dlp hem görünmez tarayıcı denendi. Video kopya korumalı (DRM) olabilir, oynatmak için giriş/tıklama gerektiriyor olabilir ya da site otomatik erişimi engelliyor olabilir. Videoyu tarayıcıda başlatıp eklentinin bulduğu kaynağı (veya Tanılama\'yı) deneyin.'
            });
        }

        if (!job.title) job.title = 'SunGate Web Caster';
        let source = sniffedUrl, sniffLive = false, sniffDuration = 0;
        if (sniffed.kind === 'hls' || /\.m3u8(\?|$)/i.test(sniffedUrl)) {
            try {
                const info = await HlsTools.resolve(sniffedUrl, { maxHeight: targetHeight, referer: sniffReferer });
                source = info.variantUrl; sniffLive = info.isLive; sniffDuration = info.duration || 0;
            } catch (e) { Logger.warn('SERVER', `Bulunan HLS listesi incelenemedi: ${e.message}`); }
        }
        if (sniffLive) { job.recordSource = sniffedUrl; job.recordReferer = sniffReferer; job.startTime = 0; }
        job.seekable = !sniffLive;
        Logger.info('SERVER', '🛠️ Bulunan video FFMPEG ile TV\'ye hazırlanıyor...');
        transcodeEngine.stopHls();
        vod.stop();
        const sniffData = {
            type: 'generic_ffmpeg',
            video: source,
            isHls: sniffed.kind === 'hls',
            isLive: sniffLive,
            referer: sniffReferer,
            subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
            subDelay,
            encoder,
            audioIndex,
            dialogBoost,
            audioDelay,
            startTime: job.startTime,
            duration: job.duration,
            height: targetHeight,
            preset, maxrate, bufsize,
            title: job.title
        };
        job.syncSource = {
            input: sniffData.video, referer: sniffData.referer, isHls: sniffData.isHls,
            audioIndex: Number.isInteger(Number(audioIndex)) && audioIndex !== '' && audioIndex !== null ? Number(audioIndex) : undefined
        };
        const filmLen = Number(job.duration) > 0 ? Number(job.duration) : sniffDuration;
        if (!sniffLive && job.cropMode === 'fill') sniffData.crop = await this.cropFor(job, source, { duration: filmLen, key: `${pageUrl}|${targetHeight}`, referer: sniffReferer });
        if (!sniffLive && filmLen > 30) {
            if (await this.tryVod(job, sniffData, filmLen)) {
                if (!(Number(job.duration) > 0)) job.duration = filmLen;
                Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${job.videoUrl}`);
            }
        }
        if (!job.vodStarted) job.videoUrl = this.pipeUrl(sniffData, localIp);
    }
}

module.exports = { PageSource };
