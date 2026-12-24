/**
 * TimeMachineCatalog — zaman makinesinin arşivi: bir yılın reklamları, haberleri, maçları, müziği…
 *
 * YouTube'da yıl yazılarak aranır (yalnız liste, video indirilmez). YouTube yılı pek umursamaz: "1987 klip"
 * aramasında 2015 klipleri çıkar. Bu yüzden yalnız BAŞLIĞINDA o yıl yazan videolar alınır ve başlığa göre
 * türlere ayrılır; yeni yorum / yapay zekâ videoları elenir.
 *
 * Bir yılın listesi 14 gün saklanır; ikinci açılışta arama yapılmaz. Son gösterilenler de tutulur ki
 * her açılışta aynı reklam kuşağıyla başlanmasın.
 */
const fs = require('fs');
const path = require('path');

const MIN_YEAR = 1968;   // TRT'nin ilk televizyon yayını
const MAX_YEAR = 2015;
const TTL_MS = 14 * 24 * 3600000;
const SEEN_MAX = 400;
// Bir yılda bundan az video çıkarsa komşu yıllara da bakılır
const ENOUGH = 8;

/**
 * Türler. Sıra önemli: video ilk uyan türe girer.
 *   min / max: videonun uzunluğu (sn); play: kanalda en çok bu kadarı gösterilir
 */
const KINDS = [
    { id: 'reklam', label: 'REKLAMLAR', re: /reklam|commercial/i, min: 15, max: 3600, play: 300, q: (y) => [`${y} reklam kuşağı`, `${y} TRT reklamları`] },
    { id: 'haber', label: 'HABERLER', re: /(?<!\p{L})haber(?:ler)?i?(?!\p{L})|bülten/iu, min: 40, max: 5400, play: 480, q: (y) => [`${y} TRT haber bülteni`] },
    { id: 'spor', label: 'SPOR', re: /\bmaç|derbi|\bgol|kupası|\d\s?[-–]\s?\d\s|\d\s?[-–]\s?\d$|sezonu|\bspor\b|olimpiyat|güreş/i, min: 45, max: 7200, play: 480, season: true, q: (y) => [`${y} Galatasaray Fenerbahçe Beşiktaş maç`, `${y} maç özeti`] },
    { id: 'cizgi', label: 'ÇOCUK SAATİ', re: /çizgi|çocuk|susam sokağı|masal/i, min: 40, max: 5400, play: 900, q: (y) => [`${y} TRT çizgi film çocuk programı`] },
    { id: 'eglence', label: 'EĞLENCE', re: /yılbaşı|yilbasi|eğlence|eglence|yarış|parodi|skeç|\bshow\b(?!\s*tv)|gazino/i, min: 60, max: 14400, play: 900, q: (y) => [`${y} yılbaşı programı TRT`, `${y} eğlence programı`] },
    { id: 'dizi', label: 'DİZİ', re: /dizi|bölüm/i, min: 600, max: 5400, play: 3600, q: (y) => [`${y} TRT dizi bölüm`, `${y} dizisi 1. bölüm`] },
    { id: 'muzik', label: 'MÜZİK', re: /müzik|muzik|şarkı|türkü|\bklip|konser|eurovision|\S\s[-–]\s\S/i, min: 60, max: 3600, play: 420, not: /dizi|jenerik|kamera arkası|tanıtım|program/i, q: (y) => [`${y} TRT müzik canlı`, `${y} klip nostalji`] },
    { id: 'arsiv', label: 'ARŞİV', re: /./, min: 40, max: 3600, play: 360, archive: true, q: (y) => [`${y} TRT Arşiv`] }
];
const KIND = new Map(KINDS.map(k => [k.id, k]));

/** Yayın akışı: türler bu düzende döner (o türden video kalmadıysa atlanır) */
const ORDER = ['arsiv', 'reklam', 'haber', 'muzik', 'reklam', 'spor', 'eglence', 'muzik', 'reklam', 'cizgi', 'arsiv', 'dizi'];

/** O yıldan kalma görüntü olmayanlar: yorum, yapay zekâ, "1987 doğumlu", araba modeli… */
const REJECT = /yapay zek|renklendir|colou?ri[sz]ed|zaman yolculuğu|\bai\b|doğumlu|model\b|inceleme|tepki|reaction|podcast|cover|remix|karaoke|fragman|sesli kitap|belgeseli?\b.*\b20[12]\d|\b202\d\b|\bbbc\b/i;
// Özel kanallar 1990'da başladı: daha eski yıl yazıyorsa başlık yanlıştır
const PRIVATE_TV = /show ?tv|star ?tv|kanal ?[d67]\b|\batv\b|\bntv\b|tgrt/i;
const ARCHIVE_CHANNEL = /arşiv|arsiv|archive|nostalj|retro|\btrt\b|eski|tozlu|80'?ler|90'?lar|vhs|betama/i;

