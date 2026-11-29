/**
 * İzleme sırası (tüm cihazlarda ortak).
 *   GET    /api/queue                 → { items, version }
 *   POST   /api/queue { videoUrl, title }  → sona ekler
 *   POST   /api/queue/:id/move { to } → yerini değiştirir (0 = en başa)
 *   POST   /api/queue/play { id? }    → sıradakini (ya da seçileni) şimdi açar, sıradan çıkarır
 *   DELETE /api/queue/:id             → sıradan çıkarır
 *   DELETE /api/queue                 → sırayı boşaltır
 *
 * Geri sayımı iptal: POST /api/autonext/cancel (sonraki bölümle aynı düğme, PlaybackRoutes).
 * Hizmetler: 'queue' (QueueService), 'playback' (PlaybackService)
 */
const { RouteModule } = require('../core/RouteModule');

class QueueRoutes extends RouteModule {
    get queue() { return this.ctx.get('queue'); }

    routes(r) {
        r.get('/api/queue', (req, res) => res.json({ success: true, ...this.queue.list() }));
        r.post('/api/queue', this.handle((req, res) => {
            const item = this.queue.add(req.body || {});
            res.json({ success: true, item, ...this.queue.list() });
        }));
        r.post('/api/queue/play', this.handle(async (req, res) => {
            const id = req.body && req.body.id !== undefined ? req.body.id : undefined;
            const { item, result } = await this.queue.playNext(id);
            res.json({ ...result, success: true, item, queue: this.queue.list(), playback: this.ctx.get('playback').view() });
        }));
        r.post('/api/queue/:id/move', this.handle((req, res) => {
            res.json({ success: true, ...this.queue.move(req.params.id, (req.body || {}).to) });
        }));
        r.delete('/api/queue/:id', this.handle((req, res) => {
            this.queue.remove(req.params.id);
            res.json({ success: true, ...this.queue.list() });
        }));
        r.delete('/api/queue', (req, res) => {
            this.queue.clear();
            res.json({ success: true, ...this.queue.list() });
        });
    }
}

module.exports = { QueueRoutes };
