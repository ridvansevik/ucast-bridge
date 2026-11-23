/**
 * ResumeStore — "Kaldığın yerden devam": izlenen filmlerin son konumu (resume.json).
 *
 * Kurallar (yayın platformlarındaki alışkanlığa göre):
 *  - İlk 60 saniye kaydedilmez (yanlışlıkla açılıp kapanan video "yarım kaldı" sayılmasın).
 *  - Sonuna 3 dakikadan az kalmışsa (veya %95'i izlendiyse) film "bitti" sayılır, kayıt silinir.
 *  - En fazla MAX_ITEMS kayıt; en eski güncellenen önce düşer.
 * Anahtar: dosya yolu ya da video adresi (gönderilenle birebir aynı metin).
 */

const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');

const FILE = path.join(__dirname, '..', 'resume.json');
const MAX_ITEMS = 300;
const MIN_POS = 60;
const END_MARGIN = 180;

class ResumeStore {
    constructor({ file = FILE } = {}) {
        this.file = file;
        this.items = new Map();
        this._saveTimer = null;
        this.load();
    }

    load() {
        try {
            if (!fs.existsSync(this.file)) return;
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            for (const it of Array.isArray(data) ? data : []) {
                if (it && typeof it.key === 'string' && Number(it.pos) > 0) {
                    this.items.set(it.key, { key: it.key, pos: Math.floor(it.pos), duration: Math.floor(Number(it.duration) || 0), title: String(it.title || '').slice(0, 200), updatedAt: Number(it.updatedAt) || 0 });
                }
            }
        } catch (e) {
            Logger.warn('RESUME', `resume.json okunamadı, boş liste ile devam ediliyor: ${e.message}`);
        }
    }

    /** Diske yazma toplanır: oynatma sırasında sık güncellense de en fazla 2 sn'de bir yazılır */
    _scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => { this._saveTimer = null; this.saveNow(); }, 2000);
        if (this._saveTimer.unref) this._saveTimer.unref();
    }

    saveNow() {
        if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
        try {
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify([...this.items.values()], null, 1), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (e) {
            Logger.warn('RESUME', `Kaldığın yer kaydedilemedi: ${e.message}`);
        }
    }

    /** Bu konumda film bitmiş sayılır mı? */
    static isFinished(pos, duration) {
        return duration > 0 && (pos >= duration - END_MARGIN || pos >= duration * 0.95);
    }

    /**
     * Konumu günceller. İlk dakikada kayıt açılmaz, bitince silinir.
     * @returns {'saved'|'finished'|'ignored'}
     */
    update(key, pos, { duration = 0, title = '' } = {}, now = Date.now()) {
        if (!key || typeof key !== 'string') return 'ignored';
        pos = Math.floor(Number(pos) || 0);
        duration = Math.floor(Number(duration) || 0);
        if (ResumeStore.isFinished(pos, duration)) {
            if (this.items.delete(key)) this._scheduleSave();
            return 'finished';
        }
        if (pos < MIN_POS) return 'ignored';
        this.items.delete(key); // sona ekle (en yeni)
        this.items.set(key, { key, pos, duration, title: String(title).slice(0, 200), updatedAt: now });
        while (this.items.size > MAX_ITEMS) this.items.delete(this.items.keys().next().value);
        this._scheduleSave();
        return 'saved';
    }

    get(key) { return this.items.get(key) || null; }

    remove(key) {
        if (this.items.delete(key)) this._scheduleSave();
    }

    /** En son izlenenler önce */
    list(limit = 20) {
        return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    }
}

module.exports = ResumeStore;
module.exports.MIN_POS = MIN_POS;
