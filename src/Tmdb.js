/**
 * Tmdb — The Movie Database (themoviedb.org) istemcisi ve dosya adından film tanıma.
 *
 * Ücretsiz bir TMDB API anahtarı gerekir (Ayarlar → API). Hem v3 "API anahtarı" (32 harf)
 * hem v4 "API Okuma Erişim Jetonu" (eyJ… ile başlar) kabul edilir.
 * TMDB'ye sadece film adı / yılı ve film numaraları gider; dosya yolu, izleme geçmişi gitmez.
 *
 * Eşleşmeler ve film ayrıntıları tmdb-cache.json'da saklanır (her açılışta yeniden sorulmasın).
 */

const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');
const { norm } = require('./SceneSearch');

const BASE = process.env.SUNGATE_TMDB_BASE || 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';
const CACHE_FILE = path.join(__dirname, '..', 'tmdb-cache.json');
const MATCH_TTL = 60 * 24 * 3600 * 1000;    // eşleşme 60 gün geçerli (bulunamayan: 7 gün)
const MISS_TTL = 7 * 24 * 3600 * 1000;
const DETAIL_TTL = 30 * 24 * 3600 * 1000;
const MEMO_TTL = 6 * 3600 * 1000;           // arama / öneri listeleri (bellekte)

/** TMDB tür numaraları → Türkçe adlar (film ve dizi) */
const GENRES = {
    28: 'Aksiyon', 12: 'Macera', 16: 'Animasyon', 35: 'Komedi', 80: 'Suç', 99: 'Belgesel', 18: 'Dram',
    10751: 'Aile', 14: 'Fantastik', 36: 'Tarih', 27: 'Korku', 10402: 'Müzik', 9648: 'Gizem',
    10749: 'Romantik', 878: 'Bilim Kurgu', 10770: 'TV Filmi', 53: 'Gerilim', 10752: 'Savaş', 37: 'Western',
    10759: 'Aksiyon & Macera', 10762: 'Çocuk', 10763: 'Haber', 10764: 'Gerçeklik', 10765: 'Bilim Kurgu & Fantastik',
    10766: 'Pembe Dizi', 10767: 'Talk Show', 10768: 'Savaş & Politik'
};

// ── Dosya adından film/dizi adı ──
// Bazı sitelerden inen dosyalarda ad "Küçük Kadınlar izle _ OrnekFilm _ Film izle" gibidir;
// torrent adlarında "Interstellar.2014.1080p.BluRay.x264". İkisinden de asıl ad ve yıl çıkarılır.
const JUNK = /\b(izle|full ?hd|hd ?film|film ?izle|t[üu]rk[çc]e|dublaj|altyaz[ıi]l[ıi]|altyaz[ıi]|1080p|720p|480p|2160p|4k|uhd|hdr|bluray|blu-ray|brrip|bdrip|web-?dl|webrip|hdrip|dvdrip|dvdscr|hdtv|x264|x265|h\.?264|h\.?265|hevc|10bit|aac|ac3|dts|ddp?5\.?1|extended|unrated|remastered|proper|repack|multi|dual)\b/i;

// Başa eklenmiş site adı: içinde "dizi" ya da "film" geçen bitişik tek kelime (ör. "OrnekDizi") ya da alan adı
// (ör. "ornek.com"). Belirli site adları tutulmaz; kural geneldir.
const SITE_PREFIX = /^\s*(?:[a-zçğıöşü]*(?:dizi|film)[a-zçğıöşü]+|[a-zçğıöşü]+(?:dizi|film)|[a-z0-9-]+\.(?:com|net|org|tv|io|co|xyz|top|club|live|me|site))\b[\s._-]+(?=\S)/i;

/**
 * @param {string} file - dosya yolu ya da başlık
 * @returns {{ title: string, alt: string, year: number, season: number, episode: number, type: 'movie'|'tv' }}
 */
