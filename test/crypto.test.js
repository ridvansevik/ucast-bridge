// UCast şifreleme: TV ile konuşmanın temeli. Bozulursa hiçbir komut TV'ye ulaşmaz.
const test = require('node:test');
const assert = require('node:assert/strict');
const Crypto = require('../src/Crypto');

test('öz-test (gerçek TV sinyali + gidiş-dönüş) geçiyor', () => {
    assert.equal(Crypto.selfTest(), true);
});

test('Türkçe karakterler şifrelenip çözülünce bozulmuyor (UTF-8)', () => {
    const s = JSON.stringify({ name: 'Şampiyonlar Ligi – TRT Spor ğüşıöçİ' });
    assert.equal(Crypto.decrypt(Crypto.encrypt(s)), s);
});

test('gerçek TV yayın sinyali çözülüyor', () => {
    const beacon = 'json=RxQaMBQ9SXBzKCRWa0EyGCsfFWR9YHkWGHMPPRk5OCM8Fg4WY1doSWZzPw1EW0YlW2JSemh0fhZBQTgdelFoYnViDQ0MZUFgW2h9biFAVUA0W2JaNw==444QyXkJZLT';
    const data = JSON.parse(Crypto.decrypt(beacon));
    assert.equal(data.name, 'dvb_ucast_512M');
    assert.equal(data.s_port, 9098);
});

test('her pakette farklı anahtar kullanılıyor ama aynı içerik çözülüyor', () => {
    const s = '{"url":"http://x/y.ts","use":"play"}';
    const a = Crypto.encrypt(s), b = Crypto.encrypt(s);
    assert.notEqual(a, b);
    assert.equal(Crypto.decrypt(a), s);
    assert.equal(Crypto.decrypt(b), s);
});

test('oynatma komutu doğru alanları içeriyor', () => {
    const url = 'http://192.168.1.5:3000/proxy/stream.ts';
    const data = JSON.parse(Crypto.decrypt(Crypto.buildPlayPayload(url, 'TRT 1')));
    assert.deepEqual(data, { url, name: 'TRT 1', len: url.length, type: 'video', use: 'play' });
});

test('bozuk veri çözülmeye çalışılınca çökmüyor', () => {
    assert.equal(Crypto.decrypt(''), '');
    assert.equal(Crypto.decrypt('json=kisa'), '');
    assert.equal(typeof Crypto.decrypt('json=' + 'x'.repeat(40)), 'string');
});
