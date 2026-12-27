/**
 * IntroDetect — Dizi bölümlerinde intro (açılış jeneriği) ve kapanış jeneriğini bulur.
 *
 * Fikir (Jellyfin "Intro Skipper" eklentisindeki gibi): aynı dizinin iki bölümünün başındaki
 * sesler karşılaştırılır; iki bölümde de birebir tekrar eden 15–150 sn'lik parça introdur.
 * Sonlarındaki ortak parça da kapanış jeneriğidir. Ek kütüphane gerekmez: FFmpeg sesi düz PCM
 * olarak verir, parmak izi burada (Haitsma–Kalker yöntemiyle) hesaplanır.
 *
 *  - Her ~93 ms için 300–2000 Hz arasındaki 33 frekans bandının enerji değişiminden 32 bitlik iz.
 *  - Aynı ses farklı kodlansa da izlerin bitlerinin çoğu aynı kalır; alakasız seste ~16/32 bit farklıdır.
 *  - İki bölümün izleri arasında hangi kaymada çok eşleşme olduğu oylanır, o kaymada en uzun
 *    "benzer" bölge aranır.
 *
 * Sonuçlar intro.json'a yazılır (dosya değişmedikçe tekrar hesaplanmaz).
 */

const fs = require('fs');
const { lowPriority } = require('./Processes');
const path = require('path');
const { spawn } = require('child_process');
const Logger = require('./Logger');
const TranscodeEngine = require('./TranscodeEngine');

const SR = 5512;          // örnekleme hızı (Hz): 2 kHz'e kadar bant için yeterli, hızlı
const FRAME = 2048;       // ≈ 0,37 sn pencere
const HOP = 256;          // ≈ 46 ms adım (iki bölümde pencereler kaymış olsa da izler benzesin)
const HOP_SEC = HOP / SR;
const BANDS = 33;
const INTRO_SCAN = 600;   // bölümün ilk 10 dakikasına bakılır
const OUTRO_SCAN = 360;   // son 6 dakikasına bakılır
const MIN_SEG = 15;       // bundan kısa ortak parça jenerik sayılmaz (logo sesi vb.)
const MAX_INTRO = 150;
const MAX_OUTRO = 330;
const VERSION = 1;
const VIDEO_EXT = /\.(mp4|mkv|avi|mov|m4v|ts|webm|wmv|flv|mpg|mpeg)$/i;

// Bant sınırları (FFT kutusu): 300–2000 Hz logaritmik
const BAND_EDGES = (() => {
    const e = [];
    for (let i = 0; i <= BANDS; i++) e.push(Math.round(300 * Math.pow(2000 / 300, i / BANDS) * FRAME / SR));
    return e;
})();

let fftCache = null;
function fft() {
    if (fftCache) return fftCache;
    const n = FRAME, levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < levels; b++) r = (r << 1) | ((i >> b) & 1); rev[i] = r >>> 0; }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    const win = new Float64Array(n);
    for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
    const run = (re, im) => {
        for (let i = 0; i < n; i++) {
            const j = rev[i];
            if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
        }
        for (let size = 2; size <= n; size <<= 1) {
            const half = size >> 1, step = n / size;
            for (let i = 0; i < n; i += size) {
                for (let j = 0, k = 0; j < half; j++, k += step) {
                    const l = i + j + half;
                    const tre = re[l] * cos[k] + im[l] * sin[k];
                    const tim = im[l] * cos[k] - re[l] * sin[k];
                    re[l] = re[i + j] - tre; im[l] = im[i + j] - tim;
                    re[i + j] += tre; im[i + j] += tim;
                }
            }
        }
    };
    fftCache = { run, win };
    return fftCache;
}

/**
 * 16 bit mono PCM (SR Hz) → ses izi.
 * @param {Int16Array} samples
 * @returns {{ h: Uint32Array, valid: Uint8Array }} her ~93 ms için 32 bit iz; sessiz kareler geçersiz
 */
