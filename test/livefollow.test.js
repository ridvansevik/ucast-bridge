/**
 * Canlı yayın takibi (X): yayın bitince aynı aramayla sıradaki açık canlı yayın açılır.
 * X'e, yt-dlp'ye ve TV'ye gidilmez: arama, canlılık ve gönderim sahtedir.
 */
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PlaybackService } = require('../src/services/PlaybackService');
const { LiveFollowService } = require('../src/services/LiveFollowService');
const { loginWall, collectLiveCandidates } = require('../src/XLiveSearch');

function setup({ results = [], live = () => true, castFails = () => false, graceMs = 0, now = () => Date.now(), backupMs = 0, releaseHold = null, lists = null } = {}) {
    const playback = new PlaybackService({ logger: { warn() { } } });
    const engine = new EventEmitter();
    const casts = [];
    const timers = [];
    let searches = 0;
    let list = results;
    const svc = new LiveFollowService({
        playback, engineEvents: engine, logger: { info() { }, warn() { } }, graceMs, now, backupMs, backupFirstMs: 90000, releaseHold, lists,
        cast: { cast: async (b) => {
            casts.push(b);
            if (castFails(b.videoUrl)) throw new Error('açılmadı');
            playback.start({ videoUrl: 'http://pc/proxy/stream.ts', sourceUrl: b.videoUrl, title: b.title, seekable: false });
            return { success: true };
        } },
        search: async () => { searches++; if (list instanceof Error) throw list; return list; },
        isLive: async (u) => live(u),
        timers: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => { } }
    });
    const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); if (svc._run) await svc._run; } };
    return { svc, playback, engine, casts, timers, settle, searches: () => searches, setResults: (r) => { list = r; } };
}

const A = { url: 'https://x.com/i/broadcasts/AAA', author: 'Kanal A', text: 'Cumhurbaşkanı canlı' };
const B = { url: 'https://x.com/i/broadcasts/BBB', author: 'Kanal B', text: 'Canlı yayın' };
const C = { url: 'https://x.com/kanalc/status/123', author: 'Kanal C', text: 'CANLI' };

test('takip: arar ve ilk açık canlı yayını açar; bitince sıradakine geçer, biteni atlar', async () => {
    const { svc, engine, casts, settle } = setup({ results: [A, B, C] });
    await svc.start('  cumhurbaşkanı   canlı yayın ', { tvIp: '127.0.0.1' });
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);
    assert.strictEqual(casts[0].tvIp, '127.0.0.1');
    assert.strictEqual(svc.status().state, 'watching');
    assert.strictEqual(svc.status().query, 'cumhurbaşkanı canlı yayın');

    engine.emit('liveEnded', {}, 'ended');
    await settle();
    // Arama yine A'yı ilk sırada verse de biten yayın atlanır
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    assert.strictEqual(svc.status().switches, 2);
});

test('takip: bitmiş (artık canlı olmayan) sonuçlar atlanır; kopup gelmeyen yayından da geçilir', async () => {
    let aDead = false;
    let clock = 1000;
    const { svc, engine, casts, settle } = setup({ results: [A, B, C], live: (u) => u !== B.url && !(u === A.url && aDead), now: () => clock });
    await svc.start('cumhurbaşkanı');
    await settle();
    engine.emit('liveRetry', {}, 1);
    engine.emit('liveRetry', {}, 2);
    await settle();
    assert.strictEqual(casts.length, 1, 'kısa kopmada beklenir');
    // Sık kopuyor ama yayın X'te hâlâ canlı: aynı yayında kalınır (bağlantı sorunu)
    engine.emit('liveRetry', {}, 4);
    await settle();
    assert.strictEqual(casts.length, 1, 'canlı yayından atlanmaz');
    assert.strictEqual(svc.status().state, 'watching');
    engine.emit('liveRetry', {}, 5);
    await settle();
    assert.strictEqual(casts.length, 1, 'dakikada bir sorulur');
    // Yayıncı kapattı
    aDead = true;
    clock += 61000;
    engine.emit('liveRetry', {}, 6);
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, C.url], 'B canlı değil: atlandı');
});

test('takip: bütün yeniden denemeler tükenirse (yayın canlı görünse de) sıradakine geçilir', async () => {
    const { svc, engine, casts, settle } = setup({ results: [A, B] });
    await svc.start('cumhurbaşkanı');
    await settle();
    engine.emit('liveEnded', {}, 'failed');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
});

