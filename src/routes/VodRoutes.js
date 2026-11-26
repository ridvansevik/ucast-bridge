/**
 * /vod/:id/… — TV'nin parça parça (VOD) izlediği filmin listesi ve parçaları.
 *   index.m3u8      filmin tam listesi
 *   fromN.m3u8      "dakikaya git": aynı filmin N. parçadan başlayan listesi (adı farklı → TV yeniden açar)
 *   N.ts            parça (istendiğinde hazırlanır)
 *
 * Hizmetler: 'vod' VodService
 */
const { RouteModule } = require('../core/RouteModule');

function playlistHeaders(res) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
}

class VodRoutes extends RouteModule {
    routes(r) {
        r.get('/vod/:id/index.m3u8', (req, res) => {
            const s = this.ctx.get('vod').get(req.params.id);
            if (!s) return res.status(404).send('Yayın bitti');
            playlistHeaders(res);
            res.send(s.playlist());
        });

        r.get('/vod/:id/:seg', this.handle(async (req, res) => {
            const name = String(req.params.seg);
            const s = this.ctx.get('vod').get(req.params.id);
            const from = /^from(\d+)\.m3u8$/.exec(name);
            if (from) {
                if (!s) return res.status(404).send('Yayın bitti');
                playlistHeaders(res);
                return res.send(s.playlist(Number(from[1])));
            }
            const m = /^(\d+)\.ts$/.exec(name);
            if (!m || !s) return res.status(404).end();
            let gone = false;
            res.on('close', () => { gone = true; });
            const file = await s.segment(Number(m[1]));
            if (gone) return;
            if (!file) return res.status(404).end();
            res.setHeader('Content-Type', 'video/mp2t');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('transferMode.dlna.org', 'Streaming');
            res.sendFile(file, (err) => {
                if (err && !res.headersSent && err.code !== 'ECONNABORTED') res.status(404).end();
            });
        }));
    }
}

module.exports = { VodRoutes };
