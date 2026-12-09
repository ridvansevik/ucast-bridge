/**
 * Cihaz testi: profil doğrulama, izinler, dosya / internet videosu kararlarının profile göre
 * değişmesi, test videosunun hazırlanıp TV'ye gönderilmesi, HTTP uçları.
 * FFmpeg ve TV sahtedir: TV'ye komut gitmez, video üretilmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const DeviceProfile = require('../src/DeviceProfile');
const { planLocal, remoteCopyOk } = require('../src/MediaInfo');
const { DeviceProfileService } = require('../src/services/DeviceProfileService');
const { ProfileRoutes } = require('../src/routes/ProfileRoutes');
const { AppContext } = require('../src/core/AppContext');

const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const ALL = { hevc: true, hevc10: true, fps60: true, smooth: true };

const file = (video, audio = [{ codec: 'aac', default: true }]) => ({ duration: 3600, video, audio, subtitles: [] });
const hevc8 = { codec: 'hevc', width: 1920, height: 1080, fps: 23.976, pixFmt: 'yuv420p', profile: 'Main', level: 120 };
const hevc10 = { ...hevc8, pixFmt: 'yuv420p10le', profile: 'Main 10' };
const h264p60 = { codec: 'h264', width: 1920, height: 1080, fps: 59.94, pixFmt: 'yuv420p', profile: 'High', level: 42 };
const vod = { ext: '.mkv', forceFfmpeg: true };

test('profil: sadece bilinen testler, true/false; boşsa null; bozuksa hata', () => {
    assert.deepStrictEqual(DeviceProfile.normalize({ device: 'VIP\nStar', testedAt: 5, results: { base: true, hevc: 'evet', hevc10: false, x: true } }),
        { device: 'VIP Star', testedAt: 5, results: { base: true, hevc10: false } });
    assert.strictEqual(DeviceProfile.normalize(null), null);
    assert.strictEqual(DeviceProfile.normalize({ results: {} }), null);
    assert.throws(() => DeviceProfile.normalize('metin'), /geçersiz/);
});

test('izinler: kontrol testi başarısızsa hiçbiri; 10 bit için 8 bit de gerekli', () => {
    assert.deepStrictEqual(DeviceProfile.caps(null), { hevc: false, hevc10: false, fps60: false, smooth: false, rate720: false, rate1080: false });
    assert.deepStrictEqual(DeviceProfile.caps({ results: { base: true, hevc: true, hevc10: true, h264_60: true, rate720: true, rate1080: true } }), { ...ALL, rate720: true, rate1080: true });
    assert.deepStrictEqual(DeviceProfile.caps({ results: { base: false, hevc: true, h264_60: true } }), { hevc: false, hevc10: false, fps60: false, smooth: false, rate720: false, rate1080: false });
    assert.deepStrictEqual(DeviceProfile.caps({ results: { base: true, hevc: false, hevc10: true } }), { hevc: false, hevc10: false, fps60: false, smooth: false, rate720: false, rate1080: false });
});

test('H.265 dosya: test yoksa dönüştürülür (nedeni testi önerir); açılıyorsa kopyalanır, doğrudan gönderilmez', () => {
    const before = planLocal(file(hevc8), vod);
    assert.strictEqual(before.mode, 'transcode');
    assert.match(before.reason, /Cihaz testi/);
    assert.strictEqual(planLocal(file(hevc8), { ...vod, caps: ALL }).mode, 'remux');
    // "doğrudan" seçili olsa bile H.265 denenmiş yoldan (MPEG-TS) gider
    assert.strictEqual(planLocal(file(hevc8), { ext: '.mkv', caps: ALL }).mode, 'remux');
    // 10 bit ayrı izin
    assert.strictEqual(planLocal(file(hevc10), { ...vod, caps: { hevc: true } }).mode, 'transcode');
    assert.strictEqual(planLocal(file(hevc10), { ...vod, caps: ALL }).mode, 'remux');
    // 4K H.265 açılıyor olsa da TV en fazla 1080p
    assert.strictEqual(planLocal(file({ ...hevc8, width: 3840, height: 2160 }), { ...vod, caps: ALL }).mode, 'transcode');
});

test('1080p 60 kare: test yoksa dönüştürülür; açılıyorsa kopyalanır (seviye 4.2 dahil), 5.1 yine dönüştürülür', () => {
    assert.strictEqual(planLocal(file(h264p60), vod).mode, 'transcode');
    assert.strictEqual(planLocal(file(h264p60), { ...vod, caps: ALL }).mode, 'remux');
    assert.strictEqual(planLocal(file({ ...h264p60, level: 51 }), { ...vod, caps: ALL }).mode, 'transcode');
    // Bilinen iyi dosya profilden etkilenmez
    const ok = { codec: 'h264', width: 1920, height: 1080, fps: 25, pixFmt: 'yuv420p', profile: 'High', level: 40 };
    assert.strictEqual(planLocal(file(ok), { ext: '.mp4' }).mode, 'direct');
    assert.strictEqual(planLocal(file(ok), { ext: '.mp4', caps: ALL }).mode, 'direct');
});

test('internet videosu (YouTube): 1080p60 sadece test geçtiyse kopyalanır', () => {
    const yt = { vcodec: 'avc1.64002a', height: 1080, fps: 60 };
    assert.strictEqual(remoteCopyOk(yt), false);
    assert.strictEqual(remoteCopyOk(yt, { fps60: true }), true);
    assert.strictEqual(remoteCopyOk({ vcodec: 'avc1.640028', height: 1080, fps: 30 }), true);
});

test('test videosu FFmpeg argümanları: HLS çıktısı, doğru kodlayıcı ve kare hızı', () => {
    for (const t of DeviceProfile.TESTS) {
        const a = DeviceProfile.ffmpegArgs(t, 'C:/tmp/x');
        assert.strictEqual(a[a.length - 1], 'C:/tmp/x/index.m3u8');
        assert.ok(a.includes('hls'));
        assert.strictEqual(a[a.indexOf('-c:v') + 1], t.video.codec);
        assert.ok(a.some(x => x.includes(`r=${t.video.fps}`)));
    }
    assert.strictEqual(DeviceProfile.TESTS[0].control, true);
});

function setup({ tvIp = '192.0.2.10', failFfmpeg = false } = {}) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-devtest-'));
    const plays = [], runs = [], stops = [];
    let cfg = {};
    const svc = new DeviceProfileService({
        tv: {
            resolveIp: (ip) => ip || tvIp,
            localIpFor: () => '192.0.2.2',
            play: async (ip, url, title) => { plays.push({ ip, url, title }); },
            device: () => ({ name: 'VIP Star Plus HD' })
        },
        playback: { current: { title: 'film' }, stop(reason) { stops.push(reason); this.current = null; } },
        config: { get: (k) => cfg[k], update: (o) => { cfg = { ...cfg, ...o }; } },
        runFfmpeg: async (args) => {
            runs.push(args);
            if (failFfmpeg) throw new Error('ffmpeg yok');
            const out = args[args.length - 1];
            fs.writeFileSync(out, '#EXTM3U\n');
            fs.writeFileSync(path.join(path.dirname(out), 'seg000.ts'), 'x');
        },
        workDir, port: 3999, now: () => 1234, logger: quiet
    });
    return { svc, plays, runs, stops, workDir, cfg: () => cfg, cleanup: () => fs.rmSync(workDir, { recursive: true, force: true }) };
}

test('test videosu bir kez hazırlanır, TV\'de HLS adresiyle açılır, oynayan video durdurulur', async () => {
    const s = setup();
    try {
        const r = await s.svc.play('hevc');
        assert.deepStrictEqual(r, { id: 'hevc', label: 'H.265 (HEVC) 1080p', tvIp: '192.0.2.10' });
        assert.strictEqual(s.plays[0].url, 'http://192.0.2.2:3999/hls/profile/hevc/index.m3u8');
        assert.deepStrictEqual(s.stops, ['replaced']);
        await s.svc.play('hevc');
        assert.strictEqual(s.runs.length, 1);              // ikinci seferde hazır olan kullanılır
        assert.ok(s.svc.file('hevc', 'index.m3u8'));
        assert.ok(s.svc.file('hevc', 'seg000.ts'));
        assert.strictEqual(s.svc.file('hevc', '../../gizli.txt'), null);
        assert.strictEqual(s.svc.file('yok', 'index.m3u8'), null);
        await assert.rejects(s.svc.play('yok'), /Böyle bir test yok/);
    } finally { s.cleanup(); }
});

test('TV yoksa ya da FFmpeg çalışmazsa anlaşılır hata', async () => {
    const a = setup({ tvIp: '' });
    try { await assert.rejects(a.svc.play('base'), (e) => e.code === 'NO_TV'); } finally { a.cleanup(); }
    const b = setup({ failFfmpeg: true });
    try {
        await assert.rejects(b.svc.play('base'), (e) => e.code === 'PROFILE_PREPARE_FAILED' && /ffmpeg yok/.test(e.detail));
        assert.strictEqual(b.plays.length, 0);
        assert.strictEqual(fs.existsSync(path.join(b.workDir, 'base')), false);
    } finally { b.cleanup(); }
});

test('cevaplar kaydedilir (cihaz adıyla), silinince varsayılana dönülür', () => {
    const s = setup();
    try {
        const r = s.svc.save({ base: true, hevc: true, hevc10: false, h264_60: true });
        assert.deepStrictEqual(r.caps, { hevc: true, hevc10: false, fps60: true, smooth: true, rate720: false, rate1080: false });
        assert.deepStrictEqual(s.cfg().tvProfile, { device: 'VIP Star Plus HD', testedAt: 1234, results: { base: true, h264_60: true, hevc: true, hevc10: false } });
        assert.deepStrictEqual(s.svc.caps(), r.caps);
        assert.throws(() => s.svc.save({}), /sonucu yok/);
        s.svc.reset();
        assert.strictEqual(s.svc.status().profile, null);
        assert.deepStrictEqual(s.svc.caps(), { hevc: false, hevc10: false, fps60: false, smooth: false, rate720: false, rate1080: false });
    } finally { s.cleanup(); }
});

test('HTTP uçları', async () => {
    const s = setup();
    const ctx = new AppContext({ config: { get: () => null }, logger: quiet, errors: {
        sendError: (res, status, message, extra) => res.status(status).json({ success: false, error: message, ...extra }),
        handleError: (res, err) => res.status(500).json({ success: false, error: err.message }), contextOf: () => ''
    } });
    ctx.register('deviceProfile', s.svc);
    const app = express();
    app.use(express.json());
    new ProfileRoutes(ctx).mount(app);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch (e) { /* m3u8 */ }
        return { status: r.status, json, text, type: r.headers.get('content-type') };
    };
    try {
        let r = await call('GET', '/api/profile');
        assert.strictEqual(r.json.tests.length, DeviceProfile.TESTS.length);
        assert.strictEqual(r.json.profile, null);
        r = await call('POST', '/api/profile/play', { id: 'base' });
        assert.strictEqual(r.status, 200);
        r = await call('GET', '/hls/profile/base/index.m3u8');
        assert.strictEqual(r.status, 200);
        assert.match(r.type, /mpegurl/);
        r = await call('GET', '/hls/profile/base/..%2F..%2Fx');
        assert.strictEqual(r.status, 404);
        r = await call('POST', '/api/profile/play', { id: 'nope' });
        assert.strictEqual(r.status, 400);
        r = await call('POST', '/api/profile', { results: { base: true, hevc: true } });
        assert.strictEqual(r.json.caps.hevc, true);
        r = await call('DELETE', '/api/profile');
        assert.strictEqual(r.json.profile, null);
    } finally { server.close(); s.cleanup(); }
});

