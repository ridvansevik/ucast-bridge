/**
 * SubSync — altyazıyı filmin sesine kendiliğinden hizalar (ffsubsync / alass yaklaşımı).
 *
 *  1. Filmin birkaç bölümünden ses okunur; 50 ms'lik dilimlerde "burada konuşuluyor mu?" çıkarılır.
 *     Bunu Silero VAD v6 sinir ağı yapar (src/SileroVad.js): müziği, patlamayı, kalabalık uğultusunu
 *     konuşmadan ayırır. Model dosyası yoksa ya da hata verirse konuşma bandının (200–3500 Hz)
 *     enerjisine bakan eski yönteme düşülür.
 *  2. Altyazı satırları aynı zaman çizelgesinde "yazı var / yok" dizisine çevrilir.
 *  3. İki dizi FFT ile her olası kaymada karşılaştırılır (çapraz ilinti); en iyi örtüşen kayma seçilir.
 *     Bu, birkaç yaygın kare hızı farkı (23,976 ↔ 25, 24 ↔ 25…) için ayrıca denenir: yanlış
 *     sürümün altyazısı filmin sonuna doğru giderek kayar, tek bir gecikmeyle düzelmez.
 *
 * Sonuç: altyazı zamanı t için doğru zaman = rate × t + offset (saniye).
 */
const { spawn } = require('child_process');
const { killTree, lowPriority } = require('./Processes');
const fs = require('fs');
const os = require('os');
const SubtitlePrep = require('./SubtitlePrep');
const MediaHeaders = require('./MediaHeaders');
const { HlsRelay } = require('./HlsRelay');
const SileroVad = require('./SileroVad');

const SR = 8000;              // ses örnekleme (konuşma için yeterli, okuması hızlı)
const FRAME = 0.05;           // 50 ms dilim
const FRAME_SAMPLES = Math.round(SR * FRAME);
const MAX_OFFSET = 600;       // en fazla ±10 dk kayma aranır
const MIN_AUDIO = 60;         // en az 1 dk ses: baştan sona konuşmalı kısa kliplerde hizalanacak desen olmuyor
const MOD_MEAN_W = 6;          // konuşma puanı: ±0,3 sn yerel ortalamadan sapma…
const MOD_STD_W = 6;           // …±0,3 sn içindeki dalgalanması
const TREND_W = 200;           // ±10 sn: bundan yavaş değişimler hizalamaya katılmaz
/** Denenecek hız oranları: altyazının hazırlandığı sürüm → bu sürüm */
const RATES = [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25, 24 / 23.976, 23.976 / 24];

// ─── FFT (yerinde, radix-2) ───
function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            let t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = (inverse ? 2 : -2) * Math.PI / len;
        const wr = Math.cos(ang), wi = Math.sin(ang);
        const half = len >> 1;
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < half; k++) {
                const a = i + k, b = a + half;
                const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
                re[b] = re[a] - xr; im[b] = im[a] - xi;
                re[a] += xr; im[a] += xi;
                const ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr; cr = ncr;
            }
        }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/**
 * Çapraz ilinti: out[o] = Σ_k a[k+o] · b[k]  (o ∈ [-maxLag, maxLag])
 * @returns {Float64Array} uzunluk 2·maxLag+1, ortası (index maxLag) o = 0
 */
function crossCorrelate(a, b, maxLag) {
    let n = 1;
    while (n < a.length + b.length) n <<= 1;
    const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
    ar.set(a); br.set(b);
    fft(ar, ai, false); fft(br, bi, false);
    for (let i = 0; i < n; i++) { // A · conj(B)
        const r = ar[i] * br[i] + ai[i] * bi[i];
        const im = ai[i] * br[i] - ar[i] * bi[i];
        ar[i] = r; ai[i] = im;
    }
    fft(ar, ai, true);
    const out = new Float64Array(2 * maxLag + 1);
    for (let o = -maxLag; o <= maxLag; o++) out[o + maxLag] = ar[(o + n) % n];
    return out;
}

