/**
 * Zaman makinesi (src/TimeMachine.js): seçilen yılın televizyonu.
 *   GET  /zaman/:token/yayin.ts   TV'nin okuduğu sürekli akış
 *   GET  /api/timemachine                                durum
 *   POST /api/timemachine/start { year, tvIp?, crt? }    aç; açıksa yılı / görüntüyü değiştir
 *   POST /api/timemachine/next                           sıradaki program
 *   POST /api/timemachine/stop                           kapat (TV'ye durdur tuşu gider)
 *
 * Hizmetler: 'timeMachine', 'tv' (resolveIp, sendKey), 'playback'
 */
const { RouteModule } = require('../core/RouteModule');

class TimeMachineRoutes extends RouteModule {
    get tm() { return this.ctx.get('timeMachine'); }
    ok(res) { res.json({ success: true, timeMachine: this.tm.status() }); }

    routes(r) {
        r.get('/zaman/:token/yayin.ts', (req, res) => this.serve(req, res));
        r.get('/api/timemachine', (req, res) => this.ok(res));
        r.post('/api/timemachine/start', this.handle(async (req, res) => {
            const b = req.body || {};
            const tvIp = this.ctx.get('tv').resolveIp(b.tvIp);
            if (!tvIp) return this.fail(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın." });
            await this.tm.start({ year: b.year, tvIp, crt: b.crt !== false });
            this.ok(res);
        }));
        r.post('/api/timemachine/next', this.handle((req, res) => { this.tm.skip(); this.ok(res); }));
        r.post('/api/timemachine/stop', this.handle(async (req, res) => {
            const pb = this.ctx.get('playback').current;
            this.tm.stop('remote');
            if (pb && pb.timeMachine) { try { await this.ctx.get('tv').sendKey(pb.tvIp, 'stop'); } catch (e) { /* TV kapalı olabilir */ } }
            this.ok(res);
        }));
    }

    serve(req, res) {
        const src = this.tm.source(req.params.token);
        if (!src) return res.status(404).send('Yayın yok');
        this.tm.stream.serve(req, res, src).catch(() => res.destroy());
    }
}

module.exports = { TimeMachineRoutes };
