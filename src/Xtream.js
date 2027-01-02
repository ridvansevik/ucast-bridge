/**
 * Xtream — Xtream Codes uyumlu IPTV sunucuları (player_api.php).
 *
 * Düz M3U yerine sunucu + kullanıcı adı + şifre ile:
 *   • Canlı kanallar (kategorili, rehber kimliği, geriye dönük izleme/catch-up bilgisiyle)
 *   • Filmler (VOD: afiş, puan, yıl, dosya biçimi)
 *   • Diziler (sezon → bölüm)
 *   • Rehber: sunucunun kendi XMLTV'si (xmltv.php)
 *   • Geriye dönük izleme: /timeshift/… adresi (kanal arşivi açıksa)
 *
 * Hesap bilgileri xtream-account.json'da tutulur (git'e girmez); şifre panele geri gönderilmez.
 */
const JsonFile = require('./JsonFile');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const LIST_CACHE_MS = 10 * 60 * 1000;
const MAX_JSON = 120 * 1048576; // büyük sağlayıcıların film listesi onlarca MB olabiliyor

class XtreamError extends Error {
    constructor(code, message, hint) { super(message); this.code = code; this.hint = hint; }
}

/**
 * Kullanıcının yapıştırdığı her biçimi çözer:
 *   "http://host:8080", "host:8080", "http://host:8080/player_api.php?username=a&password=b",
 *   "http://host:8080/get.php?username=a&password=b&type=m3u_plus" (M3U linki)
 * @returns {{ host: string, username?: string, password?: string } | null}
 */
function parseHost(input) {
    let s = String(input || '').trim();
    if (!s) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) return null; // ftp://, rtsp:// …
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    let u;
    try { u = new URL(s); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
    const out = { host: `${u.protocol}//${u.host}` };
    const user = u.searchParams.get('username'), pass = u.searchParams.get('password');
    if (user) out.username = user;
    if (pass) out.password = pass;
    return out;
}

/** Sayı mı? (Xtream bazı alanları "1"/"0" metin, bazen sayı gönderir) */
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const str = (v, max = 300) => (v === null || v === undefined ? '' : String(v)).slice(0, max);
const httpOrEmpty = (v) => /^https?:\/\//i.test(String(v || '')) ? String(v).slice(0, 1000) : '';
const ext = (v, def) => /^[a-z0-9]{2,5}$/i.test(String(v || '')) ? String(v).toLowerCase() : def;

class XtreamClient {
    /**
     * @param {{ host: string, username: string, password: string }} acc
     * @param {{ fetchImpl?: Function, liveFormat?: 'ts'|'m3u8' }} [opts]
     */
    constructor(acc, { fetchImpl = (...a) => fetch(...a), liveFormat = 'ts' } = {}) {
        this.host = String(acc.host).replace(/\/+$/, '');
        this.username = String(acc.username);
        this.password = String(acc.password);
        this.fetch = fetchImpl;
        this.liveFormat = acc.liveFormat === 'm3u8' || acc.liveFormat === 'ts' ? acc.liveFormat : liveFormat; // hesapta yazılıysa o
        this.cache = new Map(); // anahtar → { at, data }
        this._shaped = new WeakMap(); // sunucunun listesi → { names, list }
    }

    _creds() { return `${encodeURIComponent(this.username)}/${encodeURIComponent(this.password)}`; }

