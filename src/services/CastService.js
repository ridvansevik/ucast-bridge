/**
 * CastService — "bu videoyu TV'de aç" isteğinin tek girişi.
 *
 * Panel (POST /api/cast), zamanlı yayın, dakikaya git, altyazı hizalama ve otomatik sonraki bölüm
 * aynı yolu kullanır. Eskiden bunlar /api/cast'i loopback HTTP ile çağırıyordu; artık doğrudan
 * `castService.cast(istek)` çağırırlar.
 *
 * İki aşama:
 *   1. normalize(body, { foreign })  İsteği okur ve doğrular. Saf: ağ, dosya ve TV yok (test edilir).
 *      Başka siteden (eklenti, yer imi) gelen istek için güvenlik kuralları da buradadır.
 *   2. deliver(request)               Kaynağı çözer (YouTube / sayfa / torrent / HLS / dosya), FFmpeg
 *      kararını verir, TV'ye gönderir, oynatma durumunu başlatır. Bugün server.js'deki gönderme
 *      hattıdır ve dışarıdan verilir; sonraki dilimlerde kaynak türü başına sınıflara bölünecek.
 *
 * Hatalar her zaman AppError olarak çıkar (durum, kod, ipucu). Beklenmeyen bir hata `explain`
 * ile açıklanıp AppError'a çevrilir; böylece HTTP ucu da doğrudan çağıranlar da aynı bilgiyi alır.
 */
const { AppError } = require('../core/AppError');
const { isInternetShare } = require('../Security');
const { MODES: CROP_MODES } = require('../BlackBars');

const STREAM_TYPES = ['hls', 'dash', 'file', 'page'];
const SUB_STYLES = ['outline', 'box', 'yellow'];
const isWebUrlDefault = (u) => typeof u === 'string' && /^https?:\/\/\S/i.test(u.trim());

/** Saniye → "1:05:30" / "0:40" */
function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s2 = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}

class CastService {
    /**
     * @param {{
     *   deliver: (request: object) => Promise<object>,
     *   config: { get(k: string): any },
     *   resume?: { get(key: string): ({ pos: number, title?: string }|null) },
     *   explain?: (err: any, context: string) => AppError,
     *   isWebUrl?: (u: string) => boolean,
     *   logger?: object
     * }} deps
     */
    constructor({ deliver, config, resume = null, explain = null, isWebUrl = isWebUrlDefault, logger = console }) {
        if (typeof deliver !== 'function') throw new TypeError('CastService: deliver gerekli');
        this.deliver = deliver;
        this.config = config;
        this.resume = resume;
        this.explain = explain || ((err) => new AppError('ERROR', err && err.message ? err.message : String(err), { status: 500 }));
        this.isWebUrl = isWebUrl;
        this.logger = logger;
    }

    /**
     * Videoyu TV'de açar.
     * @param {object} body  /api/cast gövdesiyle aynı alanlar (videoUrl, title, tvIp, startTime, subtitleUrl…)
     * @param {{ foreign?: boolean, origin?: string }} [opts] foreign: başka bir siteden gelen istek
     * @returns {Promise<object>} /api/cast'in başarılı JSON cevabı
     * @throws {AppError}
     */
    async cast(body, opts = {}) {
        try {
            return await this.deliver(this.normalize(body, opts));
        } catch (e) {
            if (e instanceof AppError) throw e;
            throw this.explain(e, 'cast');
        }
    }

