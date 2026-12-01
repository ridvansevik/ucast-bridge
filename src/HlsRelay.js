/**
 * HlsRelay — FFmpeg'in film sitesi HLS'ini okurken siteyi "çok fazla istek"le (HTTP 429) kızdırmaması için aracı.
 *
 * Sorun: FFmpeg bir parçaya 429 / 503 alınca beklemeden 0,1 saniye içinde ~12 kez yeniden ister, olmazsa
 * parçayı ATLAR (film birkaç saniye ileri sıçrar, ses kesilir). Art arda istekler sitenin sınırını daha
 * da tetikler. Görüntü ve ses ayrı listelerdeyse istek sayısı ikiye katlanır.
 *
 * Çözüm: FFmpeg siteye doğrudan değil 127.0.0.1/relay/... üzerinden gider. Aracı:
 *   - istekleri seyreltir (alan adı başına en fazla 2 eşzamanlı, başlangıçlar arası kısa boşluk),
 *   - 429 / 503 / 502 / 504 ve bağlantı hatasında sitenin istediği kadar (Retry-After) ya da artan
 *     aralıklarla bekleyip yeniden dener; parça kaybolmaz, en fazla biraz gecikir,
 *   - film listelerini kısa süre önbellekte tutar (TV sardıkça FFmpeg yeniden başlar, liste tekrar istenmez),
 *   - sadece bu bilgisayardan (FFmpeg) gelen istekleri kabul eder: ev ağına açık bir vekil sunucu olmaz.
 */
const crypto = require('crypto');
const { Readable } = require('stream');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const LIST_TTL_MS = 5 * 60 * 1000;
const GIVE_UP_TTL_MS = 30 * 1000;

const sleepReal = (ms) => new Promise(r => setTimeout(r, ms));

/** Retry-After başlığı (saniye ya da tarih) → milisaniye; yoksa null */
function retryAfterMs(value, now = Date.now()) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, n * 1000);
    const t = Date.parse(value);
    return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/**
 * Listeyi aracı adreslerine çevirir. Alt listeler (ana listedeki kaliteler, EXT-X-MEDIA ses/altyazı)
 * listPath'e; parçalar, şifre anahtarları ve EXT-X-MAP başlıkları segPath'e yönlendirilir.
 */
function rewritePlaylist(text, baseUrl, listPath, segPath) {
    const abs = (u) => new URL(u, baseUrl).href;
    const to = (p, u) => `${p}?u=${encodeURIComponent(abs(u))}`;
    let nextIsList = false;
    return text.split(/\r?\n/).map((raw) => {
        const line = raw.trim();
        if (!line) return raw;
        if (line.startsWith('#')) {
            if (line.startsWith('#EXT-X-STREAM-INF')) nextIsList = true;
            const isListAttr = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF)\b/.test(line);
            return raw.replace(/URI="([^"]+)"/, (m, u) => `URI="${to(isListAttr ? listPath : segPath, u)}"`);
        }
        const isList = nextIsList || /\.m3u8?(\?|$)/i.test(line);
        nextIsList = false;
        return to(isList ? listPath : segPath, line);
    }).join('\n');
}

/** Alan adı başına sıra: en fazla `concurrency` eşzamanlı istek, başlangıçlar arası en az `gapMs` */
class HostLimiter {
    constructor({ concurrency = 2, gapMs = 120, now = Date.now, sleep = sleepReal } = {}) {
        Object.assign(this, { concurrency, gapMs, now, sleep });
        this.hosts = new Map();
    }

    _state(host) {
        if (!this.hosts.has(host)) this.hosts.set(host, { active: 0, queue: [], lastStart: 0, pausedUntil: 0 });
        return this.hosts.get(host);
    }

    /** Site "bekle" dediyse o alan adına giden bütün istekler bekletilir (sadece bu parça değil) */
    pause(host, ms) {
        const s = this._state(host);
        s.pausedUntil = Math.max(s.pausedUntil, this.now() + ms);
    }

    async run(host, fn) {
        const s = this._state(host);
        if (s.active >= this.concurrency) await new Promise(r => s.queue.push(r));
        s.active++;
        try {
            const wait = Math.max(s.pausedUntil - this.now(), s.lastStart + this.gapMs - this.now());
            if (wait > 0) await this.sleep(wait);
            s.lastStart = this.now();
            return await fn();
        } finally {
            s.active--;
            const next = s.queue.shift();
            if (next) next();
        }
    }
}

