/**
 * SileroVad — Silero VAD v6 konuşma algılayıcısının (MIT, snakers4/silero-vad) saf JavaScript ile
 * çalıştırılması. ONNX çalıştırıcısı (~300 MB) gerekmez: modelin 8 kHz dalı küçüktür (STFT, 4 evrişim
 * katmanı, tek LSTM hücresi) ve burada elle hesaplanır. Ağırlıklar resmi `models/silero_vad.onnx`
 * dosyasından okunur.
 *
 * Girdi: 8 kHz tek kanal ses, 256 örneklik (32 ms) parçalar; her parçaya önceki parçanın son 32
 * örneği eklenir (modelin kendi kullanımı böyledir). Çıktı: parça başına 0–1 konuşma olasılığı.
 *
 * Uzun ses ana iş parçacığını kilitlemesin diye `probabilitiesAsync` hesabı ayrı bir Worker'da yapar.
 */
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const MODEL_FILE = path.join(__dirname, '..', 'models', 'silero_vad.onnx');
const SR = 8000;
const CHUNK = 256;            // 32 ms
const CONTEXT = 32;
const HIDDEN = 128;

// ─── Küçük protobuf okuyucu: ONNX dosyasındaki ağırlık tensörlerini (initializer) toplar ───
function readVarint(buf, pos) {
    let v = 0, mul = 1, b;
    do { b = buf[pos.i++]; v += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return v;
}

/** Bir protobuf iletisinin alanları: [{ field, wire, value | start,end }] */
function fields(buf, start, end) {
    const out = [], pos = { i: start };
    while (pos.i < end) {
        const key = readVarint(buf, pos), field = Math.floor(key / 8), wire = key & 7;
        if (wire === 0) out.push({ field, wire, value: readVarint(buf, pos) });
        else if (wire === 1) { out.push({ field, wire, start: pos.i, end: pos.i + 8 }); pos.i += 8; }
        else if (wire === 5) { out.push({ field, wire, start: pos.i, end: pos.i + 4 }); pos.i += 4; }
        else if (wire === 2) { const len = readVarint(buf, pos); out.push({ field, wire, start: pos.i, end: pos.i + len }); pos.i += len; }
        else throw new Error(`ONNX dosyası okunamadı (bilinmeyen tür ${wire}).`);
    }
    return out;
}

const str = (buf, f) => buf.toString('utf8', f.start, f.end);

/** TensorProto → { name, dims, data: Float32Array } (yalnız float) */
function readTensor(buf, f) {
    let name = '', type = 0, raw = null; const dims = []; let floats = null;
    for (const x of fields(buf, f.start, f.end)) {
        if (x.field === 1) {
            if (x.wire === 0) dims.push(x.value);
            else { const p = { i: x.start }; while (p.i < x.end) dims.push(readVarint(buf, p)); }
        } else if (x.field === 2) type = x.value;
        else if (x.field === 8) name = str(buf, x);
        else if (x.field === 9) raw = x;
        else if (x.field === 4 && x.wire === 2) floats = x;
    }
    if (type !== 1) return null;
    const src = raw || floats;
    if (!src) return null;
    const bytes = Buffer.from(buf.subarray(src.start, src.end)); // hizalı kopya
    return { name, dims, data: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4) };
}

/** GraphProto içindeki (alt grafikler dahil) tüm ağırlıklar */
function collectInitializers(buf, g, out) {
    for (const x of fields(buf, g.start, g.end)) {
        if (x.field === 5) { const t = readTensor(buf, x); if (t) out[t.name] = t; }
        else if (x.field === 1) { // NodeProto → attribute (5) → AttributeProto.g (6)
            for (const a of fields(buf, x.start, x.end)) {
                if (a.field !== 5) continue;
                for (const ag of fields(buf, a.start, a.end)) if (ag.field === 6) collectInitializers(buf, ag, out);
            }
        }
    }
    return out;
}

