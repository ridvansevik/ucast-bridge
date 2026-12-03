/**
 * CityPhotos — boşta ekran için şehrin fotoğrafları (Wikimedia Commons, anahtarsız, özgür lisanslı).
 *
 * Şehir adıyla Commons'ta aranır; yatay, büyük, JPEG fotoğraflar arasından manzara / sahil / kale gibi
 * adlar ve Commons'un "kaliteli / seçkin" işaretli olanları öne alınır; harita, bayrak, otel içi,
 * yemek gibi şehri anlatmayanlar elenir. Seçilenlerin 1920 px genişliğindeki hali indirilip
 * veri/gecici/ambient/sehir/<şehir>/ içinde saklanır; liste haftada bir yenilenir.
 *
 * Fotoğraflar CC BY / CC BY-SA gibi lisanslarla paylaşılır: ekranda fotoğrafçının adı ve lisans
 * gösterilmelidir. Her fotoğrafın bu bilgisi `credit` olarak döner.
 */
const fs = require('fs');
const path = require('path');

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'SunGateCast/1.0 (ambient screen)';
const WEEK = 7 * 24 * 3600 * 1000;

/** Kelime listesi → düzenli ifade. \b Türkçe harfleri (ç, ş, ö…) harf saymaz: sınır Unicode harfe göre */
function words(list) {
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${list})`, 'iu');
}

// Şehri anlatmayan ya da ekranda kötü duranlar (kelime başı yeter: "otel", "otelin", "hotels")
const EXCLUDE = words('map|karte|harita|plan|flag|bayrak|logo|coat of arms|arma|diagram|chart|grafik|graph|stamp|pul\\b|document|belge|banknote|scan|poster|afi[sş]|men[uü]|lobby|lobi|room|oda\\b|hotel|otel|restaurant|restoran|food|yemek|[cç]orba|soup|chocolate|kahvalt|breakfast|selfie|portrait|portre|interior|i[cç]mekan|sign\\b|tabela|ticket|bilet|deve|camel|cat\\b|cats\\b|kedi|dog\\b|dogs\\b|k[oö]pek|car\\b|cars\\b|araba|bus\\b|otob[uü]s|train\\b|tren\\b');
// Manzarayı anlatan adlar öne alınır
const BOOST = words('panorama|view|manzara|g[oö]r[uü]n[uü]m|sunset|sunrise|g[uü]n ?bat|g[uü]n ?do[gğ]|coast|sahil|kordon|beach|plaj|bridge|k[oö]pr[uü]|castle|kale|harbou?r|liman|port\\b|aerial|havadan|skyline|bay\\b|k[oö]rfez|strait|bo[gğ]az|lake|g[oö]l\\b|river|nehir|mountain|da[gğ]|night|gece|old town|[cç]ar[sş][iı]|square|meydan|mosque|cami|clock tower|saat kulesi|lighthouse|fener');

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
 * @returns {Array<{ title, url, credit, score }>}
 */
function pick(pages, max = 15) {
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
        let score = 0;
        const assess = String((m.Assessments && m.Assessments.value) || '');
        if (/featured/.test(assess)) score += 6;
        if (/quality|valued/.test(assess)) score += 4;
        if (BOOST.test(name)) score += 3;
        if (BOOST.test(desc.slice(0, 200))) score += 1;
        if (i.width >= 3000) score += 1;
        if (typeof p.index === 'number') score -= p.index / 40; // aramanın kendi sırası da önemli
        const artist = plain(m.Artist && m.Artist.value).slice(0, 60);
        const credit = [name.slice(0, 70), artist ? `Foto: ${artist}` : '', license, 'Wikimedia Commons'].filter(Boolean).join('  ·  ');
        out.push({ title: name, url: i.thumburl, credit, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, max);
}

/** Klasör adı için şehir: "Çanakkale" → "canakkale" */
function slug(city) {
    const map = { ç: 'c', ğ: 'g', ı: 'i', i̇: 'i', ö: 'o', ş: 's', ü: 'u' };
    return String(city).toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => map[c] || c)
        .normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'sehir';
}

class CityPhotos {
    /**
     * @param {{ dir: string, fetchJson?: Function, fetchBuffer?: Function, now?: () => number, logger?: object, max?: number }} deps
     */
    constructor(deps) {
        Object.assign(this, { fetchJson: defaultFetchJson, fetchBuffer: defaultFetchBuffer, now: Date.now, logger: console, max: 15 }, deps);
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
            return meta.city !== city || this.now() - meta.at > WEEK;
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
        await Promise.race([job, new Promise(r => setTimeout(r, waitMs))]);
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

    async _refresh(city) {
        const params = {
            action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrsearch: `${city} filetype:bitmap`,
            gsrnamespace: '6', gsrlimit: '100', prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '1920',
            iiextmetadatafilter: 'Artist|LicenseShortName|ImageDescription|Assessments'
        };
        const url = `${API}?${new URLSearchParams(params)}`;
        const res = await this.fetchJson(url);
        const chosen = pick(res && res.query && res.query.pages, this.max);
        if (!chosen.length) { this.logger.info('AMBIENT', `"${city}" için uygun fotoğraf bulunamadı.`); return; }
        const dir = this.folder(city);
        fs.mkdirSync(dir, { recursive: true });
        const items = [];
        const save = () => {
            const tmp = path.join(dir, 'liste.json.tmp');
            fs.writeFileSync(tmp, JSON.stringify({ city, at: this.now(), items }, null, 1));
            fs.renameSync(tmp, path.join(dir, 'liste.json'));
        };
        for (let n = 0; n < chosen.length; n++) {
            const c = chosen[n];
            const file = `foto_${String(n + 1).padStart(2, '0')}.jpg`;
            try {
                const buf = await this.fetchBuffer(c.url);
                if (!buf || buf.length < 20000) continue; // bozuk / çok küçük
                fs.writeFileSync(path.join(dir, file), buf);
                items.push({ file, credit: c.credit, source: c.url });
                save(); // inenler hemen kullanılabilsin
            } catch (e) { /* bu fotoğraf atlanır */ }
        }
        // Artık listede olmayan eski dosyalar
        const keep = new Set(items.map(x => x.file));
        for (const f of fs.readdirSync(dir)) if (/^foto_\d+\.jpg$/.test(f) && !keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* kullanımda */ } }
        this.logger.success('AMBIENT', `🏙️ "${city}" için ${items.length} fotoğraf alındı (Wikimedia Commons).`);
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

module.exports = { CityPhotos, pick, plain, niceTitle, slug };
