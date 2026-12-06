/**
 * Kaynak çözücüler (src/services/sources/): YouTube/yt-dlp, web sayfası, doğrudan video / HLS / dosya.
 * Bütün bağımlılıklar sahtedir: yt-dlp, tarayıcı, FFmpeg, ağ ve TV yok.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AppError } = require('../src/core/AppError');
const { SourceResolver } = require('../src/services/sources/SourceResolver');
const { MediaSiteSource } = require('../src/services/sources/MediaSiteSource');
const { PageSource } = require('../src/services/sources/PageSource');
const { DirectSource } = require('../src/services/sources/DirectSource');

const quiet = { info() {}, warn() {}, error() {}, success() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-src-'));
const FILM = path.join(tmp, 'film.mkv');
fs.writeFileSync(FILM, 'x');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Sahte ortam. vodOk=false: film listesi hazırlanamaz (sürekli akışa düşülür) */
function mkEnv(over = {}) {
    const log = { pipe: [], vod: [], hls: [], stops: [] };
    const env = {
        logger: quiet, port: 3999,
        proxyManager: { store: (id, data) => log.pipe.push({ id, data }), remove: () => {} },
        transcodeEngine: { stopHls: () => log.stops.push('hls'), startHls: async (d) => log.hls.push(d) },
        hlsBridge: { create: () => 'br1' },
        vod: {
            ok: true,
            stop: () => log.stops.push('vod'),
            async tryStart(data, o) {
                log.vod.push({ data, o });
                return this.ok ? { url: `http://${o.localIp}:3999/vod/S/index.m3u8`, session: { id: 'S', startSec: Math.floor(o.startTime / 10) * 10 } } : null;
            }
        },
        config: { get: () => undefined, localMode: () => 'auto' },
        explainError: (e) => ({ code: e.code || 'UNKNOWN', message: e.message, hint: 'İpucu.', detail: '' }),
        explainedError: (e, ctx) => new AppError('WRAPPED_' + ctx, e.message, { status: 500 }),
        qualityParams: () => ({ targetHeight: 1080, maxrate: '8M', bufsize: '16M' }),
        localFileUrl: (ip, f) => `http://${ip}:3999/file/${path.basename(f)}`,
        fmtClock: (s) => `${s}s`,
        isPrivateHost: (h) => /^(127\.|192\.168\.)/.test(h),
        HlsTools: { resolve: async () => { throw new Error('beklenmedik HLS isteği'); } },
        MediaInfo: { remoteCopyOk: () => false, probe: async () => { throw new Error('beklenmedik probe'); }, planLocal: () => ({ mode: 'direct', reason: 'test' }) },
        mediaExtractor: { resolve: async () => { throw new Error('beklenmedik yt-dlp'); } },
        videoSniffer: { sniff: async () => null },
        ...over
    };
    return { env, log };
}
const mkJob = (o = {}) => ({
    videoUrl: 'https://site/v', title: '', duration: 0, startTime: 0, referer: undefined, streamType: undefined,
    audioUrl: '', audioLang: '', audioIndex: undefined, useFfmpeg: false, mode: 'pipe', encoder: 'cpu', preset: 'superfast',
    targetHeight: 720, maxrate: '3M', bufsize: '6M', localSubtitlePath: null, imageSubIndex: undefined, subSize: 'large',
    subStyle: 'outline', subDelay: 0, dialogBoost: false, audioDelay: 0, fromBrowser: false, localIp: '10.0.0.2',
    preStreams: null, isLocalFile: false,
    seekable: false, vodStarted: null, recordSource: null, recordReferer: undefined, syncSource: null, localPlan: null, localInfo: null,
    ...o
});

test('SourceResolver doğrudan kullanılamaz', () => {
    assert.throws(() => new SourceResolver({}), TypeError);
    assert.strictEqual(new DirectSource({}).kind, 'DirectSource');
});

