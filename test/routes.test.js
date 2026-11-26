/**
 * server.js'den ayrılan modüller: AppContext, RouteModule ve IPTV / Xtream / rehber / istatistik uçları.
 * Gerçek bir Express uygulaması rastgele portta açılır; hizmetler sahtedir (ağ, dosya, TV yok).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { RouteModule } = require('../src/core/RouteModule');
const { XtreamService } = require('../src/services/XtreamService');
const { StreamProbe } = require('../src/services/StreamProbe');
const { XtreamClient, XtreamStore } = require('../src/Xtream');
const { Epg } = require('../src/Epg');
const { IptvRoutes } = require('../src/routes/IptvRoutes');
const { XtreamRoutes } = require('../src/routes/XtreamRoutes');
const { EpgRoutes } = require('../src/routes/EpgRoutes');
const { StatsRoutes } = require('../src/routes/StatsRoutes');

const quietLogger = { info() {}, warn() {}, error() {} };
const errors = {
    sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '' }),
    handleError: (res, err) => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL' })
};

/** Modülleri bağlayıp rastgele portta açar; { base, close } */
async function serve(ctx, modules) {
    const app = express();
    app.use(express.json());
    for (const M of modules) new M(ctx).mount(app);
    app.use((req, res) => res.status(404).json({ success: false, code: 'NOT_FOUND' }));
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
const getJson = async (url, opts = {}) => {
    const r = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    return { status: r.status, body: await r.json() };
};
const mkConfig = (values = {}) => ({ get: (k) => values[k] });

test('AppContext: kayıt, bulunamayan hizmet, eksik bağımlılık', () => {
    const ctx = new AppContext({ config: mkConfig(), logger: quietLogger, errors });
    const svc = {};
    assert.strictEqual(ctx.register('a', svc), svc);
    assert.strictEqual(ctx.get('a'), svc);
    assert.ok(ctx.has('a') && !ctx.has('b'));
    assert.throws(() => ctx.register('a', {}), /zaten kayıtlı/);
    assert.throws(() => ctx.get('b'), /kayıtlı değil/);
    assert.throws(() => new AppContext({ config: {}, errors }), /config.get/);
    assert.throws(() => new RouteModule(ctx), /türetin/);
});

test('RouteModule: async hata JSON\'a çevrilir, onError geçersiz kılınabilir', async () => {
    class Boom extends RouteModule {
        routes(r) {
            r.get('/boom', this.handle(async () => { throw new Error('patladı'); }));
            r.get('/ok', this.handle(async (req, res) => res.json({ success: true, me: this instanceof Boom })));
        }
    }
    class Custom extends Boom { onError(err, req, res) { this.fail(res, 418, 'özel: ' + err.message, { code: 'CUSTOM' }); } }
    const ctx = new AppContext({ config: mkConfig(), logger: quietLogger, errors });
    let srv = await serve(ctx, [Boom]);
    assert.deepStrictEqual((await getJson(srv.base + '/boom')).body, { success: false, error: 'patladı', code: 'INTERNAL' });
    assert.strictEqual((await getJson(srv.base + '/ok')).body.me, true, 'işleyicide this = modül');
    await srv.close();
    srv = await serve(ctx, [Custom]);
    const r = await getJson(srv.base + '/boom');
    assert.strictEqual(r.status, 418);
    assert.strictEqual(r.body.code, 'CUSTOM');
    await srv.close();
});

// ─── Sahte Xtream sağlayıcısı ───
const XT = {
    '': { user_info: { auth: 1, exp_date: '1893456000', max_connections: '1' }, server_info: { timezone: 'UTC' } },
    get_live_categories: [{ category_id: '1', category_name: 'Ulusal' }],
    get_live_streams: [{ stream_id: 1, name: 'Çay TV', epg_channel_id: 'cay.tr', category_id: '1', tv_archive: 1, tv_archive_duration: 2 }, { stream_id: 2, name: 'Spor', category_id: '1' }],
    get_vod_categories: [],
    get_vod_streams: [{ stream_id: 5, name: 'Eski', added: '1' }, { stream_id: 6, name: 'Yeni', added: '9' }]
};
const xtFetch = async (url) => {
    const u = new URL(url);
    const body = u.searchParams.get('password') !== 'p' ? { user_info: { auth: 0 } } : XT[u.searchParams.get('action') || ''] ?? [];
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(body) };
};

