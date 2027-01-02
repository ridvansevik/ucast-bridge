/**
 * MultiView — "Çoklu ekran": 2–4 canlı kanal aynı anda tek ekranda, ses seçilen kanaldan.
 *
 * Tek FFmpeg'e dört kanal verilseydi biri takılınca dördü birden donardı, kanal ya da ses değiştirmek de
 * yayını baştan başlatırdı. Onun yerine:
 *   • Her kanalı ayrı bir FFmpeg çözer: karo boyunda ham görüntü (pipe:1) ve ham ses (pipe:3).
 *   • Sunucu kendi saatiyle saniyede 25 kez karoları tek kareye dizer, sesi seçili kanaldan alır.
 *     Kanal takılırsa yalnız onun karosu durur; koparsa kendi başına yeniden bağlanır.
 *   • Bir FFmpeg sonucu 1 saniyelik parçalar olarak kodlar; TV bunları tek bir sürekli akış olarak okur
 *     (src/SegmentStream.js). TV'ye tek komut gider: ses ve kanal değişimi aynı yayında olur.
 *
 * TV yayını istemeyi bırakınca (başka şeye geçti) kendiliğinden kapanır.
 */
const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const { killTree } = require('./TranscodeEngine');
const { traceFfmpeg } = require('./Processes');
const { findFonts } = require('./AmbientScreen');
const MediaHeaders = require('./MediaHeaders');
const { SegmentStream } = require('./SegmentStream');
const { AppError } = require('./core/AppError');

const FPS = 25;
const RATE = 48000;
const TICK_BYTES = RATE / FPS * 4;   // bir kareye düşen ses (stereo, 16 bit)
const MAX_TILES = 4;
const PREROLL = 25;                  // karo oynamaya bu kadar kare birikince başlar (1 sn)
const HIGH = 50;                     // bu kadar kare hazırsa FFmpeg bekletilir
const HARD = 150;                    // ses gelmese de bundan fazlası bellekte tutulmaz
const SEG = 1;                       // kısa parça: ses değişimi TV'ye çabuk ulaşsın
const START_BEHIND = 3;              // TV bu kadar parça geriden başlar (tamponu dolsun)
const STALE_MS = 20000;              // görüntüsü bu kadar gelmeyen kanal yeniden açılır
const LABEL_SEC = 8;                 // kanal adı sonra gizlenir: alttaki haber bandını kapatmasın
const RETRY_MS = [1000, 3000, 8000, 15000, 30000];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const frameBytes = (w, h) => w * h * 3 / 2;

/** Karoların yeri. 2 kanal yan yana, 3 kanal iki üstte bir altta, 4 kanal 2×2 */
function layout(count, W, H) {
    const w = W / 2, h = H / 2;
    if (count <= 1) return [{ x: w / 2, y: h / 2 }];
    if (count === 2) return [{ x: 0, y: h / 2 }, { x: w, y: h / 2 }];
    if (count === 3) return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w / 2, y: h }];
    return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: 0, y: h }, { x: w, y: h }];
}

/** Karoyu (yuv420p) ekrana kopyalar */
function blit(dst, W, H, src, w, h, x, y) {
    for (let r = 0; r < h; r++) src.copy(dst, (y + r) * W + x, r * w, (r + 1) * w);
    const cw = w / 2, ch = h / 2, CW = W / 2;
    for (const [so, d0] of [[w * h, W * H], [w * h * 5 / 4, W * H * 5 / 4]]) {
        for (let r = 0; r < ch; r++) src.copy(dst, d0 + (y / 2 + r) * CW + x / 2, so + r * cw, so + (r + 1) * cw);
    }
}

/** Karonun çevresine çerçeve (sesi açık kanal) */
function frameBox(dst, W, H, w, h, x, y, t, [Y, U, V]) {
    const rect = (rx, ry, rw, rh) => {
        for (let r = ry; r < ry + rh; r++) dst.fill(Y, r * W + rx, r * W + rx + rw);
        const CW = W / 2;
        for (const [o, c] of [[W * H, U], [W * H * 5 / 4, V]]) {
            for (let r = ry / 2; r < (ry + rh) / 2; r++) dst.fill(c, o + r * CW + rx / 2, o + r * CW + (rx + rw) / 2);
        }
    };
    rect(x, y, w, t); rect(x, y + h - t, w, t); rect(x, y, t, h); rect(x + w - t, y, t, h);
}
const ORANGE = [164, 58, 184];

