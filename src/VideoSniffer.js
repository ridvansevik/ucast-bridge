/**
 * VideoSniffer — Puppeteer Bot ile Web Sitelerinden Video Yakalama
 * 
 * Verilen bir web sitesine görünmez (headless) tarayıcıyla girer,
 * ağ trafiğini dinler ve .m3u8 / .mp4 gibi video akışlarını yakalar.
 */

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const Logger = require('./Logger');

class VideoSniffer {
    /**
     * @param {object} [options]
     * @param {number} [options.timeout=20000] - Varsayılan zaman aşımı (ms)
     * @param {string} [options.userAgent] - Tarayıcı kimliği
     */
    constructor(options = {}) {
        this.timeout = options.timeout || 20000;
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
     * Web sitesine görünmez tarayıcıyla girer ve video akışını yakalar.
     * 
     * @param {string} url - Ziyaret edilecek web sitesi
     * @param {number} [timeout] - Maksimum bekleme süresi (ms)
     * @param {string} [referer] - Sayfa gömülü bir oynatıcıysa ana sayfanın adresi
     * @returns {Promise<string|null>} Bulunan video URL'si veya null
     */
    async sniff(url, timeout, referer) {
        const timeoutMs = timeout || this.timeout;
        Logger.info('SNIFFER', `🤖 Puppeteer Bot Başlatılıyor: Hedef -> ${url}`);

        const browser = await puppeteer.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-web-security',
                '--disable-features=IsolateOrigins,site-per-process'
            ]
        });

        return new Promise(async (resolve) => {
            try {
                const page = await browser.newPage();
                await page.setUserAgent(this.userAgent);
                await page.setRequestInterception(true);

                let videoFound = false;

                // Ağ trafiği dinleyicisi
                // Tarayıcı kapandıktan sonra gelen isteklerde continue() hata fırlatır; yut
                const safeContinue = (request) => { try { request.continue().catch(() => {}); } catch (e) { } };
                // Sadece adresin YOL kısmının uzantısına bak (sorgu parametreleri ve alan adı değil):
                // eskiden ".ts" araması "tsyndicate.com" gibi reklam alan adlarını da yakalıyordu.
                const isVideoRequest = (rawUrl) => {
                    try {
                        const u = new URL(rawUrl);
                        if (!/^https?:$/.test(u.protocol)) return false;
                        const p = u.pathname.toLowerCase();
                        if (/\.(m3u8|mp4|mkv|webm)$/.test(p)) return true;
                        // .ts parçaları tek başına yakalanmaz (liste değil); sadece m3u8 yoksa son çare
                        return false;
                    } catch (e) { return false; }
                };

                page.on('request', request => {
                    if (videoFound) { safeContinue(request); return; }

                    const reqUrl = request.url();
                    if (isVideoRequest(reqUrl) && !/google-analytics|doubleclick|googlesyndication|\/ads?\//i.test(reqUrl)) {
                        Logger.success('SNIFFER', `🎯 Sayfada video bulundu: ${reqUrl.slice(0, 160)}`);
                        videoFound = true;
                        browser.close().catch(() => {});
                        resolve(reqUrl);
                    }

                    safeContinue(request);
                });

                // İçeriğe göre tanıma: adı .m3u8/.mp4 ile bitmeyen listeler (ör. /stream/abc?token=…)
                // içerik tipinden (mpegurl/dash) veya içeriğin "#EXTM3U" ile başlamasından anlaşılır.
                const found = (u, why) => {
                    if (videoFound) return;
                    Logger.success('SNIFFER', `🎯 Sayfada video bulundu (${why}): ${u.slice(0, 160)}`);
                    videoFound = true;
                    browser.close().catch(() => {});
                    resolve(u);
                };
                page.on('response', async (response) => {
                    if (videoFound) return;
                    try {
                        const u = response.url();
                        if (!/^https?:/i.test(u) || /google-analytics|doubleclick|googlesyndication|\/ads?\//i.test(u)) return;
                        if (/\.(js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|html?)(\?|$)/i.test(u)) return;
                        const ct = (response.headers()['content-type'] || '').toLowerCase();
                        if (/mpegurl|dash\+xml/.test(ct)) return found(u, 'içerik tipi');
                        const len = Number(response.headers()['content-length'] || 0);
                        if ((!ct || /text\/plain|octet-stream|application\/json/.test(ct)) && (!len || len < 3e6) && response.status() < 300) {
                            const text = await response.text().catch(() => '');
                            if (/^\s*#EXTM3U/.test(text.slice(0, 200))) found(u, 'içerik');
                        }
                    } catch (e) { /* tarayıcı kapanmış olabilir */ }
                });

                // Zaman aşımı
                setTimeout(async () => {
                    if (!videoFound) {
                        Logger.warn('SNIFFER', `⏱️ Bot zaman aşımına uğradı (${timeoutMs / 1000}s). Video bulunamadı.`);
                        await browser.close().catch(() => {});
                        resolve(null);
                    }
                }, timeoutMs);

                // Sayfaya git
                Logger.info('SNIFFER', '🌐 Sayfa yükleniyor... Ağ dinleniyor...');
                const gotoOpts = { waitUntil: 'domcontentloaded', timeout: timeoutMs };
                if (referer && /^https?:\/\//i.test(referer)) gotoOpts.referer = referer;
                await page.goto(url, gotoOpts).catch(() => {});

                // Popup engelleyici: Yeni açılan sekmeleri anında kapat
                browser.on('targetcreated', async (target) => {
                    if (target.type() === 'page') {
                        const newPage = await target.page();
                        if (newPage && newPage !== page) {
                            Logger.info('SNIFFER', '🚫 Reklam/Popup sekmesi engellendi.');
                            await newPage.close();
                        }
                    }
                });

                // Video oynatma hilesi: Iframeler dahil tüm video etiketlerini bul ve oynat
                try {
                    // Sayfanın ortasına birkaç kez tıkla (Play butonuna basmak ve popupları tetikleyip kapatmak için)
                    const { width, height } = await page.viewport();
                    for(let i=0; i<3; i++) {
                        await page.mouse.click(width / 2, height / 2);
                        await new Promise(r => setTimeout(r, 1000));
                    }

                    // Tüm iframe'ler içinde gez
                    for (const frame of page.frames()) {
                        await frame.evaluate(() => {
                            const vids = document.querySelectorAll('video');
                            vids.forEach(v => {
                                v.muted = true;
                                v.play().catch(() => {});
                            });
                            // Oynat tuşuna basmayı dene
                            const playBtns = document.querySelectorAll('.play-btn, .vjs-big-play-button, .jw-display-icon-display, button');
                            playBtns.forEach(b => b.click());
                        }).catch(() => {});
                    }
                } catch (e) {}

            } catch (error) {
                Logger.error('SNIFFER', '❌ Bot hatası:', error);
                await browser.close().catch(() => {});
                resolve(null);
            }
        });
    }
}

module.exports = VideoSniffer;
