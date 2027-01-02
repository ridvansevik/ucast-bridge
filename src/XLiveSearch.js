/**
 * XLiveSearch — X'te arama yapıp sonuçlardaki canlı yayınları bulur ("canlı yayın takibi" kullanır).
 *
 * X'te arama giriş ister. Bu yüzden uygulamanın kendi tarayıcı profili vardır (veri/x-tarayici):
 * kullanıcı "X'e giriş yap" ile açılan pencerede BİR KEZ kendisi giriş yapar, oturum profilde kalır.
 * Arama, aynı profille açılan (ekran dışında duran) gerçek bir tarayıcı penceresinde, X'in kendi arama
 * sayfası yüklenerek yapılır: sayfadaki gönderilerden canlı yayın bağlantıları sırasıyla okunur.
 * X'in korumalarını aşmaya çalışılmaz: giriş ya da doğrulama isterse arama durur ve kullanıcıya söylenir.
 *
 *   openLogin()      giriş penceresini açar (bilgisayarın ekranında); giriş görülünce kendiliğinden kapanır
 *   search(query)    → [{ url, author, handle, text }] (sayfadaki sırayla; ilk sıradaki ilk denenir)
 *   status()         → { loggedIn, loginOpen, busy }
 */
const fs = require('fs');
const path = require('path');

const X_ORIGIN = 'https://x.com';

/**
 * Arama sayfasındaki gönderilerden canlı yayın adaylarını sırayla çıkarır. Tarayıcıda (page.evaluate)
 * çalışır; testte de aynı işlev kullanılır.
 *   • gönderideki yayın bağlantısı (x.com/i/broadcasts/…)
 *   • "CANLI" / "LIVE" rozetli gömülü video: gönderinin kendi adresi
 */
function collectLiveCandidates() {
    /* global document, location */
    const out = [];
    const seen = new Set();
    const add = (href, author, text, handle) => {
        let u;
        try { u = new URL(href, location.origin); } catch (e) { return; }
        const p = u.pathname.replace(/\/+$/, '');
        if (!/^\/i\/broadcasts\/[A-Za-z0-9]+$/.test(p) && !/^\/[A-Za-z0-9_]{1,15}\/status\/\d+$/.test(p)) return;
        if (seen.has(p)) return;
        seen.add(p);
        out.push({ url: 'https://x.com' + p, author, handle, text });
    };
    for (const art of document.querySelectorAll('article')) {
        const nameEl = art.querySelector('[data-testid="User-Name"]');
        const nameLines = nameEl ? String(nameEl.innerText || nameEl.textContent || '').split('\n').map((s) => s.trim()) : [];
        const author = (nameLines[0] || '').slice(0, 60);
        const textEl = art.querySelector('[data-testid="tweetText"]');
        const text = textEl ? String(textEl.innerText || textEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140) : '';
        // Hesap adı (@kullanici): tercih edilen / engellenen hesaplar bununla eşleşir.
        // Ad satırında "@…" yoksa gönderinin kendi adresinden (/kullanici/status/…) okunur.
        const at = nameLines.map((s) => /^@([A-Za-z0-9_]{1,15})$/.exec(s)).find(Boolean);
        const timeEl = art.querySelector('a[href*="/status/"] time');
        const timeLink = timeEl && timeEl.closest('a');
        const sm = timeLink ? /^(?:https?:\/\/[^/]+)?\/([A-Za-z0-9_]{1,15})\/status\//.exec(String(timeLink.getAttribute('href') || '')) : null;
        const handle = at ? at[1] : sm ? sm[1] : '';
        for (const a of art.querySelectorAll('a[href*="/i/broadcasts/"]')) add(a.getAttribute('href'), author, text, handle);
        const live = [...art.querySelectorAll('span, div')]
            .some((e) => e.childElementCount === 0 && /^(LIVE|CANLI|Canlı)$/i.test(String(e.textContent || '').trim()));
        // Yayın bağlantısı da varsa gönderinin kendisi eklenmez: ikisi aynı yayındır
        if (live && timeLink && !art.querySelector('a[href*="/i/broadcasts/"]')) add(timeLink.getAttribute('href'), author, text, handle);
    }
    return out;
}

/**
 * Arama sayfasında indirilmeyecek istekler: resim, video, yazı tipi ve X'in görüntü/yayın sunucuları.
 * Canlı yayın bağlantıları sayfanın metninden okunduğu için bunlara gerek yok.
 */
