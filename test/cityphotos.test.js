/**
 * Şehrin fotoğrafları (src/CityPhotos.js): seçim, künye, önbellek. İnternete çıkılmaz (sahte fetch).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CityPhotos, pick, plain, niceTitle, slug, searches, fold, sameKey, cityPattern, turkeyPattern, placeList, placePattern } = require('../src/CityPhotos');

const page = (title, o = {}) => ({
    title: `File:${title}`, index: o.index || 1,
    imageinfo: [{
        mime: o.mime || 'image/jpeg', width: o.w || 4000, height: o.h || 2600, thumburl: `https://upload.example/${encodeURIComponent(title)}`,
        extmetadata: {
            LicenseShortName: { value: o.license === undefined ? 'CC BY-SA 4.0' : o.license },
            Artist: { value: o.artist || '<a href="//commons.wikimedia.org/wiki/User:Ayse">Ayşe</a>' },
            ImageDescription: { value: o.desc || '' },
            Assessments: { value: o.assess || '' }
        }
    }]
});

test('yardımcılar: HTML temizleme, başlık, klasör adı', () => {
    assert.strictEqual(plain('<a href="x">Ali &amp; Veli</a>&nbsp; '), 'Ali & Veli');
    assert.strictEqual(niceTitle('File:Çanakkale_Martıları.jpg'), 'Çanakkale Martıları');
    assert.strictEqual(niceTitle('File:Kordon DSC_0123.jpg'), 'Kordon');
    assert.strictEqual(slug('Çanakkale'), 'canakkale');
    assert.strictEqual(slug('İzmir / Karşıyaka'), 'izmir-karsiyaka');
});

test('seçim: harita, otel, yemek, dikey, küçük ve lisanssız elenir; manzara ve "kaliteli" öne çıkar', () => {
    const chosen = pick([
        page('Çanakkale merkez 2020.jpg', { index: 1 }),
        page('Çanakkale haritası.jpg', { index: 2 }),
        page('Çanakkale - Özel Çorba Salonu.jpg', { index: 3 }),
        page('Kervansaray Hotel lobby.jpg', { index: 4 }),
        page('Dikey kule.jpg', { w: 2000, h: 3000, index: 5 }),
        page('Küçük.jpg', { w: 900, h: 600, index: 6 }),
        page('Lisanssız.jpg', { license: '', index: 7 }),
        page('Logo.png', { mime: 'image/png', index: 8 }),
        page('Saros günbatımı.jpg', { index: 9 }),
        page('Kale.jpg', { assess: 'quality', index: 10 }),
        page('Cat in Çanakkale.jpg', { index: 11 })
    ]);
    assert.deepStrictEqual(chosen.map(c => c.title), ['Kale', 'Saros günbatımı', 'Çanakkale merkez 2020']);
    assert.strictEqual(chosen[0].credit, 'Kale  ·  Foto: Ayşe  ·  CC BY-SA 4.0  ·  Wikimedia Commons');
});

function setup(t, pages) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-sehirfoto-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const urls = [], downloads = [];
    let now = 1_000_000;
    const cp = new CityPhotos({
        dir,
        fetchJson: async (u) => { urls.push(u); return { query: { pages } }; },
        fetchBuffer: async (u) => { downloads.push(u); return Buffer.alloc(30000, 1); },
        now: () => now,
        gap: 0,
        logger: { info() { }, warn() { }, success() { } }
    });
    return { dir, cp, urls, downloads, advance: (ms) => { now += ms; } };
}

test('ilk açılışta indirilir ve saklanır; ikinci seferde internete çıkılmaz; bir ay sonra liste yenilenir, inmiş fotoğraf yeniden inmez', async (t) => {
    const { dir, cp, urls, downloads, advance } = setup(t, [page('Çanakkale Boğaz manzarası.jpg'), page('Çanakkale Kordon.jpg')]);
    const searchCount = searches('Çanakkale').reduce((n, g) => n + g.queries.length, 0);
    const got = await cp.get('Çanakkale');
    assert.strictEqual(got.length, 2);
    assert.ok(got.every(g => g.file.startsWith(path.join(dir, 'canakkale')) && fs.existsSync(g.file)));
    assert.match(got[0].credit, /Wikimedia Commons$/);
    assert.strictEqual(urls.length, searchCount);
    assert.strictEqual(new URL(urls[0]).searchParams.get('gsrsearch'), 'Çanakkale filetype:bitmap');
    assert.strictEqual(downloads.length, 2, 'aynı fotoğraf iki grupta da çıksa bir kez iner');

    await cp.get('Çanakkale');
    assert.strictEqual(urls.length, searchCount, 'önbellekten');

    advance(8 * 24 * 3600 * 1000);
    await cp.get('Çanakkale');
    assert.strictEqual(urls.length, searchCount, 'bir hafta sonra hâlâ önbellekten');

    advance(25 * 24 * 3600 * 1000);
    const again = await cp.get('Çanakkale');
    assert.strictEqual(again.length, 2, 'eskiler hemen döner');
    await cp.running.get('Çanakkale');
    assert.strictEqual(urls.length, 2 * searchCount, 'arka planda yenilendi');
    assert.strictEqual(downloads.length, 2, 'aynı fotoğraflar yeniden indirilmedi');
    assert.deepStrictEqual((await cp.get('Çanakkale')).map(g => g.file), got.map(g => g.file), 'dosyalar aynı');
});

test('eski adlı dosyalar (foto_01.jpg) indirilmeden yeni adlarına taşınır; listeden çıkanlar silinir', async (t) => {
    const { cp, downloads } = setup(t, [page('Çanakkale Kordon.jpg')]);
    const dir = cp.folder('Çanakkale');
    fs.mkdirSync(dir, { recursive: true });
    const url = 'https://upload.example/' + encodeURIComponent('Çanakkale Kordon.jpg');
    fs.writeFileSync(path.join(dir, 'foto_01.jpg'), Buffer.alloc(30000, 7));
    fs.writeFileSync(path.join(dir, 'foto_02.jpg'), Buffer.alloc(30000, 8));
    fs.writeFileSync(path.join(dir, 'liste.json'), JSON.stringify({ version: 1, city: 'Çanakkale', at: 1, items: [
        { file: 'foto_01.jpg', credit: 'k', source: url }, { file: 'foto_02.jpg', credit: 'x', source: 'https://upload.example/eski.jpg' }
    ] }));
    await cp.get('Çanakkale');
    await cp.running.get('Çanakkale');
    assert.strictEqual(downloads.length, 0, 'internetten inmedi');
    const got = cp.cached('Çanakkale');
    assert.strictEqual(got.length, 1);
    assert.strictEqual(fs.readFileSync(got[0].file)[0], 7, 'eski dosyanın içeriği');
    assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.jpg')), [path.basename(got[0].file)], 'eskiler silindi');
});

test('internet yoksa boş döner, hata fırlatmaz; şehir boşsa hiç sorulmaz', async (t) => {
    const { cp, urls } = setup(t, []);
    cp.fetchJson = async () => { throw new Error('ağ yok'); };
    assert.deepStrictEqual(await cp.get('Çanakkale'), []);
    assert.deepStrictEqual(await cp.get('  '), []);
    assert.strictEqual(urls.length, 0);
});

test('aramalar: şehir grubu (adı, manzara, panorama, sahil) ve köy / kırsal grubu', () => {
    const [city, rural] = searches('Çanakkale');
    assert.strictEqual(city.group, 'sehir');
    assert.strictEqual(rural.group, 'kirsal');
    assert.ok(city.max >= 30, 'şehirden en az 30 fotoğraf');
    assert.ok(rural.max >= 15);
    assert.ok(city.queries.every(q => q.includes('Çanakkale')));
    assert.ok(rural.queries.some(q => /köy/.test(q)) && rural.queries.some(q => /village/i.test(q)));
});

test('yardımcılar: Türkçe sadeleştirme, seri fotoğraflar tek, şehir ve Türkiye şartı', () => {
    assert.strictEqual(fold('ÇANAKKALE Şehri'), 'canakkale sehri');
    assert.strictEqual(sameKey('1915 Çanakkale Bridge 20220327 (cropped)'), sameKey('1915 Çanakkale Bridge (4)'));
    assert.strictEqual(sameKey('Fountains in Çanakkale 01'), sameKey('Fountain in Çanakkale 02'));
    assert.ok(cityPattern('İzmir / Karşıyaka').test('karsiyaka sahili'));
    assert.ok(!cityPattern('Çanakkale').test('bakirkoy sahil'));
    const tr = turkeyPattern('Çanakkale');
    assert.ok(tr.test('a wheat field in yenikoy, saimbeyli'));
    assert.ok(tr.test('hidirbey village (turkey)'));
    assert.ok(!tr.test('dulmen, kirchspiel, erdbeerfeld'));
});

test('seçim: böcek, yangın, kitabe, düğün elenir; "Arıburnu" gibi adlar kalır', () => {
    const chosen = pick([
        page('Panorama Uçamayan arı Çanakkale Merkez.jpg'), page('Wildfire in Çanakkale Province.jpg'),
        page('Armenian inscription.jpg'), page('Düğün fotoğrafı.jpg'), page('Arıburnu koyu.jpg')
    ]);
    assert.deepStrictEqual(chosen.map(c => c.title), ['Arıburnu koyu']);
});

test('iki grup: başka şehrin "sahil"i ve yurt dışının tarlası elenir, seri fotoğraf bir kez; sırayla karışık', async (t) => {
    const cityPages = [
        page('1915 Çanakkale Bridge 20220327.jpg', { index: 1 }), page('1915 Çanakkale Bridge (4).jpg', { index: 2 }),
        page('Bakırköy sahil station.jpg', { index: 3 }), page('Kordon.jpg', { desc: 'Çanakkale kordon boyu', index: 4 }),
        page('Saros günbatımı.jpg', { desc: 'Saros Körfezi, Çanakkale', index: 5 })
    ];
    const ruralPages = [
        page('Dülmen, Kirchspiel, Erdbeerfeld.jpg', { index: 1 }), page('Adatepe Köyü.jpg', { index: 2 }),
        page('Hidirbey village (Turkey).jpg', { index: 3 })
    ];
    const { cp, downloads } = setup(t, []);
    const ruralQ = new Set(searches('Çanakkale')[1].queries);
    cp.fetchJson = async (u) => ({ query: { pages: ruralQ.has(new URL(u).searchParams.get('gsrsearch').replace(/ filetype:bitmap$/, '')) ? ruralPages : cityPages } });
    const got = await cp.get('Çanakkale');
    const titles = got.map(g => g.credit.split('  ·  ')[0]);
    assert.ok(!titles.some(x => /Bakırköy|Dülmen/.test(x)), titles.join(', '));
    assert.strictEqual(titles.filter(x => /Bridge/.test(x)).length, 1, 'köprü serisi bir kez');
    assert.strictEqual(got.length, 5);
    assert.strictEqual(downloads.length, 5);
    const meta = JSON.parse(fs.readFileSync(path.join(cp.folder('Çanakkale'), 'liste.json'), 'utf8'));
    assert.deepStrictEqual(meta.items.map(x => x.group), ['sehir', 'sehir', 'kirsal', 'sehir', 'kirsal']);
    assert.strictEqual(meta.version, 3);
});

test('eski biçimdeki liste (tek arama, sürümsüz) hemen yenilenir; eskiler beklerken gösterilir', async (t) => {
    const { cp, urls } = setup(t, [page('Çanakkale Kordon.jpg')]);
    const dir = cp.folder('Çanakkale');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'foto_01.jpg'), Buffer.alloc(30000, 2));
    fs.writeFileSync(path.join(dir, 'liste.json'), JSON.stringify({ city: 'Çanakkale', at: 1_000_000, items: [{ file: 'foto_01.jpg', credit: 'eski' }] }));
    assert.strictEqual(cp.stale('Çanakkale'), true);
    const got = await cp.get('Çanakkale');
    assert.strictEqual(got[0].credit, 'eski');
    await cp.running.get('Çanakkale');
    assert.ok(urls.length > 0);
    assert.strictEqual(cp.stale('Çanakkale'), false);
});

test('yakındaki yerler: virgülle ayrılır, aynısı bir kez; adı tam kelime olarak aranır', () => {
    assert.deepStrictEqual(placeList(' Yenice,  Çan ;Torhasan,yenice,, x '), ['Yenice', 'Çan', 'Torhasan']);
    assert.deepStrictEqual(placeList(''), []);
    const can = placePattern('Çan');
    assert.ok(can.test(fold('17400 Sameteli-Çan-Çanakkale')));
    assert.ok(!can.test(fold('Çanakkale Kordon')), '"Çanakkale" içindeki "Çan" sayılmaz');
    assert.ok(placePattern('Kaz Dağı').test(fold('Kaz Dağı manzarası')));
});

test('yakındaki yerler: kendi kategorisi ve alt kategorileri, adıyla aramalar; başka ilin aynı adlı yeri elenir', async (t) => {
    const { cp, downloads } = setup(t, []);
    const asked = [];
    const series = Array.from({ length: 7 }, (_, n) => page(`17400 Sameteli-Çan-Çanakkale, Turkey - panoramio (${n + 1}).jpg`, { w: 2560, h: 1920 }));
    cp.fetchJson = async (u) => {
        const q = Object.fromEntries(new URL(u).searchParams);
        asked.push(q);
        if (q.list === 'categorymembers') {
            const cats = {
                'Category:Çan': { parents: ['Category:Districts of Çanakkale Province'], subcats: ['Category:Sameteli'] },
                // Yalnız adıyla bulunan "Yenice" kategorisi başka ilin: kullanılmaz
                'Category:Yenice': { parents: ['Category:Districts of Karabük Province'], subcats: [] }
            };
            const c = cats[q.cmtitle];
            if (!c) return { query: { pages: [{ title: q.titles, missing: true }], categorymembers: [] } };
            return { query: { pages: [{ title: q.titles, categories: c.parents.map(title => ({ title })) }], categorymembers: c.subcats.map(title => ({ title })) } };
        }
        if (q.generator === 'categorymembers') {
            const files = {
                'Category:Çan': [page('Keçiağılı Mahallesi.JPG', { w: 3648, h: 2736 }), page('Çanakkale location Çan.svg', { mime: 'image/svg+xml' })],
                'Category:Sameteli': series,
                'Category:Yenice': [page('Karabük Yenice çarşı.jpg')]
            };
            return { query: { pages: files[q.gcmtitle] || [] } };
        }
        const text = (q.gsrsearch || '').replace(/ filetype:bitmap$/, '');
        if (/Yenice/.test(text)) {
            return { query: { pages: [
                page('17550 Hıdırlar-Yenice-Çanakkale, Turkey - panoramio.jpg', { w: 2048, h: 1536 }),
                page('Fatih, 33400 Yenice-Tarsus-Mersin, Turkey - panoramio.jpg'),
                page('Ankara Yenice Sokak.jpg')
            ] } };
        }
        if (/Çan/.test(text) && !/^Çanakkale/.test(text)) {
            // Açıklamasında Çan geçen müze eseri: fotoğrafın adında yer yok
            return { query: { pages: [page('Altıkulaç Sarcophagus.jpg', { desc: 'Found in Çan, Çanakkale', assess: 'quality' })] } };
        }
        return { query: { pages: text === 'Çanakkale' ? [page('Çanakkale Kordon.jpg'), page('Çanakkale Saat Kulesi.jpg'), page('Çanakkale Boğaz manzarası.jpg')] : [] } };
    };
    const got = await cp.get('Çanakkale', { places: 'Yenice, Çan, Torhasan' });
    const meta = JSON.parse(fs.readFileSync(path.join(cp.folder('Çanakkale'), 'liste.json'), 'utf8'));
    const near = meta.items.filter(x => x.group === 'yakin').map(x => x.credit.split('  ·  ')[0]);
    assert.ok(near.includes('17550 Hıdırlar-Yenice-Çanakkale, Turkey - panoramio'));
    assert.ok(near.includes('Keçiağılı Mahallesi'), 'ilçenin kategorisinden');
    assert.ok(!near.some(x => /Tarsus|Ankara|Karabük|Sarcophagus|location/.test(x)), near.join(', '));
    assert.strictEqual(near.filter(x => /Sameteli/.test(x)).length, 4, 'aynı yerin serisinden en fazla 4');
    assert.deepStrictEqual(meta.places, ['Yenice', 'Çan', 'Torhasan']);
    // Sıra: 2 şehir, 1 yakındaki yer…
    assert.deepStrictEqual(meta.items.slice(0, 3).map(x => x.group), ['sehir', 'sehir', 'yakin']);
    assert.strictEqual(got.length, downloads.length);
    // Torhasan: hem "Torhasan, Çanakkale" hem "Torhasan" kategorisi sorulur (yoklar)
    assert.ok(asked.some(q => q.cmtitle === 'Category:Torhasan, Çanakkale') && asked.some(q => q.cmtitle === 'Category:Torhasan'));
    // Yerler değişince liste yenilenir; aynıyken yenilenmez
    assert.strictEqual(cp.stale('Çanakkale', 'Yenice, Çan, Torhasan'), false);
    assert.strictEqual(cp.stale('Çanakkale', 'Yenice'), true);
    assert.strictEqual(cp.stale('Çanakkale'), true);
});

test('Commons "çok fazla istek" (429) derse bekleyip yeniden dener', async (t) => {
    const { cp } = setup(t, []);
    cp.retryMs = 1;
    let calls = 0;
    cp.fetchJson = async () => { if (++calls < 3) throw new Error('HTTP 429'); return { query: { pages: [page('Çanakkale Kordon.jpg')] } }; };
    const pages = await cp.search('Çanakkale');
    assert.strictEqual(pages.length, 1);
    assert.strictEqual(calls, 3);
    cp.fetchJson = async () => { throw new Error('HTTP 500'); };
    await assert.rejects(cp.search('Çanakkale'), /500/);
});

test('başka illerin köyleri yalnız fotoğraf azsa eklenir', async (t) => {
    const run = async (count) => {
        const { cp } = setup(t, []);
        const names = 'Kordon Liman Kale Kilitbahir Truva Assos Bozcaada Gelibolu Saros Eceabat Lapseki Biga Ezine Bayramic Umurbey Intepe Guzelyali Kepez Dardanos Kumkale Seddulbahir Anzak Conkbayiri Behramkale'.split(' ');
        const city = names.slice(0, count).map(n => page(`${n} Çanakkale.jpg`));
        const rural = [page('Hidirbey village (Turkey).jpg'), page('Adatepe Köyü, Çanakkale.jpg')];
        const ruralQ = new Set(searches('Çanakkale')[1].queries);
        cp.fetchJson = async (u) => ({ query: { pages: ruralQ.has(new URL(u).searchParams.get('gsrsearch').replace(/ filetype:bitmap$/, '')) ? rural : city } });
        return (await cp.get('Çanakkale')).map(g => g.credit).join('\n');
    };
    const many = await run(24);
    assert.ok(/Adatepe/.test(many) && !/Hidirbey/.test(many), 'şehrin köyü kalır, Hatay\'ın köyü girmez');
    assert.match(await run(3), /Hidirbey/);
});
