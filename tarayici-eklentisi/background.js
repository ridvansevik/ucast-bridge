// SunGate Cast — arka plan: her sekmenin ağ trafiğini izler, video kaynaklarını toplar.
// Gömülü oynatıcılar (iframe) ve Web Worker'lar dahil sekmedeki TÜM istekleri görür; ayrıca
// tarayıcının o adreslere gönderdiği çerez/Referer başlıklarını not eder (sunucu aynısını kullanır).
importScripts('detect.js');
const D = self.SGDetect;

const MAX_ITEMS = 40, MAX_HOSTS = 12;
/** @type {Map<number, {pageUrl:string, items:object[], subs:object[], hosts:Object, drm:string, pos:object|null}>} */
let tabs = new Map();
const pending = new Map(); // requestId → { url, headers } (cevap gelince içerik tipine bakmak için)
const recent = new Map();  // url → headers (sayfa izleyicisinin bildirdiği listeler için)

// Servis çalışanı boşta kapanınca bellek silinir: durum oturum deposunda da tutulur
const ready = chrome.storage.session.get('tabs').then((d) => {
  for (const [k, v] of Object.entries((d && d.tabs) || {})) if (!tabs.has(+k)) tabs.set(+k, v);
}).catch(() => { });
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    chrome.storage.session.set({ tabs: Object.fromEntries(tabs) }).catch(() => { });
  }, 400);
}

function tab(tabId) {
  let t = tabs.get(tabId);
  if (!t) { t = { pageUrl: '', items: [], subs: [], hosts: {}, drm: '', pos: null }; tabs.set(tabId, t); }
  return t;
}

function badge(tabId) {
  const t = tabs.get(tabId);
  const n = t ? t.items.filter(i => D.score(i) > 0).length : 0;
  chrome.action.setBadgeBackgroundColor({ tabId, color: t && t.drm ? '#f0645c' : '#ff8a3d' }).catch(() => { });
  chrome.action.setBadgeText({ tabId, text: n ? String(Math.min(n, 99)) : '' }).catch(() => { });
}

function hostOf(url) { try { return new URL(url).hostname; } catch (e) { return ''; } }

/** Bu alan adına giden isteğin başlıklarını sakla (çerez vb.) */
function rememberHost(t, url, headers) {
  const h = hostOf(url);
  if (!h || !headers || !Object.keys(headers).length) return;
  delete t.hosts[h];
  t.hosts[h] = headers;
  const keys = Object.keys(t.hosts);
  if (keys.length > MAX_HOSTS) delete t.hosts[keys[0]];
}

const MAX_SUB_TEXTS = 3; // sekme başına metni saklanan altyazı (oturum deposu sınırlı)

function addItem(tabId, url, kind, extra = {}) {
  const t = tab(tabId);
  // Ana listenin parçası olan ses / kalite listeleri ayrı video gibi gösterilmez
  if (t.children && t.children.includes(url)) return;
  if (kind === 'sub') {
    if (!t.subs.some(s => s.url === url)) t.subs.push({ url, lang: D.langOf(url) });
    if (t.subs.length > 20) t.subs.shift();
    save();
    return;
  }
  let it = t.items.find(i => i.url === url);
  if (it) { it.n++; if (extra.size) it.size = extra.size; if (extra.duration) it.duration = extra.duration; }
  else {
    it = { url, kind, at: Date.now(), n: 1, size: extra.size || 0, referer: extra.referer || '', frame: extra.frame || '', duration: extra.duration || 0 };
    t.items.push(it);
    if (t.items.length > MAX_ITEMS) t.items.shift();
  }
  save();
  badge(tabId);
  return it;
}

/** Ana liste: ses dillerini videoya ekle, alt listeleri (ses / kalite) listeden çıkar */
function addMaster(tabId, url, text, extra) {
  const t = tab(tabId);
  const m = D.parseMaster(text, url);
  const kids = m.audios.map(a => a.url).concat(m.variants, m.subs.map(x => x.url));
  t.children = (t.children || []).concat(kids.filter(k => k !== url)).slice(-200);
  t.items = t.items.filter(i => !t.children.includes(i.url));
  const it = addItem(tabId, url, 'hls', extra);
  if (it && m.audios.length) it.audios = m.audios.slice(0, 12);
  save();
  badge(tabId);
}

/** Oynatıcının indirdiği altyazı metni */
function addSubText(tabId, url, text, lang, label) {
  const t = tab(tabId);
  const name = label || D.LANG_NAMES[D.langCode(lang)] || D.langOf(url) || D.langOfText(text) || '';
  let sub = t.subs.find(x => x.url === url);
  if (!sub) { sub = { url, lang: name }; t.subs.push(sub); if (t.subs.length > 20) t.subs.shift(); }
  else if (!sub.lang && name) sub.lang = name;
  sub.text = text.slice(0, 2500000);
  // Satır sayısı: birkaç satırlık dosya tam altyazı değil, sadece ekrandaki yazıların çevirisidir
  sub.cues = (sub.text.match(/-->/g) || []).length;
  sub.at = Date.now();
  // En yeni birkaçının metni kalır; eskilerin sadece adresi
  const withText = t.subs.filter(x => x.text).sort((a, b) => b.at - a.at);
  for (const x of withText.slice(MAX_SUB_TEXTS)) delete x.text;
  save();
}

