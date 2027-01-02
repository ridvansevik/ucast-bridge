/** FfmpegPath: Windows aracı programının (Chocolatey / Scoop) arkasındaki asıl FFmpeg */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { realDir } = require('../src/FfmpegPath');

test('aracı programın hedefi bulunur; emin olunamayan durumda dokunulmaz', { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ff-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mk = (dir, files) => {
        const d = path.join(root, dir); fs.mkdirSync(d, { recursive: true });
        for (const [n, v] of Object.entries(files)) { if (typeof v === 'number') { fs.writeFileSync(path.join(d, n), ''); fs.truncateSync(path.join(d, n), v); } else fs.writeFileSync(path.join(d, n), v); }
        return d;
    };
    const BIG = 5 * 1048576, run = (envPath, answer = '') => { let asked = 0; return realDir({ platform: 'win32', envPath, ask: async () => { asked++; return answer; } }).then(dir => ({ dir, asked })); };
    const real = mk('asil', { 'ffmpeg.exe': BIG, 'ffprobe.exe': BIG });
    const half = mk('yarim', { 'ffmpeg.exe': BIG });
    const choco = mk('chocolatey/bin', { 'ffmpeg.exe': 400000 });
    const scoop = mk('scoop/shims', { 'ffmpeg.exe': 100000, 'ffmpeg.shim': `path = "${path.join(real, 'ffmpeg.exe')}"\r\n` });
    const other = mk('baska', { 'ffmpeg.exe': 100000 });
    const says = (d) => `[shim]: ...\r\n  path to executable: ${path.join(d, 'ffmpeg.exe')}\r\n  working directory: x\r\n`;

    assert.strictEqual((await run(`C:\\yok;${choco};${half}`, says(real))).dir, real);
    assert.strictEqual((await run(choco, says(half))).dir, null, 'ffprobe yoksa karışık sürüm kullanılmaz');
    assert.strictEqual((await run(choco, 'anlamsız')).dir, null);
    assert.deepStrictEqual(await run(scoop), { dir: real, asked: 0 });
    assert.deepStrictEqual(await run(other, says(real)), { dir: null, asked: 0 }, 'tanınmayan program çalıştırılmaz');
    assert.deepStrictEqual(await run(`${real};${choco}`, says(half)), { dir: null, asked: 0 }, 'önde asıl FFmpeg varsa değişmez');
    assert.strictEqual(await realDir({ platform: 'linux', envPath: choco }), null);
});
