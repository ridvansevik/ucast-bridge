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
 *   'remoteHooks'  isteğe bağlı { beforeKey(cmd), afterKey(cmd) }: tuşun bilgisayardaki yan etkileri
 *                  (durdurunca FFmpeg'i kapatmak, slayt gösterisini bitirmek…)
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');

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

    async remote(req, res) {
        const { command, tvIp } = req.body || {};
        const playback = this.ctx.get('playback');
        const hooks = this.ctx.has('remoteHooks') ? this.ctx.get('remoteHooks') : {};
        if (!command) throw new AppError('MISSING_INPUT', 'Kumanda komutu belirtilmedi.');
        this.tv.assertCommand(command);
        // Durdurunca bilgisayardaki dönüştürme de dursun (kaynak tasarrufu)
        if (hooks.beforeKey) hooks.beforeKey(command);
        // Hedef: istekteki → oynatılan yayının TV'si → son kullanılan / ayarlardaki → ağın tamamı
        const pb = playback.current;
        const ip = this.tv.resolveIp(tvIp || (pb && pb.tvIp), { fallback: '255.255.255.255' });
        try {
            await this.tv.sendKey(ip, command);
        } catch (e) {
            this.ctx.logger.error('REMOTE', `❌ Kumanda hatası: ${e.message}`);
            throw e;
        }
        playback.applyKey(command);
        if (hooks.afterKey) hooks.afterKey(command);
        if (this.ctx.logger.success) this.ctx.logger.success('REMOTE', `✅ Kumanda komutu başarıyla gönderildi: ${command}`);
        res.json({ success: true, command, device: ip, playback: playback.view() });
    }
}

module.exports = { TvRoutes };
