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
const { traceFfmpeg } = require('./Processes');
const { DENIED_RE } = require('./StreamCheck');

const SEGMENT_SEC = 6;
const LOOKAHEAD = 4;          // çalışan FFmpeg'in bu kadar parça ilerisi istenirse beklenir, yeniden başlatılmaz
const KEEP_BEHIND = 60;       // izlenen yerin 6 dakika gerisindeki parçalar silinir (disk dolmasın)
const LEFT_KEEP_MS = 600000;   // sarılıp ayrılan yerin çevresi bu kadar süre silinmez (geri dönünce hazır olsun)
const WAIT_MS = 60000;
const POLL_MS = 40;            // beklenen parça hazır mı diye bakma aralığı (liste küçük bir metin dosyası)
const SEEK_GAP_MS = 400;     // art arda sarmada kodlayıcı en sık bu aralıkla yeniden başlatılır (son istenen yer kazanır)
const IDLE_MS = 180000;       // 3 dk parça istenmezse kodlayıcı durdurulur
// Site bir parçayı vermeyince (çoğu zaman 429) FFmpeg ~11 kez beklemeden deneyip o parçayı atlıyor ve boşluğu
// donmuş kareyle dolduruyor: film ileri sıçrıyor. Bu satır görülünce kodlayıcı durdurulur, beklenip o noktadan
// yeniden başlatılır. Aynı yerde en fazla 3 deneme (artan bekleme); sonra atlanır.
const SKIP_RE = /failed too many times, skipping/i;
// İnternet koptu. Kesinti ~20 sn'yi geçince FFmpeg "bitti" diyerek (kod 0) kapanabiliyor; film yarıda bitmiş sayılmamalı.
// Bağlantı gelene kadar aynı yerden bu aralıkla yeniden denenir (TV'nin isteği o sırada bekletilir).
const NET_RE = /Connection to \S+ failed|Connection (?:refused|reset|timed out)|Failed to resolve hostname|(?:Network|Host) is unreachable|No route to host|Error number -(?:138|10051|10060|10065|11001)\b|error=I\/O error/i;
const NET_RETRY_MS = 3000;
const REPAIR_WAIT_MS = [6000, 12000, 20000];
// Adres geçersiz olunca (403) yenisi alınır; sürekli reddeden sitede sonsuza dek denenmesin
const REFRESH_MAX = 3, REFRESH_WINDOW_MS = 600000;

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
     * @param {() => { waits: number, recovered: number, failed: number }} [o.relayStats] - film aracısının sayaçları (özet için)
     * @param {number[]} [o.repairWaitMs] - atlanan parçanın yeniden denemeden önceki beklemeleri (testte kısaltılır)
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
        // Atlanan parçanın yeniden denenmesi: bu parçadan itibaren holdUntil'e kadar kodlayıcı başlatılmaz
        this.repairs = new Map();     // parça → deneme sayısı
        this.repairWaitMs = o.repairWaitMs || REPAIR_WAIT_MS;
        this.holdUntil = 0;
        this.holdFrom = Infinity;
        this._resume = null;
        this._pending = null;         // art arda sarma: birazdan başlatılacak { i, timer }
        this._movedAt = 0;
        this._prevReq = -1;           // TV'nin bir önceki isteği (sırayla mı izliyor)
        this._left = [];              // sarmadan önce izlenen yerler: { i, at } (en çok 3)
        this._netLogged = false;
        this.netRetryMs = o.netRetryMs || NET_RETRY_MS;
        this._refreshing = false;     // yeni adres alınıyor: kodlayıcı başlatılmaz
        this._refreshAt = [];
        // Film sonu özeti için sayaçlar
        this.stats = { served: new Set(), seeks: 0, skips: 0, repaired: 0, lost: 0, crashes: 0 };
        this.relayStats = o.relayStats || null;
        this.relayAt = this.relayStats ? { ...this.relayStats() } : null;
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
            // Atlama yakalandıktan sonra bu kodlayıcının ürettiği parçalar boşluk içerebilir: kullanılmaz
            if (run.cutFrom !== undefined && i >= run.cutFrom) continue;
            // İnternet kopunca son parça yarım kalır: TV'ye eksik verilmez, bağlantı gelince baştan hazırlanır
            if (run.net && this._short(i, line)) continue;
            if (!this.done.has(i)) this.done.set(i, path.join(this.dir, line.split(',')[0]));
            if (i + 1 > run.next) run.next = i + 1;
            if (this._netLogged && !run.net) {
                this._netLogged = false;
                Logger.success('VOD', `🌐 İnternet geri geldi; film ${fmt(this.starts[run.start])} noktasından sürüyor.`);
            }
        }
        // Yeniden deneme o noktayı atlamadan geçtiyse
        if (run.repairOf !== undefined && !run.repairCounted && (run.next > run.repairOf + 3 || run.next >= this.count)) {
            run.repairCounted = true;
            this.stats.repaired++;
            Logger.success('VOD', `✅ ${fmt(this.starts[run.repairOf])} civarındaki parça bu sefer alındı; film atlamadan sürüyor.`);
        }
    }

    /** Listedeki satırda (dosya,başlangıç,bitiş) parça olması gerekenden belirgin kısa mı (filmin son parçası hariç) */
    _short(i, line) {
        if (i + 1 >= this.count) return false;
        const [, a, b] = line.split(',').map(Number), want = this.starts[i + 1] - this.starts[i];
        return Number.isFinite(b - a) && b - a < want - 1;
    }

    /** Son kodlayıcı internet koptuğu için mi, filmi bitirmeden kapandı */
    _netLost() {
        const r = this.run;
        return !!r && r.exited && !!r.net && r.cutFrom === undefined && r.next < this.count && this.stats.served.size > 0;
    }

    /** İnternet kopukken aralıklı yeniden deneme */
    _netRetry(i) {
        if (!this._netLogged) {
            this._netLogged = true;
            this.stats.netCuts = (this.stats.netCuts || 0) + 1;
            Logger.warn('VOD', `🌐 İnternet bağlantısı koptu; film ${fmt(this.starts[i])} noktasında bekliyor, bağlantı gelince oradan sürecek.`);
        }
        if (Date.now() - this._movedAt >= this.netRetryMs) this._startRun(i, { quiet: true });
    }

    /** Bu parçanın yakınında (±3) daha önce kaç kez yeniden denendi */
    _repairCount(i) {
        let n = 0;
        for (const [k, c] of this.repairs) if (Math.abs(k - i) <= 3) n = Math.max(n, c);
        return n;
    }

    /** Kodlayıcı bu parçayı şu an yeniden deneme beklemesinde mi (başlatılmamalı) */
    _held(i) {
        return Date.now() < this.holdUntil && i >= this.holdFrom;
    }

    /**
     * FFmpeg sitenin vermediği bir parçayı atladı. Boşluk, okunan yerin hemen ilerisindedir: henüz bitmemiş
     * ilk parçada (bir öncekini de garanti için). Kodlayıcı durdurulur, o parçalar atılır, beklenip
     * oradan yeniden başlatılır.
     */
    _onSkip(run) {
        if (run !== this.run || run.exited || run.cutFrom !== undefined || this.closed) return;
        this._scan(run);
        const k = Math.max(run.start, run.next - 1);
        const tries = this._repairCount(k) + 1;
        if (tries === 1) this.stats.skips++;   // aynı yerin yeniden denemeleri tek sayılır
        if (tries > this.repairWaitMs.length) {
            this.stats.lost++;
            run.repairCounted = true;          // bu kodlayıcı o yeri artık "alındı" saymasın
            this.repairs.set(k, tries);
            Logger.warn('VOD', `Site ${fmt(this.starts[k])} civarındaki parçayı ${this.repairWaitMs.length} denemede de vermedi; o birkaç saniye atlanıyor.`);
            return;
        }
        this.repairs.set(k, tries);
        const wait = this.repairWaitMs[tries - 1];
        run.cutFrom = k;
        for (const i of [...this.done.keys()]) {
            if (i >= k && path.basename(this.done.get(i)).startsWith(`r${run.no}_`)) this.done.delete(i);
        }
        this.holdUntil = Date.now() + wait;
        this.holdFrom = k;
        Logger.warn('VOD', `⏸️ Site ${fmt(this.starts[k])} civarındaki parçayı vermedi (çok fazla istek olabilir); ${wait / 1000} sn sonra o noktadan yeniden denenecek, film atlamayacak.`);
        this._stopRun();
        clearTimeout(this._resume);
        this._resume = setTimeout(() => {
            this._resume = null;
            if (this.closed || (this.run && !this.run.exited)) return; // TV bu arada başka yere sardı
            this._startRun(k, { repair: true });
        }, wait);
        if (this._resume.unref) this._resume.unref();
    }

    /**
     * Site adresi reddetti (HTTP 403): uzun duraklatılan filmde adresin süresi dolmuştur. data.refresh varsa
     * kodlayıcı durdurulur, yeni adres alınır, aynı noktadan sürdürülür. Reddedilince FFmpeg temiz de kapanabildiği
     * (film bitti sanılır) için satır görülür görülmez davranılır.
     */
    async _onDenied(run) {
        if (typeof this.data.refresh !== 'function' || run !== this.run || run.exited || run.cutFrom !== undefined || this.closed || this._refreshing) return;
        const now = Date.now();
        this._refreshAt = this._refreshAt.filter(t => now - t < REFRESH_WINDOW_MS);
        if (this._refreshAt.length >= REFRESH_MAX) return;
        this._refreshAt.push(now);
        this._scan(run);
        const k = Math.max(run.start, run.next - 1);
        run.cutFrom = k;
        for (const i of [...this.done.keys()]) {
            if (i >= k && path.basename(this.done.get(i)).startsWith(`r${run.no}_`)) this.done.delete(i);
        }
        Logger.warn('VOD', `🔑 Video adresi artık geçerli değil; ${fmt(this.starts[k])} noktasından sürdürmek için yenisi alınıyor…`);
        this._refreshing = true;
        this._stopRun();
        let next = null;
        try { next = await this.data.refresh(); } catch (e) { next = null; }
        this._refreshing = false;
        if (this.closed) return;
        if (next && next.video) {
            this.data = { ...this.data, ...next };
            Logger.success('VOD', '✅ Yeni video adresi alındı.');
        }
        this._startRun(k, { quiet: true });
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

    /**
     * TV'nin sardığı yerden kodlamaya geç. Kodlayıcı az önce başlatıldıysa (tuşa art arda basılıyor) her basışta
     * FFmpeg kapatılıp açılmaz ve siteye boşuna istek gitmez: kısa aralık dolunca son istenen yerden başlar.
     */
    _moveTo(i) {
        if (this._pendingCovers(i)) return;
        this._dropPending();
        const wait = this._movedAt + SEEK_GAP_MS - Date.now();
        if (wait <= 0) return this._startRun(i);
        this._pending = { i, timer: setTimeout(() => { this._pending = null; if (!this.closed) this._startRun(i); }, wait) };
    }

    /** Birazdan başlayacak kodlayıcı bu parçayı da üretecek mi */
    _pendingCovers(i) {
        const p = this._pending;
        return !!p && i >= p.i && i <= p.i + LOOKAHEAD;
    }

    _dropPending() {
        if (this._pending) clearTimeout(this._pending.timer);
        this._pending = null;
    }

    /** @param {number} i @param {{ repair?: boolean, quiet?: boolean }} [o] - repair: atlanan parçanın yeniden denenmesi; quiet: günlüğe sarma yazılmaz */
    _startRun(i, { repair = false, quiet = false } = {}) {
        this._stopRun();
        this._dropPending();
        this._movedAt = Date.now();
        // Kodlayıcı yeniden başladı (bekleme bitti ya da TV başka yere sardı): bekletme kalkar
        this.holdUntil = 0;
        this.holdFrom = Infinity;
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
            // Kopyalamada 10 ms erken: saniyeler milisaniyeye yuvarlı, yukarı yuvarlanınca kare sınırı kıl payı kaçırıyor ve
            // parça bir sonraki anahtar kareye kadar uzuyordu (listede 10,4 sn, gerçekte 15,9)
            times: this.starts.slice(i + 1).map(t => t - start - (this.copy ? 0.01 : 0)),
            readRate: 3
        });
        const proc = spawn('ffmpeg', args, { windowsHide: true });
        const TE = this.engine.constructor;
        TE._activeProcesses.add(proc);
        traceFfmpeg('Film', proc, args);
        const run = { no, proc, start: i, next: i, exited: false, code: null, list: path.join(this.dir, `r${no}.csv`), gpu: args.includes('-hwaccel_output_format'), auto: args.includes('-hwaccel') };
        this.run = run;
        proc.on('error', (err) => {
            TE._activeProcesses.delete(proc);
            run.exited = true;
            Logger.error('VOD', TE._describeSpawnError(err));
        });
        proc.stderr.on('data', TE._watchStderr('Film'));
        if (repair) run.repairOf = i;
        let tail = '';
        proc.stderr.on('data', (c) => {
            const text = tail + c;
            tail = text.slice(-200);
            if (run.auto && TE.GPU_FAIL_RE.test(text)) run.gpuFailed = true;
            if (!run.net && !this.data.isFile && NET_RE.test(text)) run.net = true;
            if (DENIED_RE.test(text)) { tail = ''; this._onDenied(run); return; }
            if (SKIP_RE.test(text)) { tail = ''; this._onSkip(run); }
        });
        proc.on('close', (code) => {
            TE._activeProcesses.delete(proc);
            run.code = code;
            this._scan(run);
            run.exited = true;
            if (this._netLost() && this.run === run) return; // _netRetry anlatır ve sürdürür
            if (code !== 0 && code !== 255 && code !== null && this.run === run) {
                this.stats.crashes++;
                // Ekran kartıyla çözme hiç parça çıkaramadıysa bu filmde bir daha denenmez: yeniden başlatma işlemciyle olur
                if (run.gpuFailed || (run.gpu && run.next === run.start)) {
                    this.data = { ...this.data, noGpuDecode: true };
                    Logger.warn('FFMPEG', '🎮 Ekran kartıyla çözme bu filmde çalışmadı; film işlemciyle hazırlanıyor.');
                }
                Logger.warn('VOD', `Film kodlayıcısı ${i}. parçadan başladıktan sonra kapandı (${TE._describeExit(code)}).`);
            }
        });
        if (repair) Logger.info('VOD', `🔁 Film ${fmt(start)} noktasından yeniden hazırlanıyor.`);
        else if (!quiet && (i !== this.first || no > 1)) Logger.info('VOD', `⏩ TV ${fmt(start)} noktasına sardı; film oradan hazırlanıyor.`);
    }

    /** TV sırayla değil de uzak bir parça istediyse kumandadan sarmıştır */
    _noteRequest(i) {
        const last = this.lastReq;
        this._prevReq = last;
        // Sıradaki parça (veya aynı parçanın yeniden denenmesi) normal; uzak bir parça = sarma
        if (last !== -1 && (i < last - 1 || i > last + 3)) {
            this.stats.seeks++;
            this._left = [{ i: last, at: Date.now() }, ...this._left].slice(0, 3);
            this.onSeek(this.starts[i]);
        }
        if (last === -1 || i > last || i < last - 1) this.lastReq = i;
    }

    _prune(current) {
        const now = Date.now();
        this._left = this._left.filter(v => now - v.at < LEFT_KEEP_MS);
        const wanted = (i) => this._left.some(v => i >= v.i - 10 && i <= v.i + KEEP_BEHIND);
        for (const [i, file] of this.done) {
            if (i < current - KEEP_BEHIND && !wanted(i)) {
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
        // TV başka yere döndü: önceki sarmanın bekleyen başlatması artık istenmiyor
        if (this._pending && !this._pendingCovers(i)) { this._dropPending(); this.reqGen++; }
        const ready = () => {
            const f = this.done.get(i);
            return f && fs.existsSync(f) ? f : null;
        };
        let f = ready();
        if (f) { this._prune(i); this._ensureAhead(i); this.stats.served.add(i); return f; }

        const gen = ++this.reqGen;
        // Atlanan parça yeniden denenmeyi bekliyorsa kodlayıcı hemen başlatılmaz (site soğusun)
        if (!this._inWindow(i) && !this._held(i) && !this._resume && !this._refreshing) this._moveTo(i);
        const deadline = Date.now() + WAIT_MS + (this._held(i) ? this.holdUntil - Date.now() : 0);
        let restarted = false;
        while (!this.closed && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, POLL_MS));
            this._scan();
            f = ready();
            if (f) { this._prune(i); this.stats.served.add(i); return f; }
            if (!this._inWindow(i)) {
                if (this._pendingCovers(i)) continue;
                // Daha yeni bir istek FFmpeg'i başka yere taşıdıysa bu eski istek beklemesin
                if (gen !== this.reqGen) return null;
                // Bekleme sürüyor ya da bitip yeniden deneme başlamak üzere: o başlatır
                if (this._held(i) || this._resume || this._refreshing) continue;
                if (this._netLost()) { this._netRetry(i); continue; }
                const r = this.run;
                // Atlama yüzünden durdurulan kodlayıcı çökmüş sayılmaz
                if (r && r.exited && r.code !== 0 && restarted && r.cutFrom === undefined) return null; // aynı yerde ikinci kez çöktü
                if (r && r.exited && r.code === 0 && i >= r.next) return null; // film bitti, parça yok
                restarted = true;
                this._startRun(i);
            }
        }
        return null;
    }

    /**
     * Parçanın hazırlanmaya başladığı an: kodlayıcı dosyaya görüntü yazmaya başlayınca true. Yerel dosyada parça
     * bundan sonra yarım saniye kadar içinde biter; TV'ye komut o sırada gider (açılış kısalır). TV parçayı erken
     * isterse segment() bitmesini bekler. Kodlayıcı görüntü veremeden kapanırsa karar segment()'e kalır (yeniden dener).
     * @param {number} i
     * @returns {Promise<boolean>}
     */
    async begun(i) {
        if (!this._inWindow(i)) this._startRun(i);
        const run = this.run, file = path.join(this.dir, `r${run.no}_${String(i).padStart(5, '0')}.ts`);
        const deadline = Date.now() + WAIT_MS;
        while (!this.closed && !run.exited && Date.now() < deadline) {
            try { if (fs.statSync(file).size > 0) return true; } catch (e) { /* henüz yok */ }
            await new Promise(r => setTimeout(r, POLL_MS));
        }
        return !this.closed && !!(await this.segment(i));
    }

    /**
     * Hazır parça veriliyorsa ama ilerisi üretilmiyorsa (sarıp geri dönülünce, internet kopunca) eksik yere TV gelmeden
     * başlanır; yoksa hazır parçalar bitince TV kodlayıcının açılmasını bekler, görüntü takılır.
     */
    _ensureAhead(i) {
        let want = i + 1;
        while (want < this.count && want <= i + LOOKAHEAD && this.done.has(want)) want++;
        if (want >= this.count || want > i + LOOKAHEAD || this._inWindow(want) || this._held(want) || this._refreshing || this._pending || this._resume) return;
        const r = this.run;
        // Başka bölgeyi üretiyor: TV burada sırayla izliyorsa (tek bir eski istek değilse) buraya taşınır
        if (r && !r.exited && this._prevReq !== i - 1) return;
        if (this._netLost()) return this._netRetry(want);
        if (r && r.exited && r.code === 0 && want >= r.next && r.start <= want) return; // kaynak burada bitti
        this._startRun(want, { quiet: true });
    }

    /**
     * Film bitince / durdurulunca Günlük'e yazılan özet satırları. TV birkaç parçadan azını aldıysa boş.
     * @returns {string[]}
     */
    summary() {
        const st = this.stats;
        if (st.served.size < 3) return [];
        let sent = 0;
        for (const i of st.served) sent += (i + 1 < this.count ? this.starts[i + 1] : this.duration) - this.starts[i];
        const lines = [`📋 Film özeti: TV'ye ${fmt(sent)} gönderildi, TV ${st.seeks} kez sardı.`];
        if (st.skips) lines.push(`📋 Site ${st.skips} kez film parçası vermedi: ${st.repaired} tanesi yeniden denenerek alındı, ${st.lost} tanesi atlandı.`);
        const r = this.relayStats ? this.relayStats() : null;
        if (r && this.relayAt) {
            const waits = r.waits - this.relayAt.waits, recovered = r.recovered - this.relayAt.recovered, failed = r.failed - this.relayAt.failed;
            if (waits > 0) lines.push(`📋 Aracı siteyi ${waits} kez bekledi; ${recovered} parça bekledikten sonra alındı, ${failed} parça alınamadı.`);
        }
        const aOff = Number(this.data.audioOffset);
        if (this.data.audio && aOff) lines.push(`📋 Ses ayrı listedeydi ve görüntüye göre ${Math.abs(aOff).toFixed(2)} sn kaydırıldı.`);
        if (this.data.hdr) lines.push('📋 HDR görüntü TV için SDR renklere çevrildi.');
        if (st.netCuts) lines.push(`📋 İnternet ${st.netCuts} kez koptu; film kaldığı yerden sürdürüldü.`);
        if (st.crashes) lines.push(`📋 Film kodlayıcısı ${st.crashes} kez beklenmedik şekilde kapandı ve yeniden başlatıldı.`);
        if (!st.lost && !st.crashes && !(r && this.relayAt && r.failed > this.relayAt.failed)) lines.push('📋 Atlanan parça olmadı.');
        return lines;
    }

    stop() {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this._idle);
        clearTimeout(this._resume);
        this._dropPending();
        this._stopRun();
        try { for (const line of this.summary()) Logger.info('VOD', line); } catch (e) { /* özet yazılamadı: önemsiz */ }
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

module.exports = { NET_RE, VodSession, planSegments, buildPlaylist, segmentAt, SEGMENT_SEC };