test('takip: açık canlı yayın varsa önce o izlenir; X\'ten elle açılan yayın bitince aranır', async () => {
    const { svc, playback, engine, casts, settle, searches } = setup({ results: [A, B] });
    playback.start({ videoUrl: 'http://pc/proxy/stream.ts', sourceUrl: 'https://twitter.com/i/broadcasts/AAA?s=20', seekable: false, title: 'Elle açılan' });
    const st = await svc.start('cumhurbaşkanı');
    assert.strictEqual(st.state, 'watching');
    assert.strictEqual(searches(), 0);
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    // Elle açılan yayın (twitter.com yazımıyla) A ile aynı: atlanır
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [B.url]);
});

test('takip: kullanıcı başka şey açarsa ya da durdurursa biter; olay gelse de bir şey açılmaz', async () => {
    const { svc, playback, engine, casts, settle } = setup({ results: [A, B] });
    await svc.start('cumhurbaşkanı');
    await settle();
    playback.start({ videoUrl: 'http://pc/film.mp4', sourceUrl: 'C:/film.mp4', seekable: true });
    assert.strictEqual(svc.status().active, false);
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.strictEqual(casts.length, 1);

    await svc.start('cumhurbaşkanı');
    await settle();
    playback.applyKey ? playback.applyKey('stop') : playback.stop('remote');
    assert.strictEqual(svc.status().active, false);
});

test('takip: açık yayın yoksa dakikada bir yeniden arar; giriş gerekiyorsa söyler, arama yapılamazsa yeniden dener', async () => {
    const { svc, casts, timers, settle, setResults } = setup({ results: [], live: () => false });
    await svc.start('cumhurbaşkanı');
    await settle();
    assert.strictEqual(casts.length, 0);
    assert.strictEqual(svc.status().state, 'waiting');
    assert.strictEqual(timers.at(-1).ms, 60000);

    setResults([A]);
    svc.isLive = async () => true;
    timers.at(-1).fn();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);

    const s2 = setup({ results: Object.assign(new Error('X oturumu yok'), { code: 'X_LOGIN' }) });
    await s2.svc.start('cumhurbaşkanı');
    await s2.settle();
    assert.strictEqual(s2.svc.status().state, 'login');
    assert.strictEqual(s2.timers.length, 0, 'giriş yapılmadan boşuna aranmaz');

    const s3 = setup({ results: new Error('zaman aşımı') });
    await s3.svc.start('cumhurbaşkanı');
    await s3.settle();
    assert.strictEqual(s3.svc.status().state, 'waiting');
    assert.strictEqual(s3.timers.length, 1);
});

test('takip: açılamayan yayından sonra sıradaki denenir; boş arama reddedilir', async () => {
    const { svc, casts, timers, settle } = setup({ results: [A, B], castFails: (u) => u === A.url });
    await svc.start('cumhurbaşkanı');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);
    timers.at(-1).fn();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    await assert.rejects(() => svc.start(' '), /Aranacak/);
});

test('takip: yeni yayın açılır açılmaz gelen olay (eski bağlantıdan) yeni yayını kapatmaz', async () => {
    let clock = 1000;
    const { svc, engine, casts, settle } = setup({ results: [A, B, C], graceMs: 30000, now: () => clock });
    await svc.start('cumhurbaşkanı');
    await settle();
    clock += 5000;
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.strictEqual(casts.length, 1, 'eski bağlantının olayı sayılmaz');
    clock += 40000;
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
});

test('takip: yayın zaten bittikten SONRA açılırsa beklemez, hemen arar; giriş yapılınca hemen yeniden arar', async () => {
    const { svc, playback, engine, casts, settle, setResults } = setup({ results: Object.assign(new Error('X oturumu yok'), { code: 'X_LOGIN' }) });
    playback.start({ videoUrl: 'http://pc/proxy/stream.ts', sourceUrl: 'https://x.com/i/broadcasts/AAA', seekable: false });
    engine.emit('liveEnded', {}, 'ended'); // takip yokken bitti (TV boş ekranda)
    const st = await svc.start('canlı yayın');
    assert.strictEqual(st.state, 'searching', 'biten yayın beklenmez');
    await settle();
    assert.strictEqual(svc.status().state, 'login');

    setResults([A, B]); // giriş yapıldı
    assert.strictEqual(svc.retryNow(), true);
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [B.url], 'biten yayın (A) yeniden açılmaz');
    assert.strictEqual(svc.retryNow(), false, 'izlerken yeniden aranmaz');
});

