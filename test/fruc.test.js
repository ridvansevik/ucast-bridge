// Maçlarda ara kare ekleme: 25/30 karelik progresif canlı yayın ekran kartıyla (fruc_vulkan) 50/60 kareye çıkarılır
const test = require('node:test');
const assert = require('node:assert/strict');
const TranscodeEngine = require('../src/TranscodeEngine');

const base = { video: 'https://iptv/k/1.ts', isLive: true, encoder: 'libx264', height: 720, smoothLive: true, interlaced: false, sourceFps: 25 };
const vf = (a) => a[a.indexOf('-vf') + 1];

function withFruc(state, bin, fn) {
    const prev = [TranscodeEngine._fruc, TranscodeEngine._frucBin];
    TranscodeEngine._fruc = state; TranscodeEngine._frucBin = bin;
    try { return fn(); } finally { [TranscodeEngine._fruc, TranscodeEngine._frucBin] = prev; }
}

test('frucFps: kaynağın iki katı; NTSC hızları kesirli; aralık dışında yok', () => {
    assert.equal(TranscodeEngine.frucFps(25), '50');
    assert.equal(TranscodeEngine.frucFps(30), '60');
    assert.equal(TranscodeEngine.frucFps(29.97), '60000/1001');
    assert.equal(TranscodeEngine.frucFps(23.976), '48000/1001');
    assert.equal(TranscodeEngine.frucFps(24), '48');
    for (const f of [0, 15, 50, 59.94, undefined, 'x']) assert.equal(TranscodeEngine.frucFps(f), null, String(f));
});

test('25 karelik progresif maç: ara kare filtresi eklenir, NVIDIA Vulkan aygıtı seçilir, yeni FFmpeg çalıştırılır', () => {
    withFruc(true, 'C:/v/ffmpeg.exe', () => {
        const e = new TranscodeEngine();
        const a = e._buildArgs({ ...base, fruc: true });
        assert.match(vf(a), /scale=-2:720:flags=lanczos,cas=0\.2:planes=1,format=nv12,hwupload,fruc_vulkan=fps=50:perf=medium,hwdownload,format=nv12/);
        const i = a.indexOf('-init_hw_device');
        assert.ok(i >= 0 && i < a.indexOf('-i'));
        assert.equal(a[i + 1], 'vulkan=fruc:NVIDIA');
        assert.equal(a[a.indexOf('-filter_hw_device') + 1], 'fruc');
        assert.equal(TranscodeEngine.binFor(a), 'C:/v/ffmpeg.exe');
    });
});

test('ara kare eklenmeyen durumlar: geçmeli/bilinmeyen, 50 kare, akıcı değil, ayar kapalı, fruc yok, takip ve dosya', () => {
    withFruc(true, 'C:/v/ffmpeg.exe', () => {
        const e = new TranscodeEngine();
        const no = (d, why) => {
            const a = e._buildArgs({ ...base, fruc: true, ...d });
            assert.ok(!a.join(' ').includes('fruc'), why);
            assert.equal(TranscodeEngine.binFor(a), 'ffmpeg', why);
        };
        no({ interlaced: true }, 'geçmeli zaten alan alan 50 kare');
        no({ interlaced: undefined }, 'geçmeli olup olmadığı bilinmiyor');
        no({ sourceFps: 50 }, '50 kare zaten akıcı');
        no({ sourceFps: 0 }, 'kare hızı bilinmiyor');
        no({ smoothLive: false }, 'TV 50 kareyi açmıyor');
        no({ fruc: false }, 'ayar kapalı');
        no({ isLive: false, isFile: true, video: 'C:/f.mkv' }, 'dosya');
        no({ fixedFrame: { w: 1280, h: 720, fps: 30 } }, 'canlı yayın takibi (sabit kare)');
        no({ videoCopy: true }, 'görüntü kopyalanıyor');
    });
    withFruc(false, null, () => {
        const a = new TranscodeEngine()._buildArgs({ ...base, fruc: true });
        assert.ok(!a.join(' ').includes('fruc'), 'fruc hazır değil');
    });
});

test('probeFruc: önce vendor/ffmpeg, çalışmazsa sistemdeki FFmpeg; ikisi de yoksa kapalı', async () => {
    const prev = [TranscodeEngine._fruc, TranscodeEngine._frucBin];
    try {
        const tried = [];
        assert.equal(await TranscodeEngine.probeFruc({ exists: () => true, test: async (b) => { tried.push(b); return b === 'ffmpeg'; } }), true);
        assert.deepEqual(tried, [TranscodeEngine.FRUC_BIN, 'ffmpeg']);
        assert.equal(TranscodeEngine._frucBin, 'ffmpeg');
        assert.equal(await TranscodeEngine.probeFruc({ exists: () => false, test: async () => false }), false);
        assert.equal(TranscodeEngine._fruc, false);
        // Yayında çalışmazsa bir daha denenmez
        TranscodeEngine._fruc = true;
        TranscodeEngine.noteFrucFailure();
        assert.equal(TranscodeEngine._fruc, false);
    } finally { [TranscodeEngine._fruc, TranscodeEngine._frucBin] = prev; }
});

test('liveFruc ayarı: varsayılan açık, doğru/yanlış olarak kaydedilir', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'ConfigManager.js'), 'utf8');
    assert.match(src, /liveFruc: true/);
    assert.match(src, /'normalizeAudio', 'liveFruc'/);
});
