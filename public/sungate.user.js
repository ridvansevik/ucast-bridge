// ==UserScript==
// @name         SunGate Cast
// @namespace    sungate-cast
// @version      2.2.0
// @description  İzlediğiniz sayfadaki videoyu tek tıkla SunGate ile TV'ye gönderir. Kaynak, altyazı ve ses dili seçimi; kaldığınız yerden devam; TV kumandası; tanılama.
// @author       SunGate
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addElement
// @connect      *
// @run-at       document-start
// @updateURL    http://localhost:3000/sungate.user.js
// @downloadURL  http://localhost:3000/sungate.user.js
// ==/UserScript==

/*
 * Nasıl çalışır?
 *  Her sayfada ve sayfadaki gömülü oynatıcı pencerelerinde (iframe) çalışır. Video kaynaklarını
 *  üç yoldan arar:
 *   1. Sayfanın KENDİ ortamına eklenen küçük bir izleyici: fetch/XHR cevaplarının içerik tipine ve
 *      içeriğine bakar (adı .m3u8 ile bitmeyen HLS listelerini de "#EXTM3U" içeriğinden tanır).
 *      Tampermonkey betikleri sayfadan yalıtılmış çalıştığı için bu izleyici GM_addElement ile
 *      sayfaya eklenir (sitenin güvenlik kuralı/CSP buna engel olmaz).
 *   2. Tarayıcının kaynak kayıtları (Resource Timing).
 *   3. <video>/<source>/<track> etiketleri.
 *  Gömülü pencerede bulunanlar ana sayfaya bildirilir; panel her zaman ana sayfada açılır.
 *  Video var ama kaynağı bulunamıyorsa, oynatıcı sayfası sunucuya taratılabilir (yedek yol).
 *  Kopya korumalı (DRM) videolar teknik olarak TV'ye aktarılamaz; bu durumda açıkça söylenir.
 */
