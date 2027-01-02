/**
 * Boşta ekran (src/AmbientScreen.js): yazılar, FFmpeg argümanları ve yaşam döngüsü.
 * FFmpeg ve TV sahte: süreç başlatılmaz, TV'ye bir şey gönderilmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { AmbientScreen, dateLine, skyText, weatherIcon, upcomingPrecip, weatherDetails, concatList, liveFilter, audioFilter, liveArgs, clockText, rainChance, wrapText, findFonts, composeArgs, kenBurns, kenBurnsFilter, photoSeconds, FPS } = require('../src/AmbientScreen');
const { PlaybackService } = require('../src/services/PlaybackService');

test('tarih ve hava durumu Türkçe', () => {
    assert.strictEqual(dateLine(new Date(2026, 11, 3)), '3 Aralık Perşembe');
    assert.strictEqual(dateLine(new Date(2027, 0, 1)), '1 Ocak Cuma');
    assert.strictEqual(skyText(0), 'Açık');
    assert.strictEqual(skyText(2), 'Parçalı bulutlu');
    assert.strictEqual(skyText(63), 'Yağmurlu');
    assert.strictEqual(skyText(65), 'Kuvvetli yağmur');
    assert.strictEqual(skyText(75), 'Karlı');
    assert.strictEqual(skyText(95), 'Gök gürültülü fırtına');
    assert.strictEqual(skyText(999), '');
});

test('FFmpeg listesi: tırnaklı yol kaçırılır, son kare tekrar edilir', () => {
    const t = concatList(['C:\\a\\b.jpg', "/x/o'nun.jpg"], 30);
    assert.strictEqual(t, "file 'C:/a/b.jpg'\nduration 30\nfile '/x/o'\\''nun.jpg'\nduration 30\nfile '/x/o'\\''nun.jpg'\n");
    assert.strictEqual(concatList([], 30), '\n');
});

test('canlı yayın: gerçek zamanlı, yazılar göreli dosyalardan, saat de dosyadan', () => {
    const f = liveFilter();
    assert.match(f, /realtime/);
    assert.match(f, /\[v\]$/);
    assert.match(audioFilter(), /^anullsrc.*arealtime\[a\]$/);
    assert.ok(!f.includes('arealtime'), 'ses ayrı grafikte: realtime ile arealtime birbirini bekletmesin');
    const ra = liveArgs();
    assert.strictEqual(ra.filter(x => x === '-filter_complex').length, 2);
    assert.strictEqual(ra.filter(x => x === '-i').length, 1, 'tek giriş: fotoğraf listesi (radyo yok)');
    assert.ok(!f.includes('radio.txt'));
    for (const name of ['clock.txt', 'date.txt', 'prayer.txt', 'icon.txt', 'temp.txt', 'sky.txt', 'place.txt', 'info.txt', 'f_light.ttf', 'f_symbol.ttf']) assert.ok(f.includes(name), name);
    assert.ok(!/[A-Z]:[\\/]/.test(f), 'filtrede sürücü harfli yol olmamalı');
    const a = liveArgs();
    assert.ok(!a.includes('-re'), '-re resim listesini yavaşlatmıyor; realtime kullanılır');
    assert.strictEqual(a[a.length - 1], 'live.m3u8');
    assert.strictEqual(clockText(new Date(2026, 11, 3, 9, 5)), '09:05');
    assert.ok(!f.includes('gmtime'), 'saat FFmpeg zamanından çizilmez (tıkanınca geri kalıyordu)');
    assert.ok(composeArgs('in.jpg', 'out.jpg').includes('out.jpg'));
});

test('kutunun oynattığı biçim: 25 kare/sn, 48 kHz sessiz ses izi', () => {
    assert.strictEqual(FPS, 25);
    for (const a of [liveArgs(), liveArgs({ motion: false }), liveArgs({ gpu: true })]) {
        assert.strictEqual(a[a.indexOf('-r') + 1], '25');
        assert.strictEqual(a[a.indexOf('-g') + 1], '50', 'her 2 sn anahtar kare (HLS parçası başı)');
        assert.strictEqual(a[a.indexOf('-ar') + 1], '48000');
        assert.ok(!a.includes('stillimage'), 'görüntü artık hareketli');
        // Fotoğraf yayını ev ağını boşuna yormasın: en fazla 2 Mbit/sn (veryfast, aynı görüntü kalitesi)
        assert.deepStrictEqual([a[a.indexOf('-c:v') + 1], a[a.indexOf('-preset') + 1]], a.includes('h264_nvenc') ? ['h264_nvenc', 'p7'] : ['libx264', 'veryfast']);
        assert.strictEqual(a[a.indexOf('-profile:v') + 1], 'main');
        assert.ok(parseInt(a[a.indexOf('-maxrate') + 1], 10) <= 2000);
    }
    assert.match(audioFilter(), /anullsrc=r=48000/);
});

test('Ken Burns ve yumuşak geçiş: kareler 2 sn arayla, perspective (zoompan değil); hareket kapatılabilir', () => {
    const f = liveFilter({ seconds: 40 });
    // Hareket 3 karede bir hesaplanır, aradaki kareler harmanlanır (işlemci yükü)
    assert.match(f, /^\[0:v\]fps=1\/2,framerate=fps=25\/3:/);
    assert.match(liveFilter({ motion: false }), /^\[0:v\]fps=1\/2,framerate=fps=25:[^,]+,realtime/);
    // zoompan konumu tam piksele yuvarlar: yavaş harekette görüntü titrerdi
    assert.ok(!f.includes('zoompan'));
    assert.match(f, /,perspective=x0='[^']+':y0='[^']+':x1='[^']+':y1='[^']+':x2='[^']+':y2='H':x3='[^']+':y3='H':eval=frame,framerate=fps=25:[^,]+,realtime/);
    assert.ok(f.includes(',' + kenBurnsFilter(40, 3) + ',framerate=fps=25:'));
    const at = (every, on) => evalExpr(kenBurns(40, every).x, { on, W: 1920, H: 1080 });
    assert.ok(Math.abs(at(3, 100) - at(1, 300)) < 1e-9, 'aynı anda aynı yer');
    assert.ok(!liveFilter({ motion: false }).includes('perspective'));
    assert.ok(liveArgs({ seconds: 60 }).join(' ').includes('/60)'), 'süre ifadeye geçer');
    // Virgül filtre zincirini bölerdi: ifadelerde olmamalı
    const kb = kenBurns(40);
    for (const e of [kb.z, kb.w, kb.h, kb.x, kb.y, kenBurnsFilter(40)]) assert.ok(!e.includes(','), e);
});

/** zoompan ifadesini JS'te hesaplar (on: çıktı karesi) */
function evalExpr(expr, vars) {
    const js = expr.replace(/PI/g, 'Math.PI').replace(/\b(cos|sin)\(/g, 'Math.$1(');
    return Function(...Object.keys(vars), `return ${js};`)(...Object.values(vars));
}

test('Ken Burns: yakınlık %0–8 arasında, sıçramasız; tepeler geçişlerin ortasında; künye (alt kenar) kırpılmaz', () => {
    const S = 40, kb = kenBurns(S), iw = 1920, ih = 1080;
    let prev = null, maxStep = 0, maxX = 0;
    const zAt = (on) => evalExpr(kb.z, { on });
    for (let on = 0; on < S * FPS * 6; on++) {
        const z = zAt(on);
        assert.ok(z >= 1 - 1e-9 && z <= 1.08 + 1e-9, `z=${z}`);
        if (prev !== null) maxStep = Math.max(maxStep, Math.abs(z - prev));
        prev = z;
        const v = { W: iw, H: ih, on };
        const w = evalExpr(kb.w, v), h = evalExpr(kb.h, v);
        assert.ok(Math.abs(w - iw / z) < 1e-6 && Math.abs(w / h - iw / ih) < 1e-9, 'oran korunur');
        const x = evalExpr(kb.x, v);
        assert.ok(x >= 0 && x <= iw - w + 1e-9, `x=${x}`);
        maxX = Math.max(maxX, x);
        assert.ok(Math.abs(evalExpr(kb.y, v) + h - ih) < 1e-9, 'alt kenar sabit');
    }
    assert.ok(maxStep < 0.0005, `kare başına en fazla ${maxStep}`);
    assert.ok(maxX > 50, 'yatay kayma da var');
    // Geçiş (2 sn) k*S-2 … k*S arası; ortası k*S-1: hareket orada tepe yapar (hız ~0)
    for (const k of [1, 2, 3]) {
        const mid = (k * S - 1) * FPS;
        assert.ok(Math.abs(zAt(mid + 1) - zAt(mid - 1)) < 1e-5, `geçiş ${k}`);
    }
    assert.ok(zAt((S - 1) * FPS) > 1.079 && zAt((2 * S - 1) * FPS) < 1.001, 'bir fotoğraf yakınlaşır, sonraki uzaklaşır');
});

for (const [ad, hareket] of [['her karede', kenBurnsFilter(40)], ['yayındaki gibi 3 karede bir', /(framerate=fps=25\/3.*),realtime/.exec(liveFilter({ seconds: 40 }))[1]]]) test(`Ken Burns titremez (${ad}): FFmpeg çıktısında bir nokta kareden kareye düzgün kayar (piksel altı)`, (t) => {
    const { spawnSync } = require('child_process');
    if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('FFmpeg yok');
    // Gri zemin, yumuşak beyaz nokta. zoompan'da bu nokta konum yuvarlamasıyla ~1 piksel ileri geri sıçrıyordu.
    const W = 640, H = 360, N = 300, cx0 = 200, cy0 = 120;
    const img = Buffer.alloc(W * H, 40);
    for (let y = cy0 - 10; y <= cy0 + 10; y++) for (let x = cx0 - 10; x <= cx0 + 10; x++) {
        img[y * W + x] = 40 + Math.round(215 * Math.exp(-((x - cx0) ** 2 + (y - cy0) ** 2) / 18));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
    try {
        const pgm = path.join(dir, 'nokta.pgm');
        fs.writeFileSync(pgm, Buffer.concat([Buffer.from(`P5\n${W} ${H}\n255\n`), img]));
        const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-loop', '1', '-r', String(FPS), '-i', pgm,
            '-vf', `${hareket},format=gray`, '-frames:v', String(N), '-f', 'rawvideo', '-'], { maxBuffer: W * H * N + 1e6 });
        assert.strictEqual(r.status, 0, String(r.stderr));
        const pos = [];
        for (let f = 0, cx = cx0, cy = cy0; f < N; f++) {
            let sx = 0, sy = 0, s = 0;
            for (let y = Math.round(cy) - 20; y <= Math.round(cy) + 20; y++) for (let x = Math.round(cx) - 20; x <= Math.round(cx) + 20; x++) {
                const v = Math.max(0, r.stdout[f * W * H + y * W + x] - 50);
                sx += v * x; sy += v * y; s += v;
            }
            cx = sx / s; cy = sy / s; pos.push([cx, cy]);
        }
        let maxAcc = 0;
        for (let f = 2; f < N; f++) {
            maxAcc = Math.max(maxAcc, Math.hypot(pos[f][0] - 2 * pos[f - 1][0] + pos[f - 2][0], pos[f][1] - 2 * pos[f - 1][1] + pos[f - 2][1]));
        }
        assert.ok(Math.hypot(pos[N - 1][0] - cx0, pos[N - 1][1] - cy0) > 1, 'nokta hareket eder');
        assert.ok(maxAcc < 0.05, `kareden kareye sıçrama ${maxAcc.toFixed(3)} piksel`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('fotoğraf süresi: 10–600 sn, çift sayı (geçişler 2 sn), varsayılan 40', () => {
    assert.strictEqual(photoSeconds(undefined), 40);
    assert.strictEqual(photoSeconds('x'), 40);
    assert.strictEqual(photoSeconds(41), 42);
    assert.strictEqual(photoSeconds(30), 30);
    assert.strictEqual(photoSeconds(3), 10);
    assert.strictEqual(photoSeconds(5000), 600);
});

test('yazı tipi: Windows\'ta Segoe UI, yoksa Arial; hiçbiri yoksa null', () => {
    const win = process.env.WINDIR || 'C:/Windows';
    const has = (set) => (p) => set.has(p);
    const seg = findFonts(has(new Set([`${win}/Fonts/segoeuil.ttf`, `${win}/Fonts/segoeui.ttf`, `${win}/Fonts/seguisb.ttf`])), 'win32');
    assert.strictEqual(seg.light, `${win}/Fonts/segoeuil.ttf`);
    const arial = findFonts(has(new Set([`${win}/Fonts/arial.ttf`])), 'win32');
    assert.deepStrictEqual(arial, { light: `${win}/Fonts/arial.ttf`, regular: `${win}/Fonts/arial.ttf`, bold: `${win}/Fonts/arial.ttf`, symbol: null });
    assert.strictEqual(findFonts(() => false, 'linux'), null);
    const lib = '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
    assert.deepStrictEqual(findFonts(has(new Set([lib])), 'linux'), { light: lib, regular: lib, bold: lib, symbol: null });
    const arch = '/usr/share/fonts/TTF/DejaVuSans.ttf';
    assert.deepStrictEqual(findFonts(has(new Set([arch, lib])), 'linux'), { light: arch, regular: arch, bold: arch, symbol: arch });
});

/** Ekran yazısı dosyası: sabit boydadır, sonu sıfır baytla doldurulur (FFmpeg yazıyı ilk sıfırda bitirir) */
const readText = (f) => fs.readFileSync(f, 'utf8').replace(/\0+$/, '');

const isLive = (c) => c.args[c.args.length - 1] === 'live.m3u8';

/** Sahte FFmpeg: kare işinde çıktı dosyasını yazar; canlı yayında çalışma klasörüne liste yazar */
function fakeFfmpeg(calls) {
    return (cmd, args, opts = {}) => {
        const p = new EventEmitter();
        p.stderr = new EventEmitter();
        p.pid = 1000 + calls.length;
        p.exitCode = null;
        calls.push({ args, opts, proc: p });
        if (args[args.length - 1] === 'live.m3u8') {
            fs.writeFileSync(path.join(opts.cwd, 'live.m3u8'), '#EXTM3U\n#EXTINF:2,\nseg_00000.ts\n#EXTINF:2,\nseg_00001.ts\n');
            fs.writeFileSync(path.join(opts.cwd, 'seg_00000.ts'), 'x');
        } else {
            fs.writeFileSync(args[args.length - 1], 'jpg');
            setImmediate(() => p.emit('close', 0));
        }
        return p;
    };
}

function setup(t, { photos = [], city = 'İzmir', fetchJson, cityPhotos, cityOn, conf = {}, feeds, spawn, quakes, more = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-bosta-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const calls = [], played = [], killed = [];
    let now = 1_000_000;
    const playback = new PlaybackService({ now: () => now });
    const amb = new AmbientScreen({
        workDir: dir,
        photos: () => photos,
        tv: { play: async (ip, url) => { played.push({ ip, url }); }, localIpFor: () => '192.168.1.10' },
        playback, port: 3999,
        config: { get: (k) => ({ ambientCity: city, ambientSeconds: 30, ambientCityPhotos: cityOn, ...conf })[k] },
        feeds,
        quakes,
        restartMs: 1,
        cityPhotos,
        info: async () => ['Yeni bölüm: Dizi 2. sezon 3. bölüm'],
        fetchJson: fetchJson || (async (url) => url.includes('geocoding')
            ? { results: [{ name: 'İzmir', latitude: 38.4, longitude: 27.1 }] }
            : { current: { temperature_2m: 18.6, weather_code: 2 }, daily: { temperature_2m_max: [21.2], temperature_2m_min: [11.7] } }),
        spawn: spawn ? spawn(fakeFfmpeg(calls), calls) : fakeFfmpeg(calls),
        // Gerçekteki gibi: süreç biraz sonra kapanır
        kill: (proc) => { killed.push(proc.pid); setTimeout(() => proc.emit('close', null), 20); },
        now: () => now,
        logger: { info() { }, warn() { }, success() { } },
        ...more
    });
    t.after(() => { amb.stop('test', { silent: true }); process.removeListener('exit', amb._onExit); });
    return { dir, amb, playback, calls, played, killed, advance: (ms) => { now += ms; } };
}

test('boşta ekran açılır: TV yayını alır, oynatma "Boşta ekran" olur, yazılar yazılır', async (t) => {
    const { dir, amb, playback, calls, played } = setup(t);
    const st = await amb.start('192.168.1.52');
    assert.strictEqual(st.active, true);
    assert.deepStrictEqual(played, [{ ip: '192.168.1.52', url: 'http://192.168.1.10:3999/ambient/live.m3u8' }]);
    assert.strictEqual(playback.current.ambient, true);
    assert.strictEqual(playback.current.title, 'Boşta ekran');
    assert.strictEqual(playback.current.seekable, false);
    const live = (n) => readText(path.join(amb.liveDir, n));
    assert.strictEqual(live('temp.txt'), '19°');
    assert.strictEqual(live('sky.txt'), 'Parçalı bulutlu');
    assert.strictEqual(live('place.txt'), 'İzmir  ·  21° / 12°');
    assert.strictEqual(live('info.txt'), 'Yeni bölüm: Dizi 2. sezon 3. bölüm');
    assert.match(live('clock.txt'), /^\d\d:\d\d$/);
    // Fotoğraf yok: 6 renk geçişi (her biri 2 iş: ham + yerleştirme) + canlı yayın
    assert.strictEqual(calls.filter(c => !isLive(c)).length, 12);
    assert.strictEqual(calls.filter(isLive).length, 1);
    assert.strictEqual(live('list.txt').match(/^file /gm).length, 7);
    assert.strictEqual(amb.file('live.m3u8'), path.join(amb.liveDir, 'live.m3u8'));
    assert.strictEqual(path.dirname(amb.liveDir), dir);
    assert.strictEqual(amb.file('../config.json'), null);
    assert.strictEqual(amb.file('list.txt'), null);
});

test('internet cevap vermese de ekran açılır; yazılar gelince eklenir, bu sırada ikinci yenileme başlamaz', async (t) => {
    let answer, asked = 0;
    const { amb, played } = setup(t, { more: { textWaitMs: 30 }, fetchJson: () => { asked++; return new Promise(r => { answer = r; }); } });
    await amb.start('192.168.1.52');
    assert.strictEqual(played.length, 1);
    const live = (n) => readText(path.join(amb.liveDir, n));
    for (const n of ['icon', 'temp', 'sky', 'place', 'prayer', 'info', 'clock', 'date', 'quake', 'quake2']) assert.ok(fs.existsSync(path.join(amb.liveDir, `${n}.txt`)), n);
    assert.strictEqual(live('temp.txt'), ' ');
    amb.hit(); await amb.tick();
    assert.strictEqual(asked, 1);
    answer({ results: [] });
    for (let i = 0; i < 50 && amb.refreshing; i++) await new Promise(r => setTimeout(r, 10));
    assert.match(live('info.txt'), /Yeni bölüm/);
    assert.strictEqual(amb.refreshing, false);
});

test('NVIDIA açılamazsa aynı açılışta işlemciyle denenir ve öyle kalır; kart yoksa hiç denenmez', async (t) => {
    const enc = (c) => c.args[c.args.indexOf('-c:v') + 1];
    const { amb, calls, played } = setup(t, {
        more: { gpu: () => true },
        spawn: (fake, list) => (cmd, args, opts) => {
            if (!args.includes('h264_nvenc')) return fake(cmd, args, opts);
            const p = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: 5, exitCode: null });
            list.push({ args, opts, proc: p });
            setImmediate(() => { p.stderr.emit('data', 'No capable devices found'); p.emit('close', 1); });
            return p;
        }
    });
    await amb.start('192.168.1.52');
    assert.deepStrictEqual(calls.filter(isLive).map(enc), ['h264_nvenc', 'libx264']);
    assert.strictEqual(played.length, 1);
    await amb.start('192.168.1.52');
    assert.deepStrictEqual(calls.filter(isLive).map(enc), ['h264_nvenc', 'libx264', 'libx264']);

    const ok = setup(t, { more: { gpu: () => true } });
    await ok.amb.start('192.168.1.52');
    assert.deepStrictEqual(ok.calls.filter(isLive).map(enc), ['h264_nvenc']);
    const none = setup(t);
    await none.amb.start('192.168.1.52');
    assert.deepStrictEqual(none.calls.filter(isLive).map(enc), ['libx264']);
});

test('TV başka bir şeye geçince (istek gelmeyince) yayın kapanır', async (t) => {
    const { amb, playback, killed, advance } = setup(t);
    await amb.start('192.168.1.52');
    advance(20000); amb.hit();
    advance(25000); await amb.tick();
    assert.strictEqual(amb.active, true, 'TV hâlâ istiyor');
    advance(31000); await amb.tick();
    assert.strictEqual(amb.active, false);
    assert.strictEqual(killed.length, 1);
    assert.strictEqual(playback.current, null);
});

test('başka video açılınca ya da kumandadan durdurulunca FFmpeg kapanır', async (t) => {
    const { amb, playback, killed } = setup(t);
    await amb.start('192.168.1.52');
    playback.start({ title: 'Film', videoUrl: 'http://x/f.m3u8', tvIp: '192.168.1.52' });
    assert.strictEqual(amb.active, false);
    assert.strictEqual(killed.length, 1);
    assert.strictEqual(playback.current.title, 'Film', 'yeni film durdurulmaz');

    await amb.start('192.168.1.52');
    playback.applyKey('stop');
    assert.strictEqual(amb.active, false);
    assert.strictEqual(killed.length, 2);
});

test('fotoğraflar bir kez hazırlanır (önbellek); hava durumu alınamazsa boş kalır', async (t) => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-foto-'));
    t.after(() => fs.rmSync(src, { recursive: true, force: true }));
    const photos = ['a.jpg', 'b.png'].map(n => { const p = path.join(src, n); fs.writeFileSync(p, n); return p; });
    const { amb, calls, advance } = setup(t, { photos, fetchJson: async () => { throw new Error('internet yok'); } });
    await amb.start('192.168.1.52');
    assert.strictEqual(calls.filter(c => !isLive(c)).length, 2);
    assert.strictEqual(readText(path.join(amb.liveDir, 'temp.txt')), ' ');
    assert.match(fs.readFileSync(path.join(amb.liveDir, 'list.txt'), 'utf8'), /duration 30/);
    advance(1000);
    await amb.start('192.168.1.52');
    assert.strictEqual(calls.filter(c => !isLive(c)).length, 2, 'ikinci açılışta yeniden hazırlanmaz');
    // Kullanılmayan eski kare (silinmiş fotoğraf / eski hazırlama biçimi) silinir; kullanılanlar kalır
    const framesDir = path.dirname(fs.readFileSync(path.join(amb.liveDir, 'list.txt'), 'utf8').match(/file '([^']+)'/)[1]);
    fs.writeFileSync(path.join(framesDir, '0123456789abcdef.jpg'), 'eski');
    fs.writeFileSync(path.join(framesDir, '0123456789abcdef.txt'), 'eski künye');
    advance(1000);
    await amb.start('192.168.1.52');
    assert.ok(!fs.existsSync(path.join(framesDir, '0123456789abcdef.jpg')));
    assert.ok(!fs.existsSync(path.join(framesDir, '0123456789abcdef.txt')));
    assert.strictEqual(fs.readdirSync(framesDir).filter(n => /^[0-9a-f]{16}\.jpg$/.test(n)).length, 2);
    assert.strictEqual(calls.filter(c => !isLive(c)).length, 2);
});

test('açıkken yeniden başlatılınca eski FFmpeg kapanması beklenir; yeni klasör kullanılır, eskisi silinir', async (t) => {
    const { dir, amb, playback, killed, calls, advance } = setup(t);
    await amb.start('192.168.1.52');
    const first = amb.liveDir;
    // Eski klasör kilitli kalsa bile (Windows) yenisi açılabilsin: kilitli klasör sahte olarak bırakılır
    fs.mkdirSync(path.join(dir, 'canli'), { recursive: true });
    advance(1000);
    const st = await amb.start('192.168.1.52');
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.starting, false);
    assert.strictEqual(killed.length, 1, 'eski yayın kapatıldı');
    assert.notStrictEqual(amb.liveDir, first);
    assert.ok(!fs.existsSync(first), 'eski klasör silindi');
    assert.ok(!fs.existsSync(path.join(dir, 'canli')), 'eski sürümün klasörü de silindi');
    assert.strictEqual(calls.filter(isLive).length, 2);
    assert.strictEqual(playback.current.ambient, true);
});

test('şehrin fotoğrafları: kendi fotoğraflarınla karışır, künyesi kareye yazılır; kapatılınca kullanılmaz', async (t) => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-sehir-'));
    t.after(() => fs.rmSync(src, { recursive: true, force: true }));
    const mine = path.join(src, 'benim.jpg'), web = path.join(src, 'kopru.jpg');
    fs.writeFileSync(mine, 'a'); fs.writeFileSync(web, 'b');
    const asked = [];
    const cityPhotos = { get: async (c) => { asked.push(c); return [{ file: web, credit: 'Köprü  ·  Foto: Ayşe  ·  CC BY-SA 4.0  ·  Wikimedia Commons' }]; } };
    const { amb, calls } = setup(t, { photos: [mine], city: 'Çanakkale', cityPhotos });
    await amb.start('192.168.1.52');
    assert.deepStrictEqual(asked, ['Çanakkale']);
    const compose = calls.filter(c => !isLive(c));
    assert.strictEqual(compose.length, 2);
    const withCredit = compose.find(c => c.args.includes(web));
    const graph = withCredit.args[withCredit.args.indexOf('-filter_complex') + 1];
    assert.match(graph, /drawtext=fontfile=f_regular\.ttf:textfile=[0-9a-f]+\.txt/);
    const creditFile = path.join(withCredit.opts.cwd, /textfile=([0-9a-f]+\.txt)/.exec(graph)[1]);
    assert.strictEqual(fs.readFileSync(creditFile, 'utf8'), 'Köprü  ·  Foto: Ayşe  ·  CC BY-SA 4.0  ·  Wikimedia Commons');
    const own = compose.find(c => c.args.includes(mine));
    assert.ok(!/drawtext/.test(own.args[own.args.indexOf('-filter_complex') + 1]), 'kendi fotoğrafına künye yazılmaz');

    const off = setup(t, { photos: [mine], city: 'Çanakkale', cityPhotos, cityOn: false });
    await off.amb.start('192.168.1.52');
    assert.strictEqual(asked.length, 1, 'kapalıyken internete gidilmez');
});

