/**
 * Bekçi (supervisor): SunGate sunucusunu çalıştırır, beklenmedik şekilde kapanırsa yeniden başlatır.
 * Arka plan modunda (scripts/arkaplan.vbs) kullanılır.
 *
 *  - Sunucu çökerse 2, 4, 8 … en fazla 30 sn bekleyip yeniden başlatır.
 *  - 2 dk sorunsuz çalışırsa bekleme süresi sıfırlanır.
 *  - Çıkış kodu 3 = "yeniden başlatma" (ör. port zaten kullanımda: başka bir SunGate açık) → durur.
 *  - Durdur.bat bekçiyi ve sunucuyu birlikte kapatır.
 */
const { spawn } = require('child_process');
const path = require('path');

// Testlerde sahte sunucu ve kısa bekleme kullanılabilsin diye ortam değişkeniyle değiştirilebilir
const SERVER = process.env.SUNGATE_SERVER_SCRIPT || path.join(__dirname, '..', 'server.js');
const NO_RESTART_CODE = 3;
const BASE_DELAY = Number(process.env.SUNGATE_BEKCI_DELAY) || 2000;
let delay = BASE_DELAY;
let child = null;
let stopping = false;

const log = (msg) => console.log(`[${new Date().toLocaleString('tr-TR')}] [BEKÇİ] ${msg}`);

function start() {
    const startedAt = Date.now();
    child = spawn(process.execPath, [SERVER], { stdio: 'inherit', windowsHide: true });
    log(`Sunucu başlatıldı (PID ${child.pid}).`);

    child.on('exit', (code, signal) => {
        child = null;
        if (stopping) return;
        if (code === NO_RESTART_CODE) {
            log('Sunucu yeniden başlatılmaması gereken bir nedenle kapandı (ör. port kullanımda). Bekçi duruyor.');
            process.exit(0);
        }
        if (Date.now() - startedAt > 120000) delay = BASE_DELAY; // uzun süre sorunsuz çalıştıysa sıfırla
        log(`Sunucu kapandı (kod ${code}${signal ? ', sinyal ' + signal : ''}). ${delay / 1000} sn sonra yeniden başlatılıyor…`);
        setTimeout(start, delay);
        delay = Math.min(delay * 2, 30000);
    });
}

const shutdown = () => {
    stopping = true;
    if (child) child.kill();
    setTimeout(() => process.exit(0), 3000);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start();
