/**
 * AmbientFeeds — boşta ekranın bilgi kaynakları (hepsi anahtarsız, internetten):
 *   - Namaz vakitleri: Aladhan, Diyanet yöntemi (method=13). Sıradaki vakte geri sayım; Ramazan'da
 *     "İftara" / "Sahura" diye yazılır.
 *   - Piyasa: dolar ve euro (TCMB günlük kurlar), gram altın (gold-api.com ons fiyatı × dolar kuru).
 *   - Takım: son maç sonucu ve sıradaki maç (TheSportsDB, herkese açık deneme anahtarı).
 *   - Radyo: istasyon arama (radio-browser.info) ve çalan şarkının adı (yayının ICY bilgisi).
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

/** Maç satırları: ["Son maç: Galatasaray 1–0 Aston Villa (24 Kasım)", "Sıradaki maç: Galatasaray – Rizespor · yarın 20:00"] */
function matchLines(last, next, now = new Date()) {
    const out = [];
    if (last && last.intHomeScore !== null && last.intHomeScore !== undefined && last.intHomeScore !== '') {
        const d = eventTime(last);
        out.push(`Son maç: ${last.strHomeTeam} ${last.intHomeScore}–${last.intAwayScore} ${last.strAwayTeam}${d ? ` (${d.getDate()} ${MONTHS[d.getMonth()]})` : ''}`);
    }
    if (next) {
        const d = eventTime(next);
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

/** ICY bilgisinden şarkı adı: "StreamTitle='Sezen Aksu - Gülümse';" → "Sezen Aksu - Gülümse" */
function parseStreamTitle(meta) {
    const m = /StreamTitle='([\s\S]*?)';/.exec(String(meta || ''));
    const t = m ? m[1].trim() : '';
    return /^[-\s]*$/.test(t) ? '' : t.slice(0, 90);
}

class AmbientFeeds {
    /**
     * @param {{ fetchJson?: Function, fetchText?: Function, icyTitle?: Function, now?: () => number, logger?: object }} [deps]
     */
    constructor(deps = {}) {
        Object.assign(this, { fetchJson: defaultFetchJson, fetchText: defaultFetchText, icyTitle: defaultIcyTitle, now: Date.now, logger: console }, deps);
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
    team(name) {
        name = String(name || '').trim();
        if (!name) return Promise.resolve([]);
        const base = 'https://www.thesportsdb.com/api/v1/json/123';
        return this.cached(`takim|${name}`, 30 * MIN, async () => {
            const id = await this.cached(`takimno|${name}`, 7 * 24 * 60 * MIN, async () => {
                const r = await this.fetchJson(`${base}/searchteams.php?t=${encodeURIComponent(name)}`);
                const teams = (r && r.teams) || [];
                const t = teams.find(x => x.strSport === 'Soccer') || teams[0];
                if (!t) throw new Error(`takım bulunamadı: ${name}`);
                return t.idTeam;
            });
            if (!id) return [];
            const [last, next] = await Promise.all([
                this.fetchJson(`${base}/eventslast.php?id=${id}`).catch(() => null),
                this.fetchJson(`${base}/eventsnext.php?id=${id}`).catch(() => null)
            ]);
            const l = last && (last.results || last.events);
            const n = next && (next.events || next.results);
            return matchLines(l && l[0], n && n[0], new Date(this.now()));
        }, []);
    }

    /** Bilgi satırında dönecekler: piyasa + takım */
    async items({ market = true, team = '' } = {}) {
        const out = [];
        if (market) { const m = await this.market(); if (m) out.push(m); }
        if (team) out.push(...await this.team(team));
        return out;
    }

    /**
     * Radyo istasyonu arama. Boş aramada Türkiye'nin en çok dinlenenleri.
     * @returns {Promise<Array<{ name, url, codec, bitrate }>>}
     */
    async radioSearch(q = '') {
        q = String(q || '').trim().slice(0, 60);
        const params = new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: '40' });
        if (q) params.set('name', q); else params.set('countrycode', 'TR');
        let lastErr;
        for (const host of ['de1', 'fi1', 'at1']) {
            try {
                const list = await this.fetchJson(`https://${host}.api.radio-browser.info/json/stations/search?${params}`);
                const seen = new Set();
                return (Array.isArray(list) ? list : []).map(s => ({
                    name: String(s.name || '').trim().slice(0, 80), url: String(s.url_resolved || s.url || ''),
                    codec: s.codec || '', bitrate: Number(s.bitrate) || 0
                })).filter(s => s.name && /^https?:\/\//i.test(s.url) && s.url.length <= 500 && !seen.has(s.name.toLowerCase()) && seen.add(s.name.toLowerCase())).slice(0, 30);
            } catch (e) { lastErr = e; }
        }
        throw lastErr || new Error('radyo listesi alınamadı');
    }

    /**
     * Çalan şarkı (1 dk'da bir sorulur). Yayın şarkı adı vermiyorsa (TRT gibi HLS yayınları) ve istasyon
     * TRT'ninse o saatteki program yazılır: "Karadeniz'den (15:00–16:00)". Hiçbiri yoksa boş.
     */
    nowPlaying(url) {
        if (!url) return Promise.resolve('');
        return this.cached(`sarki|${url}`, MIN, async () => {
            const title = await this.icyTitle(url).catch(() => '');
            if (title) return title;
            return isTrt(url) ? this.trtProgram(url) : '';
        }, '');
    }

    /** TRT Dinle'deki kanallar: [{ title, path, url }] (günde bir) */
    trtChannels() {
        return this.cached('trtkanallar', 24 * 60 * MIN, async () => {
            const j = await this.fetchJson(`${TRT_API}/channel/trt-turku-turk-halk-muzigi`);
            const list = [j, ...((j && j.otherChannels) || [])]
                .filter(c => c && c.path && c.audio && c.audio.url)
                .map(c => ({ title: c.title, path: c.path, url: c.audio.url }));
            if (!list.length) throw new Error('TRT kanal listesi boş');
            return list;
        }, []);
    }

    /** TRT istasyonunun şu anki programı (yayın akışından) */
    async trtProgram(url) {
        const ch = matchTrtChannel(url, await this.trtChannels());
        if (!ch) return '';
        const detail = await this.cached(`trtakis|${ch.path}`, 30 * MIN, () => this.fetchJson(`${TRT_API}${encodeURI(ch.path)}`), null);
        return currentProgram(detail, new Date(this.now()));
    }
}

const TRT_API = 'https://www.trtdinle.com/api/detail?path=';
const isTrt = (url) => { try { return /(^|\.)trt\.com\.tr$|^trt\.radyotvonline\.net$/i.test(new URL(url).hostname); } catch (e) { return false; } };

/**
 * Radyo adresine karşılık gelen TRT kanalı. Adresler birebir aynı olmayabilir (radyo listesindeki
 * "master_128.m3u8", TRT'ninki "master.m3u8"): önce sunucu adı; aynı sunucuyu paylaşanlarda (Radyo 1,
 * TRT FM, Radyo Haber) yolun kendisi: "trt_fm.aac" ↔ "trtfm".
 */
function matchTrtChannel(url, channels) {
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    const key = (x) => x.pathname.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9/]/g, '');
    const same = (channels || []).filter(c => { try { return new URL(c.url).hostname === u.hostname; } catch (e) { return false; } });
    if (same.length === 1) return same[0];
    return same.find(c => key(new URL(c.url)) === key(u)) || null;
}

