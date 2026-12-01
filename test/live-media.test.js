// Canlı yayın (X/Twitter, Twitch, YouTube) ve sadece ses (X Spaces, radyo) akışları.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const TranscodeEngine = require('../src/TranscodeEngine');
const MediaExtractor = require('../src/MediaExtractor');

test('sadece ses: TV için ses dalgası görüntüsü üretilir, ses ayrıca gönderilir', () => {
    const e = new TranscodeEngine();
    const args = e._buildArgs({ video: 'https://x/space.m3u8', audioOnly: true, isLive: true, encoder: 'libx264', height: 720 });
    const s = args.join(' ');
    assert.match(s, /-filter_complex \[0:a:0\]showwaves=s=1280x720/);
    assert.ok(args.includes('[vout]'));
    assert.ok(!args.includes('0:v:0'));
    assert.ok(args.includes('0:a:0'));
    assert.ok(!args.includes('-vf'));
});

test('normal video görüntüsü değişmez; X/Twitter linkleri tanınır', () => {
    const e = new TranscodeEngine();
    const args = e._buildArgs({ video: 'https://x/canli.m3u8', isLive: true, encoder: 'libx264', height: 720 });
    assert.ok(args.includes('0:v:0'));
    assert.ok(!args.join(' ').includes('showwaves'));
    const m = new MediaExtractor(path.join(__dirname, 'yok', 'yt-dlp.exe'));
    for (const u of ['https://x.com/i/broadcasts/1yNGaQLWpejGj', 'https://twitter.com/a/status/1', 'https://mobile.x.com/i/spaces/1', 'https://mobile.twitter.com/a/status/1']) assert.ok(m.supports(u), u);
    assert.ok(!m.supports('https://max.com/video'));
    assert.deepEqual(m.cookieArgs(), []); // cookies.txt yoksa parametre eklenmez
});

test('canlı yayın bitti mi: biten liste (ENDLIST) evet; süren canlı liste ve okunamayan adres hayır', { timeout: 60000 }, async (t) => {
    const http = require('http');
    const fs = require('fs');
    const os = require('os');
    const { execFileSync, spawnSync } = require('child_process');
    if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('FFmpeg yok');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveend-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=25:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', path.join(dir, 's%d.ts'), path.join(dir, 'x.m3u8')]);
    const seg = '#EXTINF:2.0,\ns0.ts\n#EXTINF:2.0,\ns1.ts\n';
    const lists = {
        'bitti.m3u8': `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n${seg}#EXT-X-ENDLIST\n`,
        'canli.m3u8': `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n${seg}`
    };
    const srv = http.createServer((q, res) => {
        const b = path.basename(q.url.split('?')[0]);
        if (lists[b]) { res.writeHead(200); return res.end(lists[b]); }
        const f = path.join(dir, b);
        if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
        res.writeHead(200); fs.createReadStream(f).pipe(res);
    });
    await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
    t.after(() => srv.close());
    const b = `http://127.0.0.1:${srv.address().port}`;
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: `${b}/bitti.m3u8`, referer: 'https://x.com/i/broadcasts/1' }), true);
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: `${b}/canli.m3u8` }), false);
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: `${b}/yok.m3u8` }), false);
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: 'C:/dosya.ts' }), false);
    // Düz TS akışı (IPTV): boyutu belli olsa da "bitti" sayılmaz, yeniden bağlanılır
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: `${b}/s0.ts` }), false);
    // Adı .m3u8 olmayan liste: isHls ile tanınır
    lists['liste'] = lists['bitti.m3u8'];
    assert.equal(await TranscodeEngine.liveSourceEnded({ video: `${b}/liste`, isHls: true }), true);
    // yt-dlp'nin bildirmediği görüntü biçimi akışın kendisinden okunur (X canlı yayını)
    const MediaInfo = require('../src/MediaInfo');
    const f = await MediaInfo.remoteVideoFormat(`${b}/canli.m3u8`, { referer: 'https://x.com/i/broadcasts/1' });
    assert.match(f.vcodec, /^avc1.64[0-9A-F]{4}$/);
    assert.deepEqual([f.height, f.fps], [90, 25]);
    assert.equal((await MediaInfo.remoteVideoFormat(`${b}/yok.m3u8`)).vcodec, '');
});

test('ffprobe görüntü bilgisi yt-dlp biçimine çevrilir', () => {
    const { videoFormatOf, remoteCopyOk } = require('../src/MediaInfo');
    const x = videoFormatOf({ codec_name: 'h264', profile: 'High', level: 31, height: 720, avg_frame_rate: '30/1' });
    assert.deepEqual(x, { vcodec: 'avc1.64001F', height: 720, fps: 30 });
    assert.equal(remoteCopyOk(x), true);
    assert.equal(videoFormatOf({ codec_name: 'h264', profile: 'Constrained Baseline', level: 30, height: 360, avg_frame_rate: '0/0', r_frame_rate: '25/1' }).vcodec, 'avc1.42001E');
    assert.equal(videoFormatOf({ codec_name: 'h264', profile: 'High 10', level: 40, height: 1080 }).vcodec, '');
    assert.equal(videoFormatOf({ codec_name: 'hevc', profile: 'Main', level: 120, height: 1080 }).vcodec, '');
    assert.deepEqual(videoFormatOf(null), { vcodec: '', height: 0, fps: 0 });
});
