/**
 * SubSyncService — otomatik altyazı hizalama: oynayan filmin sesini altyazı satırlarıyla eşleştirir,
 * kaymayı (ve kare hızı farkını) bulur, film bulunduğu dakikadan düzeltilmiş altyazıyla sürer.
 *
 * Eşleştirme src/SubSync.js'tedir (`analyzer`); bu hizmet oynatma durumunu okur, sonucu yorumlar ve
 * gerekirse filmi yeniden gönderir. Aynı anda tek hizalama yapılır.
 */
const fs = require('fs');
const { AppError } = require('../core/AppError');

class SubSyncService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   cast: { cast(body: object): Promise<object> },
     *   analyzer: { analyze(src: object, subtitle: string, o: object): Promise<{ offset: number, rate: number, confidence: number, coverage: number }>, MIN_CONFIDENCE: number },
     *   exists?: (file: string) => boolean, now?: () => number, logger?: object
     * }} deps
     */
    constructor({ playback, cast, analyzer, exists = fs.existsSync, now = () => Date.now(), logger = console }) {
        Object.assign(this, { playback, cast, analyzer, exists, now, logger });
        this.busy = false;
    }

    /**
     * @returns {Promise<object>} { success, changed, offset, rate, confidence, positionSec?, playback }
     * @throws {AppError} SUBSYNC_UNSUPPORTED (409), SUBSYNC_BUSY (429), SUBSYNC_UNSURE / SUBSYNC_* (422), gönderme hataları
     */
    async run() {
        const { playback, analyzer, logger: Logger } = this;
        const pb = playback.current, last = playback.lastCast, ss = playback.subSync;
        if (!pb || !last || !ss || ss.startedAt !== pb.startedAt || !this.exists(ss.subtitle)) {
            throw new AppError('SUBSYNC_UNSUPPORTED', 'Şu an altyazıyla oynatılan bir film yok.', {
                status: 409, hint: 'Otomatik hizalama, yazı altyazısıyla açılmış bir film/dizi oynarken çalışır (canlı yayında çalışmaz).'
            });
        }
        if (this.busy) throw new AppError('SUBSYNC_BUSY', 'Hizalama zaten sürüyor.', { status: 429 });
        this.busy = true;
        const t0 = this.now();
        try {
            Logger.info('SUBSYNC', `🎯 Altyazı filmin sesine hizalanıyor: ${pb.title}`);
            const r = await analyzer.analyze(ss, ss.subtitle, { duration: ss.duration || pb.duration || 0 });
            // Dosya önceki hız oranıyla zaten çarpılmıştı: toplam oran = yeni × önceki; kayma doğrudan geçerli
            const rate = Math.round(r.rate * (ss.rate || 1) * 1e6) / 1e6;
            const offset = Math.round(r.offset * 100) / 100;
            const secs = ((this.now() - t0) / 1000).toFixed(1);
            const rateText = Math.abs(rate - 1) > 1e-4 ? `, hız ×${rate.toFixed(4)}` : '';
            if (r.confidence < analyzer.MIN_CONFIDENCE) {
                Logger.warn('SUBSYNC', `Eşleşme güvenilir değil (güven ${r.confidence.toFixed(1)}, aday kayma ${offset} sn${rateText}; ${secs} sn).`);
                throw new AppError('SUBSYNC_UNSURE', 'Altyazı filmin sesine güvenilir biçimde eşleştirilemedi.', {
                    status: 422,
                    hint: 'Altyazı bu sürüme ait olmayabilir (farklı kesim, dublaj ya da reklam araları). Başka bir altyazı seçin veya gecikmeyi elle ayarlayın.'
                });
            }
            Logger.success('SUBSYNC', `✅ Bulundu: kayma ${offset > 0 ? '+' : ''}${offset} sn${rateText} (güven ${r.confidence.toFixed(1)}, ${Math.round(r.coverage / 60)} dk ses${r.vad === 'silero' ? ', Silero VAD' : r.vad === 'energy' ? ', enerji yöntemi' : ''}, ${secs} sn).`);
            const prevDelay = Number(last.subDelay) || 0, prevRate = Number(last.subRate) || 1;
            if (Math.abs(offset - prevDelay) < 0.2 && Math.abs(rate - prevRate) < 1e-4) {
                return { success: true, changed: false, offset, rate, confidence: r.confidence, playback: playback.view() };
            }
            // Film bulunduğu dakikadan (birkaç sn geriden) düzeltilmiş altyazıyla sürer
            const at = Math.max(0, Math.floor(playback.position(pb)) - 3);
            try {
                await this.cast.cast({ ...last, subDelay: offset, subRate: rate !== 1 ? rate : undefined, useFfmpeg: true, startTime: at });
            } catch (e) {
                if (!AppError.is(e)) throw e;
                throw new AppError(e.code || 'SUBSYNC_RECAST_FAILED', e.message || 'Film düzeltilmiş altyazıyla yeniden başlatılamadı.', { status: e.status, hint: e.hint });
            }
            return { success: true, changed: true, offset, rate, confidence: r.confidence, positionSec: at, playback: playback.view() };
        } catch (err) {
            if (AppError.is(err)) throw err;
            Logger.warn('SUBSYNC', `Hizalama yapılamadı: ${err.message}`);
            if (/^SUBSYNC_/.test(String(err.code))) throw new AppError(err.code, err.message, { status: 422, hint: 'Başka bir altyazı seçin veya gecikmeyi elle ayarlayın.' });
            throw err;
        } finally {
            this.busy = false;
        }
    }
}

module.exports = { SubSyncService };
