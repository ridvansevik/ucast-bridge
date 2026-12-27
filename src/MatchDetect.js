/**
 * MatchDetect — canlı yayının sesinden "bu bir maç mı?" kararı.
 *
 * TV'ye giden yayının (MPEG-TS) bir kopyası belli aralıklarla kısa süre ayrı bir FFmpeg'e verilir ve
 * yalnızca sesi 16 kHz'e çözülür; IPTV'ye ek bağlantı açılmaz. Ses YAMNet'ten (src/Yamnet.js) geçer;
 * 521 ses türünün olasılıkları küçük bir lojistik bağlanım modeline (models/match-model.json) verilir.
 * Model, maç yayınlarını (futbol, basketbol, voleybol, hentbol, tenis; seyirci ve spiker sesi) haber,
 * dizi, film, konser, stüdyo programı gibi yayınlardan ayırmak için eğitildi (models/README.md).
 *
 * Karar tek bir örneğe dayanmaz: son 5 örneğin (30 sn arayla, ~2,5 dk) 4'ü maç diyorsa açılır, 4'ü maç
 * değil diyorsa kapanır; iki değişiklik arasında en az 4 dakika geçer. Her değişiklik yayında kısa bir
 * takılma demektir.
 *
 * Kanal hafızası: her kanal için son kararlar `veri/mac-kanallari.json` dosyasında tutulur. Aynı kanal
 * yeniden açıldığında ilk karar buradan (yoksa kanal adından: "spor", "sport", "bein"…) gelir.
 */
const fs = require('fs');
const { killTree, lowPriority } = require('./Processes');
const path = require('path');
const { spawn } = require('child_process');
const Yamnet = require('./Yamnet');

const MODEL_FILE = path.join(__dirname, '..', 'models', 'match-model.json');

// ─── Model ───
let _model;
function loadModel(file = MODEL_FILE) {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(m.w) || !Array.isArray(m.mu) || !Array.isArray(m.sd) || m.w.length !== m.mu.length) throw new Error('Maç modeli bozuk.');
    return m;
}
function model() {
    if (_model === undefined) { try { _model = loadModel(); } catch (e) { _model = null; } }
    return _model;
}
function available() { return Yamnet.available() && !!model(); }

/**
 * Parça olasılıkları (her biri 521 değer) → maç olasılığı 0–1.
 * Özellik: parçaların ortalamasının logaritması (model.classes verilmişse sadece o sınıflar).
 */
function matchProbability(scores, m = model()) {
    if (!m || !scores || !scores.length) return null;
    const idx = m.classes || null;
    let z = m.b;
    for (let j = 0; j < m.w.length; j++) {
        const k = idx ? idx[j] : j;
        let s = 0;
        for (const p of scores) s += p[k];
        const f = Math.log(Math.min(1, Math.max(1e-4, s / scores.length)));
        z += ((f - m.mu[j]) / m.sd[j]) * m.w[j];
    }
    return 1 / (1 + Math.exp(-z));
}

// ─── Kanal adı ve hafıza ───
const SPORT_NAME = /\b(spor|sports?|bein|exxen|eurosport|dazn|nba|euroleague|ma[cç]|derbi|s ?sport|tivibu ?spor|tabii ?spor)\b/i;
const nameLooksSport = (title) => { const t = String(title || ''); return SPORT_NAME.test(t) || SPORT_NAME.test(t.toLocaleLowerCase('tr')); };

/** Yayının hafıza anahtarı: kanal adı (varsayılan başlık değilse), yoksa adresin sunucu + yolu */
function channelKey(data) {
    const t = String((data && data.title) || '').trim();
    if (t && t !== 'SunGate Video') return 't|' + t.toLowerCase();
    try { const u = new URL(String(data.video)); return 'u|' + u.host + u.pathname; } catch (e) { return null; }
}