test('XtreamRoutes + XtreamService: giriş, şifresiz cevap, liste, arama, catch-up, hatalar', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xtr-'));
    const xtream = new XtreamService({ store: new XtreamStore(path.join(dir, 'acc.json')), clientFactory: (acc) => new XtreamClient(acc, { fetchImpl: xtFetch }) });
    const ctx = new AppContext({ config: mkConfig(), logger: quietLogger, errors });
    ctx.register('xtream', xtream);
    const srv = await serve(ctx, [XtreamRoutes]);
    try {
        assert.deepStrictEqual((await getJson(srv.base + '/api/xtream')).body, { success: true, account: null });
        assert.strictEqual((await getJson(srv.base + '/api/xtream/items?type=live')).status, 409, 'hesap yokken liste yok');

        let r = await getJson(srv.base + '/api/xtream', { method: 'POST', body: { host: 'ftp://x', username: 'u', password: 'p' } });
        assert.strictEqual(r.status, 400);
        r = await getJson(srv.base + '/api/xtream', { method: 'POST', body: { host: 'h.example:81', username: 'u', password: 'yanlis' } });
        assert.strictEqual(r.status, 422);
        assert.strictEqual(r.body.code, 'XTREAM_AUTH');
        r = await getJson(srv.base + '/api/xtream', { method: 'POST', body: { host: 'http://h.example:81/get.php?username=u&password=p' } });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.account, { host: 'http://h.example:81', username: 'u', liveFormat: 'ts' });

        // Şifre boş bırakılarak aynı hesap düzenlenebilir (kayıtlı şifre kullanılır)
        r = await getJson(srv.base + '/api/xtream', { method: 'POST', body: { host: 'h.example:81', username: 'u', password: '', liveFormat: 'm3u8' } });
        assert.strictEqual(r.body.account.liveFormat, 'm3u8');

        const acc = await getJson(srv.base + '/api/xtream');
        assert.ok(!JSON.stringify(acc.body).includes('"p"'), 'şifre panele gitmez');

        r = await getJson(srv.base + '/api/xtream/items?type=live&q=cay');
        assert.strictEqual(r.body.total, 1, 'arama Türkçe karakter duyarsız');
        assert.strictEqual(r.body.items[0].url, 'http://h.example:81/live/u/p/1.m3u8');
        r = await getJson(srv.base + '/api/xtream/items?type=vod&sort=new');
        assert.deepStrictEqual(r.body.items.map(x => x.name), ['Yeni', 'Eski']);
        assert.strictEqual((await getJson(srv.base + '/api/xtream/items?type=film')).status, 400);
        assert.strictEqual((await getJson(srv.base + '/api/xtream/series/abc')).status, 400);

        const start = Date.UTC(2026, 0, 2, 10, 0);
        r = await getJson(`${srv.base}/api/xtream/catchup?stream=1&start=${start}&end=${start + 90 * 60000}`);
        assert.deepStrictEqual(r.body, { success: true, url: 'http://h.example:81/timeshift/u/p/90/2026-01-02:10-00/1.ts', duration: 5400 });
        assert.strictEqual((await getJson(`${srv.base}/api/xtream/catchup?stream=1&start=${Date.now() + 3600e3}&end=${Date.now() + 7200e3}`)).body.code, 'CATCHUP_FUTURE');

        assert.strictEqual(xtream.xmltvUrl(), 'http://h.example:81/xmltv.php?username=u&password=p');
        await getJson(srv.base + '/api/xtream', { method: 'DELETE' });
        assert.strictEqual(xtream.enabled, false);
        assert.strictEqual(xtream.xmltvUrl(), '');
    } finally { await srv.close(); }
});

const T0 = Date.UTC(2026, 10, 25, 18, 0);
const tm = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const XML = `<tv><channel id="cay.tr"><display-name>Çay TV</display-name></channel>
<programme start="${tm(T0)}" stop="${tm(T0 + 3600e3)}" channel="cay.tr"><title>Sabah</title><desc>Kahvaltı</desc></programme>
<programme start="${tm(T0 + 3600e3)}" stop="${tm(T0 + 7200e3)}" channel="cay.tr"><title>Öğle</title></programme></tv>`;

