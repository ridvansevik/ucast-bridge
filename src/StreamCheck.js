/**
 * StreamCheck — yt-dlp'nin verdiği akış adresi gerçekten açılıyor mu?
 *
 * YouTube bazen baştan ölü bir adres verir (HTTP 403); adresler ayrıca birkaç saat sonra geçersiz olur
 * (film uzun süre duraklatılınca). Çözüm iki durumda da aynı: adresi yeniden almak.
 *   dead(url)     göndermeden önce bakılır; ölüyse HTTP kodu, açılıyorsa ya da belli değilse 0
 *   DENIED_RE     oynatırken FFmpeg'in "adres reddedildi" satırı
 */
const MediaHeaders = require('./MediaHeaders');

const DEAD_STATUS = new Set([401, 403, 404, 410]);
const DENIED_RE = /(?:HTTP error|Server returned) (?:401|403|410)\b/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * FFmpeg'in isteğinin aynısı gönderilir, cevap başlığı görülünce kapatılır (video indirilmez).
 * Zaman aşımı / bağlantı hatası ölü sayılmaz: kararı FFmpeg verir.
 * @returns {Promise<number>}
 */
async function dead(url, { referer = '', timeoutMs = 4000, fetchFn = fetch } = {}) {
    if (!/^https?:\/\//i.test(String(url || ''))) return 0;
    const base = { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-' };
    if (/^https?:\/\//i.test(referer || '')) {
        base.Referer = String(referer).replace(/[\r\n]/g, '');
        try { base.Origin = new URL(base.Referer).origin; } catch (e) { /* geçersiz sayfa adresi: Origin'siz */ }
    }
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeoutMs);
    try {
        const res = await fetchFn(url, { headers: MediaHeaders.merge(base, url), signal: stop.signal });
        return DEAD_STATUS.has(res.status) ? res.status : 0;
    } catch (e) {
        return 0;
    } finally {
        clearTimeout(timer);
        stop.abort(); // gövde okunmaz
    }
}

module.exports = { dead, DENIED_RE };
