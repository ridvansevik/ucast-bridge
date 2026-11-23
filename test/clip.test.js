// Kayıttan kesit: FFmpeg komutları ve giriş denetimi
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const Recorder = require('../src/Recorder');

test('aynen kesit yeniden kodlamıyor; dikey kesit 720x1280 ve geçmeli kareleri düzeltiyor', () => {
    const copy = Recorder.clipArgs('in.ts', 'out.mp4', { start: 30, end: 90, format: 'copy' });
    assert.deepEqual(copy.slice(copy.indexOf('-ss'), copy.indexOf('-ss') + 2), ['-ss', '30']);
    assert.equal(copy[copy.indexOf('-t') + 1], '60');
    assert.equal(copy[copy.indexOf('-c') + 1], 'copy');

    const vert = Recorder.clipArgs('in.ts', 'out.mp4', { start: 0, end: 15, format: 'vertical' });
    assert.match(vert[vert.indexOf('-vf') + 1], /^bwdif=deint=interlaced,crop=.*scale=720:1280/);
    assert.equal(vert[vert.indexOf('-c:v') + 1], 'libx264');

    const blur = Recorder.clipArgs('in.ts', 'out.mp4', { start: 0, end: 15, format: 'blur' });
    assert.match(blur[blur.indexOf('-filter_complex') + 1], /boxblur.*overlay/);
    assert.equal(blur[blur.indexOf('-map') + 1], '[v]');
});

test('geçersiz kesit istekleri reddediliyor', async () => {
    const r = new Recorder({ dir: os.tmpdir() });
    await assert.rejects(r.clip('yok.ts', { start: 50, end: 40 }), /Bitiş/);
    await assert.rejects(r.clip('yok.ts', { start: 0, end: 20 * 60, format: 'vertical' }), /15 dakika/);
    await assert.rejects(r.clip('yok.ts', { start: 0, end: 10, format: 'gif' }), /biçim/);
    await assert.rejects(r.clip('yok.ts', { start: 0, end: 10 }), { code: 'NOT_FOUND' });
});