    async _api(params = {}, { cacheKey = null, timeout = 30000 } = {}) {
        if (cacheKey) {
            const hit = this.cache.get(cacheKey);
            if (hit && Date.now() - hit.at < LIST_CACHE_MS) return hit.data;
        }
        const q = new URLSearchParams({ username: this.username, password: this.password, ...params });
        let res;
        try {
            res = await this.fetch(`${this.host}/player_api.php?${q}`, { signal: AbortSignal.timeout(timeout), redirect: 'follow', headers: { 'User-Agent': UA, Accept: 'application/json' } });
        } catch (e) {
            throw new XtreamError('XTREAM_UNREACHABLE', `IPTV sunucusuna ulaşılamadı: ${e.name === 'TimeoutError' ? 'zaman aşımı' : e.message}`, 'Sunucu adresini ve portunu kontrol edin (ör. http://sunucu.com:8080).');
        }
        if (res.status === 401 || res.status === 403) throw new XtreamError('XTREAM_AUTH', 'Kullanıcı adı veya şifre kabul edilmedi.', 'Bilgileri sağlayıcınızın verdiği gibi yazın; aboneliğin süresi dolmuş olabilir.');
        if (!res.ok) throw new XtreamError('XTREAM_HTTP', `IPTV sunucusu HTTP ${res.status} döndürdü.`, 'Adres Xtream Codes uyumlu olmayabilir.');
        const len = Number(res.headers && res.headers.get && res.headers.get('content-length')) || 0;
        if (len > MAX_JSON) throw new XtreamError('XTREAM_TOO_BIG', 'Liste çok büyük.');
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch (e) {
            throw new XtreamError('XTREAM_INVALID', 'Sunucunun cevabı Xtream Codes biçiminde değil.', /<html/i.test(text.slice(0, 500)) ? 'Bir web sayfası döndü: adres yanlış olabilir.' : 'Adresi kontrol edin.');
        }
        if (cacheKey) {
            this.cache.set(cacheKey, { at: Date.now(), data });
            while (this.cache.size > 40) this.cache.delete(this.cache.keys().next().value);
        }
        return data;
    }

    /** Giriş + hesap bilgisi (abonelik bitişi, bağlantı sınırı) */
    async info() {
        const d = await this._api({}, { timeout: 20000 });
        const u = d && d.user_info;
        if (!u || typeof u !== 'object') throw new XtreamError('XTREAM_INVALID', 'Sunucu hesap bilgisi döndürmedi.', 'Adres Xtream Codes uyumlu olmayabilir.');
        if (num(u.auth) !== 1) throw new XtreamError('XTREAM_AUTH', 'Kullanıcı adı veya şifre kabul edilmedi.', 'Bilgileri sağlayıcınızın verdiği gibi yazın; aboneliğin süresi dolmuş olabilir.');
        const s = d.server_info || {};
        return {
            status: str(u.status, 40),
            expiresAt: num(u.exp_date) ? num(u.exp_date) * 1000 : 0,
            maxConnections: num(u.max_connections),
            activeConnections: num(u.active_cons),
            trial: num(u.is_trial) === 1,
            formats: Array.isArray(u.allowed_output_formats) ? u.allowed_output_formats.map(x => str(x, 10)) : [],
            timezone: str(s.timezone, 60)
        };
    }

    async categories(type) {
        const action = { live: 'get_live_categories', vod: 'get_vod_categories', series: 'get_series_categories' }[type];
        if (!action) throw new XtreamError('BAD_INPUT', 'Bilinmeyen tür.');
        const d = await this._api({ action }, { cacheKey: action });
        return (Array.isArray(d) ? d : []).map(c => ({ id: str(c.category_id, 40), name: str(c.category_name, 120) || 'Kategori' }));
    }

    /** Kategori adlarına göre (kimlik → ad) */
    async _catNames(type) {
        const m = new Map();
        try { for (const c of await this.categories(type)) m.set(c.id, c.name); } catch (e) { /* adlar olmadan da çalışır */ }
        return m;
    }

    /**
     * Listeyi panelin biçimine bir kez çevirir. On binlerce filmlik listede her sayfa ve her arama harfi
     * bütün listeyi baştan çeviriyordu. Dönen dizi ortaktır: değiştirilmemeli (sıralamadan önce kopyalanır).
     */
    _shape(d, cats, make) {
        if (!Array.isArray(d)) return [];
        const names = JSON.stringify([...cats]); // kategori adları sonradan geldiyse yeniden çevrilir
        const hit = this._shaped.get(d);
        if (hit && hit.names === names) return hit.list;
        const list = make(d);
        this._shaped.set(d, { names, list });
        return list;
    }

