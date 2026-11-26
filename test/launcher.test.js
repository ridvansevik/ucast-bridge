/**
 * Tek tık başlatıcı (scripts/sungate.js) ve yt-dlp yolu: işletim sistemine göre doğru dosya seçimi.
 * Hiçbir şey indirilmez, süreç başlatılmaz.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { ytDlpAsset, desktopEntry, lanIp } = require('../scripts/sungate');
const MediaExtractor = require('../src/MediaExtractor');

test('yt-dlp: her sistem ve işlemci için doğru GitHub dosyası', () => {
    assert.strictEqual(ytDlpAsset('win32', 'x64'), 'yt-dlp.exe');
    assert.strictEqual(ytDlpAsset('win32', 'ia32'), 'yt-dlp_x86.exe');
    assert.strictEqual(ytDlpAsset('darwin', 'arm64'), 'yt-dlp_macos');
    assert.strictEqual(ytDlpAsset('linux', 'x64'), 'yt-dlp_linux');
    assert.strictEqual(ytDlpAsset('linux', 'arm64'), 'yt-dlp_linux_aarch64');
    assert.strictEqual(ytDlpAsset('linux', 'arm'), 'yt-dlp_linux_armv7l');
});

test('MediaExtractor: önce proje klasörü, sonra PATH, yoksa proje klasörü (indirilecek yer)', () => {
    const root = '/opt/sungate'; // PATH ayırıcısı ":" olduğundan sürücü harfsiz yol
    const sys = '/usr/local/bin';
    const has = (set) => (p) => set.has(p);

    const local = path.join(root, 'yt-dlp');
    const onPath = path.join(sys, 'yt-dlp');
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: sys, exists: has(new Set([local, onPath])) }), local);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: `:${sys}`, exists: has(new Set([onPath])) }), onPath);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: sys, exists: has(new Set()) }), local);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'win32', root, envPath: '', exists: has(new Set()) }), path.join(root, 'yt-dlp.exe'));
    assert.strictEqual(MediaExtractor.localName('darwin'), 'yt-dlp');
});

test('MediaExtractor: verilen yol değişmeden kullanılır, çerez dosyası yanında aranır', () => {
    const p = path.join(os.tmpdir(), 'x', 'yt-dlp.exe');
    const m = new MediaExtractor(p);
    assert.strictEqual(m.ytDlpPath, p);
    assert.strictEqual(m.cookiesPath, path.join(os.tmpdir(), 'x', 'cookies.txt'));
});

test('Linux kısayolu: geçerli .desktop alanları', () => {
    const t = desktopEntry({ name: 'SunGate Cast', exec: '"/a b/baslat.sh"', terminal: true });
    assert.match(t, /^\[Desktop Entry\]\n/);
    assert.match(t, /\nExec="\/a b\/baslat.sh"\n/);
    assert.match(t, /\nTerminal=true\n/);
    assert.match(t, /\nType=Application\n/);
});

test('telefon adresi: TV ile aynı ağdaki kart; sanal kart seçilmez', (t) => {
    t.mock.method(os, 'networkInterfaces', () => ({
        vbox: [{ family: 'IPv4', internal: false, address: '192.168.56.1' }],
        lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
        wifi: [{ family: 'IPv4', internal: false, address: '192.168.1.137' }],
        vpn: [{ family: 'IPv4', internal: false, address: '10.8.0.2' }]
    }));
    assert.strictEqual(lanIp('10.8.0.99'), '10.8.0.2');
    assert.strictEqual(lanIp(null), '192.168.1.137');
    assert.strictEqual(lanIp('255.255.255.255'), '192.168.1.137');
});

test('macOS / Linux betikleri LF satır sonlu, Windows betikleri CRLF', () => {
    const root = path.join(__dirname, '..');
    for (const f of ['scripts/calistir.sh', 'baslat.sh', 'durdur.sh', 'islemler.sh', 'Baslat.command', 'Durdur.command', 'SunGate_Islemler.command']) {
        const s = fs.readFileSync(path.join(root, f), 'utf8');
        assert.ok(s.startsWith('#!'), f);
        assert.ok(!s.includes('\r'), `${f} CRLF içeriyor`);
    }
    for (const f of ['Baslat.bat', 'Durdur.bat', 'scripts/node-bul.bat', 'SunGate_Arkaplan.vbs']) {
        const s = fs.readFileSync(path.join(root, f), 'utf8');
        assert.ok(!/[^\r]\n/.test(s), `${f} LF satır içeriyor`);
    }
});
