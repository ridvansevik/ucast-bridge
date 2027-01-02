/**
 * Çoklu ekran (src/MultiView.js): dizilim, ses seçimi, kopan kanal, kanal değişimi. İnternet, TV ve FFmpeg gerekmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { MultiView, layout, blit, crossfade, decodeArgs, encodeArgs, frameBytes, TICK_BYTES, PREROLL, HIGH, STALE_MS } = require('../src/MultiView');
const TranscodeEngine = require('../src/TranscodeEngine');
const { PlaybackService } = require('../src/services/PlaybackService');

const quiet = { info() {}, warn() {}, success() {}, error() {}, debug() {} };
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('zaman aşımı'); await new Promise(r => setTimeout(r, 5)); } };
const ch = (n) => ({ name: `Kanal ${n}`, url: `http://yayin.test/${n}.m3u8` });
const W = 1280, H = 720, w = 640, h = 360;

const rigs = [];
test.afterEach(() => { while (rigs.length) rigs.pop().stop(); });

/** Sahte FFmpeg'ler: çözücü n numaralı kanalda parlaklığı n*40, sesi n*1000 olan kareler verir */
function rig({ dead = () => false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ekran-'));
    const clock = { t: 1e6 };
    const decoders = [], encoders = [], sent = [], killed = [];
    const feed = (d, frames) => {
        for (let i = 0; i < frames; i++) {
            d.stdout.write(Buffer.alloc(frameBytes(w, h), d.id * 40));
            const s = Buffer.alloc(TICK_BYTES);
            for (let k = 0; k < s.length; k += 2) s.writeInt16LE(d.id * 1000, k);
            d.stdio[3].write(s);
        }
    };
    const spawn = (bin, args, { cwd }) => {
        const p = new EventEmitter();
        p.stderr = new PassThrough();
        p.stdout = new PassThrough({ highWaterMark: 1 << 28 });
        if (args.includes('live.m3u8')) {
            p.frames = []; p.pcm = []; p.args = args;
            p.stdin = { on() {}, writableLength: 0, write(b, cb) { p.frames.push([b[0], b[W * 300 + 700], b[W * 700 + 5], b[W * 5 + 50]]); setImmediate(cb); } };
            p.stdio = [p.stdin, null, p.stderr, { on() {}, write(b) { p.pcm.push(b.readInt16LE(b.length - 4)); } }];
            fs.writeFileSync(path.join(cwd, 'live.m3u8'), '#EXTM3U\n#EXTINF:1,\np_0.ts\n#EXTINF:1,\np_1.ts\n#EXTINF:1,\np_2.ts\n');
            encoders.push(p);
        } else if (args.includes('lavfi')) {
            setImmediate(() => { p.stdout.write(Buffer.concat([Buffer.alloc(frameBytes(w, h), 5), Buffer.alloc(frameBytes(w, h), 9)])); p.emit('close', 0); });
        } else {
            p.stdio = [null, p.stdout, p.stderr, new PassThrough({ highWaterMark: 1 << 28 })];
            p.id = Number(/\/(\d+)\.m3u8/.exec(args[args.indexOf('-i') + 1])[1]);
            p.args = args;
            decoders.push(p);
            if (dead(p.id)) setImmediate(() => p.emit('close', 1)); else feed(p, 60);
        }
        return p;
    };
    const playback = new PlaybackService({ now: () => clock.t, logger: quiet });
    const mv = new MultiView({
        workDir: dir, playback, port: 3000, spawn, kill: (p) => killed.push(p), logger: quiet, now: () => clock.t,
        fonts: () => { const f = path.join(dir, 'f.ttf'); fs.writeFileSync(f, ''); return { bold: f, regular: f }; },
        resolve: async (url) => ({ video: url, isHls: true }),
        tv: { play: async (ip, url) => { sent.push(url); }, localIpFor: () => '10.0.0.1' }
    });
    rigs.push(mv);
    const pass = async (sec) => { for (let i = 0; i < sec * 25; i++) { clock.t += 40; mv.run(); if (i % 5 === 0) await new Promise(r => setImmediate(r)); } };
    // Bozuk kanal varken açılış 3 sn bekler: sahte saat ilerletilir
    const start = async (list) => { const t = setInterval(() => { clock.t += 200; }, 5); try { return await mv.start({ channels: list.map(ch), tvIp: 'x' }); } finally { clearInterval(t); } };
    return { mv, clock, decoders, encoders, sent, killed, playback, pass, feed, start };
}

test('dizilim: 2 yan yana, 3 iki üstte bir altta, 4 kare; yerler çift sayı', () => {
    assert.deepStrictEqual(layout(2, W, H), [{ x: 0, y: 180 }, { x: 640, y: 180 }]);
    assert.deepStrictEqual(layout(3, W, H)[2], { x: 320, y: 360 });
    assert.deepStrictEqual(layout(4, W, H)[3], { x: 640, y: 360 });
    for (const [a, b] of [[1280, 720], [1920, 1080]]) for (const n of [2, 3, 4]) for (const p of layout(n, a, b)) assert.ok(p.x % 2 === 0 && p.y % 2 === 0);
});

test('karo ekrandaki yerine kopyalanır, komşusuna taşmaz (parlaklık ve renk)', () => {
    const dst = Buffer.alloc(frameBytes(8, 8), 0);
    blit(dst, 8, 8, Buffer.alloc(frameBytes(4, 4), 7), 4, 4, 4, 4);
    assert.strictEqual(dst.filter(x => x === 7).length, frameBytes(4, 4));
    assert.deepStrictEqual([dst[4 * 8 + 3], dst[4 * 8 + 4], dst[63]], [0, 7, 7]);
    assert.deepStrictEqual([dst[64 + 2 * 4 + 1], dst[64 + 2 * 4 + 2], dst[80 + 15]], [0, 7, 7]);
});

test('ses geçişi yumuşak: eskisinden yenisine', () => {
    const buf = (v) => { const b = Buffer.alloc(400); for (let i = 0; i < 400; i += 2) b.writeInt16LE(v, i); return b; };
    const x = crossfade(buf(1000), buf(-1000));
    assert.ok(x.readInt16LE(0) > 900 && Math.abs(x.readInt16LE(200)) < 50);
    assert.strictEqual(x.readInt16LE(396), -1000);
});

test('FFmpeg: canlı HLS\'te -reconnect_streamed yok, düz akışta var; sessiz kanalda ses istenmez', () => {
    const o = { w, h, label: 'k1.txt' };
    const hls = decodeArgs({ video: 'https://a/x.m3u8', isHls: true, ...o });
    assert.ok(!hls.includes('-reconnect_streamed') && hls.includes('pipe:3'));
    assert.ok(decodeArgs({ video: 'http://a/x.ts', ...o }).includes('-reconnect_streamed'));
    assert.ok(!decodeArgs({ video: 'http://a/x.ts', silent: true, ...o }).includes('pipe:3'));
    assert.ok(decodeArgs({ video: 'https://a/v.m3u8', audio: 'https://a/s.m3u8', ...o }).includes('1:a:0'));
    const e = encodeArgs({ W, H, encoder: 'nvenc', first: 12, maxrate: '2000k' });
    assert.ok(e.includes('h264_nvenc'));
    assert.strictEqual(e[e.indexOf('-start_number') + 1], '12');
    assert.strictEqual(e[e.indexOf('-maxrate') + 1], '2000k');
    // Normal kanal açma da aynı hataya düşüyordu (ara kareli maç)
    const cast = (d) => new TranscodeEngine({})._buildArgs({ height: 720, encoder: 'libx264', preset: 'veryfast', ...d });
    assert.ok(!cast({ video: 'https://a/x.m3u8', isHls: true, isLive: true }).includes('-reconnect_streamed'));
    assert.ok(!cast({ video: 'https://a/x.m3u8', isHls: true, duration: 600 }).includes('-reconnect_streamed')); // film: FFmpeg 9.x döngüye giriyor
    assert.ok(cast({ video: 'http://a/x.ts', isLive: true }).includes('-reconnect_streamed'));
});

test('açılış: TV\'ye tek komut, dört karo, ses ilk kanaldan; ses anında değişir', async () => {
    const r = rig();
    const st = await r.start([1, 2, 3, 4]);
    assert.strictEqual(st.channels.length, 4);
    assert.strictEqual(r.sent.length, 1);
    assert.match(r.sent[0], /\/dortlu\/\d+\/yayin\.ts$/);
    await r.pass(0.6);
    const e = r.encoders[0];
    assert.strictEqual(e.frames.length, e.pcm.length, 'her kareye bir ses');
    const f = e.frames[e.frames.length - 1];
    assert.deepStrictEqual([f[3], f[1], f[2]], [40, 80, 120], 'karolar yerinde');
    assert.strictEqual(f[0], 164, 'sesi açık kanalda çerçeve');
    assert.strictEqual(e.pcm[e.pcm.length - 1], 1000);
    r.mv.listen(2);
    await r.pass(0.1);
    assert.strictEqual(e.pcm[e.pcm.length - 1], 3000);
    assert.throws(() => r.mv.listen(4), /Böyle bir kanal yok/);
    assert.strictEqual(r.sent.length, 1);
    // Adresler (IPTV hesabı) yalnız istenince görünür
    assert.ok(!JSON.stringify(r.mv.status()).includes('yayin.test'));
    assert.ok(JSON.stringify(r.mv.status({ urls: true })).includes('yayin.test'));
});

test('kanal değişimi: duranlar kesilmez, ses kaldığı kanalda, TV\'ye komut gitmez', async () => {
    const r = rig();
    await r.start([1, 2, 3]);
    r.mv.listen(2);
    await r.mv.start({ channels: [3, 4].map(ch), tvIp: 'x' });
    assert.deepStrictEqual(r.mv.status().channels.map(c => c.name), ['Kanal 3', 'Kanal 4']);
    assert.strictEqual(r.mv.status().sound, 0);
    assert.strictEqual(r.decoders.filter(d => d.id === 3).length, 1);
    assert.deepStrictEqual(r.killed.map(p => p.id).sort(), [1, 2]);
    assert.strictEqual(r.sent.length, 1);
    assert.strictEqual(r.playback.current.title, 'Kanal 3 + Kanal 4');
});

test('bozuk kanal ötekileri durdurmaz; takılan kanalın karosunda ne olduğu yazar, sonra yeniden açılır', async () => {
    const r = rig({ dead: (n) => n === 2 });
    await r.start([1, 2]);
    await r.pass(1);
    assert.strictEqual(r.mv.status().channels[0].state, 'live');
    assert.notStrictEqual(r.mv.status().channels[1].state, 'live');
    // Kanal 1'den artık veri gelmiyor: önce son kare durur, 5 sn sonra bilgi karesi, 20 sn sonra yeniden bağlanır
    await r.pass(4);
    const e = r.encoders[0], tile = r.mv.tiles[0];
    assert.strictEqual(tile.frames.length, 0);
    assert.ok(tile.last, 'kısa takılmada son kare durur');
    await r.pass(6);
    assert.ok(!tile.last);
    assert.strictEqual(e.pcm[e.pcm.length - 1], 0, 'ses susar');
    await r.pass(STALE_MS / 1000);
    assert.ok(r.killed.some(p => p.id === 1));
    await until(() => r.decoders.filter(d => d.id === 1).length === 2);
    await r.pass(1);
    assert.strictEqual(r.mv.status().channels[0].state, 'live');
});

test('ilk kanal açılmazsa ses çalışan kanaldan başlar', async () => {
    const r = rig({ dead: (n) => n === 1 });
    assert.strictEqual((await r.start([1, 2])).sound, 1);
    await r.pass(0.5);
    assert.strictEqual(r.encoders[0].pcm.pop(), 2000);
});

test('hazırlık yeterliyse FFmpeg bekletilir; ses yoksa görüntü bekletilmez', async () => {
    const r = rig();
    await r.start([1, 2]);
    const t = r.mv.tiles[0], d = r.decoders.find(x => x.id === 1);
    r.feed(d, HIGH);
    await until(() => d.stdout.isPaused());
    assert.ok(t.frames.length >= HIGH);
    t.soundLen = 0;
    t.flow();
    assert.ok(!d.stdout.isPaused());
});

test('hiçbiri açılmazsa neden söylenir, TV\'ye bir şey gönderilmez', async () => {
    const r = rig({ dead: () => true });
    await assert.rejects(r.start([1, 2]), /hiçbiri açılmadı/);
    assert.strictEqual(r.sent.length, 0);
    assert.ok(!r.mv.active && !r.mv.starting);
    for (const list of [[], [ch(1)], [ch(1), ch(1)], [1, 2, 3, 4, 5].map(ch), [{ url: 'C:/film.mp4' }, ch(1)], 'x']) {
        await assert.rejects(r.mv.start({ channels: list, tvIp: 'x' }), /2 ile 4 arasında/);
    }
});

test('kodlayıcı düşerse işlemciyle, sıra numarası ileriden sürer', async () => {
    const r = rig();
    r.mv.encoder = () => 'nvenc';
    await r.start([1, 2]);
    await r.pass(3);
    r.encoders[0].emit('close', 1);
    assert.strictEqual(r.encoders.length, 2);
    assert.ok(r.encoders[0].args.includes('h264_nvenc') && r.encoders[1].args.includes('libx264'));
    assert.ok(Number(r.encoders[1].args[r.encoders[1].args.indexOf('-start_number') + 1]) >= 3);
});

test('TV bırakınca, başka yayın açılınca kapanır; bilgisayar uyuyup uyanınca açık kapatılmaya çalışılmaz', async () => {
    const r = rig();
    await r.start([1, 2]);
    const made = r.mv.made;
    r.clock.t += 60000;
    r.mv.run();
    assert.ok(r.mv.made - made <= 2);
    r.mv.watch();
    assert.ok(!r.mv.active);
    assert.strictEqual(r.playback.current, null);
    const b = rig();
    await b.start([1, 2]);
    assert.strictEqual(b.mv.source('0'), null);
    const src = b.mv.source(b.mv.token);
    assert.strictEqual(src.first(), 0);
    assert.strictEqual(src.get(3), undefined, 'henüz hazır değil');
    assert.strictEqual(src.get(0), null, 'dosyası yok');
    b.playback.start({ videoUrl: 'film', title: 'Film' });
    assert.ok(!b.mv.active);
    assert.strictEqual(b.playback.current.title, 'Film');
});

test('panel şifresi açıkken TV yayın adreslerine ulaşır, panel uçlarına ulaşamaz', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const list = new Function(`return ${/const AUTH_FREE = (\[[\s\S]*?\]);\r?\n/.exec(src)[1]}`)();
    const free = (p) => list.some(re => re.test(p));
    for (const p of ['/ambient/live.m3u8', '/zaman/5/yayin.ts', '/dortlu/17/yayin.ts', '/live/ab12/stream.ts', '/proxy/stream.ts', '/hls/playlist.m3u8', '/vod/x/index.m3u8']) assert.ok(free(p), p);
    for (const p of ['/', '/api/multiview', '/api/multiview/start', '/api/timemachine', '/api/ambient', '/api/settings']) assert.ok(!free(p), p);
});

