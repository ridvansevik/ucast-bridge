/** Netleştirme (TranscodeEngine.enhanceParts): filtre zinciri ve gerçek FFmpeg'le çıkan boy */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const TranscodeEngine = require('../src/TranscodeEngine');

const vfOf = (o) => { const a = new TranscodeEngine()._buildArgs({ video: 'C:/f.mkv', encoder: 'libx264', normalizeAudio: false, height: 720, ...o }); return a[a.indexOf('-vf') + 1]; };
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;

/** Filtre zincirini gerçek FFmpeg'de çalıştırır, çıkan karenin boyunu ve verisini döndürür */
function render(vf, size, pre = '', src = 'testsrc2') {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'info', '-f', 'lavfi', '-i', `${src}=s=${size}:r=25:d=0.1,format=yuv420p${pre}`,
        '-vf', vf, '-frames:v', '1', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, maxBuffer: 1e8 });
    const err = r.stderr.toString();
    assert.equal(r.status, 0, err.slice(-600));
    const out = err.slice(err.indexOf('Output #0'));
    return { size: (out.match(/, (\d+x\d+)[ ,]/) || [])[1], buf: r.stdout };
}

test('kapalıyken eski zincir, kopyalamada filtre yok', () => {
    const off = vfOf({ enhance: false, isLive: true });
    assert.doesNotMatch(off, /cas=|lanczos/);
    assert.match(off, /scale=-2:720$/);
    assert.doesNotMatch(new TranscodeEngine()._buildArgs({ video: 'C:/f.mkv', videoCopy: true, enhance: true }).join(' '), /cas=/);
});

test('açıkken: önce geçmeli düzeltme, sonra küçük kaynağa keskinleştirme, Lanczos, hafif keskinleştirme; altyazı en sonda', () => {
    const srt = path.join(os.tmpdir(), `net-${process.pid}.srt`);
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\nMerhaba\n');
    const vf = vfOf({ enhance: true, isLive: true, subtitle: srt });
    fs.unlinkSync(srt);
    assert.match(vf, /^bwdif=[^,]+,cas=0\.4:planes=1:enable=lt\(h\\,684\)\*lt\(w\\,1216\),scale=-2:720:flags=lanczos,cas=0\.2:planes=1,subtitles=/);
});

test('gerçek FFmpeg: küçük dosya 720p\'ye büyür, geniş film ekranı aşmaz, büyük dosya küçülür', { skip: !hasFfmpeg }, () => {
    const f = (size, o = {}, pre) => render(vfOf({ enhance: true, isFile: true, ...o }), size, pre).size;
    assert.equal(f('640x360'), '1280x720');
    assert.equal(f('1920x1080'), '1280x720');
    assert.equal(f('1280x534'), '1280x534');
    assert.equal(f('640x268'), '1280x536');
    assert.equal(f('320x240'), '960x720');
    assert.equal(f('1280x720', { height: 1080 }), '1280x720');
    assert.equal(f('640x360', { height: 480 }), '854x480');
    assert.equal(f('720x576', {}, ',setsar=64/45'), '900x720');
    assert.equal(f('640x360', { crop: { box: [0, 0.1, 1, 0.8], w: 640, h: 288, sar: 1 } }), '1280x576');
    assert.equal(render(vfOf({ enhance: true, isLive: true, fixedFrame: { w: 1280, h: 720, fps: 25 } }), '360x640').size, '1280x720');
});

test('gerçek FFmpeg: ön keskinleştirmeye kaynağın boyuna bakarak FFmpeg karar verir', { skip: !hasFfmpeg }, () => {
    const vf = vfOf({ enhance: true, isFile: true, height: 1080 });
    const noPre = vf.replace(/cas=0\.4[^,]*\\,[^,]*\\,[^,]*,/, '');
    assert.notEqual(noPre, vf);
    assert.ok(render(vf, '1280x720').buf.equals(render(noPre, '1280x720').buf), '720p dosyaya ön keskinleştirme yapılmaz');
    assert.ok(!render(vf, '640x360').buf.equals(render(noPre, '640x360').buf), 'küçük kaynağa yapılır');
});

test('ayar: varsayılan açık, doğru/yanlış olarak kaydedilir', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'ConfigManager.js'), 'utf8');
    assert.match(src, /pictureEnhance: true/);
    assert.equal((src.match(/'pictureEnhance'/g) || []).length, 2);
});
