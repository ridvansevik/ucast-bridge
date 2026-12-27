/**
 * POST /api/cast — videoyu TV'de aç (panel, telefon, tarayıcı eklentisi, yer imi).
 * İşin tamamı CastService'tedir; bu uç sadece isteğin nereden geldiğini (başka bir site mi?) söyler.
 *
 * Rastgele bir web sitesi TV'ye video açtıramaz: başka sayfadan gelen istek ya eklentiden olmalı ya da yer iminin
 * anahtarını (gövdede `key`) taşımalı.
 *
 * Hizmetler: 'cast' CastService, 'castKey' () => string
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');
const { isForeignRequest, isAllowedSender } = require('../Security');

class CastRoutes extends RouteModule {
    routes(r) {
        r.post('/api/cast', this.handle(async (req, res) => {
            if (!isAllowedSender(req, req.body && req.body.key, this.ctx.has('castKey') ? this.ctx.get('castKey')() : '')) {
                this.ctx.logger.warn('SECURITY', `⛔ Bir web sitesi TV'ye video göndermeyi denedi, engellendi (${String(req.headers.origin).slice(0, 80)})`);
                throw new AppError('CROSS_ORIGIN', 'Bu sayfanın TV\'ye video göndermesine izin verilmedi.', { status: 403, hint: 'Yer imini kullandıysanız eskisini silip SunGate panelindeki Eklenti sayfasından yenisini sürükleyin.' });
            }
            const opts = { foreign: isForeignRequest(req), origin: String(req.headers.origin || '') };
            res.json(await this.ctx.get('cast').cast(req.body || {}, opts));
        }));
    }
}

module.exports = { CastRoutes };