function parseName(file) {
    let base = path.basename(String(file || '')).replace(/\.(mp4|m4v|mkv|avi|ts|mov|wmv|flv|webm|mpe?g)$/i, '');
    let season = 0, episode = 0, type = 'movie';
    const ep = /^(.*?)[\s._-]*\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i.exec(base)
        || /^(.*?)[\s._-]+(\d{1,2})x(\d{2})\b/i.exec(base)
        || /^(.*?)[\s._-]+(\d{1,2})\.?\s*sezon[\s._-]*(\d{1,3})\.?\s*b[öo]l[üu]m/i.exec(base);
    const ep1 = !ep && /^(.*?)[\s._-]+(\d{1,4})\.?\s*b[öo]l[üu]m\b/i.exec(base); // sezonsuz: "30 Dakikada Bahar 57. Bölüm"
    if (ep && ep[1].trim()) { base = ep[1]; season = Number(ep[2]); episode = Number(ep[3]); type = 'tv'; }
    else if (ep1 && ep1[1].trim()) { base = ep1[1]; season = 1; episode = Number(ep1[2]); type = 'tv'; }
    // Site adları ayraçla eklenir: "Ad izle _ Site _ Film izle", "Ad - Site"
    base = base.split(/\s+[-_|–]\s+/)[0];
    // Başa eklenen site adı: "OrnekDizi Mr. Robot 1.Sezon 1.Bölüm izle"
    base = base.replace(SITE_PREFIX, '');
    base = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Çöp kelimeden sonrası atılır
    const j = JUNK.exec(base);
    if (j && j.index > 0) base = base.slice(0, j.index);
    // Yıl: başta olmayan son yıl (ör. "2001 A Space Odyssey 1968" → 1968)
    let year = 0;
    const years = [...base.matchAll(/[([]?\b(19[2-9]\d|20[0-4]\d)\b[)\]]?/g)].filter(m => m.index > 0);
    if (years.length) {
        const m = years[years.length - 1];
        year = Number(m[1]);
        base = base.slice(0, m.index);
    }
    // Parantez içi: ya aynı ad ("Apex (Apex)") ya da diğer dildeki adı ("Küçük Kadınlar (Little Women)")
    let alt = '';
    base = base.replace(/[([]([^)\]]*)[)\]]/g, (_, inner) => { if (!alt && inner.trim()) alt = inner.trim(); return ' '; });
    const title = base.replace(/[\s\-–:,]+$/g, '').replace(/^[\s\-–:,]+/, '').replace(/\s+/g, ' ').trim();
    if (alt && norm(alt) === norm(title)) alt = '';
    return { title: title || alt, alt: title ? alt : '', year, season, episode, type };
}

/** Başlık benzerliği: 3 = aynı, 2 = biri diğerini içeriyor, 0 = farklı */
function titleScore(q, ...names) {
    const a = norm(q);
    if (!a) return 0;
    let best = 0;
    for (const n of names) {
        const b = norm(n || '');
        if (!b) continue;
        if (a === b) return 3;
        if ((b.startsWith(a + ' ') || b.endsWith(' ' + a) || a.startsWith(b + ' ')) && Math.min(a.length, b.length) >= 4) best = Math.max(best, 2);
    }
    return best;
}

function yearOf(m) { return Number(String(m.release_date || m.first_air_date || '').slice(0, 4)) || 0; }

/** TMDB kaydını panelin kullandığı sade biçime çevirir */
function slim(m, type) {
    if (!m) return null;
    type = type || m.media_type || (m.first_air_date !== undefined || m.name !== undefined ? 'tv' : 'movie');
    const genreIds = m.genre_ids || (m.genres || []).map(g => g.id);
    return {
        id: m.id, type,
        title: m.title || m.name || '',
        originalTitle: m.original_title || m.original_name || '',
        year: yearOf(m),
        poster: m.poster_path ? IMG + 'w342' + m.poster_path : '',
        backdrop: m.backdrop_path ? IMG + 'w780' + m.backdrop_path : '',
        rating: Math.round((Number(m.vote_average) || 0) * 10) / 10,
        votes: Number(m.vote_count) || 0,
        popularity: Number(m.popularity) || 0,
        overview: String(m.overview || ''),
        genreIds,
        genres: (m.genres && m.genres.length ? m.genres.map(g => g.name) : genreIds.map(id => GENRES[id]).filter(Boolean)),
        lang: m.original_language || ''
    };
}

class TmdbError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

class Tmdb {
    /**
     * @param {{ key: () => string, fetchImpl?: typeof fetch, cacheFile?: string|null }} opts
     */
    constructor({ key, fetchImpl, cacheFile = CACHE_FILE } = {}) {
        this.keyFn = key || (() => '');
        this.fetch = fetchImpl || ((...a) => fetch(...a));
        this.cacheFile = cacheFile;
        this.memo = new Map();
        this.cache = { v: 1, matches: {}, details: {} };
        this._saveTimer = null;
        this.load();
    }

    configured() { return !!String(this.keyFn() || '').trim(); }

    load() {
        if (!this.cacheFile) return;
        try {
            if (!fs.existsSync(this.cacheFile)) return;
            const d = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
            if (d && d.v === 1) this.cache = { v: 1, matches: d.matches || {}, details: d.details || {} };
        } catch (e) { Logger.warn('TMDB', `tmdb-cache.json okunamadı: ${e.message}`); }
    }

