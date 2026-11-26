/**
 * İzleme istatistikleri uçları.
 *   GET    /api/stats?days=7|30|365|0 (0 = tümü)
 *   DELETE /api/stats
 *
 * Hizmetler: 'stats' (WatchStats)
 */
const { RouteModule } = require('../core/RouteModule');

const PERIODS = [7, 30, 365, 0];

class StatsRoutes extends RouteModule {
    routes(r) {
        r.get('/api/stats', (req, res) => {
            const days = PERIODS.includes(Number(req.query.days)) ? Number(req.query.days) : 7;
            res.json({ success: true, ...this.ctx.get('stats').summary(days) });
        });
        r.delete('/api/stats', (req, res) => {
            this.ctx.get('stats').reset();
            res.json({ success: true });
        });
    }
}

module.exports = { StatsRoutes };
