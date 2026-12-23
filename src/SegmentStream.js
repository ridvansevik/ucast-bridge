/**
 * SegmentStream — sunucunun ürettiği canlı parçaları TV'ye kesintisiz tek bir TS akışı olarak verir.
 *
 * Kutunun oynatıcısı canlı HLS listesini düzgün takip edemiyor: listeyi her yenileyişinde birkaç parça geriden
 * başlayıp aynı yeri yeniden oynatıyor (bkz. HlsTools.Bridge.relay). Sürekli akışta liste olmadığı için bu olmaz.
 */
const fs = require('fs');

const HEADERS = {
    'Content-Type': 'video/mp2t',
    'Connection': 'keep-alive',
    'Cache-Control': 'no-cache, no-store',
    'Accept-Ranges': 'none',
    'transferMode.dlna.org': 'Streaming',
    'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class SegmentStream {
    constructor({ pollMs = 100 } = {}) {
        this.pollMs = pollMs;
        this.clients = new Set(); // { waiting }: waiting → TV okumuyor (duraklatıldı / tamponu dolu)
    }

    /** TV bağlı ve yayını okuyor mu */
    get reading() { return [...this.clients].some(c => !c.waiting); }

    /**
     * @param {{
     *   first: () => number|null,                     bağlanan TV'nin başlayacağı parça (henüz yoksa null)
     *   get: (n: number) => string|null|undefined,    parçanın dosyası; undefined: henüz hazır değil, null: artık yok
     *   alive: () => boolean                          yayın sürüyor mu
     * }} src
     */
    async serve(req, res, src) {
        res.writeHead(200, HEADERS);
        if (req.method === 'HEAD') return res.end();
        res.flushHeaders();
        const me = { waiting: false };
        let closed = false, wake = null;
        res.on('close', () => { closed = true; if (wake) wake(); });
        res.on('error', () => { });
        this.clients.add(me);
        try {
            let n = null;
            while (!closed && src.alive()) {
                if (n === null) n = src.first();
                const file = n === null ? undefined : src.get(n);
                if (file === undefined) { await sleep(this.pollMs); continue; }
                // TV çok geride kaldı (uzun duraklama): canlıya yakın yerden sürer
                if (file === null) { n = null; await sleep(this.pollMs); continue; }
                let data = null;
                try { data = await fs.promises.readFile(file); } catch (e) { /* bu arada silindi */ }
                n++;
                if (!data || closed) continue;
                if (!res.write(data) && !closed) {
                    me.waiting = true;
                    await new Promise((r) => { wake = r; res.once('drain', r); });
                    wake = null;
                    me.waiting = false;
                }
            }
        } finally {
            this.clients.delete(me);
            if (!closed) res.end();
        }
    }
}

module.exports = { SegmentStream };
