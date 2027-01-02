/**
 * Epg — TV rehberi (XMLTV): "şu an ne var, sırada ne var".
 *
 * Rehber dosyası (çoğunlukla .xml.gz) günde en fazla iki kez indirilir; sadece şu andan 6 saat
 * öncesi ile 2 gün sonrası arası tutulur ve epg-cache.json'a yazılır (her açılışta indirilmesin).
 * Kanallar adlarına göre eşleştirilir: "TRT 1", "TRT.1.HD.tr", "trt1 hd" → aynı kanal.
 * IPTV listesinde tvg-id varsa önce ona bakılır.
 * Programların kısa açıklaması, resmi ve bölüm numarası (S2 B5) da tutulur; tam ekran rehber
 * ızgarası grid() ile birden çok kanalın saat aralığını tek seferde alır.
 */
const fs = require('fs');
const zlib = require('zlib');
const HeavyJobs = require('./HeavyJobs');

const REFRESH_MS = 12 * 3600 * 1000;
const MAX_BYTES = 80 * 1048576;       // sıkıştırılmamış rehber en fazla 80 MB
const KEEP_BEFORE_MS = 6 * 3600 * 1000;
const KEEP_AFTER_MS = 48 * 3600 * 1000;
const CACHE_V = 2;

class EpgError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

/** Kanal adını karşılaştırılabilir hale getirir: "SHOW.TV.HD.tr" → "showtv", "TRT 1 HD" → "trt1" */
function normName(s) {
    let n = String(s || '').toLocaleLowerCase('tr')
        .replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
        .normalize('NFD').replace(/[̀-ͯ]/g, '');
    n = n.replace(/\.(tr|tur|turkey)$/, '');                          // XMLTV kimliğindeki ülke eki
    n = n.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');                       // [TR], (1080p)
    n = n.replace(/[^a-z0-9]+/g, ' ').trim();
    n = n.replace(/\b(hd|fhd|uhd|sd|4k|hevc|h265|1080p|720p|tr|turk|turkiye|canli|yayin|live)\b/g, ' ');
    return n.replace(/\s+/g, '');
}

/** "20261125203000 +0300" → ms */
function parseTime(s) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{2})?(\d{2})?/.exec(String(s || '').trim());
    if (!m) return NaN;
    const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    const sign = m[7] && m[7][0] === '-' ? -1 : 1;
    const off = m[7] ? sign * (Math.abs(+m[7]) * 60 + +(m[8] || 0)) : 0;
    return utc - off * 60000;
}

/** Adı değişen kanallar (rehberler eski adı kullanabiliyor) — normName biçiminde */
const ALIASES = { now: 'fox', nowtv: 'fox', fox: 'now', foxtv: 'now', tv8bucuk: 'tv85', tv85: 'tv8bucuk' };

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescapeXml(s) {
    return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
            if (e[0] === '#') { const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(c) ? String.fromCodePoint(c) : m; }
            return ENT[e.toLowerCase()] || m;
        }).trim();
}

const httpOnly = (u) => /^https?:\/\//i.test(u) ? u.slice(0, 500) : '';

/** <episode-num>: önce ekranda yazan biçim ("S02E05"), yoksa xmltv_ns ("1.4.0/1" → sıfırdan sayılır) */
function episodeOf(body) {
    const re = /<episode-num\b([^>]*)>([\s\S]*?)<\/episode-num>/g;
    let m, ns = null, onscreen = null;
    while ((m = re.exec(body))) {
        const sys = (/\bsystem="([^"]*)"/.exec(m[1]) || [])[1] || '';
        const v = unescapeXml(m[2]);
        if (sys === 'xmltv_ns') ns = v; else if (sys === 'onscreen' || (!sys && !onscreen)) onscreen = v;
    }
    if (ns) {
        const [s, e] = ns.split('.').map(x => parseInt(String(x).split('/')[0], 10));
        const parts = [];
        if (Number.isFinite(s)) parts.push(`S${s + 1}`);
        if (Number.isFinite(e)) parts.push(`B${e + 1}`);
        if (parts.length) return parts.join(' ');
    }
    if (onscreen) {
        const se = /S\s*(\d+)\s*E\s*(\d+)/i.exec(onscreen);
        return se ? `S${+se[1]} B${+se[2]}` : onscreen.slice(0, 24);
    }
    return '';
}