test('MediaSiteSource: kayıtlı video VOD olur, canlı yayın kaydedilebilir sürekli akış', async () => {
    const { env, log } = mkEnv({ mediaExtractor: { resolve: async () => ({ video: 'https://cdn/v.mp4', audio: 'https://cdn/a.m4a', title: 'Klip', duration: 300 }) } });
    const job = mkJob({ startTime: 125 });
    await new MediaSiteSource(env).resolve(job);
    assert.strictEqual(job.videoUrl, 'http://10.0.0.2:3999/vod/S/index.m3u8');
    assert.deepStrictEqual([job.title, job.duration, job.seekable, job.startTime, job.vodStarted.id], ['Klip', 300, true, 120, 'S']);
    assert.strictEqual(log.vod[0].data.isLive, false);
    assert.strictEqual(log.vod[0].o.duration, 300);
    assert.deepStrictEqual(job.syncSource, { input: 'https://cdn/v.mp4', audio: 'https://cdn/a.m4a', referer: undefined });
    assert.strictEqual(job.recordSource, null);

    // Canlı: başlangıç sıfırlanır, tek adresli akış kaydedilebilir, pipe
    const live = mkEnv({ mediaExtractor: { resolve: async () => ({ video: 'https://cdn/live.m3u8', isLive: true }) } });
    const j2 = mkJob({ startTime: 50, referer: 'https://twitch.tv/x', title: 'Benim' });
    await new MediaSiteSource(live.env).resolve(j2);
    assert.deepStrictEqual([j2.startTime, j2.seekable, j2.recordSource, j2.recordReferer, j2.title], [0, false, 'https://cdn/live.m3u8', 'https://twitch.tv/x', 'Benim']);
    assert.strictEqual(j2.videoUrl, 'http://10.0.0.2:3999/proxy/stream.ts');
    assert.strictEqual(live.log.pipe[0].data.type, 'youtube');
    assert.strictEqual(live.log.vod.length, 0);

    // yt-dlp'nin önceden çözdüğü akış yeniden istenmez; hata açıklanıp sarılır
    const pre = mkEnv();
    const j3 = mkJob({ preStreams: { video: 'https://cdn/x.mp4', duration: 10 } });
    await new MediaSiteSource(pre.env).resolve(j3);
    assert.strictEqual(j3.videoUrl, 'http://10.0.0.2:3999/proxy/stream.ts'); // 30 sn altı: VOD yok
    await assert.rejects(new MediaSiteSource(mkEnv().env).resolve(mkJob()), (e) => e.code === 'WRAPPED_ytdlp');
});

test('MediaSiteSource: biçimi bilinmeyen canlı yayın (X) okunur, H.264 ise görüntü kopyalanır', async () => {
    const { remoteCopyOk } = require('../src/MediaInfo');
    const asked = [];
    const mk = (fmt, streams) => mkEnv({
        mediaExtractor: { resolve: async () => ({ video: 'https://pscp/live.m3u8', isLive: true, height: 720, ...streams }) },
        MediaInfo: { remoteCopyOk, remoteVideoFormat: async (u, o) => { asked.push([u, o.referer]); return fmt; } }
    });
    const a = mk({ vcodec: 'avc1.64001F', height: 720, fps: 30 });
    await new MediaSiteSource(a.env).resolve(mkJob({ referer: 'https://x.com/i/broadcasts/1' }));
    assert.equal(a.log.pipe[0].data.videoCopy, true);
    assert.deepEqual(asked, [['https://pscp/live.m3u8', 'https://x.com/i/broadcasts/1']]);
    // Okunamadı ya da H.264 değil: eskisi gibi dönüştürülür
    const b = mk({ vcodec: '', height: 0, fps: 0 });
    await new MediaSiteSource(b.env).resolve(mkJob());
    assert.equal(b.log.pipe[0].data.videoCopy, undefined);
    // Seçilen kaliteden (720p) büyük akış kopyalanmaz
    const d = mk({ vcodec: 'avc1.640028', height: 1080, fps: 30 });
    await new MediaSiteSource(d.env).resolve(mkJob());
    assert.equal(d.log.pipe[0].data.videoCopy, undefined);
    // yt-dlp biçimi zaten biliyorsa (Twitch, YouTube) akış ayrıca okunmaz
    asked.length = 0;
    const c = mk({ vcodec: 'x' }, { vcodec: 'avc1.4D401F', fps: 30 });
    await new MediaSiteSource(c.env).resolve(mkJob());
    assert.equal(asked.length, 0);
    assert.equal(c.log.pipe[0].data.videoCopy, true);
});

