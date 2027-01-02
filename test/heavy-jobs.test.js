/**
 * Sunucuyu bekleten işler: büyük listeler ayrı iş parçacığında, büyük API cevapları sıkıştırılmış, ağ kartları bellekten.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const os = require('os');
const zlib = require('zlib');
const express = require('express');
const HeavyJobs = require('../src/HeavyJobs');
const M3uParser = require('../src/M3uParser');
const LocalNet = require('../src/LocalNet');
const { Epg } = require('../src/Epg');
const { jsonGzip } = require('../src/JsonGzip');
const { XtreamClient } = require('../src/Xtream');

const m3u = (n) => '#EXTM3U\n' + Array.from({ length: n }, (_, i) => `#EXTINF:-1 tvg-id="k${i}" tvg-logo="http://logo/${i}.png" group-title="Ulusal Ş",Kanal İĞ ${i}\nhttp://ornek.test/${i}.ts\n`).join('');
const bytes = (s) => new TextEncoder().encode(s);

test('M3U: iş parçacığındaki sonuç doğrudan çözmeyle aynı, Türkçe harfler korunur', async () => {
    const data = bytes('\uFEFF' + m3u(300));
    const inline = await HeavyJobs.run('m3u', data);
    const threaded = await HeavyJobs.run('m3u', data, {}, { inlineBytes: 0 });
    assert.strictEqual(threaded.channels.length, 300);
    assert.deepStrictEqual(threaded, inline);
    assert.deepStrictEqual(threaded.channels[7], { name: 'Kanal İĞ 7', logo: 'http://logo/7.png', tvgId: 'k7', group: 'Ulusal Ş', url: 'http://ornek.test/7.ts' });
});

test('M3U: web sayfası gelirse iki yolda da anlaşılır hata', async (t) => {
    for (const size of [10, 400 * 1024]) {
        t.mock.method(globalThis, 'fetch', async () => new Response('<html>' + ' '.repeat(size)));
        await assert.rejects(M3uParser.fetchAndParse(`http://ornek.test/${size}`), (e) => e.code === 'M3U_INVALID' && /web sayfası/.test(e.message));
    }
});

test('iş parçacığındaki hata söze döner, sunucuyu düşürmez', async () => {
    await assert.rejects(HeavyJobs.run('yok', bytes('x'), {}, { inlineBytes: 0 }), /not a function/);
});

test('rehber: iş parçacığında çözülen büyük dosyada program ve önbellek doğru', async () => {
    const now = Date.UTC(2026, 10, 25, 12);
    const p = (n) => String(n).padStart(2, '0');
    const stamp = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`; };
    const x = ['<tv>'];
    for (let c = 0; c < 200; c++) {
        x.push(`<channel id="k${c}"><display-name>Kanal ${c}</display-name></channel>`);
        for (let i = 0; i < 40; i++) x.push(`<programme start="${stamp(now + i * 36e5)}" stop="${stamp(now + (i + 1) * 36e5)}" channel="k${c}"><title>Dizi ${i} &amp; Ş</title><desc>${'uzun açıklama '.repeat(12)}</desc></programme>`);
    }
    x.push('</tv>');
    const fs = require('fs'), path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-epg-'));
    const cacheFile = path.join(dir, 'epg.json');
    const mk = () => new Epg({ url: () => 'http://rehber.test/x.xml', cacheFile, now: () => now + 1000, fetchImpl: async () => new Response(x.join('\n')) });
    const e = mk();
    assert.strictEqual(await e.ensure(), true);
    assert.strictEqual(e.nowNext('k5').now.title, 'Dizi 0 & Ş');
    // Yeniden açılışta aynı rehber önbellekten gelir
    const again = mk();
    assert.deepStrictEqual(again.data, JSON.parse(JSON.stringify({ ...e.data })));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('ağ kartları 3 sn bellekten verilir', (t) => {
    const m = t.mock.method(os, 'networkInterfaces', () => ({ wifi: [] }));
    const a = LocalNet.interfaces();
    assert.strictEqual(LocalNet.interfaces(), a);
    assert.strictEqual(m.mock.callCount(), 1);
});

test('Xtream: liste her sayfada baştan çevrilmez, yenilenince ve kategori adı gelince yenilenir', async () => {
    let cats = null, streams = [{ stream_id: 1, name: 'Bir', category_id: '5' }];
    const c = new XtreamClient({ host: 'http://x.test', username: 'a', password: 'b' }, {
        fetchImpl: async (u) => {
            const body = u.includes('categories') ? cats : streams;
            return { ok: !!body, status: body ? 200 : 500, headers: new Map(), text: async () => JSON.stringify(body) };
        }
    });
    const first = await c.live();
    assert.strictEqual(first[0].group, 'Diğer');
    assert.strictEqual(await c.live(), first);
    cats = [{ category_id: '5', category_name: 'Ulusal' }];
    assert.strictEqual((await c.live())[0].group, 'Ulusal');
    c.cache.delete('live:');
    streams = [{ stream_id: 2, name: 'İki', category_id: '5' }];
    assert.strictEqual((await c.live())[0].name, 'İki');
});

test('büyük cevap sıkıştırılır; küçük cevap, istemeyen ve aynı bilgisayar olduğu gibi alır', async (t) => {
    let local = false;
    const app = express();
    app.use(jsonGzip({ isLocal: () => local }));
    const big = { items: Array.from({ length: 3000 }, (_, i) => ({ ad: `Kanal İŞ ${i}` })) };
    app.get('/buyuk', (q, r) => r.status(201).json(big));
    app.get('/etiket', (q, r) => r.json(big));
    app.get('/kucuk', (q, r) => r.json({ ok: 1 }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    t.after(() => srv.close());
    const get = (path, headers = {}) => new Promise((ok, no) => http.get({ port: srv.address().port, host: '127.0.0.1', path, headers }, (r) => {
        const b = []; r.on('data', d => b.push(d)); r.on('end', () => ok({ s: r.statusCode, h: r.headers, b: Buffer.concat(b) }));
    }).on('error', no));
    const gz = { 'accept-encoding': 'gzip, deflate' };

    const a = await get('/buyuk', gz);
    assert.strictEqual(a.s, 201);
    assert.strictEqual(a.h['content-encoding'], 'gzip');
    assert.match(a.h['content-type'], /^application\/json; charset=utf-8/);
    assert.match(a.h.vary, /Accept-Encoding/);
    assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(a.b)), big);
    assert.ok(a.b.length < JSON.stringify(big).length / 4);

    const k = await get('/kucuk', gz);
    assert.strictEqual(k.h['content-encoding'], undefined);
    assert.match(k.h['content-type'], /^application\/json/);
    assert.deepStrictEqual(JSON.parse(k.b), { ok: 1 });
    assert.strictEqual((await get('/buyuk')).h['content-encoding'], undefined);

    const e = await get('/etiket', gz);
    assert.strictEqual((await get('/etiket', { ...gz, 'if-none-match': e.h.etag })).s, 304);
    local = true;
    assert.strictEqual((await get('/buyuk', gz)).h['content-encoding'], undefined);
});
