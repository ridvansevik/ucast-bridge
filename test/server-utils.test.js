// Sunucu yardımcıları: Range ayrıştırma, hata açıklamaları, ayar doğrulama, link sınıflandırma.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRangeHeader } = require('../src/RangeParser');
const { explainError } = require('../src/ApiError');
const VideoSniffer = require('../src/VideoSniffer');
const MediaExtractor = require('../src/MediaExtractor');
const TranscodeEngine = require('../src/TranscodeEngine');
const Logger = require('../src/Logger');

test('Range: normal, açık uçlu, son N bayt, taşan, geçersiz', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=500-', 1000), { start: 500, end: 999 });
    assert.deepEqual(parseRangeHeader('bytes=-100', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRangeHeader('bytes=900-5000', 1000), { start: 900, end: 999 });
    assert.equal(parseRangeHeader('bytes=2000-', 1000), 'invalid');
    assert.equal(parseRangeHeader('bytes=0-1,5-6', 1000), null);
    assert.equal(parseRangeHeader(undefined, 1000), null);
});

test('hata açıklamaları: teknik hata → anlaşılır mesaj + çözüm', () => {
    const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
    assert.equal(explainError(enoent, 'cast').code, 'FFMPEG_MISSING');
    // Dosya gezgininde ENOENT "klasör yok" demektir, ffmpeg değil
    assert.equal(explainError(Object.assign(new Error('scandir'), { code: 'ENOENT' }), 'files').code, 'FILE_NOT_FOUND');
    const dns = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    assert.equal(explainError(dns, 'm3u').code, 'DNS_FAILED');
    const yt = Object.assign(new Error('Command failed'), { stderr: 'ERROR: Sign in to confirm you are not a bot' });
    assert.equal(explainError(yt, 'ytdlp').code, 'YTDLP_BOT_CHECK');
    assert.equal(explainError(Object.assign(new Error('x'), { code: 'M3U_INVALID' }), 'm3u').code, 'M3U_INVALID');
    assert.equal(explainError(new Error('Could not find Chrome (ver. 131)'), 'cast').code, 'BROWSER_MISSING');
    assert.equal(explainError(new Error('HTTP 404 Not Found'), 'm3u').code, 'HTTP_NOT_FOUND');
    for (const e of [enoent, dns, yt]) assert.ok(explainError(e).hint, 'her hatanın çözüm önerisi olmalı');
});

test('link sınıflandırma: hangi linkler görünmez tarayıcıya gitmemeli', () => {
    const s = new VideoSniffer();
    assert.equal(s.classifyByUrl('http://192.168.1.52:9891/live/5'), true, 'ev ağı yayını doğrudan');
    assert.equal(s.classifyByUrl('C:\\Filmler\\a.wmv'), true, 'yerel dosya doğrudan');
    assert.equal(s.classifyByUrl('https://site.com/film.mp4?t=1'), true);
    assert.equal(s.classifyByUrl('rtmp://a/b'), true);
    assert.equal(s.classifyByUrl('https://site.com/izle.html'), false, 'web sayfası');
    assert.equal(s.classifyByUrl('http://iptv.example.com:8080/u/p/123'), null, 'belirsiz → içerik tipine bakılır');
    assert.equal(VideoSniffer.isPrivateHost('172.20.1.1'), true);
    assert.equal(VideoSniffer.isPrivateHost('8.8.8.8'), false);
});

test('yt-dlp alan adı eşleşmesi: netflix.com / max.com "x.com" sayılmıyor', () => {
    const m = new MediaExtractor();
    assert.equal(m.supports('https://x.com/a/status/1'), true);
    assert.equal(m.supports('https://m.youtube.com/watch?v=1'), true);
    assert.equal(m.supports('https://www.max.com/x'), false);
    assert.equal(m.supports('https://netflix.com/watch/1'), false);
});

test('FFmpeg çıkış kodları okunur hale geliyor', () => {
    assert.match(TranscodeEngine._describeExit(4294967291), /kaynak açılamadı.*-5/);
    assert.equal(TranscodeEngine._describeExit(1), 'kod 1');
});

test('FFmpeg uyarıları: zararsız başlangıç uyarısı hata sayılmıyor, gerçek hata sayılıyor', () => {
    const before = Logger.getEntries(0).length;
    const watch = TranscodeEngine._watchStderr('Test');
    watch(Buffer.from('[h264 @ 0x1] non-existing PPS 0 referenced\n[h264 @ 0x1] decode_slice_header error\n[h264 @ 0x1] no frame!\n'));
    watch(Buffer.from('[in#0 @ 0x1] Error opening input: I/O error\n'));
    const added = Logger.getEntries(0).slice(before).filter(e => e.module === 'FFMPEG');
    assert.equal(added.filter(e => e.level === 'info').length, 1, 'zararsız uyarılar tek bilgi satırı');
    assert.equal(added.filter(e => e.level === 'error').length, 1, 'gerçek hata bir kez');
});
