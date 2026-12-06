/**
 * LiveFollowService — canlı yayın takibi.
 *
 * Kullanıcı bir arama yazar (ör. "cumhurbaşkanı canlı yayın"). İzlenen canlı yayın biterse ya da kopup
 * geri gelmezse aynı arama X'te yeniden yapılır ve sonuçlardaki ilk AÇIK canlı yayın TV'de açılır;
 * daha önce açılıp biten yayınlar atlanır. Açık yayın yoksa bir süre aralıklarla yeniden aranır.
 *
 *   start(query, { tvIp })  takibi başlatır: TV'de canlı yayın oynuyorsa onu izlemeye devam eder,
 *                           yoksa hemen arayıp ilk canlı yayını açar
 *   stop()                  takibi bırakır
 *   status()                arayüz için durum
 *
 * Yedek yayın: izlenen yayın sürerken birkaç dakikada bir aynı arama arka planda yapılır ve açık bir başka canlı
 * yayın "yedek" olarak not edilir (görüntüsü çekilmez; sadece adresi ve canlı olduğu). Yayın bitince arama
 * beklenmeden önce yedek denenir: geçiş birkaç saniyeye iner.
 * Bekleme ekranı: yayın bitip yenisi aranırken TV bağlantısı kapatılmaz (holdInfo); FFmpeg aynı bağlantıda
 * "aranıyor" ekranı gösterir, yeni yayın da aynı bağlantıya geçer. Takip biterse releaseHold() ekranı kapatır.
 *
 * Kullanıcı başka bir şey açarsa ya da kumandadan durdurursa takip kendiliğinden biter.
 * Yayının bittiğini TranscodeEngine söyler ('liveEnded' / 'liveRetry' olayları).
 */
