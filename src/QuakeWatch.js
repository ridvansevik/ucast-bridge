/**
 * QuakeWatch — şehrin çevresindeki depremler (anahtarsız, dakikada bir):
 *   - AFAD (deprem.afad.gov.tr): Türkiye, yer adları Türkçe;
 *   - EMSC (seismicportal.eu): AFAD'a ulaşılamazsa ya da deprem orada önce yayımlanırsa (Ege, Yunanistan dahil).
 * Aynı deprem iki kaynakta da varsa AFAD'ınki kullanılır. İkisinin de saati UTC'dir.
 *
 * ERKEN UYARI DEĞİLDİR: kurumlar kaydı depremden birkaç dakika sonra yayımlar.
 *
 * Yalnız Ayarlar'da şehir yazılıysa ve uyarı açıksa sorgulanır. Hangi deprem haber verilir: bkz. relevant().
 */
const { wallClock } = require('./AmbientFeeds');

const AFAD = 'https://deprem.afad.gov.tr/apiv2/event/filter';
const EMSC = 'https://www.seismicportal.eu/fdsnws/event/1/query';
const UA = 'SunGateCast/1.0 (ambient screen)';
const MIN = 60000, HOUR = 3600000;
// Kaynaklardan istenen en küçük büyüklük ve geriye bakılan süre
const FETCH_MIN = 2.5, WINDOW_MS = 24 * HOUR;