function fingerprint(samples, hop = HOP) {
    const frames = Math.floor((samples.length - FRAME) / hop) + 1;
    if (frames < 2) return { h: new Uint32Array(0), valid: new Uint8Array(0) };
    const { run, win } = fft();
    const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
    const h = new Uint32Array(frames - 1), valid = new Uint8Array(frames - 1);
    let prev = null, prevLoud = false;
    for (let f = 0; f < frames; f++) {
        const o = f * hop;
        let pow = 0;
        for (let i = 0; i < FRAME; i++) { const s = samples[o + i]; pow += s * s; re[i] = s * win[i]; im[i] = 0; }
        // Sessizlik (RMS < ~-50 dB) her bölümde "aynı" görünür: karşılaştırmaya katılmaz
        const loud = Math.sqrt(pow / FRAME) > 100;
        run(re, im);
        const e = new Float64Array(BANDS);
        for (let b = 0; b < BANDS; b++) {
            let s = 0;
            for (let k = BAND_EDGES[b]; k < BAND_EDGES[b + 1]; k++) s += re[k] * re[k] + im[k] * im[k];
            e[b] = s;
        }
        if (prev) {
            let x = 0;
            for (let m = 0; m < 32; m++) if ((e[m] - e[m + 1]) - (prev[m] - prev[m + 1]) > 0) x |= (1 << m);
            h[f - 1] = x >>> 0;
            valid[f - 1] = loud && prevLoud ? 1 : 0;
        }
        prev = e; prevLoud = loud;
    }
    return { h, valid };
}

function popcount(x) {
    x -= (x >>> 1) & 0x55555555;
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24;
}

/** d kaymasında (b[i+d] ~ a[i]) en uzun benzer bölge */
function longestRun(a, b, d, maxBits, win, neutral = maxBits) {
    const i0 = Math.max(0, -d), i1 = Math.min(a.h.length, b.h.length - d);
    const n = i1 - i0;
    if (n < win) return null;
    const bits = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
        const i = i0 + k, j = i + d;
        // Sessiz kare (konuşma arası) eşleşmeyi bozmasın: tarafsız sayılır
        bits[k] = a.valid[i] && b.valid[j] ? popcount(a.h[i] ^ b.h[j]) : neutral;
    }
    // Kayan pencere ortalaması eşiğin altındaysa penceredeki kareler "eşleşiyor"
    const ok = new Uint8Array(n);
    let s = 0;
    for (let k = 0; k < n; k++) {
        s += bits[k];
        if (k >= win) s -= bits[k - win];
        if (k >= win - 1 && s <= maxBits * win) ok.fill(1, k - win + 1, k + 1);
    }
    let bestS = 0, bestL = 0, start = -1;
    for (let k = 0; k <= n; k++) {
        if (k < n && ok[k]) { if (start < 0) start = k; }
        else if (start >= 0) { if (k - start > bestL) { bestL = k - start; bestS = start; } start = -1; }
    }
    // Pencere kenarlarda taşar: uçlardaki uyuşmayan kareler kırpılır (jenerik sınırı ±0,1 sn)
    while (bestL > 0 && bits[bestS] > maxBits) { bestS++; bestL--; }
    while (bestL > 0 && bits[bestS + bestL - 1] > maxBits) bestL--;
    if (!bestL) return null;
    // Bölgenin gerçekten benzer olduğu kareler (sessizlik tarafsız sayıldığı için ayrıca bakılır)
    let valid = 0, match = 0, sum = 0;
    for (let k = bestS; k < bestS + bestL; k++) {
        const i = i0 + k;
        if (!(a.valid[i] && b.valid[i + d])) continue;
        valid++; sum += bits[k];
        if (bits[k] <= maxBits) match++;
    }
    return { start: i0 + bestS, len: bestL, matchRatio: match / bestL, meanBits: valid ? sum / valid : 32 };
}

/**
 * İki ses izinde ortak (tekrar eden) en uzun parçayı bulur (saf fonksiyon: test edilebilir).
 * @returns {{ aStart: number, aEnd: number, bStart: number, bEnd: number } | null} kare sırası
 */
