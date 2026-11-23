/**
 * Scheduler — Zamanlı yayın ("her gün 21:45'te TRT Spor'u aç").
 *
 * Programlar schedules.json dosyasında saklanır (sunucu yeniden başlasa da kalır).
 * Sunucu her 20 sn'de saati kontrol eder; zamanı gelen programı bir kez çalıştırır.
 * Bilgisayar tam o dakikada uykudaysa / sunucu yeniden başlıyorsa program kaçmaz:
 * LATE_GRACE_MS içinde uyanırsa gecikmeyle de olsa çalıştırılır.
 * Çalıştırma işi dışarıdan verilen `runner` fonksiyonuna bırakılır (sunucu /api/cast'i kullanır).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Logger = require('./Logger');

const FILE = path.join(__dirname, '..', 'schedules.json');
const DAY_NAMES = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];
const LATE_GRACE_MS = 5 * 60 * 1000; // saati en fazla bu kadar geçmiş program yine de çalıştırılır

class Scheduler {
    /**
     * @param {(schedule: object) => Promise<void>} runner - Programı çalıştıran fonksiyon
     */
    constructor(runner, { file = FILE } = {}) {
        this.runner = runner;
        this.file = file;
        this.items = [];
        this.timer = null;
        this.load();
    }

    load() {
        try {
            if (fs.existsSync(this.file)) {
                const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                this.items = Array.isArray(data) ? data.filter(s => s && s.id && s.time && s.url) : [];
            }
        } catch (e) {
            Logger.warn('SCHEDULE', `schedules.json okunamadı, boş liste ile devam ediliyor: ${e.message}`);
            this.items = [];
        }
    }

    save() {
        try {
            // Önce geçici dosyaya yaz, sonra taşı: yazma yarıda kesilirse eski dosya bozulmasın
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (e) {
            Logger.error('SCHEDULE', `Programlar kaydedilemedi: ${e.message}`);
        }
    }

    /** Gelen veriyi doğrular ve normalize eder; hatalıysa Error fırlatır */
    static validate(input) {
        const time = String(input.time || '').trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Saat SS:DD biçiminde olmalı (ör. 21:45).');
        const url = String(input.url || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('Yayın linki http:// veya https:// ile başlamalı.');
        const days = Array.isArray(input.days) ? [...new Set(input.days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
        const action = input.action === 'record' ? 'record' : 'play';
        const durationMin = Math.round(Number(input.durationMin) || 120);
        if (action === 'record' && (durationMin < 1 || durationMin > 600)) throw new Error('Kayıt süresi 1 ile 600 dakika arasında olmalı.');
        return {
            time,
            url,
            title: String(input.title || 'Zamanlı yayın').trim().slice(0, 80),
            days,                                  // boş = her gün
            once: !!input.once,                    // bir kez çalışıp kapanır
            action,                                // play = TV'de aç, record = TV'de açmadan kaydet
            durationMin: action === 'record' ? durationMin : undefined,
            powerOn: action === 'play' && !!input.powerOn, // önce TV'ye güç tuşu gönder
            useFfmpeg: input.useFfmpeg !== false,
            enabled: input.enabled !== false
        };
    }

    list() {
        return this.items.map(s => ({ ...s, summary: Scheduler.describe(s), next: this.nextRun(s) }));
    }

    upsert(input) {
        const clean = Scheduler.validate(input);
        const existing = input.id && this.items.find(s => s.id === input.id);
        // updatedAt: saati geçmişe alınan/yeni eklenen program "kaçırılmış" sayılıp hemen çalışmasın
        if (existing) Object.assign(existing, clean, { updatedAt: Date.now() });
        else {
            if (this.items.length >= 50) throw new Error('En fazla 50 program kaydedilebilir.');
            this.items.push({ id: crypto.randomBytes(6).toString('hex'), ...clean, createdAt: Date.now(), lastRun: 0 });
        }
        this.save();
        const item = existing || this.items[this.items.length - 1];
        Logger.info('SCHEDULE', `⏰ Program kaydedildi: ${Scheduler.describe(item)}`);
        return item;
    }

    remove(id) {
        const before = this.items.length;
        this.items = this.items.filter(s => s.id !== id);
        if (this.items.length === before) return false;
        this.save();
        return true;
    }

    static describe(s) {
        const days = !s.days || !s.days.length || s.days.length === 7 ? 'her gün'
            : s.days.join(',') === '1,2,3,4,5' ? 'hafta içi'
            : s.days.join(',') === '0,6' ? 'hafta sonu'
            : s.days.map(d => DAY_NAMES[d]).join(', ');
        const what = s.action === 'record' ? ` · ⏺ ${s.durationMin} dk kayıt` : (s.powerOn ? ' · TV açılır' : '');
        return `${s.once ? 'bir kez' : days} ${s.time} · ${s.title}${what}`;
    }

    /** Bir sonraki çalışma zamanı (ms), yoksa 0 */
    nextRun(s, from = new Date()) {
        if (!s.enabled) return 0;
        const [h, m] = s.time.split(':').map(Number);
        for (let add = 0; add <= 7; add++) {
            const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + add, h, m, 0, 0);
            if (d <= from) continue;
            if (s.days && s.days.length && !s.days.includes(d.getDay())) continue;
            return d.getTime();
        }
        return 0;
    }

    /** Zamanı gelen programları çalıştırır (dışarıdan test edilebilsin diye saat parametre) */
    async tick(now = new Date()) {
        const nowMs = now.getTime();
        for (const s of this.items) {
            if (!s.enabled) continue;
            const [h, m] = String(s.time).split(':').map(Number);
            // Programın bugünkü saati. Gece yarısından hemen sonra dünün geç kalmış programına da bak.
            let due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
            if (due.getTime() > nowMs) due = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, h, m, 0, 0);
            const dueMs = due.getTime();
            const late = nowMs - dueMs;
            if (!(late >= 0 && late < LATE_GRACE_MS)) continue;
            if (s.days && s.days.length && !s.days.includes(due.getDay())) continue;
            if (s.lastRun >= dueMs) continue; // bu saat için zaten çalıştı
            // Tam dakikasında değil de gecikmeyle yakalandıysa: program o saatten SONRA
            // eklenmiş/değiştirilmişse kaçırılmış sayma (kaydeder kaydetmez çalışmasın)
            if (late >= 60000 && (s.updatedAt || s.createdAt || 0) > dueMs) continue;
            if (late >= 60000) Logger.warn('SCHEDULE', `Program saati ${Math.round(late / 60000)} dk önce geçti (bilgisayar uykuda ya da sunucu kapalıydı); şimdi çalıştırılıyor: ${s.title}`);
            // Kontrol edilen anı kaydet (Date.now() değil): aynı saat için tekrar çalışmasın
            s.lastRun = nowMs;
            if (s.once) s.enabled = false;
            this.save();
            await this.run(s);
        }
    }

    async run(s) {
        Logger.info('SCHEDULE', `⏰ Zamanlı yayın başlıyor: ${Scheduler.describe(s)}`);
        try {
            await this.runner(s);
            Logger.success('SCHEDULE', `Zamanlı yayın açıldı: ${s.title}`);
        } catch (e) {
            Logger.error('SCHEDULE', `Zamanlı yayın açılamadı (${s.title}): ${e.message}`);
        }
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.tick().catch(() => { }), 20000);
        this.timer.unref();
        if (this.items.some(s => s.enabled)) Logger.info('SCHEDULE', `⏰ ${this.items.filter(s => s.enabled).length} zamanlı yayın etkin.`);
    }
}

module.exports = Scheduler;