test('maç: 720p 50 kare testi; geçerse canlı yayın 720p\'de akıcı gider, 1080p için 60 kare testi gerekir', () => {
    const t = DeviceProfile.TESTS.find(x => x.id === 'h264_50');
    const a = DeviceProfile.ffmpegArgs(t, 'C:/tmp/x');
    assert.ok(a.some(x => x.includes('testsrc2=s=1280x720:r=50')));
    assert.strictEqual(a[a.indexOf('-level:v') + 1], '4.0');
    assert.strictEqual(a[a.indexOf('-profile:v') + 1], 'main');
    // Test edilmemiş, kaydı eski olan profiller (h264_50 yok) bozulmaz
    const eski = DeviceProfile.caps({ results: { base: true, h264_60: false, hevc: false, hevc10: false } });
    assert.strictEqual(eski.smooth, false);
    const c50 = DeviceProfile.caps({ results: { base: true, h264_50: true, h264_60: false } });
    assert.deepStrictEqual(c50, { hevc: false, hevc10: false, fps60: false, smooth: true, rate720: false, rate1080: false });
    assert.strictEqual(DeviceProfile.smoothLive(c50, 720), true);
    assert.strictEqual(DeviceProfile.smoothLive(c50, 1080), false);
    assert.strictEqual(DeviceProfile.smoothLive(ALL, 1080), true);
    assert.strictEqual(DeviceProfile.smoothLive({}, 720), false);
    assert.strictEqual(DeviceProfile.smoothLive(null, 720), false);
});