/** Ses değişirken çıt sesi olmasın: bir kare boyunca eskisinden yenisine geçilir */
function crossfade(from, to) {
    const out = Buffer.allocUnsafe(to.length);
    const n = to.length / 4;
    for (let i = 0; i < n; i++) {
        const k = (i + 1) / n;
        for (const c of [0, 2]) out.writeInt16LE(Math.round(from.readInt16LE(i * 4 + c) * (1 - k) + to.readInt16LE(i * 4 + c) * k), i * 4 + c);
    }
    return out;
}

/** Bir kanalı ham görüntü + sese çeviren FFmpeg */
function decodeArgs({ video, audio = null, isHls = false, w, h, label, silent = false }) {
    const input = (u) => {
        const hls = isHls || /m3u8/i.test(u);
        return ['-headers', MediaHeaders.toFfmpeg(MediaHeaders.merge({ 'User-Agent': UA, Accept: '*/*' }, u)), '-rw_timeout', '15000000',
            // -reconnect_streamed HLS'te verilmez: yeni FFmpeg (9.x) bazı kanallarda parçanın sonunda takılıp kalıyor
            '-reconnect', '1', ...(hls ? [] : ['-reconnect_streamed', '1']), '-reconnect_delay_max', '5', '-reconnect_on_network_error', '1',
            ...(hls ? ['-extension_picky', '0', '-http_persistent', '0', '-seg_max_retry', '5', ...(/m3u8/i.test(u) ? [] : ['-f', 'hls'])] : []), '-i', u];
    };
    const size = Math.round(h / 20);
    const vf = `yadif=0:-1:1,fps=${FPS}:start_time=0,scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv,setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,`
        + `drawtext=fontfile=f_bold.ttf:textfile=${label}:expansion=none:fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=${Math.round(size / 3)}:x=${size}:y=h-th-${size}:enable='lt(t,${LABEL_SEC})',format=yuv420p`;
    return ['-hide_banner', '-v', 'error', '-nostdin', ...input(video), ...(audio ? input(audio) : []),
        '-map', '0:v:0', '-vf', vf, '-f', 'rawvideo', 'pipe:1',
        ...(silent ? [] : ['-map', audio ? '1:a:0' : '0:a:0', '-af', `aresample=${RATE}:async=1:first_pts=0`, '-ac', '2', '-ar', String(RATE), '-f', 's16le', 'pipe:3'])];
}

/** Yayın yokken karoda görünen iki kare: "Bağlanıyor…" ve "Yayın alınamıyor" */
function slateArgs({ w, h, label }) {
    const text = (src, size, y, color, on = '') => `drawtext=fontfile=f_bold.ttf:${src}:expansion=none:fontsize=${size}:fontcolor=${color}:x=(w-tw)/2:y=${y}${on}`;
    const s = Math.round(h / 11), m = Math.round(h / 18);
    return ['-hide_banner', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `color=c=0x1a1f2b:s=${w}x${h}:r=1:d=2`,
        '-vf', [text(`textfile=${label}`, s, 'h/2-th', 'white'), text('textfile=bekle.txt', m, `h/2+${m}`, 'white@0.6', ":enable='lt(t,1)'"), text('textfile=yok.txt', m, `h/2+${m}`, '0xffb27a', ":enable='gte(t,1)'"), 'format=yuv420p'].join(','),
        '-frames:v', '2', '-f', 'rawvideo', 'pipe:1'];
}

