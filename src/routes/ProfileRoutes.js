/**
 * Cihaz testi (TV'nin açabildiği biçimler).
 *   GET    /api/profile                      → { profile, caps, tests }
 *   POST   /api/profile/play { id, tvIp? }   → test videosunu TV'de açar (ilk seferde birkaç sn hazırlanır)
 *   POST   /api/profile { results, tvIp? }   → cevapları kaydeder ({ base: true, hevc: false… })
 *   DELETE /api/profile                      → profili siler
 *   GET    /hls/profile/:id/:file            → TV'nin indirdiği test videosu (index.m3u8, segNNN.ts)
 *
 * Hizmetler: 'deviceProfile' (DeviceProfileService)
 */
const { RouteModule } = require('../core/RouteModule');

class ProfileRoutes extends RouteModule {
    get svc() { return this.ctx.get('deviceProfile'); }

    routes(r) {
        r.get('/api/profile', (req, res) => res.json({ success: true, ...this.svc.status() }));
        r.post('/api/profile/play', this.handle(async (req, res) => {
            const b = req.body || {};
            res.json({ success: true, ...(await this.svc.play(String(b.id || ''), b.tvIp)) });
        }));
        r.post('/api/profile', this.handle((req, res) => {
            const b = req.body || {};
            res.json({ success: true, ...this.svc.save(b.results, b.tvIp) });
        }));
        r.delete('/api/profile', (req, res) => res.json({ success: true, ...this.svc.reset() }));
        r.get('/hls/profile/:id/:file', (req, res) => {
            const f = this.svc.file(req.params.id, req.params.file);
            if (!f) return res.status(404).send('Not found');
            res.type(f.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
            res.sendFile(f);
        });
    }
}

module.exports = { ProfileRoutes };
