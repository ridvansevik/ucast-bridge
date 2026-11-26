/**
 * RecordService — canlı yayın kaydı: TV'de açık canlı yayını kaydetme, durdurma, kayıt dosyaları,
 * .ts → .mp4 çevirme, kesit alma, silme. HTTP bilmez; beklenen hatalar AppError olarak çıkar.
 *
 * Bağımlılıklar dışarıdan verilir:
 *   recorder:     src/Recorder.js (start, stop, status, list, resolveFile, remux, clip, remove)
 *   playback:     { recordSource } → şu an kaydedilebilecek canlı yayın ({ url, title, referer }) ya da null
 *   maxHeight():  kayıt çözünürlüğü (ayarlardaki varsayılan kaliteden; 720p ≈ saatte 2 GB)
 */
const { AppError } = require('../core/AppError');

/** Recorder'ın kendi hata kodları → HTTP durumu */
const START_ERRORS = { RECORD_BUSY: 409, RECORD_UNSUPPORTED: 409, DISK_FULL: 409 };
const FILE_ERRORS = { BAD_REQUEST: 400, NOT_FOUND: 404, RECORD_BUSY: 409 };

/** Bilinen kodlu hata AppError'a çevrilir, diğerleri olduğu gibi (beklenmeyen hata) */
function mapError(e, table) {
    const status = e && table[e.code];
    if (status) return new AppError(e.code, e.message, { status });
    return e;
}

class RecordService {
    constructor({ recorder, playback, maxHeight = () => 720 } = {}) {
        if (!recorder || !playback) throw new TypeError('RecordService: recorder ve playback gerekli');
        this.recorder = recorder;
        this.playback = playback;
        this.maxHeight = maxHeight;
    }

    /** Durum, kayıt listesi ve şu an kayıt başlatılabilir mi */
    overview() {
        return { status: this.recorder.status(), recordings: this.recorder.list(), recordable: !!this.playback.recordSource };
    }

    /** Herhangi bir canlı yayını kaydet (zamanlı kayıt da bunu kullanır; hatalar olduğu gibi) */
    record({ url, title, referer, maxMinutes }) {
        return this.recorder.start({ url, title, referer, maxMinutes, maxHeight: this.maxHeight() });
    }

    /** TV'de şu an açık canlı yayını kaydet */
    async startLive({ maxMinutes } = {}) {
        const src = this.playback.recordSource;
        if (!src) {
            throw new AppError('RECORD_UNSUPPORTED', 'Şu an kaydedilebilecek bir canlı yayın açık değil.', {
                hint: 'Kayıt sadece canlı yayınlarda (TV kanalları, IPTV) çalışır. Önce bir canlı kanalı TV\'de açın.'
            });
        }
        try {
            return await this.record({ url: src.url, title: src.title, referer: src.referer, maxMinutes });
        } catch (e) {
            throw mapError(e, START_ERRORS);
        }
    }

    stop() {
        if (!this.recorder.stop()) throw new AppError('NOT_RECORDING', 'Süren bir kayıt yok.');
    }

    /** İndirilecek kaydın tam yolu (klasör dışına çıkılamaz) */
    file(name) {
        const p = this.recorder.resolveFile(name);
        if (!p) throw new AppError('NOT_FOUND', 'Kayıt bulunamadı.', { status: 404 });
        return p;
    }

    /** .ts kaydını her cihazda açılan .mp4'e çevir (yeniden kodlamadan) */
    async remux(name) {
        try {
            const fileName = await this.recorder.remux(name);
            return { fileName, recordings: this.recorder.list() };
        } catch (e) {
            throw mapError(e, FILE_ERRORS);
        }
    }

    /** Kayıttan kesit: { start, end (sn), format: 'copy' | 'vertical' | 'blur' } */
    async clip(name, { start, end, format } = {}) {
        try {
            const fileName = await this.recorder.clip(name, { start, end, format: format || 'copy' });
            return { fileName, recordings: this.recorder.list() };
        } catch (e) {
            throw mapError(e, FILE_ERRORS);
        }
    }

    remove(name) {
        if (!this.recorder.remove(name)) throw new AppError('NOT_FOUND', 'Kayıt bulunamadı veya şu an yazılıyor.', { status: 404 });
        return { recordings: this.recorder.list() };
    }
}

module.exports = { RecordService };