test('PageSource: video bulunamazsa 422, bulunan HLS film VOD olur', async () => {
    await assert.rejects(new PageSource(mkEnv().env).resolve(mkJob()), (e) => e instanceof AppError && e.code === 'SNIFF_NOT_FOUND' && e.status === 422);

    const { env, log } = mkEnv({
        videoSniffer: { sniff: async () => ({ url: 'https://cdn/master.m3u8', kind: 'hls', referer: 'https://player/embed' }) },
        HlsTools: { resolve: async () => ({ variantUrl: 'https://cdn/720.m3u8', isLive: false, duration: 3600 }) }
    });
    const job = mkJob({ audioIndex: '1' });
    await new PageSource(env).resolve(job);
    assert.deepStrictEqual(log.stops, ['hls', 'vod']); // önceki yayınlar durdurulur
    assert.strictEqual(log.vod[0].data.video, 'https://cdn/720.m3u8');
    assert.strictEqual(log.vod[0].data.referer, 'https://player/embed');
    assert.deepStrictEqual([job.duration, job.seekable, job.title, job.videoUrl], [3600, true, 'SunGate Web Caster', 'http://10.0.0.2:3999/vod/S/index.m3u8']);
    assert.strictEqual(job.syncSource.audioIndex, 1);

    // Canlı sayfa yayını: kaydedilebilir, pipe
    const live = mkEnv({
        videoSniffer: { sniff: async () => ({ url: 'https://cdn/live.m3u8', kind: 'hls' }) },
        HlsTools: { resolve: async () => ({ variantUrl: 'https://cdn/l720.m3u8', isLive: true }) }
    });
    const j2 = mkJob({ videoUrl: 'https://site/canli', startTime: 40 });
    await new PageSource(live.env).resolve(j2);
    assert.deepStrictEqual([j2.recordSource, j2.recordReferer, j2.startTime, j2.seekable], ['https://cdn/live.m3u8', 'https://site/canli', 0, false]);
    assert.strictEqual(j2.videoUrl, 'http://10.0.0.2:3999/proxy/stream.ts');
});

test('DirectSource: uzak link olduğu gibi, canlı IPTV kaydedilebilir, dakika için FFmpeg', async () => {
    let r = mkEnv();
    let job = mkJob({ videoUrl: 'https://cdn/film.mp4' });
    await new DirectSource(r.env).resolve(job);
    assert.deepStrictEqual([job.videoUrl, job.seekable, job.recordSource], ['https://cdn/film.mp4', true, null]);

    r = mkEnv();
    job = mkJob({ videoUrl: 'http://iptv.example/live/kanal', startTime: 60 });
    await new DirectSource(r.env).resolve(job);
    assert.deepStrictEqual([job.seekable, job.recordSource, job.startTime, job.useFfmpeg], [false, 'http://iptv.example/live/kanal', 0, false]);

    // Kayıtlı video ortasından: FFmpeg gerekir; süre bilinmiyorsa (30 sn altı) VOD olmaz → pipe
    r = mkEnv();
    job = mkJob({ videoUrl: 'https://cdn/film.mp4', startTime: 60 });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.useFfmpeg, true);
    assert.strictEqual(job.videoUrl, 'http://10.0.0.2:3999/proxy/stream.ts');
    assert.strictEqual(r.log.pipe[0].data.startTime, 60);
});