test('X: giriş / doğrulama sayfası tanınır', () => {
    assert.ok(loginWall('https://x.com/i/flow/login?redirect_after_login=%2Fsearch'));
    assert.ok(loginWall('https://x.com/i/jf/onboarding/web?mode=login'));
    assert.ok(loginWall('https://x.com/account/access'));
    assert.ok(!loginWall('https://x.com/search?q=canl%C4%B1&src=typed_query'));
});

test('X: arama sayfasından canlı yayınlar sırayla okunur (yayın bağlantısı, CANLI rozetli video)', () => {
    // Sayfanın küçük bir taklidi (tarayıcı gerekmez)
    const el = (tag, attrs = {}, kids = [], text = '') => ({
        tag, attrs, kids, text, childElementCount: kids.length, parent: null,
        get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); },
        get innerText() { return this.textContent; },
        getAttribute(n) { return this.attrs[n]; },
        closest(sel) { let e = this; while (e) { if (sel === 'a' && e.tag === 'a') return e; e = e.parent; } return null; },
        all() { return this.kids.flatMap((k) => [k, ...k.all()]); },
        querySelectorAll(sel) { return this.all().filter((e) => match(e, sel)); },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    });
    function match(e, sel) {
        return sel.split(',').map((s) => s.trim()).some((s) => {
            let m;
            if ((m = /^\[data-testid="(.+)"\]$/.exec(s))) return e.attrs['data-testid'] === m[1];
            if ((m = /^a\[href\*="(.+)"\]$/.exec(s))) return e.tag === 'a' && String(e.attrs.href || '').includes(m[1]);
            if ((m = /^a\[href\*="(.+)"\] time$/.exec(s))) return e.tag === 'time' && e.parent && e.parent.tag === 'a' && String(e.parent.attrs.href || '').includes(m[1]);
            return e.tag === s;
        });
    }
    const link = (tag, attrs, kids = [], text = '') => { const e = el(tag, attrs, kids, text); kids.forEach((k) => { k.parent = e; }); return e; };
    const tweet = (name, text, extra) => link('article', {}, [
        link('div', { 'data-testid': 'User-Name' }, [], name),
        link('div', { 'data-testid': 'tweetText' }, [], text),
        ...extra
    ]);
    const time = (href) => link('a', { href }, [link('time', {}, [], '1 sa')]);
    const articles = [
        tweet('Haber Kanalı', 'Sıradan gönderi', [time('/haber/status/1')]),
        tweet('Kanal A', 'Cumhurbaşkanı konuşuyor', [time('/kanala/status/2'), link('a', { href: '/i/broadcasts/1AbC?s=20' }, [], 'Yayına git')]),
        tweet('Kanal C\n@KanalC\n·\n1 sa', 'Canlı yayın', [time('/kanalc/status/3'), link('span', {}, [], 'CANLI')]),
        tweet('Kanal A tekrar', 'Aynı yayın', [link('a', { href: 'https://x.com/i/broadcasts/1AbC' }, [], 'x')])
    ];
    global.document = { querySelectorAll: (s) => (s === 'article' ? articles : []) };
    global.location = { origin: 'https://x.com' };
    try {
        assert.deepStrictEqual(collectLiveCandidates(), [
            { url: 'https://x.com/i/broadcasts/1AbC', author: 'Kanal A', handle: 'kanala', text: 'Cumhurbaşkanı konuşuyor' },
            { url: 'https://x.com/kanalc/status/3', author: 'Kanal C', handle: 'KanalC', text: 'Canlı yayın' }
        ]);
    } finally {
        delete global.document;
        delete global.location;
    }
});

