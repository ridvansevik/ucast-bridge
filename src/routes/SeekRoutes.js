/**
 * POST /api/seek — dakikaya git, ses dili / altyazı değiştir.
 *   { seconds: 2700 }  → 45. dakikaya git
 *   { delta: -600 }    → bulunulan yerden 10 dk geri
 *   { tracks: { audioIndex, subtitleTrack, subtitleUrl } } → aynı yerden yeni seçimle
 *   { crop: 'fill' }   → aynı yerden, siyah şeritler kırpılıp ekran doldurularak ('auto', 'off')
 *
 * Hizmetler: 'seek' SeekService
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');

class SeekRoutes extends RouteModule {
    routes(r) {
        r.post('/api/seek', this.handle(async (req, res) => {
            res.json(await this.ctx.get('seek').seek(req.body || {}));
        }));
    }

    onError(err, req, res) {
        if (AppError.is(err)) return super.onError(err, req, res);
        this.ctx.errors.handleError(res, err, 'cast');
    }
}

module.exports = { SeekRoutes };
