/**
 * DeviceProfileService — "Cihaz testi": TV'de kısa test videoları açar, sonucu kaydeder.
 *
 *   status()          kayıtlı profil, ondan çıkan izinler ve test listesi
 *   play(id, tvIp)    testin videosunu (ilk seferde FFmpeg ile üretilir, sonra hazır) TV'de açar
 *   save(results)     kullanıcının cevaplarını kaydeder (config 'tvProfile')
 *   reset()           profili siler: varsayılan (güvenli) kurallara dönülür
 *
 * Test videoları HLS olarak /hls/profile/<id>/… adresinden sunulur (TV gerçek filmleri de bu yoldan
 * açar). Kurallar ve FFmpeg argümanları: src/DeviceProfile.js.
 */
const fs = require('fs');
const path = require('path');
const { AppError } = require('../core/AppError');
const DeviceProfile = require('../DeviceProfile');

const BROADCAST = '255.255.255.255';

class DeviceProfileService {
    /**
     * @param {{
     *   tv: { resolveIp(ip?: string): string, localIpFor(ip: string): string, play(ip: string, url: string, title: string): Promise<any>, device(ip: string): object|null },
     *   playback: { current: object|null, stop(reason?: string): any },
     *   config: { get(k: string): any, update(o: object): any },
     *   runFfmpeg: (args: string[]) => Promise<void>,
     *   workDir: string, port: number|string,
     *   now?: () => number, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { now: () => Date.now(), logger: console, ...deps });
        this.jobs = new Map();   // aynı test iki kez aynı anda üretilmesin
    }

    profile() {
        try { return DeviceProfile.normalize(this.config.get('tvProfile')); } catch (e) { return null; }
    }

    /** Gönderim kararlarında kullanılan izinler (test yapılmadıysa hepsi false) */
    caps() { return DeviceProfile.caps(this.profile()); }

    status() {
        return {
            profile: this.profile(),
            caps: this.caps(),
            tests: DeviceProfile.TESTS.map(({ id, label, detail, control }) => ({ id, label, detail, control: !!control }))
        };
    }

    test(id) {
        const t = DeviceProfile.TESTS.find(x => x.id === id);
        if (!t) throw new AppError('BAD_INPUT', 'Böyle bir test yok.', { status: 400 });
        return t;
    }

    dir(id) { return path.join(this.workDir, id); }

    /** Test videosunu hazırlar (varsa olanı kullanır) */
    async prepare(id) {
        const t = this.test(id);
        const dir = this.dir(id);
        if (fs.existsSync(path.join(dir, 'index.m3u8'))) return dir;
        if (this.jobs.has(id)) return this.jobs.get(id);
        const index = DeviceProfile.TESTS.indexOf(t) + 1;
        const job = (async () => {
            fs.rmSync(dir, { recursive: true, force: true });
            fs.mkdirSync(dir, { recursive: true });
            try {
                await this.runFfmpeg(DeviceProfile.ffmpegArgs(t, dir.replace(/\\/g, '/'), { index }));
            } catch (e) {
                fs.rmSync(dir, { recursive: true, force: true });
                throw new AppError('PROFILE_PREPARE_FAILED', `Test videosu hazırlanamadı (${t.label}).`, {
                    status: 500, hint: 'FFmpeg kurulu ve güncel olmalı. Günlük\'te ayrıntı var.', detail: String(e && e.message || e).slice(0, 300)
                });
            }
            return dir;
        })();
        this.jobs.set(id, job);
        try { return await job; } finally { this.jobs.delete(id); }
    }

    /** Testi TV'de açar */
    async play(id, tvIp) {
        const t = this.test(id);
        const ip = this.tv.resolveIp(tvIp);
        if (!ip || ip === BROADCAST) {
            throw new AppError('NO_TV', 'Önce TV\'yi bulun.', { status: 409, hint: 'Ayarlar\'da TV adresini girin ya da "TV\'yi bul" ile arayın.' });
        }
        await this.prepare(id);
        const url = `http://${this.tv.localIpFor(ip)}:${this.port}/hls/profile/${t.id}/index.m3u8`;
        // TV'de oynayan film test videosuyla değişir: kaldığı yer kaydedilsin, kumanda onu oynuyor sanmasın
        if (this.playback.current) this.playback.stop('replaced');
        await this.tv.play(ip, url, `SunGate cihaz testi: ${t.label}`);
        this.logger.info('PROFILE', `🧪 Cihaz testi TV'de açıldı: ${t.label}`);
        return { id: t.id, label: t.label, tvIp: ip };
    }

    /** Cevapları kaydeder. @param {Object<string, boolean>} results */
    save(results, tvIp) {
        const ip = this.tv.resolveIp(tvIp);
        const dev = ip ? this.tv.device(ip) : null;
        const profile = DeviceProfile.normalize({ device: (dev && dev.name) || '', testedAt: this.now(), results });
        if (!profile) throw new AppError('BAD_INPUT', 'Hiçbir testin sonucu yok.', { status: 400 });
        this.config.update({ tvProfile: profile });
        const caps = DeviceProfile.caps(profile);
        const yes = DeviceProfile.TESTS.filter(t => !t.control && profile.results[t.id] === true).map(t => t.label);
        this.logger.success('PROFILE', `✅ Cihaz profili kaydedildi${yes.length ? `; TV'nin açtıkları: ${yes.join(', ')}` : '; yeni biçim açılmadı'}`);
        return { profile, caps };
    }

    reset() {
        this.config.update({ tvProfile: null });
        this.logger.info('PROFILE', 'Cihaz profili silindi; varsayılan kurallar kullanılıyor.');
        return this.status();
    }

    /** Sunulacak test dosyası (yoksa null). Yol dışına çıkılamaz. */
    file(id, name) {
        if (!DeviceProfile.TEST_IDS.includes(id) || !/^(index\.m3u8|seg\d{3}\.ts)$/.test(String(name))) return null;
        const f = path.join(this.dir(id), name);
        return fs.existsSync(f) ? f : null;
    }
}

module.exports = { DeviceProfileService };