// ─── Ses → konuşma dizisi ───

/** 16 bit PCM → 50 ms dilim enerjisi (dB) */
function frameEnergy(pcm) {
    const n = Math.floor(pcm.length / FRAME_SAMPLES);
    const out = new Float32Array(n);
    for (let f = 0; f < n; f++) {
        let s = 0;
        for (let i = f * FRAME_SAMPLES, e = i + FRAME_SAMPLES; i < e; i++) s += pcm[i] * pcm[i];
        out[f] = 10 * Math.log10(s / FRAME_SAMPLES + 1);
    }
    return out;
}

/** Kayan ortalama (±w dilim) */
function smooth(a, w) {
    const n = a.length, pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) { const lo = Math.max(0, i - w), hi = Math.min(n, i + w + 1); out[i] = (pre[hi] - pre[lo]) / (hi - lo); }
    return out;
}

/**
 * Konuşma puanı: enerjinin hece hızında (saniyede birkaç kez) inip çıkması.
 * Düz enerji film sesinde işe yaramıyor (müzik ve patlamalar da yüksek); konuşma ise sürekli
 * kesik kesiktir, müzik/uğultu düzdür. Puan = enerjinin yerel ortalamasından sapmasının yerel std'si.
 */
function speechScore(energy, meanW = MOD_MEAN_W, stdW = MOD_STD_W) {
    const m = smooth(energy, meanW);
    const d = new Float32Array(energy.length);
    for (let i = 0; i < energy.length; i++) d[i] = (energy[i] - m[i]) ** 2;
    const s = smooth(d, stdW);
    for (let i = 0; i < s.length; i++) s[i] = Math.sqrt(s[i]);
    return s;
}

/**
 * Enerji → konuşma (1) / yok (0). Eşik, puanı en yüksek dilimler toplamın `fraction` kadarı
 * olacak şekilde seçilir (altyazının kapladığı oranla aynı: iki dizi dengeli olsun). Tamamen
 * sessiz dilimler (film başı siyah ekran) hiçbir zaman konuşma sayılmaz.
 */
function voiceActivity(energy, fraction = 0.45) {
    const n = energy.length;
    const out = new Uint8Array(n);
    if (!n) return out;
    const score = speechScore(energy);
    const sorted = Float32Array.from(score).sort();
    const thr = sorted[Math.min(n - 1, Math.max(0, Math.floor(n * (1 - fraction))))];
    const eSorted = Float32Array.from(energy).sort();
    const floor = eSorted[Math.floor(n * 0.05)] + 3;
    for (let i = 0; i < n; i++) out[i] = score[i] >= thr && energy[i] > floor ? 1 : 0;
    return out;
}

const SILERO_THRESHOLD = 0.5;   // modelin önerdiği eşik
const SILERO_MIN_THRESHOLD = 0.15;
const GAP_FILL = 4;             // konuşma içindeki ≤200 ms'lik nefes araları doldurulur (altyazı satırı da bölünmez)

/**
 * Silero olasılıkları (32 ms parçalar) → 50 ms dilimlerde konuşma (1) / yok (0).
 * Eşik 0,5'tir; film sesinde konuşma kısık kaldığından bununla bulunan konuşma altyazının
 * kapladığı oranın yarısına bile ulaşmıyorsa eşik o orana göre (en az 0,15) indirilir.
 * @param {Float32Array} probs @param {number} frames dilim sayısı @param {number} [fraction]
 */