/**
 * XMLTV metnini çözer. Sadece [from, to] aralığına değen programlar tutulur.
 * @returns {{ channels: {id, names: string[], icon?: string}[], progs: Object<string, Array> }}
 *          progs[kanalId] = [[başlangıç, bitiş, başlık, kategori?, ek?], ...] başlangıca göre sıralı
 *          ek = { d: açıklama, i: resim, ep: "S2 B5" } (sadece dolu alanlar)
 */
/** Saklanan satırı panele giden programa çevirir */
function viewOf(p) {
    if (!p) return null;
    const x = p[4] || {};
    return {
        title: p[2], start: p[0], end: p[1],
        ...(p[3] ? { category: p[3] } : {}),
        ...(x.d ? { desc: x.d } : {}),
        ...(x.i ? { icon: x.i } : {}),
        ...(x.ep ? { episode: x.ep } : {})
    };
}

function parseXmltv(xml, { from = -Infinity, to = Infinity } = {}) {
    const channels = [];
    const chRe = /<channel\b[^>]*\bid="([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g;
    let m;
    while ((m = chRe.exec(xml))) {
        const names = [];
        const dn = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/g;
        let d;
        while ((d = dn.exec(m[2]))) names.push(unescapeXml(d[1]));
        const ic = /<icon\b[^>]*\bsrc="([^"]*)"/.exec(m[2]);
        const icon = ic ? httpOnly(unescapeXml(ic[1])) : '';
        channels.push({ id: unescapeXml(m[1]), names, ...(icon ? { icon } : {}) });
    }
    const progs = {};
    const prRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
    while ((m = prRe.exec(xml))) {
        const attr = m[1];
        const ch = /\bchannel="([^"]*)"/.exec(attr);
        const st = /\bstart="([^"]*)"/.exec(attr);
        if (!ch || !st) continue;
        const s = parseTime(st[1]);
        const sp = /\bstop="([^"]*)"/.exec(attr);
        let e = sp ? parseTime(sp[1]) : NaN;
        if (!Number.isFinite(s)) continue;
        if (!Number.isFinite(e) || e <= s) e = s + 3600 * 1000; // bitişi yoksa sonraki programla düzeltilir
        if (e < from || s > to) continue;
        const t = /<title\b[^>]*>([\s\S]*?)<\/title>/.exec(m[2]);
        const c = /<category\b[^>]*>([\s\S]*?)<\/category>/.exec(m[2]);
        const id = unescapeXml(ch[1]);
        const row = [s, e, t ? unescapeXml(t[1]).slice(0, 160) : 'Program'];
        if (c) row.push(unescapeXml(c[1]).slice(0, 60));
        const ds = /<desc\b[^>]*>([\s\S]*?)<\/desc>/.exec(m[2]);
        const ic = /<icon\b[^>]*\bsrc="([^"]*)"/.exec(m[2]);
        const extra = {};
        if (ds) { const v = unescapeXml(ds[1]).replace(/\s+/g, ' '); if (v) extra.d = v.length > 300 ? v.slice(0, 299) + '…' : v; }
        if (ic) { const v = httpOnly(unescapeXml(ic[1])); if (v) extra.i = v; }
        const ep = episodeOf(m[2]);
        if (ep) extra.ep = ep;
        if (Object.keys(extra).length) { if (row.length < 4) row.push(''); row.push(extra); }
        (progs[id] || (progs[id] = [])).push(row);
    }
    for (const list of Object.values(progs)) {
        list.sort((a, b) => a[0] - b[0]);
        // Bitişi verilmemiş programlar sonrakinin başlangıcında biter
        for (let i = 0; i < list.length - 1; i++) if (list[i][1] > list[i + 1][0]) list[i][1] = list[i + 1][0];
    }
    return { channels, progs };
}