test('X: Chrome\'dan aktarılan oturum sadece x.com çerezleriyle profile yazılır; oturum çerezi yoksa reddedilir', async () => {
    const { XLiveSearch, toPuppeteerCookies } = require('../src/XLiveSearch');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const got = toPuppeteerCookies([
        { name: 'auth_token', value: 'a', domain: '.x.com', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expirationDate: 1900000000.7 },
        { name: 'ct0', value: 'b', domain: '.twitter.com', sameSite: 'lax' },
        { name: 'SID', value: 'g', domain: '.google.com' },
        { name: 'kt', value: 'x\ny', domain: 'x.com' },
        { name: 'bad name', value: 'z', domain: 'x.com' },
        null
    ]);
    assert.deepStrictEqual(got.map((c) => c.name), ['auth_token', 'ct0']);
    assert.deepStrictEqual([got[0].sameSite, got[0].expires, got[1].path, got[1].sameSite], ['None', 1900000000, '/', 'Lax']);
    assert.deepStrictEqual(toPuppeteerCookies('çöp'), []);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlive-'));
    const jar = [];
    let closed = 0;
    const page = { setCookie: async (...c) => { jar.push(...c); }, cookies: async () => jar };
    const puppeteer = { launch: async () => ({ pages: async () => [page], close: async () => { closed++; } }) };
    let logins = 0;
    const x = new XLiveSearch({ profileDir: path.join(dir, 'x-tarayici'), puppeteer, logger: { info() { }, warn() { } }, onLogin: () => { logins++; } });
    try {
        await assert.rejects(() => x.importSession([{ name: 'ct0', value: 'b', domain: '.x.com' }]), (e) => e.code === 'BAD_INPUT');
        const r = await x.importSession([{ name: 'auth_token', value: 'a', domain: '.x.com' }, { name: 'ct0', value: 'b', domain: '.x.com' }]);
        assert.strictEqual(r.count, 2);
        assert.strictEqual(closed, 1, 'tarayıcı kapatıldı');
        assert.strictEqual(logins, 1, 'bekleyen takip hemen arar');
        assert.strictEqual(x.status().loggedIn, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('X: oturum silinince profil klasörü gider; tarayıcı DevTools portu açmadan (boruyla) başlatılır', async () => {
    const { XLiveSearch } = require('../src/XLiveSearch');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlive-'));
    let opts = null;
    const page = { setCookie: async () => {}, cookies: async () => [{ name: 'auth_token', value: 'a' }] };
    const puppeteer = { launch: async (o) => { opts = o; fs.mkdirSync(o.userDataDir, { recursive: true }); return { pages: async () => [page], close: async () => {} }; } };
    const x = new XLiveSearch({ profileDir: path.join(dir, 'x-tarayici'), puppeteer, logger: { info() { }, warn() { } } });
    try {
        await x.importSession([{ name: 'auth_token', value: 'a', domain: '.x.com' }, { name: 'ct0', value: 'b', domain: '.x.com' }]);
        assert.strictEqual(opts.pipe, true);
        assert.ok(!opts.args.some((a) => /remote-debugging-port/.test(a)));
        assert.ok(fs.existsSync(path.join(dir, 'x-tarayici')));
        assert.deepStrictEqual(await x.forget(), { removed: true });
        assert.ok(!fs.existsSync(path.join(dir, 'x-tarayici')));
        assert.strictEqual(x.status().loggedIn, false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('motor: sabit kare boyutu filtresi; kaynak sadece aynı boyuttaki canlı bağlantıda değiştirilir', () => {
    const TE = require('../src/TranscodeEngine');
    const args = new TE()._buildArgs({ video: 'https://pscp/live.m3u8', isLive: true, fixedFrame: { w: 1280, h: 720, fps: 30 }, encoder: 'cpu', sourceFps: 60 });
    const vf = args[args.indexOf('-vf') + 1];
    assert.match(vf, /fps=30,cas=0\.4:[^,]+,684\)[^,]+,1216\),scale=1280:720:force_original_aspect_ratio=decrease:flags=lanczos,cas=0\.2:planes=1,pad=1280:720:\(ow-iw\)\/2:\(oh-ih\)\/2,setsar=1$/);
    assert.ok(!args.includes('-fpsmax'));
    assert.ok(args.includes('-seg_max_retry') && args.includes('-reconnect_on_network_error'), 'canlı yayın dayanıklı bağlanır');

    const prev = TE._liveSession;
    const swapped = [];
    try {
        TE._liveSession = { frame: () => ({ w: 1280, h: 720, fps: 30 }), swap: (d) => { swapped.push(d.video); return true; } };
        const live = { isLive: true, fixedFrame: { w: 1280, h: 720, fps: 30 } };
        assert.equal(TE.swapLive({ ...live, video: 'a' }), true);
        assert.equal(TE.swapLive({ ...live, fixedFrame: { w: 1920, h: 1080, fps: 30 }, video: 'b' }), false, 'farklı boyut');
        assert.equal(TE.swapLive({ isLive: true, video: 'c' }), false, 'sabit boyutsuz (kopyalanan) yayın');
        assert.equal(TE.swapLive({ ...live, isLive: false, video: 'd' }), false, 'canlı değil');
        TE._liveSession = { frame: () => null, swap: () => true };
        assert.equal(TE.swapLive({ ...live, video: 'e' }), false, 'TV elle açılmış (kopyalanan) yayını okuyor');
        TE._liveSession = null;
        assert.equal(TE.swapLive({ ...live, video: 'f' }), false, 'TV bağlı değil');
        assert.deepEqual(swapped, ['a']);
    } finally {
        TE._liveSession = prev;
    }
});

test('takip: izlerken arka planda yedek canlı yayın bulunur; yayın bitince aranmadan yedeğe geçilir', async () => {
    const { svc, engine, casts, timers, settle, searches, setResults } = setup({ results: [A, B, C], backupMs: 240000 });
    await svc.start('cumhurbaşkanı');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);
    const first = timers.find((t) => t.ms === 90000);
    assert.ok(first, 'yedek araması açılıştan 90 sn sonra');
    assert.strictEqual(svc.status().backup, null);
    first.fn();
    await settle(); await settle();
    assert.strictEqual(svc.status().backup.url, B.url, 'izlenen yayın (A) yedek olmaz');
    assert.ok(timers.some((t) => t.ms === 240000), 'sonra 4 dakikada bir yenilenir');

    // Artık arama yapılamasa da (ör. X yavaş) yedek hemen açılır
    const before = searches();
    setResults(new Error('X yanıt vermedi'));
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    assert.strictEqual(searches(), before, 'yedek varken X araması beklenmez');
    assert.strictEqual(svc.status().state, 'watching');
});

test('takip: yedek yayın bu arada bittiyse normal arama yapılır; eski yedek kullanılmaz', async () => {
    let bDead = false;
    let clock = 1000;
    const { svc, engine, casts, timers, settle, searches } = setup({ results: [A, B, C], backupMs: 240000, live: (u) => !(u === B.url && bDead), now: () => clock });
    await svc.start('cumhurbaşkanı');
    await settle();
    timers.find((t) => t.ms === 90000).fn();
    await settle(); await settle();
    assert.strictEqual(svc.status().backup.url, B.url);
    bDead = true;
    const before = searches();
    clock += 31000;
    engine.emit('liveEnded', {}, 'ended');
    await settle(); await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, C.url], 'B bitmiş: aramadaki sıradaki (C) açıldı');
    assert.strictEqual(searches(), before + 1);

    // 6 dakikadan eski yedek denenmez (o arada çok şey değişmiş olabilir)
    const s2 = setup({ results: [A, B, C], backupMs: 240000, now: () => clock });
    await s2.svc.start('canlı');
    await s2.settle();
    s2.timers.find((t) => t.ms === 90000).fn();
    await s2.settle(); await s2.settle();
    assert.strictEqual(s2.svc.status().backup.url, B.url);
    clock += 7 * 60000;
    s2.setResults([A, C]);
    s2.engine.emit('liveEnded', {}, 'ended');
    await s2.settle(); await s2.settle();
    assert.deepStrictEqual(s2.casts.map((c) => c.videoUrl), [A.url, C.url]);
});

test('takip: yayın bitip yenisi aranırken TV için bekleme ekranı istenir; takip bitince ekran kapatılır', async () => {
    let released = 0;
    const { svc, engine, settle, setResults } = setup({ results: [A], releaseHold: () => { released++; } });
    await svc.start('cumhurbaşkanı canlı');
    await settle();
    assert.strictEqual(svc.holdInfo(), null, 'izlerken bekleme ekranı yok');
    setResults([]);
    engine.emit('liveEnded', {}, 'ended');
    // Motor olayın hemen ardından sorar: takip aramaya başlamış olmalı
    const h = svc.holdInfo();
    assert.ok(h && h.lines.length === 3);
    assert.match(h.lines[2], /cumhurbaşkanı canlı/);
    await settle();
    assert.strictEqual(svc.status().state, 'waiting');
    assert.ok(svc.holdInfo(), 'bulunamadı, bekleniyor: ekran açık kalır');
    // Yeni takip başlatmak ekranı kapatmaz (yeni yayın aynı bağlantıya gelebilir)
    await svc.start('başka arama');
    assert.strictEqual(released, 0);
    svc.stop();
    assert.strictEqual(released, 1);
    assert.strictEqual(svc.holdInfo(), null);
});

test('motor: bekleme ekranı aynı kare boyutunda, sessiz, FFmpeg üreticisinden; yazılar filtreyi bozamaz', () => {
    const TE = require('../src/TranscodeEngine');
    const d = TE.slateData({ video: 'https://pscp/live.m3u8', isHls: true, referer: 'https://x.com/', isLive: true, fixedFrame: { w: 1280, h: 720, fps: 30 }, encoder: 'cpu', audioIndex: 1, subtitle: 'a.srt' },
        { lines: ['Yayın sona erdi', "X'te aranıyor", "a:b,c;[d]='e' %{f}"] });
    assert.strictEqual(d.slate, true);
    assert.strictEqual(d.subtitle, null);
    assert.strictEqual(d.audioIndex, undefined);
    assert.match(d.video, /^color=c=0x10151c:s=1280x720:r=30,drawtext=/);
    assert.match(d.video, /\[out0\];anullsrc=r=48000:cl=stereo\[out1\]$/);
    assert.ok(d.video.includes("text='X’te aranıyor'"), 'kesme işareti tipografik olur');
    assert.ok(d.video.includes("text='a b c d ’e’ f'"), 'filtre karakterleri atılır');
    const args = new TE()._buildArgs(d);
    const i = args.indexOf('-i');
    assert.deepStrictEqual(args.slice(i - 3, i), ['-re', '-f', 'lavfi']);
    assert.ok(!args.includes('-headers'), 'üreticiye HTTP başlığı gitmez');
    const vf = args[args.indexOf('-vf') + 1];
    assert.match(vf, /scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720/);
    assert.ok(args.includes('mpegts') && args.includes('aac'));
    // Bekleme ekranı kapatma: sadece ekran gösteriliyorsa
    const prev = TE._liveSession;
    try {
        TE._liveSession = null;
        assert.strictEqual(TE.endLiveHold(), false);
        TE._liveSession = { release: () => true };
        assert.strictEqual(TE.endLiveHold(), true);
    } finally { TE._liveSession = prev; }
});

test('X: aramada resim, video ve yayın önizlemeleri indirilmez; sayfa ve veri istekleri geçer', () => {
    const { skipRequest } = require('../src/XLiveSearch');
    assert.strictEqual(skipRequest('image', 'https://pbs.twimg.com/a.jpg'), true);
    assert.strictEqual(skipRequest('media', 'https://x.com/v.mp4'), true);
    assert.strictEqual(skipRequest('xhr', 'https://video.twimg.com/ext_tw_video/1/a.m4s'), true);
    assert.strictEqual(skipRequest('xhr', 'https://prod-fastly-eu-west-1.video.pscp.tv/live.m3u8'), true);
    assert.strictEqual(skipRequest('script', 'https://abs.twimg.com/responsive-web/client-web/main.js'), false);
    assert.strictEqual(skipRequest('xhr', 'https://x.com/i/api/graphql/abc/SearchTimeline'), false);
    assert.strictEqual(skipRequest('document', 'https://x.com/search?q=a'), false);
});

test('hesap tercihleri: engellenen hesap hiç açılmaz, tercih edilen önce denenir; liste yazımı düzenlenir', async () => {
    assert.deepStrictEqual(LiveFollowService.normList(' @TRTHaber, Kanal  B ,,@trthaber\n<x>, @AnadoluIletisim'),['trthaber', 'kanal b', 'x', 'anadoluiletisim']);
    assert.strictEqual(LiveFollowService.handleOf({ url: 'https://twitter.com/KanalC/status/9' }), 'kanalc');
    assert.strictEqual(LiveFollowService.handleOf({ url: 'https://x.com/i/broadcasts/AAA' }), '');
    const lists = { prefer: ['@kanalc'], block: ['Kanal A'] };
    const { svc, engine, casts, settle } = setup({ results: [A, B, C], lists: () => lists });
    await svc.start('canlı');
    await settle();
    // A engelli (görünen ad), C tercihli (gönderi adresindeki hesap): önce C açılır
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [C.url]);
    const cands = svc.status().candidates;
    assert.deepStrictEqual(cands.map((c) => c.url), [C.url, B.url]);
    assert.strictEqual(cands[0].current, true);
    assert.strictEqual(cands[0].live, true);
    assert.strictEqual(cands[1].live, null);
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [C.url, B.url]);
    // Hepsi biter / engellenir: A yine açılmaz
    lists.block.push('@kanalc');
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [C.url, B.url]);
    assert.strictEqual(svc.status().state, 'waiting');
    svc.stop(true);
});

