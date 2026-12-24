// Maç algılama: YAMNet (saf JS) + küçük sınıflandırıcı; canlı yayında ara kare maça göre açılıp kapanır
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const Yamnet = require('../src/Yamnet');
const MatchDetect = require('../src/MatchDetect');
const TranscodeEngine = require('../src/TranscodeEngine');

const hasModel = Yamnet.available();

test('YAMNet: log-mel özellikleri TensorFlow ile aynı kurala uyar (sessizlik, 1 kHz ton)', () => {
    const x = new Float64Array(16000);
    const silent = Yamnet.logMel(x);
    assert.equal(silent.frames, 1 + Math.floor((16000 - 400) / 160));
    for (const v of silent.data) assert.ok(Math.abs(v - Math.log(0.001)) < 1e-9);
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 16000);
    const tone = Yamnet.logMel(x);
    // En güçlü bant 1 kHz civarında olmalı (125–7500 Hz arası 64 mel bandında 1 kHz: 19–20. bant)
    let best = 0;
    for (let m = 0; m < 64; m++) if (tone.data[10 * 64 + m] > tone.data[10 * 64 + best]) best = m;
    assert.ok(best >= 18 && best <= 21, `bant ${best}`);
});

test('YAMNet: konuşma benzeri olmayan sinyallerde de 521 olasılık verir; parça sayısı adımla değişir', { skip: !hasModel && 'model yok' }, () => {
    const y = new Yamnet.Yamnet(Yamnet.loadWeights());
    const pcm = new Int16Array(16000 * 3);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000));
    const a = y.scores(pcm, { hopFrames: 48 });
    const b = y.scores(pcm, { hopFrames: 96 });
    assert.equal(a.length, 6);               // 3 sn: son parça sessizlikle tamamlanır (modelin kendi dolgusu)
    assert.equal(b.length, 4);
    assert.equal(a[0].length, 521);
    for (const v of a[0]) assert.ok(v >= 0 && v <= 1);
    // 0,96 sn adımlı ilk parça 0,48 sn adımlının ilkiyle aynı
    for (let k = 0; k < 521; k++) assert.ok(Math.abs(a[0][k] - b[0][k]) < 1e-6);
});

test('YAMNet: bozuk model dosyası anlaşılır hata verir', () => {
    const f = path.join(os.tmpdir(), `yamnet-bad-${process.pid}.bin`);
    fs.writeFileSync(f, 'not a model');
    try { assert.throws(() => Yamnet.loadWeights(f), /tanınmadı/); } finally { fs.unlinkSync(f); }
    assert.equal(Yamnet.available(f + '.yok'), false);
});

test('YAMNet: Worker ile hesap ana iş parçacığındakiyle aynı', { skip: !hasModel && 'model yok' }, async () => {
    const pcm = new Int16Array(16000 * 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 7919) % 4000 - 2000;
    const direct = new Yamnet.Yamnet(Yamnet.loadWeights()).scores(pcm, { hopFrames: 96 });
    const viaWorker = await Yamnet.scoresAsync(pcm, { hopFrames: 96 });
    assert.equal(viaWorker.length, direct.length);
    for (let k = 0; k < 521; k++) assert.ok(Math.abs(viaWorker[0][k] - direct[0][k]) < 1e-6);
});

test('matchProbability: lojistik model, sınıf alt kümesiyle de çalışır', () => {
    const m = { b: 0, mu: [0, 0], sd: [1, 1], w: [2, -2], classes: [3, 7] };
    const hi = new Float32Array(521); hi[3] = 0.9; hi[7] = 0.001;
    const lo = new Float32Array(521); lo[3] = 0.001; lo[7] = 0.9;
    assert.ok(MatchDetect.matchProbability([hi, hi], m) > 0.99);
    assert.ok(MatchDetect.matchProbability([lo], m) < 0.01);
    assert.equal(MatchDetect.matchProbability([], m), null);
    assert.equal(MatchDetect.matchProbability([hi], null), null);
});

test('kanal adı: spor kanalları tanınır, benzer kelimeler karışmaz', () => {
    for (const t of ['beIN SPORTS 1 HD', 'TRT Spor', 'S Sport', 'Eurosport 2', 'Tivibu Spor 1', 'NBA TV', 'EXXEN Spor']) assert.ok(MatchDetect.nameLooksSport(t), t);
    for (const t of ['TRT 1', 'Show TV', 'Haber Global', 'Sportive Dergi', 'SunGate Video', '', undefined]) assert.ok(!MatchDetect.nameLooksSport(t), String(t));
});

