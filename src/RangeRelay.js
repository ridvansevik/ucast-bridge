/**
 * RangeRelay — YouTube dosyalarını FFmpeg'e tam hızda ulaştıran aracı.
 *
 * YouTube, görüntü dosyasının tamamı tek istekte istenince ("Range: bytes=0-", FFmpeg böyle ister) hızı videonun
 * bit hızına yakın bir düzeye indiriyor; sınırlı aralıklar istenince indirmiyor. Ölçüm: 0,25 MB/sn'ye karşı
 * 1,5–2,9 MB/sn. Açılış ve sarma bu yüzden saniyelerce uzuyordu. (FFmpeg 9'daki -request_size aynı işi yapar;
 * yaygın kurulu 7.x'te yok.)
 *
 * FFmpeg 127.0.0.1/relay/<kimlik>/media adresini okur; aracı dosyayı parça parça ister, tek akış olarak verir.
 * FFmpeg okumayı yavaşlatınca aracı da yavaşlar, dosya belleğe yığılmaz. Bağlantı koparsa kaldığı bayttan sürer.
 * Site adresi reddederse (403: süresi dolmuş) aynı kod FFmpeg'e geçer, adres yenileme eskisi gibi çalışır.
 */
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FIRST_CHUNK = 1024 * 1024;       // ilk istek küçük: FFmpeg çoğu zaman yalnız başlığı okuyup başka yere atlar
const CHUNK = 4 * 1024 * 1024;
const RETRY_MS = [300, 1000, 2000, 4000];
const TEMPORARY = new Set([408, 429, 500, 502, 503, 504]);
const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));

class RangeRelay {
    /** @param {{ port: number, logger?: object, mediaHeaders?: object, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, chunk?: number }} o */
    constructor({ port, logger = console, mediaHeaders = null, fetchImpl = fetch, sleep = (ms) => new Promise(r => setTimeout(r, ms)), chunk = CHUNK }) {
        Object.assign(this, { port, logger, mediaHeaders, fetchImpl, sleep, chunk });
        this.sessions = new Map();
    }

    /** Hızı yalnız büyük aralıkta kısan adres: YouTube'un dosyaları (HLS listeleri değil) */
    static wants(url) {
        try { const u = new URL(url); return /(^|\.)googlevideo\.com$/i.test(u.hostname) && u.pathname.startsWith('/videoplayback'); } catch (e) { return false; }
    }

    /** Gerekiyorsa aracı adresi, değilse adresin kendisi */
    wrap(url, { referer = '' } = {}) {
        if (!RangeRelay.wants(url)) return url;
        const id = crypto.randomBytes(8).toString('hex');
        this.sessions.set(id, { url, referer });
        while (this.sessions.size > 60) this.sessions.delete(this.sessions.keys().next().value);
        return `http://127.0.0.1:${this.port}/relay/${id}/media`;
    }

    _headers({ url, referer }) {
        const h = { 'User-Agent': UA, Accept: '*/*' };
        if (/^https?:\/\//i.test(referer || '')) {
            h.Referer = String(referer).replace(/[\r\n]/g, '');
            try { h.Origin = new URL(h.Referer).origin; } catch (e) { /* geçersiz sayfa adresi */ }
        }
        return this.mediaHeaders ? this.mediaHeaders.merge(h, url) : h;
    }

    /** Aralığı ister; geçici hatada bekleyip yeniden dener. Son yanıt (hatalı olabilir) ya da hata. */
    async _get(s, from, to, signal) {
        for (let i = 0; ; i++) {
            let res = null, err = null;
            try { res = await this.fetchImpl(s.url, { headers: { ...this._headers(s), Range: `bytes=${from}-${to}` }, signal }); } catch (e) { err = e; }
            if (signal.aborted) throw err || new Error('iptal');
            if (res && !TEMPORARY.has(res.status)) return res;
            if (i >= RETRY_MS.length) { if (res) return res; throw err; }
            if (res && res.body) res.body.cancel().catch(() => { });
            await this.sleep(RETRY_MS[i]);
        }
    }

    async media(req, res) {
        const s = this.sessions.get(req.params.id);
        if (!s) return res.status(404).end();
        const ac = new AbortController();
        res.on('close', () => ac.abort());
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
        let pos = m ? Number(m[1]) : 0;
        const last = m && m[2] ? Number(m[2]) : Infinity;
        /** Yanıtın gövdesini TV yolundaki hıza uyarak yazar */
        const pump = async (up) => {
            for await (const part of up.body) {
                pos += part.length;
                if (!res.write(part)) await new Promise(r => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
                if (ac.signal.aborted) return;
            }
        };
        try {
            let up = await this._get(s, pos, Math.min(last, pos + Math.min(FIRST_CHUNK, this.chunk) - 1), ac.signal);
            if (!up.ok) return res.status(up.status).end();
            res.setHeader('Content-Type', up.headers.get('content-type') || 'application/octet-stream');
            const total = Number((/\/(\d+)$/.exec(up.headers.get('content-range') || '') || [])[1]);
            // Aralık desteklenmiyorsa ya da toplam boy bilinmiyorsa gelen olduğu gibi aktarılır
            if (up.status !== 206 || !total) { pos = 0; await pump(up); return res.end(); }
            const end = Math.min(last, total - 1);
            res.status(m ? 206 : 200);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Length', String(end - pos + 1));
            if (m) res.setHeader('Content-Range', `bytes ${pos}-${end}/${total}`);
            let broken = 0;
            for (;;) {
                const before = pos;
                try { await pump(up); } catch (e) { if (ac.signal.aborted) return; }
                if (ac.signal.aborted) return;
                if (pos > end) return res.end();
                // Aralık bitti ya da bağlantı koptu: kaldığı bayttan sürer; hiç ilerlemiyorsa vazgeçilir
                broken = pos > before ? 0 : broken + 1;
                if (broken > 3) throw new Error('veri gelmiyor');
                up = await this._get(s, pos, Math.min(end, pos + this.chunk - 1), ac.signal);
                // Yarıda reddedildi: bağlantı kapatılır, FFmpeg yeniden bağlanınca kodu görür ve adres yenilenir
                if (up.status !== 206) throw new Error(`HTTP ${up.status}`);
            }
        } catch (e) {
            if (ac.signal.aborted) return;
            this.logger.debug?.('RELAY', `Video akışı kesildi: ${e.message}`);
            if (res.headersSent) res.destroy(); else res.status(502).end();
        }
    }

    registerRoutes(app) {
        // Sadece bu bilgisayardaki FFmpeg kullanır
        app.get('/relay/:id/media', (req, res) => { if (!isLoopback(req.socket.remoteAddress)) return res.status(403).end(); this.media(req, res); });
    }
}

module.exports = { RangeRelay };
