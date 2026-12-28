/**
 * Kulaklıkla dinle (PhoneAudio + uçları) ve yeni bölümler (Recommender.newEpisodes).
 * TV'ye bir şey gönderilmez; TMDB sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { spawnSync, execFileSync } = require('child_process');
const { PhoneAudio, buildArgs } = require('../src/PhoneAudio');
const { PlaybackService } = require('../src/services/PlaybackService');
const { PlaybackRoutes } = require('../src/routes/PlaybackRoutes');
const { AppContext } = require('../src/core/AppContext');
const { Recommender } = require('../src/Recommender');

const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const at = (a, k) => a[a.indexOf(k) + 1];

test('kulaklık: FFmpeg ayarları (dosya, ses dili, ayrı ses listesi kayması, site başlıkları)', () => {
    let a = buildArgs({ input: 'C:/film.mkv' }, 12.5);
    assert.equal(at(a, '-ss'), '12.500');
    assert.equal(at(a, '-i'), 'C:/film.mkv');
    assert.equal(at(a, '-map'), '0:a:0?');
    assert.equal(at(a, '-c:a'), 'libmp3lame');
    assert.equal(a.at(-1), 'pipe:1');
    assert.ok(!a.includes('-headers'));
    assert.equal(at(buildArgs({ input: 'C:/film.mkv', audioIndex: 2 }, 0), '-map'), '0:a:2?');
    // Ses ayrı listede ve TV'ye giden yayında 0,6 sn kaydırılmış: TV'deki 100. sn sesin 99,4. sn'si
    a = buildArgs({ input: 'https://cdn/v.m3u8', audio: 'https://cdn/a.m3u8', audioOffset: 0.6, referer: 'https://site/film' }, 100);
    assert.equal(at(a, '-ss'), '99.400');
    assert.equal(at(a, '-i'), 'https://cdn/a.m3u8');
    assert.match(at(a, '-headers'), /Referer: https:\/\/site\/film/);
    assert.equal(at(a, '-map'), '0:a:0?');
    assert.equal(at(buildArgs({ input: 'x', audio: 'y', audioOffset: 5 }, 2), '-ss'), '0.000'); // eksiye düşmez
});

test('kulaklık: ses kaynağı sadece sarılabilen videoda ve sadece o oynatmaya ait', () => {
    let clock = 1000;
    const p = new PlaybackService({ now: () => clock });
    p.start({ title: 'Canlı', seekable: false }, { audioSource: { input: 'https://k/1.ts' } });
    assert.equal(p.phoneAudioSource(), null);
    assert.equal(p.view().phoneAudio, false);
    const pb = p.start({ title: 'Film', seekable: true, startOffset: 30 }, { audioSource: { input: 'C:/f.mkv' } });
    assert.deepEqual(p.phoneAudioSource(), { input: 'C:/f.mkv', startedAt: pb.startedAt });
    assert.equal(p.view().phoneAudio, true);
    clock += 1;
    p.start({ title: 'Başka', seekable: true });
    assert.equal(p.phoneAudioSource(), null);
    p.start({ title: 'Film', seekable: true }, { audioSource: { input: 'C:/f.mkv' } });
    p.stop();
    assert.equal(p.audioSource, null);
});

test('kulaklık: uçlar (konum, ses akışı, eski oynatma, canlı yayın) ve gerçek ses', { timeout: 60000 }, async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('FFmpeg yok');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phones-'));
    // FFmpeg kapanırken dosyayı kısa süre tutabilir (Windows)
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    const film = path.join(dir, 'film.mkv');
    execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=25:d=8', '-f', 'lavfi', '-i', 'sine=f=440:d=8',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', film]);
    let clock = 5000;
    const playback = new PlaybackService({ now: () => clock });
    const phoneAudio = new PhoneAudio({ logger: quiet, max: 1 });
    const ctx = new AppContext({ config: { get: () => undefined }, logger: quiet, errors: {
        sendError: (res, st, m, x = {}) => res.status(st).json({ success: false, error: m, code: x.code }),
        handleError: (res, e) => res.status(500).json({ success: false, error: e.message }),
        explainError: (e) => ({ message: e.message }), contextOf: () => ''
    } });
    ctx.register('playback', playback);
    ctx.register('phoneAudio', phoneAudio);
    const app = express();
    new PlaybackRoutes(ctx).mount(app);
    const srv = http.createServer(app);
    srv.keepAliveTimeout = 60000;   // yüklü bilgisayarda istekler arası 5 sn'yi geçince bağlantı kopmasın
    await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
    t.after(() => { srv.closeAllConnections(); srv.close(); });
    const b = `http://127.0.0.1:${srv.address().port}`;

    // Oynayan yok
    assert.deepEqual(await (await fetch(`${b}/api/phone-audio/pos`)).json(), { success: true, available: false });
    assert.equal((await fetch(`${b}/api/phone-audio?t=0`)).status, 409);

    const pb = playback.start({ title: 'Film', seekable: true, startOffset: 2, duration: 8 }, { audioSource: { input: film } });
    clock += 1500;
    const pos = await (await fetch(`${b}/api/phone-audio/pos`)).json();
    assert.deepEqual(pos, { success: true, available: true, k: pb.startedAt, title: 'Film', pos: 3.5, playing: true, duration: 8 });
    playback.pause();
    assert.equal((await (await fetch(`${b}/api/phone-audio/pos`)).json()).playing, false);
    // Başka oynatmanın sesi istenirse
    assert.equal((await (await fetch(`${b}/api/phone-audio?t=1&k=123`)).json()).code, 'PHONE_AUDIO_STALE');
    assert.equal((await fetch(`${b}/api/phone-audio?t=9&k=${pb.startedAt}`)).status, 416); // filmin sonundan sonra

    // 3. saniyeden ses: ~5 sn MP3
    const r = await fetch(`${b}/api/phone-audio?t=3&k=${pb.startedAt}`);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    const mp3 = path.join(dir, 'out.mp3');
    fs.writeFileSync(mp3, Buffer.from(await r.arrayBuffer()));
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,channels', '-of', 'json', mp3], { encoding: 'utf8' });
    const info = JSON.parse(probe.stdout);
    assert.equal(info.streams[0].codec_name, 'mp3');
    assert.equal(info.streams[0].channels, 2);
    assert.ok(Math.abs(Number(info.format.duration) - 5) < 0.3, `süre ${info.format.duration}`);
    assert.equal(phoneAudio.active.size, 0);

    // Telefon bağlantıyı kesince FFmpeg kapanır; yeni dinleyici gelince (en fazla 1) eskisi kapanır
    const ac = new AbortController();
    const r1 = await fetch(`${b}/api/phone-audio?t=0`, { signal: ac.signal });
    await r1.body.getReader().read();
    ac.abort();
    for (let i = 0; i < 100 && (phoneAudio.active.size || phoneAudio.running); i++) await new Promise(ok => setTimeout(ok, 50));
    assert.equal(phoneAudio.active.size, 0);
    assert.equal(phoneAudio.running, 0); // FFmpeg gerçekten kapandı

    // Canlı yayın: dinlenemez
    playback.start({ title: 'Kanal', seekable: false }, { audioSource: { input: film } });
    assert.equal((await (await fetch(`${b}/api/phone-audio/pos`)).json()).available, false);
});

test('yeni bölümler: takip edilen dizide çıkan ve bu hafta çıkacak bölümler; geride kalan dizi ve eski bölüm yok', async () => {
    const shows = {
        1: { last: { season: 2, episode: 6, airDate: '2026-12-01', name: 'Altı' }, next: { season: 2, episode: 7, airDate: '2026-12-08', name: '' } },
        2: { last: { season: 5, episode: 1, airDate: '2026-11-30', name: '' }, next: null },            // sende 2. sezon: takip etmiyorsun
        3: { last: { season: 1, episode: 8, airDate: '2026-10-01', name: '' }, next: null },            // çok eski
        4: { last: { season: 3, episode: 4, airDate: '2026-11-28', name: '' }, next: { season: 3, episode: 5, airDate: '2026-12-04', name: '' } }, // sende son bölüm var
        5: { last: { season: 1, episode: 2, airDate: '2026-11-25', name: '' }, next: null }             // siteden izlenen dizi
    };
    const calls = [];
    const tmdb = {
        configured: () => true,
        airing: async (id) => { calls.push(id); return { id, title: `Dizi ${id}`, poster: `p${id}`, backdrop: '', status: 'Returning Series', ...shows[id] }; },
        match: async () => null
    };
    const rec = new Recommender({ tmdb, watchFile: null });
    const lib = (id, season, episode, started = true) => ({ kind: 'tv', tmdb: { type: 'tv', id }, started, latest: { season, episode }, activeAt: 1 });
    rec.library = async () => ({ items: [lib(1, 2, 5), lib(2, 2, 3), lib(3, 1, 7), lib(4, 3, 4), lib(9, 1, 1, false), { kind: 'movie', tmdb: { type: 'movie', id: 1 } }] });
    rec.watched.set('https://site/izle/5', { key: 'https://site/izle/5', title: 'Dizi Beş S01E01', at: Date.now(), tmdb: { type: 'tv', id: 5 } });
    const { items } = await rec.newEpisodes({ today: '2026-12-02' });
    assert.ok(!calls.includes(9)); // başlanmamış dizi sorulmaz
    assert.deepEqual(items.map(i => [i.tmdb.id, i.state, i.season, i.episode, i.days]), [
        [1, 'aired', 2, 6, -1],
        [5, 'aired', 1, 2, -7],
        [4, 'soon', 3, 5, 2]
    ]);
    assert.deepEqual(items[0].have, { season: 2, episode: 5 });
    assert.equal(items[0].key, 'tv:1:2x6');
    // TMDB anahtarı yoksa boş
    assert.deepEqual(await new Recommender({ tmdb: { configured: () => false }, watchFile: null }).newEpisodes(), { items: [] });
});
