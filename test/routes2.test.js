/**
 * server.js'den ayrılan ikinci dilim: uyku zamanlayıcısı (SleepService), favoriler, zamanlı yayın,
 * film katalogları, öneriler, internetten altyazı. Hizmetler sahtedir: TV'ye komut gitmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { AppContext } = require('../src/core/AppContext');
const { AppError } = require('../src/core/AppError');
const { RouteModule } = require('../src/core/RouteModule');
const { SleepService } = require('../src/services/SleepService');
const { FavoritesRoutes } = require('../src/routes/FavoritesRoutes');
const { ScheduleRoutes } = require('../src/routes/ScheduleRoutes');
const { CatalogRoutes } = require('../src/routes/CatalogRoutes');
const { RecsRoutes } = require('../src/routes/RecsRoutes');
const { SubsRoutes } = require('../src/routes/SubsRoutes');

const quietLogger = { info() {}, warn() {}, error() {}, success() {} };
const errors = {
    sendError: (res, status, message, extra = {}) => res.status(status).json({ success: false, error: message, code: extra.code || 'ERROR', hint: extra.hint || '' }),
    handleError: (res, err, context = '') => res.status(500).json({ success: false, error: err.message, code: 'INTERNAL', context }),
    explainError: (err) => ({ message: err.message, detail: err.message })
};
const mkCtx = (services, config = {}) => {
    const ctx = new AppContext({ config: { get: (k) => config[k] }, logger: quietLogger, errors });
    for (const [k, v] of Object.entries(services)) ctx.register(k, v);
    return ctx;
};
async function serve(ctx, modules) {
    const app = express();
    app.use(express.json());
    for (const M of modules) new M(ctx).mount(app);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
const call = async (url, opts = {}) => {
    const r = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    return { status: r.status, body: await r.json() };
};

/** Elle ilerletilen saat + zamanlayıcılar (gerçek bekleme yok) */
function fakeClock(start = 1_000_000) {
    let t = start, id = 0;
    const jobs = new Map();
    const timers = {
        setTimeout: (fn, ms) => { jobs.set(++id, { fn, at: t + ms }); return id; },
        setInterval: (fn, ms) => { jobs.set(++id, { fn, at: t + ms, every: ms }); return id; },
        clearTimeout: (i) => jobs.delete(i),
        clearInterval: (i) => jobs.delete(i)
    };
    const advance = async (ms) => {
        const end = t + ms;
        for (;;) {
            const next = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            const [i, j] = next;
            t = j.at;
            if (j.every) j.at += j.every; else jobs.delete(i);
            j.fn(); // beklenmez: iş kendi içinde yeni bir zamanlayıcı kurabilir (ör. TV kapatma gecikmesi)
            for (let k = 0; k < 5; k++) await new Promise(r => setImmediate(r));
        }
        t = end;
    };
    return { now: () => t, timers, advance, pending: () => jobs.size };
}

function sleepSetup(pb) {
    const clock = fakeClock();
    const keys = [], stops = [];
    const state = { pb, pos: 0 };
    const svc = new SleepService({
        playback: () => state.pb, position: () => state.pos, tvIp: () => '10.0.0.9',
        stopPlayback: () => { stops.push(1); state.pb = null; }, sendKey: async (ip, k) => keys.push(`${ip}:${k}`),
        logger: quietLogger, now: clock.now, timers: clock.timers, powerDelayMs: 1500
    });
    return { svc, clock, keys, stops, state };
}

test('AppError: durum + kod taşır, RouteModule olduğu gibi JSON\'a çevirir', async () => {
    const e = new AppError('X', 'olmadı', { status: 409, hint: 'ipucu' });
    assert.ok(AppError.is(e) && !AppError.is(new Error('a')));
    assert.ok(AppError.is(Object.assign(new Error('b'), { status: 404, code: 'NF' })), 'aynı biçimdeki eski hatalar da');
    class R extends RouteModule { routes(r) { r.get('/x', this.handle(() => { throw e; })); } }
    const srv = await serve(mkCtx({}), [R]);
    try {
        const r = await call(srv.base + '/x');
        assert.strictEqual(r.status, 409);
        assert.deepStrictEqual(r.body, { success: false, error: 'olmadı', code: 'X', hint: 'ipucu' });
    } finally { await srv.close(); }
});

