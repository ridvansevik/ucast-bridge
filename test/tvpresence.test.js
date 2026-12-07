/**
 * TV kendi kumandasıyla kapatılınca: oynatma duraklatılmış sayılır, istatistik saymaz, uzun sürerse biter.
 * TV'ye ya da ağa gidilmez: istekler, "açığım" sinyali ve saat sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PlaybackService } = require('../src/services/PlaybackService');
const { TvPresence } = require('../src/services/TvPresence');
const { WatchStats } = require('../src/WatchStats');

const TV = '192.168.1.50';
const MIN = 60000;

function setup({ devices = [] } = {}) {
    let clock = 1_000_000_000_000;
    const now = () => clock;
    const playback = new PlaybackService({ now, logger: { warn() { } } });
    const gone = [];
    const logs = [];
    const p = new TvPresence({
        playback, now, devices: () => devices, resolveIp: () => TV,
        logger: { info: (t, m) => logs.push(m), warn() { } }, onGone: (pb) => gone.push(pb)
    });
    // Sahte istek: res 'close' olayını elle tetikleriz
    const request = (ip = TV) => {
        const res = new EventEmitter();
        p.track({ socket: { remoteAddress: '::ffff:' + ip } }, res);
        return () => res.emit('close');
    };
    const ended = [];
    playback.on('ended', (pb, reason) => ended.push(reason));
    return { p, playback, request, gone, logs, ended, tick: (ms) => { clock += ms; }, now };
}

test('TV yayını çekmeyi bırakınca duraklatılmış sayılır (konum TV\'nin gittiği an), dönünce sürer', () => {
    const { p, playback, request, tick, now } = setup();
    const pb = playback.start({ videoUrl: 'http://pc/vod/index.m3u8', tvIp: TV, seekable: true, duration: 3600 });
    // TV parça parça çekiyor: kısa istekler
    for (let i = 0; i < 5; i++) { tick(10000); request()(); }
    assert.strictEqual(p.check(), 'on');
    const leftAt = now();
    tick(90000);
    assert.strictEqual(p.check(), 'on', 'kısa ara (tampon) TV kapandı sayılmaz');
    tick(60000);
    assert.strictEqual(p.check(), 'away');
    assert.strictEqual(pb.isPlaying, false);
    assert.strictEqual(pb.pausedAt, leftAt);
    assert.strictEqual(Math.round(playback.position(pb)), 50);
    // TV yeniden çekiyor
    tick(30000);
    request()();
    assert.strictEqual(p.check(), 'on');
    assert.strictEqual(pb.isPlaying, true);
    assert.strictEqual(Math.round(playback.position(pb)), 50);
});

test('açık uzun bağlantı (canlı yayın) sürdükçe TV izliyor sayılır; bağlantı kapanırsa ve dönmezse biter', () => {
    const { p, playback, request, tick, gone, ended } = setup();
    const pb = playback.start({ videoUrl: 'http://pc/proxy/stream.ts', tvIp: TV, seekable: false });
    const close = request();
    tick(60 * MIN);
    assert.strictEqual(p.check(), 'on');
    close();
    tick(3 * MIN);
    assert.strictEqual(p.check(), 'away');
    tick(29 * MIN);
    assert.strictEqual(p.check(), 'gone');
    assert.deepStrictEqual(gone, [pb]);
    assert.deepStrictEqual(ended, ['tv-off']);
    assert.strictEqual(playback.current, null);
});

test('başka cihazın isteği TV sayılmaz; TV sunucudan hiç çekmiyorsa (doğrudan oynatma) ve sinyal yoksa dokunulmaz', () => {
    const { p, playback, request, tick } = setup();
    const pb = playback.start({ videoUrl: 'https://cdn.example/video.mp4', tvIp: TV, seekable: true, duration: 3600 });
    tick(10 * MIN);
    request('192.168.1.77')(); // telefon paneli
    tick(50 * MIN);
    assert.strictEqual(p.check(), 'on');
    assert.strictEqual(pb.isPlaying, true);
});

test('"açığım" sinyali kesilince TV kapalı sayılır; panelden duraklatılmış oynatma da 30 dk sonra biter', () => {
    const devices = [{ ip: TV, lastSeen: 0 }];
    const { p, playback, tick, now, ended } = setup({ devices });
    const pb = playback.start({ videoUrl: 'https://cdn.example/video.mp4', tvIp: TV, seekable: true, duration: 7200 });
    devices[0].lastSeen = now();
    tick(5 * MIN);
    devices[0].lastSeen = now();
    playback.pause(); // panelden duraklatıldı
    tick(60000);
    assert.strictEqual(p.check(), 'on');
    tick(60000);
    assert.strictEqual(p.check(), 'away');
    tick(30 * MIN);
    assert.strictEqual(p.check(), 'gone');
    assert.deepStrictEqual(ended, ['tv-off']);
    assert.ok(pb);
});

test('sinyal bu oynatmadan önce kesilmişse (hiç gelmiyor) bir şey söylemez', () => {
    const devices = [{ ip: TV, lastSeen: 1 }];
    const { p, playback, tick } = setup({ devices });
    playback.start({ videoUrl: 'https://cdn.example/video.mp4', tvIp: TV, seekable: true, duration: 3600 });
    tick(20 * MIN);
    assert.strictEqual(p.check(), 'on');
});

test('istatistik: TV\'nin gittiği andan sonra sayılan süre geri alınır', () => {
    let clock = new Date(2026, 11, 7, 20, 0, 0).getTime();
    const now = () => clock;
    const stats = new WatchStats({ file: null, now });
    const playback = new PlaybackService({ now, logger: { warn() { } } });
    const pb = playback.start({ videoUrl: 'http://pc/proxy/stream.ts', sourceUrl: 'https://x.com/i/broadcasts/AAA', title: 'Haber', tvIp: TV, seekable: false });
    for (let i = 0; i < 20; i++) { clock += 30000; stats.tick(pb); } // 10 dk izlendi
    const leftAt = clock;
    for (let i = 0; i < 5; i++) { clock += 30000; stats.tick(pb); } // TV kapandı ama 2,5 dk daha sayıldı
    playback.pause(leftAt);
    clock += 30000; stats.tick(pb);
    clock += 30000; stats.tick(pb); // ikinci kez geri alınmaz
    const s = stats.summary(1);
    assert.strictEqual(s.total, 600);
    playback.resume();
    clock += 30000; stats.tick(pb);
    assert.ok(stats.summary(1).total > 600);
});
