/**
 * Paths — SunGate'in kendi dosyalarının yeri.
 *
 * Program kodu proje klasöründe; çalışırken oluşan her şey (ayarlar, kaldığın yerler, izleme geçmişi,
 * önbellekler, kayıtlar, telefondan yüklenenler, günlükler, geçici dosyalar) `veri/` klasöründe durur.
 * Böylece proje klasöründe sadece başlatıcılar ve program kalır.
 *
 * Eski sürümler bu dosyaları proje klasörünün kendisine yazıyordu: `migrate()` (başlatıcı ve sunucu
 * açılırken çağırır) onları bir kez `veri/`ye taşır. Modüller yüklenirken hiçbir şey taşınmaz (testler
 * gerçek dosyalara dokunmasın).
 *
 * Ortam: SUNGATE_DATA veri klasörünü değiştirir.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.resolve(process.env.SUNGATE_DATA || path.join(ROOT, 'veri'));

/** veri/ içindeki bir dosyanın / klasörün yolu */
const data = (...parts) => path.join(DATA, ...parts);

/** Eski sürümlerin proje klasörüne yazdığı dosyalar ve klasörler */
const LEGACY_FILES = [
    'config.json', 'resume.json', 'watched.json', 'stats.json', 'intro.json', 'favorites.json', 'queue.json',
    'schedules.json', 'xtream-account.json', 'guvenlik.json', 'ytcast.json', 'cookies.txt',
    'epg-cache.json', 'tmdb-cache.json'
];
const LEGACY_DIRS = ['kayitlar', 'uploads', 'logs', 'altyazilar'];
// Sadece geçici: taşınmaz, silinir (yeniden oluşur)
const LEGACY_TEMP_DIRS = ['hls_output'];

/**
 * Eski yerdeki dosyaları veri klasörüne taşır. Aynı dosya iki yerde de varsa yenisi kalır (eski
 * sunucu bu arada eski yere yazmış olabilir); veri klasöründeki daha yeniyse eski yerdeki olduğu gibi bırakılır.
 * @param {{ root?: string, dataDir?: string }} [o]
 * @returns {string[]} taşınan / temizlenen adlar
 */
function migrate({ root = ROOT, dataDir = DATA } = {}) {
    const done = [];
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) { return done; }
    const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };
    for (const name of LEGACY_FILES) {
        const from = path.join(root, name), to = path.join(dataDir, name);
        if (!fs.existsSync(from)) continue;
        try {
            if (!fs.existsSync(to) || mtime(from) > mtime(to)) { fs.renameSync(from, to); done.push(name); }
        } catch (e) { /* kullanımda: bir dahaki açılışta */ }
    }
    for (const name of LEGACY_DIRS) {
        const from = path.join(root, name), to = path.join(dataDir, name);
        let st;
        try { st = fs.statSync(from); } catch (e) { continue; }
        if (!st.isDirectory()) continue;
        try {
            if (!fs.existsSync(to)) fs.renameSync(from, to);
            else {
                // İkisi de var: içindekiler tek tek taşınır (aynı adlı olan varsa eskisi yerinde kalır)
                for (const f of fs.readdirSync(from)) {
                    const t = path.join(to, f);
                    if (!fs.existsSync(t)) fs.renameSync(path.join(from, f), t);
                }
                if (!fs.readdirSync(from).length) fs.rmdirSync(from);
            }
            done.push(name + '/');
        } catch (e) { /* kullanımda */ }
    }
    for (const name of LEGACY_TEMP_DIRS) {
        const from = path.join(root, name);
        if (!fs.existsSync(from)) continue;
        try { fs.rmSync(from, { recursive: true, force: true }); done.push(name + '/'); } catch (e) { /* kullanımda */ }
    }
    // yt-dlp artık vendor/ içinde (proje klasöründe tek büyük .exe kalmasın)
    for (const name of ['yt-dlp.exe', 'yt-dlp']) {
        const from = path.join(root, name), to = path.join(root, 'vendor', name);
        if (!fs.existsSync(from)) continue;
        try {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            if (!fs.existsSync(to) || mtime(from) > mtime(to)) fs.renameSync(from, to);
            else fs.unlinkSync(from);
            done.push(name);
        } catch (e) { /* çalışıyor: bir dahaki açılışta */ }
    }
    // Eski sürümün proje klasöründe bıraktığı geçici altyazılar
    try {
        for (const f of fs.readdirSync(root)) {
            if (/^temp_(subtitle|sub_range)_/.test(f) || /^(config|resume|watched|stats|favorites|queue|schedules|xtream-account|guvenlik|ytcast|epg-cache|tmdb-cache)\.json\.tmp$/.test(f)) {
                try { fs.unlinkSync(path.join(root, f)); done.push(f); } catch (e) { /* kullanımda */ }
            }
        }
    } catch (e) { /* okunamadı */ }
    return done;
}

module.exports = { ROOT, DATA, data, migrate, LEGACY_FILES, LEGACY_DIRS };