function skipRequest(type, url) {
    if (['image', 'media', 'font'].includes(type)) return true;
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return false; }
    return host === 'video.twimg.com' || host === 'pbs.twimg.com' || /(^|\.)(pscp|periscope)\.tv$/.test(host);
}

/** X giriş / doğrulama sayfasına mı yönlendirildik? */
function loginWall(url) {
    return /\/(login|i\/flow\/login|i\/jf\/onboarding|account\/access|i\/flow\/signup)\b/i.test(String(url || ''));
}

/**
 * chrome.cookies biçimindeki X çerezlerini tarayıcıya yazılabilir hale getirir; sadece x.com / twitter.com
 * çerezleri alınır, alanlar sınırlanır (sunucuya gelen veri kullanıcı girdisi sayılır).
 */
function toPuppeteerCookies(list) {
    const out = [];
    const SAME = { no_restriction: 'None', lax: 'Lax', strict: 'Strict', none: 'None' };
    for (const c of Array.isArray(list) ? list.slice(0, 200) : []) {
        if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') continue;
        const domain = String(c.domain || '').toLowerCase();
        if (!/^\.?(?:[a-z0-9-]+\.)*(?:x|twitter)\.com$/.test(domain)) continue;
        if (!/^[\w.-]{1,128}$/.test(c.name) || c.value.length > 4096 || /[\r\n;]/.test(c.value)) continue;
        const cookie = {
            name: c.name, value: c.value, domain,
            path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path.slice(0, 200) : '/',
            secure: !!c.secure, httpOnly: !!c.httpOnly
        };
        const ss = SAME[String(c.sameSite || '').toLowerCase()];
        if (ss) cookie.sameSite = ss;
        if (Number.isFinite(c.expirationDate) && c.expirationDate > 0) cookie.expires = Math.floor(c.expirationDate);
        out.push(cookie);
    }
    return out;
}

class XLiveSearch {
    /**
     * @param {{
     *   profileDir: string,                       tarayıcı profili (oturum burada kalır)
     *   stateFile?: string,                       "giriş yapıldı" bilgisi (arayüz için)
     *   puppeteer?: object, findBrowser?: () => string|null,
     *   logger?: object, loginTimeoutMs?: number, searchTimeoutMs?: number
     * }} deps
     */
    constructor({ profileDir, stateFile = null, puppeteer = null, findBrowser = () => null, logger = console, loginTimeoutMs = 15 * 60000, searchTimeoutMs = 45000, onLogin = () => {} }) {
        this.onLogin = onLogin;
        this.profileDir = profileDir;
        this.stateFile = stateFile || path.join(path.dirname(profileDir), 'x-oturum.json');
        this._puppeteer = puppeteer;
        this.findBrowser = findBrowser;
        this.logger = logger;
        this.loginTimeoutMs = loginTimeoutMs;
        this.searchTimeoutMs = searchTimeoutMs;
        this._login = null;   // açık giriş penceresi (tarayıcı)
        this._busy = null;    // süren arama (profil aynı anda tek tarayıcıda açılabilir)
        this._state = this._readState();
    }

    get puppeteer() {
        // Gizlenme eklentisi (stealth) KULLANILMAZ: düz tarayıcı
        if (!this._puppeteer) this._puppeteer = require('puppeteer');
        return this._puppeteer;
    }

