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
