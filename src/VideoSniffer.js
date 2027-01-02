/**
 * VideoSniffer — Görünmez tarayıcıyla (Puppeteer) web sitelerinden video yakalama.
 * Yedek yoldur: en iyi sonuç tarayıcı eklentisiyle alınır (tarayici-eklentisi/), çünkü video
 * orada gerçek tarayıcıda, gerçek tıklamayla oynar.
 * 
 * Verilen bir web sitesine görünmez (headless) tarayıcıyla girer,
 * ağ trafiğini dinler ve .m3u8 / .mp4 gibi video akışlarını yakalar.
 */

let _puppeteer = null;
/** Görünmez tarayıcı kütüphanesi: açılışta değil, ilk gerektiğinde yüklenir (açılışı ≈0,3 sn uzatıyordu) */
function loadPuppeteer() {
    if (!_puppeteer) {
        const p = require('puppeteer-extra');
        p.use(require('puppeteer-extra-plugin-stealth')());
        _puppeteer = p;
    }
    return _puppeteer;
}

const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');
const MediaHeaders = require('./MediaHeaders');
// Adres tanıma ve puanlama kuralları tarayıcı eklentisiyle ortak
const Detect = require('../tarayici-eklentisi/detect.js');

class VideoSniffer {
    /**
     * @param {object} [options]
     * @param {number} [options.timeout=20000] - Varsayılan zaman aşımı (ms)
     * @param {string} [options.userAgent] - Tarayıcı kimliği
     */
    constructor(options = {}) {
        this.timeout = options.timeout || 20000;
        this.hostRules = options.hostRules || []; // test: sahte site adı → bu bilgisayar
        this.userAgent = options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    }

    static DIRECT_MEDIA_EXTS = [
        '.mp4', '.m4v', '.m3u8', '.m3u', '.mkv', '.ts', '.avi', '.mov', '.flv',
        '.wmv', '.webm', '.mpg', '.mpeg', '.mp3', '.aac', '.m4a'
    ];

    /**
     * Ev ağı / yerel makine adresi mi? (TV'nin 9891 DVB akışı, yerel sunucular vb.)
     * @param {string} hostname
     */
    static isPrivateHost(hostname) {
        const h = hostname.replace(/^\[|\]$/g, '');
        if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
        const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
        if (!m) return false;
        const a = Number(m[1]), b = Number(m[2]);
        return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
    }

    /**
     * Sadece URL'ye bakarak doğrudan oynatılabilir medya olup olmadığına karar verir.
     * @param {string} url
     * @returns {boolean|null} true: doğrudan medya, false: web sayfası, null: belirsiz
     */
    classifyByUrl(url) {
        let parsed;
        try {
            parsed = new URL(url);
        } catch (e) {
            return true; // URL değil → yerel dosya yolu vb. Bot açılmaz.
        }
        // http(s) dışındaki her şey (C:\..., rtmp://, rtsp://, udp://) bot gerektirmez
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;

        const pathname = parsed.pathname.toLowerCase();
        if (VideoSniffer.DIRECT_MEDIA_EXTS.some(ext => pathname.endsWith(ext))) return true;
        if (/\.(html?|php|aspx?|jsp)$/.test(pathname)) return false;

        // Yerel ağdaki adresler (TV DVB akışı http://TV:9891/live/5 gibi) web sitesi değildir
        if (VideoSniffer.isPrivateHost(parsed.hostname)) return true;

        return null;
    }