test('channelKey: kanal adı varsa ad, yoksa adres (sorgu parametresiz)', () => {
    assert.equal(MatchDetect.channelKey({ title: 'beIN SPORTS 1', video: 'http://x/1.ts' }), 't|bein sports 1');
    assert.equal(MatchDetect.channelKey({ title: 'SunGate Video', video: 'http://iptv.example:8080/live/u/p/77.ts?token=abc' }), 'u|iptv.example:8080/live/u/p/77.ts');
    assert.equal(MatchDetect.channelKey({ video: 'bozuk' }), null);
});

test('ChannelMemory + initialVerdict: hafıza addan önce gelir; iki ölçümden önce karar yok', () => {
    const mem = new MatchDetect.ChannelMemory({ file: null, now: () => 1 });
    const spor = { title: 'TRT Spor', video: 'http://x/1.ts' };
    assert.deepEqual(MatchDetect.initialVerdict(spor, mem), { match: true, why: 'kanal adı' });
    assert.deepEqual(MatchDetect.initialVerdict({ title: 'TRT 1' }, mem), { match: false, why: 'bilinmiyor' });
    const key = MatchDetect.channelKey(spor);
    mem.note(key, 0.1);
    assert.equal(mem.verdict(key), null);
    mem.note(key, 0.1);
    assert.equal(mem.verdict(key), false);
    assert.deepEqual(MatchDetect.initialVerdict(spor, mem), { match: false, why: 'kanal hafızası' });
});

test('ChannelMemory: diske yazar ve yeniden okur', async () => {
    const f = path.join(os.tmpdir(), `mac-kanallari-${process.pid}.json`);
    try {
        const a = new MatchDetect.ChannelMemory({ file: f });
        a.note('t|kanal', 0.9); a.note('t|kanal', 0.95);
        await new Promise(r => setTimeout(r, 2200));
        const b = new MatchDetect.ChannelMemory({ file: f });
        assert.equal(b.verdict('t|kanal'), true);
    } finally { try { fs.unlinkSync(f); } catch (e) { } }
});

test('MatchDecider: son 5 ölçümün 4\'ü eşiği geçince değişir; tek tük yüksek an açtırmaz; değişiklikler arası bekleme var', () => {
    let t = 0;
    const d = new MatchDetect.MatchDecider({ initial: false, now: () => t, minSwitchMs: 1000 });
    for (let i = 0; i < 3; i++) assert.equal(d.push(0.95), null);
    assert.equal(d.push(0.95), true);           // ilk değişiklik beklemez (5 örnek zaten ~2,5 dk)
    const d2 = new MatchDetect.MatchDecider({ initial: false, now: () => t, minSwitchMs: 1000 });
    // Stadyum konseri / alkışlı şov: üç yüksek, sonra düşük → açılmaz
    for (const p of [0.93, 0.91, 0.99, 0.0, 0.15, 0.02, 0.95, 0.9, 0.1]) assert.equal(d2.push(p), null, String(p));
    assert.equal(d2.push(0.85), null);          // son 5: 0,02 0,95 0,9 0,1 0,85 → 3 yüksek
    assert.equal(d2.push(0.99), true);          // 0,95 0,9 0,1 0,85 0,99 → 4 yüksek → maç
    for (let i = 0; i < 4; i++) assert.equal(d2.push(0.05), null);  // düşük ama bekleme süresi dolmadı
    t = 1500;
    assert.equal(d2.push(0.5), false);          // 0,05 ×4 + 0,5 → 4 düşük → maç değil
    assert.equal(d2.push(NaN), null);
    assert.equal(d2.push(undefined), null);
    assert.equal(d.match, true);
});

/** Sahte FFmpeg: stdin'e yazılanı toplar, stdin kapanınca verilen PCM'i verip kapanır */
function fakeSpawn(pcmBytes, log) {
    return (bin, args) => {
        const p = new EventEmitter();
        p.stdin = new PassThrough(); p.stdout = new PassThrough();
        let got = 0;
        p.stdin.on('data', (d) => { got += d.length; });
        p.stdin.on('finish', () => { log.push({ args, got }); p.stdout.end(Buffer.alloc(pcmBytes)); setImmediate(() => p.emit('close', 0)); });
        p.kill = () => { p.stdin.destroy(); setImmediate(() => p.emit('close', null)); };
        return p;
    };
}