function speechFromProbs(probs, frames, fraction = 0.45) {
    const out = new Uint8Array(frames);
    if (!probs.length || !frames) return out;
    const step = FRAME * SileroVad.SR, chunk = SileroVad.CHUNK;
    const p = new Float32Array(frames);
    for (let f = 0; f < frames; f++) p[f] = probs[Math.min(probs.length - 1, Math.floor((f * step + step / 2) / chunk))];
    let thr = SILERO_THRESHOLD;
    const above = p.reduce((n, v) => n + (v >= thr ? 1 : 0), 0);
    if (above < frames * fraction * 0.5) {
        const sorted = Float32Array.from(p).sort();
        thr = Math.max(SILERO_MIN_THRESHOLD, Math.min(thr, sorted[Math.min(frames - 1, Math.max(0, Math.floor(frames * (1 - fraction))))]));
    }
    for (let f = 0; f < frames; f++) out[f] = p[f] >= thr ? 1 : 0;
    // Kısa araları doldur
    let last = -1;
    for (let f = 0; f < frames; f++) {
        if (!out[f]) continue;
        if (last >= 0 && f - last - 1 > 0 && f - last - 1 <= GAP_FILL) out.fill(1, last + 1, f);
        last = f;
    }
    return out;
}

/** Altyazı satırları (ms) → dilim dizisi (1 = yazı var), hız oranı uygulanmış */
function cueFrames(cues, length, rate = 1) {
    const out = new Uint8Array(length);
    for (const c of cues) {
        const a = Math.max(0, Math.floor(c.start * rate / 1000 / FRAME));
        const b = Math.min(length, Math.ceil(c.end * rate / 1000 / FRAME));
        for (let i = a; i < b; i++) out[i] = 1;
    }
    return out;
}

/**
 * Hizalamanın kendisi (saf fonksiyon: ses okumadan test edilebilir).
 * @param {{ start: number, speech: Uint8Array }[]} windows - filmin okunan bölümleri (start: sn)
 * @param {{ start: number, end: number }[]} cues - altyazı satırları (ms)
 * @param {{ duration?: number, rates?: number[], maxOffset?: number }} [opts]
 * @returns {{ offset: number, rate: number, score: number, confidence: number, coverage: number } | null}
 */
function align(windows, cues, { duration = 0, rates = RATES, maxOffset = MAX_OFFSET } = {}) {
    if (!cues.length || !windows.length) return null;
    const lastCue = cues.reduce((m, c) => Math.max(m, c.end), 0) / 1000;
    const total = Math.max(duration, lastCue * 1.05, ...windows.map(w => w.start + w.speech.length * FRAME)) + 5;
    const L = Math.ceil(total / FRAME);
    // Kısa videoda kayma, videonun yarısını aşamaz: yoksa örtüşmeyen kaymalar güveni şişirir
    // (baştan sona konuşmalı 40 sn'lik bir klipte bile "kesin" sanılan yanlış bir tepe çıkar).
    const maxLag = Math.min(Math.round(maxOffset / FRAME), L, Math.round(total / 2 / FRAME));
    // Konuşma dizisi: okunan bölümlerde ±1, okunmayan yerlerde 0 (hesaba katılmaz).
    // İki dizinin de yavaş değişen kısmı (ör. "filmin bu yarısı daha konuşmalı") çıkarılır: yoksa
    // ilinti her kaymada aynı genel eğilimi ölçer, gerçek eşleşmenin keskin tepesi kaybolur.
    const S = new Float64Array(L);
    let known = 0;
    for (const w of windows) {
        const s0 = Math.round(w.start / FRAME);
        const n = Math.min(w.speech.length, L - s0);
        if (n <= 0) continue;
        const raw = new Float32Array(n);
        for (let i = 0; i < n; i++) raw[i] = w.speech[i] ? 1 : -1;
        const trend = smooth(raw, TREND_W);
        for (let i = 0; i < n; i++) S[s0 + i] = raw[i] - trend[i];
        known += n;
    }
    if (known < MIN_AUDIO / FRAME) return null; // çok kısa ses: karar verilemez
    const guard = Math.round(5 / FRAME); // tepenin ±5 sn'si "aynı tepe" sayılır
    let best = null;
    for (const rate of rates) {
        const b = cueFrames(cues, L, rate);
        const raw = new Float32Array(L);
        for (let i = 0; i < L; i++) raw[i] = b[i] ? 1 : -1;
        const trend = smooth(raw, TREND_W);
        const B = new Float64Array(L);
        for (let i = 0; i < L; i++) B[i] = raw[i] - trend[i];
        const corr = crossCorrelate(S, B, maxLag);
        let peak = -Infinity, at = 0;
        for (let i = 0; i < corr.length; i++) if (corr[i] > peak) { peak = corr[i]; at = i; }
        // Güven: tepenin, geri kalan kaymaların dağılımına göre kaç standart sapma üstte olduğu
        let sum = 0, sq = 0, cnt = 0;
        for (let i = 0; i < corr.length; i++) {
            if (Math.abs(i - at) <= guard) continue;
            sum += corr[i]; sq += corr[i] * corr[i]; cnt++;
        }
        const mean = cnt ? sum / cnt : 0;
        const std = Math.sqrt(Math.max(1e-9, cnt ? sq / cnt - mean * mean : 1));
        const cand = { offset: Math.round((at - maxLag) * FRAME * 1000) / 1000, rate, score: peak / known, confidence: (peak - mean) / std };
        // Hız farkı ancak belirgin daha iyi örtüşüyorsa seçilir (yoksa düz kayma)
        if (!best || (rate === 1 ? cand.confidence > best.confidence : cand.confidence > best.confidence * 1.1)) best = cand;
    }
    best.coverage = known * FRAME;
    return best;
}