    liveUrl(id) { return `${this.host}/live/${this._creds()}/${encodeURIComponent(id)}.${this.liveFormat}`; }
    movieUrl(id, extension) { return `${this.host}/movie/${this._creds()}/${encodeURIComponent(id)}.${ext(extension, 'mp4')}`; }
    episodeUrl(id, extension) { return `${this.host}/series/${this._creds()}/${encodeURIComponent(id)}.${ext(extension, 'mp4')}`; }
    xmltvUrl() { return `${this.host}/xmltv.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}`; }

    /**
     * Geriye dönük izleme adresi (kanalın arşivi açıksa). Sağlayıcının saat dilimindeki başlangıç
     * istenir; çoğu sunucu sunucu saatini kullanır, bu yüzden timezone verilirse ona göre yazılır.
     */
    timeshiftUrl(id, startMs, minutes, timezone = '') {
        const d = new Date(startMs);
        let parts;
        try {
            const f = new Intl.DateTimeFormat('en-GB', { timeZone: timezone || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
            parts = Object.fromEntries(f.formatToParts(d).map(p => [p.type, p.value]));
        } catch (e) {
            const p = (n) => String(n).padStart(2, '0');
            parts = { year: d.getFullYear(), month: p(d.getMonth() + 1), day: p(d.getDate()), hour: p(d.getHours()), minute: p(d.getMinutes()) };
        }
        const stamp = `${parts.year}-${parts.month}-${parts.day}:${parts.hour}-${parts.minute}`;
        return `${this.host}/timeshift/${this._creds()}/${Math.max(1, Math.round(minutes))}/${stamp}/${encodeURIComponent(id)}.ts`;
    }

    async live(categoryId = '') {
        const cats = await this._catNames('live');
        const params = { action: 'get_live_streams', ...(categoryId ? { category_id: categoryId } : {}) };
        const d = await this._api(params, { cacheKey: `live:${categoryId}` });
        return this._shape(d, cats, (raw) => raw.filter(c => c && c.stream_id !== undefined).map(c => {
            const id = str(c.stream_id, 40);
            const archive = num(c.tv_archive) === 1 ? Math.max(1, num(c.tv_archive_duration)) : 0;
            return {
                kind: 'live', id, name: str(c.name, 160) || 'Kanal',
                logo: httpOrEmpty(c.stream_icon) || null,
                tvgId: str(c.epg_channel_id, 120) || undefined,
                group: cats.get(str(c.category_id, 40)) || 'Diğer',
                catchupDays: archive,
                url: this.liveUrl(id)
            };
        }));
    }

    async vod(categoryId = '') {
        const cats = await this._catNames('vod');
        const params = { action: 'get_vod_streams', ...(categoryId ? { category_id: categoryId } : {}) };
        const d = await this._api(params, { cacheKey: `vod:${categoryId}`, timeout: 60000 });
        return this._shape(d, cats, (raw) => raw.filter(v => v && v.stream_id !== undefined).map(v => {
            const id = str(v.stream_id, 40);
            const name = str(v.name, 200) || 'Film';
            return {
                kind: 'vod', id, name,
                poster: httpOrEmpty(v.stream_icon) || null,
                rating: Math.round(num(v.rating_5based) * 2 * 10) / 10 || num(v.rating) || 0,
                year: num(v.year) || num((/\((19|20)\d{2}\)/.exec(name) || [''])[0].replace(/\D/g, '')) || 0,
                group: cats.get(str(v.category_id, 40)) || 'Diğer',
                added: num(v.added) * 1000,
                url: this.movieUrl(id, v.container_extension)
            };
        }));
    }

    async series(categoryId = '') {
        const cats = await this._catNames('series');
        const params = { action: 'get_series', ...(categoryId ? { category_id: categoryId } : {}) };
        const d = await this._api(params, { cacheKey: `series:${categoryId}`, timeout: 60000 });
        return this._shape(d, cats, (raw) => raw.filter(s => s && s.series_id !== undefined).map(s => ({
            kind: 'series', id: str(s.series_id, 40), name: str(s.name, 200) || 'Dizi',
            poster: httpOrEmpty(s.cover) || null,
            plot: str(s.plot, 600),
            rating: Math.round(num(s.rating_5based) * 2 * 10) / 10 || num(s.rating) || 0,
            year: num(String(s.releaseDate || s.release_date || '').slice(0, 4)) || 0,
            genre: str(s.genre, 120),
            group: cats.get(str(s.category_id, 40)) || 'Diğer',
            added: num(s.last_modified) * 1000
        })));
    }

    /** Dizinin sezonları ve bölümleri */
    async seriesInfo(seriesId) {
        const d = await this._api({ action: 'get_series_info', series_id: seriesId }, { cacheKey: `si:${seriesId}` });
        const info = (d && d.info) || {};
        const eps = (d && d.episodes) || {};
        const seasons = [];
        for (const [key, list] of Object.entries(eps)) {
            if (!Array.isArray(list)) continue;
            const season = num(key) || num(list[0] && list[0].season) || 0;
            seasons.push({
                season,
                episodes: list.map(e => {
                    const id = str(e.id, 40);
                    const ei = e.info || {};
                    return {
                        id, season, episode: num(e.episode_num),
                        title: str(e.title, 200) || `Bölüm ${num(e.episode_num)}`,
                        plot: str(ei.plot, 600),
                        durationSec: num(ei.duration_secs) || 0,
                        image: httpOrEmpty(ei.movie_image) || null,
                        url: this.episodeUrl(id, e.container_extension)
                    };
                }).sort((a, b) => a.episode - b.episode)
            });
        }
        seasons.sort((a, b) => a.season - b.season);
        return {
            id: str(seriesId, 40), name: str(info.name, 200), plot: str(info.plot, 1200),
            poster: httpOrEmpty(info.cover) || null, genre: str(info.genre, 160),
            year: num(String(info.releaseDate || '').slice(0, 4)) || 0,
            rating: Math.round(num(info.rating_5based) * 2 * 10) / 10 || num(info.rating) || 0,
            seasons
        };
    }

    /** Filmin ayrıntısı: konu, süre (TV'ye baştan tam uzunluk verilebilsin) */
    async vodInfo(vodId) {
        const d = await this._api({ action: 'get_vod_info', vod_id: vodId }, { cacheKey: `vi:${vodId}` });
        const i = (d && d.info) || {};
        return {
            plot: str(i.plot || i.description, 1200), genre: str(i.genre, 160), director: str(i.director, 160), cast: str(i.cast || i.actors, 300),
            durationSec: num(i.duration_secs) || 0, poster: httpOrEmpty(i.movie_image || i.cover_big) || null
        };
    }
}

// ─── Hesap kaydı ───
class XtreamStore {
    constructor(file = require('./Paths').data('xtream-account.json')) { this.file = file; this.acc = null; this.load(); }
    load() {
        try {
            const d = JsonFile.read(this.file);
            if (d && d.host && d.username && typeof d.password === 'string') this.acc = { host: d.host, username: d.username, password: d.password, liveFormat: d.liveFormat === 'm3u8' ? 'm3u8' : 'ts' };
        } catch (e) { this.acc = null; }
    }
    save(acc) {
        this.acc = acc;
        JsonFile.write(this.file, acc);
    }
    clear() { this.acc = null; JsonFile.remove(this.file); /* hesap bilgisi yedekte de kalmasın */ }
    /** Panelde gösterilecek hali (şifresiz) */
    view() { return this.acc ? { host: this.acc.host, username: this.acc.username, liveFormat: this.acc.liveFormat } : null; }
}

module.exports = { XtreamClient, XtreamStore, XtreamError, parseHost };