function findCommon(a, b, { maxBits = 11, win = 24, neutral } = {}) {
    // 1) Aynı izler hangi kaymada toplanıyor? (oylama) — izin tamamı ve 16 bitlik yarıları ayrı
    //    aranır: kodlama farkıyla birkaç biti değişmiş karede yarılardan biri çoğunlukla aynı kalır.
    const keys = (x) => [x >>> 0, 0x100000000 + (x >>> 16), 0x200000000 + (x & 0xFFFF)];
    const index = new Map();
    for (let j = 0; j < b.h.length; j++) {
        if (!b.valid[j]) continue;
        for (const k of keys(b.h[j])) {
            const arr = index.get(k);
            if (!arr) index.set(k, [j]);
            else if (arr.length < 8) arr.push(j);
        }
    }
    const votes = new Map();
    for (let i = 0; i < a.h.length; i++) {
        if (!a.valid[i]) continue;
        for (const k of keys(a.h[i])) {
            const arr = index.get(k);
            if (!arr) continue;
            for (const j of arr) votes.set(j - i, (votes.get(j - i) || 0) + 1);
        }
    }
    const cand = [...votes.entries()]
        .map(([d, v]) => [d, v + (votes.get(d - 1) || 0) + (votes.get(d + 1) || 0)])
        .filter(([, v]) => v >= 6)
        .sort((x, y) => y[1] - x[1]);
    // 2) En çok oy alan kaymalarda en uzun benzer bölge
    const tried = [];
    let best = null;
    for (const [d] of cand) {
        if (tried.length >= 10) break;
        if (tried.some(t => Math.abs(t - d) <= 2)) continue;
        tried.push(d);
        for (const dd of [d - 1, d, d + 1]) {
            const r = longestRun(a, b, dd, maxBits, win, neutral);
            // Sessizlik "eşleşme" sayılmasın: bölgenin en az %40'ı gerçekten benzemeli
            if (r && r.matchRatio >= 0.4 && (!best || r.len > best.len)) best = { ...r, d: dd };
        }
    }
    if (!best) return null;
    return { aStart: best.start, aEnd: best.start + best.len, bStart: best.start + best.d, bEnd: best.start + best.len + best.d };
}

/** Videonun [start, start+dur] aralığındaki sesi mono 16 bit PCM olarak okur */
function readPcm(file, start, dur) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', ['-hide_banner', '-v', 'error', '-ss', String(Math.max(0, start)), '-t', String(dur), '-i', file,
            '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'], { windowsHide: true });
        TranscodeEngine._activeProcesses.add(lowPriority(proc));
        const chunks = []; let err = '';
        const timer = setTimeout(() => { TranscodeEngine.killTree(proc); reject(new Error('Ses okunamadı (zaman aşımı).')); }, 180000);
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err += c; if (err.length > 2000) err = err.slice(-2000); });
        proc.on('error', (e) => { clearTimeout(timer); TranscodeEngine._activeProcesses.delete(proc); reject(e); });
        proc.on('close', () => {
            clearTimeout(timer); TranscodeEngine._activeProcesses.delete(proc);
            const buf = Buffer.concat(chunks);
            if (buf.length < SR * 4) return reject(new Error(`Ses okunamadı${err ? ': ' + err.trim().split(/\r?\n/).pop() : ''}`));
            const out = new Int16Array(buf.length >> 1);
            for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
            resolve(out);
        });
    });
}

/** Ortak parçayı saniyeye çevirip jenerik kurallarına uyuyorsa döndürür */
function toSegment(m, offsetA, offsetB, maxLen) {
    if (!m) return null;
    const len = (m.aEnd - m.aStart) * HOP_SEC;
    if (len < MIN_SEG || len > maxLen) return null;
    const r = (x) => Math.round(x * 10) / 10;
    return {
        a: { start: r(offsetA + m.aStart * HOP_SEC), end: r(offsetA + m.aEnd * HOP_SEC) },
        b: { start: r(offsetB + m.bStart * HOP_SEC), end: r(offsetB + m.bEnd * HOP_SEC) }
    };
}