class ChannelMemory {
    /** @param {{file?: string|null, now?: () => number}} o  file: null → diske yazılmaz (test) */
    constructor({ file = require('./Paths').data('mac-kanallari.json'), now = Date.now } = {}) {
        this.file = file; this.now = now; this.map = {};
        if (file) { try { this.map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { this.map = {}; } }
    }
    /** Hafızadaki karar: true/false; bilinmiyorsa null */
    verdict(key) {
        const e = key && this.map[key];
        return e && e.n >= 2 ? e.p >= 0.5 : null;
    }
    /** Bir ölçüm ekler (kayan ortalama) */
    note(key, p) {
        if (!key || typeof p !== 'number') return;
        const e = this.map[key] || { p, n: 0 };
        e.p = e.n ? e.p * 0.8 + p * 0.2 : p;
        e.n = Math.min(e.n + 1, 1000);
        e.t = this.now();
        this.map[key] = e;
        const keys = Object.keys(this.map);
        if (keys.length > 500) {   // en eskiler silinir
            keys.sort((a, b) => (this.map[a].t || 0) - (this.map[b].t || 0)).slice(0, keys.length - 500).forEach(k => delete this.map[k]);
        }
        this._save();
    }
    _save() {
        if (!this.file || this._saving) return;
        this._saving = setTimeout(() => {
            this._saving = null;
            try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.map)); } catch (e) { /* önemsiz */ }
        }, 2000);
        if (this._saving.unref) this._saving.unref();
    }
}

let _memory = null;
const memory = () => (_memory || (_memory = new ChannelMemory()));

/** Yayın açılırken ilk karar: kanal hafızası, yoksa kanal adı */
function initialVerdict(data, mem = memory()) {
    const v = mem.verdict(channelKey(data));
    if (v !== null) return { match: v, why: 'kanal hafızası' };
    if (nameLooksSport(data && data.title)) return { match: true, why: 'kanal adı' };
    return { match: false, why: 'bilinmiyor' };
}

// ─── Karar (eşik + gecikme) ───
/**
 * Son `window` ölçümün en az `need` tanesi yüksek eşiğin (onHigh) üstündeyse "maç", en az `need` tanesi
 * düşük eşiğin (offLow) altındaysa "maç değil". Tek tük yüksek anlar (filmde kalabalık sahnesi, şovda alkış,
 * stadyum konseri) açtırmaz; maçta kısa sessizlikler kapattırmaz. İki değişiklik arasında en az minSwitchMs.
 */
class MatchDecider {
    constructor({ initial = false, now = Date.now, onHigh = 0.8, offLow = 0.3, window = 5, need = 4, minSwitchMs = 4 * 60000 } = {}) {
        this.match = !!initial; this.now = now; this.onHigh = onHigh; this.offLow = offLow;
        this.window = window; this.need = need; this.minSwitchMs = minSwitchMs; this.history = []; this.lastSwitch = -Infinity;   // ilk değişiklik beklemez
    }
    /** Yeni ölçüm; karar değiştiyse yeni kararı (true/false), değişmediyse null döner */
    push(p) {
        if (typeof p !== 'number' || !Number.isFinite(p)) return null;
        this.history.push(p);
        if (this.history.length > this.window) this.history.shift();
        const count = this.match ? this.history.filter(v => v <= this.offLow).length : this.history.filter(v => v >= this.onHigh).length;
        if (count < this.need || this.now() - this.lastSwitch < this.minSwitchMs) return null;
        this.match = !this.match; this.lastSwitch = this.now(); this.history = [];
        return this.match;
    }
}

// ─── Yayından ses örneği alma ───
/**
 * TV'ye giden TS akışının kopyasından düzenli aralıklarla ses örneği alır ve sınıflandırır.
 * feed(chunk) her çıktı parçasında çağrılır (kopyalanmaz; örnek alınmıyorsa hemen döner).
 */
