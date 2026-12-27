/**
 * SeekService (dakikaya git) + POST /api/seek. Oynatma, film oturumu, TV ve gönderme sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { SeekService } = require('../src/services/SeekService');
const { SeekRoutes } = require('../src/routes/SeekRoutes');

const quiet = { info() {}, warn() {}, error() {}, success() {} };

function mk({ pb = { title: 'F', seekable: true, duration: 600, tvIp: '10.0.0.9', vodId: 'S' }, last = { videoUrl: 'C:\\f.mkv', audioIndex: 0 }, vod = 'ok', castErr = null } = {}) {
    const log = { casts: [], plays: [], restarts: [], saved: 0 };
    const session = {
        id: 'S', closed: false, starts: [0, 10, 20, 30, 40, 50, 60, 70],
        segmentAt: (s) => Math.min(7, Math.floor(s / 10)),
        segment: async () => (vod === 'nofile' ? null : 'x.ts')
    };
    const vodSvc = { current: vod === 'none' ? null : session, url: (ip, s, i) => `http://${ip}/vod/${s.id}/from${i}.m3u8` };
    const svc = new SeekService({
        playback: {
            current: pb, lastCast: last,
            position: () => 100, view: () => ({ ok: true }),
            restart: (p, o) => log.restarts.push(o)
        },
        vod: vodSvc,
        tv: { localIpFor: () => '10.0.0.2', play: async (ip, url) => log.plays.push([ip, url]) },
        cast: { cast: async (b) => { if (castErr) throw castErr; log.casts.push(b); return { success: true }; } },
        saveResume: () => { log.saved++; }, logger: quiet
    });
    return { svc, log };
}

test('seek: oynayan sarılabilir video yoksa 409, geçersiz süre 400', async () => {
    await assert.rejects(mk({ pb: null }).svc.seek({ seconds: 5 }), (e) => e.code === 'SEEK_UNSUPPORTED' && e.status === 409);
    await assert.rejects(mk({ pb: { seekable: false } }).svc.seek({ seconds: 5 }), (e) => e.code === 'SEEK_UNSUPPORTED');
    await assert.rejects(mk({ last: null }).svc.seek({ seconds: 5 }), (e) => e.code === 'SEEK_UNSUPPORTED');
    const { svc } = mk();
    await assert.rejects(svc.seek({ seconds: 'abc' }), (e) => e.code === 'BAD_INPUT' && e.status === 400);
    await assert.rejects(svc.seek({ seconds: 596 }), (e) => /sonundan ileride/.test(e.message));
    await assert.rejects(svc.seek({ tracks: { audioIndex: 'x' } }), (e) => e.code === 'BAD_INPUT');
    await assert.rejects(mk({ pb: { seekable: true, vodId: 'S' } }).svc.seek({ seconds: 90000 }), (e) => /çok büyük/.test(e.message));
});

test('seek: VOD filmde hızlı yol (hazır parça), delta bulunulan yerden', async () => {
    const { svc, log } = mk();
    const r = await svc.seek({ seconds: 45 });
    assert.deepStrictEqual(r, { success: true, positionSec: 40, fast: true, playback: { ok: true } });
    assert.deepStrictEqual(log.plays, [['10.0.0.9', 'http://10.0.0.2/vod/S/from4.m3u8']]);
    assert.deepStrictEqual(log.restarts, [{ videoUrl: 'http://10.0.0.2/vod/S/from4.m3u8', startOffset: 40 }]);
    assert.strictEqual(log.saved, 1);
    assert.strictEqual(log.casts.length, 0);
    const d = await svc.seek({ delta: -40 }); // 100 - 40 = 60
    assert.strictEqual(d.positionSec, 60);
});

test('seek: hızlı yol olmazsa / ses değişiyorsa yeniden gönderilir', async () => {
    let m = mk({ vod: 'nofile' });
    let r = await m.svc.seek({ seconds: 45 });
    assert.deepStrictEqual([r.positionSec, r.fast], [45, undefined]);
    assert.deepStrictEqual(m.log.casts, [{ videoUrl: 'C:\\f.mkv', audioIndex: 0, startTime: 45 }]);

    m = mk({ vod: 'none' });
    await m.svc.seek({ seconds: 30 });
    assert.strictEqual(m.log.casts.length, 1);

    // Ses / altyazı değişimi: hazır parçalar kullanılamaz, FFmpeg ile o dakikadan
    m = mk();
    r = await m.svc.seek({ seconds: 100, tracks: { audioIndex: 2, subtitleTrack: 1, subtitleUrl: 'https://s/a.srt' } });
    assert.strictEqual(m.log.plays.length, 0);
    assert.deepStrictEqual(m.log.casts[0], { videoUrl: 'C:\\f.mkv', audioIndex: 2, subtitleTrack: undefined, subtitleUrl: 'https://s/a.srt', useFfmpeg: true, startTime: 100 });
});

test('POST /api/seek: hizmet hatası JSON, beklenmeyen hata genel yoldan', async () => {
    const ctx = new AppContext({ config: { get: () => undefined }, logger: quiet, errors: {
        sendError: (res, st, m, x = {}) => res.status(st).json({ success: false, error: m, code: x.code }),
        handleError: (res, e, c) => res.status(500).json({ success: false, error: e.message, context: c }),
        explainError: (e) => ({ message: e.message }), contextOf: () => 'x'
    } });
    let svc = mk().svc;
    ctx.register('seek', { seek: (b) => svc.seek(b) });
    const app = express();
    app.use(express.json());
    new SeekRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const post = async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/seek`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };
    try {
        let r = await post({ seconds: 45 });
        assert.deepStrictEqual([r.status, r.j.fast], [200, true]);
        svc = mk({ vod: 'none', castErr: new AppError('FILE_NOT_FOUND', 'Yok', { status: 404 }) }).svc;
        r = await post({ seconds: 45 });
        assert.deepStrictEqual([r.status, r.j.code], [404, 'FILE_NOT_FOUND']);
        svc = mk({ vod: 'none', castErr: new Error('çöktü') }).svc;
        r = await post({ seconds: 45 });
        assert.deepStrictEqual([r.status, r.j.context], [500, 'cast']);
    } finally { await new Promise(r => server.close(r)); }
});

test('seek: art arda sarınca son istek kazanır, eskisi filmi baştan göndermez', async () => {
    const { svc, log } = mk();
    const waits = [];
    svc.vod.current.segment = (i) => new Promise((r) => waits.push({ i, r }));
    const a = svc.seek({ seconds: 25 });
    const b = svc.seek({ seconds: 65 });
    waits[0].r(null);                 // kodlayıcı b'nin yerine geçti: a'nın parçası hazırlanamadı
    const ra = await a;
    assert.strictEqual(ra.superseded, true);
    assert.strictEqual(ra.positionSec, 65);
    waits[1].r('x.ts');
    assert.strictEqual((await b).positionSec, 60);
    assert.strictEqual(log.casts.length, 0);
    assert.deepStrictEqual(log.plays.map(p => p[1]), ['http://10.0.0.2/vod/S/from6.m3u8']);
    assert.strictEqual(svc.pending, null);
});

test('seek: süren sarmanın üstüne gelen "ileri" basışları toplanır', async () => {
    const { svc, log } = mk();
    const waits = [];
    svc.vod.current.segment = (i) => new Promise((r) => waits.push({ i, r }));
    const all = [-80, 10, 10].map(delta => svc.seek({ delta }));   // 100 → 20 → 30 → 40
    waits.forEach(w => w.r('x.ts'));
    const last = (await Promise.all(all)).at(-1);
    assert.strictEqual(last.positionSec, 40);
    assert.strictEqual(log.plays.length, 1);
    assert.deepStrictEqual(log.restarts, [{ videoUrl: 'http://10.0.0.2/vod/S/from4.m3u8', startOffset: 40 }]);
});
