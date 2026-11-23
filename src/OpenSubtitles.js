/**
 * İnternetten altyazı: OpenSubtitles.com (REST API v1).
 *
 * - Önce dosyanın "parmak izi" (OpenSubtitles hash: boyut + ilk ve son 64 KB) ile aranır; bu tutarsa
 *   altyazı tam o kopyaya göre zamanlanmıştır. Ayrıca dosya adından bulunan film/dizi adıyla aranır.
 * - İndirilen altyazı videonun yanına "<video adı>.<dil>.srt" olarak yazılır (yazılamazsa proje
 *   klasöründeki altyazilar/ klasörüne). Böylece bir dahaki sefere internete gerek kalmaz.
 * - OpenSubtitles'a sadece film/dizi adı, yıl, sezon/bölüm ve dosyanın parmak izi gider; dosya yolu gitmez.
 */
const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');
const { parseName } = require('./Tmdb');
const { norm } = require('./SceneSearch');

const DEFAULT_BASE = 'https://api.opensubtitles.com/api/v1';
const BASE = process.env.SUNGATE_OS_BASE || DEFAULT_BASE;
const UA = 'SunGateCast v1.0';
const FALLBACK_DIR = path.join(__dirname, '..', 'altyazilar');
const LANGS = { tr: 'Türkçe', en: 'İngilizce' };
const SEARCH_TTL = 6 * 3600 * 1000;
const MISS_TTL = 6 * 3600 * 1000;
const TOKEN_TTL = 20 * 3600 * 1000;
const MAX_SUB = 5 * 1048576;

class OsError extends Error {
    constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

/**
 * OpenSubtitles parmak izi: dosya boyutu + ilk ve son 64 KB'ın 64 bit sözcük toplamı (16 hane).
 * @returns {Promise<string|null>} dosya 128 KB'tan küçükse null
 */
async function osHash(file) {
    const CHUNK = 65536;
    const fh = await fs.promises.open(file, 'r');
    try {
        const { size } = await fh.stat();
        if (size < CHUNK * 2) return null;
        const buf = Buffer.alloc(CHUNK * 2);
        await fh.read(buf, 0, CHUNK, 0);
        await fh.read(buf, CHUNK, CHUNK, size - CHUNK);
        const MASK = (1n << 64n) - 1n;
        let h = BigInt(size);
        for (let i = 0; i < buf.length; i += 8) h = (h + buf.readBigUInt64LE(i)) & MASK;
        return h.toString(16).padStart(16, '0');
    } finally { await fh.close(); }
}

const STOP = new Set(['the', 'a', 'of', 'and', 've', 'ile']);
/** Sürüm adı ile dosya adı ne kadar benziyor (0–1): 1080p, WEB-DL, grup adı gibi parçalar zamanlamayı belirler */
function similarity(release, fileName) {
    const toks = (s) => new Set(norm(String(s || '').replace(/\.[a-z0-9]{2,4}$/i, '')).split(/[^a-z0-9]+/).filter(t => t.length > 1 && !STOP.has(t)));
    const a = toks(release), b = toks(fileName);
    if (!a.size || !b.size) return 0;
    let common = 0;
    for (const t of a) if (b.has(t)) common++;
    return common / Math.max(a.size, b.size);
}

/** Arama sonucunu sadeleştirir ve puanlar (saf fonksiyon) */
function rankResults(data, { fileName = '', year = 0, season = 0, episode = 0 } = {}) {
    const out = [];
    for (const d of (data || [])) {
        const a = (d && d.attributes) || {};
        const f = (a.files || [])[0];
        if (!f || !f.file_id) continue;
        const fd = a.feature_details || {};
        // Dizide başka bölümün altyazısı gelmesin
        if (season && fd.season_number && Number(fd.season_number) !== season) continue;
        if (episode && fd.episode_number && Number(fd.episode_number) !== episode) continue;
        const release = a.release || f.file_name || '';
        const sim = similarity(release, fileName);
        const hashMatch = !!a.moviehash_match;
        const machine = !!(a.machine_translated || a.ai_translated);
        const downloads = Number(a.download_count) || 0;
        let score = (hashMatch ? 100 : 0) + sim * 40 + Math.log10(downloads + 1) * 5 + (a.from_trusted ? 5 : 0)
            - (machine ? 30 : 0) - (a.hearing_impaired ? 3 : 0);
        const fy = Number(fd.year) || 0;
        if (year && fy && Math.abs(fy - year) > 1 && !hashMatch) score -= 40;
        out.push({
            fileId: Number(f.file_id), fileName: f.file_name || '', lang: String(a.language || '').toLowerCase(),
            release, downloads, hashMatch, machine, hi: !!a.hearing_impaired, trusted: !!a.from_trusted,
            fps: Number(a.fps) || 0, title: fd.movie_name || fd.title || '', year: fy,
            sim: Math.round(sim * 100) / 100, score: Math.round(score * 10) / 10
        });
    }
    // Aynı dosya iki aramada da gelebilir: tekini tut (parmak izi tutanı)
    const byId = new Map();
    for (const r of out) {
        const prev = byId.get(r.fileId);
        if (!prev || r.score > prev.score) byId.set(r.fileId, r);
    }
    return [...byId.values()].sort((x, y) => y.score - x.score);
}

/** Bu sonuç sorulmadan kullanılacak kadar güvenilir mi? */
function confident(r) {
    return !!r && !r.machine && (r.hashMatch || r.sim >= 0.5);
}

class OpenSubtitles {
    /**
     * @param {{ key: () => string, user?: () => string, pass?: () => string, fetchImpl?: Function, fallbackDir?: string }} opts
     */
    constructor({ key, user = () => '', pass = () => '', fetchImpl, fallbackDir = FALLBACK_DIR } = {}) {
        this.keyFn = key; this.userFn = user; this.passFn = pass;
        this.fetch = fetchImpl || ((...a) => fetch(...a));
        this.fallbackDir = fallbackDir;
        this.base = BASE;
        this.token = null;           // { user, value, at }
        this.memo = new Map();       // arama sonuçları (bellekte)
        this.misses = new Map();     // kendiliğinden bulunamayanlar (aynı dosya için sürekli aranmasın)
        this.quota = null;           // { remaining, resetTime }
    }

