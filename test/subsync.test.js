// Otomatik altyazı senkronu: konuşma/altyazı örtüşmesinden kayma ve kare hızı farkı bulunur
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SubSync = require('../src/SubSync');

/** Tekrarlanabilir rastgele sayı */
function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }

/** Gerçeğe benzer altyazı: 1–4 sn satırlar, 0,3–6 sn aralar */
function fakeCues(totalSec, seed = 7) {
    const r = rng(seed), cues = [];
    let t = 20000;
    while (t < totalSec * 1000 - 10000) {
        const len = 1000 + r() * 3000;
        cues.push({ start: t, end: t + len });
        t += len + 300 + r() * 5700;
    }
    return cues;
}

/** Filmdeki konuşma = altyazının doğru zamanı (rate·t + offset), biraz gürültüyle */
function speechWindows(cues, { rate = 1, offset = 0, total, windows, noise = 0.08, seed = 3 }) {
    const r = rng(seed);
    const true_ = SubSync.cueFrames(cues.map(c => ({ start: c.start * rate + offset * 1000, end: c.end * rate + offset * 1000 })), Math.ceil(total / SubSync.FRAME));
    return windows.map(w => {
        const a = Math.round(w.start / SubSync.FRAME), n = Math.round(w.dur / SubSync.FRAME);
        const speech = new Uint8Array(n);
        for (let i = 0; i < n; i++) speech[i] = r() < noise ? 1 - (true_[a + i] || 0) : (true_[a + i] || 0);
        return { start: w.start, speech };
    });
}

test('FFT çapraz ilinti: bilinen kaymayı bulur', () => {
    const a = new Float64Array(64), b = new Float64Array(64);
    b[10] = 1; a[17] = 1; // a, b'nin 7 dilim sonrası
    const c = SubSync.crossCorrelate(a, b, 20);
    assert.equal(c.indexOf(Math.max(...c)) - 20, 7);
});

test('düz kayma: altyazı 3,2 sn erken', () => {
    const total = 6000, cues = fakeCues(total);
    const windows = SubSync.pickWindows(total);
    const r = SubSync.align(speechWindows(cues, { offset: 3.2, total, windows }), cues, { duration: total });
    assert.equal(r.rate, 1);
    assert.ok(Math.abs(r.offset - 3.2) <= 0.06, `kayma ${r.offset}`);
    assert.ok(r.confidence >= SubSync.MIN_CONFIDENCE, `güven ${r.confidence}`);
});

test('kare hızı farkı (23,976 → 25) ve eksi kayma', () => {
    const total = 6600, cues = fakeCues(total, 11);
    const windows = SubSync.pickWindows(total);
    const rate = 23.976 / 25;
    const r = SubSync.align(speechWindows(cues, { rate, offset: -1.5, total, windows }), cues, { duration: total });
    assert.ok(Math.abs(r.rate - rate) < 1e-9, `oran ${r.rate}`);
    assert.ok(Math.abs(r.offset + 1.5) <= 0.06, `kayma ${r.offset}`);
});

test('ilgisiz ses: güven düşük', () => {
    const total = 3000, cues = fakeCues(total, 5);
    const windows = SubSync.pickWindows(total);
    const r = SubSync.align(speechWindows(fakeCues(total, 99), { total, windows }), cues, { duration: total });
    assert.ok(r.confidence < SubSync.MIN_CONFIDENCE, `güven ${r.confidence}`);
});

test('voiceActivity: kesik kesik enerji (konuşma) seçilir, düz yüksek ses (müzik/uğultu) seçilmez', () => {
    const e = new Float32Array(300).fill(10);
    for (let i = 50; i < 100; i++) e[i] = 60;                      // düz, yüksek: müzik
    for (let i = 200; i < 250; i++) e[i] = i % 4 < 2 ? 55 : 25;    // hece hızında inip çıkan: konuşma
    const v = SubSync.voiceActivity(e, 0.2);
    assert.equal(v[225], 1);
    assert.equal(v[75], 0);
    assert.equal(v[10], 0);
});

test('rescaleFile: SRT ve ASS zamanları oranla çarpılır', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgsync-'));
    const srt = path.join(dir, 'a.srt');
    fs.writeFileSync(srt, '1\n00:01:40,000 --> 00:01:42,000\nMerhaba\n');
    SubSync.rescaleFile(srt, 0.5);
    assert.match(fs.readFileSync(srt, 'utf8'), /00:00:50,000 --> 00:00:51,000/);
    const ass = path.join(dir, 'a.ass');
    fs.writeFileSync(ass, '[Script Info]\n[Events]\nDialogue: 0,0:01:40.00,0:01:42.00,Default,,0,0,0,,Merhaba\n');
    SubSync.rescaleFile(ass, 0.5);
    assert.match(fs.readFileSync(ass, 'utf8'), /Dialogue: 0,0:00:50\.00,0:00:51\.00,Default/);
    assert.equal(SubSync.readCues(ass)[0].start, 50000);
    fs.rmSync(dir, { recursive: true, force: true });
});
