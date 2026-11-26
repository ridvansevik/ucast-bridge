/**
 * YouTube altyazıları: aday sırası, json3 → SRT, önbellek ve yedek aday, gönderim hattına bağlantı.
 * yt-dlp ve ağ sahtedir: YouTube'a istek atılmaz, TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const { candidates, json3ToSrt, srtTime } = require('../src/YouTubeSubtitles');
const { YouTubeSubtitleService } = require('../src/services/YouTubeSubtitleService');
const { CastPipeline } = require('../src/services/CastPipeline');

const ID = 'dQw4w9WgXcQ';
const URL_ = `https://www.youtube.com/watch?v=${ID}`;
const quiet = { info() {}, warn() {}, error() {}, success() {} };
const j3 = (u) => [{ ext: 'vtt', url: u + '&fmt=vtt' }, { ext: 'json3', url: u + '&fmt=json3' }];

const INFO = {
    subtitles: { en: j3('https://yt/en'), live_chat: j3('https://yt/chat') },
    automatic_captions: {
        'en-orig': j3('https://yt/a?lang=en'),
        en: j3('https://yt/a?lang=en&x=1'),
        tr: j3('https://yt/a?lang=en&tlang=tr')
    }
};

test('adaylar: önce bütün dillerin gerçek altyazısı, sonra otomatik, en son çeviri', () => {
    const c = candidates(INFO, ['tr', 'en']);
    assert.deepStrictEqual(c.map(x => `${x.lang}:${x.kind}`), ['en:manual', 'en:auto', 'en:auto', 'tr:translated']);
    assert.ok(c.every(x => x.url.endsWith('fmt=json3')));
    assert.ok(!c.some(x => x.url.includes('chat')));
    assert.deepStrictEqual(candidates({}, ['tr']), []);
    assert.deepStrictEqual(candidates(null, ['tr']), []);
});

test('json3 → SRT: boş olaylar atılır, üst üste binen kesilir', () => {
    const srt = json3ToSrt({ events: [
        { tStartMs: 0, dDurationMs: 5000 },                                  // segs yok (pencere tanımı)
        { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'Merhaba ' }, { utf8: 'dünya' }] },
        { tStartMs: 2500, dDurationMs: 3000, segs: [{ utf8: '\n' }] },       // sadece satır sonu
        { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: 'İkinci' }] },
        { tStartMs: 3661001, dDurationMs: 1000, segs: [{ utf8: 'Son' }] }
    ] });
    assert.strictEqual(srt, [
        '1', '00:00:01,000 --> 00:00:03,000', 'Merhaba dünya', '',
        '2', '00:00:03,000 --> 00:00:05,000', 'İkinci', '',
        '3', '01:01:01,001 --> 01:01:02,001', 'Son', ''
    ].join('\n'));
    assert.strictEqual(json3ToSrt({}), '');
    assert.strictEqual(srtTime(-5), '00:00:00,000');
});

function service({ enabled = true, langs = 'tr,en', responses = {}, info = INFO } = {}) {
    const calls = { info: 0, fetch: [] };
    let t = 0;
    const cfg = { youtubeSubtitles: enabled, subtitleLang: langs };
    const svc = new YouTubeSubtitleService({
        extractor: { subtitleInfo: async (u) => { calls.info++; assert.strictEqual(u, URL_); return info; } },
        config: { get: (k) => cfg[k] },
        fetchImpl: async (u) => {
            calls.fetch.push(u);
            const r = Object.keys(responses).find(k => u.startsWith(k));
            if (!r) return { ok: false, status: 429 };
            return { ok: true, status: 200, json: async () => responses[r] };
        },
        now: () => t, logger: quiet
    });
    return { svc, calls, cfg, tick: (ms) => { t += ms; } };
}
const ONE = { events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'Hi' }] }] };

test('servis: ilk aday reddedilirse sıradakine geçer, sonuç önbellekte kalır', async () => {
    const { svc, calls, tick } = service({ responses: { 'https://yt/a?lang=en&fmt': ONE } });
    const r = await svc.find(`https://youtu.be/${ID}`);
    assert.deepStrictEqual({ lang: r.lang, kind: r.kind, label: r.label }, { lang: 'en', kind: 'auto', label: 'İngilizce (otomatik)' });
    assert.ok(r.srt.includes('Hi'));
    assert.strictEqual(calls.fetch.length, 2);                 // gerçek İngilizce 429, sonra otomatik
    tick(20 * 60 * 1000);
    await svc.find(URL_);
    assert.strictEqual(calls.info, 1);
});

test('servis: bulunamazsa null, kısa süre sonra yeniden dener; kapalıysa / YouTube değilse aramaz', async () => {
    const { svc, calls, tick, cfg } = service();
    assert.strictEqual(await svc.find(URL_), null);
    assert.strictEqual(calls.fetch.length, 3);                 // en fazla 3 aday
    await svc.find(URL_);
    assert.strictEqual(calls.info, 1);
    tick(6 * 60 * 1000);
    await svc.find(URL_);
    assert.strictEqual(calls.info, 2);
    assert.strictEqual(svc.wants('https://vimeo.com/1'), false);
    cfg.youtubeSubtitles = false;
    assert.strictEqual(svc.wants(URL_), false);
    assert.strictEqual(await svc.find(URL_), null);
    assert.strictEqual(calls.info, 2);
});

test('etiketler', () => {
    assert.strictEqual(YouTubeSubtitleService.label({ lang: 'tr', kind: 'manual' }), 'Türkçe');
    assert.strictEqual(YouTubeSubtitleService.label({ lang: 'tr', kind: 'translated' }), 'Türkçe (otomatik çeviri)');
    assert.strictEqual(YouTubeSubtitleService.label({ lang: 'de', kind: 'auto' }), 'de (otomatik)');
});

test('gönderim hattı: YouTube altyazısı bulunursa kullanılır, hata gönderimi durdurmaz', async () => {
    const logs = [];
    const logger = { ...quiet, info: (_t, m) => logs.push(m), warn: (_t, m) => logs.push(m) };
    const mk = (youtubeSubs) => new CastPipeline({ logger, youtubeSubs });
    const found = { srt: '1\n00:00:00,000 --> 00:00:01,000\nHi\n', lang: 'en', kind: 'manual', label: 'İngilizce' };
    assert.strictEqual(await mk(undefined).youtubeSubtitle(URL_), null);
    assert.strictEqual(await mk({ wants: () => false, find: () => assert.fail() }).youtubeSubtitle(URL_), null);
    assert.deepStrictEqual(await mk({ wants: () => true, find: async () => found }).youtubeSubtitle(URL_), found);
    assert.strictEqual(await mk({ wants: () => true, find: async () => { throw new Error('yt-dlp yok'); } }).youtubeSubtitle(URL_), null);
    assert.ok(logs.some(m => m.includes('İngilizce')) && logs.some(m => m.includes('yt-dlp yok')));
});
