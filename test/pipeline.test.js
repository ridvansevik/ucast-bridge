/**
 * CastPipeline (gönderme hattı): adımların sırası, altyazı, bekleme ekranı, uzun adres, oynatma durumu.
 * Kaynak çözücüler, TV, yt-dlp ve FFmpeg sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CastPipeline } = require('../src/services/CastPipeline');

const quiet = { info() {}, warn() {}, error() {}, success() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-pipe-'));
const FILM = path.join(tmp, 'film.mkv');
const SRT = path.join(tmp, 'film.srt');
const LOADING = path.join(tmp, 'loading.mp4');
fs.writeFileSync(FILM, 'x');
fs.writeFileSync(SRT, '1\n00:00:01,000 --> 00:00:02,000\nMerhaba\n');
fs.writeFileSync(LOADING, 'x');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Varsayılan istek (CastService.normalize çıktısı biçiminde) */
const req = (o = {}) => ({
    videoUrl: FILM, subtitleUrl: undefined, subtitleTrack: undefined, subSize: undefined, subStyle: 'outline', dialogBoost: false, audioDelay: 0,
    audioIndex: undefined, subDelay: 0, encoder: 'cpu', startTime: 0, duration: undefined, title: undefined, tvIp: '', useFfmpeg: false,
    quality: '720p', preset: 'superfast', referer: undefined, mode: 'pipe', streamType: undefined, audioLang: '', audioUrl: '', subRate: 1,
    subtitleData: '', browserHeaders: null, fromBrowser: false, resumedFrom: 0, castRequest: { videoUrl: o.videoUrl || FILM }, ...o
});

