/**
 * HlsTools — Canlı/kayıtlı HLS yayınlarını TV'ye uygun hale getirir.
 *
 * Sorun: TRT gibi kanalların listeleri
 *   - 360p'den 1440p 50fps'e kadar birçok kalite içerir (eski TV kutuları 1440p'yi çözemez),
 *   - saatlerce geriye giden DVR listeleridir (TRT1: ~7500 parça ≈ 12,5 saat),
 *   - HTTPS'tir (eski Android oynatıcıların TLS desteği zayıftır).
 * Eski TV oynatıcısı böyle bir listede siyah ekranda kalır veya en baştan başlar.
 *
 * Çözüm:
 *   resolve()  → ana listeden ayardaki kaliteyi geçmeyen en iyi H.264 kaliteyi seçer,
 *                yayının canlı olup olmadığını bulur.
 *   Bridge     → TV'ye /live/<id>/index.m3u8 adresinden SADECE son birkaç parçayı içeren
 *                küçük bir liste verir; parçaları da düz HTTP olarak aktarır.
 *                (FFmpeg gerekmez, işlemci harcamaz.)
 */

const crypto = require('crypto');
const { Readable } = require('stream');
const Logger = require('./Logger');
const MediaHeaders = require('./MediaHeaders');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const LIVE_WINDOW = 6; // TV'ye verilen canlı listede kaç parça olsun (~36 sn)

function headersFor(referer, url) {
    const h = { 'User-Agent': UA, 'Accept': '*/*' };
    if (referer) {
        h['Referer'] = referer;
        try { h['Origin'] = new URL(referer).origin; } catch (e) { }
    }
    // Tarayıcı eklentisinin bildirdiği gerçek başlıklar (çerez vb.) varsayılanların yerine geçer
    return url ? MediaHeaders.merge(h, url) : h;
}

async function fetchText(url, referer, timeoutMs = 10000) {
    const res = await fetch(url, { headers: headersFor(referer, url), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { text: await res.text(), finalUrl: res.url || url };
}

/** "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,CODECS=\"a,b\"" → { BANDWIDTH: '1', ... } */
function parseAttrs(line) {
    const out = {};
    const body = line.slice(line.indexOf(':') + 1);
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(body))) out[m[1]] = m[2].replace(/^"|"$/g, '');
    return out;
}

/** Ana listedeki kalite seçeneklerini çıkarır */
function parseVariants(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
        const attrs = parseAttrs(lines[i]);
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++;
        if (j >= lines.length) break;
        const res = (attrs.RESOLUTION || '').split('x');
        variants.push({
            url: new URL(lines[j].trim(), baseUrl).href,
            bandwidth: Number(attrs.BANDWIDTH) || 0,
            width: Number(res[0]) || 0,
            height: Number(res[1]) || 0,
            codecs: attrs.CODECS || '',
            fps: Number(attrs['FRAME-RATE']) || 0
        });
        i = j;
    }
    return variants;
}

/**
 * Ana listedeki ayrı ses ve altyazı seçenekleri (#EXT-X-MEDIA).
 * @returns {{ type: 'audio'|'subtitles', name: string, lang: string, url: string, isDefault: boolean, group: string }[]}
 */
function parseRenditions(text, baseUrl) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('#EXT-X-MEDIA:')) continue;
        const a = parseAttrs(line);
        const type = String(a.TYPE || '').toUpperCase();
        if ((type !== 'AUDIO' && type !== 'SUBTITLES') || !a.URI) continue;
        let url;
        try { url = new URL(a.URI, baseUrl).href; } catch (e) { continue; }
        out.push({
            type: type === 'AUDIO' ? 'audio' : 'subtitles',
            name: String(a.NAME || a.LANGUAGE || '').slice(0, 60),
            lang: String(a.LANGUAGE || '').toLowerCase().slice(0, 12),
            url,
            isDefault: String(a.DEFAULT || '').toUpperCase() === 'YES',
            group: String(a['GROUP-ID'] || '')
        });
    }
    return out;
}

