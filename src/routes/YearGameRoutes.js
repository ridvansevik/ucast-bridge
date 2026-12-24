/**
 * "Hangi yıl?" yarışması (src/YearGame.js).
 *   GET  /yarisma/:token/yayin.ts      TV'nin okuduğu sürekli akış
 *   GET  /oyun?k=…                     karekodun açtığı telefon sayfası (şifresiz; anahtar olmadan bir işe yaramaz)
 *   POST /api/yeargame/play            telefon { k, id?, action: 'state'|'join'|'guess'|'start', name?, year? }
 *   GET  /api/yeargame                 panel: durum + katılma adresi
 *   GET  /api/yeargame/qr.svg          panel: karekod
 *   POST /api/yeargame/start { count?, tvIp? } | /begin | /stop
 *
 * Hizmetler: 'yearGame', 'tv' (resolveIp, sendKey), 'playback'
 */
const path = require('path');
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');
const QrCode = require('../QrCode');

const PAGE = path.join(__dirname, '..', '..', 'public', 'oyun.html');

class YearGameRoutes extends RouteModule {
    get game() { return this.ctx.get('yearGame'); }
    ok(res) { res.json({ success: true, yearGame: this.game.details() }); }

    routes(r) {
        r.get('/yarisma/:token/yayin.ts', (req, res) => {
            const src = this.game.source(req.params.token);
            if (!src) return res.status(404).send('Yayın yok');
            this.game.stream.serve(req, res, src).catch(() => res.destroy());
        });
        r.get('/oyun', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.sendFile(PAGE); });
        r.post('/api/yeargame/play', this.handle((req, res) => res.json({ success: true, game: this.game.play(req.body || {}) })));
        r.get('/api/yeargame', (req, res) => this.ok(res));
        r.get('/api/yeargame/qr.svg', this.handle((req, res) => {
            if (!this.game.active) throw new AppError('NOT_ACTIVE', 'Yarışma açık değil.', { status: 409 });
            res.setHeader('Cache-Control', 'no-store');
            res.type('image/svg+xml').send(QrCode.toSvg(this.game.joinUrl()));
        }));
        r.post('/api/yeargame/start', this.handle(async (req, res) => {
            const b = req.body || {};
            const tvIp = this.ctx.get('tv').resolveIp(b.tvIp);
            if (!tvIp) return this.fail(res, 400, 'TV adresi bilinmiyor.', { code: 'TV_IP_MISSING', hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın." });
            await this.game.start({ tvIp, count: b.count });
            this.ok(res);
        }));
        r.post('/api/yeargame/begin', this.handle((req, res) => { this.game.begin(); this.ok(res); }));
        r.post('/api/yeargame/stop', this.handle(async (req, res) => {
            const pb = this.ctx.get('playback').current;
            this.game.stop('remote');
            if (pb && pb.yearGame) { try { await this.ctx.get('tv').sendKey(pb.tvIp, 'stop'); } catch (e) { /* TV kapalı olabilir */ } }
            this.ok(res);
        }));
    }
}

module.exports = { YearGameRoutes };