test('hava: simge, ayrıntı satırı ve yaklaşan yağış', () => {
    assert.strictEqual(weatherIcon(0, true), '☀');
    assert.strictEqual(weatherIcon(0, false), '☾');
    assert.strictEqual(weatherIcon(61), '☂');
    assert.strictEqual(weatherIcon(65), '☔');
    assert.strictEqual(weatherIcon(73), '❄');
    assert.strictEqual(weatherIcon(95), '⛈');
    assert.strictEqual(weatherIcon(999), '');
    assert.strictEqual(weatherDetails({ city: 'Çanakkale', temp: 6, feels: 2, hi: 8, lo: 1, rain: 80 }), 'Çanakkale  ·  Hissedilen 2°  ·  8° / 1°  ·  Yağış %80');
    assert.strictEqual(weatherDetails({ city: 'Çanakkale', temp: 6, feels: 5, hi: null, lo: null, rain: 10 }), 'Çanakkale');
    const hourly = {
        time: ['2026-12-03T14:00', '2026-12-03T15:00', '2026-12-03T16:00', '2026-12-03T17:00'],
        precipitation_probability: [90, 20, 40, 80],
        weather_code: [61, 61, 3, 71]
    };
    // 14:00 geçmiş, 15:00 olasılık düşük, 16:00 yağış yok → 17:00 kar
    assert.strictEqual(upcomingPrecip(hourly, '2026-12-03T14:15', 3), 'Kar bekleniyor: saat 17:00 civarı (%80)');
    assert.strictEqual(upcomingPrecip(hourly, '2026-12-03T14:15', 61), '', 'şu an yağıyorsa söylenmez');
    assert.strictEqual(upcomingPrecip(null, '', 0), '');
});

