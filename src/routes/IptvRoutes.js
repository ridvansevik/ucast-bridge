/**
 * IPTV uçları: M3U listesi ayrıştırma ve kanal kontrolü.
 *   POST /api/parse-m3u   { m3uUrl }       → { count, channels }
 *   POST /api/iptv/check  { urls: [...] }  → { results: { url: { ok, reason? } } }
 *
 * Hizmetler: 'm3u' (fetchAndParse), 'streamProbe' (StreamProbe)
 */
const { RouteModule } = require('../core/RouteModule');

class IptvRoutes extends RouteModule {
    routes(r) {
        r.post('/api/parse-m3u', this.handle(this.parseM3u));
        r.post('/api/iptv/check', this.handle(this.check));
    }

    async parseM3u(req, res) {
        const { m3uUrl } = req.body || {};
        if (!m3uUrl) return this.fail(res, 400, 'M3U liste linki girilmedi.', { code: 'MISSING_INPUT', hint: 'http:// veya https:// ile başlayan bir .m3u linki yapıştırın.' });
        const channels = await this.ctx.get('m3u').fetchAndParse(m3uUrl);
        res.json({ success: true, count: channels.length, channels });
    }

    async check(req, res) {
        const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.filter(u => /^https?:\/\//i.test(String(u))).slice(0, 300) : [];
        if (!urls.length) return this.fail(res, 400, 'Kontrol edilecek kanal yok.', { code: 'MISSING_INPUT' });
        const results = await this.ctx.get('streamProbe').probeMany(urls);
        const dead = Object.values(results).filter(x => !x.ok).length;
        this.ctx.logger.info('IPTV', `📶 ${urls.length} kanal kontrol edildi: ${urls.length - dead} çalışıyor, ${dead} çalışmıyor.`);
        res.json({ success: true, results });
    }
}

module.exports = { IptvRoutes };
