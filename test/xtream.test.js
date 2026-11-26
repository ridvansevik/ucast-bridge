/**
 * Xtream Codes istemcisi + rehber ayrıntıları (açıklama, resim, bölüm, ızgara) — sahte sunucuyla.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { XtreamClient, XtreamStore, parseHost } = require('../src/Xtream');
const { parseXmltv, episodeOf, Epg } = require('../src/Epg');

const HOST = 'http://iptv.example:8080';

/** player_api.php cevaplarını taklit eden fetch; çağrılan adresleri kaydeder */
function fakeFetch(routes, calls = []) {
    return async (url) => {
        calls.push(url);
        const u = new URL(url);
        if (u.searchParams.get('password') !== 'gizli') return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ user_info: { auth: 0 } }) };
        const action = u.searchParams.get('action') || '';
        const key = action + (u.searchParams.get('category_id') ? ':' + u.searchParams.get('category_id') : '') + (u.searchParams.get('series_id') ? ':' + u.searchParams.get('series_id') : '');
        const body = routes[key] !== undefined ? routes[key] : routes[action];
        if (body === undefined) return { ok: false, status: 404, headers: new Map(), text: async () => 'yok' };
        return { ok: true, status: 200, headers: new Map(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
    };
}

const ROUTES = {
    '': { user_info: { auth: 1, status: 'Active', exp_date: '1893456000', max_connections: '2', active_cons: '1', is_trial: '0', allowed_output_formats: ['ts', 'm3u8'] }, server_info: { timezone: 'Europe/Istanbul' } },
    get_live_categories: [{ category_id: '5', category_name: 'Ulusal' }],
    get_live_streams: [
        { stream_id: 101, name: 'TRT 1 HD', stream_icon: 'http://logo/trt1.png', epg_channel_id: 'TRT1.tr', category_id: '5', tv_archive: 1, tv_archive_duration: '3' },
        { stream_id: 102, name: 'Show TV', stream_icon: 'javascript:alert(1)', epg_channel_id: null, category_id: '9', tv_archive: 0 }
    ],
    get_vod_categories: [{ category_id: '7', category_name: 'Aksiyon' }],
    get_vod_streams: [{ stream_id: 501, name: 'Film Adı (2021)', stream_icon: 'https://img/p.jpg', rating_5based: 3.6, category_id: '7', container_extension: 'mkv', added: '1700000000' }],
    get_series_categories: [],
    get_series: [{ series_id: 900, name: 'Dizi', cover: 'https://img/c.jpg', plot: 'Konu', rating: '7.9', releaseDate: '2019-03-01', category_id: '1' }],
    'get_series_info:900': { info: { name: 'Dizi', plot: 'Uzun konu', rating_5based: 4 }, episodes: { 2: [{ id: '9202', episode_num: 2, title: 'İki', container_extension: 'mp4', season: 2, info: { duration_secs: 2700 } }, { id: '9201', episode_num: 1, title: 'Bir', container_extension: 'mp4', season: 2 }], 1: [{ id: '9101', episode_num: 1, title: 'Pilot', container_extension: 'avi', season: 1 }] } }
};

test('parseHost: sunucu adresi, port ve M3U linkindeki kullanıcı/şifre', () => {
    assert.deepStrictEqual(parseHost('iptv.example:8080/'), { host: HOST });
    assert.deepStrictEqual(parseHost(`${HOST}/get.php?username=ali&password=gizli&type=m3u_plus`), { host: HOST, username: 'ali', password: 'gizli' });
    assert.strictEqual(parseHost('ftp://x'), null);
    assert.strictEqual(parseHost(''), null);
});

test('Xtream: giriş, canlı/film/dizi listeleri ve adresler', async () => {
    const calls = [];
    const c = new XtreamClient({ host: HOST + '/', username: 'ali', password: 'gizli' }, { fetchImpl: fakeFetch(ROUTES, calls) });
    const info = await c.info();
    assert.strictEqual(info.maxConnections, 2);
    assert.strictEqual(info.timezone, 'Europe/Istanbul');
    assert.strictEqual(info.expiresAt, 1893456000000);

    const live = await c.live();
    assert.strictEqual(live.length, 2);
    assert.deepStrictEqual(live[0], { kind: 'live', id: '101', name: 'TRT 1 HD', logo: 'http://logo/trt1.png', tvgId: 'TRT1.tr', group: 'Ulusal', catchupDays: 3, url: `${HOST}/live/ali/gizli/101.ts` });
    assert.strictEqual(live[1].logo, null, 'http olmayan logo atılır');
    assert.strictEqual(live[1].group, 'Diğer');
    assert.strictEqual(live[1].catchupDays, 0);

    const vod = await c.vod();
    assert.strictEqual(vod[0].url, `${HOST}/movie/ali/gizli/501.mkv`);
    assert.strictEqual(vod[0].rating, 7.2);
    assert.strictEqual(vod[0].year, 2021);
    assert.strictEqual(vod[0].group, 'Aksiyon');

    const series = await c.series();
    assert.strictEqual(series[0].year, 2019);
    assert.strictEqual(series[0].rating, 7.9);

    const si = await c.seriesInfo('900');
    assert.deepStrictEqual(si.seasons.map(s => s.season), [1, 2]);
    assert.deepStrictEqual(si.seasons[1].episodes.map(e => e.episode), [1, 2], 'bölümler sıralı');
    assert.strictEqual(si.seasons[1].episodes[1].url, `${HOST}/series/ali/gizli/9202.mp4`);
    assert.strictEqual(si.seasons[1].episodes[1].durationSec, 2700);
    assert.strictEqual(si.seasons[0].episodes[0].url, `${HOST}/series/ali/gizli/9101.avi`);

    // Listeler 10 dk önbellekte: ikinci istek sunucuya gitmez
    const before = calls.length;
    await c.live();
    assert.strictEqual(calls.length, before);

    assert.strictEqual(c.xmltvUrl(), `${HOST}/xmltv.php?username=ali&password=gizli`);
    const ts = c.timeshiftUrl('101', Date.UTC(2026, 10, 25, 17, 30), 61.2, 'Europe/Istanbul');
    assert.strictEqual(ts, `${HOST}/timeshift/ali/gizli/61/2026-11-25:20-30/101.ts`);
});