test('yağmurlu hava ekranda büyük yazılır, rüzgar ve yaklaşan yağış eklenir', async (t) => {
    const { amb } = setup(t, {
        fetchJson: async (url) => url.includes('geocoding')
            ? { results: [{ name: 'Çanakkale', latitude: 40.1, longitude: 26.4 }] }
            : {
                current: { time: '2026-12-03T14:00', temperature_2m: 6.4, apparent_temperature: 1.6, weather_code: 3, is_day: 1, wind_speed_10m: 41 },
                daily: { temperature_2m_max: [8], temperature_2m_min: [1], precipitation_probability_max: [85] },
                hourly: { time: ['2026-12-03T14:00', '2026-12-03T16:00'], precipitation_probability: [10, 85], weather_code: [3, 63] }
            }
    });
    await amb.start('192.168.1.52');
    const live = (n) => readText(path.join(amb.liveDir, n));
    assert.strictEqual(live('temp.txt'), '6°');
    assert.strictEqual(live('sky.txt'), 'Kapalı · Rüzgarlı');
    assert.strictEqual(live('place.txt'), 'Çanakkale  ·  Hissedilen 2°  ·  8° / 1°  ·  Yağış %85');
    assert.strictEqual(live('info.txt'), 'Yağmur bekleniyor: saat 16:00 civarı (%85)');
    if (amb.hasSymbols) assert.strictEqual(live('icon.txt'), '☁');
    await amb.refreshTexts();
    assert.strictEqual(live('info.txt'), 'Yeni bölüm: Dizi 2. sezon 3. bölüm', 'sonra diğer bilgiler');
});