(function () {
    'use strict';

    const DEFAULT_SERVER = 'http://localhost:3000';
    const MSG_KEY = '__sungate_cast_v2__';   // çerçeveler arası (iframe → ana sayfa)
    const NET_KEY = '__sungate_net_v1__';    // sayfa içi izleyici → betik (aynı pencere)
    const IS_TOP = window.top === window.self;

    const settings = {
        get server() { return String(GM_getValue('server', DEFAULT_SERVER)).replace(/\/+$/, ''); },
        set server(v) { GM_setValue('server', v); },
        get hiddenHosts() { return GM_getValue('hiddenHosts', []); },
        set hiddenHosts(v) { GM_setValue('hiddenHosts', v); }
    };

    // SunGate'in kendi arayüzünde çalışma
    if (location.href.startsWith(settings.server)) return;

    // Bu çerçevenin tanılama bilgisi
    const diag = { frame: (location.host + location.pathname).slice(0, 90), hook: 'yok', netHits: 0, rtHits: 0, videos: 0, blobVideos: 0, drm: false, iframes: 0 };

    // ════════════════════════════════════════════════════════════
    // 1. Sayfa içi ağ izleyici (sayfanın kendi ortamında çalışır)
    // ════════════════════════════════════════════════════════════
    const PAGE_HOOK = `(() => {
      if (window.__sgNetHook) return; window.__sgNetHook = 1;
      const K = ${JSON.stringify(NET_KEY)};
      const post = (o) => { try { window.postMessage(Object.assign({ [K]: 1 }, o), '*'); } catch (e) {} };
      const SKIP = /\\.(js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|html?)(\\?|$)/i;
      const kindOf = (ct) => /mpegurl/i.test(ct) ? 'hls' : /dash\\+xml/i.test(ct) ? 'dash' : '';
      const sniffText = (t) => /^\\s*#EXTM3U/.test(t) ? 'hls' : /^\\s*(<\\?xml[^>]*>\\s*)?<MPD[\\s>]/i.test(t) ? 'dash' : '';
      const maybeText = (ct) => !ct || /text\\/plain|octet-stream|application\\/json|text\\/html|binary/i.test(ct);
      post({ hello: 1 });
      try {
        const of = window.fetch;
        if (of) window.fetch = function () {
          const p = of.apply(this, arguments);
          p.then((r) => {
            try {
              if (!r || !r.url || SKIP.test(r.url)) return;
              const ct = (r.headers && r.headers.get('content-type')) || '';
              const k = kindOf(ct);
              if (k) return post({ url: r.url, kind: k });
              const len = +((r.headers && r.headers.get('content-length')) || 0);
              if (maybeText(ct) && (!len || len < 3e6) && r.type !== 'opaque') {
                r.clone().text().then((t) => { const k2 = sniffText(t.slice(0, 600)); if (k2) post({ url: r.url, kind: k2 }); }).catch(() => {});
              }
            } catch (e) {}
          }).catch(() => {});
          return p;
        };
      } catch (e) {}
      try {
        const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (m, u) { try { this.__sgUrl = u; } catch (e) {} return XO.apply(this, arguments); };
        XMLHttpRequest.prototype.send = function () {
          try {
            this.addEventListener('load', function () {
              try {
                const url = this.responseURL || this.__sgUrl;
                if (!url || SKIP.test(url)) return;
                const ct = this.getResponseHeader('content-type') || '';
                const k = kindOf(ct);
                if (k) return post({ url: url, kind: k });
                if ((this.responseType === '' || this.responseType === 'text') && typeof this.responseText === 'string') {
                  const k2 = sniffText(this.responseText.slice(0, 600));
                  if (k2) post({ url: url, kind: k2 });
                }
              } catch (e) {}
            });
          } catch (e) {}
          return XS.apply(this, arguments);
        };
      } catch (e) {}
      try {
        const rk = navigator.requestMediaKeySystemAccess;
        if (rk) navigator.requestMediaKeySystemAccess = function (ks) { post({ drm: String(ks) }); return rk.apply(this, arguments); };
      } catch (e) {}
    })();`;

    function injectPageHook() {
        // Çok erken aşamada belge kökü henüz yoksa kısa süre sonra tekrar dene
        if (!document.documentElement) { setTimeout(injectPageHook, 10); return; }
        try {
            if (typeof GM_addElement === 'function') {
                GM_addElement(document.head || document.documentElement, 'script', { textContent: PAGE_HOOK });
                diag.hook = 'eklendi';
                return;
            }
        } catch (e) { /* aşağıdaki yola düş */ }
        try {
            const s = document.createElement('script');
            s.textContent = PAGE_HOOK;
            (document.head || document.documentElement).appendChild(s);
            s.remove();
            diag.hook = 'eklendi (yedek yol)';
        } catch (e) { diag.hook = 'eklenemedi'; }
    }

    // ════════════════════════════════════════════════════════════
    // 2. Video adresi tanıma (her çerçevede)
    // ════════════════════════════════════════════════════════════
    const AD_PATTERN = /doubleclick|googlesyndication|google-analytics|imasdk|googleads|adservice|\/ads?[\/._-]|[?&]ad[_-]?(id|unit)=|vast|vpaid|preroll|adserver|advert|pubmatic|criteo|taboola|outbrain/i;

    /** Adres bir video/altyazı kaynağı mı? (adres uzantısına göre) */
    function classify(rawUrl) {
        let u;
        try { u = new URL(rawUrl, location.href); } catch (e) { return null; }
        if (!/^https?:$/.test(u.protocol)) return null;
        const href = u.href;
        if (AD_PATTERN.test(href)) return null;
        const p = u.pathname.toLowerCase();
        if (/\.m3u8$/.test(p) || /[?&](format|type)=m3u8/i.test(u.search)) return { url: href, kind: 'video', type: 'hls' };
        if (/\.mpd$/.test(p)) return { url: href, kind: 'video', type: 'dash' };
        if (/\.(mp4|m4v|webm|mkv|mov)$/.test(p)) return { url: href, kind: 'video', type: 'file' };
        if (/\.(vtt|srt|ass)$/.test(p)) return { url: href, kind: 'sub', lang: guessLang(href) };
        return null;
    }

    /** İzleyicinin içeriğe bakarak bulduğu akış (adresi ne olursa olsun) */
    function classifyByContent(rawUrl, type) {
        let u;
        try { u = new URL(rawUrl, location.href); } catch (e) { return null; }
        if (!/^https?:$/.test(u.protocol) || AD_PATTERN.test(u.href)) return null;
        return { url: u.href, kind: 'video', type: type === 'dash' ? 'dash' : 'hls' };
    }

    function guessLang(url) {
        const m = /(?:^|[\/_.\-=])(tr|tur|turkce|türkçe|en|eng|english|de|ger|fr|fre|ar|ara|ru|rus)(?=[\/_.\-&]|$)/i.exec(decodeURIComponent(url));
        if (!m) return '';
        const k = m[1].toLowerCase();
        if (/^(tr|tur|turkce|türkçe)$/.test(k)) return 'TR';
        if (/^(en|eng|english)$/.test(k)) return 'EN';
        return k.slice(0, 2).toUpperCase();
    }

    const seen = new Set();
    const playerSeen = new Set();
    function report(item) {
        if (!item) return;
        if (item.fromPlayer) {
            // Aynı adres önce ağdan görüldüyse bile "oynatıcıdaki video" bilgisini sonradan ilet
            if (playerSeen.has(item.url)) return;
            playerSeen.add(item.url);
        } else if (seen.has(item.url)) return;
        seen.add(item.url);
        item.frame = location.hostname;
        item.frameUrl = location.href; // isteğin yapıldığı sayfa → sunucuya referer olarak gider
        send('source', { item });
    }

    function send(type, payload) {
        if (IS_TOP) handleMessage(Object.assign({ [MSG_KEY]: type }, payload));
        else { try { window.top.postMessage(Object.assign({ [MSG_KEY]: type }, payload), '*'); } catch (e) { } }
    }

    // Sayfa içi izleyiciden gelenler (sadece BU pencereden gelen mesajlar)
    window.addEventListener('message', (e) => {
        const d = e.data;
        if (e.source !== window || !d || typeof d !== 'object' || !d[NET_KEY]) return;
        if (d.hello) { diag.hook = 'çalışıyor'; return; }
        if (d.drm) { if (!diag.drm) { diag.drm = true; sendDiag(); } return; }
        if (typeof d.url === 'string') {
            diag.netHits++;
            report(classify(d.url) || classifyByContent(d.url, d.kind));
        }
    });

    // Tarayıcının kaynak kayıtları
    function scanEntries(entries) {
        for (const e of entries) {
            const item = classify(e.name);
            if (item) { diag.rtHits++; report(item); }
        }
    }

    // <video>, <source>, <track> + oynatma konumu + DRM + yedek yol
    function mainVideo() {
        let best = null, bestArea = 0;
        for (const v of document.querySelectorAll('video')) {
            const r = v.getBoundingClientRect();
            const area = r.width * r.height;
            if (area > bestArea) { best = v; bestArea = area; }
        }
        return best;
    }
    let pageReported = false;
    function scanDom() {
        const vids = document.querySelectorAll('video');
        diag.videos = vids.length;
        diag.blobVideos = 0;
        diag.iframes = document.querySelectorAll('iframe').length;
        for (const v of vids) {
            const rect = v.getBoundingClientRect();
            const area = Math.round(rect.width * rect.height); // büyük video = asıl film, küçük = fragman/reklam
            if (String(v.currentSrc || v.src).startsWith('blob:')) diag.blobVideos++;
            try { if (v.mediaKeys) diag.drm = true; } catch (e) { }
            const srcs = [v.currentSrc, v.src, ...Array.from(v.querySelectorAll('source')).map(s => s.src)];
            for (const s of srcs) { const it = s && classify(s); if (it) { it.fromPlayer = true; it.area = area; report(it); } }
            for (const t of v.querySelectorAll('track')) { const it = t.src && classify(t.src); if (it) { it.label = t.label || t.srclang || ''; report(it); } }
        }
        // Yedek yol: bu pencerede görünür bir video var → oynatıcı sayfası sunucuya taratılabilir
        const v = mainVideo();
        if (v && !pageReported && v.getBoundingClientRect().width >= 200) {
            pageReported = true;
            send('page', { page: { url: location.href, frame: location.hostname } });
        }
        // Oynatma konumunu ana sayfaya bildir (kaldığın yerden devam için)
        if (v && v.duration && isFinite(v.duration) && v.duration > 60) {
            send('position', { pos: { time: v.currentTime, duration: v.duration, paused: v.paused } });
        }
        sendDiag();
    }

    let lastDiag = '';
    function sendDiag() {
        const s = JSON.stringify(diag);
        if (s === lastDiag) return;
        lastDiag = s;
        send('diag', { diag: Object.assign({}, diag) });
    }

    /** Taramayı başlatır. Ana sayfada, kaynak listesi ve panel tanımlandıktan SONRA çağrılmalı. */
    function startDetection() {
        injectPageHook();
        try {
            performance.setResourceTimingBufferSize(2000);
            scanEntries(performance.getEntriesByType('resource'));
            new PerformanceObserver((list) => scanEntries(list.getEntries())).observe({ type: 'resource', buffered: true });
        } catch (e) {
            setInterval(() => { try { scanEntries(performance.getEntriesByType('resource')); } catch (e2) { } }, 2000);
        }
        try { performance.addEventListener('resourcetimingbufferfull', () => performance.clearResourceTimings()); } catch (e) { }
        setInterval(scanDom, 1500);
    }

    if (!IS_TOP) { startDetection(); return; } // ─── Bundan sonrası sadece ana sayfada (panel) ───

    // ════════════════════════════════════════════════════════════
    // 3. Bulunanlar (ana sayfa)
    // ════════════════════════════════════════════════════════════
    const Store = {
        videos: [], subs: [], pages: [], frames: {}, position: null, positionAt: 0,
        get drm() { return Object.values(this.frames).some(f => f.drm); },
        /** Sayfada (herhangi bir pencerede) video belirtisi var mı? */
        hasVideoSignal() {
            return this.videos.length > 0 || this.pages.length > 0 || Object.values(this.frames).some(f => f.videos > 0);
        },
        add(item) {
            if (item.kind === 'sub') {
                if (this.subs.some(s => s.url === item.url)) return;
                this.subs.push(item);
            } else {
                const existing = this.videos.find(s => s.url === item.url);
                if (existing) {
                    if (!item.fromPlayer || existing.fromPlayer) return;
                    existing.fromPlayer = true;
                    existing.area = Math.max(existing.area || 0, item.area || 0);
                } else {
                    this.videos.push(item);
                }
                // Önce HLS/DASH akışları, sonra oynatıcıdaki en büyük video; küçükler (fragman/reklam) alta
                const score = (v) => (v.type === 'hls' || v.type === 'dash' ? 1e12 : 0) + (v.fromPlayer ? 1e10 : 0) + (v.area || 0);
                this.videos.sort((a, b) => score(b) - score(a));
            }
            Panel.refresh();
        },
        addPage(p) {
            if (this.pages.some(x => x.url === p.url)) return;
            this.pages.push(p);
            Panel.refresh();
        },
        setPosition(pos) { this.position = pos; this.positionAt = Date.now(); Panel.refreshResume(); },
        setDiag(d) { this.frames[d.frame] = d; Panel.refresh(); }
    };

    function handleMessage(d) {
        const type = d[MSG_KEY];
        // Başka sayfalardan gelen mesajlara güvenme: sadece beklenen biçimde, http(s) adresli veriyi al
        if (type === 'source' && d.item && typeof d.item.url === 'string') {
            const checked = d.item.kind === 'sub' ? classify(d.item.url) : (classify(d.item.url) || classifyByContent(d.item.url, d.item.type));
            if (!checked) return;
            Object.assign(checked, {
                frame: String(d.item.frame || '').slice(0, 80),
                frameUrl: /^https?:\/\//i.test(d.item.frameUrl || '') ? String(d.item.frameUrl).slice(0, 2000) : location.href,
                fromPlayer: !!d.item.fromPlayer,
                area: Math.max(0, Number(d.item.area) || 0),
                label: String(d.item.label || '').slice(0, 40)
            });
            Store.add(checked);
        } else if (type === 'page' && d.page && /^https?:\/\//i.test(String(d.page.url))) {
            Store.addPage({ url: String(d.page.url).slice(0, 2000), frame: String(d.page.frame || '').slice(0, 80) });
        } else if (type === 'position' && d.pos && isFinite(d.pos.time) && isFinite(d.pos.duration)) {
            Store.setPosition({ time: Number(d.pos.time), duration: Number(d.pos.duration), paused: !!d.pos.paused });
        } else if (type === 'diag' && d.diag && typeof d.diag.frame === 'string') {
            const g = d.diag;
            Store.setDiag({ frame: g.frame.slice(0, 90), hook: String(g.hook).slice(0, 30), netHits: +g.netHits || 0, rtHits: +g.rtHits || 0, videos: +g.videos || 0, blobVideos: +g.blobVideos || 0, drm: !!g.drm, iframes: +g.iframes || 0 });
        }
    }
    window.addEventListener('message', (e) => {
        const d = e.data;
        if (d && typeof d === 'object' && d[MSG_KEY] && e.source !== window) handleMessage(d);
    });

    // ════════════════════════════════════════════════════════════
    // 4. Sunucu ile konuşma
    // ════════════════════════════════════════════════════════════
    function request(method, path, body, timeout = 20000) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method, url: settings.server + path, timeout,
                headers: { 'Content-Type': 'application/json', 'X-SunGate-Client': 'userscript' },
                data: body ? JSON.stringify(body) : undefined,
                onload: (r) => {
                    let data = null;
                    try { data = JSON.parse(r.responseText); } catch (e) { }
                    if (r.status >= 400 || !data || data.success === false) {
                        reject({ message: (data && data.error) || `Sunucu hatası (HTTP ${r.status})`, hint: (data && data.hint) || '' });
                    } else resolve(data);
                },
                onerror: () => reject({ message: 'SunGate sunucusuna ulaşılamadı.', hint: `Bilgisayarda SunGate açık mı? Adres: ${settings.server} (Tampermonkey menüsünden değiştirilebilir).` }),
                ontimeout: () => reject({ message: 'Sunucu zamanında yanıt vermedi.', hint: 'Video hazırlanıyor olabilir; SunGate arayüzündeki Günlük\'e bakın.' })
            });
        });
    }

    function cleanTitle(t) {
        let s = String(t || '').replace(/\s+/g, ' ').trim();
        // "Film Adı | Site Adı" / "Film Adı - Site Adı" → son kısım site adıysa at
        const parts = s.split(/\s+[|–—]\s+|\s+-\s+(?=[^-]{2,30}$)/);
        if (parts.length > 1 && parts[parts.length - 1].length <= 30) s = parts.slice(0, -1).join(' - ');
        // Not: JS'in /i bayrağı Türkçe "İ" ile "i"yi eşleştiremez; [iİı] ile açıkça yazıldı
        s = s.replace(/\s*[-–]?\s*((full\s*)?(hd|4k|1080p|720p)?\s*(online\s*)?[iİı]zle|watch online)(\s.*)?$/i, '')
            .replace(/\s*(t[üu]rk[çc]e\s*dublaj|altyaz[ıi]l[ıi]|full\s*hd)\s*/gi, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim();
        return (s || location.hostname).slice(0, 120);
    }

    const fmtTime = (sec) => {
        sec = Math.max(0, Math.floor(sec));
        const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
        return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
    };

    // yt-dlp'nin iyi tanıdığı, kaynağın sayfadan doğrudan okunamadığı siteler (sayfa adresi öne alınır)
    const KNOWN_SITE = /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|kick\.com|vimeo\.com|dailymotion\.com|x\.com|twitter\.com|instagram\.com|tiktok\.com|facebook\.com|fb\.watch|reddit\.com|rumble\.com|bilibili\.com|soundcloud\.com|ted\.com)$/i;

    function labelFor(v, i) {
        let host = '', tail = '';
        try {
            const u = new URL(v.url);
            host = u.hostname.replace(/^www\./, '');
            // Aynı siteden gelen kaynakları ayırt etmek için adresin son parçası
            tail = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '').slice(0, 22);
        } catch (e) { }
        const q = /(2160|1440|1080|720|480|360)p?/.exec(v.url);
        const typeName = v.type === 'hls' ? 'HLS akış' : v.type === 'dash' ? 'DASH akış' : 'Video dosyası';
        return `${i + 1}. ${typeName}${q ? ' · ' + q[1] + 'p' : ''}${v.fromPlayer ? ' · oynatıcı' : ''} · ${host}${tail ? ' · ' + tail : ''}`;
    }

    // ════════════════════════════════════════════════════════════
    // 5. Panel (Shadow DOM: sitenin CSS'i paneli bozmasın)
    // ════════════════════════════════════════════════════════════
    const CSS = `
      :host { all: initial; }
      [hidden] { display: none !important; }
      * { box-sizing: border-box; font-family: "Segoe UI", system-ui, -apple-system, Roboto, sans-serif; }
      .fab { position: fixed; z-index: 2147483647; display: flex; align-items: center; gap: 8px; padding: 10px 16px 10px 12px;
        border: 0; border-radius: 999px; background: #ff8a3d; color: #1a0f06; font-size: 14px; font-weight: 700; cursor: pointer;
        box-shadow: 0 8px 24px rgba(0,0,0,.45); }
      .fab:hover { background: #ff9d5c; }
      .fab.muted { background: #272c37; color: #e9ebf0; }
      .fab b { background: #1a0f06; color: #ff8a3d; border-radius: 999px; padding: 0 7px; font-size: 12px; }
      .panel { position: fixed; z-index: 2147483647; width: 340px; max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); overflow: auto;
        background: #181b22; color: #e9ebf0; border: 1px solid #3a4150; border-radius: 14px; box-shadow: 0 20px 50px rgba(0,0,0,.6); font-size: 13px; }
      .head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 1px solid #2a2f3a; cursor: grab; user-select: none; }
      .head:active { cursor: grabbing; }
      .head strong { font-size: 14px; display: flex; align-items: center; gap: 8px; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #8a93a3; }
      .dot.ok { background: #3ecf8e; } .dot.warn { background: #f2c14e; } .dot.err { background: #f0645c; }
      .x { border: 0; background: none; color: #8a93a3; font-size: 18px; line-height: 1; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
      .x:hover { background: #272c37; color: #fff; }
      .body { padding: 12px 14px 14px; display: flex; flex-direction: column; gap: 10px; }
      label { display: flex; flex-direction: column; gap: 4px; color: #b4bac6; font-size: 12px; font-weight: 600; }
      select, input[type=number] { width: 100%; height: 34px; padding: 0 10px; border-radius: 8px; border: 1px solid #2a2f3a; background: #14171d; color: #e9ebf0; font-size: 13px; }
      select:focus, input:focus { outline: none; border-color: #ff8a3d; }
      .row { display: flex; gap: 8px; }
      .row > * { flex: 1; }
      .check { flex-direction: row; align-items: center; gap: 8px; font-weight: 500; color: #e9ebf0; cursor: pointer; }
      .check input { accent-color: #ff8a3d; width: 16px; height: 16px; }
      details { border-top: 1px solid #2a2f3a; padding-top: 8px; }
      summary { cursor: pointer; color: #b4bac6; font-size: 12px; margin-bottom: 8px; }
      .go { height: 42px; border: 0; border-radius: 10px; background: #ff8a3d; color: #1a0f06; font-weight: 700; font-size: 14px; cursor: pointer; }
      .go:hover { background: #ff9d5c; } .go:disabled { opacity: .6; cursor: progress; }
      .rc { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
      .rc button { height: 34px; border: 1px solid #2a2f3a; border-radius: 8px; background: #1f232c; color: #e9ebf0; cursor: pointer; font-size: 15px; }
      .rc button:hover { background: #272c37; }
      .msg { padding: 9px 11px; border-radius: 9px; font-size: 12.5px; line-height: 1.45; display: none; }
      .msg.show { display: block; }
      .msg.ok { background: rgba(62,207,142,.12); color: #b8f0d6; } .msg.err { background: rgba(240,100,92,.13); color: #ffcfcb; }
      .msg.info { background: rgba(106,168,255,.12); color: #cfe0ff; } .msg.warn { background: rgba(242,193,78,.12); color: #f6dfa3; }
      .msg small { display: block; margin-top: 4px; color: #e9ebf0; opacity: .85; }
      .muted { color: #8a93a3; font-size: 11.5px; }
      .tv { color: #8a93a3; font-size: 11.5px; padding: 0 14px 10px; margin-top: -4px; }
      .diag { font: 11px/1.5 Consolas, ui-monospace, monospace; color: #b4bac6; background: #0f1115; border-radius: 8px; padding: 8px; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; margin: 0; }
      .copy { height: 28px; border: 1px solid #2a2f3a; border-radius: 7px; background: #1f232c; color: #e9ebf0; cursor: pointer; font-size: 12px; margin-top: 6px; }
    `;

    const Panel = {
        host: null, root: null, open: false, busy: false, userPicked: false,
        ensure() {
            if (this.root || !document.body) return !!this.root;
            if (settings.hiddenHosts.includes(location.hostname)) return false;
            this.host = document.createElement('div');
            this.host.id = 'sungate-cast-root';
            this.root = this.host.attachShadow({ mode: 'closed' });
            this.root.innerHTML = `<style>${CSS}</style>
              <button class="fab">📺 TV'ye gönder <b class="count">0</b></button>
              <div class="panel" hidden>
                <div class="head"><strong><span class="dot"></span>SunGate Cast</strong><button class="x" title="Küçült">–</button></div>
                <div class="tv">Sunucu kontrol ediliyor…</div>
                <div class="body">
                  <div class="msg drm-msg warn"></div>
                  <label class="src-wrap">Kaynak<select class="src"></select></label>
                  <label class="check resume-wrap" hidden><input type="checkbox" class="resume" checked><span class="resume-text">Kaldığım yerden devam</span></label>
                  <details class="opts">
                    <summary>Altyazı, ses ve kalite</summary>
                    <div style="display:flex;flex-direction:column;gap:10px">
                      <label>Harici altyazı<select class="sub"><option value="">Yok / videonun kendi altyazısı</option></select></label>
                      <div class="row">
                        <label>Altyazı kaydırma (sn)<input type="number" class="delay" step="0.5" placeholder="0" title="Altyazı erken geliyorsa artı, geç geliyorsa eksi"></label>
                        <label>Ses dili<select class="audio"><option value="">Varsayılan</option><option value="0">1. ses</option><option value="1">2. ses</option><option value="2">3. ses</option></select></label>
                      </div>
                      <label>Kalite<select class="quality"><option value="">Sunucu ayarı</option><option value="1080p">1080p</option><option value="720p">720p</option><option value="480p">480p (yavaş bağlantı)</option></select></label>
                    </div>
                  </details>
                  <button class="go">TV'de oynat</button>
                  <div class="msg main-msg"></div>
                  <div class="rc">
                    <button data-cmd="pause" title="Duraklat / devam">⏯</button>
                    <button data-cmd="stop" title="Durdur">⏹</button>
                    <button data-cmd="volume_down" title="Ses −">🔉</button>
                    <button data-cmd="volume_up" title="Ses +">🔊</button>
                  </div>
                  <details class="diag-wrap">
                    <summary>Tanılama (kaynak bulunamıyorsa)</summary>
                    <pre class="diag"></pre>
                    <button class="copy" type="button">Tanılamayı kopyala</button>
                  </details>
                  <div class="muted">Kısayol: Alt+Shift+T ile seçili kaynağı gönder.</div>
                </div>
              </div>`;
            document.body.appendChild(this.host);
            const $ = (s) => this.root.querySelector(s);
            this.el = {
                fab: $('.fab'), count: $('.count'), panel: $('.panel'), head: $('.head'), min: $('.x'), tv: $('.tv'), dot: $('.dot'),
                src: $('.src'), srcWrap: $('.src-wrap'), opts: $('.opts'), sub: $('.sub'), delay: $('.delay'), audio: $('.audio'), quality: $('.quality'),
                resumeWrap: $('.resume-wrap'), resume: $('.resume'), resumeText: $('.resume-text'), go: $('.go'), msg: $('.main-msg'), drmMsg: $('.drm-msg'),
                rc: $('.rc'), diag: $('.diag'), diagWrap: $('.diag-wrap'), copy: $('.copy')
            };
            this.el.quality.value = GM_getValue('quality', '');
            this.el.quality.addEventListener('change', () => GM_setValue('quality', this.el.quality.value));
            this.el.fab.addEventListener('click', () => this.toggle(true));
            this.el.min.addEventListener('click', () => this.toggle(false));
            this.el.go.addEventListener('click', () => this.cast());
            this.el.src.addEventListener('change', () => { this.userPicked = true; this.syncSelection(); });
            this.el.rc.addEventListener('click', (e) => { const b = e.target.closest('[data-cmd]'); if (b) this.remote(b.dataset.cmd); });
            this.el.copy.addEventListener('click', () => {
                const text = this.diagText();
                try { navigator.clipboard.writeText(text).then(() => { this.el.copy.textContent = 'Kopyalandı ✓'; }, () => prompt('Tanılama:', text)); }
                catch (e) { prompt('Tanılama:', text); }
            });
            this.makeDraggable();
            this.place();
            return true;
        },
        place() {
            const pos = GM_getValue('pos', null);
            const set = (el, w, h) => {
                if (pos && pos.x >= 0 && pos.y >= 0) {
                    el.style.left = Math.min(pos.x, innerWidth - w) + 'px';
                    el.style.top = Math.min(pos.y, innerHeight - h) + 'px';
                    el.style.right = el.style.bottom = 'auto';
                } else { el.style.right = '18px'; el.style.bottom = '18px'; }
            };
            set(this.el.fab, 180, 50);
            set(this.el.panel, 350, 440);
        },
        makeDraggable() {
            let start = null;
            this.el.head.addEventListener('pointerdown', (e) => {
                if (e.target.closest('button')) return;
                const r = this.el.panel.getBoundingClientRect();
                start = { x: e.clientX - r.left, y: e.clientY - r.top };
                this.el.head.setPointerCapture(e.pointerId);
            });
            this.el.head.addEventListener('pointermove', (e) => {
                if (!start) return;
                const x = Math.max(0, Math.min(innerWidth - 60, e.clientX - start.x));
                const y = Math.max(0, Math.min(innerHeight - 40, e.clientY - start.y));
                Object.assign(this.el.panel.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
            });
            this.el.head.addEventListener('pointerup', () => {
                if (!start) return;
                start = null;
                const r = this.el.panel.getBoundingClientRect();
                GM_setValue('pos', { x: Math.round(r.left), y: Math.round(r.top) });
                this.place();
            });
        },
        toggle(open) {
            this.open = open;
            this.el.panel.hidden = !open;
            this.el.fab.hidden = open;
            if (open) { this.refresh(true); this.checkServer(); }
        },
        /**
         * Gönderilebilecek seçenekler:
         *  - sayfada bulunan doğrudan kaynaklar (HLS/DASH/dosya),
         *  - "bu sayfanın adresi" ve gömülü oynatıcı sayfaları → sunucu önce yt-dlp ile (1800+ site),
         *    olmazsa görünmez tarayıcıyla çözer.
         * yt-dlp'nin iyi tanıdığı sitelerde (YouTube vb.) görüntü parça parça gelir ve tek bir yayın
         * adresi yoktur; orada sayfa adresi en doğru yoldur → en üste konur.
         */
        options() {
            const videoOpts = Store.videos.map((v) => ({ value: v.url, v }));
            const pageOpts = [];
            if (Store.hasVideoSignal()) {
                pageOpts.push({ value: 'page:' + location.href, page: { url: location.href, frame: location.hostname, top: true } });
                Store.pages.filter(p => p.url !== location.href).forEach(p => pageOpts.push({ value: 'page:' + p.url, page: p }));
            }
            // Kopya korumalı (DRM) pencerelerin sayfaları işaretlenir ve en sona atılır
            const drmFrames = new Set(Object.values(Store.frames).filter(f => f.drm).map(f => f.frame));
            const pageKey = (url) => { try { const u = new URL(url); return (u.host + u.pathname).slice(0, 90); } catch (e) { return ''; } };
            pageOpts.forEach(o => { o.page.drm = drmFrames.has(pageKey(o.page.url)); });
            pageOpts.sort((a, b) => Number(a.page.drm) - Number(b.page.drm));

            const ordered = KNOWN_SITE.test(location.hostname) ? [...pageOpts, ...videoOpts] : [...videoOpts, ...pageOpts];
            const pagePath = (url) => { try { return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '').slice(0, 20); } catch (e) { return ''; } };
            return ordered.map((o, i) => ({
                ...o,
                label: o.page
                    ? `${i + 1}. ${o.page.top ? 'Bu sayfanın adresini gönder' : `Oynatıcı sayfası · ${o.page.frame}${pagePath(o.page.url) ? ' · ' + pagePath(o.page.url) : ''}`} (sunucu çözer)${o.page.drm ? ' · KOPYA KORUMALI' : ''}`
                    : labelFor(o.v, i)
            }));
        },
        refresh(force) {
            const hasSomething = Store.hasVideoSignal() || Store.drm;
            if ((!hasSomething && !force) || !this.ensure()) return;
            const opts = this.options();
            this.el.count.textContent = Store.videos.length || (opts.length ? '?' : '!');
            // Bilinen sitelerde (YouTube vb.) sayfa adresiyle gönderim normal yoldur → gri gösterme
            this.el.fab.classList.toggle('muted', !Store.videos.length && !KNOWN_SITE.test(location.hostname));

            const keep = this.userPicked ? this.el.src.value : '';
            this.el.src.innerHTML = '';
            for (const o of opts) {
                const el = document.createElement('option');
                el.value = o.value; el.textContent = o.label; el.title = o.page ? o.page.url : o.value;
                this.el.src.appendChild(el);
            }
            if (keep && opts.some(o => o.value === keep)) this.el.src.value = keep;
            this.el.srcWrap.hidden = !opts.length;
            this.el.go.hidden = !opts.length;
            this.syncSelection();

            // DRM uyarısı
            if (Store.drm) {
                this.el.drmMsg.className = 'msg drm-msg warn show';
                this.el.drmMsg.textContent = Store.videos.length
                    ? 'Sayfadaki oynatıcılardan biri kopya korumalı (DRM); o video TV\'ye aktarılamaz. Listedeki diğer kaynaklar denenebilir.'
                    : 'Bu video kopya korumalı (DRM) görünüyor. Netflix, Disney+, Exxen gibi korumalı yayınlar teknik olarak TV\'ye aktarılamaz.';
            } else this.el.drmMsg.className = 'msg drm-msg';

            // Hiçbir şey yoksa açıklama
            if (!opts.length && this.open && !this.busy) {
                this.say(Store.drm ? 'warn' : 'info', 'Bu sayfada henüz gönderilebilir video bulunamadı.',
                    'Videoyu oynatmaya başlatıp birkaç saniye bekleyin. Hâlâ çıkmazsa aşağıdaki Tanılama\'yı açın.');
                this.el.diagWrap.open = true;
            } else if (opts.length && !Store.videos.length && this.open && !this.busy && !this.el.msg.classList.contains('ok')) {
                this.say('info', KNOWN_SITE.test(location.hostname) ? 'Bu sitede video sayfa adresinden çözülür.' : 'Sayfada doğrudan video kaynağı bulunamadı.',
                    'Sunucu sayfayı önce yt-dlp ile (1800+ site), olmazsa görünmez tarayıcıyla çözer. 5–40 saniye sürebilir.');
            }

            const keepSub = this.el.sub.value;
            this.el.sub.length = 1;
            Store.subs.forEach((s, i) => {
                const o = document.createElement('option');
                o.value = s.url; o.textContent = `Altyazı ${i + 1}${s.lang ? ' (' + s.lang + ')' : ''}${s.label ? ' · ' + s.label : ''}`; o.title = s.url;
                this.el.sub.appendChild(o);
            });
            const tr = Store.subs.find(s => s.lang === 'TR');
            this.el.sub.value = keepSub || (tr ? tr.url : '');
            this.refreshResume();
            this.el.diag.textContent = this.diagText();
        },
        /** Seçili seçeneğe göre düğme metni ve altyazı/ses seçeneklerinin görünürlüğü */
        syncSelection() {
            const opt = this.options().find(o => o.value === this.el.src.value);
            const isPage = !!(opt && opt.page);
            this.el.opts.hidden = isPage || !Store.videos.length; // altyazı/ses sadece doğrudan kaynakta
            if (!this.busy) this.el.go.textContent = isPage ? 'Sunucuya çözdürüp TV\'de aç' : 'TV\'de oynat';
            this.refreshResume();
        },
        diagText() {
            const frames = Object.values(Store.frames);
            const lines = [
                `Sayfa: ${location.host}`,
                `Bulunan video kaynağı: ${Store.videos.length} · altyazı: ${Store.subs.length} · oynatıcı sayfası: ${Store.pages.length}${Store.drm ? ' · DRM VAR' : ''}`,
                `Taranan pencere: ${frames.length}`
            ];
            for (const f of frames) {
                lines.push(`• ${f.frame}\n   izleyici: ${f.hook} · ağdan: ${f.netHits} · kayıttan: ${f.rtHits} · <video>: ${f.videos} (blob: ${f.blobVideos}) · iframe: ${f.iframes}${f.drm ? ' · DRM' : ''}`);
            }
            const iframeTotal = frames.reduce((s, f) => s + f.iframes, 0);
            if (iframeTotal > 0 && frames.length <= 1) lines.push('Not: Sayfada gömülü pencere var ama içinden bilgi gelmedi (eklenti o pencerede çalışmıyor olabilir).');
            if (frames.some(f => f.hook === 'eklenemedi')) lines.push('Not: Ağ izleyicisi bazı pencerelere eklenemedi.');
            return lines.join('\n');
        },
        refreshResume() {
            if (!this.root) return;
            const p = Store.position;
            const fresh = p && Date.now() - Store.positionAt < 15000 && p.time > 30 && p.time < p.duration - 60;
            this.el.resumeWrap.hidden = !fresh;
            if (fresh) this.el.resumeText.textContent = `Kaldığım yerden devam (${fmtTime(p.time)} / ${fmtTime(p.duration)})`;
        },
        say(kind, text, hint) {
            this.el.msg.className = `msg main-msg show ${kind}`;
            this.el.msg.textContent = text;
            if (hint) { const s = document.createElement('small'); s.textContent = '→ ' + hint; this.el.msg.appendChild(s); }
        },
        async checkServer() {
            try {
                const h = await request('GET', '/api/health', null, 5000);
                const tv = h.tv || {};
                this.el.dot.className = 'dot ' + (tv.online ? 'ok' : 'warn');
                this.el.tv.textContent = tv.online && tv.device ? `TV: ${tv.device.name} (${tv.device.ip})` : tv.ip ? `TV: ${tv.ip} · sinyal yok (kapalı olabilir)` : 'TV adresi ayarlı değil — SunGate ayarlarından TV\'yi bulun.';
            } catch (e) {
                this.el.dot.className = 'dot err';
                this.el.tv.textContent = 'SunGate sunucusuna ulaşılamıyor.';
                this.say('err', e.message, e.hint);
            }
        },
        async cast() {
            const value = this.el.src.value;
            if (!value || this.busy) return;
            const opt = this.options().find(o => o.value === value);
            if (!opt) return;
            this.busy = true;
            this.el.go.disabled = true;
            const started = Date.now();
            const tick = setInterval(() => { this.el.go.textContent = `Hazırlanıyor… ${Math.floor((Date.now() - started) / 1000)} sn`; }, 1000);
            this.el.go.textContent = 'Gönderiliyor…';
            this.say('info', opt.page ? 'Sunucu sayfayı çözüyor (önce yt-dlp, olmazsa görünmez tarayıcı). 5–40 saniye sürebilir.' : 'Video TV için hazırlanıyor. Bu 5–30 saniye sürebilir.');

            const p = Store.position;
            const resume = !this.el.resumeWrap.hidden && this.el.resume.checked && p ? Math.max(0, Math.floor(p.time) - 3) : 0;
            const body = opt.page ? {
                videoUrl: opt.page.url,
                streamType: 'page',
                referer: location.href, // oynatıcı sayfası ana sayfadan açılmış gibi taransın
                title: cleanTitle(document.title),
                useFfmpeg: true,
                quality: this.el.quality.value || undefined,
                // YouTube vb.: sayfada izlediğiniz dakikadan TV'de devam
                startTime: resume || undefined
            } : {
                videoUrl: opt.v.url,
                streamType: opt.v.type,
                // Bağlantı korumalı yayınlar isteği yapan pencerenin adresini bekler
                referer: opt.v.frameUrl || location.href,
                title: cleanTitle(document.title),
                useFfmpeg: true,
                subtitleUrl: this.el.sub.value || undefined,
                subDelay: this.el.delay.value || undefined,
                audioIndex: this.el.audio.value || undefined,
                quality: this.el.quality.value || undefined,
                startTime: resume || undefined,
                duration: p && p.duration ? Math.floor(p.duration) : undefined
            };
            try {
                const data = await request('POST', '/api/cast', body, 180000);
                const warn = (data.warnings || []).join(' ');
                this.say('ok', `TV'de açılıyor: ${body.title}${resume ? ` (kaldığınız yer: ${fmtTime(resume)})` : ''}`, warn || 'Sayfadaki videoyu durdurabilirsiniz; TV kendi akışını oynatır.');
                try { const v = mainVideo(); if (v && !v.paused) v.pause(); } catch (e) { }
            } catch (e) {
                this.say('err', e.message, e.hint);
            } finally {
                clearInterval(tick);
                this.busy = false;
                this.el.go.disabled = false;
                this.syncSelection();
            }
        },
        async remote(command) {
            try { await request('POST', '/api/remote', { command }, 8000); }
            catch (e) { this.say('err', `Kumanda: ${e.message}`, e.hint); }
        }
    };

    // Her şey tanımlandı: taramayı şimdi başlat
    startDetection();

    // Kısayol: Alt+Shift+T
    window.addEventListener('keydown', (e) => {
        if (e.altKey && e.shiftKey && (e.key === 'T' || e.key === 't')) {
            if (!Store.videos.length && !Store.pages.length) return;
            e.preventDefault();
            if (Panel.ensure()) { Panel.toggle(true); Panel.cast(); }
        }
    }, true);

    // ════════════════════════════════════════════════════════════
    // 6. Tampermonkey menüsü
    // ════════════════════════════════════════════════════════════
    const openPanel = (withDiag) => {
        settings.hiddenHosts = settings.hiddenHosts.filter(h => h !== location.hostname);
        if (!Panel.ensure()) { alert('SunGate: Sayfa henüz yüklenmedi, birkaç saniye sonra tekrar deneyin.'); return; }
        Panel.toggle(true);
        if (withDiag) Panel.el.diagWrap.open = true;
    };
    GM_registerMenuCommand('📺 SunGate panelini aç', () => openPanel(false));
    GM_registerMenuCommand('🔍 SunGate tanılama', () => openPanel(true));
    GM_registerMenuCommand('🙈 Bu sitede düğmeyi gizle / göster', () => {
        const list = settings.hiddenHosts;
        const hidden = list.includes(location.hostname);
        settings.hiddenHosts = hidden ? list.filter(h => h !== location.hostname) : [...list, location.hostname];
        if (!hidden && Panel.host) { Panel.host.remove(); Panel.host = Panel.root = null; }
        if (hidden) Panel.refresh();
        alert(`SunGate: ${location.hostname} için düğme ${hidden ? 'tekrar gösterilecek' : 'gizlendi'}.`);
    });
    GM_registerMenuCommand('⚙️ SunGate sunucu adresi', () => {
        const v = prompt('SunGate sunucu adresi (ör. http://192.168.1.137:3000):', settings.server);
        if (v === null) return;
        const clean = v.trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[\w.\-]+(:\d+)?$/.test(clean)) { alert('Geçersiz adres. Örnek: http://192.168.1.137:3000'); return; }
        settings.server = clean;
        if (Panel.root) Panel.checkServer();
    });
})();