test('sıradakine geç: izlenen yayın bırakılır; başka açık yayın yoksa izlenen yayında kalınır', async () => {
    const { svc, casts, settle } = setup({ results: [A, B] });
    await svc.start('canlı');
    await settle();
    svc.skip();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    assert.strictEqual(svc.status().state, 'watching');
    // A denendi, B izleniyor: başka yayın yok → B'de kalınır, TV'ye komut gitmez
    svc.skip();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    assert.strictEqual(svc.status().state, 'watching');
    assert.strictEqual(svc.status().current.url, B.url);
    assert.match(svc.status().message, /bu yayında kalındı/);
    svc.stop(true);
    assert.throws(() => svc.skip(), /açık değil/);
});

test('listeden seçme: sadece son aramadaki yayın açılır; canlı değilse izlenen yayında kalınır', async () => {
    let bLive = true;
    const { svc, casts, settle } = setup({ results: [A, B, C], live: (u) => u !== B.url || bLive });
    await svc.start('canlı');
    await settle();
    assert.throws(() => svc.openCandidate('https://x.com/i/broadcasts/ZZZ'), /son arama sonuçlarında yok/);
    bLive = false;
    await svc.openCandidate(B.url);
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);
    assert.strictEqual(svc.status().state, 'watching');
    assert.strictEqual(svc.status().candidates.find((c) => c.url === B.url).live, false);
    await svc.openCandidate(C.url);
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, C.url]);
    assert.strictEqual(casts[1].seamless, true);
    assert.strictEqual(svc.status().current.url, C.url);
    svc.stop(true);
});

