/**
 * Bilgisayardaki dosyalar (MediaFileService + FilesRoutes) ve kaldığın yer uçları.
 * Disk, FFmpeg ve TV sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { MediaFileService } = require('../src/services/MediaFileService');
const { FilesRoutes } = require('../src/routes/FilesRoutes');

const DIR = path.join(path.sep, 'filmler', 'dizi');
const ep = (n) => ({ name: `Bölüm ${n}.mkv`, path: path.join(DIR, `Bölüm ${n}.mkv`), type: 'video' });

function fakes({ mode = 'auto', probeFails = false, thumbFails = false } = {}) {
    const calls = { keyframes: 0, plan: null };
    const browser = {
        getDrives: async () => [{ name: 'C:', path: 'C:\\' }],
        listDirectory: async (dir) => {
            if (dir !== DIR) throw new Error('klasör yok');
            return [{ name: 'notlar.txt', path: path.join(DIR, 'notlar.txt'), type: 'other' }, ep(1), ep(2), ep(3)];
        }
    };
    const mediaInfo = {
        probe: async () => { if (probeFails) throw new Error('bozuk dosya'); return { duration: 2700, video: { codec: 'h264' }, audio: [{ lang: 'tur' }], subtitles: [] }; },
        nearbySubtitles: async () => [{ path: 'b.srt', lang: 'tr' }],
        planLocal: (info, opts) => { calls.plan = opts; return { mode: opts.forceTranscode ? 'transcode' : 'copy' }; },
        keyframes: async () => { calls.keyframes++; return []; },
        thumbnail: async () => { if (thumbFails) throw new Error('ffmpeg hata'); return Buffer.from([0xff, 0xd8, 0xff]); }
    };
    const svc = new MediaFileService({ browser, mediaInfo, config: { localMode: () => mode }, exists: (f) => f.startsWith(DIR) });
    return { svc, calls };
}

const tick = () => new Promise(r => setImmediate(r));

test('MediaFileService: klasördeki önceki / sonraki video (video olmayanlar sayılmaz)', async () => {
    const { svc } = fakes();
    const mid = await svc.neighbors(ep(2).path);
    assert.strictEqual(mid.prev.name, 'Bölüm 1.mkv');
    assert.strictEqual(mid.next.name, 'Bölüm 3.mkv');
    const first = await svc.neighbors(ep(1).path);
    assert.strictEqual(first.prev, null);
    const last = await svc.neighbors(ep(3).path);
    assert.strictEqual(last.next, null);
    assert.deepStrictEqual(await svc.neighbors(path.join(DIR, 'yok.mkv')), { prev: null, next: null });
    assert.deepStrictEqual(await svc.neighbors(path.join(path.sep, 'okunamaz', 'a.mkv')), { prev: null, next: null });
});

test('MediaFileService: video bilgisi + oynatma planı ayardan; anahtar kareler arka planda', async () => {
    const { svc, calls } = fakes({ mode: 'direct' });
    const info = await svc.info(ep(1).path);
    assert.strictEqual(info.duration, 2700);
    assert.deepStrictEqual(info.plan, { mode: 'copy' });
    assert.strictEqual(info.nearby.length, 1);
    assert.deepStrictEqual(calls.plan, { ext: '.mkv', burnSubtitle: false, forceFfmpeg: false, forceTranscode: false, caps: {} });
    await tick();
    assert.strictEqual(calls.keyframes, 1);

    const t = fakes({ mode: 'transcode' });
    const ti = await t.svc.info(ep(1).path);
    assert.deepStrictEqual(ti.plan, { mode: 'transcode' });
    assert.deepStrictEqual(t.calls.plan, { ext: '.mkv', burnSubtitle: false, forceFfmpeg: true, forceTranscode: true, caps: {} });
    await tick();
    assert.strictEqual(t.calls.keyframes, 0, 'dönüştürülecek filmde anahtar kare okunmaz');
});

test('MediaFileService: okunamayan video planı boş, hata alanıyla döner', async () => {
    const { svc, calls } = fakes({ probeFails: true });
    const info = await svc.info(ep(1).path);
    assert.strictEqual(info.error, 'bozuk dosya');
    assert.strictEqual(info.plan, null);
    assert.strictEqual(calls.plan, null);
});

test('MediaFileService: beklenen hatalar AppError', async () => {
    const { svc } = fakes({ thumbFails: true });
    await assert.rejects(svc.list(''), (e) => e instanceof AppError && e.code === 'MISSING_INPUT' && e.status === 400);
    await assert.rejects(svc.info('/baska/yer.mkv'), (e) => e.code === 'FILE_NOT_FOUND' && e.status === 404 && e.detail === '/baska/yer.mkv');
    await assert.rejects(svc.thumbnail(''), (e) => e.code === 'FILE_NOT_FOUND' && !e.detail);
    await assert.rejects(svc.thumbnail(ep(1).path, 30), (e) => e.code === 'THUMB_FAILED' && e.status === 422 && e.detail === 'ffmpeg hata');
});

// ── Uçlar ──
const errors = {
    sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '', detail: extra.detail || '' }),
    handleError: (res, err, context = '') => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL', context }),
    contextOf: (req) => (req.path.startsWith('/api/files') || req.path.startsWith('/api/drives') ? 'files' : '')
};

async function serve(services) {
    const ctx = new AppContext({ config: { get: () => undefined }, logger: { info() {}, warn() {}, error() {}, success() {} }, errors });
    for (const [k, v] of Object.entries(services)) ctx.register(k, v);
    const app = express();
    app.use(express.json());
    new FilesRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

test('FilesRoutes: uçlar eski cevap biçimini korur', async (t) => {
    const { svc } = fakes();
    const store = new Map([['/filmler/a.mkv', { pos: 600, duration: 5400, title: 'A' }]]);
    let flushed = 0;
    const resume = {
        get: (k) => { flushed++; return store.get(k) || null; },
        list: (n) => { flushed++; return [...store.values()].slice(0, n); },
        remove: (k) => store.delete(k)
    };
    const s = await serve({ mediaFiles: svc, resume });
    t.after(s.close);
    const get = async (u, method = 'GET') => { const r = await fetch(s.base + u, { method }); return { status: r.status, type: r.headers.get('content-type'), body: r.headers.get('content-type').includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) }; };

    let r = await get('/api/drives');
    assert.deepStrictEqual(r.body, { success: true, drives: [{ name: 'C:', path: 'C:\\' }] });

    r = await get('/api/files');
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'MISSING_INPUT');
    r = await get('/api/files?dir=' + encodeURIComponent(DIR));
    assert.strictEqual(r.body.files.length, 4);
    r = await get('/api/files?dir=' + encodeURIComponent('/yok'));
    assert.strictEqual(r.status, 500);
    assert.strictEqual(r.body.context, 'files', 'beklenmeyen hata genel yoldan, dosya bağlamıyla');

    r = await get('/api/files/neighbors?path=' + encodeURIComponent(ep(2).path));
    assert.strictEqual(r.body.success, true);
    assert.strictEqual(r.body.next.name, 'Bölüm 3.mkv');

    r = await get('/api/media/info?path=' + encodeURIComponent(ep(1).path));
    assert.strictEqual(r.body.success, true);
    assert.strictEqual(r.body.duration, 2700);
    r = await get('/api/media/info?path=' + encodeURIComponent('/yok.mkv'));
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.code, 'FILE_NOT_FOUND');
    assert.strictEqual(r.body.detail, '/yok.mkv');

    r = await get('/api/media/thumb?t=30&path=' + encodeURIComponent(ep(1).path));
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /image\/jpeg/);
    assert.strictEqual(r.body[0], 0xff);

    r = await get('/api/resume?key=' + encodeURIComponent('/filmler/a.mkv'));
    assert.deepStrictEqual(r.body, { success: true, item: { pos: 600, duration: 5400, title: 'A' } });
    r = await get('/api/resume/list?limit=999');
    assert.strictEqual(r.body.items.length, 1);
    assert.strictEqual(flushed, 2, 'okumadan önce oynayan filmin konumu kaydedilir');
    r = await get('/api/resume?key=' + encodeURIComponent('/filmler/a.mkv'), 'DELETE');
    assert.deepStrictEqual(r.body, { success: true });
    assert.strictEqual(store.size, 0);
});
