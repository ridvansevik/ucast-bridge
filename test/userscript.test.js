// Tampermonkey eklentisi: sözdizimi, başlık temizleme, video adresi tanıma.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sungate.user.js'), 'utf8');
const extract = (name) => src.replace(/\r\n/g, '\n').match(new RegExp(`function ${name}[\\s\\S]*?\\n    }\\n`))[0];

test('eklenti JavaScript olarak geçerli', () => {
    assert.doesNotThrow(() => new vm.Script(src));
});

test('Tampermonkey başlığı gerekli izinleri içeriyor', () => {
    for (const k of ['@grant        GM_xmlhttpRequest', '@grant        GM_addElement', '@connect      *', '@updateURL', '@match        *://*/*']) assert.ok(src.includes(k), k);
});

test('sayfaya eklenen ağ izleyicisi geçerli JavaScript ve fetch/XHR/DRM izliyor', () => {
    // PAGE_HOOK şablon metnini betiğin kendi değişkenleriyle oluştur
    const hookSrc = new Function('NET_KEY', 'const s = `' + src.replace(/\r\n/g, '\n').match(/const PAGE_HOOK = `([\s\S]*?)`;\n/)[1] + '`; return s;')('__test__');
    assert.doesNotThrow(() => new vm.Script(hookSrc));
    for (const k of ['window.fetch', 'XMLHttpRequest.prototype.open', 'requestMediaKeySystemAccess', '#EXTM3U']) assert.ok(hookSrc.includes(k), k);
});

test('sayfa başlığı temizleniyor (Türkçe İ dahil)', () => {
    const cleanTitle = new Function('location', extract('cleanTitle') + 'return cleanTitle;')({ hostname: 'site.com' });
    assert.equal(cleanTitle('Örnek Film (2024) Full HD İzle | FilmSitesi'), 'Örnek Film (2024)');
    assert.equal(cleanTitle('Hababam Sınıfı Türkçe Dublaj izle - DiziSite'), 'Hababam Sınıfı');
    assert.equal(cleanTitle('Kurtlar Vadisi 720p Online İzle'), 'Kurtlar Vadisi');
    assert.equal(cleanTitle('TRT 1 Canlı Yayın'), 'TRT 1 Canlı Yayın');
    assert.equal(cleanTitle(''), 'site.com');
});

test('video/altyazı adresi tanıma; reklamlar ve blob: atlanıyor', () => {
    const ctx = { location: { href: 'https://site.com/izle' }, URL };
    const fn = new Function('location', 'URL', `const AD_PATTERN = ${src.match(/const AD_PATTERN = (\/.*\/i);/)[1]};` +
        extract('guessLang') + extract('classify') + 'return classify;')(ctx.location, URL);
    assert.equal(fn('https://cdn.x.com/v/master.m3u8').type, 'hls');
    assert.equal(fn('https://cdn.x.com/v/manifest.mpd').type, 'dash');
    assert.equal(fn('/media/film.mp4').type, 'file');
    assert.equal(fn('https://x.com/subs/film_tr.vtt').lang, 'TR');
    assert.equal(fn('https://x.com/ads/preroll.mp4'), null);
    assert.equal(fn('https://pubads.g.doubleclick.net/x.mp4'), null);
    assert.equal(fn('blob:https://site.com/123'), null);
    assert.equal(fn('https://cdn.x.com/seg_001.ts'), null, '.ts parçaları tek başına kaynak değil');
});