test('EpgRoutes: kapalı rehber, şu an / sırada, ızgara, Xtream adresi gizlenir', async () => {
    let url = '';
    const epg = new Epg({ url: () => url, cacheFile: null, now: () => T0 + 600e3, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from(XML) }) });
    const ctx = new AppContext({ config: mkConfig({ epgUrl: '' }), logger: quietLogger, errors });
    ctx.register('epg', epg);
    const srv = await serve(ctx, [EpgRoutes]);
    try {
        assert.deepStrictEqual((await getJson(srv.base + '/api/epg/now', { method: 'POST', body: { channels: [] } })).body, { success: true, enabled: false, items: [] });
        assert.strictEqual((await getJson(srv.base + '/api/epg/now', { method: 'POST', body: {} })).status, 400);
        assert.strictEqual((await getJson(srv.base + '/api/epg/refresh', { method: 'POST' })).body.code, 'EPG_OFF');

        url = 'http://saglayici/xmltv.php?username=u&password=gizli';
        let r = await getJson(srv.base + '/api/epg/now', { method: 'POST', body: { channels: [{ name: 'Cay TV HD' }, { name: 'yok' }] } });
        assert.strictEqual(r.body.items[0].now.title, 'Sabah');
        assert.strictEqual(r.body.items[0].now.desc, 'Kahvaltı');
        assert.strictEqual(r.body.items[1], null);

        r = await getJson(srv.base + '/api/epg/grid', { method: 'POST', body: { channels: [{ id: 'cay.tr', name: 'x' }], from: T0, hours: 1 } });
        assert.deepStrictEqual(r.body.rows[0].progs.map(p => p.title), ['Sabah']);
        assert.strictEqual(r.body.to, T0 + 3600e3);

        r = await getJson(srv.base + '/api/epg/schedule?name=' + encodeURIComponent('Çay TV'));
        assert.strictEqual(r.body.items.length, 2);

        r = await getJson(srv.base + '/api/epg/status');
        assert.strictEqual(r.body.url, '', 'şifreli rehber adresi panele gitmez');
        assert.strictEqual(r.body.source, 'xtream');
    } finally { await srv.close(); }
});

test('EpgRoutes: rehber indirilemezse anlaşılır 502', async () => {
    const epg = new Epg({ url: () => 'http://bozuk/x.xml', cacheFile: null, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    const ctx = new AppContext({ config: mkConfig({ epgUrl: 'http://bozuk/x.xml' }), logger: quietLogger, errors });
    ctx.register('epg', epg);
    const srv = await serve(ctx, [EpgRoutes]);
    try {
        const r = await getJson(srv.base + '/api/epg/now', { method: 'POST', body: { channels: [{ name: 'a' }] } });
        assert.strictEqual(r.status, 502);
        assert.strictEqual(r.body.code, 'EPG_UNREACHABLE');
    } finally { await srv.close(); }
});

test('IptvRoutes + StatsRoutes: M3U, kanal kontrolü, istatistik', async () => {
    const probe = new StreamProbe({
        fetchImpl: async (u) => {
            if (u.includes('olu')) return { status: 404, headers: new Map() };
            if (u.includes('sayfa')) return { status: 200, headers: new Map([['content-type', 'text/html']]) };
            if (u.includes('kapali')) throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } });
            return { status: 206, headers: new Map([['content-type', 'video/mp2t']]) };
        }
    });
    const calls = [];
    const stats = { summary: (d) => ({ days: d }), reset: () => calls.push('reset') };
    const ctx = new AppContext({ config: mkConfig(), logger: quietLogger, errors });
    ctx.register('streamProbe', probe);
    ctx.register('m3u', { fetchAndParse: async (u) => [{ name: 'A', url: u }] });
    ctx.register('stats', stats);
    const srv = await serve(ctx, [IptvRoutes, StatsRoutes]);
    try {
        let r = await getJson(srv.base + '/api/parse-m3u', { method: 'POST', body: { m3uUrl: 'http://liste/x.m3u' } });
        assert.deepStrictEqual(r.body, { success: true, count: 1, channels: [{ name: 'A', url: 'http://liste/x.m3u' }] });
        assert.strictEqual((await getJson(srv.base + '/api/parse-m3u', { method: 'POST', body: {} })).body.code, 'MISSING_INPUT');

        r = await getJson(srv.base + '/api/iptv/check', { method: 'POST', body: { urls: ['http://iyi/1', 'http://olu/2', 'http://sayfa/3', 'http://kapali/4', 'rtsp://atla'] } });
        assert.deepStrictEqual(r.body.results, {
            'http://iyi/1': { ok: true },
            'http://olu/2': { ok: false, reason: 'HTTP 404' },
            'http://sayfa/3': { ok: false, reason: 'web sayfası döndü' },
            'http://kapali/4': { ok: false, reason: 'ECONNREFUSED' }
        });

        assert.strictEqual((await getJson(srv.base + '/api/stats?days=30')).body.days, 30);
        assert.strictEqual((await getJson(srv.base + '/api/stats?days=5')).body.days, 7, 'geçersiz süre → 7 gün');
        await getJson(srv.base + '/api/stats', { method: 'DELETE' });
        assert.deepStrictEqual(calls, ['reset']);
        assert.strictEqual((await getJson(srv.base + '/api/yok')).status, 404, 'tanımsız adres sonraki katmana geçer');
    } finally { await srv.close(); }
});
