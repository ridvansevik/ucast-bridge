// Yerel dosyanın TV'ye nasıl gideceği: doğrudan / kopyalama (remux) / dönüştürme.
const test = require('node:test');
const assert = require('node:assert/strict');
const { planLocal } = require('../src/MediaInfo');
const TranscodeEngine = require('../src/TranscodeEngine');

const h264 = (extra = {}) => ({ codec: 'h264', width: 1920, height: 1080, pixFmt: 'yuv420p', profile: 'High', fps: 23.976, rotation: 0, ...extra });
const info = (video, audio = [{ index: 0, codec: 'aac', default: true }]) => ({ duration: 6000, video, audio, subtitles: [] });

test('uyumlu dosya doğrudan; dakika/ses dili seçilince kopyalama', () => {
    assert.equal(planLocal(info(h264()), { ext: '.mp4' }).mode, 'direct');
    assert.equal(planLocal(info(h264()), { ext: '.mkv', startTime: 600 }).mode, 'remux');
    assert.equal(planLocal(info(h264()), { ext: '.mkv', audioIndex: 1 }).mode, 'remux');
    assert.equal(planLocal(info(h264()), { ext: '.mkv', forceFfmpeg: true }).mode, 'remux'); // "her zaman FFmpeg" ayarı bile kopyalar
    assert.equal(planLocal(info(h264()), { ext: '.avi' }).mode, 'remux');                     // kutunun açamadığı kap
});

test('TV\'nin çalamayacağı ses (DTS, E-AC3, Opus) sessiz film yerine çevriliyor', () => {
    const p = planLocal(info(h264(), [{ index: 0, codec: 'dts', default: true }]), { ext: '.mkv' });
    assert.equal(p.mode, 'remux');
    assert.match(p.reason, /DTS/);
});

test('HEVC, 10 bit, 4K ve dik telefon videosu dönüştürülüyor; altyazı varsa her zaman', () => {
    assert.equal(planLocal(info(h264({ codec: 'hevc' })), { ext: '.mkv' }).mode, 'transcode');
    assert.equal(planLocal(info(h264({ pixFmt: 'yuv420p10le', profile: 'High 10' })), { ext: '.mkv' }).mode, 'transcode');
    assert.equal(planLocal(info(h264({ height: 2160 })), { ext: '.mkv' }).mode, 'transcode');
    assert.equal(planLocal(info(h264({ rotation: 90 })), { ext: '.mp4' }).mode, 'transcode');
    assert.equal(planLocal(info(h264()), { ext: '.mp4', burnSubtitle: true }).mode, 'transcode');
});

test('FFmpeg komutu: kopyalamada görüntü kodlanmıyor; dosya dönüştürmede kare hızı korunuyor', () => {
    const e = new TranscodeEngine();
    const base = { video: 'C:/film.mkv', encoder: 'libx264', normalizeAudio: false, isFile: true };
    const copy = e._buildArgs({ ...base, videoCopy: true });
    assert.equal(copy[copy.indexOf('-c:v') + 1], 'copy');
    assert.equal(copy.includes('-vf') || copy.includes('-preset'), false);

    const tr = e._buildArgs({ ...base, sourceFps: 23.976 });
    assert.equal(tr.includes('-r'), false);             // 24 kare film 30'a zorlanmıyor
    assert.equal(tr.includes('zerolatency'), false);    // dosyada kaliteyi bozan canlı ayarı yok
    const kapali = e._buildArgs({ ...base, sourceFps: 23.976, enhance: false });
    assert.match(kapali[kapali.indexOf('-vf') + 1], /scale=-2:min\(\d+\\,ih\)$/); // netleştirme kapalı: küçük video büyütülmüyor
    assert.match(tr[tr.indexOf('-vf') + 1], /^bwdif=.*deint=interlaced,/);   // geçmeli kaynak düzeltiliyor
    const fast = e._buildArgs({ ...base, sourceFps: 59.94 });
    assert.match(fast[fast.indexOf('-vf') + 1], /,fps=29\.97,/);          // 60 kare ikiye bölünüyor
    assert.equal(fast.includes('-r') || fast.includes('-fpsmax'), false);
    assert.match(e._buildArgs({ ...base, sourceFps: 50 }).join(' '), /,fps=25,/);

    const live = e._buildArgs({ video: 'http://x/canli.m3u8', encoder: 'libx264', normalizeAudio: false });
    assert.equal(live.includes('-r'), false);            // 25 karelik kanal 30'a zorlanmıyor (takılma)
    assert.equal(live[live.indexOf('-fpsmax') + 1], '30');
    assert.equal(live.includes('-force_key_frames'), true);
});

