/**
 * Oynarken bölümler: liste sadeleştirme, dosya / YouTube kaynağı, önbellek, arada başka video açılması.
 * ffprobe ve yt-dlp sahtedir: dosya okunmaz, YouTube'a istek atılmaz, TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const { ChapterService, normalizeChapters } = require('../src/services/ChapterService');

const ID = 'dQw4w9WgXcQ';
const quiet = { info() {}, warn() {}, error() {}, success() {} };

test('bölüm listesi: sıralı, tam saniye, aynı yerde başlayan tek, adsıza numara, tek bölüm yok sayılır', () => {
    assert.deepStrictEqual(normalizeChapters([
        { start_time: 125.6, end_time: 300, title: '  Kurulum   adımları ' },
        { start_time: 0, title: 'Giriş' },
        { start_time: 126.2, title: 'Aynı yer' },
        { start: 300, title: '' }
    ]), [
        { start: 0, title: 'Giriş' },
        { start: 126, title: 'Kurulum adımları' },
        { start: 300, title: 'Bölüm 4' }
    ]);
    assert.deepStrictEqual(normalizeChapters([{ start_time: 0, title: 'Tek' }]), []);
    assert.deepStrictEqual(normalizeChapters(null), []);
});

function setup({ probe, chapters } = {}) {
    const calls = { probe: [], yt: [] };
    const playback = { current: null };
    const svc = new ChapterService({
        playback,
        probe: async (f) => { calls.probe.push(f); return probe ? probe(f) : { chapters: [] }; },
        extractor: { chapters: async (u) => { calls.yt.push(u); return chapters ? chapters(u) : []; } },
        exists: (f) => f.startsWith('C:\\'),
        logger: quiet
    });
    const start = (info) => { const pb = { seekable: true, title: 'Video', ...info }; playback.current = pb; return pb; };
    return { svc, calls, playback, start };
}

test('bilgisayardaki dosya: ffprobe bölümleri', async () => {
    const { svc, calls, start } = setup({ probe: () => ({ chapters: [{ start: 0, title: 'A' }, { start: 600, title: 'B' }] }) });
    const pb = start({ resumeKey: 'C:\\Filmler\\film.mkv' });
    await svc.attach(pb);
    assert.deepStrictEqual(pb.chapters, [{ start: 0, title: 'A' }, { start: 600, title: 'B' }]);
    assert.deepStrictEqual(calls.probe, ['C:\\Filmler\\film.mkv']);
    assert.strictEqual(calls.yt.length, 0);
});

test('YouTube: yt-dlp bölümleri (kısa adres de olsa), aynı video yeniden başlayınca hemen hazır', async () => {
    const { svc, calls, start } = setup({ chapters: () => [{ start_time: 0, title: 'Giriş' }, { start_time: 95.2, title: 'Asıl konu' }] });
    const pb = start({ resumeKey: `https://youtu.be/${ID}`, sourceUrl: `https://youtu.be/${ID}` });
    await svc.attach(pb);
    assert.deepStrictEqual(pb.chapters.map(c => c.start), [0, 95]);
    assert.deepStrictEqual(calls.yt, [`https://www.youtube.com/watch?v=${ID}`]);
    // Dakikaya git: aynı video yeni oynatma kaydıyla başlar, bölümler beklemeden (eşzamanlı) eklenir
    const again = start({ resumeKey: `https://youtu.be/${ID}`, sourceUrl: `https://youtu.be/${ID}` });
    svc.attach(again);
    assert.strictEqual(again.chapters.length, 2);
    assert.strictEqual(calls.yt.length, 1);
});

test('bölüm yoksa, canlı yayınsa ya da hata olursa sessizce geçer; arada başka video açıldıysa yazmaz', async () => {
    const { svc, calls, start, playback } = setup({ chapters: () => { throw new Error('yt-dlp yok'); } });
    const live = start({ seekable: false, sourceUrl: `https://www.youtube.com/watch?v=${ID}` });
    await svc.attach(live);
    assert.strictEqual(live.chapters, undefined);
    assert.strictEqual(calls.yt.length, 0);

    const other = start({ resumeKey: 'https://example.com/film.mp4', sourceUrl: 'https://example.com/film.mp4' });
    await svc.attach(other);
    assert.deepStrictEqual(other.chapters, []);

    const broken = start({ sourceUrl: `https://www.youtube.com/watch?v=${ID}` });
    await svc.attach(broken);
    assert.strictEqual(broken.chapters, undefined);

    const s2 = setup({ probe: () => ({ chapters: [{ start: 0, title: 'A' }, { start: 60, title: 'B' }] }) });
    const first = s2.start({ resumeKey: 'C:\\a.mkv' });
    const p = s2.svc.attach(first);
    s2.start({ resumeKey: 'C:\\b.mkv' });          // ffprobe bitmeden başka dosya açıldı
    await p;
    assert.strictEqual(first.chapters, undefined);
    assert.ok(playback);
});
