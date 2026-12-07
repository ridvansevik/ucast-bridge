/**
 * Yamnet — Google'ın YAMNet ses sınıflandırıcısının (Apache-2.0, tensorflow/models) saf JavaScript ile
 * çalıştırılması. TensorFlow gerekmez: ağ küçük bir MobileNet v1'dir (1 evrişim + 13 ayrılabilir evrişim
 * katmanı) ve burada elle hesaplanır. 521 AudioSet ses türü için (konuşma, müzik, tezahürat, alkış…)
 * 0–1 olasılık verir.
 *
 * Girdi: 16 kHz tek kanal ses. Ses 25 ms'lik pencerelerle (10 ms adım) 64 bantlı log-mel tabloya çevrilir;
 * 0,96 sn'lik (96 satır) her parça ağa ayrı verilir. Parçalar arası adım varsayılan 0,48 sn (modelin kendi
 * kullanımı); canlı yayında işlemciyi az yormak için 0,96 sn seçilebilir.
 *
 * Ağırlıklar `models/yamnet.bin` dosyasındadır: resmi `yamnet.h5`'ten BatchNorm katmanları evrişime
 * katlanıp Float16 olarak yazılmıştır (dönüştürme betiği: models/README.md).
 *
 * Uzun ses ana iş parçacığını kilitlemesin diye `scoresAsync` hesabı ayrı bir Worker'da yapar.
 */
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const MODEL_FILE = path.join(__dirname, '..', 'models', 'yamnet.bin');
const SR = 16000;
const WIN = 400;              // 25 ms
const HOP = 160;              // 10 ms
const NFFT = 512;
const BINS = NFFT / 2 + 1;
const MELS = 64;
const PATCH = 96;             // 0,96 sn
const CLASSES = 521;
// Katman 2–14: [adım, çıkış kanalı]
const LAYERS = [[1, 64], [2, 128], [1, 128], [2, 256], [1, 256], [2, 512], [1, 512], [1, 512], [1, 512], [1, 512], [1, 512], [2, 1024], [1, 1024]];

// ─── Ağırlık dosyası ───
function f16ToF64(buf, offset, n) {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const h = buf[offset + 2 * i] | (buf[offset + 2 * i + 1] << 8);
        const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
        out[i] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
    }
    return out;
}

/** models/yamnet.bin → { ad: Float64Array } (BatchNorm katlanmış ağırlıklar) */
function loadWeights(file = MODEL_FILE) {
    const buf = fs.readFileSync(file);
    if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'YAMN') throw new Error('YAMNet model dosyası tanınmadı.');
    const hlen = buf.readUInt32LE(4);
    const head = JSON.parse(buf.toString('utf8', 8, 8 + hlen));
    const dataStart = 8 + hlen + ((8 + hlen) % 2);
    const W = {};
    for (const t of head.tensors || []) {
        const n = t.shape.reduce((a, b) => a * b, 1);
        if (dataStart + t.offset + 2 * n > buf.length) throw new Error('YAMNet model dosyası eksik.');
        W[t.name] = f16ToF64(buf, dataStart + t.offset, n);
    }
    const need = ['l1.w', 'l1.b', 'fc.w', 'fc.b'];
    for (let i = 2; i <= 14; i++) need.push(`l${i}.dw`, `l${i}.db`, `l${i}.pw`, `l${i}.pb`);
    for (const k of need) if (!W[k]) throw new Error(`YAMNet model dosyasında "${k}" yok.`);
    // Derinlemesine evrişim ağırlıkları [c][ky][kx] → [ky*3+kx][c] (iç döngü kanallar üzerinde bitişik)
    for (let i = 2; i <= 14; i++) {
        const w = W[`l${i}.dw`], C = w.length / 9, t = new Float64Array(w.length);
        for (let c = 0; c < C; c++) for (let k = 0; k < 9; k++) t[k * C + c] = w[c * 9 + k];
        W[`l${i}.dw`] = t;
    }
    return W;
}

function available(file = MODEL_FILE) {
    try { return fs.statSync(file).size > 1000000; } catch (e) { return false; }
}

// ─── Özellikler: log-mel tablo (TensorFlow'un tf.signal.stft + linear_to_mel_weight_matrix karşılığı) ───
let MEL = null, HANN = null, FFT_TW = null;
function tables() {
    if (MEL) return;
    HANN = new Float64Array(WIN);
    for (let i = 0; i < WIN; i++) HANN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN);   // periyodik Hann
    const hz2mel = (h) => 1127 * Math.log(1 + h / 700);
    const lo = hz2mel(125), hi = hz2mel(7500), edges = [];
    for (let i = 0; i < MELS + 2; i++) edges.push(lo + ((hi - lo) * i) / (MELS + 1));
    MEL = [];   // her bant: { from, w: [] } (seyrek)
    for (let m = 0; m < MELS; m++) {
        const [a, c, b] = [edges[m], edges[m + 1], edges[m + 2]];
        const w = new Float64Array(BINS);
        let from = -1, to = -1;
        for (let k = 1; k < BINS; k++) {   // 0. kutu (DC) her zaman 0
            const mel = hz2mel((k * (SR / 2)) / (BINS - 1));
            const v = Math.max(0, Math.min((mel - a) / (c - a), (b - mel) / (b - c)));
            if (v > 0) { w[k] = v; if (from < 0) from = k; to = k; }
        }
        MEL.push({ from, to, w });
    }
    FFT_TW = { re: new Float64Array(NFFT / 2), im: new Float64Array(NFFT / 2) };
    for (let i = 0; i < NFFT / 2; i++) { FFT_TW.re[i] = Math.cos((-2 * Math.PI * i) / NFFT); FFT_TW.im[i] = Math.sin((-2 * Math.PI * i) / NFFT); }
}