test('bit hızı testi: sabit bit hızlı gürültülü video; geçerse kalite tavanı yükselir, yapılmadıysa eski değerler', () => {
    for (const [id, kbps, fps] of [['rate720', 5000, 50], ['rate1080', 7000, 25]]) {
        const t = DeviceProfile.TESTS.find(x => x.id === id);
        const a = DeviceProfile.ffmpegArgs(t, 'C:/tmp/x');
        for (const k of ['-b:v', '-minrate', '-maxrate', '-bufsize']) assert.strictEqual(a[a.indexOf(k) + 1], `${kbps}k`);
        assert.ok(a.includes('nal-hrd=cbr'));
        assert.ok(a[a.indexOf('-vf') + 1].startsWith('noise='));
        assert.ok(a.some(x => x.includes(`r=${fps}`)));
        assert.strictEqual(a[a.indexOf('-level:v') + 1], '4.0');
    }
    // Diğer testler bit hızı zorlamaz
    assert.strictEqual(DeviceProfile.ffmpegArgs(DeviceProfile.TESTS[0], 'C:/tmp/x').includes('-minrate'), false);
    const q = DeviceProfile.qualityParams;
    assert.deepStrictEqual(q('720p'), { targetHeight: 720, maxrate: '2000k', bufsize: '4000k' });
    assert.deepStrictEqual(q('1080p', {}), { targetHeight: 1080, maxrate: '4000k', bufsize: '8000k' });
    assert.deepStrictEqual(q('480p', { rate720: true, rate1080: true }), { targetHeight: 480, maxrate: '1000k', bufsize: '2000k' });
    const c = DeviceProfile.caps({ results: { base: true, rate720: true, rate1080: false } });
    assert.deepStrictEqual(q('720p', c), { targetHeight: 720, maxrate: '4000k', bufsize: '8000k' });
    assert.deepStrictEqual(q('1080p', c), { targetHeight: 1080, maxrate: '4000k', bufsize: '8000k' });
    assert.deepStrictEqual(q('1080p', { rate1080: true }), { targetHeight: 1080, maxrate: '6000k', bufsize: '12000k' });
    // Kontrol testi açılmadıysa hiçbir şey geçmiş sayılmaz
    assert.strictEqual(DeviceProfile.caps({ results: { base: false, rate720: true } }).rate720, false);
});
