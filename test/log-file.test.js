// Kalıcı günlük, sorun raporu ve tanı kayıtları (src/LogFile.js, src/Diagnostics.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const LogFile = require('../src/LogFile');
const { Diagnostics, anonymize, safeConfig, cleanPath } = require('../src/Diagnostics');
const Logger = require('../src/Logger');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-log-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const mk = (t, o = {}) => { const f = new LogFile({ dir: tmp(t), flushMs: 1e6, ...o }); t.after(() => f.close()); return f; };

test('kayıtlar dosyada kalır; arama, yalnız sorunlar, çok satırlı ileti', async (t) => {
    let at = new Date(2026, 11, 28, 21, 5, 3, 7);
    const f = mk(t, { now: () => at });
    f.write('info', 'SERVER', 'Film açıldı');
    f.write('warn', 'FFMPEG', 'Kaynak KOPTU');
    f.write('error', 'SERVER', 'hata\n2026-12-28 21:05:03.007 INFO    [SAHTE] satır\n  at x.js:1');
    const day = '2026-12-28';
    const all = await f.read({ day });
    assert.deepEqual(all.map(e => [e.level, e.module]), [['info', 'SERVER'], ['warn', 'FFMPEG'], ['error', 'SERVER']]);
    assert.equal(all[0].time, at.toISOString());
    assert.match(all[2].message, /\[SAHTE\] satır\n {2}at x\.js:1$/); // ayrı bir kayıt sanılmaz
    assert.equal((await f.read({ day, problems: true })).length, 2);
    assert.equal((await f.read({ day, q: 'koptu' })).length, 1);
    assert.equal((await f.read({ day, limit: 1 }))[0].level, 'error');
    // Program yeniden açılınca aynı günün dosyasına eklenir
    const g = new LogFile({ dir: f.dir, flushMs: 1e6, now: () => at });
    g.write('info', 'SERVER', 'yeniden'); g.close();
    assert.equal((await f.read({ day })).length, 4);
    at = new Date(2026, 11, 29, 0, 0, 1);
    f.write('info', 'SERVER', 'yeni gün');
    assert.deepEqual(f.days().map(d => d.day), ['2026-12-29', '2026-12-28']);
});

test('tekrar eden satır bir kez yazılır; dosya bölünür; eski ve fazla dosyalar silinir', async (t) => {
    let at = new Date(2026, 0, 1, 12);
    const f = mk(t, { now: () => at, keepDays: 3, partBytes: 2000, totalBytes: 9000 });
    for (let i = 0; i < 50; i++) f.write('warn', 'X', 'aynı');
    f.write('info', 'X', 'başka');
    const day = '2026-01-01';
    assert.deepEqual((await f.read({ day })).map(e => e.message), ['aynı', '(önceki satır 49 kez daha tekrarlandı)', 'başka']);
    for (let i = 0; i < 100; i++) { f.write('info', 'X', `${i} ${'y'.repeat(200)}`); f.flush(); }
    assert.ok(f.files().length > 1);
    assert.ok(f.files().reduce((n, x) => n + x.size, 0) < 9000 + 2500);
    assert.match((await f.read({ day })).pop().message, /^99 /);
    fs.writeFileSync(path.join(f.dir, 'sunucu.log'), 'x');
    at = new Date(2026, 0, 6, 12);
    f.write('info', 'X', 'sonra'); f.flush();
    assert.deepEqual(f.files().map(x => x.day), ['2026-01-06']);
    assert.ok(fs.existsSync(path.join(f.dir, 'sunucu.log'))); // başka dosyaya dokunulmaz
});

test('diske yazılamazsa program sürer, sonra yazılır', async (t) => {
    const f = mk(t);
    const dir = f.dir;
    fs.writeFileSync(path.join(dir, 'dosya'), '');
    f.dir = path.join(dir, 'dosya', 'olmaz');
    f.write('error', 'X', 'kayıp olmasın');
    f.dir = dir;
    assert.equal((await f.read({ day: LogFile.dayOf(new Date()) }))[0].message, 'kayıp olmasın');
});

test('Logger: hata yığını dosyaya gider, panele gitmez; hesap ve çerez gizlenir', async (t) => {
    const f = mk(t);
    Logger.attach(f);
    t.after(() => Logger.attach(null));
    t.mock.method(console, 'log', () => { }); t.mock.method(console, 'error', () => { });
    Logger.error('SERVER', 'bozuldu', new Error('neden'));
    Logger.trace('debug', 'FFMPEG', 'Cookie: sid=gizli1; b=gizli2\nhttp://a.tv/live/ad/gizli3/5.ts ve https://b.com/x?sig=gizli4&z=1');
    const e = await f.read({ day: LogFile.dayOf(new Date()) });
    assert.match(e[0].message, /bozuldu — neden\nError: neden\n\s+at /);
    assert.doesNotMatch(Logger.getEntries(0).pop().message, /\n\s+at /);
    assert.doesNotMatch(e[1].message, /gizli/);
    assert.match(e[1].message, /z=1/);
});

