// Kayıt ve yt-dlp yardımcıları (ağ ve TV gerektirmez).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const Recorder = require('../src/Recorder');
const MediaExtractor = require('../src/MediaExtractor');
const Scheduler = require('../src/Scheduler');

test('kayıt dosya adı: tarih + güvenli başlık', () => {
    const name = Recorder.fileNameFor('TRT Spor: Maç <Canlı>/Özet?', new Date(2026, 10, 5, 21, 45));
    assert.equal(name, '2026-11-05_21-45_TRT Spor Maç Canlı Özet.ts');
    assert.equal(Recorder.fileNameFor('', new Date(2026, 0, 1, 0, 0)), '2026-01-01_00-00_kayit.ts');
});

test('kayıt: sadece ağ yayınları kabul ediliyor, aynı anda tek kayıt', async () => {
    const r = new Recorder({ dir: path.join(os.tmpdir(), 'sungate-rec-test-' + process.pid) });
    await assert.rejects(r.start({ url: 'C:\\film.mkv' }), /ağ yayınları/);
    assert.equal(r.status().active, false);
    assert.equal(r.stop(), false, 'süren kayıt yokken durdurma false döner');
    assert.equal(r.remove('../server.js'), false, 'klasör dışına çıkılamaz');
});

test('yt-dlp sürüm yaşı sürüm numarasından hesaplanıyor', () => {
    assert.equal(MediaExtractor.ageDays('2026.08.19', new Date(2026, 10, 5)), 78);
    assert.equal(MediaExtractor.ageDays('2026.11.05', new Date(2026, 10, 5, 12)), 0);
    assert.equal(MediaExtractor.ageDays('bilinmiyor'), null);
});

test('zamanlı kayıt programı doğrulanıyor', () => {
    const s = Scheduler.validate({ time: '20:00', url: 'https://x/a.m3u8', action: 'record', durationMin: 120, powerOn: true });
    assert.equal(s.action, 'record');
    assert.equal(s.durationMin, 120);
    assert.equal(s.powerOn, false, 'kayıtta TV açılmaz');
    assert.match(Scheduler.describe({ ...s, title: 'Maç' }), /⏺ 120 dk kayıt/);
    assert.throws(() => Scheduler.validate({ time: '20:00', url: 'https://x', action: 'record', durationMin: 9999 }), /600/);
    assert.equal(Scheduler.validate({ time: '20:00', url: 'https://x' }).action, 'play');
});