/** Dil kodu eşleşmesi: "en" = "en-US" = "eng" */
function sameLang(a, b) {
    const n = (x) => String(x || '').toLowerCase().split(/[-_]/)[0];
    const A = n(a), B = n(b);
    if (!A || !B) return false;
    const alias = { eng: 'en', tur: 'tr', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', spa: 'es', ara: 'ar', rus: 'ru', jpn: 'ja', kor: 'ko' };
    return (alias[A] || A) === (alias[B] || B);
}

/**
 * Ses seçeneklerinden birini seçer: istenen dil → varsayılan → ilk.
 * "orig" istenirse Türkçe olmayan ilk ses (dublajlı sitelerde orijinal dil) seçilir.
 */
function pickAudio(audios, want) {
    if (!audios.length) return null;
    if (want === 'orig') return audios.find(a => !sameLang(a.lang, 'tr') && !/t[uü]rk|dublaj/i.test(a.name)) || audios[0];
    if (want) { const m = audios.find(a => sameLang(a.lang, want) || a.name.toLowerCase() === String(want).toLowerCase()); if (m) return m; }
    return audios.find(a => a.isDefault) || audios[0];
}

/** TV'nin kaldırabileceği en iyi kaliteyi seçer */
function pickVariant(variants, maxHeight) {
    // HEVC/AV1 eski kutularda çözülemez; sadece H.264 (avc1) veya codec belirtilmemiş olanlar
    const compatible = variants.filter(v => !v.codecs || /avc1|mp4a/i.test(v.codecs) && !/hvc1|hev1|av01/i.test(v.codecs));
    const pool = compatible.length ? compatible : variants;
    const withinLimit = pool.filter(v => !v.height || v.height <= maxHeight);
    const sorted = (withinLimit.length ? withinLimit : pool).slice().sort((a, b) => (a.height - b.height) || (a.bandwidth - b.bandwidth));
    // Sınır içindekilerden en yükseği; hiçbiri sınır içinde değilse en düşüğü
    return withinLimit.length ? sorted[sorted.length - 1] : sorted[0];
}

/**
 * HLS linkini çözümler.
 * @param {string} url
 * @param {{ maxHeight?: number, referer?: string }} [opts]
 * @returns {Promise<{ variantUrl: string, isLive: boolean, isMaster: boolean, chosen: object|null, variantCount: number, segmentCount: number }>}
 */
async function resolve(url, { maxHeight = 720, referer = '', audioLang = '' } = {}) {
    const top = await fetchText(url, referer);
    if (!/#EXTM3U/.test(top.text)) throw new Error('Link bir HLS listesi değil');

    let variantUrl = top.finalUrl;
    let mediaText = top.text;
    let chosen = null;
    const variants = parseVariants(top.text, top.finalUrl);
    const renditions = parseRenditions(top.text, top.finalUrl);
    const audios = renditions.filter(r => r.type === 'audio');
    // Ses ayrı listedeyse görüntü listesinde ses yoktur: seçilen dili ayrıca vermek gerekir
    const audio = pickAudio(audios, audioLang);

    if (variants.length) {
        chosen = pickVariant(variants, maxHeight);
        variantUrl = chosen.url;
        mediaText = (await fetchText(variantUrl, referer)).text;
    }

    const segmentCount = (mediaText.match(/^#EXTINF/gm) || []).length;
    const isLive = !/#EXT-X-ENDLIST/.test(mediaText) && !/#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(mediaText);
    // Şifreli (AES) veya fMP4 parçalar düz birleştirilemez → sürekli akış yerine liste köprüsü
    const encrypted = /#EXT-X-KEY:(?![^\n]*METHOD=NONE)/.test(mediaText);
    const fmp4 = /#EXT-X-MAP/.test(mediaText);
    // Kayıtlı videonun toplam süresi (parça sürelerinin toplamı): TV'ye baştan tam uzunlukta
    // liste verilebilsin, filmin her yerine sarılabilsin diye
    const duration = isLive ? 0 : Math.floor((mediaText.match(/^#EXTINF:\s*([\d.]+)/gm) || [])
        .reduce((sum, l) => sum + (parseFloat(l.slice(8)) || 0), 0));
    return {
        variantUrl, isLive, isMaster: variants.length > 0, chosen, variantCount: variants.length, segmentCount, duration, canRelay: !encrypted && !fmp4,
        audios, audioUrl: audio ? audio.url : null, audioName: audio ? audio.name : '',
        subtitles: renditions.filter(r => r.type === 'subtitles')
    };
}

/**
 * Bir medya listesini TV için yeniden yazar:
 *  - canlıysa sadece son LIVE_WINDOW parçayı bırakır (MEDIA-SEQUENCE'ı ona göre kaydırır),
 *  - parça (ve şifre anahtarı) adreslerini köprü üzerinden düz HTTP'ye çevirir.
 */
function rewriteMediaPlaylist(text, baseUrl, isLive, segPath) {
    const lines = text.split(/\r?\n/);
    const header = [];
    const blocks = []; // { tags: [], uri }
    let pending = [];
    let mediaSeq = 0;
    let lastKey = null, lastMap = null;

    const proxied = (u) => `${segPath}?u=${encodeURIComponent(new URL(u, baseUrl).href)}`;
    const rewriteUriAttr = (line) => line.replace(/URI="([^"]+)"/, (m, u) => `URI="${proxied(u)}"`);

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) { mediaSeq = parseInt(line.split(':')[1], 10) || 0; continue; }
        if (line === '#EXT-X-ENDLIST') continue; // sonda ekleriz
        if (!blocks.length && !pending.length && /^#EXT(M3U|-X-VERSION|-X-TARGETDURATION|-X-PLAYLIST-TYPE|-X-INDEPENDENT-SEGMENTS|-X-ALLOW-CACHE)/.test(line)) {
            header.push(line);
            continue;
        }
        if (line.startsWith('#')) {
            if (line.startsWith('#EXT-X-KEY')) { lastKey = rewriteUriAttr(line); pending.push(lastKey); continue; }
            if (line.startsWith('#EXT-X-MAP')) { lastMap = rewriteUriAttr(line); pending.push(lastMap); continue; }
            pending.push(line);
            continue;
        }
        blocks.push({ tags: pending, uri: proxied(line), key: lastKey, map: lastMap });
        pending = [];
    }

    let kept = blocks;
    let skipped = 0;
    if (isLive && blocks.length > LIVE_WINDOW) {
        skipped = blocks.length - LIVE_WINDOW;
        kept = blocks.slice(skipped);
        // Kesilen kısımdaki son KEY/MAP etiketi ilk parçaya taşınmalı
        const first = kept[0];
        if (first.key && !first.tags.some(t => t.startsWith('#EXT-X-KEY'))) first.tags.unshift(first.key);
        if (first.map && !first.tags.some(t => t.startsWith('#EXT-X-MAP'))) first.tags.unshift(first.map);
    }

    const out = header.filter(l => !(isLive && l.startsWith('#EXT-X-PLAYLIST-TYPE')));
    if (!out.length || out[0] !== '#EXTM3U') out.unshift('#EXTM3U');
    out.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSeq + skipped}`);
    for (const b of kept) out.push(...b.tags, b.uri);
    if (!isLive) out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
}

/** Medya listesindeki parçaları sıra numaralarıyla çıkarır */
function parseSegments(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    let seq = 0, targetDuration = 6, encrypted = false;
    const segments = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) { seq = parseInt(line.split(':')[1], 10) || 0; continue; }
        if (line.startsWith('#EXT-X-TARGETDURATION')) { targetDuration = Number(line.split(':')[1]) || 6; continue; }
        if (line.startsWith('#EXT-X-KEY') && !/METHOD=NONE/.test(line)) { encrypted = true; continue; }
        if (line.startsWith('#')) continue;
        segments.push({ seq: seq++, url: new URL(line, baseUrl).href });
    }
    return { segments, targetDuration, encrypted };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** Yazma tamponu boşalana ya da bağlantı kapanana kadar bekler (dinleyici biriktirmeden) */
const drained = (res) => new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
});
const SEGMENT_TIMEOUT_MS = 20000; // tek bir parça bu sürede inmezse atla (yayın kilitlenmesin)

/** TV'ye HLS'i FFmpeg'siz aktaran köprü */
class Bridge {
    constructor() {
        /** @type {Map<string, { variantUrl: string, referer: string, isLive: boolean, title: string, createdAt: number }>} */
        this.sessions = new Map();
    }

    create(info) {
        const id = crypto.randomBytes(5).toString('hex');
        this.sessions.set(id, { ...info, createdAt: Date.now() });
        // Eski oturumları temizle (en fazla 5 tut)
        if (this.sessions.size > 5) this.sessions.delete(this.sessions.keys().next().value);
        return id;
    }

    /**
     * CANLI yayını TV'ye KESİNTİSİZ TEK BİR TS AKIŞI olarak verir.
     * TV'nin oynatıcısı canlı HLS listesini düzgün takip edemiyor: elindeki parçalar bitince
     * listeyi yenileyip "sondan 3 parça geri"den yeniden başlıyor → aynı parçalar tekrar
     * oynuyor ("geri sarma"). Sürekli akışta liste yenilemesi olmadığı için bu olmaz.
     * (Orijinal UCast da uydu kanallarını http://TV:9891/live/<id> sürekli akışıyla verir.)
     */
    async relay(req, res, s) {
        const controller = new AbortController();
        let closed = false;
        req.on('close', () => { closed = true; controller.abort(); });

        res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Connection': 'keep-alive',
            'Cache-Control': 'no-cache, no-store',
            'Accept-Ranges': 'none',
            'transferMode.dlna.org': 'Streaming',
            'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
        });

        Logger.info('BRIDGE', `📺 TV sürekli akışa bağlandı: ${s.title}`);
        let nextSeq = null;
        let sent = 0, failures = 0;

        while (!closed) {
            let list;
            try {
                const { text, finalUrl } = await fetchText(s.variantUrl, s.referer, 8000);
                list = parseSegments(text, finalUrl);
                failures = 0;
            } catch (e) {
                if (closed) break;
                if (++failures >= 5) { Logger.error('BRIDGE', `Kaynak liste 5 kez üst üste alınamadı, akış kapatılıyor: ${e.message}`); break; }
                Logger.warn('BRIDGE', `Kaynak liste alınamadı (${e.message}), tekrar deneniyor…`);
                await sleep(2000);
                continue;
            }

            const { segments, targetDuration } = list;
            if (!segments.length) { await sleep(targetDuration * 500); continue; }
            const first = segments[0].seq, last = segments[segments.length - 1].seq;
            // İlk bağlantıda canlıya 3 parça mesafeden başla (tampon için); geride kaldıysak ileri atla
            if (nextSeq === null) nextSeq = Math.max(first, last - 2);
            if (nextSeq < first) { Logger.warn('BRIDGE', `Akış geride kaldı, ${first - nextSeq} parça atlandı.`); nextSeq = first; }

            const pending = segments.filter(x => x.seq >= nextSeq);
            for (const seg of pending) {
                if (closed) break;
                // Kaynak sunucu bağlantıyı açık tutup veri göndermezse (sık görülür) parça sonsuza
                // kadar beklenir ve TV'de görüntü donardı. Süre dolunca bu parçayı bırak, sıradakine geç.
                const segAbort = new AbortController();
                const onClose = () => segAbort.abort();
                controller.signal.addEventListener('abort', onClose, { once: true });
                const segTimer = setTimeout(() => segAbort.abort(new Error('zaman aşımı')), SEGMENT_TIMEOUT_MS);
                try {
                    const up = await fetch(seg.url, { headers: headersFor(s.referer, seg.url), signal: segAbort.signal });
                    if (!up.ok) throw new Error(`HTTP ${up.status}`);
                    for await (const chunk of up.body) {
                        if (closed) break;
                        // TV yavaş okuyorsa bekle; bağlantı bu sırada koparsa 'drain' hiç gelmez → 'close' da uyandırsın
                        if (!res.write(chunk)) await drained(res);
                    }
                    sent++;
                    Logger.debug('BRIDGE', `Akışa eklendi: parça ${seg.seq}`);
                } catch (e) {
                    if (closed) break;
                    const why = segAbort.signal.aborted ? `${SEGMENT_TIMEOUT_MS / 1000} sn içinde inmedi` : e.message;
                    Logger.warn('BRIDGE', `Parça ${seg.seq} alınamadı (${why}), atlanıyor.`);
                } finally {
                    clearTimeout(segTimer);
                    controller.signal.removeEventListener('abort', onClose);
                }
                nextSeq = seg.seq + 1;
            }
            // Yeni parça gelene kadar bekle (hedef sürenin yarısı)
            if (!closed) await sleep(Math.max(1000, targetDuration * 500));
        }

        Logger.info('BRIDGE', `TV akıştan ayrıldı (${s.title}, ${sent} parça gönderildi).`);
        if (!res.writableEnded) res.end();
    }

    registerRoutes(app) {
        app.get('/live/:id/stream.ts', (req, res) => {
            const s = this.sessions.get(req.params.id);
            if (!s) return res.status(404).send('Yayın oturumu bulunamadı');
            this.relay(req, res, s).catch(e => {
                Logger.error('BRIDGE', `Akış hatası: ${e.message}`);
                if (!res.headersSent) res.status(502).end(); else res.end();
            });
        });

        app.get('/live/:id/index.m3u8', async (req, res) => {
            const s = this.sessions.get(req.params.id);
            if (!s) return res.status(404).send('#EXTM3U\n# Yayın oturumu bulunamadı');
            try {
                const { text, finalUrl } = await fetchText(s.variantUrl, s.referer, 8000);
                const body = rewriteMediaPlaylist(text, finalUrl, s.isLive, 'seg');
                Logger.debug('BRIDGE', `TV listeyi istedi (${req.params.id})`);
                res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.send(body);
            } catch (e) {
                Logger.warn('BRIDGE', `Kaynak liste alınamadı (${s.title}): ${e.message}`);
                res.status(502).send('#EXTM3U\n# Kaynak liste alınamadı');
            }
        });

        app.get('/live/:id/seg', async (req, res) => {
            const s = this.sessions.get(req.params.id);
            const u = String(req.query.u || '');
            if (!s || !/^https?:\/\//i.test(u)) return res.status(404).end();
            const controller = new AbortController();
            req.on('close', () => controller.abort());
            try {
                const upstream = await fetch(u, { headers: headersFor(s.referer, u), signal: controller.signal });
                if (!upstream.ok) {
                    Logger.warn('BRIDGE', `Parça alınamadı (HTTP ${upstream.status}): ${u.split('?')[0].slice(-60)}`);
                    return res.status(upstream.status).end();
                }
                Logger.debug('BRIDGE', `TV parça istedi: ${u.split('?')[0].split('/').pop()}`);
                res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp2t');
                // Sıkıştırılmış (gzip) parçayı fetch açar; sıkıştırılmış uzunluk TV'ye bildirilirse yanıt bozulur
                const len = upstream.headers.get('content-length');
                if (len && !upstream.headers.get('content-encoding')) res.setHeader('Content-Length', len);
                Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
            } catch (e) {
                if (e.name !== 'AbortError') Logger.warn('BRIDGE', `Parça aktarım hatası: ${e.message}`);
                if (!res.headersSent) res.status(502).end();
            }
        });
    }
}

module.exports = { resolve, rewriteMediaPlaylist, Bridge, parseVariants, pickVariant, parseRenditions, pickAudio, sameLang };
