/**
 * Film sitesi aracısı (src/HlsRelay.js): liste yeniden yazma, 429'da bekleyip yeniden deneme,
 * alan adı sırası, sadece bu bilgisayara açık olması, FFmpeg zaman aşımı.
 * Gerçek siteye gidilmez: sahte fetch ve sahte saat kullanılır.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { HlsRelay, HostLimiter, politeFetch, rewritePlaylist, retryAfterMs } = require('../src/HlsRelay');
const TranscodeEngine = require('../src/TranscodeEngine');

const quiet = { info() {}, warn() {}, error() {} };
const resp = (status, body = '', headers = {}) => new Response(status === 204 ? null : body, { status, headers });

test('liste yeniden yazılır: parçalar /seg, alt listeler /list.m3u8 üzerinden', () => {
    const media = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg1.ts?t=1\n#EXTINF:6,\nhttps://cdn.b.com/seg2.ts\n#EXT-X-ENDLIST';
    const out = rewritePlaylist(media, 'https://a.com/film/index.m3u8', '/relay/x/list.m3u8', '/relay/x/seg').split('\n');
    assert.equal(out[2], `#EXT-X-KEY:METHOD=AES-128,URI="/relay/x/seg?u=${encodeURIComponent('https://a.com/film/key.bin')}"`);
    assert.equal(out[3], `#EXT-X-MAP:URI="/relay/x/seg?u=${encodeURIComponent('https://a.com/film/init.mp4')}"`);
    assert.equal(out[5], `/relay/x/seg?u=${encodeURIComponent('https://a.com/film/seg1.ts?t=1')}`);
    assert.equal(out[7], `/relay/x/seg?u=${encodeURIComponent('https://cdn.b.com/seg2.ts')}`);
    assert.equal(out[8], '#EXT-X-ENDLIST');

    const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/tr.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720p/playlist?id=7\n';
    const m = rewritePlaylist(master, 'https://a.com/m.m3u8', '/L', '/S').split('\n');
    assert.match(m[1], /URI="\/L\?u=https%3A%2F%2Fa\.com%2Faudio%2Ftr\.m3u8"/);
    assert.equal(m[3], `/L?u=${encodeURIComponent('https://a.com/720p/playlist?id=7')}`);  // adı .m3u8 olmasa da alt liste
});

test('Retry-After: saniye ya da tarih', () => {
    assert.equal(retryAfterMs('3'), 3000);
    assert.equal(retryAfterMs(null), null);
    assert.equal(retryAfterMs('saçma'), null);
    assert.equal(retryAfterMs(new Date(10000).toUTCString(), 4000), 6000);
});

test('429: sitenin söylediği kadar bekleyip yeniden dener; söylemezse artan aralıkla', async () => {
    const sleeps = [];
    const answers = [resp(429, '', { 'Retry-After': '2' }), resp(429), resp(503), resp(200, 'tamam')];
    const res = await politeFetch('https://a.com/s.ts', { fetchImpl: async () => answers.shift(), sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(await res.text(), 'tamam');
    assert.deepEqual(sleeps, [2000, 2000, 4000]);  // 1. Retry-After, 2. ve 3. deneme 2^n sn
});

test('vazgeçme: toplam bekleme sınırı aşılınca son yanıt döner; 404 hiç beklemeden döner', async () => {
    let calls = 0;
    const res = await politeFetch('https://a.com/s.ts', { fetchImpl: async () => { calls++; return resp(429); }, sleep: async () => {}, maxWaitMs: 7000 });
    assert.equal(res.status, 429);
    assert.equal(calls, 4);                       // 1 + 2 + 4 sn bekleme = 7 sn
    calls = 0;
    const nf = await politeFetch('https://a.com/s.ts', { fetchImpl: async () => { calls++; return resp(404); }, sleep: async () => {} });
    assert.equal(nf.status, 404);
    assert.equal(calls, 1);
});

test('bağlantı hatası da yeniden denenir; iptal edilince hemen durur', async () => {
    let calls = 0;
    const res = await politeFetch('https://a.com/s.ts', {
        fetchImpl: async () => { if (++calls < 3) throw new Error('ECONNRESET'); return resp(200, 'ok'); }, sleep: async () => {}
    });
    assert.equal(res.status, 200);
    const ac = new AbortController(); ac.abort();
    await assert.rejects(politeFetch('https://a.com/s.ts', { signal: ac.signal, fetchImpl: async () => resp(200) }), { name: 'AbortError' });
});

test('alan adı sırası: en fazla 2 eşzamanlı istek; "bekle" denince bütün istekler bekler', async () => {
    let t = 0;
    const lim = new HostLimiter({ concurrency: 2, gapMs: 0, now: () => t, sleep: async (ms) => { t += ms; } });
    let active = 0, peak = 0;
    const job = () => lim.run('a.com', async () => { active++; peak = Math.max(peak, active); await new Promise(r => setImmediate(r)); active--; });
    await Promise.all([job(), job(), job(), job(), job()]);
    assert.equal(peak, 2);
    lim.pause('a.com', 5000);
    const before = t;
    await lim.run('a.com', async () => {});
    assert.equal(t - before, 5000);
    await lim.run('b.com', async () => {});          // başka alan adı etkilenmez
    assert.equal(t - before, 5000);
});

async function relayServer(fetchImpl, opts = {}) {
    const app = express();
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const relay = new HlsRelay({ port: server.address().port, logger: quiet, fetchImpl, sleep: async () => {}, ...opts });
    relay.registerRoutes(app);
    return { relay, server, base: `http://127.0.0.1:${server.address().port}` };
}

test('aracı: liste ve parça aktarılır, film listesi önbellekten verilir, tarayıcı başlıkları eklenir', async () => {
    const seen = [];
    const fetchImpl = async (url, { headers }) => {
        seen.push({ url, headers });
        if (url.endsWith('.m3u8')) return Object.defineProperty(resp(200, '#EXTM3U\n#EXTINF:6,\np1.ts\n#EXT-X-ENDLIST\n'), 'url', { value: url });
        return resp(200, 'TSVERI', { 'Content-Type': 'video/mp2t' });
    };
    const { relay, server } = await relayServer(fetchImpl, {
        mediaHeaders: { merge: (base, url) => ({ ...base, Cookie: url.includes('a.com') ? 'oturum=1' : '' }) }
    });
    try {
        const url = relay.wrap('https://a.com/film/index.m3u8', { referer: 'https://site.com/izle/1' });
        assert.ok(HlsRelay.isRelayUrl(url));
        assert.ok(!HlsRelay.isRelayUrl('https://a.com/film/index.m3u8'));
        const list = await (await fetch(url)).text();
        const seg = list.split('\n').find(l => l.includes('/seg?u='));
        assert.ok(seg);
        const r = await fetch(new URL(seg, url));
        assert.equal(await r.text(), 'TSVERI');
        await fetch(url);                                   // ikinci kez: siteye gidilmez
        assert.equal(seen.filter(s => s.url.endsWith('.m3u8')).length, 1);
        assert.equal(seen[0].headers.Referer, 'https://site.com/izle/1');
        assert.equal(seen[0].headers.Origin, 'https://site.com');
        assert.equal(seen[0].headers.Cookie, 'oturum=1');
    } finally { server.close(); }
});

test('aracı: vazgeçilen parça 30 sn boyunca siteye tekrar sorulmaz (FFmpeg\'in art arda denemeleri)', async () => {
    let calls = 0;
    const { relay, server, base } = await relayServer(async () => { calls++; return resp(429); }, { maxWaitMs: 3000 });
    try {
        const id = new URL(relay.wrap('https://a.com/i.m3u8')).pathname.split('/')[2];
        const seg = `${base}/relay/${id}/seg?u=${encodeURIComponent('https://a.com/p9.ts')}`;
        assert.equal((await fetch(seg)).status, 429);
        const first = calls;
        assert.equal((await fetch(seg)).status, 502);
        assert.equal((await fetch(seg)).status, 502);
        assert.equal(calls, first);
        assert.equal(relay.stats.failed, 1);
        // Bilinmeyen oturum / adres olmayan istek
        assert.equal((await fetch(`${base}/relay/yok/seg?u=https%3A%2F%2Fa.com%2Fx.ts`)).status, 404);
        assert.equal((await fetch(`${base}/relay/${id}/seg?u=file%3A%2F%2F%2Fc%3A%2Fx`)).status, 404);
    } finally { server.close(); }
});

test('aracı ev ağından gelen isteği reddeder (açık vekil sunucu olmaz)', async () => {
    const relay = new HlsRelay({ port: 1, logger: quiet });
    const routes = {};
    relay.registerRoutes({ get: (p, guard, h) => { routes[p] = guard; } });
    const run = (addr) => {
        let status = 0, passed = false;
        routes['/relay/:id/seg']({ socket: { remoteAddress: addr } }, { status: (s) => { status = s; return { end() {} }; } }, () => { passed = true; });
        return passed ? 'geçti' : status;
    };
    assert.equal(run('127.0.0.1'), 'geçti');
    assert.equal(run('::ffff:127.0.0.1'), 'geçti');
    assert.equal(run('::1'), 'geçti');
    assert.equal(run('192.168.1.52'), 403);
    assert.equal(run('::ffff:192.168.1.20'), 403);
});

test('FFmpeg aracı adresinde 75 sn bekler (aracı beklerken pes etmesin), sitede 15 sn', () => {
    const e = new TranscodeEngine();
    const relayUrl = 'http://127.0.0.1:3000/relay/ab12cd/list.m3u8?u=x';
    const args = e._buildArgs({ video: relayUrl, isHls: true, audio: relayUrl, audioIsHls: true, encoder: 'libx264', height: 720, referer: 'https://site.com/izle' });
    const timeouts = args.map((a, i) => (a === '-rw_timeout' ? args[i + 1] : null)).filter(Boolean);
    assert.deepEqual(timeouts, ['75000000', '75000000']);
    // Aracıya sitenin Origin/Referer'ı gönderilmez (sunucunun "başka siteden istek" koruması reddediyordu)
    const hdrs = args.map((a, i) => (a === '-headers' ? args[i + 1] : null)).filter(Boolean);
    assert.equal(hdrs.length, 2);
    for (const h of hdrs) { assert.doesNotMatch(h, /Origin|Referer/); assert.match(h, /User-Agent/); }
    const direct = e._buildArgs({ video: 'https://a.com/i.m3u8', isHls: true, encoder: 'libx264', height: 720 });
    assert.equal(direct[direct.indexOf('-rw_timeout') + 1], '15000000');
});

test('film listesi: siteye doğrudan giden HLS daha yavaş okunur (429 riski), aracı ve yerel dosya hızlı', (t) => {
    if (!TranscodeEngine.supportsReadRate()) return t.skip('FFmpeg -readrate_initial_burst desteklemiyor');
    const e = new TranscodeEngine();
    const vod = { pattern: 'C:/x/r1_%05d.ts', list: 'C:/x/r1.csv', readRate: 3, startNumber: 0, offset: 0, times: [] };
    const rates = (data) => {
        const a = e._buildArgs({ encoder: 'libx264', height: 720, vod: true, ...data }, vod);
        return a.map((x, i) => (x === '-readrate' ? `${a[i + 1]}/${a[i + 3]}` : null)).filter(Boolean);
    };
    assert.deepEqual(rates({ video: 'https://cdn/stream?id=7', isHls: true, audio: 'https://cdn/tr?id=7', audioIsHls: true }), ['2/10', '2/10']);
    assert.deepEqual(rates({ video: 'http://127.0.0.1:3000/relay/ab12/list.m3u8?u=x', isHls: true }), ['3/30']);
    assert.deepEqual(rates({ video: 'C:/film.mkv', isFile: true }), ['3/30']);
});

test('aracı: site parçayı sıkıştırıp (gzip) gönderirse parça bozulmadan aktarılır', async (t) => {
    const zlib = require('zlib');
    const body = Buffer.alloc(188 * 500, 0x47);
    const gz = zlib.gzipSync(body);
    const up = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Encoding': 'gzip', 'Content-Length': gz.length }); r.end(gz); });
    await new Promise(ok => up.listen(0, '127.0.0.1', ok));
    const relay = new HlsRelay({ port: 1, logger: quiet });
    const app = express();
    relay.registerRoutes(app);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(ok => srv.once('listening', ok));
    t.after(() => { up.close(); srv.close(); });
    const id = relay.wrap('x').split('/relay/')[1].split('/')[0];
    const u = `http://127.0.0.1:${srv.address().port}/relay/${id}/seg?u=${encodeURIComponent(`http://127.0.0.1:${up.address().port}/a.ts`)}`;
    const got = await new Promise((ok, no) => http.get(u, (r) => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => ok(Buffer.concat(c))); }).on('error', no));
    assert.equal(got.length, body.length);
    assert.ok(got.equals(body));
});

test('HLS köprüsü (FFmpeg\'siz): sıkıştırılmış parça TV\'ye bozulmadan gider', async (t) => {
    const zlib = require('zlib');
    const { Bridge } = require('../src/HlsTools');
    const body = Buffer.alloc(188 * 400, 0x47);
    const gz = zlib.gzipSync(body);
    const up = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Encoding': 'gzip', 'Content-Length': gz.length }); r.end(gz); });
    await new Promise(ok => up.listen(0, '127.0.0.1', ok));
    const bridge = new Bridge();
    const app = express();
    bridge.registerRoutes(app);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(ok => srv.once('listening', ok));
    t.after(() => { up.close(); srv.close(); });
    const id = bridge.create({ variantUrl: `http://127.0.0.1:${up.address().port}/v.m3u8`, referer: '', isLive: false, title: 't' });
    const u = `http://127.0.0.1:${srv.address().port}/live/${id}/seg?u=${encodeURIComponent(`http://127.0.0.1:${up.address().port}/a.ts`)}`;
    const got = await new Promise((ok, no) => http.get(u, (r) => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => ok(Buffer.concat(c))); }).on('error', no));
    assert.ok(got.equals(body));
});
