/**
 * Canlı yayın kaydı (RecordService + RecordRoutes). Kayıt motoru ve oynatma durumu sahtedir:
 * FFmpeg çalışmaz, TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { RecordService } = require('../src/services/RecordService');
const { RecordRoutes } = require('../src/routes/RecordRoutes');

const coded = (code, message) => Object.assign(new Error(message), { code });

function fakeRecorder(dir) {
    const calls = { start: [] };
    let active = false;
    const files = new Map([['a.ts', path.join(dir, 'a.ts')]]);
    const rec = {
        calls,
        failStart: null,
        failFile: null,
        status: () => ({ active }),
        list: () => [...files.keys()].map(fileName => ({ fileName })),
        start: async (opts) => { if (rec.failStart) throw rec.failStart; calls.start.push(opts); active = true; return { active: true, title: opts.title }; },
        stop: () => { const was = active; active = false; return was; },
        resolveFile: (name) => files.get(name) || null,
        remux: async (name) => { if (rec.failFile) throw rec.failFile; files.set(name.replace(/\.ts$/, '.mp4'), ''); return name.replace(/\.ts$/, '.mp4'); },
        clip: async (name, o) => { if (rec.failFile) throw rec.failFile; calls.clip = o; files.set('kesit.mp4', ''); return 'kesit.mp4'; },
        remove: (name) => files.delete(name)
    };
    return rec;
}

test('RecordService: canlı yayın yokken kayıt başlamaz, varsa kaynağı ve kaliteyi kullanır', async () => {
    const rec = fakeRecorder(os.tmpdir());
    const playback = { recordSource: null };
    const svc = new RecordService({ recorder: rec, playback, maxHeight: () => 480 });
    assert.strictEqual(svc.overview().recordable, false);
    await assert.rejects(svc.startLive(), (e) => e instanceof AppError && e.code === 'RECORD_UNSUPPORTED' && e.status === 400 && /canlı/.test(e.hint));

    playback.recordSource = { url: 'http://k/1.m3u8', title: 'TRT 1', referer: 'http://k/' };
    assert.strictEqual(svc.overview().recordable, true);
    const st = await svc.startLive({ maxMinutes: 30 });
    assert.strictEqual(st.title, 'TRT 1');
    assert.deepStrictEqual(rec.calls.start[0], { url: 'http://k/1.m3u8', title: 'TRT 1', referer: 'http://k/', maxMinutes: 30, maxHeight: 480 });

    svc.stop();
    assert.throws(() => svc.stop(), (e) => e.code === 'NOT_RECORDING' && e.status === 400);
});

test('RecordService: kayıt motorunun hata kodları doğru duruma çevrilir, bilinmeyenler olduğu gibi kalır', async () => {
    const rec = fakeRecorder(os.tmpdir());
    const svc = new RecordService({ recorder: rec, playback: { recordSource: { url: 'u', title: 't' } } });
    for (const code of ['RECORD_BUSY', 'RECORD_UNSUPPORTED', 'DISK_FULL']) {
        rec.failStart = coded(code, 'olmadı');
        await assert.rejects(svc.startLive(), (e) => e instanceof AppError && e.code === code && e.status === 409);
    }
    rec.failStart = new Error('ffmpeg çöktü');
    await assert.rejects(svc.startLive(), (e) => !(e instanceof AppError) && e.message === 'ffmpeg çöktü');

    for (const [code, status] of [['BAD_REQUEST', 400], ['NOT_FOUND', 404], ['RECORD_BUSY', 409]]) {
        rec.failFile = coded(code, 'x');
        await assert.rejects(svc.remux('a.ts'), (e) => e.code === code && e.status === status);
        await assert.rejects(svc.clip('a.ts', {}), (e) => e.code === code && e.status === status);
    }
    rec.failFile = coded('DISK_FULL', 'dolu');
    await assert.rejects(svc.clip('a.ts', {}), (e) => !(e instanceof AppError) && e.code === 'DISK_FULL');
});

test('RecordService: zamanlı kayıt ayardaki kaliteyle başlar', async () => {
    const rec = fakeRecorder(os.tmpdir());
    const svc = new RecordService({ recorder: rec, playback: { recordSource: null }, maxHeight: () => 1080 });
    await svc.record({ url: 'http://k/2.m3u8', title: 'Maç', maxMinutes: 120 });
    assert.strictEqual(rec.calls.start[0].maxHeight, 1080);
    assert.strictEqual(rec.calls.start[0].maxMinutes, 120);
});

// ── Uçlar ──
const errors = {
    sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '' }),
    handleError: (res, err, context = '', tag = '') => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL', context, tag }),
    contextOf: () => ''
};

test('RecordRoutes: uçlar eski cevap biçimini korur', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-rec-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'KAYIT');
    const rec = fakeRecorder(dir);
    const playback = { recordSource: null };
    const ctx = new AppContext({ config: { get: () => undefined }, logger: { info() {}, warn() {}, error() {}, success() {} }, errors });
    ctx.register('record', new RecordService({ recorder: rec, playback }));
    const app = express();
    app.use(express.json());
    new RecordRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (u, method = 'GET', body) => {
        const r = await fetch(base + u, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const ct = r.headers.get('content-type') || '';
        return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text(), disp: r.headers.get('content-disposition') };
    };

    let r = await call('/api/record');
    assert.deepStrictEqual(r.body, { success: true, status: { active: false }, recordings: [{ fileName: 'a.ts' }], recordable: false });

    r = await call('/api/record/start', 'POST', {});
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'RECORD_UNSUPPORTED');
    assert.ok(r.body.hint);

    playback.recordSource = { url: 'http://k/1.m3u8', title: 'TRT 1' };
    r = await call('/api/record/start', 'POST', { maxMinutes: 15 });
    assert.deepStrictEqual(r.body, { success: true, status: { active: true, title: 'TRT 1' } });
    rec.failStart = coded('RECORD_BUSY', 'Zaten kayıt var.');
    r = await call('/api/record/start', 'POST', {});
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.code, 'RECORD_BUSY');
    rec.failStart = new Error('beklenmedik');
    r = await call('/api/record/start', 'POST', {});
    assert.strictEqual(r.status, 500);
    assert.strictEqual(r.body.tag, 'RECORD');
    assert.strictEqual(r.body.context, 'cast');

    r = await call('/api/record/stop', 'POST', {});
    assert.deepStrictEqual(r.body, { success: true });
    r = await call('/api/record/stop', 'POST', {});
    assert.strictEqual(r.body.code, 'NOT_RECORDING');

    r = await call('/api/record/file/a.ts');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body, 'KAYIT');
    assert.match(r.disp, /attachment; filename="a\.ts"/);
    r = await call('/api/record/file/yok.ts');
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.code, 'NOT_FOUND');

    r = await call('/api/record/a.ts/mp4', 'POST', {});
    assert.strictEqual(r.body.fileName, 'a.mp4');
    assert.ok(r.body.recordings.some(x => x.fileName === 'a.mp4'));
    r = await call('/api/record/a.ts/clip', 'POST', { start: 10, end: 40 });
    assert.strictEqual(r.body.fileName, 'kesit.mp4');
    assert.deepStrictEqual(rec.calls.clip, { start: 10, end: 40, format: 'copy' });

    r = await call('/api/record/a.ts', 'DELETE');
    assert.strictEqual(r.body.success, true);
    assert.ok(!r.body.recordings.some(x => x.fileName === 'a.ts'));
    r = await call('/api/record/a.ts', 'DELETE');
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body.error, 'Kayıt bulunamadı veya şu an yazılıyor.');
});