/** Birleşik ekranı kodlayan FFmpeg. first: ilk parçanın sırası (zaman damgası da oradan sürer) */
function encodeArgs({ W, H, encoder = 'libx264', first = 0, maxrate = '3000k', bufsize = maxrate }) {
    const v = encoder === 'nvenc'
        ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0', '-bf', '0', '-forced-idr', '1', '-no-scenecut', '1']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-sc_threshold', '0', '-keyint_min', String(FPS * SEG)];
    // Biçim belli, yoklama gereksiz. Yoklarsa kilitlenir: FFmpeg sesi beklerken görüntüyü okumaz, görüntü kuyruğu dolunca
    // biz de sesi yazmayız (bkz. run)
    const asIs = ['-probesize', '32', '-analyzeduration', '0'];
    return ['-hide_banner', '-v', 'error',
        ...asIs, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', String(FPS), '-i', 'pipe:0',
        ...asIs, '-f', 's16le', '-ar', String(RATE), '-ac', '2', '-i', 'pipe:3',
        '-map', '0:v', '-map', '1:a', ...v, '-maxrate', maxrate, '-bufsize', bufsize, '-g', String(FPS * SEG), '-profile:v', 'main', '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'aac', '-b:a', '160k', '-output_ts_offset', String(first * SEG + 1), '-muxdelay', '0', '-muxpreload', '0',
        '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '8', '-hls_delete_threshold', '12', '-start_number', String(first),
        '-hls_flags', 'delete_segments+independent_segments+temp_file', '-hls_segment_filename', 'p_%d.ts', 'live.m3u8'];
}

/** Bir kanalın karosu: FFmpeg'i, hazır kareleri ve sesi */
class Tile {
    /** @param {{ name: string, url: string }} channel  @param {object} env MultiView'in verdikleri */
    constructor(channel, env) {
        Object.assign(this, { name: channel.name, url: channel.url, env, w: env.w, h: env.h });
        this.size = frameBytes(this.w, this.h);
        this.label = `k${env.id}.txt`;
        this.slates = null;
        this.last = null;            // ekranda duran kare
        this.fails = 0;
        this.silent = false;
        this.closed = false;
        this.state = 'connecting';   // connecting | live | failed
        this.clear();
        fs.writeFileSync(path.join(env.dir, this.label), this.name);
        this.makeSlates();
        this.open();
    }

    clear() {
        this.frames = [];
        this.part = null;
        this.partLen = 0;
        this.sound = [];
        this.soundLen = 0;
        this.playing = false;
    }

    makeSlates() {
        const p = this.env.spawn('ffmpeg', slateArgs(this), { cwd: this.env.dir, windowsHide: true });
        const got = [];
        p.stdout.on('data', (c) => got.push(c));
        p.on('error', () => { });
        p.on('close', () => {
            const all = Buffer.concat(got);
            if (all.length >= this.size * 2) this.slates = [all.subarray(0, this.size), all.subarray(this.size, this.size * 2)];
        });
    }

