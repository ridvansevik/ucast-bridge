// Ayar doğrulama: bozuk değer config.json'a yazılıp sunucuyu bir sonraki açılışta çökertmesin.
// Not: Bu test sadece GEÇERSİZ değerler dener; geçerli değerle config.json'a yazmaz.
const test = require('node:test');
const assert = require('node:assert/strict');
const ConfigManager = require('../src/ConfigManager');

test('geçersiz değerler reddediliyor', () => {
    for (const bad of [{ serverPort: 'abc' }, { serverPort: 70000 }, { defaultTvIp: '192.168.1' }, { defaultTvIp: '999.1.1.1' },
        { defaultEncoder: 'x' }, { defaultQuality: '4k' }, { defaultMode: 'udp' }]) {
        assert.throws(() => ConfigManager.update(bad), /Geçersiz/, JSON.stringify(bad));
    }
});

test('karışık istekte hiçbir değer uygulanmıyor (ya hepsi ya hiçbiri)', () => {
    const before = JSON.stringify(ConfigManager.getAll());
    assert.throws(() => ConfigManager.update({ serverPort: 3001, defaultTvIp: 'bozuk' }));
    assert.equal(JSON.stringify(ConfigManager.getAll()), before);
});

test('bilinmeyen anahtarlar yok sayılıyor', () => {
    const before = JSON.stringify(ConfigManager.getAll());
    ConfigManager.update({ zararli: 'deger', __proto__x: 1 });
    assert.equal(JSON.stringify(ConfigManager.getAll()), before);
});

test('bilgisayardaki dosya ayarlarının geçersiz değerleri reddediliyor', () => {
    for (const bad of [{ localMode: 'hizli' }, { localQuality: '4k' }, { preferAudio: 'fr' }]) {
        assert.throws(() => ConfigManager.update(bad), /Geçersiz/, JSON.stringify(bad));
    }
});
