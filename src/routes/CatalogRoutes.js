/**
 * Film katalogları: Yeşilçam (YouTube, yt-dlp ile) ve Internet Archive'daki kamu malı klasikler.
 *   GET /api/films/search?q=Kemal Sunal
 *   GET /api/archive/search?q=chaplin
 *   GET /api/archive/resolve?id=<archive.org kimliği>
 *
 * Hizmetler: 'mediaExtractor' (search), 'archive' (ArchiveCatalog: search, resolve, MAX_YEAR)
 */
const { RouteModule } = require('../core/RouteModule');

class CatalogRoutes extends RouteModule {
    routes(r) {
        r.get('/api/films/search', this.handle(this.searchFilms));
        r.get('/api/archive/search', this.handle(this.searchArchive));
        r.get('/api/archive/resolve', this.handle(this.resolveArchive));
    }

    async searchFilms(req, res) {
        const q = String(req.query.q || '').trim().slice(0, 120);
        if (!q) return this.fail(res, 400, 'Arama metni girilmedi.', { code: 'MISSING_INPUT' });
        // "türk filmi" eki sonuçları tam filmlere yöneltir (fragman, sahne, röportaj yerine)
        const query = /film/i.test(q) ? q : `${q} türk filmi full`;
        try {
            const items = await this.ctx.get('mediaExtractor').search(query, { limit: 30, minMinutes: 55 });
            res.json({ success: true, query, count: items.length, items });
        } catch (err) {
            this.ctx.errors.handleError(res, err, 'ytdlp', 'EXTRACTOR');
        }
    }

    async searchArchive(req, res) {
        const archive = this.ctx.get('archive');
        try {
            const items = await archive.search(String(req.query.q || ''));
            res.json({ success: true, count: items.length, maxYear: archive.MAX_YEAR, items });
        } catch (err) { this.archiveError(res, err); }
    }

    async resolveArchive(req, res) {
        try {
            res.json({ success: true, film: await this.ctx.get('archive').resolve(String(req.query.id || '')) });
        } catch (err) { this.archiveError(res, err); }
    }

    archiveError(res, err) {
        if (err.code === 'BAD_INPUT' || err.code === 'ARCHIVE_NOT_ALLOWED') return this.fail(res, 400, err.message, { code: err.code });
        if (err.code === 'ARCHIVE_NO_VIDEO') return this.fail(res, 404, err.message, { code: err.code, hint: 'Listeden başka bir film deneyin.' });
        const info = this.ctx.errors.explainError ? this.ctx.errors.explainError(err, 'cast') : {};
        this.ctx.logger.warn('ARCHIVE', `Internet Archive'a ulaşılamadı: ${info.detail || err.message}`);
        return this.fail(res, 502, 'Internet Archive (archive.org) şu an yanıt vermiyor.', {
            code: 'ARCHIVE_UNREACHABLE', hint: 'Biraz sonra yeniden deneyin. Site internet sağlayıcınızda yavaş veya erişilemez olabilir.', detail: info.detail || err.message
        });
    }
}

module.exports = { CatalogRoutes };
