// "İstenen dakikadan başlat": FFmpeg komutu doğru kuruluyor mu?
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const TranscodeEngine = require('../src/TranscodeEngine');

const engine = new TranscodeEngine();
const base = { video: 'C:/film.mkv', encoder: 'libx264', normalizeAudio: false };
const vf = (args) => args[args.indexOf('-vf') + 1];

test('başlangıç saniyesi girişten ÖNCE veriliyor (hızlı atlama)', () => {
    const args = engine._buildArgs({ ...base, startTime: 2700 });
    assert.ok(args.indexOf('-ss') !== -1 && args.indexOf('-ss') < args.indexOf('-i'));
    assert.equal(args[args.indexOf('-ss') + 1], '2700');
    assert.equal(engine._buildArgs(base).includes('-ss'), false);
});

test('ayrı ses akışı (YouTube) da aynı saniyeden başlıyor', () => {
    const args = engine._buildArgs({ ...base, video: 'https://x/v.mp4', audio: 'https://x/a.m4a', startTime: 600 });
    assert.equal(args.filter(a => a === '-ss').length, 2);
});

test('altyazı, videonun başlatıldığı saniyeye göre kaydırılıyor (gecikme ayarıyla birlikte)', () => {
    const sub = path.join(os.tmpdir(), `sungate-test-${process.pid}.srt`);
    fs.writeFileSync(sub, '1\n00:00:30,000 --> 00:00:34,000\nMerhaba\n');
    try {
        assert.match(vf(engine._buildArgs({ ...base, subtitle: sub, startTime: 28 })), /setpts=PTS\+28\/TB,subtitles='[^']+',setpts=PTS-28\/TB/);
        // 3 sn gecikme: 28 − 3 = 25
        assert.match(vf(engine._buildArgs({ ...base, subtitle: sub, startTime: 28, subDelay: 3 })), /setpts=PTS\+25\/TB,subtitles=.*setpts=PTS-25\/TB/);
        // Baştan başlarken sadece gecikme (eski davranış)
        assert.match(vf(engine._buildArgs({ ...base, subtitle: sub, subDelay: 2 })), /setpts=PTS-2\/TB,subtitles=.*setpts=PTS\+2\/TB/);
        assert.doesNotMatch(vf(engine._buildArgs({ ...base, subtitle: sub })), /setpts/);
    } finally { fs.unlinkSync(sub); }
});
