/** Başka sitelerden gelen istekler, internetteki ağ yolları ve günlükte hesap bilgisi. */
const test = require('node:test');
const assert = require('node:assert');
const { isCrossSiteLoad, isInternetShare, isProxied } = require('../src/Security');
const { redact } = require('../src/Logger');
const ProxyManager = require('../src/ProxyManager');

const from = (headers) => isCrossSiteLoad({ headers: { host: '192.168.1.20:3000', ...headers } });

test('başka sitenin <img>/<script> isteği tanınır; panel, telefon uygulaması ve TV etkilenmez', () => {
    assert.equal(from({ 'sec-fetch-site': 'cross-site' }), true);
    assert.equal(from({ 'sec-fetch-site': 'same-site' }), true);          // aynı bilgisayardaki başka bir port
    assert.equal(from({ referer: 'http://kotu-site.com/a' }), true);
    assert.equal(from({ referer: 'http://192.168.1.20:3000/' }), false);
    assert.equal(from({ 'sec-fetch-site': 'same-origin' }), false);
    assert.equal(from({ 'sec-fetch-site': 'none' }), false);              // adres çubuğundan
    assert.equal(from({}), false);
});

test('internetteki ağ yolu tanınır; NAS, disk yolu ve web adresi serbest', () => {
    for (const p of ['\\\\kotu.com\\x', '//kotu.com/x', '\\/kotu.com\\x', '\\\\kotu.com@80\\x', '\\\\kotu.com@SSL@443\\x', '\\\\?\\UNC\\kotu.com\\x', '\\\\.\\UNC\\kotu.com\\x', '\\\\8.8.8.8\\x', '\\\\.\\pipe\\x']) assert.equal(isInternetShare(p), true, p);
    for (const p of ['\\\\NAS\\film', '\\\\192.168.1.5\\film', '\\\\nas.local\\film', '\\\\?\\C:\\film', 'D:\\Filmler\\a.mkv', '/home/a/film', 'https://a.com//b', '', undefined]) assert.equal(isInternetShare(p), false, String(p));
});

test('günlükte IPTV hesabı görünmez, adresin kalanı okunur', () => {
    assert.equal(redact('Liste: http://h.tv:80/get.php?username=ali&password=gizli1&type=m3u'), 'Liste: http://h.tv:80/get.php?username=***&password=***&type=m3u');
    assert.equal(redact('http://h.tv/live/ali/gizli1/12.ts açıldı'), 'http://h.tv/live/***/***/12.ts açıldı');
    assert.equal(redact('(http://h.tv:8080/ali/gizli1/12)'), '(http://h.tv:8080/***/***/12)');
    assert.equal(redact('http://ali:gizli1@h.tv/x'), 'http://***@h.tv/x');
    assert.equal(redact('https://www.youtube.com/watch?v=abc123&t=5'), 'https://www.youtube.com/watch?v=abc123&t=5');
});

test('/proxy/__proto__ ve /proxy/constructor kayıt sayılmaz', () => {
    const p = new ProxyManager({});
    for (const id of ['__proto__', 'constructor', 'toString']) assert.equal(p.get(id), undefined);
});

test('tünelden gelen istek tanınır; ev ağındaki tarayıcı ve TV tünel sayılmaz', () => {
    for (const h of ['x-forwarded-for', 'cf-connecting-ip', 'forwarded', 'x-real-ip', 'x-forwarded-proto']) assert.equal(isProxied({ headers: { host: 'localhost:3000', [h]: '' } }), true, h);
    assert.equal(isProxied({ headers: { host: 'localhost:3000', 'user-agent': 'x', referer: 'http://localhost:3000/' } }), false);
});
