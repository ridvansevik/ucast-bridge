/**
 * PlaybackService — TV'de şu an ne oynuyor?
 *
 * Eskiden server.js'deki global `AppState` nesnesiydi. Artık tek sahibi bu sınıf:
 *   • current       oynatılan yayın (başlık, TV adresi, başlangıç dakikası, süre, duraklatma takibi…)
 *   • lastCast      son gönderilen (canlı olmayan) videonun istek parametreleri: "dakikaya git",
 *                   altyazı hizalama ve sonraki bölüm bunu yeniden gönderir
 *   • subSync       otomatik altyazı hizalaması için ses kaynağı + altyazı dosyası
 *   • recordSource  canlı yayının kaydedilebilecek kaynağı
 *
 * Olaylar (dinleyici hatası oynatmayı bozmaz, günlüğe yazılır):
 *   'started' (pb)           yeni yayın başladı
 *   'ended'   (pb, reason)   yayın bitti: 'remote' (kumandadan durdur), 'sleep', 'replaced' (yerine başkası açıldı)…
 *   'paused'  (pb)           duraklatıldı
 *   'resumed' (pb)           devam ediyor
 * Örnek: "kaldığın yer" kaydı 'ended' ve 'paused' olaylarını dinler; hizmet onu bilmez.
 *
 * HTTP, FFmpeg ve TV bilmez. Konumu sınırlayan dış bilgi (VOD'da TV'nin istediği son parça) ve
 * görünüme eklenen alanlar (sonraki bölüm geri sayımı) kurulurken fonksiyon olarak verilir.
 */
const { EventEmitter } = require('events');

/** Hizmetin kendi yönettiği alanlar: start() bunları her zaman sıfırdan kurar */
const RUNTIME = ['startedAt', 'isPlaying', 'pausedAt', 'pausedMs'];

class PlaybackService extends EventEmitter {
    /**
     * @param {{
     *   now?: () => number,
     *   positionLimit?: (pb: object) => number|null|undefined,
     *   decorate?: (pb: object) => object,
     *   logger?: { warn(tag: string, msg: string): void }
     * }} [deps]
     */
    constructor({ now = Date.now, positionLimit = null, decorate = null, logger = console } = {}) {
        super();
        this.now = now;
        this.positionLimit = positionLimit;
        this.decorate = decorate;
        this.logger = logger;
        this._current = null;
        this.lastCast = null;
        this.subSync = null;
        this.recordSource = null;
        this.audioSource = null;
    }

    /** Oynatılan yayın ya da null */
    get current() { return this._current; }
    isCurrent(pb) { return !!pb && pb === this._current; }

    /**
     * Yeni yayın başlar. Öncekisi varsa önce 'ended' (reason: 'replaced') yayılır.
     * @param {object} info  videoUrl, title, tvIp, seekable, duration, startOffset, resumeKey…
     * @param {{ lastCast?: object|null, subSync?: object|null, recordSource?: object|null, audioSource?: object|null }} [extra]
     * @returns {object} oluşan oynatma kaydı
     */
    start(info, { lastCast = null, subSync = null, recordSource = null, audioSource = null } = {}) {
        const prev = this._current;
        if (prev) this._emit('ended', prev, 'replaced');
        const pb = { ...info };
        for (const k of RUNTIME) delete pb[k];
        Object.assign(pb, { startedAt: this.now(), isPlaying: true, pausedAt: 0, pausedMs: 0 });
        this._current = pb;
        this.lastCast = lastCast || null;
        // Hizalama bilgisi bu oynatmaya aittir (başka bir video açılınca geçersiz sayılır)
        this.subSync = subSync ? { ...subSync, startedAt: pb.startedAt } : null;
        this.recordSource = recordSource || null;
        this.audioSource = audioSource && pb.seekable ? { ...audioSource, startedAt: pb.startedAt } : null;
        this._emit('started', pb);
        return pb;
    }

