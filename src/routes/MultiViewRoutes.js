/**
 * Çoklu ekran (src/MultiView.js): 2–4 canlı kanal aynı anda.
 *   GET  /dortlu/:token/yayin.ts   TV'nin okuduğu sürekli akış
 *   GET  /api/multiview                                           durum (kanal adresleriyle)
 *   POST /api/multiview/start { channels: [{ name, url }], tvIp? } aç; açıksa kanalları değiştir
 *   POST /api/multiview/sound { index }                           sesi bu kanaldan ver
 *   POST /api/multiview/stop                                      kapat (TV'ye durdur tuşu gider)
 *
 * Hizmetler: 'multiView', 'tv' (resolveIp, sendKey), 'playback'
 */
const { RouteModule } = require('../core/RouteModule');

class MultiViewRoutes extends RouteModule {
    get mv() { return this.ctx.get('multiView'); }
    ok(res) { res.json({ success: true, multiView: this.mv.status({ urls: true }) }); }

    routes(r) {
        r.get('/dortlu/:token/yayin.ts', (req, res) => this.serve(req, res));
        r.get('/api/multiview', (req, res) => this.ok(res));
        r.post('/api/multiview/start', this.handle(async (req, res) => {
            const b = req.body || {};
            const tvIp = this.ctx.get('tv').resolveIp(b.tvIp);
            if (!tvIp) return this.fail(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın." });
            await this.mv.start({ channels: b.channels, tvIp });
            this.ok(res);
        }));
        r.post('/api/multiview/sound', this.handle((req, res) => { this.mv.listen((req.body || {}).index); this.ok(res); }));
        r.post('/api/multiview/stop', this.handle(async (req, res) => {
            const pb = this.ctx.get('playback').current;
            this.mv.stop('remote');
            if (pb && pb.multiView) { try { await this.ctx.get('tv').sendKey(pb.tvIp, 'stop'); } catch (e) { /* TV kapalı olabilir */ } }
            this.ok(res);
        }));
    }

    serve(req, res) {
        const src = this.mv.source(req.params.token);
        if (!src) return res.status(404).send('Yayın yok');
        this.mv.stream.serve(req, res, src).catch(() => res.destroy());
    }
}

module.exports = { MultiViewRoutes };
