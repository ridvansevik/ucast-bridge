/**
 * BlackBars — filmin görüntüsüne gömülü siyah şeritler: algılama ve kırpma hesabı.
 *
 * Eski filmlerde (ve YouTube'a yanlış oranla yüklenenlerde) görüntü dört yanı siyah küçük bir pencere gibi
 * gelir. Filmin birkaç yerinden kare okunur (FFmpeg cropdetect), hepsini kapsayan alan bulunur.
 *
 *   'auto'  Yalnız şerit kırpılır ve yalnız görüntü büyüyecekse. 16:9 dosyada altı üstü siyah sinema filmi
 *           kırpılmaz: ekranda zaten aynı boyda durur, boşuna yeniden kodlanmış olurdu.
 *   'fill'  Ekranı doldur: kalan görüntü 16:9 olacak şekilde yanlardan (4:3'te üstten / alttan) da kesilir.
 *
 * Alan bütün örneklerin birleşimidir: bir karede şeride taşan bir şey (altyazı, logo) varsa orası kesilmez.
 */
const fs = require('fs');
const { spawn: nodeSpawn } = require('child_process');
const { killTree } = require('./Processes');
const MediaHeaders = require('./MediaHeaders');

const SCREEN = 16 / 9;
const MODES = ['auto', 'fill', 'off'];
/** Görüntü en az bu kadar büyüyecekse kırpmaya değer */
const MIN_GAIN = 1.06;
const LOCAL_POINTS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
const REMOTE_AUTO_SEC = 20 * 60;
const REMOTE_POINTS = [0.15, 0.3, 0.45, 0.6, 0.75];

/**
 * cropdetect çıktısı → örnekteki kareleri kapsayan alan (saf).
 * @returns {{ W: number, H: number, sar: number, box: number[]|null }|null} box: [x1, y1, x2, y2) piksel; kareler kapkaraysa null
 */
