/**
 * Favori kanallar (tüm cihazlarda ortak).
 *   GET /api/favorites                      → { items, version }
 *   PUT /api/favorites { items, baseVersion } → başka cihaz arada değiştirdiyse 409
 *
 * Hizmetler: 'favorites' (FavoritesStore)
 */
const { RouteModule } = require('../core/RouteModule');

class FavoritesRoutes extends RouteModule {
    get favorites() { return this.ctx.get('favorites'); }

    routes(r) {
        r.get('/api/favorites', (req, res) => res.json({ success: true, ...this.favorites.get() }));
        r.put('/api/favorites', this.handle(this.save));
    }

    save(req, res) {
        const body = req.body || {};
        // Başka cihaz arada değiştirdiyse üzerine yazma; arayüz güncel listeyi çekip tekrar dener
        if (body.baseVersion !== undefined && Number(body.baseVersion) !== this.favorites.version) {
            return this.fail(res, 409, 'Favoriler başka bir cihazda değişti.', { code: 'FAVORITES_CONFLICT', hint: 'Liste yenilendi, tekrar deneyin.' });
        }
        res.json({ success: true, ...this.favorites.set(body.items) });
    }

    onError(err, req, res) {
        if (/liste olmalı/.test(err.message)) return this.fail(res, 400, err.message, { code: 'BAD_REQUEST' });
        this.ctx.errors.handleError(res, err, 'config', 'FAVORITES');
    }
}

module.exports = { FavoritesRoutes };
