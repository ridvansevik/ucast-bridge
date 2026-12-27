/**
 * SeekService — "dakikaya git": oynatılan (canlı olmayan) videoyu istenen yerden sürdürür.
 *
 * İki yol:
 *   Hızlı  Film VOD olarak gidiyorsa hazır parçalar kullanılır; TV'ye aynı filmin o noktadan başlayan
 *          listesi gönderilir (1–2 sn). Ses / altyazı değişiyorsa bu yol kullanılamaz.
 *   Yeniden gönderme  TV'nin kendi sarma tuşları her akış türünde çalışmadığı için video, FFmpeg'e o
 *          saniyeden başlaması söylenerek yeniden gönderilir (CastService.cast, birkaç saniye).
 *
 * Kullananlar: POST /api/seek (src/routes/SeekRoutes.js), intro atlama, YouTube "Yansıt".
 */
const { AppError } = require('../core/AppError');
const { MODES: CROP_MODES } = require('../BlackBars');

function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s2 = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}

class SeekService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   vod: import('./VodService').VodService,
     *   tv: { localIpFor(ip: string): string, play(ip: string, url: string, title: string): Promise<any> },
     *   cast: { cast(body: object): Promise<object> },
     *   saveResume?: (pb: object) => void,
     *   logger?: object
     * }} deps
     */
    constructor({ playback, vod, tv, cast, saveResume = () => {}, logger = console }) {
        Object.assign(this, { playback, vod, tv, cast, saveResume, logger });
        this.seq = 0;          // her geçerli sarma isteği bir artırır
        this.pending = null;   // süren sarma: { seq, pb, target }
    }

    /**
     * Ses dili / altyazı değiştirme isteği. Yoksa null.
     * @throws {AppError} BAD_INPUT
     */
    parseTracks(t) {
        if (!t || typeof t !== 'object') return null;
        const idx = (v) => v === null || v === undefined || v === '' ? undefined : (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) < 100 ? Number(v) : NaN);
        const o = { audioIndex: idx(t.audioIndex), subtitleTrack: idx(t.subtitleTrack), subtitleUrl: typeof t.subtitleUrl === 'string' && t.subtitleUrl ? t.subtitleUrl : undefined };
        if (Number.isNaN(o.audioIndex) || Number.isNaN(o.subtitleTrack)) throw new AppError('BAD_INPUT', 'Ses/altyazı seçimi anlaşılamadı.');
        // Dosyadan altyazı seçildiyse gömülü parça seçimi geçersiz
        if (o.subtitleUrl && o.subtitleTrack !== undefined) o.subtitleTrack = undefined;
        return o;
    }

    /**
     * @param {{ seconds?: number, delta?: number, tracks?: object, crop?: 'auto'|'fill'|'off' }} body
     *   seconds: gidilecek saniye; delta: bulunulan yerden ileri/geri (sn); tracks: yeni ses / altyazı;
     *   crop: siyah şerit seçimi (src/BlackBars.js)
     * @returns {Promise<{ success: true, positionSec: number, fast?: true, playback: object }>}
     * @throws {AppError} SEEK_UNSUPPORTED, BAD_INPUT, gönderme hataları
     */
    async seek(body = {}) {
        const { playback } = this;
        const last = playback.lastCast;
        const pb = playback.current;
        if (!last || !pb || !pb.seekable) {
            throw new AppError('SEEK_UNSUPPORTED', 'Şu an istenen dakikaya atlanabilecek bir video oynatılmıyor.', {
                status: 409,
                hint: 'Dakikaya gitme sadece filmler ve kayıtlı videolarda çalışır; canlı yayınlarda çalışmaz. Önce videoyu TV\'de açın.'
            });
        }
        // Ses dili / altyazı değiştirme: aynı film, aynı dakikadan, yeni seçimle (kodlama değiştiği için
        // hazır parçalar kullanılamaz; film o noktadan yeniden hazırlanır)
        const trackOverride = this.parseTracks(body.tracks);
        if (body.crop !== undefined && !CROP_MODES.includes(body.crop)) throw new AppError('BAD_INPUT', 'Görüntü seçimi anlaşılamadı.');
        const cropOverride = body.crop;
        let target = body.delta !== undefined ? (this.pending && this.pending.pb === pb ? this.pending.target : playback.position(pb)) + Number(body.delta) : Number(body.seconds);
        if (!Number.isFinite(target)) throw new AppError('BAD_INPUT', 'Gidilecek süre anlaşılamadı.', { hint: 'Dakika olarak (45) veya saat:dakika (1:20) biçiminde yazın.' });
        target = Math.max(0, Math.floor(target));
        if (pb.duration && target >= pb.duration - 5) {
            throw new AppError('BAD_INPUT', 'Bu süre videonun sonundan ileride.', { hint: `Video ${fmtClock(pb.duration)} uzunluğunda.` });
        }
        if (target >= 24 * 3600) throw new AppError('BAD_INPUT', 'Süre çok büyük.');

        const seq = ++this.seq;
        this.pending = { seq, pb, target };
        try {
            return await this._go({ last, pb, target, trackOverride, cropOverride, seq });
        } finally {
            if (this.pending && this.pending.seq === seq) this.pending = null;
        }
    }

    /** Bu isteği beklerken yeni bir sarma geldiyse: TV'yi o götürür, eskisi TV'ye dokunmadan biter */
    _superseded(seq) {
        if (seq === this.seq) return null;
        return { success: true, positionSec: this.pending ? this.pending.target : (this.playback.current ? Math.floor(this.playback.position(this.playback.current)) : 0), superseded: true, playback: this.playback.view() };
    }

    async _go({ last, pb, target, trackOverride, cropOverride, seq }) {
        const { playback } = this;
        if (!trackOverride && !cropOverride) {
            const fast = await this.fastSeek(pb, target, seq);
            if (fast) return fast;
        }
        this.logger.info('SERVER', `⏩ ${fmtClock(target)} konumuna gidiliyor: ${pb.title}`);
        // Elle göndermeyle birebir aynı yol (zamanlı yayın da böyle yapar)
        await this.cast.cast({ ...last, ...(trackOverride || {}), ...(trackOverride ? { useFfmpeg: true } : {}), ...(cropOverride ? { crop: cropOverride } : {}), startTime: target });
        return { success: true, positionSec: target, playback: playback.view() };
    }

    /**
     * Hızlı yol: film VOD olarak gidiyorsa hazır parçalar kullanılır, gerekirse kodlayıcı o parçadan
     * başlar (eskiden film baştan yeniden hazırlanıyordu: 5–20 sn). Olmazsa null.
     */
    async fastSeek(pb, target, seq = this.seq) {
        const vs = this.vod.current;
        if (!vs || pb.vodId !== vs.id || vs.closed) return null;
        try {
            const i = vs.segmentAt(target);
            this.logger.info('VOD', `⏩ ${fmtClock(vs.starts[i])} konumuna gidiliyor (hazır film): ${pb.title}`);
            this.saveResume(pb);
            const ready = await vs.segment(i);
            // Yenisi geldiyse parça hazırlanamamış da olabilir (kodlayıcı oraya geçti): film baştan gönderilmesin
            const newer = this._superseded(seq);
            if (newer) return newer;
            if (!ready) throw new Error('O noktanın parçası hazırlanamadı.');
            if (this.vod.current !== vs) throw new Error('Bu sırada başka bir video açıldı.');
            const url = this.vod.url(this.tv.localIpFor(pb.tvIp), vs, i);
            await this.tv.play(pb.tvIp, url, pb.title);
            const late = this._superseded(seq);
            if (late) return late;
            this.playback.restart(pb, { videoUrl: url, startOffset: vs.starts[i] });
            return { success: true, positionSec: vs.starts[i], fast: true, playback: this.playback.view() };
        } catch (e) {
            const newer = this._superseded(seq);
            if (newer) return newer;
            this.logger.warn('VOD', `Hızlı gitme olmadı (${e.message}); film yeniden hazırlanıyor.`);
            return null;
        }
    }
}

module.exports = { SeekService };