const NEEDED = {
    basis: [130, 1, 128],
    'encoder.0.reparam_conv.weight': [128, 65, 3], 'encoder.0.reparam_conv.bias': [128],
    'encoder.1.reparam_conv.weight': [64, 128, 3], 'encoder.1.reparam_conv.bias': [64],
    'encoder.2.reparam_conv.weight': [64, 64, 3], 'encoder.2.reparam_conv.bias': [64],
    'encoder.3.reparam_conv.weight': [128, 64, 3], 'encoder.3.reparam_conv.bias': [128],
    'decoder.rnn.weight_ih': [512, 128], 'decoder.rnn.weight_hh': [512, 128],
    'decoder.rnn.bias_ih': [512], 'decoder.rnn.bias_hh': [512],
    'decoder.decoder.2.weight': [1, 128, 1], 'decoder.decoder.2.bias': [1],
};

let cached = null;
/** Modelin 8 kHz ağırlıkları (bir kez okunur) */
function loadWeights(file = MODEL_FILE) {
    if (cached && cached.file === file) return cached.w;
    const buf = fs.readFileSync(file);
    const graph = fields(buf, 0, buf.length).find(f => f.field === 7);
    if (!graph) throw new Error('ONNX dosyasında model bulunamadı.');
    const all = collectInitializers(buf, graph, {});
    const w = {};
    for (const [key, shape] of Object.entries(NEEDED)) {
        const t = all[key === 'basis' ? '8k/stft.forward_basis_buffer' : `8k/${key}`];
        if (!t || t.dims.join() !== shape.join()) throw new Error(`Silero VAD modeli beklenen biçimde değil (${key}).`);
        w[key] = Float64Array.from(t.data); // hesap çift duyarlıkta: dönüşüm maliyeti yok
    }
    for (const [i, cout, cin] of [[0, 128, 65], [1, 64, 128], [2, 64, 64], [3, 128, 64]]) {
        const k = `encoder.${i}.reparam_conv.weight`;
        w[k] = convWeights(w[k], cout, cin);
    }
    cached = { file, w };
    return w;
}

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

/** İç çarpım; dört ayrı toplayıcı işlemcinin toplama hattını doldurur (tek toplayıcıdan ~2 kat hızlı) */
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

/** Evrişim ağırlıklarını [cout][cin][3] → [cout][3][cin] düzenine çevirir (iç döngü bitişik okunsun) */
function convWeights(W, cout, cin) {
    const out = new Float64Array(W.length);
    for (let o = 0; o < cout; o++) for (let c = 0; c < cin; c++) for (let k = 0; k < 3; k++) out[(o * 3 + k) * cin + c] = W[(o * cin + c) * 3 + k];
    return out;
}

/** 1B evrişim (çekirdek 3, dolgu 1) + ReLU. Girdi ve çıktı zaman öncelikli: [len][cin] → [lout][cout] */
function conv3Relu(inp, cin, len, W, B, cout, stride) {
    const lout = Math.floor((len + 2 - 3) / stride) + 1;
    const out = new Float64Array(lout * cout);
    for (let t = 0; t < lout; t++) {
        const c0 = t * stride - 1;
        for (let o = 0; o < cout; o++) {
            let s = B[o];
            for (let k = 0; k < 3; k++) {
                const p = c0 + k;
                if (p < 0 || p >= len) continue;
                s += dot(W, (o * 3 + k) * cin, inp, p * cin, cin);
            }
            out[t * cout + o] = s > 0 ? s : 0;
        }
    }
    return { out, len: lout };
}

class SileroVad {
    constructor(weights = loadWeights()) {
        this.w = weights;
        this.x = new Float64Array(CHUNK + 2 * CONTEXT);  // bağlam + parça + yansıma dolgusu
        this.mag = new Float64Array(4 * 65);
        this.gates = new Float64Array(512);
        this.reset();
    }

    reset() {
        this.h = new Float64Array(HIDDEN);
        this.c = new Float64Array(HIDDEN);
        this.ctx = new Float64Array(CONTEXT);
    }