test('namaz vakti, döviz ve maç ekrana yazılır; eski ayarda radyo kalmışsa yok sayılır, ekran sessiz', async (t) => {
    const feeds = {
        prayer: async () => 'Akşam ezanına 1 sa 12 dk · 17:56',
        items: async (o) => [o.market ? 'Dolar 50,86 ₺' : '', o.team ? `Takım: ${o.team}` : ''].filter(Boolean)
    };
    const RADIO = 'http://radyo.example/yayin';
    const { amb, calls } = setup(t, { feeds, conf: { ambientRadio: { name: 'Süper FM', url: RADIO }, ambientTeam: 'Galatasaray' } });
    const live = (n) => readText(path.join(amb.liveDir, n));
    await amb.refreshWeather();
    const st = await amb.start('192.168.1.52');
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.radio, undefined);
    const lives = calls.filter(isLive);
    assert.strictEqual(lives.length, 1);
    assert.ok(!lives[0].args.includes(RADIO), 'radyo adresi FFmpeg\'e gitmez');
    assert.ok(!fs.existsSync(path.join(amb.liveDir, 'radio.txt')));
    assert.strictEqual(live('prayer.txt'), 'Akşam ezanına 1 sa 12 dk · 17:56');
    // Bilgi satırı: önce sunucunun bilgileri, sonra döviz ve maç
    const seen = [live('info.txt')];
    for (let i = 0; i < 3; i++) { await amb.refreshTexts(); seen.push(live('info.txt')); }
    assert.deepStrictEqual(seen.slice(0, 3), ['Yeni bölüm: Dizi 2. sezon 3. bölüm', 'Dolar 50,86 ₺', 'Takım: Galatasaray']);
});