// ─── Okuma ───

/** Kaynağın [start, start+dur] aralığındaki sesini mono 8 kHz konuşma bandında okur */
/**
 * Kaynağın sesini okumak için FFmpeg girdi ayarları (başlıklar, HLS) ve ses eşlemesi.
 * Altyazı hizalaması ve telefondan dinleme (PhoneAudio) birlikte kullanır.
 * @returns {{ input: string, pre: string[], map: string[] }}
 */
function sourceInputArgs(src) {
    const input = src.audio || src.input;
    const pre = [];
    if (/^https?:\/\//i.test(input)) {
        const base = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' };
        // Film aracısına (127.0.0.1/relay) Referer/Origin gönderilmez: aracı siteye giderken kendisi ekler
        if (src.referer && !HlsRelay.isRelayUrl(input)) { base.Referer = src.referer; try { base.Origin = new URL(src.referer).origin; } catch (e) { /* geçersiz */ } }
        pre.push('-headers', MediaHeaders.toFfmpeg(MediaHeaders.merge(base, input)), '-rw_timeout', '15000000');
        if (src.isHls || /m3u8/i.test(input)) {
            pre.push('-extension_picky', '0', '-http_persistent', '0');
            if (!/m3u8/i.test(input)) pre.push('-f', 'hls');
        }
    }
    const map = !src.audio && Number.isInteger(src.audioIndex) ? ['-map', `0:a:${src.audioIndex}?`] : ['-map', '0:a:0?'];
    return { input, pre, map };
}

/** @param {{ bandpass?: boolean }} [o] bandpass: eski enerji yöntemi için konuşma bandı süzülür */
function readPcm(src, start, dur, timeoutMs = 120000, { bandpass = true } = {}) {
    return new Promise((resolve, reject) => {
        const { input, pre, map } = sourceInputArgs(src);
        const args = ['-hide_banner', '-v', 'error', '-nostdin', ...pre];
        args.push('-ss', String(Math.max(0, start)), '-t', String(dur), '-i', input, '-vn', '-sn', '-dn', ...map);
        if (bandpass) args.push('-af', 'highpass=f=200,lowpass=f=3500');
        args.push('-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1');
        const proc = lowPriority(spawn('ffmpeg', args, { windowsHide: true }));
        const chunks = []; let err = '';
        const timer = setTimeout(() => { killTree(proc); reject(new Error('Ses zamanında okunamadı.')); }, timeoutMs);
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err = (err + c).slice(-1500); });
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', () => {
            clearTimeout(timer);
            const buf = Buffer.concat(chunks);
            if (buf.length < SR * 2 * 5) return reject(new Error(`Videonun sesi okunamadı${err ? `: ${err.trim().split('\n').pop()}` : '.'}`));
            resolve(new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2)));
        });
    });
}

