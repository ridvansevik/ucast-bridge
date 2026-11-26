/**
 * SleepService — uyku zamanlayıcısı (sunucuda çalışır; tarayıcı kapansa da işler).
 *
 * İki kip:
 *   • dakika:     "30 dk sonra durdur" (isteğe bağlı TV'yi de kapat)
 *   • bölüm sonu: "Bu bölüm bitince" — süre değil, oynatılan videonun sonu (kapanış jeneriği
 *                 biliniyorsa jenerik başı). Duraklatınca süre de durur; başka video açılırsa iptal olur.
 *
 * Oynatma ve TV'ye doğrudan dokunmaz; ne yapacağını dışarıdan alır (test edilebilir, ileride
 * başka bir oynatıcıyla da kullanılabilir):
 *   playback()            şu anki oynatma { resumeKey, duration, credits, seekable, title } | null
 *   position(pb)          oynatmanın şu anki saniyesi
 *   tvIp()                komutun gideceği TV
 *   stopPlayback()        bilgisayardaki işleri durdurur (FFmpeg, HLS, torrent; kaldığı yeri kaydeder)
 *   sendKey(ip, key)      TV'ye kumanda tuşu ('stop', 'power')
 */
const { AppError } = require('../core/AppError');

const MAX_MINUTES = 600;
const END_CHECK_MS = 2000;
const POWER_DELAY_MS = 1500;

const clock = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

class SleepService {
    constructor({ playback, position, tvIp, stopPlayback, sendKey, logger = console, now = Date.now, timers = globalThis, powerDelayMs = POWER_DELAY_MS }) {
        Object.assign(this, { playback, position, tvIp, stopPlayback, sendKey, logger, now, timers, powerDelayMs });
        this.timer = null;      // setTimeout (dakika) ya da setInterval (bölüm sonu)
        this.endsAt = 0;
        this.minutes = 0;
        this.powerOff = false;
        this.untilEnd = null;   // { key } — hangi videonun sonu bekleniyor
    }

    get active() { return !!this.timer; }

    /** "Bu bölüm bitince" için durma noktası ve kalan süre; video değiştiyse null */
    endInfo() {
        const pb = this.playback(), u = this.untilEnd;
        if (!u || !pb || pb.resumeKey !== u.key || !pb.duration) return null;
        const at = pb.credits && pb.credits > pb.duration * 0.6 ? pb.credits : pb.duration;
        return { at, credits: at !== pb.duration, remainingSec: Math.max(0, at - this.position(pb)), title: pb.title };
    }

    /** Panelde gösterilen durum */
    state() {
        const active = this.active;
        const end = active && this.untilEnd ? this.endInfo() : null;
        return {
            active,
            minutes: active ? this.minutes : 0,
            untilEnd: !!(active && this.untilEnd),
            atCredits: !!(end && end.credits),
            endsAt: active ? (end ? this.now() + end.remainingSec * 1000 : this.endsAt) : 0,
            remainingSec: active ? Math.round(end ? end.remainingSec : Math.max(0, (this.endsAt - this.now()) / 1000)) : 0,
            powerOff: active && this.powerOff
        };
    }

    /**
     * Zamanlayıcıyı kurar ya da (minutes = 0) iptal eder.
     * @param {{ minutes?: number, untilEnd?: boolean, powerOff?: boolean }} opts
     * @throws {AppError} BAD_INPUT, SLEEP_NO_END
     */
    set({ minutes, untilEnd = false, powerOff = false } = {}) {
        const min = untilEnd ? 0 : Number(minutes);
        if (!Number.isFinite(min) || min < 0 || min > MAX_MINUTES) throw new AppError('BAD_INPUT', `Süre 0 ile ${MAX_MINUTES} dakika arasında olmalı.`);
        if (untilEnd) {
            const pb = this.playback();
            if (!pb || !pb.seekable || !pb.duration || !pb.resumeKey) {
                throw new AppError('SLEEP_NO_END', 'Şu an sonu belli bir video oynatılmıyor.', { status: 409, hint: '"Bu bölüm bitince" film, dizi bölümü veya YouTube videosu oynarken çalışır; canlı yayında dakika seçin.' });
            }
            this._clear();
            this.untilEnd = { key: pb.resumeKey };
            this.minutes = 0;
            this.powerOff = !!powerOff;
            this.timer = this.timers.setInterval(() => this.checkEnd(), END_CHECK_MS);
            const end = this.endInfo();
            this.logger.info('SLEEP', `🌙 "${pb.title}" ${end.credits ? 'kapanış jeneriği başlayınca' : 'bitince'} (≈ ${clock(end.remainingSec)} sonra) ${this.powerOff ? 'yayın durdurulup TV kapatılacak' : 'yayın durdurulacak'}.`);
            return this.state();
        }
        this._clear();
        if (min === 0) {
            this.logger.info('SLEEP', 'Uyku zamanlayıcısı iptal edildi.');
            return this.state();
        }
        this.minutes = min;
        this.powerOff = !!powerOff;
        this.endsAt = this.now() + min * 60000;
        this.timer = this.timers.setTimeout(() => this.fire(), min * 60000);
        this.logger.info('SLEEP', `🌙 Uyku zamanlayıcısı kuruldu: ${min} dk sonra ${this.powerOff ? 'yayın durdurulup TV kapatılacak' : 'yayın durdurulacak'}.`);
        return this.state();
    }

    /** "Bu bölüm bitince": oynatma izlenir; video değişirse iptal, sona gelince durdurur */
    checkEnd() {
        const end = this.endInfo();
        if (!end) {
            this._clear();
            this.logger.info('SLEEP', 'Bölüm sonunda kapatma iptal edildi (oynatılan video değişti).');
            return;
        }
        if (end.remainingSec <= 0) {
            this._clear();
            this.fire();
        }
    }

    /** Süre doldu: yayını durdur, istenmişse TV'yi kapat */
    async fire() {
        this.timer = null;
        this.untilEnd = null;
        const ip = this.tvIp(); // oynatma durumu silinmeden önce
        this.logger.info('SLEEP', `⏰ Uyku zamanlayıcısı doldu: yayın durduruluyor${this.powerOff ? ' ve TV kapatılıyor' : ''}.`);
        try { await this.stopPlayback(); } catch (e) { this.logger.warn('SLEEP', `Yayın durdurulurken: ${e.message}`); }
        try {
            await this.sendKey(ip, 'stop');
            if (this.powerOff) {
                await new Promise(r => this.timers.setTimeout(r, this.powerDelayMs));
                await this.sendKey(ip, 'power');
            }
            this.logger.success ? this.logger.success('SLEEP', 'Uyku zamanlayıcısı tamamlandı. İyi geceler! 🌙') : this.logger.info('SLEEP', 'Uyku zamanlayıcısı tamamlandı.');
        } catch (e) {
            this.logger.error('SLEEP', `Uyku zamanlayıcısı TV'ye komut gönderemedi: ${e.message}`);
        }
    }

    _clear() {
        if (this.timer) { this.timers.clearTimeout(this.timer); this.timers.clearInterval(this.timer); }
        this.timer = null;
        this.untilEnd = null;
    }

    /** Sunucu kapanırken */
    dispose() { this._clear(); }
}

module.exports = { SleepService };