/**
 * Nazik indirme: hata durumunda bekleyip yeniden dener.
 * @returns {Promise<Response>} başarılı yanıt; vazgeçilirse son yanıt (ok=false) ya da hata fırlatır
 */
async function politeFetch(url, { headers = {}, signal, limiter, fetchImpl = fetch, sleep = sleepReal, maxWaitMs = 45000, onWait = () => {} } = {}) {
    const host = new URL(url).host;
    let waited = 0, attempt = 0;
    for (;;) {
        if (signal && signal.aborted) throw Object.assign(new Error('iptal'), { name: 'AbortError' });
        let res = null, err = null;
        try {
            res = await (limiter ? limiter.run(host, () => fetchImpl(url, { headers, signal })) : fetchImpl(url, { headers, signal }));
        } catch (e) {
            if (e.name === 'AbortError') throw e;
            err = e;
        }
        if (res && !RETRY_STATUS.has(res.status)) return res;
        attempt++;
        // Site söylediyse o kadar (en fazla 20 sn), söylemediyse 1, 2, 4, 8, 15 sn
        const hinted = res ? retryAfterMs(res.headers.get('retry-after')) : null;
        const delay = Math.min(hinted !== null ? Math.max(hinted, 500) : Math.min(1000 * 2 ** (attempt - 1), 15000), 20000);
        if (waited + delay > maxWaitMs) {
            if (res) return res;
            throw err;
        }
        if (res) { try { await res.body?.cancel(); } catch (e) { /* gövde okunmadan bırakılır */ } }
        if (limiter && res && (res.status === 429 || res.status === 503)) limiter.pause(host, delay);
        onWait({ status: res ? res.status : 0, error: err ? ((err.cause && (err.cause.code || err.cause.message)) || err.message) : '', delay, attempt });
        await sleep(delay);
        waited += delay;
    }
}

const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));

class HlsRelay {
    /**
     * @param {object} o
     * @param {number} o.port - bu sunucunun portu (FFmpeg'e verilecek adres için)
     * @param {object} o.logger
     * @param {object} [o.mediaHeaders] - tarayıcıdan gelen çerez/Referer (src/MediaHeaders.js)
     */
    constructor({ port, logger, mediaHeaders = null, fetchImpl = fetch, sleep = sleepReal, now = Date.now, maxWaitMs = 45000 } = {}) {
        Object.assign(this, { port, logger, mediaHeaders, fetchImpl, sleep, now, maxWaitMs });
        this.sessions = new Map();
        this.lists = new Map();      // adres → { text, finalUrl, at } (film listeleri değişmez)
        this.givenUp = new Map();    // adres → zaman (FFmpeg'in art arda denemeleri siteye gitmesin)
        this.limiter = new HostLimiter({ now, sleep });
        this.lastWarnAt = 0;
        this.stats = { waits: 0, recovered: 0, failed: 0 };
    }

    /** Uzak HLS adresini aracı adresine çevirir (FFmpeg'e verilecek olan) */
    wrap(url, { referer = '', title = '' } = {}) {
        const id = crypto.randomBytes(5).toString('hex');
        this.sessions.set(id, { referer, title });
        while (this.sessions.size > 20) this.sessions.delete(this.sessions.keys().next().value);
        return `http://127.0.0.1:${this.port}/relay/${id}/list.m3u8?u=${encodeURIComponent(url)}`;
    }

    static isRelayUrl(url) {
        return /^http:\/\/127\.0\.0\.1:\d+\/relay\/[0-9a-f]+\//.test(String(url || ''));
    }

    headersFor(session, url) {
        const base = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9,tr;q=0.8' };
        if (session.referer) {
            base.Referer = String(session.referer).replace(/[\r\n]/g, '');
            try { base.Origin = new URL(session.referer).origin; } catch (e) { /* geçersiz referer */ }
        }
        return this.mediaHeaders ? this.mediaHeaders.merge(base, url) : base;
    }

    _onWait() {
        return ({ status, error, delay }) => {
            this.stats.waits++;
            // Her parça için değil, en fazla 15 sn'de bir yazılır
            if (this.now() - this.lastWarnAt < 15000) return;
            this.lastWarnAt = this.now();
            const sec = Math.round(delay / 100) / 10;
            this.logger.warn('RELAY', status === 429 ? `⏳ Site çok sık istek yapıldığını söyledi (HTTP 429); film parçası ${sec} sn sonra yeniden istenecek, atlanmayacak.`
                : status ? `⏳ Site geçici olarak yanıt vermedi (HTTP ${status}); film parçası ${sec} sn sonra yeniden istenecek, atlanmayacak.`
                    : `⏳ Bağlantı hatası (${error}); film parçası ${sec} sn sonra yeniden istenecek, atlanmayacak.`);
        };
    }