const NOT_FOOTAGE = /lyric|sözleri|remaster|3d sound|official audio|plak|kaset|slayt|radyo|ses kaydı|en iyi|top ?\d+|nostalji/i;

const fold = (s) => String(s || '').normalize('NFC').toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

/** Başlıkta bu yıl geçiyor mu? season: "1986-87 sezonu" 1987 sayılır */
function hasYear(title, year, season = false) {
    const t = String(title || '');
    if (new RegExp(`(?<!\\d)${year}(?!\\d)`).test(t)) return true;
    return season && new RegExp(`(?<!\\d)(?:${year - 1}|${String(year - 1).slice(2)})\\s?[-/ ]\\s?${String(year).slice(2)}(?!\\d)`).test(t);
}

/** Videonun türü; bu yıla ait değilse ya da elendiyse null */
function classify(v, year) {
    const title = String(v.title || ''), dur = Number(v.duration) || 0;
    if (!v.id || !dur || /chronicle|chronolice|colorized|\bbbc\b/i.test(v.channel || '')) return null;
    // Büyük Türkçe harfler (İ, I) /i ile eşleşmez: küçük yazılmış haline de bakılır
    const low = fold(title), has = (re) => re.test(title) || re.test(low);
    if (has(REJECT) || (year < 1990 && has(PRIVATE_TV))) return null;
    for (const k of KINDS) {
        if (!has(k.re) || (k.not && has(k.not)) || dur < k.min || dur > k.max || !hasYear(title, year, k.season)) continue;
        // Türü anlaşılmayan video yalnız arşiv kanallarından alınır (1987 yazan her şey 1987'den değil)
        if ((k.archive || k.id === 'muzik') && !ARCHIVE_CHANNEL.test(v.channel || '') && !has(ARCHIVE_CHANNEL)) continue;
        return k.id;
    }
    return null;
}

/** Ekranda ve panelde görünen ad: "| TRT Arşiv", "(1987)", etiketler ve simgeler atılır */
function cleanTitle(title, year) {
    const t = String(title || '')
        .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, ' ').replace(/#\S+/g, ' ')
        .replace(/\s*\|\s*TRT Arşiv\s*$/i, '').replace(new RegExp(`\\(\\s*${year}\\s*\\)`, 'g'), ' ')
        .replace(/\s+/g, ' ').replace(/^[\s\-–|·,]+|[\s\-–|·,]+$/g, '');
    return t || String(title || '').trim();
}

/** Karıştırır; son gösterilenler sona gider */
function shuffle(list, seen, random) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a.filter(v => !seen.has(v.id)).concat(a.filter(v => seen.has(v.id)));
}

/** Bir yılın bitmeyen programı: next() sıradaki videoyu verir, liste bitince baştan karıştırır */
class Programme {
    constructor(year, { seen = new Set(), random = Math.random } = {}) {
        Object.assign(this, { year, seen, random, step: 0 });
        this.items = new Map();                          // id → video
        this.pools = new Map(KINDS.map(k => [k.id, []])); // tür → sıradakiler
    }

    get size() { return this.items.size; }

    /** Arama sonuçları geldikçe eklenir @returns eklenen sayı */
    add(videos) {
        const fresh = videos.filter(v => !this.items.has(v.id));
        for (const v of fresh) this.items.set(v.id, v);
        for (const k of KINDS) {
            const more = fresh.filter(v => v.kind === k.id);
            if (more.length) this.pools.set(k.id, shuffle(this.pools.get(k.id).concat(more), this.seen, this.random));
        }
        return fresh.length;
    }

    remove(id) {
        this.items.delete(id);
        for (const [k, list] of this.pools) this.pools.set(k, list.filter(v => v.id !== id));
    }

    next() {
        if (!this.items.size) return null;
        for (let pass = 0; pass < 2; pass++) {
            for (let i = 0; i < ORDER.length; i++) {
                const pool = this.pools.get(ORDER[this.step++ % ORDER.length]);
                if (pool.length) return pool.shift();
            }
            for (const k of KINDS) this.pools.set(k.id, shuffle([...this.items.values()].filter(v => v.kind === k.id), new Set(), this.random));
        }
        return null;
    }
}

