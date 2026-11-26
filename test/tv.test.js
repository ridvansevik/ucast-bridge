/**
 * TvService + TvRoutes. Taşıyıcı sahtedir: ağa (UDP) hiçbir paket gitmez, gerçek TV etkilenmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { TvService } = require('../src/services/TvService');
const { TvRoutes } = require('../src/routes/TvRoutes');

const quietLogger = { info() {}, warn() {}, error() {}, success() {} };
const errors = {
    sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '' }),
    handleError: (res, err, context = '') => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL', context }),
    explainError: (err) => ({ message: err.message, detail: err.message })
};

/** Kaydeden sahte taşıyıcı */
function fakeTransport({ found = [], devices = [] } = {}) {
    const calls = [];
    const listeners = new Set();
    const rec = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve(); };
    return {
        calls,
        emit: (dev) => listeners.forEach(fn => fn(dev)),
        onDevice: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        IR_COMMANDS: { power: 1, stop: 2, pause: 3, play: 4, ok: 5 },
        castToTV: rec('castToTV'),
        castMusicToTV: rec('castMusicToTV'),
        castImageToTV: rec('castImageToTV'),
        castM3uToTV: rec('castM3uToTV'),
        sendKeyToTV: rec('sendKeyToTV'),
        sendRawPayload: rec('sendRawPayload'),
        discoverTVs: async (ms) => { calls.push(['discoverTVs', ms]); return found; },
        getDiscoveredDevices: () => devices,
        resolveTvPort: () => 9098,
        getLocalIp: (ip) => (ip ? '10.0.0.2' : '10.0.0.1')
    };
}
function fakeConfig(init = {}) {
    const data = { ...init };
    const updates = [];
    return {
        data, updates,
        get: (k) => data[k],
        update: (o) => {
            if (o.defaultTvIp && !/^\d+\.\d+\.\d+\.\d+$/.test(o.defaultTvIp)) throw new Error('geçersiz');
            updates.push(o); Object.assign(data, o); return data;
        }
    };
}
const mk = (opts = {}, cfg = {}) => {
    const transport = fakeTransport(opts);
    const config = fakeConfig(cfg);
    return { transport, config, tv: new TvService({ transport, config, logger: quietLogger }) };
};

test('TvService.resolveIp: istekteki → son kullanılan → ayarlardaki → fallback', () => {
    const { tv } = mk({}, { defaultTvIp: '192.168.0.9' });
    assert.strictEqual(tv.resolveIp(' 10.1.1.1 '), '10.1.1.1');
    assert.strictEqual(tv.resolveIp(''), '192.168.0.9');
    tv.lastIp = '10.2.2.2';
    assert.strictEqual(tv.resolveIp(undefined), '10.2.2.2');
    const empty = mk().tv;
    assert.strictEqual(empty.resolveIp('', { fallback: TvService.BROADCAST }), '255.255.255.255');
    assert.strictEqual(empty.resolveIp(42), '');
});

test('TvService: yeni görülen TV, seçili TV yoksa kullanılır', () => {
    const { tv, transport } = mk();
    transport.emit({ ip: '10.0.0.50' });
    assert.strictEqual(tv.lastIp, '10.0.0.50');
    transport.emit({ ip: '10.0.0.60' }); // zaten bir TV var: değişmez
    assert.strictEqual(tv.lastIp, '10.0.0.50');
    tv.dispose();
    tv.lastIp = '';
    transport.emit({ ip: '10.0.0.70' }); // abonelik bitti
    assert.strictEqual(tv.lastIp, '');
});

test('TvService.chooseTarget: verilen adres kaydedilir, 127.x kaydedilmez', async () => {
    const { tv, config, transport } = mk();
    assert.strictEqual(await tv.chooseTarget('192.168.5.5'), '192.168.5.5');
    assert.deepStrictEqual(config.updates, [{ defaultTvIp: '192.168.5.5' }]);
    assert.strictEqual(tv.lastIp, '192.168.5.5');

    assert.strictEqual(await tv.chooseTarget('127.0.0.1'), '127.0.0.1');
    assert.strictEqual(config.updates.length, 1);
    assert.strictEqual(tv.lastIp, '192.168.5.5');
    assert.ok(!transport.calls.some(c => c[0] === 'discoverTVs'));
});