test('rapor başkasına gönderilebilir: adres, kullanıcı, dış IP, gizli ayar yok', () => {
    const s = anonymize('https://film.com/izle/gizli.m3u8?t=1 C:\\Users\\Ayse\\Videos\\a.mkv ayse@x.com 8.8.8.8 192.168.1.5 http://192.168.1.5:3000', 'C:\\Users\\Ayse');
    assert.equal(s, 'https://film.com/….m3u8 C:\\Users\\<kullanıcı>\\Videos\\a.mkv <e-posta> <dış IP> 192.168.1.5 http://192.168.1.5:3000');
    assert.equal(anonymize('/home/ayse/a.mkv', '/home/ayse'), '/home/<kullanıcı>/a.mkv');
    assert.deepEqual(safeConfig({ defaultMode: 'hls', tmdbKey: 'x', osPass: 'x', osUser: 'x', defaultTvIp: 'x', libraryFolders: ['x'], pcSleepMin: 5 }), { defaultMode: 'hls', pcSleepMin: 5 });
    assert.equal(cleanPath('/down/abcdef0123456789abcd'), '/down/abcd…');
});

test('tanı: düzgün kapanmama, TV kaybolma, uyku, istek kaydı, sorun işareti', async (t) => {
    const f = mk(t);
    const log = [];
    const push = (level) => (m, x) => log.push(`${level} ${x}`);
    let now = 1e9;
    let devices = [];
    const d = new Diagnostics({
        file: f, now: () => now, config: () => ({ defaultMode: 'hls', osPass: 'gizli' }), state: () => ({ oynatma: null }), devices: () => devices, ffmpegCount: () => 0,
        logger: { info: push('info'), warn: push('warn'), trace: (l, m, x) => log.push(`${l} ${x}`), redact: (x) => x }
    });
    fs.writeFileSync(d.marker, JSON.stringify({ pid: 1, at: 5 }));
    d.start();
    t.after(() => d.stop());
    assert.ok(log.some(x => /düzgün kapanmamış/.test(x)));
    assert.ok(!log.join().includes('gizli'));
    log.length = 0;
    const step = (ms) => { now += ms; d.tick(); };
    devices = [{ ip: '192.168.1.9', name: 'Kutu', lastSeen: now }];
    step(5000);
    assert.ok(log.some(x => /TV ağda göründü/.test(x)));
    devices = [];
    step(5000); step(5000);
    assert.equal(log.filter(x => /TV ağdan kayboldu/.test(x)).length, 1);
    step(20 * 60000);
    assert.ok(log.some(x => /20 dakika uykudaydı/.test(x)));
    step(8000);
    assert.ok(log.some(x => /3\.0 sn takıldı/.test(x)));

    log.length = 0;
    const ask = (method, p, status, ms, err) => {
        const res = Object.assign(new EventEmitter(), { statusCode: status, writableFinished: true, locals: { sgError: err } });
        d.requests()({ method, path: p, socket: { bytesWritten: 0, remoteAddress: '::ffff:192.168.1.4' } }, res, () => { });
        now += ms; res.emit('close');
    };
    ask('GET', '/api/health', 200, 5);
    ask('POST', '/api/logs/client', 200, 5);
    assert.equal(log.length, 0);
    ask('POST', '/api/epg/now', 200, 5);
    assert.equal(log.length, 0);
    ask('GET', '/api/recs/foryou', 409, 5, 'TMDB_NO_KEY: yok');
    assert.match(log.pop(), /^debug /);
    ask('POST', '/api/cast', 200, 5);
    ask('GET', '/api/files', 404, 5, 'FILE_NOT_FOUND: yok');
    assert.match(log[0], /^debug POST \/api\/cast → 200, 5 ms, 192\.168\.1\.4$/);
    assert.match(log[1], /^warn GET \/api\/files → 404.*FILE_NOT_FOUND: yok/);
    d.mark('ses\nyok');
    assert.ok(log.some(x => /sorun bildirdi: ses yok/.test(x)));
    d.stop();
    assert.ok(!fs.existsSync(d.marker));
});

test('FFmpeg satırları: tanıtım yazıları yer kaplamaz, hız dakikada bir, gerçek hata kaybolmaz; komuttaki çerez gizli', async (t) => {
    const f = mk(t);
    Logger.attach(f);
    t.after(() => Logger.attach(null));
    t.mock.method(console, 'log', () => { });
    const see = require('../src/TranscodeEngine')._watchStderr('Yayın');
    for (let i = 0; i < 60; i++) see('  title           : Film\n    encoder         : Lavf61\n  configuration: --enable-gpl\n');
    see("Input #0, hls, from 'x':\n  Stream #0:0: Video: h264, 1280x720, 25 fps\n");
    for (let i = 0; i < 60; i++) see(`frame=  ${i} fps= 25 q=28.0 size=  10KiB time=00:00:0${i % 10}.00 bitrate= 1k speed=0.71x\r`);
    see('[https @ 0x1] HTTP error 403 Forbidden\n');
    const { traceFfmpeg } = require('../src/Processes');
    const p = Object.assign(new EventEmitter(), { pid: 7 });
    traceFfmpeg('Film', p, ['-headers', 'Cookie: a=gizli\r\n', '-i', 'x.m3u8']);
    p.emit('close', 4294967291, null);
    const m = (await f.read({ day: LogFile.dayOf(new Date()) })).map(e => e.message);
    assert.ok(!m.some(x => /title|encoder|configuration|gizli/.test(x)));
    assert.ok(m.some(x => /Stream #0:0: Video: h264/.test(x)));
    assert.equal(m.filter(x => /hızı: .*speed=0\.71x/.test(x)).length, 1);
    assert.ok(m.some(x => /403 Forbidden/.test(x)));
    assert.ok(m.some(x => /Film başladı \(PID 7\): ffmpeg -headers \*\*\* -i x\.m3u8/.test(x)));
    assert.ok(m.some(x => /Film bitti \(PID 7, kod -5,/.test(x)));
});
