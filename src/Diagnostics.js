/**
 * Diagnostics — Bir sorunun nedenini sonradan bulmaya yarayan kayıtlar ve sorun raporu.
 *
 *  - Açılış: sürümler, ayar özeti, önceki çalışma düzgün kapanmış mı (logs/calisiyor.json dosyası kalmışsa hayır).
 *  - 5 dakikada bir: bellek, işlemci, boş disk, açık FFmpeg sayısı, sunucunun takılma süresi (dosyaya).
 *  - Değişince: TV ağda göründü / kayboldu, bilgisayar uykudan uyandı, disk azaldı, sunucu takıldı.
 *  - İstekler: değişiklik yapan, başarısız olan, yavaş ya da uzun süren her istek (gövdesi ve sorgusu yazılmaz).
 *  - report(): tek dosyalık sorun raporu; adresler, kullanıcı adı ve hesap bilgileri gizlenir.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAMPLE_MS = 5 * 60000;
const TICK_MS = 5000;
const GONE_MS = 60000;
const SLOW_MS = 5000;
const LOW_DISK = 5 * 1024 ** 3;

/** Panel kendiliğinden sorar; sorun değildir */
const ROUTINE_RE = /^\/api\/(logs|epg\/now)(\/|$)/i;
const ROUTINE_CODES = /^(TMDB_NO_KEY|AUTH_REQUIRED):/;

const mb = (n) => `${Math.round(n / 1048576)} MB`;
const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
const cleanIp = (ip) => String(ip || '').replace(/^::ffff:/, '').replace(/^::1$/, '127.0.0.1');
/** Adresteki rastgele anahtarlar (yayın / dosya jetonu) yazılmaz */
const cleanPath = (p) => String(p).slice(0, 200).replace(/[A-Za-z0-9_-]{16,}/g, (s) => s.slice(0, 4) + '…');

/** Rapor başkasına gönderilebilir: tam adresler, kullanıcı klasörü, e-posta ve dış IP'ler gizlenir */
function anonymize(text, home = os.homedir()) {
    const name = String(home).split(/[\\/]/).filter(Boolean).pop() || ''; // iki sistemin yol biçimi de tanınır
    let s = String(text)
        .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s"'@]*@)?([^/\s"'?#)]+)([^\s"')]*)/gi, (m, proto, host, rest) => {
            const ext = /\.(m3u8|mpd|mp4|mkv|ts|webm|srt|vtt|mp3|m4a)(?=$|[?#])/i.exec(rest);
            return `${proto}${host}${rest.length > 1 ? `/…${ext ? ext[0] : ''}` : rest}`;
        })
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<e-posta>')
        .replace(/\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, (m, a, b) => {
            a = Number(a); b = Number(b);
            return a === 10 || a === 127 || a === 0 || a === 255 || a === 239 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) ? m : '<dış IP>';
        });
    if (name.length > 2) s = s.replace(new RegExp(`([\\\\/](?:Users|home)[\\\\/])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\\\/\\s"']|$)`, 'gi'), '$1<kullanıcı>');
    return s;
}

/** Ayarların gizli olmayanları */
function safeConfig(cfg) {
    const out = {};
    for (const [k, v] of Object.entries(cfg || {})) {
        if (/key|pass|user|token|pin|secret|account|cookie|folder|path|dir|url|ip$/i.test(k) || (v !== null && typeof v === 'object')) continue;
        out[k] = v;
    }
    return out;
}

class Diagnostics {
    /**
     * @param {{ logger: object, file: import('./LogFile'), config: () => object, state: () => object,
     *   devices: () => { ip: string, lastSeen: number, name?: string }[], ffmpegCount: () => number, version?: string, now?: () => number }} deps
     */
    constructor(deps) {
        this.now = Date.now;
        this.version = '';
        Object.assign(this, deps);
        this.marker = path.join(this.file.dir, 'calisiyor.json');
        this.tv = new Map(); // ip → görünüyor mu
        this.maxLag = 0;
        this.lowDisk = false;
        this.lagWarnedAt = 0;
        this.marked = false;
    }

