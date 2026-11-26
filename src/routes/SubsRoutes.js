/**
 * İnternetten altyazı (OpenSubtitles.com).
 *   GET  /api/subs/status (?check=1 anahtarı ve günlük hakkı da sorar)
 *   GET  /api/subs/search?path=<video>&lang=tr|en
 *   POST /api/subs/download { fileId, path, lang }
 *   POST /api/subs/auto { path, lang? }   → ayardaki dil sırasıyla arar, en iyisini indirir
 *
 * Hizmetler: 'subs' (OpenSubtitles). Anahtar / şifre panele gönderilmez.
 */
const fs = require('fs');
const path = require('path');
const { RouteModule } = require('../core/RouteModule');
const { OsError, langOrder } = require('../OpenSubtitles');

const subsLang = (l) => (l === 'en' ? 'en' : l === 'tr' ? 'tr' : null);
const ERRORS = {
    OS_NO_KEY: [409, 'OpenSubtitles API anahtarı girilmemiş.', 'Ayarlar › İnternetten altyazı bölümündeki adımlarla ücretsiz anahtar alıp girin.'],
    OS_BAD_KEY: [401, 'OpenSubtitles API anahtarı geçersiz.', 'opensubtitles.com → API Consumers sayfasındaki "API Key"i eksiksiz kopyalayın.'],
    OS_BAD_LOGIN: [401, 'OpenSubtitles kullanıcı adı veya şifresi yanlış.', 'Ayarlar\'da düzeltin ya da boş bırakın (oturumsuz da indirilebilir, günlük hak daha az olur).'],
    OS_QUOTA: [429, null, 'Ayarlar\'a OpenSubtitles kullanıcı adı ve şifreni girersen günlük hak artar.'],
    OS_UNREACHABLE: [502, 'OpenSubtitles\'a ulaşılamadı.', 'İnternet bağlantınızı kontrol edip biraz sonra yeniden deneyin.'],
    FILE_NOT_FOUND: [404, 'Video bulunamadı.', ''],
    BAD_INPUT: [400, null, '']
};

class SubsRoutes extends RouteModule {
    get subs() { return this.ctx.get('subs'); }

    routes(r) {
        r.get('/api/subs/status', this.handle(this.status));
        r.get('/api/subs/search', this.handle(this.search));
        r.post('/api/subs/download', this.handle(this.download));
        r.post('/api/subs/auto', this.handle(this.auto));
    }

    onError(err, req, res) {
        const m = ERRORS[err.code];
        if (m) return this.fail(res, m[0], m[1] || err.message, { code: err.code, hint: m[2] || undefined });
        this.ctx.logger.warn('SUBS', `Altyazı hatası: ${err.message}`);
        return this.fail(res, 502, 'Altyazı alınamadı.', { code: 'SUBS_FAILED', detail: err.message, hint: 'Biraz sonra yeniden deneyin.' });
    }

    /** Videonun yolu: mutlak ve var olmalı */
    file(p) {
        const f = String(p || '');
        if (!f || !path.isAbsolute(f) || !fs.existsSync(f)) throw new OsError('FILE_NOT_FOUND', 'Video bulunamadı.');
        return f;
    }

    lang(l) {
        const lang = subsLang(l);
        if (!lang) throw new OsError('BAD_INPUT', 'Dil tr veya en olmalı.');
        return lang;
    }

    async status(req, res) {
        const cfg = this.ctx.config;
        const out = {
            success: true, configured: this.subs.configured(), login: !!cfg.get('osUser'),
            langs: langOrder(cfg.get('subtitleLang')), auto: cfg.get('subtitleAutoFind') !== false, quota: this.subs.quota
        };
        if (req.query.check && out.configured) Object.assign(out, await this.subs.check(), { keyOk: true });
        res.json(out);
    }

    async search(req, res) {
        const lang = this.lang(req.query.lang);
        res.json({ success: true, lang, ...(await this.subs.search({ file: this.file(req.query.path), lang })), quota: this.subs.quota });
    }

    async download(req, res) {
        const b = req.body || {};
        const lang = this.lang(b.lang);
        res.json({ success: true, lang, ...(await this.subs.download({ fileId: b.fileId, file: this.file(b.path), lang })) });
    }

    async auto(req, res) {
        const b = req.body || {};
        const one = subsLang(b.lang);
        const got = await this.subs.autoFind(this.file(b.path), one ? [one] : langOrder(this.ctx.config.get('subtitleLang')));
        res.json({ success: true, found: !!got, ...(got || {}) });
    }
}

module.exports = { SubsRoutes };