    _save() {
        if (!this.cacheFile || this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            try {
                const tmp = this.cacheFile + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify(this.cache), 'utf8');
                fs.renameSync(tmp, this.cacheFile);
            } catch (e) { Logger.warn('TMDB', `tmdb-cache.json yazılamadı: ${e.message}`); }
        }, 1500);
        if (this._saveTimer.unref) this._saveTimer.unref();
    }

    /** TMDB'ye GET; sonuç bellekte 6 saat tutulur */
    async get(pathname, params = {}, { memo = true } = {}) {
        const key = String(this.keyFn() || '').trim();
        if (!key) throw new TmdbError('TMDB_NO_KEY', 'TMDB API anahtarı girilmemiş.');
        const url = new URL(BASE + pathname);
        for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
        const memoKey = url.toString();
        const hit = memo && this.memo.get(memoKey);
        if (hit && Date.now() - hit.at < MEMO_TTL) return hit.data;
        const headers = { Accept: 'application/json' };
        if (/^eyJ/.test(key)) headers.Authorization = `Bearer ${key}`;
        else url.searchParams.set('api_key', key);
        let res;
        for (let attempt = 0; ; attempt++) {
            try {
                res = await this.fetch(url.toString(), { headers, signal: AbortSignal.timeout(12000) });
            } catch (e) {
                throw new TmdbError('TMDB_UNREACHABLE', `TMDB'ye ulaşılamadı (${e.message}).`);
            }
            if (res.status === 429 && attempt < 2) { await new Promise(r => setTimeout(r, 1200)); continue; }
            break;
        }
        if (res.status === 401) throw new TmdbError('TMDB_BAD_KEY', 'TMDB API anahtarı geçersiz.');
        if (res.status === 404) throw new TmdbError('TMDB_NOT_FOUND', 'TMDB\'de bulunamadı.');
        if (!res.ok) throw new TmdbError('TMDB_FAILED', `TMDB yanıt vermedi (HTTP ${res.status}).`);
        const data = await res.json();
        if (memo) {
            this.memo.set(memoKey, { at: Date.now(), data });
            if (this.memo.size > 500) this.memo.delete(this.memo.keys().next().value);
        }
        return data;
    }

    /** Anahtar çalışıyor mu? */
    async check() {
        await this.get('/authentication', {}, { memo: false });
        return true;
    }

    /**
     * Ad (ve varsa yıl / süre) ile filmi ya da diziyi bulur. Emin olunamazsa null.
     * @param {{ title: string, alt?: string, year?: number, type?: 'movie'|'tv', duration?: number }} q
     */
    async match(q) {
        const title = String(q.title || '').trim();
        if (!title) return null;
        const type = q.type === 'tv' ? 'tv' : 'movie';
        const ck = `${type}|${norm(title)}|${q.year || ''}`;
        const c = this.cache.matches[ck];
        if (c && Date.now() - c.at < (c.id ? MATCH_TTL : MISS_TTL)) {
            return c.id ? this.details(c.type, c.id).catch(() => null) : null;
        }
        let best = null;
        for (const name of [title, q.alt].filter(Boolean)) {
            for (const year of q.year ? [q.year, 0] : [0]) {
                const params = { query: name, language: 'tr-TR', include_adult: 'false' };
                if (year) params[type === 'tv' ? 'first_air_date_year' : 'year'] = year;
                const data = await this.get(`/search/${type}`, params);
                const scored = (data.results || []).slice(0, 10).map(m => {
                    const t = titleScore(name, m.title || m.name, m.original_title || m.original_name);
                    const y = yearOf(m), yd = q.year && y ? Math.abs(q.year - y) : 99;
                    return { m, t, score: t * 10 + (yd === 0 ? 5 : yd === 1 ? 3 : 0) + Math.min(4, Math.log10(1 + (m.vote_count || 0))) };
                }).filter(s => s.t > 0).sort((a, b) => b.score - a.score);
                if (scored.length) {
                    // Aynı adlı birden çok film ("Küçük Kadınlar" 1933/1994/2019): süre biliniyorsa süresi tutan seçilir
                    if (q.duration > 0 && type === 'movie' && !q.year) {
                        const same = scored.filter(s => s.t === scored[0].t).slice(0, 4);
                        if (same.length > 1) {
                            const mins = q.duration / 60;
                            let pick = null, bestDiff = 12;
                            for (const s of same) {
                                const d = await this.details('movie', s.m.id).catch(() => null);
                                if (d && d.runtime && Math.abs(d.runtime - mins) < bestDiff) { bestDiff = Math.abs(d.runtime - mins); pick = s; }
                            }
                            if (pick) { best = pick.m; break; }
                        }
                    }
                    best = scored[0].m;
                    break;
                }
            }
            if (best) break;
        }
        this.cache.matches[ck] = best ? { type, id: best.id, at: Date.now() } : { id: 0, at: Date.now() };
        this._save();
        return best ? this.details(type, best.id).catch(() => slim(best, type)) : null;
    }

    /** Eşleşmeyi elle bozar ("Bu film değil") */
    forget(q) {
        const type = q.type === 'tv' ? 'tv' : 'movie';
        this.cache.matches[`${type}|${norm(q.title)}|${q.year || ''}`] = { id: 0, at: Date.now(), manual: true };
        this._save();
    }

    /** Ayrıntı: süre, türler, fragman (YouTube), Türkiye'de nerede izlenir, öneriler */
    async details(type, id) {
        type = type === 'tv' ? 'tv' : 'movie';
        id = Number(id);
        if (!Number.isInteger(id) || id <= 0) throw new TmdbError('BAD_INPUT', 'Geçersiz film numarası.');
        const ck = `${type}:${id}`;
        const c = this.cache.details[ck];
        if (c && Date.now() - c.at < DETAIL_TTL) return c.data;
        const m = await this.get(`/${type}/${id}`, {
            language: 'tr-TR', append_to_response: 'videos,watch/providers,recommendations', include_video_language: 'tr,en,null'
        }, { memo: false });
        const d = slim(m, type);
        d.runtime = type === 'tv' ? (m.episode_run_time && m.episode_run_time[0]) || 0 : Number(m.runtime) || 0;
        d.seasons = type === 'tv' ? Number(m.number_of_seasons) || 0 : 0;
        const vids = ((m.videos && m.videos.results) || []).filter(v => v.site === 'YouTube' && /Trailer|Teaser/.test(v.type));
        // Önce Türkçe fragman, sonra resmi olan
        vids.sort((a, b) => (b.iso_639_1 === 'tr') - (a.iso_639_1 === 'tr') || (b.official === true) - (a.official === true));
        d.trailer = vids[0] ? { key: vids[0].key, name: vids[0].name, lang: vids[0].iso_639_1 } : null;
        const tr = m['watch/providers'] && m['watch/providers'].results && m['watch/providers'].results.TR;
        d.providers = tr ? [...(tr.flatrate || []), ...(tr.free || []), ...(tr.ads || [])]
            .filter((p, i, a) => a.findIndex(x => x.provider_id === p.provider_id) === i)
            .slice(0, 6).map(p => ({ name: p.provider_name, logo: p.logo_path ? IMG + 'w92' + p.logo_path : '' })) : [];
        d.recs = ((m.recommendations && m.recommendations.results) || []).slice(0, 20).map(r => slim(r, type));
        this.cache.details[ck] = { at: Date.now(), data: d };
        // Önbellek büyümesin: en eski ayrıntılar düşer
        const keys = Object.keys(this.cache.details);
        if (keys.length > 1500) {
            keys.sort((a, b) => this.cache.details[a].at - this.cache.details[b].at).slice(0, keys.length - 1500).forEach(k => delete this.cache.details[k]);
        }
        this._save();
        return d;
    }

    /**
     * Dizinin yayın durumu: son yayınlanan ve sıradaki bölüm. Kalıcı önbelleğe yazılmaz (yeni bölüm
     * çıkınca bilinsin); bellekte 6 saat tutulur.
     * @returns {Promise<{ id: number, title: string, poster: string, backdrop: string, status: string,
     *   last: { season: number, episode: number, airDate: string, name: string }|null, next: object|null }>}
     */
    async airing(id) {
        id = Number(id);
        if (!Number.isInteger(id) || id <= 0) throw new TmdbError('BAD_INPUT', 'Geçersiz dizi numarası.');
        const m = await this.get(`/tv/${id}`, { language: 'tr-TR' });
        const ep = (e) => e && Number(e.season_number) > 0 && Number(e.episode_number) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(e.air_date || ''))
            ? { season: Number(e.season_number), episode: Number(e.episode_number), airDate: e.air_date, name: String(e.name || '') }
            : null;
        const s = slim(m, 'tv');
        return { id, title: s.title, poster: s.poster, backdrop: s.backdrop, status: String(m.status || ''), last: ep(m.last_episode_to_air), next: ep(m.next_episode_to_air) };
    }

    /**
     * Türe / süreye göre keşif ("Bu akşam ne izlesem?")
     * @param {{ genres?: number[], maxRuntime?: number, turkish?: boolean, page?: number }} o
     */
    async discover({ genres = [], maxRuntime = 0, turkish = false, page = 1 } = {}) {
        const params = {
            language: 'tr-TR', sort_by: 'popularity.desc', include_adult: 'false', page: Math.max(1, Math.min(20, page)),
            'vote_count.gte': turkish ? 40 : 300, 'vote_average.gte': 6,
            with_genres: genres.join('|')
        };
        if (maxRuntime) { params['with_runtime.lte'] = maxRuntime; params['with_runtime.gte'] = 60; }
        if (turkish) params.with_original_language = 'tr';
        const data = await this.get('/discover/movie', params);
        return { items: (data.results || []).map(m => slim(m, 'movie')), totalPages: Number(data.total_pages) || 1 };
    }
}

module.exports = { Tmdb, TmdbError, parseName, titleScore, slim, GENRES };
