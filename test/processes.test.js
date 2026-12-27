/** Processes: başlatıcı (Chocolatey) üzerinden açılan asıl FFmpeg de kapanır; arka plan işi düşük öncelikli olur. */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { spawn } = require('child_process');
const { killTree, lowPriority } = require('../src/Processes');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

test('killTree: Windows\'ta alt süreç de kapanır', { skip: process.platform !== 'win32' && 'yalnız Windows' }, async () => {
    // Başlatıcı gibi: kendi alt sürecini açar, numarasını yazar
    const p = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']);console.log(c.pid);setInterval(()=>{},1000)"], { windowsHide: true });
    const child = Number(await new Promise(r => p.stdout.once('data', r)));
    assert.ok(alive(child));
    killTree(p);
    for (let i = 0; i < 50 && alive(child); i++) await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(alive(child), false);
});

test('lowPriority: süreç normalin altına iner; numarası olmayan / kapanmış süreç hata vermez', async () => {
    const p = lowPriority(spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true }));
    try { assert.strictEqual(os.getPriority(p.pid), os.constants.priority.PRIORITY_BELOW_NORMAL); } finally { killTree(p); }
    const fake = {};
    assert.strictEqual(lowPriority(fake), fake);
    lowPriority({ pid: 2 ** 30 });
});
