/**
 * WatchStats — izleme istatistikleri (stats.json).
 *
 * Sunucu oynatma sürerken her 30 sn'de bir tick() çağırır; geçen süre o günün kaydına
 * "ne izlendi" bilgisiyle eklenir. Sadece bu bilgisayarda durur, hiçbir yere gönderilmez.
 *
 *   days: { '2026-11-25': { [anahtar]: { t: başlık, k: tür, s: saniye } , ... } }
 *   hours: [24]  → günün hangi saatinde izlendiği (toplam saniye)
 *
 * Tür: 'dizi' (bilgisayardaki dizi bölümü; anahtar dizinin adı), 'film', 'canli' (TV kanalı /
 * canlı yayın), 'web' (link, YouTube…).
 */
const fs = require('fs');
const path = require('path');
const { parseName } = require('./Tmdb');

const KEEP_DAYS = 400;
const MAX_TICK_SEC = 60;            // iki tick arası bundan uzunsa (bilgisayar uyudu) en fazla bu kadar sayılır
const MAX_SESSION_SEC = 8 * 3600;   // TV kapandıysa sunucu bilemez: tek oynatmada en fazla 8 saat sayılır
const KINDS = ['dizi', 'film', 'canli', 'web'];

const isLink = (s) => /^[a-z][a-z0-9+.-]*:\/\//i.test(String(s || ''));
/** Yerel saatle YYYY-MM-DD */
function dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Oynatılan şeyden { key, title, kind } çıkarır */
function classify(pb) {
    const src = pb.resumeKey || pb.sourceUrl || pb.videoUrl || '';
    // Zaman makinesi: her program ayrı sayılmaz, kanal tek yayındır
    const title = String(pb.channelTitle || (pb.title && pb.title !== 'SunGate Video' ? pb.title : '') || '').trim();
    if (pb.recordable || (!pb.seekable && !pb.duration && isLink(src))) {
        const name = title || 'Canlı yayın';
        return { key: 'canli|' + name.toLocaleLowerCase('tr'), title: name, kind: 'canli' };
    }
    if (src && !isLink(src)) {
        const p = parseName(src);
        if (p.type === 'tv' && p.title) return { key: 'dizi|' + p.title.toLocaleLowerCase('tr'), title: p.title, kind: 'dizi' };
        const name = (p.title || title || path.basename(src).replace(/\.[^.]+$/, '')).trim();
        return { key: 'film|' + name.toLocaleLowerCase('tr'), title: name, kind: 'film' };
    }
    const name = title || (() => { try { return new URL(src).hostname.replace(/^www\./, ''); } catch (e) { return 'Web videosu'; } })();
    return { key: 'web|' + name.toLocaleLowerCase('tr'), title: name, kind: 'web' };
}

class WatchStats {
    /** @param {{ file?: string|null, now?: () => number }} opts  file: null → diske yazılmaz (test) */
    constructor({ file = require('./Paths').data('stats.json'), now = Date.now } = {}) {
        this.file = file;
        this.now = now;
        this.data = { v: 1, days: {}, hours: new Array(24).fill(0) };
        this.last = null;          // { startedAt, at, total } — süren oynatma
        this._saveTimer = null;
        this._load();
    }

    _load() {
        if (!this.file) return;
        try {
            const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (d && d.v === 1 && d.days && typeof d.days === 'object') {
                this.data.days = d.days;
                if (Array.isArray(d.hours) && d.hours.length === 24) this.data.hours = d.hours.map(n => Number(n) || 0);
            }
        } catch (e) { /* ilk açılış ya da bozuk dosya: boş başla */ }
    }

