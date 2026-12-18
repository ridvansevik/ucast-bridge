// SunGate tarayıcısı — sayfanın içinde çalışan küçük izleyici (tarayıcı eklentisindeki page-hook.js'in eşi).
// Ağ isteklerinin adreslerini uygulama zaten görür; bu betik cevapların İÇERİĞİNE bakar:
//  • adı .m3u8 ile bitmeyen yayın listeleri (#EXTM3U / <MPD>), kayıtlı videonun süresi,
//  • oynatıcının indirdiği altyazı metni,
//  • kopya korumalı (DRM) video.
(() => {
  if (window.__sgHook || !window.SGB) return;
  window.__sgHook = 1;
  const B = window.SGB;
  const SKIP = /\.(js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|html?|ts|m4s|aac|mp4|webm)(\?|$)/i;
  const maybeText = (ct) => !ct || /text\/|octet-stream|application\/json|binary|mpegurl|subrip|x-ass|vtt/i.test(ct);
  const seen = new Set();
  function inspect(url, text) {
    if (!url || typeof text !== 'string' || !text) return;
    try { url = new URL(url, location.href).href; } catch (e) { return; }
    const head = text.slice(0, 600);
    if (/^\s*#EXTM3U/.test(head)) {
      if (/#EXT-X-STREAM-INF/.test(text)) { B.found(url, 'hls', 0, true); return; }
      let d = 0;
      if (/#EXT-X-ENDLIST/.test(text)) d = (text.match(/^#EXTINF:\s*([\d.]+)/gm) || []).reduce((s, l) => s + (parseFloat(l.slice(8)) || 0), 0);
      B.found(url, 'hls', Math.floor(d), false);
      return;
    }
    if (/^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(head)) { B.found(url, 'dash', 0, false); return; }
    const isVtt = /^\uFEFF?\s*WEBVTT/.test(head) && !/X-TIMESTAMP-MAP/.test(head);
    const isSrt = /^\uFEFF?\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(head);
    const isAss = /^\uFEFF?\s*\[Script Info\]/i.test(head);
    if ((isVtt || isSrt || isAss) && text.length <= 2500000 && !seen.has(url)) { seen.add(url); B.sub(url, text); }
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
            if ((this.responseType === '' || this.responseType === 'text') && typeof this.responseText === 'string' && this.responseText.length < 3e6) inspect(String(url), this.responseText);
          } catch (e) { }
        });
      } catch (e) { }
      return XS.apply(this, arguments);
    };
  } catch (e) { }
  try {
    const rk = navigator.requestMediaKeySystemAccess;
    if (rk) navigator.requestMediaKeySystemAccess = function (ks) { try { B.drm(String(ks)); } catch (e) { } return rk.apply(this, arguments); };
  } catch (e) { }
})();
