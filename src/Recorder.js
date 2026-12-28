/**
 * Recorder — Canlı yayın kaydı (video kaydedici gibi).
 *
 * Sadece CANLI yayınlar (TV kanalları, IPTV) içindir. Görüntü dönüştürülmeden kopyalanır
 * (-c copy), işlemci neredeyse hiç harcanmaz. Kayıtlar kayitlar/ klasörüne .ts olarak yazılır.
 * Aynı anda tek kayıt yapılır.
 */

const fs = require('fs');
const { lowPriority, traceFfmpeg } = require('./Processes');
const path = require('path');
const { spawn } = require('child_process');
const Logger = require('./Logger');
const MediaHeaders = require('./MediaHeaders');
const HlsTools = require('./HlsTools');
const TranscodeEngine = require('./TranscodeEngine');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MIN_FREE_BYTES = 2 * 1024 ** 3; // 2 GB'tan az boş yer varsa başlama
const STOP_FREE_BYTES = 400 * 1024 ** 2; // kayıt sürerken bunun altına inerse dur (disk tamamen dolup Windows zorlanmasın)

class Recorder {
    /**
     * @param {{ dir?: string, maxBytes?: () => number }} opts
     *   maxBytes: kayıtlar klasörünün üst sınırı (0 = sınırsız). Aşılırsa en eski kayıtlar silinir.
     */
    constructor({ dir = require('./Paths').data('kayitlar'), maxBytes = () => 0 } = {}) {
        this.dir = dir;
        this.maxBytes = maxBytes;
        this.current = null;
        this.converting = new Set(); // MP4'e çevrilmekte olan dosyalar
    }

    static isRecordingName(name) { return /\.(ts|mp4)$/i.test(name); }

    /**
     * Sınır aşılınca silinecek kayıtlar (en eskiden başlayarak). Saf fonksiyon (test edilebilir).
     * @param {{fileName:string,size:number,date:number}[]} list
     * @param {number} maxBytes 0 = sınırsız
     * @param {Set<string>} [keep] silinmemesi gerekenler (yazılan/çevrilen)
     */
    static pickForCleanup(list, maxBytes, keep = new Set()) {
        if (!(maxBytes > 0)) return [];
        let total = list.reduce((t, r) => t + r.size, 0);
        const out = [];
        for (const r of [...list].sort((a, b) => a.date - b.date)) {
            if (total <= maxBytes) break;
            if (keep.has(r.fileName)) continue;
            out.push(r);
            total -= r.size;
        }
        return out;
    }

    /** Klasör sınırı aşıldıysa en eski kayıtları siler. Silinenlerin adlarını döner. */
    enforceLimit() {
        let max = 0;
        try { max = Number(this.maxBytes()) || 0; } catch (e) { }
        const keep = new Set(this.converting);
        if (this.current) keep.add(path.basename(this.current.file));
        const victims = Recorder.pickForCleanup(this.list(), max, keep);
        for (const r of victims) {
            try {
                fs.unlinkSync(path.join(this.dir, r.fileName));
                Logger.warn('RECORD', `Kayıt klasörü sınırı aşıldı, en eski kayıt silindi: ${r.fileName}`);
            } catch (e) { Logger.warn('RECORD', `Eski kayıt silinemedi (${r.fileName}): ${e.message}`); }
        }
        return victims.map(r => r.fileName);
    }

