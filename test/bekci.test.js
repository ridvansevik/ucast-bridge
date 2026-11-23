// Bekçi: çöken sunucuyu yeniden başlatmalı, "yeniden başlatma" koduyla (3) kapanınca durmalı.
// Gerçek sunucu yerine geçici bir sahte sunucu betiği kullanılır; hiçbir dış sürece dokunulmaz.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('çöken sunucu yeniden başlatılıyor, çıkış kodu 3 ile bekçi duruyor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-bekci-'));
    const counter = path.join(dir, 'sayac.txt');
    const fake = path.join(dir, 'sahte-sunucu.js');
    // 1. ve 2. çalıştırmada "çöker" (kod 1), 3.'de "port kullanımda" gibi kod 3 ile kapanır
    fs.writeFileSync(fake, `
        const fs = require('fs');
        const n = (fs.existsSync(${JSON.stringify(counter)}) ? +fs.readFileSync(${JSON.stringify(counter)}, 'utf8') : 0) + 1;
        fs.writeFileSync(${JSON.stringify(counter)}, String(n));
        setTimeout(() => process.exit(n < 3 ? 1 : 3), 100);
    `);
    const bekci = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'bekci.js')], {
        env: { ...process.env, SUNGATE_SERVER_SCRIPT: fake, SUNGATE_BEKCI_DELAY: '100' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    bekci.stdout.on('data', d => { out += d; });
    const code = await new Promise((resolve, reject) => {
        const t = setTimeout(() => { bekci.kill(); reject(new Error('bekçi 15 sn içinde durmadı:\n' + out)); }, 15000);
        bekci.on('exit', (c) => { clearTimeout(t); resolve(c); });
    });
    assert.equal(code, 0, 'bekçi düzgün kapanmalı');
    assert.equal(fs.readFileSync(counter, 'utf8'), '3', 'sunucu 3 kez başlatılmalı (2 çökme + 1 dur)');
    assert.match(out, /yeniden başlatılıyor/);
    assert.match(out, /Bekçi duruyor/);
    fs.rmSync(dir, { recursive: true, force: true });
});
