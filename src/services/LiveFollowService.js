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
            failSwitchAfter: 4, retryMs: 60000, giveUpMs: 30 * 60000, maxCandidates: 8, graceMs: 30000, recheckMs: 60000
        }, deps);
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
            current: f.current ? { url: f.current.url, author: f.current.author || '', text: f.current.text || '' } : null
        };
    }

    /**
     * @param {string} query
     * @param {{ tvIp?: string }} [opts]
     */
    async start(query, { tvIp } = {}) {
        const q = LiveFollowService.cleanQuery(query);
        if (q.length < 2) throw Object.assign(new Error('Aranacak bir şey yazın (ör. "cumhurbaşkanı canlı yayın").'), { code: 'BAD_INPUT' });
        this.stop(true);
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

    stop(silent = false) {
        if (!this.follow) return;
        if (!silent) this.logger.info('LIVEFOLLOW', '⏹️ Canlı yayın takibi bırakıldı.');
        this.follow = null;
        this._expect = null;
        if (this._timer) { this.timers.clearTimeout(this._timer); this._timer = null; }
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
        return c;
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
