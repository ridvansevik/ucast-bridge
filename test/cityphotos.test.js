/**
 * Şehrin fotoğrafları (src/CityPhotos.js): seçim, künye, önbellek. İnternete çıkılmaz (sahte fetch).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CityPhotos, pick, plain, niceTitle, slug } = require('../src/CityPhotos');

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
    const { dir, cp, urls, downloads, advance } = setup(t, [page('Boğaz manzarası.jpg'), page('Kordon.jpg')]);
    const got = await cp.get('Çanakkale');
    assert.strictEqual(got.length, 2);
    assert.ok(got.every(g => g.file.startsWith(path.join(dir, 'canakkale')) && fs.existsSync(g.file)));
    assert.match(got[0].credit, /Wikimedia Commons$/);
    assert.strictEqual(urls.length, 1);
    assert.strictEqual(new URL(urls[0]).searchParams.get('gsrsearch'), 'Çanakkale filetype:bitmap');
    assert.strictEqual(downloads.length, 2);

    await cp.get('Çanakkale');
    assert.strictEqual(urls.length, 1, 'önbellekten');

    advance(8 * 24 * 3600 * 1000);
    const again = await cp.get('Çanakkale');
    assert.strictEqual(again.length, 2, 'eskiler hemen döner');
    await cp.running.get('Çanakkale');
    assert.strictEqual(urls.length, 2, 'arka planda yenilendi');
});

test('internet yoksa boş döner, hata fırlatmaz; şehir boşsa hiç sorulmaz', async (t) => {
    const { cp, urls } = setup(t, []);
    cp.fetchJson = async () => { throw new Error('ağ yok'); };
    assert.deepStrictEqual(await cp.get('Çanakkale'), []);
    assert.deepStrictEqual(await cp.get('  '), []);
    assert.strictEqual(urls.length, 0);
});
