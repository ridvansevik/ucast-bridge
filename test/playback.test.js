/**
 * PlaybackService: oynatma durumu, konum tahmini, olaylar. Sahte saatle çalışır.
 */
const test = require('node:test');
const assert = require('node:assert');
const { PlaybackService } = require('../src/services/PlaybackService');

const quiet = { warn() {} };
function mk(opts = {}) {
    const clock = { t: 1_000_000 };
    const svc = new PlaybackService({ now: () => clock.t, logger: quiet, ...opts });
    const events = [];
    for (const e of ['started', 'ended', 'paused', 'resumed']) svc.on(e, (pb, why) => events.push(why ? [e, pb.title, why] : [e, pb.title]));
    return { svc, clock, events };
}

test('start: çalışma alanlarını hizmet kurar, öncekisi "replaced" ile biter', () => {
    const { svc, clock, events } = mk();
    const a = svc.start({ title: 'A', startedAt: 5, isPlaying: false, pausedMs: 99 }, { lastCast: { videoUrl: 'a' }, recordSource: { url: 'r' } });
    assert.deepStrictEqual([a.startedAt, a.isPlaying, a.pausedAt, a.pausedMs], [1_000_000, true, 0, 0]);
    assert.strictEqual(svc.current, a);
    assert.ok(svc.isCurrent(a));
    assert.deepStrictEqual(svc.lastCast, { videoUrl: 'a' });
    assert.deepStrictEqual(svc.recordSource, { url: 'r' });

    clock.t += 1000;
    svc.start({ title: 'B' }, { subSync: { subtitle: 's.srt' } });
    assert.strictEqual(svc.lastCast, null);
    assert.strictEqual(svc.recordSource, null);
    assert.deepStrictEqual(svc.subSync, { subtitle: 's.srt', startedAt: 1_001_000 });
    assert.ok(!svc.isCurrent(a));
    assert.deepStrictEqual(events, [['started', 'A'], ['ended', 'A', 'replaced'], ['started', 'B']]);
});

test('konum: geçen süre − duraklatma, başlangıç dakikası eklenir', () => {
    const { svc, clock, events } = mk();
    svc.start({ title: 'Film', startOffset: 600 });
    clock.t += 60_000;
    assert.strictEqual(svc.position(), 660);
    svc.pause();
    clock.t += 30_000; // duraklatılmışken sayaç durur
    assert.strictEqual(svc.position(), 660);
    svc.resume();
    clock.t += 10_000;
    assert.strictEqual(svc.position(), 670);
    assert.strictEqual(svc.current.pausedMs, 30_000);
    assert.deepStrictEqual(events.slice(1), [['paused', 'Film'], ['resumed', 'Film']]);
    assert.strictEqual(svc.resume(), false); // zaten oynuyor
    assert.strictEqual(new PlaybackService().position(), 0);
});

test('konum sınırı (VOD) ve TV\'nin kendi sarması', () => {
    let limit = null;
    const { svc, clock } = mk({ positionLimit: () => limit });
    const pb = svc.start({ title: 'Film' });
    clock.t += 100_000;
    assert.strictEqual(svc.position(), 100);
    limit = 40;
    assert.strictEqual(svc.position(), 40);
    limit = null;
    svc.setPosition(pb, 1200);
    assert.strictEqual(svc.position(), 1200);
    clock.t += 5000;
    assert.strictEqual(svc.position(), 1205);
    svc.pause();
    svc.restart(pb, { videoUrl: 'u2', startOffset: 300 });
    assert.deepStrictEqual([pb.videoUrl, pb.isPlaying, pb.pausedAt, svc.position()], ['u2', true, 0, 300]);
});

test('applyKey: durdur / duraklat / devam', () => {
    const { svc, events } = mk();
    svc.applyKey('stop'); // yayın yokken bir şey olmaz
    assert.deepStrictEqual(events, []);
    svc.start({ title: 'X' }, { lastCast: { v: 1 } });
    svc.applyKey('pause');
    svc.applyKey('pause'); // tekrar duraklatma: konum yine kaydedilsin diye olay yayılır
    svc.applyKey('play');
    svc.applyKey('volume_up'); // durumu etkilemez
    svc.applyKey('stop');
    assert.strictEqual(svc.current, null);
    assert.strictEqual(svc.lastCast, null);
    assert.deepStrictEqual(events, [['started', 'X'], ['paused', 'X'], ['paused', 'X'], ['resumed', 'X'], ['ended', 'X', 'remote']]);
});

test('stop: yayın yoksa da son gönderim temizlenir; dinleyici hatası oynatmayı bozmaz', () => {
    const warns = [];
    const svc = new PlaybackService({ logger: { warn: (t, m) => warns.push(m) } });
    svc.lastCast = { v: 1 };
    assert.strictEqual(svc.stop('sleep'), null);
    assert.strictEqual(svc.lastCast, null);
    svc.on('started', () => { throw new Error('bozuk dinleyici'); });
    const pb = svc.start({ title: 'Y' });
    assert.strictEqual(svc.current, pb);
    assert.strictEqual(warns.length, 1);
    assert.match(warns[0], /bozuk dinleyici/);
});

test('view: konum, hizalama ve dış alanlar', () => {
    const { svc, clock } = mk({ decorate: (pb) => ({ autoNext: pb.title === 'Bölüm 1' ? { inSec: 20 } : null }) });
    assert.strictEqual(svc.view(), null);
    svc.start({ title: 'Bölüm 1', startOffset: 10 }, { subSync: { subtitle: 'a.srt' } });
    clock.t += 2400;
    const v = svc.view();
    assert.strictEqual(v.positionSec, 12);
    assert.strictEqual(v.subSync, true);
    assert.deepStrictEqual(v.autoNext, { inSec: 20 });
    svc.subSync = { subtitle: 'a.srt', startedAt: 1 }; // başka oynatmaya ait
    assert.strictEqual(svc.view().subSync, false);
});