class StreamSampler {
    /**
     * @param {{ everyMs?: number, sampleMs?: number, classify?: (pcm: Int16Array) => Promise<number|null>,
     *           onResult: (p: number) => void, spawnFn?: Function, ffmpeg?: string, now?: () => number,
     *           setTimer?: Function, clearTimer?: Function }} o
     */
    constructor({ everyMs = 20000, sampleMs = 10000, classify = classifyPcm, onResult, spawnFn = spawn, ffmpeg = 'ffmpeg',
        setTimer = setTimeout, clearTimer = clearTimeout, kill = killTree, firstDelayMs = 15000 } = {}) {
        this.everyMs = everyMs; this.sampleMs = sampleMs; this.classify = classify; this.onResult = onResult;
        this.spawnFn = spawnFn; this.ffmpeg = ffmpeg; this.clearTimer = clearTimer; this.kill = kill;
        // Sayaçlar sunucunun kapanmasını bekletmez
        this.setTimer = (fn, ms) => { const t = setTimer(fn, ms); if (t && t.unref) t.unref(); return t; };
        this.proc = null; this.busy = false; this.stopped = false;
        this.timer = this.setTimer(() => this._begin(), firstDelayMs);
    }

    feed(chunk) {
        const p = this.proc;
        if (!p || !p.stdin || p.stdin.destroyed) return;
        // Çözücü yetişemiyorsa parça atlanır (TV'ye giden yayın hiç beklemez; TS çözücü yeniden hizalanır)
        if (p.stdin.writableLength > 4 * 1024 * 1024) return;
        try { p.stdin.write(chunk); } catch (e) { /* çözücü kapandı */ }
    }

    _begin() {
        if (this.stopped || this.busy) return this._schedule();
        this.busy = true;
        const chunks = [];
        let proc;
        try {
            proc = this.spawnFn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'mpegts', '-i', 'pipe:0',
                '-vn', '-sn', '-dn', '-map', '0:a:0?', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], { windowsHide: true });
        } catch (e) { this.busy = false; return this._schedule(); }
        this.proc = lowPriority(proc);
        proc.on('error', () => { /* close olayı ilerletir */ });
        if (proc.stdin) proc.stdin.on('error', () => { });
        proc.stdout.on('data', (d) => chunks.push(d));
        const endTimer = this.setTimer(() => { try { proc.stdin.end(); } catch (e) { } }, this.sampleMs);
        const killTimer = this.setTimer(() => { this.kill(proc); }, this.sampleMs + 15000);
        proc.on('close', () => {
            this.clearTimer(endTimer); this.clearTimer(killTimer);
            if (this.proc === proc) this.proc = null;
            const buf = Buffer.concat(chunks);
            const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
            const done = (p) => { this.busy = false; if (!this.stopped && typeof p === 'number') this.onResult(p); this._schedule(); };
            // En az 3 sn ses yoksa (sessiz kanal, ses parçası yok) sınıflandırılmaz
            if (this.stopped || pcm.length < 3 * Yamnet.SR) return done(null);
            Promise.resolve().then(() => this.classify(pcm)).then(done, () => done(null));
        });
    }

    _schedule() {
        if (this.stopped) return;
        this.clearTimer(this.timer);
        this.timer = this.setTimer(() => this._begin(), this.everyMs);
    }

    stop() {
        this.stopped = true;
        this.clearTimer(this.timer);
        if (this.proc) { this.kill(this.proc); this.proc = null; }
    }
}

/** 16 kHz ses → maç olasılığı (YAMNet ayrı iş parçacığında, parçalar arası 0,96 sn) */
async function classifyPcm(pcm) {
    if (!available()) return null;
    const scores = await Yamnet.scoresAsync(pcm, { hopFrames: 96, timeoutMs: 60000 });
    return matchProbability(scores);
}

module.exports = {
    available, loadModel, matchProbability, classifyPcm, nameLooksSport, channelKey, initialVerdict,
    ChannelMemory, MatchDecider, StreamSampler, memory, MODEL_FILE,
    _setModel: (m) => { _model = m; }, _setMemory: (m) => { _memory = m; }
};
