/**
 * AutoNextService — otomatik sonraki bölüm (Ayarlar'dan açılır).
 *
 * Bilgisayardaki bir video bitince klasördeki sıradaki video aynı ayarlarla (altyazı boyutu, konuşma
 * netleştirme…) açılır. Konum tahminidir (TV'nin kendi kumandasıyla yapılan duraklatmayı bilemeyiz);
 * bu yüzden bitişten sonra 20 sn geri sayılır ve arayüzde "İptal" düğmesi gösterilir.
 *
 *   tick()     her 5 sn: bitime 2 dk kala sonraki bölümü ısıtır, bitince geri sayımı başlatır,
 *              süre dolunca açar
 *   cancel()   geri sayımı iptal eder (POST /api/autonext/cancel)
 *   countdown(pb)  arayüz için { inSec, name } (oynatma durumuna eklenir)
 */
const path = require('path');
const { EndWatch } = require('./EndWatch');

const isUrl = (u) => /^[a-z][a-z0-9+.-]*:\/\//i.test(u);

/** Aynı dosya mı? (C:/a/b.mkv ile C:\a\B.mkv Windows'ta aynıdır) */
function samePath(x, y, platform = process.platform) {
    const n = (p) => (platform === 'win32' ? path.win32 : path.posix).resolve(p);
    return platform === 'win32' ? n(x).toLowerCase() === n(y).toLowerCase() : n(x) === n(y);
}

