/**
 * Görüntüye gömülü siyah şeritler (src/BlackBars.js): algılama, kırpma kararı, gönderme yolu ve
 * gerçek FFmpeg ile çıkan görüntü. Ağ ve TV gerekmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const { BlackBars, parse, combine, plan, cropFilter, fitSize } = require('../src/BlackBars');
const TranscodeEngine = require('../src/TranscodeEngine');
const ConfigManager = require('../src/ConfigManager');
const { DirectSource } = require('../src/services/sources/DirectSource');
const { MediaSiteSource } = require('../src/services/sources/MediaSiteSource');
const { SeekService } = require('../src/services/SeekService');
const { planLocal } = require('../src/MediaInfo');

const quiet = { info() {}, warn() {}, error() {}, success() {} };
const line = (x1, x2, y1, y2) => `[Parsed_cropdetect_1 @ 0] x1:${x1} x2:${x2} y1:${y1} y2:${y2} w:0 h:0\n`;
const out = (W, H, sar, ...boxes) => `  Stream #0:1: Video: mjpeg, yuvj420p, 300x450 [SAR 1:1 DAR 2:3]\n${boxes.map(b => line(...b)).join('')}  Stream #0:0(und): Video: wrapped_avframe, yuv420p, ${W}x${H} [SAR ${sar} DAR 16:9], q=2-31\n`;
const area = (W, H, x1, y1, x2, y2, sar = 1) => combine(Array(4).fill({ W, H, sar, box: [x1, y1, x2, y2] }));

test('ölçüm: kareler birleştirilir, kapkara kare sayılmaz, boyut çıkış satırından okunur', () => {
    const r = parse(out(1280, 720, '1:1', [160, 1119, 90, 629], [170, 1100, 90, 660], [1279, 0, 719, 0], [600, 640, 300, 320]));
    assert.deepStrictEqual(r, { W: 1280, H: 720, sar: 1, box: [160, 90, 1120, 661] });
    assert.strictEqual(parse(out(720, 576, '16:15', [719, 0, 575, 0])).box, null);
    assert.strictEqual(parse('hata'), null);
    // Bir sahnede şeride taşan bir şey varsa orası kesilmez; çoğu karanlıksa karar verilmez
    const s = (box) => ({ W: 1280, H: 720, sar: 1, box });
    assert.deepStrictEqual(combine([s([160, 90, 1120, 630]), s([160, 90, 1120, 700]), s([160, 90, 1120, 630]), s(null)]).box, [0.125, 0.125, 0.75, 610 / 720]);
    assert.strictEqual(combine([s([160, 90, 1120, 630]), s(null), null, s([160, 90, 1120, 630])]), null);
});

test('karar: otomatikte yalnız büyüyecek görüntü kırpılır; ekranı doldur 16:9 keser', () => {
    assert.deepStrictEqual(plan(area(1280, 720, 160, 90, 1120, 630), 'auto').box, [0.125, 0.125, 0.75, 0.75]); // dört yan siyah
    assert.strictEqual(plan(area(1280, 720, 0, 88, 1280, 632), 'auto'), null);   // sinema: zaten ekran genişliğinde
    assert.strictEqual(plan(area(1280, 720, 160, 0, 1120, 720), 'auto'), null);  // 4:3: zaten ekran boyunda
    assert.strictEqual(plan(area(1280, 720, 0, 0, 1280, 720), 'fill'), null);
    assert.strictEqual(plan(area(1280, 720, 8, 4, 1272, 716), 'auto'), null);    // birkaç piksellik kenar
    assert.deepStrictEqual(plan(area(640, 480, 0, 104, 640, 376), 'auto').box, [0, 0.21667, 1, 0.56667]); // 4:3 kare içinde sinema
    assert.ok(plan(area(720, 576, 0, 72, 720, 504, 16 / 15), 'auto'));           // DVD: kare olmayan piksel
    assert.strictEqual(plan(null, 'fill'), null);
    const f = plan(area(1280, 720, 0, 88, 1280, 632), 'fill');
    assert.ok(Math.abs(f.w / f.h - 16 / 9) < 0.01, `${f.w}x${f.h}`);
    assert.deepStrictEqual(fitSize({ w: 960, h: 540, sar: 1 }, 1080, false), { w: 960, h: 540 });
    assert.deepStrictEqual(fitSize({ w: 960, h: 540, sar: 1 }, 1080, true), { w: 1920, h: 1080 });
    assert.deepStrictEqual(fitSize({ w: 3840, h: 1600, sar: 1 }, 1080, false), { w: 1920, h: 800 });
    assert.strictEqual(cropFilter({ box: [0.1, 0.2, 0.8, 0.6] }), 'crop=iw*0.8:ih*0.6:iw*0.1:ih*0.2');
});

test('ölçüm: sonuç saklanır; süre bilinmiyorsa / yetişmezse film kırpılmadan gider', async () => {
    let n = 0;
    let killed = 0;
    const kill = () => { killed++; };
    const spawn = (cmd, args) => {
        n++;
        const p = new EventEmitter(); p.stderr = new EventEmitter();
        if (!args.includes('https://yavas/v')) setImmediate(() => { p.stderr.emit('data', out(1280, 720, '1:1', [160, 1119, 90, 629])); p.emit('close'); });
        return p;
    };
    const b = new BlackBars({ spawn, kill, logger: quiet });
    assert.ok(plan(await b.analyze('https://cdn/1', { duration: 600, key: 'film' }), 'auto'));
    const first = n;
    assert.ok(await b.analyze('https://cdn/2', { duration: 600, key: 'film' }));   // adres değişti, film aynı
    assert.strictEqual(n, first);
    assert.strictEqual(await b.analyze('https://cdn/3', { duration: 0 }), null);
    // Otomatik: kısa klibe hiç bakılmaz, tam enli tek sahne yeter, açılmayan adres bir kez denenir
    n = 0;
    assert.strictEqual(await b.analyze('https://cdn/4', { duration: 300, mode: 'auto' }), null);
    assert.strictEqual(n, 0);
    const one = (text) => new BlackBars({ logger: quiet, spawn: (c, a, o) => { const p = spawn(c, ['x'], o); p.stderr.emit = (ev) => EventEmitter.prototype.emit.call(p.stderr, ev, text); return p; } });
    assert.strictEqual(plan(await one(out(1280, 720, '1:1', [0, 1279, 88, 631])).analyze('https://cdn/5', { duration: 6000, mode: 'auto' }), 'auto'), null);
    assert.strictEqual(n, 1);
    n = 0;
    assert.strictEqual(await one('403 Forbidden').analyze('https://cdn/6', { duration: 6000 }), null);
    assert.strictEqual(n, 1);
    assert.strictEqual(await b.analyze('C:/yok/film.mkv', { duration: 600 }), null);
    assert.strictEqual(await b.analyze('https://yavas/v', { duration: 600, timeoutMs: 20 }), null);
    assert.strictEqual(killed, 1);                                                   // yetişmeyen ölçümün FFmpeg'i kapatılır
    const after = n;
    assert.strictEqual(await b.analyze('https://yavas/v', { duration: 600 }), null); // hemen yeniden beklenmez
    assert.strictEqual(n, after);
});

const BOX = area(1280, 720, 160, 90, 1120, 630), CINEMA = area(1280, 720, 0, 88, 1280, 632);
function srcEnv(a, over = {}) {
    const log = { vod: [], asked: [] };
    return { log, env: {
        logger: quiet, port: 3999, config: { get: () => undefined, localMode: () => 'direct' }, proxyManager: { store() {} },
        vod: { stop() {}, tryStart: async (data, o) => { log.vod.push(data); return { url: 'u', session: { id: 'S', startSec: o.startTime } }; } },
        qualityParams: () => ({}), localFileUrl: () => 'dosya', fmtClock: String, isPrivateHost: () => false,
        explainError: () => ({ code: 'X' }), explainedError: (e) => e,
        HlsTools: { resolve: async () => ({ isLive: false, duration: 6000, variantUrl: 'https://s/v.m3u8', audios: [], variantCount: 1, segmentCount: 9 }) },
        MediaInfo: { planLocal, remoteCopyOk: () => true, probe: async () => ({ duration: 6000, audio: [{ codec: 'aac', channels: 2 }], subtitles: [], video: { codec: 'h264', profile: 'High', level: 40, width: 1280, height: 720, fps: 24, pixFmt: 'yuv420p' } }) },
        mediaExtractor: { resolve: async () => ({ video: 'https://cdn/v', title: 'Film', duration: 6000, vcodec: 'avc1.64001f', height: 720 }) },
        blackBars: { analyze: async (input) => { log.asked.push(input); return a; } }, ...over
    } };
}
const job = (o) => ({ videoUrl: 'https://youtu.be/x', title: '', duration: 0, startTime: 0, audioUrl: '', targetHeight: 720, localSubtitlePath: null, imageSubIndex: undefined, cropMode: 'auto', cropped: false, localIp: '10.0.0.2', ...o });

test('gönderme: şeritli film kopyalanmaz, kırpılarak kodlanır; diğerleri eskisi gibi gider', async (t) => {
    const film = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crop-')), 'film.mkv');
    fs.writeFileSync(film, 'x');
    t.after(() => fs.rmSync(path.dirname(film), { recursive: true, force: true }));
    const go = async (Src, a, o) => { const { env, log } = srcEnv(a); const j = job(o); await new Src(env).resolve(j); return { j, log, data: log.vod[0] }; };

    let r = await go(MediaSiteSource, BOX, {});
    assert.deepStrictEqual([r.j.cropped, !!r.data.videoCopy, r.data.crop.w], [true, false, 960]);
    r = await go(MediaSiteSource, CINEMA, {});
    assert.deepStrictEqual([r.j.cropped, r.data.videoCopy, r.data.crop], [false, true, null]);
    r = await go(MediaSiteSource, CINEMA, { cropMode: 'fill' });
    assert.strictEqual(r.j.cropped, true);
    r = await go(MediaSiteSource, BOX, { cropMode: 'off' });
    assert.deepStrictEqual([r.j.cropped, r.log.asked.length], [false, 0]);

    r = await go(DirectSource, BOX, { videoUrl: film });
    assert.deepStrictEqual([r.j.localPlan.mode, r.data.crop.h, r.data.videoCopy], ['transcode', 540, false]);
    r = await go(DirectSource, CINEMA, { videoUrl: film });
    assert.deepStrictEqual([r.j.localPlan.mode, r.log.vod.length], ['direct', 0]);
    r = await go(DirectSource, BOX, { videoUrl: film, imageSubIndex: 0 });         // resim altyazı şeritte olabilir
    assert.deepStrictEqual([r.j.cropped, r.data.crop], [false, null]);

    // Film sitesi: otomatikte dokunulmaz (fazla istek), yalnız "Ekranı doldur" seçilince ölçülür
    r = await go(DirectSource, BOX, { videoUrl: 'https://s/film.m3u8', useFfmpeg: true });
    assert.deepStrictEqual([r.log.asked.length, r.data.crop], [0, null]);
    r = await go(DirectSource, CINEMA, { videoUrl: 'https://s/film.m3u8', cropMode: 'fill' });
    assert.deepStrictEqual([r.log.asked, r.j.cropped, r.data.videoCopy], [['https://s/v.m3u8'], true, false]);
});

test('oynarken görüntü seçimi: film aynı yerden yeniden gönderilir, ses / altyazı seçimi korunur', async () => {
    const casts = [];
    const svc = new SeekService({
        playback: { current: { seekable: true, vodId: 'S', duration: 600 }, lastCast: { videoUrl: 'v', audioIndex: 2, subtitleUrl: 'a.srt' }, position: () => 0, view: () => ({}) },
        vod: { get current() { throw new Error('hızlı yol kullanılmamalı'); } }, tv: {}, cast: { cast: async (b) => casts.push(b) }, logger: quiet
    });
    await svc.seek({ seconds: 50, crop: 'fill' });
    assert.deepStrictEqual(casts, [{ videoUrl: 'v', audioIndex: 2, subtitleUrl: 'a.srt', crop: 'fill', startTime: 50 }]);
    await assert.rejects(svc.seek({ seconds: 50, crop: 'x' }), (e) => e.code === 'BAD_INPUT');
    assert.throws(() => ConfigManager.update({ blackBars: 'x' }), /siyah şerit/);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('gerçek FFmpeg: şeritler bulunur, çıkan görüntüde şerit kalmaz (ekran kartı yolunda da)', { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 120000 }, async (t) => {
    const saved = TranscodeEngine._gpuDecode;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cropff-'));
    t.after(() => { TranscodeEngine._gpuDecode = saved; fs.rmSync(dir, { recursive: true, force: true }); });
    const src = path.join(dir, 'film.mp4');
    const mk = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=960x408:r=12:d=60,pad=1280:720:(ow-iw)/2:(oh-ih)/2', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-pix_fmt', 'yuv420p', src]);
    assert.strictEqual(mk.status, 0, String(mk.stderr));
    const a = await new BlackBars({ logger: quiet }).analyze(src, { duration: 60, timeoutMs: 30000 });
    const run = (mode, extra = {}) => {
        const crop = plan(a, mode);
        const args = new TranscodeEngine()._buildArgs({ video: src, isFile: true, vod: true, encoder: 'cpu', height: 720, crop, ...extra });
        const vf = args[args.indexOf('-vf') + 1];
        const hw = args.includes('-hwaccel') ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'] : [];
        const r = spawnSync('ffmpeg', ['-hide_banner', ...hw, '-ss', '10', '-t', '1', '-i', src, '-vf', `${vf},cropdetect=limit=0.094:round=2:reset=1:skip=0`, '-f', 'null', '-'], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr.slice(-600));
        const o = parse(r.stderr);
        return { size: [o.W, o.H], bars: [o.box[0], o.box[1], o.W - o.box[2], o.H - o.box[3]], vf };
    };
    const noBars = (r) => assert.ok(r.bars.every(n => n <= 4), JSON.stringify(r));
    const auto = run('auto'), fill = run('fill');
    assert.deepStrictEqual(auto.size, [1280, 544]); // kırpılan küçük görüntü 720p ekranı dolduracak kadar büyür
    noBars(auto);
    assert.ok(Math.abs(fill.size[0] / fill.size[1] - 16 / 9) < 0.02, String(fill.size)); noBars(fill);
    if (!(await TranscodeEngine._testGpuDecode())) return;
    TranscodeEngine._gpuDecode = true;
    const g = run('auto', { height: 270, srcVideo: { codec: 'h264', pixFmt: 'yuv420p', height: 720 } });
    assert.match(g.vf, /^scale_cuda=/);
    assert.deepStrictEqual(g.size, [480, 204]); noBars(g);
});
