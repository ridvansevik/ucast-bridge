#!/usr/bin/env node
/**
 * SunGate yönetici — Windows, macOS ve Linux'ta aynı komutlar.
 *
 * Son kullanıcı bunu doğrudan çalıştırmaz; çift tıklanan dosyalar çağırır:
 *   Windows: Baslat.bat, Durdur.bat, Islemler.bat (menü)
 *   macOS:   mac-linux/Baslat.command, Durdur.command, Islemler.command
 *   Linux:   mac-linux/baslat.sh, durdur.sh, islemler.sh
 *
 * Komutlar:
 *   baslat [--arkaplan] [--tarayici-yok] [--sorma]
 *              Eksikleri kurar (paketler, FFmpeg, yt-dlp, ayar dosyası), sunucuyu başlatır, paneli açar.
 *              Zaten çalışıyorsa sadece paneli açar. --arkaplan: pencere olmadan (günlük: veri/logs/sunucu.log)
 *   durdur     Bu klasördeki SunGate sunucusunu (ve bekçisini, FFmpeg'i) kapatır
 *   guncelle   yt-dlp'yi ve paketleri günceller
 *   durum      Çalışıyor mu, adresler, bileşenler
 *   otomatik ac|kapat   Bilgisayar açılınca arka planda başlat
 *   youtube-kur        YouTube "Yansıt" bileşenini kurar
 *   servis     Sunucuyu bekçiyle ön planda çalıştırır (otomatik başlatma servisleri için; soru sormaz)
 *   islemler   Menü
 *
 * Ortam: PORT (ayar dosyasındaki portun yerine), SUNGATE_ROOT (testler için proje klasörü)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(process.env.SUNGATE_ROOT || path.join(__dirname, '..'));
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const SERVER = path.join(ROOT, 'server.js');
const BEKCI = path.join(ROOT, 'scripts', 'bekci.js');
const SELF = path.join(ROOT, 'scripts', 'sungate.js');
// Çalışırken oluşan dosyalar (ayarlar, günlükler, kayıtlar…) veri/ klasöründe: src/Paths.js
const DATA_DIR = path.join(ROOT, 'veri');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'sunucu.log');
const MIN_NODE = 18;

// ─────────────────────────── dil ───────────────────────────
const I18n = require(path.join(__dirname, '..', 'public', 'i18n', 'i18n.js'));
/**
 * Konsol dili: SUNGATE_LANG > LC_ALL > LC_MESSAGES > LANG > LANGUAGE > sistemin Intl dili; desteklenmezse Türkçe.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [intlLocale]
 */
function launcherLang(env = process.env, intlLocale = (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch (e) { return ''; } })()) {
    const list = [env.SUNGATE_LANG, env.LC_ALL, env.LC_MESSAGES, env.LANG, ...String(env.LANGUAGE || '').split(':'), intlLocale]
        .filter(l => l && !/^(C|POSIX)([._@]|$)/i.test(l));
    return I18n.detect({ languages: list });
}
const LANG = launcherLang();
// Metinler Türkçe yazılır; İngilizce sistemde sözlükten çevrilir (eksikse Türkçe kalır)
const tx = I18n.create({ dict: LANG === 'en' ? require('./sungate.en.js') : {}, lang: LANG, warn: () => { } }).t;

// ─────────────────────────── yardımcılar ───────────────────────────
const say = (m = '') => console.log(tx(m));
const ok = (m) => { say(`  + ${tx(m)}`); return true; };
const warn = (m) => say(`  ! ${tx(m)}`);
const step = (m) => say(`\n> ${tx(m)}`);

let interactive = process.stdin.isTTY && process.stdout.isTTY;

/** Evet/hayır sorusu. Enter = varsayılan (evet). Etkileşimsiz çalışmada varsayılan döner. */
function ask(question, def = true) {
    if (!interactive) return Promise.resolve(def);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(`  ? ${tx(question)} ${tx(def ? '[E/h]' : '[e/H]')} `, (a) => {
            rl.close();
            a = String(a || '').trim().toLowerCase();
            resolve(a ? ['e', 'evet', 'y', 'yes'].includes(a) : def);
        });
    });
}

