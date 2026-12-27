/**
 * JsonFile — kullanıcının kalıcı verisini (ayarlar, favoriler, kaldığın yer, sıra…) güvenle saklar.
 *
 * Yazma: geçici dosyaya yazılır, diske inmesi beklenir (fsync), önceki hali .bak olarak saklanır, sonra yerine taşınır.
 * Elektrik kesilince Windows adı değişmiş ama içi boş bir dosya bırakabiliyor; fsync bunu önler.
 * Okuma: dosya bozuksa .bak'tan geri alınır, bozuk hali incelenebilsin diye .bozuk adıyla durur. Eskiden bozuk
 * dosya boş liste sayılıyor, ilk kayıtta üzerine yazılınca her şey kayboluyordu.
 */
const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');

function rename(from, to) {
    for (let n = 0; ; n++) {
        try { return fs.renameSync(from, to); } catch (e) {
            // Virüs tarayıcı / yedekleme programı dosyayı bir an tutuyor olabilir
            if (n >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        }
    }
}

/** @param {string} file @param {any} value @param {number} [indent] @throws yazılamadıysa (eski dosya olduğu gibi kalır) */
function write(file, value, indent) {
    const text = JSON.stringify(value, null, indent);
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.copyFileSync(file, file + '.bak'); } catch (e) { /* ilk kayıt: yedeği yok */ }
    rename(tmp, file);
}

/**
 * @param {string} file
 * @param {(v: any) => boolean} [valid] içerik beklenen türde mi
 * @returns {any} dosya yoksa undefined
 * @throws dosya da yedeği de okunamıyorsa
 */
function read(file, valid = (v) => !!v && typeof v === 'object') {
    const parse = (f) => {
        const v = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!valid(v)) throw new Error('Dosya beklenen biçimde değil.');
        return v;
    };
    try {
        const v = parse(file);
        // Seyrek yazılan dosyanın (ayarlar) da yedeği olsun
        try { fs.copyFileSync(file, file + '.bak', fs.constants.COPYFILE_EXCL); } catch (e) { /* zaten var */ }
        return v;
    } catch (err) {
        if (err.code === 'ENOENT') return undefined;
        // Okuma izni gibi geçici bir sorunda dosyaya dokunulmaz
        if (err.code) throw err;
        let v;
        try { v = parse(file + '.bak'); } catch (e) { throw err; }
        try { fs.copyFileSync(file, file + '.bozuk'); fs.copyFileSync(file + '.bak', file); } catch (e) { /* yine de yedekle çalışılır */ }
        Logger.warn('DATA', `${path.basename(file)} bozulmuş (elektrik kesintisi olabilir); son sağlam yedekten geri alındı.`);
        return v;
    }
}

/** Dosyayı yedeğiyle birlikte siler */
function remove(file) {
    for (const x of ['', '.bak', '.bozuk', '.tmp']) { try { fs.unlinkSync(file + x); } catch (e) { /* zaten yok */ } }
}

module.exports = { read, write, remove };
