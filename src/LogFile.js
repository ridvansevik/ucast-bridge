/**
 * LogFile — Günlüğün diskteki kalıcı kopyası: veri/logs/gunluk-2026-12-28.log
 *
 * Paneldeki Günlük bellekte durur ve sunucu kapanınca silinir. Bu dosyalar kalır: bir sorun olduğunda
 * günler sonra bile o ana dönülebilir. Panelde görünmeyen ayrıntılar da (hata yığını, FFmpeg satırları, istekler) buradadır.
 *
 *  - Günde bir dosya; PART_BYTES'ı aşan gün parçalara bölünür (gunluk-….2.log).
 *  - KEEP_DAYS günden eskiler ve toplam sınırı aşan en eskiler silinir: disk dolmaz.
 *  - Satırlar saniyede bir toplu yazılır; hata olunca ve program kapanırken hemen yazılır.
 *  - Art arda gelen aynı satır bir kez yazılır, kaç kez tekrarlandığı eklenir.
 *  - Çok satırlı ileti "    | " ile sürer: bir ileti sahte bir günlük satırı gibi görünemez.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const KEEP_DAYS = 14;
const PART_BYTES = 10 * 1048576;
const TOTAL_BYTES = 150 * 1048576;
const MAX_MESSAGE = 8000;
const NAME_RE = /^gunluk-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;
const LINE_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3}) (\w+) +\[([^\]]*)\] ?(.*)$/;
const CONT = '    | ';

const p2 = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const clockOf = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;

class LogFile {
    constructor({ dir, keepDays = KEEP_DAYS, partBytes = PART_BYTES, totalBytes = TOTAL_BYTES, flushMs = 1000, now = () => new Date() }) {
        Object.assign(this, { dir, keepDays, partBytes, totalBytes, now });
        this.lines = [];
        this.last = null;      // { key, count, at }
        this.day = '';
        this.part = 1;
        this.size = 0;
        this.timer = setInterval(() => this.flush(), flushMs);
        this.timer.unref?.();
    }

    write(level, module, message) {
        const at = this.now();
        const text = String(message).replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '').trimEnd().slice(0, MAX_MESSAGE);
        const key = `${level}|${module}|${text}`;
        if (this.last && this.last.key === key) { this.last.count++; this.last.at = at; return; }
        this._endRepeat();
        this.last = { key, count: 0, at, level, module };
        this._push(at, level, module, text);
        if (level === 'error' || this.lines.length > 500) this.flush();
    }

    _push(at, level, module, text) {
        const [first, ...rest] = text.split('\n');
        this.lines.push({ day: dayOf(at), text: `${dayOf(at)} ${clockOf(at)} ${level.toUpperCase().padEnd(7)} [${String(module).replace(/[\]\n]/g, '')}] ${first}\n${rest.map(l => CONT + l + '\n').join('')}` });
    }

    _endRepeat() {
        const l = this.last;
        this.last = null;
        if (l && l.count) this._push(l.at, l.level, l.module, `(önceki satır ${l.count} kez daha tekrarlandı)`);
    }

    file(day = this.day, part = this.part) { return path.join(this.dir, `gunluk-${day}${part > 1 ? '.' + part : ''}.log`); }

    flush() {
        // Süren bir tekrar da en geç bir dakikada bir yazılsın
        if (this.last && this.last.count && this.now() - this._repeatAt > 60000) this._endRepeat();
        if (!this.last || !this.last.count) this._repeatAt = this.now();
        while (this.lines.length) {
            const day = this.lines[0].day;
            let n = this.lines.findIndex(l => l.day !== day);
            if (n < 0) n = this.lines.length;
            const buf = Buffer.from(this.lines.slice(0, n).map(l => l.text).join(''));
            try {
                if (day !== this.day) this._open(day);
                if (this.size >= this.partBytes) { this.part++; this.size = 0; this.prune(); }
                fs.appendFileSync(this.file(), buf);
                this.size += buf.length;
            } catch (e) {
                // Disk dolu / dosya kilitli: günlük yüzünden yayın durmaz; bir sonraki seferde yeniden denenir
                this.day = '';
                if (this.lines.length > 5000) this.lines.splice(0, this.lines.length - 5000);
                return;
            }
            this.lines.splice(0, n);
        }
    }

    _open(day) {
        fs.mkdirSync(this.dir, { recursive: true });
        const parts = this.files().filter(f => f.day === day);
        const cur = parts[parts.length - 1];
        this.part = cur ? cur.part : 1;
        this.size = cur ? cur.size : 0;
        this.day = day;
        this.prune();
    }

    /** Eskiden yeniye bütün parçalar */
    files() {
        let names = [];
        try { names = fs.readdirSync(this.dir); } catch (e) { return []; }
        const out = [];
        for (const name of names) {
            const m = NAME_RE.exec(name);
            if (!m) continue;
            try { out.push({ name, file: path.join(this.dir, name), day: m[1], part: Number(m[2]) || 1, size: fs.statSync(path.join(this.dir, name)).size }); } catch (e) { /* silinmiş */ }
        }
        return out.sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part);
    }

    prune() {
        const files = this.files();
        const limit = new Date(this.now());
        limit.setDate(limit.getDate() - this.keepDays);
        const oldest = dayOf(limit);
        let total = files.reduce((n, f) => n + f.size, 0);
        const current = this.file();
        for (const f of files) {
            if (f.file === current) break;
            if (f.day > oldest && total <= this.totalBytes) break;
            try { fs.unlinkSync(f.file); total -= f.size; } catch (e) { /* kullanımda */ }
        }
    }

    /** Yeniden eskiye: [{ day, size }] */
    days() {
        this.flush();
        const map = new Map();
        for (const f of this.files()) map.set(f.day, (map.get(f.day) || 0) + f.size);
        return [...map].map(([day, size]) => ({ day, size })).reverse();
    }

    /**
     * Bir günün kayıtları (en yeni `limit` tanesi, eskiden yeniye). Dosya satır satır okunur, belleğe alınmaz.
     * @param {{ day: string, problems?: boolean, q?: string, limit?: number }} o
     */
    async read({ day, problems = false, q = '', limit = 500 }) {
        this.flush();
        const want = String(q || '').toLocaleLowerCase('tr');
        const out = [];
        let cur = null;
        const done = () => {
            if (!cur) return;
            const e = cur;
            cur = null;
            if (problems && e.level !== 'error' && e.level !== 'warn') return;
            if (want && !`[${e.module}] ${e.message}`.toLocaleLowerCase('tr').includes(want)) return;
            out.push(e);
            if (out.length > limit * 2) out.splice(0, out.length - limit);
        };
        for (const f of this.files().filter(x => x.day === day)) {
            const rl = readline.createInterface({ input: fs.createReadStream(f.file, 'utf8'), crlfDelay: Infinity });
            for await (const line of rl) {
                const m = LINE_RE.exec(line);
                if (m) { done(); cur = { time: new Date(`${m[1]}T${m[2]}`).toISOString(), level: m[3].toLowerCase(), module: m[4], message: m[5] }; }
                else if (cur && line.startsWith(CONT)) cur.message += '\n' + line.slice(CONT.length);
            }
            done();
        }
        return out.slice(-limit);
    }

    close() {
        clearInterval(this.timer);
        this._endRepeat();
        this.flush();
    }
}

module.exports = LogFile;
module.exports.dayOf = dayOf;