function mk(over = {}, resolveImpl) {
    const log = { plays: [], started: null, opts: null, jobs: [], picked: [], vodStops: 0, slept: [], headers: null, prepared: null };
    const resolver = (kind) => ({
        async resolve(job) {
            log.picked.push(kind); log.jobs.push({ ...job });
            if (resolveImpl) return resolveImpl(job, kind);
            job.videoUrl = 'http://10.0.0.2:3999/proxy/stream.ts'; job.seekable = true; job.duration = 600;
        }
    });
    let clock = 1000;
    const env = {
        tv: {
            chooseTarget: async (ip) => ip || '10.0.0.9',
            localIpFor: () => '10.0.0.2',
            play: async (ip, url, title, opts) => { log.plays.push({ ip, url, title, opts }); clock += 1000; }
        },
        playback: { start: (info, opts) => { log.started = info; log.opts = opts; }, view: () => ({ title: log.started && log.started.title }) },
        vod: { stop: () => { log.vodStops++; } },
        sources: { media: resolver('media'), page: resolver('page'), direct: resolver('direct') },
        mediaExtractor: { supports: (u) => /youtube\.com/.test(u), ytDlpPath: FILM, resolve: async () => { throw new Error('ERROR: tanınmadı'); } },
        videoSniffer: { needsSniffing: async (u) => /sayfa/.test(u) },
        config: { get: (k) => (k === 'subtitleSize' ? 'normal' : undefined) },
        logger: quiet, port: 3999,
        qualityParams: (q) => ({ targetHeight: q === '1080p' ? 1080 : 720, maxrate: 'm', bufsize: 'b' }),
        localFileUrl: (ip, f) => `http://${ip}:3999/file/${path.basename(f)}`,
        MediaHeaders: { set: (h) => { log.headers = h; return Object.keys(h).length; }, merge: (h) => h },
        MediaInfo: { probe: async () => ({ subtitles: [{ codec: 'subrip' }, { codec: 'hdmv_pgs_subtitle', image: true }] }), extractTextSubtitle: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nGömülü\n') },
        SubtitlePrep: { prepare: (buf, dir) => { log.prepared = { text: buf.toString(), dir }; return { path: path.join(dir, 'temp_subtitle_x.srt'), cues: 1, format: 'srt', encoding: 'utf-8' }; } },
        SubSync: { rescaleFile: (f, r) => { log.rescaled = r; } },
        workDir: tmp, loadingVideo: LOADING, downCache: new Map(),
        afterPlay: () => { log.afterPlay = true; },
        now: () => clock, sleep: async (ms) => { log.slept.push(ms); },
        fetch: async () => ({ ok: true, arrayBuffer: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nİnternet\n') }),
        ...over
    };
    return { pipe: new CastPipeline(env), log, env };
}

test('deliver: dosya → doğrudan kaynak, TV\'ye gönderilir, oynatma durumu başlar', async () => {
    const { pipe, log } = mk();
    const r = await pipe.deliver(req({ title: 'Film', castRequest: { videoUrl: FILM, audioIndex: '1' } }));
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.device, '10.0.0.9');
    assert.deepStrictEqual(log.picked, ['direct']);
    assert.strictEqual(log.jobs[0].isLocalFile, true);
    assert.strictEqual(log.jobs[0].subSize, 'normal'); // ayardan
    assert.strictEqual(log.plays.length, 1); // bekleme ekranı yok (pipe modu)
    assert.deepStrictEqual([log.plays[0].ip, log.plays[0].url, log.plays[0].opts.downUrl], ['10.0.0.9', 'http://10.0.0.2:3999/proxy/stream.ts', null]);
    assert.strictEqual(log.vodStops, 1); // film VOD değil: önceki film oturumu kapanır
    assert.ok(log.afterPlay);
    const st = log.started;
    assert.deepStrictEqual([st.resumeKey, st.sourceUrl, st.duration, st.seekable, st.tvIp, st.title], [FILM, FILM, 600, true, '10.0.0.9', 'Film']);
    assert.deepStrictEqual(st.tracks, { audioIndex: 1, subtitleUrl: null, subtitleTrack: null });
    assert.deepStrictEqual(log.opts.lastCast, { videoUrl: FILM, audioIndex: '1', tvIp: '10.0.0.9' });
    assert.strictEqual(log.opts.recordSource, null);
});

test('deliver: girdi hataları, TV yayını (broadcast) uyarısı', async () => {
    await assert.rejects(mk().pipe.deliver(req({ videoUrl: '' })), (e) => e.code === 'MISSING_INPUT' && e.status === 400);
    await assert.rejects(mk().pipe.deliver(req({ videoUrl: path.join(tmp, 'yok.mkv') })), (e) => e.code === 'FILE_NOT_FOUND' && e.status === 404);
    const { pipe, log } = mk({ tv: { chooseTarget: async () => '255.255.255.255', localIpFor: () => '10.0.0.2', play: async (ip, url) => log.plays.push({ ip, url }) } });
    const r = await pipe.deliver(req());
    assert.match(r.warnings[0], /tüm cihazlara/);
    assert.strictEqual(r.device, 'Ağdaki Tüm TV\'ler (Broadcast)');
});

test('deliver: kaynak türü seçimi, yt-dlp ön çözümü, localhost adresi, tarayıcı başlıkları', async () => {
    let m = mk();
    await m.pipe.deliver(req({ videoUrl: 'https://www.youtube.com/watch?v=x' }));
    assert.deepStrictEqual(m.log.picked, ['media']);

    // Sayfa: yt-dlp tanımazsa görünmez tarayıcı; bekleme ekranı gönderilir, sonra 4 sn dolana kadar beklenir
    m = mk();
    await m.pipe.deliver(req({ videoUrl: 'https://site/sayfa/1' }));
    assert.deepStrictEqual(m.log.picked, ['page']);
    assert.strictEqual(m.log.plays[0].title, 'SunGate Cast - Yükleniyor...');
    assert.deepStrictEqual(m.log.slept, [4000]); // sahte saat bekleme ekranından sonra ilerlemedi

    // Sayfa: yt-dlp tanırsa site gibi çözülür (akışlar işe eklenir)
    m = mk({ mediaExtractor: { supports: () => false, ytDlpPath: FILM, resolve: async () => ({ video: 'https://cdn/v.mp4' }) } });
    await m.pipe.deliver(req({ videoUrl: 'https://site/sayfa/2' }));
    assert.deepStrictEqual(m.log.picked, ['media']);
    assert.deepStrictEqual(m.log.jobs[0].preStreams, { video: 'https://cdn/v.mp4' });

    // Torrent akışı / bilinen tür taranmaz; localhost TV için ağ adresine çevrilir
    m = mk();
    await m.pipe.deliver(req({ videoUrl: 'http://localhost:3999/api/torrent/stream/sayfa', browserHeaders: { 'cdn.x': { Cookie: 'a' } }, fromBrowser: true }));
    assert.deepStrictEqual(m.log.picked, ['direct']);
    assert.strictEqual(m.log.jobs[0].videoUrl, 'http://10.0.0.2:3999/api/torrent/stream/sayfa');
    assert.deepStrictEqual(m.log.headers, { 'cdn.x': { Cookie: 'a' } });
    m = mk();
    await m.pipe.deliver(req({ videoUrl: 'https://site/sayfa.m3u8', streamType: 'hls' }));
    assert.deepStrictEqual(m.log.picked, ['direct']);
});

test('deliver: altyazı — dosya, internet, tarayıcı metni, gömülü yazı/resim, hata uyarısı; FFmpeg zorunlu olur', async () => {
    let m = mk();
    await m.pipe.deliver(req({ subtitleUrl: SRT, subRate: 1.04 }));
    assert.match(m.log.prepared.text, /Merhaba/);
    assert.strictEqual(m.log.prepared.dir, tmp);
    assert.strictEqual(m.log.rescaled, 1.04);
    assert.strictEqual(m.log.jobs[0].useFfmpeg, true);
    assert.strictEqual(m.log.jobs[0].localSubtitlePath, path.join(tmp, 'temp_subtitle_x.srt'));

    m = mk();
    await m.pipe.deliver(req({ subtitleUrl: 'https://subs/a.srt' }));
    assert.match(m.log.prepared.text, /İnternet/);

    m = mk();
    await m.pipe.deliver(req({ subtitleData: '1\n00:00:01,000 --> 00:00:02,000\nTarayıcı\n' }));
    assert.match(m.log.prepared.text, /Tarayıcı/);

    m = mk();
    await m.pipe.deliver(req({ subtitleTrack: 0 }));
    assert.match(m.log.prepared.text, /Gömülü/);

    m = mk();
    await m.pipe.deliver(req({ subtitleTrack: '1' }));
    assert.strictEqual(m.log.prepared, null);
    assert.strictEqual(m.log.jobs[0].imageSubIndex, 1);
    assert.strictEqual(m.log.jobs[0].useFfmpeg, true);

    // Altyazı olmazsa video yine gider, uyarı döner
    m = mk();
    const r = await m.pipe.deliver(req({ videoUrl: 'https://cdn/v.mp4', subtitleTrack: 0 }));
    assert.match(r.warnings[0], /sadece bilgisayardaki dosyalarda/);
    assert.strictEqual(m.log.jobs[0].useFfmpeg, false);
});

test('deliver: VOD filmi kapatılmaz, uzun adres /down/ ile, canlı yayın kaydedilebilir, altyazı hizalama bilgisi', async () => {
    const long = 'https://cdn/' + 'a'.repeat(800);
    const { pipe, log, env } = mk({}, (job) => {
        job.videoUrl = long; job.seekable = false; job.recordSource = 'https://cdn/live.m3u8'; job.recordReferer = 'https://ref';
    });
    await pipe.deliver(req({ videoUrl: 'https://cdn/live', title: 'Kanal' }));
    assert.match(log.plays[0].opts.downUrl, /^http:\/\/10\.0\.0\.2:3999\/down\/[0-9a-f]{32}$/);
    assert.strictEqual(JSON.parse([...env.downCache.values()][0]).url, long);
    assert.deepStrictEqual(log.opts.recordSource, { url: 'https://cdn/live.m3u8', referer: 'https://ref', title: 'Kanal' });
    assert.strictEqual(log.started.recordable, true);
    assert.strictEqual(log.started.resumeKey, null);
    assert.strictEqual(log.opts.lastCast, null); // canlı: dakikaya git yok
    assert.strictEqual(log.opts.audioSource, null); // canlı: kulaklıkla dinleme yok

    const v = mk({}, (job) => {
        job.videoUrl = 'http://10.0.0.2:3999/vod/S/index.m3u8'; job.vodStarted = { id: 'S' }; job.seekable = true; job.duration = 5400;
        job.syncSource = { input: FILM }; job.startTime = 120;
    });
    await v.pipe.deliver(req({ subtitleUrl: SRT, startTime: 125 }));
    assert.strictEqual(v.log.vodStops, 0);
    assert.deepStrictEqual([v.log.started.vodId, v.log.started.startOffset, v.log.started.duration], ['S', 120, 5400]);
    assert.deepStrictEqual(v.log.opts.subSync, { input: FILM, subtitle: path.join(tmp, 'temp_subtitle_x.srt'), rate: 1, duration: 5400 });
    assert.deepStrictEqual(v.log.opts.audioSource, { input: FILM }); // kulaklıkla dinle: FFmpeg'in okuduğu kaynak
});

test('cleanupTempSubtitles: eski geçici altyazılar silinir', () => {
    const f = path.join(tmp, 'temp_sub_range_1.srt');
    fs.writeFileSync(f, 'x');
    mk().pipe.cleanupTempSubtitles();
    assert.strictEqual(fs.existsSync(f), false);
    assert.strictEqual(fs.existsSync(SRT), true);
});

test('deliver: kesintisiz geçişte (canlı yayın takibi) bekleme ekranı ve TV komutu gönderilmez', async () => {
    const { pipe, log } = mk({}, (job) => { job.videoUrl = 'http://10.0.0.2:3999/proxy/stream.ts'; job.swapped = job.seamless; });
    const r = await pipe.deliver(req({ videoUrl: 'https://x.com/i/broadcasts/1', streamType: undefined, seamless: true }));
    assert.equal(r.success, true);
    assert.equal(log.plays.length, 0, 'TV\'ye komut gitmedi');
    assert.equal(log.jobs[0].seamless, true);
    assert.ok(log.started, 'oynatma durumu yine başlar');
    // Değiştirilemediyse (TV başka şey oynatıyor) normal gönderilir
    const b = mk({}, (job) => { job.videoUrl = 'http://10.0.0.2:3999/proxy/stream.ts'; job.swapped = false; });
    await b.pipe.deliver(req({ videoUrl: 'https://x.com/i/broadcasts/1', seamless: true }));
    assert.equal(b.log.plays.length, 1);
});

test('bekleme ekranı: çabuk hazır olan filmde gönderilmez, uzun sürende gönderilip 4 sn beklenir, hatada geç kalıp çıkmaz', async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const film = { mode: 'hls', useFfmpeg: true };
    const fast = mk({ loadingAfterMs: 60 });
    await fast.pipe.deliver(req(film));
    await wait(120);
    assert.deepStrictEqual(fast.log.plays.map(p => p.url), ['http://10.0.0.2:3999/proxy/stream.ts']);
    assert.deepStrictEqual(fast.log.slept, []);

    const slow = mk({ loadingAfterMs: 5 }, async (job) => { await wait(80); job.videoUrl = 'http://10.0.0.2:3999/vod/S/index.m3u8'; });
    await slow.pipe.deliver(req(film));
    assert.deepStrictEqual(slow.log.plays.map(p => p.title), ['SunGate Cast - Yükleniyor...', 'SunGate Video']);
    assert.deepStrictEqual(slow.log.slept, [4000]);

    const bad = mk({ loadingAfterMs: 40 }, async () => { throw new Error('olmadı'); });
    await assert.rejects(bad.pipe.deliver(req(film)), /olmadı/);
    await wait(90);
    assert.strictEqual(bad.log.plays.length, 0);
});
