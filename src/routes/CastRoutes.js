/**
 * POST /api/cast — videoyu TV'de aç (panel, telefon, tarayıcı eklentisi, yer imi).
 * İşin tamamı CastService'tedir; bu uç sadece isteğin nereden geldiğini (başka bir site mi?) söyler.
 *
 * Hizmetler: 'cast' CastService
 */
const { RouteModule } = require('../core/RouteModule');
const { isForeignRequest } = require('../Security');

class CastRoutes extends RouteModule {
    routes(r) {
        r.post('/api/cast', this.handle(async (req, res) => {
            const opts = { foreign: isForeignRequest(req), origin: String(req.headers.origin || '') };
            res.json(await this.ctx.get('cast').cast(req.body || {}, opts));
        }));
    }
}

module.exports = { CastRoutes };