test('DirectSource: HLS — kaynağa ulaşılamazsa 502, eklentiden 403 ise FFmpeg denenir, ses dili, köprü', async () => {
    const down = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'DNS_FAIL' });
    let r = mkEnv({ HlsTools: { resolve: async () => { throw down; } } });
    await assert.rejects(new DirectSource(r.env).resolve(mkJob({ videoUrl: 'https://yok/x.m3u8' })), (e) => e.code === 'DNS_FAIL' && e.status === 502);

    r = mkEnv({ HlsTools: { resolve: async () => { throw new Error('HTTP 403'); } } });
    let job = mkJob({ videoUrl: 'https://cdn/x.m3u8', fromBrowser: true });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.useFfmpeg, true);
    assert.strictEqual(r.log.pipe[0].data.video, 'https://cdn/x.m3u8'); // liste incelenemedi: adres olduğu gibi FFmpeg'e

    // Çok dilli: eklentinin seçtiği ses listesi varsa o kullanılır, FFmpeg şart; film → VOD
    r = mkEnv({ HlsTools: { resolve: async () => ({ isLive: false, variantUrl: 'https://cdn/v720.m3u8', duration: 5400, audios: [{ url: 'https://cdn/en.m3u8', name: 'EN' }, { url: 'https://cdn/tr.m3u8', name: 'TR' }], audioUrl: 'https://cdn/en.m3u8', audioName: 'EN', chosen: { height: 720 } }) } });
    job = mkJob({ videoUrl: 'https://cdn/master.m3u8', audioUrl: 'https://cdn/tr.m3u8' });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.audioUrl, 'https://cdn/tr.m3u8');
    assert.strictEqual(r.log.vod[0].data.audio, 'https://cdn/tr.m3u8');
    assert.strictEqual(r.log.vod[0].data.video, 'https://cdn/v720.m3u8');
    assert.deepStrictEqual([job.duration, job.vodStarted.id, job.videoUrl], [5400, 'S', 'http://10.0.0.2:3999/vod/S/index.m3u8']);

    // FFmpeg'siz canlı HLS: köprü (sürekli akış)
    r = mkEnv({ HlsTools: { resolve: async () => ({ isLive: true, canRelay: true, variantUrl: 'https://cdn/c.m3u8', audios: [] }) } });
    job = mkJob({ videoUrl: 'https://cdn/canli.m3u8' });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.videoUrl, 'http://10.0.0.2:3999/live/br1/stream.ts');
    assert.strictEqual(job.recordSource, 'https://cdn/canli.m3u8');

    // Ev ağındaki liste incelenmez
    r = mkEnv();
    job = mkJob({ videoUrl: 'http://192.168.1.10/a.m3u8' });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.videoUrl, 'http://192.168.1.10/a.m3u8');
});

test('DirectSource: yerel dosya — doğrudan, kopyalama VOD, bozuk dosya, süreden uzun başlangıç, HLS modu', async () => {
    const probe = async () => ({ duration: 600, video: { fps: 24 }, audio: [{ channels: 2 }, { channels: 6, default: true }] });
    let r = mkEnv({ MediaInfo: { remoteCopyOk: () => false, probe, planLocal: () => ({ mode: 'direct', reason: 'TV açar' }) } });
    let job = mkJob({ videoUrl: FILM });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.videoUrl, 'http://10.0.0.2:3999/file/film.mkv');
    assert.deepStrictEqual([job.isLocalFile, job.duration, job.localPlan.mode, job.useFfmpeg], [true, 600, 'direct', false]);

    r = mkEnv({ MediaInfo: { remoteCopyOk: () => false, probe, planLocal: () => ({ mode: 'remux', reason: 'ses çevrilir' }) } });
    job = mkJob({ videoUrl: FILM, startTime: 100 });
    await new DirectSource(r.env).resolve(job);
    const d = r.log.vod[0].data;
    assert.deepStrictEqual([d.videoCopy, d.isFile, d.sourceFps, d.audioChannels, d.height], [true, true, 24, 6, 720]);
    assert.strictEqual(r.log.vod[0].o.localPath, FILM); // anahtar kareler dosyadan
    assert.deepStrictEqual([job.startTime, job.videoUrl], [100, 'http://10.0.0.2:3999/vod/S/index.m3u8']);
    assert.strictEqual(job.syncSource.input, FILM);

    r = mkEnv({ MediaInfo: { probe: async () => { throw new Error('Dosya yarım indirilmiş'); } } });
    await assert.rejects(new DirectSource(r.env).resolve(mkJob({ videoUrl: FILM })), (e) => e.code === 'FILE_BROKEN' && e.status === 422);

    r = mkEnv({ MediaInfo: { remoteCopyOk: () => false, probe, planLocal: () => ({ mode: 'transcode', reason: 'x' }) } });
    await assert.rejects(new DirectSource(r.env).resolve(mkJob({ videoUrl: FILM, startTime: 598 })), (e) => e.code === 'BAD_INPUT');

    // Ayrı yerel kalite ayarı; VOD olmazsa HLS modu
    r = mkEnv({ config: { get: (k) => (k === 'localQuality' ? '1080p' : undefined), localMode: () => 'transcode' }, MediaInfo: { remoteCopyOk: () => false, probe, planLocal: () => ({ mode: 'transcode', reason: 'x' }) } });
    r.env.vod.ok = false;
    job = mkJob({ videoUrl: FILM, mode: 'hls' });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(r.log.hls[0].height, 1080);
    assert.strictEqual(job.videoUrl, 'http://10.0.0.2:3999/hls/playlist.m3u8');
    assert.strictEqual(job.vodStarted, null);
});