test('takip: kopup "bitti" sayılan yayın hâlâ canlıysa birkaç dakika sonra yeniden açılır (kalıcı olarak dışarıda kalmaz)', async () => {
    let clock = 1000;
    const { svc, engine, casts, timers, settle } = setup({ results: [A], now: () => clock });
    await svc.start('canlı yayın');
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url]);
    engine.emit('liveEnded', {}, 'ended');
    await settle();
    // Hemen yeniden açılmaz (aynı yayına dönüp durmasın)
    assert.strictEqual(casts.length, 1);
    assert.match(svc.status().message, /bulunamadı/);
    assert.strictEqual(svc.status().candidates[0].tried, true);
    // 3 dakika sonra X'te hâlâ canlıysa yeniden açılır
    clock += 3 * 60000 + 1;
    timers[timers.length - 1].fn();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, A.url]);
    assert.strictEqual(svc.status().state, 'watching');
});

test('takip: kullanıcının "sıradakine geç" dediği yayın takip boyunca yeniden açılmaz', async () => {
    let clock = 1000;
    const { svc, casts, timers, settle, setResults } = setup({ results: [A, B], now: () => clock });
    await svc.start('canlı yayın');
    await settle();
    await svc.skip();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    setResults([A]);
    clock += 60 * 60000;
    svc.engineEvents.emit('liveEnded', {}, 'ended');
    await settle();
    clock += 10 * 60000;
    for (const t of timers.slice()) t.fn();
    await settle();
    assert.ok(!casts.slice(2).some((c) => c.videoUrl === A.url), 'geçilen yayına dönülmez');
});

