/** JsonFile: yarım kalan / bozulan veri dosyası yedekten geri gelir; kullanıcı listesi sessizce boşalmaz. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JsonFile = require('../src/JsonFile');
const FavoritesStore = require('../src/FavoritesStore');
const { XtreamStore } = require('../src/Xtream');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonf-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('yaz/oku: dosya yoksa undefined; önceki hali yedekte', (t) => {
    const f = path.join(tmp(t), 'a.json');
    assert.strictEqual(JsonFile.read(f), undefined);
    JsonFile.write(f, { n: 1 });
    JsonFile.write(f, { n: 2 }, 2);
    assert.deepStrictEqual(JsonFile.read(f), { n: 2 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { n: 1 });
    assert.ok(!fs.existsSync(f + '.tmp'));
});

test('bozuk dosya (boş, sıfırlarla dolu, yarım, yanlış tür) yedekten geri alınır ve onarılır', (t) => {
    const d = tmp(t);
    for (const [i, bad] of ['', Buffer.alloc(300), '{"n": 2, "x', 'null'].entries()) {
        const f = path.join(d, `b${i}.json`);
        JsonFile.write(f, { n: 1 }); JsonFile.write(f, { n: 2 });
        fs.writeFileSync(f, bad);
        assert.deepStrictEqual(JsonFile.read(f), { n: 1 });
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { n: 1 });
        assert.ok(fs.existsSync(f + '.bozuk'));
    }
    const z = path.join(d, 'eski.json');       // yedeği olmayan eski kurulum: ilk okumada oluşur
    fs.writeFileSync(z, '{"n":5}');
    JsonFile.read(z);
    fs.writeFileSync(z, '');
    assert.deepStrictEqual(JsonFile.read(z), { n: 5 });
    const y = path.join(d, 'yedeksiz.json');
    fs.writeFileSync(y, '{');
    assert.throws(() => JsonFile.read(y));
});

test('favoriler bozulunca kaybolmaz; Xtream hesabı silinince yedeği de silinir', (t) => {
    const d = tmp(t), f = path.join(d, 'favorites.json');
    const a = new FavoritesStore({ file: f });
    a.set([{ name: 'TRT 1', url: 'http://x/1' }]);
    a.set([{ name: 'TRT 1', url: 'http://x/1' }, { name: 'TRT 2', url: 'http://x/2' }]);
    fs.writeFileSync(f, Buffer.alloc(50));
    assert.strictEqual(new FavoritesStore({ file: f }).get().items[0].name, 'TRT 1');
    const x = path.join(d, 'x.json'), s = new XtreamStore(x);
    s.save({ host: 'http://h', username: 'u', password: 'p' });
    s.save({ host: 'http://h', username: 'u', password: 'p2' });
    s.clear();
    assert.deepStrictEqual(fs.readdirSync(d).filter(n => n.startsWith('x.json')), []);
});
