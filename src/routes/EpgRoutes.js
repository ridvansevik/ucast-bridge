/**
 * TV rehberi (XMLTV) uçları.
 *   GET  /api/epg/status
 *   POST /api/epg/now       { channels: [{ id?, name }] } → items[i] = { match, now, next } | null
 *   GET  /api/epg/schedule  ?name=TRT 1 (&id=tvg-id)      → kanalın bugünkü akışı
 *   POST /api/epg/grid      { channels, from?, hours? }    → rows[i] = { match, icon, progs } | null
 *   POST /api/epg/refresh
 *
 * Hizmetler: 'epg' (Epg). Rehber adresi Epg'nin url() fonksiyonundan gelir; boşsa rehber kapalıdır.
 * Ayarlarda adres yoksa adres Xtream hesabınındır (şifre içerir) ve panele gösterilmez.
 */
const { RouteModule } = require('../core/RouteModule');

const WAIT_MS = 25000;

class EpgRoutes extends RouteModule {
    get epg() { return this.ctx.get('epg'); }
    get enabled() { return !!this.epg.url(); }

    routes(r) {
        r.get('/api/epg/status', (req, res) => this.status(req, res));
        r.post('/api/epg/now', this.handle(this.now));
        r.get('/api/epg/schedule', this.handle(this.schedule));
        r.post('/api/epg/grid', this.handle(this.grid));
        r.post('/api/epg/refresh', this.handle(this.refresh));
    }

    onError(err, req, res) {
        this.fail(res, 502, err.message || 'TV rehberi alınamadı.', { code: err.code || 'EPG_FAILED', hint: 'Ayarlar › TV rehberi adresini kontrol edin; boş bırakırsanız rehber kapanır.' });
    }

    /**
     * Rehberi hazırlar. İlk seferde indirme birkaç sn sürer; 25 sn'den uzun sürerse
     * "pending" ile cevap verilir, panel biraz sonra tekrar sorar.
     * @returns {Promise<boolean>} true: rehber hazır; false: cevap zaten gönderildi
     */
    async ready(res, emptyKey) {
        const ok = await Promise.race([this.epg.ensure(), new Promise(r => setTimeout(() => r(false), WAIT_MS))]);
        if (ok) return true;
        const st = this.epg.status();
        if (st.error) this.onError(st.error, null, res);
        else res.json({ success: true, enabled: true, pending: true, [emptyKey]: [] });
        return false;
    }

    /** { id?, name } → rehberdeki kanal kimliği */
    matchOf(c) {
        if (!c || typeof c !== 'object') return null;
        return this.epg.match({ id: typeof c.id === 'string' ? c.id : undefined, name: typeof c.name === 'string' ? c.name : '' });
    }

    channelsOf(req, res, max) {
        const list = Array.isArray(req.body && req.body.channels) ? req.body.channels.slice(0, max) : null;
        if (!list) this.fail(res, 400, 'Kanal listesi gerekli.', { code: 'BAD_INPUT' });
        return list;
    }

    status(req, res) {
        const st = this.epg.status();
        if (!this.ctx.config.get('epgUrl') && st.url) { st.url = ''; st.source = 'xtream'; }
        res.json({ success: true, ...st });
    }

    async now(req, res) {
        const list = this.channelsOf(req, res, 3000); if (!list) return;
        if (!this.enabled) return res.json({ success: true, enabled: false, items: [] });
        if (!(await this.ready(res, 'items'))) return;
        const items = list.map((c) => {
            const id = this.matchOf(c);
            const nn = id && this.epg.nowNext(id);
            return nn ? { match: id, ...nn } : null;
        });
        res.json({ success: true, enabled: true, items, fetchedAt: this.epg.status().fetchedAt });
    }

    async schedule(req, res) {
        if (!this.enabled) return res.json({ success: true, enabled: false, items: [] });
        await this.epg.ensure();
        const id = this.epg.match({ id: String(req.query.id || '') || undefined, name: String(req.query.name || '') });
        res.json({ success: true, enabled: true, match: id, items: id ? this.epg.schedule(id) : [] });
    }

    async grid(req, res) {
        const list = this.channelsOf(req, res, 400); if (!list) return;
        if (!this.enabled) return res.json({ success: true, enabled: false, rows: [] });
        const hours = Math.min(12, Math.max(1, Number(req.body.hours) || 4));
        let from = Number(req.body.from);
        if (!Number.isFinite(from)) from = Date.now() - 30 * 60000;
        const to = from + hours * 3600000;
        if (!(await this.ready(res, 'rows'))) return;
        const ids = list.map(c => this.matchOf(c));
        const grid = this.epg.grid(ids.filter(Boolean), from, to);
        res.json({ success: true, enabled: true, from, to, rows: ids.map(id => id ? { match: id, icon: this.epg.channelIcon(id), progs: grid[id] || [] } : null) });
    }

    async refresh(req, res) {
        if (!this.enabled) return this.fail(res, 400, 'TV rehberi kapalı.', { code: 'EPG_OFF', hint: 'Ayarlar › TV rehberi adresini girin.' });
        await this.epg.refresh();
        res.json({ success: true, ...this.epg.status() });
    }
}

module.exports = { EpgRoutes };