test('DirectSource: site sunucuyu reddederse (Cloudflare 403) aracı kullanılmaz; süre listeden okunur, film canlı sanılmaz', async () => {
    const relay = { wrapped: [], wrap(u) { this.wrapped.push(u); return `http://127.0.0.1:3999/relay/r1/list.m3u8?u=${encodeURIComponent(u)}`; } };
    const asked = [];
    const blocked = () => mkEnv({
        hlsRelay: relay,
        HlsTools: { resolve: async () => { throw new Error('HTTP 403'); } },
        MediaInfo: { remoteCopyOk: () => false, remoteDuration: async (u, o) => { asked.push([u, o.referer]); return 9420; } }
    });
    // Tarayıcı süre bildirmedi: FFmpeg'le listeden okunur → film listesi (VOD), aracısız
    let r = blocked();
    let job = mkJob({ videoUrl: 'https://cdn/stream?id=7', streamType: 'hls', audioUrl: 'https://cdn/tr?id=7', referer: 'https://site/izle', fromBrowser: true });
    await new DirectSource(r.env).resolve(job);
    assert.deepStrictEqual(asked, [['https://cdn/stream?id=7', 'https://site/izle']]);
    assert.strictEqual(r.log.vod.length, 1);
    assert.strictEqual(job.duration, 9420);
    assert.strictEqual(job.seekable, true);
    assert.strictEqual(r.log.vod[0].data.video, 'https://cdn/stream?id=7');
    assert.strictEqual(r.log.vod[0].data.audio, 'https://cdn/tr?id=7');
    assert.deepStrictEqual(relay.wrapped, []);

    // Süre okunamadı (canlı yayın): eskisi gibi sürekli akış
    r = mkEnv({ hlsRelay: relay, HlsTools: { resolve: async () => { throw new Error('HTTP 403'); } }, MediaInfo: { remoteCopyOk: () => false, remoteDuration: async () => 0 } });
    job = mkJob({ videoUrl: 'https://cdn/canli?id=1', streamType: 'hls', fromBrowser: true });
    await new DirectSource(r.env).resolve(job);
    assert.strictEqual(job.seekable, false);
    assert.strictEqual(r.log.vod.length, 0);

    // Tarayıcı süreyi bildirdiyse sorulmaz
    asked.length = 0;
    r = blocked();
    await new DirectSource(r.env).resolve(mkJob({ videoUrl: 'https://cdn/stream?id=8', streamType: 'hls', duration: 600, fromBrowser: true }));
    assert.deepStrictEqual(asked, []);
    assert.strictEqual(r.log.vod.length, 1);

    // Sunucu siteye ulaşabiliyorsa (ön kontrol başarılı) film aracı üzerinden okunur
    r = mkEnv({ hlsRelay: relay, HlsTools: { resolve: async () => ({ isLive: false, variantUrl: 'https://cdn/v720.m3u8', duration: 5400, chosen: { height: 720 } }) } });
    await new DirectSource(r.env).resolve(mkJob({ videoUrl: 'https://cdn/master.m3u8', useFfmpeg: true }));
    assert.match(r.log.vod[0].data.video, /^http:\/\/127\.0\.0\.1:3999\/relay\//);
    assert.deepStrictEqual(relay.wrapped, ['https://cdn/v720.m3u8']);
});

test('maç: TV 720p 50 kareyi açıyorsa canlı kanal akıcı gider; yoklama geçmeli yayını bildirir', async () => {
    const asked = [];
    const mk = (caps, fmt) => mkEnv({
        deviceCaps: () => caps,
        MediaInfo: { remoteCopyOk: () => false, remoteVideoFormat: async (u, o) => { asked.push([u, o.isHls]); return fmt; } }
    });
    // IPTV düz TS kanalı (uzantısız: canlı), FFmpeg ile
    const job = () => mkJob({ videoUrl: 'https://iptv/live/u/p/7', useFfmpeg: true });
    const a = mk({ smooth: true }, { vcodec: '', height: 1080, fps: 25, interlaced: true });
    const j = job();
    await new DirectSource(a.env).resolve(j);
    const d = a.log.pipe[0].data;
    assert.deepEqual([d.smoothLive, d.interlaced, d.sourceFps], [true, true, 25]);
    assert.deepEqual(asked[0], ['https://iptv/live/u/p/7', false]);
    // Test geçmediyse akıcı değil; kare hızı yine okunur (50 kare 30'a düzensiz değil 25'e düzenli iner)
    const b = mk({ smooth: false }, { vcodec: '', height: 720, fps: 50, interlaced: false });
    await new DirectSource(b.env).resolve(job());
    assert.deepEqual([b.log.pipe[0].data.smoothLive, b.log.pipe[0].data.sourceFps], [false, 50]);
    // 1080p seçiliyse 720p 50 testi yetmez
    const c = mk({ smooth: true }, { vcodec: '', height: 1080, fps: 25, interlaced: true });
    await new DirectSource(c.env).resolve(mkJob({ videoUrl: 'https://iptv/live/u/p/7', useFfmpeg: true, targetHeight: 1080 }));
    assert.strictEqual(c.log.pipe[0].data.smoothLive, false);
});

test('MediaSiteSource: canlı yayın takibinde görüntü sabit boyutta kodlanır; TV açık yayını okuyorsa aynı bağlantıda değiştirilir', async () => {
    const { remoteCopyOk } = require('../src/MediaInfo');
    const swaps = [];
    class FakeEngine { static swapLive(d) { swaps.push(d); return FakeEngine.ok; } stopHls() {} }
    FakeEngine.ok = true;
    const mk = () => mkEnv({
        mediaExtractor: { resolve: async () => ({ video: 'https://pscp/live.m3u8', isLive: true, vcodec: 'avc1.64001F', height: 720, fps: 30 }) },
        MediaInfo: { remoteCopyOk, remoteVideoFormat: async () => ({}) },
        transcodeEngine: new FakeEngine(),
        smoothLiveOk: () => true
    });
    const a = mk();
    const job = mkJob({ seamless: true, swapped: false });
    await new MediaSiteSource(a.env).resolve(job);
    const data = a.log.pipe[0].data;
    assert.deepEqual(data.fixedFrame, { w: 1280, h: 720, fps: 30 });
    assert.equal(data.videoCopy, undefined, 'kopyalanmaz (boyut değişebilir)');
    assert.equal(data.smoothLive, undefined);
    assert.equal(job.swapped, true);
    assert.equal(swaps.length, 1);
    // TV'de değiştirilebilecek yayın yoksa normal gönderilir
    FakeEngine.ok = false;
    const j2 = mkJob({ seamless: true, swapped: false });
    await new MediaSiteSource(mk().env).resolve(j2);
    assert.equal(j2.swapped, false);
    // Takip dışında: eskisi gibi kopyalanır, değiştirme denenmez
    swaps.length = 0;
    const c = mk();
    const j3 = mkJob();
    await new MediaSiteSource(c.env).resolve(j3);
    assert.equal(c.log.pipe[0].data.videoCopy, true);
    assert.equal(c.log.pipe[0].data.fixedFrame, undefined);
    assert.equal(swaps.length, 0);
});