/** Komutu çalıştırır, çıktıyı kullanıcıya gösterir. @returns {boolean} başarılı mı */
function run(cmd, args, opts = {}) {
    // Windows'ta npm.cmd gibi betikler kabukla çalışır: tek satır komut (argümanlar tırnaklı)
    const r = IS_WIN && /\.(cmd|bat)$/i.test(cmd)
        ? spawnSync([cmd, ...args].map(a => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)).join(' '), { stdio: 'inherit', cwd: ROOT, shell: true, ...opts })
        : spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
    return r.status === 0;
}

/** Komut var mı (çıktısı gizli) */
function has(cmd, args = ['--version']) {
    try {
        const r = spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true, timeout: 15000 });
        return r.status === 0;
    } catch (e) { return false; }
}

function readConfig() {
    // Taşınmadan önce (eski sürümden ilk açılış) ayar dosyası proje klasöründe olabilir
    for (const f of [path.join(DATA_DIR, 'config.json'), path.join(ROOT, 'config.json')]) {
        try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { /* sıradaki */ }
    }
    return {};
}
const port = () => Number(process.env.PORT) || Number(readConfig().serverPort) || 3000;

/**
 * Ev ağındaki adres (telefondan açmak için). Sunucunun seçimiyle aynı kural (src/NetworkUtils.getLocalIp):
 * TV ile aynı ağdaki adres; yoksa sanal kartlar (VirtualBox 192.168.56.x, 169.254.x) hariç ilk adres.
 * NetworkUtils burada yüklenmez: yüklenince ağ dinleyicisi açar ve bu süreç kapanmaz.
 */
function lanIp(tvIp = readConfig().defaultTvIp) {
    const all = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) if (a.family === 'IPv4' && !a.internal) all.push(a.address);
    }
    const m = /^(\d+\.\d+\.\d+\.)\d+$/.exec(String(tvIp || ''));
    const same = m && tvIp !== '255.255.255.255' && all.find(ip => ip.startsWith(m[1]));
    if (same) return same;
    return all.find(ip => !ip.startsWith('192.168.56.') && !ip.startsWith('169.254.')) || all[0] || null;
}

/** Çalışan SunGate sunucusu cevap veriyor mu? */
async function isRunning(p = port()) {
    try {
        const r = await fetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(2500) });
        const j = await r.json();
        return !!(j && j.success && j.server);
    } catch (e) { return false; }
}

async function waitRunning(ms, p = port()) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
        if (await isRunning(p)) return true;
        await new Promise(r => setTimeout(r, 700));
    }
    return false;
}

function openBrowser(url) {
    try {
        if (IS_WIN) spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
        else spawn(IS_MAC ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    } catch (e) { /* tarayıcı açılamadıysa adres zaten yazıldı */ }
}

function printAddresses(p = port()) {
    say(`\n  Panel:    http://localhost:${p}`);
    const ip = lanIp();
    if (ip) say(`  Telefon:  http://${ip}:${p}   (aynı Wi-Fi ağında)`);
}

// ─────────────────────────── PATH (FFmpeg / yt-dlp kurulduğu yerler) ───────────────────────────
/** Yeni kurulan programlar bu pencerenin PATH'inde olmayabilir: bilinen klasörler eklenir */
function extraPathDirs() {
    const dirs = [path.join(ROOT, 'vendor', 'ffmpeg', 'bin')];
    if (IS_WIN) {
        const la = process.env.LOCALAPPDATA;
        if (la) dirs.push(path.join(la, 'Microsoft', 'WinGet', 'Links'));
        dirs.push('C:\\ffmpeg\\bin', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin'));
    } else {
        dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin');
    }
    return dirs.filter(d => fs.existsSync(d));
}
function augmentPath() {
    const sep = IS_WIN ? ';' : ':';
    const cur = (process.env.PATH || process.env.Path || '').split(sep);
    const add = extraPathDirs().filter(d => !cur.includes(d));
    if (add.length) process.env.PATH = [...cur, ...add].join(sep);
}

// ─────────────────────────── kurulum adımları ───────────────────────────
function ensureConfig() {
    const cfg = path.join(DATA_DIR, 'config.json');
    if (fs.existsSync(cfg)) return ok('Ayar dosyası var');
    const ex = path.join(DATA_DIR, 'config.example.json');
    if (fs.existsSync(ex)) { fs.copyFileSync(ex, cfg); ok('Ayar dosyası oluşturuldu (veri/config.json)'); }
}

const npmCmd = () => (IS_WIN ? 'npm.cmd' : 'npm');
function lockHash() {
    try { return crypto.createHash('sha1').update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))).digest('hex'); } catch (e) { return ''; }
}
const STAMP = () => path.join(ROOT, 'node_modules', '.sungate-paketler');