test('duraklatınca kapanmaz (5 dk\'ya kadar), devam edince sürer', async () => {
    const r = rig();
    await r.start([1, 2]);
    r.playback.pause();
    for (let i = 0; i < 200; i++) { r.clock.t += 1000; r.mv.watch(); }
    assert.ok(r.mv.active);
    r.playback.resume();
    r.clock.t += 1000;
    r.mv.watch();
    assert.ok(r.mv.active, 'devam eder etmez kapanmamalı');
    r.playback.pause();
    for (let i = 0; i < 320; i++) { r.clock.t += 1000; r.mv.watch(); }
    assert.ok(!r.mv.active);
});

test('sürekli akış: parçalar sırayla ve bir kez, geride kalan TV canlıya atlar, yayın bitince kapanır', async () => {
    const http = require('http');
    const { SegmentStream } = require('../src/SegmentStream');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-akis-'));
    const put = (n) => fs.writeFileSync(path.join(dir, `${n}.ts`), `[${n}]`);
    let newest = 2, oldest = 0, alive = true;
    [0, 1, 2].forEach(put);
    const stream = new SegmentStream({ pollMs: 5 });
    const server = http.createServer((req, res) => stream.serve(req, res, {
        alive: () => alive, first: () => Math.max(0, newest - 1), get: (n) => (n > newest ? undefined : n < oldest ? null : path.join(dir, `${n}.ts`))
    }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    let got = '', ended = false;
    http.get({ port, host: '127.0.0.1' }, (res) => {
        assert.strictEqual(res.headers['content-type'], 'video/mp2t');
        assert.strictEqual(res.headers['content-length'], undefined);
        res.on('data', c => { got += c; }); res.on('end', () => { ended = true; });
    });
    await until(() => got === '[1][2]');
    assert.ok(stream.reading);
    put(3); newest = 3;
    await until(() => got === '[1][2][3]');
    // 4 hiç görülmeden silindi: 8'den sürer
    put(8); put(9); oldest = 8; newest = 9;
    await until(() => got === '[1][2][3][8][9]');
    alive = false;
    await until(() => ended);
    assert.strictEqual(stream.reading, false);
    const head = await new Promise(r => http.request({ port, host: '127.0.0.1', method: 'HEAD' }, r).end());
    assert.strictEqual(head.statusCode, 200);
    head.resume();
    server.close();
});

test('gerçek FFmpeg: görüntü kuyruğu dolunca ses de dururken kilitlenmez; ses ses borusundan okunur', async (t) => {
    const { spawn, spawnSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-kodla-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    // Sunucudaki gibi: paket yöneticisinin aracısı değil asıl program (aracı, ses borusunu doğru geçirmiyor)
    const real = await require('../src/FfmpegPath').realDir();
    const bin = real ? path.join(real, 'ffmpeg') : 'ffmpeg';
    if (spawnSync(bin, ['-version'], { windowsHide: true }).status !== 0) return t.skip('ffmpeg yok');

    const W = 640, H = 360, total = 100; // 4 saniye
    const p = spawn(bin, encodeArgs({ W, H }), { cwd: dir, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
    let err = '', made = 0, k = 0;
    p.stderr.on('data', c => { err += c; });
    p.stdin.on('error', () => { });
    p.stdio[3].on('error', () => { });
    const closed = new Promise(r => p.on('close', r));
    const frame = Buffer.alloc(frameBytes(W, H), 100);
    const until = Date.now() + 15000;
    while (made < total && p.exitCode === null && Date.now() < until) {
        if (p.stdin.writableLength <= frame.length * 8) { // MultiView.run ile aynı kural
            const pcm = Buffer.alloc(TICK_BYTES);
            for (let i = 0; i < pcm.length; i += 4, k++) { const v = Math.round(8000 * Math.sin(k * 2 * Math.PI * 440 / 48000)); pcm.writeInt16LE(v, i); pcm.writeInt16LE(v, i + 2); }
            p.stdin.write(frame);
            p.stdio[3].write(pcm);
            made++;
        }
        await new Promise(r => setTimeout(r, 2));
    }
    if (made < total) p.kill();
    p.stdin.end();
    p.stdio[3].end();
    await closed;
    assert.strictEqual(made, total, `FFmpeg okumayı bıraktı (kilitlendi): ${err}`);
    // 8000 genlikli ton: ortalama -15 dB. Görüntü ses diye okunursa -2 dB dolayında çıkar
    const out = spawnSync(bin, ['-hide_banner', '-i', path.join(dir, 'p_1.ts'), '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr;
    const mean = Number((/mean_volume: (-?[\d.]+)/.exec(out) || [])[1]);
    assert.ok(mean > -17 && mean < -14, `ses bozuk: ${mean} dB`);
});
