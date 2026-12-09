/**
 * Şehrin fotoğrafları (src/CityPhotos.js): seçim, künye, önbellek. İnternete çıkılmaz (sahte fetch).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CityPhotos, pick, plain, niceTitle, slug, searches, fold, sameKey, cityPattern, turkeyPattern } = require('../src/CityPhotos');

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
        logger: { info() { }, warn() { }, success() { } }
    });
    return { dir, cp, urls, downloads, advance: (ms) => { now += ms; } };
}

test('ilk açılışta indirilir ve saklanır; ikinci seferde internete çıkılmaz; bir hafta sonra yenilenir', async (t) => {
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
    const again = await cp.get('Çanakkale');
    assert.strictEqual(again.length, 2, 'eskiler hemen döner');
    await cp.running.get('Çanakkale');
    assert.strictEqual(urls.length, 2 * searchCount, 'arka planda yenilendi');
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
    assert.strictEqual(meta.version, 2);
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