    /**
     * Yayın biter (TV'ye komut göndermez; o çağıranın işidir).
     * @returns {object|null} biten yayın
     */
    stop(reason = 'stop') {
        const pb = this._current;
        this._current = null;
        this.lastCast = null;
        this.audioSource = null;
        if (pb) this._emit('ended', pb, reason);
        return pb;
    }

    /**
     * Duraklat: konum sayacı durur. Yayın yoksa false.
     * @param {number} [at] duraklamanın asıl anı (ör. TV o an kapandı); şimdiden ileri olamaz
     */
    pause(at) {
        const pb = this._current;
        if (!pb) return false;
        if (pb.isPlaying) {
            const now = this.now();
            pb.isPlaying = false;
            pb.pausedAt = Number.isFinite(at) ? Math.max(pb.startedAt || 0, Math.min(at, now)) : now;
        }
        this._emit('paused', pb);
        return true;
    }

    /** Devam: duraklatılan süre konumdan düşülür. */
    resume() {
        const pb = this._current;
        if (!pb || pb.isPlaying) return false;
        pb.isPlaying = true;
        if (pb.pausedAt) pb.pausedMs = (pb.pausedMs || 0) + (this.now() - pb.pausedAt);
        pb.pausedAt = 0;
        this._emit('resumed', pb);
        return true;
    }

    /** Kumanda tuşunun oynatma durumuna etkisi (TV'ye gönderildikten sonra çağrılır) */
    applyKey(command) {
        if (command === 'stop') { if (this._current) this.stop('remote'); } else if (command === 'pause') this.pause();
        else if (command === 'play') this.resume();
    }

    /**
     * Yaklaşık konum (sn): başlangıç dakikası + geçen süre − duraklatılan süre.
     * positionLimit verildiyse (VOD: TV'nin istediği son parça) tahmin onu geçemez.
     */
    position(pb = this._current) {
        if (!pb) return 0;
        const est = Math.max(0, (pb.startOffset || 0) + (this._until(pb) - pb.startedAt - (pb.pausedMs || 0)) / 1000);
        const limit = this.positionLimit ? this.positionLimit(pb) : null;
        return typeof limit === 'number' && Number.isFinite(limit) ? Math.min(est, limit) : est;
    }

    /** TV kendi kumandasıyla sardı: konum tahmini yeni noktaya taşınır */
    setPosition(pb, sec) {
        if (!pb) return;
        pb.startOffset = sec - (this._until(pb) - pb.startedAt - (pb.pausedMs || 0)) / 1000;
    }

    /** Aynı yayın başka bir noktadan yeniden başlatıldı (ör. hazır VOD parçasından) */
    restart(pb, { videoUrl, startOffset }) {
        if (!pb) return;
        Object.assign(pb, { videoUrl, startOffset, startedAt: this.now(), isPlaying: true, pausedAt: 0, pausedMs: 0 });
    }

    /** Arayüze giden durum (konum her seferinde yeniden hesaplanır) */
    view() {
        const pb = this._current;
        if (!pb) return null;
        return {
            ...pb,
            positionSec: Math.round(this.position(pb)),
            subSync: !!(this.subSync && this.subSync.startedAt === pb.startedAt),
            phoneAudio: !!this.phoneAudioSource(),
            ...(this.decorate ? this.decorate(pb) : {})
        };
    }

    /** Bu oynatmanın ses kaynağı ("kulaklıkla dinle") ya da null */
    phoneAudioSource(pb = this._current) {
        const a = this.audioSource;
        return pb && a && a.startedAt === pb.startedAt ? a : null;
    }

    _until(pb) { return pb.isPlaying ? this.now() : (pb.pausedAt || this.now()); }

    _emit(event, ...args) {
        for (const fn of this.listeners(event)) {
            try { fn(...args); } catch (e) { this.logger.warn('PLAYBACK', `'${event}' dinleyicisi hata verdi: ${e.message}`); }
        }
    }
}

module.exports = { PlaybackService };