test('TvService.chooseTarget: adres yoksa son kullanılan / ayarlardaki, o da yoksa keşif', async () => {
    const a = mk({}, { defaultTvIp: '192.168.0.9' });
    assert.strictEqual(await a.tv.chooseTarget(''), '192.168.0.9');
    assert.strictEqual(a.config.updates.length, 0);

    const b = mk({ found: [{ ip: '10.9.9.9', name: 'Kutu' }] });
    assert.strictEqual(await b.tv.chooseTarget(''), '10.9.9.9');
    assert.deepStrictEqual(b.transport.calls[0], ['discoverTVs', 2000]);
    assert.deepStrictEqual(b.config.updates, [{ defaultTvIp: '10.9.9.9' }]);
    assert.strictEqual(b.tv.lastIp, '10.9.9.9');

    const c = mk();
    assert.strictEqual(await c.tv.chooseTarget('255.255.255.255'), '255.255.255.255'); // bulunamadı: ağın tamamı
    assert.strictEqual(c.config.updates.length, 0);
});

test('TvService.chooseTarget: geçersiz adres → BAD_TV_IP', async () => {
    const { tv } = mk();
    await assert.rejects(tv.chooseTarget('tv.local'), (e) => AppError.is(e) && e.code === 'BAD_TV_IP' && e.status === 400);
});

test('TvService: komutlar taşıyıcıya doğru biçimde gider', async () => {
    const { tv, transport } = mk({ devices: [{ ip: '10.0.0.5', dvb_s_port: 9203 }] });
    await tv.play('10.0.0.5', 'http://x/v.m3u8', 'Film', { downUrl: 'http://x/d' });
    await tv.play('10.0.0.5', 'http://x/v2.m3u8');
    await tv.sendKey('10.0.0.5', 'ok');
    await tv.sendRaw('10.0.0.5', 'ENC', 9203);
    assert.deepStrictEqual(transport.calls, [
        ['castToTV', '10.0.0.5', 'http://x/v.m3u8', 'Film', null, 'http://x/d'],
        ['castToTV', '10.0.0.5', 'http://x/v2.m3u8', 'SunGate Video', null, null],
        ['sendKeyToTV', '10.0.0.5', 'ok'],
        ['sendRawPayload', '10.0.0.5', 'ENC', 9203]
    ]);
    assert.throws(() => tv.sendKey('10.0.0.5', 'selfdestruct'), (e) => e.code === 'UNKNOWN_COMMAND');
    assert.throws(() => tv.sendKey('10.0.0.5', 'toString'), (e) => e.code === 'UNKNOWN_COMMAND'); // prototip adı komut sayılmaz
    assert.strictEqual(tv.device('10.0.0.5').dvb_s_port, 9203);
    assert.strictEqual(tv.device('10.0.0.6'), null);
    assert.strictEqual(tv.localIpFor('255.255.255.255'), '10.0.0.1');
    assert.strictEqual(tv.localIpFor('10.0.0.5'), '10.0.0.2');
    assert.deepStrictEqual(tv.commands(), ['power', 'stop', 'pause', 'play', 'ok']);
});

// ─── TvRoutes ───
async function serve({ cfg = {}, opts = {}, pb = null } = {}) {
    const { tv, transport } = mk(opts, cfg);
    const log = [];
    const playback = {
        pb,
        get current() { return this.pb; },
        view: () => (playback.pb ? { title: playback.pb.title } : null),
        applyKey: (c) => { log.push(['apply', c]); if (c === 'stop') playback.pb = null; }
    };
    const hooks = { beforeKey: (c) => log.push(['before', c]), afterKey: (c) => log.push(['after', c]) };
    const ctx = new AppContext({ config: { get: (k) => cfg[k] }, logger: quietLogger, errors });
    ctx.register('tv', tv);
    ctx.register('playback', playback);
    ctx.register('remoteHooks', hooks);
    const app = express();
    app.use(express.json());
    new TvRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, body) => {
        const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    return { call, transport, log, close: () => new Promise(r => server.close(r)) };
}