/**
 * Rehber dosyasının baytları → saklanan rehber ve önbellek dosyasının hazır hali.
 * HeavyJobs büyük rehberde bunu ayrı iş parçacığında çağırır.
 * @returns {{ channels, progs, json: Uint8Array } | { invalid: true }}
 */
function buildGuide(buf, { from, to, url, fetchedAt }) {
    const xml = new TextDecoder().decode(buf);
    if (!/<tv\b/i.test(xml.slice(0, 4000))) return { invalid: true };
    const r = parseXmltv(xml, { from, to });
    const channels = r.channels.filter(c => r.progs[c.id]);
    const json = new TextEncoder().encode(JSON.stringify({ v: CACHE_V, url, fetchedAt, channels, progs: r.progs }));
    return { channels, progs: r.progs, json };
}

class Epg {
    /**
     * @param {{ url: () => string, fetchImpl?: Function, cacheFile?: string|null, now?: () => number }} opts
     */
    constructor({ url, fetchImpl = (...a) => fetch(...a), cacheFile = require('./Paths').data('epg-cache.json'), now = Date.now } = {}) {
        this.url = url;
        this.fetch = fetchImpl;
        this.cacheFile = cacheFile;
        this.now = now;
        this.data = null;          // { url, fetchedAt, channels, progs }
        this.index = new Map();    // normName / kimlik → kanal kimliği
        this.loading = null;
        this.lastError = null;
        this._loadCache();
    }

    _loadCache() {
        if (!this.cacheFile) return;
        try {
            const d = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
            if (d && d.v === CACHE_V && d.progs) this._use(d);
        } catch (e) { /* önbellek yok */ }
    }

    _use(d) {
        this.data = d;
        const idx = new Map();
        for (const ch of d.channels) {
            if (!d.progs[ch.id]) continue; // programı olmayan kanal eşleşmesin
            idx.set('id:' + ch.id, ch.id);
            for (const k of [ch.id, ...ch.names]) {
                const n = normName(k);
                if (n && !idx.has(n)) idx.set(n, ch.id);
            }
        }
        this.index = idx;
        this.icons = new Map(d.channels.filter(c => c.icon).map(c => [c.id, c.icon]));
    }

    status() {
        const d = this.data;
        return {
            enabled: !!this.url(),
            url: this.url(),
            fetchedAt: d ? d.fetchedAt : 0,
            channels: d ? Object.keys(d.progs).length : 0,
            loading: !!this.loading,
            error: this.lastError
        };
    }

    /** Rehber eskiyse (veya adres değiştiyse) arka planda yeniler; elde veri varsa beklemez */
    async ensure({ wait = false } = {}) {
        const url = this.url();
        if (!url) return false;
        const fresh = this.data && this.data.url === url && this.now() - this.data.fetchedAt < REFRESH_MS;
        if (fresh) return true;
        // Son denemeden 10 dk geçmeden tekrar indirme (kaynak çalışmıyorsa her istekte denemesin)
        if (!this.loading && !(this.lastError && this.now() - this.lastError.at < 10 * 60000 && this.lastError.url === url)) {
            this.loading = this.refresh(url).catch((e) => { this.lastError = { at: this.now(), url, message: e.message, code: e.code || 'EPG_FAILED' }; }).finally(() => { this.loading = null; });
        }
        if (wait || !this.data || this.data.url !== url) await this.loading;
        return !!(this.data && this.data.url === url);
    }