    async open() {
        this.retry = null;
        this.since = this.env.now();
        const run = this.run = {};
        const live = () => !this.closed && this.run === run;
        let src;
        try { src = await this.env.resolve(this.url, this.h); } catch (e) {
            if (live()) this.again(e.message);
            return;
        }
        if (!live()) return;
        this.since = this.env.now();
        const p = this.env.spawn('ffmpeg', decodeArgs({ ...src, w: this.w, h: this.h, label: this.label, silent: this.silent }), { cwd: this.env.dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
        this.proc = p;
        this.clear();
        let err = '', over = false;
        p.stdout.on('data', (c) => { if (live()) { this.addVideo(c); this.flow(); } });
        p.stdio[3].on('data', (c) => { if (live()) { this.sound.push(c); this.soundLen += c.length; this.flow(); } });
        p.stdout.on('error', () => { });
        p.stdio[3].on('error', () => { });
        p.stderr.on('data', (c) => { err = (err + c).slice(-600); });
        const end = () => {
            if (over) return;
            over = true;
            if (!live()) return;
            this.proc = null;
            // Sesi olmayan kanal (kamera gibi): sessiz açılır
            if (!this.silent && /matches no streams|does not contain any stream/i.test(err) && /a:0/.test(err)) { this.silent = true; this.open(); return; }
            this.again(err.trim().split('\n').pop().slice(0, 160) || 'yayın bitti');
        };
        p.on('error', (e) => { err = e.message; end(); });
        p.on('close', end);
    }

    /** Koptu: biraz bekleyip yeniden dener (eldeki kareler bu sırada oynamaya devam eder) */
    again(why) {
        this.run = null;
        const wait = RETRY_MS[Math.min(this.fails, RETRY_MS.length - 1)];
        this.fails++;
        if (this.fails === 1 || this.fails === 4) this.env.logger.warn('EKRAN', `${this.name}: yayın koptu, yeniden bağlanılıyor (${why.replace(/https?:\/\/\S+/g, '…')})`);
        this.retry = setTimeout(() => this.open(), wait);
        if (this.retry.unref) this.retry.unref();
    }

    addVideo(c) {
        let at = 0;
        while (at < c.length) {
            if (!this.part) { this.part = Buffer.allocUnsafeSlow(this.size); this.partLen = 0; }
            const n = Math.min(c.length - at, this.size - this.partLen);
            c.copy(this.part, this.partLen, at, at + n);
            this.partLen += n;
            at += n;
            if (this.partLen === this.size) { this.frames.push(this.part); this.part = null; }
        }
    }

    /** Yeterince hazırlık varsa FFmpeg bekletilir. Biri eksikken öteki bekletilmez (FFmpeg kilitlenirdi) */
    flow() {
        if (!this.proc) return;
        const v = this.frames.length, a = this.silent ? Infinity : this.soundLen / TICK_BYTES;
        const set = (s, stop) => { if (stop !== s.isPaused()) { if (stop) s.pause(); else s.resume(); } };
        set(this.proc.stdout, v >= HARD || (v >= HIGH && a >= PREROLL));
        set(this.proc.stdio[3], a >= HARD || (a >= HIGH && v >= PREROLL));
    }

    takeSound() {
        const out = Buffer.alloc(TICK_BYTES);
        let n = 0;
        while (n < TICK_BYTES && this.sound.length) {
            const c = this.sound[0], k = Math.min(c.length, TICK_BYTES - n);
            c.copy(out, n, 0, k);
            n += k;
            if (k === c.length) this.sound.shift(); else this.sound[0] = c.subarray(k);
        }
        this.soundLen -= n;
        return out;
    }

    /** Saatin bir adımı: { frame, sound|null }. Görüntü ve ses hep birlikte ilerler (kaymasın) */
    step() {
        const now = this.env.now();
        if (!this.playing && this.frames.length >= PREROLL) { this.playing = true; this.fails = 0; }
        if (this.playing && this.frames.length) {
            this.last = this.frames.shift();
            this.since = now;
            this.state = 'live';
            const sound = this.takeSound();
            this.flow();
            return { frame: this.last, sound };
        }
        this.playing = false; // biraz birikmesi beklenir: kare kare takılmasın
        const quiet = now - this.since;
        if (quiet > STALE_MS && this.proc) { const p = this.proc; this.proc = null; this.env.kill(p); this.again('görüntü gelmiyor'); this.since = now; }
        // Kısa takılmada son kare durur; uzarsa karoda ne olduğu yazar
        if (quiet > 5000 || !this.last) { this.last = null; this.state = this.fails >= 2 ? 'failed' : 'connecting'; }
        return { frame: this.last || (this.slates && this.slates[this.state === 'failed' ? 1 : 0]), sound: null };
    }

    close() {
        this.closed = true;
        clearTimeout(this.retry);
        if (this.proc) this.env.kill(this.proc);
        this.proc = null;
        this.clear();
    }
}

class MultiView {
    /**
     * @param {{
     *   workDir: string,
     *   resolve: (url: string, height: number) => Promise<{ video: string, audio?: string|null, isHls?: boolean }>,
     *   tv: { play(ip: string, url: string, title: string): Promise<any>, localIpFor(ip: string): string },
     *   playback: import('./services/PlaybackService').PlaybackService,
     *   port: number, quality?: () => { targetHeight: number, maxrate: string, bufsize: string }, encoder?: () => string, idleMs?: number, pauseMs?: number,
     *   spawn?: typeof nodeSpawn, kill?: Function, fonts?: Function, now?: () => number, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { spawn: nodeSpawn, kill: killTree, fonts: findFonts, now: Date.now, logger: console, quality: () => ({ targetHeight: 720 }), encoder: () => 'libx264', idleMs: 45000, pauseMs: 5 * 60000 }, deps);
        this.tiles = [];
        this.active = false;
        this.starting = false;
        this.serial = 0;
        this.stream = new SegmentStream();
        this.playback.on('ended', (pb) => { if (pb && this.pb === pb) this.stop('ended'); });
        process.on('exit', () => { for (const p of [this.enc, ...this.tiles.map(t => t.proc)]) if (p) this.kill(p, true); });
    }

    /** Durum. Adresler yalnız `urls` istenince verilir: IPTV adresinde hesap bilgisi olabilir */
    status({ urls = false } = {}) {
        return {
            active: this.active, starting: this.starting, sound: this.active ? this.sound : 0,
            channels: this.active ? this.tiles.map(t => ({ name: t.name, state: t.state, ...(urls ? { url: t.url } : {}) })) : []
        };
    }

    static channels(list) {
        const seen = new Set(), out = [];
        for (const c of Array.isArray(list) ? list : []) {
            const url = String((c && c.url) || '').trim();
            if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2000 || seen.has(url)) continue;
            seen.add(url);
            out.push({ url, name: String(c.name || 'Kanal').replace(/[\r\n]+/g, ' ').trim().slice(0, 40) || 'Kanal' });
        }
        if (out.length < 2 || out.length > MAX_TILES) throw new AppError('BAD_INPUT', `Çoklu ekran için 2 ile ${MAX_TILES} arasında kanal seçin.`, { status: 400 });
        return out;
    }

    /** Ekranı TV'de açar. Zaten açıksa kanallar aynı yayında değişir. */
    async start({ channels, tvIp }) {
        const list = MultiView.channels(channels);
        if (this.starting) throw new AppError('BUSY', 'Çoklu ekran zaten hazırlanıyor.', { status: 409 });
        if (this.active) { this.setTiles(list); return this.status(); }
        const fonts = this.fonts();
        if (!fonts) throw new AppError('NO_FONT', 'Ekran yazıları için yazı tipi bulunamadı.', { status: 500 });
        this.starting = true;
        try {
            this.cleanupOld();
            // Kalite ve hız tavanı ayardan / cihaz testinden
            const q = this.q = this.quality();
            this.H = q.targetHeight > 720 ? 1080 : 720;
            this.W = this.H * 16 / 9;
            this.dir = path.join(this.workDir, `canli-${this.now()}`);
            fs.mkdirSync(this.dir, { recursive: true });
            fs.copyFileSync(fonts.bold, path.join(this.dir, 'f_bold.ttf'));
            fs.writeFileSync(path.join(this.dir, 'bekle.txt'), 'Bağlanıyor…');
            fs.writeFileSync(path.join(this.dir, 'yok.txt'), 'Yayın alınamıyor');
            Object.assign(this, { active: true, failure: null, sound: 0, made: 0, pool: [], soft: false, encFails: 0, heard: null, token: String(this.now()) });
            this.setTiles(list);
            await this.waitTiles();
            // İlk kanal açılmadıysa ses çalışan ilk kanaldan başlar
            this.sound = Math.max(0, this.tiles.findIndex(t => t.frames.length >= PREROLL));
            this.openEncoder();
            // Kanallarda birikmiş 2 saniye hemen kodlanır: TV'nin payı beklemeden hazır olur
            this.t0 = this.now() - 2000;
            this.clock = setInterval(() => this.run(), 1000 / FPS / 2);
            await this.waitList();
            const url = `http://${this.tv.localIpFor(tvIp)}:${this.port}/dortlu/${this.token}/yayin.ts`;
            this.lastHit = this.now();
            this.pausedAt = 0;
            await this.tv.play(tvIp, url, 'Çoklu ekran');
            this.pb = this.playback.start({ videoUrl: url, title: this.title(), channelTitle: 'Çoklu ekran', tvIp, seekable: false, duration: 0, multiView: true });
            this.timer = setInterval(() => this.watch(), 1000);
            if (this.timer.unref) this.timer.unref();
            this.logger.success('EKRAN', `▦ Çoklu ekran açıldı: ${this.tiles.map(t => t.name).join(', ')}`);
        } catch (e) {
            this.stop('failed');
            throw e;
        } finally { this.starting = false; }
        return this.status();
    }

    title() { return this.tiles.map(t => t.name).join(' + ').slice(0, 120); }

    /** Kanalları değiştirir; kalanların yayını kesilmez, sesi açık kanal duruyorsa ses onda kalır */
    setTiles(list) {
        const old = this.tiles, loud = old[this.sound];
        this.tiles = list.map(c => old.find(t => t.url === c.url) || new Tile(c, {
            id: ++this.serial, dir: this.dir, w: this.W / 2, h: this.H / 2, spawn: this.spawn, kill: this.kill, now: this.now, logger: this.logger, resolve: this.resolve
        }));
        for (const t of old) if (!this.tiles.includes(t)) t.close();
        this.sound = Math.max(0, this.tiles.indexOf(loud));
        this.places = layout(this.tiles.length, this.W, this.H);
        if (this.pb) this.pb.title = this.title();
    }

    /** Ses hangi kanaldan gelsin */
    listen(index) {
        if (!this.active) throw new AppError('NOT_ACTIVE', 'Çoklu ekran açık değil.', { status: 409 });
        const i = Number(index);
        if (!Number.isInteger(i) || !this.tiles[i]) throw new AppError('BAD_INPUT', 'Böyle bir kanal yok.', { status: 400 });
        this.sound = i;
        return this.status();
    }

    /** TV'ye boş ekran gitmesin: kanallar gelene kadar (en çok 8 sn; biri geldiyse ötekiler 3 sn) beklenir */
    async waitTiles() {
        const t0 = this.now();
        let first = 0;
        const ready = (t) => t.frames.length >= PREROLL;
        for (;;) {
            if (!this.active) throw new Error('Çoklu ekran durduruldu.');
            if (this.tiles.every(ready)) return;
            if (!first && this.tiles.some(ready)) first = this.now();
            if (first && this.now() - first > 3000) return;
            if (this.now() - t0 > 12000) {
                if (first) return;
                throw new AppError('SOURCE_FAILED', 'Seçilen kanalların hiçbiri açılmadı.', { status: 502, hint: 'Kanalları tek tek deneyin. IPTV hesabınız aynı anda tek kanala izin veriyor olabilir.' });
            }
            await new Promise(r => setTimeout(r, 50));
        }
    }

    async waitList() {
        const until = this.now() + 15000;
        for (;;) {
            if (!this.active) throw this.failure || new Error('Çoklu ekran durduruldu.');
            if (this.newest() >= START_BEHIND - 1) return;
            if (this.now() > until) throw new Error('Çoklu ekran zamanında hazırlanamadı.');
            await new Promise(r => setTimeout(r, 100));
        }
    }

    openEncoder() {
        const encoder = this.soft ? 'libx264' : this.encoder();
        // Yeniden açılırsa sıra numarası ileriden sürer (TV eski parçayı yeni sanmasın)
        const args = encodeArgs({ W: this.W, H: this.H, encoder, maxrate: this.q.maxrate, bufsize: this.q.bufsize, first: Math.ceil(this.made / FPS / SEG) });
        const p = this.enc = this.spawn('ffmpeg', args, { cwd: this.dir, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
        traceFfmpeg('Çoklu ekran', p, args);
        let err = '', over = false;
        p.stdin.on('error', () => { });
        p.stdio[3].on('error', () => { });
        p.stderr.on('data', (c) => { err = (err + c).slice(-600); });
        const end = () => {
            if (over) return;
            over = true;
            if (this.enc !== p || !this.active) return;
            this.enc = null;
            this.logger.warn('EKRAN', `Kodlayıcı durdu: ${err.trim().split('\n').pop().slice(0, 200)}`);
            this.soft = true; // ekran kartı kodlayıcısı açılmıyorsa işlemciyle sürer
            if (++this.encFails > 3) { this.failure = new Error('Görüntü kodlanamadı.'); this.stop('failed'); return; }
            this.openEncoder();
        };
        p.on('error', (e) => { err = e.message; end(); });
        p.on('close', end);
    }

    /** Saat: geçen süre kadar kare üretir */
    run() {
        if (!this.active || !this.enc) return;
        let due = Math.floor((this.now() - this.t0) * FPS / 1000) - this.made;
        // Bilgisayar uyudu ya da uzun takıldı: açık kapatılmaya çalışılmaz
        if (due > FPS * 2) { this.t0 = this.now() - (this.made + 1) * 1000 / FPS; due = 1; }
        for (; due > 0; due--) {
            if (this.enc.stdin.writableLength > frameBytes(this.W, this.H) * 8) return; // kodlayıcı yetişemiyor
            this.compose();
        }
    }

    compose() {
        const { W, H } = this;
        const size = frameBytes(W, H);
        const out = this.pool.pop() || Buffer.allocUnsafeSlow(size);
        out.fill(16, 0, W * H);
        out.fill(128, W * H);
        let heard = null, before = null;
        this.tiles.forEach((t, i) => {
            const { frame, sound } = t.step();
            const { x, y } = this.places[i];
            if (frame) blit(out, W, H, frame, t.w, t.h, x, y);
            if (i === this.sound) { heard = sound; frameBox(out, W, H, t.w, t.h, x, y, H / 180, ORANGE); }
            if (t === this.heard) before = sound;
        });
        const loud = this.tiles[this.sound];
        let pcm = heard || Buffer.alloc(TICK_BYTES);
        if (this.heard && this.heard !== loud) pcm = crossfade(before || Buffer.alloc(TICK_BYTES), pcm);
        this.heard = loud;
        this.made++;
        this.enc.stdin.write(out, () => { if (this.pool.length < 6) this.pool.push(out); });
        this.enc.stdio[3].write(pcm);
    }

    watch() {
        if (!this.active || !this.pb) return;
        if (this.stream.reading) this.lastHit = this.now();
        // Duraklatılınca TV okumayı bırakır: süre duraklatmanın başından sayılır
        if (this.pb.isPlaying) this.pausedAt = 0;
        else { this.pausedAt = this.pausedAt || this.now(); this.lastHit = this.now(); }
        if (this.now() - this.lastHit > this.idleMs || (this.pausedAt && this.now() - this.pausedAt > this.pauseMs)) {
            this.logger.info('EKRAN', 'TV çoklu ekranı artık izlemiyor; kapatıldı.');
            this.stop('tv-left');
        }
    }

    /** Tamamlanmış son parçanın sırası (yoksa -1) */
    newest() {
        try { return Math.max(-1, ...[...fs.readFileSync(path.join(this.dir, 'live.m3u8'), 'utf8').matchAll(/^p_(\d+)\.ts/gm)].map(m => Number(m[1]))); } catch (e) { return -1; }
    }

    /** TV'nin okuyacağı akış (SegmentStream.serve kaynağı) ya da null */
    source(token) {
        if (!this.active || String(token) !== this.token) return null;
        return {
            alive: () => this.active && this.token === String(token),
            first: () => { const n = this.newest(); return n < 0 ? null : Math.max(0, n - START_BEHIND + 1); },
            get: (n) => {
                const last = this.newest();
                if (n > last) return undefined;
                const f = path.join(this.dir, `p_${n}.ts`);
                return fs.existsSync(f) ? f : null;
            }
        };
    }

    /** Kapatır (TV'ye komut göndermez) */
    stop(reason = 'stop') {
        if (!this.active) return;
        const { enc, pb } = this;
        this.active = false;
        clearInterval(this.clock);
        clearInterval(this.timer);
        for (const t of this.tiles) t.close();
        this.tiles = [];
        this.enc = this.pb = this.heard = null;
        this.pool = [];
        if (enc) this.kill(enc);
        if (pb && this.playback.isCurrent(pb) && reason !== 'ended') this.playback.stop(reason);
        this.logger.info('EKRAN', 'Çoklu ekran kapatıldı.');
        const t = setTimeout(() => { if (!this.active && !this.starting) this.cleanupOld(); }, 3000); // FFmpeg dosyaları bıraksın
        if (t.unref) t.unref();
    }

    cleanupOld() {
        let names = [];
        try { names = fs.readdirSync(this.workDir); } catch (e) { return; }
        for (const n of names) if (/^canli-\d+$/.test(n)) { try { fs.rmSync(path.join(this.workDir, n), { recursive: true, force: true }); } catch (e) { /* kullanımda */ } }
    }
}

module.exports = { MultiView, Tile, layout, blit, crossfade, decodeArgs, encodeArgs, frameBytes, FPS, TICK_BYTES, PREROLL, HIGH, STALE_MS };
