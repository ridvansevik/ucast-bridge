/**
 * Oynatılan yayının çevresindeki uçlar.
 *   GET  /api/playback            şu anki oynatma durumu
 *   GET  /api/seek/preview?t=     dakikaya git önizlemesi: yerel dosyadan o saniyenin küçük karesi (JPEG)
 *   GET  /api/intro?path=&wait=   dosyanın intro / jenerik bilgisi (yoksa hesaplanmaya başlanır)
 *   POST /api/intro/skip          kumandadaki "Intro'yu atla"
 *   POST /api/autonext/cancel     sonraki bölüm geri sayımını iptal et
 *   POST /api/subsync             altyazıyı filmin sesine otomatik hizala
 *
 * Hizmetler: 'playback' PlaybackService, 'intro' IntroService, 'autoNext' AutoNextService,
 *            'subSync' SubSyncService, 'frames' { thumbnail(file, sec): Promise<Buffer> }
 */
const fs = require('fs');
const { RouteModule } = require('../core/RouteModule');

const isUrl = (u) => /^[a-z][a-z0-9+.-]*:\/\//i.test(u);

class PlaybackRoutes extends RouteModule {
    get playback() { return this.ctx.get('playback'); }

    routes(r) {
        r.get('/api/playback', (req, res) => res.json({ success: true, playback: this.playback.view() }));

        r.get('/api/seek/preview', this.handle(async (req, res) => {
            const pb = this.playback.current;
            const file = pb && pb.seekable && pb.resumeKey;
            const t = Math.max(0, Math.floor(Number(req.query.t) || 0));
            if (!file || isUrl(file) || !fs.existsSync(file)) return res.status(404).end();
            if (pb.duration && t >= pb.duration) return res.status(404).end();
            // 5 sn hassasiyet: yakın değerler aynı kareyi paylaşır
            const jpg = await this.ctx.get('frames').thumbnail(file, Math.floor(t / 5) * 5).catch(() => null);
            if (!jpg) return res.status(404).end();
            res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }).end(jpg);
        }));

        r.get('/api/intro', this.handle(async (req, res) => {
            const wait = Number(req.query.wait) > 0 ? Number(req.query.wait) : 0;
            res.json({ success: true, ...(await this.ctx.get('intro').info(String(req.query.path || ''), wait)) });
        }));

        r.post('/api/intro/skip', this.handle(async (req, res) => {
            res.json(await this.ctx.get('intro').skipCurrent());
        }));

        // Sonraki bölüm ya da izleme sırasındaki video: geri sayım iptal
        r.post('/api/autonext/cancel', (req, res) => {
            const a = this.ctx.get('autoNext').cancel();
            const q = this.ctx.has && this.ctx.has('queue') ? this.ctx.get('queue').cancel() : false;
            res.json({ success: true, cancelled: a || q });
        });

        r.post('/api/subsync', this.handle(async (req, res) => {
            res.json(await this.ctx.get('subSync').run());
        }));
    }
}

module.exports = { PlaybackRoutes };