    async refresh(url = this.url()) {
        let res;
        try {
            res = await this.fetch(url, { signal: AbortSignal.timeout(60000), redirect: 'follow', headers: { 'User-Agent': 'SunGateCast/1.0 (XMLTV)' } });
        } catch (e) { throw new EpgError('EPG_UNREACHABLE', `Rehber indirilemedi: ${e.message}`); }
        if (!res.ok) throw new EpgError('EPG_FAILED', `Rehber sunucusu HTTP ${res.status} döndürdü.`);
        let buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_BYTES) throw new EpgError('EPG_TOO_BIG', 'Rehber dosyası çok büyük.');
        if (buf[0] === 0x1f && buf[1] === 0x8b) {
            buf = await new Promise((ok, no) => zlib.gunzip(buf, { maxOutputLength: MAX_BYTES }, (e, out) => e ? no(new EpgError('EPG_INVALID', 'Rehber dosyası açılamadı (bozuk .gz).')) : ok(out)));
        }
        const now = this.now();
        // Ayrı iş parçacığında: büyük rehber çözülürken TV'ye giden yayın beklemesin
        const { channels, progs, json, invalid } = await HeavyJobs.run('epg', buf, { from: now - KEEP_BEFORE_MS, to: now + KEEP_AFTER_MS, url, fetchedAt: now });
        if (invalid) throw new EpgError('EPG_INVALID', 'İndirilen dosya bir XMLTV rehberi değil.');
        if (!Object.keys(progs).length) throw new EpgError('EPG_EMPTY', 'Rehberde bugüne ait program yok.');
        const d = { v: CACHE_V, url, fetchedAt: now, channels, progs };
        this._use(d);
        this.lastError = null;
        if (this.cacheFile) {
            try {
                const tmp = this.cacheFile + '.tmp';
                await fs.promises.writeFile(tmp, json);
                await fs.promises.rename(tmp, this.cacheFile);
            } catch (e) { /* önbellek yazılamadı: sorun değil, bellekte var */ }
        }
        return d;
    }

    /** Kanal adı / tvg-id → rehberdeki kanal kimliği (yoksa null) */
    match({ id, name } = {}) {
        if (!this.data) return null;
        if (id && this.index.has('id:' + id)) return this.index.get('id:' + id);
        for (const k of [id, name]) {
            const n = normName(k);
            if (!n) continue;
            if (this.index.has(n)) return this.index.get(n);
            const alias = ALIASES[n];
            if (alias && this.index.has(alias)) return this.index.get(alias);
        }
        return null;
    }

    /** Şu an ve sıradaki program: { now: {title, start, end, category?}, next: {...} } */
    nowNext(chId, at = this.now()) {
        const list = this.data && this.data.progs[chId];
        if (!list) return null;
        const view = viewOf;
        let i = list.findIndex(p => p[0] <= at && at < p[1]);
        if (i < 0) {
            const n = list.findIndex(p => p[0] > at);
            return n < 0 ? null : { now: null, next: view(list[n]) };
        }
        return { now: view(list[i]), next: view(list[i + 1]) };
    }

    /** Bir kanalın bugünkü (ve yarın sabaha kadarki) programı */
    schedule(chId, at = this.now()) {
        const list = this.data && this.data.progs[chId];
        if (!list) return [];
        const d = new Date(at); d.setHours(0, 0, 0, 0);
        const from = d.getTime(), to = from + 30 * 3600 * 1000;
        return list.filter(p => p[1] > from && p[0] < to).map(viewOf);
    }

    /** Rehberdeki kanal logosu (varsa) */
    channelIcon(chId) { return (this.icons && this.icons.get(chId)) || null; }

    /**
     * Tam ekran rehber ızgarası: birden çok kanalın [from, to) aralığına değen programları.
     * @returns {Object<string, object[]>} kanalId → programlar
     */
    grid(chIds, from, to) {
        const out = {};
        if (!this.data) return out;
        for (const id of chIds) {
            const list = this.data.progs[id];
            if (!list || out[id]) continue;
            out[id] = list.filter(p => p[1] > from && p[0] < to).map(viewOf);
        }
        return out;
    }
}

module.exports = { Epg, EpgError, parseXmltv, buildGuide, parseTime, normName, episodeOf };