const FILTER = { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'object'] };

chrome.webRequest.onBeforeRequest.addListener((d) => {
  // Sekme başka sayfaya geçti: eski bulunanları sil
  if (d.type === 'main_frame' && d.tabId >= 0) {
    ready.then(() => {
      tabs.set(d.tabId, { pageUrl: d.url, items: [], subs: [], hosts: {}, drm: '', pos: null });
      save(); badge(d.tabId);
    });
  }
}, { urls: ['<all_urls>'], types: ['main_frame'] });

chrome.webRequest.onBeforeSendHeaders.addListener((d) => {
  if (d.tabId < 0) return;
  const headers = D.pickHeaders(d.requestHeaders);
  pending.set(d.requestId, { url: d.url, headers });
  if (pending.size > 500) pending.delete(pending.keys().next().value);
  recent.set(d.url, headers);
  if (recent.size > 300) recent.delete(recent.keys().next().value);
  const kind = D.classifyUrl(d.url);
  if (!kind) return;
  ready.then(() => {
    const t = tab(d.tabId);
    rememberHost(t, d.url, headers);
    if (kind !== 'seg') addItem(d.tabId, d.url, kind, { referer: headers.referer, frame: d.initiator || '' });
    else save();
  });
}, FILTER, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0) return;
  const p = pending.get(d.requestId);
  pending.delete(d.requestId);
  let ct = '', len = 0;
  for (const h of d.responseHeaders || []) {
    const n = h.name.toLowerCase();
    if (n === 'content-type') ct = h.value || '';
    else if (n === 'content-length') len = Number(h.value) || 0;
    else if (n === 'content-range') { const m = /\/(\d+)\s*$/.exec(h.value || ''); if (m) len = Number(m[1]); }
  }
  const byType = D.classifyType(d.url, ct);
  const byUrl = D.classifyUrl(d.url);
  const kind = byUrl || byType;
  if (!kind) return;
  ready.then(() => {
    const t = tab(d.tabId);
    if (p) rememberHost(t, d.url, p.headers);
    if (kind === 'seg') { save(); return; }
    addItem(d.tabId, d.url, kind, { size: kind === 'file' ? len : 0, referer: p && p.headers.referer, frame: d.initiator || '' });
  });
}, FILTER, ['responseHeaders']);

chrome.webRequest.onErrorOccurred.addListener((d) => { pending.delete(d.requestId); }, FILTER);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url) return;
  ready.then(() => {
    const t = tabs.get(tabId);
    if (!t) return;
    const strip = (u) => String(u || '').split('#')[0];
    if (strip(t.pageUrl) === strip(info.url)) return; // sadece # kısmı değişti: aynı sayfa
    // Çerez/Referer bilgisi (hosts) kalır: aynı sitede bir sonraki videoda da gerekir
    tabs.set(tabId, { pageUrl: info.url, items: [], subs: [], hosts: t.hosts || {}, drm: '', pos: null });
    save();
    badge(tabId);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => { ready.then(() => { tabs.delete(tabId); save(); }); });

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabId = sender.tab ? sender.tab.id : msg.tabId;
  if (msg.t === 'found' && tabId >= 0) {
    // Sayfa izleyicisi içerikten tanıdı (adı .m3u8 olmayan liste)
    ready.then(() => {
      const headers = recent.get(msg.url) || {};
      const t = tab(tabId);
      rememberHost(t, msg.url, headers);
      const extra = { referer: headers.referer || msg.frameUrl, frame: msg.frameUrl, duration: Number(msg.duration) > 0 ? Math.floor(msg.duration) : 0 };
      if (typeof msg.master === 'string' && msg.master) addMaster(tabId, msg.url, msg.master, extra);
      else addItem(tabId, msg.url, msg.kind, extra);
    });
  } else if (msg.t === 'subtext' && tabId >= 0 && typeof msg.text === 'string') {
    ready.then(() => addSubText(tabId, String(msg.url), msg.text, String(msg.lang || ''), String(msg.label || '').slice(0, 60)));
  } else if (msg.t === 'subget') {
    // Pencere TV'ye gönderirken seçilen altyazının metnini ister
    ready.then(() => {
      const t = tabs.get(msg.tabId);
      const sub = t && t.subs.find(x => x.url === msg.url);
      reply((sub && sub.text) || '');
    });
    return true;
  } else if (msg.t === 'drm' && tabId >= 0) {
    ready.then(() => { tab(tabId).drm = msg.ks; save(); badge(tabId); });
  } else if (msg.t === 'pos' && tabId >= 0) {
    ready.then(() => { tab(tabId).pos = { time: msg.time, duration: msg.duration, at: Date.now() }; save(); });
  } else if (msg.t === 'state') {
    ready.then(() => {
      const t = tabs.get(msg.tabId) || { items: [], subs: [], hosts: {}, drm: '', pos: null };
      // Altyazı metinleri büyük: sadece var olduğu söylenir, gönderirken ayrıca istenir
      reply({ ...t, items: D.rank(t.items), subs: t.subs.map(x => ({ url: x.url, lang: x.lang, hasText: !!x.text, cues: x.cues || 0 })) });
    });
    return true; // cevap sonra gelecek
  } else if (msg.t === 'clear') {
    ready.then(() => { tabs.delete(msg.tabId); save(); badge(msg.tabId); reply(true); });
    return true;
  }
});
