/**
 * StreamProbe — IPTV yayın adreslerinin açılıp açılmadığını yoklar.
 * Sadece başlıklara bakar (ilk 2 KB istenir, hemen kesilir); yayın indirilmez.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

class StreamProbe {
    /** @param {{ fetchImpl?: Function, timeoutMs?: number, concurrency?: number }} [opts] */
    constructor({ fetchImpl = (...a) => fetch(...a), timeoutMs = 6000, concurrency = 16 } = {}) {
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.concurrency = concurrency;
    }

    /** @returns {Promise<{ ok: boolean, reason?: string }>} */
    async probe(url) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            const r = await this.fetch(url, { headers: { 'User-Agent': UA, Range: 'bytes=0-2047' }, redirect: 'follow', signal: controller.signal });
            const type = String((r.headers && r.headers.get && r.headers.get('content-type')) || '').toLowerCase();
            controller.abort(); // canlı yayınsa sonsuza kadar inmesin
            if (r.status >= 400) return { ok: false, reason: `HTTP ${r.status}` };
            if (type.includes('text/html')) return { ok: false, reason: 'web sayfası döndü' };
            return { ok: true };
        } catch (e) {
            const code = e.cause && e.cause.code;
            return { ok: false, reason: e.name === 'AbortError' ? 'zaman aşımı' : code === 'ENOTFOUND' ? 'adres yok' : code || 'bağlanamadı' };
        } finally {
            clearTimeout(timer);
        }
    }

    /** Birçok adresi aynı anda en fazla `concurrency` tane olacak şekilde yoklar → { url: sonuç } */
    async probeMany(urls) {
        const results = {};
        let index = 0;
        const worker = async () => {
            while (index < urls.length) {
                const u = urls[index++];
                results[u] = await this.probe(u);
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, urls.length) }, worker));
        return results;
    }
}

module.exports = { StreamProbe };
