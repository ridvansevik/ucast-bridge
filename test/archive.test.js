// Ücretsiz klasikler (Internet Archive): sadece 1930 ve öncesi aranıyor, doğru dosya seçiliyor.
// Ağa çıkmaz; yalnızca saf fonksiyonlar denenir.
const test = require('node:test');
const assert = require('node:assert/strict');
const Archive = require('../src/ArchiveCatalog');

test('arama her zaman yıl sınırı içeriyor; kullanıcı metni sorguyu bozamıyor', () => {
    const q = new URL(Archive.buildSearchUrl('chaplin" OR year:[2000 TO 2020]) OR (title:x')).searchParams.get('q');
    assert.match(q, /^collection:\(feature_films OR silent_films\) AND mediatype:movies AND year:\[1888 TO 1930\] AND \(/);
    assert.doesNotMatch(q.split(' AND (')[1], /["\[\]]/); // tırnak / köşeli parantez kalmamalı
    assert.equal(Archive.cleanQuery('  a:b AND (c) OR "d"  '), 'a b c d');
    assert.equal(new URL(Archive.buildSearchUrl('')).searchParams.get('q').includes('title:'), false);
});

test('asıl film seçiliyor: fragman ve küçük resimler değil, en iyi biçim', () => {
    assert.deepEqual(Archive.pickFile([
        { name: 'film.thumbs/film_000001.jpg', format: 'Thumbnail' },
        { name: 'trailer.mp4', format: 'h.264', length: '90', size: '9000000' },
        { name: 'film.ogv', format: 'Ogg Video', length: '4039.12', size: '278801233' },
        { name: 'film_512kb.mp4', format: '512Kb MPEG4', length: '4039.15', size: '293030923' },
        { name: 'film.mp4', format: 'h.264', length: '1:07:19', size: '900000000' }
    ]), { name: 'film.mp4', duration: 4039 });
    assert.equal(Archive.pickFile([{ name: 'notlar.txt' }, { name: 'kapak.jpg' }]), null);
    assert.equal(Archive.pickFile(undefined), null);
});

test('geçersiz film kimliği ağa çıkmadan reddediliyor', async () => {
    await assert.rejects(Archive.resolve('../etc/passwd'), { code: 'BAD_INPUT' });
    await assert.rejects(Archive.resolve(''), { code: 'BAD_INPUT' });
});