test('takip: aynı yayını paylaşan başka gönderi yeni yayın sayılmaz (sıradakine geç, yedek)', async () => {
    const copy = { url: 'https://x.com/biri/status/77', author: 'Biri', text: 'izleyin' };
    const ids = { [A.url]: 'AAA', [copy.url]: 'AAA', [B.url]: 'BBB' };
    const { svc, casts, settle, setResults } = setup({ results: [A, copy, B], live: (u) => ids[u] });
    await svc.start('canlı yayın');
    await settle();
    await svc.skip();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);
    svc.stop(true);

    // Elle açılmış gönderi izlenirken aynı yayının asıl adresi yedek olmaz
    const m = setup({ results: [A, B], live: (u) => ids[u] });
    m.playback.start({ videoUrl: 'http://pc/proxy/stream.ts', sourceUrl: copy.url, seekable: false });
    await m.svc.start('canlı yayın');
    await m.svc._refreshBackup(m.svc.follow);
    assert.strictEqual(m.svc.status().backup.url, B.url);
    m.svc.stop(true);
});

test('takip: açılır açılmaz biten yayında takılıp kalınmaz; X\'e sorulamazsa yayın bitti sayılmaz', async () => {
    let clock = 1000, aLive = true;
    const { svc, engine, casts, timers, settle } = setup({ results: [A, B], graceMs: 30000, now: () => clock, live: (u) => (u === A.url ? aLive : true) });
    await svc.start('canlı yayın');
    await settle();
    clock += 5000;
    engine.emit('liveEnded', {}, 'ended');
    const recheck = timers.filter((t) => t.ms === 30000);
    assert.strictEqual(recheck.length, 1);
    aLive = false;
    clock += 30000;
    await recheck[0].fn();
    await settle();
    assert.deepStrictEqual(casts.map((c) => c.videoUrl), [A.url, B.url]);

    // Evin interneti gitti: yayın da kopuyor, X'e de sorulamıyor
    let net = true;
    const n = setup({ results: [A, B], live: () => (net ? true : null) });
    await n.svc.start('canlı yayın');
    await n.settle();
    net = false;
    n.engine.emit('liveRetry', {}, 4);
    await n.settle();
    assert.strictEqual(n.svc.status().state, 'watching');
    assert.strictEqual(n.casts.length, 1);
});