class AutoNextService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   config: { get(k: string): any },
     *   cast: { cast(body: object): Promise<object> },
     *   listDir: (dir: string) => Promise<Array<{ path: string, name: string, type: string }>>,
     *   warm?: (file: string) => Promise<any>,                 sonraki bölümün bilgilerini önceden oku
     *   nearbySubtitles?: (file: string) => Promise<Array<{ path: string, match: boolean }>>,
     *   autoFindSubtitle?: (file: string, previousSub: string) => (Promise<string|null>|null),
     *   sleepUntilEnd?: () => boolean,                          "bu bölüm bitince kapat" seçili mi
     *   queued?: () => boolean,                                 izleme sırasında video var mı (varsa sıra açılır)
     *   now?: () => number, timers?: { setInterval: Function, clearInterval: Function },
     *   countdownMs?: number, findTimeoutMs?: number, logger?: object
     * }} deps
     */
    constructor(deps) {
        const d = {
            warm: async () => {}, nearbySubtitles: async () => [], autoFindSubtitle: () => null, sleepUntilEnd: () => false, queued: () => false,
            now: () => Date.now(), timers: { setInterval, clearInterval }, countdownMs: 20000, findTimeoutMs: 20000,
            logger: console, ...deps
        };
        Object.assign(this, d);
        /** @type {{ startedAt: number, key: string, next: object, dueAt: number }|null} */
        this.pending = null;
        /** Bu oynatma için karar verildi (sonraki yok / iptal / başlatıldı) */
        this.handled = null;
        this.warmed = null;
        this._timer = null;
        this.end = new EndWatch({ now: () => this.now() });
    }

    start(intervalMs = 5000) {
        if (this._timer) return;
        this._timer = this.timers.setInterval(() => { this.tick().catch(e => this.logger.warn('AUTONEXT', e.message)); }, intervalMs);
        if (this._timer && this._timer.unref) this._timer.unref();
    }

    stop() {
        if (this._timer) this.timers.clearInterval(this._timer);
        this._timer = null;
    }

    /** Oynatılan yayın için geri sayım (yoksa null) */
    countdown(pb) {
        const an = this.pending && pb && this.pending.startedAt === pb.startedAt ? this.pending : null;
        return an ? { inSec: Math.max(0, Math.ceil((an.dueAt - this.now()) / 1000)), name: an.next.name } : null;
    }

    /** Klasördeki sıradaki video (yoksa null) */
    async nextOf(key) {
        const list = (await this.listDir(path.dirname(key))).filter(f => f.type === 'video');
        const i = list.findIndex(f => samePath(f.path, key));
        return i !== -1 ? list[i + 1] || null : null;
    }

    async tick() {
        const pb = this.playback.current;
        if (!pb || !this.config.get('autoNextEpisode')) { this.pending = null; return; }
        if (this.sleepUntilEnd()) { this.pending = null; return; } // "bu bölüm bitince kapat" seçili
        if (this.queued()) { this.pending = null; return; }        // izleme sırası öncelikli (QueueService)
        if (this.handled === pb.startedAt) return;
        const key = pb.resumeKey;
        if (!pb.isPlaying || !pb.seekable || !pb.duration || !key || isUrl(key)) return;
        if (this.pending && this.pending.startedAt === pb.startedAt) {
            if (this.now() >= this.pending.dueAt) await this.fire(pb);
            return;
        }
        const pos = this.playback.position(pb);
        // Bitime 2 dk kala sonraki bölümün bilgileri arka planda okunsun: açılışı hızlı olsun
        if (pos > Math.min(pb.duration, pb.credits || Infinity) - 120 && this.warmed !== pb.startedAt) {
            this.warmed = pb.startedAt;
            this.nextOf(key).then((next) => {
                if (!next) return;
                if (this.logger.debug) this.logger.debug('AUTONEXT', `Sonraki bölüm önceden hazırlanıyor: ${next.name}`);
                return this.warm(next.path);
            }).catch(() => {});
        }
        // Kapanış jeneriği biliniyorsa jenerik başlayınca (yayın platformlarındaki gibi), yoksa bitince
        // (VOD'da konum tahmini süreyi geçmez: sona varınca birkaç sn beklenir, EndWatch)
        const credits = pb.credits && pb.credits > pb.duration * 0.6;
        if (!this.end.reached(pb, pos, credits ? pb.credits : pb.duration, credits ? 0 : 5)) return; // henüz bitmedi
        this.handled = pb.startedAt;
        try {
            const next = await this.nextOf(key);
            if (!next) { this.logger.info('AUTONEXT', 'Video bitti; klasörde sonraki bölüm yok.'); return; }
            this.pending = { startedAt: pb.startedAt, key, next, dueAt: this.now() + this.countdownMs };
            this.handled = null; // geri sayım sürüyor
            this.logger.info('AUTONEXT', `⏭️ ${this.countdownMs / 1000} sn sonra sonraki bölüm açılacak: ${next.name}`);
        } catch (e) { this.logger.warn('AUTONEXT', `Klasör okunamadı: ${e.message}`); }
    }

    cancel() {
        if (!this.pending) return false;
        this.handled = this.pending.startedAt;
        this.pending = null;
        this.logger.info('AUTONEXT', 'Sonraki bölüm iptal edildi.');
        return true;
    }

    /** Önceki bölümde yanındaki dosyadan altyazı kullanıldıysa yeni bölümün kendi altyazısı */
    async subtitleFor(nextPath, previousSub) {
        if (!previousSub || /^https?:/i.test(previousSub)) return undefined;
        const best = (await this.nearbySubtitles(nextPath)).find(x => x.match);
        if (best) return best.path;
        // Yanında yoksa: önceki bölümün dilinde internetten (en fazla 20 sn beklenir)
        const job = this.autoFindSubtitle(nextPath, previousSub);
        if (!job) return undefined;
        let t;
        try {
            const got = await Promise.race([
                job,
                new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${this.findTimeoutMs / 1000} sn içinde bulunamadı`)), this.findTimeoutMs); })
            ]);
            return got || undefined;
        } catch (e) {
            this.logger.warn('AUTONEXT', `Sonraki bölüm için altyazı bulunamadı: ${e.message}`);
            return undefined;
        } finally { clearTimeout(t); }
    }

    async fire(pb) {
        const { next } = this.pending;
        this.handled = pb.startedAt;
        this.pending = null;
        const last = this.playback.lastCast || {};
        const body = {
            ...last, videoUrl: next.path, title: next.name.replace(/\.[^.]+$/, ''), startTime: 0, resume: true,
            duration: undefined, subtitleUrl: undefined
        };
        const sub = await this.subtitleFor(next.path, last.subtitleUrl);
        if (sub) body.subtitleUrl = sub;
        try {
            await this.cast.cast(body);
            this.logger.success('AUTONEXT', `⏭️ Sonraki bölüm açıldı: ${next.name}`);
        } catch (e) {
            this.logger.error('AUTONEXT', `Sonraki bölüm açılamadı: ${e.message}`);
        }
    }
}

module.exports = { AutoNextService, samePath };
