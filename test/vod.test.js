// Film (VOD) yayını: TV'ye baştan tam liste, istenen parçadan kodlama.
const test = require('node:test');
const assert = require('node:assert/strict');
const { planSegments, buildPlaylist, segmentAt } = require('../src/VodHls');
const { parseKeyframes } = require('../src/MediaInfo');
const TranscodeEngine = require('../src/TranscodeEngine');

test('dönüştürmede düz 6 sn parçalar; çok kısa son parça bir öncekine eklenir', () => {
    assert.deepEqual(planSegments(30), [0, 6, 12, 18, 24]);
    assert.deepEqual(planSegments(31), [0, 6, 12, 18, 24]);      // son 1 sn ayrı parça olmaz
    assert.deepEqual(planSegments(32), [0, 6, 12, 18, 24, 30]);
});

test('kopyalamada parçalar anahtar karelerden, en az 6 sn aralıkla', () => {
    const kf = [0, 2, 4, 6.5, 8, 10, 13, 20, 21, 27.5, 29];
    assert.deepEqual(planSegments(30, kf), [0, 6.5, 13, 20, 27.5]); // 29: sona 1,5 sn'den yakın, ayrı parça olmaz
});

test('VOD listesi: sonu belli, süreler doğru, başlangıç dakikasından başlayabilir', () => {
    const starts = [0, 6, 12, 18];
    const pl = buildPlaylist(starts, 22.5);
    assert.match(pl, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(pl, /#EXT-X-ENDLIST/);
    assert.match(pl, /#EXT-X-TARGETDURATION:6\n/);
    assert.match(pl, /#EXTINF:4\.500,\n3\.ts/);
    const from = buildPlaylist(starts, 22.5, 2);
    assert.match(from, /#EXT-X-MEDIA-SEQUENCE:2/);
    assert.equal(from.includes('0.ts'), false);
    assert.equal(segmentAt(starts, 0), 0);
    assert.equal(segmentAt(starts, 13), 2);
    assert.equal(segmentAt(starts, 18), 3);
    assert.equal(segmentAt(starts, 999), 3);
});

test('ffprobe paket listesinden anahtar kareler okunuyor', () => {
    assert.deepEqual(parseKeyframes('0.000000,K__\r\n0.041000,___\n4.004000,K_\n4.004000,K__\nN/A,K__\n2.5,__\n'), [0, 4.004]);
});

test('FFmpeg parça çıkışı: gerçek saniyeye kaydırma, parça sınırları, okuma hızı sınırı', () => {
    const e = new TranscodeEngine();
    const saved = TranscodeEngine._readRate;
    TranscodeEngine._readRate = true;
    try {
        const a = e._buildArgs({ video: 'C:/film.mkv', isFile: true, videoCopy: true, startTime: 600.2, encoder: 'libx264', normalizeAudio: false, vod: true },
            { pattern: 'C:\\h\\r1_%05d.ts', list: 'C:\\h\\r1.csv', startNumber: 100, offset: 600.2, times: [6, 12.5], readRate: 3 });
        const at = (k) => a[a.indexOf(k) + 1];
        assert.equal(at('-ss'), '600.2');
        assert.ok(a.indexOf('-readrate') < a.indexOf('-i'));
        assert.equal(at('-output_ts_offset'), '600.2');
        assert.equal(at('-f'), 'segment');
        assert.equal(at('-segment_times'), '6.000,12.500');
        assert.equal(at('-segment_start_number'), '100');
        assert.equal(a[a.length - 1], 'C:/h/r1_%05d.ts');
        assert.equal(at('-c:v'), 'copy');

        const t = e._buildArgs({ video: 'http://x/film.mp4', startTime: 60, encoder: 'libx264', normalizeAudio: false, vod: true },
            { pattern: 'p_%05d.ts', list: 'l.csv', startNumber: 10, offset: 60, times: [6], readRate: 3 });
        assert.equal(t.includes('zerolatency'), false);    // film: kaliteyi bozan canlı ayarı yok
        // Canlı yayında da yok: aynı bit hızında B-kareli kodlama belirgin daha net (VMAF ölçümü)
        const live = e._buildArgs({ video: 'http://x/canli.m3u8', encoder: 'libx264', normalizeAudio: false, isLive: true });
        assert.equal(live.includes('zerolatency'), false);
        assert.equal(live.includes('-tune'), false);
    } finally { TranscodeEngine._readRate = saved; }
});

test('oturum: TV\'nin istediği son parça konumu sınırlar; Dakikaya git için başka parçadan liste', () => {
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const { VodSession } = require('../src/VodHls');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vodtest-'));
    const s = new VodSession({ engine: new TranscodeEngine(), data: { video: 'x.mkv', isFile: true }, baseDir: base, duration: 100, startTime: 40 });
    try {
        assert.equal(s.first, 6);                        // 40. sn → 36 sn'de başlayan parça
        assert.equal(s.startSec, 36);
        assert.equal(s.requestedEnd(), Infinity);       // henüz istek yok: sınır yok
        s.lastReq = 7;
        assert.equal(s.requestedEnd(), 48);              // 7. parça 42–48 sn
        s.lastReq = s.count - 1;
        assert.equal(s.requestedEnd(), 100);
        assert.match(s.playlist(2), /#EXT-X-MEDIA-SEQUENCE:2\n/);
        assert.match(s.playlist(), /#EXT-X-MEDIA-SEQUENCE:6\n/);
        assert.match(s.playlist(9999), new RegExp(`#EXT-X-MEDIA-SEQUENCE:${s.count - 1}\n`));
        assert.equal(s.segmentAt(61), 10);

        // Sarma algılama: sıradaki parça normal, uzak parça = sarma
        const seeks = [];
        s.onSeek = (t) => seeks.push(t);
        s.lastReq = -1;
        s._noteRequest(6); s._noteRequest(7); s._noteRequest(7); s._noteRequest(8);
        assert.deepEqual(seeks, []);
        s._noteRequest(14);
        s._noteRequest(2);
        assert.deepEqual(seeks, [84, 12]);
    } finally {
        s.stop();
    }
});

test('YouTube görüntüsü kutunun açabildiği H.264 ise kopyalanır, değilse dönüştürülür', () => {
    const { remoteCopyOk } = require('../src/MediaInfo');
    assert.equal(remoteCopyOk({ vcodec: 'avc1.4D401F', height: 720, fps: 30 }), true);   // Main 3.1
    assert.equal(remoteCopyOk({ vcodec: 'avc1.4D4020', height: 720, fps: 60 }), true);   // 720p60 açılır
    assert.equal(remoteCopyOk({ vcodec: 'avc1.640028', height: 1080, fps: 30 }), true);  // High 4.0
    assert.equal(remoteCopyOk({ vcodec: 'avc1.64002A', height: 1080, fps: 60 }), false); // 1080p60, seviye 4.2
    assert.equal(remoteCopyOk({ vcodec: 'avc1.640033', height: 1440, fps: 30 }), false);
    assert.equal(remoteCopyOk({ vcodec: 'av01.0.08M.08', height: 720, fps: 30 }), false); // AV1
    assert.equal(remoteCopyOk({ vcodec: 'vp9', height: 720, fps: 30 }), false);
    assert.equal(remoteCopyOk({ vcodec: '', height: 720 }), false);
    // Canlı kanal listelerinde kare hızı bazen yazmaz: 720p'de sorun değil, 1080p'de (50 kare olabilir) kopyalanmaz
    assert.equal(remoteCopyOk({ vcodec: 'avc1.64001f', height: 720, fps: 0 }), true);
    assert.equal(remoteCopyOk({ vcodec: 'avc1.640028', height: 1080, fps: 0 }), false);
    assert.equal(remoteCopyOk({ vcodec: 'avc1.640028', height: 720, fps: 50 }), true);    // TRT 1
});

test('kalite: veryfast + crf 19, film ve canlı yayında (tavan yine maxrate)', () => {
    const e = new TranscodeEngine();
    const film = e._buildArgs({ video: 'http://x/f.m3u8', isHls: true, vod: true, encoder: 'libx264', height: 720 });
    assert.equal(film[film.indexOf('-preset') + 1], 'veryfast');
    assert.equal(film[film.indexOf('-crf') + 1], '19');
    assert.ok(film.includes('-maxrate'));
    const live = e._buildArgs({ video: 'http://x/c.m3u8', isLive: true, encoder: 'libx264', height: 720 });
    assert.equal(live[live.indexOf('-crf') + 1], '19');
    assert.ok(live.includes('-maxrate'));
    // Panelden seçilen hız ayarı geçerli kalır
    const chosen = e._buildArgs({ video: 'C:/f.mkv', isFile: true, encoder: 'libx264', height: 720, preset: 'superfast' });
    assert.equal(chosen[chosen.indexOf('-preset') + 1], 'superfast');
});

test('NVIDIA kodlayıcı: film ve canlı yayında yeni nesil kalite ayarı (kart destekliyorsa)', (t) => {
    const saved = [TranscodeEngine._nvencHq, TranscodeEngine._encoderSupport.nvenc];
    t.after(() => { [TranscodeEngine._nvencHq, TranscodeEngine._encoderSupport.nvenc] = saved; });
    TranscodeEngine._encoderSupport.nvenc = true;
    const e = new TranscodeEngine();
    const film = { video: 'C:/f.mkv', isFile: true, vod: true, encoder: 'nvenc', height: 720, maxrate: '2000k', bufsize: '4000k' };
    const val = (a, k) => a[a.indexOf(k) + 1];

    TranscodeEngine._nvencHq = true;
    let a = e._buildArgs(film);
    assert.deepStrictEqual([val(a, '-preset'), val(a, '-tune'), val(a, '-cq'), val(a, '-b:v'), val(a, '-maxrate')], ['p5', 'hq', '23', '0', '2000k']);
    assert.ok(a.includes('-temporal-aq') && a.includes('-spatial-aq'));
    assert.equal(val(a, '-b_ref_mode'), 'disabled');
    assert.equal(a.includes('-crf'), false);                      // crf x264'e özgü
    // Canlı yayın da aynı ayarla (ölçümde daha net, açılış daha geç değil)
    a = e._buildArgs({ video: 'http://x/c.m3u8', isLive: true, encoder: 'nvenc', height: 720, maxrate: '2000k' });
    assert.deepStrictEqual([val(a, '-preset'), val(a, '-tune'), val(a, '-b:v'), val(a, '-maxrate')], ['p5', 'hq', '0', '2000k']);
    // Kart yeni ayarı desteklemiyorsa eski ayar
    TranscodeEngine._nvencHq = false;
    a = e._buildArgs(film);
    assert.deepStrictEqual([val(a, '-preset'), val(a, '-b:v'), a.includes('-cq')], ['fast', '1500k', false]);
});

test('oturum: art arda sarmada kodlayıcı her basışta değil, son istenen yerden başlar; eski istekler biter', async () => {
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const { VodSession } = require('../src/VodHls');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vodseek-'));
    const s = new VodSession({ engine: new TranscodeEngine(), data: { video: 'x.mkv', isFile: true }, baseDir: base, duration: 6000 });
    const started = [];
    // Sahte kodlayıcı: başladığı parçayı 60 ms sonra bitirir
    s._startRun = function (i) {
        this._stopRun(); this._dropPending(); this._movedAt = Date.now();
        started.push(i);
        const run = this.run = { no: started.length, start: i, next: i, exited: false, code: null, list: 'yok', proc: { exitCode: 0 } };
        setTimeout(() => { if (this.run !== run) return; const f = path.join(base, i + '.ts'); fs.writeFileSync(f, 'x'); this.done.set(i, f); run.next = i + 1; }, 60);
    };
    try {
        assert.ok(await s.segment(0));
        s._movedAt = Date.now() + 500;   // yüklü bilgisayarda 5 sarma yavaş gelse de hepsi bekleme süresine sığsın
        const t0 = Date.now(), reqs = [];
        for (const i of [100, 200, 300, 400, 500]) { reqs.push(s.segment(i)); await new Promise(r => setTimeout(r, 30)); }
        const out = await Promise.all(reqs);
        assert.deepEqual(out.map(Boolean), [false, false, false, false, true]);
        assert.deepEqual(started, [0, 500]);
        assert.ok(Date.now() - t0 < 1500, 'bekleme her basışta uzamaz');
        // Tek başına sarma beklemez
        await new Promise(r => setTimeout(r, 450));
        const t1 = Date.now();
        assert.ok(await s.segment(50));
        assert.ok(Date.now() - t1 < 350);
        // Sarıp hemen eski yere dönünce bekleyen başlatma iptal olur
        const far = s.segment(900);
        await new Promise(r => setTimeout(r, 30));
        assert.ok(await s.segment(50));
        assert.equal(await far, null);
        await new Promise(r => setTimeout(r, 450));
        assert.equal(started.includes(900), false);
    } finally { s.stop(); await new Promise(r => setTimeout(r, 1600)); fs.rmSync(base, { recursive: true, force: true }); }
});

/** Kodlayıcısı sahte film oturumu: script(i, n) çalışmanın nasıl biteceğini söyler */
function fakeSession(script, opts = {}) {
    const os = require('os'), path = require('path'), fs = require('fs');
    const { VodSession } = require('../src/VodHls');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vodnet-'));
    const s = new VodSession({ engine: new TranscodeEngine(), data: { video: 'http://x/v.mp4' }, baseDir: base, duration: 6000, netRetryMs: 100, ...opts });
    const started = [];
    s._startRun = function (i) {
        this._stopRun(); this._dropPending(); this._movedAt = Date.now();
        started.push(i);
        const run = this.run = { no: started.length, start: i, next: i, exited: false, code: null, list: path.join(base, started.length + '.csv'), proc: { exitCode: 0 } };
        const w = script(i, started.length);
        fs.writeFileSync(run.list, w.parts.map((dur, k) => { const n = i + k, f = `r${run.no}_${String(n).padStart(5, '0')}.ts`; fs.writeFileSync(path.join(this.dir, f), 'x'); return `${f},${n * 6},${n * 6 + dur}`; }).join('\n') + '\n');
        run.net = !!w.net;
        if (w.code !== undefined) { this._scan(run); run.code = w.code; run.exited = true; }
    };
    return { s, started, end: async () => { s.stop(); await new Promise(r => setTimeout(r, 1600)); fs.rmSync(base, { recursive: true, force: true }); } };
}

test('internet kopunca FFmpeg "bitti" dese de film bitmiş sayılmaz: yarım parça atılır, bağlantı gelince sürer', async () => {
    // 1. çalışma 3 parça + yarım parça verip kod 0 ile kapanır; 2–3 bağlanamaz; 4. çalışır
    const { s, started, end } = fakeSession((i, n) => (n === 1 ? { parts: [6, 6, 6, 2], net: true, code: 0 } : n < 4 ? { parts: [], net: true, code: 4294967158 } : { parts: [6, 6] }));
    try {
        for (const i of [0, 1, 2]) assert.ok(await s.segment(i));
        const f = await s.segment(3);
        assert.ok(f && /r4_00003\.ts$/.test(f), 'yarım parça verilmedi, yeniden hazırlandı');
        assert.deepEqual(started, [0, 3, 3, 3]);
        assert.equal(s.stats.netCuts, 1);
        assert.ok(s.summary().some(l => /İnternet 1 kez koptu/.test(l)));
    } finally { await end(); }
});

test('gerçekten biten kaynakta ve hiç açılmayan adreste beklenmez', async () => {
    const a = fakeSession((i, n) => ({ parts: n === 1 ? [6, 6, 2] : [], code: 0 }));   // bildirilenden kısa film
    const b = fakeSession(() => ({ parts: [], net: true, code: 4294967158 }));         // ilk parça hiç gelmedi
    try {
        for (const i of [0, 1, 2]) assert.ok(await a.s.segment(i));
        const t = Date.now();
        assert.equal(await a.s.segment(3), null);
        assert.equal(await b.s.segment(0), null);
        assert.ok(Date.now() - t < 2000);
    } finally { await Promise.all([a.end(), b.end()]); }
});

test('sarıp geri dönünce hazır parçalar bitmeden kodlayıcı eksik yere gelir', async () => {
    const { s, started, end } = fakeSession((i) => ({ parts: i === 0 ? new Array(12).fill(6) : [6, 6] }));
    try {
        for (const i of [0, 1, 2, 3]) assert.ok(await s.segment(i));
        await new Promise(r => setTimeout(r, 450));
        assert.ok(await s.segment(500));
        assert.ok(await s.segment(4));            // tek istek: eski bağlantıdan kalma olabilir, taşınmaz
        assert.deepEqual(started, [0, 500]);
        for (const i of [5, 6, 7]) assert.ok(await s.segment(i));
        assert.deepEqual(started, [0, 500]);
        assert.equal(s.done.has(0), true);         // az önce izlenen yer silinmedi
        assert.ok(await s.segment(8));            // 12. parça yok: 4 parça (24 sn) önceden başlanır
        assert.deepEqual(started, [0, 500, 12]);
        for (const v of s._left) v.at -= 11 * 60000;               // 11 dk sonra silinir
        s._prune(500);
        assert.equal(s.done.has(0), false);
    } finally { await end(); }
});

test('internet kopması FFmpeg satırlarından tanınır; sitenin reddi kopma sayılmaz', () => {
    const { NET_RE } = require('../src/VodHls');
    for (const l of ['Connection to tcp://a.com:443 failed: Error number -138 occurred', 'Failed to resolve hostname a.com: No such host is known.', 'Will reconnect at 100 in 0 second(s), error=I/O error.', '[tcp] Connection refused']) assert.match(l, NET_RE);
    for (const l of ['HTTP error 403 Forbidden', 'HTTP error 429 Too Many Requests', 'Invalid data found when processing input', 'frame= 10 fps=25']) assert.doesNotMatch(l, NET_RE);
});
