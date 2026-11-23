/**
 * VodHls — Filmler için "baştan tam uzunlukta" HLS (VOD) yayını.
 *
 * Eski yöntemde FFmpeg filmi baştan sona kodlarken liste parça parça BÜYÜYORDU (EVENT listesi).
 * Kutunun oynatıcısı böyle bir listeyi canlı yayın gibi yeniliyor; bu da başa sarmaya, henüz
 * kodlanmamış dakikaya sarılamamaya ve süre çubuğunun yanlış görünmesine yol açıyordu.
 *
 * Bu modülde TV'ye ilk anda filmin TAMAMINI anlatan, sonu belli (#EXT-X-ENDLIST) bir liste verilir.
 * Parçalar istendikçe üretilir:
 *   - TV sırayla izlerken FFmpeg önden gider (gerçek zamanın birkaç katı hızla, işlemciyi yormadan).
 *   - TV kumandayla ileri/geri sararsa ve o parça yoksa FFmpeg tam o parçadan yeniden başlatılır.
 *   - Zaman damgaları filmin gerçek saniyesine kaydırılır: sarmadan sonra görüntü/ses kaymaz.
 * Böylece film baştan sona sarılabilir, kutu listeyi yenilemez, başa dönme olmaz.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Logger = require('./Logger');

const SEGMENT_SEC = 6;
const LOOKAHEAD = 4;          // çalışan FFmpeg'in bu kadar parça ilerisi istenirse beklenir, yeniden başlatılmaz
const KEEP_BEHIND = 60;       // izlenen yerin 6 dakika gerisindeki parçalar silinir (disk dolmasın)
const WAIT_MS = 60000;
const IDLE_MS = 180000;       // 3 dk parça istenmezse kodlayıcı durdurulur        // bir parçanın hazırlanması için en fazla bekleme

/**
 * Parça başlangıç saniyeleri (saf fonksiyon: test edilebilir).
 * - Görüntü kopyalanıyorsa (remux) parçalar sadece anahtar karelerden kesilebilir: her parça,
 *   öncekinden en az 6 sn sonraki ilk anahtar karede başlar.
 * - Dönüştürmede anahtar kareler FFmpeg'e biz koydurduğumuz için düz 6 sn aralık kullanılır.
 * Sondaki 1,5 sn'den kısa artık parça bir öncekine eklenir (bazı oynatıcılar çok kısa son parçada takılır).
 * @param {number} duration - toplam süre (sn)
 * @param {number[]|null} [keyframes] - anahtar kare saniyeleri (artan)
 * @param {number} [segLen=6]
 * @returns {number[]}
 */
function planSegments(duration, keyframes = null, segLen = SEGMENT_SEC) {
    const starts = [0];
    if (keyframes && keyframes.length > 1) {
        for (const k of keyframes) {
            if (k >= starts[starts.length - 1] + segLen && k < duration - 1.5) starts.push(k);
        }
    } else {
        for (let t = segLen; t < duration - 1.5; t += segLen) starts.push(t);
    }
    return starts;
}

/**
 * VOD liste metni (saf fonksiyon).
 * @param {number[]} starts - parça başlangıçları
 * @param {number} duration
 * @param {number} [first=0] - listenin başladığı parça (başlangıç dakikası seçildiyse)
 */
function buildPlaylist(starts, duration, first = 0) {
    const durs = starts.map((s, i) => Math.max(0.1, (i + 1 < starts.length ? starts[i + 1] : duration) - s));
    const target = Math.ceil(Math.max(...durs.slice(first)));
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`,
        `#EXT-X-MEDIA-SEQUENCE:${first}`, '#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let i = first; i < starts.length; i++) lines.push(`#EXTINF:${durs[i].toFixed(3)},`, `${i}.ts`);
    lines.push('#EXT-X-ENDLIST', '');
    return lines.join('\n');
}

/** Verilen saniyenin düştüğü parça */
function segmentAt(starts, sec) {
    let i = 0;
    while (i + 1 < starts.length && starts[i + 1] <= sec + 0.001) i++;
    return i;
}

