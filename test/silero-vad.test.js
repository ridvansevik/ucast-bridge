// Silero VAD v6'nın saf JavaScript ile çalıştırılması ve altyazı hizalamasına bağlanması
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SileroVad = require('../src/SileroVad');
const SubSync = require('../src/SubSync');

/** Python'daki referansla birebir aynı sinyal: Park–Miller gürültüsü + iki "sesli" bölüm (8 kHz, 6 sn) */
function referenceSignal() {
    const SR = 8000, N = SR * 6, sig = new Float32Array(N);
    let seed = 12345;
    for (let i = 0; i < N; i++) {
        seed = (seed * 16807) % 2147483647;
        const noise = (seed / 2147483647 - 0.5) * 0.1, t = i / SR;
        let v = 0;
        if ((t >= 1 && t < 3) || (t >= 4 && t < 5.2)) {
            const am = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
            for (let h = 1; h < 8; h++) v += Math.sin(2 * Math.PI * 140 * h * t) / h;
            v *= 0.25 * am;
        }
        sig[i] = noise + v;
    }
    return sig;
}

test('SileroVad: resmi ONNX çalıştırıcısıyla aynı olasılıkları verir', () => {
    // test/fixtures/silero-ref.json: aynı sinyal onnxruntime ile 256 örneklik parçalarda çalıştırıldı
    const ref = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'silero-ref.json'), 'utf8'));
    const p = new SileroVad.SileroVad().probabilities(referenceSignal());
    assert.equal(p.length, ref.length);
    let maxd = 0;
    for (let i = 0; i < ref.length; i++) maxd = Math.max(maxd, Math.abs(p[i] - ref[i]));
    assert.ok(maxd < 1e-4, `en büyük fark ${maxd}`);
    // Sesli bölümler konuşma, sessiz başlangıç konuşma değil
    assert.ok(p[5] < 0.2 && p[60] > 0.8 && p[140] > 0.8, `${p[5]} ${p[60]} ${p[140]}`);
});

test('SileroVad: Int16 girdi kabul edilir; her çağrı durumu sıfırlar', () => {
    const vad = new SileroVad.SileroVad();
    const sig = referenceSignal();
    const i16 = Int16Array.from(sig, v => Math.round(v * 32768));
    const a = vad.probabilities(i16), b = vad.probabilities(i16);
    assert.deepEqual(Array.from(a), Array.from(b));
    assert.ok(Math.abs(a[60] - vad.probabilities(sig)[60]) < 1e-3);
});

test('SileroVad: ayrı iş parçacığında aynı sonuç; bozuk/eksik modelde hata', async () => {
    const i16 = Int16Array.from(referenceSignal(), v => Math.round(v * 32768));
    const sync = new SileroVad.SileroVad().probabilities(i16);
    const asyncP = await SileroVad.probabilitiesAsync(i16);
    assert.deepEqual(Array.from(asyncP), Array.from(sync));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgvad-'));
    const bad = path.join(dir, 'bad.onnx');
    fs.writeFileSync(bad, Buffer.from([0x08, 0x07, 0x12, 0x02, 0x41, 0x42]));
    assert.equal(SileroVad.available(path.join(dir, 'yok.onnx')), false);
    assert.equal(SileroVad.available(bad), false);
    await assert.rejects(SileroVad.probabilitiesAsync(i16, { file: bad }), /model/i);
    assert.equal(SileroVad.available(), true);
});

test('speechFromProbs: 32 ms olasılıklar 50 ms dilimlere eşlenir, kısa aralar doldurulur', () => {
    // 100 dilim = 5 sn = 156 parça; 1–2 sn ve 3–4 sn konuşma, arada 2,0–2,15 sn'lik kısa boşluk
    const probs = new Float32Array(156);
    const at = (sec) => Math.floor(sec * 8000 / 256);
    for (let k = at(1); k < at(2); k++) probs[k] = 0.9;
    for (let k = at(2.15); k < at(4); k++) probs[k] = 0.9;
    const s = SubSync.speechFromProbs(probs, 100, 0.4);
    assert.equal(s[10], 0);
    assert.equal(s[30], 1);
    assert.equal(s[41], 1, 'kısa boşluk doldurulur');
    assert.equal(s[70], 1);
    assert.equal(s[90], 0);
});

test('speechFromProbs: konuşma kısıksa eşik altyazı oranına göre iner, ama hiç yoksa uydurulmaz', () => {
    const probs = new Float32Array(160).fill(0.02);
    for (let k = 40; k < 100; k++) probs[k] = 0.3;          // kısık konuşma: 0,5 eşiğine hiç ulaşmıyor
    const s = SubSync.speechFromProbs(probs, 100, 0.4);
    assert.equal(s[(70 * 256 + 128) / 400 | 0], 1);
    assert.equal(s[5], 0);
    const none = SubSync.speechFromProbs(new Float32Array(160).fill(0.01), 100, 0.4);
    assert.equal(none.reduce((a, b) => a + b, 0), 0, 'model konuşma görmüyorsa dizi boş kalır');
});

test('detectSpeech: Silero hata verirse o bölüm enerji yöntemine düşer', async () => {
    const pcm = new Int16Array(8000 * 3);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i / 3) * (Math.floor(i / 1600) % 2 ? 8000 : 50));
    const windows = [{ start: 0, pcm }, { start: 100, pcm }];
    let calls = 0;
    const ok = await SubSync.detectSpeech(windows, 0.4, { probabilities: async (x) => { calls++; return new Float32Array(Math.floor(x.length / 256)).fill(0.9); } });
    assert.equal(ok.method, 'silero');
    assert.equal(calls, 2);
    assert.equal(ok.speech[1].start, 100);
    assert.equal(ok.speech[0].speech.length, 60);
    assert.equal(ok.speech[0].speech[30], 1);
    const fb = await SubSync.detectSpeech(windows, 0.4, { probabilities: async () => { throw new Error('model yok'); } });
    assert.equal(fb.method, 'energy');
    assert.equal(fb.speech.length, 2);
    assert.equal(fb.speech[0].speech.length, 60);
    const off = await SubSync.detectSpeech(windows, 0.4, { silero: false, probabilities: () => assert.fail('çağrılmamalı') });
    assert.equal(off.method, 'energy');
});

test('align: bir dakikadan kısa seste karar verilmez', () => {
    const cues = Array.from({ length: 20 }, (_, i) => ({ start: i * 2500, end: i * 2500 + 1500 }));
    const speech = new Uint8Array(Math.round(50 / SubSync.FRAME)).fill(1);
    assert.equal(SubSync.align([{ start: 0, speech }], cues, { duration: 50 }), null);
});