/** Altyazı dosyasındaki satırlar (SRT/VTT/ASS), ms */
function readCues(file) {
    const text = SubtitlePrep.decode(fs.readFileSync(file)).text;
    if (/\.(ass|ssa)$/i.test(file) || /^\s*\[Script Info\]/i.test(text)) {
        const cues = [];
        for (const line of text.split(/\r?\n/)) {
            const m = /^Dialogue:\s*[^,]*,(\d+:\d{2}:\d{2}[.:]\d{2}),(\d+:\d{2}:\d{2}[.:]\d{2}),/i.exec(line);
            if (!m) continue;
            const t = (s) => { const [h, mi, rest] = s.split(':'); return ((+h * 60 + +mi) * 60 + parseFloat(rest.replace(':', '.'))) * 1000; };
            const start = t(m[1]), end = t(m[2]);
            if (end > start) cues.push({ start, end });
        }
        return cues.sort((a, b) => a.start - b.start);
    }
    return SubtitlePrep.parseCues(text);
}

/** Filmin hangi bölümlerinin okunacağı: uzun filmlerde birkaç parça, kısa videoda tamamı */
function pickWindows(duration, { count = 4, length = 240 } = {}) {
    if (!(duration > 0)) return [{ start: 0, dur: length * 2 }];
    if (duration <= count * length * 1.2) return [{ start: 0, dur: Math.ceil(duration) }];
    const out = [];
    for (let i = 0; i < count; i++) {
        const center = duration * (i + 0.5) / count;
        out.push({ start: Math.max(0, Math.round(center - length / 2)), dur: length });
    }
    return out;
}

/**
 * Bir yayın/dosya için altyazı hizalamasını hesaplar.
 * @param {{ input: string, audio?: string, referer?: string, isHls?: boolean, audioIndex?: number }} src
 * @param {string} subtitleFile
 * @param {{ duration?: number, onProgress?: (done: number, total: number) => void }} [opts]
 */
/**
 * Bölümlerin konuşma dizileri. Silero varsa her bölüm ayrı iş parçacığında (en çok `parallel` tane
 * aynı anda) işlenir; hata verirse o bölüm için enerji yöntemine düşülür.
 */
async function detectSpeech(windows, fraction, { silero = true, parallel = Math.max(1, Math.floor(os.cpus().length / 2)), probabilities = SileroVad.probabilitiesAsync } = {}) {
    const out = new Array(windows.length);
    let method = silero ? 'silero' : 'energy', next = 0;
    const one = async (i) => {
        const w = windows[i], frames = Math.floor(w.pcm.length / FRAME_SAMPLES);
        if (silero) {
            try { out[i] = { start: w.start, speech: speechFromProbs(await probabilities(w.pcm), frames, fraction) }; return; }
            catch (e) { method = 'energy'; }
        }
        out[i] = { start: w.start, speech: voiceActivity(frameEnergy(w.pcm), fraction) };
    };
    await Promise.all(Array.from({ length: Math.min(parallel, windows.length) }, async () => {
        while (next < windows.length) await one(next++);
    }));
    return { speech: out, method };
}

