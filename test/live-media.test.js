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