    /**
     * Verilen URL'nin doğrudan bir video akışı mı yoksa bir web sitesi mi olduğunu kontrol eder.
     * Uzantısız linklerde (IPTV: http://host:8080/user/pass/123) sunucunun döndürdüğü
     * Content-Type başlığına bakar.
     * @param {string} url
     * @param {number} [probeTimeoutMs=5000]
     * @returns {Promise<boolean>} true ise web sitesidir ve sniff gerekir
     */
    async needsSniffing(url, probeTimeoutMs = 5000) {
        const byUrl = this.classifyByUrl(url);
        if (byUrl !== null) return !byUrl;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: { 'User-Agent': this.userAgent, 'Range': 'bytes=0-1023' },
                redirect: 'follow',
                signal: controller.signal
            });
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            controller.abort(); // Gövdeyi indirme (canlı yayınsa sonsuza kadar sürer)

            if (!contentType) return true;
            if (contentType.includes('text/html') || contentType.includes('application/xhtml')) return true;
            Logger.info('SNIFFER', `Link doğrudan medya olarak algılandı (${contentType.split(';')[0]}), bot atlanıyor.`);
            return false;
        } catch (e) {
            // Erişilemedi: eski davranış (bot ile dene)
            return true;
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Bilgisayarda yüklü Chrome/Edge (varsa). Puppeteer'ın kendi Chromium'u bazı video
     * biçimlerini (H.264/AAC) oynatamaz ve sitelerce daha kolay bot olarak tanınır.
     * @returns {string|null}
     */
    static findBrowser() {
        const la = process.env.LOCALAPPDATA || '';
        const list = [
            process.env.SUNGATE_BROWSER,
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            la && path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'
        ];
        return list.find(p => p && fs.existsSync(p)) || null;
    }

    /**
     * Görünmez tarayıcının ayarları. Girilen siteye güvenilmez: Chrome'un korumalı alanı (sandbox) ve siteler arası
     * duvarı açık kalır; bu bilgisayarın ve ev ağının adresleri (localhost, 192.168.x.x…) açılmaz.
     * Sınır: kural adresin yazılışına bakar. Ev ağına yönlendirilmiş bir alan adı yine bağlanabilir; onun cevabını
     * okumayı siteler arası duvar, panele girmeyi de Host denetimi (Security.isTrustedHost) engeller.
     * Yalnız Linux'ta root ile çalışırken (Docker) sandbox açılamadığı için kapatılır.
     */
    static browserArgs(extraRules = []) {
        const priv = ['localhost', '*.localhost', '*.local', '127.*', '10.*', '192.168.*', '169.254.*', '0.0.0.0', '[::1]', '*:*:*', // sonuncusu: adres olarak yazılmış her IPv6
            ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`)];
        const args = ['--autoplay-policy=no-user-gesture-required', '--mute-audio',
            `--host-resolver-rules=${[...extraRules, ...priv.map(h => `MAP ${h} ~NOTFOUND`)].join(', ')}`];
        if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
        return args;
    }

    /**
     * Web sitesine görünmez tarayıcıyla girer ve video akışını yakalar.
     * Sayfanın, gömülü oynatıcıların (iframe) ve Web Worker'ların ağ trafiğini dinler; bulunan
     * adayları puanlar (yayın listesi > dosya, reklam/önizleme elenir) ve en olasısını döndürür.
     * Bulunan videonun alan adı için tarayıcının çerezleri MediaHeaders'a yazılır (sunucu da kullanır).
     *
     * @param {string} url - Ziyaret edilecek web sitesi
     * @param {number} [timeout] - Maksimum bekleme süresi (ms)
     * @param {string} [referer] - Sayfa gömülü bir oynatıcıysa ana sayfanın adresi
     * @returns {Promise<{url: string, referer: string, kind: string}|null>}
     */
    async sniff(url, timeout, referer) {
        const timeoutMs = timeout || this.timeout;
        const exe = VideoSniffer.findBrowser();
        Logger.info('SNIFFER', `🤖 Görünmez tarayıcı başlatılıyor (${exe ? path.basename(exe) : 'dahili Chromium'}): ${url}`);
        const args = VideoSniffer.browserArgs(this.hostRules);
        const puppeteer = loadPuppeteer();
        let browser;
        try {
            browser = await puppeteer.launch({ headless: true, executablePath: exe || undefined, args });
        } catch (e) {
            if (!exe) throw e;
            Logger.warn('SNIFFER', `Yüklü tarayıcı açılamadı (${e.message}); dahili Chromium deneniyor.`);
            browser = await puppeteer.launch({ headless: true, args });
        }

        /** @type {{url: string, kind: string, size: number, referer: string, at: number}[]} */
        const found = [];
        let firstAt = 0;
        const add = (u, kind, info = {}) => {
            if (!kind || kind === 'seg' || kind === 'sub') return;
            // Site, ev ağındaki bir cihazın adresini "video" diye gösterip sunucuyu oraya yollayamasın
            try { if (VideoSniffer.isPrivateHost(new URL(u).hostname)) return; } catch (e) { return; }
            const old = found.find(f => f.url === u);
            if (old) { if (info.size) old.size = info.size; return; }
            found.push({ url: u, kind, size: info.size || 0, referer: info.referer || '', at: Date.now() });
            Logger.info('SNIFFER', `🎯 Aday (${kind}${info.size ? `, ${Math.round(info.size / 1048576)} MB` : ''}): ${u.slice(0, 160)}`);
            if (!firstAt) firstAt = Date.now();
        };
        const best = () => Detect.rank(found).find(f => Detect.score(f) > 5) || null;
        const frameUrl = (req) => { try { const f = req.frame(); return f ? f.url() : ''; } catch (e) { return ''; } };

        try {
            const page = await browser.newPage();
            // Reklam sekmeleri: açılır açılmaz kapat (sayfaya gitmeden önce kurulmalı)
            browser.on('targetcreated', async (target) => {
                try {
                    if (target.type() !== 'page') return;
                    const p = await target.page();
                    if (p && p !== page) { Logger.info('SNIFFER', '🚫 Reklam/açılır sekme kapatıldı.'); await p.close(); }
                } catch (e) { /* zaten kapanmış */ }
            });

            page.on('request', (req) => {
                const u = req.url();
                const k = Detect.classifyUrl(u);
                if (k) add(u, k, { referer: req.headers().referer || frameUrl(req) });
            });
            page.on('response', async (res) => {
                try {
                    const u = res.url();
                    if (!/^https?:/i.test(u)) return;
                    const h = res.headers();
                    const ct = (h['content-type'] || '').toLowerCase();
                    let len = Number(h['content-length'] || 0);
                    const cr = /\/(\d+)\s*$/.exec(h['content-range'] || '');
                    if (cr) len = Number(cr[1]);
                    const req = res.request();
                    const ref = req.headers().referer || frameUrl(req);
                    const k = Detect.classifyUrl(u) || Detect.classifyType(u, ct);
                    if (k) { add(u, k, { size: k === 'file' ? len : 0, referer: ref }); return; }
                    // Adı .m3u8 olmayan listeler (ör. /stream/abc?token=…): içerik "#EXTM3U" ile başlar
                    if (/\.(js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|html?)(\?|$)/i.test(u) || /googlesyndication|doubleclick/i.test(u)) return;
                    if ((!ct || /text\/plain|octet-stream|application\/json/.test(ct)) && (!len || len < 3e6) && res.status() < 300) {
                        const text = await res.text().catch(() => '');
                        if (/^\s*#EXTM3U/.test(text.slice(0, 200))) add(u, 'hls', { referer: ref });
                    }
                } catch (e) { /* tarayıcı kapanmış olabilir */ }
            });
            // Web Worker içinden yapılan istekler (bazı oynatıcılar listeyi orada indirir)
            page.on('workercreated', (w) => {
                try {
                    const c = w.client;
                    c.on('Network.responseReceived', (e) => {
                        const r = e.response || {};
                        const k = Detect.classifyUrl(r.url) || Detect.classifyType(r.url, r.mimeType);
                        if (k) add(r.url, k, { size: k === 'file' ? Number((r.headers || {})['content-length']) || 0 : 0, referer: w.url() });
                    });
                    c.send('Network.enable').catch(() => { });
                } catch (e) { /* bu sürümde worker ağı izlenemiyor */ }
            });

            const gotoOpts = { waitUntil: 'domcontentloaded', timeout: timeoutMs };
            if (referer && /^https?:\/\//i.test(referer)) gotoOpts.referer = referer;
            const deadline = Date.now() + timeoutMs;
            await page.goto(url, gotoOpts).catch(() => { });

            // Oynatıcıyı başlatmayı dene: videolar sessizde oynatılır, bilinen "oynat" düğmelerine basılır.
            // (Eskiden sayfadaki TÜM düğmelere basılıyordu: çerez/abonelik/çıkış düğmeleri de dahil.)
            const nudge = async () => {
                try {
                    const vp = page.viewport() || { width: 800, height: 600 };
                    await page.mouse.click(vp.width / 2, vp.height / 2).catch(() => { });
                } catch (e) { /* sayfa kapandı */ }
                for (const frame of page.frames()) {
                    await frame.evaluate(() => {
                        document.querySelectorAll('video').forEach(v => { v.muted = true; v.play().catch(() => { }); });
                        const sel = '.vjs-big-play-button, .jw-display-icon-display, .jw-icon-display, .plyr__control--overlaid, .fp-play, .play-button, .play-btn, .btn-play, .playbtn, #play, .mejs__overlay-button, [aria-label="Play"], [aria-label="Oynat"], [title="Play"]';
                        document.querySelectorAll(sel).forEach(b => { try { b.click(); } catch (e) { } });
                    }).catch(() => { });
                }
            };

            let tries = 0, nextNudge = Date.now();
            while (Date.now() < deadline) {
                const b = best();
                // Yayın listesi bulunduysa hemen; sadece dosya bulunduysa liste için 3 sn daha bekle
                if (b && (b.kind !== 'file' || Date.now() - firstAt > 3000)) break;
                if (!b && tries < 5 && Date.now() >= nextNudge) { tries++; nextNudge = Date.now() + 2500; await nudge(); }
                await new Promise(r => setTimeout(r, 250));
            }

            const pick = best();
            if (!pick) {
                Logger.warn('SNIFFER', `⏱️ ${Math.round(timeoutMs / 1000)} sn içinde video bulunamadı${found.length ? ` (${found.length} aday reklam/önizleme sayıldı)` : ''}.`);
                return null;
            }
            Logger.success('SNIFFER', `🎯 Seçilen video (${pick.kind}): ${pick.url.slice(0, 160)}`);
            // Sunucu bu adrese giderken tarayıcının çerezini ve kimliğini kullansın
            try {
                const cookies = await page.cookies(pick.url);
                const ua = await page.evaluate(() => navigator.userAgent).catch(() => '');
                const h = { 'user-agent': String(ua).replace('HeadlessChrome', 'Chrome') };
                if (cookies.length) h.cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
                if (pick.referer) h.referer = pick.referer;
                MediaHeaders.set({ [new URL(pick.url).hostname]: h });
            } catch (e) { /* çerez alınamadı: sorun değil */ }
            return { url: pick.url, kind: pick.kind, referer: pick.referer || url };
        } catch (error) {
            Logger.error('SNIFFER', '❌ Bot hatası:', error);
            return null;
        } finally {
            await browser.close().catch(() => { });
        }
    }
}

module.exports = VideoSniffer;
