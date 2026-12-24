/**
 * Görüntünün NVIDIA ekran kartıyla çözülmesi: 4K dosyada kartta ön küçültme (scale_cuda), diğerlerinde sadece çözme.
 * Kurallar her makinede sınanır; gerçek ekran kartı denemesi sadece kart varsa yapılır.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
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
    assert.deepStrictEqual(g(file(hevc4k)), { fmt: 'p010le', pre: true });                       // 4K HDR HEVC: 10 bit kalır
    assert.deepStrictEqual(g(file({ codec: 'hevc', pixFmt: 'yuv420p', height: 1080 })), { fmt: 'nv12', pre: false }); // küçültme yok: sadece çözme
    assert.deepStrictEqual(g(file({ codec: 'hevc', pixFmt: 'yuv420p', height: 1440 })), { fmt: 'nv12', pre: false }); // ön küçültmeye yer yok
    assert.strictEqual(g(file(hevc4k, { noGpuDecode: true })), null);                            // bu filmde kart çalışmadı
    // Kırpılacak karede ön küçültme hedefi kaynağı aşıyorsa büyütülmez
    const crop = (h) => ({ box: [0, (1 - h) / 2, 1, h], w: 3840, h: Math.round(2160 * h), sar: 1 });
    assert.deepStrictEqual(g(file(hevc4k, { crop: crop(0.8) })), { fmt: 'p010le', pre: true });
    assert.deepStrictEqual(TranscodeEngine.gpuDecodeFor(file(hevc4k, { crop: { box: [1 / 6, 1 / 6, 2 / 3, 2 / 3], w: 2560, h: 1440, sar: 1 } }), 1080), { fmt: 'p010le', pre: false });
    assert.deepStrictEqual(g(file({ codec: 'h264', pixFmt: 'yuv420p', height: 2160 })), { fmt: 'nv12', pre: true }); // 4K H.264: küçültme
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

test('sadece çözme: NVIDIA ile kodlanan her görüntüde; işlemciyle kodlanıyorsa yalnız ağır dosyada', (t) => {
    const saved = [TranscodeEngine._gpuDecode, TranscodeEngine._encoderSupport];
    t.after(() => { [TranscodeEngine._gpuDecode, TranscodeEngine._encoderSupport] = saved; });
    TranscodeEngine._gpuDecode = true;
    TranscodeEngine._encoderSupport = { nvenc: true, qsv: false };
    const live = { video: 'https://iptv/k/1.ts', isLive: true, encoder: 'nvenc', height: 720 };
    const e = new TranscodeEngine();
    const hw = (d) => { const a = e._buildArgs(d), i = a.indexOf('-hwaccel'); return i < 0 ? '' : a.slice(i, a.indexOf('-i')).join(' '); };
    assert.strictEqual(hw(live), '-hwaccel cuda');                                   // kare işlemciye iner
    assert.strictEqual(hw({ ...live, isLive: false }), '-hwaccel cuda');             // biçimi bilinmeyen internet videosu
    assert.strictEqual(hw(file({ codec: 'h264', pixFmt: 'yuv420p', height: 1080 }, { encoder: 'nvenc' })), '-hwaccel cuda -hwaccel_output_format cuda');
    assert.strictEqual(hw(file({ codec: 'hevc', pixFmt: 'yuv422p10le', height: 1080 }, { encoder: 'nvenc' })), '-hwaccel cuda'); // kart açmayabilir: FFmpeg karar verir
    assert.strictEqual(hw(file({ codec: 'h264', pixFmt: 'yuv420p', height: 1080 })), '');
    assert.strictEqual(hw({ ...live, encoder: 'libx264' }), '');
    for (const o of [{ videoCopy: true }, { slate: true }, { audioOnly: true }, { noGpuDecode: true }]) assert.strictEqual(hw({ ...live, ...o }), '', JSON.stringify(o));
    // Filtreler işlemci yoluyla aynıdır (dosyada kare önce işlemciye iner)
    const vf = (d) => { const a = e._buildArgs(d); return a[a.indexOf('-vf') + 1]; };
    assert.strictEqual(vf(live), vf({ ...live, noGpuDecode: true }));
    const fhd = file({ codec: 'h264', pixFmt: 'yuv420p', height: 1080 }, { encoder: 'nvenc', height: 720 });
    assert.strictEqual(vf(fhd), `hwdownload,format=nv12,${vf({ ...fhd, noGpuDecode: true })}`);
    TranscodeEngine._encoderSupport = { nvenc: false, qsv: false };
    assert.strictEqual(hw(live), '');
    // Hangi satırlar "kart kullanılamadı" sayılır
    const re = TranscodeEngine.GPU_FAIL_RE;
    for (const s of ['Device creation failed: -542398533.', '[h264 @ 1] decoder->cvdl->cuvidCreateDecoder(&decoder) failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory', 'No device available for decoder: device type cuda needed for codec h264.']) assert.match(s, re);
    for (const s of ['Server returned 403 Forbidden', '[h264 @ 1] no frame!', 'Error opening input']) assert.doesNotMatch(s, re);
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
    // Kartta hedefin 1,5 katına (1620) iner, son küçültme işlemcide; HDR tablosu için 10 bit kalır
    assert.match(vf, /^scale_cuda=-2:1620:format=p010le:interp_algo=lanczos,hwdownload,format=p010le,scale=-2:1080:flags=lanczos,bwdif=/);
    assert.match(vf, /lut3d=/);
    const sdr = e._buildArgs(file(hevc4k, { height: 720 }));
    assert.match(sdr[sdr.indexOf('-vf') + 1], /^scale_cuda=-2:1080:.*,scale=-2:720:flags=lanczos,format=yuv420p,bwdif=/);

    TranscodeEngine._gpuDecode = false;
    const cpu = e._buildArgs(file(hevc4k));
    assert.ok(!cpu.includes('-hwaccel'));
    assert.match(cpu[cpu.indexOf('-vf') + 1], /^bwdif=.*scale=-2:min\(1080\\,max\(ih/);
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
        assert.strictEqual(TranscodeEngine._gpuDecode, true); // tek bozuk dosya kartı diğer filmlere kapatmaz
    } finally {
        await new Promise(r => setTimeout(r, 1700));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('gerçek ekran kartı: sadece çözmede görüntü işlemciyle birebir aynı (geçmeli yayın dahil)', { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 120000 }, async (t) => {
    if (!(await TranscodeEngine._testGpuDecode())) return t.skip('NVIDIA ekran kartıyla çözme yok');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpusame-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cases = { tek: [], geçmeli: ['-vf', 'interlace', '-flags', '+ilme+ildct'] , tamAralık: ['-vf', 'scale=out_range=full', '-color_range', 'pc'] };
    for (const [name, extra] of Object.entries(cases)) {
        const f = path.join(dir, `${name}.ts`);
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=960x540:r=50:d=1', ...extra, '-c:v', 'libx264', '-bf', '2', '-pix_fmt', 'yuv420p', f]);
        const md5 = (hw) => execFileSync('ffmpeg', ['-v', 'error', ...hw, '-i', f, '-vf', 'bwdif=mode=send_field:parity=auto:deint=interlaced,scale=-2:360,format=yuv420p', '-f', 'md5', '-']).toString();
        assert.strictEqual(md5(['-hwaccel', 'cuda']), md5([]), name);
    }
});

test('canlı yayın: kart çözemezse sonraki bağlantı işlemciyle açılır', { timeout: 30000 }, async (t) => {
    const cp = require('child_process');
    const { EventEmitter } = require('events');
    const { PassThrough } = require('stream');
    const saved = [TranscodeEngine._gpuDecode, TranscodeEngine._encoderSupport, cp.spawn];
    const file2 = require.resolve('../src/TranscodeEngine'), calls = [];
    cp.spawn = (bin, args) => {
        const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitCode: null, kill() { } });
        calls.push(args);
        if (calls.length === 1) setImmediate(() => { p.stderr.write('Device creation failed: -542398533.\n'); setImmediate(() => { p.exitCode = 1; p.emit('close', 1); }); });
        else setImmediate(() => p.stdout.write(Buffer.alloc(188, 0x47)));
        return p;
    };
    delete require.cache[file2];
    const TE = require('../src/TranscodeEngine');
    t.after(() => { [TranscodeEngine._gpuDecode, TranscodeEngine._encoderSupport, cp.spawn] = saved; delete require.cache[file2]; });
    TE._gpuDecode = true; TE._encoderSupport = { nvenc: true, qsv: false };
    const srv = http.createServer((req, res) => { res.status = (c) => { res.statusCode = c; }; new TE().handleRequest({ video: 'https://iptv/k/1.ts', isLive: true, encoder: 'nvenc', height: 720 }, req, res); });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const req = http.get({ port: srv.address().port, host: '127.0.0.1' }, (r) => r.resume());
    req.on('error', () => { });
    while (calls.length < 2) await new Promise(r => setTimeout(r, 50));
    assert.ok(calls[0].includes('-hwaccel'));
    assert.ok(!calls[1].includes('-hwaccel'));
    req.destroy();
    await new Promise(r => setTimeout(r, 200));
    srv.close();
});
