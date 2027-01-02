/**
 * Xtream Codes uçları (sunucu + kullanıcı + şifre ile canlı / film / dizi).
 *   GET    /api/xtream                  → hesap (şifresiz) + abonelik bilgisi
 *   POST   /api/xtream                  { host, username, password, liveFormat } → giriş + kaydet
 *   DELETE /api/xtream                  → hesabı kaldır
 *   GET    /api/xtream/categories?type=live|vod|series
 *   GET    /api/xtream/items?type=&cat=&q=&offset=&limit=&sort=new
 *   GET    /api/xtream/series/:id       → sezonlar ve bölümler
 *   GET    /api/xtream/vod/:id          → film ayrıntısı (süre)
 *   GET    /api/xtream/catchup?stream=&start=&end= → { url, duration }
 *
 * Hizmetler: 'xtream' (XtreamService), 'epg' (giriş sonrası rehberi arka planda indirmek için)
 */
const { RouteModule } = require('../core/RouteModule');
const { XtreamError } = require('../Xtream');

const TYPES = ['live', 'vod', 'series'];
const ID_RE = /^\d{1,12}$/;
const foldText = (s) => String(s || '').toLocaleLowerCase('tr').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');

/** Liste istemcide ortak durduğu için aranacak adlar ve sıralama da bir kez hazırlanır */
const folded = new WeakMap(), newest = new WeakMap();
function once(map, key, make) {
    let v = map.get(key);
    if (v === undefined) map.set(key, v = make());
    return v;
}

class XtreamRoutes extends RouteModule {
    get xtream() { return this.ctx.get('xtream'); }

    routes(r) {
        r.get('/api/xtream', this.handle(this.account));
        r.post('/api/xtream', this.handle(this.login));
        r.delete('/api/xtream', this.handle(this.logout));
        // Aşağıdaki uçlar kayıtlı hesap ister
        r.use('/api/xtream/', (req, res, next) => this.xtream.enabled ? next() : this.fail(res, 409, 'Xtream hesabı eklenmemiş.', { code: 'XTREAM_OFF' }));
        r.get('/api/xtream/categories', this.handle(this.categories));
        r.get('/api/xtream/items', this.handle(this.items));
        r.get('/api/xtream/series/:id', this.handle(this.seriesInfo));
        r.get('/api/xtream/vod/:id', this.handle(this.vodInfo));
        r.get('/api/xtream/catchup', this.handle(this.catchup));
    }

    /** Sağlayıcı hataları anlaşılır kodla (yanlış şifre 422, ulaşılamıyor 502); diğerleri temel sınıfta */
    onError(err, req, res) {
        if (err instanceof XtreamError) {
            const status = err.code === 'BAD_INPUT' ? 400 : err.code === 'XTREAM_AUTH' ? 422 : 502;
            return this.fail(res, status, err.message, { code: err.code, hint: err.hint });
        }
        super.onError(err, req, res);
    }

    type(req, res) {
        const type = String(req.query.type || '');
        if (TYPES.includes(type)) return type;
        this.fail(res, 400, 'Tür live, vod veya series olmalı.', { code: 'BAD_INPUT' });
        return null;
    }

    async account(req, res) {
        const account = this.xtream.view();
        if (!account) return res.json({ success: true, account: null });
        try {
            res.json({ success: true, account, info: await this.xtream.accountInfo({ force: req.query.refresh === '1' }) });
        } catch (e) {
            // Sunucuya ulaşılamasa da hesap görünsün (düzenleyip düzeltilebilsin)
            res.json({ success: true, account, error: { message: e.message, code: e.code || 'XTREAM_FAILED', hint: e.hint } });
        }
    }

    async login(req, res) {
        const result = await this.xtream.login(req.body || {});
        if (!this.ctx.config.get('epgUrl') && this.ctx.has('epg')) this.ctx.get('epg').ensure().catch(() => {}); // rehber arka planda insin
        this.ctx.logger.info('XTREAM', 'Hesap kaydedildi: ' + result.account.host);
        res.json({ success: true, ...result });
    }

    logout(req, res) {
        this.xtream.logout();
        res.json({ success: true });
    }

    async categories(req, res) {
        const type = this.type(req, res); if (!type) return;
        res.json({ success: true, items: await this.xtream.client().categories(type) });
    }

    async items(req, res) {
        const type = this.type(req, res); if (!type) return;
        const cat = String(req.query.cat || '').slice(0, 40);
        const q = foldText(String(req.query.q || '').trim().slice(0, 80));
        const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
        const limit = Math.min(500, Math.max(1, Math.floor(Number(req.query.limit) || 120)));
        // Arama tüm kategorilerde yapılır; liste bir kez çekilip 10 dk önbellekte durur
        let list = await this.xtream.client()[type](q ? '' : cat);
        if (type !== 'live' && req.query.sort === 'new') { const all = list; list = once(newest, all, () => all.slice().sort((a, b) => (b.added || 0) - (a.added || 0))); }
        if (q) list = list.filter(x => once(folded, x, () => foldText(x.name)).includes(q));
        res.json({ success: true, total: list.length, offset, items: list.slice(offset, offset + limit) });
    }

    async seriesInfo(req, res) {
        if (!ID_RE.test(req.params.id)) return this.fail(res, 400, 'Geçersiz dizi.', { code: 'BAD_INPUT' });
        res.json({ success: true, ...(await this.xtream.client().seriesInfo(req.params.id)) });
    }

    async vodInfo(req, res) {
        if (!ID_RE.test(req.params.id)) return this.fail(res, 400, 'Geçersiz film.', { code: 'BAD_INPUT' });
        res.json({ success: true, ...(await this.xtream.client().vodInfo(req.params.id)) });
    }

    async catchup(req, res) {
        const id = String(req.query.stream || '');
        const start = Number(req.query.start), end = Number(req.query.end);
        if (!ID_RE.test(id) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return this.fail(res, 400, 'Program bilgisi eksik.', { code: 'BAD_INPUT' });
        if (start > Date.now()) return this.fail(res, 400, 'Bu program henüz başlamadı.', { code: 'CATCHUP_FUTURE' });
        res.json({ success: true, ...(await this.xtream.catchup(id, start, end)) });
    }
}

module.exports = { XtreamRoutes };
