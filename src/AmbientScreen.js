/**
 * AmbientScreen — "Boşta ekran": TV'de bir şey oynamıyorken büyük saat, tarih, hava durumu ve
 * telefondan yüklenen fotoğraflar.
 *
 * TV sadece video / resim açabildiği için ekran canlı bir HLS yayını olarak üretilir:
 *   1. Her fotoğraf bir kez 1920×1080 kareye yerleştirilir (bulanık arka plan + fotoğrafın tamamı +
 *      yazıların okunması için alt ve üst gölge). Kareler veri/gecici/ambient/kareler'de saklanır.
 *      Fotoğraf yoksa renk geçişli hazır arka planlar kullanılır.
 *   2. FFmpeg kareleri sırayla döndürür (aralarında 1 sn yumuşak geçiş), üstüne canlı saati, tarihi,
 *      hava durumunu ve bilgi satırını yazar. Saat FFmpeg'in kendi zamanından çizilir (her saniye doğru);
 *      diğer yazılar küçük metin dosyalarındandır ve sunucu bunları güncelledikçe ekrana yansır.
 *   3. TV yayını /ambient/live.m3u8'den çeker. TV başka bir şeye geçince (kendi kumandasıyla çıkış,
 *      uydu kanalı) istekler kesilir: yayın kendiliğinden kapanır. Böylece kullanıcının TV'de
 *      izlediği şeyin üstüne bir daha resim gönderilmez.
 *
 * Bu sınıf sadece kendi başlattığı FFmpeg süreçlerini kapatır.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn: nodeSpawn } = require('child_process');
// Windows'ta ffmpeg çoğu zaman bir "shim" üzerinden çalışır: sadece shim kapatılırsa asıl ffmpeg yetim kalıp
// sonsuza kadar yayın üretir. Süreç ağacının tamamı kapatılmalı.
const { killTree } = require('./TranscodeEngine');

const W = 1920, H = 1080;
// Ekran neredeyse durgun: 15 kare/sn ve hızlı kodlama yeterli (1080p25'e göre işlemci yükü yarıdan az)
const FPS = 15;

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];

/** "3 Aralık Çarşamba" */
function dateLine(d = new Date()) {
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${DAYS[d.getDay()]}`;
}

/** Open-Meteo hava kodu (WMO) → Türkçe */
function skyText(code) {
    const c = Number(code);
    if (c === 0) return 'Açık';
    if (c === 1) return 'Az bulutlu';
    if (c === 2) return 'Parçalı bulutlu';
    if (c === 3) return 'Kapalı';
    if (c === 45 || c === 48) return 'Sisli';
    if (c >= 51 && c <= 57) return 'Çisenti';
    if (c >= 61 && c <= 67) return c >= 65 ? 'Kuvvetli yağmur' : 'Yağmurlu';
    if (c >= 71 && c <= 77) return 'Karlı';
    if (c >= 80 && c <= 82) return 'Sağanak';
    if (c === 85 || c === 86) return 'Kar sağanağı';
    if (c >= 95 && c <= 99) return 'Gök gürültülü fırtına';
    return '';
}

/** Hazır arka planlar (fotoğraf yokken): koyu, göz yormayan renk geçişleri */
const GRADIENTS = [
    ['0x0f2027', '0x2c5364'],
    ['0x232526', '0x414345'],
    ['0x1a2a6c', '0x0b8793'],
    ['0x42275a', '0x734b6d'],
    ['0x0b3d2e', '0x2f6f4f'],
    ['0x3a1c14', '0x8a4b2a']
];

/** Yazı tipleri: ince (saat, sıcaklık), normal, kalın. İşletim sistemine göre ilk bulunan. */
function findFonts(exists = fs.existsSync, platform = process.platform) {
    const win = process.env.WINDIR || 'C:/Windows';
    const sets = platform === 'win32' ? [
        { light: `${win}/Fonts/segoeuil.ttf`, regular: `${win}/Fonts/segoeui.ttf`, bold: `${win}/Fonts/seguisb.ttf` },
        { light: `${win}/Fonts/arial.ttf`, regular: `${win}/Fonts/arial.ttf`, bold: `${win}/Fonts/arialbd.ttf` }
    ] : platform === 'darwin' ? [
        { light: '/System/Library/Fonts/Supplemental/Arial.ttf', regular: '/System/Library/Fonts/Supplemental/Arial.ttf', bold: '/System/Library/Fonts/Supplemental/Arial Bold.ttf' }
    ] : [
        { light: '/usr/share/fonts/truetype/dejavu/DejaVuSans-ExtraLight.ttf', regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' },
        { light: '/usr/share/fonts/dejavu/DejaVuSans.ttf', regular: '/usr/share/fonts/dejavu/DejaVuSans.ttf', bold: '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf' }
    ];
    for (const s of sets) {
        if (!exists(s.regular)) continue;
        return { light: exists(s.light) ? s.light : s.regular, regular: s.regular, bold: exists(s.bold) ? s.bold : s.regular };
    }
    return null;
}

/**
 * Bir fotoğrafı ekran karesine çeviren FFmpeg argümanları: bulanık dolgu, fotoğrafın tamamı ortada,
 * altta saat / hava için, üstte bilgi satırı için koyu geçiş.
 * @param {string} [creditFile]  internetten gelen fotoğrafın künyesi (ad · fotoğrafçı · lisans): en altta
 *   ortada küçük yazılır. Çalışma klasörüne göre göreli ad; yanında f_regular.ttf olmalı.
 */
function composeArgs(input, output, creditFile = null) {
    const credit = creditFile
        ? `,drawtext=fontfile=f_regular.ttf:textfile=${creditFile}:fontsize=22:fontcolor=white@0.6:x=(w-tw)/2:y=h-44:shadowcolor=black@0.5:shadowx=0:shadowy=2`
        : '';
    const graph = [
        `[0:v]split[a][b]`,
        `[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=40,eq=brightness=-0.10:saturation=1.15[bg]`,
        `[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg]`,
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,format=rgba[c]`,
        `color=c=black:s=${W}x600:d=1,format=rgba,geq=r=0:g=0:b=0:a='215*(Y/H)*(Y/H)'[bot]`,
        `color=c=black:s=${W}x220:d=1,format=rgba,geq=r=0:g=0:b=0:a='120*(1-Y/H)*(1-Y/H)'[top]`,
        `[c][bot]overlay=0:H-h[c2]`,
        `[c2][top]overlay=0:0${credit},format=yuvj420p[out]`
    ].join(';');
    return ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-i', input,
        '-filter_complex', graph, '-map', '[out]', '-frames:v', '1', '-q:v', '3', output];
}

