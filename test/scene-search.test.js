// "Replik ara": altyazı metninde sahne bulma.
const test = require('node:test');
const assert = require('node:assert/strict');
const { norm, search, parseAss, cuesFromBuffer, within1 } = require('../src/SceneSearch');

const cue = (sec, text) => ({ start: sec * 1000, end: sec * 1000 + 2500, text });
const CUES = [
    cue(10, 'Merhaba, nasılsın?'),
    cue(65, 'Şu kalemini bana verir misin?'),
    cue(70, 'Bu gece'),
    cue(72, 'İstanbul\'a gidiyoruz.'),
    cue(300, 'IŞIKLARI KAPAT!'),
    cue(1800, 'Seni seviyorum.'),
    cue(1810, 'Ben de seni seviyorum.')
];

test('Türkçe harflere ve büyük/küçük harfe duyarsız', () => {
    assert.equal(norm('IŞIKLARI Kapat!'), 'isiklari kapat');
    assert.equal(norm("İstanbul'a"), 'istanbula');
    assert.deepEqual(search(CUES, 'isiklari kapat').map(r => r.t), [300]);
    assert.deepEqual(search(CUES, 'ışıkları').map(r => r.t), [300]);
});

test('ek almış kelime ve yazım hatası bulunuyor', () => {
    assert.deepEqual(search(CUES, 'kalem').map(r => r.t), [65]);          // kalemini
    assert.deepEqual(search(CUES, 'kalemi ver').map(r => r.t), [65]);     // kelimeler ayrı yerde
    assert.deepEqual(search(CUES, 'istanbl').map(r => r.t), [72]);        // bir harf eksik
    assert.ok(within1('seviyorum', 'sevyorum'));
    assert.ok(!within1('seviyorum', 'sevmiyor'));
    // Yazım hatası toleransı ilk harfi atlamaz: "neden" ararken "eden" bulunmasın
    assert.deepEqual(search([cue(5, 'Yani insanı mutlu eden.'), cue(9, 'Neden döndüler?')], 'neden').map(r => r.t), [9]);
});

test('iki satıra bölünmüş cümle bulunuyor ve tek sonuç veriyor', () => {
    const r = search(CUES, 'bu gece istanbula');
    assert.equal(r.length, 1);
    assert.equal(r[0].t, 70);
    assert.match(r[0].text, /Bu gece İstanbul/);
    assert.equal(r[0].next, 'IŞIKLARI KAPAT!');
});

test('sonuçlar film sırasıyla; altyazı kayması zamana eklenir', () => {
    assert.deepEqual(search(CUES, 'seni seviyorum').map(r => r.t), [1800, 1810]);
    assert.deepEqual(search(CUES, 'seni seviyorum', { offsetSec: -1.5 }).map(r => r.t), [1798.5, 1808.5]);
    assert.deepEqual(search(CUES, 'a'), []); // tek harf aranmaz
});

test('ASS (MKV içindeki) altyazı satırları okunuyor; etiketler atılıyor', () => {
    const ass = `[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`
        + `Dialogue: 0,0:01:02.50,0:01:05.00,Default,,0,0,0,,{\\i1}Merhaba,{\\i0} dünya\\Nnasılsın\n`;
    const cues = parseAss(ass);
    assert.deepEqual(cues, [{ start: 62500, end: 65000, text: 'Merhaba, dünya nasılsın' }]);
    assert.equal(cuesFromBuffer(Buffer.from(ass)).length, 1);
    const srt = Buffer.from('1\n00:00:05,000 --> 00:00:07,000\n<i>- Selam</i>\n');
    assert.deepEqual(cuesFromBuffer(srt).map(c => c.text), ['Selam']);
});
