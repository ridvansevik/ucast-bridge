/**
 * CityPhotos — boşta ekran için şehrin fotoğrafları (Wikimedia Commons, anahtarsız, özgür lisanslı).
 *
 * Commons'ta iki grup arama yapılır (bkz. searches): şehrin kendisi (adı, manzarası, panoraması, sahili)
 * ve köy / kırsal manzara (şehrin köyleri ve Türkiye'nin kırsalı). Yatay, büyük, JPEG fotoğraflar
 * arasından manzara / sahil / kale / köy / tarla gibi adlar ve Commons'un "kaliteli / seçkin" işaretli
 * olanları öne alınır; harita, bayrak, otel içi, yemek gibi manzara olmayanlar elenir. Seçilenlerin 1920 px
 * genişliğindeki hali indirilip veri/gecici/ambient/sehir/<şehir>/ içinde saklanır; liste haftada bir
 * yenilenir.
 *
 * Fotoğraflar CC BY / CC BY-SA gibi lisanslarla paylaşılır: ekranda fotoğrafçının adı ve lisans
 * gösterilmelidir. Her fotoğrafın bu bilgisi `credit` olarak döner.
 */
const fs = require('fs');
const path = require('path');

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'SunGateCast/1.0 (ambient screen)';
const WEEK = 7 * 24 * 3600 * 1000;
// liste.json biçimi: 2 = şehir + köy / kırsal grupları (eski, tek aramalı liste hemen yenilenir)
const LIST_VERSION = 2;