/** Node paketleri: hiç yoksa ya da package-lock değiştiyse kurulur */
function ensurePackages({ force = false } = {}) {
    const nm = path.join(ROOT, 'node_modules');
    const want = lockHash();
    let have = '';
    try { have = fs.readFileSync(STAMP(), 'utf8').trim(); } catch (e) { }
    const present = fs.existsSync(path.join(nm, 'express'));
    if (present && !force && (have === want || !have)) {
        if (!have && want) try { fs.writeFileSync(STAMP(), want); } catch (e) { }
        return ok('Paketler hazır');
    }
    step(present ? 'Paketler güncelleniyor…' : 'Paketler kuruluyor (ilk açılış; birkaç dakika sürebilir)…');
    const args = present ? ['install', '--no-audit', '--no-fund'] : ['ci', '--no-audit', '--no-fund'];
    if (!run(npmCmd(), args)) {
        warn('Paketler kurulamadı. İnternet bağlantısını kontrol edip tekrar deneyin.');
        return false;
    }
    try { fs.writeFileSync(STAMP(), want); } catch (e) { }
    ok('Paketler kuruldu');
    return true;
}

/** Bu sistemde FFmpeg'i kuracak komut (yoksa null) */
function ffmpegInstaller() {
    if (IS_WIN) return has('winget', ['--version']) ? ['winget', ['install', '-e', '--id', 'Gyan.FFmpeg']] : null;
    if (IS_MAC) return has('brew') ? ['brew', ['install', 'ffmpeg']] : null;
    if (has('apt-get', ['--version'])) return ['sudo', ['apt-get', 'install', '-y', 'ffmpeg']];
    if (has('dnf')) return ['sudo', ['dnf', 'install', '-y', 'ffmpeg']];
    if (has('pacman', ['-V'])) return ['sudo', ['pacman', '-S', '--noconfirm', 'ffmpeg']];
    if (has('zypper')) return ['sudo', ['zypper', 'install', '-y', 'ffmpeg']];
    return null;
}

async function ensureFfmpeg() {
    augmentPath();
    if (has('ffmpeg', ['-version'])) return ok('FFmpeg var');
    warn('FFmpeg bulunamadı: videolar dönüştürülemez (bilgisayardaki dosyalar, altyazı, YouTube).');
    const inst = ffmpegInstaller();
    if (!inst) {
        say(IS_MAC
            ? '    Kurmak için: https://brew.sh adresindeki komutla Homebrew kurun, sonra bu dosyayı yeniden açın.'
            : '    Kurmak için: https://ffmpeg.org/download.html');
        return false;
    }
    if (!(await ask(`FFmpeg şimdi kurulsun mu? (${inst[0]} ${inst[1].join(' ')})`))) return false;
    if (!IS_WIN && inst[0] === 'sudo') say('    Bilgisayarın şifresi istenebilir.');
    run(inst[0], inst[1]);
    augmentPath();
    if (has('ffmpeg', ['-version'])) return ok('FFmpeg kuruldu');
    warn('FFmpeg kuruldu ama bu pencerede bulunamadı. SunGate\'i kapatıp yeniden açın.');
    return false;
}

/** GitHub'daki yt-dlp dosyası: bu işletim sistemi ve işlemci için */
function ytDlpAsset(platform = process.platform, arch = process.arch) {
    if (platform === 'win32') return arch === 'ia32' ? 'yt-dlp_x86.exe' : 'yt-dlp.exe';
    if (platform === 'darwin') return 'yt-dlp_macos';
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
    if (arch === 'arm') return 'yt-dlp_linux_armv7l';
    return 'yt-dlp_linux';
}
const localYtDlp = () => path.join(ROOT, 'vendor', IS_WIN ? 'yt-dlp.exe' : 'yt-dlp');

