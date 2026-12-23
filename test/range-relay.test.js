const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { RangeRelay } = require('../src/RangeRelay');

const DATA = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const YT = 'https://rr1---sn-x.googlevideo.com/videoplayback?id=1';

/** Sahte site: istenen aralıkları kaydeder. fail(n): n. istekte dönülecek kod ya da 'cut' (yarıda kopar) */
function site(asked, fail = () => 0) {
    return async (url, { headers }) => {
        const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
        asked.push([a, b]);
        const f = fail(asked.length);
        if (typeof f === 'number' && f) return new Response('', { status: f });
        const end = Math.min(b, DATA.length - 1);
        let body = DATA.subarray(a, end + 1);
        if (f === 'cut') {
            const half = body.subarray(0, body.length >> 1);
            body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(half)); }, pull(c) { c.error(new Error('koptu')); } });
        }
        return new Response(body, { status: 206, headers: { 'content-range': `bytes ${a}-${end}/${DATA.length}`, 'content-type': 'video/mp4' } });
    };
}

async function withRelay(fetchImpl, fn) {
    const app = { get(p, h) { this.h = h; } };
    const srv = http.createServer((req, res) => {
        res.status = (c) => { res.statusCode = c; return res; };
        req.params = { id: req.url.split('/')[2] };
        app.h(req, res);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const relay = new RangeRelay({ port: srv.address().port, logger: {}, fetchImpl, sleep: async () => { }, chunk: 300 });
    relay.registerRoutes(app);
    try { await fn(relay); } finally { srv.closeAllConnections(); srv.close(); }
}
const get = async (url, range) => { const r = await fetch(url, { headers: range ? { Range: range } : {} }); return { r, b: Buffer.from(await r.arrayBuffer()) }; };

test('yalnız YouTube dosyaları aracıya verilir', () => {
    const relay = new RangeRelay({ port: 1 });
    assert.match(relay.wrap(YT), /^http:\/\/127\.0\.0\.1:1\/relay\/[0-9a-f]+\/media$/);
    for (const u of ['https://manifest.googlevideo.com/api/manifest/hls_playlist/x.m3u8', 'https://site.com/videoplayback', 'https://evilgooglevideo.com/videoplayback', 'C:\\film.mp4', '']) {
        assert.equal(relay.wrap(u), u);
    }
});

test('açık uçlu istek siteye sınırlı aralıklarla gider, dosya eksiksiz gelir', async () => {
    const asked = [];
    await withRelay(site(asked), async (relay) => {
        const { r, b } = await get(relay.wrap(YT), 'bytes=0-');
        assert.equal(r.status, 206);
        assert.equal(r.headers.get('content-range'), 'bytes 0-999/1000');
        assert.equal(r.headers.get('content-length'), '1000');
        assert.ok(b.equals(DATA));
        assert.deepEqual(asked, [[0, 299], [300, 599], [600, 899], [900, 999]]);
    });
});

test('ortadan (sarma), sonu belli ve aralıksız istekler', async () => {
    await withRelay(site([]), async (relay) => {
        const u = relay.wrap(YT);
        assert.ok((await get(u, 'bytes=450-')).b.equals(DATA.subarray(450)));
        assert.ok((await get(u, 'bytes=10-19')).b.equals(DATA.subarray(10, 20)));
        const whole = await get(u);
        assert.equal(whole.r.status, 200);
        assert.ok(whole.b.equals(DATA));
    });
});

test('bağlantı yarıda koparsa ve site geçici hata verirse kaldığı bayttan sürer', async () => {
    await withRelay(site([], n => ({ 1: 503, 3: 'cut', 4: 500 }[n] || 0)), async (relay) => {
        assert.ok((await get(relay.wrap(YT), 'bytes=0-')).b.equals(DATA));
    });
});

test('403 aynen geçer (adres yenileme bunu bekler); yarıda gelirse bağlantı kesilir', async () => {
    await withRelay(site([], () => 403), async (relay) => {
        assert.equal((await get(relay.wrap(YT), 'bytes=0-')).r.status, 403);
        assert.equal((await fetch(`http://127.0.0.1:${relay.port}/relay/yok/media`)).status, 404);
    });
    await withRelay(site([], n => (n > 1 ? 403 : 0)), async (relay) => {
        await assert.rejects(get(relay.wrap(YT), 'bytes=0-'));
    });
});

test('ev ağından gelen istek reddedilir', () => {
    let h; new RangeRelay({ port: 1 }).registerRoutes({ get: (p, f) => { h = f; } });
    let code = 0;
    h({ socket: { remoteAddress: '192.168.1.20' }, params: { id: 'x' }, headers: {} }, { status(c) { code = c; return { end() { } }; } });
    assert.equal(code, 403);
});
