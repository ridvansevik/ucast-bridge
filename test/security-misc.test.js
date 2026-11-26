// Güvenlik denetimleri, kaçırılan zamanlı yayın, dosya sıralaması.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { isLanAddress, isTrustedHost } = require('../src/Security');
const Scheduler = require('../src/Scheduler');
const FileBrowser = require('../src/FileBrowser');
const Recorder = require('../src/Recorder');

test('ev ağı adresleri kabul, internet adresleri ret', () => {
    for (const ok of ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.0.0.5', '172.16.4.4', 'fe80::1', 'fd12:3456::1']) {
        assert.equal(isLanAddress(ok), true, ok);
    }
    for (const bad of ['8.8.8.8', '::ffff:85.1.2.3', '172.32.0.1', '2a00:1450::1', '', undefined]) {
        assert.equal(isLanAddress(bad), false, String(bad));
    }
});

test('Host başlığı: yerel adlar kabul, yabancı alan adları ret (DNS rebinding)', () => {
    for (const ok of ['localhost:3000', '127.0.0.1:3000', '192.168.1.20:3000', '192.168.1.20', '[::1]:3000', 'MASAUSTU:3000',
        'masaustu.local:3000', 'pc.lan', 'Benim-PC.ev.com:3000', undefined, '']) {
        assert.equal(isTrustedHost(ok, 'benim-pc.ev.com'), true, String(ok));
    }
    for (const bad of ['kotu-site.com:3000', 'kotu-site.com', '192.168.1.20.kotu-site.com:3000', '8.8.8.8:3000', '[2a00:1450::1]:3000']) {
        assert.equal(isTrustedHost(bad, 'benim-pc'), false, bad);
    }
});

