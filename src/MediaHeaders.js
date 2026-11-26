/**
 * MediaHeaders — Tarayıcının video isterken gönderdiği başlıkları (çerez, Referer, Origin,
 * User-Agent) sunucu tarafında aynen kullanmak için saklar.
 *
 * Bazı siteler videoyu sadece oturum çerezi ya da doğru Referer/Origin ile verir. SunGate tarayıcı
 * eklentisi, sekmede oynayan videonun isteklerinde gördüğü başlıkları alan adına göre gönderir;
 * sunucu o alan adına giden her isteğinde (liste, parça, FFmpeg) bunları ekler.
 * Sadece bellekte tutulur, diske yazılmaz ve birkaç saat sonra silinir.
 */

const TTL_MS = 6 * 3600 * 1000;
const MAX_HOSTS = 60;
const MAX_VALUE = 8192;
// Başka başlık (Host, Range, Content-Length…) kabul edilmez: istek bozulmasın, sunucu kandırılamasın
const ALLOWED = { cookie: 'Cookie', origin: 'Origin', referer: 'Referer', 'user-agent': 'User-Agent', authorization: 'Authorization' };

/** @type {Map<string, { headers: Object<string,string>, at: number }>} */
const store = new Map();
let now = () => Date.now();

/** Alan adını küçük harfe çevirir; geçersizse '' */
function normHost(h) {
    const s = String(h || '').trim().toLowerCase();
    return /^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(s) ? s.replace(/:\d+$/, '') : '';
}

/** {cookie, referer, …} → {Cookie, Referer, …}; satır sonu içeren ve izinsiz başlıklar atılır */
function sanitize(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
        const name = ALLOWED[String(k).toLowerCase()];
        if (!name || typeof v !== 'string') continue;
        const val = v.replace(/[\r\n\0]/g, '').trim();
        if (!val || val.length > MAX_VALUE) continue;
        if ((name === 'Referer' || name === 'Origin') && !/^https?:\/\//i.test(val)) continue;
        out[name] = val;
    }
    return out;
}

/**
 * Eklentiden gelen alan adı → başlık eşlemesini kaydeder.
 * @param {Object<string, Object<string,string>>} map  ör. { "cdn.site.com": { cookie: "a=1", referer: "https://site.com/" } }
 * @returns {number} kaydedilen alan adı sayısı
 */
function set(map) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return 0;
    let n = 0;
    for (const [rawHost, h] of Object.entries(map).slice(0, 20)) {
        const host = normHost(rawHost);
        const headers = sanitize(h);
        if (!host || !Object.keys(headers).length) continue;
        store.delete(host); // en yeni sona
        store.set(host, { headers, at: now() });
        n++;
    }
    while (store.size > MAX_HOSTS) store.delete(store.keys().next().value);
    return n;
}

/** Bir adres için saklanan başlıklar (yoksa {}). Tam alan adı yoksa üst alan adına bakar (a.cdn.x.com → cdn.x.com). */
function forUrl(url) {
    let host;
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return {}; }
    const t = now();
    for (let h = host; h && h.includes('.'); h = h.slice(h.indexOf('.') + 1)) {
        const e = store.get(h);
        if (!e) continue;
        if (t - e.at > TTL_MS) { store.delete(h); continue; }
        return { ...e.headers };
    }
    return {};
}

/**
 * Varsayılan başlıkların üzerine saklananları ekler (saklanan, tarayıcının gerçekte gönderdiğidir).
 * @param {Object<string,string>} base
 * @param {string} url
 */
function merge(base, url) {
    return { ...base, ...forUrl(url) };
}

/** FFmpeg -headers biçimi: "Ad: değer\r\n…" */
function toFfmpeg(headers) {
    return Object.entries(headers).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, '')}\r\n`).join('');
}

function clear() { store.clear(); }
function _setNow(fn) { now = fn; }

module.exports = { set, forUrl, merge, toFfmpeg, sanitize, clear, _setNow };
