/**
 * CityPhotos — boşta ekran için şehrin fotoğrafları (Wikimedia Commons, anahtarsız, özgür lisanslı).
 *
 * Commons'ta iki grup arama yapılır (bkz. searches): şehrin kendisi (adı, manzarası, panoraması, sahili)
 * ve köy / kırsal manzara (şehrin köyleri; fotoğraf azsa Türkiye'nin kırsalı). Ayarlarda yakındaki yerler (ilçe, köy)
 * yazılıysa her birinin Commons kategorisi ve adıyla aramalar da eklenir (bkz. placePhotos). Yatay, büyük, JPEG fotoğraflar
 * arasından manzara / sahil / kale / köy / tarla gibi adlar ve Commons'un "kaliteli / seçkin" işaretli
 * olanları öne alınır; harita, bayrak, otel içi, yemek gibi manzara olmayanlar elenir. Seçilenlerin 1920 px
 * genişliğindeki hali indirilip veri/gecici/ambient/sehir/<şehir>/ içinde saklanır; liste ayda bir
 * yenilenir ve yalnız listeye yeni giren fotoğraflar iner (internet boşuna harcanmasın).
 *
 * Fotoğraflar CC BY / CC BY-SA gibi lisanslarla paylaşılır: ekranda fotoğrafçının adı ve lisans
 * gösterilmelidir. Her fotoğrafın bu bilgisi `credit` olarak döner.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'SunGateCast/1.0 (ambient screen)';
// Liste ayda bir yenilenir (şehrin fotoğrafları pek değişmez); inmiş fotoğraflar yeniden indirilmez
const REFRESH_MS = 30 * 24 * 3600 * 1000;
// liste.json biçimi: 2 = şehir + köy / kırsal grupları (eski, tek aramalı liste hemen yenilenir);
// listede hangi yakın yerlerin arandığı da yazar (places): yerler değişince liste yenilenir
// 3 = başka illerin köyleri yalnız fotoğraf azsa (bkz. FILL_BELOW)
const LIST_VERSION = 3;
// Şehrin kendisi, köyleri ve yakındaki yerlerden bu kadar fotoğraf çıkmazsa Türkiye'nin kırsalıyla tamamlanır
const FILL_BELOW = 20;
// Commons art arda gelen isteklerde "çok fazla istek" der: aramalar arasında kısa bekleme
const GAP_MS = 600;
// Fotoğraf bilgileri: adres (1920 px), boyut, tür, fotoğrafçı, lisans, açıklama, kalite işareti
const IMAGE_PROPS = {
    prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1920',
    iiextmetadatafilter: 'Artist|LicenseShortName|ImageDescription|Assessments'
};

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

/**
 * Yakındaki yerler (ilçe, köy): "Yenice, Çan; Torhasan" → ['Yenice', 'Çan', 'Torhasan'].
 * Virgül / noktalı virgül / satır ile ayrılır; aynısı bir kez, en fazla 8 yer.
 */
function placeList(text) {
    const seen = new Set(), out = [];
    for (const p of String(text || '').split(/[,;\n]+/)) {
        const name = p.trim().replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 40 || seen.has(fold(name))) continue;
        seen.add(fold(name)); out.push(name);
    }
    return out.slice(0, 8);
}

/** Yerin adı tam kelime olarak geçmeli: "Çan" → "can" (ama "Çanakkale"de, "canning"de değil) */
function placePattern(place) {
    const w = fold(place).split(/[^a-z0-9]+/).filter(Boolean);
    return w.length ? new RegExp(`(?<![a-z0-9])${w.join('[^a-z0-9]+')}(?![a-z0-9])`) : null;
}

/** Bir yerin Commons aramaları: adı şehirle birlikte ve başlıkta (sonuçta adı ve şehir / Türkiye geçmeli) */
function placeQueries(place, city) {
    return [`"${place}" ${city}`, `intitle:"${place}"`];
}