function makeScheduler() {
    const file = path.join(os.tmpdir(), `sungate-schedules-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    const runs = [];
    const s = new Scheduler(async (item) => { runs.push(item.title); }, { file });
    return { s, runs, cleanup: () => { try { fs.unlinkSync(file); } catch (e) { } } };
}

test('kaçırılan program (bilgisayar uykudaydı) 5 dk içinde yine çalışıyor, sonrasında çalışmıyor', async () => {
    const { s, runs, cleanup } = makeScheduler();
    const item = s.upsert({ time: '21:45', url: 'http://x/a.m3u8', title: 'Maç' });
    item.createdAt = new Date(2026, 10, 1).getTime(); // program günler önce eklenmişti
    await s.tick(new Date(2026, 10, 5, 21, 48, 30)); // 3,5 dk gecikmeyle uyanıldı
    assert.deepEqual(runs, ['Maç']);
    await s.tick(new Date(2026, 10, 5, 21, 49, 0)); // aynı saat için ikinci kez çalışmaz
    assert.deepEqual(runs, ['Maç']);
    await s.tick(new Date(2026, 10, 6, 21, 51, 0)); // ertesi gün 6 dk gecikme: artık çok geç
    assert.deepEqual(runs, ['Maç']);
    cleanup();
});

test('saati az önce geçmiş olarak eklenen program hemen çalışmıyor', async () => {
    const { s, runs, cleanup } = makeScheduler();
    const item = s.upsert({ time: '21:45', url: 'http://x/a.m3u8', title: 'Yeni' });
    item.createdAt = new Date(2026, 10, 5, 21, 47, 0).getTime(); // 21:47'de eklendi
    await s.tick(new Date(2026, 10, 5, 21, 47, 20));
    assert.deepEqual(runs, []);
    await s.tick(new Date(2026, 10, 6, 21, 45, 10)); // ertesi gün normal çalışır
    assert.deepEqual(runs, ['Yeni']);
    cleanup();
});

test('gece yarısını aşan gecikme: 23:58 programı 00:01\'de yakalanıyor (dünün gününe göre)', async () => {
    const { s, runs, cleanup } = makeScheduler();
    const item = s.upsert({ time: '23:58', url: 'http://x/a.m3u8', title: 'Gece', days: [4] }); // sadece Perşembe
    item.createdAt = new Date(2026, 10, 1).getTime();
    await s.tick(new Date(2026, 10, 6, 0, 1, 0)); // Cuma 00:01 → Perşembe 23:58 programı
    assert.deepEqual(runs, ['Gece']);
    cleanup();
});

test('dosya gezgini: doğal sıralama, önce klasörler, yeni video türleri', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-files-'));
    try {
        for (const n of ['Bölüm 10.mkv', 'Bölüm 2.mkv', 'çizgi.webm', 'Zebra.m4v', 'notlar.txt', 'altyazi.srt']) fs.writeFileSync(path.join(dir, n), '');
        fs.mkdirSync(path.join(dir, 'Zz klasör'));
        const names = (await FileBrowser.listDirectory(dir)).map(f => f.name);
        assert.deepEqual(names, ['Zz klasör', 'altyazi.srt', 'Bölüm 2.mkv', 'Bölüm 10.mkv', 'çizgi.webm', 'Zebra.m4v']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('kayıt adı güvenli ve .ts ile bitiyor', () => {
    const name = Recorder.fileNameFor('TRT 1 / HD: "Maç"', new Date(2026, 10, 5, 21, 45));
    assert.equal(name, '2026-11-05_21-45_TRT 1 HD Maç.ts');
});

// ── Dosya bağlantısı imzası, panel şifresi, deneme sınırı ──
{
    const S = require('../src/Security');
    test('yerel dosya imzası sadece o dosya için geçerli', () => {
        const key = Buffer.alloc(32, 7);
        const sig = S.signPath('C:\\Filmler\\a.mkv', key);
        assert.equal(S.verifyPath('C:\\Filmler\\a.mkv', sig, key), true);
        assert.equal(S.verifyPath('C:\\Filmler\\b.mkv', sig, key), false);
        assert.equal(S.verifyPath('C:\\Filmler\\a.mkv', '', key), false);
        assert.equal(S.verifyPath('C:\\Filmler\\a.mkv', undefined, key), false);
        assert.equal(S.verifyPath('C:\\Filmler\\a.mkv', sig, Buffer.alloc(32, 8)), false); // sunucu yeniden başladı
    });
    test('panel şifresi düz metin saklanmaz ve doğrulanır', () => {
        const h = S.hashPin('gizli123');
        assert.ok(!h.includes('gizli123'));
        assert.equal(S.checkPin('gizli123', h), true);
        assert.equal(S.checkPin('gizli124', h), false);
        assert.equal(S.checkPin('', h), false);
        assert.equal(S.checkPin('gizli123', 'bozuk'), false);
        assert.notEqual(S.hashPin('gizli123'), h); // her seferinde farklı tuz
        assert.notEqual(S.sessionToken(h), S.sessionToken(S.hashPin('baska')));
    });
    test('5 yanlış denemeden sonra bekleme artarak uzar', () => {
        const L = new S.LoginLimiter();
        for (let i = 0; i < 4; i++) L.fail('1.2.3.4', 0);
        assert.equal(L.waitMs('1.2.3.4', 0), 0);
        L.fail('1.2.3.4', 0);
        assert.equal(L.waitMs('1.2.3.4', 0), 30000);
        L.fail('1.2.3.4', 0);
        assert.equal(L.waitMs('1.2.3.4', 0), 60000);
        assert.equal(L.waitMs('5.6.7.8', 0), 0); // başka cihaz etkilenmez
        L.ok('1.2.3.4');
        assert.equal(L.waitMs('1.2.3.4', 0), 0);
    });
    test('loopback ayrımı: sadece bu bilgisayar şifresiz', () => {
        assert.equal(S.isLoopback('::ffff:127.0.0.1'), true);
        assert.equal(S.isLoopback('::1'), true);
        assert.equal(S.isLoopback('192.168.1.30'), false);
        assert.equal(S.isLoopback('127.0.0.2'), false);
    });
}

test('başka siteden gelen yayın isteği: sadece internet linki', () => {
    const { isForeignRequest, isWebUrl } = require('../src/Security');
    const req = (headers) => ({ headers: { host: '192.168.1.20:3000', ...headers } });
    assert.equal(isForeignRequest(req({ origin: 'http://192.168.1.20:3000' })), false, 'panelin kendisi');
    assert.equal(isForeignRequest(req({})), false, 'telefon uygulaması / curl (Origin yok)');
    assert.equal(isForeignRequest(req({ origin: 'https://kotu-site.com' })), true);
    assert.equal(isForeignRequest(req({ origin: 'http://localhost:3000' })), true, 'başka ad = başka köken');
    assert.equal(isForeignRequest(req({ origin: 'null' })), true, 'file:// veya sandbox sayfa');
    assert.equal(isForeignRequest(req({ origin: 'http://192.168.1.20:3000', 'x-sungate-client': 'userscript' })), true, 'eklenti');
    for (const ok of ['https://site.com/v.m3u8', 'http://1.2.3.4/a.mp4', '  https://x.com/a  ']) assert.equal(isWebUrl(ok), true, ok);
    for (const bad of ['C:\Users\a\film.mkv', '/etc/passwd', 'file:///C:/a.mkv', 'data:text/plain,x', '\\pc\paylasim\a.mkv', 'https://', '', null, 42])
        assert.equal(isWebUrl(bad), false, String(bad));
});
