/**
 * AmbientFeeds — boşta ekranın bilgi kaynakları (hepsi anahtarsız, internetten):
 *   - Namaz vakitleri: Aladhan, Diyanet yöntemi (method=13). Sıradaki vakte geri sayım; Ramazan'da
 *     "İftara" / "Sahura" diye yazılır.
 *   - Piyasa: dolar ve euro (TCMB günlük kurlar), gram altın (gold-api.com ons fiyatı × dolar kuru).
 *   - Takım: son maç sonucu ve sıradaki maç (TheSportsDB, herkese açık deneme anahtarı).
 *
 * Her biri kendi süresinde önbelleğe alınır; internet yoksa boş döner, hata fırlatmaz.
 */

const UA = 'SunGateCast/1.0 (ambient screen)';
const MIN = 60000;

const PRAYERS = [
    ['Fajr', 'imsak', 'İmsak'], ['Sunrise', 'gunes', 'Güneş'], ['Dhuhr', 'ogle', 'Öğle'],
    ['Asr', 'ikindi', 'İkindi'], ['Maghrib', 'aksam', 'Akşam'], ['Isha', 'yatsi', 'Yatsı']
];

/** "1 sa 12 dk" / "8 dk" / "1 dk" */
function duration(ms) {
    const m = Math.max(1, Math.ceil(ms / MIN));
    const h = Math.floor(m / 60), r = m % 60;
    return h ? (r ? `${h} sa ${r} dk` : `${h} sa`) : `${r} dk`;
}

/** "17:56" → bugünün o saati (yerel) */
function at(hhmm, base, addDays = 0) {
    const [h, m] = String(hhmm).split(':').map(Number);
    const d = new Date(base);
    d.setHours(h, m, 0, 0);
    if (addDays) d.setDate(d.getDate() + addDays);
    return d;
}

/**
 * Sıradaki vakit satırı.
 * @param {{ times: Record<string,string>, ramadan: boolean }} day  times: { imsak, gunes, ogle, ikindi, aksam, yatsi }
 * @param {Date} now  şehrin kendi saatiyle şimdi (bkz. wallClock)
 * @param {object} [tomorrow]  yarının vakitleri: yatsıdan sonra yarının imsakına sayılır. Ramazan'ın ilk
 *   gecesi de böyle yakalanır (bugün Ramazan değil, yarın Ramazan: bu gece sahur var).
 * @returns {string} "Akşam ezanına 1 sa 12 dk · 17:56", Ramazan'da "İftara 1 sa 12 dk · 17:56"
 */
function prayerLine(day, now = new Date(), tomorrow = null) {
    if (!day || !day.times) return '';
    for (const [, key, label] of PRAYERS) {
        const hhmm = day.times[key];
        if (!hhmm) continue;
        const t = at(hhmm, now);
        if (t <= now) continue;
        return `${prayerLabel(key, label, day.ramadan)} ${duration(t - now)} · ${hhmm}`;
    }
    // Yatsıdan sonra: yarının imsakı (yarının listesi alınamadıysa bugünkü saatle; fark bir iki dakika)
    const next = tomorrow && tomorrow.times && tomorrow.times.imsak ? tomorrow : day;
    const hhmm = next.times.imsak;
    if (!hhmm) return '';
    return `${prayerLabel('imsak', 'İmsak', next.ramadan)} ${duration(at(hhmm, now, 1) - now)} · ${hhmm}`;
}

/**
 * Şehrin saat dilimindeki "şimdi", yerel saat alanlarıyla (getHours…) okunacak bir Date olarak.
 * Vakitler şehrin kendi saatiyle gelir; sunucu başka saat dilimindeyse (yurt dışındaki bir şehir
 * yazıldıysa) geri sayım saatlerce kaymasın.
 */
function wallClock(nowMs, timeZone) {
    if (!timeZone) return new Date(nowMs);
    try {
        const p = {};
        for (const x of new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(nowMs))) p[x.type] = Number(x.value);
        return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, nowMs % 1000);
    } catch (e) { return new Date(nowMs); }
}

function prayerLabel(key, label, ramadan) {
    if (ramadan && key === 'aksam') return 'İftara';
    if (ramadan && key === 'imsak') return 'Sahura';
    if (key === 'imsak') return 'İmsaka';
    if (key === 'gunes') return 'Güneşin doğmasına';
    return `${label} ezanına`;
}

