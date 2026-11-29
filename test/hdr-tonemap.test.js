/**
 * HDR → SDR renk çevirme: renk hesabı, tablo (.cube), HDR tanıma, oynatma planı ve FFmpeg argümanları.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('../src/HdrTonemap');
const MediaInfo = require('../src/MediaInfo');
const TranscodeEngine = require('../src/TranscodeEngine');

const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const PQ_100 = 0.5081;   // PQ'da 100 nit
const PQ_1000 = 0.7518;  // PQ'da 1000 nit

test('PQ eğrisi: 0 → 0 nit, 1 → 10000 nit, 0.508 → 100 nit', () => {
    near(H.pqToNits(0), 0, 1e-6);
    near(H.pqToNits(1), 10000, 0.5);
    near(H.pqToNits(PQ_100), 100, 0.5);
    near(H.pqToNits(PQ_1000), 1000, 3);
});

test('renk çevirme: siyah siyah kalır, gri gri kalır, parlaklık sırası korunur, tepe 1\'i aşmaz', () => {
    assert.deepEqual(H.mapColor([0, 0, 0], 'pq'), [0, 0, 0]);
    let prev = -1;
    for (const e of [0.2, 0.35, PQ_100, 0.6, 0.7]) {
        const [r, g, b] = H.mapColor([e, e, e], 'pq', 1000);
        near(r, g, 1e-6); near(g, b, 1e-6);          // nötr renk tonu kaymaz
        assert.ok(r > prev && r <= 1, `${e}: ${r}`);  // koyudan açığa sırayla
        prev = r;
    }
    // Tepe parlaklığın üstü tam beyaza kırpılır
    for (const e of [0.9, 1]) near(H.mapColor([e, e, e], 'pq', 1000)[0], 1, 1e-9);
    // 100 nitlik beyaz TV'de açık gri-beyaz, 1000 nitlik tepe tam beyaz
    const w100 = H.mapColor([PQ_100, PQ_100, PQ_100], 'pq', 1000)[0];
    assert.ok(w100 > 0.6 && w100 < 0.95, String(w100));
    near(H.mapColor([PQ_1000, PQ_1000, PQ_1000], 'pq', 1000)[0], 1, 0.01);
    // Daha parlak ustalaştırılmış içerikte aynı değer daha koyu düşer (parlaklar için yer açılır)
    assert.ok(H.mapColor([PQ_100, PQ_100, PQ_100], 'pq', 4000)[0] < w100);
    // HLG: beyaz (%75 sinyal) açık, siyah siyah
    const hlgWhite = H.mapColor([0.75, 0.75, 0.75], 'hlg')[0];
    assert.ok(hlgWhite > 0.5 && hlgWhite <= 1, String(hlgWhite));
    assert.deepEqual(H.mapColor([0, 0, 0], 'hlg'), [0, 0, 0]);
});

test('BT.2020 yeşili BT.709\'a sığdırılır (kırmızı/mavi kanal eksiye düşmez)', () => {
    const [r, g, b] = H.mapColor([0.3, PQ_100, 0.3], 'pq');
    assert.ok(g > r && g > b);
    assert.ok(r >= 0 && b >= 0);
});

test('.cube tablosu: başlık, 33³ satır, bir kez yazılır', () => {
    const txt = H.cube('pq', 1000);
    const lines = txt.trim().split('\n');
    assert.ok(lines.includes('LUT_3D_SIZE 33'));
    assert.equal(lines.filter(l => /^[\d.]+ [\d.]+ [\d.]+$/.test(l)).length, 33 ** 3);
    assert.equal(lines[lines.length - 1], H.mapColor([1, 1, 1], 'pq', 1000).map(v => v.toFixed(6)).join(' '));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-hdr-test-'));
    try {
        const f = H.cubeFile(dir, 'hlg', 1000);
        assert.equal(path.basename(f), 'hdr2-hlg-1000.cube');
        fs.writeFileSync(f, 'eski');
        assert.equal(H.cubeFile(dir, 'hlg', 1000), f);
        assert.equal(fs.readFileSync(f, 'utf8'), 'eski');   // varsa yeniden yazılmaz
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HDR tanıma ve tepe parlaklık', () => {
    assert.equal(H.detect({ colorTransfer: 'smpte2084' }), 'pq');
    assert.equal(H.detect({ colorTransfer: 'arib-std-b67' }), 'hlg');
    assert.equal(H.detect({ colorTransfer: 'bt709' }), null);
    assert.equal(H.detect({ colorTransfer: 'smpte2084', dvProfile: 5 }), null);   // Dolby Vision 5: kendine özgü renk
    assert.equal(H.detect({ colorTransfer: 'smpte2084', dvProfile: 8 }), 'pq');   // HDR10 tabanlı
    assert.equal(H.detect(null), null);
    assert.equal(H.peakOf({}), 1000);
    assert.equal(H.peakOf({ maxCll: 1468, masterPeak: 4000 }), 1500);
    assert.equal(H.peakOf({ masterPeak: 10000 }), 4000);
    assert.equal(H.peakOf({ maxCll: 120 }), 400);
});

test('ffprobe çıktısından renk bilgisi okunur', () => {
    const info = MediaInfo.summarize({ streams: [{
        codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le', avg_frame_rate: '24000/1001',
        color_transfer: 'smpte2084', color_primaries: 'bt2020',
        side_data_list: [{ side_data_type: 'Mastering display metadata', max_luminance: '10000000/10000' }, { side_data_type: 'Content light level metadata', max_content: 1100 }, { dv_profile: 8 }]
    }] });
    const v = info.video;
    assert.equal(v.colorTransfer, 'smpte2084');
    assert.equal(v.colorPrimaries, 'bt2020');
    assert.equal(v.maxCll, 1100);
    assert.equal(v.masterPeak, 1000);
    assert.equal(v.dvProfile, 8);
    assert.deepEqual(MediaInfo.hdrOf(v), { transfer: 'pq', peak: 1100 });
    const sdr = MediaInfo.summarize({ streams: [{ codec_type: 'video', codec_name: 'h264', avg_frame_rate: '25/1' }] }).video;
    assert.equal(sdr.dvProfile, null);
    assert.equal(MediaInfo.hdrOf(sdr), null);
});

test('oynatma planı: TV\'nin açabileceği HDR görüntü bile kopyalanmaz, renkler çevrilir', () => {
    const file = (video) => ({ duration: 60, video, audio: [{ codec: 'aac', default: true }], subtitles: [] });
    const h264 = { codec: 'h264', width: 1920, height: 1080, fps: 24, pixFmt: 'yuv420p', profile: 'High', level: 40 };
    assert.equal(MediaInfo.planLocal(file(h264), { ext: '.mp4' }).mode, 'direct');
    const p = MediaInfo.planLocal(file({ ...h264, colorTransfer: 'arib-std-b67' }), { ext: '.mp4' });
    assert.equal(p.mode, 'transcode');
    assert.match(p.reason, /HDR/);
    // Cihaz testinde H.265 10 bit açılsa da HDR kopyalanmaz
    const hevc = { codec: 'hevc', width: 1920, height: 1080, fps: 24, pixFmt: 'yuv420p10le', profile: 'Main 10', level: 120, colorTransfer: 'smpte2084' };
    assert.equal(MediaInfo.planLocal(file(hevc), { ext: '.mkv', forceFfmpeg: true, caps: { hevc: true, hevc10: true } }).mode, 'transcode');
});

test('FFmpeg: HDR filtresi ölçeklemeden sonra, altyazıdan önce; kopyalamada ve SDR\'de yok', () => {
    const e = new TranscodeEngine();
    const sub = path.join(os.tmpdir(), `sungate-hdr-sub-${process.pid}.srt`);
    fs.writeFileSync(sub, '1\n00:00:01,000 --> 00:00:02,000\nmerhaba\n');
    try {
        const args = e._buildArgs({ video: 'C:/film.mkv', isFile: true, vod: true, encoder: 'libx264', height: 1080, sourceFps: 24, hdr: { transfer: 'pq', peak: 1000 }, subtitle: sub });
        const vf = args[args.indexOf('-vf') + 1];
        const iScale = vf.indexOf('scale=-2:'), iLut = vf.indexOf('lut3d='), iTag = vf.indexOf('setparams=color_primaries=bt709'), iSub = vf.indexOf('subtitles=');
        assert.ok(iScale >= 0 && iLut > iScale && iTag > iLut && iSub > iTag, vf);
        assert.match(vf, /hdr2-pq-1000\.cube/);
        assert.match(vf, /in_color_matrix=bt2020/);
        assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
    } finally { fs.rmSync(sub, { force: true }); }
    const copy = e._buildArgs({ video: 'C:/film.mkv', isFile: true, encoder: 'libx264', height: 1080, videoCopy: true, hdr: { transfer: 'pq', peak: 1000 } });
    assert.ok(!copy.join(' ').includes('lut3d'));
    const sdr = e._buildArgs({ video: 'C:/film.mkv', isFile: true, encoder: 'libx264', height: 1080 });
    assert.ok(!sdr.join(' ').includes('lut3d'));
    assert.equal(TranscodeEngine.hdrFilter({ transfer: 'bt709' }), null);
});
