/**
 * Canlı yayın kaydı (sadece canlı yayınlar; görüntü dönüştürülmeden kopyalanır).
 *   GET    /api/record                → { status, recordings, recordable }
 *   POST   /api/record/start { maxMinutes? }
 *   POST   /api/record/stop
 *   GET    /api/record/file/:file     → kaydı indir (sarma destekli)
 *   POST   /api/record/:file/mp4      → .ts → .mp4
 *   POST   /api/record/:file/clip { start, end, format }
 *   DELETE /api/record/:file
 *
 * Hizmetler: 'record' (RecordService)
 */
const path = require('path');
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');

class RecordRoutes extends RouteModule {
    get record() { return this.ctx.get('record'); }

    routes(r) {
        r.get('/api/record', (req, res) => res.json({ success: true, ...this.record.overview() }));
        r.post('/api/record/start', this.handle(async (req, res) => {
            const status = await this.record.startLive({ maxMinutes: req.body && req.body.maxMinutes });
            res.json({ success: true, status });
        }));
        r.post('/api/record/stop', this.handle((req, res) => { this.record.stop(); res.json({ success: true }); }));
        r.get('/api/record/file/:file', this.handle(this.download));
        r.post('/api/record/:file/mp4', this.handle(async (req, res) => res.json({ success: true, ...(await this.record.remux(req.params.file)) })));
        r.post('/api/record/:file/clip', this.handle(async (req, res) => res.json({ success: true, ...(await this.record.clip(req.params.file, req.body || {})) })));
        r.delete('/api/record/:file', this.handle((req, res) => res.json({ success: true, ...this.record.remove(req.params.file) })));
    }

    download(req, res) {
        const p = this.record.file(req.params.file);
        res.download(p, path.basename(p), (err) => {
            if (err && !res.headersSent) this.fail(res, 500, 'Kayıt gönderilemedi.', { code: 'IO_ERROR', detail: err.message });
        });
    }

    /** Beklenmeyen hatalar kayıt bağlamıyla günlüğe */
    onError(err, req, res) {
        if (AppError.is(err)) return super.onError(err, req, res);
        this.ctx.errors.handleError(res, err, 'cast', 'RECORD');
    }
}

module.exports = { RecordRoutes };