class VodSession {
    /**
     * @param {object} o
     * @param {import('./TranscodeEngine')} o.engine
     * @param {object} o.data - TranscodeEngine._buildArgs verisi (startTime hariç)
     * @param {string} o.baseDir - hls_output klasörü
     * @param {number} o.duration
     * @param {number[]|null} [o.keyframes] - görüntü kopyalanıyorsa anahtar kareler
     * @param {number} [o.startTime] - başlangıç dakikası (sn)
     * @param {(sec: number) => void} [o.onSeek] - TV kendi kumandasıyla sarınca çağrılır
     */
    constructor(o) {
        this.id = crypto.randomBytes(6).toString('hex');
        this.engine = o.engine;
        this.data = o.data;
        this.copy = !!o.data.videoCopy;
        this.duration = o.duration;
        this.starts = planSegments(o.duration, this.copy ? o.keyframes : null);
        this.first = segmentAt(this.starts, Number(o.startTime) || 0);
        this.onSeek = o.onSeek || (() => {});
        this.dir = path.join(o.baseDir, `vod_${this.id}`);
        fs.mkdirSync(this.dir, { recursive: true });
        /** @type {Map<number, string>} tamamlanan parça → dosya */
        this.done = new Map();
        this.run = null;
        this.runNo = 0;
        this.reqGen = 0;
        this.lastReq = -1;
        this.closed = false;
        this.lastReqAt = Date.now();
        // TV uzun süre parça istemezse (duraklatıldı / kapatıldı) kodlayıcı boşa çalışmasın.
        // Devam edince sıradaki parça istenir ve kodlayıcı oradan yeniden başlar.
        this._idle = setInterval(() => {
            if (this.run && !this.run.exited && Date.now() - this.lastReqAt > IDLE_MS) {
                Logger.info('VOD', 'TV bir süredir parça istemiyor (duraklatıldı?); kodlayıcı dinlendiriliyor.');
                this._stopRun();
            }
        }, 30000);
        if (this._idle.unref) this._idle.unref();
        const how = this.copy ? (o.keyframes && o.keyframes.length > 1 ? 'kopyalama, anahtar karelerden' : 'kopyalama, yaklaşık') : 'dönüştürme';
        Logger.info('VOD', `🎞️ Film listesi hazır: ${this.starts.length - this.first} parça, ${Math.round(this.duration / 60)} dk (${how}). TV filmin her yerine sarabilir.`);
    }

    get count() { return this.starts.length; }
    get startSec() { return this.starts[this.first]; }

    /** @param {number} [from] - listenin başlayacağı parça (Dakikaya git) */
    playlist(from = this.first) { return buildPlaylist(this.starts, this.duration, Math.max(0, Math.min(from, this.count - 1))); }

    /** Verilen saniyenin parçası */
    segmentAt(sec) { return segmentAt(this.starts, sec); }

    /**
     * TV'nin en son istediği parçanın bittiği saniye. TV bir parçayı istemeden oynatamaz; bu yüzden
     * gerçek konum bunun ilerisinde olamaz (TV kendi kumandasıyla duraklatılınca tahmin kaymasın).
     */
    requestedEnd() {
        if (this.lastReq < 0) return Infinity;
        return this.lastReq + 1 < this.count ? this.starts[this.lastReq + 1] : this.duration;
    }

    /** Çalışan FFmpeg'in ürettiği parçaları (csv listesi) okur */
    _scan(run = this.run) {
        if (!run) return;
        let text;
        try { text = fs.readFileSync(run.list, 'utf8'); } catch (e) { return; }
        for (const line of text.split(/\r?\n/)) {
            const m = /_(\d+)\.ts,/.exec(line);
            if (!m) continue;
            const i = Number(m[1]);
            if (!this.done.has(i)) this.done.set(i, path.join(this.dir, line.split(',')[0]));
            if (i + 1 > run.next) run.next = i + 1;
        }
    }

    _inWindow(i) {
        const r = this.run;
        return !!r && !r.exited && i >= r.start && i <= r.next + LOOKAHEAD;
    }

    _stopRun() {
        const r = this.run;
        this.run = null;
        if (!r) return;
        r.exited = true;
        const cleanup = () => {
            // Yarım kalan (listede olmayan) parçaları sil
            try {
                for (const f of fs.readdirSync(this.dir)) {
                    if (f.startsWith(`r${r.no}_`) && ![...this.done.values()].some(p => path.basename(p) === f)) {
                        try { fs.unlinkSync(path.join(this.dir, f)); } catch (e) { }
                    }
                }
            } catch (e) { }
        };
        if (r.proc.exitCode === null) {
            r.proc.once('close', cleanup);
            this.engine.constructor.killTree(r.proc);
        } else cleanup();
    }