    _save() {
        if (!this.file || this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.saveNow();
        }, 5000);
        if (this._saveTimer.unref) this._saveTimer.unref();
    }

    saveNow() {
        if (!this.file) return;
        try {
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (e) { /* disk dolu vb.: bir sonraki kayıtta tekrar denenir */ }
    }

    /**
     * Oynatma sürüyorsa geçen süreyi ekler. pb: sunucudaki playbackService.current.
     * @param {object|null} pb
     * @param {number} [position] tahmini konum (sn); film bittiyse sayılmaz
     */
    tick(pb, position) {
        const now = this.now();
        if (!pb || !pb.isPlaying || pb.pausedAt) {
            const same = pb && this.last && this.last.startedAt === pb.startedAt;
            // Duraklama geriye dönük işlendiyse (TV o an kapanmıştı, sunucu sonra fark etti) o aradan sayılan süre geri alınır
            if (same && pb.pausedAt && this.last.fixed !== pb.pausedAt && this.last.at > pb.pausedAt) {
                const over = Math.min(Math.round((this.last.at - pb.pausedAt) / 1000), this.last.total);
                if (over > 0) {
                    this.last.total -= over;
                    this.add(classify(pb), -over, this.last.at);
                }
            }
            this.last = same ? { ...this.last, at: now, fixed: pb.pausedAt } : null;
            return 0;
        }
        if (pb.duration && position !== undefined && position >= pb.duration) return 0;
        if (!this.last || this.last.startedAt !== pb.startedAt) {
            // Yeni oynatma: başlangıçtan bu yana (en fazla bir tick kadar) say
            this.last = { startedAt: pb.startedAt, at: Math.max(pb.startedAt || now, now - MAX_TICK_SEC * 1000), total: 0 };
        }
        let sec = Math.round((now - this.last.at) / 1000);
        this.last.at = now;
        sec = Math.max(0, Math.min(sec, MAX_TICK_SEC, MAX_SESSION_SEC - this.last.total));
        if (!sec) return 0;
        this.last.total += sec;
        this.add(classify(pb), sec, now);
        return sec;
    }

    /** Doğrudan süre ekler (tick ve testler kullanır) */
    add({ key, title, kind }, sec, at = this.now()) {
        const day = dayKey(at);
        const d = this.data.days[day] || (this.data.days[day] = {});
        const it = d[key] || (d[key] = { t: title, k: kind, s: 0 });
        // Geri alma (eksi süre) gün / saat dönümüne denk gelirse sıfırın altına inmesin
        it.s = Math.max(0, it.s + sec);
        it.t = title;
        const h = new Date(at).getHours();
        this.data.hours[h] = Math.max(0, this.data.hours[h] + sec);
        this._prune(at);
        this._save();
    }

    _prune(at) {
        const keys = Object.keys(this.data.days);
        if (keys.length <= KEEP_DAYS) return;
        const cut = dayKey(at - KEEP_DAYS * 86400000);
        for (const k of keys) if (k < cut) delete this.data.days[k];
    }

    /**
     * Özet: son `days` gün (0 = tümü).
     * @returns {{ days, total, activeDays, perDay: {date, sec}[], byKind: {[kind]: sec}, top: {title, kind, sec, days}[], hours: number[], streak }}
     */
    summary(days = 7) {
        const now = this.now();
        const all = Object.keys(this.data.days).sort();
        let dates;
        if (days > 0) {
            dates = [];
            for (let i = days - 1; i >= 0; i--) dates.push(dayKey(now - i * 86400000));
        } else {
            // İlk kayıttan bugüne kesintisiz (boş günler de grafikte görünsün)
            dates = [];
            const today = dayKey(now);
            const d = all.length ? new Date(all[0] + 'T12:00:00') : new Date(now);
            for (let k = dayKey(d.getTime()); k <= today && dates.length < 4000; d.setDate(d.getDate() + 1), k = dayKey(d.getTime())) dates.push(k);
        }
        const byKind = Object.fromEntries(KINDS.map(k => [k, 0]));
        const top = new Map();
        const perDay = dates.map(date => {
            const d = this.data.days[date] || {};
            let sec = 0;
            for (const [key, it] of Object.entries(d)) {
                sec += it.s;
                byKind[it.k] = (byKind[it.k] || 0) + it.s;
                const t = top.get(key) || { title: it.t, kind: it.k, sec: 0, days: 0 };
                t.sec += it.s; t.days++; t.title = it.t;
                top.set(key, t);
            }
            return { date, sec };
        });
        const total = perDay.reduce((a, b) => a + b.sec, 0);
        // Art arda izlenen gün (bugün izlenmediyse dünden geriye sayılır)
        let streak = 0;
        for (let i = 0; i < 3650; i++) {
            const has = this.data.days[dayKey(now - i * 86400000)];
            if (has && Object.keys(has).length) streak++;
            else if (i > 0 || streak) break;
        }
        return {
            days, total,
            activeDays: perDay.filter(d => d.sec > 0).length,
            perDay, byKind,
            top: [...top.values()].sort((a, b) => b.sec - a.sec).slice(0, 10),
            hours: this.data.hours.slice(),
            streak
        };
    }

    reset() {
        this.data = { v: 1, days: {}, hours: new Array(24).fill(0) };
        this.last = null;
        this._save();
    }
}

module.exports = { WatchStats, classify, dayKey };