    configured() { return !!String(this.keyFn() || '').trim(); }

    async req(method, pathname, { params, body, auth = false, base } = {}) {
        const key = String(this.keyFn() || '').trim();
        if (!key) throw new OsError('OS_NO_KEY', 'OpenSubtitles API anahtarı girilmemiş.');
        const url = new URL((base || this.base) + pathname);
        // API, parametrelerin alfabetik sırada ve küçük harfle gelmesini istiyor (yoksa yönlendirir)
        for (const k of Object.keys(params || {}).sort()) {
            const v = params[k];
            if (v !== undefined && v !== null && v !== '' && v !== 0) url.searchParams.set(k, String(v).toLowerCase());
        }
        const headers = { 'Api-Key': key, 'User-Agent': UA, Accept: 'application/json' };
        if (body) headers['Content-Type'] = 'application/json';
        if (auth && this.token) headers.Authorization = `Bearer ${this.token.value}`;
        let res;
        for (let attempt = 0; ; attempt++) {
            try {
                res = await this.fetch(url.toString(), { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
            } catch (e) {
                throw new OsError('OS_UNREACHABLE', `OpenSubtitles'a ulaşılamadı (${e.message}).`);
            }
            // Saniyede 5 istek sınırı: kısa bekleyip tekrar (indirme hakkı bitti ise tekrar etmez)
            if (res.status === 429 && pathname !== '/download' && attempt < 2) { await new Promise(r => setTimeout(r, 1100)); continue; }
            break;
        }
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 || res.status === 403) {
            if (pathname === '/login') throw new OsError('OS_BAD_LOGIN', 'OpenSubtitles kullanıcı adı veya şifresi yanlış.');
            if (auth && this.token) throw new OsError('OS_TOKEN', 'Oturum süresi doldu.');
            throw new OsError('OS_BAD_KEY', 'OpenSubtitles API anahtarı geçersiz.');
        }
        if (pathname === '/download' && (res.status === 406 || res.status === 429)) {
            this.quota = { remaining: 0, resetTime: data.reset_time || '' };
            throw new OsError('OS_QUOTA', `Bugünkü altyazı indirme hakkın doldu${data.reset_time ? ` (${data.reset_time} sonra yenilenir)` : ''}.`, { resetTime: data.reset_time || '' });
        }
        if (!res.ok) throw new OsError('OS_FAILED', `OpenSubtitles yanıt vermedi (HTTP ${res.status}${data.message ? ': ' + data.message : ''}).`);
        return data;
    }

    /** Kullanıcı adı girildiyse oturum açar (indirme hakkı artar); girilmediyse hiçbir şey yapmaz */
    async login(force = false) {
        const user = String(this.userFn() || '').trim(), pass = String(this.passFn() || '');
        if (!user || !pass) { this.token = null; return null; }
        if (!force && this.token && this.token.user === user && Date.now() - this.token.at < TOKEN_TTL) return this.token;
        const data = await this.req('POST', '/login', { body: { username: user, password: pass }, base: DEFAULT_BASE === this.base ? undefined : this.base });
        if (!data.token) throw new OsError('OS_BAD_LOGIN', 'OpenSubtitles oturum açmadı.');
        this.token = { user, value: data.token, at: Date.now(), allowed: data.user && data.user.allowed_downloads };
        // VIP üyeler başka sunucuya yönlendirilir
        if (data.base_url && this.base === DEFAULT_BASE && /^[a-z0-9.-]+$/i.test(data.base_url)) this.base = `https://${data.base_url}/api/v1`;
        return this.token;
    }

    /** Anahtar (ve varsa kullanıcı adı/şifre) çalışıyor mu? */
    async check() {
        await this.req('GET', '/infos/formats');
        const t = await this.login(true);
        return { loggedIn: !!t, allowed: t ? t.allowed : undefined };
    }

    /**
     * Video için altyazı arar.
     * @param {{ file: string, lang: 'tr'|'en' }} q
     * @returns {Promise<{ items: object[], parsed: object }>}
     */
    async search({ file, lang }) {
        if (!LANGS[lang]) throw new OsError('BAD_INPUT', 'Dil tr veya en olmalı.');
        const st = await fs.promises.stat(file).catch(() => null);
        if (!st || !st.isFile()) throw new OsError('FILE_NOT_FOUND', 'Video bulunamadı.');
        const memoKey = `${file}|${st.size}|${st.mtimeMs}|${lang}`;
        const hit = this.memo.get(memoKey);
        if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.data;

        const parsed = parseName(file);
        const hash = await osHash(file).catch(() => null);
        const common = { languages: lang };
        const ep = parsed.type === 'tv' ? { season_number: parsed.season, episode_number: parsed.episode, type: 'episode' } : { type: 'movie', year: parsed.year };
        const reqs = [];
        if (hash) reqs.push(this.req('GET', '/subtitles', { params: { ...common, moviehash: hash } }));
        if (parsed.title) reqs.push(this.req('GET', '/subtitles', { params: { ...common, ...ep, query: parsed.title } }));
        if (!reqs.length) throw new OsError('BAD_INPUT', 'Dosya adından film adı çıkarılamadı.');
        const results = await Promise.allSettled(reqs);
        const failed = results.filter(r => r.status === 'rejected');
        if (failed.length === results.length) throw failed[0].reason;
        const all = results.filter(r => r.status === 'fulfilled').flatMap(r => r.value.data || []);
        // Parmak izi aramasından gelenler hash tutmuş demektir (API alanı boş bırakabiliyor)
        if (hash && results[0].status === 'fulfilled') for (const d of results[0].value.data || []) if (d.attributes) d.attributes.moviehash_match = true;
        const items = rankResults(all, { fileName: path.basename(file), year: parsed.year, season: parsed.season, episode: parsed.episode })
            .filter(r => !r.lang || r.lang === lang || r.lang.startsWith(lang + '-'))
            .slice(0, 15);
        const data = { items, parsed: { title: parsed.title, year: parsed.year, season: parsed.season, episode: parsed.episode, type: parsed.type }, hash: !!hash };
        this.memo.set(memoKey, { at: Date.now(), data });
        if (this.memo.size > 200) this.memo.delete(this.memo.keys().next().value);
        return data;
    }

    /**
     * Altyazıyı indirip videonun yanına kaydeder.
     * @returns {Promise<{ path: string, name: string, remaining?: number, resetTime?: string }>}
     */
    async download({ fileId, file, lang }) {
        fileId = Number(fileId);
        if (!Number.isInteger(fileId) || fileId <= 0) throw new OsError('BAD_INPUT', 'Altyazı numarası geçersiz.');
        if (!LANGS[lang]) throw new OsError('BAD_INPUT', 'Dil tr veya en olmalı.');
        if (!file || !fs.existsSync(file)) throw new OsError('FILE_NOT_FOUND', 'Video bulunamadı.');
        await this.login().catch(e => { if (e.code === 'OS_BAD_LOGIN') throw e; Logger.warn('SUBS', `Oturum açılamadı, oturumsuz deneniyor: ${e.message}`); });
        let data;
        try {
            data = await this.req('POST', '/download', { body: { file_id: fileId, sub_format: 'srt' }, auth: true });
        } catch (e) {
            if (e.code !== 'OS_TOKEN') throw e;
            await this.login(true);
            data = await this.req('POST', '/download', { body: { file_id: fileId, sub_format: 'srt' }, auth: true });
        }
        if (!data.link) throw new OsError('OS_FAILED', 'OpenSubtitles indirme bağlantısı vermedi.');
        this.quota = { remaining: Number.isFinite(Number(data.remaining)) ? Number(data.remaining) : undefined, resetTime: data.reset_time || '' };
        let res;
        try { res = await this.fetch(data.link, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) }); }
        catch (e) { throw new OsError('OS_UNREACHABLE', `Altyazı dosyası indirilemedi (${e.message}).`); }
        if (!res.ok) throw new OsError('OS_FAILED', `Altyazı dosyası indirilemedi (HTTP ${res.status}).`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > MAX_SUB) throw new OsError('OS_FAILED', 'İndirilen altyazı boş ya da çok büyük.');
        if (!/-->/.test(buf.subarray(0, 4096).toString('latin1'))) throw new OsError('OS_FAILED', 'İndirilen dosya altyazıya benzemiyor.');

