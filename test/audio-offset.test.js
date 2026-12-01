/**
 * Ayrı görüntü/ses listelerinin başlangıç farkı (film sitelerinde görüntü 10.6, ses 10.0 sn'den başlayabiliyor).
 * FFmpeg her girdiyi kendi başlangıcından saydığı için fark kayboluyor, ses o kadar kayıyordu.
 * Fark ölçülür (MediaInfo.listStartGap) ve ses girdisine geri eklenir (-itsoffset).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');
const TranscodeEngine = require('../src/TranscodeEngine');
const MediaInfo = require('../src/MediaInfo');
const { DirectSource } = require('../src/services/sources/DirectSource');

const quiet = { info() {}, warn() {}, error() {}, success() {} };

test('FFmpeg: ses farkı yalnızca ses girdisinin önüne -itsoffset olarak eklenir', () => {
    const e = new TranscodeEngine();
    const base = { video: 'https://cdn/v.m3u8', isHls: true, audio: 'https://cdn/a.m3u8', audioIsHls: true, encoder: 'libx264', height: 720, vod: true, startTime: 600 };
    const args = e._buildArgs({ ...base, audioOffset: -0.621 });
    const second = args.lastIndexOf('-i');
    assert.strictEqual(args[second + 1], 'https://cdn/a.m3u8');
    const i = args.indexOf('-itsoffset');
    assert.ok(i > args.indexOf('-i') && i < second, args.join(' '));
    assert.strictEqual(args[i + 1], '-0.621');
    assert.strictEqual(args.filter(a => a === '-itsoffset').length, 1);
    // Sarmada da (-ss) ses girdisi aynı kadar kaydırılır
    assert.ok(args.slice(args.indexOf('-i') + 2, second).includes('-ss'));

    for (const audioOffset of [undefined, 0, 'x']) {
        assert.ok(!e._buildArgs({ ...base, audioOffset }).includes('-itsoffset'), String(audioOffset));
    }
    // Ayrı ses yoksa hiç eklenmez
    assert.ok(!e._buildArgs({ video: 'https://cdn/v.m3u8', isHls: true, encoder: 'libx264', height: 720, audioOffset: 0.5 }).includes('-itsoffset'));
});

function mkEnv(gapFn) {
    const log = { vod: [], gaps: [] };
    const env = {
        logger: quiet, port: 3999,
        proxyManager: { store: () => {}, remove: () => {} },
        transcodeEngine: { stopHls: () => {}, startHls: async () => {} },
        hlsBridge: { create: () => 'br1' },
        vod: { stop: () => {}, async tryStart(data, o) { log.vod.push(data); return { url: `http://${o.localIp}:3999/vod/S/index.m3u8`, session: { id: 'S', startSec: 0 } }; } },
        config: { get: () => undefined, localMode: () => 'auto' },
        explainError: (e) => ({ code: 'UNKNOWN', message: e.message, hint: '', detail: '' }),
        explainedError: (e) => e,
        qualityParams: () => ({ targetHeight: 720, maxrate: '3M', bufsize: '6M' }),
        localFileUrl: () => '', fmtClock: (s) => `${s}s`, isPrivateHost: () => false,
        hlsRelay: { wrap: (u) => `http://127.0.0.1:3999/relay/r1/list.m3u8?u=${encodeURIComponent(u)}` },
        HlsTools: {
            resolve: async () => ({ isLive: false, variantUrl: 'https://cdn/v720.m3u8', duration: 5400, chosen: { height: 720 },
                audios: [{ url: 'https://cdn/tr.m3u8', name: 'TR' }], audioUrl: 'https://cdn/tr.m3u8', audioName: 'TR' })
        },
        MediaInfo: { remoteCopyOk: () => false, listStartGap: async (v, a, o) => { log.gaps.push([v, a, o.referer]); return gapFn(); } },
        mediaExtractor: {}, videoSniffer: {}
    };
    return { env, log };
}
const mkJob = (o = {}) => ({
    videoUrl: 'https://cdn/master.m3u8', title: '', duration: 0, startTime: 0, streamType: undefined, referer: 'https://site/izle',
    audioUrl: 'https://cdn/tr.m3u8', audioLang: '', useFfmpeg: true, mode: 'pipe', encoder: 'cpu', preset: 'superfast',
    targetHeight: 720, maxrate: '3M', bufsize: '6M', localSubtitlePath: null, subSize: 'large', subStyle: 'outline',
    subDelay: 0, dialogBoost: false, audioDelay: 0, fromBrowser: false, localIp: '10.0.0.2', isLocalFile: false, ...o
});

test('DirectSource: ayrı ses listesinin başlangıç farkı ölçülür, filme ve altyazı hizalamasına geçer', async () => {
    let r = mkEnv(() => -0.621);
    let job = mkJob();
    await new DirectSource(r.env).resolve(job);
    // Fark sitenin gerçek adresleriyle ölçülür (aracı adresiyle değil)
    assert.deepStrictEqual(r.log.gaps, [['https://cdn/v720.m3u8', 'https://cdn/tr.m3u8', 'https://site/izle']]);
    assert.strictEqual(r.log.vod[0].audioOffset, -0.621);
    assert.match(r.log.vod[0].audio, /\/relay\//);
    assert.strictEqual(job.syncSource.audioOffset, -0.621);

    // Fark yoksa alan eklenmez
    r = mkEnv(() => 0);
    await new DirectSource(r.env).resolve(mkJob());
    assert.strictEqual(r.log.vod[0].audioOffset, undefined);

    // Ayrı ses yoksa ölçülmez
    r = mkEnv(() => 1);
    r.env.HlsTools.resolve = async () => ({ isLive: false, variantUrl: 'https://cdn/v720.m3u8', duration: 5400, chosen: { height: 720 }, audios: [] });
    await new DirectSource(r.env).resolve(mkJob({ audioUrl: '' }));
    assert.deepStrictEqual(r.log.gaps, []);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('MediaInfo.listStartGap: gerçek listelerde ses − görüntü farkı; küçük fark ve okunamayan liste 0', { skip: !hasFfmpeg && 'FFmpeg yok' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sungate-gap-'));
    try {
        const hls = (name, offset, src) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', src, ...(name === 'v' ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'] : ['-c:a', 'aac']),
            '-output_ts_offset', String(offset), '-muxdelay', '0', '-muxpreload', '0', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
            '-hls_segment_filename', path.join(dir, `${name}%02d.ts`), path.join(dir, `${name}.m3u8`)]);
        hls('v', 10.6, 'color=black:s=160x90:r=25:d=4');
        hls('a', 10, 'sine=f=1000:sample_rate=48000:d=4');
        const hits = {};
        const srv = http.createServer((q, res) => {
            const name = path.basename(q.url.split('?')[0]);
            hits[name] = (hits[name] || 0) + 1;
            const f = path.join(dir, name);
            if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
            res.writeHead(200); fs.createReadStream(f).pipe(res);
        });
        await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
        const b = `http://127.0.0.1:${srv.address().port}`;
        try {
            // Film açılışındaki sıra: fark önden başlatılır, süre aynı anda sorulur → görüntü listesi bir kez açılır
            const gapP = MediaInfo.listStartGap(`${b}/v.m3u8`, `${b}/a.m3u8`, { referer: 'https://site/izle' });
            const dur = await MediaInfo.remoteDuration(`${b}/v.m3u8`, { referer: 'https://site/izle', isHls: true });
            const gap = await gapP;
            assert.ok(Math.abs(dur - 4) < 0.1, String(dur));
            assert.ok(gap < -0.55 && gap > -0.7, String(gap));
            assert.strictEqual(hits['v.m3u8'], 1, JSON.stringify(hits));
            assert.strictEqual(await MediaInfo.listStartGap(`${b}/v.m3u8`, `${b}/a.m3u8`, { referer: 'https://site/izle' }), gap);
            assert.strictEqual(hits['v.m3u8'], 1);
            assert.strictEqual(await MediaInfo.listStartGap(`${b}/v.m3u8`, `${b}/v.m3u8`), 0);
            assert.strictEqual(await MediaInfo.listStartGap(`${b}/v.m3u8`, `${b}/yok.m3u8`), 0);
        } finally { srv.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