test('FFmpeg komutu kutuya uygun: Main 4.0, 8 bit, 48 kHz stereo AAC; donanım kodlayıcıya hedef bit hızı', () => {
    const e = new TranscodeEngine();
    const a = e._buildArgs({ video: 'http://x/canli.m3u8', encoder: 'libx264', normalizeAudio: false });
    assert.equal(a[a.indexOf('-profile:v') + 1], 'main');
    assert.equal(a[a.indexOf('-level:v') + 1], '4.0');
    assert.equal(a[a.indexOf('-pix_fmt') + 1], 'yuv420p');
    assert.equal(a[a.indexOf('-ar') + 1], '48000');
    assert.equal(a[a.indexOf('-ac') + 1], '2');
    assert.equal(a.includes('-b:v'), false);              // x264 kendi kalite ayarıyla (VBV tavanı içinde)

    const saved = TranscodeEngine._encoderSupport;
    TranscodeEngine._encoderSupport = { nvenc: true, qsv: true };
    try {
        const n = e._buildArgs({ video: 'http://x/a.m3u8', encoder: 'nvenc', maxrate: '4000k', normalizeAudio: false });
        assert.equal(n[n.indexOf('-b:v') + 1], '3000k');
        assert.equal(n[n.indexOf('-b_ref_mode') + 1], 'disabled');
    } finally { TranscodeEngine._encoderSupport = saved; }
});

test('kutunun kod çözücüsünü aşan H.264 dosyalar dönüştürülüyor (1080p60, 2560 genişlik, seviye 5.1)', () => {
    assert.equal(planLocal(info(h264({ fps: 59.94 })), { ext: '.mp4' }).mode, 'transcode');
    assert.equal(planLocal(info(h264({ height: 720, width: 1280, fps: 59.94 })), { ext: '.mp4' }).mode, 'direct'); // 720p60 açılır
    assert.match(planLocal(info(h264({ width: 2560 })), { ext: '.mkv' }).reason, /2560/);
    assert.match(planLocal(info(h264({ level: 51 })), { ext: '.mkv' }).reason, /5\.1/);
    assert.equal(planLocal(info(h264({ level: 41 })), { ext: '.mp4' }).mode, 'direct');
});

test('MP4 film bilgisi sondaysa doğrudan değil kopyalanarak gider; yarım dosya anlaşılır hata verir', async () => {
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const { moovAtEnd, probeErrorText } = require('../src/MediaInfo');
    assert.equal(planLocal({ ...info(h264()), moovAtEnd: true }, { ext: '.mp4' }).mode, 'remux');
    assert.match(planLocal({ ...info(h264()), moovAtEnd: true }, { ext: '.mp4' }).reason, /sonunda/);
    const box = (type, len) => { const b = Buffer.alloc(len); b.writeUInt32BE(len, 0); b.write(type, 4, 'latin1'); return b; };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moov-'));
    const a = path.join(dir, 'a.mp4'), b = path.join(dir, 'b.mp4');
    fs.writeFileSync(a, Buffer.concat([box('ftyp', 24), box('moov', 40), box('mdat', 100)]));
    fs.writeFileSync(b, Buffer.concat([box('ftyp', 24), box('free', 8), box('mdat', 100), box('moov', 40)]));
    assert.equal(await moovAtEnd(a), false);
    assert.equal(await moovAtEnd(b), true);
    assert.equal(await moovAtEnd(path.join(dir, 'yok.mp4')), false);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.match(probeErrorText('[mov] moov atom not found\nx.mp4: Invalid data found', {}), /yarım indirilmiş/);
    assert.match(probeErrorText('', { code: 'ENOENT' }), /ffprobe bulunamadı/);
});

test('"her zaman dönüştür" ayarı uyumlu dosyayı da dönüştürüyor', () => {
    const p = planLocal(info(h264()), { ext: '.mp4', forceFfmpeg: true, forceTranscode: true });
    assert.equal(p.mode, 'transcode');
    assert.match(p.reason, /her zaman dönüştür/);
});

test('film bölümleri (chapter) okunuyor; tek bölüm veya sırasız kayıt elenir', () => {
    const { summarize } = require('../src/MediaInfo');
    const ch = (s, title) => ({ start_time: String(s), tags: title ? { title } : {} });
    assert.deepEqual(summarize({ chapters: [ch(0, 'Giriş'), ch(612.4, 'Soygun'), ch(612.4), ch(1500)] }).chapters,
        [{ start: 0, title: 'Giriş' }, { start: 612, title: 'Soygun' }, { start: 1500, title: 'Bölüm 4' }]);
    assert.deepEqual(summarize({ chapters: [ch(0, 'Tek')] }).chapters, []);
    assert.deepEqual(summarize({}).chapters, []);
});