/** Yerinde radix-2 FFT (NFFT noktalı) */
function fft(re, im) {
    const n = NFFT;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1, step = n / len;
        for (let i = 0; i < n; i += len) {
            for (let k = 0; k < half; k++) {
                const wr = FFT_TW.re[k * step], wi = FFT_TW.im[k * step];
                const a = i + k, b = a + half;
                const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                re[b] = re[a] - xr; im[b] = im[a] - xi;
                re[a] += xr; im[a] += xi;
            }
        }
    }
}

/** Ses (−1..1 Float64Array) → log-mel satırları [kare][64] */
function logMel(x) {
    tables();
    const frames = x.length >= WIN ? 1 + Math.floor((x.length - WIN) / HOP) : 0;
    const out = new Float64Array(frames * MELS);
    const re = new Float64Array(NFFT), im = new Float64Array(NFFT), mag = new Float64Array(BINS);
    for (let f = 0; f < frames; f++) {
        re.fill(0); im.fill(0);
        for (let i = 0; i < WIN; i++) re[i] = x[f * HOP + i] * HANN[i];
        fft(re, im);
        for (let k = 0; k < BINS; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        for (let m = 0; m < MELS; m++) {
            const { from, to, w } = MEL[m];
            let s = 0;
            for (let k = from; k <= to; k++) s += mag[k] * w[k];
            out[f * MELS + m] = Math.log(s + 0.001);
        }
    }
    return { data: out, frames };
}

/** Modelin kendi dolgusu: en az bir parça ve tam sayıda parça adımı olacak kadar sessizlik eklenir */
function padWave(x, hopFrames) {
    const minN = Math.trunc((0.96 + 0.025 - 0.010) * SR);
    const hop = hopFrames * HOP;
    const n = Math.max(x.length, minN);
    const k = Math.ceil((n - minN) / hop);
    const total = minN + k * hop;
    if (total === x.length) return x;
    const out = new Float64Array(total);
    out.set(x);
    return out;
}

// ─── Ağ ───
function dot(a, ai, b, bi, n) {
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, j = 0;
    for (const e = n - 3; j < e; j += 4) {
        s0 += a[ai + j] * b[bi + j];
        s1 += a[ai + j + 1] * b[bi + j + 1];
        s2 += a[ai + j + 2] * b[bi + j + 2];
        s3 += a[ai + j + 3] * b[bi + j + 3];
    }
    for (; j < n; j++) s0 += a[ai + j] * b[bi + j];
    return (s0 + s1) + (s2 + s3);
}

/** TensorFlow 'same' dolgusu: çıkış ceil(n/s); toplam dolgunun küçük yarısı başa */
const samePad = (n, s) => { const out = Math.ceil(n / s); return { out, before: Math.floor(Math.max((out - 1) * s + 3 - n, 0) / 2) }; };

class Yamnet {
    constructor(weights) { this.W = weights; }

    /** Bir 96×64 log-mel parçası → 521 olasılık */
    patch(mel, offset) {
        const W = this.W;
        // Katman 1: 3×3 evrişim, adım 2, 1 → 32 kanal. Etkinlikler [y][x][c] düzeninde.
        let H = PATCH, Wd = MELS, C = 32;
        let py = samePad(H, 2), px = samePad(Wd, 2);
        let cur = new Float64Array(py.out * px.out * C);
        const w1 = W['l1.w'], b1 = W['l1.b'];
        for (let y = 0; y < py.out; y++) for (let x = 0; x < px.out; x++) {
            const o = (y * px.out + x) * C;
            for (let c = 0; c < C; c++) {
                let s = b1[c];
                for (let ky = 0; ky < 3; ky++) {
                    const iy = y * 2 + ky - py.before;
                    if (iy < 0 || iy >= H) continue;
                    for (let kx = 0; kx < 3; kx++) {
                        const ix = x * 2 + kx - px.before;
                        if (ix < 0 || ix >= Wd) continue;
                        s += mel[offset + iy * MELS + ix] * w1[c * 9 + ky * 3 + kx];
                    }
                }
                cur[o + c] = s > 0 ? s : 0;
            }
        }
        H = py.out; Wd = px.out;
        for (let li = 0; li < LAYERS.length; li++) {
            const [stride, Cout] = LAYERS[li], n = li + 2;
            const dw = W[`l${n}.dw`], db = W[`l${n}.db`], pw = W[`l${n}.pw`], pb = W[`l${n}.pb`];
            py = samePad(H, stride); px = samePad(Wd, stride);
            const OH = py.out, OW = px.out;
            // Derinlemesine 3×3 + ReLU
            const d = new Float64Array(OH * OW * C);
            for (let y = 0; y < OH; y++) for (let x = 0; x < OW; x++) {
                const o = (y * OW + x) * C;
                for (let c = 0; c < C; c++) d[o + c] = db[c];
                for (let ky = 0; ky < 3; ky++) {
                    const iy = y * stride + ky - py.before;
                    if (iy < 0 || iy >= H) continue;
                    for (let kx = 0; kx < 3; kx++) {
                        const ix = x * stride + kx - px.before;
                        if (ix < 0 || ix >= Wd) continue;
                        const ii = (iy * Wd + ix) * C, wi = (ky * 3 + kx) * C;
                        for (let c = 0; c < C; c++) d[o + c] += cur[ii + c] * dw[wi + c];
                    }
                }
                for (let c = 0; c < C; c++) if (d[o + c] < 0) d[o + c] = 0;
            }
            // Noktasal 1×1 + ReLU
            // (dört çıkış kanalı birlikte: girdi bir kez okunur; kanal sayıları hep 4'ün katı)
            const p = new Float64Array(OH * OW * Cout);
            for (let pix = 0; pix < OH * OW; pix++) {
                const ii = pix * C, o = pix * Cout;
                for (let k = 0; k < Cout; k += 4) {
                    const w0 = k * C, w1 = w0 + C, w2 = w1 + C, w3 = w2 + C;
                    let s0 = pb[k], s1 = pb[k + 1], s2 = pb[k + 2], s3 = pb[k + 3];
                    for (let c = 0; c < C; c++) {
                        const v = d[ii + c];
                        s0 += pw[w0 + c] * v; s1 += pw[w1 + c] * v; s2 += pw[w2 + c] * v; s3 += pw[w3 + c] * v;
                    }
                    p[o + k] = s0 > 0 ? s0 : 0; p[o + k + 1] = s1 > 0 ? s1 : 0;
                    p[o + k + 2] = s2 > 0 ? s2 : 0; p[o + k + 3] = s3 > 0 ? s3 : 0;
                }
            }
            cur = p; C = Cout; H = OH; Wd = OW;
        }
        // Ortalama havuzlama + tam bağlı katman + sigmoid
        const emb = new Float64Array(C);
        for (let pix = 0; pix < H * Wd; pix++) for (let c = 0; c < C; c++) emb[c] += cur[pix * C + c];
        for (let c = 0; c < C; c++) emb[c] /= H * Wd;
        const out = new Float32Array(CLASSES), fw = W['fc.w'], fb = W['fc.b'];
        for (let k = 0; k < CLASSES; k++) out[k] = 1 / (1 + Math.exp(-(dot(fw, k * C, emb, 0, C) + fb[k])));
        return out;
    }

    /**
     * 16 kHz ses → parça başına 521 olasılık.
     * @param {Int16Array|Float32Array|Float64Array} pcm  Int16 ise −32768..32767, değilse −1..1
     * @param {{hopFrames?: number}} [opts]  parçalar arası adım (10 ms birimi; 48 = 0,48 sn, 96 = 0,96 sn)
     */
    scores(pcm, { hopFrames = 48 } = {}) {
        const x = new Float64Array(pcm.length);
        const k = pcm instanceof Int16Array ? 1 / 32768 : 1;
        for (let i = 0; i < pcm.length; i++) x[i] = pcm[i] * k;
        const { data, frames } = logMel(padWave(x, hopFrames));
        const out = [];
        for (let f = 0; f + PATCH <= frames; f += hopFrames) out.push(this.patch(data, f * MELS));
        return out;
    }
}

/** Ayrı iş parçacığında sınıflandırma (sunucu donmasın). Hata/zaman aşımında reddedilir. */
function scoresAsync(pcm, { file = MODEL_FILE, hopFrames = 48, timeoutMs = 120000 } = {}) {
    return new Promise((resolve, reject) => {
        const copy = pcm instanceof Int16Array ? new Int16Array(pcm) : Float32Array.from(pcm);
        const worker = new Worker(__filename, { workerData: { yamnet: true, file, hopFrames, pcm: copy } });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('YAMNet zaman aşımı')); }, timeoutMs);
        worker.once('message', (m) => { clearTimeout(timer); worker.terminate(); m && m.ok ? resolve(m.scores) : reject(new Error((m && m.error) || 'YAMNet hatası')); });
        worker.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
}

if (!isMainThread && workerData && workerData.yamnet) {
    try {
        const scores = new Yamnet(loadWeights(workerData.file)).scores(workerData.pcm, { hopFrames: workerData.hopFrames });
        parentPort.postMessage({ ok: true, scores });
    } catch (e) {
        parentPort.postMessage({ ok: false, error: e.message });
    }
}

module.exports = { Yamnet, loadWeights, logMel, available, scoresAsync, MODEL_FILE, SR, CLASSES };