/** İki nokta arası (km) */
function distanceKm(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Birinci noktadan ikinciye yön: "kuzeydoğuda" */
function direction(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
    const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
    const deg = (Math.atan2(y, x) / r + 360) % 360;
    return ['kuzeyde', 'kuzeydoğuda', 'doğuda', 'güneydoğuda', 'güneyde', 'güneybatıda', 'batıda', 'kuzeybatıda'][Math.round(deg / 45) % 8];
}

/** AFAD yer adı: "Merkez (Burdur)" → "Burdur"; "Ege Denizi - Kuşadası Körfezi - [19.34 km] Kuşadası (Aydın)" → "Ege Denizi, Kuşadası (Aydın) açıkları" */
function placeName(s) {
    const t = String(s || '').replace(/[\r\n]+/g, ' ').trim();
    const sea = /^([^-[]+?)\s*-.*\[[\d.,]+\s*km\]\s*(.+)$/i.exec(t);
    const town = (x) => x.replace(/^Merkez \((.+)\)$/, '$1');
    return (sea ? `${sea[1]}, ${town(sea[2])} açıkları` : town(t)).slice(0, 70);
}

const valid = (q) => [q.time, q.lat, q.lon, q.mag].every(Number.isFinite);
/** Boş alan 0 sayılmasın ("" → NaN) */
const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

function parseAfad(list) {
    if (!Array.isArray(list)) throw new Error('AFAD cevabı okunamadı');
    return list.map(e => ({
        id: `afad-${e.eventID}`, source: 'AFAD',
        time: Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(e.date) ? e.date : `${e.date}Z`),
        lat: num(e.latitude), lon: num(e.longitude), mag: num(e.magnitude), depth: num(e.depth), place: placeName(e.location)
    })).filter(valid);
}

function parseEmsc(json) {
    if (!json || !Array.isArray(json.features)) throw new Error('EMSC cevabı okunamadı');
    return json.features.map(({ properties: p = {} }) => ({
        id: `emsc-${p.unid}`, source: 'EMSC', time: Date.parse(p.time),
        lat: num(p.lat), lon: num(p.lon), mag: num(p.mag), depth: num(p.depth), place: ''
    })).filter(valid);
}

/** Aynı deprem: 90 sn ve 80 km içinde (kurumların ölçümleri biraz farklıdır) */
const same = (a, b) => Math.abs(a.time - b.time) <= 90000 && distanceKm(a.lat, a.lon, b.lat, b.lon) <= 80;

/** AFAD + yalnız EMSC'de olanlar, yenisi önce */
function merge(afad, emsc) {
    return afad.concat(emsc.filter(e => !afad.some(a => same(a, e)))).sort((a, b) => b.time - a.time);
}

/** Haber verilecek mi? Yakındaki (150 km) `min` ve üstü; uzaklaştıkça yalnız hissedilebilecek kadar büyükleri */
function relevant(mag, km, min = 3) {
    return (km <= 150 && mag >= min) || (km <= 300 && mag >= Math.max(min, 4.5)) || (km <= 600 && mag >= Math.max(min, 5.5));
}

const dec = (n) => n.toFixed(1).replace('.', ',');

class QuakeWatch {
    /**
     * @param {{
     *   geo: () => Promise<{ name: string, lat: number, lon: number, tz?: string }|null>,  şehrin konumu
     *   config: { get(k: string): any },   quakeAlert, quakeMin
     *   fetchJson?: Function, now?: () => number, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { fetchJson: defaultFetchJson, now: Date.now, logger: console }, deps);
        this.list = [];          // çevredeki (haber verilecek) depremler, yenisi önce
        this.known = [];         // görülenler: { q, seenAt }
        this.first = true;
        this.failing = false;
        this.timer = null;
        this.running = null;
    }

    get enabled() { return this.config.get('quakeAlert') !== false && !!String(this.config.get('ambientCity') || '').trim(); }

    start(intervalMs = MIN) {
        clearInterval(this.timer);
        this.timer = setInterval(() => this.poll(), intervalMs);
        if (this.timer.unref) this.timer.unref();
        this.poll();
    }

    stop() { clearInterval(this.timer); this.timer = null; }

    /** Kaynakları sorar. Aynı anda tek sorgu; hata fırlatmaz. */
    poll() {
        if (!this.running) this.running = this._poll().catch(e => this.logger.warn('DEPREM', `Deprem bilgisi alınamadı: ${e.message}`)).finally(() => { this.running = null; });
        return this.running;
    }

    async _poll() {
        if (!this.enabled) { this.list = []; this.first = true; return; }
        const geo = await this.geo();
        if (!geo) return;
        const now = this.now(), iso = (ms) => new Date(ms).toISOString().slice(0, 19);
        const box = { minlat: geo.lat - 5.5, maxlat: geo.lat + 5.5, minlon: geo.lon - 7.5, maxlon: geo.lon + 7.5 };
        const [a, e] = await Promise.allSettled([
            this.fetchJson(`${AFAD}?${new URLSearchParams({ start: iso(now - WINDOW_MS), end: iso(now + MIN), minmag: FETCH_MIN, orderby: 'timedesc', limit: 200 })}`).then(parseAfad),
            this.fetchJson(`${EMSC}?${new URLSearchParams({ format: 'json', start: iso(now - WINDOW_MS), minmag: FETCH_MIN, limit: 200, ...box })}`).then(parseEmsc)
        ]);
        if (a.status === 'rejected' && e.status === 'rejected') {
            // Kesinti boyunca bir kez yazılır; eldeki liste kalır
            if (!this.failing) this.logger.warn('DEPREM', `Deprem bilgisi alınamadı: ${a.reason.message}`);
            this.failing = true;
            return;
        }
        this.failing = false;
        const min = Number(this.config.get('quakeMin')) || 3;
        this.city = geo;
        this.list = merge(a.value || [], e.value || [])
            .map(q => ({ ...q, km: Math.round(distanceKm(geo.lat, geo.lon, q.lat, q.lon)), dir: direction(geo.lat, geo.lon, q.lat, q.lon) }))
            .filter(q => q.time <= now + MIN && relevant(q.mag, q.km, min));
        this.known = this.known.filter(k => now - k.q.time < WINDOW_MS + HOUR);
        for (const q of this.list) {
            const k = this.known.find(x => same(x.q, q));
            if (k) { q.key = k.key; q.seenAt = k.seenAt; k.q = q; continue; } // büyüklüğü / yeri düzeltilmiş olabilir
            // Sunucu açılırken bulunan eski depremler "yeni" sayılmaz
            q.key = q.id;
            q.seenAt = this.first ? q.time : now;
            this.known.push({ q, key: q.key, seenAt: q.seenAt });
            if (this.isActive(q)) this.logger.warn('DEPREM', `Deprem ${dec(q.mag)}: ${this.detail(q)} (${q.source})`);
        }
        this.first = false;
    }

    /** Ekranda büyük uyarı kalma süresi: depremden sonra 30 dk (5 ve üstü 2 saat); geç yayımlandıysa en az 10 dk */
    isActive(q) {
        const now = this.now();
        return now - q.time < 3 * HOUR && now < Math.max(q.time + (q.mag >= 5 ? 120 : 30) * MIN, q.seenAt + 10 * MIN);
    }

    clock(q) {
        const d = wallClock(q.time, this.city && this.city.tz);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    /** "Gökçeada (Çanakkale)  ·  42 km batıda  ·  saat 14:32  ·  derinlik 7 km" */
    detail(q) {
        return [q.place || 'Merkez üssü', `${q.km} km ${q.dir}`, `saat ${this.clock(q)}`, q.depth > 0 ? `derinlik ${Math.round(q.depth)} km` : ''].filter(Boolean).join('  ·  ');
    }

    /** Büyük uyarı: süresi dolmamışların en büyüğü (artçı, ana depremi ekrandan silmesin) ya da null */
    alert() {
        if (!this.enabled) return null;
        const q = this.list.filter(x => this.isActive(x)).sort((a, b) => b.mag - a.mag)[0];
        return q ? { key: q.key, mag: q.mag, time: q.time, title: `DEPREM ${dec(q.mag)}`, detail: this.detail(q) } : null;
    }

    /** Bilgi satırı: son 24 saatin en yeni depremi (büyük uyarısı süren hariç) */
    line() {
        if (!this.enabled) return '';
        const q = this.list.find(x => this.now() - x.time < WINDOW_MS);
        return q && !this.isActive(q) ? `Son deprem: ${dec(q.mag)} · ${[q.place, `${q.km} km ${q.dir}`].filter(Boolean).join(' · ')} · ${this.clock(q)}` : '';
    }
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.status === 204 ? { features: [] } : r.json(); });
}

module.exports = { QuakeWatch, distanceKm, direction, placeName, parseAfad, parseEmsc, merge, relevant };