/** Bir yerin Commons kategorileri: önce "Yer, Şehir" (Commons'un ilçe / köy adlandırması), sonra yalnız adı */
function placeCategories(place, city) {
    return [`Category:${place}, ${city}`, `Category:${place}`];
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
        out.push({ title: name, url: i.thumburl, credit, score, text: fold(`${name} ${desc.slice(0, 400)}`) });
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
        Object.assign(this, { fetchJson: defaultFetchJson, fetchBuffer: defaultFetchBuffer, now: Date.now, logger: console, gap: GAP_MS }, deps);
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

    /** Liste bir haftadan eskiyse / yoksa / yakındaki yerler değiştiyse yenilenmeli mi */
    stale(city, places = []) {
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(this.folder(city), 'liste.json'), 'utf8'));
            return meta.city !== city || meta.version !== LIST_VERSION || this.now() - meta.at > REFRESH_MS
                || (meta.places || []).join('|') !== placeList(places).join('|');
        } catch (e) { return true; }
    }

    /**
     * Şehrin (ve açıksa yakındaki yerlerin) fotoğrafları. Saklananlar varsa hemen döner (eskiyse arka planda
     * yenilenir); hiç yoksa en fazla `waitMs` kadar indirilmesi beklenir, kalanı arka planda iner.
     * @param {{ waitMs?: number, places?: string|string[] }} [o]  places: ilçe / köy adları ("Yenice, Çan")
     */
    async get(city, { waitMs = 25000, places = [] } = {}) {
        city = String(city || '').trim();
        if (!city) return [];
        const list = placeList(Array.isArray(places) ? places.join(',') : places);
        const have = this.cached(city);
        if (have.length && !this.stale(city, list)) return have;
        const job = this.refresh(city, list);
        if (have.length) return have;
        let timer;
        await Promise.race([job, new Promise(r => { timer = setTimeout(r, waitMs); })]);
        clearTimeout(timer);
        return this.cached(city);
    }

    /** Commons'ta arar, seçilenleri indirir. Aynı şehir için aynı anda tek iş. */
    refresh(city, places = []) {
        if (this.running.has(city)) return this.running.get(city);
        const job = this._refresh(city, places)
            .catch(e => { this.logger.warn('AMBIENT', `Şehir fotoğrafları alınamadı (${city}): ${e.message}`); })
            .finally(() => this.running.delete(city));
        this.running.set(city, job);
        return job;
    }

    /** Commons'a bir istek (art arda gelenler arasında kısa bekleme) */
    async api(params) {
        if (this.gap && this._last) {
            const wait = this._last + this.gap - Date.now();
            if (wait > 0) await new Promise(r => setTimeout(r, wait));
        }
        const url = `${API}?${new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params })}`;
        // "Çok fazla istek" (429): biraz bekleyip yeniden dene (5, 10, 20 sn)
        for (let attempt = 0; ; attempt++) {
            this._last = Date.now();
            try { return await this.fetchJson(url); } catch (e) {
                if (!/\b429\b/.test(e.message) || attempt >= 3) throw e;
                await new Promise(r => setTimeout(r, (this.retryMs ?? 5000) * 2 ** attempt));
            }
        }
    }

    /** Bir Commons araması: sonuç sayfaları (bulunamazsa / hata olursa boş) */
    async search(q) {
        const res = await this.api({
            generator: 'search', gsrsearch: `${q} filetype:bitmap`, gsrnamespace: '6', gsrlimit: '100', ...IMAGE_PROPS
        });
        return (res && res.query && res.query.pages) || [];
    }

    /** Bir Commons kategorisindeki fotoğraflar (sayfalar, search ile aynı biçimde) */
    async categoryFiles(cat) {
        const res = await this.api({ generator: 'categorymembers', gcmtitle: cat, gcmtype: 'file', gcmlimit: '100', ...IMAGE_PROPS });
        return (res && res.query && res.query.pages) || [];
    }

    /** Kategorinin alt kategorileri (köyler, mahalleler…) ve üst kategorileri (hangi şehre ait olduğu için) */
    async categoryInfo(cat) {
        const res = await this.api({ list: 'categorymembers', cmtitle: cat, cmtype: 'subcat', cmlimit: '30', titles: cat, prop: 'categories', cllimit: '50' });
        const q = (res && res.query) || {};
        const page = (q.pages || [])[0] || {};
        return {
            exists: !!page.title && !page.missing,
            subcats: (q.categorymembers || []).map(m => m.title),
            parents: (page.categories || []).map(c => c.title)
        };
    }

    /**
     * Yakındaki bir yerin (ilçe, köy) fotoğrafları: adıyla aramalar ve Commons'taki kategorisi (alt
     * kategorileriyle: ilçenin köyleri, barajı…). Aramada yerin adı tam kelime olarak ve şehir / Türkiye
     * geçmeli ("Çan" → "watering can" değil); yalnız adıyla bulunan kategori şehre ait olmalı.
     * @returns {Promise<{ found: Array, searched: number, failed: number }>}
     */
    async placePhotos(place, city) {
        const name = placePattern(place), cityRe = cityPattern(city);
        // Şehir de geçmeli: "Yenice" Türkiye'de pek çok yerde var (Tarsus, Çorlu…)
        const about = { test: (t) => !!(name && name.test(t)) && !!(cityRe && cityRe.test(t)) };
        const found = [];
        let searched = 0, failed = 0;
        for (const q of placeQueries(place, city)) {
            searched++;
            try {
                // Aramada yerin adı fotoğrafın ADINDA olmalı (açıklamasında "Çan'da bulundu" geçen müze eseri değil)
                found.push(...pick(await this.search(q), 100, { rural: true, about }).filter(c => name.test(fold(c.title))));
            } catch (e) { failed++; }
        }
        for (const [n, cat] of placeCategories(place, city).entries()) {
            try {
                const info = await this.categoryInfo(cat);
                if (!info.exists) continue;
                if (n > 0 && !(cityRe && info.parents.some(p => cityRe.test(fold(p))))) continue; // başka bir "Yenice"
                for (const c of [cat, ...info.subcats.slice(0, 8)]) found.push(...pick(await this.categoryFiles(c), 100, { rural: true }));
                break;
            } catch (e) { /* kategori alınamadı: aramalar yeter */ }
        }
        return { found, searched, failed };
    }

    /** Grupların seçilenleri, sırayla karışık; aynı fotoğraf bir kez */
    async choose(city, places = []) {
        const seen = new Set(), seenTitles = new Set();
        const byGroup = {};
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
                    if (rural) { const own = cityPattern(city); c.local = !!(own && own.test(c.text)); if (c.local) c.score += 6; }
                    const key = sameKey(c.title) || c.title;
                    const prev = byKey.get(key);
                    if (!prev || prev.score < c.score) byKey.set(key, c);
                }
            }
            const list = [...byKey.entries()].sort((a, b) => b[1].score - a[1].score)
                .filter(([k, c]) => !seen.has(k) && !seenTitles.has(c.title)).slice(0, g.max);
            list.forEach(([k, c]) => { seen.add(k); seenTitles.add(c.title); });
            byGroup[g.group] = list.map(([, c]) => ({ ...c, group: g.group }));
            if (rural) {
                // Şehir geçmeyen köyler (Hatay, Adana, Niğde…) yalnız eksik kalanı tamamlar
                const own = cityPattern(city);
                const local = byGroup.kirsal.filter(c => c.local || !own), other = byGroup.kirsal.filter(c => own && !c.local);
                const have = (byGroup.sehir || []).length + (byGroup.yakin || []).length + local.length;
                byGroup.kirsal = local.concat(other.slice(0, Math.max(0, FILL_BELOW - have)));
            }
            if (g.group === 'sehir') {
                // Yakındaki yerler: her yerden sırayla birer fotoğraf (biri ötekileri bastırmasın). Az fotoğraflı
                // yerler için aynı yerin serisinden de birkaç fotoğraf olabilir (baraj gölünün farklı açıları).
                const perPlace = [];
                for (const place of placeList(places.join(','))) {
                    const r = await this.placePhotos(place, city);
                    total += r.searched; failed += r.failed;
                    const series = new Map(), mine = [];
                    for (const c of r.found.sort((a, b) => b.score - a.score)) {
                        const key = sameKey(c.title) || c.title;
                        if (seenTitles.has(c.title) || (series.get(key) || 0) >= 4) continue;
                        series.set(key, (series.get(key) || 0) + 1);
                        seenTitles.add(c.title); seen.add(key);
                        mine.push({ ...c, group: 'yakin' });
                    }
                    perPlace.push(mine.slice(0, 10));
                }
                const near = [];
                while (perPlace.some(l => l.length) && near.length < 24) for (const l of perPlace) if (l.length) near.push(l.shift());
                byGroup.yakin = near.slice(0, 24);
            }
        }
        if (failed === total) throw new Error('Wikimedia Commons\'a ulaşılamadı');
        // Sırayla karışık: 2 şehir, 1 yakındaki yer, 1 kırsal… (indirme yarıda kalsa da hepsinden olsun)
        const a = byGroup.sehir || [], n = byGroup.yakin || [], b = byGroup.kirsal || [], out = [];
        while (a.length || n.length || b.length) { out.push(...a.splice(0, 2), ...n.splice(0, 1), ...b.splice(0, 1)); }
        return out;
    }

    async _refresh(city, places = []) {
        places = placeList(places.join(','));
        const chosen = await this.choose(city, places);
        if (!chosen.length) { this.logger.info('AMBIENT', `"${city}" için uygun fotoğraf bulunamadı.`); return; }
        const dir = this.folder(city);
        fs.mkdirSync(dir, { recursive: true });
        const items = [];
        // Önceki listenin dosyaları (adresine göre): listede kalan fotoğraf yeniden indirilmez
        const before = new Map();
        try {
            for (const x of JSON.parse(fs.readFileSync(path.join(dir, 'liste.json'), 'utf8')).items || []) if (x.source) before.set(x.source, x.file);
        } catch (e) { /* ilk liste */ }
        let downloaded = 0;
        const save = () => {
            const tmp = path.join(dir, 'liste.json.tmp');
            fs.writeFileSync(tmp, JSON.stringify({ version: LIST_VERSION, city, places, at: this.now(), items }, null, 1));
            fs.renameSync(tmp, path.join(dir, 'liste.json'));
        };
        for (let n = 0; n < chosen.length; n++) {
            const c = chosen[n];
            // Dosya adı fotoğrafın adresinden: aynı fotoğraf hep aynı dosya
            const file = `foto_${crypto.createHash('sha1').update(c.url).digest('hex').slice(0, 16)}.jpg`;
            const target = path.join(dir, file), old = before.get(c.url) && path.join(dir, before.get(c.url));
            try {
                if (!fs.existsSync(target)) {
                    if (old && fs.existsSync(old)) fs.copyFileSync(old, target); // eski adlı dosya (foto_01.jpg…)
                    else {
                        const buf = await this.fetchBuffer(c.url);
                        if (!buf || buf.length < 20000) continue; // bozuk / çok küçük
                        fs.writeFileSync(target, buf);
                        downloaded++;
                    }
                }
                items.push({ file, credit: c.credit, source: c.url, group: c.group });
                save(); // inenler hemen kullanılabilsin
            } catch (e) { /* bu fotoğraf atlanır */ }
        }
        // Artık listede olmayan eski dosyalar
        const keep = new Set(items.map(x => x.file));
        for (const f of fs.readdirSync(dir)) if (/^foto_[0-9a-f]+\.jpg$/.test(f) && !keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* kullanımda */ } }
        const rural = items.filter(x => x.group === 'kirsal').length, near = items.filter(x => x.group === 'yakin').length;
        this.logger.success('AMBIENT', `🏙️ "${city}" için ${items.length} fotoğraf alındı (${items.length - rural - near} şehir, ${near} yakındaki yerlerden, ${rural} köy / kırsal; Wikimedia Commons; ${downloaded} yeni indirildi).`);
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

module.exports = { CityPhotos, pick, plain, niceTitle, slug, searches, fold, sameKey, cityPattern, turkeyPattern, placeList, placePattern, placeQueries, placeCategories };