function findYtDlp() {
    if (fs.existsSync(localYtDlp())) return localYtDlp();
    for (const dir of (process.env.PATH || '').split(IS_WIN ? ';' : ':')) {
        const p = dir && path.join(dir, IS_WIN ? 'yt-dlp.exe' : 'yt-dlp');
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

async function download(url, dest) {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const tmp = dest + '.indiriliyor';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000000) throw new Error('dosya beklenenden küçük');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    if (!IS_WIN) fs.chmodSync(dest, 0o755);
    return buf.length;
}

async function ensureYtDlp() {
    const found = findYtDlp();
    if (found) return ok(`yt-dlp var${found === localYtDlp() ? '' : ` (${found})`}`);
    warn('yt-dlp bulunamadı: YouTube, Twitch ve çoğu sitedeki videolar açılmaz.');
    const asset = ytDlpAsset();
    if (!(await ask(`yt-dlp indirilsin mi? (github.com/yt-dlp, ~${IS_MAC ? 35 : 20} MB)`))) return false;
    try {
        const n = await download(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`, localYtDlp());
        ok(`yt-dlp indirildi (${Math.round(n / 1048576)} MB)`);
        return true;
    } catch (e) {
        warn(`yt-dlp indirilemedi (${e.message}). İnternet bağlantısını kontrol edip tekrar deneyin.`);
        return false;
    }
}

/** Linux: uygulama menüsüne "SunGate Cast" kısayolu (bir kez) */
function ensureLinuxMenuEntry() {
    if (IS_WIN || IS_MAC) return;
    const dir = path.join(os.homedir(), '.local', 'share', 'applications');
    const file = path.join(dir, 'sungate-cast.desktop');
    if (fs.existsSync(file)) return;
    try {
        fs.mkdirSync(dir, { recursive: true });
        const icon = ['icon-512.png', 'icon-192.png', 'icon.png'].map(f => path.join(ROOT, 'public', f)).find(f => fs.existsSync(f)) || 'video-display';
        fs.writeFileSync(file, desktopEntry({ name: 'SunGate Cast', exec: `"${path.join(ROOT, 'mac-linux', 'baslat.sh')}"`, icon, terminal: true }));
        ok('Uygulama menüsüne "SunGate Cast" eklendi');
    } catch (e) { /* menü kısayolu olmasa da çalışır */ }
}

function desktopEntry({ name, exec, icon = 'video-display', terminal = false, extra = '' }) {
    return `[Desktop Entry]\nType=Application\nName=${name}\nComment=${tx("TV'ye video gönderme paneli")}\nExec=${exec}\nIcon=${icon}\nTerminal=${terminal}\nCategories=AudioVideo;Video;\n${extra}`;
}

async function prepare() {
    step('Hazırlık');
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (nodeMajor < MIN_NODE) {
        warn(`Node.js ${process.versions.node} çok eski; en az ${MIN_NODE} gerekli. https://nodejs.org adresinden LTS sürümünü kurun.`);
        return false;
    }
    ok(`Node.js ${process.versions.node}`);
    tidyFolder();
    ensureConfig();
    if (!ensurePackages()) return false;
    await ensureFfmpeg();
    await ensureYtDlp();
    ensureLinuxMenuEntry();
    return true;
}

/**
 * Eski sürümün proje klasörüne yazdığı dosyaları veri/ (ve yt-dlp'yi vendor/) klasörüne taşır; otomatik
 * başlatma kısayolu eski yerdeki arka plan dosyasını gösteriyorsa yeniler. Sunucu çalışmıyorken çağrılır.
 */
function tidyFolder() {
    let moved = [];
    try { moved = require(path.join(__dirname, '..', 'src', 'Paths.js')).migrate({ root: ROOT, dataDir: DATA_DIR }); } catch (e) { /* taşınamadı */ }
    if (moved.length) ok(`Ayarlar ve kayıtlar veri/ klasörüne taşındı (${moved.length} öğe)`);
    if (IS_WIN && autostartState()) {
        // Kısayol dosyasında yol hem tek hem çift baytlık yazılabilir: ikisine de bakılır
        let lnk = '';
        try { const b = fs.readFileSync(autostartFiles().file); lnk = b.toString('latin1') + b.toString('utf16le'); } catch (e) { /* okunamadı */ }
        if (lnk && !lnk.includes('arkaplan.vbs')) cmdAutostart(true).catch(() => { });
    }
}

// ─────────────────────────── süreçler ───────────────────────────
function rotateLog() {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    try {
        if (fs.statSync(LOG_FILE).size > 5 * 1048576) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    } catch (e) { }
}

/** Bu klasörün bekci.js / server.js'ini çalıştıran süreçler: [{ pid, kind }] */
function findOwnProcesses() {
    const targets = [[BEKCI, 'bekci'], [SERVER, 'server']].map(([p, k]) => [path.resolve(p).toLowerCase(), k]);
    let rows = [];
    try {
        if (IS_WIN) {
            const ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }";
            const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
            rows = String(r.stdout || '').split(/\r?\n/).map(l => l.split('\t'));
        } else {
            const r = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 10000 });
            rows = String(r.stdout || '').split('\n').map(l => { const m = /^\s*(\d+)\s+(.*)$/.exec(l); return m ? [m[1], m[2]] : []; });
        }
    } catch (e) { return []; }
    const out = [];
    for (const [pid, cmd] of rows) {
        if (!pid || !cmd || Number(pid) === process.pid) continue;
        const c = cmd.toLowerCase().replace(/\//g, IS_WIN ? '\\' : '/');
        const hit = targets.find(([t]) => c.includes(t));
        if (hit) out.push({ pid: Number(pid), kind: hit[1] });
    }
    return out;
}

