/** Ölü video adresi (HTTP 403): açılışta ve oynatırken yeniden alınması */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawnSync } = require('child_process');
const StreamCheck = require('../src/StreamCheck');
const { MediaSiteSource } = require('../src/services/sources/MediaSiteSource');
const { AppError } = require('../src/core/AppError');
const TranscodeEngine = require('../src/TranscodeEngine');
const { VodSession } = require('../src/VodHls');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const quiet = { info() { }, warn() { }, error() { }, success() { }, debug() { } };
const listen = (fn) => new Promise(ok => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => ok(s)); });

test('ölü adres HTTP koduyla ayırt edilir; belirsizlik ölü sayılmaz, video indirilmez', async () => {
    let range = '', sent = 0;
    const srv = await listen((q, res) => {
        if (q.url === '/403') { res.writeHead(403); return res.end(); }
        if (q.url === '/429') { res.writeHead(429); return res.end(); }
        if (q.url === '/slow') return;
        range = q.headers.range;
        res.writeHead(206);
        const t = setInterval(() => { sent += 65536; res.write(Buffer.alloc(65536)); }, 5);
        res.on('close', () => clearInterval(t));
    });
    const u = `http://127.0.0.1:${srv.address().port}`;
    try {
        assert.strictEqual(await StreamCheck.dead(u + '/403'), 403);
        assert.strictEqual(await StreamCheck.dead(u + '/429'), 0);
        assert.strictEqual(await StreamCheck.dead(u + '/ok'), 0);
        assert.strictEqual(range, 'bytes=0-');
        await new Promise(r => setTimeout(r, 100));
        const at = sent;
        await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(sent, at, 'bağlantı kapanmadı');
        assert.strictEqual(await StreamCheck.dead(u + '/slow', { timeoutMs: 100 }), 0);
        assert.strictEqual(await StreamCheck.dead('http://127.0.0.1:1/x'), 0);
        assert.strictEqual(await StreamCheck.dead('D:\\film.mkv'), 0);
    } finally { srv.closeAllConnections(); srv.close(); }
});

test('FFmpeg\'in ret satırı tanınır', () => {
    assert.match('[https @ 0] HTTP error 403 Forbidden', StreamCheck.DENIED_RE);
    assert.match('x: Server returned 403 Forbidden (access denied)', StreamCheck.DENIED_RE);
    assert.doesNotMatch('HTTP error 429 Too Many Requests', StreamCheck.DENIED_RE);
    assert.doesNotMatch('frame= 403 fps=25', StreamCheck.DENIED_RE);
});

/** answers: yt-dlp'nin sırayla verdiği adresler; adında "olu" geçen 403 verir */
function site(answers, { vodOk = true, vcodec } = {}) {
    const calls = [], vod = [], pipe = [];
    const env = {
        logger: quiet, port: 3999, vod: { async tryStart(d, o) { vod.push(d); return vodOk ? { url: 'http://tv/vod', session: { id: 'S', startSec: o.startTime } } : null; } },
        proxyManager: { store: (id, d) => pipe.push(d) },
        explainedError: (e) => new AppError('WRAPPED', e.message, { status: 500 }),
        HlsTools: {}, MediaInfo: { remoteCopyOk: (s) => /^avc1/.test(s.vcodec || '') },
        mediaExtractor: {
            async resolve(url, o) {
                calls.push({ url, fresh: !!o.fresh });
                const a = answers.shift();
                if (!a) throw new Error('yt-dlp hatası');
                return { video: a, audio: a + '.ses', duration: 300, title: 'F', vcodec };
            }
        },
        streamCheck: { dead: async (u) => (/olu/.test(u) ? 403 : 0) }
    };
    const job = { videoUrl: 'https://www.youtube.com/watch?v=abc', localIp: '10.0.0.2', startTime: 0, targetHeight: 720 };
    return { env, job, calls, vod, pipe, run: () => new MediaSiteSource(env).resolve(job) };
}
const YT = 'https://r1.googlevideo.com/';

test('YouTube ölü adres verince yenisi alınır (en çok üç kez), çalışan adreste ek istek yok', async () => {
    const ok = site([YT + 'iyi']);
    await ok.run();
    assert.strictEqual(ok.calls.length, 1);

    const s = site([YT + 'olu1', YT + 'olu2', YT + 'iyi']);
    await s.run();
    assert.deepStrictEqual(s.calls.map(c => c.fresh), [false, true, true]);
    assert.ok(s.calls.every(c => c.url === 'https://www.youtube.com/watch?v=abc'));
    assert.strictEqual(s.vod[0].video, YT + 'iyi');
    assert.strictEqual(s.job.syncSource.input, YT + 'iyi');

    // Başka sitede bir kez; adres hâlâ ölü görünse de FFmpeg açabildiyse film gider
    const other = site(['https://cdn/olu1', 'https://cdn/olu2', 'https://cdn/iyi']);
    await other.run();
    assert.strictEqual(other.calls.length, 2);
    assert.strictEqual(other.job.videoUrl, 'http://tv/vod');
});

test('adres hep ölüyse ve film hazırlanamazsa TV\'ye bir şey gönderilmez, hata söylenir', async () => {
    const s = site(Array(5).fill(YT + 'olu'), { vodOk: false });
    await assert.rejects(s.run(), (e) => e.code === 'STREAM_DENIED' && /403/.test(e.message) && !!e.hint);
    assert.strictEqual(s.pipe.length, 0);
    assert.strictEqual(s.calls.length, 4);
    // yt-dlp ikinci seferde hata verirse eldeki adresle denenir
    const t = site([YT + 'olu']);
    await t.run();
    assert.strictEqual(t.vod[0].video, YT + 'olu');
});