function parse(stderr) {
    // Son satır çıkışınkidir: dik video döndürülmüş, kapak resmi gibi ek görüntüler ayıklanmış olur
    const v = [...stderr.matchAll(/Stream #0:\d+[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b(?:[^\n]*?SAR (\d+):(\d+))?/g)].pop();
    if (!v) return null;
    const W = Number(v[1]), H = Number(v[2]), sar = Number(v[3]) > 0 && Number(v[4]) > 0 ? Number(v[3]) / Number(v[4]) : 1;
    let box = null;
    for (const m of stderr.matchAll(/x1:(-?\d+) x2:(-?\d+) y1:(-?\d+) y2:(-?\d+)/g)) {
        const b = [Number(m[1]), Number(m[3]), Number(m[2]) + 1, Number(m[4]) + 1];
        // Kapkara ya da neredeyse kapkara kare (geçiş, gece): şerit hakkında bir şey söylemez
        if (b[2] - b[0] < W * 0.25 || b[3] - b[1] < H * 0.25 || b[2] > W || b[3] > H) continue;
        box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b;
    }
    return { W, H, sar, box };
}

/** Örnekleri birleştirir (saf): { aspect, box: [x, y, w, h] 0–1 oranında }; yeterli örnek yoksa null */
function combine(samples) {
    const ok = samples.filter(s => s && s.box);
    if (ok.length < 3) return null;
    const { W, H, sar } = ok[0];
    if (ok.some(s => s.W !== W || s.H !== H)) return null;
    const x1 = Math.min(...ok.map(s => s.box[0])), y1 = Math.min(...ok.map(s => s.box[1]));
    const x2 = Math.max(...ok.map(s => s.box[2])), y2 = Math.max(...ok.map(s => s.box[3]));
    return { W, H, sar, box: [x1 / W, y1 / H, (x2 - x1) / W, (y2 - y1) / H] };
}

/** Bu oranda (en / boy) bir görüntünün 16:9 ekranda kapladığı en ve boy (0–1) */
const onScreen = (aspect) => (aspect >= SCREEN ? [1, SCREEN / aspect] : [aspect / SCREEN, 1]);

/**
 * Kırpılacak alan (saf).
 * @param {{ W: number, H: number, sar: number, box: number[] }|null} a  combine() çıktısı
 * @param {'auto'|'fill'} mode
 * @returns {{ box: number[], w: number, h: number, sar: number }|null} box: [x, y, en, boy] 0–1; w/h: kırpılmış piksel
 */
function plan(a, mode) {
    if (!a) return null;
    const frame = (a.W * a.sar) / a.H;
    let [x, y, w, h] = a.box;
    if (mode === 'fill') {
        const r = (frame * w) / h;
        if (r > SCREEN) { const n = w * (SCREEN / r); x += (w - n) / 2; w = n; }
        else { const n = h * (r / SCREEN); y += (h - n) / 2; h = n; }
    }
    // Kalan görüntünün ekrandaki büyümesi: çerçeve ekrana sığdırılınca / kırpılmışı sığdırılınca
    const before = onScreen(frame)[0] * w, after = onScreen((frame * w) / h)[0];
    if (after / before < (mode === 'fill' ? 1.01 : MIN_GAIN)) return null;
    const round = (n) => Math.round(n * 1e5) / 1e5;
    return { box: [x, y, w, h].map(round), w: Math.round(a.W * w), h: Math.round(a.H * h), sar: a.sar };
}

/** FFmpeg kırpma filtresi: oranla yazılır, görüntü önceden küçültülmüş olsa da doğru yeri keser */
function cropFilter(c) {
    const [x, y, w, h] = c.box;
    return `crop=iw*${w}:ih*${h}:iw*${x}:ih*${y}`;
}

/** Kırpılmış görüntünün TV'ye gideceği boyut: `height`p kutusuna sığar; `upscale` yoksa büyütülmez */
function fitSize(c, height, upscale) {
    const dw = c.w * c.sar, f = Math.min((height * SCREEN) / dw, height / c.h, upscale ? Infinity : 1);
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    return { w: even(dw * f), h: even(c.h * f) };
}

class BlackBars {
    /** @param {{ spawn?: Function, logger?: object, now?: () => number }} [deps] */
    constructor({ spawn = nodeSpawn, kill = killTree, logger = console, now = Date.now } = {}) {
        Object.assign(this, { spawn, kill, logger, now });
        this.cache = new Map(); // kaynak → sonuç (dakikaya gidince yeniden bakılmasın)
    }

    /** Filmin bir noktasından ~1 sn okur */
    sample(input, sec, { headers, signal }) {
        const args = ['-hide_banner', '-nostdin', '-v', 'info', '-nostats'];
        if (headers) args.push('-headers', headers, '-rw_timeout', '8000000');
        // limit oran olarak: 10 bit görüntüde de aynı siyahlık
        args.push('-ss', String(Math.floor(sec)), '-t', '1.2', '-i', input, '-map', '0:v:0', '-an', '-sn',
            '-vf', 'fps=4,cropdetect=limit=0.094:round=2:reset=1:skip=0', '-f', 'null', '-');
        return new Promise((resolve) => {
            let err = '';
            const p = this.spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
            // spawn'ın kendi signal seçeneği yalnız başlatıcıyı kapatır, asıl FFmpeg arkada kalırdı
            const abort = () => { this.kill(p); resolve(null); };
            if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
            p.stderr.on('data', (d) => { if (err.length < 200000) err += d; });
            p.on('error', () => resolve(null));
            p.on('close', () => resolve(parse(err)));
        });
    }

    /**
     * Filmin şeritlerini ölçer. Zaman aşımında / okunamazsa null (film kırpılmadan gider).
     * @param {string} input  dosya ya da adres
     * @param {{ duration: number, mode?: 'auto'|'fill', key?: string, referer?: string, timeoutMs?: number }} o
     *   mode 'auto': kırpılmayacağı belli olunca (tek bir tam enli sahne yeter) kalan yerlere bakılmaz
     */
    async analyze(input, { duration, mode = 'fill', key = input, referer = '', timeoutMs } = {}) {
        const remote = /^https?:\/\//i.test(input);
        // İnternette otomatik ölçüm yalnız film boyundaki videoda: her klibin açılışını geciktirmesin
        if (!(Number(duration) >= (remote && mode === 'auto' ? REMOTE_AUTO_SEC : 60))) return null;
        if (!remote) { try { const st = fs.statSync(input); key = `${input}|${st.size}|${st.mtimeMs}`; } catch (e) { return null; } }
        key = `${mode}|${key}`;
        const hit = this.cache.get(key);
        if (hit && hit.until > this.now()) return hit.a;
        const keep = (a, ms) => {
            this.cache.set(key, { a, until: this.now() + ms });
            while (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value);
            return a;
        };
        let headers;
        if (remote) {
            const base = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' };
            if (referer) base.Referer = String(referer).replace(/[\r\n]/g, '');
            headers = MediaHeaders.toFfmpeg(MediaHeaders.merge(base, input));
        }
        const t0 = this.now(), stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), timeoutMs || (remote ? 7000 : 5000));
        const queue = (remote ? REMOTE_POINTS : LOCAL_POINTS).map(p => p * duration), out = [];
        let settled = null; // alan ancak büyür: şimdiden kırpılmaya değmiyorsa sonuç değişmez
        const step = async () => {
            out.push(await this.sample(input, queue.shift(), { headers, signal: stop.signal }));
            if (mode !== 'auto' || settled || stop.signal.aborted) return;
            const seen = out.filter(s => s && s.box), a = seen.length ? combine([...seen, seen[0], seen[0]]) : null;
            if (a && !plan(a, 'auto')) { settled = a; stop.abort(); }
        };
        const worker = async () => { while (queue.length && !stop.signal.aborted) await step(); };
        // Önce tek yer: çoğu filmde yeter. Adres açılmıyorsa (403) kalan dört istek hiç yapılmaz.
        await step();
        if (remote && !out[0]) queue.length = 0;
        await Promise.all(Array.from({ length: remote ? 5 : 4 }, worker));
        clearTimeout(timer);
        this.lastMs = this.now() - t0;
        if (settled) return keep(settled, 6 * 3600000);
        if (stop.signal.aborted) { this.logger.info('CROP', 'Siyah şerit ölçümü yetişmedi; görüntü kırpılmadan gidiyor.'); return keep(null, 600000); }
        return keep(combine(out), 6 * 3600000);
    }
}

module.exports = { BlackBars, parse, combine, plan, cropFilter, fitSize, MODES };
