/**
 * Öneriler (TMDB) — "Ne izlesem?"
 *   GET  /api/recs/status (?check=1 anahtarı da dener)
 *   GET  /api/recs/library (?refresh=1)
 *   GET  /api/recs/foryou
 *   GET  /api/recs/newepisodes   izlediğin dizilerin yeni çıkan / bu hafta çıkacak bölümleri
 *   GET  /api/recs/tonight?mood=&max=&tr=1&local=1&page=
 *   GET  /api/recs/title?type=movie|tv&id=
 *   GET  /api/recs/similar?type=movie|tv&id=
 *   POST /api/recs/forget { key }
 *
 * Hizmetler: 'tmdb' (Tmdb), 'recommender' (Recommender)
 */
const { RouteModule } = require('../core/RouteModule');
const { MOODS } = require('../Recommender');

const recsType = (t) => (t === 'tv' ? 'tv' : 'movie');
const ERRORS = {
    TMDB_NO_KEY: [409, 'TMDB API anahtarı girilmemiş.', 'Öneriler sekmesindeki adımlarla ücretsiz anahtar alıp kaydedin.'],
    TMDB_BAD_KEY: [401, 'TMDB API anahtarı geçersiz.', 'themoviedb.org → Ayarlar → API sayfasındaki "API Anahtarı"nı (veya "API Okuma Erişim Jetonu"nu) eksiksiz kopyalayın.'],
    TMDB_UNREACHABLE: [502, 'TMDB\'ye (themoviedb.org) ulaşılamadı.', 'İnternet bağlantınızı kontrol edin. TMDB bazı internet sağlayıcılarında yavaş açılabiliyor; biraz sonra yeniden deneyin.'],
    TMDB_NOT_FOUND: [404, 'Bu film TMDB\'de bulunamadı.', ''],
    BAD_INPUT: [400, null, ''] // mesaj hatanın kendisinden
};

class RecsRoutes extends RouteModule {
    get recommender() { return this.ctx.get('recommender'); }

    routes(r) {
        r.get('/api/recs/status', this.handle(this.status));
        r.get('/api/recs/library', this.handle(async (req, res) => res.json({ success: true, ...(await this.recommender.library({ refresh: req.query.refresh === '1' })) })));
        r.get('/api/recs/foryou', this.handle(async (req, res) => res.json({ success: true, ...(await this.recommender.forYou()) })));
        r.get('/api/recs/newepisodes', this.handle(async (req, res) => res.json({ success: true, ...(await this.recommender.newEpisodes()) })));
        r.get('/api/recs/tonight', this.handle(this.tonight));
        r.get('/api/recs/title', this.handle(async (req, res) => res.json({ success: true, item: await this.recommender.title(recsType(req.query.type), req.query.id) })));
        r.get('/api/recs/similar', this.handle(async (req, res) => res.json({ success: true, ...(await this.recommender.similar(recsType(req.query.type), req.query.id)) })));
        r.post('/api/recs/forget', this.handle(async (req, res) => res.json({ success: true, removed: await this.recommender.forget(String((req.body && req.body.key) || '')) })));
    }

    onError(err, req, res) {
        const m = ERRORS[err.code];
        if (m) return this.fail(res, m[0], m[1] || err.message, { code: err.code, hint: m[2] || undefined });
        this.ctx.logger.warn('RECS', `Öneri hatası: ${err.message}`);
        return this.fail(res, 502, 'Öneriler alınamadı.', { code: 'RECS_FAILED', detail: err.message, hint: 'Biraz sonra yeniden deneyin.' });
    }

    async status(req, res) {
        const tmdb = this.ctx.get('tmdb');
        const out = {
            success: true, configured: tmdb.configured(), folders: this.recommender.folders(),
            customFolders: (this.ctx.config.get('libraryFolders') || []).length > 0,
            moods: Object.fromEntries(Object.entries(MOODS).map(([k, v]) => [k, v.label])),
            watchedCount: this.recommender.watched.size
        };
        if (req.query.check && out.configured) {
            await tmdb.check();
            out.keyOk = true;
        }
        res.json(out);
    }

    async tonight(req, res) {
        res.json({ success: true, ...(await this.recommender.tonight({
            mood: String(req.query.mood || ''), max: Number(req.query.max) || 0, turkish: req.query.tr === '1',
            onlyLocal: req.query.local === '1', page: Math.max(1, Math.min(20, Number(req.query.page) || 1))
        })) });
    }
}

module.exports = { RecsRoutes };