/** Türkçe sayı: 50,86 / 6.090 */
function tr(n, digits = 2) {
    return Number(n).toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** TCMB today.xml → { usd, eur } (efektif değil, döviz satış) */
function parseTcmb(xml) {
    const rate = (code) => {
        const m = new RegExp(`Kod="${code}"[\\s\\S]*?<ForexSelling>([\\d.]+)</ForexSelling>`).exec(String(xml || ''));
        return m ? Number(m[1]) : null;
    };
    return { usd: rate('USD'), eur: rate('EUR') };
}

/** "Dolar 50,86 ₺  ·  Euro 59,10 ₺  ·  Gram altın 6.090 ₺" */
function marketLine({ usd, eur, goldOunceUsd } = {}) {
    const parts = [];
    if (usd) parts.push(`Dolar ${tr(usd)} ₺`);
    if (eur) parts.push(`Euro ${tr(eur)} ₺`);
    if (usd && goldOunceUsd) parts.push(`Gram altın ${tr(goldOunceUsd / 31.1034768 * usd, 0)} ₺`);
    return parts.join('  ·  ');
}

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];

/** TheSportsDB maç zamanı (UTC) → Date */
function eventTime(e) {
    const s = e.strTimestamp || (e.dateEvent && `${e.dateEvent}T${e.strTime || '00:00:00'}`);
    if (!s) return null;
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
    return isNaN(d) ? null : d;
}

const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

// Bir maçın yaklaşık süresi (devre arası ve uzatmalarla)
const MATCH_MS = 125 * MIN;

/** Maç satırları: ["Son maç: Galatasaray 1–0 Aston Villa (24 Kasım)", "Sıradaki maç: Galatasaray – Rizespor · yarın 20:00"] */
function matchLines(last, next, now = new Date()) {
    const out = [];
    if (last && last.intHomeScore !== null && last.intHomeScore !== undefined && last.intHomeScore !== '') {
        const d = eventTime(last);
        out.push(`Son maç: ${last.strHomeTeam} ${last.intHomeScore}–${last.intAwayScore} ${last.strAwayTeam}${d ? ` (${d.getDate()} ${MONTHS[d.getMonth()]})` : ''}`);
    }
    // Kaynak biten maçı bir süre "sıradaki" diye vermeye devam eder: maç süresi geçtiyse yazılmaz
    const start = next && eventTime(next);
    if (start && now >= start && now - start < MATCH_MS) out.push(`Maç oynanıyor: ${next.strHomeTeam} – ${next.strAwayTeam} · ${hm(start)}`);
    else if (next && !(start && now >= start)) {
        const d = start;
        let when = '';
        if (d) {
            const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
            const diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - day0) / 86400000);
            when = diff === 0 ? `bugün ${hm(d)}` : diff === 1 ? `yarın ${hm(d)}` : diff < 7 ? `${DAYS[d.getDay()]} ${hm(d)}` : `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm(d)}`;
        }
        out.push(`Sıradaki maç: ${next.strHomeTeam} – ${next.strAwayTeam}${when ? ` · ${when}` : ''}`);
    }
    return out;
}

class AmbientFeeds {
    /**
     * @param {{ fetchJson?: Function, fetchText?: Function, now?: () => number, logger?: object }} [deps]
     */
    constructor(deps = {}) {
        Object.assign(this, { fetchJson: defaultFetchJson, fetchText: defaultFetchText, now: Date.now, logger: console }, deps);
        this.cache = new Map(); // anahtar → { at, value }
    }

    /** Önbellekli çağrı: süresi dolmadıysa eskisi; hata olursa eskisi (yoksa boş) */
    async cached(key, ttl, fn, empty = null) {
        const c = this.cache.get(key);
        if (c && this.now() - c.at < ttl) return c.value;
        try {
            const value = await fn();
            this.cache.set(key, { at: this.now(), value });
            return value;
        } catch (e) {
            this.logger.warn('AMBIENT', `Bilgi alınamadı (${key.split('|')[0]}): ${e.message}`);
            // Bir süre tekrar sorma (internet yokken her 10 sn istek atılmasın)
            this.cache.set(key, { at: this.now() - ttl + 5 * MIN, value: c ? c.value : empty });
            return c ? c.value : empty;
        }
    }