    /** 256 örneklik parça (−1…1) → konuşma olasılığı */
    process(chunk) {
        const { w, x, mag } = this;
        x.set(this.ctx, 0);
        x.set(chunk, CONTEXT);
        const n = CONTEXT + CHUNK;                        // 288
        for (let j = 0; j < CONTEXT; j++) x[n + j] = x[n - 2 - j]; // sağa yansıma dolgusu
        this.ctx.set(chunk.subarray(CHUNK - CONTEXT));

        // STFT (öğrenilmiş taban ile evrişim, adım 64): 4 zaman dilimi × 65 frekans büyüklüğü
        const basis = w.basis;
        for (let t = 0; t < 4; t++) {
            const off = t * 64;
            for (let f = 0; f < 65; f++) {
                const re = dot(basis, f * 128, x, off, 128), im = dot(basis, (f + 65) * 128, x, off, 128);
                mag[t * 65 + f] = Math.sqrt(re * re + im * im);
            }
        }
        let e = conv3Relu(mag, 65, 4, w['encoder.0.reparam_conv.weight'], w['encoder.0.reparam_conv.bias'], 128, 1);
        e = conv3Relu(e.out, 128, e.len, w['encoder.1.reparam_conv.weight'], w['encoder.1.reparam_conv.bias'], 64, 2);
        e = conv3Relu(e.out, 64, e.len, w['encoder.2.reparam_conv.weight'], w['encoder.2.reparam_conv.bias'], 64, 2);
        e = conv3Relu(e.out, 64, e.len, w['encoder.3.reparam_conv.weight'], w['encoder.3.reparam_conv.bias'], 128, 1);
        const feat = e.out;                                // zaman 0'ın 128 özelliği

        // LSTM hücresi
        const g = this.gates, Wi = w['decoder.rnn.weight_ih'], Wh = w['decoder.rnn.weight_hh'];
        const bi = w['decoder.rnn.bias_ih'], bh = w['decoder.rnn.bias_hh'], h = this.h, c = this.c;
        for (let r = 0; r < 512; r++) {
            g[r] = bi[r] + bh[r] + dot(Wi, r * HIDDEN, feat, 0, HIDDEN) + dot(Wh, r * HIDDEN, h, 0, HIDDEN);
        }
        let out = w['decoder.decoder.2.bias'][0];
        const dw = w['decoder.decoder.2.weight'];
        for (let j = 0; j < HIDDEN; j++) {
            const cj = sigmoid(g[HIDDEN + j]) * c[j] + sigmoid(g[j]) * Math.tanh(g[2 * HIDDEN + j]);
            c[j] = cj;
            const hj = sigmoid(g[3 * HIDDEN + j]) * Math.tanh(cj);
            h[j] = hj;
            if (hj > 0) out += dw[j] * hj;
        }
        return sigmoid(out);
    }

    /** 8 kHz ses (Float32 −1…1 ya da Int16) → 32 ms parça başına olasılıklar */
    probabilities(samples) {
        const f = samples instanceof Int16Array ? Float32Array.from(samples, v => v / 32768) : samples;
        const n = Math.floor(f.length / CHUNK), out = new Float32Array(n);
        this.reset();
        for (let k = 0; k < n; k++) out[k] = this.process(f.subarray(k * CHUNK, (k + 1) * CHUNK));
        return out;
    }
}

/** Model dosyası var ve okunabiliyor mu */
function available(file = MODEL_FILE) {
    try { loadWeights(file); return true; } catch (e) { return false; }
}

/** Olasılıkları ayrı bir iş parçacığında hesaplar (sunucu bu arada yanıt vermeye devam eder) */
function probabilitiesAsync(pcm, { file = MODEL_FILE, timeoutMs = 300000 } = {}) {
    return new Promise((resolve, reject) => {
        const copy = Int16Array.from(pcm);
        const worker = new Worker(__filename, { workerData: { sileroVad: true, file, pcm: copy } });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('Konuşma algılama zamanında bitmedi.')); }, timeoutMs);
        worker.once('message', (m) => { clearTimeout(timer); worker.terminate(); m.error ? reject(new Error(m.error)) : resolve(m.probs); });
        worker.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
}

if (!isMainThread && workerData && workerData.sileroVad) {
    try {
        const probs = new SileroVad(loadWeights(workerData.file)).probabilities(workerData.pcm);
        parentPort.postMessage({ probs }, [probs.buffer]);
    } catch (e) {
        parentPort.postMessage({ error: e.message });
    }
}

module.exports = { SileroVad, loadWeights, available, probabilitiesAsync, MODEL_FILE, SR, CHUNK };
