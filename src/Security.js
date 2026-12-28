/**
 * Security — Ev ağı denetimleri (sunucuya kimin, hangi adla bağlandığı).
 *
 *  - isLanAddress:  istek ev ağından (veya bu bilgisayardan) mı geliyor?
 *  - isTrustedHost: tarayıcının bağlandığı ad (Host başlığı) yerel bir ad mı?
 *
 * İkincisi "DNS rebinding" saldırısını keser: kötü niyetli bir web sitesi kendi alan adını
 * (ör. kotu-site.com) bir süre sonra 127.0.0.1'e / bilgisayarın ağ adresine yönlendirip,
 * tarayıcıya SunGate'i "kendi sitesi" gibi gösterebilir. O durumda Origin ile Host aynı
 * görünür ve "başka siteden gelen istek" denetimi işe yaramaz. Gerçek kullanımda ise Host
 * her zaman bir IP adresi, "localhost" ya da bilgisayarın ağ adıdır.
 */

const os = require('os');

/** Ev ağı / yerel makine adresi mi? (192.168.x.x, 10.x.x.x, 172.16-31.x.x, 127.x, 169.254.x) */
function isPrivateHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return false;
    const a = Number(m[1]), b = Number(m[2]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** IPv6 yerel adres mi? (fc00::/7 özel ağ, fe80::/10 bağlantı-yerel) */
function isLocalIpv6(ip) {
    return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}

/** İstek ev ağından (veya bu bilgisayardan) mı geliyor? */
function isLanAddress(addr) {
    if (!addr) return false;
    const ip = String(addr).replace(/^::ffff:/i, '');
    if (ip === '::1' || ip === '127.0.0.1') return true;
    if (isLocalIpv6(ip)) return true;
    return isPrivateHost(ip);
}

// Yönlendiricilerin ev ağındaki cihazlara verdiği, internette var olmayan son ekler
const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.localdomain', '.home.arpa'];

/**
 * Host başlığı yerel bir adı mı gösteriyor?
 * @param {string|undefined} hostHeader - "192.168.1.20:3000", "localhost:3000", "[::1]:3000", "MASAUSTU:3000"
 * @param {string} [machineName] - bu bilgisayarın adı (test edilebilsin diye parametre)
 */
function isTrustedHost(hostHeader, machineName = os.hostname()) {
    // Eski TV oynatıcıları (HTTP/1.0) Host göndermeyebilir; tarayıcılar her zaman gönderir
    if (!hostHeader) return true;
    let h = String(hostHeader).trim().toLowerCase();
    if (h.startsWith('[')) {
        const end = h.indexOf(']');
        h = end === -1 ? h.slice(1) : h.slice(1, end);
        return h === '::1' || isLocalIpv6(h);
    }
    h = h.replace(/:\d+$/, '').replace(/\.$/, '');
    if (!h) return true;
    if (isPrivateHost(h)) return true;
    if (!h.includes('.')) return true; // tek parçalı ad (bilgisayar adı): internette böyle alan adı olmaz
    if (LOCAL_SUFFIXES.some(s => h.endsWith(s))) return true;
    return h === String(machineName || '').toLowerCase();
}

// ═══════════════════════════════════════════════
// Yerel dosya bağlantıları için imza: TV'ye verilen /api/stream-local adresi sunucunun
// ürettiği imzayı taşır. Eskiden ağdaki herhangi bir cihaz "?path=C:\\...\\video.mp4" yazarak
// diskteki her video/ses dosyasını indirebiliyordu; artık sadece gönderilen dosya açılır.
// Anahtar her açılışta rastgele üretilir (eski bağlantılar sunucu yeniden başlayınca geçersiz).
// ═══════════════════════════════════════════════
const crypto = require('crypto');
const FILE_KEY = crypto.randomBytes(32);

function signPath(p, key = FILE_KEY) {
    return crypto.createHmac('sha256', key).update(String(p)).digest('base64url').slice(0, 32);
}

function verifyPath(p, sig, key = FILE_KEY) {
    const want = Buffer.from(signPath(p, key));
    const got = Buffer.from(String(sig || ''));
    return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ═══════════════════════════════════════════════
// Panel şifresi (isteğe bağlı): açıksa ev ağındaki cihazlar da şifre girmeden panele,
// dosya gezginine ve ayarlara ulaşamaz. Şifre düz metin saklanmaz (scrypt + tuz).
// ═══════════════════════════════════════════════
function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
    const h = crypto.scryptSync(String(pin), salt, 32).toString('hex');
    return `scrypt$${salt}$${h}`;
}

function checkPin(pin, stored) {
    const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]{64})$/.exec(String(stored || ''));
    if (!m || typeof pin !== 'string' || !pin) return false;
    const h = crypto.scryptSync(pin, m[1], 32);
    return crypto.timingSafeEqual(h, Buffer.from(m[2], 'hex'));
}

/** Tarayıcıda saklanan oturum anahtarı: şifre değişince geçersiz olur */
function sessionToken(stored) {
    return crypto.createHash('sha256').update('sungate-oturum:' + String(stored || '')).digest('base64url');
}

/**
 * Yanlış şifre denemelerini sınırlar: 5 hatadan sonra adres başına artan bekleme
 * (30 sn, 1 dk, 2 dk … en fazla 15 dk). Ev ağında tahminle şifre kırmayı pratikte imkânsız kılar.
 */