test('X: yayın bağlantısı olan gönderi bir kez eklenir; "Canlı" yazımı da tanınır', () => {
    const leaf = (t) => ({ childElementCount: 0, textContent: t });
    const art = (href, badge, cast) => {
        const a = { getAttribute: () => href };
        const c = cast && { getAttribute: () => cast };
        return {
            querySelector: (s) => (/time$/.test(s) ? { closest: () => a } : /broadcasts/.test(s) ? c || null : null),
            querySelectorAll: (s) => (/broadcasts/.test(s) ? (c ? [c] : []) : [leaf(badge)])
        };
    };
    global.document = { querySelectorAll: () => [art('/a/status/1', 'CANLI', '/i/broadcasts/1Ab'), art('/b/status/2', 'Canlı')] };
    global.location = { origin: 'https://x.com' };
    try {
        assert.deepStrictEqual(collectLiveCandidates().map((x) => x.url), ['https://x.com/i/broadcasts/1Ab', 'https://x.com/b/status/2']);
    } finally { delete global.document; delete global.location; }
});

test('motor: hatayla kopan canlı yayın bu arada bittiyse yeniden bağlanılmaz (kayıt baştan oynardı)', { timeout: 30000 }, async (t) => {
    const http = require('http');
    const { Writable } = require('stream');
    const { spawnSync } = require('child_process');
    if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) return t.skip('ffmpeg yok');
    const TranscodeEngine = require('../src/TranscodeEngine');
    const real = TranscodeEngine.liveSourceEnded;
    const events = [], log = (d, x) => events.push(x);
    TranscodeEngine.events.on('liveEnded', log);
    const run = async (ended, refresh) => {
        events.length = 0;
        let asked = 0;
        TranscodeEngine.liveSourceEnded = async () => ended;
        const srv = http.createServer((q, r) => { asked++; r.statusCode = refresh ? 403 : 404; r.end(); });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const res = new Writable({ write(c, e, cb) { cb(); } });
        Object.assign(res, { status() { return res; }, setHeader() { }, flushHeaders() { } });
        const closed = new Promise((r) => res.on('finish', r));
        new TranscodeEngine({}).handleRequest({ video: `http://127.0.0.1:${srv.address().port}/c.m3u8`, isLive: true, encoder: 'libx264', height: 360, title: 'x', fruc: false, refresh }, { headers: {} }, res);
        await closed;
        srv.close();
        return asked;
    };
    try {
        await run(true);
        assert.deepStrictEqual(events, ['ended']);
        // Adres reddedildi, sitede de artık canlı değil
        await run(false, async () => ({ ended: true }));
        assert.deepStrictEqual(events, ['ended']);
    } finally {
        TranscodeEngine.liveSourceEnded = real;
        TranscodeEngine.events.removeListener('liveEnded', log);
    }
});
