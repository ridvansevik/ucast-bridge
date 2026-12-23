/**
 * VodService — TV'ye parça parça (VOD) giden filmin oturumu.
 *
 * Film (süresi belli, canlı değil) TV'ye baştan tam uzunlukta bir liste olarak gider; parçalar TV
 * istedikçe hazırlanır (src/VodHls.js). Aynı anda tek film oturumu olur: yenisi başlarken eskisi
 * durdurulur. Eskiden bu oturum server.js'de değiştirilebilir bir değişkendi (`vodSession`).
 *
 * Kullananlar: gönderme hattı (start), dakikaya git (hızlı yol), kumanda / uyku (stop), oynatma
 * durumu (konum sınırı), /vod/* uçları (src/routes/VodRoutes.js).
 */
const fs = require('fs');

class VodService {
    /**
     * @param {{
     *   Session: typeof import('../VodHls').VodSession,
     *   engine: object,                          TranscodeEngine (getHlsDir)
     *   port: number|string,
     *   beforeStart?: () => void,                yeni film başlamadan önce (eski HLS / pipe akışını durdur)
     *   keyframes?: (file: string) => Promise<number[]|null>,
     *   onSeek?: (session: object, sec: number) => void,   TV kendi kumandasıyla sardı
     *   keyframeWaitMs?: number,
 *   relayStats?: () => { waits: number, recovered: number, failed: number },   film aracısının sayaçları (film sonu özeti)
     *   logger?: object
     * }} deps
     */
    constructor({ Session, engine, port, beforeStart = () => {}, keyframes = async () => null, onSeek = () => {}, keyframeWaitMs = 4000, logger = console, relayStats = null }) {
        this.Session = Session;
        this.engine = engine;
        this.port = port;
        this.beforeStart = beforeStart;
        this.keyframes = keyframes;
        this.onSeek = onSeek;
        this.keyframeWaitMs = keyframeWaitMs;
        this.logger = logger;
        this.relayStats = relayStats;
        /** @type {import('../VodHls').VodSession|null} */
        this._session = null;
    }

    /** Şu anki film oturumu (yoksa null) */
    get current() { return this._session; }

    /** Bu kimlikteki oturum hâlâ geçerliyse onu döndürür (/vod/:id/… uçları) */
    get(id) {
        const s = this._session;
        return s && s.id === id ? s : null;
    }

    /** Oynatılan yayın bu film oturumuna mı ait? */
    owns(pb) {
        return !!(pb && pb.vodId && this._session && this._session.id === pb.vodId);
    }

    /** Oynatma konumu bunun ilerisinde olamaz (TV'nin en son istediği parçanın sonu); bilinmiyorsa null */
    positionLimit(pb) {
        return this.owns(pb) ? this._session.requestedEnd() : null;
    }

    stop() {
        if (this._session) { this._session.stop(); this._session = null; }
    }

    /** TV'nin açacağı liste adresi. from: "dakikaya git" listesinin başladığı parça */
    url(localIp, session = this._session, from = null) {
        const name = from === null ? 'index.m3u8' : `from${from}.m3u8`;
        return `http://${localIp}:${this.port}/vod/${session.id}/${name}`;
    }

    /**
     * Filmi VOD olarak hazırlar, ilk parça hazır olunca TV adresini döndürür.
     * @param {object} data - FFmpeg verisi
     * @param {{ duration: number, startTime?: number, localPath?: string|null, localIp: string }} o
     *   localPath: yerel dosya (görüntü kopyalanırken parçalar anahtar karelerden kesilir)
     * @returns {Promise<{ url: string, session: object }>}
     */
    async start(data, { duration, startTime = 0, localPath = null, localIp }) {
        this.stop();
        this.beforeStart();
        let keyframes = (data.videoCopy && data.keyframes) || null;   // internet videosu: dosyanın başındaki tablodan (src/SegmentIndex.js)
        if (data.videoCopy && localPath) {
            // Dosya seçilirken arka planda başlatılan tarama genelde hazırdır; değilse kısa süre beklenir
            keyframes = await Promise.race([
                Promise.resolve().then(() => this.keyframes(localPath)).catch(() => null),
                new Promise(r => { const t = setTimeout(() => r(null), this.keyframeWaitMs); if (t.unref) t.unref(); })
            ]);
            if (!keyframes || keyframes.length < 2) this.logger.info('VOD', 'Anahtar kare taraması yetişmedi; parçalar yaklaşık sürelerle kesilecek.');
        }
        const baseDir = this.engine.getHlsDir();
        fs.mkdirSync(baseDir, { recursive: true });
        if (typeof this.Session.cleanupDirs === 'function') this.Session.cleanupDirs(baseDir);
        const s = new this.Session({
            engine: this.engine, data: { ...data, startTime: 0 }, baseDir, duration, keyframes, startTime, relayStats: this.relayStats,
            onSeek: (sec) => this.onSeek(s, sec)
        });
        this._session = s;
        // Yerel dosyada ilk parçanın bitmesi beklenmez: TV komutları giderken parça tamamlanır
        const first = data.isFile && typeof s.begun === 'function' ? await s.begun(s.first) : await s.segment(s.first);
        if (!first || this._session !== s) {
            if (this._session === s) this.stop();
            throw new Error('Filmin ilk parçası hazırlanamadı.');
        }
        this.logger.success('VOD', '✅ Film hazır, TV\'ye gönderiliyor.');
        return { url: this.url(localIp, s), session: s };
    }

    /**
     * Filmi VOD olarak başlatmayı dener; olmazsa (kısa video, kodlayıcı hatası) null döner ve
     * çağıran sürekli akışa düşer.
     */
    async tryStart(data, opts, fallbackNote = 'sürekli akışla gönderiliyor') {
        try {
            return await this.start(data, opts);
        } catch (e) {
            this.logger.warn('VOD', `Film listesi hazırlanamadı (${e.message}); ${fallbackNote}.`);
            return null;
        }
    }
}

module.exports = { VodService };
