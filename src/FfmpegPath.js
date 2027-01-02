/**
 * FfmpegPath — Windows'ta FFmpeg'i paket yöneticisinin aracı programı (shim) olmadan çalıştırır.
 *
 * Chocolatey ve Scoop, PATH'e asıl ffmpeg.exe yerine onu başlatan küçük bir program koyar. Her film açılışı
 * ve sarma bu yüzden 0,1-0,4 sn geç başlıyordu. Asıl programın klasörü bulunup bu sunucunun PATH'inde öne alınır;
 * bilgisayarın ayarları değişmez. Bulunamazsa her şey eskisi gibi çalışır.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SHIM_MAX = 2 * 1048576; // aracı program 400 KB dolayında, asıl ffmpeg en az birkaç MB

/** Chocolatey aracısına hedefini sorar (programı çalıştırmadan söyler) */
function askShim(file) {
    return new Promise((resolve) => {
        execFile(file, ['--shimgen-noop'], { timeout: 8000, windowsHide: true }, (err, out, errOut) => resolve(`${out || ''}\n${errOut || ''}`));
    });
}

/**
 * PATH'teki ilk ffmpeg.exe bir aracıysa asıl programın klasörü.
 * @returns {Promise<string|null>} null: aracı yok ya da hedefi güvenle bulunamadı
 */
async function realDir({ platform = process.platform, envPath = process.env.PATH || '', ask = askShim } = {}) {
    if (platform !== 'win32') return null;
    const size = (f) => { try { const s = fs.statSync(f); return s.isFile() ? s.size : 0; } catch (e) { return 0; } };
    const dir = envPath.split(';').map(d => d.trim().replace(/^"|"$/g, '')).find(d => path.isAbsolute(d) && size(path.join(d, 'ffmpeg.exe')));
    if (!dir) return null;
    const file = path.join(dir, 'ffmpeg.exe');
    if (size(file) > SHIM_MAX) return null;
    let text = '';
    try { text = fs.readFileSync(path.join(dir, 'ffmpeg.shim'), 'utf8'); } catch (e) { // Scoop
        // Yalnız Chocolatey aracısına sorulur: küçük bir başka ffmpeg bu seçeneği tanımaz
        if (!/[\\/]chocolatey[\\/]/i.test(file)) return null;
        text = await ask(file);
    }
    const m = /^\s*path(?: to executable)?\s*[:=]\s*"?([^"\r\n]+?\.exe)"?\s*$/im.exec(text);
    if (!m || !path.isAbsolute(m[1]) || path.basename(m[1]).toLowerCase() !== 'ffmpeg.exe') return null;
    const real = path.dirname(m[1]);
    // İkisi de orada olmalı: ffprobe başka sürümden çalışmasın
    return size(path.join(real, 'ffmpeg.exe')) > SHIM_MAX && size(path.join(real, 'ffprobe.exe')) > SHIM_MAX ? real : null;
}

/** Asıl FFmpeg klasörünü bu sunucunun PATH'inde öne alır */
async function useReal(logger = console) {
    try {
        const dir = await realDir();
        if (!dir) return null;
        process.env.PATH = `${dir};${process.env.PATH}`;
        logger.info('FFMPEG', `⚡ FFmpeg doğrudan çalıştırılıyor: ${dir}`);
        return dir;
    } catch (e) { return null; }
}

module.exports = { realDir, useReal };