    async _fetch(session, url, signal) {
        const at = this.givenUp.get(url);
        if (at && this.now() - at < GIVE_UP_TTL_MS) return null;
        let waitedHere = false;
        const onWait = this._onWait();
        const res = await politeFetch(url, {
            headers: this.headersFor(session, url), signal, limiter: this.limiter, fetchImpl: this.fetchImpl, sleep: this.sleep,
            maxWaitMs: this.maxWaitMs, onWait: (w) => { waitedHere = true; onWait(w); }
        });
        if (waitedHere && res.ok) this.stats.recovered++;
        if (!res.ok && RETRY_STATUS.has(res.status)) {
            this.stats.failed++;
            this.givenUp.set(url, this.now());
            while (this.givenUp.size > 200) this.givenUp.delete(this.givenUp.keys().next().value);
            this.logger.error('RELAY', `Site film parçasını ${Math.round(this.maxWaitMs / 1000)} sn bekledikten sonra da vermedi (HTTP ${res.status}); bu parça atlanıyor. Tarayıcıda sitenin kendi oynatıcısı açıksa kapatın.`);
        }
        return res;
    }

    async list(req, res) {
        const session = this.sessions.get(req.params.id);
        const u = String(req.query.u || '');
        if (!session || !/^https?:\/\//i.test(u)) return res.status(404).end();
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        try {
            let entry = this.lists.get(u);
            if (!entry || this.now() - entry.at > LIST_TTL_MS) {
                const up = await this._fetch(session, u, ac.signal);
                if (!up) return res.status(502).end();
                if (!up.ok) return res.status(up.status).end();
                entry = { text: await up.text(), finalUrl: up.url || u, at: this.now() };
                // Canlı liste (ENDLIST yok) önbelleğe alınmaz: yenilendikçe değişir
                if (/#EXT-X-ENDLIST|#EXT-X-STREAM-INF/.test(entry.text)) this.lists.set(u, entry);
                while (this.lists.size > 50) this.lists.delete(this.lists.keys().next().value);
            }
            const base = `/relay/${req.params.id}`;
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('Cache-Control', 'no-cache');
            res.send(rewritePlaylist(entry.text, entry.finalUrl, `${base}/list.m3u8`, `${base}/seg`));
        } catch (e) {
            if (e.name === 'AbortError') return;
            this.logger.warn('RELAY', `Film listesi alınamadı: ${e.message}`);
            if (!res.headersSent) res.status(502).end();
        }
    }

    async segment(req, res) {
        const session = this.sessions.get(req.params.id);
        const u = String(req.query.u || '');
        if (!session || !/^https?:\/\//i.test(u)) return res.status(404).end();
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        try {
            const up = await this._fetch(session, u, ac.signal);
            if (!up) return res.status(502).end();
            if (!up.ok) return res.status(up.status).end();
            res.setHeader('Content-Type', up.headers.get('content-type') || 'video/mp2t');
            // Site parçayı sıkıştırıp (gzip/br) gönderdiyse fetch açar: başlıktaki uzunluk sıkıştırılmış hâlin
            // uzunluğudur. Aynen iletilirse yanıt bozuluyordu (bildirilenden fazla veri) ve parça kayboluyordu.
            const len = up.headers.get('content-length');
            if (len && !up.headers.get('content-encoding')) res.setHeader('Content-Length', len);
            Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
        } catch (e) {
            if (e.name === 'AbortError') return;
            this.logger.warn('RELAY', `Film parçası aktarılamadı: ${e.message}`);
            if (!res.headersSent) res.status(502).end(); else res.destroy();
        }
    }

    registerRoutes(app) {
        // Sadece bu bilgisayardaki FFmpeg kullanır: ev ağından gelen istek reddedilir
        const local = (req, res, next) => (isLoopback(req.socket.remoteAddress) ? next() : res.status(403).end());
        app.get('/relay/:id/list.m3u8', local, (req, res) => { this.list(req, res); });
        app.get('/relay/:id/seg', local, (req, res) => { this.segment(req, res); });
    }
}

module.exports = { HlsRelay, HostLimiter, politeFetch, rewritePlaylist, retryAfterMs };