        const saved = await this.save(file, lang, fileId, buf);
        Logger.success('SUBS', `💬 ${LANGS[lang]} altyazı indirildi: ${path.basename(saved)}${this.quota.remaining !== undefined ? ` (bugün ${this.quota.remaining} hak kaldı)` : ''}`);
        return { path: saved, name: path.basename(saved), remaining: this.quota.remaining, resetTime: this.quota.resetTime };
    }

    /** "<video>.<dil>.srt"; aynı adda başka altyazı varsa "<video>.<dil>.os<numara>.srt" */
    async save(file, lang, fileId, buf) {
        const base = path.basename(file).replace(/\.[^.]+$/, '');
        const tryDir = async (dir) => {
            let target = path.join(dir, `${base}.${lang}.srt`);
            const old = await fs.promises.readFile(target).catch(() => null);
            if (old && !old.equals(buf)) target = path.join(dir, `${base}.${lang}.os${fileId}.srt`);
            const tmp = target + '.tmp';
            await fs.promises.writeFile(tmp, buf);
            await fs.promises.rename(tmp, target);
            return target;
        };
        try { return await tryDir(path.dirname(file)); }
        catch (e) {
            if (!['EACCES', 'EPERM', 'EROFS', 'ENOSPC'].includes(e.code)) throw e;
            Logger.warn('SUBS', `Video klasörüne yazılamadı (${e.code}); altyazilar/ klasörüne kaydediliyor.`);
            await fs.promises.mkdir(this.fallbackDir, { recursive: true });
            return tryDir(this.fallbackDir);
        }
    }