test('Xtream: yanlış şifre ve Xtream olmayan sunucu anlaşılır hata verir', async () => {
    const bad = new XtreamClient({ host: HOST, username: 'ali', password: 'yanlis' }, { fetchImpl: fakeFetch(ROUTES) });
    await assert.rejects(bad.info(), { code: 'XTREAM_AUTH' });
    const html = new XtreamClient({ host: HOST, username: 'ali', password: 'gizli' }, { fetchImpl: fakeFetch({ '': '<html><body>panel</body></html>' }) });
    await assert.rejects(html.info(), { code: 'XTREAM_INVALID' });
    const down = new XtreamClient({ host: HOST, username: 'ali', password: 'gizli' }, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    await assert.rejects(down.info(), { code: 'XTREAM_UNREACHABLE' });
});

test('XtreamStore: kaydeder, şifresiz gösterir, siler', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xt-')), 'acc.json');
    const st = new XtreamStore(file);
    assert.strictEqual(st.view(), null);
    st.save({ host: HOST, username: 'ali', password: 'gizli', liveFormat: 'm3u8' });
    const again = new XtreamStore(file);
    assert.deepStrictEqual(again.view(), { host: HOST, username: 'ali', liveFormat: 'm3u8' });
    assert.ok(!JSON.stringify(again.view()).includes('gizli'));
    again.clear();
    assert.strictEqual(fs.existsSync(file), false);
});

const T0 = Date.UTC(2026, 10, 25, 18, 0);
const tm = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const XML = `<?xml version="1.0"?><tv>
<channel id="TRT1.tr"><display-name>TRT 1</display-name><icon src="http://logo/trt1.png"/></channel>
<channel id="X.tr"><display-name>X</display-name></channel>
<programme start="${tm(T0)}" stop="${tm(T0 + 3600e3)}" channel="TRT1.tr"><title>Dizi</title><desc>Bu bölümde  &amp; çok şey olur.</desc><icon src="https://img/ep.jpg"/><episode-num system="xmltv_ns">1.4.0/1</episode-num><category>Dizi</category></programme>
<programme start="${tm(T0 + 3600e3)}" stop="${tm(T0 + 7200e3)}" channel="TRT1.tr"><title>Haber</title><episode-num system="onscreen">S03E07</episode-num></programme>
<programme start="${tm(T0 - 3600e3)}" stop="${tm(T0)}" channel="X.tr"><title>Eski</title><desc>${'a'.repeat(400)}</desc></programme>
</tv>`;

test('Rehber: açıklama, resim, bölüm numarası ve kanal logosu', () => {
    assert.strictEqual(episodeOf('<episode-num system="xmltv_ns">0.11.</episode-num>'), 'S1 B12');
    assert.strictEqual(episodeOf('<episode-num system="onscreen">S2 E5</episode-num>'), 'S2 B5');
    assert.strictEqual(episodeOf('<title>yok</title>'), '');
    const { channels, progs } = parseXmltv(XML);
    assert.strictEqual(channels[0].icon, 'http://logo/trt1.png');
    const p = progs['TRT1.tr'][0];
    assert.strictEqual(p[3], 'Dizi');
    assert.deepStrictEqual(p[4], { d: 'Bu bölümde & çok şey olur.', i: 'https://img/ep.jpg', ep: 'S2 B5' });
    assert.strictEqual(progs['TRT1.tr'][1][3], '', 'kategori yoksa boş, ek bilgi beşinci sırada');
    assert.strictEqual(progs['TRT1.tr'][1][4].ep, 'S3 B7');
    assert.ok(progs['X.tr'][0][4].d.length <= 300);
});

test('Rehber ızgarası: birden çok kanal, saat aralığı, yeni alanlar', async () => {
    const epg = new Epg({ url: () => 'http://epg/x.xml', cacheFile: null, now: () => T0 + 600e3, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from(XML) }) });
    await epg.refresh();
    const nn = epg.nowNext('TRT1.tr');
    assert.strictEqual(nn.now.desc, 'Bu bölümde & çok şey olur.');
    assert.strictEqual(nn.now.episode, 'S2 B5');
    assert.strictEqual(nn.next.episode, 'S3 B7');
    assert.strictEqual(nn.next.category, undefined);
    assert.strictEqual(epg.channelIcon('TRT1.tr'), 'http://logo/trt1.png');
    const g = epg.grid(['TRT1.tr', 'X.tr', 'yok'], T0, T0 + 3600e3);
    assert.deepStrictEqual(g['TRT1.tr'].map(x => x.title), ['Dizi']);
    assert.strictEqual(g['X.tr'].length, 0, 'aralık dışında kalan program gelmez');
    assert.strictEqual(g.yok, undefined);
    assert.strictEqual(epg.grid(['TRT1.tr'], T0 - 7200e3, T0 + 7200e3)['TRT1.tr'].length, 2);
});
