/**
 * LiveChannel — sunucuda üretilen kesintisiz TV yayını: art arda çalışan FFmpeg'lerin parçaları tek yayın olur.
 *
 * Her bölüm (video, kart) encode() ile aynı biçimde kodlanır ve zaman damgası bir öncekinin bittiği yerden sürer.
 * TV tek bir sürekli akış okur (src/SegmentStream.js); parçalar gerçek zamana göre "yayınlanır" (head).
 * TV okumayı bırakınca yayın kendiliğinden kapanır.
 *
 * Kullananlar: src/TimeMachine.js (seçilen yılın televizyonu), src/YearGame.js ("Hangi yıl?" yarışması).
 */
const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const { killTree } = require('./TranscodeEngine');
const { traceFfmpeg } = require('./Processes');
const { findFonts } = require('./AmbientScreen');
const { SegmentStream } = require('./SegmentStream');
const { AppError } = require('./core/AppError');

const W = 1280, H = 720, FPS = 25;
const SEG = 2;               // parça süresi (sn)
const LEAD = 8;              // TV'nin önünde duran yayın (sn): bundan ilerisi gönderilmez
const KEEP_BEHIND = 27;      // yayınlanan parça bir süre daha diskte kalır (TV geride olabilir)

const ENCODE = [
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-profile:v', 'main', '-level', '4.0', '-pix_fmt', 'yuv420p',
    '-r', String(FPS), '-g', String(FPS * SEG), '-keyint_min', String(FPS * SEG), '-sc_threshold', '0',
    // Renk etiketi hep aynı: videodan videoya değişirse kod çözücü birleşme yerinde yeniden kuruluyor
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-maxrate', '3000k', '-bufsize', '4000k', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'
];

const COLOR = 'format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';

/** Ortak çıkış: parçalar + liste. offset: yayının başından beri geçen süre (+10: ilk karelerin eksi zamanı kaydırılmasın) */
function outputArgs(prefix, offset) {
    return [...ENCODE, '-output_ts_offset', (offset + 10).toFixed(3), '-muxdelay', '0', '-muxpreload', '0',
        '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0', '-hls_playlist_type', 'event',
        '-hls_segment_options', 'mpegts_flags=+initial_discontinuity',
        '-hls_flags', 'independent_segments+temp_file', '-hls_segment_filename', `${prefix}_%05d.ts`, `${prefix}.m3u8`];
}

/** FFmpeg'in yazdığı listedeki parçalar: [{ file, dur }] */
function readSegments(text) {
    const out = [];
    const re = /#EXTINF:([\d.]+),[^\n]*\r?\n([^\r\n#]+)/g;
    let m;
    while ((m = re.exec(text))) out.push({ dur: Number(m[1]), file: path.basename(m[2].trim()) });
    return out;
}

class LiveChannel {
    /**
     * @param {{ tag: string, label: string, flag: string }} kind  günlük etiketi, görünen adı, oynatma kaydındaki işareti
     * @param {{ workDir: string, tv: object, playback: object, port: number, idleMs?: number, spawn?: Function, kill?: Function,
     *   fonts?: Function, now?: () => number, logger?: object }} deps
     */
    constructor(kind, deps) {
        Object.assign(this, { spawn: nodeSpawn, kill: killTree, fonts: findFonts, now: Date.now, logger: console, burst: () => true, idleMs: 45000, pauseMs: 30 * 60000 }, deps, kind);
        this.job = 0;            // eski işler bununla geçersizleşir
        this.starting = false;
        this.serial = 0;
        this.stream = new SegmentStream();
        this.reset();
        this.playback.on('ended', (pb) => { if (pb && pb[this.flag] && this.pb === pb) this.stop('ended'); });
        process.on('exit', () => { if (this.proc) this.kill(this.proc, true); });
    }

    reset() {
        this.active = false;
        this.pb = null;
        this.proc = null;
        this.segs = [];          // yayının parçaları: { n, file, dur, start, item }
        this.count = 0;          // şimdiye dek yayına eklenen parça (sıra numarası)
        this.end = 0;            // hazırlanan yayının sonu (sn)
        this.head = 0;           // yayınlanan kısmın sonu (sn)
    }

    /** Bu açılışın klasörü, yazı tipleriyle */
    prepareDir() {
        const fonts = this.fonts();
        if (!fonts) throw new AppError('NO_FONT', 'Ekran yazıları için yazı tipi bulunamadı.', { status: 500 });
        this.dir = path.join(this.workDir, `canli-${this.now()}`);
        this.cleanupOld();
        fs.mkdirSync(this.dir, { recursive: true });
        fs.copyFileSync(fonts.bold, path.join(this.dir, 'f_bold.ttf'));
        fs.copyFileSync(fonts.regular, path.join(this.dir, 'f_regular.ttf'));
    }

    /** İlk parçalar hazırken yayını TV'ye gönderir. pb: oynatma kaydının alanları */
    async goLive({ tvIp, path: name, token, tvTitle, pb }) {
        const url = `http://${this.tv.localIpFor(tvIp)}:${this.port}/${name}/${token}/yayin.ts`;
        this.lastHit = this.lastTick = this.now();
        this.pausedAt = 0;
        await this.tv.play(tvIp, url, tvTitle);
        this.pb = this.playback.start({ videoUrl: url, tvIp, seekable: false, duration: 0, [this.flag]: true, ...pb });
        this.timer = setInterval(() => this.tick(), 1000);
        if (this.timer.unref) this.timer.unref();
    }