    /**
     * Sırayla verilen dillerde arayıp en iyi altyazıyı indirir. Bulunamazsa null.
     * @param {string} file
     * @param {string[]} langs ör. ['tr'] veya ['tr', 'en']
     */
    async autoFind(file, langs) {
        const st = await fs.promises.stat(file).catch(() => null);
        if (!st) throw new OsError('FILE_NOT_FOUND', 'Video bulunamadı.');
        const missKey = `${file}|${st.size}|${langs.join(',')}`;
        const miss = this.misses.get(missKey);
        if (miss && Date.now() - miss < MISS_TTL) return null;
        for (const lang of langs) {
            const { items } = await this.search({ file, lang });
            const best = items.find(r => !r.machine) || items[0];
            if (!best) continue;
            const got = await this.download({ fileId: best.fileId, file, lang });
            return { ...got, lang, item: best, confident: confident(best) };
        }
        this.misses.set(missKey, Date.now());
        if (this.misses.size > 300) this.misses.delete(this.misses.keys().next().value);
        return null;
    }
}

/** Ayardaki dil tercihini sıralı listeye çevirir: 'tr' | 'en' | 'tr,en' | 'en,tr' */
function langOrder(pref) {
    const list = String(pref || 'tr').split(',').map(s => s.trim()).filter(l => LANGS[l]);
    return list.length ? [...new Set(list)] : ['tr'];
}

/** Altyazı dosyasının adından dili tahmin eder (".en.srt" → en) */
function langOfFile(p) {
    const m = /[._\- ](tr|tur|turkish|en|eng|english)(?:\.os\d+)?\.(srt|vtt|ass)$/i.exec(String(p || ''));
    if (!m) return null;
    return /^(en|eng|english)$/i.test(m[1]) ? 'en' : 'tr';
}

module.exports = { OpenSubtitles, OsError, osHash, similarity, rankResults, confident, langOrder, langOfFile, LANGS };