    start() {
        let prev = null;
        try { prev = JSON.parse(fs.readFileSync(this.marker, 'utf8')); } catch (e) { /* düzgün kapanmış */ }
        this.logger.trace('info', 'TANI', `──────── SunGate ${this.version} açıldı (PID ${process.pid}, Node ${process.versions.node}, ${os.type()} ${os.release()}, ${(os.cpus()[0] || {}).model || '?'} ×${os.cpus().length}, ${gb(os.totalmem())} bellek)`);
        this.logger.trace('info', 'TANI', `Ayarlar: ${JSON.stringify(safeConfig(this.config()))}`);
        if (prev) this.logger.warn('TANI', `Önceki çalışma düzgün kapanmamış (son iz: ${new Date(prev.at || 0).toLocaleString('tr-TR')}). Elektrik kesintisi, zorla kapatma ya da çökme olabilir.`);
        this.marked = true;
        this._mark();
        process.on('exit', this._onExit = (code) => {
            this.logger.trace('info', 'TANI', `──────── SunGate kapandı (kod ${code}, ${Math.round(process.uptime() / 60)} dk çalıştı)`);
            this.file.flush();
            this.unmark();
        });
        this._last = this.now();
        this._sampleAt = 0;
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.timer.unref?.();
    }

    stop() {
        clearInterval(this.timer);
        if (this._onExit) process.off('exit', this._onExit);
        this.unmark();
    }

    _mark() { try { fs.writeFileSync(this.marker, JSON.stringify({ pid: process.pid, at: this.now() })); } catch (e) { /* disk dolu */ } }

    unmark() {
        if (!this.marked) return;
        this.marked = false;
        try { fs.unlinkSync(this.marker); } catch (e) { /* yok */ }
    }

    tick() {
        const now = this.now();
        const lag = now - this._last - TICK_MS;
        this._last = now;
        if (lag > 30000) this.logger.info('TANI', `💤 Bilgisayar yaklaşık ${Math.round(lag / 60000) || 1} dakika uykudaydı; uyandı.`);
        else {
            this.maxLag = Math.max(this.maxLag, lag);
            if (lag > 2000 && now - this.lagWarnedAt > 60000) {
                this.lagWarnedAt = now;
                this.logger.warn('TANI', `Sunucu ${(lag / 1000).toFixed(1)} sn takıldı (bilgisayar çok meşgul olabilir); görüntü bu sırada donmuş olabilir.`);
            }
        }
        const seen = this.devices();
        // Listeden düşmüş olan da kaybolmuştur
        const gone = [...this.tv.keys()].filter(ip => !seen.some(d => d.ip === ip)).map(ip => ({ ip, lastSeen: 0 }));
        for (const d of [...seen, ...gone]) {
            const online = now - d.lastSeen < GONE_MS;
            if (this.tv.get(d.ip) === online) continue;
            // Uykudan yeni uyanıldıysa TV'nin sinyali beklenir
            if (!online && lag > 30000) continue;
            if (online || this.tv.has(d.ip)) this.logger.info('TANI', online ? `📺 TV ağda göründü: ${d.name || 'UCast'} (${d.ip})` : `📺 TV ağdan kayboldu: ${d.name || 'UCast'} (${d.ip}). Kapatılmış ya da Wi-Fi'ı kopmuş olabilir.`);
            this.tv.set(d.ip, online);
        }
        if (now - this._sampleAt >= SAMPLE_MS) { this._sampleAt = now; this.sample().catch(() => { }); }
    }

    async sample() {
        const cpu = process.cpuUsage(this._cpu);
        const span = (this.now() - (this._cpuAt || this.now())) || 1;
        this._cpu = process.cpuUsage();
        this._cpuAt = this.now();
        let free = null;
        try { const st = await fs.promises.statfs(this.file.dir); free = st.bavail * st.bsize; } catch (e) { /* desteklenmiyor */ }
        const s = {
            memory: process.memoryUsage().rss, freeMemory: os.freemem(), freeDisk: free, ffmpeg: this.ffmpegCount(),
            cpu: span > 1000 ? Math.round((cpu.user + cpu.system) / 10 / span) : null, lag: this.maxLag
        };
        this.maxLag = 0;
        if (this.marked) this._mark();
        this.logger.trace('debug', 'TANI', `Durum: sunucu belleği ${mb(s.memory)}${s.cpu === null ? '' : `, sunucu işlemcisi %${s.cpu}`}, boş bellek ${mb(s.freeMemory)}, boş disk ${free === null ? '?' : gb(free)}, FFmpeg ${s.ffmpeg}, en uzun takılma ${s.lag} ms`);
        const low = free !== null && free < LOW_DISK;
        if (low && !this.lowDisk) this.logger.warn('TANI', `💾 Diskte yalnız ${gb(free)} boş yer kaldı; film hazırlama ve kayıt durabilir.`);
        this.lowDisk = low;
        return s;
    }

