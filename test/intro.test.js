// Intro / jenerik bulma: iki bölümün ses izlerinde ortak parçayı arama (saf fonksiyonlar).
const test = require('node:test');
const assert = require('node:assert/strict');
const { findCommon, popcount, fingerprint } = require('../src/IntroDetect');

// Basit, tekrarlanabilir rastgele sayı üreteci (test her seferinde aynı sonucu versin)
function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s; };
}
function seq(n, r) { const h = new Uint32Array(n); for (let i = 0; i < n; i++) h[i] = r(); return { h, valid: new Uint8Array(n).fill(1) }; }
/** Aynı sesin farklı kodlanmış hali: her izde birkaç bit farklı (üst bitler: LCG'nin alt bitleri kısa periyotla tekrar eder) */
function noisy(x, r, bits = 4) { let y = x; for (let k = 0; k < bits; k++) y ^= 1 << (r() >>> 27); return y >>> 0; }

test('popcount', () => {
    assert.equal(popcount(0), 0);
    assert.equal(popcount(0xFFFFFFFF), 32);
    assert.equal(popcount(0b1011), 3);
});

test('ortak intro farklı yerlerde olsa da bulunuyor (kodlama farkı ve sessiz anlar olsa bile)', () => {
    const r = rng(42);
    const a = seq(3000, r), b = seq(3500, r);
    // a[400..1600] ile b[1500..2700] aynı ses (≈ 55 sn), b'de bitler biraz farklı
    for (let k = 0; k < 1200; k++) b.h[1500 + k] = noisy(a.h[400 + k], r, 2 + (r() >>> 30)); // 2–5 bit, hiçbiri birebir aynı değil
    // Konuşma arası sessizlik: karşılaştırmaya katılmaz ama eşleşmeyi bölmemeli
    for (let k = 500; k < 530; k++) { a.valid[400 + k] = 0; b.valid[1500 + k] = 0; }
    const m = findCommon(a, b);
    assert.ok(m, 'ortak parça bulunmalı');
    assert.ok(Math.abs(m.aStart - 400) <= 15, `aStart ${m.aStart}`);
    assert.ok(Math.abs(m.aEnd - 1600) <= 15, `aEnd ${m.aEnd}`);
    assert.equal(m.bStart - m.aStart, 1100);
});

test('ortak parçası olmayan iki bölümde uzun eşleşme yok', () => {
    const r = rng(7);
    const m = findCommon(seq(4000, r), seq(4000, r));
    assert.ok(!m || m.aEnd - m.aStart < 100, JSON.stringify(m)); // < ~5 sn: jenerik sayılmaz
});

test('ses izi: aynı ses aynı izi, sessizlik geçersiz kareleri verir', () => {
    const n = 5512 * 4;
    const tone = new Int16Array(n);
    let s = 1;
    for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; tone[i] = ((s >> 8) % 16000) - 8000; }
    const f1 = fingerprint(tone), f2 = fingerprint(tone.slice());
    assert.ok(f1.h.length > 50);
    assert.deepEqual(f1.h, f2.h);
    assert.ok(f1.valid.every(v => v === 1));
    assert.ok(fingerprint(new Int16Array(n)).valid.every(v => v === 0));
});

test('iki bölümdeki uzun sessizlik intro sanılmıyor', () => {
    const r = rng(9);
    const a = seq(3000, r), b = seq(3000, r);
    a.valid.fill(0, 500, 1100); b.valid.fill(0, 800, 1400); // ~28 sn sessizlik, farklı yerlerde
    // Ortak gerçek ses yok; sessizlik tarafsız sayılsa da tek başına eşleşme olmamalı
    const m = findCommon(a, b);
    assert.ok(!m || m.aEnd - m.aStart < 100, JSON.stringify(m));
});