function killTree(pid) {
    if (IS_WIN) { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return; }
    try { process.kill(-pid, 'SIGTERM'); } catch (e) { try { process.kill(pid, 'SIGTERM'); } catch (e2) { } }
}

async function stop({ quiet = false } = {}) {
    // Önce bekçi (yoksa kapatılan sunucuyu hemen yeniden başlatır), sonra sunucu
    let list = findOwnProcesses();
    const n = list.length;
    for (const k of ['bekci', 'server']) {
        for (const p of list.filter(x => x.kind === k)) killTree(p.pid);
        await new Promise(r => setTimeout(r, 600));
    }
    if (!IS_WIN) {
        await new Promise(r => setTimeout(r, 2500));
        list = findOwnProcesses();
        for (const p of list) { try { process.kill(p.pid, 'SIGKILL'); } catch (e) { } }
    }
    // Zorla kapatılan sunucu bu izi silemez; bilerek durdurma "düzgün kapanmadı" sayılmasın (src/Diagnostics.js)
    if (n) { try { fs.unlinkSync(path.join(LOG_DIR, 'calisiyor.json')); } catch (e) { /* yok */ } }
    if (!quiet) say(n ? `SunGate durduruldu (${n} süreç).` : 'Çalışan SunGate sunucusu bulunamadı.');
    return n;
}

