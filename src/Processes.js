/**
 * Processes — başlatılan yardımcı programların (FFmpeg vb.) kapatılması ve önceliği.
 */
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const Logger = require('./Logger');

/**
 * Süreci ALT SÜREÇLERİYLE BİRLİKTE kapatır.
 * Windows'ta ffmpeg çoğu zaman Chocolatey/Scoop "shim"i üzerinden çalışır: shim asıl ffmpeg'i
 * alt süreç olarak başlatır. Sadece shim'i öldürmek asıl ffmpeg'i YETİM bırakır ve o sonsuza
 * kadar internetten indirip işlemci harcamaya devam eder. taskkill /T tüm ağacı kapatır.
 * @param {import('child_process').ChildProcess} proc
 * @param {boolean} [sync=false] - Uygulama kapanırken (process 'exit') senkron çalışmalı
 */
function killTree(proc, sync = false) {
    if (!proc || proc.exitCode !== null || !proc.pid) return;
    if (process.platform === 'win32') {
        const args = ['/PID', String(proc.pid), '/T', '/F'];
        try {
            if (sync) spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
            else spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' }).on('error', () => { try { proc.kill('SIGKILL'); } catch (e) { } });
        } catch (e) {
            try { proc.kill('SIGKILL'); } catch (e2) { }
        }
    } else {
        try { proc.kill('SIGKILL'); } catch (e) { }
    }
}

/**
 * Arka plan işini (intro bulma, altyazı hizalama, maç dinleme, kayıt çevirme) düşük öncelikli yapar.
 * TV'ye giden yayını kodlayan FFmpeg normal önceliktedir: işlemci boşken arka plan işi yavaşlamaz, dolunca sıra
 * önce yayına gelir. (Ölçüm: üç arka plan işi yayını 2,1 sn'den 7,0 sn'ye çıkarıyordu, düşük öncelikle 2,4 sn.)
 * Süreç başlar başlamaz çağrılır: Windows'ta Chocolatey başlatıcısının açtığı asıl FFmpeg önceliği ondan alır.
 * @template T @param {T & { pid?: number }} proc @returns {T} aynı süreç
 */
function lowPriority(proc) {
    try { if (proc && proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) { /* süreç kapandı ya da izin yok: normal öncelikte sürer */ }
    return proc;
}

/**
 * FFmpeg'in nasıl çalıştırıldığı ve nasıl bittiği kalıcı günlüğe yazılır (paneli doldurmaz).
 * Tarayıcının çerezlerini taşıyan başlıklar yazılmaz; adreslerdeki hesap bilgilerini Logger gizler.
 */
function traceFfmpeg(label, proc, args) {
    const at = Date.now();
    const shown = args.map((a, i) => (/^-(headers|cookies|user_agent)$/.test(args[i - 1]) ? '***' : /[\s;|]/.test(a) ? `"${a}"` : a)).join(' ');
    Logger.trace('debug', 'FFMPEG', `${label} başladı (PID ${proc.pid || '?'}): ffmpeg ${shown.slice(0, 3000)}`);
    proc.on('close', (code, signal) => {
        const c = code > 0x7fffffff ? code - 0x100000000 : code;
        Logger.trace('debug', 'FFMPEG', `${label} bitti (PID ${proc.pid || '?'}, kod ${c}${signal ? `, ${signal}` : ''}, ${Math.round((Date.now() - at) / 1000)} sn çalıştı)`);
    });
    return proc;
}

module.exports = { killTree, lowPriority, traceFfmpeg };
