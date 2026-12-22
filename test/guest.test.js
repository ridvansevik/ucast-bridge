/**
 * Misafir modu (src/GuestAccess.js, src/routes/GuestRoutes.js): oturum, izin sınırı ve uçlar. TV sahte.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { GuestAccess } = require('../src/GuestAccess');
const { GuestRoutes } = require('../src/routes/GuestRoutes');

function make(t, { pin = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-misafir-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const st = { pin, now: 1_800_000_000_000 };
    const file = path.join(dir, 'misafir.json');
    const mk = () => new GuestAccess({ file, pinEnabled: () => st.pin, now: () => st.now });
    return { guests: mk(), st, mk };
}
const withCookie = (g) => ({ headers: { cookie: `a=1; ${g.cookieHeader().split(';')[0]}` } });

test('oturum: 24 saat geçerli, imzası değiştirilemez, yenileyince ve şifre kalkınca biter', (t) => {
    const { guests, st, mk } = make(t);
    assert.ok(!guests.active && !guests.checkKey(''), 'varsayılan kapalı; boş anahtar kabul edilmez');
    guests.set({ on: true });
    const req = withCookie(guests);
    assert.ok(guests.ok(req));
    assert.ok(mk().ok(req), 'sunucu yeniden başlayınca oturum sürer');
    assert.ok(!guests.ok({ headers: {} }));
    const later = req.headers.cookie.replace(/sg_guest=(\d+)/, (m, n) => `sg_guest=${Number(n) + 86400000}`);
    assert.ok(!guests.ok({ headers: { cookie: later } }), 'süre uzatılamaz');
    st.now += 24 * 3600 * 1000 + 1;
    assert.ok(!guests.ok(req), 'süresi doldu');

    const r2 = withCookie(guests), key = guests.key;
    assert.ok(guests.checkKey(key));
    guests.set({ reset: true });
    assert.ok(!guests.ok(r2) && !guests.checkKey(key), 'yenileyince eski karekod ve oturumlar geçersiz');
    const r3 = withCookie(guests);
    st.pin = false;
    assert.ok(!guests.active && !guests.ok(r3) && !guests.checkKey(guests.key));
});

test('misafire yalnız üç uç açık', () => {
    for (const p of ['/api/guest/state', '/api/guest/key', '/api/guest/channel']) assert.ok(GuestAccess.allows(p), p);
    for (const p of ['/', '/index.html', '/api/settings', '/api/security/guest', '/api/security/guest-qr.svg', '/api/security', '/api/cast', '/api/remote', '/api/favorites',
        '/api/files', '/api/guest/state/../../settings', '/api/guest/key/x', '/x/api/guest/key', '/api/guest/', '/API/guest/key2']) assert.ok(!GuestAccess.allows(p), p);
});

async function serve(t, { pin = true, owner = false, playing = null, castError = null } = {}) {
    const { guests, st } = make(t, { pin });
    const errors = {
        sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, ...extra }),
        handleError: (res, e) => res.status(500).json({ success: false, error: e.message }), contextOf: () => ''
    };
    const ctx = new AppContext({ config: { get() { } }, logger: { info() { }, warn() { }, error() { } }, errors });
    const pressed = [], casts = [], gate = { wait: null };
    const playback = { current: playing };
    ctx.register('guests', guests);
    ctx.register('favorites', { get: () => ({ items: [{ name: 'TRT 1', url: 'http://x/gizli-sifre/1.m3u8' }, { name: 'Kanal 2', url: 'http://x/gizli-sifre/2.m3u8' }] }) });
    ctx.register('playback', playback);
    ctx.register('remote', { press: async (c) => { pressed.push(c); } });
    ctx.register('cast', { cast: async (b) => { casts.push(b); if (gate.wait) await gate.wait; if (castError) throw castError; playback.current = { title: b.title, isPlaying: true }; } });
    ctx.register('panel', { isOwner: () => owner, localIp: () => '192.168.1.10', port: 3000, page: path.join(__dirname, '..', 'public', 'misafir.html') });
    const app = express();
    app.use(express.json());
    new GuestRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const go = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
    const post = async (p, body) => { const r = await go(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    return { guests, st, go, post, pressed, casts, playback, gate };
}

test('karekodun adresi: oturum verir ve anahtarı adresten atar; eski karekod girişe gider', async (t) => {
    const s = await serve(t);
    s.guests.set({ on: true });
    const r = await s.go(new URL(s.guests.url('192.168.1.10', 3000)).pathname + '?k=' + s.guests.key);
    assert.strictEqual(r.headers.get('location'), '/misafir');
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Lax/);
    const page = await s.go('/misafir', { headers: { cookie: cookie.split(';')[0] } });
    assert.strictEqual(page.status, 200);
    assert.match(await page.text(), /Misafir kumandası/);
    for (const p of ['/misafir', '/misafir?k=yanlis', '/misafir?k=a&k=b']) assert.strictEqual((await s.go(p)).headers.get('location'), '/giris?misafir=eski', p);
    const own = await serve(t, { owner: true });
    assert.strictEqual((await own.go('/misafir')).headers.get('location'), '/#kumanda', 'panele girebilen tam kumandaya gider');
});

test('tuşlar: yalnız izin verilenler; kanal izni kapatılınca kanal da yok', async (t) => {
    const s = await serve(t);
    s.guests.set({ on: true });
    for (const c of ['pause', 'play', 'volume_up', 'channel_up']) assert.strictEqual((await s.post('/api/guest/key', { command: c })).status, 200, c);
    for (const c of ['power', 'stop', 'menu', 'num1', '', null, ['pause'], 'constructor']) assert.strictEqual((await s.post('/api/guest/key', { command: c })).status, 403, String(c));
    assert.deepStrictEqual(s.pressed, ['pause', 'play', 'volume_up', 'channel_up']);
    s.guests.set({ channels: false });
    assert.strictEqual((await s.post('/api/guest/key', { command: 'channel_up' })).status, 403);
    assert.strictEqual((await s.post('/api/guest/channel', { id: s.guests.channelId('http://x/gizli-sifre/1.m3u8') })).status, 403);
    const st = await (await s.go('/api/guest/state')).json();
    assert.deepStrictEqual([st.channels, st.channelKeys], [[], false]);
    assert.strictEqual(s.casts.length, 0);
});

test('kanallar: adres sızmaz, seçilen açılır, aynı anda tek kanal; hata ayrıntısı misafire gitmez', async (t) => {
    const s = await serve(t);
    s.guests.set({ on: true });
    const text = await (await s.go('/api/guest/state')).text();
    assert.ok(!text.includes('gizli-sifre'));
    const { channels, channelKeys, playing } = JSON.parse(text);
    assert.deepStrictEqual([channels.map(c => c.name), channelKeys, playing], [['TRT 1', 'Kanal 2'], true, null]);
    let open; s.gate.wait = new Promise(r => { open = r; });
    const first = s.post('/api/guest/channel', { id: channels[0].id });
    while (!s.casts.length) await new Promise(r => setTimeout(r, 5));
    assert.strictEqual((await s.post('/api/guest/channel', { id: channels[1].id })).status, 429);
    open();
    const r = await first;
    assert.deepStrictEqual(s.casts, [{ videoUrl: 'http://x/gizli-sifre/1.m3u8', title: 'TRT 1', useFfmpeg: true }]);
    assert.deepStrictEqual([r.body.playing, r.body.channels[0].current, r.body.channelKeys], [{ title: 'TRT 1', isPlaying: true }, true, false]);
    for (const id of ['http://x/gizli-sifre/1.m3u8', undefined, 'x']) assert.strictEqual((await s.post('/api/guest/channel', { id })).status, 403);

    const bad = await serve(t, { castError: new Error('http://x/gizli-sifre/1.m3u8 açılmadı') });
    bad.guests.set({ on: true });
    const e = await bad.post('/api/guest/channel', { id: bad.guests.channelId('http://x/gizli-sifre/1.m3u8') });
    assert.strictEqual(e.status, 502);
    assert.ok(!JSON.stringify(e.body).includes('gizli'));
});

test('ayar: panel şifresi yoksa açılamaz; karekod yalnız açıkken', async (t) => {
    const s = await serve(t, { pin: false });
    const r = await s.post('/api/security/guest', { on: true });
    assert.deepStrictEqual([r.status, r.body.code, s.guests.on], [409, 'NEED_PIN', false]);
    assert.strictEqual((await s.go('/api/security/guest-qr.svg')).status, 409);
    s.st.pin = true;
    assert.deepStrictEqual((await s.post('/api/security/guest', { on: true })).body.guest, { on: true, channels: true, active: true });
    assert.match(await (await s.go('/api/security/guest-qr.svg')).text(), /^<svg/);
});