test('StreamSampler: yayının kopyasından örnek alır, sesi sınıflandırır, düzenli tekrarlar; durunca durur', async () => {
    const log = [], results = [], timers = [];
    const setTimer = (fn, ms) => { const t = { fn, ms, on: true }; timers.push(t); return t; };
    const clearTimer = (t) => { if (t) t.on = false; };
    const run = async (ms) => { const t = timers.find(x => x.on && x.ms === ms); assert.ok(t, `${ms} ms sayacı yok`); t.on = false; t.fn(); await new Promise(r => setImmediate(r)); };
    const s = new MatchDetect.StreamSampler({
        everyMs: 30000, sampleMs: 10000, firstDelayMs: 15000, setTimer, clearTimer,
        spawnFn: fakeSpawn(16000 * 2 * 5, log), classify: async (pcm) => pcm.length / 16000 / 10, onResult: (p) => results.push(p)
    });
    s.feed(Buffer.alloc(188));                 // örnek alınmıyor: yok sayılır
    await run(15000);                          // ilk örnek başlar
    s.feed(Buffer.alloc(188 * 10));
    await run(10000);                          // 10 sn doldu: çözücünün girdisi kapanır
    await new Promise(r => setTimeout(r, 20));
    assert.equal(log.length, 1);
    assert.equal(log[0].got, 1880);
    assert.ok(log[0].args.includes('-vn') && log[0].args.includes('16000') && log[0].args.includes('pipe:0'));
    assert.deepEqual(results, [0.5]);
    assert.ok(timers.some(t => t.on && t.ms === 30000), 'sonraki örnek planlandı');
    s.stop();
    assert.ok(!timers.some(t => t.on && t.ms === 30000));
});

test('StreamSampler: 3 sn\'den kısa ses (ses yok / sessiz) sınıflandırılmaz', async () => {
    const results = [], timers = [];
    const setTimer = (fn, ms) => { const t = { fn, ms, on: true }; timers.push(t); return t; };
    let classified = 0;
    const s = new MatchDetect.StreamSampler({
        setTimer, clearTimer: (t) => { if (t) t.on = false; }, spawnFn: fakeSpawn(16000 * 2, []),
        classify: async () => { classified++; return 1; }, onResult: (p) => results.push(p)
    });
    timers.find(t => t.ms === 15000).fn();
    timers.find(t => t.ms === 10000).fn();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(classified, 0);
    assert.deepEqual(results, []);
    s.stop();
});

test('ara kare otomatik: maç değilken kareler tekrarlanır (TV\'ye giden hız sabit), maçta ara kare eklenir', () => {
    const prev = [TranscodeEngine._fruc, TranscodeEngine._frucBin];
    TranscodeEngine._fruc = true; TranscodeEngine._frucBin = 'C:/v/ffmpeg.exe';
    try {
        const e = new TranscodeEngine();
        const base = { video: 'https://iptv/k/1.ts', isLive: true, encoder: 'libx264', height: 720, smoothLive: true, interlaced: false, sourceFps: 25, frucAuto: true };
        const vf = (a) => a[a.indexOf('-vf') + 1];
        const off = e._buildArgs({ ...base, fruc: false });
        assert.match(vf(off), /scale=-2:720:flags=lanczos,cas=0\.2:planes=1,fps=50/);
        assert.ok(!vf(off).includes('fruc_vulkan'));
        assert.equal(TranscodeEngine.binFor(off), 'ffmpeg');
        const on = e._buildArgs({ ...base, fruc: true });
        assert.match(vf(on), /fruc_vulkan=fps=50/);
        assert.ok(!/,fps=50/.test(vf(on)));
        // Otomatik değilse (kullanıcı ayarı kapalı) eskisi gibi: tekrar yok
        const plain = e._buildArgs({ ...base, frucAuto: undefined, fruc: false });
        assert.ok(!/fps=50/.test(vf(plain)));
        // Geçmeli yayın: ara kare de tekrar da yok
        assert.ok(!/fps=50|fruc/.test(vf(e._buildArgs({ ...base, interlaced: true, fruc: false }))));
        assert.equal(TranscodeEngine.frucCapable({ ...base }, TranscodeEngine.frucOpts(base, 720)), '50');
        assert.equal(TranscodeEngine.frucCapable({ ...base, fixedFrame: { w: 1280, h: 720 } }, TranscodeEngine.frucOpts({ ...base, fixedFrame: { w: 1280, h: 720 } }, 720)), null);
    } finally { [TranscodeEngine._fruc, TranscodeEngine._frucBin] = prev; }
});
