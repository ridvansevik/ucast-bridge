// YouTube "Yansıt" alıcısı: ses adımı hesabı ve video yönetimi (sahte SunGate sunucusuyla)
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const YouTubeCast = require('../src/YouTubeCast');

test('ses kaydırıcısı değişimi tuş sayısına çevrilir', () => {
    assert.deepStrictEqual(YouTubeCast.volumeSteps(50, 60), { key: 'volume_up', count: 2 });
    assert.deepStrictEqual(YouTubeCast.volumeSteps(50, 35), { key: 'volume_down', count: 3 });
    assert.equal(YouTubeCast.volumeSteps(50, 52).count, 0);
    assert.equal(YouTubeCast.volumeSteps(0, 100).count, 10); // en fazla 10 tuş
});

const hasLib = fs.existsSync(path.join(__dirname, '..', 'vendor', 'ytcr', 'node_modules', 'yt-cast-receiver'));
// Kütüphane ~1400 dosya: yavaş diskte yüklenmesi uzun sürer ve kapatınca arkada zamanlayıcı bırakır.
// Bu yüzden sadece istenince çalışır:  set SUNGATE_TEST_YTCAST=1 && npm test
const runLive = hasLib && process.env.SUNGATE_TEST_YTCAST === '1';
let liveStarted = false;
test.after(() => { if (liveStarted) setTimeout(() => process.exit(0), 300); });

test('YouTube videosu seçilince /api/cast çağrılır; durdur/duraklat/sar kumandaya gider', { timeout: 300000, skip: !runLive && (hasLib ? 'SUNGATE_TEST_YTCAST=1 ile çalışır' : 'vendor/ytcr kurulu değil') }, async () => {
    liveStarted = true;
    const calls = [];
    let pb = null;
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const b = body ? JSON.parse(body) : {};
            calls.push([req.url, b]);
            if (req.url === '/api/cast') pb = { sourceUrl: b.videoUrl, resumeKey: b.videoUrl, duration: 212, title: 'Deneme', startOffset: b.startTime || 0, startedAt: Date.now(), isPlaying: true };
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, playback: pb }));
        });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const yc = new YouTubeCast({ port: srv.address().port, dialPort: 18009, name: 'SunGate-test', getPlayback: () => pb, positionOf: (p) => p.startOffset + 7 });
    try {
        assert.equal(await yc.start(), true);
        const desc = await fetch('http://127.0.0.1:18009/ytcr/ssdp/device-desc.xml');
        assert.equal(desc.status, 200);
        assert.match(await desc.text(), /SunGate-test/);
        const p = yc.player;
        assert.equal(await p.doPlay({ id: 'dQw4w9WgXcQ' }, 30), true);
        assert.deepStrictEqual(calls.at(-1), ['/api/cast', { videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', startTime: 30, resume: false }]);
        assert.equal(await p.doGetDuration(), 212);
        assert.equal(await p.doGetPosition(), 37);
        await p.doPause(); assert.deepStrictEqual(calls.at(-1), ['/api/remote', { command: 'pause' }]);
        await p.doSeek(90); assert.deepStrictEqual(calls.at(-1), ['/api/seek', { seconds: 90 }]);
        await p.doSetVolume({ level: 60, muted: false });
        assert.deepStrictEqual(calls.slice(-2).map(c => c[1].command), ['volume_up', 'volume_up']);
        // Panelden başka bir şey açıldı: artık "bizim" değil, durdur TV'ye gitmemeli
        pb = { sourceUrl: 'http://baska/kanal.m3u8' };
        const n = calls.length;
        await p.doStop();
        assert.equal(calls.length, n);
    } finally {
        await yc.stop();
        srv.close();
        try { fs.unlinkSync(path.join(__dirname, '..', 'ytcast.json')); } catch { }
    }
});

test('yt-dlp çıktısından adres, başlık ve süre okunur', { skip: process.platform === 'win32' && 'sahte yt-dlp betiği Linux içindir' }, async () => {
    const os = require('os');
    const MediaExtractor = require('../src/MediaExtractor');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-'));
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, '#!/bin/sh\necho "SGT:Deneme Şarkı: Canlı"\necho "SGD:212.5"\necho "https://v.example/video"\necho "https://v.example/audio"\n', { mode: 0o755 });
    const m = new MediaExtractor();
    m.ytDlpPath = fake;
    const NO_INFO = { vcodec: '', height: 0, fps: 0, isLive: false, audioOnly: false };   // betik biçim yazmıyor
    const r = await m.resolve('https://www.youtube.com/watch?v=abc');
    assert.deepStrictEqual(r, { video: 'https://v.example/video', audio: 'https://v.example/audio', title: 'Deneme Şarkı: Canlı', duration: 213, ...NO_INFO });
    fs.writeFileSync(fake, '#!/bin/sh\necho "SGT:NA"\necho "SGD:NA"\necho "https://v.example/tek"\n', { mode: 0o755 });
    const r2 = await m.resolve('https://x');
    assert.deepStrictEqual(r2, { video: 'https://v.example/tek', audio: null, title: '', duration: 0, ...NO_INFO });
    // YouTube arama adresi → yt-dlp'ye "ytsearch1:" olarak gider (son argüman)
    fs.writeFileSync(fake, '#!/bin/sh\nfor a; do last="$a"; done\necho "SGT:$last"\necho "SGD:120"\necho "https://v.example/f"\n', { mode: 0o755 });
    const r3 = await m.resolve('https://www.youtube.com/results?search_query=harry+potter+fragman+t%C3%BCrk%C3%A7e');
    assert.equal(r3.title, 'ytsearch1:harry potter fragman türkçe');
    const r4 = await m.resolve('https://www.youtube.com/watch?v=abc');
    assert.equal(r4.title, 'https://www.youtube.com/watch?v=abc');
    fs.rmSync(dir, { recursive: true, force: true });
});
