/**
 * FavoritesStore — Favori kanallar sunucuda saklanır (favorites.json).
 *
 * Böylece bilgisayarda yıldızlanan kanal telefonda da görünür. Her kayıtta
 * sürüm numarası artar; arayüz bunu görüp diğer cihazdaki değişikliği çeker.
 */

const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');

const FILE = path.join(__dirname, '..', 'favorites.json');
const MAX_ITEMS = 500;

class FavoritesStore {
    constructor({ file = FILE } = {}) {
        this.file = file;
        this.items = [];
        this.version = 0;
        this.load();
    }

    load() {
        try {
            if (!fs.existsSync(this.file)) return;
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            this.items = FavoritesStore.validate(Array.isArray(data) ? data : data.items);
            this.version = Number(data.version) || 0;
        } catch (e) {
            Logger.warn('FAVORITES', `favorites.json okunamadı, boş liste ile devam ediliyor: ${e.message}`);
            this.items = [];
        }
    }

    /** Gelen listeyi temizler: geçersiz/tekrar eden kanalları atar, alanları kısaltır */
    static validate(list) {
        if (!Array.isArray(list)) throw new Error('Favoriler bir liste olmalı.');
        const seen = new Set();
        const out = [];
        for (const f of list) {
            if (!f || typeof f !== 'object') continue;
            const url = String(f.url || '').trim();
            if (!/^https?:\/\//i.test(url) || url.length > 2000 || seen.has(url)) continue;
            seen.add(url);
            const logo = String(f.logo || '').trim();
            out.push({
                name: String(f.name || 'Kanal').trim().slice(0, 120) || 'Kanal',
                url,
                group: String(f.group || '').trim().slice(0, 80),
                logo: /^https?:\/\//i.test(logo) && logo.length <= 1000 ? logo : ''
            });
            if (out.length >= MAX_ITEMS) break;
        }
        return out;
    }

    get() { return { items: this.items.slice(), version: this.version }; }

    set(list) {
        this.items = FavoritesStore.validate(list);
        this.version++;
        try {
            // Geçici dosyaya yazıp taşı: yazma yarıda kesilirse eski dosya bozulmasın
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ version: this.version, items: this.items }, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (e) {
            Logger.error('FAVORITES', `Favoriler kaydedilemedi: ${e.message}`);
            throw e;
        }
        return this.get();
    }
}

module.exports = FavoritesStore;
