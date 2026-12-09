/**
 * YouTube oynatma listesi / Mix linki: listenin kalanı izleme sırasına girer, şarkı bitince sıradaki
 * kısa geri sayımla açılır; elle başka bir şey açılınca listeden kalanlar çıkar.
 * yt-dlp ve TV sahtedir: ağa çıkılmaz, TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const { youtubeListId } = require('../src/YouTubeUrl');
const { QueueService } = require('../src/services/QueueService');
const { YouTubePlaylistService } = require('../src/services/YouTubePlaylistService');

const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const W = (id) => `https://www.youtube.com/watch?v=${id}`;
const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD';

function setup({ entries = [{ id: A, title: 'Şarkı A' }, { id: B, title: 'Şarkı B' }, { id: C, title: 'Şarkı C' }], fail } = {}) {
    let t = 1000;
    const casts = [];
    const fetched = [];
    const playback = { current: null, lastCast: { tvIp: '10.0.0.9', quality: 'auto' }, position: (pb) => pb.pos };
    const queue = new QueueService({
        playback, now: () => t, logger: quiet,
        cast: { cast: async (body) => { casts.push(body); return { success: true }; } }
    });
    const yt = new YouTubePlaylistService({
        playback, queue, logger: quiet,
        fetchList: async (u) => { fetched.push(u); if (fail) throw new Error('yt-dlp hata'); return entries; }
    });
    const start = (sourceUrl, extra = {}) => {
        playback.current = { startedAt: ++t, sourceUrl, isPlaying: true, seekable: true, duration: 200, pos: 0, ...extra };
        return playback.current;
    };
    return { queue, yt, playback, casts, fetched, start, tick: (ms) => { t += ms; } };
}

test('youtubeListId: Mix / oynatma listesi kimliği; liste yoksa ya da YouTube değilse null', () => {
    assert.strictEqual(youtubeListId(`${W(A)}&list=RDAAAAAAAAAAA&start_radio=1`), 'RDAAAAAAAAAAA');
    assert.strictEqual(youtubeListId('https://music.youtube.com/watch?v=AAAAAAAAAAA&list=PL123_abc-x'), 'PL123_abc-x');
    assert.strictEqual(youtubeListId('https://youtu.be/AAAAAAAAAAA?list=PLxyz'), 'PLxyz');
    assert.strictEqual(youtubeListId(W(A)), null);
    assert.strictEqual(youtubeListId('https://example.com/watch?v=AAAAAAAAAAA&list=PLxyz'), null);
    assert.strictEqual(youtubeListId(`${W(A)}&list=<script>`), null);
    assert.strictEqual(youtubeListId('bozuk'), null);
});

test('Mix linki açılınca çalan şarkıdan sonrakiler sıraya girer; bitince 5 sn sonra sıradaki açılır', async () => {
    const { queue, yt, casts, fetched, start, tick, playback } = setup();
    const pb = start(`${W(A)}&list=RDAAAAAAAAAAA&start_radio=1`);
    assert.strictEqual(await yt.onStarted(pb), 2);
    assert.deepStrictEqual(fetched, [`${W(A)}&list=RDAAAAAAAAAAA`]);
    assert.deepStrictEqual(queue.list().items.map(x => [x.videoUrl, x.title, x.from]),
        [[W(B), 'Şarkı B', 'RDAAAAAAAAAAA'], [W(C), 'Şarkı C', 'RDAAAAAAAAAAA']]);

    // Şarkı bitiyor (süre + 5 sn) → kısa geri sayım (5 sn), sonra B açılır, önceki ayarlar taşınır
    pb.pos = 206;
    await queue.tick();
    assert.strictEqual(queue.countdown(pb).inSec, 5);
    tick(5000);
    await queue.tick();
    assert.strictEqual(casts.length, 1);
    assert.strictEqual(casts[0].videoUrl, W(B));
    assert.strictEqual(casts[0].tvIp, '10.0.0.9');
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(C)]);

    // Sıradan açılan B (listesiz link) kalan listeyi silmez
    const pb2 = start(W(B));
    assert.strictEqual(await yt.onStarted(pb2, { fromQueue: true }), null);
    assert.strictEqual(queue.size(), 1);
    assert.strictEqual(playback.current, pb2);
});

test('elle eklenen kalır; yeni liste eskisinin yerine geçer; elle başka bir şey açılınca listeden kalanlar çıkar', async () => {
    const { queue, yt, start } = setup();
    queue.add({ videoUrl: W(D), title: 'Elle eklenen' });
    await yt.onStarted(start(`${W(A)}&list=PLbir`));
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(D), W(B), W(C)]);

    yt.fetchList = async () => [{ id: C, title: 'C' }, { id: A, title: 'A' }];
    await yt.onStarted(start(`${W(C)}&list=PLiki`));
    assert.deepStrictEqual(queue.list().items.map(x => [x.videoUrl, x.from]), [[W(D), undefined], [W(A), 'PLiki']]);

    await yt.onStarted(start('C:\\Filmler\\film.mkv'));
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(D)]);
    // Elle eklenen için bekleme süresi değişmez (20 sn)
    const pb = start(W(B), { pos: 300 });
    await queue.tick();
    assert.strictEqual(queue.countdown(pb).inSec, 20);
});

test('liste okunamazsa ya da okunurken başka yayın açıldıysa sıra değişmez', async () => {
    const bad = setup({ fail: true });
    assert.strictEqual(await bad.yt.onStarted(bad.start(`${W(A)}&list=RDx1`)), null);
    assert.strictEqual(bad.queue.size(), 0);

    const s = setup();
    const pb = s.start(`${W(A)}&list=RDx1`);
    s.yt.fetchList = async () => { s.start(W(D)); return [{ id: A, title: 'A' }, { id: B, title: 'B' }]; };
    assert.strictEqual(await s.yt.onStarted(pb), null);
    assert.strictEqual(s.queue.size(), 0);
});

test('çalan video listede yoksa listenin tamamı eklenir (çalan hariç)', async () => {
    const { queue, yt, start } = setup({ entries: [{ id: B, title: 'B' }, { id: C, title: 'C' }] });
    assert.strictEqual(await yt.onStarted(start(`${W(A)}&list=PLabc`)), 2);
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(B), W(C)]);
});

test('yalnız liste linki (playlist?list=…): ilk video çalar, ikinciden itibaren sıraya; yt-dlp yalnız ilkini çözer', async () => {
    const { MediaExtractor } = requireExtractor();
    const PL = 'https://www.youtube.com/playlist?list=PLsadece';
    assert.strictEqual(MediaExtractor.isPlaylistOnly(PL), true);
    assert.strictEqual(MediaExtractor.isPlaylistOnly(`${W(A)}&list=PLsadece`), false);
    assert.strictEqual(MediaExtractor.isPlaylistOnly(W(A)), false);

    const { queue, yt, fetched, start } = setup();
    assert.strictEqual(await yt.onStarted(start(PL)), 2);
    assert.deepStrictEqual(fetched, [PL]);
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(B), W(C)]);
});

test('Mix bitmez: listeden son şarkı sıradan açılınca Mix o şarkıdan devam eder, çalınanlar tekrar etmez', async () => {
    const { queue, yt, fetched, start } = setup({ entries: [{ id: A, title: 'A' }, { id: B, title: 'B' }] });
    await yt.onStarted(start(`${W(A)}&list=RDmix`));
    assert.deepStrictEqual(queue.list().items.map(x => x.videoUrl), [W(B)]);

    // B sıradan açılıyor (henüz sıradan çıkmamış olsa da) → Mix B'den okunur; A ve B tekrar edilmez
    yt.fetchList = async (u) => { fetched.push(u); return [{ id: B, title: 'B' }, { id: A, title: 'A' }, { id: C, title: 'C' }, { id: D, title: 'D' }]; };
    assert.strictEqual(await yt.onStarted(start(W(B)), { fromQueue: true }), 2);
    assert.strictEqual(fetched.pop(), `${W(B)}&list=RDmix`);
    assert.deepStrictEqual(queue.list().items.map(x => [x.videoUrl, x.from]), [[W(C), 'RDmix'], [W(D), 'RDmix']]);

    // Sırada liste şarkısı varken devam okunmaz
    const n = fetched.length;
    assert.strictEqual(await yt.onStarted(start(W(C)), { fromQueue: true }), null);
    assert.strictEqual(fetched.length, n);
});

test('normal oynatma listesi (PL…) sonunda durur; elle başka şey açıldıysa Mix devam etmez', async () => {
    const pl = setup({ entries: [{ id: A, title: 'A' }, { id: B, title: 'B' }] });
    await pl.yt.onStarted(pl.start(`${W(A)}&list=PLnormal`));
    assert.strictEqual(await pl.yt.onStarted(pl.start(W(B)), { fromQueue: true }), null);
    assert.strictEqual(pl.fetched.length, 1);

    const mix = setup({ entries: [{ id: A, title: 'A' }, { id: B, title: 'B' }] });
    await mix.yt.onStarted(mix.start(`${W(A)}&list=RDmix`));
    await mix.yt.onStarted(mix.start('C:\Filmler\film.mkv'));
    assert.strictEqual(mix.yt.active, null);
    assert.strictEqual(await mix.yt.onStarted(mix.start(W(B)), { fromQueue: true }), null);
});

test('sıradaki liste şarkısı bitime 60 sn kala bir kez önceden hazırlanır', async () => {
    const { yt, start, playback } = setup();
    const warmed = [];
    yt.warm = (u) => { warmed.push(u); };
    const pb = start(`${W(A)}&list=RDmix`, { duration: 200, pos: 100 });
    await yt.onStarted(pb);
    assert.strictEqual(yt.tick(), false);            // daha erken
    pb.pos = 145;
    assert.strictEqual(yt.tick(), true);
    assert.strictEqual(yt.tick(), false);            // aynı şarkı için bir kez
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(warmed, [W(B)]);
    // Sıradaki elle eklenmiş bir videoysa hazırlanmaz
    const s2 = setup();
    s2.yt.warm = () => assert.fail('hazırlanmamalı');
    s2.queue.add({ videoUrl: W(D), title: 'D' });
    s2.start(W(A), { pos: 190 });
    assert.strictEqual(s2.yt.tick(), false);
    assert.ok(playback);
});

test('önceden hazırlanan akış resolve() ile bir kez, yt-dlp beklenmeden kullanılır', async () => {
    const { MediaExtractor } = requireExtractor();
    const x = new MediaExtractor('C:\yok\yt-dlp.exe');
    let calls = 0;
    x._resolve = async (u, o) => { calls++; return { video: `v-${calls}`, h: o.maxHeight }; };
    const p = x.prefetch(W(A), { maxHeight: 1080 });
    assert.strictEqual(x.prefetch(W(A), { maxHeight: 1080 }), p);   // aynı iş tekrar başlamaz
    await p;
    assert.deepStrictEqual(await x.resolve(W(A), { maxHeight: 1080 }), { video: 'v-1', h: 1080 });
    assert.strictEqual(calls, 1);
    // Bir kez kullanılır; farklı kalite önbellekten gelmez
    assert.strictEqual((await x.resolve(W(A), { maxHeight: 1080 })).video, 'v-2');
    x.prefetch(W(B), { maxHeight: 720 });
    assert.strictEqual((await x.resolve(W(B), { maxHeight: 480 })).video, 'v-4');
    MediaExtractor._prefetch.clear();
});

function requireExtractor() {
    const M = require('../src/MediaExtractor');
    return { MediaExtractor: M.MediaExtractor || M };
}

test('EndWatch: süreyi geçince hemen; sona takılan konumda (VOD) bekleme süresi dolunca; geri sarılınca sıfırlanır', () => {
    const { EndWatch } = require('../src/services/EndWatch');
    let t = 0;
    const w = new EndWatch({ now: () => t, graceMs: 5000 });
    const pb = { startedAt: 1 };
    assert.strictEqual(w.reached(pb, 205, 200, 5), true);
    assert.strictEqual(w.reached(pb, 199, 200, 5), false);
    assert.strictEqual(w.reached(pb, 200, 200, 5), false);   // sona vardı: bekleniyor
    t = 4000; assert.strictEqual(w.reached(pb, 200, 200, 5), false);
    t = 5000; assert.strictEqual(w.reached(pb, 200, 200, 5), true);
    w.reached(pb, 150, 200, 5);                                // geri sarıldı
    t = 6000; assert.strictEqual(w.reached(pb, 200, 200, 5), false);
    // Başka yayın: önceki bekleme taşınmaz
    t = 20000; assert.strictEqual(w.reached({ startedAt: 2 }, 200, 200, 5), false);
    // Jenerik (pay 0): varınca hemen
    assert.strictEqual(w.reached(pb, 180, 180, 0), true);
});

test('sıra: VOD\'da konum şarkının süresinde kalsa da şarkı bitince sıradaki açılır', async () => {
    const { queue, yt, casts, start, tick } = setup();
    const pb = start(`${W(A)}&list=RDAAAAAAAAAAA`, { duration: 193, pos: 193 });
    await yt.onStarted(pb);
    await queue.tick();                       // sona vardı (konum 193'te takılı)
    assert.strictEqual(queue.countdown(pb), null);
    tick(5000);
    await queue.tick();                       // 5 sn geçti → bitti, kısa geri sayım
    assert.strictEqual(queue.countdown(pb).inSec, 5);
    tick(5000);
    await queue.tick();
    assert.strictEqual(casts.length, 1);
    assert.strictEqual(casts[0].videoUrl, W(B));
});