test('ekran yazıları yerinde güncellenir: dosya hep aynı boyda, hiç silinmez / boşalmaz (FFmpeg okurken kapanmasın)', async (t) => {
    const { amb } = setup(t);
    await amb.start('192.168.1.52');
    const f = path.join(amb.liveDir, 'info.txt');
    const ino = fs.statSync(f).size;
    amb.writeText('info.txt', 'kısa');
    assert.strictEqual(fs.statSync(f).size, ino);
    amb.writeText('info.txt', 'ğ'.repeat(400));
    assert.strictEqual(fs.statSync(f).size, ino, 'uzun yazı kesilir');
    assert.strictEqual(readText(f), 'ğ'.repeat(160));
    amb.writeText('info.txt', '');
    assert.strictEqual(readText(f), ' ', 'boş yazı yerine boşluk');
    // Dolgu satır sonu olmamalı: FFmpeg her karede yüzlerce boş satır dizip yayını yarı hıza düşürüyordu
    assert.ok(!fs.readFileSync(f).includes(10), 'dosyada satır sonu yok');
    assert.deepStrictEqual(fs.readdirSync(amb.liveDir).filter(n => n.endsWith('.tmp')), []);
});

test('saat TV\'nin gecikme payıyla sunucunun saatinden; bilgisayar tıkansa da geri kalmaz', async (t) => {
    const { amb, advance } = setup(t);
    await amb.start('192.168.1.52');
    const at = (ms) => clockText(new Date(ms));
    const live = () => readText(path.join(amb.liveDir, 'clock.txt'));
    assert.strictEqual(live(), at(1_000_000 + 8000));
    advance(300_000);
    amb.writeClock();
    assert.strictEqual(live(), at(1_300_000 + 8000));
});

