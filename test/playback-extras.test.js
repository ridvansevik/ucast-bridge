/**
 * Oynatma çevresi: kumanda (RemoteService), otomatik sonraki bölüm, intro atlama, altyazı hizalama
 * ve uçları (PlaybackRoutes). Saat, TV, klasör ve gönderme sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { RemoteService } = require('../src/services/RemoteService');
const { AutoNextService, samePath } = require('../src/services/AutoNextService');
const { IntroService } = require('../src/services/IntroService');
const { SubSyncService } = require('../src/services/SubSyncService');
const { PlaybackRoutes } = require('../src/routes/PlaybackRoutes');

const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const flush = () => new Promise(r => setImmediate(r));

test('RemoteService: sıra (önce kanca, tuş, oynatma, sonra kanca), hedef TV, hatalar', async () => {
    const order = [];
    const tv = {
        assertCommand: (c) => { if (c === 'kotu') throw new AppError('BAD_COMMAND', 'Bilinmeyen tuş'); },
        resolveIp: (ip, o) => ip || o.fallback,
        sendKey: async (ip, c) => { if (c === 'mute' && ip === 'x') throw new Error('UDP'); order.push(['key', ip, c]); }
    };
    const playback = { current: { tvIp: '10.0.0.9' }, applyKey: (c) => order.push(['apply', c]), view: () => ({ v: 1 }) };
    const svc = new RemoteService({ tv, playback, logger: quiet, hooks: { beforeKey: (c) => order.push(['before', c]), afterKey: (c) => order.push(['after', c]) } });
    const r = await svc.press('stop');
    assert.deepStrictEqual(r, { success: true, command: 'stop', device: '10.0.0.9', playback: { v: 1 } });
    assert.deepStrictEqual(order, [['before', 'stop'], ['key', '10.0.0.9', 'stop'], ['apply', 'stop'], ['after', 'stop']]);
    assert.strictEqual((await svc.press('pause', { tvIp: '10.0.0.5' })).device, '10.0.0.5');
    playback.current = null;
    assert.strictEqual((await new RemoteService({ tv, playback, logger: quiet }).press('play')).device, '255.255.255.255');
    await assert.rejects(svc.press(''), (e) => e.code === 'MISSING_INPUT');
    order.length = 0;
    await assert.rejects(svc.press('kotu'), (e) => e.code === 'BAD_COMMAND');
    assert.deepStrictEqual(order, []); // geçersiz tuş yan etki yapmaz
    await assert.rejects(svc.press('mute', { tvIp: 'x' }), /UDP/);
    assert.ok(!order.some(o => o[0] === 'apply')); // gönderilemeyen tuş oynatmayı değiştirmez
});

test('samePath: Windows büyük/küçük harf ve ayraç farkı', () => {
    assert.strictEqual(samePath('C:/Dizi/B01.mkv', 'c:\\dizi\\b01.MKV', 'win32'), true);
    assert.strictEqual(samePath('/a/b.mkv', '/a/B.mkv', 'linux'), false);
});

function mkAuto(o = {}) {
    let clock = 1000000;
    const casts = [];
    const pb = { startedAt: 1, isPlaying: true, seekable: true, duration: 1500, resumeKey: '/dizi/B01.mkv', ...(o.pb || {}) };
    let pos = o.pos || 0;
    const playback = { current: pb, lastCast: o.last || { videoUrl: '/dizi/B01.mkv', subSize: 'large', subtitleUrl: '/dizi/B01.srt' }, position: () => pos };
    const warmed = [];
    const svc = new AutoNextService({
        playback, config: { get: (k) => (k === 'autoNextEpisode' ? o.enabled !== false : undefined) }, logger: quiet,
        cast: { cast: async (b) => { casts.push(b); } },
        listDir: async () => [
            { path: '/dizi/B01.mkv', name: 'B01.mkv', type: 'video' }, { path: '/dizi/notlar.txt', name: 'notlar.txt', type: 'file' },
            { path: '/dizi/B02.mkv', name: 'B02.mkv', type: 'video' }
        ],
        warm: async (f) => { warmed.push(f); },
        nearbySubtitles: async () => o.nearby || [],
        autoFindSubtitle: o.autoFind || (() => null),
        sleepUntilEnd: () => !!o.sleep,
        now: () => clock, findTimeoutMs: 30
    });
    return { svc, casts, warmed, pb, setPos: (p) => { pos = p; }, advance: (ms) => { clock += ms; } };
}

test('AutoNextService: ısıtma, bitince 20 sn geri sayım, süre dolunca aynı ayarlarla sonraki bölüm', async () => {
    const m = mkAuto({ nearby: [{ path: '/dizi/B02.tr.srt', match: true }] });
    m.setPos(1000);
    await m.svc.tick();
    assert.deepStrictEqual(m.warmed, []);
    m.setPos(1400); // bitime 2 dk'dan az
    await m.svc.tick(); await flush();
    assert.deepStrictEqual(m.warmed, ['/dizi/B02.mkv']);
    m.setPos(1506);
    await m.svc.tick();
    assert.deepStrictEqual(m.svc.countdown(m.pb), { inSec: 20, name: 'B02.mkv' });
    m.advance(15000);
    await m.svc.tick();
    assert.strictEqual(m.svc.countdown(m.pb).inSec, 5);
    assert.strictEqual(m.casts.length, 0);
    m.advance(5000);
    await m.svc.tick();
    assert.strictEqual(m.casts.length, 1);
    const b = m.casts[0];
    assert.deepStrictEqual([b.videoUrl, b.title, b.startTime, b.resume, b.subSize, b.subtitleUrl, b.duration], ['/dizi/B02.mkv', 'B02', 0, true, 'large', '/dizi/B02.tr.srt', undefined]);
    assert.strictEqual(m.svc.countdown(m.pb), null);
    await m.svc.tick();
    assert.strictEqual(m.casts.length, 1); // aynı oynatma için bir kez
});

test('AutoNextService: VOD akışında konum süreyi geçmese de (sona takılır) 5 sn sonra bitti sayılır', async () => {
    const m = mkAuto();
    m.setPos(1500); // VOD sınırı: tahmin süre kadar
    await m.svc.tick();
    assert.strictEqual(m.svc.countdown(m.pb), null);
    m.advance(5000);
    await m.svc.tick();
    assert.deepStrictEqual(m.svc.countdown(m.pb), { inSec: 20, name: 'B02.mkv' });
});

test('AutoNextService: jenerikte başlar, iptal, kapalı ayar, uyku, son bölüm, internetten altyazı', async () => {
    let m = mkAuto({ pb: { credits: 1400 } });
    m.setPos(1401);
    await m.svc.tick();
    assert.ok(m.svc.countdown(m.pb));
    assert.strictEqual(m.svc.cancel(), true);
    assert.strictEqual(m.svc.cancel(), false);
    m.advance(30000);
    await m.svc.tick();
    assert.strictEqual(m.casts.length, 0);

    for (const o of [{ enabled: false }, { sleep: true }, { pb: { resumeKey: 'https://x/v.mp4' } }, { pb: { isPlaying: false } }]) {
        m = mkAuto(o); m.setPos(1600);
        await m.svc.tick();
        assert.strictEqual(m.svc.pending, null, JSON.stringify(o));
    }
    m = mkAuto({ pb: { resumeKey: '/dizi/B02.mkv' } }); m.setPos(1600);
    await m.svc.tick();
    assert.strictEqual(m.svc.pending, null); // klasörde sonraki yok

    // Yanında altyazı yok: internetten; yetişmezse altyazısız açılır
    m = mkAuto({ autoFind: async (f, prev) => `${f}|${prev}` }); m.setPos(1600);
    await m.svc.tick(); m.advance(20000); await m.svc.tick();
    assert.strictEqual(m.casts[0].subtitleUrl, '/dizi/B02.mkv|/dizi/B01.srt');
    m = mkAuto({ autoFind: () => new Promise(() => {}) }); m.setPos(1600);
    await m.svc.tick(); m.advance(20000); await m.svc.tick();
    assert.strictEqual(m.casts[0].subtitleUrl, undefined);
    // Önceki bölümde internet altyazısı vardı: yenisinde aranmaz
    m = mkAuto({ last: { subtitleUrl: 'https://s/a.srt' }, nearby: [{ path: 'x', match: true }] }); m.setPos(1600);
    await m.svc.tick(); m.advance(20000); await m.svc.tick();
    assert.strictEqual(m.casts[0].subtitleUrl, undefined);
});

function mkIntro(o = {}) {
    const seeks = [];
    const pb = { title: 'B01', resumeKey: '/dizi/B01.mkv', isPlaying: true, startOffset: 0, ...(o.pb || {}) };
    let pos = o.pos || 0;
    const playback = { current: pb, position: () => pos, view: () => ({ v: 1 }) };
    const store = {
        lookup: () => o.have || null,
        ensure: async () => o.found === undefined ? { intro: { start: 30, end: 90 }, credits: 1400 } : o.found
    };
    const svc = new IntroService({
        playback, config: { get: (k) => (k === 'autoSkipIntro' ? o.auto !== false : undefined) }, logger: quiet,
        seek: { seek: async (b) => { seeks.push(b); return { success: true, playback: { sought: b.seconds } }; } },
        store, exists: (f) => f !== '/yok.mkv'
    });
    return { svc, pb, seeks, setPos: (p) => { pos = p; } };
}

test('IntroService: bilgi eklenir, introya girince sona sarılır, sonradan başlatılan filmde atlanmaz', async () => {
    let m = mkIntro();
    await m.svc.attach(m.pb);
    assert.deepStrictEqual([m.pb.intro, m.pb.credits, m.pb.introDone], [{ start: 30, end: 90 }, 1400, undefined]);
    m.setPos(10); await m.svc.tick();
    assert.strictEqual(m.seeks.length, 0);
    m.setPos(31); await m.svc.tick();
    assert.deepStrictEqual(m.seeks, [{ seconds: 90 }]);
    assert.strictEqual(m.pb.introDone, true);
    await m.svc.tick();
    assert.strictEqual(m.seeks.length, 1);

    m = mkIntro({ pb: { startOffset: 600 } });
    await m.svc.attach(m.pb);
    assert.strictEqual(m.pb.introDone, true);
    m = mkIntro({ auto: false }); await m.svc.attach(m.pb); m.setPos(40); await m.svc.tick();
    assert.strictEqual(m.seeks.length, 0); // ayar kapalı
    m = mkIntro({ pb: { resumeKey: 'https://x/v.mp4' } }); await m.svc.attach(m.pb);
    assert.strictEqual(m.pb.intro, undefined); // internet videosunda intro yok

    // Düğme
    m = mkIntro();
    await assert.rejects(m.svc.skipCurrent(), (e) => e.code === 'NO_INTRO' && e.status === 409);
    await m.svc.attach(m.pb);
    assert.deepStrictEqual(await m.svc.skipCurrent(), { success: true, playback: { sought: 90 } });
});

test('IntroService.info: hazır, hesaplanıyor, yok, dosya yok', async () => {
    assert.deepStrictEqual(await mkIntro({ have: { done: true, intro: { start: 1, end: 2 }, credits: null } }).svc.info('/a.mkv'), { status: 'done', intro: { start: 1, end: 2 }, credits: null });
    assert.deepStrictEqual(await mkIntro({ found: null }).svc.info('/a.mkv', 50), { status: 'none', intro: null, credits: null });
    const slow = mkIntro(); slow.svc.store.ensure = () => new Promise(() => {});
    assert.deepStrictEqual(await slow.svc.info('/a.mkv', 0), { status: 'pending' });
    await assert.rejects(mkIntro().svc.info('/yok.mkv'), (e) => e.code === 'FILE_NOT_FOUND' && e.status === 404);
});

function mkSync(o = {}) {
    const casts = [];
    const pb = { startedAt: 5, title: 'F', duration: 3600 };
    const playback = {
        current: pb, lastCast: { videoUrl: 'C:\\f.mkv', subDelay: o.prevDelay || 0 },
        subSync: o.noSync ? null : { startedAt: 5, subtitle: 'C:\\t.srt', rate: 1, duration: 3600 },
        position: () => 1000, view: () => ({ v: 1 })
    };
    const svc = new SubSyncService({
        playback, logger: quiet, exists: () => true,
        cast: { cast: async (b) => { if (o.castErr) throw o.castErr; casts.push(b); } },
        analyzer: { MIN_CONFIDENCE: 4, analyze: o.analyze || (async () => ({ offset: 2.345, rate: 1, confidence: 9, coverage: 1200 })) }
    });
    return { svc, casts };
}

test('SubSyncService: bulunan kaymayla bulunduğu yerden yeniden gönderir; aynıysa göndermez; hatalar', async () => {
    let m = mkSync();
    const r = await m.svc.run();
    assert.deepStrictEqual([r.changed, r.offset, r.rate, r.positionSec], [true, 2.35, 1, 997]);
    assert.deepStrictEqual(m.casts[0], { videoUrl: 'C:\\f.mkv', subDelay: 2.35, subRate: undefined, useFfmpeg: true, startTime: 997 });

    m = mkSync({ prevDelay: 2.3 });
    assert.strictEqual((await m.svc.run()).changed, false);
    assert.strictEqual(m.casts.length, 0);

    await assert.rejects(mkSync({ noSync: true }).svc.run(), (e) => e.code === 'SUBSYNC_UNSUPPORTED' && e.status === 409);
    await assert.rejects(mkSync({ analyze: async () => ({ offset: 1, rate: 1, confidence: 1, coverage: 0 }) }).svc.run(), (e) => e.code === 'SUBSYNC_UNSURE' && e.status === 422);
    await assert.rejects(mkSync({ analyze: async () => { throw Object.assign(new Error('Ses okunamadı'), { code: 'SUBSYNC_NO_AUDIO' }); } }).svc.run(), (e) => e.code === 'SUBSYNC_NO_AUDIO' && e.status === 422);
    await assert.rejects(mkSync({ castErr: new AppError('FILE_NOT_FOUND', 'Yok', { status: 404 }) }).svc.run(), (e) => e.code === 'FILE_NOT_FOUND' && e.status === 404);
    await assert.rejects(mkSync({ analyze: async () => { throw new Error('çöktü'); } }).svc.run(), (e) => !(e instanceof AppError));

    // Aynı anda tek hizalama
    let release;
    m = mkSync({ analyze: () => new Promise(r2 => { release = r2; }) });
    const first = m.svc.run();
    await assert.rejects(m.svc.run(), (e) => e.code === 'SUBSYNC_BUSY' && e.status === 429);
    release({ offset: 0, rate: 1, confidence: 9, coverage: 60 });
    await first;
    assert.strictEqual(m.svc.busy, false);
});

test('PlaybackRoutes: uçlar hizmetlere bağlanır', async () => {
    const pbObj = { seekable: true, resumeKey: __filename, duration: 100 };
    const ctx = new AppContext({ config: { get: () => undefined }, logger: quiet, errors: {
        sendError: (res, st, m, x = {}) => res.status(st).json({ success: false, error: m, code: x.code }),
        handleError: (res, e) => res.status(500).json({ success: false, error: e.message }),
        explainError: (e) => ({ message: e.message }), contextOf: () => ''
    } });
    ctx.register('playback', { current: pbObj, view: () => ({ title: 'F' }) });
    ctx.register('frames', { thumbnail: async (f, t) => Buffer.from(`JPG${t}`) });
    ctx.register('intro', { info: async (f, w) => ({ status: 'pending', f, w }), skipCurrent: async () => { throw new AppError('NO_INTRO', 'Yok', { status: 409 }); } });
    ctx.register('autoNext', { cancel: () => true });
    ctx.register('subSync', { run: async () => ({ success: true, changed: false }) });
    const app = express();
    app.use(express.json());
    new PlaybackRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const j = async (u, m = 'GET') => { const r = await fetch(base + u, { method: m }); return { status: r.status, body: await r.json() }; };
    try {
        assert.deepStrictEqual((await j('/api/playback')).body, { success: true, playback: { title: 'F' } });
        let r = await fetch(base + '/api/seek/preview?t=47');
        assert.deepStrictEqual([r.status, r.headers.get('content-type'), await r.text()], [200, 'image/jpeg', 'JPG45']);
        r = await fetch(base + '/api/seek/preview?t=100');
        assert.strictEqual(r.status, 404); // filmin sonundan ileride
        assert.deepStrictEqual((await j('/api/intro?path=a.mkv&wait=500')).body, { success: true, status: 'pending', f: 'a.mkv', w: 500 });
        assert.deepStrictEqual(await j('/api/intro/skip', 'POST'), { status: 409, body: { success: false, error: 'Yok', code: 'NO_INTRO' } });
        assert.deepStrictEqual((await j('/api/autonext/cancel', 'POST')).body, { success: true, cancelled: true });
        assert.deepStrictEqual((await j('/api/subsync', 'POST')).body, { success: true, changed: false });
    } finally { await new Promise(r => server.close(r)); }
});
