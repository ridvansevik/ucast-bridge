/**
 * TV uçları: keşif, kumanda, müzik / resim / M3U gönderme.
 *   GET  /api/devices              → görülen TV'ler
 *   POST /api/discover             → ağda TV ara (3 sn)
 *   POST /api/cast/music|image|m3u { url, title?, tvIp? }
 *   POST /api/remote { command, tvIp? } → kumanda tuşu (+ oynatma durumu güncellenir)
 *   GET  /api/remote/commands
 *
 * Hizmetler:
 *   'tv'        TvService
 *   'playback'     PlaybackService (current, view(), applyKey(cmd))
 *   'remote'       RemoteService (yoksa 'tv' + 'playback' + 'remoteHooks' ile kurulur)
 *   'remoteHooks'  isteğe bağlı { beforeKey(cmd), afterKey(cmd) }: tuşun bilgisayardaki yan etkileri
 *                  (durdurunca FFmpeg'i kapatmak, slayt gösterisini bitirmek…)
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');
const { RemoteService } = require('../services/RemoteService');

const TV_IP_MISSING = () => new AppError('TV_IP_MISSING', 'TV adresi bilinmiyor.', { hint: "Ayarlar'dan TV IP adresini girin veya \"TV'yi Bul\" düğmesine basın. TV açık ve bilgisayarla aynı ağda olmalı." });

/** Video dışı gönderimler: tür → [TvService yöntemi, başarı mesajı] */
const MEDIA = {
    music: ['playMusic', 'Müzik TV\'ye gönderildi.'],
    image: ['showImage', 'Resim TV\'ye gönderildi.'],
    m3u: ['sendPlaylist', 'IPTV (M3U) listesi TV\'ye gönderildi.']
};

class TvRoutes extends RouteModule {
    get tv() { return this.ctx.get('tv'); }

    routes(r) {
        r.get('/api/devices', (req, res) => {
            const devices = this.tv.devices();
            res.json({ success: true, count: devices.length, devices });
        });
        r.post('/api/discover', this.handle(async (req, res) => {
            const devices = await this.tv.discover(3000);
            res.json({ success: true, count: devices.length, devices });
        }));
        for (const kind of Object.keys(MEDIA)) r.post(`/api/cast/${kind}`, this.handle((req, res) => this.sendMedia(kind, req, res)));
        r.post('/api/remote', this.handle(this.remote));
        r.get('/api/remote/commands', (req, res) => res.json({ success: true, commands: this.tv.commands() }));
    }

    async sendMedia(kind, req, res) {
        const { url, title, tvIp } = req.body || {};
        if (!url) throw new AppError('MISSING_INPUT', 'Medya linki girilmedi.');
        const ip = this.tv.resolveIp(tvIp);
        if (!ip) throw TV_IP_MISSING();
        const [method, message] = MEDIA[kind];
        await this.tv[method](ip, url, title);
        res.json({ success: true, message });
    }

    /** Kayıtlı 'remote' hizmeti; yoksa (testler) 'tv' + 'playback' + 'remoteHooks' ile kurulur */
    get remoteService() {
        if (this.ctx.has('remote')) return this.ctx.get('remote');
        return new RemoteService({
            tv: this.tv, playback: this.ctx.get('playback'), logger: this.ctx.logger,
            hooks: this.ctx.has('remoteHooks') ? this.ctx.get('remoteHooks') : {}
        });
    }

    async remote(req, res) {
        const { command, tvIp } = req.body || {};
        res.json(await this.remoteService.press(command, { tvIp }));
    }
}

module.exports = { TvRoutes };