test('yağış olasılığı önümüzdeki saatlerden: sabah yağıp geçen yağmur akşam yazılmaz', () => {
    const h = { time: ['2026-12-22T08:00', '2026-12-22T15:00', '2026-12-22T16:00'], precipitation_probability: [90, 8, 13] };
    assert.strictEqual(rainChance(h, '2026-12-22T15:15'), 13);
    assert.strictEqual(rainChance({ time: [], precipitation_probability: [] }, '2026-12-22T15:15'), null);
    assert.strictEqual(rainChance(null, ''), null);
});

test('uzun bilgi satırı iki satıra bölünür, namaz vaktinin üstüne binmez', () => {
    const w = wrapText('Yeni bölüm: The Lord of the Rings: The Rings of Power 2. sezon 6. bölüm · 3 gün sonra çıkıyor').split('\n');
    assert.strictEqual(w.length, 2);
    assert.ok(w.every(l => l.length <= 54), w.join('|'));
    assert.strictEqual(wrapText('Dolar 51,44 ₺  ·  Euro 55,00 ₺'), 'Dolar 51,44 ₺ · Euro 55,00 ₺');
    const long = wrapText('kelime '.repeat(40)).split('\n');
    assert.strictEqual(long.length, 2);
    assert.ok(long[1].endsWith('…') && long[1].length <= 54);
    assert.ok(wrapText('a'.repeat(90)).length <= 54);
    assert.strictEqual(wrapText('aaaa · bbbb', 6), 'aaaa ·\nbbbb');
    assert.strictEqual(wrapText('aaaaaa · bbbb', 6), 'aaaaaa\nbbbb', 'ayraç satır başında kalmaz');
    assert.strictEqual(wrapText(undefined), '');
});