class LiveFollowService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   cast: { cast(body: object): Promise<object> },
     *   search: (query: string) => Promise<Array<{ url: string, author?: string, text?: string }>>,
     *   isLive: (url: string) => Promise<boolean>,
     *   engineEvents?: import('events').EventEmitter,
     *   logger?: object, now?: () => number, timers?: { setTimeout: Function, clearTimeout: Function },
     *   failSwitchAfter?: number, retryMs?: number, giveUpMs?: number, maxCandidates?: number
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            logger: console, now: () => Date.now(), timers: { setTimeout, clearTimeout },
            failSwitchAfter: 4, retryMs: 60000, giveUpMs: 30 * 60000, maxCandidates: 8, graceMs: 30000, recheckMs: 60000,
            // Yedek yayın: ilk arama açılıştan 90 sn sonra, sonra 4 dakikada bir; 6 dakikadan eski yedek yeniden sorulur
            backupFirstMs: 90000, backupMs: 4 * 60000, backupMaxAgeMs: 6 * 60000, backupChecks: 3,
            releaseHold: null
        }, deps);
        this._bgTimer = null;
        /** @type {null|{ query: string, tvIp?: string, tried: Set<string>, pb: object|null, current: object|null, switches: number, state: string, message: string, since: number }} */
        this.follow = null;
        this._expect = null;   // bizim açtığımız adres ('started' olayında tanımak için)
        this._timer = null;
        this._run = null;
        this.playback.on('started', (pb) => this._onStarted(pb));
        this.playback.on('ended', (pb, reason) => this._onEnded(pb, reason));
        if (this.engineEvents) {
            this.engineEvents.on('liveEnded', (data, reason) => {
                // Takip açık olmasa da hatırlanır: takip SONRADAN açılırsa biten yayını beklemesin
                this._endedPb = this.playback.current;
                this._onLiveEnded(reason);
            });
            // Sık kopma: yayın bitmiş olabilir ya da sadece bağlantı sorunudur (yayın X'te hâlâ canlıysa geçilmez)
            this.engineEvents.on('liveRetry', (data, n) => { if (n >= this.failSwitchAfter) this._onLiveEnded('unstable'); });
        }
    }

    static cleanQuery(q) {
        return String(q || '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    }

    status() {
        const f = this.follow;
        if (!f) return { active: false };
        return {
            active: true, query: f.query, state: f.state, message: f.message, switches: f.switches,
            current: f.current ? { url: f.current.url, author: f.current.author || '', text: f.current.text || '' } : null,
            backup: f.backup ? { url: f.backup.c.url, author: f.backup.c.author || '', text: f.backup.c.text || '' } : null
        };
    }

    /**
     * Yayın bitti, yenisi aranıyor: TV bağlantısı açık tutulup bekleme ekranı gösterilsin mi?
     * @returns {null|{ lines: string[] }}
     */
    holdInfo() {
        const f = this.follow;
        if (!f || !['searching', 'waiting', 'opening'].includes(f.state)) return null;
        return { lines: ['Yayın sona erdi', 'Sıradaki canlı yayın X\'te aranıyor…', `«${f.query}»`] };
    }

    /**
     * @param {string} query
     * @param {{ tvIp?: string }} [opts]
     */
    async start(query, { tvIp } = {}) {
        const q = LiveFollowService.cleanQuery(query);
        if (q.length < 2) throw Object.assign(new Error('Aranacak bir şey yazın (ör. "cumhurbaşkanı canlı yayın").'), { code: 'BAD_INPUT' });
        this.stop(true, true);
        const pb = this.playback.current;
        // Açık canlı yayın: oynatma kaydı duruyor ama yayın zaten bittiyse (TV boş ekranda) beklenecek bir şey yok
        const alreadyEnded = !!(pb && this._endedPb === pb);
        const watchingLive = !!(pb && !alreadyEnded && pb.isPlaying !== false && pb.seekable === false && pb.sourceUrl);
        this.follow = { query: q, tvIp, tried: new Set(), pb: null, current: null, switches: 0, state: 'searching', message: '', since: this.now() };
        if (alreadyEnded && pb.sourceUrl) this.follow.tried.add(LiveFollowService.key(pb.sourceUrl));
        if (watchingLive) {
            // Zaten bir canlı yayın açık (ör. X'ten elle açıldı): onu izle, bitince aramaya geç
            this.follow.pb = pb;
            this.follow.tried.add(LiveFollowService.key(pb.sourceUrl));
            this.follow.current = { url: pb.sourceUrl, author: '', text: pb.title || '' };
            this._set('watching', 'Açık yayın izleniyor; bitince X\'te yeniden aranacak.');
            this.logger.info('LIVEFOLLOW', `🔁 Canlı yayın takibi: "${q}" (açık yayın bitince sıradakine geçilecek)`);
            this._scheduleBackup(this.follow, this.backupFirstMs);
            return this.status();
        }
        this.logger.info('LIVEFOLLOW', `🔁 Canlı yayın takibi: "${q}" — X'te aranıyor…`);
        // Arama sürerken cevap beklemesin: durum arayüzde "aranıyor" olarak görünür
        this.next().catch((e) => this.logger.warn('LIVEFOLLOW', e.message));
        return this.status();
    }

    /** X'e giriş yapıldı vb.: bekleyen takip dakikayı beklemeden hemen yeniden arasın */
    retryNow() {
        const f = this.follow;
        if (!f || !['login', 'waiting'].includes(f.state)) return false;
        f.since = this.now();
        this.next().catch((e) => this.logger.warn('LIVEFOLLOW', e.message));
        return true;
    }

    /**
     * @param {boolean} [silent]
     * @param {boolean} [keepHold] bekleme ekranı açık kalsın (yeni takip hemen başlıyor)
     */
    stop(silent = false, keepHold = false) {
        if (!this.follow) return;
        if (!silent) this.logger.info('LIVEFOLLOW', '⏹️ Canlı yayın takibi bırakıldı.');
        this.follow = null;
        this._expect = null;
        if (this._timer) { this.timers.clearTimeout(this._timer); this._timer = null; }
        if (this._bgTimer) { this.timers.clearTimeout(this._bgTimer); this._bgTimer = null; }
        // Bekleme ekranı gösteriliyorsa kapanır (TV yayının bittiğini görür)
        if (!keepHold && typeof this.releaseHold === 'function') {
            try { this.releaseHold(); } catch (e) { /* bağlantı zaten kapalı */ }
        }
    }

    /** Aynı yayının farklı yazımları (sorgu, sonda /) aynı sayılsın */
    static key(url) {
        try {
            const u = new URL(url);
            return (u.hostname.replace(/^(www\.|mobile\.)/, '').replace(/^twitter\.com$/, 'x.com') + u.pathname.replace(/\/+$/, '')).toLowerCase();
        } catch (e) { return String(url || ''); }
    }

    _set(state, message) {
        if (!this.follow) return;
        this.follow.state = state;
        this.follow.message = message;
    }

    _onStarted(pb) {
        const f = this.follow;
        if (!f || !pb) return;
        if (this._expect && LiveFollowService.key(pb.sourceUrl) === this._expect) {
            f.pb = pb;
            this._expect = null;
            return;
        }
        if (this._expect) return; // bizim açtığımız yolda (ör. yükleniyor videosu) — bekle
        // Kullanıcı başka bir şey açtı: takip biter
        this.logger.info('LIVEFOLLOW', 'Başka bir yayın açıldı; canlı yayın takibi bırakıldı.');
        this.stop(true);
    }

    _onEnded(pb, reason) {
        const f = this.follow;
        if (!f || !pb || pb !== f.pb) return;
        // Kumandadan durduruldu / uyku zamanlayıcısı: kullanıcının isteği, takip biter
        if (reason === 'remote' || reason === 'sleep' || reason === 'stop') this.stop();
    }

    _onLiveEnded(reason) {
        const f = this.follow;
        if (!f || f.state !== 'watching') return;
        if (!f.pb || this.playback.current !== f.pb) return;
        // Yeni yayın açıldıktan hemen sonra gelen olay, TV'nin henüz bırakmadığı ESKİ bağlantıdan olabilir
        if (f.openedAt && this.now() - f.openedAt < this.graceMs) return;
        if (reason === 'unstable') {
            // Bağlantı sık koptu ama yeniden bağlanmalar görüntü getiriyor olabilir: yayın X'te hâlâ canlıysa
            // aynı yayında kalınır (yayıncı kapatmadıkça başka yayına atlanmaz). En fazla dakikada bir sorulur.
            if (this._checking || (f.liveCheckedAt && this.now() - f.liveCheckedAt < this.recheckMs)) return;
            const url = f.current && f.current.url;
            if (!url) return this._switch(f, reason);
            this._checking = true;
            this.isLive(url).then((live) => live, () => false).then((live) => {
                this._checking = false;
                if (this.follow !== f || f.state !== 'watching' || this.playback.current !== f.pb) return;
                f.liveCheckedAt = this.now();
                if (live) {
                    this.logger.info('LIVEFOLLOW', '📶 Bağlantı kopup geliyor ama yayın X\'te hâlâ canlı; aynı yayında kalınıyor.');
                    return;
                }
                this._switch(f, 'failed');
            });
            return;
        }
        this._switch(f, reason);
    }

    _switch(f, reason) {
        f.since = this.now(); // "uzun süre bulunamadı" süresi buradan sayılır
        if (this._bgTimer) { this.timers.clearTimeout(this._bgTimer); this._bgTimer = null; }
        this.logger.info('LIVEFOLLOW', `${reason === 'ended' ? '🏁 Yayın bitti' : '⚠️ Yayın geri gelmiyor'}; X'te sıradaki canlı yayın aranıyor…`);
        this.next().catch((e) => this.logger.warn('LIVEFOLLOW', e.message));
    }

    /** Arar ve ilk açık canlı yayını açar; bulamazsa sonra yeniden dener. Aynı anda tek arama. */
    next() {
        if (this._run) return this._run;
        this._run = this._next().finally(() => { this._run = null; });
        return this._run;
    }

    async _next() {
        const f = this.follow;
        if (!f) return null;
        if (this._timer) { this.timers.clearTimeout(this._timer); this._timer = null; }
        f.state = 'searching';
        // Önce arka planda bulunan yedek yayın (X araması beklenmez); hâlâ canlıysa hemen açılır
        const b = f.backup;
        f.backup = null;
        if (b && !f.tried.has(b.k) && this.now() - b.at < this.backupMaxAgeMs) {
            this._set('searching', `Yedek yayın deneniyor: ${b.c.author || b.c.url}`);
            let live = false;
            try { live = await this.isLive(b.c.url); } catch (e) { live = false; }
            if (this.follow !== f) return null;
            if (live) {
                this.logger.info('LIVEFOLLOW', '🛟 Yedek yayın hâlâ canlı; aramaya gerek kalmadan açılıyor.');
                return this._open(f, b.c, b.k);
            }
        }
        this._set('searching', 'X\'te canlı yayın aranıyor…');
        let list;
        try {
            list = await this.search(f.query);
        } catch (e) {
            if (this.follow !== f) return null;
            if (e && e.code === 'X_LOGIN') {
                this._set('login', e.message);
                this.logger.warn('LIVEFOLLOW', e.message);
                return null;
            }
            this.logger.warn('LIVEFOLLOW', `X araması yapılamadı: ${e.message}`);
            this._later(f, `X araması yapılamadı (${e.message}); biraz sonra yeniden denenecek.`);
            return null;
        }
        if (this.follow !== f) return null;
        let checked = 0;
        for (const c of list || []) {
            const k = LiveFollowService.key(c.url);
            if (f.tried.has(k)) continue;
            if (checked++ >= this.maxCandidates) break;
            if (!(await this.isLive(c.url))) continue;
            if (this.follow !== f) return null;
            return this._open(f, c, k);
        }
        this._later(f, 'Şu an açık canlı yayın bulunamadı; her dakika yeniden aranıyor.');
        return null;
    }

    async _open(f, c, k) {
        f.tried.add(k);
        f.current = c;
        f.switches++;
        this._expect = k;
        this._set('opening', `Açılıyor: ${c.author || c.url}`);
        this.logger.info('LIVEFOLLOW', `▶️ Sıradaki canlı yayın açılıyor: ${c.author || ''} ${c.url}`.trim());
        try {
            await this.cast.cast({ videoUrl: c.url, title: c.text || c.author || 'X canlı yayın', seamless: true, ...(f.tvIp ? { tvIp: f.tvIp } : {}) });
        } catch (e) {
            this._expect = null;
            if (this.follow !== f) return null;
            this.logger.warn('LIVEFOLLOW', `Açılamadı (${e.message}); sıradaki deneniyor.`);
            this._later(f, `Açılamadı: ${e.message}`, 5000);
            return null;
        }
        if (this.follow !== f) return null;
        // Oynatma kaydı 'started' ile bağlanmadıysa şu anki kayıt bizimkidir
        if (this._expect === k) { f.pb = this.playback.current; this._expect = null; }
        this._set('watching', `İzleniyor: ${c.author || c.url}`);
        f.since = this.now();
        f.openedAt = this.now();
        this._scheduleBackup(f, this.backupFirstMs);
        return c;
    }

    /** Yedek yayın aramasını zamanlar (izlenirken birkaç dakikada bir) */
    _scheduleBackup(f, ms = this.backupMs) {
        if (this._bgTimer) { this.timers.clearTimeout(this._bgTimer); this._bgTimer = null; }
        if (this.follow !== f || !(this.backupMs > 0)) return;
        this._bgTimer = this.timers.setTimeout(() => {
            this._bgTimer = null;
            this._refreshBackup(f)
                .catch((e) => this.logger.warn('LIVEFOLLOW', `Yedek yayın aranamadı: ${e.message}`))
                .then(() => { if (this.follow === f && f.state === 'watching' && !this._bgTimer) this._scheduleBackup(f); });
        }, ms);
        if (this._bgTimer && this._bgTimer.unref) this._bgTimer.unref();
    }

    /**
     * Arka planda aynı aramayı yapar; izlenen ve denenmiş yayınlar dışındaki ilk AÇIK canlı yayını yedek olarak
     * not eder. Yayının görüntüsü çekilmez (internet harcamaz): sadece adresi ve X'te canlı olduğu.
     */
    async _refreshBackup(f) {
        if (this.follow !== f || f.state !== 'watching' || this._run) return null;
        let list;
        try {
            list = await this.search(f.query);
        } catch (e) {
            // Giriş gerekiyor / tarayıcı meşgul: yedek bu sefer yok; asıl geçişte zaten söylenir
            return null;
        }
        const cur = f.current ? LiveFollowService.key(f.current.url) : '';
        let checked = 0;
        for (const c of list || []) {
            if (this.follow !== f || f.state !== 'watching') return null;
            const k = LiveFollowService.key(c.url);
            if (k === cur || f.tried.has(k)) continue;
            if (checked++ >= this.backupChecks) break;
            let live = false;
            try { live = await this.isLive(c.url); } catch (e) { live = false; }
            if (this.follow !== f || f.state !== 'watching') return null;
            if (live) {
                const prev = f.backup;
                f.backup = { c, k, at: this.now() };
                if (!prev || prev.k !== k) this.logger.info('LIVEFOLLOW', `🛟 Yedek canlı yayın hazır: ${c.author || c.url}`);
                return f.backup;
            }
        }
        f.backup = null;
        return null;
    }

    _later(f, message, ms = this.retryMs) {
        if (this.follow !== f) return;
        if (this.now() - f.since > this.giveUpMs) {
            this.logger.warn('LIVEFOLLOW', 'Uzun süredir açık canlı yayın bulunamadı; takip bırakıldı.');
            this.stop(true);
            return;
        }
        this._set('waiting', message);
        this._timer = this.timers.setTimeout(() => { this._timer = null; this.next().catch((e) => this.logger.warn('LIVEFOLLOW', e.message)); }, ms);
        if (this._timer && this._timer.unref) this._timer.unref();
    }
}

module.exports = { LiveFollowService };