async function analyze(src, subtitleFile, { duration = 0, onProgress, silero = SileroVad.available() } = {}) {
    const cues = readCues(subtitleFile);
    if (cues.length < 10) throw Object.assign(new Error('Altyazıda hizalamaya yetecek satır yok.'), { code: 'SUBSYNC_FEW_CUES' });
    // Uzun filmde daha çok bölüm: hem güven artar hem kare hızı farkı (zamanla büyüyen kayma) daha iyi görülür
    const plan = pickWindows(duration, { count: duration > 2400 ? 6 : 4 });
    const windows = [];
    let done = 0;
    // İkişer ikişer okunur: uzak yayında bağlantı sayısı makul kalsın
    for (let i = 0; i < plan.length; i += 2) {
        const part = await Promise.all(plan.slice(i, i + 2).map(async (w) => {
            const pcm = await readPcm(src, w.start, w.dur, undefined, { bandpass: !silero });
            onProgress && onProgress(++done, plan.length);
            return { start: w.start, pcm };
        }));
        windows.push(...part);
    }
    // Konuşma oranı: okunan bölümlerde altyazının kapladığı oran kadar (en az %20, en çok %70)
    const covered = (from, to) => cues.reduce((s, c) => s + Math.max(0, Math.min(c.end, to) - Math.max(c.start, from)), 0);
    const totalMs = windows.reduce((s, w) => s + w.pcm.length / SR * 1000, 0);
    const subMs = windows.reduce((s, w) => s + covered(w.start * 1000, (w.start + w.pcm.length / SR) * 1000), 0);
    const fraction = Math.min(0.7, Math.max(0.2, totalMs ? subMs / totalMs : 0.45));
    const { speech, method } = await detectSpeech(windows, fraction, { silero });
    const r = align(speech, cues, { duration });
    if (!r) throw Object.assign(new Error('Hizalama için yeterli ses okunamadı.'), { code: 'SUBSYNC_NO_AUDIO' });
    // Ses ayrı listedeyse ve görüntüyle arasındaki başlangıç farkı dönüştürmede kaydırıldıysa (audioOffset)
    // altyazı da aynı kadar kaydırılır: hizalama sesin kendi zamanına göre bulundu.
    const aOff = src.audio ? Number(src.audioOffset) || 0 : 0;
    if (aOff) r.offset = Math.round((r.offset + aOff) * 1000) / 1000;
    r.cues = cues.length;
    r.vad = method;
    return r;
}

/** Güven eşiği: bunun altında sonuç uygulanmaz (yanlış hizalama, hizasızdan kötüdür) */
const MIN_CONFIDENCE = 5;

/**
 * Altyazı dosyasının zamanlarını hız oranıyla çarpar (yerinde). Kayma ayrıca (subDelay) uygulanır.
 */
function rescaleFile(file, rate) {
    if (!(rate > 0) || Math.abs(rate - 1) < 1e-6) return;
    const text = fs.readFileSync(file, 'utf8');
    if (/\.(ass|ssa)$/i.test(file)) {
        const fmt = (ms) => {
            const cs = Math.max(0, Math.round(ms / 10));
            const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100;
            return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
        };
        const t = (s) => { const [h, mi, rest] = s.split(':'); return ((+h * 60 + +mi) * 60 + parseFloat(rest)) * 1000; };
        const out = text.replace(/^(Dialogue:\s*[^,]*,)(\d+:\d{2}:\d{2}\.\d{2}),(\d+:\d{2}:\d{2}\.\d{2}),/gim,
            (all, head, a, b) => `${head}${fmt(t(a) * rate)},${fmt(t(b) * rate)},`);
        fs.writeFileSync(file, out, 'utf8');
        return;
    }
    const cues = SubtitlePrep.parseCues(text).map(c => ({ ...c, start: c.start * rate, end: c.end * rate }));
    fs.writeFileSync(file, SubtitlePrep.toSrt(cues), 'utf8');
}

module.exports = { analyze, sourceInputArgs, align, voiceActivity, speechFromProbs, detectSpeech, frameEnergy, cueFrames, crossCorrelate, fft, readCues, pickWindows, rescaleFile, RATES, FRAME, MIN_CONFIDENCE };