/** Yayın akışında şu anki program: "Karadeniz'den (15:00–16:00)" */
function currentProgram(detail, now = new Date()) {
    const all = ((detail && detail.epg) || []).flatMap(d => (d && d.epg) || []);
    const cur = all.find(p => new Date(p.startTime) <= now && now < new Date(p.endTime));
    if (!cur || !cur.name) return '';
    const s = new Date(cur.startTime), e = new Date(cur.endTime);
    return `${String(cur.name).trim().slice(0, 70)} (${hm(s)}–${hm(e)})`;
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}
function defaultFetchText(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); });
}

/** Yayından ilk ICY bilgi bloğunu okur (en fazla ~64 KB), sonra bağlantıyı kapatır */
async function defaultIcyTitle(url) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
        const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': UA, 'Icy-MetaData': '1' } });
        const metaint = Number(r.headers.get('icy-metaint'));
        if (!r.ok || !(metaint > 0 && metaint <= 65536) || !r.body) return '';
        const chunks = [];
        let total = 0;
        for await (const c of r.body) {
            chunks.push(Buffer.from(c)); total += c.length;
            if (total > metaint) {
                const buf = Buffer.concat(chunks);
                const len = buf[metaint] * 16;
                if (total >= metaint + 1 + len) return len ? parseStreamTitle(buf.slice(metaint + 1, metaint + 1 + len).toString('utf8')) : '';
            }
            if (total > metaint + 4200) break;
        }
        return '';
    } finally {
        clearTimeout(timer);
        ctl.abort();
    }
}

module.exports = { AmbientFeeds, prayerLine, duration, parseTcmb, marketLine, matchLines, parseStreamTitle, eventTime, matchTrtChannel, currentProgram, isTrt, wallClock };