test('SleepService: dakika kipi durdurur ve TV\'yi kapatır', async () => {
    const { svc, clock, keys, stops } = sleepSetup({ resumeKey: 'a', duration: 100, seekable: true, title: 'Film' });
    const st = svc.set({ minutes: 30, powerOff: true });
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.remainingSec, 1800);
    await clock.advance(29 * 60000);
    assert.strictEqual(svc.state().remainingSec, 60);
    assert.deepStrictEqual(keys, []);
    await clock.advance(60000 + 2000);
    assert.deepStrictEqual(stops, [1]);
    assert.deepStrictEqual(keys, ['10.0.0.9:stop', '10.0.0.9:power']);
    assert.strictEqual(svc.state().active, false);
});

test('SleepService: iptal, geçersiz süre, eski zamanlayıcının yerine yenisi', async () => {
    const { svc, clock, keys } = sleepSetup(null);
    assert.throws(() => svc.set({ minutes: 700 }), { code: 'BAD_INPUT' });
    assert.throws(() => svc.set({ minutes: 'abc' }), { code: 'BAD_INPUT' });
    svc.set({ minutes: 10 });
    svc.set({ minutes: 20 });
    assert.strictEqual(clock.pending(), 1, 'önceki zamanlayıcı silinir');
    svc.set({ minutes: 0 });
    assert.strictEqual(svc.state().active, false);
    await clock.advance(30 * 60000);
    assert.deepStrictEqual(keys, []);
});

test('SleepService: "bu bölüm bitince" jenerikte durur, video değişirse iptal olur', async () => {
    const pb = { resumeKey: 'dizi-s1b1', duration: 2700, credits: 2580, seekable: true, title: 'Bölüm 1' };
    const s1 = sleepSetup(pb);
    s1.state.pos = 2500;
    const st = s1.svc.set({ untilEnd: true });
    assert.strictEqual(st.untilEnd, true);
    assert.strictEqual(st.atCredits, true);
    assert.strictEqual(st.remainingSec, 80);
    s1.state.pos = 2579;
    await s1.clock.advance(2000);
    assert.deepStrictEqual(s1.keys, []);
    s1.state.pos = 2581;
    await s1.clock.advance(2000);
    assert.deepStrictEqual(s1.keys, ['10.0.0.9:stop']);

    const s2 = sleepSetup({ ...pb });
    s2.svc.set({ untilEnd: true });
    s2.state.pb = { ...pb, resumeKey: 'baska-video' };
    await s2.clock.advance(2000);
    assert.strictEqual(s2.svc.state().active, false);
    assert.deepStrictEqual(s2.keys, []);

    const s3 = sleepSetup({ resumeKey: 'canli', seekable: false });
    assert.throws(() => s3.svc.set({ untilEnd: true }), { code: 'SLEEP_NO_END', status: 409 });
});

test('ScheduleRoutes + FavoritesRoutes', async () => {
    const ran = [];
    const scheduler = {
        items: [{ id: 's1', url: 'http://x', powerOn: true }],
        list() { return this.items; },
        upsert(b) { if (!b.url) throw new Error('Yayın linki gerekli.'); const it = { id: 's2', ...b }; this.items.push(it); return it; },
        remove(id) { const n = this.items.length; this.items = this.items.filter(x => x.id !== id); return this.items.length < n; },
        runner: async (s) => { ran.push(s); if (s.url === 'bozuk') throw new Error('TV yanıt vermedi'); }
    };
    const favorites = { version: 3, items: [], get() { return { items: this.items, version: this.version }; }, set(items) { if (!Array.isArray(items)) throw new Error('Favoriler liste olmalı.'); this.items = items; this.version++; return this.get(); } };
    const sleep = sleepSetup(null).svc;
    const srv = await serve(mkCtx({ scheduler, favorites, sleep }), [FavoritesRoutes, ScheduleRoutes]);
    try {
        assert.strictEqual((await call(srv.base + '/api/schedules', { method: 'POST', body: {} })).body.code, 'BAD_SCHEDULE');
        assert.strictEqual((await call(srv.base + '/api/schedules', { method: 'POST', body: { url: 'http://y' } })).body.schedules.length, 2);
        assert.strictEqual((await call(srv.base + '/api/schedules/yok', { method: 'DELETE' })).status, 404);
        await call(srv.base + '/api/schedules/s1/run', { method: 'POST' });
        assert.strictEqual(ran[0].powerOn, false, 'şimdi denerken TV açılmaya çalışılmaz');
        scheduler.items[0].url = 'bozuk';
        const bad = await call(srv.base + '/api/schedules/s1/run', { method: 'POST' });
        assert.strictEqual(bad.status, 500);
        assert.strictEqual(bad.body.context, 'cast');

        assert.strictEqual((await call(srv.base + '/api/sleep', { method: 'POST', body: { minutes: 999 } })).status, 400);
        let r = await call(srv.base + '/api/sleep', { method: 'POST', body: { minutes: 15 } });
        assert.strictEqual(r.body.sleep.minutes, 15);
        assert.strictEqual((await call(srv.base + '/api/sleep')).body.sleep.active, true);
        r = await call(srv.base + '/api/sleep', { method: 'POST', body: { untilEnd: true } });
        assert.strictEqual(r.status, 409);
        sleep.set({ minutes: 0 });

        assert.strictEqual((await call(srv.base + '/api/favorites', { method: 'PUT', body: { items: [], baseVersion: 1 } })).body.code, 'FAVORITES_CONFLICT');
        assert.strictEqual((await call(srv.base + '/api/favorites', { method: 'PUT', body: { items: 'x', baseVersion: 3 } })).status, 400);
        r = await call(srv.base + '/api/favorites', { method: 'PUT', body: { items: [{ url: 'u' }], baseVersion: 3 } });
        assert.strictEqual(r.body.version, 4);
        assert.deepStrictEqual((await call(srv.base + '/api/favorites')).body.items, [{ url: 'u' }]);
    } finally { await srv.close(); }
});

