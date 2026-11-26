// SunGate Cast — her çerçevede (gömülü oynatıcılar dahil) çalışır.
//  • Sayfa izleyicisinin (page-hook.js) içerikten tanıdıklarını (yayın listesi, ses dilleri, altyazı) arka plana iletir.
//  • Oynatıcının yüklediği altyazıları (<track> / textTracks) metin olarak alır.
//  • Oynayan <video>'nun dakikasını bildirir ("sayfadaki dakikadan devam" için).
//  • TV'ye gönderince sayfadaki videoyu duraklatır.
(() => {
  if (window.__sgExtContent) return;
  window.__sgExtContent = 1;
  const K = '__sungate_ext__';
  const send = (msg) => { try { chrome.runtime.sendMessage(msg).catch(() => { }); } catch (e) { /* eklenti yeniden yüklendi */ } };

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[K] !== 1 || e.source !== window) return;
    if (d.url) {
      send({
        t: 'found', url: String(d.url).slice(0, 4000), kind: d.kind === 'dash' ? 'dash' : 'hls', frameUrl: location.href,
        master: typeof d.master === 'string' ? d.master.slice(0, 200000) : undefined,
        duration: Number(d.duration) > 0 ? Number(d.duration) : undefined
      });
    }
    if (d.sub && typeof d.text === 'string') send({ t: 'subtext', url: String(d.sub).slice(0, 4000), text: d.text });
    if (d.drm) send({ t: 'drm', ks: String(d.drm).slice(0, 80) });
  });

  /** Sayfadaki en büyük, oynayan video */
  function mainVideo() {
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (v.duration > 0 && a > area) { best = v; area = a; }
    }
    return best;
  }

  const ts = (t) => {
    const ms = Math.max(0, Math.round(t * 1000));
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
  };
  const sentTracks = new Map(); // altyazı anahtarı → gönderilen satır sayısı

  /** Oynatıcının yüklediği altyazılar: tarayıcı zaten indirip çözmüş, satırları WebVTT'ye çevir */
  function scanTracks() {
    for (const v of document.querySelectorAll('video')) {
      for (const tr of Array.from(v.textTracks || [])) {
        if (!/subtitles|captions/.test(tr.kind) || tr.mode === 'disabled' || !tr.cues || tr.cues.length < 5) continue;
        const key = `track:${tr.language || ''}:${tr.label || ''}:${tr.id || ''}`;
        // Dosyanın tamamı yüklenince satır sayısı artmaz; parça parça yükleniyorsa yeniden gönder
        if ((sentTracks.get(key) || 0) >= tr.cues.length) continue;
        sentTracks.set(key, tr.cues.length);
        let out = 'WEBVTT\n\n';
        for (const c of Array.from(tr.cues)) {
          if (typeof c.text !== 'string') continue;
          out += `${ts(c.startTime)} --> ${ts(c.endTime)}\n${c.text.replace(/\n{2,}/g, '\n')}\n\n`;
          if (out.length > 2500000) break;
        }
        send({ t: 'subtext', url: `${location.href.split('#')[0]}#${key}`, text: out, lang: tr.language || '', label: tr.label || '' });
      }
    }
  }

  setInterval(() => {
    try { scanTracks(); } catch (e) { /* oynatıcı değişti */ }
    const v = mainVideo();
    if (!v || v.paused || !(v.currentTime > 5)) return;
    send({ t: 'pos', time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0, frameUrl: location.href });
  }, 4000);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.t === 'pause') { const v = mainVideo(); if (v && !v.paused) v.pause(); }
  });
})();
