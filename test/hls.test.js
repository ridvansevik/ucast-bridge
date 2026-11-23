// Canlı yayın listelerinin TV'ye uygun hale getirilmesi (TRT gibi dev DVR listeleri).
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVariants, pickVariant, rewriteMediaPlaylist } = require('../src/HlsTools');

const MASTER = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=563200,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=50.000
master_360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4716800,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=50.000
master_720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8113600,CODECS="avc1.64002a,mp4a.40.2",RESOLUTION=1920x1080
master_1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="hvc1.1.6.L120,mp4a.40.2",RESOLUTION=1280x720
master_720_hevc.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=11545600,CODECS="avc1.640033,mp4a.40.2",RESOLUTION=2560x1440
master_1440.m3u8`;

function liveList(count, firstSeq = 1) {
    let s = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:7\n#EXT-X-MEDIA-SEQUENCE:${firstSeq}\n`;
    for (let i = 0; i < count; i++) s += `#EXTINF:6.0,\nseg_${firstSeq + i}.ts\n`;
    return s;
}

test('ana listedeki kaliteler okunuyor ve adresler tam adrese çevriliyor', () => {
    const v = parseVariants(MASTER, 'https://cdn.example.com/live/master.m3u8');
    assert.equal(v.length, 5);
    assert.equal(v[1].url, 'https://cdn.example.com/live/master_720.m3u8');
    assert.equal(v[1].height, 720);
});

test('ayardaki kaliteyi geçmeyen en iyi H.264 seçiliyor (HEVC asla)', () => {
    const v = parseVariants(MASTER, 'https://cdn.example.com/master.m3u8');
    assert.equal(pickVariant(v, 720).url.endsWith('master_720.m3u8'), true);
    assert.equal(pickVariant(v, 1080).height, 1080);
    assert.equal(pickVariant(v, 480).height, 360);
    // Hiçbiri sınıra uymuyorsa en düşüğü
    assert.equal(pickVariant(v, 100).height, 360);
});

test('canlı dev liste son 6 parçaya kırpılıyor, sıra numarası kaydırılıyor', () => {
    const out = rewriteMediaPlaylist(liveList(7500), 'https://cdn.example.com/a/b.m3u8', true, 'seg');
    assert.equal((out.match(/#EXTINF/g) || []).length, 6);
    assert.match(out, /#EXT-X-MEDIA-SEQUENCE:7495\n/);
    assert.match(out, /seg\?u=https%3A%2F%2Fcdn\.example\.com%2Fa%2Fseg_7500\.ts/);
    assert.doesNotMatch(out, /ENDLIST/);
});

test('kayıtlı (VOD) liste kırpılmıyor ve ENDLIST ekleniyor', () => {
    const out = rewriteMediaPlaylist(liveList(20) + '#EXT-X-ENDLIST\n', 'https://x/y.m3u8', false, 'seg');
    assert.equal((out.match(/#EXTINF/g) || []).length, 20);
    assert.match(out, /#EXT-X-ENDLIST/);
});

test('kırpılan kısımdaki şifre anahtarı ilk parçaya taşınıyor', () => {
    let s = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n';
    for (let i = 1; i <= 10; i++) s += `#EXTINF:6.0,\nseg_${i}.ts\n`;
    const out = rewriteMediaPlaylist(s, 'https://x/live/y.m3u8', true, 'seg');
    const firstSegIdx = out.indexOf('#EXTINF');
    assert.ok(out.lastIndexOf('#EXT-X-KEY', firstSegIdx) !== -1, 'KEY etiketi ilk parçadan önce olmalı');
    assert.match(out, /URI="seg\?u=https%3A%2F%2Fx%2Flive%2Fkey\.bin"/);
});
