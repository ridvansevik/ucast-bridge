// Zamanlı yayın: doğru saatte, doğru günde, bir kez çalışmalı.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const Scheduler = require('../src/Scheduler');

function makeScheduler() {
    const file = path.join(os.tmpdir(), `sungate-schedules-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    const runs = [];
    const s = new Scheduler(async (item) => { runs.push(item.title); }, { file });
    return { s, runs, cleanup: () => { try { fs.unlinkSync(file); } catch (e) { } } };
}

test('geçersiz program reddediliyor', () => {
    assert.throws(() => Scheduler.validate({ time: '25:00', url: 'http://x' }), /Saat/);
    assert.throws(() => Scheduler.validate({ time: '21:45', url: 'ftp://x' }), /http/);
    assert.deepEqual(Scheduler.validate({ time: '21:45', url: 'http://x', days: [5, 1, 9, 1] }).days, [1, 5]);
});

test('saati gelince bir kez çalışıyor, aynı dakikada tekrar çalışmıyor', async () => {
    const { s, runs, cleanup } = makeScheduler();
    s.upsert({ time: '21:45', url: 'http://x/a.m3u8', title: 'Maç' });
    await s.tick(new Date(2026, 10, 5, 21, 44, 50));
    assert.deepEqual(runs, []);
    await s.tick(new Date(2026, 10, 5, 21, 45, 5));
    await s.tick(new Date(2026, 10, 5, 21, 45, 25));
    assert.deepEqual(runs, ['Maç']);
    cleanup();
});

test('gün seçimi: hafta içi programı cumartesi çalışmıyor', async () => {
    const { s, runs, cleanup } = makeScheduler();
    s.upsert({ time: '08:00', url: 'http://x/haber.m3u8', title: 'Haber', days: [1, 2, 3, 4, 5] });
    await s.tick(new Date(2026, 10, 7, 8, 0, 10)); // 7 Kasım 2026 = Cumartesi
    assert.deepEqual(runs, []);
    await s.tick(new Date(2026, 10, 9, 8, 0, 10)); // Pazartesi
    assert.deepEqual(runs, ['Haber']);
    assert.match(Scheduler.describe(s.items[0]), /hafta içi 08:00/);
    cleanup();
});

test('"bir kez" programı çalıştıktan sonra kapanıyor ve kalıcı kaydediliyor', async () => {
    const { s, runs, cleanup } = makeScheduler();
    s.upsert({ time: '10:00', url: 'http://x/f.mp4', title: 'Film', once: true });
    await s.tick(new Date(2026, 10, 5, 10, 0, 0));
    await s.tick(new Date(2026, 10, 6, 10, 0, 0));
    assert.deepEqual(runs, ['Film']);
    const reloaded = new Scheduler(async () => { }, { file: s.file });
    assert.equal(reloaded.items[0].enabled, false);
    cleanup();
});

test('sonraki çalışma zamanı doğru hesaplanıyor', () => {
    const { s, cleanup } = makeScheduler();
    const item = s.upsert({ time: '21:45', url: 'http://x', title: 'T', days: [0] }); // sadece Pazar
    const next = new Date(s.nextRun(item, new Date(2026, 10, 5, 12, 0))); // Perşembe
    assert.equal(next.getDay(), 0);
    assert.equal(next.getHours(), 21);
    cleanup();
});
