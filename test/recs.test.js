// Öneriler (TMDB): dosya adından film tanıma, eşleştirme, kütüphane ve öneri sıralaması.
// TMDB'ye gerçekten bağlanılmaz: sahte bir fetch ile yanıtlar taklit edilir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tmdb, parseName } = require('../src/Tmdb');
const { Recommender } = require('../src/Recommender');

test('dosya adından film / dizi adı (film sitesi ve torrent adları)', () => {
    const p = (f) => { const r = parseName(f); return [r.title, r.type, r.year, r.season, r.episode, r.alt].join('|'); };
    assert.equal(p('Küçük Kadınlar izle _ Hdfilmcehennemi _ Film izle _ HD Film izle.mp4'), 'Küçük Kadınlar|movie|0|0|0|');
    assert.equal(p('Apex (Apex) izle - DizipalX _ Dizipal.mp4'), 'Apex|movie|0|0|0|');
    assert.equal(p('Bıçaklar Çekildi (Knives Out) izle - DizipalX _ Dizipal.mp4'), 'Bıçaklar Çekildi|movie|0|0|0|Knives Out');
    assert.equal(p('Interstellar.2014.1080p.BluRay.x264.mkv'), 'Interstellar|movie|2014|0|0|');
    assert.equal(p('2001.A.Space.Odyssey.1968.720p.mkv'), '2001 A Space Odyssey|movie|1968|0|0|');
    assert.equal(p('Dizipal Mr. Robot 1.Sezon 3.Bölüm izle _ Türkçe Dublaj & Altyazılı.mp4'), 'Mr Robot|tv|0|1|3|');
    assert.equal(p('Better Call Saul 4. Sezon 3. Bölüm izle Dizigom.mp4'), 'Better Call Saul|tv|0|4|3|');
    assert.equal(p('Pluribus.S01E03.1080p.WEB-DL.mkv'), 'Pluribus|tv|0|1|3|');
    assert.equal(p('Hayrettin ile Kaos Show - 2.Sezon 1.Bölüm _ Kaos Devam Ediyor.mp4'), 'Hayrettin ile Kaos Show|tv|0|2|1|');
    assert.equal(p('30 Dakikada Bahar 57. Bölüm.mp4'), '30 Dakikada Bahar|tv|0|1|57|');
});

/** Sahte TMDB: arama, ayrıntı, keşif */
function fakeTmdb(calls = []) {
    const movies = {
        1: { id: 1, title: 'Küçük Kadınlar', original_title: 'Little Women', release_date: '2019-12-25', runtime: 135, vote_average: 7.8, vote_count: 9000, genres: [{ id: 18, name: 'Dram' }, { id: 10749, name: 'Romantik' }], original_language: 'en' },
        2: { id: 2, title: 'Küçük Kadınlar', original_title: 'Little Women', release_date: '1994-12-21', runtime: 115, vote_average: 7.3, vote_count: 1500, genres: [{ id: 18, name: 'Dram' }], original_language: 'en' },
        3: { id: 3, title: 'Interstellar', original_title: 'Interstellar', release_date: '2014-11-05', runtime: 169, vote_average: 8.4, vote_count: 35000, genres: [{ id: 878, name: 'Bilim Kurgu' }], original_language: 'en' },
        4: { id: 4, title: 'Gelecekten Bir Gün', original_title: 'Arrival', release_date: '2016-11-10', runtime: 116, vote_average: 7.6, vote_count: 18000, genres: [{ id: 878, name: 'Bilim Kurgu' }], original_language: 'en' },
        5: { id: 5, title: 'Hababam Sınıfı', original_title: 'Hababam Sınıfı', release_date: '1975-01-01', runtime: 87, vote_average: 8.8, vote_count: 900, genres: [{ id: 35, name: 'Komedi' }], original_language: 'tr' }
    };
    const recs = { 3: [4, 1], 1: [2, 4] };
    const body = (u) => {
        const url = new URL(u);
        const p = url.pathname.replace(/^\/3/, '');
        if (p === '/authentication') return { success: true };
        if (p === '/search/movie') {
            const q = url.searchParams.get('query').toLowerCase();
            const res = Object.values(movies).filter(m => m.title.toLowerCase() === q || m.original_title.toLowerCase() === q);
            return { results: res.map(m => ({ ...m, genre_ids: m.genres.map(g => g.id), genres: undefined })) };
        }
        if (p === '/search/tv') return { results: [] };
        let m = /^\/movie\/(\d+)$/.exec(p);
        if (m) {
            const mv = movies[m[1]];
            if (!mv) return null;
            return { ...mv, videos: { results: [{ site: 'YouTube', type: 'Trailer', key: 'yt' + mv.id, iso_639_1: 'tr', name: 'Fragman' }] },
                'watch/providers': { results: { TR: { flatrate: [{ provider_id: 8, provider_name: 'Netflix', logo_path: '/n.png' }] } } },
                recommendations: { results: (recs[mv.id] || []).map(id => ({ ...movies[id], genre_ids: movies[id].genres.map(g => g.id), genres: undefined })) } };
        }
        if (p === '/discover/movie') return { total_pages: 3, results: [3, 4, 5].map(id => ({ ...movies[id], genre_ids: movies[id].genres.map(g => g.id), genres: undefined })) };
        return null;
    };
    return async (u, opts) => {
        calls.push({ url: u, headers: opts.headers });
        const b = body(u);
        return { ok: !!b, status: b ? 200 : 404, json: async () => b };
    };
}