class TimeMachineCatalog {
    /**
     * @param {{ search: (query: string) => Promise<Array<{ id: string, title: string, channel: string, duration: number }>>,
     *   file?: string|null, now?: () => number, random?: () => number, parallel?: number, logger?: object }} deps
     */
    constructor(deps) {
        Object.assign(this, { file: null, now: Date.now, random: Math.random, parallel: 5, logger: console }, deps);
        this.data = { years: {}, seen: [] };
        try { if (this.file && fs.existsSync(this.file)) this.data = { years: {}, seen: [], ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch (e) { /* baştan */ }
    }

    save() {
        if (!this.file) return;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data));
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) { this.logger.warn('ZAMAN', `Arşiv listesi yazılamadı: ${e.message}`); }
    }

    /** Gösterildi: bir dahaki açılışta sona kalır */
    markSeen(id) {
        this.data.seen = this.data.seen.filter(x => x !== id).concat(id).slice(-SEEN_MAX);
        this.save();
    }

    /** Yarışma için o yıldan birkaç video: listesi yoksa bir, gerekirse iki arama yapılır. Gösterilmemiş olanlar önde */
    async pick(year) {
        const picks = this.data.picks || (this.data.picks = {});
        // Görüntüsü o yıldan olmayabilenler sorulmaz: şarkı yüklemeleri (sözlü video, tek resim), derlemeler
        const askable = (v) => v.year === year && v.kind !== 'muzik' && !NOT_FOOTAGE.test(v.title);
        const fresh = (h) => (h && this.now() - h.at < TTL_MS ? h.items.filter(askable) : []);
        let items = fresh(this.data.years[year]);
        if (items.length < 5) items = items.concat(fresh(picks[year]).filter(v => !items.some(x => x.id === v.id)));
        if (!items.length || (items.length < 5 && !fresh(picks[year]).length)) {
            const kinds = shuffle(['reklam', 'haber', 'arsiv', 'eglence', 'spor'], new Set(), this.random).slice(0, 2);
            const seen = new Set(items.map(v => v.id));
            let failed = null;
            // İkinci arama yalnız ilki az video bulduysa
            for (const k of kinds) {
                let found = [];
                try { found = await this.search(KIND.get(k).q(year)[0]); } catch (e) { failed = e; }
                for (const v of found) {
                    const kind = classify(v, year);
                    const item = kind && { id: v.id, title: cleanTitle(v.title, year), channel: v.channel || '', duration: Math.round(v.duration), kind, year };
                    if (item && !seen.has(v.id) && askable(item)) { seen.add(v.id); items = items.concat(item); }
                }
                if (items.length >= 3) break;
            }
            if (!items.length && failed) throw failed;
            // Yarım kalan arama saklanmaz
            if (!failed && items.length) { picks[year] = { at: this.now(), items }; this.save(); }
        }
        return shuffle(items, new Set(this.data.seen), this.random);
    }

    /** Bir yılın aramaları: her türün ilk araması önce (kanal beklemeden açılsın) */
    static queries(year) {
        const out = [];
        for (let i = 0; i < 2; i++) for (const k of KINDS) { const q = k.q(year)[i]; if (q) out.push(q); }
        return out;
    }

    /**
     * Yılın programı. İlk videolar bulununca döner, kalan aramalar arkada sürüp programa eklenir (programme.done).
     * @returns {Promise<Programme>}
     */
    async open(year) {
        const p = new Programme(year, { seen: new Set(this.data.seen), random: this.random });
        const hit = this.data.years[year];
        if (hit && this.now() - hit.at < TTL_MS && hit.items.length) {
            p.add(hit.items);
            p.done = Promise.resolve();
            return p;
        }
        let lastError = null, failed = 0;
        const run = async (y, queries) => {
            const queue = queries.slice();
            const worker = async () => {
                while (queue.length) {
                    try {
                        const found = (await this.search(queue.shift())).map(v => {
                            const kind = classify(v, y);
                            return kind && { id: v.id, title: cleanTitle(v.title, y), channel: v.channel || '', duration: Math.round(v.duration), kind, year: y };
                        }).filter(Boolean);
                        if (p.add(found) && p.size >= 3) this._ready();
                    } catch (e) { lastError = e; failed++; }
                }
            };
            await Promise.all(Array.from({ length: this.parallel }, worker));
        };
        const ready = new Promise(resolve => { this._ready = resolve; });
        const queries = TimeMachineCatalog.queries(year);
        p.done = (async () => {
            await run(year, queries);
            if (p.size < ENOUGH) {
                for (const y of [year - 1, year + 1]) if (y >= MIN_YEAR && y <= MAX_YEAR) await run(y, [`${y} TRT Arşiv`, `${y} reklam kuşağı`]);
            }
            // Bağlantı koptuysa yarım liste 14 gün saklanmasın
            if (p.size && !failed) { this.data.years[year] = { at: this.now(), items: [...p.items.values()] }; this.save(); }
            this.logger.info('ZAMAN', `🕰️ ${year}: ${p.size} video bulundu.`);
        })();
        await Promise.race([ready, p.done]);
        if (!p.size && lastError) throw lastError;
        return p;
    }
}

module.exports = { TimeMachineCatalog, Programme, KINDS, KIND, ORDER, MIN_YEAR, MAX_YEAR, hasYear, classify, cleanTitle, fold };
