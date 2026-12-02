/**
 * Recommender — "Ne izlesem?": bilgisayardaki film/dizi vitrini ve TMDB önerileri.
 *
 *  - Kütüphane: İndirilenler / Videolar / Masaüstü (veya ayarlardaki klasörler) taranır, dosya adından
 *    film/dizi tanınır, TMDB'den afiş, konu, tür, süre ve puan eklenir. Dizi bölümleri tek kartta toplanır.
 *  - İzleme günlüğü (watched.json): 10 dakikadan fazla izlenen veya biten içerik. "Sana göre" önerileri
 *    ve "izlediklerini gösterme" için kullanılır. Sadece bu bilgisayarda kalır.
 *  - Öneriler: izlediklerine benzeyenler (TMDB "recommendations"), ruh hali / süreye göre keşif,
 *    bir filme benzeyenler. Bilgisayarda olanlar işaretlenir ve önce gösterilir: tek dokunuşla TV'de açılır.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Logger = require('./Logger');
const { norm } = require('./SceneSearch');
const { parseName } = require('./Tmdb');

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.avi', '.ts', '.mov', '.wmv', '.webm', '.mpg', '.mpeg']);
const MIN_MOVIE_BYTES = 100 * 1024 * 1024;   // daha küçükleri (kısa video, ekran kaydı parçası) film sayılmaz
const MIN_EPISODE_BYTES = 30 * 1024 * 1024;
const MAX_DEPTH = 3;
const MAX_FILES = 3000;
const WATCH_FILE = path.join(__dirname, '..', 'watched.json');
const WATCH_MIN_SEC = 600;                    // 10 dk izlenen "izlendi" sayılır (öneri tohumu)

/** Ruh hali → TMDB türleri (film ve dizi numaraları birlikte) */
const MOODS = {
    gul: { label: 'Gülmek', genres: [35] },
    gerilim: { label: 'Gerilim', genres: [53, 9648, 80] },
    aksiyon: { label: 'Aksiyon', genres: [28, 12, 10759] },
    duygu: { label: 'Duygusal', genres: [18, 10749] },
    korku: { label: 'Korku', genres: [27] },
    bilimkurgu: { label: 'Bilim kurgu', genres: [878, 14, 10765] },
    aile: { label: 'Aile & çocuk', genres: [10751, 16, 10762] },
    belgesel: { label: 'Belgesel', genres: [99, 36] }
};
// Keşif (discover) sadece film türü numaralarını kabul eder
const MOVIE_GENRE_IDS = new Set([28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 37]);

function defaultFolders() {
    const home = os.homedir();
    return ['Downloads', 'Videos', 'Desktop'].map(d => path.join(home, d)).filter(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

/** Sınırlı eşzamanlılıkla çalıştırır (TMDB'ye aynı anda en fazla n istek) */
async function pool(items, n, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
    }));
    return out;
}

const tkey = (t) => t ? `${t.type}:${t.id}` : '';

/** Bilgisayarın yerel günü: YYYY-AA-GG */
function localDay(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** a − b gün olarak (YYYY-AA-GG) */
function dayDiff(a, b) { return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000); }

class Recommender {
    /**
     * @param {{ tmdb: import('./Tmdb').Tmdb, resumeStore?: any, folders?: () => string[], watchFile?: string|null }} o
     */
    constructor({ tmdb, resumeStore = null, folders = () => [], watchFile = WATCH_FILE }) {
        this.tmdb = tmdb;
        this.resume = resumeStore;
        this.foldersFn = folders;
        this.watchFile = watchFile;
        this.watched = new Map();   // key → { key, title, at, pos, done, tmdb? }
        this._lib = null; this._libAt = 0; this._libPromise = null;
        this._saveTimer = null;
        this.loadWatched();
    }

    folders() {
        const list = (this.foldersFn() || []).map(s => String(s).trim()).filter(Boolean);
        return list.length ? list : defaultFolders();
    }

