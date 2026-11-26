/**
 * SponsorBlock: YouTube kimliği, API cevabından bölüm seçimi, gizlilik (sadece özet öneki gider),
 * otomatik atlama. Ağ, saat ve "dakikaya git" sahtedir: gerçek sunucuya istek atılmaz, TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { SponsorBlockService, youtubeId, pickSegments } = require('../src/services/SponsorBlockService');

const ID = 'dQw4w9WgXcQ';
const quiet = { info() {}, warn() {}, error() {}, success() {} };

test('YouTube adresinden video kimliği', () => {
    assert.strictEqual(youtubeId(`https://www.youtube.com/watch?v=${ID}&t=30s`), ID);
    assert.strictEqual(youtubeId(`https://youtu.be/${ID}?si=abc`), ID);
    assert.strictEqual(youtubeId(`https://m.youtube.com/watch?v=${ID}`), ID);
    assert.strictEqual(youtubeId(`https://www.youtube.com/shorts/${ID}`), ID);
    assert.strictEqual(youtubeId(`https://www.youtube.com/live/${ID}`), ID);
    assert.strictEqual(youtubeId(`https://www.youtube-nocookie.com/embed/${ID}`), ID);
    assert.strictEqual(youtubeId('https://vimeo.com/123456'), null);
    assert.strictEqual(youtubeId('https://notyoutube.com/watch?v=' + ID), null);
    assert.strictEqual(youtubeId('https://www.youtube.com/watch?v=kisa'), null);
    assert.strictEqual(youtubeId('C:\\Filmler\\a.mkv'), null);
    assert.strictEqual(youtubeId(null), null);
});

test('API cevabı: sadece bu video, atlanacak türler, kısa bölümler hariç, sıralı', () => {
    const list = [
        { videoID: 'baskaVideo1', segments: [{ category: 'sponsor', actionType: 'skip', segment: [1, 50] }] },
        { videoID: ID, segments: [
            { category: 'selfpromo', actionType: 'skip', segment: [300, 330] },
            { category: 'sponsor', actionType: 'skip', segment: [60, 95.5] },
            { category: 'sponsor', actionType: 'mute', segment: [120, 140] },
            { category: 'outro', actionType: 'skip', segment: [500, 560] },
            { category: 'interaction', actionType: 'skip', segment: [200, 201] },
            { category: 'interaction', segment: [210, 220] }
        ] }
    ];
    assert.deepStrictEqual(pickSegments(list, ID), [
        { start: 60, end: 95.5, category: 'sponsor' },
        { start: 210, end: 220, category: 'interaction' },
        { start: 300, end: 330, category: 'selfpromo' }
    ]);
    assert.deepStrictEqual(pickSegments(list, 'yokVideo123'), []);
    assert.deepStrictEqual(pickSegments(null, ID), []);
});

function setup({ enabled = true, status = 200, body, fail = false } = {}) {
    const requests = [];
    const seeks = [];
    let pos = 0;
    const playback = { current: null, position: () => pos };
    const svc = new SponsorBlockService({
        playback,
        config: { get: (k) => (k === 'sponsorBlock' ? enabled : undefined) },
        seek: { seek: async (b) => { seeks.push(b.seconds); return {}; } },
        fetchImpl: async (url) => {
            requests.push(url);
            if (fail) throw new Error('ağ yok');
            return { status, ok: status >= 200 && status < 300, json: async () => body };
        },
        logger: quiet
    });
    return { svc, playback, requests, seeks, setPos: (p) => { pos = p; } };
}

const body = [{ videoID: ID, segments: [{ category: 'sponsor', actionType: 'skip', segment: [60, 90] }, { category: 'selfpromo', actionType: 'skip', segment: [300, 320] }] }];

test('gizlilik: istekte video kimliği yok, sadece SHA-256 özetinin ilk 4 karakteri', async () => {
    const { svc, requests } = setup({ body });
    await svc.segments(ID);
    assert.strictEqual(requests.length, 1);
    const prefix = crypto.createHash('sha256').update(ID).digest('hex').slice(0, 4);
    assert.ok(requests[0].startsWith(`https://sponsor.ajay.app/api/skipSegments/${prefix}?`), requests[0]);
    assert.ok(!requests[0].includes(ID));
    await svc.segments(ID);
    assert.strictEqual(requests.length, 1, 'ikinci seferde önbellekten');
});

test('YouTube videosu başlayınca bölümler eklenir ve oynatma bölüme girince sonuna sarılır (bir kez)', async () => {
    const { svc, playback, seeks, setPos } = setup({ body });
    const pb = { sourceUrl: `https://youtu.be/${ID}`, seekable: true, isPlaying: true, title: 'Video' };
    playback.current = pb;
    await svc.attach(pb);
    assert.strictEqual(pb.sponsor.length, 2);

    setPos(30); await svc.tick();
    assert.deepStrictEqual(seeks, []);
    setPos(61); await svc.tick();
    assert.deepStrictEqual(seeks, [90]);
    await svc.tick();
    assert.deepStrictEqual(seeks, [90], 'aynı bölüm tekrar atlanmaz');
    setPos(89); await svc.tick();
    assert.deepStrictEqual(seeks, [90], 'bölümün son 2 sn\'sinde sarılmaz');
    setPos(305); await svc.tick();
    assert.deepStrictEqual(seeks, [90, 320]);

    pb.isPlaying = false;
    pb.sponsorDone = [];
    setPos(65); await svc.tick();
    assert.deepStrictEqual(seeks, [90, 320], 'duraklatılmışken sarılmaz');
});

test('atlanmayan durumlar: ayar kapalı, YouTube değil, canlı yayın, ağ hatası, 404, başka video açıldı', async () => {
    const off = setup({ enabled: false, body });
    const pb1 = { sourceUrl: `https://youtu.be/${ID}`, seekable: true, isPlaying: true };
    off.playback.current = pb1;
    await off.svc.attach(pb1);
    assert.strictEqual(pb1.sponsor, undefined);
    assert.strictEqual(off.requests.length, 0, 'ayar kapalıyken istek atılmaz');

    const s = setup({ body });
    const local = { sourceUrl: 'C:\\Filmler\\a.mkv', seekable: true };
    s.playback.current = local;
    await s.svc.attach(local);
    const live = { sourceUrl: `https://www.youtube.com/watch?v=${ID}`, seekable: false };
    s.playback.current = live;
    await s.svc.attach(live);
    assert.strictEqual(s.requests.length, 0, 'yerel dosya ve canlı yayın için istek atılmaz');

    const net = setup({ fail: true });
    const pb2 = { sourceUrl: `https://youtu.be/${ID}`, seekable: true };
    net.playback.current = pb2;
    await net.svc.attach(pb2);
    assert.deepStrictEqual(pb2.sponsor, []);
    await net.svc.segments(ID);
    assert.strictEqual(net.requests.length, 2, 'ağ hatası önbelleğe alınmaz');

    const none = setup({ status: 404 });
    assert.deepStrictEqual(await none.svc.segments(ID), []);

    const race = setup({ body });
    const old = { sourceUrl: `https://youtu.be/${ID}`, seekable: true };
    race.playback.current = { title: 'yeni' };
    await race.svc.attach(old);
    assert.strictEqual(old.sponsor, undefined, 'arada başka video açıldıysa eklenmez');
});