    /** Her saniye (alt sınıf başlığı günceller) */
    onTick() { }

    /** Bir FFmpeg çalıştırır, parçaları çıktıkça yayına ekler. @returns {Promise<number>} eklenen süre (sn) */
    encode(job, build, item) {
        const prefix = `p${++this.serial}`;
        const dir = this.dir, from = this.end;
        const args = build(prefix, from);
        const proc = this.spawn('ffmpeg', args, { cwd: dir, windowsHide: true });
        traceFfmpeg('Kanal', proc, args);
        this.proc = proc;
        let taken = 0, err = '';
        const collect = () => {
            if (job !== this.job || !this.active) return;
            let text = '';
            try { text = fs.readFileSync(path.join(dir, `${prefix}.m3u8`), 'utf8'); } catch (e) { return; }
            const list = readSegments(text);
            for (; taken < list.length; taken++) {
                const s = list[taken];
                this.segs.push({ n: this.count++, file: path.join(dir, s.file), dur: s.dur, start: this.end, item });
                this.end += s.dur;
            }
        };
        return new Promise((resolve) => {
            // Geçildiyse / kapatıldıysa sürecin kapanması beklenmez
            const poll = setInterval(() => { if (job !== this.job) done(0); else collect(); }, 250);
            const done = (code) => {
                clearInterval(poll);
                collect();
                if (this.proc === proc) this.proc = null;
                if (code && job === this.job && err) this.logger.warn(this.tag, `${item ? item.title : 'Ara kart'}: ${err.trim().split('\n').pop().slice(0, 200)}`);
                resolve(this.end - from);
            };
            proc.stderr && proc.stderr.on('data', (c) => { err = (err + c).slice(-800); });
            proc.on('error', (e) => { err = e.message; done(1); });
            proc.on('close', done);
        });
    }

    async waitReady(timeoutMs, token) {
        const until = this.now() + timeoutMs;
        while (this.end < LEAD - 0.1) {
            if (!this.active) throw this.failure || new Error('Kanal durduruldu.');
            if (this.now() > until) throw new Error('Kanal zamanında hazırlanamadı.');
            await new Promise(r => setTimeout(r, 100));
        }
        this.head = Math.min(this.end, LEAD);
        this.token = token;
    }

    /** Yayın saati ilerler; hazır parça yoksa ya da TV duraklatıldıysa bekler */
    advance() {
        const now = this.now();
        const dt = (now - (this.lastTick || now)) / 1000;
        this.lastTick = now;
        if (this.pb && !this.pb.isPlaying) return;
        this.head = Math.min(this.end, this.head + dt);
    }

    tick() {
        if (!this.active || !this.pb) return;
        this.advance();
        if (this.stream.reading) this.lastHit = this.now();
        // Duraklatılınca TV okumayı bırakır: süre duraklatmanın başından sayılır
        if (this.pb.isPlaying) this.pausedAt = 0;
        else { this.pausedAt = this.pausedAt || this.now(); this.lastHit = this.now(); }
        if (this.now() - this.lastHit > this.idleMs || (this.pausedAt && this.now() - this.pausedAt > this.pauseMs)) {
            this.logger.info(this.tag, 'TV bu yayını artık izlemiyor; kapatıldı.');
            this.stop('tv-left');
            return;
        }
        while (this.segs.length && this.segs[0].start + this.segs[0].dur < this.head - KEEP_BEHIND) this.drop(this.segs.shift());
        this.onTick();
    }

    drop(s) { fs.unlink(s.file, () => { }); }

    /** TV'nin okuyacağı akış (SegmentStream.serve kaynağı) ya da null */
    source(token) {
        if (!this.active || String(token) !== String(this.token)) return null;
        return {
            alive: () => this.active && String(token) === String(this.token),
            first: () => { const s = this.segs.find(x => x.start + x.dur > this.head - LEAD); return s ? s.n : null; },
            get: (n) => {
                this.advance();
                const s = this.segs.find(x => x.n === n);
                if (s) return s.start < this.head ? s.file : undefined;
                return this.segs.length && n < this.segs[0].n ? null : undefined;
            }
        };
    }

    /** Kapatır (TV'ye komut göndermez) */
    stop(reason = 'stop') {
        if (!this.active) return;
        const { proc, pb } = this;
        clearInterval(this.timer);
        this.job++;
        this.reset();
        if (proc) this.kill(proc);
        if (pb && this.playback.isCurrent(pb) && reason !== 'ended') this.playback.stop(reason);
        this.logger.info(this.tag, `${this.label} kapatıldı.`);
        const t = setTimeout(() => { if (!this.active && !this.starting) this.cleanupOld(); }, 3000); // FFmpeg dosyaları bıraksın
        if (t.unref) t.unref();
    }

    /** Önceki açılışların klasörleri (kilitli olan bir dahaki sefere silinir) */
    cleanupOld() {
        let names = [];
        try { names = fs.readdirSync(this.workDir); } catch (e) { return; }
        for (const n of names) if (/^canli-\d+$/.test(n)) { try { fs.rmSync(path.join(this.workDir, n), { recursive: true, force: true }); } catch (e) { /* kullanımda */ } }
    }
}

module.exports = { LiveChannel, outputArgs, readSegments, COLOR, W, H, FPS, SEG, LEAD };