test('oynatırken yenilenen adres aynı düzende olmalı', async () => {
    const s = site([YT + 'a', YT + 'b'], { vcodec: 'avc1.64001F' });
    await s.run();
    assert.strictEqual(s.vod[0].videoCopy, true);
    assert.deepStrictEqual(await s.vod[0].refresh(), { video: YT + 'b', audio: YT + 'b.ses' });
    assert.strictEqual(await s.vod[0].refresh(), null); // yt-dlp hatası
    // Görüntü kopyalanırken açılamayan biçim gelirse alınmaz
    s.env.mediaExtractor.resolve = async () => ({ video: YT + 'c', audio: YT + 'c', vcodec: 'av01' });
    assert.strictEqual(await s.vod[0].refresh(), null);
});

/** 30 sn'lik film. Adres `dieAfter` bayttan sonra geçersiz olur (bağlantı kopar, yenisi 403). */
async function film({ dieAfter, refresh }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-403-'));
    const file = path.join(dir, 'f.mkv');
    assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=25:d=30', '-f', 'lavfi', '-i', 'sine=d=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', file]).status, 0);
    const buf = fs.readFileSync(file);
    let gone = dieAfter === 0;
    const srv = await listen((q, res) => {
        const old = q.url === '/eski';
        if (old && gone) { res.writeHead(403); return res.end(); }
        const from = Number((/bytes=(\d+)/.exec(q.headers.range || '') || [])[1] || 0);
        if (from >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
        res.writeHead(206, { 'Content-Range': `bytes ${from}-${buf.length - 1}/${buf.length}`, 'Content-Length': buf.length - from, 'Accept-Ranges': 'bytes' });
        if (!old) return res.end(buf.subarray(from));
        const end = Math.floor(dieAfter * buf.length);
        gone = true;
        res.write(buf.subarray(from, end), () => res.destroy());
    });
    const base = `http://127.0.0.1:${srv.address().port}`;
    let asked = 0;
    const s = new VodSession({
        engine: new TranscodeEngine(), baseDir: dir, duration: 30,
        data: { video: base + '/eski', encoder: 'libx264', height: 90, sourceFps: 25, refresh: async () => { asked++; return refresh ? { video: base + '/yeni' } : null; } }
    });
    try {
        const parts = [];
        for (let i = 0; i < s.count; i++) {
            const f = await s.segment(i);
            if (!f) { parts.push(null); break; }
            parts.push(fs.readFileSync(f));
        }
        let frames = 0;
        if (!parts.includes(null)) {
            const all = path.join(dir, 'all.ts');
            fs.writeFileSync(all, Buffer.concat(parts));
            frames = Number(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', all]).stdout.toString().trim().split(/[\s,]/)[0]);
        }
        return { asked, frames, ok: !parts.includes(null) };
    } finally {
        s.stop(); srv.closeAllConnections(); srv.close();
        await new Promise(r => setTimeout(r, 1700));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
/** 30 sn × 25 kare; kare hızı dönüşümü sona bir kare ekleyebilir */
const whole = (r) => assert.ok(r.ok && r.asked === 1 && r.frames >= 750 && r.frames <= 751, JSON.stringify(r));
const opt = { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 45000, concurrency: true };

test('film sürerken adres geçersiz olursa', opt, async (t) => {
    await Promise.all([
        t.test('baştan 403: yeni adresle bütün film', async () => {
            whole(await film({ dieAfter: 0, refresh: true }));
        }),
        t.test('ortada kopup 403: kaldığı yerden, eksik kare yok', async () => {
            whole(await film({ dieAfter: 0.5, refresh: true }));
        }),
        t.test('yeni adres de alınamazsa sonsuza dek denenmez', async () => {
            const r = await film({ dieAfter: 0, refresh: false });
            assert.strictEqual(r.ok, false);
            assert.ok(r.asked <= 3, String(r.asked));
        })
    ]);
});

test('canlı yayın kopunca adres reddedildiyse yenisiyle aynı TV bağlantısında sürer', opt, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-403c-'));
    const file = path.join(dir, 'c.ts');
    spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=25:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', file]);
    const src = await listen((q, res) => {
        if (q.url === '/eski') { res.writeHead(403); return res.end(); }
        res.writeHead(200); fs.createReadStream(file).pipe(res);
    });
    const base = `http://127.0.0.1:${src.address().port}`;
    let asked = 0;
    const { EventEmitter } = require('events');
    const res = Object.assign(new EventEmitter(), { status() { return this; }, setHeader() { }, flushHeaders() { }, write(b) { if (b.length > 188) this.got = true; return true; }, end() { } });
    try {
        new TranscodeEngine().handleRequest({ video: base + '/eski', isLive: true, encoder: 'libx264', height: 90, sourceFps: 25, fruc: false, refresh: async () => { asked++; return { video: base + '/yeni' }; } }, {}, res);
        for (let i = 0; i < 150 && !res.got; i++) await new Promise(r => setTimeout(r, 100));
        assert.ok(res.got, 'yeni adresten veri gelmedi');
        assert.strictEqual(asked, 1);
    } finally {
        res.emit('close'); src.closeAllConnections(); src.close();
        await new Promise(r => setTimeout(r, 500));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