    // ── İzleme günlüğü ──
    loadWatched() {
        if (!this.watchFile) return;
        try {
            if (!fs.existsSync(this.watchFile)) return;
            for (const w of JSON.parse(fs.readFileSync(this.watchFile, 'utf8'))) if (w && w.key) this.watched.set(w.key, w);
        } catch (e) { Logger.warn('RECS', `watched.json okunamadı: ${e.message}`); }
    }

    _saveWatched() {
        if (!this.watchFile || this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            try {
                const tmp = this.watchFile + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify([...this.watched.values()], null, 1), 'utf8');
                fs.renameSync(tmp, this.watchFile);
            } catch (e) { Logger.warn('RECS', `watched.json yazılamadı: ${e.message}`); }
        }, 2000);
        if (this._saveTimer.unref) this._saveTimer.unref();
    }

    /**
     * Oynatma ilerledikçe çağrılır (kaldığın yer kaydıyla birlikte).
     * @param {{ key: string, title: string, pos: number, duration?: number, finished?: boolean }} p
     */
    noteProgress({ key, title, pos, duration = 0, finished = false }, now = Date.now()) {
        if (!key || (!finished && !(pos >= WATCH_MIN_SEC))) return false;
        const old = this.watched.get(key);
        const done = !!(finished || (old && old.done));
        if (old && old.done === done && now - old.at < 60000) return false; // çok sık yazma
        this.watched.delete(key);
        this.watched.set(key, { key, title: String(title || '').slice(0, 200), at: now, pos: Math.floor(pos || 0), duration: Math.floor(duration || 0), done, tmdb: old && old.tmdb });
        while (this.watched.size > 1000) this.watched.delete(this.watched.keys().next().value);
        if (done && !(old && old.done)) this._libAt = 0; // vitrindeki "izlendi" işareti yenilensin
        this._saveWatched();
        return true;
    }

    /** Bir izleme kaydını TMDB ile eşleştirir (bir kez; sonuç kayda yazılır) */
    async _matchWatch(w) {
        if (w.tmdb !== undefined) return w.tmdb;
        const p = parseName(/^[a-z]+:\/\//i.test(w.key) ? w.title : w.key);
        if (!p.title) p.title = w.title;
        let m = null;
        try { m = await this.tmdb.match({ ...p, duration: p.type === 'movie' ? w.duration : 0 }); } catch (e) { if (e.code === 'TMDB_BAD_KEY' || e.code === 'TMDB_NO_KEY') throw e; return null; }
        w.tmdb = m ? { type: m.type, id: m.id } : null;
        this._saveWatched();
        return w.tmdb;
    }

    // ── Kütüphane ──
    async _walk(dir, depth, out) {
        if (out.length >= MAX_FILES) return;
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            if (e.name.startsWith('.') || e.name.startsWith('$') || /^(node_modules|hls_output|AppData)$/i.test(e.name)) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { if (depth < MAX_DEPTH) await this._walk(full, depth + 1, out); continue; }
            if (!e.isFile() || !VIDEO_EXTS.has(path.extname(e.name).toLowerCase())) continue;
            if (/\b(sample|trailer|fragman)\b/i.test(e.name)) continue;
            // Ekran / telefon kayıtları ve mesajlaşma videoları film değildir
            if (/^(screen ?recording|ekran kayd|recording|vid[_-]?\d|img[_-]?\d|pxl_|whatsapp|signal-|telegram)/i.test(e.name)) continue;
            try {
                const st = await fs.promises.stat(full);
                out.push({ path: full, size: st.size, mtime: st.mtimeMs });
            } catch { /* silinmiş */ }
            if (out.length >= MAX_FILES) return;
        }
    }

    async scan() {
        const files = [];
        const seen = new Set();
        for (const f of this.folders()) {
            const real = path.resolve(f);
            if (seen.has(real.toLowerCase())) continue;
            seen.add(real.toLowerCase());
            await this._walk(real, 1, files);
        }
        return files;
    }

    /**
     * Bilgisayardaki filmler ve diziler (TMDB bilgileriyle).
     * @returns {Promise<{ items: object[], unknown: object[], folders: string[], scannedAt: number }>}
     */
    async library({ refresh = false } = {}) {
        if (!refresh && this._lib && Date.now() - this._libAt < 120000) return this._lib;
        if (this._libPromise) return this._libPromise;
        this._libPromise = this._buildLibrary().finally(() => { this._libPromise = null; });
        return this._libPromise;
    }

    async _buildLibrary() {
        const files = await this.scan();
        const groups = new Map();
        for (const f of files) {
            const p = parseName(f.path);
            if (!p.title || !/\p{L}{2}/u.test(p.title)) continue;
            if (f.size < (p.type === 'tv' ? MIN_EPISODE_BYTES : MIN_MOVIE_BYTES)) continue;
            const gk = p.type === 'tv' ? `tv|${norm(p.title)}` : `movie|${f.path}`;
            let g = groups.get(gk);
            if (!g) { g = { kind: p.type, parsed: p, files: [], addedAt: 0 }; groups.set(gk, g); }
            g.files.push({ path: f.path, season: p.season, episode: p.episode, mtime: f.mtime });
            g.addedAt = Math.max(g.addedAt, f.mtime);
            if (p.year && !g.parsed.year) g.parsed.year = p.year;
        }
        const list = [...groups.values()];
        const resumeMap = new Map(this.resume ? this.resume.list(300).map(r => [r.key, r]) : []);
        let keyError = null;
        await pool(list, 4, async (g) => {
            if (keyError) return;
            g.files.sort((a, b) => a.season - b.season || a.episode - b.episode || a.path.localeCompare(b.path));
            const dur = g.kind === 'movie' ? ((resumeMap.get(g.files[0].path) || {}).duration || 0) : 0;
            try { g.tmdb = await this.tmdb.match({ ...g.parsed, duration: dur }); } catch (e) {
                if (e.code === 'TMDB_BAD_KEY' || e.code === 'TMDB_NO_KEY' || e.code === 'TMDB_UNREACHABLE') keyError = e;
                g.tmdb = null;
            }
        });
        if (keyError) throw keyError;
        const items = [], unknown = [];
        for (const g of list) {
            const item = this._libItem(g, resumeMap);
            (g.tmdb ? items : unknown).push(item);
        }
        items.sort((a, b) => b.addedAt - a.addedAt);
        unknown.sort((a, b) => b.addedAt - a.addedAt);
        // Aynı film iki dosyada olabilir (ör. dublaj + altyazılı): ikisi de kalır, kart başlığı aynı olur
        this._lib = { items, unknown, folders: this.folders(), scannedAt: Date.now() };
        this._libAt = Date.now();
        Logger.info('RECS', `🎬 Kütüphane: ${items.length} film/dizi tanındı, ${unknown.length} dosya tanınmadı.`);
        return this._lib;
    }

    /** Kart için sade kayıt; dizide hangi bölümün açılacağı da seçilir */
    _libItem(g, resumeMap) {
        const t = g.tmdb;
        const watchedOf = (p) => this.watched.get(p);
        let play = g.files[0], resume = null, watchedCount = 0, activeAt = 0;
        if (g.kind === 'tv') {
            // Yarım kalan en son bölüm; yoksa izlenen son bölümden sonraki; yoksa ilk bölüm
            let lastResume = null, lastDone = -1;
            g.files.forEach((f, i) => {
                const r = resumeMap.get(f.path);
                if (r && (!lastResume || r.updatedAt > lastResume.r.updatedAt)) lastResume = { f, r };
                const w = watchedOf(f.path);
                if (w && w.done) { watchedCount++; lastDone = Math.max(lastDone, i); }
                activeAt = Math.max(activeAt, (r && r.updatedAt) || 0, (w && w.at) || 0);
            });
            if (lastResume) { play = lastResume.f; resume = { pos: lastResume.r.pos, duration: lastResume.r.duration }; }
            else if (lastDone >= 0) play = g.files[Math.min(lastDone + 1, g.files.length - 1)];
        } else {
            const r = resumeMap.get(play.path);
            if (r) resume = { pos: r.pos, duration: r.duration };
            const w = watchedOf(play.path);
            if (w && w.done) watchedCount = 1;
        }
        const watched = g.kind === 'tv' ? watchedCount > 0 && watchedCount >= g.files.length : watchedCount > 0;
        const epLabel = (f) => f.season ? `${f.season}. sezon ${f.episode}. bölüm` : '';
        return {
            key: g.kind === 'tv' ? `tv|${norm(g.parsed.title)}` : play.path,
            kind: g.kind,
            title: t ? t.title : g.parsed.title,
            fileTitle: g.parsed.title,
            year: t ? t.year : g.parsed.year,
            poster: t ? t.poster : '', backdrop: t ? t.backdrop : '',
            rating: t ? t.rating : 0,
            genres: t ? t.genres : [], genreIds: t ? t.genreIds : [],
            runtime: t ? t.runtime || 0 : 0,
            overview: t ? t.overview : '',
            tmdb: t ? { type: t.type, id: t.id } : null,
            play: { path: play.path, label: g.kind === 'tv' ? epLabel(play) : '' },
            episodes: g.kind === 'tv' ? g.files.length : 0,
            // Bilgisayardaki en son bölüm ("yeni bölüm çıktı mı" buna göre)
            latest: g.kind === 'tv' ? (() => { const f = g.files[g.files.length - 1]; return f.season ? { season: f.season, episode: f.episode } : null; })() : null,
            resume, watched,
            // Ana sayfa "Sıradaki bölümler": başlanmış dizi ve en son ne zaman izlendiği
            started: g.kind === 'tv' ? watchedCount > 0 || !!resume : false,
            activeAt,
            addedAt: g.addedAt
        };
    }

    /** TMDB numarası → bilgisayardaki kayıt */
    async _localIndex() {
        let lib;
        try { lib = await this.library(); } catch { return new Map(); }
        const m = new Map();
        for (const it of lib.items) if (it.tmdb && !m.has(tkey(it.tmdb))) m.set(tkey(it.tmdb), it);
        return m;
    }

    /** Bir TMDB sonucunu bilgisayardaki dosyayla eşleştirip panel kaydına çevirir */
    _withLocal(t, local, extra = {}) {
        const l = local.get(tkey(t));
        return { ...t, local: l ? { path: l.play.path, label: l.play.label, resume: l.resume, watched: l.watched } : null, ...extra };
    }

    /** İzlenen (10 dk+) veya yarım kalan içeriklerin TMDB numaraları, en yeni önce */
    async _seeds(limit = 8) {
        const entries = [...this.watched.values()].sort((a, b) => b.at - a.at);
        if (this.resume) {
            for (const r of this.resume.list(30)) if (!this.watched.has(r.key) && r.pos >= WATCH_MIN_SEC) entries.push({ key: r.key, title: r.title, at: r.updatedAt, pos: r.pos, duration: r.duration, done: false });
            entries.sort((a, b) => b.at - a.at);
        }
        const seeds = [], seen = new Set();
        for (const w of entries) {
            if (seeds.length >= limit) break;
            const live = this.watched.get(w.key) || w;
            const t = await this._matchWatch(live);
            if (!t || seen.has(tkey(t))) continue;
            seen.add(tkey(t));
            seeds.push({ ...t, title: w.title, done: !!w.done });
        }
        return seeds;
    }

    /** Bitirilen içeriklerin TMDB numaraları ("izlediklerimi önerme") */
    _doneSet() {
        const s = new Set();
        for (const w of this.watched.values()) if (w.done && w.tmdb) s.add(tkey(w.tmdb));
        return s;
    }

    /**
     * Yeni bölümler: izlediğin dizilerin, sende olmayan yeni çıkmış bölümleri ve bu hafta çıkacaklar.
     * Diziler: bilgisayarda başlanmış diziler + sitelerden izlenen (adında sezon/bölüm olan) diziler.
     * Sadece diziyi yakından takip edenler için: elindeki son bölüm, yeni bölümün sezonundan en fazla bir önceki sezonda.
     * @param {{ today?: string, maxAgeDays?: number, soonDays?: number, limit?: number }} [o] today: YYYY-AA-GG (yerel gün)
     * @returns {Promise<{ items: object[] }>}
     */
    async newEpisodes({ today = localDay(), maxAgeDays = 21, soonDays = 7, limit = 20 } = {}) {
        if (!this.tmdb.configured()) return { items: [] };
        const have = new Map(); // dizi TMDB numarası → { season, episode, at }
        const note = (id, season, episode, at) => {
            if (!id || !(season > 0)) return;
            const h = have.get(id);
            if (!h) return have.set(id, { season, episode, at });
            if (season > h.season || (season === h.season && episode > h.episode)) Object.assign(h, { season, episode });
            h.at = Math.max(h.at, at);
        };
        let lib = null;
        try { lib = await this.library(); } catch (e) { if (e.code === 'TMDB_BAD_KEY' || e.code === 'TMDB_NO_KEY') return { items: [] }; }
        for (const it of (lib && lib.items) || []) {
            if (it.kind === 'tv' && it.tmdb && it.started && it.latest) note(it.tmdb.id, it.latest.season, it.latest.episode, it.activeAt || 0);
        }
        // Sitelerden / IPTV'den izlenen bölümler (son 120 gün)
        const since = Date.now() - 120 * 86400000;
        for (const w of [...this.watched.values()].filter(x => x.at > since).sort((a, b) => b.at - a.at).slice(0, 200)) {
            const p = parseName(/^[a-z]+:\/\//i.test(w.key) ? w.title : w.key);
            if (p.type !== 'tv' || !(p.season > 0)) continue;
            let t = null;
            try { t = await this._matchWatch(w); } catch { return { items: [] }; }
            if (t && t.type === 'tv') note(t.id, p.season, p.episode, w.at);
        }
        const series = [...have.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 30);
        const infos = await pool(series, 3, ([id]) => this.tmdb.airing(id).catch(() => null));
        const after = (e, h) => e.season > h.season || (e.season === h.season && e.episode > h.episode);
        const items = [];
        infos.forEach((a, i) => {
            if (!a) return;
            const h = series[i][1];
            const base = { tmdb: { type: 'tv', id: a.id }, title: a.title, poster: a.poster, backdrop: a.backdrop, have: { season: h.season, episode: h.episode } };
            const last = a.last, next = a.next;
            if (last && after(last, h) && h.season >= last.season - 1) {
                const ago = dayDiff(today, last.airDate);
                if (ago >= 0 && ago <= maxAgeDays) items.push({ ...base, state: 'aired', ...last, days: -ago || 0, key: `tv:${a.id}:${last.season}x${last.episode}` });
            }
            if (next && after(next, h) && h.season >= next.season - 1 && !(last && after(last, h))) {
                const inDays = dayDiff(next.airDate, today);
                if (inDays >= 0 && inDays <= soonDays) items.push({ ...base, state: 'soon', ...next, days: inDays, key: `tv:${a.id}:${next.season}x${next.episode}` });
            }
        });
        // Önce çıkmış olanlar (en yeni önce), sonra yakında çıkacaklar (en yakın önce)
        items.sort((a, b) => (a.state === b.state ? (a.state === 'aired' ? b.days - a.days : a.days - b.days) : a.state === 'aired' ? -1 : 1));
        return { items: items.slice(0, limit) };
    }

    /** "Sana göre": son izlediklerine benzeyenler */
    async forYou({ limit = 18 } = {}) {
        const seeds = await this._seeds(6);
        if (!seeds.length) return { items: [], seeds: [] };
        const local = await this._localIndex();
        const done = this._doneSet();
        const seedKeys = new Set(seeds.map(tkey));
        const score = new Map();
        const details = await pool(seeds, 3, s => this.tmdb.details(s.type, s.id).catch(() => null));
        details.forEach((d, si) => {
            if (!d) return;
            seeds[si].name = d.title;
            const w = 1 - si * 0.12; // en son izlenen daha ağır basar
            d.recs.forEach((r, ri) => {
                const k = tkey(r);
                if (seedKeys.has(k) || done.has(k)) return;
                const cur = score.get(k) || { item: r, score: 0, because: [] };
                cur.score += w * (1 / (1 + ri * 0.15)) + (r.rating >= 7.5 ? 0.15 : 0);
                if (!cur.because.includes(d.title) && cur.because.length < 2) cur.because.push(d.title);
                score.set(k, cur);
            });
        });
        const items = [...score.values()]
            .map(s => ({ ...s, score: s.score + (local.has(tkey(s.item)) ? 0.6 : 0) }))
            .sort((a, b) => b.score - a.score).slice(0, limit)
            .map(s => this._withLocal(s.item, local, { because: s.because }));
        return { items, seeds: seeds.map(s => ({ type: s.type, id: s.id, title: s.name || s.title })) };
    }

    /**
     * "Bu akşam ne izlesem?"
     * @param {{ mood?: string, max?: number, turkish?: boolean, onlyLocal?: boolean, page?: number }} o
     */
    async tonight({ mood = '', max = 0, turkish = false, onlyLocal = false, page = 1 } = {}) {
        const genres = (MOODS[mood] && MOODS[mood].genres) || [];
        max = Number(max) || 0;
        const done = this._doneSet();
        let lib = { items: [] };
        try { lib = await this.library(); } catch (e) { if (onlyLocal) throw e; }
        // Bilgisayardakiler: türü tutan, süresi uyan, bitirilmemiş; yarım kalanlar ve yüksek puanlılar önce
        const localItems = lib.items.filter(it => {
            if (it.watched) return false;
            if (genres.length && !it.genreIds.some(g => genres.includes(g))) return false;
            if (max && it.kind === 'movie' && it.runtime && it.runtime > max) return false;
            if (turkish && it.tmdb && !/^tr$/.test(this._lang(it))) return false;
            return true;
        }).sort((a, b) => (!!b.resume - !!a.resume) || (b.rating - a.rating));
        if (onlyLocal) return { local: localItems, remote: [], page: 1, totalPages: 1 };
        const local = await this._localIndex();
        const mg = genres.filter(g => MOVIE_GENRE_IDS.has(g));
        const { items, totalPages } = await this.tmdb.discover({ genres: mg, maxRuntime: max, turkish, page });
        const localKeys = new Set(localItems.filter(i => i.tmdb).map(i => tkey(i.tmdb)));
        const remote = items.filter(t => !done.has(tkey(t)) && !localKeys.has(tkey(t))).map(t => this._withLocal(t, local));
        return { local: page === 1 ? localItems : [], remote, page, totalPages };
    }

    _lang(it) {
        const c = this.tmdb.cache && this.tmdb.cache.details[`${it.tmdb.type}:${it.tmdb.id}`];
        return c ? c.data.lang : '';
    }

    /** Bir filme / diziye benzeyenler */
    async similar(type, id) {
        const d = await this.tmdb.details(type, id);
        const local = await this._localIndex();
        const done = this._doneSet();
        return { of: d.title, items: d.recs.filter(r => !done.has(tkey(r))).map(r => this._withLocal(r, local)) };
    }

    /** Ayrıntı penceresi: konu, süre, fragman, nerede izlenir, bilgisayarda var mı */
    async title(type, id) {
        const d = await this.tmdb.details(type, id);
        const local = await this._localIndex();
        const { recs: _recs, ...rest } = d; // öneriler ayrıntı penceresinde gönderilmez
        return this._withLocal(rest, local, { watched: this._doneSet().has(tkey(d)) });
    }

    /** "Bu film değil": dosyanın yanlış eşleşmesini siler */
    async forget(key) {
        const lib = await this.library();
        const it = lib.items.find(i => i.key === key);
        if (!it) return false;
        const p = parseName(it.kind === 'tv' ? it.play.path : it.key);
        this.tmdb.forget(p);
        this._libAt = 0;
        return true;
    }
}

module.exports = { Recommender, MOODS, parseName, defaultFolders };