test('eşleştirme: aynı adlı filmlerden süresi tutan seçilir; sonuç önbellekte', async () => {
    const calls = [];
    const t = new Tmdb({ key: () => 'a'.repeat(32), fetchImpl: fakeTmdb(calls), cacheFile: null });
    const m = await t.match({ title: 'Küçük Kadınlar', duration: 115 * 60 + 20 });
    assert.equal(m.id, 2);                       // 1994 (115 dk), en popüler olan 2019 değil
    assert.equal(m.trailer.key, 'yt2');
    assert.deepEqual(m.providers.map(p => p.name), ['Netflix']);
    assert.ok(calls[0].url.includes('api_key='));
    const n = calls.length;
    await t.match({ title: 'Küçük Kadınlar', duration: 115 * 60 + 20 });
    assert.equal(calls.length, n);               // ikinci kez TMDB'ye gidilmez
    assert.equal(await t.match({ title: 'Böyle Bir Film Yok' }), null);
    // v4 jetonu: anahtar adreste değil başlıkta gider
    const c2 = [];
    await new Tmdb({ key: () => 'eyJ' + 'x'.repeat(40), fetchImpl: fakeTmdb(c2), cacheFile: null }).check();
    assert.ok(!c2[0].url.includes('api_key') && /^Bearer eyJ/.test(c2[0].headers.Authorization));
});

test('kütüphane, izleme günlüğü ve öneriler', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-recs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const big = (name, mb = 120) => { const f = path.join(dir, name); fs.writeFileSync(f, ''); fs.truncateSync(f, mb * 1024 * 1024); return f; };
    const inter = big('Interstellar.2014.1080p.mkv');
    const arr = big('Arrival (Gelecekten Bir Gün) izle - Dizipal.mp4');
    big('kisa_video.mp4', 5);                    // küçük dosya: film sayılmaz
    big('Hiç Olmayan Film izle _ Site.mp4');     // TMDB'de yok: "tanınmayan"
    const tmdb = new Tmdb({ key: () => 'a'.repeat(32), fetchImpl: fakeTmdb(), cacheFile: null });
    const rec = new Recommender({ tmdb, folders: () => [dir], watchFile: null });

    const lib = await rec.library();
    assert.deepEqual(lib.items.map(i => i.title).sort(), ['Gelecekten Bir Gün', 'Interstellar']);
    assert.equal(lib.unknown.length, 1);
    const i = lib.items.find(x => x.tmdb.id === 3);
    assert.equal(i.play.path, inter);
    assert.equal(i.runtime, 169);

    // Interstellar izlendi → "Sana göre": benzerleri, bilgisayarda olan (Arrival) işaretli ve önde
    assert.equal(rec.noteProgress({ key: inter, title: 'Interstellar', pos: 100 }), false); // 10 dk'dan az
    rec.noteProgress({ key: inter, title: 'Interstellar', pos: 169 * 60, duration: 169 * 60, finished: true });
    const fy = await rec.forYou();
    assert.equal(fy.seeds[0].id, 3);
    assert.equal(fy.items[0].id, 4);
    assert.equal(fy.items[0].local.path, arr);
    assert.deepEqual(fy.items[0].because, ['Interstellar']);

    // Bu akşam: bilim kurgu → bilgisayardaki izlenmemiş film (Arrival); izlenen Interstellar önerilmez
    const tn = await rec.tonight({ mood: 'bilimkurgu' });
    assert.deepEqual(tn.local.map(x => x.tmdb.id), [4]);
    assert.ok(!tn.remote.some(x => x.id === 3 || x.id === 4));
    assert.ok(tn.remote.some(x => x.id === 5));
    // Süre sınırı: 2 saatten kısa
    assert.deepEqual((await rec.tonight({ mood: 'bilimkurgu', max: 100, onlyLocal: true })).local, []);

    // Ayrıntı: fragman ve bilgisayarda var mı
    const d = await rec.title('movie', 4);
    assert.equal(d.trailer.key, 'yt4');
    assert.equal(d.local.path, arr);
});
