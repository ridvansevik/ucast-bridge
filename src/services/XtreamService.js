/**
 * XtreamService — kayıtlı Xtream hesabı ve ona bağlı istemci.
 *
 * Hesap değişince istemciyi yeniler, hesap bilgisini (abonelik, saat dilimi) 10 dk önbellekte tutar.
 * HTTP'den bağımsızdır: panel uçları (XtreamRoutes) ve TV rehberi (xmltvUrl) bunu kullanır.
 */
const { XtreamClient, XtreamStore, parseHost } = require('../Xtream');
const { AppError } = require('../core/AppError');

const INFO_TTL_MS = 10 * 60 * 1000;

class XtreamService {
    /**
     * @param {{ store?: XtreamStore, clientFactory?: (acc: object) => XtreamClient, now?: () => number }} [opts]
     */
    constructor({ store = new XtreamStore(), clientFactory = (acc) => new XtreamClient(acc), now = Date.now } = {}) {
        this.store = store;
        this.clientFactory = clientFactory;
        this.now = now;
        this._client = null;
        this._clientKey = '';
        this._info = null; // { at, data }
    }

    /** Hesap var mı? */
    get enabled() { return !!this.store.acc; }

    /** Panelde gösterilecek hesap (şifresiz) */
    view() { return this.store.view(); }

    /** Geçerli hesabın istemcisi (hesap yoksa null) */
    client() {
        const a = this.store.acc;
        if (!a) return null;
        const key = JSON.stringify([a.host, a.username, a.password, a.liveFormat]);
        if (!this._client || this._clientKey !== key) {
            this._client = this.clientFactory(a);
            this._clientKey = key;
            this._info = null;
        }
        return this._client;
    }

    /** Hesap bilgisi (abonelik bitişi, bağlantı sayısı, saat dilimi) */
    async accountInfo({ force = false } = {}) {
        const c = this.client();
        if (!c) return null;
        if (!force && this._info && this.now() - this._info.at < INFO_TTL_MS) return this._info.data;
        const data = await c.info();
        this._info = { at: this.now(), data };
        return data;
    }

    /**
     * Panelden gelen bilgilerle giriş yapar; sunucu kabul ederse hesabı kaydeder.
     * Şifre boşsa ve aynı hesap düzenleniyorsa kayıtlı şifre kullanılır.
     * @returns {Promise<{ account: object, info: object }>}
     * @throws {AppError} eksik/yanlış girdi; XtreamError sunucu reddederse
     */
    async login({ host, username, password, liveFormat } = {}) {
        const parsed = parseHost(typeof host === 'string' ? host : '');
        if (!parsed) throw new AppError('BAD_INPUT', 'Sunucu adresi geçersiz.', { hint: 'Ör. http://sunucu.com:8080 — sağlayıcının verdiği M3U linkini de yapıştırabilirsiniz.' });
        const user = String(username || parsed.username || '').trim().slice(0, 200);
        let pass = typeof password === 'string' && password ? password.slice(0, 200) : (parsed.password || '');
        const old = this.store.acc;
        if (!pass && old && old.host === parsed.host && old.username === user) pass = old.password;
        if (!user || !pass) throw new AppError('MISSING_INPUT', 'Kullanıcı adı ve şifre gerekli.', { hint: 'Sağlayıcınızın verdiği kullanıcı adı ve şifreyi yazın.' });
        const acc = { host: parsed.host, username: user, password: pass, liveFormat: liveFormat === 'm3u8' ? 'm3u8' : 'ts' };
        const info = await this.clientFactory(acc).info(); // kaydetmeden önce dene
        this.store.save(acc);
        this.client();
        this._info = { at: this.now(), data: info };
        return { account: this.view(), info };
    }

    logout() {
        this.store.clear();
        this._client = null; this._clientKey = ''; this._info = null;
    }

    /** Hesabın XMLTV rehber adresi (hesap yoksa boş) */
    xmltvUrl() { const c = this.client(); return c ? c.xmltvUrl() : ''; }

    /** Geriye dönük izleme adresi ve süresi */
    async catchup(streamId, start, end) {
        const c = this.client();
        const minutes = Math.min(12 * 60, Math.ceil((end - start) / 60000));
        let tz = '';
        try { tz = ((await this.accountInfo()) || {}).timezone || ''; } catch (e) { /* yerel saat */ }
        return { url: c.timeshiftUrl(streamId, start, minutes, tz), duration: minutes * 60 };
    }
}

module.exports = { XtreamService };
