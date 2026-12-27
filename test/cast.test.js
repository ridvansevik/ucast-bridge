/**
 * CastService (isteği okuma, güvenlik kuralları, hata biçimi) + POST /api/cast ucu.
 * Gönderme hattı sahtedir: FFmpeg, ağ ve TV yok.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { CastService } = require('../src/services/CastService');
const { CastRoutes } = require('../src/routes/CastRoutes');

const quiet = { info() {}, warn() {}, error() {}, success() {} };
const cfg = { useFfmpeg: false, defaultQuality: '720p', defaultEncoder: 'cpu', defaultMode: 'pipe' };
const mk = (deps = {}) => {
    const delivered = [];
    const svc = new CastService({
        deliver: async (r) => { delivered.push(r); return { success: true, videoUrl: r.videoUrl }; },
        config: { get: (k) => cfg[k] }, logger: quiet, ...deps
    });
    return { svc, delivered };
};

test('normalize: ayar varsayılanları ve ayıklama', () => {
    const { svc } = mk();
    const r = svc.normalize({ videoUrl: '  https://a/v.m3u8 ', tvIp: 42, subStyle: 'neon', audioDelay: '2.345', streamType: 'x', audioLang: 'TR', subRate: 5, startTime: -3, dialogBoost: 'yes' });
    assert.strictEqual(r.videoUrl, 'https://a/v.m3u8');
    assert.deepStrictEqual([r.useFfmpeg, r.quality, r.encoder, r.mode, r.preset], [false, '720p', 'cpu', 'pipe', 'veryfast']);
    assert.strictEqual(r.tvIp, '');
    assert.strictEqual(r.subStyle, 'outline');
    assert.strictEqual(r.audioDelay, 2.35);
    assert.strictEqual(r.streamType, undefined);
    assert.strictEqual(r.audioLang, 'tr');
    assert.strictEqual(r.subRate, 1);
    assert.strictEqual(r.startTime, 0);
    assert.strictEqual(r.dialogBoost, false);
    assert.strictEqual(r.fromBrowser, false);
    // Yeniden gönderim için isteğin ayarlardan tamamlanmamış hali saklanır
    assert.strictEqual(r.castRequest.useFfmpeg, undefined);
    assert.strictEqual(r.castRequest.encoder, undefined);
    assert.strictEqual(r.castRequest.subRate, undefined);
    assert.throws(() => svc.normalize({ videoUrl: ['x'] }), (e) => e instanceof AppError && e.code === 'BAD_INPUT' && e.status === 400);
    assert.throws(() => svc.normalize({ startTime: 10, videoUrl: 5 }), (e) => e.code === 'BAD_INPUT');
});

test('normalize: başka siteden gelen istek dosya açamaz, TV adresini değiştiremez', () => {
    const { svc } = mk();
    assert.throws(() => svc.normalize({ videoUrl: 'C:\\film.mkv' }, { foreign: true, origin: 'https://kotu.site' }),
        (e) => e.code === 'CROSS_ORIGIN' && e.status === 403);
    assert.throws(() => svc.normalize({ videoUrl: 'file:///etc/passwd' }, { foreign: true }), (e) => e.code === 'CROSS_ORIGIN');
    const r = svc.normalize({ videoUrl: 'https://a/v.mp4', tvIp: '10.0.0.9', subtitleUrl: 'C:\\a.srt' }, { foreign: true });
    assert.strictEqual(r.tvIp, '');
    assert.strictEqual(r.subtitleUrl, undefined);
    const own = svc.normalize({ videoUrl: 'C:\\film.mkv', tvIp: '10.0.0.9', subtitleUrl: 'C:\\a.srt' });
    assert.deepStrictEqual([own.tvIp, own.subtitleUrl], ['10.0.0.9', 'C:\\a.srt']);
});

test('normalize: kaldığın yerden devam (5 sn geriden)', () => {
    const { svc } = mk({ resume: { get: (k) => (k === 'C:\\f.mkv' ? { pos: 600.7, title: 'F' } : null) } });
    const r = svc.normalize({ videoUrl: 'C:\\f.mkv', resume: true });
    assert.deepStrictEqual([r.startTime, r.resumedFrom], [595, 595.7]);
    assert.strictEqual(svc.normalize({ videoUrl: 'C:\\f.mkv', resume: true, startTime: 30 }).startTime, 30); // açık dakika önceliklidir
    assert.strictEqual(svc.normalize({ videoUrl: 'C:\\f.mkv' }).startTime, 0);
});

test('cast: beklenmeyen hata AppError olur, AppError olduğu gibi geçer', async () => {
    const explained = [];
    const boom = new CastService({
        deliver: async () => { throw new Error('ffmpeg çöktü'); },
        config: { get: () => undefined }, logger: quiet,
        explain: (err, ctx) => { explained.push(ctx); return new AppError('FFMPEG_CRASH', 'Dönüştürme başarısız.', { status: 500 }); }
    });
    await assert.rejects(boom.cast({ videoUrl: 'https://a' }), (e) => e.code === 'FFMPEG_CRASH' && e.status === 500);
    assert.deepStrictEqual(explained, ['cast']);

    const user = new CastService({ deliver: async () => { throw new AppError('FILE_NOT_FOUND', 'Yok', { status: 404 }); }, config: { get: () => undefined }, logger: quiet });
    await assert.rejects(user.cast({}), (e) => e.code === 'FILE_NOT_FOUND' && e.status === 404);
    // explain verilmezse de düz Error sızmaz
    const plain = new CastService({ deliver: async () => { throw new Error('x'); }, config: { get: () => undefined }, logger: quiet });
    await assert.rejects(plain.cast({}), (e) => e instanceof AppError && e.status === 500);
});

test('POST /api/cast: başka site / eklenti isteği yabancı sayılır', async () => {
    const { svc, delivered } = mk();
    const ctx = new AppContext({ config: { get: () => undefined }, logger: quiet, errors: {
        sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '' }),
        handleError: (res, err) => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL' }),
        explainError: (err) => ({ message: err.message })
    } });
    ctx.register('cast', svc);
    ctx.register('castKey', () => 'anahtar-1');
    const app = express();
    app.use(express.json());
    new CastRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (body, headers = {}) => {
        const r = await fetch(base + '/api/cast', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    try {
        let r = await post({ videoUrl: 'C:\\film.mkv', tvIp: '10.0.0.5' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(delivered.at(-1).tvIp, '10.0.0.5');

        r = await post({ videoUrl: 'C:\\film.mkv' }, { Origin: 'https://kotu.site' });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.code, 'CROSS_ORIGIN');

        // Rastgele site internet linki de gönderemez; yer imi anahtarıyla gönderir (ama yerel dosyayı yine açamaz)
        for (const key of [undefined, '', 'anahtar-2', 'yanlis', 7]) {
            r = await post({ videoUrl: 'https://a/v.mp4', key }, { Origin: 'https://kotu.site' });
            assert.deepStrictEqual([r.status, r.body.code], [403, 'CROSS_ORIGIN']);
        }
        r = await post({ videoUrl: 'https://a/v.mp4' }, { Origin: 'null' });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(delivered.length, 1);
        r = await post({ videoUrl: 'https://a/v.mp4', key: 'anahtar-1' }, { Origin: 'https://film.site' });
        assert.strictEqual(r.status, 200);
        r = await post({ videoUrl: 'C:\\film.mkv', key: 'anahtar-1' }, { Origin: 'https://film.site' });
        assert.strictEqual(r.status, 403);

        r = await post({ videoUrl: 'https://a/v.mp4', tvIp: '10.0.0.5' }, { 'X-SunGate-Client': 'extension' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(delivered.at(-1).tvIp, '');

        r = await post({ videoUrl: 7 });
        assert.deepStrictEqual([r.status, r.body.code], [400, 'BAD_INPUT']);
        assert.strictEqual(delivered.length, 3);
    } finally { await new Promise(r => server.close(r)); }
});
