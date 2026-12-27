/**
 * PhoneAudio — "Kulaklıkla dinle": TV'de oynayan filmin sesi telefona akar.
 *
 * Telefon istediği saniyeden (TV'nin o anki konumu) sesi ister; FFmpeg kaynağın sesini o noktadan
 * MP3 olarak okur ve yanıta yazar. Eşleme (TV ile aynı yerde kalma) telefonda yapılır: telefon kendi
 * çalma konumunu TV'nin tahmini konumuyla karşılaştırıp hızı hafifçe değiştirir, büyük farkta
 * (sarma, duraklatma sonrası) sesi yeni konumdan yeniden ister.
 *
 * Sadece kayıtlı (sarılabilen) videolarda çalışır: canlı yayında TV'nin ne kadar geride olduğu bilinmez.
 * Aynı anda en fazla birkaç dinleyici olur; fazlası gelince en eskisi kapatılır. Bu sınıfın başlattığı
 * FFmpeg dışındaki süreçlere dokunulmaz.
 */
const { spawn: nodeSpawn } = require('child_process');
const { killTree } = require('./Processes');
const { sourceInputArgs } = require('./SubSync');

/** FFmpeg argümanları: kaynağın sesi `start` saniyesinden, stereo MP3 */
function buildArgs(src, start) {
    const { input, pre, map } = sourceInputArgs(src);
    // Ses ayrı listedeyse ve TV'ye giden yayında görüntüye göre kaydırıldıysa (audioOffset) aynı kayma uygulanır:
    // TV'deki t anı sesin kendi zamanında t − kayma'dır.
    const aOff = src.audio ? Number(src.audioOffset) || 0 : 0;
    const ss = Math.max(0, Number(start) - aOff);
    return ['-hide_banner', '-v', 'error', '-nostdin', ...pre,
        '-ss', ss.toFixed(3), '-i', input, '-vn', '-sn', '-dn', ...map,
        '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '160k',
        // Küçük yazımlar: telefon ilk sesi beklemeden alsın
        '-flush_packets', '1', '-f', 'mp3', 'pipe:1'];
}

class PhoneAudio {
    /**
     * @param {{ spawn?: typeof nodeSpawn, kill?: typeof killTree, logger?: object, max?: number }} [o]
     */
    constructor({ spawn = nodeSpawn, kill = killTree, logger = console, max = 3 } = {}) {
        this.spawn = spawn;
        this.kill = kill;
        this.logger = logger;
        this.max = max;
        this.active = new Set();   // dinleyiciler (yanıtı açık olanlar)
        this.running = 0;          // henüz kapanmamış FFmpeg süreçleri
    }

    /**
     * Sesi yanıta akıtır; istek kapanınca FFmpeg kapanır.
     * @param {object} src  { input, audio?, audioOffset?, referer?, isHls?, audioIndex? }
     * @param {number} start saniye
     * @param {import('http').IncomingMessage} req
     * @param {import('http').ServerResponse} res
     */
    stream(src, start, req, res) {
        while (this.active.size >= this.max) {
            const oldest = this.active.values().next().value;
            this.active.delete(oldest);
            oldest.kill();
        }
        const proc = this.spawn('ffmpeg', buildArgs(src, start), { windowsHide: true });
        this.running++;
        let err = '', sent = 0, done = false, exited = false;
        const gone = () => { if (!exited) { exited = true; this.running--; } };
        const entry = { kill: () => { if (!done) { done = true; this.kill(proc); } } };
        this.active.add(entry);
        const finish = () => { this.active.delete(entry); entry.kill(); };
        res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store',
            // Telefon tarayıcısı bu akışı parça parça istemesin (sarma telefonda değil, yeniden istekle olur)
            'Accept-Ranges': 'none'
        });
        proc.stdout.on('data', (c) => { sent += c.length; });
        proc.stdout.pipe(res);
        proc.stderr.on('data', (c) => { err = (err + c).slice(-800); });
        proc.on('error', (e) => { gone(); this.logger.warn('PHONEAUDIO', `FFmpeg başlatılamadı: ${e.message}`); finish(); res.end(); });
        proc.on('close', (code) => {
            gone();
            this.active.delete(entry);
            done = true;
            if (code && !sent && err) this.logger.warn('PHONEAUDIO', `Ses okunamadı: ${err.trim().split('\n').pop()}`);
            res.end();
        });
        req.on('close', finish);
        res.on('close', finish);
    }

    /** Tüm dinleyicileri kapatır (yayın bitti) */
    stopAll() {
        for (const e of this.active) e.kill();
        this.active.clear();
    }
}

module.exports = { PhoneAudio, buildArgs };