/** Kelime listesi → düzenli ifade. \b Türkçe harfleri (ç, ş, ö…) harf saymaz: sınır Unicode harfe göre */
function words(list) {
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${list})`, 'iu');
}

// Şehri anlatmayan ya da ekranda kötü duranlar (kelime başı yeter: "otel", "otelin", "hotels")
const EXCLUDE = words('map|karte|harita|plan|flag|bayrak|logo|coat of arms|arma|diagram|chart|grafik|graph|stamp|pul\\b|document|belge|banknote|scan|poster|afi[sş]|men[uü]|lobby|lobi|room|oda\\b|hotel|otel|restaurant|restoran|food|yemek|[cç]orba|soup|chocolate|kahvalt|breakfast|selfie|portrait|portre|interior|i[cç]mekan|sign\\b|tabela|ticket|bilet|deve|camel|cat\\b|cats\\b|kedi|dog\\b|dogs\\b|k[oö]pek|car\\b|cars\\b|araba|bus\\b|otob[uü]s|train\\b|tren\\b|ar[ıi](?!\\p{L})|bee\\b|insect|b[oö]cek|wildfire|fire\\b|yang[ıi]n|inscription|yaz[ıi]t|kitabe|wedding|d[uü][gğ][uü]n|protest|kaza\\b|accident');
// Manzarayı anlatan adlar öne alınır
const BOOST = words('panorama|view|manzara|g[oö]r[uü]n[uü]m|sunset|sunrise|g[uü]n ?bat|g[uü]n ?do[gğ]|coast|sahil|kordon|beach|plaj|bridge|k[oö]pr[uü]|castle|kale|harbou?r|liman|port\\b|aerial|havadan|skyline|bay\\b|k[oö]rfez|strait|bo[gğ]az|lake|g[oö]l\\b|river|nehir|mountain|da[gğ]|night|gece|old town|[cç]ar[sş][iı]|square|meydan|mosque|cami|clock tower|saat kulesi|lighthouse|fener');
// Köy / kırsal manzara: bu gruptaki aramalarda bunlar öne alınır
const RURAL = words('village|k[oö]y|rural|k[ıi]rsal|countryside|field|tarla|meadow|[cç]ay[ıi]r|farm|[cç]iftlik|orchard|bah[cç]e|vineyard|ba[gğ]\\b|olive|zeytin|harvest|hasat|valley|vadi|forest|orman|hill|tepe|pasture|mera|yayla|plateau|sheep|koyun|landscape|peyzaj');

/**
 * Commons aramaları: iki grup, her grubun en fazla kaç fotoğraf vereceğiyle.
 * @returns {Array<{ group: 'sehir'|'kirsal', max: number, queries: string[] }>}
 */
function searches(city) {
    return [
        { group: 'sehir', max: 30, queries: [city, `${city} manzara`, `${city} panorama`, `${city} sahil`] },
        { group: 'kirsal', max: 15, queries: [`${city} köy`, `${city} village`, 'köy manzarası', 'Turkey village', 'Anatolia landscape', 'Türkiye kırsal'] }
    ];
}

/** HTML'i düz yazıya çevirir (Commons yazar alanı bağlantı içerir) */
function plain(html) {
    return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
        .replace(/&nbsp;/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** Dosya adından okunur bir başlık: "File:Çanakkale Martıları.jpg" → "Çanakkale Martıları" */
function niceTitle(title) {
    return String(title || '').replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ')
        .replace(/\s*\(?\b(IMG|DSC|DSCF|P)\s*_?\d+\)?/gi, '').replace(/\s+/g, ' ').trim();
}

/**
 * Commons sonuçlarından ekrana uygun olanları seçer ve sıralar.
 * @param {Array} pages API'nin `query.pages` dizisi (formatversion=2)
 * @param {{ rural?: boolean, about?: RegExp }} [o]  rural: köy / kırsal grubu (köy, tarla, vadi… öne çıkar);
 *   about: adında ya da açıklamasında bu geçmeyen elenir (başka şehrin "sahil"i, Almanya'nın tarlası)
 * @returns {Array<{ title, url, credit, score }>}
 */
function pick(pages, max = 15, { rural = false, about = null } = {}) {
    const out = [];
    for (const p of pages || []) {
        const i = p && p.imageinfo && p.imageinfo[0];
        if (!i || i.mime !== 'image/jpeg' || !i.thumburl) continue;
        const ratio = i.width / i.height;
        if (!(i.width >= 1600 && ratio >= 1.3 && ratio <= 2.4)) continue;
        const m = i.extmetadata || {};
        const license = plain(m.LicenseShortName && m.LicenseShortName.value);
        if (!license || /fair use|non-free/i.test(license)) continue;
        const name = niceTitle(p.title);
        const desc = plain(m.ImageDescription && m.ImageDescription.value);
        if (EXCLUDE.test(name) || EXCLUDE.test(desc.slice(0, 200))) continue;
        if (about && !about.test(fold(`${name} ${desc.slice(0, 400)}`)) && !(about.turkishLetters && /[çğışİ]/.test(name))) continue;
        let score = 0;
        const assess = String((m.Assessments && m.Assessments.value) || '');
        if (/featured/.test(assess)) score += 6;
        if (/quality|valued/.test(assess)) score += 4;
        if (BOOST.test(name)) score += 3;
        if (BOOST.test(desc.slice(0, 200))) score += 1;
        if (rural) {
            // Kırsal grupta köy / tarla / vadi adı olmayan (şehir merkezi, anıt) geriye düşer
            if (RURAL.test(name)) score += 4; else if (RURAL.test(desc.slice(0, 200))) score += 2; else score -= 3;
        }
        if (i.width >= 3000) score += 1;
        if (typeof p.index === 'number') score -= p.index / 40; // aramanın kendi sırası da önemli
        const artist = plain(m.Artist && m.Artist.value).slice(0, 60);
        const credit = [name.slice(0, 70), artist ? `Foto: ${artist}` : '', license, 'Wikimedia Commons'].filter(Boolean).join('  ·  ');
        out.push({ title: name, url: i.thumburl, credit, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, max);
}

/** Karşılaştırma için: küçük harf, Türkçe harfler sadeleşmiş ("Çanakkale" → "canakkale") */
function fold(t) {
    const map = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
    return String(t || '').toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => map[c]).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Aynı yerin seri fotoğrafları tek sayılsın: "1915 Çanakkale Bridge 20220327 (cropped)" → "canakkale bridge" */
function sameKey(title) {
    return fold(title).replace(/\b(cropped|panoramio|img|dsc|edit(ed)?)\b/g, ' ').replace(/[^a-z]+/g, ' ')
        .replace(/s\b/g, '').trim(); // tekil / çoğul: "Fountains in …" = "Fountain in …"
}

/** Şehrin adı geçmeli (adın 3 harften uzun parçalarından biri): "İzmir / Karşıyaka" → izmir|karsiyaka */
function cityPattern(city) {
    const parts = fold(city).split(/[^a-z0-9]+/).filter(w => w.length >= 3); // sadece harf / rakam: kaçış gerekmez
    return parts.length ? new RegExp(`(?<![a-z0-9])(?:${parts.join('|')})`) : null;
}

/** Kırsal fotoğraf Türkiye'den olmalı: şehrin adı, Türkiye / Anadolu ya da Türkçe'ye özgü harfler */
function turkeyPattern(city) {
    const c = cityPattern(city);
    return { turkishLetters: true, test: (t) => /turkey|turkiye|turkish|anatolia|anadolu|koy(u|leri)?\b/.test(t) || !!(c && c.test(t)) };
}

/** Klasör adı için şehir: "Çanakkale" → "canakkale" */
function slug(city) {
    const map = { ç: 'c', ğ: 'g', ı: 'i', i̇: 'i', ö: 'o', ş: 's', ü: 'u' };
    return String(city).toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => map[c] || c)
        .normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'sehir';
}

class CityPhotos {
    /**
     * @param {{ dir: string, fetchJson?: Function, fetchBuffer?: Function, now?: () => number, logger?: object }} deps
     */
    constructor(deps) {
        Object.assign(this, { fetchJson: defaultFetchJson, fetchBuffer: defaultFetchBuffer, now: Date.now, logger: console }, deps);
        this.running = new Map(); // şehir → süren yenileme
    }

    folder(city) { return path.join(this.dir, slug(city)); }

    /** Saklanan fotoğraflar: [{ file, credit }] (yoksa boş) */
    cached(city) {
        if (!city) return [];
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(this.folder(city), 'liste.json'), 'utf8'));
            return (meta.items || []).map(x => ({ file: path.join(this.folder(city), x.file), credit: x.credit }))
                .filter(x => fs.existsSync(x.file));
        } catch (e) { return []; }
    }

    /** Liste bir haftadan eskiyse / yoksa yenilenmeli mi */
    stale(city) {
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(this.folder(city), 'liste.json'), 'utf8'));
            return meta.city !== city || meta.version !== LIST_VERSION || this.now() - meta.at > WEEK;
        } catch (e) { return true; }
    }

    /**
     * Şehrin fotoğrafları. Saklananlar varsa hemen döner (eskiyse arka planda yenilenir); hiç yoksa
     * en fazla `waitMs` kadar indirilmesi beklenir, kalanı arka planda iner.
     */
    async get(city, { waitMs = 25000 } = {}) {
        city = String(city || '').trim();
        if (!city) return [];
        const have = this.cached(city);
        if (have.length && !this.stale(city)) return have;
        const job = this.refresh(city);
        if (have.length) return have;
        let timer;
        await Promise.race([job, new Promise(r => { timer = setTimeout(r, waitMs); })]);
        clearTimeout(timer);
        return this.cached(city);
    }

    /** Commons'ta arar, seçilenleri indirir. Aynı şehir için aynı anda tek iş. */
    refresh(city) {
        if (this.running.has(city)) return this.running.get(city);
        const job = this._refresh(city)
            .catch(e => { this.logger.warn('AMBIENT', `Şehir fotoğrafları alınamadı (${city}): ${e.message}`); })
            .finally(() => this.running.delete(city));
        this.running.set(city, job);
        return job;
    }

    /** Bir Commons araması: sonuç sayfaları (bulunamazsa / hata olursa boş) */
    async search(q) {
        const params = {
            action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrsearch: `${q} filetype:bitmap`,
            gsrnamespace: '6', gsrlimit: '100', prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1920',
            iiextmetadatafilter: 'Artist|LicenseShortName|ImageDescription|Assessments'
        };
        const res = await this.fetchJson(`${API}?${new URLSearchParams(params)}`);
        return (res && res.query && res.query.pages) || [];
    }

    /** İki grubun seçilenleri, şehir ve kırsal fotoğraflar sırayla karışık; aynı fotoğraf bir kez */
    async choose(city) {
        const seen = new Set(), groups = [];
        let failed = 0, total = 0;
        for (const g of searches(city)) {
            const rural = g.group === 'kirsal';
            const about = rural ? turkeyPattern(city) : cityPattern(city);
            const byKey = new Map();
            for (const q of g.queries) {
                total++;
                let pages;
                try { pages = await this.search(q); } catch (e) { failed++; continue; }
                for (const c of pick(pages, 100, { rural, about })) {
                    const key = sameKey(c.title) || c.title;
                    const prev = byKey.get(key);
                    if (!prev || prev.score < c.score) byKey.set(key, c);
                }
            }
            const list = [...byKey.entries()].sort((a, b) => b[1].score - a[1].score)
                .filter(([k]) => !seen.has(k)).slice(0, g.max);
            list.forEach(([k]) => seen.add(k));
            groups.push(list.map(([, c]) => ({ ...c, group: g.group })));
        }
        if (failed === total) throw new Error('Wikimedia Commons\'a ulaşılamadı');
        // Sırayla karışık: 2 şehir, 1 kırsal… (indirme yarıda kalsa da ikisinden de olsun)
        const [a, b] = groups, out = [];
        while (a.length || b.length) { out.push(...a.splice(0, 2), ...b.splice(0, 1)); }
        return out;
    }

    async _refresh(city) {
        const chosen = await this.choose(city);
        if (!chosen.length) { this.logger.info('AMBIENT', `"${city}" için uygun fotoğraf bulunamadı.`); return; }
        const dir = this.folder(city);
        fs.mkdirSync(dir, { recursive: true });
        const items = [];
        const save = () => {
            const tmp = path.join(dir, 'liste.json.tmp');
            fs.writeFileSync(tmp, JSON.stringify({ version: LIST_VERSION, city, at: this.now(), items }, null, 1));
            fs.renameSync(tmp, path.join(dir, 'liste.json'));
        };
        for (let n = 0; n < chosen.length; n++) {
            const c = chosen[n];
            const file = `foto_${String(n + 1).padStart(2, '0')}.jpg`;
            try {
                const buf = await this.fetchBuffer(c.url);
                if (!buf || buf.length < 20000) continue; // bozuk / çok küçük
                fs.writeFileSync(path.join(dir, file), buf);
                items.push({ file, credit: c.credit, source: c.url, group: c.group });
                save(); // inenler hemen kullanılabilsin
            } catch (e) { /* bu fotoğraf atlanır */ }
        }
        // Artık listede olmayan eski dosyalar
        const keep = new Set(items.map(x => x.file));
        for (const f of fs.readdirSync(dir)) if (/^foto_\d+\.jpg$/.test(f) && !keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* kullanımda */ } }
        const rural = items.filter(x => x.group === 'kirsal').length;
        this.logger.success('AMBIENT', `🏙️ "${city}" için ${items.length} fotoğraf alındı (${items.length - rural} şehir, ${rural} köy / kırsal; Wikimedia Commons).`);
    }
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}
function defaultFetchBuffer(url) {
    return fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': UA } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
        .then(b => Buffer.from(b));
}

module.exports = { CityPhotos, pick, plain, niceTitle, slug, searches, fold, sameKey, cityPattern, turkeyPattern };