    /** Dosya adı için güvenli metin: "2026-11-05_21-45_TRT Spor.ts" */
    static fileNameFor(title, date = new Date()) {
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}`;
        const safe = String(title || 'kayit').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'kayit';
        return `${stamp}_${safe}.ts`;
    }

    freeBytes() {
        try {
            fs.mkdirSync(this.dir, { recursive: true });
            const s = fs.statfsSync(this.dir);
            return s.bavail * s.bsize;
        } catch (e) { return Infinity; } // ölçülemiyorsa engelleme
    }

    status() {
        if (!this.current) return { active: false };
        const c = this.current;
        let bytes = 0;
        try { bytes = fs.statSync(c.file).size; } catch (e) { }
        const elapsed = Math.max(1, (Date.now() - c.startedAt) / 1000);
        const free = this.freeBytes();
        return {
            active: true, title: c.title, fileName: path.basename(c.file), startedAt: c.startedAt,
            maxMinutes: c.maxMinutes, endsAt: c.startedAt + c.maxMinutes * 60000, bytes,
            // Bu hızla diskin kaç dakika daha yeteceği (ilk 20 sn hız ölçümü güvenilmez)
            freeBytes: Number.isFinite(free) ? free : null,
            freeMinutes: Number.isFinite(free) && elapsed > 20 && bytes > 0 ? Math.floor((free - STOP_FREE_BYTES) / (bytes / elapsed) / 60) : null
        };
    }

    /**
     * Kaydı başlatır.
     * @param {{ url: string, title?: string, referer?: string, maxMinutes?: number }} opts
     */
    async start({ url, title = 'Kayıt', referer = '', maxMinutes = 180, maxHeight = 720 }) {
        if (this.current) throw Object.assign(new Error(`Zaten bir kayıt sürüyor: ${this.current.title}`), { code: 'RECORD_BUSY' });
        if (!/^https?:\/\//i.test(String(url || ''))) throw Object.assign(new Error('Sadece internet/ağ yayınları kaydedilebilir.'), { code: 'RECORD_UNSUPPORTED' });
        maxMinutes = Math.max(1, Math.min(600, Math.round(Number(maxMinutes) || 180)));
        this.enforceLimit();
        if (this.freeBytes() < MIN_FREE_BYTES) throw Object.assign(new Error('Diskte yeterli boş yer yok (en az 2 GB gerekli).'), { code: 'DISK_FULL' });

        // HLS ise tek kalite seç (ana liste verilirse ffmpeg tüm kaliteleri indirir).
        // 720p ≈ saatte 2 GB; 1080p saatte ~6 GB'a çıkabildiği için varsayılan 720p.
        let source = url;
        if (/\.m3u8(\?|$)/i.test(url)) {
            try { source = (await HlsTools.resolve(url, { maxHeight, referer })).variantUrl; }
            catch (e) { Logger.warn('RECORD', `HLS listesi incelenemedi, olduğu gibi kaydedilecek: ${e.message}`); }
        }

        fs.mkdirSync(this.dir, { recursive: true });
        // Aynı dakikada aynı adla ikinci kayıt öncekinin üzerine yazmasın → "(2)", "(3)"…
        let file = path.join(this.dir, Recorder.fileNameFor(title));
        for (let n = 2; n < 100 && (fs.existsSync(file) || fs.existsSync(file.replace(/\.ts$/, '.mp4'))); n++) {
            file = path.join(this.dir, Recorder.fileNameFor(title).replace(/\.ts$/, ` (${n}).ts`));
        }
        const h = { 'User-Agent': UA };
        if (/^https?:\/\//i.test(referer || '')) h.Referer = referer.replace(/[\r\n]/g, '');
        // Tarayıcı eklentisinin bildirdiği gerçek başlıklar (oturum çerezi vb.)
        const headers = MediaHeaders.toFfmpeg(MediaHeaders.merge(h, source));

        const args = [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-headers', headers,
            // HLS'te -reconnect_streamed yok: FFmpeg 9.x sonsuz döngüye girebiliyor (bkz. TranscodeEngine)
            '-reconnect', '1', ...(/m3u8/i.test(source) ? [] : ['-reconnect_streamed', '1']), '-reconnect_delay_max', '5', '-rw_timeout', '20000000',
            '-i', source,
            '-map', '0:v:0?', '-map', '0:a?',
            '-c', 'copy',
            '-t', String(maxMinutes * 60),
            '-f', 'mpegts', file
        ];
        const proc = spawn('ffmpeg', args, { windowsHide: true });
        traceFfmpeg('Kayıt', proc, args);
        const c = { proc, file, title, url, startedAt: Date.now(), maxMinutes, stderr: '' };
        this.current = c;
        // Sunucu kapanırken kayıt FFmpeg'i de kapatılsın (yoksa arka planda yetim kalıp yazmaya devam eder)
        TranscodeEngine._activeProcesses.add(proc);
        // Uzun kayıtta disk dolabilir (ör. gece boyu maç + film): yarım dakikada bir bak, kritikse
        // kaydı düzgünce bitir. Klasör sınırı da kayıt sürerken uygulanır (sadece eski kayıtlar silinir).
        c.diskTimer = setInterval(() => {
            this.enforceLimit();
            const free = this.freeBytes();
            if (free < STOP_FREE_BYTES) {
                Logger.warn('RECORD', `💾 Diskte ${(free / 1048576).toFixed(0)} MB kaldı; kayıt güvenle durduruluyor: ${c.title}`);
                c.stoppedForDisk = true;
                this.stop();
            }
        }, 30000);
        if (c.diskTimer.unref) c.diskTimer.unref();

        proc.stderr.on('data', (d) => { c.stderr = (c.stderr + d).slice(-2000); });
        proc.on('error', (e) => Logger.error('RECORD', `Kayıt başlatılamadı: ${e.code === 'ENOENT' ? 'FFmpeg bulunamadı' : e.message}`));
        proc.on('close', (code) => {
            clearInterval(c.diskTimer);
            TranscodeEngine._activeProcesses.delete(proc);
            if (this.current === c) this.current = null;
            let size = 0;
            try { size = fs.statSync(file).size; } catch (e) { }
            const minutes = Math.round((Date.now() - c.startedAt) / 60000);
            if (size < 200 * 1024) {
                try { fs.unlinkSync(file); } catch (e) { }
                Logger.error('RECORD', `Kayıt başarısız oldu, boş dosya silindi (${c.title}). ${c.stderr.split('\n').filter(Boolean).pop() || ''}`);
            } else {
                Logger.success('RECORD', `⏺ Kayıt bitti: ${path.basename(file)} (${minutes} dk, ${(size / 1048576).toFixed(0)} MB)`);
                this.enforceLimit();
            }
        });

        Logger.info('RECORD', `⏺ Kayıt başladı: ${title} (en fazla ${maxMinutes} dk) → ${path.basename(file)}`);
        return this.status();
    }

    /** Kaydı durdurur (ffmpeg'e "q" gönderir; kapanmazsa zorla kapatır) */
    stop() {
        const c = this.current;
        if (!c) return false;
        try { c.proc.stdin.write('q'); } catch (e) { }
        setTimeout(() => { if (c.proc.exitCode === null) TranscodeEngine.killTree(c.proc); }, 5000);
        Logger.info('RECORD', `Kayıt durduruluyor: ${c.title}`);
        return true;
    }

    list() {
        try {
            if (!fs.existsSync(this.dir)) return [];
            const activeName = this.current ? path.basename(this.current.file) : null;
            return fs.readdirSync(this.dir)
                .filter(n => Recorder.isRecordingName(n) && n !== activeName)
                .map(n => {
                    // Listelerken silinen/taşınan tek bir dosya tüm listeyi boş göstermesin
                    try { const st = fs.statSync(path.join(this.dir, n)); return { fileName: n, path: path.join(this.dir, n), size: st.size, date: st.mtimeMs, converting: this.converting.has(n) }; }
                    catch (e) { return null; }
                })
                .filter(Boolean)
                .sort((a, b) => b.date - a.date);
        } catch (e) {
            Logger.warn('RECORD', `Kayıtlar listelenemedi: ${e.message}`);
            return [];
        }
    }

    /** kayitlar/ içindeki bir kaydın tam yolu (klasör dışına çıkılamaz); yoksa null */
    resolveFile(fileName) {
        const name = path.basename(String(fileName || ''));
        if (!Recorder.isRecordingName(name)) return null;
        const p = path.join(this.dir, name);
        return fs.existsSync(p) ? p : null;
    }

    /**
     * .ts kaydını telefonda/bilgisayarda her yerde açılan .mp4'e çevirir (görüntü yeniden
     * kodlanmaz, birkaç saniye sürer). Başarılı olursa .ts silinir.
     */
    remux(fileName) {
        const name = path.basename(String(fileName || ''));
        const reject = (msg, code) => Promise.reject(Object.assign(new Error(msg), { code }));
        if (!/\.ts$/i.test(name)) return reject('Sadece .ts kayıtlar çevrilebilir.', 'BAD_REQUEST');
        if (this.current && path.basename(this.current.file) === name) return reject('Bu kayıt hâlâ yazılıyor; önce kaydı durdurun.', 'RECORD_BUSY');
        if (this.converting.has(name)) return reject('Bu kayıt zaten çevriliyor.', 'RECORD_BUSY');
        const src = path.join(this.dir, name);
        if (!fs.existsSync(src)) return reject('Kayıt bulunamadı.', 'NOT_FOUND');
        const outName = name.replace(/\.ts$/i, '.mp4');
        const out = path.join(this.dir, outName);
        if (fs.existsSync(out)) return reject(`Aynı adlı MP4 zaten var: ${outName}`, 'RECORD_BUSY');
        const tmp = out + '.part';
        this.converting.add(name);
        Logger.info('RECORD', `MP4'e çevriliyor: ${name}`);
        return new Promise((resolve, rejectP) => {
            const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src,
                '-map', '0:v:0?', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp], { windowsHide: true });
            lowPriority(proc);
            TranscodeEngine._activeProcesses.add(proc);
            proc.on('close', () => TranscodeEngine._activeProcesses.delete(proc));
            let err = '';
            let done = false;
            proc.stderr.on('data', d => { err = (err + d).slice(-1500); });
            const fail = (msg) => {
                if (done) return; done = true;
                this.converting.delete(name);
                try { fs.unlinkSync(tmp); } catch (e) { }
                Logger.error('RECORD', `MP4'e çevrilemedi (${name}): ${msg}`);
                rejectP(Object.assign(new Error(`MP4'e çevrilemedi: ${msg}`), { code: 'REMUX_FAILED' }));
            };
            proc.on('error', e => fail(e.code === 'ENOENT' ? 'FFmpeg bulunamadı' : e.message));
            proc.on('close', code => {
                if (done) return;
                if (code !== 0) return fail(err.split('\n').filter(Boolean).pop() || `çıkış kodu ${code}`);
                let inSize = 0, outSize = 0;
                try { inSize = fs.statSync(src).size; outSize = fs.statSync(tmp).size; } catch (e) { }
                // Çıktı belirgin şekilde küçükse bir şeyler eksik kalmıştır: orijinali koru
                if (outSize < inSize * 0.5) return fail(`çıktı beklenenden küçük (${outSize} / ${inSize} bayt)`);
                try { fs.renameSync(tmp, out); } catch (e) { return fail(e.message); }
                try { fs.unlinkSync(src); } catch (e) { Logger.warn('RECORD', `MP4 hazır ama .ts silinemedi: ${e.message}`); }
                done = true;
                this.converting.delete(name);
                Logger.success('RECORD', `MP4 hazır: ${outName}`);
                resolve(outName);
            });
        });
    }

    /**
     * Kesit için FFmpeg argümanları (saf fonksiyon: test edilebilir).
     *  - format 'copy'     : yeniden kodlamadan, birkaç saniyede (en yakın anahtar kareden başlar)
     *  - format 'vertical' : dikey 9:16 (720×1280), ortadan kırpılır — telefon/Shorts/Reels için
     *  - format 'blur'     : dikey 9:16, görüntünün tamamı ortada, arkası bulanık aynı görüntü
     * Uydu kayıtları çoğunlukla geçmeli (1080i/576i) olduğundan kodlanan kesitlerde
     * geçmeli kareler düzeltilir (bwdif; geçmeli olmayan karelere dokunmaz).
     */
    static clipArgs(src, out, { start, end, format = 'copy' }) {
        const dur = String(Math.max(1, end - start));
        const head = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-i', src, '-t', dur, '-map', '0:v:0?', '-map', '0:a:0?'];
        if (format === 'copy') return [...head, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', '-f', 'mp4', out];
        const deint = 'bwdif=deint=interlaced';
        const v = format === 'blur'
            ? ['-filter_complex', `[0:v:0]${deint},split[a][b];[a]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,boxblur=24:2,eq=brightness=-0.08[bg];[b]scale=720:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`, '-map', '[v]', '-map', '0:a:0?']
            : ['-vf', `${deint},crop=trunc(ih*9/16/2)*2:ih,scale=720:1280,setsar=1`, '-map', '0:v:0', '-map', '0:a:0?'];
        // Kodlanan kesitte haritalar filtre çıkışına göre yeniden verilir
        const base = head.slice(0, head.indexOf('-map'));
        return [...base, ...v, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', out];
    }

    /**
     * Kayıttan kesit alır; çıktı kayıtlar listesine "…_kesit_…mp4" olarak eklenir.
     * @param {string} fileName
     * @param {{ start: number, end: number, format?: 'copy'|'vertical'|'blur' }} o - saniye
     * @returns {Promise<string>} oluşan dosyanın adı
     */
    clip(fileName, { start, end, format = 'copy' } = {}) {
        const name = path.basename(String(fileName || ''));
        const reject = (msg, code) => Promise.reject(Object.assign(new Error(msg), { code }));
        if (!['copy', 'vertical', 'blur'].includes(format)) return reject('Geçersiz kesit biçimi.', 'BAD_REQUEST');
        start = Math.floor(Number(start)); end = Math.floor(Number(end));
        if (!(start >= 0) || !(end > start)) return reject('Bitiş, başlangıçtan sonra olmalı.', 'BAD_REQUEST');
        const maxLen = format === 'copy' ? 3 * 3600 : 15 * 60;
        if (end - start > maxLen) return reject(format === 'copy' ? 'Kesit en fazla 3 saat olabilir.' : 'Dikey kesit en fazla 15 dakika olabilir (yeniden kodlandığı için).', 'BAD_REQUEST');
        const src = this.resolveFile(name);
        if (!src) return reject('Kayıt bulunamadı.', 'NOT_FOUND');
        if (this.current && this.current.file === src) return reject('Bu kayıt hâlâ yazılıyor; önce kaydı durdurun.', 'RECORD_BUSY');
        const t = (x) => { const h = Math.floor(x / 3600), m = Math.floor(x / 60) % 60, s2 = x % 60; return `${h ? h + '.' : ''}${String(m).padStart(2, '0')}.${String(s2).padStart(2, '0')}`; };
        const base = name.replace(/\.(ts|mp4)$/i, '').replace(/_kesit_.*$/, '');
        const outName = `${base}_kesit_${t(start)}-${t(end)}${{ copy: '', vertical: '_dikey', blur: '_dikey-tam' }[format]}.mp4`;
        const out = path.join(this.dir, outName);
        const tmp = out + '.part';
        const key = 'clip:' + outName;
        if (this.converting.has(key)) return reject('Bu kesit zaten hazırlanıyor.', 'RECORD_BUSY');
        this.converting.add(key);
        Logger.info('RECORD', `✂️ Kesit hazırlanıyor (${format}): ${outName}`);
        return new Promise((resolve, rejectP) => {
            const proc = spawn('ffmpeg', Recorder.clipArgs(src, tmp, { start, end, format }), { windowsHide: true });
            lowPriority(proc);
            TranscodeEngine._activeProcesses.add(proc);
            let err = '';
            proc.stderr.on('data', d => { err = (err + d).slice(-1500); });
            const finish = (e) => {
                TranscodeEngine._activeProcesses.delete(proc);
                this.converting.delete(key);
                if (e) {
                    try { fs.unlinkSync(tmp); } catch (x) { }
                    Logger.error('RECORD', `Kesit alınamadı (${outName}): ${e}`);
                    return rejectP(Object.assign(new Error(`Kesit alınamadı: ${e}`), { code: 'CLIP_FAILED' }));
                }
                Logger.success('RECORD', `✂️ Kesit hazır: ${outName}`);
                resolve(outName);
            };
            proc.on('error', e => finish(e.code === 'ENOENT' ? 'FFmpeg bulunamadı' : e.message));
            proc.on('close', code => {
                if (code !== 0) return finish(err.split('\n').filter(Boolean).pop() || `çıkış kodu ${code}`);
                let size = 0;
                try { size = fs.statSync(tmp).size; } catch (e) { }
                if (size < 10 * 1024) return finish('kesit boş çıktı (başlangıç kaydın süresinden sonra olabilir)');
                try { fs.renameSync(tmp, out); } catch (e) { return finish(e.message); }
                finish(null);
            });
        });
    }

    /** Bir kaydı siler (sadece kayitlar/ içindeki .ts/.mp4 dosyaları) */
    remove(fileName) {
        const name = path.basename(String(fileName || ''));
        if (!Recorder.isRecordingName(name)) return false;
        if (this.converting.has(name)) return false;
        if (this.current && path.basename(this.current.file) === name) return false;
        const p = path.join(this.dir, name);
        if (!fs.existsSync(p)) return false;
        fs.unlinkSync(p);
        Logger.info('RECORD', `Kayıt silindi: ${name}`);
        return true;
    }
}

module.exports = Recorder;