/** Bekçiyle sunucuyu başlatır. arkaplan: pencere olmadan, çıktı günlüğe */
function spawnServer({ background }) {
    augmentPath();
    const env = { ...process.env };
    if (background) {
        rotateLog();
        const fd = fs.openSync(LOG_FILE, 'a');
        const child = spawn(process.execPath, [BEKCI], { cwd: ROOT, env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
        child.unref();
        fs.closeSync(fd);
        return child;
    }
    return spawn(process.execPath, [BEKCI], { cwd: ROOT, env, stdio: 'inherit' });
}

// ─────────────────────────── komutlar ───────────────────────────
async function cmdStart(flags) {
    if (flags.has('--sorma')) interactive = false;
    say('===================================================');
    say('    SunGate Cast — TV Yansıtma');
    say('===================================================');
    const p = port();
    if (await isRunning(p)) {
        say('\nSunGate zaten çalışıyor.');
        printAddresses(p);
        if (!flags.has('--tarayici-yok')) openBrowser(`http://localhost:${p}`);
        return 0;
    }
    if (!(await prepare())) {
        say('\nSunGate başlatılamadı. Yukarıdaki uyarıya bakın.');
        return 1;
    }
    const background = flags.has('--arkaplan');
    step(background ? 'Sunucu arka planda başlatılıyor…' : 'Sunucu başlatılıyor…');
    const child = spawnServer({ background });
    const up = await waitRunning(background ? 45000 : 60000, p);
    if (!up) {
        if (background) say(`\nSunucu açılmadı. Günlüğe bakın: ${LOG_FILE}`);
        else say('\nSunucu henüz cevap vermiyor; yukarıdaki kayıtlara bakın.');
        if (background) return 1;
    } else {
        ok('SunGate çalışıyor');
        printAddresses(p);
        if (!flags.has('--tarayici-yok')) openBrowser(`http://localhost:${p}`);
    }
    if (background) {
        say('\nPencereyi kapatabilirsiniz; SunGate arka planda çalışmaya devam eder. Durdurmak için: Durdur');
        return 0;
    }
    say('\nYayın izlerken bu pencereyi KAPATMAYIN. Kapatmak için pencereyi kapatın veya Ctrl+C.\n');
    const stopChild = () => { try { child.kill('SIGTERM'); } catch (e) { } };
    process.on('SIGINT', stopChild);
    process.on('SIGTERM', stopChild);
    return await new Promise(r => child.on('exit', (code) => r(code || 0)));
}

/** Otomatik başlatma servisi için: soru yok, tarayıcı yok, ön planda (servis yöneticisi izler) */
async function cmdService() {
    interactive = false;
    if (await isRunning()) { say('SunGate zaten çalışıyor.'); return 0; }
    if (!(await prepare())) return 1;
    const child = spawnServer({ background: false });
    const stopChild = () => { try { child.kill('SIGTERM'); } catch (e) { } };
    process.on('SIGINT', stopChild);
    process.on('SIGTERM', stopChild);
    return await new Promise(r => child.on('exit', (code) => r(code || 0)));
}

async function cmdUpdate() {
    step('yt-dlp güncelleniyor (YouTube çalışmazsa bunu deneyin)');
    const y = findYtDlp();
    if (!y) await ensureYtDlp();
    else if (y === localYtDlp()) {
        if (!run(y, ['-U'])) {
            warn('Kendi kendine güncellenemedi; yeni sürüm indiriliyor.');
            try { await download(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytDlpAsset()}`, y); ok('yt-dlp güncellendi'); } catch (e) { warn(`İndirilemedi: ${e.message}`); }
        }
    } else say(`    Sistemde kurulu yt-dlp kullanılıyor (${y}); kurduğunuz yerden güncelleyin (brew upgrade yt-dlp / pip install -U yt-dlp).`);
    step('Paketler');
    ensurePackages({ force: true });
    if (await isRunning()) say('\nDeğişikliklerin geçmesi için SunGate\'i durdurup yeniden başlatın.');
    return 0;
}

async function cmdStatus() {
    augmentPath();
    const p = port();
    const up = await isRunning(p);
    say(up ? 'SunGate ÇALIŞIYOR' : 'SunGate çalışmıyor');
    if (up) printAddresses(p);
    say('');
    say(`  Node.js   ${process.versions.node}`);
    say(`  FFmpeg    ${tx(has('ffmpeg', ['-version']) ? 'var' : 'YOK')}`);
    const y = findYtDlp();
    say(`  yt-dlp    ${y ? y : tx('YOK')}`);
    say(`  Paketler  ${fs.existsSync(path.join(ROOT, 'node_modules', 'express')) ? 'kurulu' : 'kurulmamış'}`);
    say(`  Otomatik  ${autostartState() ? 'açık' : 'kapalı'}`);
    const procs = findOwnProcesses();
    if (procs.length) say(`  Süreçler  ${procs.map(x => `${x.kind}:${x.pid}`).join(', ')}`);
    return 0;
}

// ── Otomatik başlatma (bilgisayar açılınca arka planda) ──
function autostartFiles() {
    if (IS_WIN) return { file: path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'SunGate Cast.lnk') };
    if (IS_MAC) return { file: path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.sungate.cast.plist') };
    return { file: path.join(os.homedir(), '.config', 'autostart', 'sungate-cast.desktop') };
}
const autostartState = () => fs.existsSync(autostartFiles().file);

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function cmdAutostart(on) {
    const { file } = autostartFiles();
    if (!on) {
        if (IS_MAC && fs.existsSync(file)) spawnSync('launchctl', ['unload', file], { stdio: 'ignore' });
        if (fs.existsSync(file)) { fs.unlinkSync(file); say('Otomatik başlatma KAPALI. Çalışan sunucuyu durdurmak için: Durdur'); }
        else say('Otomatik başlatma zaten kapalı.');
        return 0;
    }
    if (IS_WIN) {
        const vbs = path.join(ROOT, 'scripts', 'arkaplan.vbs');
        const ps = [
            `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${file.replace(/'/g, "''")}');`,
            "$s.TargetPath = 'wscript.exe';",
            `$s.Arguments = '"${vbs.replace(/'/g, "''")}"';`,
            `$s.WorkingDirectory = '${ROOT.replace(/'/g, "''")}';`,
            "$s.Description = 'SunGate Cast sunucusu (arka plan)';",
            '$s.Save()'
        ].join(' ');
        if (!run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'ignore' })) { warn('Kısayol oluşturulamadı.'); return 1; }
    } else if (IS_MAC) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        rotateLog();
        fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.sungate.cast</string>
  <key>ProgramArguments</key>
  <array><string>${xml(process.execPath)}</string><string>${xml(SELF)}</string><string>servis</string></array>
  <key>WorkingDirectory</key><string>${xml(ROOT)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`);
        spawnSync('launchctl', ['unload', file], { stdio: 'ignore' });
        spawnSync('launchctl', ['load', file], { stdio: 'ignore' });
        // launchd hemen de başlatır (RunAtLoad): ikinci kez başlatmayı sormaya gerek yok
        say('Otomatik başlatma AÇIK: bilgisayar her açıldığında SunGate arka planda başlar.');
        if (await waitRunning(60000)) { ok('SunGate çalışıyor'); printAddresses(); }
        else say(`  Sunucu henüz cevap vermiyor; günlük: ${LOG_FILE}`);
        return 0;
    } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const exec = `"${process.execPath}" "${SELF}" baslat --arkaplan --tarayici-yok --sorma`;
        fs.writeFileSync(file, desktopEntry({ name: 'SunGate Cast', exec, extra: 'X-GNOME-Autostart-enabled=true\n' }));
    }
    say('Otomatik başlatma AÇIK: bilgisayar her açıldığında SunGate arka planda başlar.');
    if (!IS_WIN && !IS_MAC) say('  (Masaüstü oturumu açılınca başlar.)');
    if (!(await isRunning()) && await ask('SunGate şimdi de arka planda başlatılsın mı?')) {
        return cmdStart(new Set(['--arkaplan']));
    }
    return 0;
}

async function cmdYoutube() {
    step('YouTube "Yansıt" bileşeni kuruluyor (yt-cast-receiver, açık kaynak)');
    if (!run(npmCmd(), ['install', '--prefix', path.join('vendor', 'ytcr'), 'yt-cast-receiver@2.1.0', '--no-audit', '--no-fund'])) {
        warn('Kurulum başarısız. İnternet bağlantısını kontrol edip tekrar deneyin.');
        return 1;
    }
    ok('Kuruldu. SunGate\'i durdurup yeniden başlatın.');
    if (IS_WIN) say('  Windows güvenlik duvarı sorarsa "Özel ağlar" için izin verin.');
    return 0;
}

async function cmdMenu() {
    const items = [
        ['SunGate\'i başlat', () => cmdStart(new Set())],
        ['Arka planda başlat (pencere olmadan)', () => cmdStart(new Set(['--arkaplan']))],
        ['Durdur', () => stop()],
        ['Durum', () => cmdStatus()],
        ['YouTube motorunu güncelle (YouTube çalışmazsa)', () => cmdUpdate()],
        [`Bilgisayar açılınca başlat: ${autostartState() ? 'KAPAT' : 'AÇ'}`, () => cmdAutostart(!autostartState())],
        ['YouTube "Yansıt" bileşenini kur', () => cmdYoutube()]
    ];
    say('SunGate Cast — İşlemler\n');
    items.forEach(([t], i) => say(`  ${i + 1}) ${tx(t)}`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await new Promise(r => rl.question(tx('\nSeçiminiz (1-7): '), (x) => { rl.close(); r(x); }));
    const it = items[Number(a) - 1];
    if (!it) { say('Çıkılıyor.'); return 0; }
    say('');
    return await it[1]();
}

async function main(argv) {
    const [cmd = 'baslat', ...rest] = argv;
    const flags = new Set(rest);
    switch (cmd) {
        case 'baslat': case 'start': return cmdStart(flags);
        case 'durdur': case 'stop': await stop(); return 0;
        case 'guncelle': case 'update': return cmdUpdate();
        case 'durum': case 'status': return cmdStatus();
        case 'otomatik': return cmdAutostart(rest[0] !== 'kapat' && rest[0] !== 'off');
        case 'youtube-kur': return cmdYoutube();
        case 'servis': return cmdService();
        case 'islemler': case 'menu': return cmdMenu();
        default:
            say(`Bilinmeyen komut: ${cmd}\nKomutlar: baslat, durdur, guncelle, durum, otomatik ac|kapat, youtube-kur, islemler`);
            return 2;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(tx('\nHata:'), e && e.message ? e.message : e); process.exitCode = 1; });
}

module.exports = { ytDlpAsset, desktopEntry, findOwnProcesses, port, lanIp, main, launcherLang, tx };