test('hava alınamayınca her 10 sn\'de bir yeniden sorulmaz; konum varsa namaz vakti yine görünür', async (t) => {
    let calls = 0;
    const { amb, advance } = setup(t, {
        feeds: { prayer: async () => 'Akşam ezanına 5 dk · 17:56', items: async () => [] },
        fetchJson: async (u) => { if (u.includes('geocoding')) return { results: [{ name: 'İzmir', latitude: 38.4, longitude: 27.1 }] }; calls++; throw new Error('HTTP 502'); }
    });
    await amb.start('192.168.1.52');
    for (let i = 0; i < 5; i++) { advance(10000); await amb.refreshTexts(); }
    assert.strictEqual(calls, 1);
    assert.strictEqual(readText(path.join(amb.liveDir, 'prayer.txt')), 'Akşam ezanına 5 dk · 17:56');
    advance(120000); await amb.refreshTexts();
    assert.strictEqual(calls, 2);
});

test('deprem uyarısı ekrana yazılır, bitince silinir; deneme uyarısı "DENEME" der ve 1 dk sürer', async (t) => {
    let alert = { title: 'DEPREM 4,6', detail: 'Gökçeada (Çanakkale)  ·  44 km batıda' };
    const { amb, advance } = setup(t, { quakes: { alert: () => alert, line: () => 'Son deprem: 3,1' } });
    assert.strictEqual(amb.demoQuake(), false, 'ekran kapalıyken deneme yok');
    await amb.start('192.168.1.52');
    const live = (n) => readText(path.join(amb.liveDir, n));
    assert.strictEqual(live('quake.txt'), 'DEPREM 4,6');
    assert.strictEqual(live('quake2.txt'), 'Gökçeada (Çanakkale) · 44 km batıda');
    alert = null;
    await amb.refreshTexts();
    assert.strictEqual(live('quake.txt'), ' ');
    assert.strictEqual(live('info.txt'), 'Son deprem: 3,1');
    assert.strictEqual(amb.demoQuake(), true);
    assert.match(live('quake.txt'), /^DENEME/);
    advance(61000); await amb.refreshTexts();
    assert.strictEqual(live('quake.txt'), ' ');
});