    _readState() {
        try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) || {}; } catch (e) { return {}; }
    }

    _setLoggedIn(v) {
        this._state = { loggedIn: !!v, at: Date.now() };
        try { fs.writeFileSync(this.stateFile, JSON.stringify(this._state)); } catch (e) { /* önemsiz */ }
    }

    status() {
        return { loggedIn: this._state.loggedIn === undefined ? null : !!this._state.loggedIn, loginOpen: !!this._login, busy: !!this._busy };
    }

    async _launch(visible) {
        fs.mkdirSync(this.profileDir, { recursive: true });
        const args = ['--no-first-run', '--no-default-browser-check', '--mute-audio'];
        // Arama penceresi ekranın dışında açılır (bilgisayarda çalışanı rahatsız etmesin); giriş penceresi görünür
        args.push(...(visible ? ['--window-size=1100,860'] : ['--window-position=-32000,-32000', '--window-size=1280,900']));
        const exe = this.findBrowser();
        // pipe: tarayıcıyla konuşma bir TCP portu (DevTools) yerine borudan yapılır. Profilde X oturumu var;
        // açık port olsaydı bilgisayardaki herhangi bir program tarayıcıya bağlanıp çerezleri okuyabilirdi.
        const opts = { headless: false, userDataDir: this.profileDir, defaultViewport: null, args, pipe: true };
        try {
            return await this.puppeteer.launch({ ...opts, executablePath: exe || undefined });
        } catch (e) {
            if (!exe) throw e;
            this.logger.warn('XLIVE', `Yüklü tarayıcı açılamadı (${e.message}); dahili Chromium deneniyor.`);
            return this.puppeteer.launch(opts);
        }
    }

    static async _hasSession(page) {
        try { return (await page.cookies(X_ORIGIN)).some((c) => c.name === 'auth_token' && c.value); } catch (e) { return false; }
    }

    /**
     * Kullanıcının kendi Chrome'undaki X oturumunu (SunGate eklentisinin "X oturumunu aktar" düğmesi)
     * bu profile yazar. Google ile girişin otomatik pencerede çalışmadığı durumlar için.
     * @param {Array<object>} list  chrome.cookies.getAll({ domain: 'x.com' }) çıktısı
     * @returns {Promise<{ count: number }>}
     * @throws {Error} code 'BAD_INPUT' (oturum çerezi yok)
     */
    importSession(list) {
        const cookies = toPuppeteerCookies(list);
        if (!cookies.some((c) => c.name === 'auth_token') || !cookies.some((c) => c.name === 'ct0')) {
            return Promise.reject(Object.assign(new Error('Bu Chrome\'da X oturumu bulunamadı: önce Chrome\'da x.com\'a giriş yapın.'), { code: 'BAD_INPUT' }));
        }
        if (this._login) { this._login.close().catch(() => {}); this._login = null; }
        const run = (this._busy || Promise.resolve()).catch(() => {}).then(async () => {
            const browser = await this._launch(false);
            try {
                const page = (await browser.pages())[0] || await browser.newPage();
                // Hata iletisi çerezin kendisini içerebilir: günlüğe ve cevaba sadece genel ileti gider
                const ok = await page.setCookie(...cookies).then(() => XLiveSearch._hasSession(page), () => false);
                if (!ok) throw new Error('Oturum tarayıcıya yazılamadı.');
            } finally {
                await browser.close().catch(() => {});
            }
            this._setLoggedIn(true);
            this.logger.info('XLIVE', `✅ X oturumu Chrome'dan aktarıldı (${cookies.length} çerez).`);
            return { count: cookies.length };
        });
        const mine = run.finally(() => { if (this._busy === mine) this._busy = null; });
        this._busy = mine;
        return mine.then((r) => { try { this.onLogin(); } catch (e) { /* önemsiz */ } return r; });
    }

    /**
     * X oturumunu bu bilgisayardan siler (profil klasörü). Takip artık X'te arama yapamaz.
     * @returns {Promise<{ removed: boolean }>}
     */
    forget() {
        if (this._login) { this._login.close().catch(() => {}); this._login = null; }
        const run = (this._busy || Promise.resolve()).catch(() => {}).then(async () => {
            const existed = fs.existsSync(this.profileDir);
            // Tarayıcı yeni kapandıysa Windows dosyaları kısa süre kilitli tutabilir
            for (let i = 0; i < 5; i++) {
                try { fs.rmSync(this.profileDir, { recursive: true, force: true }); break; } catch (e) {
                    if (i === 4) throw new Error('X oturum klasörü silinemedi; biraz sonra yeniden deneyin.');
                    await new Promise((r) => setTimeout(r, 1000));
                }
            }
            this._setLoggedIn(false);
            this.logger.info('XLIVE', '🗑️ X oturumu bu bilgisayardan silindi.');
            return { removed: existed };
        });
        const mine = run.finally(() => { if (this._busy === mine) this._busy = null; });
        this._busy = mine;
        return mine;
    }

    /**
     * Giriş penceresini açar ve hemen döner. Kullanıcı giriş yapınca (oturum çerezi görülünce) pencere kapanır.
     * @returns {Promise<{ opened: boolean, already?: boolean }>}
     */
    async openLogin() {
        if (this._login) return { opened: false, already: true };
        if (this._busy) await this._busy.catch(() => {});
        const browser = await this._launch(true);
        this._login = browser;
        const done = () => { if (this._login === browser) this._login = null; };
        browser.on('disconnected', done);
        (async () => {
            const page = (await browser.pages())[0] || await browser.newPage();
            await page.goto(`${X_ORIGIN}/i/flow/login`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            const until = Date.now() + this.loginTimeoutMs;
            let loggedIn = false;
            while (this._login === browser && Date.now() < until) {
                if (await XLiveSearch._hasSession(page)) {
                    this._setLoggedIn(true);
                    this.logger.info('XLIVE', '✅ X oturumu açıldı; pencere kapatılıyor.');
                    await new Promise((r) => setTimeout(r, 2500));
                    loggedIn = true;
                    break;
                }
                await new Promise((r) => setTimeout(r, 2000));
            }
            return loggedIn;
        })().catch((e) => { this.logger.warn('XLIVE', `Giriş penceresi: ${e.message}`); return false; }).then(async (ok) => {
            await browser.close().catch(() => {});
            done();
            // Profil kapandıktan sonra: bekleyen arama hemen yapılabilir
            if (ok) { try { this.onLogin(); } catch (e) { /* önemsiz */ } }
        });
        return { opened: true };
    }

    /**
     * X'te arar; sonuçlardaki canlı yayın adaylarını sırayla döndürür.
     * @throws {Error} code 'X_LOGIN' (giriş gerekiyor), 'X_BUSY' (giriş penceresi açık)
     */
    search(query) {
        const q = String(query || '').replace(/[\r\n]/g, ' ').trim().slice(0, 100);
        if (!q) return Promise.resolve([]);
        if (this._login) return Promise.reject(Object.assign(new Error('X giriş penceresi açık; önce girişi bitirin.'), { code: 'X_BUSY' }));
        const run = (this._busy || Promise.resolve()).catch(() => {}).then(() => this._search(q));
        const mine = run.finally(() => { if (this._busy === mine) this._busy = null; });
        this._busy = mine;
        return mine;
    }

    async _search(q) {
        const browser = await this._launch(false);
        const timer = setTimeout(() => browser.close().catch(() => {}), this.searchTimeoutMs + 15000);
        try {
            const page = (await browser.pages())[0] || await browser.newPage();
            if (!(await XLiveSearch._hasSession(page))) {
                this._setLoggedIn(false);
                throw Object.assign(new Error('X oturumu yok: "X\'e giriş yap" ile bir kez giriş yapın.'), { code: 'X_LOGIN' });
            }
            // Arama sadece sayfadaki bağlantıları okur: resim, video ve yayın önizlemeleri indirilmez
            // (takip birkaç dakikada bir yedek yayın arıyor; internet ve işlemci harcanmasın)
            try {
                await page.setRequestInterception(true);
                page.on('request', (r) => {
                    try { if (skipRequest(r.resourceType(), r.url())) r.abort(); else r.continue(); } catch (e) { /* istek zaten bitti */ }
                });
            } catch (e) { /* desteklenmiyorsa her şey indirilir */ }
            await page.goto(`${X_ORIGIN}/search?q=${encodeURIComponent(q)}&src=typed_query`, { waitUntil: 'domcontentloaded', timeout: this.searchTimeoutMs });
            const deadline = Date.now() + this.searchTimeoutMs;
            let found = [];
            let scrolls = 0;
            while (Date.now() < deadline) {
                if (loginWall(page.url())) {
                    this._setLoggedIn(false);
                    throw Object.assign(new Error('X giriş ya da doğrulama istiyor: "X\'e giriş yap" ile açılan pencerede kendiniz tamamlayın.'), { code: 'X_LOGIN' });
                }
                const articles = await page.$$eval('article', (a) => a.length).catch(() => 0);
                if (articles) {
                    found = await page.evaluate(collectLiveCandidates).catch(() => found);
                    // İlk birkaç ekranı oku (yayın çoğu zaman ilk sonuçlardadır); daha fazlası gereksiz
                    if (scrolls >= 2 || found.length >= 6) break;
                    scrolls++;
                    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 1.5)).catch(() => {});
                }
                await new Promise((r) => setTimeout(r, 1500));
            }
            this._setLoggedIn(true);
            return found;
        } finally {
            clearTimeout(timer);
            await browser.close().catch(() => {});
        }
    }
}

module.exports = { XLiveSearch, collectLiveCandidates, loginWall, toPuppeteerCookies, skipRequest };