test('CatalogRoutes, RecsRoutes, SubsRoutes: hata kodları ve cevaplar', async () => {
    const searched = [];
    const mediaExtractor = { search: async (q) => { searched.push(q); return [{ title: 'Tosun Paşa' }]; } };
    const archive = {
        MAX_YEAR: 1930,
        search: async (q) => { if (q === 'kapali') throw new Error('ETIMEDOUT'); return [{ id: 'a' }]; },
        resolve: async (id) => { if (id === 'yok') throw Object.assign(new Error('Bu kayıtta video yok.'), { code: 'ARCHIVE_NO_VIDEO' }); return { id }; }
    };
    const tmdb = { configured: () => true, check: async () => { throw Object.assign(new Error('401'), { code: 'TMDB_BAD_KEY' }); } };
    const recommender = { folders: () => ['D:/Filmler'], watched: new Set(['x']), tonight: async (o) => ({ opts: o }), forYou: async () => { throw new Error('beklenmeyen'); } };
    const subs = { configured: () => false, quota: null, autoFind: async () => null };
    const srv = await serve(mkCtx({ mediaExtractor, archive, tmdb, recommender, subs }, { subtitleLang: 'tr' }), [CatalogRoutes, RecsRoutes, SubsRoutes]);
    try {
        assert.strictEqual((await call(srv.base + '/api/films/search?q=')).body.code, 'MISSING_INPUT');
        await call(srv.base + '/api/films/search?q=Kemal Sunal');
        await call(srv.base + '/api/films/search?q=komedi filmleri');
        assert.deepStrictEqual(searched, ['Kemal Sunal türk filmi full', 'komedi filmleri']);
        assert.strictEqual((await call(srv.base + '/api/archive/search?q=x')).body.maxYear, 1930);
        assert.strictEqual((await call(srv.base + '/api/archive/search?q=kapali')).body.code, 'ARCHIVE_UNREACHABLE');
        assert.strictEqual((await call(srv.base + '/api/archive/resolve?id=yok')).status, 404);

        let r = await call(srv.base + '/api/recs/status');
        assert.deepStrictEqual([r.body.configured, r.body.watchedCount, r.body.customFolders], [true, 1, false]);
        assert.ok(r.body.moods && Object.keys(r.body.moods).length > 0);
        r = await call(srv.base + '/api/recs/status?check=1');
        assert.deepStrictEqual([r.status, r.body.code], [401, 'TMDB_BAD_KEY']);
        r = await call(srv.base + '/api/recs/tonight?mood=komik&tr=1&page=99');
        assert.deepStrictEqual(r.body.opts, { mood: 'komik', max: 0, turkish: true, onlyLocal: false, page: 20 });
        r = await call(srv.base + '/api/recs/foryou');
        assert.deepStrictEqual([r.status, r.body.code], [502, 'RECS_FAILED']);

        r = await call(srv.base + '/api/subs/status');
        assert.deepStrictEqual([r.body.configured, r.body.langs[0]], [false, 'tr']);
        assert.strictEqual((await call(srv.base + '/api/subs/search?lang=de&path=C:/x.mkv')).body.code, 'BAD_INPUT');
        r = await call(srv.base + '/api/subs/auto', { method: 'POST', body: { path: 'C:/olmayan/film.mkv' } });
        assert.deepStrictEqual([r.status, r.body.code], [404, 'FILE_NOT_FOUND']);
        r = await call(srv.base + '/api/subs/auto', { method: 'POST', body: { path: __filename } });
        assert.deepStrictEqual(r.body, { success: true, found: false });
    } finally { await srv.close(); }
});
