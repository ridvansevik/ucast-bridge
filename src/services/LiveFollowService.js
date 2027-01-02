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
 * Hesap tercihleri: lists() → { prefer, block }. Tercih edilen hesapların yayınları sonuçlarda önce denenir,
 * engellenen hesapların yayınları hiç açılmaz (hesap adı "@kullanici" ya da görünen ad ile eşleşir).
 * Aday listesi: son aramada bulunan yayınlar (status().candidates) panelde gösterilir; kullanıcı birini seçip
 * açabilir (openCandidate) ya da izlenen yayını bırakıp sıradakine geçebilir (skip). Başka açık yayın yoksa
 * izlenen yayında kalınır.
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
     *   isLive: (url: string) => Promise<string|boolean|null>,  canlıysa yayının kimliği (ya da true), sorulamadıysa null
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
            releaseHold: null, lists: null, candidateMax: 8,
            // Bitti / koptu sayılan yayın bu kadar süre sonra yeniden denenebilir (X'te hâlâ canlıysa açılır):
            // kısa bir kopukluk yayını takip boyunca kalıcı olarak dışarıda bırakmasın
            endedRetryMs: 3 * 60000
        }, deps);
        this._bgTimer = null;
        /** @type {null|{ query: string, tvIp?: string, tried: Map<string, number>, pb: object|null, current: object|null, switches: number, state: string, message: string, since: number }} */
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

    /** Hesap listesi girdisi: "@Kullanici, Görünen Ad" → ['kullanici', 'görünen ad'] (en fazla 30) */
    static normList(v) {
        const arr = Array.isArray(v) ? v : String(v || '').split(/[,\n]/);
        const out = [];
        for (const x of arr) {
            const raw = String(x || '').replace(/[\r\n\t<>]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^@/, '').slice(0, 50);
            // Hesap adı (@kullanici) düz küçük harfe; görünen ad Türkçe kurala göre (İ → i, I → ı)
            const t = /^[A-Za-z0-9_]{1,15}$/.test(raw) ? raw.toLowerCase() : raw.toLocaleLowerCase('tr');
            if (t && !out.includes(t)) out.push(t);
            if (out.length >= 30) break;
        }
        return out;
    }

    /** Yayının hesabı: aramanın verdiği @kullanici, yoksa gönderi adresinden (x.com/kullanici/status/…) */
    static handleOf(c) {
        if (c && c.handle) return String(c.handle).toLowerCase();
        const m = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\//i.exec(String((c && c.url) || ''));
        return m && m[1].toLowerCase() !== 'i' ? m[1].toLowerCase() : '';
    }

    _lists() {
        let l = null;
        try { l = typeof this.lists === 'function' ? this.lists() : null; } catch (e) { l = null; }
        return { prefer: LiveFollowService.normList(l && l.prefer), block: LiveFollowService.normList(l && l.block) };
    }

    /** Listedeki bir girdi bu yayının hesabına uyuyor mu (hesap adı ya da görünen ad) */
    static matches(list, c) {
        if (!list.length || !c) return false;
        const h = LiveFollowService.handleOf(c);
        const name = String(c.author || '').trim().toLocaleLowerCase('tr');
        return list.some((e) => e === h || (name && e === name));
    }

    /** Arama sonuçları: engellenenler çıkar, tercih edilenler (kendi sırasıyla) öne alınır */
    order(list) {
        const { prefer, block } = this._lists();
        const ok = (list || []).filter((c) => c && c.url && !LiveFollowService.matches(block, c));
        if (!prefer.length) return ok;
        const rank = (c) => {
            const h = LiveFollowService.handleOf(c);
            const name = String(c.author || '').trim().toLocaleLowerCase('tr');
            const i = prefer.findIndex((e) => e === h || (name && e === name));
            return i < 0 ? prefer.length : i;
        };
        return ok.map((c, i) => ({ c, i, r: rank(c) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.c);
    }

    /** Panelde gösterilecek adaylar (son arama); canlılığı bilinenler işaretlenir */
    _setCandidates(f, list) {
        const prev = new Map((f.candidates || []).map((x) => [x.k, x]));
        f.candidates = list.slice(0, this.candidateMax).map((c) => {
            const k = LiveFollowService.key(c.url);
            const old = prev.get(k);
            return { k, c, live: old ? old.live : null };
        });
    }

    _markLive(f, k, live) {
        const x = (f.candidates || []).find((y) => y.k === k);
        if (x) x.live = live;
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
            backup: f.backup ? { url: f.backup.c.url, author: f.backup.c.author || '', text: f.backup.c.text || '' } : null,
            candidates: (f.candidates || []).map(({ k, c, live }) => ({
                url: c.url, author: c.author || '', handle: LiveFollowService.handleOf(c), text: c.text || '', live,
                current: !!(f.current && LiveFollowService.key(f.current.url) === k), tried: this._tried(f, k)
            }))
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
        this.follow = { query: q, tvIp, tried: new Map(), ids: new Map(), pb: null, current: null, switches: 0, state: 'searching', message: '', since: this.now() };
        if (alreadyEnded && pb.sourceUrl) this._markTried(this.follow, LiveFollowService.key(pb.sourceUrl), this.endedRetryMs);
        if (watchingLive) {
            // Zaten bir canlı yayın açık (ör. X'ten elle açıldı): onu izle, bitince aramaya geç
            this.follow.pb = pb;
            this._markTried(this.follow, LiveFollowService.key(pb.sourceUrl));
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
        if (reason === 'remote' || reason === 'sleep' || reason === 'stop' || reason === 'tv-off') this.stop();
    }

    _onLiveEnded(reason) {
        const f = this.follow;
        if (!f || f.state !== 'watching') return;
        if (!f.pb || this.playback.current !== f.pb) return;
        // Yeni yayın açıldıktan hemen sonra gelen olay, TV'nin henüz bırakmadığı ESKİ bağlantıdan olabilir
        if (f.openedAt && this.now() - f.openedAt < this.graceMs) {
            if (reason !== 'unstable') this._recheckAfterGrace(f);
            return;
        }
        if (reason === 'unstable') {
            // Bağlantı sık koptu ama yeniden bağlanmalar görüntü getiriyor olabilir: yayın X'te hâlâ canlıysa
            // aynı yayında kalınır (yayıncı kapatmadıkça başka yayına atlanmaz). En fazla dakikada bir sorulur.
            if (this._checking || (f.liveCheckedAt && this.now() - f.liveCheckedAt < this.recheckMs)) return;
            const url = f.current && f.current.url;
            if (!url) return this._switch(f, reason);
            this._checking = true;
            this._ask(f, url).then((live) => {
                this._checking = false;
                if (this.follow !== f || f.state !== 'watching' || this.playback.current !== f.pb) return;
                f.liveCheckedAt = this.now();
                if (live === null) return; // X'e sorulamadı (evin interneti gitmiş olabilir): yayın bitti sayılmaz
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

    /**
     * Denenen yayınlar: anahtar → bu zamana kadar yeniden denenmez. Açılan / kullanıcının geçtiği yayın
     * kalıcıdır (Infinity); biten ya da kopan yayın `endedRetryMs` sonra yeniden sorulabilir.
     */
    _markTried(f, k, ms = Infinity) {
        if (k) f.tried.set(k, ms === Infinity ? Infinity : this.now() + ms);
    }

    _tried(f, k) {
        const until = f.tried.get(k);
        if (until !== undefined && this.now() < until) return true;
        // Aynı yayın başka bir gönderide: o adresle denendiyse bu da denenmiş sayılır
        const id = this._idOf(f, k);
        return !!id && [...f.tried].some(([o, t]) => o !== k && this.now() < t && this._idOf(f, o) === id);
    }

    /** Yayının kimliği: adresinden (x.com/i/broadcasts/<kimlik>) ya da canlılık sorusunun cevabından; bilinmiyorsa '' */
    _idOf(f, k) {
        const m = /\/i\/broadcasts\/(\w+)$/.exec(k);
        return m ? m[1] : f.ids.get(k) || '';
    }

    /** Yayın şu an canlı mı (kimliği de not edilir). Hata: false */
    async _ask(f, url) {
        let live = false;
        try { live = await this.isLive(url); } catch (e) { live = false; }
        if (typeof live === 'string' && live) f.ids.set(LiveFollowService.key(url), live.toLowerCase());
        return live;
    }

    /**
     * Yayın açıldıktan hemen sonra "bitti" geldi: eski bağlantıdan mı, yoksa yeni yayın gerçekten mi bitti?
     * Biraz sonra X'e sorulur; bittiyse sıradakine geçilir (yoksa TV boş ekranda kalırdı).
     */
    _recheckAfterGrace(f) {
        const at = f.openedAt;
        if (f.graceFor === at) return;
        f.graceFor = at;
        const same = () => this.follow === f && f.state === 'watching' && f.openedAt === at && f.current && this.playback.current === f.pb;
        const t = this.timers.setTimeout(async () => {
            if (!same()) return;
            const live = await this._ask(f, f.current.url);
            if (same() && live === false) this._switch(f, 'ended');
            else if (same() && live) this._endedPb = null;
        }, this.graceMs);
        if (t && t.unref) t.unref();
    }

    _switch(f, reason) {
        f.since = this.now(); // "uzun süre bulunamadı" süresi buradan sayılır
        if (f.current) this._markTried(f, LiveFollowService.key(f.current.url), this.endedRetryMs);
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
        if (b && !this._tried(f, b.k) && this.now() - b.at < this.backupMaxAgeMs) {
            this._set('searching', `Yedek yayın deneniyor: ${b.c.author || b.c.url}`);
            const live = await this._ask(f, b.c.url);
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
        list = this.order(list);
        this._setCandidates(f, list);
        const keep = f.keep;
        f.keep = null;
        let checked = 0;
        for (const c of list) {
            const k = LiveFollowService.key(c.url);
            if (this._tried(f, k)) continue;
            if (checked++ >= this.maxCandidates) break;
            const live = await this._ask(f, c.url);
            if (this.follow !== f) return null;
            this._markLive(f, k, !!live);
            if (!live) continue;
            if (this._tried(f, k)) { checked--; continue; } // az önce bırakılan yayının başka gönderisi
            return this._open(f, c, k);
        }
        // "Sıradakine geç" dendi ama başka açık yayın yok: izlenen yayın sürüyorsa onda kalınır
        if (keep && f.pb && this.playback.current === f.pb && this._endedPb !== f.pb && keep === f.current) {
            this._set('watching', 'Başka açık canlı yayın bulunamadı; bu yayında kalındı.');
            this.logger.info('LIVEFOLLOW', '⏭️ Başka açık canlı yayın yok; izlenen yayında kalındı.');
            this._scheduleBackup(f);
            return null;
        }
        this._later(f, 'Şu an açık canlı yayın bulunamadı; her dakika yeniden aranıyor.');
        return null;
    }

    async _open(f, c, k) {
        this._markTried(f, k);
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
        // TV kapalı / yayın duraklatılmış: X boşuna aranmaz (zamanlayıcı sürer, TV dönünce yine aranır)
        if (f.pb && f.pb.isPlaying === false) return null;
        let list;
        try {
            list = await this.search(f.query);
        } catch (e) {
            // Giriş gerekiyor / tarayıcı meşgul: yedek bu sefer yok; asıl geçişte zaten söylenir
            return null;
        }
        if (this.follow !== f || f.state !== 'watching') return null;
        list = this.order(list);
        this._setCandidates(f, list);
        const cur = f.current ? LiveFollowService.key(f.current.url) : '';
        // Elle açılan yayının kimliği bilinmiyor: aynı yayın "yedek" sanılmasın
        if (cur && !this._idOf(f, cur) && list.length) await this._ask(f, f.current.url);
        const curId = this._idOf(f, cur);
        let checked = 0;
        for (const c of list) {
            if (this.follow !== f || f.state !== 'watching') return null;
            const k = LiveFollowService.key(c.url);
            if (k === cur || this._tried(f, k)) continue;
            if (checked++ >= this.backupChecks) break;
            const live = await this._ask(f, c.url);
            if (this.follow !== f || f.state !== 'watching') return null;
            this._markLive(f, k, !!live);
            if (live && (this._tried(f, k) || this._idOf(f, k) === curId && curId)) { checked--; continue; } // izlenen yayının başka gönderisi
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

    /** İzlenen yayını bırakıp sıradaki açık yayına geçer; başka yoksa izlenen yayında kalınır */
    skip() {
        const f = this.follow;
        if (!f) throw Object.assign(new Error('Canlı yayın takibi açık değil.'), { code: 'BAD_INPUT' });
        if (this._run) throw Object.assign(new Error('Şu an zaten yayın aranıyor; birazdan yeniden deneyin.'), { code: 'BUSY' });
        if (f.current) this._markTried(f, LiveFollowService.key(f.current.url));
        f.keep = f.state === 'watching' ? f.current : null;
        f.since = this.now();
        if (this._bgTimer) { this.timers.clearTimeout(this._bgTimer); this._bgTimer = null; }
        this.logger.info('LIVEFOLLOW', '⏭️ Sıradaki canlı yayına geçiliyor…');
        return this.next();
    }

    /**
     * Panelde listelenen adaylardan birini açar (hâlâ canlıysa). Uygunluk hemen denetlenir (hata fırlatır);
     * canlılık sorusu ve açılış arka planda sürer (dönen söz).
     */
    openCandidate(url) {
        const f = this.follow;
        if (!f) throw Object.assign(new Error('Canlı yayın takibi açık değil.'), { code: 'BAD_INPUT' });
        const k = LiveFollowService.key(url);
        const x = (f.candidates || []).find((y) => y.k === k);
        if (!x) throw Object.assign(new Error('Bu yayın son arama sonuçlarında yok; listeyi yenileyip yeniden seçin.'), { code: 'BAD_INPUT' });
        if (f.current && LiveFollowService.key(f.current.url) === k && f.state === 'watching') return f.current;
        if (this._run) throw Object.assign(new Error('Şu an zaten yayın aranıyor; birazdan yeniden deneyin.'), { code: 'BUSY' });
        const run = (async () => {
            if (this._timer) { this.timers.clearTimeout(this._timer); this._timer = null; }
            if (this._bgTimer) { this.timers.clearTimeout(this._bgTimer); this._bgTimer = null; }
            const prev = { state: f.state, message: f.message };
            this._set('opening', `Kontrol ediliyor: ${x.c.author || x.c.url}`);
            const live = await this._ask(f, x.c.url);
            if (this.follow !== f) return null;
            this._markLive(f, k, !!live);
            if (!live) {
                const msg = `Seçilen yayın artık canlı değil: ${x.c.author || x.c.url}`;
                this.logger.info('LIVEFOLLOW', msg);
                this._set(prev.state, msg);
                // Kontrol sürerken izlenen yayın da bittiyse (olay o sırada yok sayıldı) sıradakine geçilir
                if (prev.state === 'watching' && f.pb && this._endedPb === f.pb) { f.since = this.now(); return this._next(); }
                if (prev.state === 'watching') this._scheduleBackup(f);
                else if (prev.state !== 'login') this._later(f, msg);
                return null;
            }
            if (f.current) this._markTried(f, LiveFollowService.key(f.current.url));
            f.backup = null;
            this.logger.info('LIVEFOLLOW', `👆 Listeden seçilen yayın açılıyor: ${x.c.author || x.c.url}`);
            return this._open(f, x.c, k);
        })();
        this._run = run.finally(() => { this._run = null; });
        return this._run;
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
