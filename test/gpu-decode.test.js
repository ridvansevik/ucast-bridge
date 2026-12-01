/**
 * 4K / HEVC dosyada görüntünün NVIDIA ekran kartıyla çözülüp küçültülmesi (NVDEC + scale_cuda).
 * Kurallar her makinede sınanır; gerçek ekran kartı denemesi sadece kart varsa yapılır.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const TranscodeEngine = require('../src/TranscodeEngine');
const { VodSession } = require('../src/VodHls');

const hevc4k = { codec: 'hevc', pixFmt: 'yuv420p10le', height: 2160 };
const file = (srcVideo, o = {}) => ({ video: 'C:/film.mkv', isFile: true, vod: true, encoder: 'libx264', height: 1080, srcVideo, ...o });

test('ekran kartıyla çözme: hangi dosyada kullanılır', (t) => {
    const saved = TranscodeEngine._gpuDecode;
    t.after(() => { TranscodeEngine._gpuDecode = saved; });
    const g = (d) => TranscodeEngine.gpuDecodeFor(d, 1080);

    TranscodeEngine._gpuDecode = true;
    assert.deepStrictEqual(g(file(hevc4k)), { fmt: 'p010le' });                                  // 4K HDR HEVC: 10 bit kalır
    assert.deepStrictEqual(g(file({ codec: 'hevc', pixFmt: 'yuv420p', height: 1080 })), { fmt: 'nv12' }); // HEVC ağır: 1080'de de
    assert.deepStrictEqual(g(file({ codec: 'h264', pixFmt: 'yuv420p', height: 2160 })), { fmt: 'nv12' }); // 4K H.264: küçültme
    assert.strictEqual(g(file({ codec: 'h264', pixFmt: 'yuv420p', height: 1080 })), null);       // işlemci rahat çözer
    assert.strictEqual(g(file({ codec: 'hevc', pixFmt: 'yuv422p10le', height: 2160 })), null);   // 4:2:2: kart açmaz
    assert.strictEqual(g(file({ codec: 'av1', pixFmt: 'yuv420p', height: 2160 })), null);        // her kart açmaz
    assert.strictEqual(g(file(hevc4k, { videoCopy: true })), null);                             // görüntü kopyalanıyor
    assert.strictEqual(g(file(hevc4k, { imageSubIndex: 2 })), null);                            // resim altyazı bindirme
    assert.strictEqual(g(file(hevc4k, { vod: false })), null);                                  // sadece film modu (geri dönüş var)
    assert.strictEqual(g(file(hevc4k, { isFile: false })), null);
    assert.strictEqual(g(file(null)), null);
    TranscodeEngine._gpuDecode = false;
    assert.strictEqual(g(file(hevc4k)), null);                                                  // kart yok / bozuldu
    TranscodeEngine._gpuDecode = null;
    assert.strictEqual(g(file(hevc4k)), null);                                                  // henüz denenmedi
});

test('ekran kartıyla çözme: FFmpeg girdisi ve filtre zinciri', (t) => {
    const saved = TranscodeEngine._gpuDecode;
    t.after(() => { TranscodeEngine._gpuDecode = saved; });
    TranscodeEngine._gpuDecode = true;
    const e = new TranscodeEngine();
    const a = e._buildArgs(file(hevc4k, { hdr: { transfer: 'pq', peak: 1000 } }));
    const i = a.indexOf('-i');
    assert.deepStrictEqual(a.slice(i - 4, i), ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
    const vf = a[a.indexOf('-vf') + 1];
    // Ekran kartında küçültülür, 10 bit indirilir; sonra geçmeli düzeltme ve HDR çevirme işlemcide
    assert.match(vf, /^scale_cuda=-2:min\(1080\\,ih\):format=p010le:interp_algo=bicubic,hwdownload,format=p010le,bwdif=/);
    assert.match(vf, /lut3d=/);
    assert.ok(!/(^|,)scale=-2/.test(vf), vf);

    TranscodeEngine._gpuDecode = false;
    const cpu = e._buildArgs(file(hevc4k));
    assert.ok(!cpu.includes('-hwaccel'));
    assert.match(cpu[cpu.indexOf('-vf') + 1], /^bwdif=.*scale=-2:min\(1080\\,ih\)/);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('gerçek ekran kartı: HEVC film parçaları çıkar; kartın açamadığı dosyada işlemciye geçilir', { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 180000 }, async (t) => {
    const saved = TranscodeEngine._gpuDecode;
    t.after(() => { TranscodeEngine._gpuDecode = saved; });
    if (!(await TranscodeEngine._testGpuDecode())) return t.skip('NVIDIA ekran kartıyla çözme yok');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpudec-'));
    const mk = (name, codecArgs) => {
        const f = path.join(dir, name);
        execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=8', ...codecArgs, f]);
        return f;
    };
    const hevc = mk('hevc.mkv', ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le']);
    const prores = mk('prores.mov', ['-c:v', 'prores_ks', '-profile:v', '0']);
    const run = async (video, srcVideo) => {
        const out = fs.mkdtempSync(path.join(dir, 'out-'));
        const s = new VodSession({ engine: new TranscodeEngine(), baseDir: out, duration: 8, data: { video, isFile: true, encoder: 'libx264', height: 240, sourceFps: 25, srcVideo } });
        try {
            const parts = [];
            for (let i = 0; i < s.count; i++) parts.push(await s.segment(i));
            const h = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', parts[0]]).toString().trim();
            return { ok: parts.every(Boolean), height: parseInt(h, 10), crashes: s.stats.crashes };  // MPEG-TS: yükseklik iki kez yazılır
        } finally { s.stop(); }
    };
    try {
        TranscodeEngine._gpuDecode = true;
        assert.deepStrictEqual(await run(hevc, { codec: 'hevc', pixFmt: 'yuv420p10le', height: 360 }), { ok: true, height: 240, crashes: 0 });
        assert.strictEqual(TranscodeEngine._gpuDecode, true);
        // Biçim yanlış bildirildi (ProRes'i kart çözmez): ilk kodlayıcı çöker, işlemciyle yeniden başlar
        const r = await run(prores, { codec: 'hevc', pixFmt: 'yuv420p', height: 1080 });
        assert.deepStrictEqual([r.ok, r.height, r.crashes], [true, 240, 1]);
        assert.strictEqual(TranscodeEngine._gpuDecode, false);
    } finally {
        await new Promise(r => setTimeout(r, 1700));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
