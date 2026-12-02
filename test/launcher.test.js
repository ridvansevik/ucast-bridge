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

test('MediaExtractor: önce vendor/, sonra eski yer (proje klasörü), sonra PATH, yoksa vendor/ (indirilecek yer)', () => {
    const root = '/opt/sungate'; // PATH ayırıcısı ":" olduğundan sürücü harfsiz yol
    const sys = '/usr/local/bin';
    const has = (set) => (p) => set.has(p);

    const local = path.join(root, 'vendor', 'yt-dlp');
    const legacy = path.join(root, 'yt-dlp');
    const onPath = path.join(sys, 'yt-dlp');
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: sys, exists: has(new Set([local, legacy, onPath])) }), local);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: sys, exists: has(new Set([legacy, onPath])) }), legacy);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: `:${sys}`, exists: has(new Set([onPath])) }), onPath);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'linux', root, envPath: sys, exists: has(new Set()) }), local);
    assert.strictEqual(MediaExtractor.defaultPath({ platform: 'win32', root, envPath: '', exists: has(new Set()) }), path.join(root, 'vendor', 'yt-dlp.exe'));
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
    for (const f of ['scripts/calistir.sh', 'mac-linux/baslat.sh', 'mac-linux/durdur.sh', 'mac-linux/islemler.sh', 'mac-linux/Baslat.command', 'mac-linux/Durdur.command', 'mac-linux/Islemler.command']) {
        const s = fs.readFileSync(path.join(root, f), 'utf8');
        assert.ok(s.startsWith('#!'), f);
        assert.ok(!s.includes('\r'), `${f} CRLF içeriyor`);
    }
    for (const f of ['Baslat.bat', 'Durdur.bat', 'Islemler.bat', 'scripts/node-bul.bat', 'scripts/arkaplan.vbs']) {
        const s = fs.readFileSync(path.join(root, f), 'utf8');
        assert.ok(!/[^\r]\n/.test(s), `${f} LF satır içeriyor`);
    }
});

test('proje klasörü sade: kökte sadece 3 Windows başlatıcısı; Mac/Linux başlatıcıları scripts/ çağırır', () => {
    const root = path.join(__dirname, '..');
    const { execFileSync } = require('child_process');
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    const rootFiles = tracked.filter(f => !f.includes('/'));
    assert.deepStrictEqual(rootFiles.filter(f => /\.(bat|cmd|vbs|command|sh)$/i.test(f)).sort(), ['Baslat.bat', 'Durdur.bat', 'Islemler.bat']);
    assert.ok(!rootFiles.some(f => f.endsWith('.json') && !/^package(-lock)?\.json$/.test(f)), 'kökte veri dosyası olmamalı');
    for (const f of ['Baslat.command', 'baslat.sh']) {
        assert.match(fs.readFileSync(path.join(root, 'mac-linux', f), 'utf8'), /\$\(dirname "\$0"\)\/\.\./);
    }
    assert.match(fs.readFileSync(path.join(root, 'scripts', 'arkaplan.vbs'), 'utf8'), /GetParentFolderName\(fso\.GetParentFolderName/);
});

test('eski sürümün dosyaları veri/ klasörüne taşınır; yenisi kalır, geçiciler silinir', () => {
    const { migrate } = require('../src/Paths');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-tasi-'));
    const data = path.join(root, 'veri');
    try {
        const w = (f, s, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); if (t) fs.utimesSync(path.join(root, f), t, t); };
        w('config.json', '{"a":1}');
        w('resume.json', 'eski', new Date(2020, 1, 1));
        w('veri/resume.json', 'yeni');
        w('watched.json', 'yeni', new Date());
        w('veri/watched.json', 'eski', new Date(2020, 1, 1));
        w('kayitlar/mac.ts', 'k');
        w('veri/kayitlar/diger.ts', 'd');
        w('uploads/foto.jpg', 'f');
        w('hls_output/vod_1/seg.ts', 'x');
        w('temp_subtitle_1_2.srt', 's');
        w('yt-dlp.exe', 'exe');
        w('server.js', 'kod');
        const moved = migrate({ root, dataDir: data });
        const r = (f) => fs.readFileSync(path.join(root, f), 'utf8');
        assert.strictEqual(r('veri/config.json'), '{"a":1}');
        assert.strictEqual(r('veri/resume.json'), 'yeni');     // veri/ daha yeni: dokunulmaz
        assert.strictEqual(r('resume.json'), 'eski');
        assert.strictEqual(r('veri/watched.json'), 'yeni');    // eski yerdeki daha yeni: o taşınır
        assert.strictEqual(r('veri/kayitlar/mac.ts'), 'k');
        assert.strictEqual(r('veri/kayitlar/diger.ts'), 'd');
        assert.strictEqual(r('veri/uploads/foto.jpg'), 'f');
        assert.strictEqual(r('vendor/yt-dlp.exe'), 'exe');
        assert.strictEqual(r('server.js'), 'kod');
        for (const gone of ['config.json', 'watched.json', 'kayitlar', 'uploads', 'hls_output', 'temp_subtitle_1_2.srt', 'yt-dlp.exe']) {
            assert.ok(!fs.existsSync(path.join(root, gone)), gone);
        }
        assert.ok(moved.includes('config.json') && moved.includes('kayitlar/'));
        assert.deepStrictEqual(migrate({ root, dataDir: data }), []); // ikinci açılışta iş yok
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