class LoginLimiter {
    constructor() { this.byIp = new Map(); }
    waitMs(ip, now = Date.now()) {
        const e = this.byIp.get(ip);
        return e && e.until > now ? e.until - now : 0;
    }
    fail(ip, now = Date.now()) {
        const e = this.byIp.get(ip) || { fails: 0, until: 0 };
        e.fails++;
        if (e.fails >= 5) e.until = now + Math.min(15 * 60000, 30000 * 2 ** (e.fails - 5));
        this.byIp.set(ip, e);
        if (this.byIp.size > 500) this.byIp.delete(this.byIp.keys().next().value);
    }
    ok(ip) { this.byIp.delete(ip); }
}

/** Gelen istek bu bilgisayarın kendisinden mi? (panel bilgisayarda açıkken şifre sorulmaz) */
function isLoopback(addr) {
    const ip = String(addr || '').replace(/^::ffff:/i, '');
    return ip === '127.0.0.1' || ip === '::1';
}

/**
 * İstek SunGate panelinin kendisinden değil, başka bir siteden (yer imi, herhangi bir sayfa) ya da
 * tarayıcı eklentisinden mi geliyor? Böyle istekler sadece internet linki gönderebilir; bilgisayardaki
 * dosyaları açtıramaz, kayıtlı TV adresini değiştiremez.
 * Origin başlığı yoksa tarayıcı dışı bir istemcidir (telefon uygulaması, curl) → yabancı sayılmaz.
 */
function isForeignRequest(req) {
    const h = (req && req.headers) || {};
    if (h['x-sungate-client'] === 'userscript' || h['x-sungate-client'] === 'extension') return true;
    if (!h.origin) return false;
    try { return new URL(h.origin).host !== h.host; } catch (e) { return true; }
}

/**
 * Başka bir web sitesinin sayfasından gelen gönderme isteği kabul edilir mi? Tarayıcı eklentisi özel başlığıyla
 * tanınır (siteler bu başlığı gönderemez: sunucu tarayıcının ön sorgusunda izin vermez). Yer imi, panelden
 * sürüklenirken içine yazılan anahtarı gönderir. İkisi de yoksa istek rastgele bir siteden gelmiştir.
 */
function isAllowedSender(req, sentKey, castKey) {
    if (!isForeignRequest(req)) return true;
    const c = req.headers['x-sungate-client'];
    if (c === 'userscript' || c === 'extension') return true;
    if (typeof sentKey !== 'string' || !castKey) return false;
    const a = Buffer.from(sentKey), b = Buffer.from(castKey);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** http:// veya https:// ile başlayan link mi (yerel dosya yolu, file://, data: değil) */
function isWebUrl(u) {
    return typeof u === 'string' && /^https?:\/\/\S/i.test(u.trim());
}

/**
 * Başka bir sitenin sayfasından gelen istek mi? Origin başlığı yalnız fetch/form isteklerinde gelir; <img src="http://bilgisayar:3000/api/…">
 * gibi isteklerde yoktur. Onlar tarayıcının Sec-Fetch-Site (localhost'ta) ya da Referer başlığından anlaşılır.
 */
function isCrossSiteLoad(req) {
    const h = (req && req.headers) || {};
    const site = h['sec-fetch-site'];
    if (site === 'cross-site' || site === 'same-site') return true;
    if (site || !/^https?:/i.test(h.referer || '')) return false;
    try { return new URL(h.referer).host !== h.host; } catch (e) { return true; }
}

/**
 * İnternetteki bir sunucuyu gösteren ağ yolu mu (\\\\site.com\\x, //site.com/x, \\\\?\\UNC\\site.com\\x)?
 * Windows böyle bir yolu açmaya çalışırken oturum bilgisini (NTLM özeti) karşı tarafa yollar. Evdeki NAS (\\\\NAS, \\\\192.168.1.5) serbesttir.
 */
function isInternetShare(p) {
    let s = String(p || '').trim().replace(/^(?:file|smb):(?=[\\/]{2}(?:[^\\/]|[\\/]{2}))/i, '').replace(/\//g, '\\');
    if (!s.startsWith('\\\\')) return false;
    if (/^\\\\[?.]\\/.test(s)) {
        const m = /^\\\\[?.]\\(?:GLOBALROOT\\.*\\)?UNC\\(.*)$/i.exec(s);
        if (!m) return !/^\\\\[?.]\\[a-z]:\\/i.test(s);
        s = '\\\\' + m[1];
    }
    const host = s.replace(/^\\+/, '').split('\\')[0].split('@')[0];
    return !host || !isTrustedHost(host);
}

const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'x-client-ip', 'fly-client-ip', 'tailscale-user-login'];

/**
 * İstek bir tünelden / ters vekilden mi geçti (ngrok, Cloudflare Tunnel, nginx…)? Tünel programı bu bilgisayarda çalıştığı için
 * bağlantı 127.0.0.1'den gelir; internetteki biri "bilgisayarın kendisi" sanılıp şifre sorulmadan içeri alınırdı.
 * Başlık eklemeyen düz TCP tünelleri buradan anlaşılamaz.
 */
function isProxied(req) {
    const h = (req && req.headers) || {};
    return PROXY_HEADERS.some(n => h[n] !== undefined);
}

module.exports = { isProxied, isCrossSiteLoad, isInternetShare, isForeignRequest, isAllowedSender, isWebUrl, isPrivateHost, isLanAddress, isTrustedHost, signPath, verifyPath, hashPin, checkPin, sessionToken, LoginLimiter, isLoopback };
