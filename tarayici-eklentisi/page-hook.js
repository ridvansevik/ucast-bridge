// SunGate Cast — sayfanın kendi ortamında çalışan küçük izleyici.
// Ağ isteklerinin adreslerini eklentinin arka planı zaten görür; bu betik cevapların İÇERİĞİNE bakar:
//  • adı .m3u8 ile bitmeyen yayın listeleri (#EXTM3U / <MPD>),
//  • ana listedeki ses dilleri ve altyazılar (çok dilli filmler),
//  • kayıtlı videonun toplam süresi,
//  • oynatıcının indirdiği altyazı metni (adresi süreli/korumalı olsa da metnin kendisi TV'ye gider).
(() => {
  if (window.__sgExtHook) return;
  window.__sgExtHook = 1;
  const K = '__sungate_ext__';
  const post = (o) => { try { window.postMessage(Object.assign({ [K]: 1 }, o), '*'); } catch (e) { } };
  const SKIP = /\.(js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|html?|ts|m4s|aac|mp4|webm)(\?|$)/i;
  const MAX_TEXT = 2500000;
  const maybeText = (ct) => !ct || /text\/|octet-stream|application\/json|binary|mpegurl|subrip|x-ass|vtt/i.test(ct);
  const seen = new Set();

  /** Bir cevabın metnine bak ve tanıdığını arka plana bildir */
  function inspect(url, text) {
    if (!url || typeof text !== 'string' || !text) return;
    const head = text.slice(0, 600);
    if (/^\s*#EXTM3U/.test(head)) {
      if (/#EXT-X-STREAM-INF/.test(text)) {
        // Ana liste: ses dilleri / altyazılar / kaliteler arka planda çözülür
        post({ url, kind: 'hls', master: text.slice(0, 200000) });
      } else if (/#EXT-X-ENDLIST/.test(text)) {
        const duration = (text.match(/^#EXTINF:\s*([\d.]+)/gm) || []).reduce((s, l) => s + (parseFloat(l.slice(8)) || 0), 0);
        post({ url, kind: 'hls', duration: Math.floor(duration) });
      } else post({ url, kind: 'hls' });
      return;
    }
    if (/^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(head)) { post({ url, kind: 'dash' }); return; }
    // Altyazı: WebVTT (parça parça gelen HLS altyazıları hariç), SRT, ASS
    const isVtt = /^﻿?\s*WEBVTT/.test(head) && !/X-TIMESTAMP-MAP/.test(head);
    const isSrt = /^﻿?\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(head);
    const isAss = /^﻿?\s*\[Script Info\]/i.test(head);
    if ((isVtt || isSrt || isAss) && text.length <= MAX_TEXT && !seen.has(url)) {
      seen.add(url);
      post({ sub: url, text });
    }
  }

  try {
    const of = window.fetch;
    if (of) window.fetch = function () {
      const p = of.apply(this, arguments);
      p.then((r) => {
        try {
          if (!r || !r.url || SKIP.test(r.url) || r.type === 'opaque') return;
          const ct = (r.headers && r.headers.get('content-type')) || '';
          const len = +((r.headers && r.headers.get('content-length')) || 0);
          if (maybeText(ct) && (!len || len < 3e6)) r.clone().text().then((t) => inspect(r.url, t)).catch(() => { });
        } catch (e) { }
      }).catch(() => { });
      return p;
    };
  } catch (e) { }
  try {
    const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { try { this.__sgUrl = u; } catch (e) { } return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener('load', function () {
          try {
            const url = this.responseURL || this.__sgUrl;
            if (!url || SKIP.test(url)) return;
            if ((this.responseType === '' || this.responseType === 'text') && typeof this.responseText === 'string' && this.responseText.length < 3e6) {
              inspect(String(url), this.responseText);
            }
          } catch (e) { }
        });
      } catch (e) { }
      return XS.apply(this, arguments);
    };
  } catch (e) { }
  // Kopya korumalı (DRM) video: TV'ye aktarılamaz, kullanıcıya söylenir
  try {
    const rk = navigator.requestMediaKeySystemAccess;
    if (rk) navigator.requestMediaKeySystemAccess = function (ks) { post({ drm: String(ks) }); return rk.apply(this, arguments); };
  } catch (e) { }
})();
