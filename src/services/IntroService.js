/**
 * IntroService — dizi bölümlerinin intro / kapanış jeneriği ve "intro'yu atla".
 *
 * Intro, komşu bölümlerin sesi karşılaştırılarak bulunur (src/IntroDetect.js, `store`). Bulunan bilgi
 * oynatmaya eklenir (pb.intro, pb.credits); "sonraki bölüm" jenerik başlayınca açılır.
 *
 *   attach(pb)   oynatma başlayınca: bilgiyi ekle (yoksa arka planda bulunur)
 *   tick()       her sn: ayar açıksa ve oynatma introya girdiyse sona sarar (dakikaya git ile)
 *   skip(pb)     kumandadaki "Intro'yu atla" düğmesi
 *   info(file)   GET /api/intro: dosyanın bilgisi (hesaplanıyorsa 'pending')
 */
const fs = require('fs');
const path = require('path');
const { AppError } = require('../core/AppError');

const isUrl = (u) => /^[a-z][a-z0-9+.-]*:\/\//i.test(u);

class IntroService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   config: { get(k: string): any },
     *   seek: { seek(body: object): Promise<object> },
     *   store: { lookup(file: string): object|null, ensure(file: string, deps: object): Promise<object|null> },
     *   storeDeps?: object,
     *   exists?: (file: string) => boolean,
     *   timers?: { setInterval: Function, clearInterval: Function },
     *   logger?: object
     * }} deps
     */
    constructor({ playback, config, seek, store, storeDeps = {}, exists = fs.existsSync, timers = { setInterval, clearInterval }, logger = console }) {
        Object.assign(this, { playback, config, seek, store, storeDeps, exists, timers, logger });
        this.busy = false;
        this._timer = null;
    }

    start(intervalMs = 1000) {
        if (this._timer) return;
        this._timer = this.timers.setInterval(() => { this.tick().catch(e => this.logger.warn('INTRO', `Intro atlanamadı: ${e.message}`)); }, intervalMs);
        if (this._timer && this._timer.unref) this._timer.unref();
    }

    stop() {
        if (this._timer) this.timers.clearInterval(this._timer);
        this._timer = null;
    }

    /** Oynatılan yerel dosyanın intro/jenerik bilgisini oynatmaya ekler (yoksa arka planda bulunur) */
    attach(pb) {
        const key = pb && pb.resumeKey;
        if (!key || isUrl(key) || !this.exists(key)) return Promise.resolve();
        const apply = (r) => {
            if (!r || this.playback.current !== pb) return;
            pb.intro = r.intro || null;
            pb.credits = r.credits || null;
            // Film introdan sonra başlatıldıysa (kaldığın yer, dakikaya git) intro atlanmaz
            if (r.intro && (pb.startOffset || 0) > Math.max(0, r.intro.start - 1)) pb.introDone = true;
        };
        const have = this.store.lookup(key);
        if (have && have.done) return Promise.resolve(apply(have));
        return this.store.ensure(key, this.storeDeps).then(apply).catch(e => this.logger.warn('INTRO', `${path.basename(key)}: ${e.message}`));
    }

    /** Intro'yu otomatik atla: oynatma introya girince sona sarılır (ayarlardan kapatılabilir) */
    async tick() {
        const pb = this.playback.current;
        if (this.busy || !pb || !pb.intro || pb.introDone || !pb.isPlaying || !this.config.get('autoSkipIntro')) return;
        const pos = this.playback.position(pb);
        if (pos < pb.intro.start || pos > pb.intro.end - 4) return;
        pb.introDone = true;
        await this.skip(pb, 'otomatik');
    }

    /** @throws {AppError} NO_INTRO */
    async skipCurrent() {
        const pb = this.playback.current;
        if (!pb || !pb.intro) throw new AppError('NO_INTRO', 'Şu an atlanacak bir intro yok.', { status: 409 });
        pb.introDone = true;
        const data = await this.skip(pb, 'düğme');
        return { success: true, playback: data.playback || this.playback.view() };
    }

    async skip(pb, why) {
        this.busy = true;
        try {
            this.logger.info('INTRO', `⏭️ Intro atlanıyor (${why}): ${pb.title}`);
            const data = await this.seek.seek({ seconds: Math.ceil(pb.intro.end) });
            if (this.playback.current) this.playback.current.introDone = true;
            return data;
        } finally { this.busy = false; }
    }

    /**
     * Dosyanın intro / jenerik bilgisi. Yoksa hesaplanmaya başlanır; `waitMs` kadar beklenir,
     * yetişmezse { status: 'pending' } (arayüz tekrar sorar).
     * @throws {AppError} FILE_NOT_FOUND
     */
    async info(file, waitMs = 0) {
        if (!file || !this.exists(file)) throw new AppError('FILE_NOT_FOUND', 'Dosya bulunamadı.', { status: 404 });
        const have = this.store.lookup(file);
        if (have && have.done) return { status: 'done', intro: have.intro, credits: have.credits };
        const job = this.store.ensure(file, this.storeDeps).catch(() => null);
        let t;
        const r = await Promise.race([job, new Promise(ok => { t = setTimeout(() => ok(undefined), Math.max(0, Math.min(20000, waitMs))); })]);
        clearTimeout(t);
        if (r === undefined) return { status: 'pending' };
        return { status: r ? 'done' : 'none', intro: r ? r.intro : null, credits: r ? r.credits : null };
    }
}

module.exports = { IntroService };