    /** Bugünün vakitleri (konuma göre, günde bir) */
    /**
     * @param {{ lat, lon, tz? }} geo
     * @param {Date} [d]  hangi gün (şehrin saatiyle; varsayılan bugün)
     */
    prayerDay(geo, d = wallClock(this.now(), geo && geo.tz)) {
        if (!geo) return Promise.resolve(null);
        const date = `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
        return this.cached(`namaz|${geo.lat}|${geo.lon}|${date}`, 24 * 60 * MIN, async () => {
            const r = await this.fetchJson(`https://api.aladhan.com/v1/timings/${date}?latitude=${geo.lat}&longitude=${geo.lon}&method=13`);
            const t = r && r.data && r.data.timings;
            if (!t) throw new Error('vakitler boş');
            const times = {};
            for (const [api, key] of PRAYERS) times[key] = String(t[api] || '').slice(0, 5);
            const hijri = r.data.date && r.data.date.hijri;
            return { times, ramadan: !!(hijri && hijri.month && Number(hijri.month.number) === 9) };
        });
    }

    /** Sıradaki vakit satırı (şehrin saatiyle). Yatsıdan sonra yarının listesi de alınır. */
    async prayer(geo) {
        if (!geo) return '';
        const now = wallClock(this.now(), geo.tz);
        const day = await this.prayerDay(geo, now);
        if (!day) return '';
        const yatsi = day.times.yatsi ? at(day.times.yatsi, now) : null;
        let tomorrow = null;
        if (yatsi && now >= yatsi) {
            const t = new Date(now); t.setDate(t.getDate() + 1);
            tomorrow = await this.prayerDay(geo, t);
        }
        return prayerLine(day, now, tomorrow);
    }

    /** Dolar, euro, gram altın (30 dk'da bir) */
    market() {
        return this.cached('piyasa', 30 * MIN, async () => {
            const [xml, gold] = await Promise.all([
                this.fetchText('https://www.tcmb.gov.tr/kurlar/today.xml'),
                this.fetchJson('https://api.gold-api.com/price/XAU').catch(() => null)
            ]);
            const { usd, eur } = parseTcmb(xml);
            if (!usd) throw new Error('kur bulunamadı');
            return marketLine({ usd, eur, goldOunceUsd: gold && Number(gold.price) });
        }, '');
    }

    /** Takımın son ve sıradaki maçı (30 dk'da bir) */
    async team(name) {
        name = String(name || '').trim();
        if (!name) return [];
        const base = 'https://www.thesportsdb.com/api/v1/json/123';
        // Yazı her seferinde yeniden kurulur ("bugün" / "yarın" / "oynanıyor" zamanla değişir)
        const m = await this.cached(`takim|${name}`, 30 * MIN, async () => {
            const id = await this.cached(`takimno|${name}`, 7 * 24 * 60 * MIN, async () => {
                const r = await this.fetchJson(`${base}/searchteams.php?t=${encodeURIComponent(name)}`);
                const teams = (r && r.teams) || [];
                const t = teams.find(x => x.strSport === 'Soccer') || teams[0];
                if (!t) throw new Error(`takım bulunamadı: ${name}`);
                return t.idTeam;
            });
            if (!id) return null;
            const [last, next] = await Promise.all([
                this.fetchJson(`${base}/eventslast.php?id=${id}`).catch(() => null),
                this.fetchJson(`${base}/eventsnext.php?id=${id}`).catch(() => null)
            ]);
            if (!last && !next) throw new Error('maç bilgisi yok');
            const l = last && (last.results || last.events);
            const n = next && (next.events || next.results);
            return { last: l && l[0], next: n && n[0] };
        }, null);
        return m ? matchLines(m.last, m.next, new Date(this.now())) : [];
    }

    /** Bilgi satırında dönecekler: piyasa + takım */
    async items({ market = true, team = '' } = {}) {
        const out = [];
        if (market) { const m = await this.market(); if (m) out.push(m); }
        if (team) out.push(...await this.team(team));
        return out;
    }
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}
function defaultFetchText(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); });
}

module.exports = { AmbientFeeds, prayerLine, duration, parseTcmb, marketLine, matchLines, eventTime, wallClock };