/** Renk geçişli hazır arka plan */
function gradientArgs([c0, c1], output) {
    return ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-f', 'lavfi',
        '-i', `gradients=s=${W}x${H}:c0=${c0}:c1=${c1}:x0=0:y0=0:x1=${W}:y1=${H}:nb_colors=2:d=1`,
        '-frames:v', '1', '-q:v', '3', output];
}

/** FFmpeg concat listesi: her kare `seconds` saniye; son kare iki kez (concat son süreyi yok sayar) */
function concatList(frames, seconds) {
    const q = (f) => `file '${String(f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
    const lines = [];
    for (const f of frames) lines.push(q(f), `duration ${seconds}`);
    if (frames.length) lines.push(q(frames[frames.length - 1]));
    return lines.join('\n') + '\n';
}

/**
 * Canlı yayının filtre zinciri. Çalışma klasöründe (cwd) çağrılır: yazı tipleri ve metin dosyaları
 * kısa göreli adlarla verilir (Windows sürücü harfindeki ":" kaçış gerektirmesin).
 */
function liveFilter() {
    const t = (o) => 'drawtext=' + Object.entries(o).map(([k, v]) => `${k}=${v}`).join(':');
    const shadow = { shadowcolor: 'black@0.45', shadowx: 0, shadowy: 3 };
    return [
        // Kareler 1 sn'de bir; aralarda 25 kare/sn yumuşak geçiş (değişmeyen karede görüntü sabit kalır)
        // realtime: kareler gerçek zamanda üretilsin (yoksa FFmpeg yayını saniyede onlarca saniye hızla
        // üretir; saat ileri kayar, TV'nin listesi kaçar). -re resim listesinde işe yaramıyor.
        `[0:v]fps=1,framerate=fps=${FPS}:interp_start=0:interp_end=255:scene=100,realtime,format=yuv420p`,
        t({ fontfile: 'f_light.ttf', textfile: 'clock.txt', expansion: 'normal', fontsize: 250, fontcolor: 'white', x: 104, y: 'h-440', ...shadow }),
        t({ fontfile: 'f_regular.ttf', textfile: 'date.txt', reload: FPS, fontsize: 56, fontcolor: 'white@0.9', x: 116, y: 'h-160', ...shadow }),
        t({ fontfile: 'f_light.ttf', textfile: 'temp.txt', reload: FPS, fontsize: 160, fontcolor: 'white', x: 'w-tw-110', y: 'h-385', ...shadow }),
        t({ fontfile: 'f_regular.ttf', textfile: 'sky.txt', reload: FPS, fontsize: 46, fontcolor: 'white@0.88', x: 'w-tw-114', y: 'h-160', ...shadow }),
        t({ fontfile: 'f_bold.ttf', textfile: 'info.txt', reload: FPS, fontsize: 38, fontcolor: 'white@0.92', x: 110, y: 86, ...shadow })
    ].join(',') + '[v];anullsrc=r=44100:cl=stereo,arealtime[a]';
}

/** Canlı yayın argümanları (çalışma klasöründe: list.txt, metin dosyaları, yazı tipleri) */
function liveArgs() {
    return ['-hide_banner', '-v', 'error', '-nostdin',
        '-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', 'list.txt',
        '-filter_complex', liveFilter(), '-map', '[v]', '-map', '[a]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-profile:v', 'main', '-level', '4.0',
        '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0',
        '-b:v', '2500k', '-maxrate', '3500k', '-bufsize', '7000k',
        '-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '2',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_flags', 'delete_segments+independent_segments',
        '-hls_segment_filename', 'seg_%05d.ts', 'live.m3u8'
    ];
}

/** Saat yazısı: FFmpeg zamanı + başlangıç anının yerel saati (gmtime: FFmpeg'in saat dilimine güvenilmez) */
function clockText(clockOffset) {
    return `%{pts:gmtime:${Math.round(clockOffset)}:%H\\:%M}`;
}

class AmbientScreen {
    /**
     * @param {{
     *   workDir: string,
     *   photos: () => string[],                    fotoğraf dosyaları (yenisi önce)
     *   tv: { play(ip: string, url: string, title: string): Promise<any>, localIpFor(ip: string): string },
     *   playback: import('./services/PlaybackService').PlaybackService,
     *   port: number,
     *   config: { get(k: string): any },
     *   info?: () => Promise<string[]>,            bilgi satırında sırayla gösterilecekler
     *   cityPhotos?: { get(city: string): Promise<Array<{ file: string, credit: string }>> }  şehrin fotoğrafları (internetten)
     *   fetchJson?: (url: string) => Promise<any>,
     *   spawn?: typeof nodeSpawn, now?: () => number, logger?: object,
     *   latencySec?: number, idleMs?: number
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            spawn: nodeSpawn, now: Date.now, logger: console, latencySec: 8, idleMs: 30000,
            info: async () => [], fetchJson: defaultFetchJson, kill: killTree
        }, deps);
        this.proc = null;
        this.exited = Promise.resolve(); // son FFmpeg'in kapanması (yeniden başlatmada beklenir)
        this.liveDir = this.dir('canli');
        this.state = null;       // { tvIp, startedAt, lastHit, url }
        this.weather = null;     // { city, temp, sky, hi, lo, at }
        this.geo = null;         // { name, lat, lon, query }
        this.infoItems = [];
        this.infoIndex = 0;
        this.timer = null;
        this.starting = null;
        this.playback.on('ended', (pb) => { if (pb && pb.ambient) this.stop('ended'); });
        // Sunucu kapanırken yayın arkada çalışmaya devam etmesin
        this._onExit = () => { if (this.proc) this.kill(this.proc, true); };
        process.on('exit', this._onExit);
    }

    get active() { return !!this.proc; }
    dir(...p) { return path.join(this.workDir, ...p); }

    status() {
        return {
            active: this.active,
            starting: !!this.starting,
            city: this.weather ? this.weather.city : null,
            weather: this.weather ? { temp: this.weather.temp, sky: this.weather.sky } : null
        };
    }

    /** Gösterilecek fotoğraflar: telefondan gönderilenler + (açıksa) şehrin internetten gelen fotoğrafları */
    async sources() {
        const own = (this.photos() || []).slice(0, 40).map(file => ({ file, credit: null }));
        const city = String(this.config.get('ambientCity') || '').trim();
        let web = [];
        if (city && this.cityPhotos && this.config.get('ambientCityPhotos') !== false) {
            try { web = await this.cityPhotos.get(city); } catch (e) { web = []; }
        }
        return own.concat(web).slice(0, 60);
    }

    /**
     * Kare dosyaları: fotoğraflar (önbellekten) yoksa renk geçişleri
     * @param {{ regular?: string }} [fonts]  künye yazısı için yazı tipi
     */
    async frames(fonts = null) {
        const framesDir = this.dir('kareler');
        fs.mkdirSync(framesDir, { recursive: true });
        const fontCopy = path.join(framesDir, 'f_regular.ttf');
        if (fonts && fonts.regular && !fs.existsSync(fontCopy)) { try { fs.copyFileSync(fonts.regular, fontCopy); } catch (e) { /* künyesiz */ } }
        const out = [];
        for (const { file: p, credit } of await this.sources()) {
            let st;
            try { st = fs.statSync(p); } catch (e) { continue; }
            const key = crypto.createHash('md5').update(`${p}|${st.size}|${st.mtimeMs}|${credit || ''}`).digest('hex').slice(0, 16);
            const f = path.join(framesDir, `${key}.jpg`);
            if (!fs.existsSync(f)) {
                let creditFile = null;
                if (credit && fs.existsSync(fontCopy)) {
                    creditFile = `${key}.txt`;
                    fs.writeFileSync(path.join(framesDir, creditFile), credit);
                }
                try { await this.run(composeArgs(p, f, creditFile), { cwd: framesDir }); } catch (e) { this.logger.warn('AMBIENT', `Fotoğraf hazırlanamadı (${path.basename(p)}): ${e.message}`); continue; }
            }
            out.push(f);
        }
        if (out.length) return out;
        for (let i = 0; i < GRADIENTS.length; i++) {
            const raw = path.join(framesDir, `renk_${i}_ham.jpg`), f = path.join(framesDir, `renk_${i}.jpg`);
            if (!fs.existsSync(f)) {
                try { await this.run(gradientArgs(GRADIENTS[i], raw)); await this.run(composeArgs(raw, f)); } catch (e) { continue; }
            }
            out.push(f);
        }
        return out;
    }

    /** Kısa FFmpeg işi (kare hazırlama) */
    run(args, { cwd } = {}) {
        return new Promise((resolve, reject) => {
            const p = this.spawn('ffmpeg', args, cwd ? { cwd, windowsHide: true } : { windowsHide: true });
            let err = '';
            p.stderr && p.stderr.on('data', (c) => { err = (err + c).slice(-600); });
            p.on('error', reject);
            p.on('close', (code) => code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `FFmpeg çıkış kodu ${code}`)));
        });
    }

    /** Metin dosyası: önce geçici dosyaya yazıp taşı (FFmpeg yarım dosya okumasın) */
    writeText(name, text) {
        const f = path.join(this.liveDir, name);
        const tmp = f + '.tmp';
        try {
            fs.writeFileSync(tmp, text && text.trim() ? text : ' ');
            fs.renameSync(tmp, f);
        } catch (e) {
            // Windows: FFmpeg o an okuyorsa taşıma reddedilir; bir sonraki güncellemede olur
            try { fs.unlinkSync(tmp); } catch (e2) { /* yok */ }
        }
    }

    /** Hava durumu (Open-Meteo, anahtarsız). Şehir yoksa / internet yoksa boş. 20 dk'da bir yenilenir. */
    async refreshWeather(force = false) {
        const city = String(this.config.get('ambientCity') || '').trim();
        if (!city) { this.weather = null; return; }
        if (!force && this.weather && this.weather.query === city && this.now() - this.weather.at < 20 * 60000) return;
        try {
            if (!this.geo || this.geo.query !== city) {
                const g = await this.fetchJson(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=tr&name=${encodeURIComponent(city)}`);
                const r = g && g.results && g.results[0];
                if (!r) { this.logger.warn('AMBIENT', `Şehir bulunamadı: ${city}`); this.weather = null; return; }
                this.geo = { query: city, name: r.name, lat: r.latitude, lon: r.longitude };
            }
            const w = await this.fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${this.geo.lat}&longitude=${this.geo.lon}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`);
            const cur = w && w.current;
            if (!cur) throw new Error('hava durumu cevabı boş');
            this.weather = {
                query: city, city: this.geo.name, at: this.now(),
                temp: Math.round(cur.temperature_2m), sky: skyText(cur.weather_code),
                hi: w.daily ? Math.round(w.daily.temperature_2m_max[0]) : null,
                lo: w.daily ? Math.round(w.daily.temperature_2m_min[0]) : null
            };
        } catch (e) {
            this.logger.warn('AMBIENT', `Hava durumu alınamadı: ${e.message}`);
            // Eski bilgi 2 saatten eskiyse göstermeyelim
            if (this.weather && this.now() - this.weather.at > 2 * 3600000) this.weather = null;
        }
    }

    /** Ekrandaki yazıları günceller (her 10 sn): tarih, hava, sırayla bilgi satırı */
    async refreshTexts({ rotate = true } = {}) {
        this.writeText('date.txt', dateLine(new Date(this.now())));
        await this.refreshWeather();
        const w = this.weather;
        this.writeText('temp.txt', w ? `${w.temp}°` : '');
        this.writeText('sky.txt', w ? [w.city, w.sky, w.hi !== null ? `${w.hi}° / ${w.lo}°` : ''].filter(Boolean).join('  ·  ') : '');
        if (rotate) {
            if (!this.infoItems.length || this.infoIndex >= this.infoItems.length) {
                this.infoIndex = 0;
                try { this.infoItems = (await this.info()).filter(Boolean).slice(0, 8); } catch (e) { this.infoItems = []; }
            }
            this.writeText('info.txt', this.infoItems[this.infoIndex++] || '');
        }
    }

    /**
     * Boşta ekranı başlatır ve TV'ye gönderir.
     * @returns {Promise<object>} status()
     */
    async start(tvIp) {
        if (!this.starting) this.starting = this._start(tvIp).finally(() => { this.starting = null; });
        await this.starting;
        return this.status();
    }

    async _start(tvIp) {
        this.stop('restart', { silent: true });
        // Eski FFmpeg tamamen kapansın (Windows'ta çalışan sürecin klasörü silinemez / kilitli kalır)
        await Promise.race([this.exited, new Promise(r => setTimeout(r, 5000))]);
        const fonts = findFonts();
        if (!fonts) throw Object.assign(new Error('Ekran yazıları için yazı tipi bulunamadı.'), { code: 'NO_FONT' });
        // Her açılış kendi klasöründe: eskisi hâlâ kilitliyse bile yenisi açılır; eskiler fırsat buldukça silinir
        const live = this.dir(`canli-${this.now()}`);
        this.cleanupOld(live);
        fs.mkdirSync(live, { recursive: true });
        this.liveDir = live;
        fs.copyFileSync(fonts.light, path.join(live, 'f_light.ttf'));
        fs.copyFileSync(fonts.regular, path.join(live, 'f_regular.ttf'));
        fs.copyFileSync(fonts.bold, path.join(live, 'f_bold.ttf'));

        const frames = await this.frames(fonts);
        if (!frames.length) throw new Error('Ekran kareleri hazırlanamadı (FFmpeg çalışıyor mu?).');
        // Fotoğraflar karışık sırayla
        for (let i = frames.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [frames[i], frames[j]] = [frames[j], frames[i]]; }
        const seconds = Math.max(10, Math.min(600, Math.round(Number(this.config.get('ambientSeconds')) || 40)));
        fs.writeFileSync(path.join(live, 'list.txt'), concatList(frames, seconds));

        // Saat: FFmpeg'in 0. saniyesi = şimdi (yerel saat) + TV'nin geriden oynatma payı
        const nowMs = this.now();
        const tzSec = -new Date(nowMs).getTimezoneOffset() * 60;
        const clockOffset = nowMs / 1000 + tzSec + this.latencySec;
        fs.writeFileSync(path.join(live, 'clock.txt'), clockText(clockOffset));
        this.infoItems = []; this.infoIndex = 0;
        await this.refreshTexts();

        const proc = this.spawn('ffmpeg', liveArgs(), { cwd: live, windowsHide: true });
        this.proc = proc;
        this.exited = new Promise(resolve => { proc.on('close', resolve); proc.on('error', resolve); });
        let err = '';
        proc.stderr && proc.stderr.on('data', (c) => { err = (err + c).slice(-800); });
        proc.on('error', (e) => { this.logger.warn('AMBIENT', `FFmpeg başlatılamadı: ${e.message}`); });
        proc.on('close', (code) => {
            if (this.proc !== proc) return;
            this.proc = null;
            if (code && err) this.logger.warn('AMBIENT', `Boşta ekran durdu: ${err.trim().split('\n').pop()}`);
            this._ended('ffmpeg');
        });

        // TV'ye göndermeden önce ilk parçalar hazır olsun
        const ready = await this.waitForSegments(live, 2, 20000);
        if (!ready || this.proc !== proc) {
            this.stop('failed', { silent: true });
            throw new Error(`Boşta ekran yayını hazırlanamadı${err ? `: ${err.trim().split('\n').pop()}` : ''}`);
        }
        const url = `http://${this.tv.localIpFor(tvIp)}:${this.port}/ambient/live.m3u8`;
        this.state = { tvIp, startedAt: this.now(), lastHit: this.now(), url };
        await this.tv.play(tvIp, url, 'SunGate');
        this.playback.start({ videoUrl: url, title: 'Boşta ekran', tvIp, seekable: false, duration: 0, ambient: true });
        this.logger.success('AMBIENT', `🌙 Boşta ekran açıldı (${frames.length} kare, ${seconds} sn arayla)`);

        clearInterval(this.timer);
        this.timer = setInterval(() => this.tick(), 10000);
        if (this.timer.unref) this.timer.unref();
        return this.status();
    }

    /** Önceki açılışların klasörleri (kilitli olan kalır, bir dahaki sefere silinir) */
    cleanupOld(keep) {
        let names = [];
        try { names = fs.readdirSync(this.workDir); } catch (e) { return; }
        for (const n of names) {
            const p = this.dir(n);
            if (p === keep || !/^canli(-\d+)?$/.test(n)) continue;
            try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* hâlâ kullanımda */ }
        }
    }

    waitForSegments(dir, n, timeoutMs) {
        const until = this.now() + timeoutMs;
        return new Promise((resolve) => {
            const check = () => {
                let count = 0;
                try { count = (fs.readFileSync(path.join(dir, 'live.m3u8'), 'utf8').match(/\.ts/g) || []).length; } catch (e) { /* henüz yok */ }
                if (count >= n) return resolve(true);
                if (!this.proc || this.now() > until) return resolve(false);
                setTimeout(check, 300);
            };
            check();
        });
    }

    /** TV yayını istedi (liste / parça) */
    hit() { if (this.state) this.state.lastHit = this.now(); }

    /** 10 sn'de bir: yazıları yenile; TV uzun süredir istemiyorsa (başka şeye geçti) kapat */
    async tick() {
        if (!this.active || !this.state) return;
        if (this.now() - this.state.lastHit > this.idleMs) {
            this.logger.info('AMBIENT', 'TV boşta ekranı artık izlemiyor; yayın kapatıldı.');
            this.stop('tv-left');
            return;
        }
        await this.refreshTexts();
    }

    _ended(reason) {
        clearInterval(this.timer); this.timer = null;
        this.state = null;
        const pb = this.playback.current;
        if (pb && pb.ambient && reason !== 'ended') this.playback.stop(reason);
    }

    /** Yayını kapatır (TV'ye komut göndermez) */
    stop(reason = 'stop', { silent = false } = {}) {
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            this.kill(proc);
            if (!silent) this.logger.info('AMBIENT', 'Boşta ekran kapatıldı.');
        }
        this._ended(reason);
    }

    /** /ambient/<ad> isteğinin dosyası (yoksa null) */
    file(name) {
        const base = path.basename(String(name));
        if (base !== 'live.m3u8' && !/^seg_\d+\.ts$/.test(base)) return null;
        const f = path.join(this.liveDir, base);
        return this.active && fs.existsSync(f) ? f : null;
    }
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'SunGate' } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}

module.exports = { AmbientScreen, dateLine, skyText, findFonts, composeArgs, gradientArgs, concatList, liveFilter, liveArgs, clockText };