    _startRun(i) {
        this._stopRun();
        const no = ++this.runNo;
        const start = this.starts[i];
        // Kopyalamada FFmpeg, verilen saniyeden biraz ÖNCEKİ anahtar kareye gider; 0,2 sn ileri
        // verilince tam o parçanın anahtar karesinden başlar. Zaman kaydırması aynı değerle
        // yapıldığı için çıkan zaman damgaları her durumda filmin gerçek saniyesidir.
        const ss = this.copy && start > 0 ? start + 0.2 : start;
        // Klasör bu arada silinmiş olabilir (ör. ikinci bir sunucu açılışta eski vod_ klasörlerini temizler)
        try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { }
        const args = this.engine._buildArgs({ ...this.data, startTime: ss, vod: true }, {
            pattern: path.join(this.dir, `r${no}_%05d.ts`),
            list: path.join(this.dir, `r${no}.csv`),
            startNumber: i,
            offset: Math.round(ss * 1000) / 1000,
            times: this.starts.slice(i + 1).map(t => t - start),
            readRate: 3
        });
        const proc = spawn('ffmpeg', args, { windowsHide: true });
        const TE = this.engine.constructor;
        TE._activeProcesses.add(proc);
        const run = { no, proc, start: i, next: i, exited: false, code: null, list: path.join(this.dir, `r${no}.csv`) };
        this.run = run;
        proc.on('error', (err) => {
            TE._activeProcesses.delete(proc);
            run.exited = true;
            Logger.error('VOD', TE._describeSpawnError(err));
        });
        proc.stderr.on('data', TE._watchStderr('Film'));
        proc.on('close', (code) => {
            TE._activeProcesses.delete(proc);
            run.code = code;
            this._scan(run);
            run.exited = true;
            if (code !== 0 && code !== 255 && code !== null && this.run === run) {
                Logger.warn('VOD', `Film kodlayıcısı ${i}. parçadan başladıktan sonra kapandı (${TE._describeExit(code)}).`);
            }
        });
        if (i !== this.first || no > 1) Logger.info('VOD', `⏩ TV ${fmt(start)} noktasına sardı; film oradan hazırlanıyor.`);
    }

    /** TV sırayla değil de uzak bir parça istediyse kumandadan sarmıştır */
    _noteRequest(i) {
        const last = this.lastReq;
        // Sıradaki parça (veya aynı parçanın yeniden denenmesi) normal; uzak bir parça = sarma
        if (last !== -1 && (i < last - 1 || i > last + 3)) this.onSeek(this.starts[i]);
        if (last === -1 || i > last || i < last - 1) this.lastReq = i;
    }

    _prune(current) {
        for (const [i, file] of this.done) {
            if (i < current - KEEP_BEHIND) {
                try { fs.unlinkSync(file); } catch (e) { }
                this.done.delete(i);
            }
        }
    }

    /**
     * TV'nin istediği parçanın dosyası (gerekirse üretilmesini bekler).
     * @param {number} i
     * @returns {Promise<string|null>}
     */
    async segment(i) {
        if (this.closed || !Number.isInteger(i) || i < 0 || i >= this.count) return null;
        this.lastReqAt = Date.now();
        this._noteRequest(i);
        this._scan();
        const ready = () => {
            const f = this.done.get(i);
            return f && fs.existsSync(f) ? f : null;
        };
        let f = ready();
        if (f) { this._prune(i); this._ensureAhead(i); return f; }

        const gen = ++this.reqGen;
        if (!this._inWindow(i)) this._startRun(i);
        const deadline = Date.now() + WAIT_MS;
        let restarted = false;
        while (!this.closed && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 200));
            this._scan();
            f = ready();
            if (f) { this._prune(i); return f; }
            if (!this._inWindow(i)) {
                // Daha yeni bir istek FFmpeg'i başka yere taşıdıysa bu eski istek beklemesin
                if (gen !== this.reqGen) return null;
                const r = this.run;
                if (r && r.exited && r.code !== 0 && restarted) return null; // aynı yerde ikinci kez çöktü
                if (r && r.exited && r.code === 0 && i >= r.next) return null; // film bitti, parça yok
                restarted = true;
                this._startRun(i);
            }
        }
        return null;
    }

    /** Hazır parça veriliyorsa ama kodlayıcı durmuşsa (ör. sarıp geri dönülünce) önden üretmeyi sürdür */
    _ensureAhead(i) {
        const want = i + 1;
        if (want >= this.count || this.done.has(want) || this._inWindow(want)) return;
        if (this.run && !this.run.exited) return; // başka bölgeyi üretiyor; o parça istenince gelinir
        this._startRun(want);
    }

    stop() {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this._idle);
        this._stopRun();
        // Süreç kapanınca dosyalar serbest kalır; biraz bekleyip klasörü sil
        setTimeout(() => { try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (e) { } }, 1500);
    }

    /** Önceki oturumlardan kalan klasörleri siler */
    static cleanupDirs(baseDir, keepId = null) {
        try {
            for (const f of fs.readdirSync(baseDir)) {
                if (f.startsWith('vod_') && f !== `vod_${keepId}`) {
                    try { fs.rmSync(path.join(baseDir, f), { recursive: true, force: true }); } catch (e) { }
                }
            }
        } catch (e) { }
    }
}

function fmt(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

module.exports = { VodSession, planSegments, buildPlaylist, segmentAt, SEGMENT_SEC };
