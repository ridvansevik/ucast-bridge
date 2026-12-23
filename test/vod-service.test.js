/**
 * VodService (film oturumu) + /vod/:id/… uçları. Oturum sahtedir: FFmpeg ve TV yok.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { VodService } = require('../src/services/VodService');
const { VodRoutes } = require('../src/routes/VodRoutes');

const quiet = { info() {}, warn() {}, error() {}, success() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-vod-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let nextId = 0;
class FakeSession {
    constructor(o) {
        this.o = o;
        this.id = 'v' + (++nextId);
        this.starts = [0, 10, 20, 30];
        this.first = Math.min(3, Math.floor((o.startTime || 0) / 10));
        this.closed = false;
        this.fail = FakeSession.failNext; FakeSession.failNext = false;
        FakeSession.made.push(this);
    }
    get startSec() { return this.starts[this.first]; }
    playlist(from = this.first) { return `#EXTM3U\n#from ${from}`; }
    segmentAt(sec) { return Math.floor(sec / 10); }
    requestedEnd() { return 20; }
    async segment(i) {
        if (this.fail) return null;
        const f = path.join(tmp, `${this.id}_${i}.ts`);
        fs.writeFileSync(f, 'TS' + i);
        return f;
    }
    stop() { this.closed = true; }
}
FakeSession.made = [];
FakeSession.cleaned = 0;
FakeSession.cleanupDirs = () => { FakeSession.cleaned++; };

const mk = (deps = {}) => {
    const calls = [];
    const svc = new VodService({
        Session: FakeSession, engine: { getHlsDir: () => tmp }, port: 3999, logger: quiet,
        beforeStart: () => calls.push('beforeStart'), ...deps
    });
    return { svc, calls };
};

test('VodService: başlatma, tek oturum, adres, durdurma', async () => {
    const { svc, calls } = mk();
    assert.strictEqual(svc.current, null);
    const a = await svc.start({ video: 'x' }, { duration: 40, startTime: 25, localIp: '10.0.0.2' });
    assert.strictEqual(a.url, `http://10.0.0.2:3999/vod/${a.session.id}/index.m3u8`);
    assert.strictEqual(a.session.startSec, 20);
    assert.strictEqual(a.session.o.data.startTime, 0); // liste filmin tamamı; başlangıç parçayla seçilir
    assert.deepStrictEqual(calls, ['beforeStart']);
    assert.strictEqual(svc.url('h', a.session, 2), `http://h:3999/vod/${a.session.id}/from2.m3u8`);

    const b = await svc.start({ video: 'y' }, { duration: 40, localIp: 'h' });
    assert.ok(a.session.closed, 'yeni film eskisini durdurur');
    assert.strictEqual(svc.current, b.session);
    assert.strictEqual(svc.get(a.session.id), null);
    assert.strictEqual(svc.get(b.session.id), b.session);

    assert.strictEqual(svc.positionLimit({ vodId: b.session.id }), 20);
    assert.strictEqual(svc.positionLimit({ vodId: a.session.id }), null);
    assert.strictEqual(svc.positionLimit({}), null);

    svc.stop();
    assert.ok(b.session.closed);
    assert.strictEqual(svc.current, null);
});

test('VodService: ilk parça olmazsa hata, tryStart null döner', async () => {
    const { svc } = mk();
    FakeSession.failNext = true;
    await assert.rejects(svc.start({}, { duration: 40, localIp: 'h' }), /ilk parçası/);
    assert.strictEqual(svc.current, null);
    FakeSession.failNext = true;
    assert.strictEqual(await svc.tryStart({}, { duration: 40, localIp: 'h' }), null);
});

test('VodService: kopyalamada anahtar kareler beklenir, yetişmezse vazgeçilir; TV sarınca onSeek', async () => {
    const seeks = [];
    const { svc } = mk({ keyframes: async (f) => (f === 'film.mkv' ? [0, 4, 8] : null), onSeek: (s, sec) => seeks.push([s.id, sec]) });
    const a = await svc.start({ videoCopy: true }, { duration: 40, localPath: 'film.mkv', localIp: 'h' });
    assert.deepStrictEqual(a.session.o.keyframes, [0, 4, 8]);
    a.session.o.onSeek(30);
    assert.deepStrictEqual(seeks, [[a.session.id, 30]]);
    // Görüntü dönüştürülüyorsa tarama beklenmez
    const b = await svc.start({ videoCopy: false }, { duration: 40, localPath: 'film.mkv', localIp: 'h' });
    assert.strictEqual(b.session.o.keyframes, null);
    // Tarama yetişmezse yaklaşık parçalarla devam
    const slow = mk({ keyframes: () => new Promise(() => {}), keyframeWaitMs: 20 }).svc;
    const c = await slow.start({ videoCopy: true }, { duration: 40, localPath: 'film.mkv', localIp: 'h' });
    assert.strictEqual(c.session.o.keyframes, null);
});

test('/vod/:id/… uçları: liste, dakikaya git listesi, parça, biten oturum', async () => {
    const { svc } = mk();
    const ctx = new AppContext({ config: { get: () => undefined }, logger: quiet, errors: {
        sendError: (res, st, m) => res.status(st).json({ error: m }), handleError: (res, e) => res.status(500).json({ error: e.message }), explainError: (e) => ({ message: e.message }), contextOf: () => ''
    } });
    ctx.register('vod', svc);
    const app = express();
    new VodRoutes(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const { session } = await svc.start({}, { duration: 40, startTime: 10, localIp: 'h' });
        let r = await fetch(`${base}/vod/${session.id}/index.m3u8`);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /mpegurl/);
        assert.strictEqual(await r.text(), '#EXTM3U\n#from 1');
        r = await fetch(`${base}/vod/${session.id}/from3.m3u8`);
        assert.strictEqual(await r.text(), '#EXTM3U\n#from 3');
        r = await fetch(`${base}/vod/${session.id}/2.ts`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-type'), 'video/mp2t');
        assert.strictEqual(await r.text(), 'TS2');
        r = await fetch(`${base}/vod/${session.id}/kotu.txt`);
        assert.strictEqual(r.status, 404);
        r = await fetch(`${base}/vod/baskasi/index.m3u8`);
        assert.strictEqual(r.status, 404);
        svc.stop();
        r = await fetch(`${base}/vod/${session.id}/0.ts`);
        assert.strictEqual(r.status, 404);
        r = await fetch(`${base}/vod/${session.id}/from0.m3u8`);
        assert.strictEqual(r.status, 404);
    } finally { await new Promise(r => server.close(r)); }
});

test('yerel dosya: ilk parça yazılmaya başlayınca film hazır sayılır; internet videosunda bitmesi beklenir', async () => {
    const os = require('os'), nodePath = require('path');
    const dir = nodePath.join(os.tmpdir(), 'vodbegun-test');
    const calls = [];
    let ok = true;
    class S {
        constructor() { this.id = 'x'; this.first = 0; }
        async begun(i) { calls.push('begun' + i); return ok; }
        async segment(i) { calls.push('segment' + i); return 'f.ts'; }
        stop() { }
    }
    const quietLog = { info() { }, success() { }, warn() { } };
    const v = new VodService({ Session: S, engine: { getHlsDir: () => dir }, port: 1, logger: quietLog });
    await v.start({ isFile: true }, { duration: 60, localIp: 'h' });
    await v.start({}, { duration: 60, localIp: 'h' });
    assert.deepStrictEqual(calls, ['begun0', 'segment0']);
    ok = false; // kodlayıcı görüntü veremedi: sürekli akışa düşülebilsin
    await assert.rejects(v.start({ isFile: true }, { duration: 60, localIp: 'h' }), /ilk parçası/);
    assert.strictEqual(v.current, null);
});
