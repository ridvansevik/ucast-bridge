// Tarayıcı eklentisi: adres tanıma kuralları, tarayıcı başlıklarının sunucuda saklanması
const test = require('node:test');
const assert = require('node:assert');
const D = require('../tarayici-eklentisi/detect.js');
const MediaHeaders = require('../src/MediaHeaders');
const { isForeignRequest } = require('../src/Security');

test('classifyUrl: yayın listesi, dosya, altyazı, parça; reklam ve YouTube parçaları elenir', () => {
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/v/master.m3u8?token=1'), 'hls');
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/play?id=5&format=m3u8'), 'hls');
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/a/manifest.mpd'), 'dash');
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/film.mp4'), 'file');
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/tr.vtt'), 'sub');
    assert.strictEqual(D.classifyUrl('https://cdn.x.com/seg-12-v1.ts'), 'seg');
    assert.strictEqual(D.classifyUrl('https://imasdk.googleapis.com/x/preroll.mp4'), null);
    assert.strictEqual(D.classifyUrl('https://rr3---sn-x.googlevideo.com/videoplayback?mime=video/mp4'), null);
    assert.strictEqual(D.classifyUrl('https://x.com/page.html'), null);
    assert.strictEqual(D.classifyUrl('blob:https://x.com/abc'), null);
});

test('classifyType: adı belli olmayan adresler içerik tipinden tanınır', () => {
    assert.strictEqual(D.classifyType('https://x.com/stream/abc', 'application/vnd.apple.mpegurl'), 'hls');
    assert.strictEqual(D.classifyType('https://x.com/s/1', 'application/x-mpegURL; charset=utf-8'), 'hls');
    assert.strictEqual(D.classifyType('https://x.com/d', 'application/dash+xml'), 'dash');
    assert.strictEqual(D.classifyType('https://x.com/get?id=1', 'video/mp4'), 'file');
    assert.strictEqual(D.classifyType('https://x.com/p/1', 'video/MP2T'), 'seg');
    assert.strictEqual(D.classifyType('https://x.com/a.js', 'text/javascript'), null);
});

test('rank: yayın listesi dosyadan, büyük dosya küçük (reklam) dosyadan önce', () => {
    const items = [
        { url: 'https://ads.site/clip.mp4', kind: 'file', size: 800e3, at: 1 },
        { url: 'https://cdn.site/movie.mp4', kind: 'file', size: 900e6, at: 2 },
        { url: 'https://cdn.site/hls/index.m3u8', kind: 'hls', at: 3 },
        { url: 'https://cdn.site/hls/audio/a.m3u8', kind: 'hls', at: 4 }
    ];
    const r = D.rank(items).map(i => i.url);
    assert.strictEqual(r[0], 'https://cdn.site/hls/index.m3u8');
    assert.strictEqual(r[r.length - 1], 'https://ads.site/clip.mp4');
    assert.ok(D.score(items[0]) <= 5, 'küçük dosya zayıf sayılmalı');
});

test('pickHeaders: sadece çerez, Referer, Origin, User-Agent, Authorization', () => {
    const h = D.pickHeaders([{ name: 'Cookie', value: 'a=1' }, { name: 'Referer', value: 'https://s.com/e/1' }, { name: 'Range', value: 'bytes=0-' }, { name: 'Accept', value: '*/*' }]);
    assert.deepStrictEqual(h, { cookie: 'a=1', referer: 'https://s.com/e/1' });
});

test('cleanTitle ve langOf', () => {
    assert.strictEqual(D.cleanTitle('Kara Şövalye izle | FilmSitesi'), 'Kara Şövalye');
    assert.strictEqual(D.cleanTitle(''), 'SunGate Video');
    assert.strictEqual(D.langOf('https://x.com/subs/tr.vtt'), 'Türkçe');
    assert.strictEqual(D.langOf('https://x.com/subs/eng.srt'), 'İngilizce');
    assert.ok(D.isYtdlpPage('https://www.youtube.com/watch?v=1'));
    assert.ok(!D.isYtdlpPage('https://filmsitesi.com/film/1'));
});

test('MediaHeaders: alan adına göre saklar, üst alan adıyla eşleşir, süresi dolunca siler', () => {
    let t = 1000;
    MediaHeaders._setNow(() => t);
    MediaHeaders.clear();
    assert.strictEqual(MediaHeaders.set({ 'cdn.site.com': { cookie: 'sess=abc', referer: 'https://site.com/izle/1', range: 'bytes=0-' } }), 1);
    assert.deepStrictEqual(MediaHeaders.forUrl('https://cdn.site.com/a.m3u8'), { Cookie: 'sess=abc', Referer: 'https://site.com/izle/1' });
    assert.deepStrictEqual(MediaHeaders.forUrl('https://edge1.cdn.site.com/seg1.ts'), { Cookie: 'sess=abc', Referer: 'https://site.com/izle/1' });
    assert.deepStrictEqual(MediaHeaders.forUrl('https://other.com/a.m3u8'), {});
    // Tarayıcının gönderdiği, varsayılanın yerine geçer
    const m = MediaHeaders.merge({ 'User-Agent': 'X', Referer: 'https://eski/' }, 'https://cdn.site.com/a.m3u8');
    assert.strictEqual(m.Referer, 'https://site.com/izle/1');
    assert.strictEqual(m['User-Agent'], 'X');
    t += 7 * 3600 * 1000;
    assert.deepStrictEqual(MediaHeaders.forUrl('https://cdn.site.com/a.m3u8'), {});
    MediaHeaders._setNow(() => Date.now());
});

test('MediaHeaders: başlık enjeksiyonu ve geçersiz girdiler engellenir', () => {
    MediaHeaders.clear();
    MediaHeaders.set({ 'a.com': { cookie: 'x=1\r\nHost: evil', referer: 'javascript:alert(1)', 'user-agent': 'UA' }, 'bad host!': { cookie: 'y=1' } });
    const h = MediaHeaders.forUrl('https://a.com/v.m3u8');
    assert.strictEqual(h.Cookie, 'x=1Host: evil'); // satır sonu silindi: yeni başlık açılamaz
    assert.strictEqual(h.Referer, undefined);
    assert.strictEqual(h['User-Agent'], 'UA');
    assert.ok(!MediaHeaders.toFfmpeg(h).includes('\r\nHost'));
    assert.strictEqual(MediaHeaders.set(null), 0);
    assert.strictEqual(MediaHeaders.set(['a']), 0);
    MediaHeaders.clear();
});

test('Security: eklenti istekleri "yabancı" sayılır (sadece internet linki gönderebilir)', () => {
    assert.strictEqual(isForeignRequest({ headers: { 'x-sungate-client': 'extension', host: 'localhost:3000' } }), true);
    assert.strictEqual(isForeignRequest({ headers: { origin: 'chrome-extension://abc', host: 'localhost:3000' } }), true);
    assert.strictEqual(isForeignRequest({ headers: { origin: 'http://localhost:3000', host: 'localhost:3000' } }), false);
});
