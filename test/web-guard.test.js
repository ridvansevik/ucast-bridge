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

test('görünmez tarayıcı: korumalar açık; site, yerel adresleri (localhost, ev ağı) açamaz', { timeout: 60000 }, async (t) => {
    const VideoSniffer = require('../src/VideoSniffer');
    const args = VideoSniffer.browserArgs(['MAP site.test 127.0.0.1']);
    assert.ok(!args.some(a => /disable-web-security|IsolateOrigins/.test(a)));
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) assert.ok(!args.includes('--no-sandbox'));
    const exe = VideoSniffer.findBrowser();
    if (!exe || process.env.CI) return t.skip('gerçek tarayıcı yok');
    const http = require('http');
    const hit = [];
    const srv = http.createServer((q, r) => { if (!q.headers.host.startsWith('site.test')) hit.push(q.headers.host); r.setHeader('Content-Type', 'text/html'); r.end('x'); });
    await new Promise(ok => srv.listen(0, ok));
    t.after(() => { srv.closeAllConnections(); srv.close(); });
    const port = srv.address().port;
    const browser = await require('puppeteer').launch({ headless: true, executablePath: exe, args });
    try {
        const page = await browser.newPage();
        assert.equal((await page.goto(`http://site.test:${port}/`)).status(), 200);
        const lan = Object.values(require('os').networkInterfaces()).flat().filter(a => !a.internal).map(a => (a.family === 'IPv6' ? `[${a.address}]` : a.address)).filter(a => a.startsWith('[') || VideoSniffer.isPrivateHost(a));
        await page.evaluate((hosts, p) => Promise.all(hosts.map(h => fetch(`http://${h}:${p}/`, { mode: 'no-cors' }).catch(() => 0))),
            ['localhost', 'a.localhost', '127.0.0.1', '127.1.2.3', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', ...lan], port);
        assert.deepEqual(hit, []);
    } finally { await browser.close(); }
});

test('IPTV listesindeki / altyazıdaki internet ağ klasörü TV\'ye gönderilmez', () => {
    const { CastService } = require('../src/services/CastService');
    const norm = (b) => CastService.prototype.normalize.call({ config: { get: () => undefined }, logger: { warn() {}, info() {} }, isWebUrl: (u) => /^https?:/i.test(u), resume: null }, b);
    for (const b of [{ videoUrl: '\\\\kotu.com\\a.ts' }, { videoUrl: '//kotu.com/a.ts' }, { videoUrl: 'file://kotu.com/a.ts' }, { videoUrl: 'http://a.com/x.mp4', subtitleUrl: '\\\\kotu.com\\a.srt' }]) {
        assert.throws(() => norm(b), (e) => e.code === 'REMOTE_PATH');
    }
    for (const v of ['\\\\NAS\\film\\a.mkv', 'D:\\film\\a.mkv', 'https://a.com//b.m3u8', 'rtmp://a.com/x', 'file:///D:/a.mkv']) assert.equal(norm({ videoUrl: v }).videoUrl, v);
});
