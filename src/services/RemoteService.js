/**
 * RemoteService — kumanda tuşu: TV'ye gönderilir, oynatma durumu ve bilgisayardaki yan etkiler güncellenir.
 *
 * Kullananlar: POST /api/remote (src/routes/TvRoutes.js), YouTube "Yansıt" (duraklat / devam / durdur / ses).
 *
 * Yan etkiler (hooks) dışarıdan verilir: durdurunca FFmpeg'i ve film oturumunu kapatmak, slayt
 * gösterisini bitirmek… Böylece hizmet TranscodeEngine / SlideShow bilmez, testte sahtesi takılır.
 */
const { AppError } = require('../core/AppError');

const BROADCAST = '255.255.255.255';

class RemoteService {
    /**
     * @param {{
     *   tv: import('./TvService').TvService,
     *   playback: { current: object|null, applyKey(cmd: string): void, view(): object },
     *   hooks?: { beforeKey?(cmd: string): void, afterKey?(cmd: string): void },
     *   logger?: object
     * }} deps
     */
    constructor({ tv, playback, hooks = {}, logger = console }) {
        Object.assign(this, { tv, playback, hooks: hooks || {}, logger });
    }

    /**
     * @param {string} command  TvService.commands() içinden (play, pause, stop, volume_up…)
     * @param {{ tvIp?: string }} [opts]  verilmezse oynatılan yayının TV'si → son kullanılan / ayarlardaki → ağın tamamı
     * @returns {Promise<{ success: true, command: string, device: string, playback: object }>}
     * @throws {AppError} MISSING_INPUT, BAD_COMMAND
     */
    async press(command, { tvIp } = {}) {
        if (!command) throw new AppError('MISSING_INPUT', 'Kumanda komutu belirtilmedi.');
        this.tv.assertCommand(command);
        // Durdurunca bilgisayardaki dönüştürme de dursun (kaynak tasarrufu)
        if (this.hooks.beforeKey) this.hooks.beforeKey(command);
        const pb = this.playback.current;
        const ip = this.tv.resolveIp(tvIp || (pb && pb.tvIp), { fallback: BROADCAST });
        try {
            await this.tv.sendKey(ip, command);
        } catch (e) {
            this.logger.error('REMOTE', `❌ Kumanda hatası: ${e.message}`);
            throw e;
        }
        this.playback.applyKey(command);
        if (this.hooks.afterKey) this.hooks.afterKey(command);
        if (this.logger.success) this.logger.success('REMOTE', `✅ Kumanda komutu başarıyla gönderildi: ${command}`);
        return { success: true, command, device: ip, playback: this.playback.view() };
    }
}

module.exports = { RemoteService };
