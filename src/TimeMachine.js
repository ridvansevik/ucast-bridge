/**
 * TimeMachine — "Zaman makinesi": seçilen yılın televizyonu, kesintisiz bir kanal gibi.
 *
 * Videolar TV'ye tek tek gönderilseydi her birinin arasında TV birkaç saniye beklerdi. Burada tek bir canlı
 * yayın üretilir (TV'ye bir kez gönderilir); videolar art arda bu yayına yazılır:
 *   • Her video (ve aradaki tanıtım kartı) ayrı bir FFmpeg'le aynı biçime çevrilir: 720p, 25 kare, 48 kHz.
 *     Zaman damgası bir öncekinin bittiği yerden sürer; TV için tek parça bir yayındır.
 *   • TV tek bir sürekli akış okur (src/SegmentStream.js): parçalar gerçek zamana göre "yayınlanır". Sıradaki video, çalan bitmeden
 *     hazırlanır; arada boşluk kalmaz.
 *   • Geç / yıl değiştir: henüz yayınlanmamış parçalar atılır, araya karlı bir geçiş girer (kanal çevirmek
 *     gibi). TV'ye yeni komut gitmez.
 *
 * TV yayını istemeyi bırakınca (başka şeye geçti) kendiliğinden kapanır.
 */
const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const { killTree } = require('./TranscodeEngine');
const { findFonts } = require('./AmbientScreen');
const { SegmentStream } = require('./SegmentStream');
const { AppError } = require('./core/AppError');
const { KIND, MIN_YEAR, MAX_YEAR } = require('./TimeMachineCatalog');

const W = 1280, H = 720, FPS = 25;
const SEG = 2;               // parça süresi (sn)
const LEAD = 8;              // TV'nin önünde duran yayın (sn): bundan ilerisi gönderilmez
const KEEP_BEHIND = 27;      // yayınlanan parça bir süre daha diskte kalır (TV geride olabilir)
const AHEAD = 40;            // bu kadar yayın hazırsa sıradaki video beklenir
const RESERVE = LEAD - 1;    // hazır yayın bunun altına inerse ara kartı girer (kartın hazırlanması da sürer; TV'nin payı erimesin)
const CARD_SEC = 3.2, OPENING_SEC = LEAD; // açılış kartı TV'nin payını tek başına doldurur
const SNOW = 0.8;            // kartın başındaki karlanma (sn)
const RESOLVE_TTL = 2 * 3600000;
const MAX_FAILS = 6;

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

/** Eski TV görüntüsü: soluk renk, hafif kumlanma, tarama çizgileri, kararan köşeler */
const CRT = 'eq=saturation=0.85:contrast=1.06:gamma=0.97,noise=alls=9:allf=t,drawgrid=x=0:y=0:w=iw*2:h=4:t=1:color=black@0.22,vignette=PI/5.4';
/** Eski TV hoparlörü: bas ve tiz kesik */
const CRT_AUDIO = 'highpass=f=110,lowpass=f=7500';

/**
 * Video parçalarının argümanları.
 * @param {{ video: string, audio?: string|null, prefix: string, offset: number, play: number, crt?: boolean, burst?: boolean }} o
 */
