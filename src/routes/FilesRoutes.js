/**
 * Bilgisayardaki dosyalar ve kaldığın yer.
 *   GET    /api/drives                     → { drives }
 *   GET    /api/files?dir=                 → { files }
 *   GET    /api/files/neighbors?path=      → { prev, next } (klasördeki önceki / sonraki video)
 *   GET    /api/media/info?path=           → süre, sesler, altyazılar, yakındaki altyazılar, plan
 *   GET    /api/media/thumb?path=&t=       → JPEG (zaman çubuğu önizlemesi)
 *   GET    /api/resume?key=<yol|adres>     → { item: { pos, duration, title } | null }
 *   GET    /api/resume/list?limit=         → son izlenen yarım filmler
 *   DELETE /api/resume?key=                → "baştan izleyeceğim"
 *
 * Hizmetler: 'mediaFiles' (MediaFileService), 'resume' ({ get(key), list(limit), remove(key) })
 */
const { RouteModule } = require('../core/RouteModule');

class FilesRoutes extends RouteModule {
    get files() { return this.ctx.get('mediaFiles'); }
    get resume() { return this.ctx.get('resume'); }

    routes(r) {
        r.get('/api/drives', this.handle(async (req, res) => res.json({ success: true, drives: await this.files.drives() })));

        r.get('/api/resume', (req, res) => res.json({ success: true, item: this.resume.get(String(req.query.key || '')) }));
        r.get('/api/resume/list', (req, res) => res.json({ success: true, items: this.resume.list(Math.min(50, Number(req.query.limit) || 20)) }));
        r.delete('/api/resume', (req, res) => { this.resume.remove(String(req.query.key || '')); res.json({ success: true }); });

        r.get('/api/files/neighbors', this.handle(async (req, res) => res.json({ success: true, ...(await this.files.neighbors(req.query.path)) })));
        r.get('/api/media/info', this.handle(async (req, res) => res.json({ success: true, ...(await this.files.info(req.query.path)) })));
        r.get('/api/media/thumb', this.handle(async (req, res) => {
            const buf = await this.files.thumbnail(req.query.path, req.query.t);
            res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(buf);
        }));
        r.get('/api/files', this.handle(async (req, res) => res.json({ success: true, files: await this.files.list(req.query.dir) })));
    }
}

module.exports = { FilesRoutes };