    /** Express ara katmanı: her şeyden önce kurulur */
    requests() {
        return (req, res, next) => {
            const at = this.now(), sent0 = req.socket.bytesWritten || 0;
            res.on('close', () => {
                const ms = this.now() - at, st = res.statusCode, api = /^\/api\//i.test(req.path);
                const change = api && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
                const cut = !res.writableFinished;
                if (!(change || st >= 400 || ms >= SLOW_MS) || (st < 400 && ROUTINE_RE.test(req.path))) return;
                const err = res.locals && res.locals.sgError;
                const level = st >= 400 && !ROUTINE_CODES.test(err || '') ? 'warn' : 'debug';
                this.logger.trace(level, 'ISTEK', `${req.method} ${cleanPath(req.path)} → ${st}${cut ? ' (karşı taraf bağlantıyı kapattı)' : ''}, ${ms < 10000 ? `${ms} ms` : `${Math.round(ms / 1000)} sn`}`
                    + `${ms >= SLOW_MS && !api ? `, ${mb(Math.max(0, (req.socket.bytesWritten || 0) - sent0))}` : ''}, ${cleanIp(req.socket.remoteAddress)}${err ? ` — ${err}` : ''}`);
            });
            next();
        };
    }

    /** Panelden "sorunu işaretle": o anki durum günlüğe yazılır, sonradan kolay bulunur */
    mark(note) {
        const text = String(note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        this.logger.warn('SORUN', `🚩 Kullanıcı sorun bildirdi${text ? `: ${text}` : ''}`);
        this.logger.trace('warn', 'SORUN', `O anki durum: ${JSON.stringify(this.state())}`);
        this.sample().catch(() => { });
    }

    async report() {
        const days = this.file.days().slice(0, 3).map(d => d.day);
        const fmt = (e) => `${new Date(e.time).toLocaleString('tr-TR')} ${e.level.toUpperCase()} [${e.module}] ${e.message.replace(/\n/g, '\n    ')}`;
        const out = [
            `SunGate sorun raporu — ${new Date(this.now()).toLocaleString('tr-TR')}`,
            'Tam adresler, hesaplar ve kullanıcı adı gizlendi. İzlenen videoların adları görünebilir: göndermeden önce göz atın.', '',
            '== Sistem ==', `SunGate ${this.version}, Node ${process.versions.node}, ${os.type()} ${os.release()}, ${(os.cpus()[0] || {}).model || '?'}, ${gb(os.totalmem())} bellek, ${Math.round(process.uptime() / 60)} dk'dır açık`, '',
            '== Ayarlar ==', JSON.stringify(safeConfig(this.config()), null, 1), '',
            '== Şu an ==', JSON.stringify(this.state(), null, 1), ''
        ];
        out.push('== Son 3 günün sorunları ==');
        for (const day of [...days].reverse()) out.push(...(await this.file.read({ day, problems: true, limit: 300 })).map(fmt));
        out.push('', '== Son kayıtlar ==');
        let recent = [];
        for (const day of days) { recent = [...(await this.file.read({ day, limit: 1200 - recent.length })), ...recent]; if (recent.length >= 1200) break; }
        out.push(...recent.map(fmt));
        // Node'un kendisi çökerse nedeni yalnız arka plan çıktısında kalır
        try {
            const f = path.join(this.file.dir, 'sunucu.log'), size = fs.statSync(f).size, fd = fs.openSync(f, 'r');
            const buf = Buffer.alloc(Math.min(size, 30000));
            try { fs.readSync(fd, buf, 0, buf.length, size - buf.length); } finally { fs.closeSync(fd); }
            out.push('', '== Arka plan çıktısının sonu ==', this.logger.redact(buf.toString('utf8')).replace(/\x1b\[[0-9;]*m/g, ''));
        } catch (e) { /* arka planda çalışmamış */ }
        return anonymize(out.join('\n'));
    }
}

module.exports = { Diagnostics, anonymize, safeConfig, cleanPath };
