/**
 * Misafir modu (src/GuestAccess.js).
 *   GET  /misafir?k=…                   → karekodun açtığı adres: oturum verir, küçük kumandayı açar
 *   GET  /api/guest/state               → TV'de ne var, hangi kanallar açılabilir
 *   POST /api/guest/key { command }     → duraklat / devam / ses (izin varsa kanal ±)
 *   POST /api/guest/channel { id }      → favori kanalı açar
 *   GET|POST /api/security/guest        → ayar { on, channels, reset } (misafire kapalı)
 *   GET  /api/security/guest-qr.svg     → misafir karekodu (misafire kapalı)
 *
 * Hizmetler: 'guests', 'favorites', 'playback', 'remote', 'cast', 'panel' { isOwner(req), localIp(), port, page }
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');
const QrCode = require('../QrCode');

class GuestRoutes extends RouteModule {
    get guests() { return this.ctx.get('guests'); }
    get panel() { return this.ctx.get('panel'); }

    routes(r) {
        r.get('/misafir', (req, res) => this.page(req, res));
        r.get('/api/guest/state', this.handle(async (req, res) => res.json({ success: true, ...this.state() })));
        r.post('/api/guest/key', this.handle(this.key));
        r.post('/api/guest/channel', this.handle(this.channel));
        r.get('/api/security/guest', this.handle(async (req, res) => res.json({ success: true, guest: this.guests.view() })));
        r.post('/api/security/guest', this.handle(this.settings));
        r.get('/api/security/guest-qr.svg', this.handle(this.qr));
    }

    page(req, res) {
        res.setHeader('Cache-Control', 'no-store');
        // Panele zaten girebilen telefon tam kumandayı açar
        if (this.panel.isOwner(req)) return res.redirect(302, '/#kumanda');
        if (this.guests.checkKey(req.query.k)) {
            res.setHeader('Set-Cookie', this.guests.cookieHeader());
            return res.redirect(302, '/misafir'); // anahtar adres çubuğunda ve geçmişte kalmasın
        }
        if (this.guests.ok(req)) return res.sendFile(this.panel.page);
        res.redirect(302, '/giris?misafir=eski');
    }

    state() {
        const pb = this.ctx.get('playback').current;
        const list = this.guests.channels ? this.ctx.get('favorites').get().items : [];
        return {
            playing: pb && !pb.ambient ? { title: String(pb.title || ''), isPlaying: !!pb.isPlaying } : null,
            // Uydu kanalı ±: yalnız TV'ye bilgisayardan bir şey gitmiyorken anlamlı
            channelKeys: this.guests.channels && !pb,
            channels: list.map(c => ({ id: this.guests.channelId(c.url), name: c.name, current: !!(pb && pb.title === c.name) }))
        };
    }

    async key(req, res) {
        const { command } = req.body || {};
        if (typeof command !== 'string' || !this.guests.canPress(command)) throw new AppError('GUEST_DENIED', 'Misafir bu tuşu kullanamaz.', { status: 403 });
        await this.ctx.get('remote').press(command);
        res.json({ success: true, ...this.state() });
    }

    async channel(req, res) {
        const { id } = req.body || {};
        const ch = this.guests.channels && this.ctx.get('favorites').get().items.find(c => this.guests.channelId(c.url) === id);
        if (!ch) throw new AppError('GUEST_DENIED', 'Bu kanal açılamaz.', { status: 403 });
        // Art arda dokunuşlar TV'yi kilitlemesin: önceki kanal açılırken yenisi beklemez, reddedilir
        if (this.opening) throw new AppError('BUSY', 'Bir kanal açılıyor, birazdan tekrar deneyin.', { status: 429 });
        this.opening = true;
        try {
            await this.ctx.get('cast').cast({ videoUrl: ch.url, title: ch.name, useFfmpeg: true });
        } catch (e) {
            // Ayrıntıda kanalın adresi olabilir: misafire yalnız sonuç söylenir
            this.ctx.logger.warn('GUEST', `Misafirin seçtiği kanal açılamadı: ${ch.name} — ${e.message}`);
            throw new AppError('CHANNEL_FAILED', 'Kanal açılamadı.', { status: 502 });
        } finally { this.opening = false; }
        res.json({ success: true, ...this.state() });
    }

    async settings(req, res) {
        const { on, channels, reset } = req.body || {};
        if (on === true && !this.guests.pinEnabled()) {
            throw new AppError('NEED_PIN', 'Önce panel şifresi koyun.', { status: 409, hint: 'Şifre yokken ağdaki herkes panele tam yetkiyle girer; misafir modu bir şeyi kısıtlayamaz.' });
        }
        res.json({ success: true, guest: this.guests.set({ on, channels, reset }) });
    }

    async qr(req, res) {
        if (!this.guests.active) throw new AppError('NOT_ACTIVE', 'Misafir modu kapalı.', { status: 409 });
        res.setHeader('Cache-Control', 'no-store');
        res.type('image/svg+xml').send(QrCode.toSvg(this.guests.url(this.panel.localIp(), this.panel.port)));
    }
}

module.exports = { GuestRoutes };