test('TvRoutes: cihazlar, keşif, komut listesi', async () => {
    const t = await serve({ opts: { devices: [{ ip: '10.0.0.5' }], found: [{ ip: '10.0.0.5' }] } });
    try {
        assert.deepStrictEqual((await t.call('/api/devices')).body, { success: true, count: 1, devices: [{ ip: '10.0.0.5' }] });
        const d = await t.call('/api/discover', {});
        assert.strictEqual(d.body.count, 1);
        assert.deepStrictEqual(t.transport.calls, [['discoverTVs', 3000]]);
        assert.deepStrictEqual((await t.call('/api/remote/commands')).body.commands, ['power', 'stop', 'pause', 'play', 'ok']);
    } finally { await t.close(); }
});

test('TvRoutes: müzik / resim / M3U', async () => {
    const t = await serve({ cfg: { defaultTvIp: '10.0.0.8' } });
    try {
        let r = await t.call('/api/cast/image', { title: 'x' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.code, 'MISSING_INPUT');
        r = await t.call('/api/cast/music', { url: 'http://a/b.mp3', title: 'Şarkı' });
        assert.deepStrictEqual(r.body, { success: true, message: 'Müzik TV\'ye gönderildi.' });
        await t.call('/api/cast/m3u', { url: 'http://a/l.m3u', tvIp: '10.0.0.9' });
        await t.call('/api/cast/image', { url: 'http://a/r.jpg' });
        assert.deepStrictEqual(t.transport.calls, [
            ['castMusicToTV', '10.0.0.8', 'http://a/b.mp3', 'Şarkı'],
            ['castM3uToTV', '10.0.0.9', 'http://a/l.m3u', undefined],
            ['castImageToTV', '10.0.0.8', 'http://a/r.jpg', undefined]
        ]);
    } finally { await t.close(); }

    const n = await serve();
    try {
        const r = await n.call('/api/cast/music', { url: 'http://a/b.mp3' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.code, 'TV_IP_MISSING');
        assert.ok(r.body.hint);
        assert.strictEqual(n.transport.calls.length, 0);
    } finally { await n.close(); }
});

test('TvRoutes: kumanda', async () => {
    const t = await serve({ pb: { tvIp: '10.0.0.7', title: 'Film' } });
    try {
        let r = await t.call('/api/remote', {});
        assert.strictEqual(r.body.code, 'MISSING_INPUT');
        r = await t.call('/api/remote', { command: 'selfdestruct' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.code, 'UNKNOWN_COMMAND');
        assert.deepStrictEqual(t.log, []); // geçersiz komut oynatmaya dokunmaz
        assert.strictEqual(t.transport.calls.length, 0);

        // Hedef: oynatılan yayının TV'si
        r = await t.call('/api/remote', { command: 'pause' });
        assert.deepStrictEqual(r.body, { success: true, command: 'pause', device: '10.0.0.7', playback: { title: 'Film' } });
        // Durdur: önce/sonra kancaları; yayın biter
        r = await t.call('/api/remote', { command: 'stop', tvIp: '10.0.0.3' });
        assert.strictEqual(r.body.device, '10.0.0.3');
        assert.strictEqual(r.body.playback, null);
        // Hiçbir adres yoksa ağın tamamı
        r = await t.call('/api/remote', { command: 'ok' });
        assert.strictEqual(r.body.device, '255.255.255.255');
        assert.deepStrictEqual(t.log, [['before', 'pause'], ['apply', 'pause'], ['after', 'pause'], ['before', 'stop'], ['apply', 'stop'], ['after', 'stop'], ['before', 'ok'], ['apply', 'ok'], ['after', 'ok']]);
        assert.deepStrictEqual(t.transport.calls.map(c => c.slice(0, 3)), [
            ['sendKeyToTV', '10.0.0.7', 'pause'], ['sendKeyToTV', '10.0.0.3', 'stop'], ['sendKeyToTV', '255.255.255.255', 'ok']
        ]);
    } finally { await t.close(); }
});

test('TvRoutes: gönderim hatası 500 döner, durum güncellenmez', async () => {
    const t = await serve({ cfg: { defaultTvIp: '10.0.0.8' } });
    t.transport.sendKeyToTV = async () => { throw new Error('UDP gönderilemedi'); };
    try {
        const r = await t.call('/api/remote', { command: 'play' });
        assert.strictEqual(r.status, 500);
        assert.deepStrictEqual(t.log, [['before', 'play']]);
    } finally { await t.close(); }
});