function clipArgs({ video, audio, prefix, offset, play, cut = false, crt = true, burst = true }) {
    // Yayından biraz hızlı okunur: hazırlık açılır ama uzun programın tamamı diske yazılmaz
    const input = (u) => [...(burst ? ['-readrate', '1.3', '-readrate_initial_burst', String(AHEAD)] : []),
        ...(/^https?:/i.test(u) ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-rw_timeout', '20000000'] : []), '-i', u];
    // Kısaltılan program birden kesilmez, kararır
    const fade = cut ? { v: `,fade=t=out:st=${play - 1}:d=1`, a: `,afade=t=out:st=${play - 1}:d=1` } : { v: '', a: '' };
    const vf = `fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv,setsar=1${crt ? `,${CRT}` : ''},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`
        + `,drawtext=fontfile=f_bold.ttf:textfile=yil.txt:expansion=none:fontsize=34:fontcolor=white@0.55:shadowcolor=black@0.5:shadowx=2:shadowy=2:x=44:y=h-th-34${fade.v},${COLOR}`;
    // Yüklemelerin ses düzeyi çok farklı: dengelenir. apad: sesi kısa biten videoda ses izi sürsün
    const af = `aresample=48000:async=1:first_pts=0${crt ? `,${CRT_AUDIO}` : ''},dynaudnorm=f=250:g=15:m=8${fade.a},apad`;
    return ['-hide_banner', '-v', 'error', '-nostdin', ...input(video), ...(audio ? input(audio) : []),
        '-map', '0:v:0', '-map', audio ? '1:a:0' : '0:a:0', '-vf', vf, '-af', af, '-shortest', '-t', String(play), ...outputArgs(prefix, offset)];
}

/** Tanıtım kartı: karlanma, sonra yıl + tür adı + programın adı. opening: açılış (renk çubukları) */
function cardArgs({ prefix, offset, opening = false }) {
    const sec = opening ? OPENING_SEC : CARD_SEC;
    const snow = opening ? 1.4 : SNOW;
    const on = `enable='gte(t,${snow})'`;
    const text = (file, size, color, y, font = 'f_bold') => `drawtext=fontfile=${font}.ttf:textfile=${file}:expansion=none:fontsize=${size}:fontcolor=${color}:shadowcolor=black@0.7:shadowx=4:shadowy=4:x=(w-tw)/2:y=${y}:${on}`;
    const src = opening ? `smptebars=s=${W}x${H}:r=${FPS}:d=${sec}` : `color=c=0x14235c:s=${W}x${H}:r=${FPS}:d=${sec}`;
    // Kart çizgileri: dönemin kanal tanıtımlarındaki renkli şeritler
    const stripes = ['0xd8402f', '0xf08c2e', '0xf2c84b', '0x3fa66b', '0x3f7fd0'].map((c, i) => `drawbox=x=0:y=${500 + i * 16}:w=iw:h=12:color=${c}:t=fill`).join(',');
    const body = opening
        ? `drawbox=x=(iw-760)/2:y=190:w=760:h=340:color=black@0.86:t=fill,${text('yil.txt', 210, 'white', 220)},${text('acilis.txt', 38, '0xf2c84b', 450)}`
        : `${stripes},${text(`${prefix}_tur.txt`, 104, 'white', 220)},${text('yil.txt', 56, '0xf2c84b', 130)},${text(`${prefix}_ad.txt`, 36, 'white@0.9', 385, 'f_regular')}`;
    const vf = `[0:v]${body},drawbox=x=0:y=0:w=iw:h=ih:color=gray:t=fill:enable='lt(t,${snow})',noise=alls=100:allf=t+u:enable='lt(t,${snow})',${CRT},hue=s=0:enable='lt(t,${snow})',scale=out_color_matrix=bt709:out_range=tv,${COLOR}[v]`;
    const af = `anoisesrc=color=white:amplitude=0.10:r=48000:d=${sec},volume=0:enable='gte(t,${snow})'[a]`;
    return ['-hide_banner', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', src, '-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]', '-t', String(sec), ...outputArgs(prefix, offset)];
}

/** FFmpeg'in yazdığı listedeki parçalar: [{ file, dur }] */
function readSegments(text) {
    const out = [];
    const re = /#EXTINF:([\d.]+),[^\n]*\r?\n([^\r\n#]+)/g;
    let m;
    while ((m = re.exec(text))) out.push({ dur: Number(m[1]), file: path.basename(m[2].trim()) });
    return out;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

class TimeMachine {
    /**
     * @param {{
     *   workDir: string,
     *   catalog: import('./TimeMachineCatalog').TimeMachineCatalog,
     *   resolve: (url: string) => Promise<{ video: string, audio: string|null }>,  çalışan akış adresleri
     *   tv: { play(ip: string, url: string, title: string): Promise<any>, localIpFor(ip: string): string },
     *   playback: import('./services/PlaybackService').PlaybackService,
     *   port: number, burst?: () => boolean, idleMs?: number,
     *   spawn?: typeof nodeSpawn, kill?: Function, fonts?: Function, now?: () => number, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { spawn: nodeSpawn, kill: killTree, fonts: findFonts, now: Date.now, logger: console, burst: () => true, idleMs: 45000, pauseMs: 30 * 60000 }, deps);
        this.reset();
        this.job = 0;            // geç / yıl değiştir: eski işler bununla geçersizleşir
        this.starting = false;
        this.links = new WeakMap(); // video → { at, job: çözülen adresler } (kayda karışmasın diye videonun içinde değil)
        this.serial = 0;
        this.stream = new SegmentStream();
        this.playback.on('ended', (pb) => { if (pb && pb.timeMachine && this.pb === pb) this.stop('ended'); });
        process.on('exit', () => { if (this.proc) this.kill(this.proc, true); });
    }

    reset() {
        this.active = false;
        this.pb = null;
        this.proc = null;
        this.programme = null;
        this.segs = [];          // yayının parçaları: { n, file, dur, start, item }
        this.count = 0;          // şimdiye dek yayına eklenen parça (sıra numarası)
        this.end = 0;            // hazırlanan yayının sonu (sn)
        this.head = 0;           // yayınlanan kısmın sonu (sn)
        this.upcoming = [];      // sıradaki videolar (panel ve ön hazırlık)
        this.fails = 0;
    }

    /** Panel: { active, starting, year, now, next[] } */
    status() {
        const cur = this.active ? this.onAir() : null;
        const view = (v) => ({ kind: KIND.get(v.kind).label, title: v.title, year: v.year, url: `https://www.youtube.com/watch?v=${v.id}` });
        return {
            active: this.active, starting: this.starting, changing: !!this.changing, year: this.active ? this.year : null, crt: this.crt !== false,
            found: this.programme ? this.programme.size : 0,
            now: cur ? view(cur) : null,
            next: this.active ? this.queued(cur).slice(0, 3).map(view) : [],
            minYear: MIN_YEAR, maxYear: MAX_YEAR
        };
    }

    /** TV'de şu an görünen video (yayınlanan son parçadan TV'nin tamponu kadar geride) */
    onAir() {
        const t = this.head - LEAD;
        const s = this.segs.find(x => x.start + x.dur > t && x.item) || [...this.segs].reverse().find(x => x.item);
        return s ? s.item : null;
    }

    /** Çalandan sonrakiler: hazırlanmış olanlar + sıradakiler */
    queued(cur) {
        const list = [];
        for (const s of this.segs) if (s.item && !list.includes(s.item) && s.start >= this.head - LEAD) list.push(s.item);
        if (this.making && !list.includes(this.making)) list.push(this.making);
        return list.concat(this.upcoming).filter(v => v !== cur);
    }

    static year(v) {
        const y = Number(v);
        if (!Number.isInteger(y) || y < MIN_YEAR || y > MAX_YEAR) throw new AppError('BAD_INPUT', `Yıl ${MIN_YEAR} ile ${MAX_YEAR} arasında olmalı.`, { status: 400 });
        return y;
    }

    async openYear(year) {
        const p = await this.catalog.open(year);
        if (!p.size) throw new AppError('NOTHING_FOUND', `${year} yılından video bulunamadı.`, { status: 404, hint: 'Yakın başka bir yıl seçin.' });
        return p;
    }

    /** Kanalı TV'de açar. Zaten açıksa yalnız yıl değişir. */
    async start({ year, tvIp, crt = true }) {
        const y = TimeMachine.year(year);
        if (this.active && !this.starting) return this.change({ year: y, crt });
        if (this.starting) throw new AppError('BUSY', 'Zaman makinesi zaten hazırlanıyor.', { status: 409 });
        this.starting = true;
        const token = ++this.serial;
        try {
            const programme = await this.openYear(y);
            const fonts = this.fonts();
            if (!fonts) throw new AppError('NO_FONT', 'Ekran yazıları için yazı tipi bulunamadı.', { status: 500 });
            this.reset();
            Object.assign(this, { year: y, crt: crt !== false, programme, dir: path.join(this.workDir, `canli-${this.now()}`) });
            this.cleanupOld();
            fs.mkdirSync(this.dir, { recursive: true });
            fs.copyFileSync(fonts.bold, path.join(this.dir, 'f_bold.ttf'));
            fs.copyFileSync(fonts.regular, path.join(this.dir, 'f_regular.ttf'));
            fs.writeFileSync(path.join(this.dir, 'acilis.txt'), 'ZAMAN MAKİNESİ');
            this.active = true;
            this.failure = null;
            this.tuneIn(true);
            await this.waitReady(25000, token);
            const url = `http://${this.tv.localIpFor(tvIp)}:${this.port}/zaman/${token}/yayin.ts`;
            this.lastHit = this.lastTick = this.now();
            this.pausedAt = 0;
            await this.tv.play(tvIp, url, `Zaman makinesi ${y}`);
            this.pb = this.playback.start({ videoUrl: url, title: `${y} televizyonu`, channelTitle: 'Zaman makinesi', tvIp, seekable: false, duration: 0, timeMachine: true });
            this.timer = setInterval(() => this.tick(), 1000);
            if (this.timer.unref) this.timer.unref();
            this.logger.success('ZAMAN', `🕰️ Zaman makinesi açıldı: ${y}`);
        } catch (e) {
            this.stop('failed');
            throw e;
        } finally { this.starting = false; }
        return this.status();
    }

    /** Yıl (ve görüntü) değişir: program hazır olana kadar eski yayın sürer */
    async change({ year, crt }) {
        const y = TimeMachine.year(year);
        const mine = this.changing = {};
        try {
            const programme = y === this.year ? this.programme : await this.openYear(y);
            if (!this.active || this.changing !== mine) return this.status();
            const same = y === this.year;
            // Aynı yıl: yalnız görüntü değişti; çalan ve sıradakiler korunur. Yeni yıl: ilk videonun adresi eski
            // kanal sürerken alınır, geçişte beklenmez
            let keep;
            if (same) keep = [this.onAir(), ...this.queued(this.onAir())].filter(Boolean);
            else {
                keep = [programme.next()];
                await Promise.race([this.streams(keep[0]).catch(() => { }), new Promise(r => setTimeout(r, 8000))]);
                if (!this.active || this.changing !== mine) return this.status();
            }
            Object.assign(this, { year: y, programme, crt: crt !== false });
            this.cut(keep);
            this.tuneIn(!same);
            this.logger.info('ZAMAN', `🕰️ ${same ? 'Görüntü değişti' : `Yıl ${y}`}`);
        } finally { if (this.changing === mine) this.changing = null; }
        return this.status();
    }

    /** Sıradaki programa geçer */
    skip() {
        if (!this.active || this.starting) throw new AppError('NOT_ACTIVE', 'Zaman makinesi açık değil.', { status: 409 });
        const cur = this.onAir();
        this.cut(this.queued(cur));
        this.tuneIn(false);
        return this.status();
    }

    /** Yayınlanmamış parçaları atar; keep: bundan sonra gösterilecekler */
    cut(keep) {
        this.job++;
        if (this.proc) { this.kill(this.proc); this.proc = null; }
        const sent = this.segs.filter(s => s.start < this.head);
        for (const s of this.segs) if (!sent.includes(s)) this.drop(s);
        this.segs = sent;
        this.count = sent.length ? sent[sent.length - 1].n + 1 : this.count;
        this.end = sent.length ? sent[sent.length - 1].start + sent[sent.length - 1].dur : this.end;
        this.making = null;
        this.upcoming = keep;
    }

    /** Üretimi başlatır (gerekiyorsa açılış kartıyla) */
    tuneIn(opening) {
        const job = ++this.job;
        this.fails = 0;
        this.produce(job, opening).catch((e) => {
            if (job !== this.job) return;
            this.logger.warn('ZAMAN', `Kanal durdu: ${e.message}`);
            this.failure = e;
            this.stop('failed');
        });
    }

    fill() {
        while (this.upcoming.length < 4) {
            const v = this.programme.next();
            if (!v) break;
            this.upcoming.push(v);
        }
    }

    streams(item) {
        const had = this.links.get(item);
        if (!had || this.now() - had.at > RESOLVE_TTL) {
            const job = this.resolve(`https://www.youtube.com/watch?v=${item.id}`);
            job.catch(() => { });
            this.links.set(item, { at: this.now(), job });
        }
        return this.links.get(item).job;
    }

    /** Video adresi gecikirse yayın tükenmesin: hazır pay azaldıkça "birazdan" kartı girer */
    async waiting(job, link) {
        let settled = false;
        const end = () => { settled = true; };
        link.then(end, end);
        await new Promise(r => setTimeout(r, 50)); // adres zaten hazırsa kart girmesin
        while (!settled && job === this.job) {
            if (this.end - this.head < RESERVE) {
                await this.encode(job, (prefix, offset) => {
                    fs.writeFileSync(path.join(this.dir, `${prefix}_tur.txt`), 'BİRAZDAN');
                    fs.writeFileSync(path.join(this.dir, `${prefix}_ad.txt`), 'Yayınımıza kısa bir ara verdik');
                    return cardArgs({ prefix, offset });
                }, null);
            } else await new Promise(r => setTimeout(r, 100));
        }
        return link;
    }

    async produce(job, opening) {
        const live = () => this.active && job === this.job;
        const yil = path.join(this.dir, 'yil.txt');
        this.fill();
        if (this.upcoming[0]) this.streams(this.upcoming[0]);
        fs.writeFileSync(yil, String(this.year));
        if (opening) await this.encode(job, (prefix, offset) => cardArgs({ prefix, offset, opening: true }), null);
        while (live()) {
            this.fill();
            const item = this.upcoming.shift();
            if (!item) throw new AppError('NOTHING_FOUND', `${this.year} yılından oynatılabilen video kalmadı.`, { status: 502 });
            this.making = item;
            if (this.upcoming[0]) this.streams(this.upcoming[0]);
            const kind = KIND.get(item.kind);
            let streams = null;
            try { streams = await this.waiting(job, this.streams(item)); } catch (e) { this.logger.info('ZAMAN', `Atlandı (açılmıyor): ${item.title}`); }
            if (!live()) return;
            let made = 0;
            if (streams) {
                await this.encode(job, (prefix, offset) => {
                    fs.writeFileSync(path.join(this.dir, `${prefix}_tur.txt`), kind.label);
                    fs.writeFileSync(path.join(this.dir, `${prefix}_ad.txt`), clip(item.title, 58) + (item.year !== this.year ? ` (${item.year})` : ''));
                    return cardArgs({ prefix, offset });
                }, item);
                if (!live()) return;
                const cut = item.duration > kind.play;
                made = await this.encode(job, (prefix, offset) => clipArgs({
                    ...streams, prefix, offset, play: cut ? kind.play : item.duration + 5, cut, crt: this.crt, burst: this.burst()
                }), item);
                if (!live()) return;
            }
            this.making = null;
            if (made < 5) {
                this.links.delete(item);
                this.programme.remove(item.id);
                if (++this.fails >= MAX_FAILS) throw new AppError('NOTHING_FOUND', 'Art arda birkaç video açılamadı; YouTube şu an yanıt vermiyor olabilir.', { status: 502, hint: 'Biraz sonra yeniden deneyin.' });
                continue;
            }
            this.fails = 0;
            this.catalog.markSeen(item.id);
            // Yeterince yayın hazırsa beklenir (kısa reklamlar art arda diske yığılmasın)
            while (live() && this.end - this.head > AHEAD) await new Promise(r => setTimeout(r, 500));
        }
    }

    /** Bir FFmpeg çalıştırır, parçaları çıktıkça yayına ekler. @returns {Promise<number>} eklenen süre (sn) */
    encode(job, build, item) {
        const prefix = `p${++this.serial}`;
        const dir = this.dir, from = this.end;
        const args = build(prefix, from);
        const proc = this.spawn('ffmpeg', args, { cwd: dir, windowsHide: true });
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
                if (code && job === this.job && err) this.logger.warn('ZAMAN', `${item ? item.title : 'Açılış'}: ${err.trim().split('\n').pop().slice(0, 200)}`);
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
            if (!this.active) throw this.failure || new Error('Zaman makinesi durduruldu.');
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
            this.logger.info('ZAMAN', 'TV zaman makinesini artık izlemiyor; kanal kapatıldı.');
            this.stop('tv-left');
            return;
        }
        while (this.segs.length && this.segs[0].start + this.segs[0].dur < this.head - KEEP_BEHIND) this.drop(this.segs.shift());
        const cur = this.onAir();
        if (cur) this.pb.title = clip(`${this.year} · ${cur.title}`, 120);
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
        this.changing = null;
        if (proc) this.kill(proc);
        if (pb && this.playback.isCurrent(pb) && reason !== 'ended') this.playback.stop(reason);
        this.logger.info('ZAMAN', 'Zaman makinesi kapatıldı.');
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

module.exports = { TimeMachine, clipArgs, cardArgs, readSegments, LEAD };