test('FFmpeg kendiliğinden kapanırsa TV izlerken yeniden açılır (en fazla 3); TV gitmişse açılmaz', async (t) => {
    const { amb, calls, played, advance } = setup(t);
    const crash = async () => { calls.filter(isLive).at(-1).proc.emit('close', 1); await new Promise(r => setTimeout(r, 60)); await amb.starting; };
    await amb.start('192.168.1.52');
    for (let i = 1; i <= 3; i++) { advance(1000); await crash(); assert.strictEqual(amb.active, true, `${i}. kez`); }
    assert.strictEqual(played.length, 4);
    advance(1000); await crash();
    assert.strictEqual(amb.active, false, 'dördüncüde bırakılır');
    advance(700000);
    await amb.start('192.168.1.52');
    advance(40000); await crash();
    assert.strictEqual(amb.active, false, 'TV başka şeye geçmiş');
});

test('yetim yayın: yalnız bu klasörün etiketini taşıyan FFmpeg kapatılır; ekran açıkken dokunulmaz', async (t) => {
    const { dir, amb, calls } = setup(t);
    const asked = [];
    const exec = (cmd, args, o, cb) => { asked.push([cmd, args.join(' ')]); cb(null, '4242\r\n'); };
    fs.mkdirSync(path.join(dir, 'canli-123'));
    assert.strictEqual(await amb.killOrphans({ exec, platform: 'win32' }), 1);
    assert.ok(asked[0][1].includes(amb.tag) && asked[0][1].includes("Name='ffmpeg.exe'"));
    assert.ok(!fs.existsSync(path.join(dir, 'canli-123')), 'eski klasör silindi');
    await amb.start('192.168.1.52');
    assert.ok(calls.find(isLive).args.includes(`comment=${amb.tag}`), 'yayın etiketli başlar');
    assert.strictEqual(await amb.killOrphans({ exec, platform: 'win32' }), 0);
    assert.strictEqual(asked.length, 1);
});

test('karekod: kumandanın adresi ekrana konur; kapalıysa ya da ağ yoksa konmaz', async (t) => {
    const { amb, calls } = setup(t);
    await amb.start('192.168.1.52');
    const live = calls.find(isLive);
    const graph = JSON.stringify(live.args || live);
    assert.ok(graph.includes('movie=qr.pgm'), 'yayında karekod var');
    const pgm = fs.readFileSync(path.join(amb.liveDir, 'qr.pgm'));
    assert.deepStrictEqual(pgm, require('../src/QrCode').toPgm('http://192.168.1.10:3999/#kumanda', 264).buffer);
    assert.strictEqual(amb.file('qr.pgm'), null, 'TV klasöründen indirilemez');
    assert.strictEqual(amb.writeQr(amb.liveDir, '127.0.0.1'), null);
    assert.ok(!liveFilter().includes('qr'), 'karekodsuz yayın eskisi gibi');

    amb.guests = { active: true, url: (ip, port) => `http://${ip}:${port}/misafir?k=${'a'.repeat(22)}` };
    assert.ok(amb.writeQr(amb.liveDir, '192.168.100.100').size <= 264, 'misafir adresi de sığar');
    assert.strictEqual(fs.readFileSync(path.join(amb.liveDir, 'qr.txt'), 'utf8'), 'Misafir kumandası');

    const off = setup(t, { conf: { ambientQr: false } });
    await off.amb.start('192.168.1.52');
    assert.ok(!fs.existsSync(path.join(off.amb.liveDir, 'qr.pgm')));
    assert.ok(!JSON.stringify(off.calls.find(isLive)).includes('qr.pgm'));
});