class IntroStore {
    constructor({ file = require('./Paths').data('intro.json') } = {}) {
        this.file = file;
        this.items = new Map();
        this.pending = new Map();
        this.queue = Promise.resolve();
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            for (const [k, v] of Object.entries(data || {})) if (v && v.v === VERSION) this.items.set(k, v);
        } catch { /* ilk çalıştırma */ }
    }

    _save() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            while (this.items.size > 2000) this.items.delete(this.items.keys().next().value);
            try {
                fs.writeFileSync(this.file + '.tmp', JSON.stringify(Object.fromEntries(this.items)), 'utf8');
                fs.renameSync(this.file + '.tmp', this.file);
            } catch (e) { Logger.warn('INTRO', `intro.json yazılamadı: ${e.message}`); }
        }, 1000);
        if (this.saveTimer.unref) this.saveTimer.unref();
    }

    static _stamp(file) {
        try { const st = fs.statSync(file); return `${st.size}|${Math.floor(st.mtimeMs)}`; } catch { return null; }
    }

    /** Kayıtlı sonuç (yoksa / dosya değiştiyse null) */
    lookup(file) {
        const it = this.items.get(file);
        return it && it.stamp === IntroStore._stamp(file) ? it : null;
    }

    _put(file, patch) {
        const stamp = IntroStore._stamp(file);
        if (!stamp) return;
        const old = this.lookup(file) || {};
        const it = { v: VERSION, stamp, intro: null, credits: null, ...old, ...patch, at: Date.now() };
        this.items.delete(file);
        this.items.set(file, it);
        this._save();
    }

    /** Aynı klasördeki komşu bölümler (önce sonraki, sonra önceki) */
    static async neighbors(file) {
        const dir = path.dirname(file);
        const names = (await fs.promises.readdir(dir)).filter(n => VIDEO_EXT.test(n))
            .sort((x, y) => x.localeCompare(y, 'tr', { numeric: true, sensitivity: 'base' }));
        const i = names.indexOf(path.basename(file));
        if (i === -1) return [];
        return [names[i + 1], names[i - 1], names[i + 2]].filter(Boolean).map(n => path.join(dir, n));
    }

    /**
     * Bölümün intro / jenerik bilgisini verir; yoksa arka planda hesaplar (sırayla, tek tek).
     * @param {string} file
     * @param {{ duration?: (f: string) => Promise<number> }} deps
     * @returns {Promise<{ intro: {start:number,end:number}|null, credits: number|null } | null>}
     */
    ensure(file, deps) {
        const have = this.lookup(file);
        if (have && have.done) return Promise.resolve(have);
        if (this.pending.has(file)) return this.pending.get(file);
        const p = (this.queue = this.queue.catch(() => {}).then(() => this._analyze(file, deps)))
            .finally(() => this.pending.delete(file));
        this.pending.set(file, p);
        return p;
    }

    async _analyze(file, { duration }) {
        const have = this.lookup(file);
        if (have && have.done) return have;
        const others = await IntroStore.neighbors(file).catch(() => []);
        if (!others.length) return null; // tek video: dizi değil
        const t0 = Date.now();
        const durA = await duration(file);
        if (!(durA > 240)) return null;
        let intro = null, credits = null;
        const scanA = Math.min(INTRO_SCAN, durA * 0.4);
        const fpA = fingerprint(await readPcm(file, 0, scanA));
        // Jenerik taraması bölümün ikinci yarısında (kısa bölümde intro ile karışmasın)
        const outA = Math.max(durA * 0.5, durA - OUTRO_SCAN);
        let fpAo = null;
        for (const other of others.slice(0, 2)) {
            const durB = await duration(other).catch(() => 0);
            if (!(durB > 240)) continue;
            const known = this.lookup(other);
            if (!intro) {
                const seg = toSegment(findCommon(fpA, fingerprint(await readPcm(other, 0, Math.min(INTRO_SCAN, durB * 0.4)))), 0, 0, MAX_INTRO);
                if (seg) {
                    intro = seg.a;
                    if (!(known && known.intro)) this._put(other, { intro: seg.b });
                }
            }
            if (!credits) {
                fpAo = fpAo || fingerprint(await readPcm(file, outA, durA - outA));
                const outB = Math.max(durB * 0.5, durB - OUTRO_SCAN);
                const seg = toSegment(findCommon(fpAo, fingerprint(await readPcm(other, outB, durB - outB))), outA, outB, MAX_OUTRO);
                // Jenerik bölümün son çeyreğinde başlamalı (ortadaki tekrar eden müzik jenerik değildir)
                if (seg && seg.a.start > durA * 0.75) {
                    credits = seg.a.start;
                    if (!(known && known.credits)) this._put(other, { credits: seg.b.start });
                }
            }
            if (intro && credits) break;
        }
        this._put(file, { intro, credits, done: true });
        const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
        Logger.info('INTRO', `🎵 ${path.basename(file)}: ${intro ? `intro ${fmt(intro.start)}–${fmt(intro.end)}` : 'intro yok'}, ${credits ? `jenerik ${fmt(credits)}` : 'jenerik yok'} (${((Date.now() - t0) / 1000).toFixed(1)} sn)`);
        return this.lookup(file);
    }
}

module.exports = { IntroStore, fingerprint, findCommon, popcount, readPcm, HOP_SEC, SR };
