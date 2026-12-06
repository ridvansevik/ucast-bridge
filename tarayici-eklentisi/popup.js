// SunGate Cast — eklenti penceresi: bulunan videolar, TV'ye gönderme, kumanda
(async () => {
  const D = window.SGDetect;
  const $ = (s) => document.querySelector(s);
  const DEFAULT_SERVER = 'http://localhost:3000';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (s) => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`; };
  /** Adresin ayırt edici kısmı: yol + sorgu, uzunsa baştan kısaltılmış */
  const shortPath = (u) => {
    let s = u;
    try { const x = new URL(u); s = x.pathname + x.search; } catch (e) { /* geçersiz adres */ }
    return s.length > 52 ? `…${s.slice(-51)}` : s;
  };
  const FULL_SUB_CUES = 40; // bundan az satırlı altyazı "sadece ekrandaki yazılar" sayılır
  const fmtSize = (b) => b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${Math.round(b / 1048576)} MB` : b ? `${Math.max(1, Math.round(b / 1024))} KB` : '';

  const store = await chrome.storage.local.get(['server', 'quality', 'audioLang', 'pin']);
  // Panelde şifre açıksa her istekle gönderilir (sunucu çerezsiz istekleri reddeder)
  let pin = typeof store.pin === 'string' ? store.pin : '';
  $('#pin').value = pin;
  // Ses tercihi: "orig" = dublaj olmayan (orijinal) dil, ya da bir dil kodu (en, de…)
  let audioPref = store.audioLang || 'orig';
  let server = String(store.server || DEFAULT_SERVER).replace(/\/+$/, '');
  $('#server').value = store.server || '';
  $('#quality').value = store.quality || '';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabUrl = (tab && tab.url) || '';
  $('#title').value = D.cleanTitle(tab && tab.title);

  let state = { items: [], subs: [], hosts: {}, drm: '', pos: null };
  let selected = null; // seçili videonun adresi

  async function request(method, path, body, timeout = 20000) {
    let res;
    try {
      res = await fetch(server + path, {
        method,
        headers: Object.assign({ 'Content-Type': 'application/json', 'X-SunGate-Client': 'extension' }, pin ? { 'X-SunGate-Pin': pin } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout)
      });
    } catch (e) {
      const err = new Error(e.name === 'TimeoutError' ? 'Sunucu zamanında yanıt vermedi.' : 'SunGate sunucusuna ulaşılamadı.');
      err.hint = e.name === 'TimeoutError' ? 'Video hazırlanıyor olabilir; SunGate panelindeki Günlük\'e bakın.' : `Bilgisayarda SunGate açık mı? Adres: ${server} (Ayarlar'dan değiştirilebilir).`;
      throw err;
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* JSON değil */ }
    if (!res.ok || !data || data.success === false) {
      const e = data && data.error;
      const err = new Error((e && (e.message || e)) || `Sunucu hatası (HTTP ${res.status})`);
      err.hint = (data && data.hint) || (e && e.hint) || '';
      throw err;
    }
    return data;
  }

  function say(kind, text, sub = '') {
    const el = $('#status');
    el.hidden = false;
    el.dataset.kind = kind;
    el.innerHTML = esc(text) + (sub ? `<small>${esc(sub)}</small>` : '');
  }

  async function checkServer() {
    const el = $('#srv');
    try {
      const h = await request('GET', '/api/health', null, 4000);
      el.className = 'srv is-ok';
      const tv = h.tv && (h.tv.ip || h.tv.name);
      $('#srv-text').textContent = h.auth === 'required' ? (pin ? 'şifre yanlış' : 'şifre gerekli') : tv ? `TV: ${tv}` : 'hazır';
      if (h.auth === 'required') {
        el.className = 'srv is-down';
        document.querySelector('.settings').open = true;
        say('err', pin ? 'Panel şifresi yanlış.' : 'SunGate panelinde şifre açık.', 'Ayarlar\'a panel şifresini yazın.');
      }
    } catch (e) {
      el.className = 'srv is-down';
      $('#srv-text').textContent = 'sunucu kapalı';
      el.title = e.hint || e.message;
    }
  }

  function render() {
    const items = state.items;
    $('#drm').hidden = !state.drm;
    $('#empty').hidden = items.length > 0;
    if (!selected || !items.some(i => i.url === selected)) selected = items.length ? items[0].url : null;
    $('#list').innerHTML = items.map((it, i) => {
      let host = '';
      try { host = new URL(it.url).hostname.replace(/^www\./, ''); } catch (e) { /* geçersiz adres */ }
      const weak = D.score(it) <= 5;
      const tag = it.kind === 'hls' ? 'HLS' : it.kind === 'dash' ? 'DASH' : 'DOSYA';
      return `<label class="item${weak ? ' is-weak' : ''}" title="${esc(it.url)}">
        <input type="radio" name="v" value="${i}"${it.url === selected ? ' checked' : ''}>
        <span class="item__body"><span class="item__host">${esc(host)}${it.size ? ` · ${esc(fmtSize(it.size))}` : ''}${weak && it.kind === 'file' && it.size ? ' · reklam olabilir' : ''}</span>
        <span class="item__url">${esc(shortPath(it.url))}</span></span>
        <span class="tag${i === 0 && !weak ? ' tag--best' : ''}">${i === 0 && !weak ? 'EN OLASI' : tag}</span>
      </label>`;
    }).join('');
    // Ses dilleri (çok dilli yayın): seçili videonun ana listesinden
    const cur = items.find(i => i.url === selected);
    const audios = (cur && cur.audios) || [];
    const audSel = $('#audio');
    const keepA = audSel.value;
    audSel.innerHTML = audios.map(a => `<option value="${esc(a.url)}">${esc(a.name || a.lang)}${a.def ? ' (varsayılan)' : ''}</option>`).join('');
    const prefA = audioPref === 'orig' ? audios.find(a => !D.isTurkishAudio(a)) : audios.find(a => D.langCode(a.lang) === audioPref);
    audSel.value = audios.some(a => a.url === keepA) ? keepA : ((prefA || audios.find(a => a.def) || audios[0] || {}).url || '');
    $('#audio-wrap').hidden = audios.length < 2;
    // Altyazılar
    const subSel = $('#sub');
    const keep = subSel.value;
    // Az satırlı dosya (ör. sadece tabela/yazı çevirisi) tam altyazı değildir: işaretlenir, kendiliğinden seçilmez
    const partial = (s) => s.cues > 0 && s.cues < FULL_SUB_CUES;
    subSel.innerHTML = '<option value="">Yok</option>' + state.subs.map((s, i) => `<option value="${esc(s.url)}">${esc(s.lang || `Altyazı ${i + 1}`)}${partial(s) ? ` (sadece yazılar, ${s.cues} satır)` : s.cues ? ` (${s.cues} satır)` : ''}</option>`).join('');
    subSel.value = state.subs.some(s => s.url === keep) ? keep : (state.subs.find(s => s.lang === 'Türkçe' && !partial(s)) || {}).url || '';
    $('#sub-partial').hidden = !state.subs.length || state.subs.some(s => !partial(s));
    $('#sub-wrap').hidden = !state.subs.length;
    $('#sub-hint').hidden = !!state.subs.length || !items.length;
    // Sayfadaki dakika (son 30 sn içinde bildirildiyse)
    const p = state.pos;
    const fresh = p && Date.now() - p.at < 30000 && p.time > 20;
    $('#resume-wrap').hidden = !fresh;
    if (fresh) $('#resume-text').textContent = `Sayfadaki dakikadan devam et (${fmtTime(p.time)})`;
    $('#go').disabled = !items.length && !D.isYtdlpPage(tabUrl);
    $('#go').textContent = items.length ? "TV'de aç" : "Sayfayı TV'de aç";
  }

  async function refresh() {
    if (!tab) return;
    try { state = await chrome.runtime.sendMessage({ t: 'state', tabId: tab.id }) || state; } catch (e) { /* arka plan uyanıyor */ }
    render();
  }

  $('#list').addEventListener('change', (e) => {
    const i = Number(e.target.value);
    if (state.items[i]) selected = state.items[i].url;
  });
  $('#clear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ t: 'clear', tabId: tab.id }).catch(() => { });
    selected = null; refresh();
  });
  $('#quality').addEventListener('change', () => chrome.storage.local.set({ quality: $('#quality').value }));
  $('#audio').addEventListener('change', () => {
    const cur = state.items.find(i => i.url === selected);
    const a = cur && (cur.audios || []).find(x => x.url === $('#audio').value);
    if (!a) return;
    // Türkçe dışı bir dil seçildiyse tercih "orijinal" olarak hatırlanır (her filmde dili farklı)
    audioPref = D.isTurkishAudio(a) ? 'tr' : 'orig';
    chrome.storage.local.set({ audioLang: audioPref });
  });
  $('#pin').addEventListener('change', () => {
    pin = $('#pin').value.trim().slice(0, 64);
    chrome.storage.local.set({ pin });
    $('#status').hidden = true;
    checkServer();
  });
  $('#server').addEventListener('change', () => {
    const v = $('#server').value.trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\/[^\s/]+$/i.test(v)) { say('err', 'Sunucu adresi http://adres:port biçiminde olmalı.'); return; }
    chrome.storage.local.set({ server: v });
    server = v || DEFAULT_SERVER;
    checkServer();
  });

  async function cast(usePage) {
    const it = usePage ? null : state.items.find(i => i.url === selected);
    const p = state.pos;
    const resume = !$('#resume-wrap').hidden && $('#resume').checked && p ? Math.max(0, Math.floor(p.time) - 3) : 0;
    const title = $('#title').value.trim() || D.cleanTitle(tab.title);
    const audio = it && (it.audios || []).find(a => a.url === $('#audio').value);
    // Oynatıcının indirdiği altyazı metni varsa o gönderilir (adresi süreli/korumalı olabilir)
    const subUrl = $('#sub').value;
    const sub = state.subs.find(s => s.url === subUrl);
    let subtitleData = '';
    if (sub && sub.hasText) {
      try { subtitleData = await chrome.runtime.sendMessage({ t: 'subget', tabId: tab.id, url: subUrl }) || ''; } catch (e) { /* metin alınamadı: adresle denenir */ }
    }
    const dur = (p && p.duration) || (it && it.duration) || 0;
    const body = it ? {
      videoUrl: it.url,
      streamType: it.kind === 'file' ? 'file' : it.kind,
      // Bağlantı korumalı yayınlar videoyu isteyen pencerenin adresini bekler
      referer: it.referer || it.frame || tabUrl,
      title,
      useFfmpeg: true,
      quality: $('#quality').value || undefined,
      subtitleUrl: (subtitleData || !/^https?:/i.test(subUrl)) ? undefined : subUrl,
      subtitleData: subtitleData || undefined,
      audioLang: audio ? (D.isTurkishAudio(audio) ? 'tr' : (D.langCode(audio.lang) || 'orig')) : audioPref,
      audioUrl: audio ? audio.url : undefined,
      startTime: resume || undefined,
      duration: dur ? Math.floor(dur) : undefined,
      // Tarayıcının bu adreslere gönderdiği çerez/Referer: sunucu da aynısını gönderir
      browserHeaders: state.hosts
    } : {
      videoUrl: tabUrl, streamType: 'page', referer: tabUrl, title, useFfmpeg: true,
      quality: $('#quality').value || undefined, startTime: resume || undefined,
      browserHeaders: state.hosts
    };
    if (!/^https?:\/\//i.test(body.videoUrl)) { say('err', 'Bu sayfanın adresi gönderilemez.'); return; }
    const btns = [$('#go'), $('#go-page')];
    btns.forEach(b => { b.disabled = true; });
    const started = Date.now();
    const label = usePage || !it ? 'Sunucu sayfayı çözüyor (önce yt-dlp, olmazsa görünmez tarayıcı).' : 'Video TV için hazırlanıyor.';
    say('info', `${label} ${0} sn`);
    const tick = setInterval(() => say('info', `${label} ${Math.floor((Date.now() - started) / 1000)} sn`), 1000);
    try {
      const data = await request('POST', '/api/cast', body, 180000);
      clearInterval(tick);
      say('ok', `TV'de açılıyor: ${title}${resume ? ` (${fmtTime(resume)}'dan)` : ''}`, (data.warnings || []).join(' ') || 'Sayfadaki videoyu durdurdum; TV kendi akışını oynatır.');
      chrome.tabs.sendMessage(tab.id, { t: 'pause' }).catch(() => { });
    } catch (e) {
      clearInterval(tick);
      say('err', e.message, e.hint);
    } finally {
      btns.forEach(b => { b.disabled = false; });
      render();
    }
  }
  $('#go').addEventListener('click', () => cast(!state.items.length));
  $('#go-page').addEventListener('click', () => cast(true));

  document.querySelector('.remote').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-cmd]'); if (!b) return;
    try { await request('POST', '/api/remote', { command: b.dataset.cmd }, 8000); }
    catch (err) { say('err', `Kumanda: ${err.message}`, err.hint); }
  });

  // Canlı yayın takibi: X araması bu Chrome'daki X oturumuyla yapılır (Google ile giriş otomatik
  // pencerede çalışmıyor). Sadece x.com açıkken görünür; çerezler yalnızca SunGate sunucusuna gider.
  const onX = /^https:\/\/(?:[\w-]+\.)?(?:x|twitter)\.com\//i.test(tabUrl);
  $('#x-session').hidden = !onX || !chrome.cookies;
  $('#x-session').addEventListener('click', async () => {
    const btn = $('#x-session');
    // Oturum çerezi şifresiz HTTP ile ağda dolaşmasın: sadece bu bilgisayardaki SunGate'e gönderilir
    let local = false;
    try { local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(new URL(server).hostname); } catch (e) { /* geçersiz adres */ }
    if (!local) { say('err', 'X oturumu sadece bu bilgisayardaki SunGate\'e aktarılabilir.', `Sunucu adresi ${server}; aktarmak için SunGate'in çalıştığı bilgisayardaki Chrome'u kullanın.`); return; }
    btn.disabled = true;
    try {
      const all = [...await chrome.cookies.getAll({ domain: 'x.com' }), ...await chrome.cookies.getAll({ domain: 'twitter.com' })];
      if (!all.some(c => c.name === 'auth_token')) { say('err', 'Bu Chrome\'da X oturumu yok.', 'Önce x.com\'a giriş yapın, sonra yeniden deneyin.'); return; }
      const cookies = all.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: c.expirationDate }));
      await request('POST', '/api/livefollow/session', { cookies }, 60000);
      say('ok', 'X oturumu SunGate\'e aktarıldı.', 'Canlı yayın takibi artık X\'te arama yapabilir.');
    } catch (e) {
      say('err', e.message, e.hint);
    } finally { btn.disabled = false; }
  });

  render();
  refresh();
  checkServer();
  // Pencere açıkken yeni bulunanlar da gelsin
  setInterval(refresh, 1500);
})();
