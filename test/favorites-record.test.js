// Ortak favoriler ve kayıt klasörü yönetimi (ağ, TV ve FFmpeg gerektirmez; geçici klasör kullanır).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const FavoritesStore = require('../src/FavoritesStore');
const Recorder = require('../src/Recorder');

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `sungate-${name}-`));

test('favoriler: geçersiz ve tekrar eden kanallar ayıklanıyor', () => {
    const out = FavoritesStore.validate([
        { name: 'TRT 1', url: 'https://a/trt1.m3u8', logo: 'javascript:alert(1)' },
        { name: 'Kopya', url: 'https://a/trt1.m3u8' },
        { name: 'Yerel', url: 'C:\\film.mkv' },
        null,
        { url: 'http://b/x.m3u8', group: 'Ulusal', logo: 'https://b/logo.png' }
    ]);
    assert.equal(out.length, 2);
    assert.equal(out[0].logo, '', 'http olmayan logo atılır');
    assert.equal(out[1].name, 'Kanal');
    assert.equal(out[1].logo, 'https://b/logo.png');
    assert.throws(() => FavoritesStore.validate('x'), /liste olmalı/);
});

test('favoriler: dosyaya yazılıp sürüm artıyor, yeniden açılınca korunuyor', (t) => {
    const dir = tmpDir('fav');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'favorites.json');
    const a = new FavoritesStore({ file });
    assert.deepEqual(a.get(), { items: [], version: 0 });
    a.set([{ name: 'TRT 1', url: 'https://a/trt1.m3u8' }]);
    assert.equal(a.version, 1);
    const b = new FavoritesStore({ file });
    assert.equal(b.version, 1);
    assert.equal(b.get().items[0].name, 'TRT 1');
    assert.equal(fs.existsSync(file + '.tmp'), false);
});

test('kayıt klasörü sınırı: en eskiler silinir, yazılan kayda dokunulmaz', () => {
    const GB = 1024 ** 3;
    const list = [
        { fileName: 'c.ts', size: 2 * GB, date: 3 },
        { fileName: 'a.ts', size: 2 * GB, date: 1 },
        { fileName: 'b.mp4', size: 2 * GB, date: 2 }
    ];
    assert.deepEqual(Recorder.pickForCleanup(list, 0), [], '0 = sınırsız');
    assert.deepEqual(Recorder.pickForCleanup(list, 5 * GB).map(r => r.fileName), ['a.ts']);
    assert.deepEqual(Recorder.pickForCleanup(list, 3 * GB).map(r => r.fileName), ['a.ts', 'b.mp4']);
    assert.deepEqual(Recorder.pickForCleanup(list, 3 * GB, new Set(['a.ts'])).map(r => r.fileName), ['b.mp4', 'c.ts']);
});

test('kayıtlar: .ts ve .mp4 listelenir, klasör dışı dosyaya erişilemez', async (t) => {
    const dir = tmpDir('rec');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'x.ts'), 'a');
    fs.writeFileSync(path.join(dir, 'y.mp4'), 'b');
    fs.writeFileSync(path.join(dir, 'y.mp4.part'), 'c');
    fs.writeFileSync(path.join(dir, 'not.txt'), 'd');
    const r = new Recorder({ dir, maxBytes: () => 1 });
    assert.deepEqual(r.list().map(x => x.fileName).sort(), ['x.ts', 'y.mp4']);
    assert.equal(r.resolveFile('../server.js'), null);
    assert.equal(r.resolveFile('not.txt'), null);
    assert.equal(r.resolveFile('y.mp4'), path.join(dir, 'y.mp4'));
    await assert.rejects(r.remux('y.mp4'), /Sadece \.ts/);
    await assert.rejects(r.remux('yok.ts'), /bulunamadı/);
    // Toplam 2 bayt, sınır 1 bayt: sadece en eski silinir; .part ve diğer dosyalara dokunulmaz
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(dir, 'x.ts'), old, old);
    assert.deepEqual(r.enforceLimit(), ['x.ts']);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['not.txt', 'y.mp4', 'y.mp4.part']);
});
