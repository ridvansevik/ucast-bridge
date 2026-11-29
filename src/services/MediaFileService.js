/**
 * MediaFileService — bilgisayardaki dosyalar: sürücüler, klasör içeriği, klasördeki önceki / sonraki
 * video, video bilgisi (süre, sesler, altyazılar, nasıl gideceği) ve zaman çubuğu önizleme karesi.
 * HTTP bilmez; beklenen hatalar AppError olarak çıkar.
 *
 * Bağımlılıklar dışarıdan verilir (testte sahteleri takılır):
 *   browser:   { getDrives(), listDirectory(dir) }                        (src/FileBrowser.js)
 *   mediaInfo: { probe, nearbySubtitles, planLocal, keyframes, thumbnail } (src/MediaInfo.js)
 *   config:    { localMode() } → 'direct' | 'auto' | 'transcode'
 *   exists:    dosya var mı (varsayılan fs.existsSync)
 */
const fs = require('fs');
const path = require('path');
const { AppError } = require('../core/AppError');

class MediaFileService {
    constructor({ browser, mediaInfo, config, exists = fs.existsSync, caps = () => ({}) } = {}) {
        this.caps = caps;   // cihaz testi: TV'nin açtığı ek biçimler (src/DeviceProfile.js)
        if (!browser || !mediaInfo) throw new TypeError('MediaFileService: browser ve mediaInfo gerekli');
        this.browser = browser;
        this.mediaInfo = mediaInfo;
        this.config = config || { localMode: () => 'auto' };
        this.exists = exists;
    }

    drives() { return this.browser.getDrives(); }

    async list(dir) {
        if (!dir) throw new AppError('MISSING_INPUT', 'Klasör belirtilmedi.');
        return this.browser.listDirectory(String(dir));
    }

    /**
     * Klasördeki önceki / sonraki video (dizi bölümleri: "Bölüm 2" → "Bölüm 3", doğal sıralama).
     * Klasör okunamazsa ikisi de null (arayüz düğmeyi göstermez).
     */
    async neighbors(file) {
        file = String(file || '');
        try {
            const list = (await this.browser.listDirectory(path.dirname(file))).filter(f => f.type === 'video');
            const i = list.findIndex(f => f.path === file || f.name === path.basename(file));
            return { prev: i > 0 ? list[i - 1] : null, next: i !== -1 && i < list.length - 1 ? list[i + 1] : null };
        } catch (e) {
            return { prev: null, next: null };
        }
    }

    requireFile(file, withDetail) {
        file = String(file || '');
        if (!file || !this.exists(file)) throw new AppError('FILE_NOT_FOUND', 'Dosya bulunamadı.', { status: 404, detail: withDetail ? file : undefined });
        return file;
    }

    /** Süre, ses dilleri, gömülü altyazılar, yanındaki altyazı dosyaları ve altyazısız oynatma planı */
    async info(file) {
        file = this.requireFile(file, true);
        const mi = this.mediaInfo;
        const [info, nearby] = await Promise.all([
            mi.probe(file).catch(e => ({ error: e.message, duration: 0, video: null, audio: [], subtitles: [] })),
            mi.nearbySubtitles(file)
        ]);
        const mode = this.config.localMode();
        const plan = info.error ? null : mi.planLocal(info, {
            ext: path.extname(file), burnSubtitle: false,
            forceFfmpeg: mode !== 'direct', forceTranscode: mode === 'transcode', caps: this.caps()
        });
        // Gönder'e basılmadan anahtar kareler arka planda okunsun: kopyalanarak gidecek filmde
        // TV'ye anında, sarılabilir tam liste verilebilsin (sonuç önbelleğe alınır)
        if (plan && plan.mode !== 'transcode') Promise.resolve().then(() => mi.keyframes(file)).catch(() => {});
        return { ...info, nearby, plan };
    }

    /** Videonun istenen saniyesindeki kare (JPEG Buffer) */
    async thumbnail(file, t) {
        file = this.requireFile(file, false);
        try {
            return await this.mediaInfo.thumbnail(file, t);
        } catch (e) {
            throw new AppError('THUMB_FAILED', 'Bu dakikanın karesi alınamadı.', { status: 422, detail: e.message });
        }
    }
}

module.exports = { MediaFileService };
