/**
 * ArchiveCatalog — Internet Archive'daki (archive.org) telifi dolmuş klasik filmler.
 *
 * Sadece 1930 ve öncesinde yayımlanmış filmler listelenir: bunların ABD'deki telif süresi
 * dolmuştur (kamu malı) ve Internet Archive bunları ücretsiz, yasal olarak sunar.
 * Arşivin "feature_films" koleksiyonunda kullanıcıların yüklediği daha yeni (telifli olabilecek)
 * filmler de vardır; yıl sınırı onları dışarıda bırakmak içindir. Sınırı gevşetmeyin.
 *
 * Giriş/üyelik gerekmez. Filmler düz .mp4 dosyalarıdır; TV'ye FFmpeg üzerinden gönderilir.
 */

const Logger = require('./Logger');

const UA = 'SunGateCast/1.0 (ev kullanimi; archive.org public API)';
const MAX_YEAR = 1930;
const CACHE_MS = 30 * 60 * 1000;
const cache = new Map();

async function getJson(url, timeoutMs = 15000) {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

/** Arama metnini güvenli hale getirir: sorgu dilinin özel karakterleri ve işleçleri atılır */
function cleanQuery(q) {
    return String(q || '')
        .replace(/[+\-&|!(){}\[\]^"~*?:\\/]/g, ' ')
        .replace(/\b(AND|OR|NOT|TO)\b/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** archive.org arama adresi (saf fonksiyon: test edilebilir) */
function buildSearchUrl(q, rows = 48) {
    const text = cleanQuery(q);
    let query = `collection:(feature_films OR silent_films) AND mediatype:movies AND year:[1888 TO ${MAX_YEAR}]`;
    if (text) query += ` AND (title:(${text}) OR creator:(${text}) OR subject:(${text}))`;
    const p = new URLSearchParams({ q: query, rows: String(rows), output: 'json' });
    for (const f of ['identifier', 'title', 'year', 'creator', 'downloads']) p.append('fl[]', f);
    p.append('sort[]', 'downloads desc');
    return `https://archive.org/advancedsearch.php?${p}`;
}

async function search(q) {
    const key = cleanQuery(q).toLowerCase();
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;

    Logger.info('ARCHIVE', `🎞️ Klasik film aranıyor: "${key || 'en çok izlenenler'}"`);
    const data = await getJson(buildSearchUrl(q));
    const docs = (data && data.response && data.response.docs) || [];
    const items = docs
        .filter(d => d.identifier && d.title && Number(d.year) <= MAX_YEAR)
        .map(d => ({
            id: String(d.identifier),
            title: String(Array.isArray(d.title) ? d.title[0] : d.title).slice(0, 160),
            year: Number(d.year) || null,
            creator: String(Array.isArray(d.creator) ? d.creator.slice(0, 2).join(', ') : d.creator || '').slice(0, 100),
            thumbnail: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
            page: `https://archive.org/details/${encodeURIComponent(d.identifier)}`
        }));
    cache.set(key, { at: Date.now(), items });
    while (cache.size > 40) cache.delete(cache.keys().next().value);
    return items;
}

/**
 * Bir arşiv kaydındaki dosyalardan TV'ye gönderilecek olanı seçer (saf fonksiyon).
 * Tercih: H.264/MP4 > diğer MP4 > MKV/AVI/MPEG/OGV. Aynı türde en uzun olan (asıl film; fragman değil).
 * @param {Array<{name:string, format?:string, length?:string, size?:string}>} files
 * @returns {{ name: string, duration: number } | null}
 */
function pickFile(files) {
    const seconds = (len) => {
        const s = String(len || '');
        if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(Number(s));
        const m = s.split(':').map(Number);
        return m.length > 1 && m.every(Number.isFinite) ? m.reduce((t, x) => t * 60 + x, 0) : 0;
    };
    const rank = (f) => {
        const name = String(f.name || '').toLowerCase(), fmt = String(f.format || '').toLowerCase();
        if (/thumb|sample|trailer/.test(name)) return 0;
        if (name.endsWith('.mp4') && /h\.264|mpeg4/.test(fmt) && !/512kb/.test(fmt)) return 5;
        if (name.endsWith('.mp4')) return 4;
        if (name.endsWith('.mkv')) return 3;
        if (/\.(avi|mpe?g|m4v|mov)$/.test(name)) return 2;
        if (name.endsWith('.ogv')) return 1;
        return 0;
    };
    const candidates = (files || []).map(f => ({ name: f.name, rank: rank(f), duration: seconds(f.length), size: Number(f.size) || 0 })).filter(c => c.rank > 0);
    if (!candidates.length) return null;
    // Önce asıl filmi bul (en uzun parça), sonra onunla aynı uzunluktaki en iyi biçimi seç
    const longest = Math.max(...candidates.map(c => c.duration));
    const main = candidates.filter(c => !longest || c.duration >= longest * 0.9);
    main.sort((a, b) => (b.rank - a.rank) || (b.size - a.size));
    return { name: main[0].name, duration: main[0].duration };
}

/** Kaydın oynatılabilir dosya adresini ve süresini bulur */
async function resolve(id) {
    if (!/^[\w.\-]{1,120}$/.test(String(id || ''))) throw Object.assign(new Error('Geçersiz film kimliği.'), { code: 'BAD_INPUT' });
    const meta = await getJson(`https://archive.org/metadata/${encodeURIComponent(id)}`);
    // Yıl kimi kayıtta "year", kimi kayıtta "date" (1916 veya 1916-12-24) alanındadır
    const md = (meta && meta.metadata) || {};
    const first = (v) => String(Array.isArray(v) ? v[0] : v || '');
    const year = Number(first(md.year)) || Number((/^(\d{4})/.exec(first(md.date)) || [])[1]);
    // Listeye girmeyen (yeni/telifli olabilecek) kayıtlar adres elle yazılarak da açılamasın
    if (!(year <= MAX_YEAR)) throw Object.assign(new Error('Bu kayıt kamu malı klasikler listesinde değil.'), { code: 'ARCHIVE_NOT_ALLOWED' });
    const file = pickFile(meta.files);
    if (!file) throw Object.assign(new Error('Bu kayıtta oynatılabilir video dosyası yok.'), { code: 'ARCHIVE_NO_VIDEO' });
    const title = String(Array.isArray(meta.metadata.title) ? meta.metadata.title[0] : meta.metadata.title || id).slice(0, 160);
    return {
        id, title, year,
        url: `https://archive.org/download/${encodeURIComponent(id)}/${file.name.split('/').map(encodeURIComponent).join('/')}`,
        duration: file.duration
    };
}

module.exports = { search, resolve, buildSearchUrl, pickFile, cleanQuery, MAX_YEAR };
