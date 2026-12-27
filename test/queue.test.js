/**
 * İzleme sırası: ekleme / sıralama / çıkarma, video bitince geri sayım ve sıradakinin açılması,
 * iptal, dosyaya kayıt, otomatik sonraki bölümle öncelik, HTTP uçları.
 * TV ve gönderim sahtedir: TV'ye komut gitmez, gerçek sunucu açılmaz.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { QueueService, titleFor } = require('../src/services/QueueService');
const { AutoNextService } = require('../src/services/AutoNextService');
const { QueueRoutes } = require('../src/routes/QueueRoutes');
const { AppContext } = require('../src/core/AppContext');

const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

function setup(extra = {}) {
    let t = 1000;
    const casts = [];
    const playback = {
        current: null, lastCast: null,
        position: (pb) => pb.pos
    };
    const q = new QueueService({
        playback,
        cast: { cast: async (body) => { casts.push(body); if (extra.failCast) throw new Error('TV yanıt vermedi'); return { success: true }; } },
        exists: (p) => p.startsWith('C:\\') || p.startsWith('/Filmler/'),
        now: () => t, logger: quiet, ...extra
    });
    return { q, casts, playback, tick: (ms) => { t += ms; } };
}

test('ekleme: link ya da var olan dosya; başlık yoksa linkten', () => {
    const { q } = setup();
    const a = q.add({ videoUrl: YT, title: '  Klip   adı ' });
    assert.strictEqual(a.title, 'Klip adı');
    const b = q.add({ videoUrl: process.platform === 'win32' ? 'C:\\Filmler\\Film Adı.mkv' : '/Filmler/Film Adı.mkv' });
    assert.strictEqual(b.title, 'Film Adı');
    assert.strictEqual(q.size(), 2);
    assert.throws(() => q.add({ videoUrl: 'D:\\yok.mkv' }), /dosya değil/);
    assert.throws(() => q.add({ videoUrl: 'javascript:alert(1)' }), /dosya değil/);
    assert.throws(() => q.add({}), /gerekli/);
    assert.strictEqual(titleFor('https://www.example.com/videolar/klip.mp4'), 'example.com · klip');
    assert.strictEqual(titleFor(YT), 'youtube.com');
});

test('ad verilmeyen linkin gerçek adı arka planda bulunur', async () => {
    let resolve;
    const { q } = setup({ titleOf: (u) => (u.includes('youtube') ? new Promise(r => { resolve = r; }) : null) });
    const a = q.add({ videoUrl: YT });
    const b = q.add({ videoUrl: YT, title: 'Benim adım' });
    assert.strictEqual(a.title, 'youtube.com');
    const v = q.version;
    resolve('  Gerçek   video adı ');
    await new Promise(r => setImmediate(r));
    assert.strictEqual(a.title, 'Gerçek video adı');
    assert.strictEqual(b.title, 'Benim adım');
    assert.ok(q.version > v);
});

test('sıralama ve çıkarma; sürüm her değişiklikte artar', () => {
    const { q } = setup();
    const [a, b, c] = ['1', '2', '3'].map(n => q.add({ videoUrl: `https://ornek.test/${n}.mp4` }));
    const v = q.version;
    q.move(c.id, 0);
    assert.deepStrictEqual(q.items.map(x => x.id), [c.id, a.id, b.id]);
    q.remove(a.id);
    assert.deepStrictEqual(q.items.map(x => x.id), [c.id, b.id]);
    assert.ok(q.version > v);
    assert.throws(() => q.remove('yok'), /sırada yok/);
    q.clear();
    assert.strictEqual(q.size(), 0);
});

test('video bitince 20 sn geri sayım, sonra sıradaki açılır ve sıradan çıkar (önceki ayarlar taşınır)', async () => {
    const { q, casts, playback, tick } = setup();
    q.add({ videoUrl: YT, title: 'Sıradaki klip' });
    q.add({ videoUrl: 'https://ornek.test/2.mp4' });
    playback.lastCast = { tvIp: '10.0.0.9', quality: '1080', subtitleUrl: 'C:\\a.srt', audioIndex: 2, videoUrl: 'C:\\eski.mkv' };
    const pb = playback.current = { startedAt: 1, isPlaying: true, seekable: true, duration: 600, pos: 300 };
    await q.tick();
    assert.strictEqual(q.countdown(pb), null);
    pb.pos = 606;
    await q.tick();
    assert.deepStrictEqual(q.countdown(pb), { inSec: 20, name: 'Sıradaki klip', queue: true });
    tick(19000); await q.tick();
    assert.strictEqual(casts.length, 0);
    tick(1000); await q.tick();
    assert.deepStrictEqual(casts, [{ videoUrl: YT, title: 'Sıradaki klip', resume: true, tvIp: '10.0.0.9', quality: '1080' }]);
    assert.strictEqual(q.size(), 1);
    await q.tick();                                   // aynı oynatma için bir daha açılmaz
    assert.strictEqual(casts.length, 1);
});

test('kapanış jeneriği biliniyorsa jenerikte başlar; canlı yayın, duraklatılmış, "bitince kapat" seçili ise başlamaz', async () => {
    const { q, playback } = setup();
    q.add({ videoUrl: YT });
    const pb = playback.current = { startedAt: 2, isPlaying: true, seekable: true, duration: 3000, credits: 2900, pos: 2905 };
    await q.tick();
    assert.ok(q.countdown(pb));

    const s2 = setup({ sleepUntilEnd: () => true });
    s2.q.add({ videoUrl: YT });
    s2.playback.current = { startedAt: 3, isPlaying: true, seekable: true, duration: 100, pos: 200 };
    await s2.q.tick();
    assert.strictEqual(s2.q.pending, null);

    const s3 = setup();
    s3.q.add({ videoUrl: YT });
    s3.playback.current = { startedAt: 4, isPlaying: true, seekable: false, pos: 99999 };
    await s3.q.tick();
    s3.playback.current = { startedAt: 5, isPlaying: false, seekable: true, duration: 100, pos: 200 };
    await s3.q.tick();
    assert.strictEqual(s3.q.pending, null);
});

test('iptal: sıra kalır, bu video için yeniden sayılmaz', async () => {
    const { q, casts, playback, tick } = setup();
    q.add({ videoUrl: YT });
    playback.current = { startedAt: 6, isPlaying: true, seekable: true, duration: 100, pos: 110 };
    await q.tick();
    assert.strictEqual(q.cancel(), true);
    tick(30000); await q.tick(); await q.tick();
    assert.strictEqual(casts.length, 0);
    assert.strictEqual(q.size(), 1);
    assert.strictEqual(q.cancel(), false);
});

test('elle açma: seçilen video; açılamazsa sırada kalır; sıra boşsa hata', async () => {
    const { q, casts } = setup();
    const a = q.add({ videoUrl: YT });
    const b = q.add({ videoUrl: 'https://ornek.test/2.mp4', title: 'İkinci' });
    const r = await q.playNext(b.id);
    assert.strictEqual(r.item.id, b.id);
    assert.deepStrictEqual(q.items.map(x => x.id), [a.id]);
    assert.strictEqual(casts[0].videoUrl, 'https://ornek.test/2.mp4');

    const f = setup({ failCast: true });
    f.q.add({ videoUrl: YT });
    await assert.rejects(f.q.playNext(), /yanıt vermedi/);
    assert.strictEqual(f.q.size(), 1);
    assert.strictEqual(f.q.busy, false);
    await assert.rejects(setup().q.playNext(), /Sırada video yok/);
});

test('dosyaya kaydedilir ve yeniden açılınca okunur', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-queue-'));
    try {
        const file = path.join(dir, 'queue.json');
        const { q } = setup({ file });
        q.add({ videoUrl: YT, title: 'Kalıcı' });
        const again = setup({ file }).q;
        assert.deepStrictEqual(again.items.map(x => x.title), ['Kalıcı']);
        assert.strictEqual(again.version, q.version);
        fs.writeFileSync(file, '{bozuk');
        assert.strictEqual(setup({ file }).q.size(), 1);     // bozuk dosya: yedekten döner
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sırada video varsa klasördeki sonraki bölüm açılmaz', async () => {
    let queued = true;
    const listed = [];
    const playback = { current: { startedAt: 7, isPlaying: true, seekable: true, duration: 100, resumeKey: 'C:\\Dizi\\b1.mkv' }, position: () => 200 };
    const an = new AutoNextService({
        playback, config: { get: () => true }, cast: { cast: async () => ({}) }, logger: quiet,
        listDir: async (d) => { listed.push(d); return [{ path: 'C:\\Dizi\\b1.mkv', name: 'b1.mkv', type: 'video' }, { path: 'C:\\Dizi\\b2.mkv', name: 'b2.mkv', type: 'video' }]; },
        queued: () => queued
    });
    await an.tick();
    assert.strictEqual(an.pending, null);
    assert.strictEqual(listed.length, 0);
    queued = false;
    await an.tick();
    assert.ok(an.pending);
});

test('HTTP uçları', async () => {
    const { q, playback } = setup();
    playback.view = () => ({ title: 'x' });
    const ctx = new AppContext({ config: { get: () => null }, logger: quiet, errors: {
        sendError: (res, status, message, extra) => res.status(status).json({ success: false, error: message, ...extra }),
        handleError: (res, err) => res.status(500).json({ success: false, error: err.message }), contextOf: () => ''
    } });
    ctx.register('queue', q);
    ctx.register('playback', playback);
    const app = express();
    app.use(express.json());
    new QueueRoutes(ctx).mount(app);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, json: await r.json() };
    };
    try {
        let r = await call('POST', '/api/queue', { videoUrl: YT, title: 'Bir' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.items.length, 1);
        r = await call('POST', '/api/queue', { videoUrl: 'ftp://x' });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.json.code, 'BAD_INPUT');
        r = await call('POST', '/api/queue', { videoUrl: 'https://ornek.test/2.mp4' });
        const second = r.json.item.id;
        r = await call('POST', `/api/queue/${second}/move`, { to: 0 });
        assert.strictEqual(r.json.items[0].id, second);
        r = await call('POST', '/api/queue/play', {});
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.item.id, second);
        assert.strictEqual(r.json.queue.items.length, 1);
        assert.deepStrictEqual(r.json.playback, { title: 'x' });
        r = await call('DELETE', '/api/queue/yok');
        assert.strictEqual(r.status, 404);
        r = await call('DELETE', '/api/queue');
        assert.strictEqual(r.json.items.length, 0);
        r = await call('POST', '/api/queue/play', {});
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.json.code, 'QUEUE_EMPTY');
        r = await call('GET', '/api/queue');
        assert.deepStrictEqual(r.json.items, []);
    } finally { server.close(); }
});