    /**
     * İsteği okur, varsayılanları ayarlardan tamamlar, geçersiz değerleri ayıklar.
     * `castRequest`: isteğin (dönüştürülmeden önceki) hali — "dakikaya git" bunu yeniden gönderir.
     * @throws {AppError} BAD_INPUT, CROSS_ORIGIN
     */
    normalize(body, { foreign = false, origin = '' } = {}) {
        const b = body && typeof body === 'object' ? body : {};
        let { videoUrl, subtitleUrl, subtitleTrack, subSize, subStyle, dialogBoost, audioDelay, audioIndex, subDelay, encoder, startTime, duration, title, tvIp, useFfmpeg, quality, preset = 'veryfast', referer, mode, streamType } = b;
        // Eklentinin içeriğe bakarak bildirdiği akış türü (adresten anlaşılamayan durumlar için)
        if (!STREAM_TYPES.includes(streamType)) streamType = undefined;
        // Tarayıcı eklentisi: videonun istendiği alan adlarına tarayıcının gönderdiği başlıklar (çerez, Referer…)
        const browserHeaders = b.browserHeaders && typeof b.browserHeaders === 'object' ? b.browserHeaders : null;
        // Çok dilli yayın: istenen ses dili ("orig" = dublaj olmayan) ve eklentinin bulduğu ses kaynağı
        let audioLang = typeof b.audioLang === 'string' ? b.audioLang.trim().toLowerCase() : '';
        if (!/^(orig|[a-z]{2,3}(-[a-z]{2,4})?)$/.test(audioLang)) audioLang = '';
        const audioUrl = typeof b.audioUrl === 'string' && this.isWebUrl(b.audioUrl.trim()) ? b.audioUrl.trim() : '';
        // Otomatik hizalamanın bulduğu kare hızı farkı (ör. 25 fps sürümün altyazısı 23,976 fps filmde)
        let subRate = Number(b.subRate);
        if (!(subRate >= 0.9 && subRate <= 1.1)) subRate = 1;
        // Eklentinin sayfadan yakaladığı altyazı metni (adresi süreli/korumalı olabildiği için metnin kendisi)
        const subtitleData = typeof b.subtitleData === 'string' && b.subtitleData.trim() && b.subtitleData.length <= 3 * 1048576 ? b.subtitleData : '';

        // Ayarlardaki varsayılanlar
        if (useFfmpeg === undefined) useFfmpeg = this.config.get('useFfmpeg');
        if (!quality) quality = this.config.get('defaultQuality');
        if (!encoder) encoder = this.config.get('defaultEncoder');
        if (!mode) mode = this.config.get('defaultMode');
        // Metin olmayan değerler (sayı, dizi…) sonraki .trim()/.includes() çağrılarını çökertmesin
        tvIp = typeof tvIp === 'string' ? tvIp.trim() : '';
        if (videoUrl !== undefined && typeof videoUrl !== 'string') throw new AppError('BAD_INPUT', 'Video linki metin olmalı.');
        if (typeof videoUrl === 'string') videoUrl = videoUrl.trim();
        if (typeof subtitleUrl !== 'string') subtitleUrl = undefined;
        // IPTV listesi / altyazı adresi internetteki bir ağ klasörünü gösterebilir: Windows bağlanırken oturum özetini yollar
        if (isInternetShare(videoUrl) || isInternetShare(subtitleUrl)) {
            this.logger.warn('SECURITY', '⛔ İnternetteki bir ağ klasöründen video / altyazı açılmak istendi, engellendi.');
            throw new AppError('REMOTE_PATH', 'İnternetteki bir ağ klasörü açılamaz.', { status: 403, hint: 'Yalnız bu bilgisayardaki ve ev ağındaki klasörler açılabilir.' });
        }
        // Başka bir siteden (yer imi / eklenti / herhangi bir sayfa) gelen istek sadece internet linki
        // gönderebilir. Aksi halde ziyaret edilen bir site bilgisayardaki dosyaları TV'de açtırabilir
        // ya da kayıtlı TV adresini değiştirebilirdi.
        if (foreign) {
            if (videoUrl !== undefined && !this.isWebUrl(videoUrl)) {
                this.logger.warn('SECURITY', `⛔ Başka siteden yerel dosya/geçersiz link gönderme denemesi engellendi (${String(origin || 'eklenti').slice(0, 80)})`);
                throw new AppError('CROSS_ORIGIN', 'Başka sitelerden sadece internet linki (http/https) gönderilebilir.', { status: 403, hint: 'Bilgisayardaki dosyaları SunGate panelinden açın.' });
            }
            if (subtitleUrl !== undefined && subtitleUrl !== '' && !this.isWebUrl(subtitleUrl)) subtitleUrl = undefined;
            tvIp = ''; // kayıtlı TV adresi başka sitelerden değiştirilemez
        }
        dialogBoost = dialogBoost === true;
        // Ses kayması (sn, ±10): ses görüntüden önce/sonra geliyorsa
        audioDelay = Number(audioDelay);
        if (!(Number.isFinite(audioDelay) && Math.abs(audioDelay) <= 10)) audioDelay = 0;
        audioDelay = Math.round(audioDelay * 100) / 100;
        if (!SUB_STYLES.includes(subStyle)) subStyle = 'outline';
        // Siyah şeritler: 'auto' | 'fill' (ekranı doldur) | 'off'; verilmediyse ayardaki
        const crop = CROP_MODES.includes(b.crop) ? b.crop : undefined;
        const castRequest = {
            videoUrl, subtitleUrl, subtitleTrack, subSize, subStyle, dialogBoost, audioDelay, audioIndex, subDelay, duration, title, quality, preset, referer, streamType, crop,
            audioLang: audioLang || undefined, audioUrl: audioUrl || undefined, subtitleData: subtitleData || undefined,
            subRate: subRate !== 1 ? subRate : undefined,
            // Ayarlardan tamamlanmamış hali: yeniden gönderilirken o anki ayar geçerli olsun
            encoder: b.encoder, mode: b.mode, useFfmpeg: b.useFfmpeg
        };
        // Başlangıç saniyesi (videoyu ortasından başlatma). Geçersiz/aşırı değerler yok sayılır.
        startTime = Number(startTime);
        if (!(startTime > 0 && startTime < 24 * 3600)) startTime = 0;
        // "Kaldığın yerden devam": başlangıç verilmediyse kayıtlı konumdan, 5 sn geriden başla
        let resumedFrom = 0;
        if (!startTime && b.resume === true && typeof videoUrl === 'string' && this.resume) {
            const r = this.resume.get(videoUrl);
            if (r) {
                startTime = resumedFrom = Math.max(0, r.pos - 5);
                this.logger.info('RESUME', `⏯️ Kaldığın yerden devam: ${fmtClock(startTime)} — ${r.title || videoUrl}`);
            }
        }
        startTime = Math.floor(startTime);
        return {
            videoUrl, subtitleUrl, subtitleTrack, subSize, subStyle, dialogBoost, audioDelay, audioIndex, subDelay, encoder,
            startTime, duration, title, tvIp, useFfmpeg, quality, preset, referer, mode, streamType,
            audioLang, audioUrl, subRate, crop, subtitleData, browserHeaders, fromBrowser: !!browserHeaders,
            resumedFrom, castRequest,
            // Canlı yayın takibi: yeni canlı yayın TV'ye yeni komut gönderilmeden açık bağlantıda değiştirilir
            // (TV'de bilgi çubuğu açılmaz). Görüntü hep aynı boyutta kodlanır (kaynaklar arası geçişte kutu bozulmasın).
            seamless: b.seamless === true
        };
    }
}

module.exports = { CastService };
