/**
 * SunGate Cast — Arayüz
 *
 * Bölümler:
 *   1. Yardımcılar           6. Gönder sekmesi          11. Torrent
 *   2. Günlük (log)           7. Ek medya               12. Geçmiş
 *   3. API istemcisi          8. Uydu & TV              13. Eklenti
 *   4. Bildirim/durum kutusu  9. IPTV                   14. Kumanda
 *   5. Gezinme, pencereler   10. Yerel dosya + seçici   15. Ayarlar, sağlık, başlangıç
 */
(() => {
  'use strict';

  // ════════════════════════════════════════════════════════════
  // 1. Yardımcılar
  // ════════════════════════════════════════════════════════════
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  /** Kapalı açılır bölümlerin (details) içindeki alanı görünür yapar; odaklamadan / kaydırmadan önce */
  const reveal = (el) => { for (let d = el.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true; return el; };

  /** Dış kaynaklı metni HTML'e güvenle koymak için (XSS koruması) */
  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  /** Sadece http(s) adresleri src/href olabilir */
  function safeUrl(value) {
    const s = String(value ?? '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }
  const icon = (name, cls = '') => `<svg class="ic ${cls}"><use href="#i-${name}"/></svg>`;

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* gizli pencere vb. */ } }
  };

  // Dil: i18n/i18n.js sayfayı kendisi çevirir; JS'nin DOM dışına yazdığı metinler (confirm, yer imi) t() ile
  const I18N = window.I18n || { lang: 'tr', locale: 'tr-TR', setLang() {} };
  const LOCALE = I18N.locale || 'tr-TR';
  const t = (text, ...vars) => (typeof window.t === 'function' ? window.t(text, ...vars) : text);

  const fmtMB = (bytes) => `${(bytes / 1048576).toFixed(bytes > 10485760 ? 0 : 1)} MB`;
  const fmtClock = (d) => d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function fmtDuration(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  /**
   * Başlangıç / "dakikaya git" metnini saniyeye çevirir.
   *   "45" veya "45 dk" → 45. dakika · "1:20" → 1 saat 20 dakika · "1:20:30" → saat:dakika:saniye
   * @returns {number|null} saniye; boşsa 0, anlaşılamazsa null
   */
  function parseStart(text) {
    const s = String(text ?? '').trim().toLowerCase().replace(/\s*(dk|dak|dakika|min)\.?$/, '').replace(',', '.').trim();
    if (!s) return 0;
    if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s) * 60);
    const m = /^(\d{1,2}):([0-5]?\d)(?::([0-5]?\d))?$/.exec(s);
    if (!m) return null;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
  }
  /** Saniye → başlangıç kutusunun anladığı "s:dd:ss" (ör. 1:05:30; "1:05" 1 saat 5 dk demek olurdu) */
  function clockOf(sec) {
    sec = Math.max(0, Math.floor(sec));
    return `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }
  function fmtAgo(iso) {
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (diff < 60) return 'az önce';
    if (diff < 3600) return `${Math.floor(diff / 60)} dk önce`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} sa önce`;
    return new Date(iso).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' });
  }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const baseName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || p;
  const isHttpUrl = (s) => /^https?:\/\/\S+$/i.test(String(s).trim());
  const isLocalPath = (s) => /^[a-z]:[\\/]/i.test(String(s).trim()) || String(s).startsWith('\\\\');

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch {
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch { }
      ta.remove(); return ok;
    }
  }

  // ════════════════════════════════════════════════════════════
  // 2. Günlük — arayüz olayları + sunucu kayıtları tek listede
  // ════════════════════════════════════════════════════════════
  const LogStore = {
    client: [],          // { id, time, level, source:'client', message, hint, detail }
    server: [],          // /api/logs'tan gelenler
    lastServerId: 0,
    unseenProblems: 0,
    _clientId: 0,

    add(level, message, extra = {}) {
      const entry = { id: `c${++this._clientId}`, time: new Date().toISOString(), level, source: 'client', message, hint: extra.hint || '', detail: extra.detail || '' };
      this.client.push(entry);
      if (this.client.length > 300) this.client.shift();
      // Sunucunun kendi cevabı istek kaydında zaten var; gerisi (ulaşılamadı, zaman aşımı…) dosyaya da yazılsın
      if (level === 'error' && !extra.status) ClientReport.add(message, entry.detail, entry.time);
      // Sunucunun cevap verdiği hatalar sunucu günlüğünde de var; rozeti iki kez sayma
      if (level === 'error' && !extra.serverLogged && !LogDrawer.isOpen()) this.bump();
      LogDrawer.refresh();
      return entry;
    },
    addServer(entries) {
      if (!entries.length) return;
      const fresh = entries.filter(e => e.id > this.lastServerId);
      for (const e of fresh) this.server.push({ ...e, id: `s${e.id}`, source: 'server' });
      this.lastServerId = Math.max(this.lastServerId, ...entries.map(e => e.id));
      if (this.server.length > 500) this.server.splice(0, this.server.length - 500);
      if (!LogDrawer.isOpen() && LogStore._initialLoaded) {
        const problems = fresh.filter(e => e.level === 'error').length;
        if (problems) this.bump(problems);
      }
      LogDrawer.refresh();
    },
    bump(n = 1) {
      this.unseenProblems += n;
      const badge = $('#log-badge');
      badge.textContent = this.unseenProblems > 99 ? '99+' : String(this.unseenProblems);
      badge.hidden = false;
    },
    clearBadge() { this.unseenProblems = 0; $('#log-badge').hidden = true; },
    all() { return [...this.client, ...this.server].sort((a, b) => a.time.localeCompare(b.time)); },
    _initialLoaded: false
  };

  // Panelin (telefonun) kendi hataları sunucudaki kalıcı günlüğe yollanır; sunucu kapalıysa açılınca gider
  const ClientReport = {
    queue: [], sending: false, seen: new Map(),
    init() {
      window.addEventListener('error', (e) => { if (e.message) this.add(`Panel hatası: ${e.message}`, (e.error && e.error.stack) || `${e.filename}:${e.lineno}`); });
      window.addEventListener('unhandledrejection', (e) => {
        const r = e.reason;
        if (r instanceof ApiError || (r && r.name === 'AbortError')) return; // zaten günlükte
        this.add(`Panel hatası: ${(r && r.message) || r}`, (r && r.stack) || '');
      });
      setInterval(() => this.send(), 10000);
    },
    add(message, detail = '', time = new Date().toISOString()) {
      const now = Date.now();
      if (now - (this.seen.get(message) || 0) < 60000) return; // aynı hata dakikada bir
      if (this.seen.size > 100) this.seen.clear();
      this.seen.set(message, now);
      this.queue.push({ level: 'error', message: String(message).slice(0, 500), detail: String(detail).slice(0, 1500), time });
      if (this.queue.length > 50) this.queue.shift();
    },
    async send() {
      if (!this.queue.length || this.sending || Health.down) return;
      const batch = this.queue.slice(0, 20);
      this.sending = true;
      try {
        const r = await fetch('/api/logs/client', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: batch }) });
        if (r.ok) this.queue = this.queue.filter(e => !batch.includes(e));
      } catch { /* sunucu kapalı: sonra yeniden denenir */ } finally { this.sending = false; }
    }
  };

  const LogDrawer = {
    el: null, list: null, source: 'all', problemsOnly: false, pollTimer: null, archive: [], archiveNo: 0,
    init() {
      this.el = $('#log-drawer'); this.list = $('#log-list');
      $('#btn-log').addEventListener('click', () => this.isOpen() ? this.close() : this.open());
      $('#btn-close-log').addEventListener('click', () => this.close());
      segmented($('#log-source'), (btn) => {
        this.source = btn.dataset.src;
        $('#log-archive').hidden = this.source !== 'archive';
        if (this.source === 'archive') this.loadDays(); else this.render();
      });
      $('#log-errors-only').addEventListener('change', (e) => { this.problemsOnly = e.target.checked; if (this.source === 'archive') this.loadArchive(); else this.render(); });
      $('#log-day').addEventListener('change', () => this.loadArchive());
      let typing;
      $('#log-search').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => this.loadArchive(), 350); });
      $('#btn-log-mark').addEventListener('click', () => this.mark());
      $('#btn-log-report').addEventListener('click', () => this.report());
      $('#btn-copy-log').addEventListener('click', async () => {
        const text = this.visibleEntries().map(e =>
          `[${fmtClock(new Date(e.time))}] ${e.source === 'server' ? 'SUNUCU' : 'ARAYÜZ'} ${e.level.toUpperCase()} ${e.module ? `[${e.module}] ` : ''}${e.message}` +
          (e.hint ? `\n    → ${e.hint}` : '') + (e.detail ? `\n    ${e.detail.replace(/\n/g, '\n    ')}` : '')
        ).join('\n');
        const ok = await copyText(text || '(boş)');
        toast(ok ? 'success' : 'error', ok ? 'Günlük panoya kopyalandı' : 'Panoya kopyalanamadı');
      });
    },
    async loadDays() {
      const sel = $('#log-day'), old = sel.value;
      try {
        const { days } = await api('/api/logs/days', { label: 'Geçmiş kayıtlar' });
        sel.innerHTML = days.map(d => `<option value="${escapeHtml(d.day)}">${escapeHtml(new Date(d.day + 'T12:00').toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', weekday: 'short' }))}</option>`).join('');
        if (days.some(d => d.day === old)) sel.value = old;
      } catch { /* hata günlükte */ }
      this.loadArchive();
    },
    async loadArchive() {
      const no = ++this.archiveNo, day = $('#log-day').value;
      let entries = [];
      if (day) {
        try { entries = (await api(`/api/logs/archive?day=${day}&problems=${this.problemsOnly ? 1 : 0}&q=${encodeURIComponent($('#log-search').value.trim())}`, { label: 'Geçmiş kayıtlar', timeout: 30000 })).entries; } catch { /* hata günlükte */ }
      }
      if (no !== this.archiveNo) return; // bu arada başka gün / arama istendi
      this.archive = entries.map((e, i) => ({ ...e, id: `a${i}`, source: 'server' }));
      if (this.source === 'archive') this.render();
    },
    async mark() {
      try {
        await api('/api/logs/mark', { method: 'POST', body: {}, label: 'Sorun işareti' });
        toast('success', 'Sorun kayda işaretlendi', { text: 'O anki durum da yazıldı.' });
        pollServerLogs();
      } catch (e) { toast('error', e.message, { hint: e.hint }); }
    },
    async report() {
      const btn = $('#btn-log-report');
      btn.disabled = true;
      try {
        const res = await fetch('/api/logs/report', { cache: 'no-store' });
        if (!res.ok) throw new Error(HTTP_TEXT[res.status] || `HTTP ${res.status}`);
        const text = await res.text();
        // Telefon uygulaması dosya indiremez: rapor panoya kopyalanır
        if (/; wv\)/.test(navigator.userAgent)) {
          const ok = await copyText(text);
          toast(ok ? 'success' : 'error', ok ? 'Sorun raporu panoya kopyalandı' : 'Panoya kopyalanamadı');
        } else {
          const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
          const d = new Date(), p = (n) => String(n).padStart(2, '0');
          Object.assign(document.createElement('a'), { href: url, download: `sungate-rapor-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.txt` }).click();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
          toast('success', 'Sorun raporu indirildi', { text: 'Tam adresler ve hesaplar gizlendi; video adları görünebilir.' });
        }
      } catch (e) { toast('error', 'Sorun raporu alınamadı', { text: e.message }); }
      btn.disabled = false;
    },
    isOpen() { return this.el && !this.el.hidden; },
    open(flashId) {
      this.el.hidden = false; LogStore.clearBadge(); this.render();
      pollServerLogs();
      clearInterval(this.pollTimer);
      this.pollTimer = setInterval(() => { if (!document.hidden) pollServerLogs(); }, 2000); // telefon kilitliyken yoklama yok
      if (flashId) {
        const item = this.list.querySelector(`[data-id="${flashId}"]`);
        if (item) { item.scrollIntoView({ block: 'center' }); item.classList.add('is-flash'); }
      } else {
        this.list.scrollTop = this.list.scrollHeight;
      }
    },
    close() { this.el.hidden = true; clearInterval(this.pollTimer); },
    refresh() { if (this.isOpen() && this.source !== 'archive') this.render(true); },
    visibleEntries() {
      if (this.source === 'archive') return this.archive;
      return LogStore.all().filter(e =>
        (this.source === 'all' || e.source === this.source) &&
        (!this.problemsOnly || e.level === 'error' || e.level === 'warn'));
    },
    render(keepScroll = false) {
      const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
      const entries = this.visibleEntries().slice(this.source === 'archive' ? -500 : -400);
      if (!entries.length) {
        this.list.innerHTML = `<li class="log__empty">${this.source === 'archive' && $('#log-search').value.trim() ? 'Aramayla eşleşen kayıt yok.' : this.problemsOnly ? 'Kayıtlı sorun yok. 👍' : 'Henüz kayıt yok.'}</li>`;
        return;
      }
      this.list.innerHTML = entries.map(e => `
        <li class="log__item" data-level="${escapeHtml(e.level)}" data-id="${escapeHtml(e.id)}">
          <span class="log__time">${escapeHtml(fmtClock(new Date(e.time)))}</span>
          <span class="log__msg"><span class="log__src">${e.source === 'server' ? escapeHtml(e.module || 'SUNUCU') : 'ARAYÜZ'}</span>${escapeHtml(e.message)}</span>
          ${e.hint ? `<span class="log__hint">→ ${escapeHtml(e.hint)}</span>` : ''}
          ${e.detail && e.detail !== e.message ? `<pre class="log__detail">${escapeHtml(e.detail)}</pre>` : ''}
        </li>`).join('');
      if (!keepScroll || atBottom) this.list.scrollTop = this.list.scrollHeight;
    }
  };

  async function pollServerLogs() {
    try {
      const res = await fetch(`/api/logs?since=${LogStore.lastServerId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      LogStore.addServer(data.entries || []);
      LogStore._initialLoaded = true;
    } catch { /* sağlık kontrolü sunucu kapalı uyarısını zaten gösterir */ }
  }

  // ════════════════════════════════════════════════════════════
  // 3. API istemcisi — her hatayı { message, hint, detail, code } biçimine getirir
  // ════════════════════════════════════════════════════════════
  class ApiError extends Error {
    constructor({ message, hint = '', detail = '', code = 'ERROR', status = 0, endpoint = '' }) {
      super(message);
      Object.assign(this, { hint, detail, code, status, endpoint });
    }
  }

  const HTTP_TEXT = {
    400: 'İstek eksik veya hatalı.',
    403: 'Erişim engellendi.',
    404: 'Aranan şey bulunamadı.',
    413: 'Gönderilen veri çok büyük.',
    500: 'Sunucuda bir hata oluştu.',
    502: 'Sunucu kaynağa ulaşamadı.',
    503: 'Sunucu şu an meşgul.'
  };

  /**
   * @param {string} endpoint
   * @param {{ method?: string, body?: any, timeout?: number, quiet?: boolean, label?: string }} [opts]
   */
  async function api(endpoint, { method = 'GET', body, timeout = 20000, quiet = false, label = '' } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await fetch(endpoint, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        cache: 'no-store'
      });
    } catch (e) {
      clearTimeout(timer);
      const err = e.name === 'AbortError'
        ? new ApiError({ message: `${label || 'İşlem'} ${Math.round(timeout / 1000)} saniyede tamamlanmadı.`, hint: 'Sunucu hâlâ çalışıyor olabilir; birkaç saniye sonra Günlük\'e bakın.', code: 'CLIENT_TIMEOUT', endpoint })
        : new ApiError({ message: 'Sunucuya ulaşılamadı.', hint: 'SunGate sunucusu kapalı olabilir: bilgisayarda Baslat.bat penceresinin açık olduğundan emin olun.', detail: e.message, code: 'SERVER_DOWN', endpoint });
      if (err.code === 'SERVER_DOWN') Health.markDown();
      if (!quiet) LogStore.add('error', `${label ? label + ': ' : ''}${err.message}`, err);
      throw err;
    }
    clearTimeout(timer);

    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* JSON değil */ }

    // Panel şifresi açıldı / oturum düştü: giriş sayfasına
    if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') { location.href = '/giris'; return new Promise(() => {}); }
    if (!res.ok || (data && data.success === false && data.error)) {
      const err = new ApiError({
        message: (data && data.error) || HTTP_TEXT[res.status] || `Beklenmeyen cevap (HTTP ${res.status}).`,
        hint: (data && data.hint) || '',
        detail: (data && data.detail) || (data ? '' : raw.slice(0, 500)),
        code: (data && data.code) || `HTTP_${res.status}`,
        status: res.status,
        endpoint
      });
      if (!quiet) LogStore.add('error', `${label ? label + ': ' : ''}${err.message}`, { hint: err.hint, detail: err.detail, serverLogged: res.status >= 500 });
      throw err;
    }
    if (data === null) {
      const err = new ApiError({ message: 'Sunucudan anlaşılamayan bir cevap geldi.', detail: raw.slice(0, 500), code: 'BAD_RESPONSE', endpoint });
      if (!quiet) LogStore.add('error', err.message, err);
      throw err;
    }
    return data;
  }

  // ════════════════════════════════════════════════════════════
  // 4. Bildirimler ve panel içi durum kutuları
  // ════════════════════════════════════════════════════════════
  const KIND_ICON = { success: 'check', error: 'alert', warn: 'alert', info: 'info' };

  /** Sağ üstte geçici bildirim. Hatalar daha uzun kalır ve fareyle durdurulabilir. */
  function toast(kind, title, { text = '', hint = '', logId = null, duration } = {}) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.kind = kind;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.innerHTML = `
      ${icon(KIND_ICON[kind] || 'info')}
      <div class="toast__body">
        <span class="toast__title"></span>
        ${text ? '<p class="toast__text"></p>' : ''}
        ${hint ? '<p class="toast__hint"></p>' : ''}
        ${logId ? '<button class="toast__link" type="button">Günlükte göster</button>' : ''}
      </div>
      <button class="icon-btn icon-btn--sm toast__close" type="button" aria-label="Kapat">${icon('x')}</button>`;
    $('.toast__title', el).textContent = title;
    if (text) $('.toast__text', el).textContent = text;
    if (hint) $('.toast__hint', el).textContent = '→ ' + hint;
    if (logId) $('.toast__link', el).addEventListener('click', () => { LogDrawer.open(logId); dismiss(); });

    const box = $('#toasts');
    box.appendChild(el);
    while (box.children.length > 4) box.firstElementChild.remove();

    let timer;
    const ms = duration ?? (kind === 'error' ? 9000 : kind === 'warn' ? 7000 : 3500);
    const dismiss = () => { clearTimeout(timer); el.classList.add('is-leaving'); setTimeout(() => el.remove(), 180); };
    const arm = () => { timer = setTimeout(dismiss, ms); };
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    el.addEventListener('mouseleave', arm);
    $('.toast__close', el).addEventListener('click', dismiss);
    arm();
  }

  /** Hata koduna göre durum kutusuna eklenecek hızlı eylemler */
  function actionsForError(err) {
    const acts = [];
    if (['TV_IP_MISSING', 'HOST_UNREACHABLE', 'CONN_REFUSED', 'UDP_FAILED'].includes(err.code)) acts.push({ label: 'TV ayarlarını aç', run: () => Settings.open() });
    if (['FFMPEG_MISSING', 'YTDLP_MISSING', 'HLS_TIMEOUT'].includes(err.code)) acts.push({ label: 'Sistem durumunu aç', run: () => Settings.open(true) });
    if (err.code !== 'SERVER_DOWN') acts.push({ label: 'Günlüğü aç', run: () => LogDrawer.open() });
    return acts;
  }

  /**
   * Panel içi kalıcı durum kutusu.
   * @param {HTMLElement} el
   * @param {'loading'|'success'|'error'|'warn'|'info'|null} kind - null gizler
   */
  function setStatus(el, kind, { title = '', text = '', hint = '', list = null, detail = '', actions = [], closable = kind !== 'loading', startedAt = null } = {}) {
    if (!el) return;
    clearInterval(el._timer);
    if (!kind) { el.hidden = true; el.innerHTML = ''; return; }
    el.dataset.kind = kind;
    el.hidden = false;
    el.innerHTML = `
      ${kind === 'loading' ? '<span class="status__spinner"></span>' : icon(KIND_ICON[kind] || 'info')}
      <div class="status__body">
        <span class="status__title"></span>
        ${text ? '<p class="status__text"></p>' : ''}
        ${hint ? '<p class="status__hint"></p>' : ''}
        ${list && list.length ? '<ul class="status__list"></ul>' : ''}
        ${detail ? '<details><summary>Teknik detay</summary><pre></pre></details>' : ''}
        ${actions.length ? '<div class="status__actions"></div>' : ''}
      </div>
      ${closable ? `<button class="icon-btn icon-btn--sm status__close" type="button" aria-label="Kapat">${icon('x')}</button>` : ''}`;
    const titleEl = $('.status__title', el);
    titleEl.textContent = title;
    if (text) $('.status__text', el).textContent = text;
    if (hint) $('.status__hint', el).textContent = hint;
    if (list && list.length) $('.status__list', el).innerHTML = list.map(i => `<li>${escapeHtml(i)}</li>`).join('');
    if (detail) $('pre', el).textContent = detail;
    if (actions.length) {
      const box = $('.status__actions', el);
      for (const a of actions) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn--ghost btn--sm'; b.textContent = a.label;
        b.addEventListener('click', a.run);
        box.appendChild(b);
      }
    }
    if (closable) $('.status__close', el).addEventListener('click', () => setStatus(el, null));
    if (kind === 'loading' && startedAt) {
      const timerEl = document.createElement('span');
      timerEl.className = 'status__timer';
      titleEl.append(' ', timerEl);
      const tick = () => { timerEl.textContent = `· ${Math.floor((Date.now() - startedAt) / 1000)} sn`; };
      tick(); el._timer = setInterval(tick, 1000);
    }
  }

  /** Bir ApiError'ı durum kutusunda gösterir */
  function showError(el, err, title) {
    setStatus(el, 'error', {
      title: title ? `${title}: ${err.message}` : err.message,
      hint: err.hint || '',
      detail: err.detail && err.detail !== err.message ? err.detail : '',
      actions: actionsForError(err)
    });
  }

  /** Düğmeyi meşgul gösterir; dönen fonksiyon eski hâline getirir */
  function busy(btn, label) {
    if (!btn) return () => { };
    const labelEl = $('.btn__label', btn);
    const old = labelEl ? labelEl.textContent : btn.textContent;
    btn.classList.add('is-busy');
    btn.disabled = true;
    if (label) { if (labelEl) labelEl.textContent = label; else btn.textContent = label; }
    return () => {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      if (labelEl) labelEl.textContent = old; else btn.textContent = old;
    };
  }

  function segmented(group, onChange) {
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('[role="radio"]');
      if (!btn) return;
      $$('[role="radio"]', group).forEach(b => b.setAttribute('aria-checked', String(b === btn)));
      onChange(btn);
    });
  }

  // ════════════════════════════════════════════════════════════
  // 5. Gezinme, pencereler, kumanda çekmecesi
  // ════════════════════════════════════════════════════════════
  // Menü 4 bölüm; her bölümün altında eski sekmeler küçük alt sekme olarak durur
  const GROUPS = {
    home: { label: 'Ana sayfa', views: [['home', 'Ana sayfa']] },
    watch: { label: 'Film & Dizi', views: [['local', 'Dosyalar'], ['recs', 'Ne izlesem?'], ['torrent', 'Torrent']] },
    live: { label: 'Canlı TV', views: [['satellite', 'Uydu & ulusal'], ['iptv', 'IPTV']] },
    more: { label: 'Daha fazla', views: [['send', 'Link aç'], ['history', 'Geçmiş'], ['stats', 'İstatistik'], ['extension', 'Eklenti']] }
  };
  const VIEWS = Object.values(GROUPS).flatMap(g => g.views.map(v => v[0]));
  const groupOf = (view) => Object.keys(GROUPS).find(k => GROUPS[k].views.some(v => v[0] === view)) || 'home';
  function renderSubnav(group, view) {
    const sub = $('#subnav');
    const views = GROUPS[group].views;
    sub.hidden = views.length < 2;
    sub.innerHTML = views.map(([v, label]) => `<button class="subnav__item" role="tab" type="button" data-view="${v}" aria-selected="${v === view}">${escapeHtml(label)}</button>`).join('');
  }
  function showView(name, { push = true } = {}) {
    // Telefonda ana ekran kısayolu: /#kumanda → son bölümü göster ve kumandayı aç
    if (name === 'kumanda') {
      setTimeout(() => RemoteSheet.open(), 0);
      name = store.get('sungate_view', 'home');
    }
    // Bölüm adıyla gelindiyse (menü): o bölümde en son açık olan alt sekme
    if (GROUPS[name]) name = store.get('sungate_group_' + name, GROUPS[name].views[0][0]);
    if (!VIEWS.includes(name)) name = 'home';
    const group = groupOf(name);
    $$('.view').forEach(v => { v.hidden = v.dataset.view !== name; });
    $$('.nav__item').forEach(b => b.setAttribute('aria-selected', String(b.dataset.group === group)));
    renderSubnav(group, name);
    store.set('sungate_view', name);
    store.set('sungate_group_' + group, name);
    if (push && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
    if (name === 'home' && typeof Home !== 'undefined') Home.show();
    if (name === 'stats' && typeof Stats !== 'undefined') Stats.load();
    if (name === 'history') History.render();
    if (name === 'recs' && typeof Recs !== 'undefined') Recs.show();
    if (name === 'iptv') showIptvPane(store.get('sungate_iptv_pane', 'lists'));
    if (name === 'satellite' && typeof Schedules !== 'undefined') Schedules.load();
    if (name === 'local' && typeof Record !== 'undefined') Record.loadList();
    if (name === 'local' && typeof Continue !== 'undefined') Continue.load();
    $('#main').scrollTop = 0;
    window.scrollTo({ top: 0 });
  }
  $('#nav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav__item'); if (!b) return;
    // Açık bölümün düğmesine tekrar basınca bölümün ilk sekmesine dön (Ana sayfa'da yukarı kaydır)
    const g = b.dataset.group;
    if (b.getAttribute('aria-selected') === 'true') showView(GROUPS[g].views[0][0]);
    else showView(g);
  });
  $('#subnav').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) showView(b.dataset.view); });
  // Sayfa içindeki "Tüm kanallar ›" gibi bağlantılar
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) showView(g.dataset.goto); });
  window.addEventListener('hashchange', () => showView(location.hash.slice(1), { push: false }));

  const Modal = {
    open(id) { const m = $(id); m.hidden = false; const f = $('input, select, button:not([data-close])', m); if (f && !matchMedia('(max-width: 860px)').matches) f.focus(); },
    close(id) { $(id).hidden = true; },
    topOpen() { return $$('.modal').filter(m => !m.hidden).pop(); }
  };
  $$('.modal').forEach(m => {
    m.addEventListener('click', (e) => { if (e.target === m || e.target.closest('[data-close]')) m.hidden = true; });
  });

  const RemoteSheet = {
    open() {
      // Geniş ekranda kumanda zaten sağda sabit; perde açma
      if (matchMedia('(min-width: 1181px)').matches) return;
      $('#remote').classList.add('is-open'); $('#scrim').hidden = false;
    },
    close() { $('#remote').classList.remove('is-open'); $('#scrim').hidden = true; }
  };
  $('#remote-fab').addEventListener('click', () => RemoteSheet.open());
  $('#btn-remote-close').addEventListener('click', () => RemoteSheet.close());
  $('#scrim').addEventListener('click', () => RemoteSheet.close());
  // Ekran genişleyip kumanda yan panele geçince açık kalan perdeyi kapat
  matchMedia('(min-width: 1181px)').addEventListener('change', (e) => { if (e.matches) RemoteSheet.close(); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = Modal.topOpen();
    if (m) { m.hidden = true; return; }
    if (LogDrawer.isOpen()) { LogDrawer.close(); return; }
    if ($('#remote').classList.contains('is-open')) RemoteSheet.close();
  });

  // ════════════════════════════════════════════════════════════
  // Ortak: TV'ye video gönderme
  // ════════════════════════════════════════════════════════════
  const MEDIA_SITES = ['youtube.com', 'youtu.be', 'twitch.tv', 'vimeo.com', 'dailymotion.com', 'twitter.com', 'x.com'];
  const DIRECT_EXTS = ['.mp4', '.m4v', '.m3u8', '.mkv', '.ts', '.avi', '.mov', '.flv', '.wmv', '.webm', '.mpg', '.mpeg', '.mp3', '.aac', '.m4a'];

  /** Linkin ne olduğunu tahmin eder (sunucudaki mantığın aynısı) */
  function classifyUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^magnet:\?/i.test(s)) return { kind: 'magnet', tone: 'warn', text: 'Bu bir magnet linki. Torrent sekmesinde açılmalı.' };
    if (isLocalPath(s)) return { kind: 'local', tone: 'info', text: 'Bilgisayardaki bir dosya yolu.' };
    let u; try { u = new URL(s); } catch { return { kind: 'invalid', tone: 'warn', text: 'Geçerli bir link değil. http:// veya https:// ile başlamalı.' }; }
    if (!/^https?:$/.test(u.protocol)) return { kind: 'other', tone: 'info', text: `${u.protocol.replace(':', '').toUpperCase()} akışı, olduğu gibi gönderilecek.` };
    const host = u.hostname.toLowerCase();
    const site = MEDIA_SITES.find(d => host === d || host.endsWith('.' + d));
    if (site) return { kind: 'media-site', tone: 'info', text: `${site.split('.')[0].replace(/^./, c => c.toUpperCase())} linki: yt-dlp ile çözülüp TV için dönüştürülecek (5–15 sn).` };
    const path = u.pathname.toLowerCase();
    if (/\.m3u$/.test(path)) return { kind: 'playlist', tone: 'warn', text: 'Bu bir kanal listesi (M3U) gibi görünüyor. IPTV sekmesinde açmak daha doğru olur.' };
    if (DIRECT_EXTS.some(x => path.endsWith(x))) return { kind: 'direct', tone: 'info', text: 'Doğrudan video akışı.' };
    if (/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|localhost$/.test(host)) return { kind: 'lan', tone: 'info', text: 'Ev ağındaki bir yayın (ör. uydu kanalı).' };
    return { kind: 'page', tone: 'info', text: 'Web sayfası olabilir: gerekirse görünmez tarayıcı sayfada videoyu arar (~20 sn).' };
  }

  /**
   * Bir videoyu TV'ye gönderir; durumu `statusEl` içinde gösterir.
   * @returns {Promise<object|null>} başarılıysa sunucu cevabı
   */
  async function castVideo({ videoUrl, title, subtitleUrl, useFfmpeg, quality, preset, startAt = 0, duration = 0, streamType, extra = null, statusEl, button, busyLabel = 'Gönderiliyor…', history = null, keepZap = false }) {
    // Listeden bağımsız bir şey oynatılıyorsa kanal gezme modundan çık
    if (!keepZap && typeof Zapper !== 'undefined') Zapper.clear();
    const kind = classifyUrl(videoUrl)?.kind;
    const startedAt = Date.now();
    const stage = kind === 'media-site' ? 'Video linki çözülüyor ve TV\'ye hazırlanıyor'
      : kind === 'page' ? 'Sayfa açılıyor, video aranıyor'
      : useFfmpeg ? 'Video TV için hazırlanıyor'
      : 'TV\'ye gönderiliyor';
    setStatus(statusEl, 'loading', { title: stage, startedAt, text: kind === 'page' ? 'Bu 20–30 saniye sürebilir.' : '' });
    const restore = busy(button, busyLabel);

    try {
      const body = { videoUrl, title, tvIp: Settings.tvIp() || undefined, useFfmpeg };
      if (subtitleUrl) body.subtitleUrl = subtitleUrl;
      if (quality) body.quality = quality;
      if (preset) body.preset = preset;
      if (startAt > 0) body.startTime = startAt; // saniye; sunucu gerekirse FFmpeg'e geçer
      if (duration > 0) body.duration = duration; // biliniyorsa toplam süre (kumandada gösterilir)
      if (streamType) body.streamType = streamType; // 'file': canlı değil, sarılabilir video
      if (extra) Object.assign(body, extra); // ses dili, gömülü altyazı, altyazı boyutu/kayması
      const data = await api('/api/cast', { method: 'POST', body, timeout: 150000, label: 'Gönderme' });

      const warnings = data.warnings || [];
      setStatus(statusEl, warnings.length ? 'warn' : 'success', {
        title: `"${title}" TV'ye gönderildi`,
        text: [data.playback && data.playback.delivery ? `${data.playback.delivery.reason.charAt(0).toUpperCase()}${data.playback.delivery.reason.slice(1)}.` : '',
          data.playback && data.playback.startOffset > 0 ? `${data.playback.resumedFrom ? 'Kaldığın yerden: ' : ''}${fmtDuration(data.playback.startOffset)} konumundan başlatıldı.` : '',
          startAt > 0 && data.playback && !data.playback.startOffset ? 'Canlı yayın olduğu için başlangıç dakikası uygulanmadı.' : '',
          data.note || ''].filter(Boolean).join(' '),
        list: warnings,
        actions: [{ label: 'Kumandayı aç', run: () => RemoteSheet.open() }]
      });
      LogStore.add('success', `Gönderildi: ${title}`);
      NowPlaying.set(data.playback);
      if (history) History.add(history);
      return data;
    } catch (err) {
      showError(statusEl, err, 'Gönderilemedi');
      return null;
    } finally {
      restore();
    }
  }

  // ════════════════════════════════════════════════════════════
  // 6. Gönder sekmesi
  // ════════════════════════════════════════════════════════════
  const Send = {
    input: $('#video-url'),
    btn: $('#btn-cast'),
    init() {
      const update = () => this.update();
      this.input.addEventListener('input', update);
      this.input.addEventListener('paste', () => setTimeout(update, 0));
      this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !this.btn.disabled) this.cast(); });
      $('#btn-clear-url').addEventListener('click', () => { this.input.value = ''; $('#video-start').value = ''; this.update(); this.input.focus(); setStatus($('#send-status'), null); });
      $('#video-start').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !this.btn.disabled) this.cast(); });
      this.btn.addEventListener('click', () => this.cast());
      this.update();
    },
    update() {
      const v = this.input.value.trim();
      $('#btn-clear-url').hidden = !v;
      const info = classifyUrl(v);
      const detect = $('#url-detect');
      if (!info) { detect.hidden = true; this.btn.disabled = true; return; }
      detect.hidden = false;
      detect.dataset.kind = info.tone;
      detect.innerHTML = `${icon(info.tone === 'warn' ? 'alert' : 'info')}<span></span>`;
      $('span', detect).textContent = info.text;
      if (info.kind === 'magnet' || info.kind === 'playlist') {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn--ghost btn--sm';
        b.textContent = info.kind === 'magnet' ? 'Torrent\'e taşı' : 'IPTV\'de aç';
        b.addEventListener('click', () => {
          if (info.kind === 'magnet') { Torrent.input.value = v; Torrent.update(); showView('torrent'); }
          else { Iptv.input.value = v; Iptv.update(); showView('iptv'); Iptv.load(); }
          this.input.value = ''; this.update();
        });
        detect.appendChild(b);
      }
      this.btn.disabled = !['media-site', 'direct', 'page', 'lan', 'local', 'other'].includes(info.kind);
    },
    async cast({ resume = false } = {}) {
      const videoUrl = this.input.value.trim();
      if (!videoUrl) return;
      const title = this.titleFor(videoUrl);
      const startAt = parseStart($('#video-start').value);
      if (startAt === null) {
        $('#video-start').focus();
        return setStatus($('#send-status'), 'error', { title: 'Başlangıç dakikası anlaşılamadı.', hint: 'Dakika olarak (45) veya saat:dakika (1:20) biçiminde yazın; baştan başlatmak için boş bırakın.' });
      }
      await castVideo({
        videoUrl, title, startAt,
        extra: resume && !startAt ? { resume: true } : null, // geçmişten açılınca kaldığı yerden
        useFfmpeg: $('#cast-ffmpeg').checked,
        quality: $('#video-quality').value,
        preset: $('#video-preset').value,
        statusEl: $('#send-status'),
        button: this.btn,
        history: { kind: 'url', title, url: videoUrl }
      });
    },
    titleFor(url) {
      try {
        const u = new URL(url);
        const file = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
        if (file && /\.[a-z0-9]{2,4}$/i.test(file) && !/^(index|master|playlist|chunklist)/i.test(file)) return file;
        return u.hostname.replace(/^www\./, '');
      } catch { return baseName(url); }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 7. Ek medya (müzik, resim, M3U)
  // ════════════════════════════════════════════════════════════
  const Extra = {
    type: 'music',
    PLACEHOLDERS: { music: 'https://example.com/sarki.mp3', image: 'https://example.com/resim.jpg', m3u: 'https://example.com/liste.m3u' },
    LABELS: { music: 'Müzik', image: 'Resim', m3u: 'M3U listesi' },
    init() {
      segmented($('#extra-type'), (b) => { this.type = b.dataset.type; $('#extra-media-url').placeholder = this.PLACEHOLDERS[this.type]; });
      $('#btn-cast-extra').addEventListener('click', () => this.send());
      $('#extra-media-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.send(); });
    },
    async send() {
      const statusEl = $('#extra-status');
      const url = $('#extra-media-url').value.trim();
      if (!isHttpUrl(url)) {
        setStatus(statusEl, 'warn', { title: 'Geçerli bir link girin.', hint: 'Link http:// veya https:// ile başlamalı.' });
        reveal($('#extra-media-url')).focus();
        return;
      }
      const title = $('#extra-media-title').value.trim() || baseName(url);
      const restore = busy($('#btn-cast-extra'), 'Gönderiliyor…');
      try {
        await api(`/api/cast/${this.type}`, { method: 'POST', body: { url, title, tvIp: Settings.tvIp() || undefined }, label: `${this.LABELS[this.type]} gönderme` });
        setStatus(statusEl, 'success', { title: `${this.LABELS[this.type]} TV'ye gönderildi`, text: title });
        History.add({ kind: this.type, title, url });
      } catch (err) {
        showError(statusEl, err, 'Gönderilemedi');
      } finally { restore(); }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 8. Uydu & TV
  // ════════════════════════════════════════════════════════════
  const NATIONAL_CHANNELS = [
    // Sadece herkese açık TRT yayınları (Kasım 2026'da kontrol edildi).
    // Özel kanalların (Star, NTV, Show, Habertürk, Bloomberg) eski adresleri artık erişim anahtarı
    // istiyor; bu kanallar için IPTV sekmesindeki güncel listeleri kullanın.
    { name: 'TRT 1', category: 'Genel', url: 'https://tv-trt1.medya.trt.com.tr/master.m3u8' },
    { name: 'TRT 2', category: 'Kültür & Sinema', url: 'https://tv-trt2.medya.trt.com.tr/master.m3u8' },
    { name: 'TRT Spor', category: 'Spor', url: 'https://tv-trtspor1.medya.trt.com.tr/master.m3u8' },
    { name: 'TRT Spor 2', category: 'Spor', url: 'https://tv-trtspor2.medya.trt.com.tr/master.m3u8' },
    { name: 'TRT Haber', category: 'Haber', url: 'https://tv-trthaber.medya.trt.com.tr/master.m3u8' },
    { name: 'TRT Belgesel', category: 'Belgesel', url: 'https://tv-trtbelgesel.medya.trt.com.tr/master.m3u8' }
  ];

  const Satellite = {
    channels: [],
    pollTimer: null,
    init() {
      $('#btn-fetch-dvb').addEventListener('click', () => this.fetch());
      $('#dvb-search').addEventListener('input', debounce(() => this.renderList(), 120));
      this.renderNational();
    },

    /** TV sinyaline göre bu özelliğin desteklenip desteklenmediğini gösterir */
    supported: null,
    applyCapability(device) {
      const supported = device ? !!device.dvb_s_port : null;
      if (supported === this.supported) return;
      this.supported = supported;
      const label = $('#btn-fetch-dvb .btn__label');
      if (supported === false) {
        label.textContent = 'Yine de dene';
        if (!this.channels.length) {
          setStatus($('#dvb-status'), 'info', {
            title: 'Bu cihaz uydu kanal listesini ağ üzerinden paylaşmıyor.',
            text: `TV'nin yayın sinyalinde uydu portu (dvb_s_port) yok. Orijinal UCast uygulaması da bu cihazda kanal listesini göstermez; uydu kanallarını TV'nin kendi kumandası veya buradaki kumanda ile değiştirebilirsiniz.`,
            hint: 'İnternetten izlenebilen ulusal kanallar aşağıda.',
            closable: false
          });
        }
      } else {
        label.textContent = 'Listeyi çek';
        if (supported && $('#dvb-status').dataset.kind === 'info') setStatus($('#dvb-status'), null);
      }
    },

    async fetch() {
      const statusEl = $('#dvb-status');
      const tvIp = Settings.tvIp();
      if (!tvIp) {
        setStatus(statusEl, 'warn', {
          title: 'Önce TV adresini ayarlayın.',
          hint: 'Kanal listesi doğrudan TV\'den istenir; bunun için TV\'nin IP adresi gerekli.',
          actions: [{ label: 'TV ayarlarını aç', run: () => Settings.open() }]
        });
        return;
      }
      clearInterval(this.pollTimer);
      const restore = busy($('#btn-fetch-dvb'), 'İsteniyor…');
      const startedAt = Date.now();
      setStatus(statusEl, 'loading', { title: `Kanal listesi TV'den isteniyor (${tvIp})`, text: 'TV listeyi birkaç saniye içinde göndermeli.', startedAt });

      try {
        await api(`/api/dvb/fetch_channels?tvIp=${encodeURIComponent(tvIp)}${this.supported === false ? '&force=1' : ''}`, { label: 'Kanal listesi isteği' });
      } catch (err) {
        restore();
        return showError(statusEl, err, 'İstek gönderilemedi');
      }

      this.pollTimer = setInterval(async () => {
        let res = null;
        try { res = await api('/api/dvb/get_channels', { quiet: true }); } catch { /* aşağıda zaman aşımı yakalar */ }
        const elapsed = Date.now() - startedAt;
        if (res && res.success && res.data) {
          clearInterval(this.pollTimer); restore();
          if (res.data.raw !== undefined) {
            LogStore.add('warn', 'TV yanıt verdi ama kanal listesi biçimi tanınmadı', { detail: String(res.data.raw).slice(0, 4000) });
            return setStatus(statusEl, 'warn', {
              title: 'TV yanıt verdi ama liste biçimi tanınmadı.',
              hint: 'Bu cihaz yazılımı farklı bir biçim kullanıyor olabilir. Ham cevap aşağıda; geliştirme için Günlük\'ten kopyalayabilirsiniz.',
              detail: String(res.data.raw).slice(0, 4000)
            });
          }
          this.channels = res.data.channels || [];
          setStatus(statusEl, this.channels.length ? 'success' : 'warn', {
            title: this.channels.length ? `${this.channels.length} kanal alındı` : 'TV boş bir kanal listesi gönderdi.',
            hint: this.channels.length ? '' : 'Cihazda kanal taraması yapılmış mı kontrol edin.'
          });
          LogStore.add('success', `${this.channels.length} uydu kanalı alındı`);
          this.renderList();
        } else if (elapsed > 30000) {
          clearInterval(this.pollTimer); restore();
          LogStore.add('error', 'TV 30 saniye içinde kanal listesini göndermedi', { hint: 'TV açık mı, IP doğru mu, güvenlik duvarı engelliyor mu?' });
          setStatus(statusEl, 'error', {
            title: 'TV 30 saniye içinde kanal listesini göndermedi.',
            text: 'Olası nedenler:',
            list: [
              `TV kapalı veya IP adresi yanlış (şu an: ${tvIp}).`,
              'Windows Güvenlik Duvarı, TV\'nin bu bilgisayara bağlanmasını engelliyor olabilir (Node.js için "Özel ağ" izni verin).',
              'Bilgisayar ve TV farklı ağlarda (ör. biri misafir Wi-Fi\'da).',
              'Cihaz yazılımı bu özelliği desteklemiyor olabilir; aşağıdaki internet kanallarını kullanabilirsiniz.'
            ],
            actions: [{ label: 'Tekrar dene', run: () => this.fetch() }, { label: 'TV ayarlarını aç', run: () => Settings.open() }, { label: 'Günlüğü aç', run: () => LogDrawer.open() }]
          });
        }
      }, 2000);
    },

    renderList() {
      const wrap = $('#dvb-result');
      wrap.hidden = !this.channels.length;
      if (!this.channels.length) return;
      const tvIp = Settings.tvIp();
      $('#dvb-m3u-link').href = `/api/dvb/playlist.m3u?tvIp=${encodeURIComponent(tvIp)}`;
      const q = $('#dvb-search').value.trim().toLocaleLowerCase('tr');
      const shown = q ? this.channels.filter(c => String(c.name).toLocaleLowerCase('tr').includes(q)) : this.channels;
      $('#dvb-count').textContent = q ? `${shown.length} / ${this.channels.length}` : `${this.channels.length} kanal`;
      const list = $('#dvb-channel-list');
      const pos = new Map(this.channels.map((c, i) => [c, i])); // indexOf her satırda tüm listeyi tarıyordu
      list.innerHTML = shown.slice(0, 1000).map((c) => `
        <li class="list__item" data-i="${pos.get(c)}">
          <span class="list__num">${escapeHtml(c.id)}</span>
          <span class="list__name">${escapeHtml(c.name)}${epgSlot(c.name)}</span>
          ${c.encrypt ? `<span title="Şifreli kanal">${icon('lock', 'list__lock')}</span>` : ''}
          <span class="list__actions">
            ${guideBtn(c.name)}
            <button class="btn btn--secondary btn--sm" data-act="tune" type="button">${icon('tv')}TV'de aç</button>
            <button class="icon-btn icon-btn--sm" data-act="copy" type="button" title="Yayın linkini kopyala (VLC için)">${icon('copy')}</button>
          </span>
        </li>`).join('') || '<li class="list__item muted">Eşleşen kanal yok.</li>';
      EpgUI.fill(list);
      list.onclick = async (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const ch = this.channels[Number(btn.closest('[data-i]').dataset.i)];
        if (btn.dataset.act === 'copy') {
          const url = ch.streamUrl || `http://${tvIp}:9891/live/${ch.id}`;
          toast((await copyText(url)) ? 'success' : 'error', 'Yayın linki kopyalandı', { text: 'VLC > Medya > Ağ Akışı Aç ile izleyebilirsiniz.' });
          return;
        }
        const restore = busy(btn, 'Açılıyor…');
        try {
          await api('/api/dvb/tune', { method: 'POST', body: { channelId: ch.id, handle: ch.handle, tp: ch.tp, name: ch.name, tvIp }, label: 'Kanal değiştirme' });
          toast('success', `TV kanala geçirildi: ${ch.name}`);
          NowPlaying.set({ title: ch.name, tvIp, startedAt: Date.now(), isPlaying: true });
        } catch (err) {
          toast('error', `Kanal açılamadı: ${err.message}`, { hint: err.hint, logId: LogStore.client.at(-1)?.id });
        } finally { restore(); }
      };
    },

    renderNational() {
      const grid = $('#national-tv-grid');
      grid.innerHTML = NATIONAL_CHANNELS.map((c, i) => `
        <div class="tile" data-i="${i}" data-url="${escapeHtml(c.url)}">
          <button class="tile__fav" data-act="fav" type="button" aria-pressed="${Favorites.has(c.url)}" title="Favorilere ekle">${icon('star')}</button>
          <div class="tile__top">
            <span class="tile__logo">${escapeHtml(c.name.replace(/[^A-ZÇĞİÖŞÜ0-9]/g, '').slice(0, 3) || c.name.slice(0, 2))}</span>
            <div><div class="tile__name">${escapeHtml(c.name)}</div><div class="tile__cat">${escapeHtml(c.category)}</div></div>
            ${guideBtn(c.name, null, 'icon-btn icon-btn--sm tile__guide')}
          </div>
          ${epgSlot(c.name)}
          <div class="tile__actions">
            <button class="btn btn--primary" data-act="tv" type="button"><span class="btn__label">TV'de aç</span></button>
            <button class="btn btn--ghost" data-act="pc" type="button" title="Bilgisayarda yeni sekmede açar">İzle</button>
          </div>
        </div>`).join('');
      EpgUI.fill(grid);
      grid.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const ch = NATIONAL_CHANNELS[Number(btn.closest('[data-i]').dataset.i)];
        if (btn.dataset.act === 'pc') { window.open(ch.url, '_blank', 'noopener'); return; }
        if (btn.dataset.act === 'fav') { Favorites.toggle({ name: ch.name, url: ch.url, group: ch.category }); return; }
        // Ulusal kanallar listesine bağlan: KNL +/− bu kanallar arasında gezer
        const list = NATIONAL_CHANNELS.map(n => ({ name: n.name, url: n.url, group: n.category }));
        Zapper.play(list, Number(btn.closest('[data-i]').dataset.i), 'Ulusal kanallar', $('#national-status'));
      });
    }
  };

  // ════════════════════════════════════════════════════════════
  // 9. IPTV
  // ════════════════════════════════════════════════════════════
  /** Kanal kartı (IPTV listesi ve favoriler ortak) */
  function channelCardHtml(c, i) {
    const letter = escapeHtml(String(c.name || '?').trim().charAt(0).toLocaleUpperCase('tr'));
    const logo = safeUrl(c.logo);
    const fav = Favorites.has(c.url);
    const health = Iptv.health.get(c.url);
    const cls = ['channel', health && !health.ok ? 'is-dead' : '', health && health.ok ? 'is-live-ok' : '', Zapper.isCurrent(c.url) ? 'is-current' : ''].filter(Boolean).join(' ');
    return `<div class="${cls}" data-i="${i}" data-url="${escapeHtml(c.url)}" title="${escapeHtml(c.name)}${health && !health.ok ? ` — çalışmıyor (${escapeHtml(health.reason || '')})` : ''}">
      <button class="channel__main" type="button" data-act="play">
        ${logo ? `<img class="channel__logo" src="${escapeHtml(logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="channel__fallback">${letter}</span>`}
        <span class="channel__name">${escapeHtml(c.name)}</span>
        <span class="channel__group">${escapeHtml(c.group || '')}</span>
        ${epgSlot(c.name, c.tvgId)}
      </button>
      ${c.catchupDays ? `<span class="channel__arch" title="Geriye dönük izleme: son ${Number(c.catchupDays)} gün (TV rehberinden)">⏪ ${Number(c.catchupDays)} g</span>` : ''}
      ${guideBtn(c.name, c.tvgId, 'icon-btn icon-btn--sm channel__guide')}
      <button class="channel__fav" type="button" data-act="fav" aria-pressed="${fav}" title="${fav ? 'Favorilerden çıkar' : 'Favorilere ekle'}">${icon('star')}</button>
    </div>`;
  }

  /** Kırık logoları baş harfe çevirir */
  function bindLogoFallbacks(root) {
    EpgUI.fill(root); // kartlardaki "şu an / sırada" satırları
    $$('img.channel__logo:not([data-bound])', root).forEach(img => {
      img.dataset.bound = '1';
      img.addEventListener('error', () => {
        const span = document.createElement('span');
        span.className = 'channel__fallback';
        span.textContent = (img.closest('.channel').title || '?').charAt(0).toLocaleUpperCase('tr');
        img.replaceWith(span);
      }, { once: true });
    });
  }

  // ════════════════════════════════════════════════════════════
  // Kanal gezme: KNL +/−, PgUp/PgDn ve rakam tuşlarıyla listedeki kanallar arasında geçiş
  // ════════════════════════════════════════════════════════════
  const Zapper = {
    list: null, index: -1, source: '', statusEl: null, castTimer: null, digits: '', digitTimer: null, osdTimer: null,
    lastPlayed: null, prev: null, // önceki kanala dönüş (TV kumandasındaki 'geri' gibi)
    active() { return !!(this.list && this.list.length); },
    isCurrent(url) { return this.active() && this.list[this.index] && this.list[this.index].url === url; },
    /** Listeden bir kanalı açar ve gezme modunu bu listeye bağlar */
    async play(list, index, source, statusEl) {
      this.list = list.slice(); this.index = index; this.source = source; this.statusEl = statusEl;
      await this.castCurrent();
    },
    async castCurrent() {
      const ch = this.list[this.index];
      if (!ch) return;
      // Gönderme sürerken (birkaç saniye) kullanıcı başka kanala geçebilir ya da gezme modundan
      // çıkabilir. O zaman bu çağrının sonucu artık eski kanala aittir: listeye/ekrana yazma.
      // (Eskiden yanlış kanalın adresi değiştiriliyor, mod kapanmışsa da hata fırlatılıyordu.)
      const list = this.list, index = this.index;
      const stale = () => this.list !== list || this.index !== index;
      this.markCurrent();
      this.renderInfo();
      const send = (c) => castVideo({
        videoUrl: c.url, title: ch.name, useFfmpeg: true, keepZap: true,
        statusEl: this.statusEl, button: null, busyLabel: 'Açılıyor…',
        history: { kind: 'live', title: ch.name, url: c.url }
      });
      let ok = await send(ch);
      if (stale()) return;
      // Kaynak çalışmıyorsa aynı kanalın listedeki diğer kaynaklarını dene (en fazla 3)
      if (!ok) {
        const alts = this.alternatives(ch).slice(0, 3);
        for (let k = 0; k < alts.length && !ok; k++) {
          Iptv.health.set(ch.url, { ok: false, reason: 'açılamadı' });
          LogStore.add('warn', `${ch.name}: kaynak çalışmadı, yedek kaynak deneniyor (${k + 1}/${alts.length})`);
          toast('info', `${ch.name}: yedek kaynak deneniyor (${k + 1}/${alts.length})`, { duration: 2500 });
          ok = await send(alts[k]);
          if (stale()) return;
          if (ok) {
            // Çalışan kaynağı listeye yaz ki bir dahaki sefere doğrudan o açılsın
            this.list[this.index] = { ...ch, url: alts[k].url };
            Iptv.health.set(alts[k].url, { ok: true });
            this.markCurrent();
          }
        }
      }
      if (ok) {
        toast('success', `${this.index + 1} · ${ch.name}`, { duration: 2500 });
        const cur = this.list[this.index];
        if (this.lastPlayed && this.lastPlayed.url !== cur.url) this.prev = this.lastPlayed;
        this.lastPlayed = { list: this.list, index: this.index, source: this.source, url: cur.url, name: cur.name };
        this.renderInfo();
      }
    },
    /** Bir önceki izlenen kanala dön (iki kanal arasında gidip gelmek için) */
    back() {
      const p = this.prev;
      if (!p) return false;
      const i = p.list.findIndex(c => c.url === p.url);
      this.osd('↩', p.name);
      clearTimeout(this.castTimer);
      this.play(p.list, i >= 0 ? i : p.index, p.source, this.statusEl);
      return true;
    },
    /** Aynı kanalın başka kaynakları: "Kanal D (720p) [Geo-blocked]" → "kanal d" */
    normalizeName(name) {
      return String(name || '').toLocaleLowerCase('tr')
        .replace(/\(.*?\)|\[.*?\]/g, ' ')
        // \b Türkçe harfleri (ü, ş...) tanımadığı için boşluklarla eşleştir
        .replace(/(^|\s)(hd|fhd|uhd|sd|4k|tv|türkiye|turkiye|tr)(?=\s|$)/g, ' ')
        .replace(/[^a-zçğıöşü0-9]+/g, ' ').trim();
    },
    alternatives(ch) {
      const key = this.normalizeName(ch.name);
      if (!key) return [];
      const pool = [...Iptv.channels, ...NATIONAL_CHANNELS];
      const seen = new Set([ch.url]);
      return pool.filter(c => {
        if (seen.has(c.url) || this.normalizeName(c.name) !== key) return false;
        const h = Iptv.health.get(c.url);
        if (h && !h.ok) return false;
        seen.add(c.url);
        return true;
      });
    },
    /** Sonraki/önceki kanal. Arka arkaya basışlarda sadece son kanal açılır. */
    step(delta) {
      if (!this.active()) return false;
      const n = this.list.length;
      this.index = (this.index + delta + n) % n;
      this.osd(String(this.index + 1), this.list[this.index].name);
      this.renderInfo();
      clearTimeout(this.castTimer);
      this.castTimer = setTimeout(() => this.castCurrent(), 700);
      return true;
    },
    /** Rakam tuşu: "1","2" → 1,5 sn sonra 12. kanala geç */
    digit(d) {
      if (!this.active()) return false;
      this.digits = (this.digits + d).slice(-4);
      const num = Number(this.digits);
      const target = this.list[num - 1];
      this.osd(this.digits, target ? target.name : 'Böyle bir kanal yok');
      clearTimeout(this.digitTimer);
      this.digitTimer = setTimeout(() => {
        this.digits = '';
        if (!target) return;
        this.index = num - 1;
        clearTimeout(this.castTimer);
        this.castCurrent();
      }, 1500);
      return true;
    },
    clear() {
      this.list = null; this.index = -1;
      clearTimeout(this.castTimer);
      this.markCurrent();
      this.renderInfo();
    },
    osd(big, small) {
      let el = $('#zap-osd');
      if (!el) { el = document.createElement('div'); el.id = 'zap-osd'; el.className = 'zap-osd'; el.innerHTML = '<b></b><span></span>'; document.body.appendChild(el); }
      $('b', el).textContent = big; $('span', el).textContent = small;
      el.hidden = false;
      clearTimeout(this.osdTimer);
      this.osdTimer = setTimeout(() => { el.hidden = true; }, 1800);
    },
    markCurrent() {
      $$('.channel.is-current, .tile.is-current').forEach(c => c.classList.remove('is-current'));
      if (!this.active()) return;
      const url = this.list[this.index].url;
      $$('.channel[data-url], .tile[data-url]').forEach(c => { if (c.dataset.url === url) c.classList.add('is-current'); });
    },
    renderInfo() {
      const el = $('#now-zap');
      if (!this.active()) { el.hidden = true; return; }
      el.hidden = false;
      el.innerHTML = `Kanal <b>${this.index + 1}</b>/${this.list.length} · ${escapeHtml(this.source)} — KNL +/− ile değiştir`
        + (this.prev ? ` <button class="now__back" type="button" data-act="zap-back" title="Önceki kanala dön (Geri tuşu)">↩ ${escapeHtml(this.prev.name)}</button>` : '');
    }
  };

  // ════════════════════════════════════════════════════════════
  // Favoriler (sunucuda saklanır: bilgisayar ve telefonda aynı liste)
  // ════════════════════════════════════════════════════════════
  const Favorites = {
    KEY: 'sungate_favs', // sunucuya ulaşılamazsa kullanılan yerel kopya
    items: store.get('sungate_favs', []), version: -1, loading: null,
    list() { return this.items; },
    has(url) { return this.items.some(f => f.url === url); },
    /** Sunucudaki listeyi çeker. İlk açılışta sunucu boşsa bu tarayıcıdaki eski favorileri taşır. */
    async load() {
      if (this.loading) return this.loading;
      this.loading = (async () => {
        try {
          const data = await api('/api/favorites', { quiet: true });
          const local = store.get(this.KEY, []);
          if (!data.items.length && data.version === 0 && local.length) {
            await this.save(local, 0);
            toast('info', 'Favoriler sunucuya taşındı', { text: 'Artık telefonda ve bilgisayarda aynı liste görünür.', duration: 3500 });
          } else {
            this.apply(data);
          }
        } catch { /* sunucu kapalı: yerel kopya gösterilir */ }
        finally { this.loading = null; }
      })();
      return this.loading;
    },
    apply(data) {
      this.items = data.items || [];
      this.version = data.version;
      store.set(this.KEY, this.items);
      this.refreshStars();
      this.render();
    },
    async save(items, baseVersion = this.version) {
      const data = await api('/api/favorites', { method: 'PUT', body: { items, baseVersion }, quiet: true });
      this.apply(data);
    },
    async toggle(ch) {
      const exists = this.has(ch.url);
      const next = (list) => exists ? list.filter(f => f.url !== ch.url)
        : list.some(f => f.url === ch.url) ? list : [...list, { name: ch.name, url: ch.url, group: ch.group || '', logo: ch.logo || '' }];
      const before = this.items;
      // Önce ekranda göster, sonra sunucuya yaz
      this.items = next(this.items); this.refreshStars(); this.render();
      try {
        try { await this.save(this.items); }
        catch (err) {
          if (err.code !== 'FAVORITES_CONFLICT') throw err;
          // Başka cihaz arada değiştirmiş: güncel listeyi al, değişikliği onun üstüne uygula
          const fresh = await api('/api/favorites', { quiet: true });
          await this.save(next(fresh.items), fresh.version);
        }
        toast(exists ? 'info' : 'success', exists ? `${ch.name} favorilerden çıkarıldı` : `${ch.name} favorilere eklendi`, { duration: 2200 });
      } catch (err) {
        this.items = before; this.refreshStars(); this.render();
        toast('error', 'Favori kaydedilemedi', { text: err.message, hint: err.hint });
      }
    },
    /** Ekrandaki tüm ☆ düğmelerini listeyle eşitle */
    refreshStars() {
      $$('[data-url]').forEach(card => {
        const b = $('.channel__fav, .tile__fav', card); if (!b) return;
        const on = this.has(card.dataset.url);
        b.setAttribute('aria-pressed', String(on)); b.title = on ? 'Favorilerden çıkar' : 'Favorilere ekle';
      });
    },
    render() {
      const favs = this.list();
      $('#fav-card').hidden = !favs.length;
      $('#fav-grid').innerHTML = favs.map((c, i) => channelCardHtml(c, i)).join('');
      bindLogoFallbacks($('#fav-grid'));
    },
    init() {
      $('#fav-grid').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]'); if (!btn) return;
        const favs = this.list();
        const i = Number(btn.closest('.channel').dataset.i);
        if (btn.dataset.act === 'fav') return this.toggle(favs[i]);
        Zapper.play(favs, i, 'Favoriler', $('#fav-status'));
      });
      this.render();
      this.load();
      // Başka cihazda yapılan değişiklik: sekmeye dönünce hemen çek
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.load(); });
    }
  };

  // ════════════════════════════════════════════════════════════
  // 9. IPTV listeleri
  // ════════════════════════════════════════════════════════════
  const Iptv = {
    input: $('#m3u-url'),
    channels: [], filtered: [], shown: 0, PAGE: 240,
    health: new Map(), // url → { ok, reason }
    init() {
      this.input.addEventListener('input', () => this.update());
      this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('#btn-parse-m3u').disabled) this.load(); });
      $('#btn-clear-m3u').addEventListener('click', () => { this.input.value = ''; this.update(); this.input.focus(); });
      $('#btn-parse-m3u').addEventListener('click', () => this.load());
      $('#m3u-presets').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip'); if (!chip) return;
        this.input.value = chip.dataset.url; this.update(); this.load();
      });
      $('#m3u-search').addEventListener('input', debounce(() => this.filter(), 150));
      $('#m3u-group').addEventListener('change', () => this.filter());
      $('#hide-dead').addEventListener('change', () => this.filter());
      $('#btn-check-channels').addEventListener('click', () => this.check());
      $('#btn-more-channels').addEventListener('click', () => this.renderMore());
      $('#channel-grid').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]'); if (!btn) return;
        const i = Number(btn.closest('.channel').dataset.i);
        if (btn.dataset.act === 'fav') return Favorites.toggle(this.filtered[i]);
        Zapper.play(this.filtered, i, 'IPTV listesi', $('#iptv-status'));
        $('#iptv-status').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
      this.update();
    },
    update() {
      const v = this.input.value.trim();
      $('#btn-clear-m3u').hidden = !v;
      $('#btn-parse-m3u').disabled = !isHttpUrl(v);
    },
    async load() {
      const url = this.input.value.trim();
      const statusEl = $('#iptv-status');
      const info = classifyUrl(url);
      if (info && info.kind === 'media-site') {
        Send.input.value = url; Send.update(); showView('send');
        toast('info', 'Bu bir kanal listesi değil', { text: 'Link "Gönder" sekmesine taşındı.' });
        return;
      }
      const restore = busy($('#btn-parse-m3u'), 'Yükleniyor…');
      setStatus(statusEl, 'loading', { title: 'Liste indiriliyor', startedAt: Date.now() });
      try {
        const data = await api('/api/parse-m3u', { method: 'POST', body: { m3uUrl: url }, timeout: 40000, label: 'M3U yükleme' });
        this.channels = data.channels || [];
        if (!this.channels.length) {
          setStatus(statusEl, 'warn', { title: 'Liste indirildi ama içinde kanal yok.' });
          $('#iptv-result').hidden = true;
          return;
        }
        setStatus(statusEl, 'success', { title: `${this.channels.length} kanal yüklendi`, text: 'Kanala tıklayınca TV\'de açılır; sonra kumandadaki KNL +/− ile listede gezebilirsiniz. "Çalışmayanları bul" ile ölü kanalları ayıklayabilirsiniz.' });
        const groups = [...new Set(this.channels.map(c => c.group || 'Diğer'))].sort((a, b) => a.localeCompare(b, 'tr'));
        $('#m3u-group').innerHTML = `<option value="">Tüm gruplar (${groups.length})</option>` + groups.map(g => `<option>${escapeHtml(g)}</option>`).join('');
        $('#m3u-search').value = '';
        $('#iptv-result').hidden = false;
        $('#check-summary').textContent = '';
        $('#hide-dead-wrap').hidden = ![...this.health.keys()].some(u => this.channels.some(c => c.url === u));
        this.filter();
      } catch (err) {
        showError(statusEl, err, 'Liste yüklenemedi');
      } finally { restore(); }
    },
    filter() {
      const q = $('#m3u-search').value.trim().toLocaleLowerCase('tr');
      const g = $('#m3u-group').value;
      const hideDead = !$('#hide-dead-wrap').hidden && $('#hide-dead').checked;
      this.filtered = this.channels.filter(c =>
        (!g || (c.group || 'Diğer') === g) &&
        (!q || String(c.name).toLocaleLowerCase('tr').includes(q)) &&
        !(hideDead && this.health.get(c.url) && !this.health.get(c.url).ok));
      $('#channel-count').textContent = `${this.filtered.length} kanal`;
      $('#channel-grid').innerHTML = this.filtered.length ? '' : '<p class="files__msg">Eşleşen kanal yok.</p>';
      this.shown = 0;
      this.renderMore();
    },
    renderMore() {
      const next = this.filtered.slice(this.shown, this.shown + this.PAGE);
      $('#channel-grid').insertAdjacentHTML('beforeend', next.map((c, k) => channelCardHtml(c, this.shown + k)).join(''));
      bindLogoFallbacks($('#channel-grid'));
      this.shown += next.length;
      $('#btn-more-channels').hidden = this.shown >= this.filtered.length;
      $('#btn-more-channels').textContent = `Daha fazla göster (${this.filtered.length - this.shown} kaldı)`;
    },
    /** Görünen kanalları sunucuda yoklayıp çalışmayanları işaretler */
    async check() {
      const statusEl = $('#iptv-status');
      const targets = this.filtered.filter(c => !this.health.has(c.url) && isHttpUrl(c.url));
      const MAX = 1500;
      if (!targets.length) {
        setStatus(statusEl, 'info', { title: 'Görünen kanalların hepsi zaten kontrol edildi.' });
        return;
      }
      if (targets.length > MAX) {
        setStatus(statusEl, 'warn', { title: `${targets.length} kanal tek seferde kontrol etmek için çok fazla.`, hint: 'Önce bir grup seçin veya arama yapın (en fazla 1500 kanal).' });
        return;
      }
      const restore = busy($('#btn-check-channels'), 'Kontrol ediliyor…');
      const startedAt = Date.now();
      let done = 0, dead = 0;
      try {
        for (let i = 0; i < targets.length; i += 150) {
          const batch = targets.slice(i, i + 150);
          setStatus(statusEl, 'loading', { title: `Kanallar kontrol ediliyor (${done}/${targets.length})`, text: 'Her kanala kısa bir bağlantı denemesi yapılıyor; yayın indirilmiyor.', startedAt });
          const data = await api('/api/iptv/check', { method: 'POST', body: { urls: batch.map(c => c.url) }, timeout: 90000, label: 'Kanal kontrolü' });
          for (const [u, r] of Object.entries(data.results)) { this.health.set(u, r); if (!r.ok) dead++; }
          done += batch.length;
          // Ekrandaki kartları yerinde güncelle
          $$('#channel-grid .channel').forEach(card => {
            const r = this.health.get(card.dataset.url);
            if (!r) return;
            card.classList.toggle('is-dead', !r.ok);
            card.classList.toggle('is-live-ok', r.ok);
          });
        }
        const alive = done - dead;
        $('#check-summary').textContent = `${alive} çalışıyor · ${dead} çalışmıyor`;
        $('#hide-dead-wrap').hidden = false;
        setStatus(statusEl, dead ? 'success' : 'success', {
          title: `${done} kanal kontrol edildi: ${alive} çalışıyor, ${dead} çalışmıyor.`,
          text: dead && $('#hide-dead').checked ? 'Çalışmayanlar gizlendi; "Çalışmayanları gizle" kutusundan geri açabilirsiniz.' : ''
        });
        LogStore.add('success', `IPTV kontrolü: ${alive} çalışıyor, ${dead} çalışmıyor`);
        this.filter();
      } catch (err) {
        showError(statusEl, err, 'Kontrol tamamlanamadı');
      } finally { restore(); }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 9a. Xtream Codes: sunucu + kullanıcı + şifre ile canlı / film / dizi
  // ════════════════════════════════════════════════════════════
  const Xtream = {
    account: null, type: 'live', items: [], total: 0, PAGE: 120, loaded: false, token: null, cats: {}, series: null,
    init() {
      $('#xt-form').addEventListener('submit', (e) => { e.preventDefault(); this.save(); });
      $('#btn-xt-cancel').addEventListener('click', () => this.showLogin(false));
      $('#btn-xt-edit').addEventListener('click', () => this.showLogin(true));
      $('#btn-xt-logout').addEventListener('click', () => this.logout());
      $('#xt-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-type]'); if (b) this.setType(b.dataset.type); });
      $('#xt-search').addEventListener('input', debounce(() => this.load(), 300));
      $('#xt-cat').addEventListener('change', () => this.load());
      $('#xt-sort').addEventListener('change', () => this.load());
      $('#btn-xt-more').addEventListener('click', () => this.load(true));
      $('#btn-xt-grid').addEventListener('click', () => this.openGrid());
      $('#xt-grid').addEventListener('click', (e) => this.onGridClick(e));
      $('#xts-seasons').addEventListener('click', (e) => { const c = e.target.closest('[data-season]'); if (c) this.renderSeason(Number(c.dataset.season)); });
      $('#xts-eps').addEventListener('click', (e) => { const b = e.target.closest('[data-ep]'); if (b) this.playEpisode(b); });
    },
    ensureLoaded() { if (this.loaded) return; this.loaded = true; this.refresh(); },
    async refresh() {
      try {
        const d = await api('/api/xtream', { timeout: 30000, label: 'Xtream hesabı' });
        this.renderAccount(d);
        if (d.account) this.setType(this.type);
      } catch (err) { this.loaded = false; showError($('#xt-login-status'), err, 'Hesap bilgisi alınamadı'); }
    },
    renderAccount(d) {
      this.account = d.account || null;
      const acc = this.account;
      $('#xt-login').hidden = !!acc;
      $('#xt-account').hidden = !acc;
      $('#xt-browser').hidden = !acc;
      $('#btn-xt-cancel').hidden = true;
      if (!acc) return;
      const i = d.info || {};
      const parts = [`${acc.username} @ ${acc.host.replace(/^https?:\/\//, '')}`];
      if (d.error) parts.push(`⚠ ${d.error.message}`);
      if (i.expiresAt) {
        const days = Math.ceil((i.expiresAt - Date.now()) / 86400000);
        parts.push(`abonelik ${new Date(i.expiresAt).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' })} tarihinde bitiyor${days >= 0 && days <= 14 ? ` (${days} gün kaldı)` : ''}`);
      } else if (d.info) parts.push('süresiz abonelik');
      if (i.maxConnections) parts.push(`${i.activeConnections || 0}/${i.maxConnections} bağlantı kullanımda`);
      if (i.trial) parts.push('deneme hesabı');
      $('#xt-summary').textContent = parts.join(' · ');
    },
    showLogin(edit) {
      if (edit && this.account) {
        $('#xt-host').value = this.account.host;
        $('#xt-user').value = this.account.username;
        $('#xt-format').value = this.account.liveFormat || 'ts';
        $('#xt-pass').value = '';
        $('#xt-pass').placeholder = 'Değiştirmeyecekseniz boş bırakın';
      }
      $('#xt-login').hidden = !edit && !!this.account;
      $('#xt-account').hidden = !!edit || !this.account;
      $('#btn-xt-cancel').hidden = !edit || !this.account;
      setStatus($('#xt-login-status'), null);
      if (edit) $('#xt-host').focus();
    },
    async save() {
      const body = { host: $('#xt-host').value.trim(), username: $('#xt-user').value.trim(), password: $('#xt-pass').value, liveFormat: $('#xt-format').value };
      if (!body.host) { $('#xt-host').focus(); return; }
      const restore = busy($('#btn-xt-save'), 'Bağlanıyor…');
      setStatus($('#xt-login-status'), 'loading', { title: 'Sunucuya bağlanılıyor', startedAt: Date.now() });
      try {
        const d = await api('/api/xtream', { method: 'POST', body, timeout: 40000, label: 'Xtream girişi' });
        $('#xt-pass').value = '';
        setStatus($('#xt-login-status'), null);
        this.cats = {};
        this.renderAccount(d);
        toast('success', 'Xtream hesabı bağlandı', { text: 'Canlı kanallar, filmler ve diziler yükleniyor. TV rehberi de bu hesaptan alınacak (Ayarlar\'da başka adres girilmediyse).' });
        EpgUI.reset();
        this.setType('live');
      } catch (err) {
        showError($('#xt-login-status'), err, 'Bağlanılamadı');
      } finally { restore(); }
    },
    async logout() {
      if (!confirm(t('Xtream hesabı bu bilgisayardan kaldırılsın mı? (Sağlayıcıdaki aboneliğiniz etkilenmez.)'))) return;
      try {
        await api('/api/xtream', { method: 'DELETE', label: 'Xtream hesabını kaldırma' });
        this.cats = {}; this.items = [];
        $('#xt-grid').innerHTML = '';
        $('#xt-host').value = ''; $('#xt-user').value = ''; $('#xt-pass').value = ''; $('#xt-pass').placeholder = '';
        this.renderAccount({ account: null });
        EpgUI.reset();
        toast('info', 'Xtream hesabı kaldırıldı');
      } catch (err) { toast('error', 'Kaldırılamadı', { text: err.message }); }
    },
    async setType(type) {
      this.type = type;
      $$('#xt-tabs [role="radio"]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.type === type)));
      $('#xt-sort').hidden = type === 'live';
      $('#btn-xt-grid').hidden = type !== 'live';
      $('#xt-grid').className = type === 'live' ? 'channels' : 'films';
      $('#xt-search').placeholder = type === 'live' ? 'Kanal ara (tüm kategorilerde)…' : type === 'vod' ? 'Film ara (tüm kategorilerde)…' : 'Dizi ara (tüm kategorilerde)…';
      const sel = $('#xt-cat');
      sel.innerHTML = '<option value="">Tüm kategoriler</option>';
      try {
        if (!this.cats[type]) this.cats[type] = (await api(`/api/xtream/categories?type=${type}`, { timeout: 30000, quiet: true, label: 'Xtream kategorileri' })).items;
        if (this.type !== type) return;
        sel.innerHTML = `<option value="">Tüm kategoriler (${this.cats[type].length})</option>` + this.cats[type].map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
      } catch { /* kategoriler olmadan da liste gelir */ }
      this.load();
    },
    params(extra = {}) {
      const p = new URLSearchParams({ type: this.type, cat: $('#xt-cat').value, q: $('#xt-search').value.trim(), ...extra });
      if (this.type !== 'live' && $('#xt-sort').value) p.set('sort', $('#xt-sort').value);
      return p;
    },
    async load(more = false) {
      const grid = $('#xt-grid');
      const token = this.token = {};
      if (!more) {
        this.items = [];
        grid.innerHTML = '<p class="files__msg">Yükleniyor… (büyük listeler ilk seferde 10–30 sn sürebilir)</p>';
        $('#btn-xt-more').hidden = true;
      }
      const restore = more ? busy($('#btn-xt-more'), 'Yükleniyor…') : () => {};
      try {
        const d = await api(`/api/xtream/items?${this.params({ offset: this.items.length, limit: this.PAGE })}`, { timeout: 120000, label: 'Xtream listesi' });
        if (token !== this.token) return;
        if (!more) grid.innerHTML = d.items.length ? '' : '<p class="files__msg">Bu seçimde içerik yok.</p>';
        const start = this.items.length;
        this.items.push(...d.items);
        this.total = d.total;
        grid.insertAdjacentHTML('beforeend', d.items.map((it, k) => this.cardHtml(it, start + k)).join(''));
        if (this.type === 'live') bindLogoFallbacks(grid);
        else $$('img:not([data-bound])', grid).forEach(img => { img.dataset.bound = '1'; img.addEventListener('error', () => { img.outerHTML = posterFallback(img.alt || '?'); }, { once: true }); });
        const noun = { live: 'kanal', vod: 'film', series: 'dizi' }[this.type];
        $('#xt-count').textContent = `${d.total} ${noun}`;
        $('#btn-xt-more').hidden = this.items.length >= d.total;
        $('#btn-xt-more').textContent = `Daha fazla göster (${d.total - this.items.length} kaldı)`;
        setStatus($('#xt-status'), null);
      } catch (err) {
        if (token !== this.token) return;
        if (!more) grid.innerHTML = '';
        showError($('#xt-status'), err, 'Liste alınamadı');
      } finally { restore(); }
    },
    cardHtml(it, i) {
      if (it.kind === 'live') return channelCardHtml(it, i);
      const poster = safeUrl(it.poster);
      const sub = [it.year || '', it.group || ''].filter(Boolean).join(' · ');
      return `<button class="film" type="button" data-i="${i}" title="${escapeHtml(it.name)}">
          <span class="film__thumb">
            ${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(it.name)}" loading="lazy" referrerpolicy="no-referrer">` : posterFallback(it.name)}
            ${it.rating ? `<span class="film__dur">★ ${escapeHtml(String(it.rating).replace('.', ','))}</span>` : ''}
            <span class="film__play"><span>${icon(it.kind === 'series' ? 'list' : 'play')}</span></span>
          </span>
          <span class="film__body">
            <span class="film__title">${escapeHtml(it.name)}</span>
            <span class="film__channel">${escapeHtml(sub)}</span>
          </span>
        </button>`;
    },
    onGridClick(e) {
      if (this.type === 'live') {
        const btn = e.target.closest('[data-act]'); if (!btn) return;
        const it = this.items[Number(btn.closest('.channel').dataset.i)]; if (!it) return;
        if (btn.dataset.act === 'fav') return Favorites.toggle(it);
        Zapper.play(this.items, this.items.indexOf(it), 'Xtream', $('#xt-status'));
        $('#xt-status').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }
      const card = e.target.closest('.film[data-i]'); if (!card) return;
      const it = this.items[Number(card.dataset.i)]; if (!it) return;
      if (it.kind === 'series') this.openSeries(it);
      else this.playVod(it, card);
    },
    async playVod(it, card) {
      if (card.classList.contains('is-busy')) return;
      card.classList.add('is-busy');
      let duration = 0;
      try { duration = (await api(`/api/xtream/vod/${encodeURIComponent(it.id)}`, { quiet: true, timeout: 15000 })).durationSec || 0; } catch { /* süre bilinmeden de açılır */ }
      try {
        await castVideo({ videoUrl: it.url, title: it.name, useFfmpeg: true, streamType: 'file', duration, extra: { resume: true }, statusEl: $('#xt-status'), button: null, history: { kind: 'url', title: it.name, url: it.url } });
      } finally { card.classList.remove('is-busy'); }
    },
    async openSeries(it) {
      $('#xts-title').textContent = it.name;
      $('#xts-top').innerHTML = '';
      $('#xts-seasons').innerHTML = '';
      $('#xts-eps').innerHTML = '<li class="files__msg">Bölümler yükleniyor…</li>';
      setStatus($('#xts-status'), null);
      Modal.open('#xt-series-modal');
      const token = this.seriesToken = {};
      try {
        const s = await api(`/api/xtream/series/${encodeURIComponent(it.id)}`, { timeout: 40000, label: 'Dizi bölümleri' });
        if (token !== this.seriesToken) return;
        this.series = { ...s, name: s.name || it.name };
        const poster = safeUrl(s.poster || it.poster);
        const meta = [s.year || it.year || '', s.genre || '', s.rating ? `★ ${String(s.rating).replace('.', ',')}` : ''].filter(Boolean).join(' · ');
        $('#xts-top').innerHTML = `${poster ? `<img src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ''}
          <div><div class="muted">${escapeHtml(meta)}</div><p>${escapeHtml(s.plot || it.plot || '')}</p></div>`;
        const img = $('#xts-top img'); if (img) img.addEventListener('error', () => img.remove(), { once: true });
        if (!s.seasons.length) { $('#xts-eps').innerHTML = '<li class="files__msg">Bu dizinin bölümü yok.</li>'; return; }
        $('#xts-seasons').innerHTML = s.seasons.map(x => `<button type="button" class="chip" data-season="${x.season}">${x.season ? `${x.season}. sezon` : 'Bölümler'} <small>(${x.episodes.length})</small></button>`).join('');
        this.renderSeason(s.seasons[0].season);
      } catch (err) {
        if (token !== this.seriesToken) return;
        $('#xts-eps').innerHTML = '';
        showError($('#xts-status'), err, 'Bölümler alınamadı');
      }
    },
    renderSeason(season) {
      const s = this.series; if (!s) return;
      const se = s.seasons.find(x => x.season === season); if (!se) return;
      $$('#xts-seasons .chip').forEach(c => c.classList.toggle('is-active', Number(c.dataset.season) === season));
      $('#xts-eps').innerHTML = se.episodes.map((e, k) => `<li><button class="xts__ep" type="button" data-ep="${k}" data-season="${season}">
          ${safeUrl(e.image) ? `<img src="${escapeHtml(safeUrl(e.image))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
          <span class="xts__ep-num">${e.episode || k + 1}</span>
          <span class="xts__ep-body"><span class="xts__ep-title">${escapeHtml(e.title)}</span>
            <span class="xts__ep-plot">${escapeHtml([e.durationSec ? fmtLong(e.durationSec) : '', e.plot].filter(Boolean).join(' · '))}</span></span>
        </button></li>`).join('');
      $$('#xts-eps img').forEach(img => img.addEventListener('error', () => img.remove(), { once: true }));
    },
    async playEpisode(btn) {
      const s = this.series; if (!s || btn.classList.contains('is-busy')) return;
      const se = s.seasons.find(x => x.season === Number(btn.dataset.season));
      const e = se && se.episodes[Number(btn.dataset.ep)]; if (!e) return;
      const title = `${s.name} · S${e.season}B${e.episode}${e.title && !/^bölüm \d+$/i.test(e.title) ? ` – ${e.title}` : ''}`;
      btn.classList.add('is-busy');
      try {
        const ok = await castVideo({ videoUrl: e.url, title, useFfmpeg: true, streamType: 'file', duration: e.durationSec || 0, extra: { resume: true }, statusEl: $('#xts-status'), button: null, history: { kind: 'url', title, url: e.url } });
        if (ok) Modal.close('#xt-series-modal');
      } finally { btn.classList.remove('is-busy'); }
    },
    /** Seçili kategorinin kanallarını tam ekran rehberde açar */
    async openGrid() {
      const restore = busy($('#btn-xt-grid'), 'Açılıyor…');
      try {
        const d = await api(`/api/xtream/items?${this.params({ type: 'live', offset: 0, limit: EpgGrid.MAX })}`, { timeout: 120000, label: 'Xtream kanalları' });
        const cat = $('#xt-cat').selectedOptions[0];
        EpgGrid.open(d.items, { title: `TV rehberi · ${$('#xt-cat').value && cat ? cat.textContent : 'Xtream'}`, total: d.total, source: 'Xtream', statusEl: $('#xt-status') });
      } catch (err) { showError($('#xt-status'), err, 'Rehber açılamadı'); }
      finally { restore(); }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 9a-2. Tam ekran TV rehberi: kanallar × saatler, "şimdi" çizgisi, program ayrıntısı
  // ════════════════════════════════════════════════════════════
  const EpgGrid = {
    HOURS: 6, MAX: 300, list: [], rows: [], from: 0, total: 0, source: '', statusEl: null, sel: null, token: null,
    init() {
      $('#egrid-prev').addEventListener('click', () => this.shift(-3));
      $('#egrid-next').addEventListener('click', () => this.shift(3));
      $('#egrid-now').addEventListener('click', () => { this.from = this.startNow(); this.load(true); });
      $('#egrid-only').addEventListener('change', () => this.render());
      $('#egrid-scroll').addEventListener('click', (e) => {
        const p = e.target.closest('[data-p]');
        if (p) return this.select(Number(p.dataset.r), Number(p.dataset.p));
        const c = e.target.closest('[data-ch]');
        if (c) this.watch(Number(c.dataset.ch));
      });
      $('#egrid-detail').addEventListener('click', (e) => {
        const b = e.target.closest('[data-do]'); if (!b) return;
        if (b.dataset.do === 'close') { $('#egrid-detail').hidden = true; return; }
        if (!this.sel) return;
        if (b.dataset.do === 'live') this.watch(this.sel.r);
        else if (b.dataset.do === 'catchup') this.catchup(this.sel.r, this.sel.p, b);
      });
      $('#btn-m3u-grid').addEventListener('click', () => this.open(Iptv.filtered.slice(0, this.MAX), { title: 'TV rehberi', total: Iptv.filtered.length, source: 'IPTV listesi', statusEl: $('#iptv-status') }));
      setInterval(() => { if (!$('#epg-grid-modal').hidden && !document.hidden) this.render(); }, 60000);
    },
    /** Yarım saate yuvarlanmış "yarım saat önce" */
    startNow() { const d = new Date(Date.now() - 30 * 60000); d.setMinutes(d.getMinutes() < 30 ? 0 : 30, 0, 0); return d.getTime(); },
    open(list, { title = 'TV rehberi', total = list.length, source = '', statusEl = null } = {}) {
      if (!list.length) { toast('info', 'Listede kanal yok'); return; }
      this.list = list.slice(0, this.MAX);
      this.total = total;
      this.source = source; this.statusEl = statusEl; this.sel = null; this.rows = [];
      $('#egrid-title').textContent = title + (total > this.list.length ? ` · ilk ${this.list.length} / ${total} kanal` : '');
      $('#egrid-detail').hidden = true;
      this.from = this.startNow();
      Modal.open('#epg-grid-modal');
      this.load(true);
    },
    shift(h) { this.from += h * 3600000; this.sel = null; $('#egrid-detail').hidden = true; this.load(false); },
    msg(text) { $('#egrid-scroll').innerHTML = `<div class="egrid__msg">${escapeHtml(text)}</div>`; },
    async load(scrollNow) {
      const token = this.token = {};
      if (!this.rows.length) this.msg('Rehber yükleniyor…');
      const rows = [];
      try {
        for (let i = 0; i < this.list.length; i += 150) {
          const part = this.list.slice(i, i + 150).map(c => ({ id: c.tvgId || undefined, name: c.name }));
          const r = await api('/api/epg/grid', { method: 'POST', body: { channels: part, from: this.from, hours: this.HOURS }, timeout: 45000, label: 'TV rehberi' });
          if (token !== this.token) return;
          if (r.enabled === false) { this.msg('TV rehberi kapalı. Ayarlar › TV rehberi adresini girin ya da IPTV › Xtream hesabı ekleyin.'); return; }
          if (r.pending) {
            this.msg('Rehber ilk kez indiriliyor, birkaç saniye…');
            setTimeout(() => { if (token === this.token && !$('#epg-grid-modal').hidden) this.load(scrollNow); }, 5000);
            return;
          }
          rows.push(...r.rows);
        }
      } catch (err) { if (token === this.token) this.msg(err.message); return; }
      this.rows = rows;
      this.render();
      const sc = $('#egrid-scroll');
      if (scrollNow) sc.scrollLeft = 0;
      if (!this.rows.some(r => r && r.progs.length)) this.msg('Bu kanallar için rehberde bilgi bulunamadı. (Kanal adları rehberdekilerle eşleşmiyor olabilir.)');
    },
    render() {
      if (!this.rows.length) return;
      const H = this.HOURS, from = this.from, to = from + H * 3600000, now = Date.now();
      const at = (ms) => Math.max(0, Math.min(H, (ms - from) / 3600000));
      const only = $('#egrid-only').checked;
      let ticks = '';
      for (let t = from; t < to; t += 1800000) ticks += `<span class="egrid__tick" style="left:calc(var(--ch-w) + var(--hour) * ${at(t)})">${escapeHtml(hhmm(t))}</span>`;
      let body = '', shown = 0;
      this.list.forEach((c, r) => {
        const row = this.rows[r];
        const has = row && row.progs.length;
        if (only && !has) return;
        shown++;
        const logo = safeUrl(c.logo || (row && row.icon));
        const progs = has ? row.progs.map((p, k) => {
          const l = at(p.start), w = at(p.end) - l;
          if (w <= 0) return '';
          const state = p.end <= now ? 'is-past' : p.start <= now ? 'is-now' : '';
          const sel = this.sel && this.sel.r === r && this.sel.p === k ? ' is-sel' : '';
          const arch = state === 'is-past' && this.canCatchup(c, p) ? '<span class="egrid__prog-arch" title="Baştan izlenebilir">⏪ </span>' : '';
          return `<button type="button" class="egrid__prog ${state}${sel}" data-r="${r}" data-p="${k}" style="left:calc(var(--hour) * ${l} + 2px);width:calc(var(--hour) * ${w} - 4px)" title="${escapeHtml(`${hhmm(p.start)}–${hhmm(p.end)} ${p.title}`)}">
              <span class="egrid__prog-title">${arch}${escapeHtml(p.title)}</span>
              <span class="egrid__prog-time">${escapeHtml(hhmm(p.start))}–${escapeHtml(hhmm(p.end))}${p.episode ? ` · ${escapeHtml(p.episode)}` : ''}</span>
            </button>`;
        }).join('') : '<span class="egrid__empty">Rehber bilgisi yok</span>';
        body += `<div class="egrid__row">
            <button type="button" class="egrid__ch" data-ch="${r}" title="${escapeHtml(c.name)} — TV'de aç">
              ${logo ? `<img src="${escapeHtml(logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="channel__fallback">${escapeHtml(String(c.name || '?').charAt(0).toLocaleUpperCase('tr'))}</span>`}
              <span class="egrid__ch-name">${escapeHtml(c.name)}</span>
            </button>
            <div class="egrid__line">${progs}</div>
          </div>`;
      });
      const nowLine = now >= from && now < to ? `<span class="egrid__nowline" style="left:calc(var(--ch-w) + var(--hour) * ${at(now)})"></span>` : '';
      const sc = $('#egrid-scroll');
      const keep = { x: sc.scrollLeft, y: sc.scrollTop };
      sc.innerHTML = shown
        ? `<div class="egrid__inner" style="--hours:${H}"><div class="egrid__times"><span class="egrid__corner"></span>${ticks}</div>${body}${nowLine}</div>`
        : '<div class="egrid__msg">Rehberi olan kanal yok. "Sadece rehberi olanlar" kutusunu kapatıp tüm kanalları görebilirsiniz.</div>';
      sc.scrollLeft = keep.x; sc.scrollTop = keep.y;
      $$('img', sc).forEach(img => img.addEventListener('error', () => img.remove(), { once: true }));
      const d0 = new Date(from), d1 = new Date(to - 1);
      const day = (d) => d.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' });
      $('#egrid-day').textContent = day(d0) === day(d1) ? day(d0) : `${day(d0)} – ${day(d1)}`;
    },
    canCatchup(c, p) {
      const now = Date.now();
      return !!(c && c.kind === 'live' && c.catchupDays && p.start < now && p.start > now - c.catchupDays * 86400000);
    },
    select(r, k) {
      const c = this.list[r], p = this.rows[r] && this.rows[r].progs[k];
      if (!c || !p) return;
      this.sel = { r, p: k };
      $$('#egrid-scroll .egrid__prog.is-sel').forEach(b => b.classList.remove('is-sel'));
      const btn = $(`#egrid-scroll .egrid__prog[data-r="${r}"][data-p="${k}"]`); if (btn) btn.classList.add('is-sel');
      const now = Date.now();
      const past = p.end <= now, live = p.start <= now && now < p.end;
      const catchup = this.canCatchup(c, p);
      const meta = [c.name, `${hhmm(p.start)}–${hhmm(p.end)}`, new Date(p.start).toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' }), p.episode || '', p.category || ''].filter(Boolean).join(' · ');
      const actions = [];
      if (!past) actions.push(`<button class="btn btn--primary btn--sm" type="button" data-do="live">${icon('play')}${live ? 'Canlı izle' : 'Kanalı aç'}</button>`);
      if (catchup) actions.push(`<button class="btn ${past ? 'btn--primary' : 'btn--ghost'} btn--sm" type="button" data-do="catchup">⏪ Baştan izle</button>`);
      const note = past && !catchup ? '<span class="muted">Bu program bitti; kanal geriye dönük izlemeyi desteklemiyor.</span>' : !past && !live ? `<span class="muted">${escapeHtml(hhmm(p.start))}'da başlayacak.</span>` : '';
      const el = $('#egrid-detail');
      el.innerHTML = `${safeUrl(p.icon) ? `<img src="${escapeHtml(safeUrl(p.icon))}" alt="" referrerpolicy="no-referrer">` : ''}
        <div class="egrid__detail-body">
          <h3>${escapeHtml(p.title)}</h3>
          <span class="egrid__detail-meta">${escapeHtml(meta)}</span>
          ${p.desc ? `<p>${escapeHtml(p.desc)}</p>` : ''}
          <div class="egrid__detail-actions">${actions.join('')}${note}</div>
        </div>
        <button class="icon-btn icon-btn--sm" type="button" aria-label="Ayrıntıyı kapat" data-do="close">${icon('x')}</button>`;
      const img = $('img', el); if (img) img.addEventListener('error', () => img.remove(), { once: true });
      el.hidden = false;
    },
    watch(r) {
      if (!this.list[r]) return;
      Modal.close('#epg-grid-modal');
      Zapper.play(this.list, r, this.source, this.statusEl);
    },
    async catchup(r, k, btn) {
      const c = this.list[r], p = this.rows[r] && this.rows[r].progs[k];
      if (!c || !p) return;
      const restore = busy(btn, 'Hazırlanıyor…');
      try {
        const d = await api(`/api/xtream/catchup?stream=${encodeURIComponent(c.id)}&start=${p.start}&end=${p.end}`, { timeout: 30000, label: 'Geriye dönük izleme' });
        Modal.close('#epg-grid-modal');
        const title = `${c.name} · ${p.title} (${hhmm(p.start)})`;
        await castVideo({ videoUrl: d.url, title, useFfmpeg: true, streamType: 'file', duration: d.duration, statusEl: this.statusEl, button: null, history: { kind: 'url', title, url: d.url } });
      } catch (err) { toast('error', 'Baştan izlenemedi', { text: err.message, hint: err.hint }); }
      finally { restore(); }
    }
  };

  // ── IPTV alt sekmeleri: M3U listeleri / Xtream / Yeşilçam filmleri ──
  function showIptvPane(name) {
    if (!['lists', 'xtream', 'films', 'free'].includes(name)) name = 'lists';
    $('#iptv-pane-lists').hidden = name !== 'lists';
    $('#iptv-pane-xtream').hidden = name !== 'xtream';
    $('#iptv-pane-films').hidden = name !== 'films';
    $('#iptv-pane-free').hidden = name !== 'free';
    $$('#iptv-tabs [role="radio"]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.pane === name)));
    store.set('sungate_iptv_pane', name);
    if (name === 'films') Films.ensureLoaded();
    if (name === 'xtream') Xtream.ensureLoaded();
    if (name === 'free') FreeFilms.ensureLoaded();
  }
  $('#iptv-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-pane]'); if (b) showIptvPane(b.dataset.pane); });

  // ════════════════════════════════════════════════════════════
  // 9b. Yeşilçam filmleri (yapımcıların resmi YouTube kanallarından tam filmler)
  // ════════════════════════════════════════════════════════════
  const Films = {
    items: [], all: [], loaded: false, lastQuery: '',
    // Filmlerin hak sahibi yapım şirketlerinin kanalları (kanal adında geçen ifade)
    PRODUCERS: /arzu\s*f[iİı]lm|erler\s*f[iİı]lm|g[üu]l[şs]ah\s*f[iİı]lm|taff\s*pictures|uzman\s*f[iİı]lmc[iİı]l[iİı]k|[çc][iİı][çc]ek\s*f[iİı]lm|[şs]eref\s*f[iİı]lm|saner\s*f[iİı]lm|u[ğg]ur\s*f[iİı]lm|akün\s*f[iİı]lm/i,
    isProducer(f) { return this.PRODUCERS.test(f.channel || ''); },
    init() {
      $('#film-producers-only').addEventListener('change', () => this.applyFilter());
      $('#film-presets').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip'); if (!chip) return;
        $('#film-search').value = chip.dataset.q;
        this.search(chip.dataset.q);
      });
      $('#btn-film-search').addEventListener('click', () => this.search($('#film-search').value.trim()));
      $('#film-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.search(e.target.value.trim()); });
      $('#film-grid').addEventListener('click', (e) => {
        const card = e.target.closest('.film'); if (!card) return;
        this.play(this.items[Number(card.dataset.i)], card);
      });
    },
    /** Sekme ilk açıldığında Kemal Sunal filmleriyle başla */
    ensureLoaded() {
      if (this.loaded) return;
      this.loaded = true;
      $('#film-search').value = 'Kemal Sunal';
      this.search('Kemal Sunal');
    },
    async search(q) {
      const statusEl = $('#film-status');
      if (!q) { $('#film-search').focus(); return; }
      if (q === this.lastQuery && this.items.length) return;
      $$('#film-presets .chip').forEach(c => c.classList.toggle('is-active', c.dataset.q === q));
      const restore = busy($('#btn-film-search'), 'Aranıyor…');
      setStatus(statusEl, 'loading', { title: `"${q}" filmleri aranıyor`, text: 'YouTube\'da tam uzunlukta filmler taranıyor (5–15 sn).', startedAt: Date.now() });
      try {
        const data = await api(`/api/films/search?q=${encodeURIComponent(q)}`, { timeout: 60000, label: 'Film arama' });
        // Yapımcı kanalları her zaman üstte
        this.all = (data.items || []).slice().sort((a, b) => Number(this.isProducer(b)) - Number(this.isProducer(a)));
        this.lastQuery = q;
        setStatus(statusEl, null);
        this.applyFilter();
      } catch (err) {
        showError(statusEl, err, 'Arama yapılamadı');
      } finally { restore(); }
    },
    applyFilter() {
      const only = $('#film-producers-only').checked;
      this.items = only ? this.all.filter(f => this.isProducer(f)) : this.all;
      const statusEl = $('#film-status');
      if (!this.all.length && this.lastQuery) {
        setStatus(statusEl, 'warn', { title: 'Tam uzunlukta film bulunamadı.', hint: 'Başka bir oyuncu veya film adı deneyin.' });
      } else if (!this.items.length && this.all.length) {
        setStatus(statusEl, 'info', {
          title: 'Bu aramada yapımcı kanalından film çıkmadı.',
          text: `${this.all.length} sonuç başka kanallardan geliyor.`,
          actions: [{ label: 'Diğer kanalları da göster', run: () => { $('#film-producers-only').checked = false; this.applyFilter(); } }]
        });
      } else {
        setStatus(statusEl, null);
      }
      this.render();
    },
    render() {
      $('#film-grid').innerHTML = this.items.map((f, i) => `
        <button class="film" type="button" data-i="${i}" title="${escapeHtml(f.title)}">
          <span class="film__thumb">
            <img src="${escapeHtml(safeUrl(f.thumbnail))}" alt="" loading="lazy" referrerpolicy="no-referrer">
            <span class="film__dur">${escapeHtml(fmtDuration(f.durationMin * 60))}</span>
            <span class="film__play"><span>${icon('play')}</span></span>
          </span>
          <span class="film__body">
            <span class="film__title">${escapeHtml(f.title)}</span>
            <span class="film__channel">${this.isProducer(f) ? `${icon('check', 'film__badge')}` : ''}${escapeHtml(f.channel || 'YouTube')}</span>
          </span>
        </button>`).join('');
    },
    async play(film, card) {
      if (!film || card.classList.contains('is-busy')) return;
      $$('#film-grid .film').forEach(c => c.classList.remove('is-playing'));
      card.classList.add('is-busy');
      // Başlıktaki "| Türk Filmi | FULL HD" gibi ekleri at, TV'de sade isim görünsün
      const title = film.title.split('|')[0].replace(/\s*-\s*HD.*$/i, '').trim() || film.title;
      const ok = await castVideo({
        videoUrl: film.url, title, useFfmpeg: true, duration: (film.durationMin || 0) * 60,
        statusEl: $('#film-status'), button: null, busyLabel: 'Açılıyor…',
        history: { kind: 'url', title, url: film.url }
      });
      card.classList.remove('is-busy');
      if (ok) { card.classList.add('is-playing'); toast('success', `${title} TV'de açılıyor`); }
      $('#film-status').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };

  // ════════════════════════════════════════════════════════════
  // 9c. Ücretsiz ve yasal klasikler (Internet Archive: 1930 ve öncesi, kamu malı filmler)
  // ════════════════════════════════════════════════════════════
  const FreeFilms = {
    items: [], loaded: false, lastQuery: null,
    init() {
      $('#free-presets').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip'); if (!chip) return;
        $('#free-search').value = chip.dataset.q && chip.textContent.trim() === chip.dataset.q ? chip.dataset.q : '';
        this.search(chip.dataset.q);
      });
      $('#btn-free-search').addEventListener('click', () => this.search($('#free-search').value.trim()));
      $('#free-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.search(e.target.value.trim()); });
      $('#free-grid').addEventListener('click', (e) => {
        const card = e.target.closest('.film'); if (!card) return;
        this.play(this.items[Number(card.dataset.i)], card);
      });
    },
    /** Sekme ilk açıldığında en çok izlenen klasiklerle başla */
    ensureLoaded() {
      if (this.loaded) return;
      this.loaded = true;
      this.search('');
    },
    async search(q) {
      const statusEl = $('#free-status');
      if (q === this.lastQuery && this.items.length) return;
      $$('#free-presets .chip').forEach(c => c.classList.toggle('is-active', c.dataset.q === q));
      const restore = busy($('#btn-free-search'), 'Aranıyor…');
      setStatus(statusEl, 'loading', { title: q ? `"${q}" aranıyor` : 'En çok izlenen klasikler yükleniyor', text: 'Internet Archive taranıyor.', startedAt: Date.now() });
      try {
        const data = await api(`/api/archive/search?q=${encodeURIComponent(q)}`, { timeout: 30000, label: 'Klasik film arama' });
        this.items = data.items || [];
        this.lastQuery = q;
        if (this.items.length) setStatus(statusEl, null);
        else setStatus(statusEl, 'warn', { title: 'Film bulunamadı.', hint: `Burada sadece ${data.maxYear || 1930} ve öncesinin filmleri var. Adı İngilizce yazmayı veya yönetmen/oyuncu adıyla aramayı deneyin.` });
        this.render();
      } catch (err) {
        this.loaded = false; // sekmeye dönünce yeniden denensin
        showError(statusEl, err, 'Klasik filmler yüklenemedi');
      } finally { restore(); }
    },
    render() {
      $('#free-grid').innerHTML = this.items.map((f, i) => `
        <button class="film" type="button" data-i="${i}" title="${escapeHtml(f.title)}">
          <span class="film__thumb">
            <img src="${escapeHtml(safeUrl(f.thumbnail))}" alt="" loading="lazy" referrerpolicy="no-referrer">
            ${f.year ? `<span class="film__dur">${escapeHtml(f.year)}</span>` : ''}
            <span class="film__play"><span>${icon('play')}</span></span>
          </span>
          <span class="film__body">
            <span class="film__title">${escapeHtml(f.title)}</span>
            <span class="film__channel">${escapeHtml(f.creator || 'Internet Archive')}</span>
          </span>
        </button>`).join('');
      // Küçük resmi olmayan kayıtlarda kırık resim simgesi yerine boş çerçeve kalsın
      $$('#free-grid img').forEach(img => img.addEventListener('error', () => img.remove(), { once: true }));
    },
    async play(film, card) {
      if (!film || card.classList.contains('is-busy')) return;
      const statusEl = $('#free-status');
      $$('#free-grid .film').forEach(c => c.classList.remove('is-playing'));
      card.classList.add('is-busy');
      try {
        setStatus(statusEl, 'loading', { title: `"${film.title}" hazırlanıyor`, startedAt: Date.now() });
        // Arşiv kaydındaki asıl video dosyasını bul (kayıtta fragman, küçük kopya vb. de olabilir)
        const { film: f } = await api(`/api/archive/resolve?id=${encodeURIComponent(film.id)}`, { timeout: 30000, label: 'Film adresi' });
        const ok = await castVideo({
          videoUrl: f.url, title: film.title, useFfmpeg: true, duration: f.duration, streamType: 'file',
          statusEl, button: null, busyLabel: 'Açılıyor…',
          history: { kind: 'url', title: film.title, url: f.url }
        });
        if (ok) { card.classList.add('is-playing'); toast('success', `${film.title} TV'de açılıyor`); }
      } catch (err) {
        showError(statusEl, err, 'Film açılamadı');
      } finally {
        card.classList.remove('is-busy');
        statusEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 10. Yerel dosya + dosya seçici
  // ════════════════════════════════════════════════════════════
  const SUB_LANGS = { tr: 'Türkçe', en: 'İngilizce' };
  const SUB_LANG_RE = { tr: /^(tur|tr)$/i, en: /^(eng|en)$/i };
  const subQuotaHint = (r) => ['Videonun yanına kaydedildi; bir dahaki sefere internete gerek yok.',
    Number.isFinite(r.remaining) ? `Bugün ${r.remaining} indirme hakkın kaldı.` : ''].filter(Boolean).join(' ');

  const Local = {
    video: '', subtitle: '', info: null, infoReq: 0,
    /** Altyazı seçenekleri: { value, label, kind: 'file'|'track', path?, index? } */
    subOptions: [],
    init() {
      $('#btn-browse-video').addEventListener('click', () => FileBrowser.open('video'));
      $('#btn-browse-subtitle').addEventListener('click', () => FileBrowser.open('subtitle'));
      $('#btn-cast-local').addEventListener('click', () => this.cast());
      $('#local-start').addEventListener('keydown', (e) => { if (e.key === 'Enter' && this.video) this.cast(); });
      $('#local-sub-select').addEventListener('change', () => { this.subTouched = true; this.syncPick(); });
      // İnternetten altyazı: dil düğmeleri ve sonuçlardaki "Kullan"
      $('#local-subfind').addEventListener('click', (e) => {
        const l = e.target.closest('[data-sublang]');
        if (l) return this.subSearch(l.dataset.sublang);
        const u = e.target.closest('[data-subuse]');
        if (u) this.subUse(Number(u.dataset.subuse), u.dataset.lang, u);
      });
      const size = $('#local-sub-size');
      size.value = store.get('sungate_sub_size', 'large');
      size.addEventListener('change', () => store.set('sungate_sub_size', size.value));
      const look = $('#local-sub-style');
      look.value = store.get('sungate_sub_style', 'outline');
      look.addEventListener('change', () => store.set('sungate_sub_style', look.value));
      ['#local-sub-size', '#local-sub-style'].forEach(sel => $(sel).addEventListener('change', () => this.syncSummaries()));
      $('#local-sub-delay').addEventListener('input', () => this.syncSummaries());
      $('#local-start-box').addEventListener('toggle', () => { if ($('#local-start-box').open) this.syncStart(); });
      // Seçimler değiştikçe "TV'ye nasıl gidecek" bilgisi güncellensin
      ['#local-sub-select', '#local-audio', '#local-dialog'].forEach(sel => $(sel).addEventListener('change', () => this.renderPlan()));
      $('#local-start').addEventListener('input', () => this.renderPlan());
      $('#local-audio-delay').addEventListener('input', () => this.renderPlan());
      // Nereden başlasın: çubuk, ±dakika düğmeleri, film bölümleri
      const range = $('#local-start-range');
      range.addEventListener('input', () => this.setStart(Number(range.value), { dragging: true }));
      range.addEventListener('change', () => this.setStart(Number(range.value)));
      $('#local-start-pick').addEventListener('click', (e) => {
        const b = e.target.closest('[data-step]');
        if (b) this.setStart((parseStart($('#local-start').value) || 0) + Number(b.dataset.step));
      });
      $('#local-start-reset').addEventListener('click', () => this.setStart(0));
      $('#local-start-intro').addEventListener('click', () => { if (this.intro && this.intro.intro) this.setStart(Math.ceil(this.intro.intro.end)); });
      $('#local-chapter').addEventListener('change', (e) => { if (e.target.value !== '') this.setStart(Number(e.target.value)); });
      const img = $('#local-start-thumb img');
      img.addEventListener('load', () => { img.hidden = false; $('#local-start-thumb').classList.remove('is-loading'); });
      img.addEventListener('error', () => { img.hidden = true; $('#local-start-thumb').classList.remove('is-loading'); });
      const dlg = $('#local-dialog');
      dlg.checked = !!store.get('sungate_dialog_boost', false);
      dlg.addEventListener('change', () => store.set('sungate_dialog_boost', dlg.checked));
      $('#local-resume').addEventListener('click', (e) => {
        const go = e.target.closest('[data-resume-at]');
        if (go) {
          // Ayarlarda otomatik devam kapalıyken: düğmeyle kaldığı yer başlangıca yazılır
          $('#local-start').value = go.dataset.resumeAt;
          $('#local-resume').hidden = true;
          this.renderPlan();
          return;
        }
        if (!e.target.closest('[data-restart]')) return;
        // "Baştan başla": kayıtlı konumu sil, kutuyu boşalt
        api(`/api/resume?key=${encodeURIComponent(this.video)}`, { method: 'DELETE', label: 'Kaldığın yeri silme' }).catch(() => { });
        $('#local-start').value = '';
        $('#local-resume').hidden = true;
        Continue.load();
      });
      $('#local-start').addEventListener('input', () => { $('#local-resume').hidden = true; });
      this.syncSummaries();
    },
    /** Kayıtlı konum varsa başlangıç kutusuna yazar ("kaldığın yerden devam") */
    async loadResume(p) {
      const note = $('#local-resume');
      note.hidden = true;
      try {
        const { item } = await api(`/api/resume?key=${encodeURIComponent(p)}`, { label: 'Kaldığın yer' });
        if (!item || p !== this.video || $('#local-start').value.trim()) return;
        const at = Math.max(0, item.pos - 5);
        // saat:dakika:saniye (başlangıç kutusunda "1:53" 1 saat 53 dakika demek olurdu)
        const clock = clockOf(at);
        const where = `${escapeHtml(fmtDuration(item.pos))}${item.duration ? ' / ' + escapeHtml(fmtDuration(item.duration)) : ''}`;
        if (Settings.data.autoResume === false && !this.forceResume) {
          note.innerHTML = `⏸ Yarım kalmış (${where}) · <button type="button" data-resume-at="${clock}">Kaldığın yerden devam</button>`;
        } else {
          $('#local-start').value = clock;
          note.innerHTML = `⏯ Kaldığın yerden (${where}) devam edecek · <button type="button" data-restart>Baştan başla</button>`;
        }
        note.hidden = false;
        this.renderPlan();
      } catch { /* önemli değil */ }
    },
    /** Dosyayı seçip bilgileri (altyazı, ses dili, kaldığın yer) yüklendikten sonra oynatır */
    async playFile(p, { resume = false } = {}) {
      showView('local');
      this.forceResume = resume; // "İzlemeye devam et"ten açıldıysa ayardan bağımsız kaldığı yerden
      this.setVideo(p);
      await Promise.all([this.infoPromise, this.resumePromise]);
      // Altyazı internetten aranıyorsa biraz beklenir (bulunamazsa altyazısız açılır)
      if (this.autoPromise) await Promise.race([this.autoPromise, new Promise(r => setTimeout(r, 20000))]);
      this.forceResume = false;
      return this.cast({ resume });
    },
    setVideo(p) {
      if (p !== this.video) {
        $('#local-start').value = '';       // başka film: önceki filmin dakikası/altyazısı kalmasın
        $('#local-sub-delay').value = '';
        $('#local-audio-delay').value = '';
        this.subtitle = '';
      }
      this.video = p;
      this.subTouched = false;
      this.autoPromise = null;
      $('#local-subfind').hidden = !p;
      setStatus($('#local-subfind-status'), null);
      $('#local-subfind-list').hidden = true;
      $$('#local-subfind [data-sublang]').forEach(b => b.classList.remove('is-active'));
      $('#local-video-label').textContent = p ? baseName(p) : 'Seçilmedi';
      $('#local-video-label').title = p;
      $('#pick-video').classList.toggle('is-set', !!p);
      $('#btn-cast-local').disabled = !p;
      $('#btn-queue-local').disabled = !p;
      this.info = null;
      this.metaBase = undefined; // önceki dosyanın bilgisi yeni plana karışmasın
      this.thumbKey = '';
      this.intro = null;
      clearTimeout(this.introTimer);
      $('#local-scenes').hidden = !p;
      $('#local-scenes-list').innerHTML = '';
      $('#local-scenes-status').hidden = true;
      this.syncStart();
      this.renderTracks();
      $('#local-resume').hidden = true;
      this.infoPromise = p ? this.loadInfo(p) : null;
      this.resumePromise = p ? this.loadResume(p) : null;
    },
    /** İndirilen altyazıyı listeye ekler (seçmez) */
    addSubOption(p) {
      if (!this.subOptions.some(o => o.kind === 'file' && o.path === p)) {
        this.subOptions.splice(1, 0, { value: 'f:' + p, kind: 'file', path: p, label: `${baseName(p)} 🌐` });
      }
    },
    /** Altyazı seçilmediyse internetten kendiliğinden bulur (Ayarlar › İnternetten altyazı) */
    async maybeAutoFind(p) {
      const s = Settings.data || {};
      if (!s.osKey || s.subtitleAutoFind === false || s.autoSubtitle === false) return;
      if ($('#local-sub-select').value || this.subtitle || this.subTouched) return;
      const langs = String(s.subtitleLang || 'tr').split(',').filter(l => SUB_LANGS[l]);
      // Videonun içinde istenen dilde altyazı varsa internete gerek yok
      for (const l of langs) {
        const t = this.subOptions.find(o => o.kind === 'track' && !o.forced && SUB_LANG_RE[l].test(o.lang || ''));
        if (t) { this.renderSubSelect(t.value, true); return; }
      }
      const st = $('#local-subfind-status');
      setStatus(st, 'loading', { title: `İnternette ${langs.map(l => SUB_LANGS[l]).join(', yoksa ')} altyazı aranıyor…`, closable: false, startedAt: Date.now() });
      try {
        const r = await api('/api/subs/auto', { method: 'POST', body: { path: p }, timeout: 45000, label: 'Altyazı arama' });
        if (p !== this.video) return;
        if (!r.found) {
          return setStatus(st, 'info', { title: 'İnternette uygun altyazı bulunamadı.', hint: 'Yukarıdaki düğmelerle diğer dili deneyebilirsin.' });
        }
        this.addSubOption(r.path);
        if (this.subTouched || $('#local-sub-select').value) {
          // Bu arada elle seçim yapıldı: dokunma, sadece listeye ekle
          this.renderSubSelect($('#local-sub-select').value);
          return setStatus(st, 'success', { title: `${SUB_LANGS[r.lang]} altyazı indirildi; listeden seçebilirsin.`, text: r.name });
        }
        this.subtitle = r.path;
        this.renderSubSelect('f:' + r.path, true);
        setStatus(st, 'success', {
          title: `${SUB_LANGS[r.lang]} altyazı internetten bulundu ve seçildi`, text: r.name,
          hint: r.confident ? subQuotaHint(r) : 'Bu kopyaya tam uyduğu kesin değil: kayıyorsa "Altyazı kayması"nı kullan ya da yukarıdan başkasını seç.'
        });
      } catch (err) {
        if (p === this.video) setStatus(st, 'warn', { title: err.message, hint: err.hint });
      }
    },
    /** "Türkçe" / "İngilizce" düğmesi: sonuçları listeler */
    async subSearch(lang) {
      if (!this.video || !SUB_LANGS[lang]) return;
      const st = $('#local-subfind-status'), list = $('#local-subfind-list');
      $$('#local-subfind [data-sublang]').forEach(b => b.classList.toggle('is-active', b.dataset.sublang === lang));
      list.hidden = true;
      if (!(Settings.data || {}).osKey) {
        return setStatus(st, 'info', {
          title: 'Önce ücretsiz OpenSubtitles anahtarını gir.', hint: 'Ayarlar › Bilgisayardaki dosyalar › İnternetten altyazı bölümündeki adımları izle (2 dakika).',
          actions: [{ label: 'Ayarları aç', run: () => { Settings.open(); setTimeout(() => $('#os-box').scrollIntoView({ block: 'center' }), 50); } }]
        });
      }
      const p = this.video;
      setStatus(st, 'loading', { title: `${SUB_LANGS[lang]} altyazı aranıyor…`, closable: false, startedAt: Date.now() });
      try {
        const r = await api(`/api/subs/search?path=${encodeURIComponent(p)}&lang=${lang}`, { timeout: 40000, label: 'Altyazı arama' });
        if (p !== this.video) return;
        const q = r.parsed || {};
        const what = q.title ? `${q.title}${q.type === 'tv' ? ` · ${q.season}. sezon ${q.episode}. bölüm` : q.year ? ` (${q.year})` : ''}` : baseName(p);
        if (!r.items.length) {
          const other = lang === 'tr' ? 'en' : 'tr';
          return setStatus(st, 'info', {
            title: `"${what}" için ${SUB_LANGS[lang]} altyazı bulunamadı.`, hint: 'Dosya adında filmin adı yoksa bulunamayabilir.',
            actions: [{ label: `${SUB_LANGS[other]} ara`, run: () => this.subSearch(other) }]
          });
        }
        setStatus(st, 'info', { title: `"${what}" için ${r.items.length} ${SUB_LANGS[lang]} altyazı`, hint: r.items[0].hashMatch ? '"Tam uyuyor" olanlar bu dosyaya göre zamanlanmıştır.' : 'Sürüm adı dosyanınkine en çok benzeyen en üstte.' });
        list.innerHTML = r.items.slice(0, 8).map((it, i) => {
          const meta = [
            it.hashMatch ? '<b class="subfind__ok">✓ bu dosyaya tam uyuyor</b>' : i === 0 ? '<b>en uygun</b>' : '',
            `⬇ ${Number(it.downloads).toLocaleString(LOCALE)}`,
            it.machine ? '<span class="subfind__warn">makine çevirisi</span>' : '',
            it.hi ? 'işitme engelliler için' : '',
            it.trusted ? 'güvenilir yükleyen' : ''
          ].filter(Boolean).join(' · ');
          return `<li class="subfind__item"><div class="subfind__main"><span class="subfind__name">${escapeHtml(it.release || it.fileName)}</span><span class="subfind__meta">${meta}</span></div>
            <button type="button" class="btn btn--secondary btn--sm" data-subuse="${Number(it.fileId)}" data-lang="${lang}"><span class="btn__label">Kullan</span></button></li>`;
        }).join('');
        list.hidden = false;
      } catch (err) {
        if (p === this.video) setStatus(st, 'error', { title: err.message, hint: err.hint, detail: err.detail });
      }
    },
    async subUse(fileId, lang, btn) {
      const p = this.video, st = $('#local-subfind-status');
      const restore = busy(btn, 'İndiriliyor…');
      try {
        const r = await api('/api/subs/download', { method: 'POST', body: { path: p, fileId, lang }, timeout: 40000, label: 'Altyazı indirme' });
        if (p !== this.video) return;
        this.addSubOption(r.path);
        this.subtitle = r.path;
        this.renderSubSelect('f:' + r.path);
        $('#local-subfind-list').hidden = true;
        setStatus(st, 'success', { title: `${SUB_LANGS[lang]} altyazı indirildi ve seçildi`, text: r.name, hint: subQuotaHint(r) });
      } catch (err) {
        setStatus(st, 'error', { title: err.message, hint: err.hint, detail: err.detail });
      } finally { restore(); }
    },
    /** Elle seçilen altyazı dosyası (Gözat) */
    setSubtitle(p) {
      this.subtitle = p;
      if (p && !this.subOptions.some(o => o.kind === 'file' && o.path === p)) {
        this.subOptions.splice(1, 0, { value: 'f:' + p, kind: 'file', path: p, label: baseName(p) });
      }
      this.renderSubSelect(p ? 'f:' + p : '');
    },
    /** Videonun süresi, ses dilleri, gömülü altyazıları ve yanındaki altyazı dosyaları */
    async loadInfo(p) {
      const req = ++this.infoReq;
      const meta = $('#local-video-meta');
      meta.hidden = false;
      meta.textContent = 'Dosya inceleniyor…';
      try {
        const info = await api(`/api/media/info?path=${encodeURIComponent(p)}`, { timeout: 20000, label: 'Dosya bilgisi' });
        if (req !== this.infoReq) return; // bu arada başka video seçildi
        this.info = info;
        const parts = [];
        if (info.duration) parts.push(fmtDuration(info.duration));
        if (info.video && info.video.height) parts.push(`${info.video.height}p`);
        if (info.video && info.video.codec) parts.push(info.video.codec.toUpperCase());
        if (info.audio.length > 1) parts.push(`${info.audio.length} ses`);
        if (info.subtitles.length) parts.push(`${info.subtitles.length} gömülü altyazı`);
        meta.textContent = info.error ? 'Dosya bilgisi okunamadı (yine de oynatılabilir).' : parts.join(' · ');
        this.metaBase = meta.textContent;
        this.renderTracks();
        this.autoPromise = this.maybeAutoFind(p);
        if (!info.error) this.loadIntro(p);
      } catch (err) {
        if (req === this.infoReq) meta.textContent = 'Dosya bilgisi okunamadı (yine de oynatılabilir).';
      }
    },
    /** Başlangıç noktasını ayarlar (çubuk, ±dk, bölüm, "baştan") */
    setStart(sec, { dragging = false } = {}) {
      const dur = (this.info && this.info.duration) || 0;
      sec = Math.max(0, Math.round(sec));
      if (dur) sec = Math.min(sec, Math.max(0, dur - 30)); // son 30 sn: TV'de açılır açılmaz biterdi
      $('#local-start').value = sec ? clockOf(sec) : '';
      $('#local-resume').hidden = true;
      this.dragging = dragging;
      this.renderPlan();
    },
    /** Kapalı bölümlerin başlığında seçili olanı gösterir: "Nereden başlasın · 1:20:00" */
    syncSummaries() {
      const at = parseStart($('#local-start').value);
      $('#local-start-sum').textContent = at > 0 ? fmtDuration(at) : 'baştan';
      const num = (sel) => { const v = Number($(sel).value.trim().replace(',', '.').replace('−', '-')); return Number.isFinite(v) ? v : 0; };
      const sign = (v) => `${v > 0 ? '+' : '−'}${String(Math.abs(v)).replace('.', ',')} sn`;
      const size = $('#local-sub-size'), look = $('#local-sub-style');
      const bits = [];
      if (size.value !== 'large') bits.push(size.selectedOptions[0].textContent.toLocaleLowerCase('tr'));
      if (look.value !== 'outline') bits.push(look.selectedOptions[0].textContent.split(',')[0].split(' ·')[0].toLocaleLowerCase('tr'));
      const sd = num('#local-sub-delay'), ad = num('#local-audio-delay');
      if (sd) bits.push(`altyazı ${sign(sd)}`);
      if (ad) bits.push(`ses ${sign(ad)}`);
      if ($('#local-dialog').checked) bits.push('konuşmalar net');
      $('#local-opts-sum').textContent = bits.join(' · ');
    },
    /** Zaman çubuğu, saat, bölüm listesi ve kare önizlemesini başlangıç kutusuyla eşitler */
    syncStart() {
      const info = this.info, dur = (info && info.duration) || 0;
      $('#local-start-pick').hidden = !dur;
      const chapters = (info && info.chapters) || [];
      const chSel = $('#local-chapter');
      if (this.chaptersFor !== info) {
        this.chaptersFor = info;
        chSel.innerHTML = '<option value="">Bölüme git…</option>' + chapters.map(c =>
          `<option value="${c.start}">${escapeHtml(fmtDuration(c.start))} · ${escapeHtml(c.title)}</option>`).join('');
        chSel.hidden = chapters.length < 2;
      }
      if (!dur) return;
      const typed = parseStart($('#local-start').value) || 0;
      const tooLong = typed >= dur;
      const sec = tooLong ? 0 : typed;
      const range = $('#local-start-range');
      range.max = String(dur);
      if (!this.dragging) range.value = String(sec);
      // Hangi bölümde: "Bölüm 4 · Soygun"
      let cur = null;
      for (const c of chapters) if (c.start <= sec) cur = c;
      chSel.value = sec && cur && cur.start === sec ? String(sec) : '';
      $('#local-start-clock').textContent = tooLong ? `⚠ Film ${fmtDuration(dur)} uzunluğunda`
        : sec
        ? `${fmtDuration(sec)} / ${fmtDuration(dur)}${cur && chapters.length > 1 ? ' · ' + cur.title : ''}`
        : `Baştan · ${fmtDuration(dur)}`;
      $('#local-start-reset').hidden = !typed;
      const ie = this.intro && this.intro.intro;
      $('#local-start-intro').hidden = !(ie && typed < ie.end - 3);
      this.loadThumb(sec);
    },
    /** Seçilen dakikanın karesi (çubuk sürüklenirken bekleyip son konumu ister) */
    loadThumb(sec) {
      clearTimeout(this.thumbTimer);
      const img = $('#local-start-thumb img');
      if (!sec) { img.hidden = true; img.removeAttribute('src'); this.thumbKey = ''; return; }
      const key = `${this.video}|${sec}`;
      if (key === this.thumbKey || !$('#local-start-box').open) return; // bölüm kapalıyken kare istenmez
      this.thumbTimer = setTimeout(() => {
        this.thumbKey = key;
        $('#local-start-thumb').classList.add('is-loading');
        img.src = `/api/media/thumb?path=${encodeURIComponent(this.video)}&t=${sec}`;
      }, this.dragging ? 350 : 120);
    },
    /** Dizi bölümüyse intro / kapanış jeneriği (sunucu komşu bölümlerle karşılaştırır; ilk sefer birkaç sn) */
    async loadIntro(p, tries = 0) {
      clearTimeout(this.introTimer);
      try {
        const r = await api(`/api/intro?path=${encodeURIComponent(p)}&wait=${tries ? 4000 : 1500}`, { timeout: 30000, label: 'Intro bilgisi', quiet: true });
        if (p !== this.video) return;
        if (r.status === 'pending') {
          if (tries < 15) this.introTimer = setTimeout(() => this.loadIntro(p, tries + 1), 1000);
          return;
        }
        this.intro = r.status === 'done' && (r.intro || r.credits) ? r : null;
        this.renderPlan();
      } catch { /* önemli değil */ }
    },
    /** Ses kayması kutusu (sn); boşsa 0, anlaşılamazsa null */
    audioDelay() {
      const raw = $('#local-audio-delay').value.trim().replace(',', '.').replace('−', '-');
      if (!raw) return 0;
      const n = Number(raw);
      return Number.isFinite(n) && Math.abs(n) <= 10 ? n : null;
    },
    /** Dosyanın TV'ye nasıl gideceği; altyazı / ses / başlangıç seçimine göre canlı güncellenir */
    renderPlan() {
      this.syncStart();
      this.syncSummaries();
      const info = this.info, meta = $('#local-video-meta');
      if (!info || !info.plan || this.metaBase === undefined) return;
      let { mode, reason } = info.plan;
      const sub = $('#local-sub-select').value;
      const changesAudio = info.audio.length > 1 || $('#local-dialog').checked || !!this.audioDelay();
      const startAt = parseStart($('#local-start').value);
      if (sub) { mode = 'transcode'; reason = 'altyazı görüntüye yazılacak'; }
      else if (mode === 'direct' && (changesAudio || startAt > 0)) {
        mode = 'remux';
        reason = startAt > 0 ? 'ortasından başlatılacak; görüntü yeniden kodlanmadan kopyalanıyor' : 'ses seçimi/işleme için görüntü kopyalanıyor';
      }
      const tag = {
        direct: '⚡ TV doğrudan açar (işlemci kullanılmaz)',
        remux: '🔁 Görüntü kopyalanır, parça parça gider (kumandayla sarılır)',
        transcode: '⚙️ Dönüştürülecek (işlemci kullanır)'
      }[mode];
      const short = reason.replace(/^TV bu dosyayı açamayabilir: /, '');
      const ir = this.intro;
      const introTxt = ir ? ` · 🎵 ${[ir.intro ? `intro ${fmtDuration(ir.intro.start)}–${fmtDuration(ir.intro.end)}` : '', ir.credits ? `jenerik ${fmtDuration(ir.credits)}` : ''].filter(Boolean).join(', ')}${ir.intro && Settings.data.autoSkipIntro !== false ? ' (atlanacak)' : ''}` : '';
      meta.textContent = `${this.metaBase}${introTxt} — ${tag}${mode !== 'remux' || /MP4|ses \(/.test(reason) ? ` · ${short}` : ''}`;
      meta.title = reason;
    },
    trackLabel(t, kind) {
      const bits = [t.langName || (kind === 'audio' ? `Ses ${t.index + 1}` : `Altyazı ${t.index + 1}`)];
      if (t.title && t.title !== t.langName) bits.push(t.title);
      if (kind === 'audio') {
        const ch = t.channels === 1 ? ' mono' : t.channels === 2 ? ' stereo' : t.channels > 2 ? ` ${t.channels - 1}.1` : '';
        if (t.codec) bits.push(t.codec.toUpperCase() + ch);
      } else {
        if (t.image) bits.push('resim');
        if (t.forced) bits.push('zorunlu');
      }
      if (t.default) bits.push('varsayılan');
      return bits.join(' · ');
    },
    renderTracks() {
      const info = this.info;
      // Ses dilleri (birden fazlaysa); Türkçe varsa önce o seçilir
      const audio = info ? info.audio : [];
      $('#local-audio-wrap').hidden = audio.length < 2;
      if (audio.length > 1) {
        const pref = Settings.data.preferAudio || 'tr';
        const isTr = (a) => /^(tur|tr)$/i.test(a.lang) || /türkçe|turkce|dublaj/i.test(a.title || '');
        const fileDef = audio.find(a => a.default) || audio[0];
        const def = pref === 'tr' ? (audio.find(isTr) || fileDef)
          : pref === 'original' ? (audio.find(a => a.default && !isTr(a)) || audio.find(a => !isTr(a)) || fileDef)
          : fileDef;
        $('#local-audio').innerHTML = audio.map(a => `<option value="${a.index}"${a === def ? ' selected' : ''}>${escapeHtml(this.trackLabel(a, 'audio'))}</option>`).join('');
      }
      // Altyazı listesi: elle seçilen + yanındaki dosyalar + videonun içindekiler
      const opts = [{ value: '', label: 'Altyazı yok' }];
      if (this.subtitle) opts.push({ value: 'f:' + this.subtitle, kind: 'file', path: this.subtitle, label: baseName(this.subtitle) });
      // Klasördeki ilgisiz altyazılar (başka filmlerin) listeyi doldurmasın: sadece bu videoya ait
      // olanlar; hiç yoksa ve klasörde az altyazı varsa hepsi
      const nearby = (info && info.nearby) || [];
      const own = nearby.filter(n => n.match);
      for (const n of (own.length || nearby.length > 8 ? own : nearby)) {
        if (n.path === this.subtitle) continue;
        opts.push({ value: 'f:' + n.path, kind: 'file', path: n.path, label: `${n.name}${n.match ? '' : ' (klasörde)'}`, match: n.match });
      }
      for (const t of (info && info.subtitles) || []) {
        if (!t.supported) continue;
        opts.push({ value: 't:' + t.index, kind: 'track', index: t.index, label: `Videonun içinde: ${this.trackLabel(t, 'sub')}`, lang: t.lang, forced: t.forced });
      }
      this.subOptions = opts;
      // Otomatik seçim (elle seçilmediyse): aynı adlı dosya > gömülü Türkçe > hiçbiri
      let pick = this.subtitle ? 'f:' + this.subtitle : '';
      let auto = false;
      if (!pick && Settings.data.autoSubtitle !== false) {
        const file = opts.find(o => o.kind === 'file' && o.match);
        const trTrack = opts.find(o => o.kind === 'track' && /^(tur|tr)$/i.test(o.lang) && !o.forced);
        const chosen = file || trTrack;
        if (chosen) { pick = chosen.value; auto = true; }
      }
      this.renderSubSelect(pick, auto);
    },
    renderSubSelect(value, auto = false) {
      const sel = $('#local-sub-select');
      sel.innerHTML = this.subOptions.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}${o.value === value && auto ? ' ✓ otomatik bulundu' : ''}</option>`).join('');
      sel.value = value;
      this.syncPick();
    },
    syncPick() {
      $('#pick-sub').classList.toggle('is-set', !!$('#local-sub-select').value);
      this.renderPlan();
    },
    /** Seçilen altyazı → sunucuya gidecek alanlar */
    subtitleChoice() {
      const opt = this.subOptions.find(o => o.value === $('#local-sub-select').value);
      if (!opt || !opt.kind) return {};
      return opt.kind === 'file' ? { subtitleUrl: opt.path } : { subtitleTrack: opt.index };
    },
    async cast({ resume = false } = {}) {
      if (!this.video) return;
      const statusEl = $('#local-status');
      const startAt = parseStart($('#local-start').value);
      if (startAt === null) {
        reveal($('#local-start')).focus();
        return setStatus(statusEl, 'error', { title: 'Başlangıç dakikası anlaşılamadı.', hint: 'Dakika olarak (45) veya saat:dakika (1:20) biçiminde yazın; baştan başlatmak için boş bırakın.' });
      }
      const dur = (this.info && this.info.duration) || 0;
      if (dur && startAt >= dur) {
        reveal($('#local-start')).focus();
        return setStatus(statusEl, 'error', { title: `Film ${fmtDuration(dur)} uzunluğunda; ${fmtDuration(startAt)} filmin sonundan sonra.`, hint: '"1:20" 1 saat 20 dakika demektir; dakika:saniye için "0:01:20" yazın ya da çubuğu kaydırın.' });
      }
      const delayRaw = $('#local-sub-delay').value.trim().replace(',', '.').replace('−', '-');
      const subDelay = delayRaw ? Number(delayRaw) : 0;
      if (!Number.isFinite(subDelay) || Math.abs(subDelay) > 600) {
        reveal($('#local-sub-delay')).focus();
        return setStatus(statusEl, 'error', { title: 'Altyazı kayması anlaşılamadı.', hint: 'Saniye olarak yazın: altyazı geç kalıyorsa eksi (−1,5), erken geliyorsa artı (2).' });
      }
      const audioDelay = this.audioDelay();
      if (audioDelay === null) {
        reveal($('#local-audio-delay')).focus();
        return setStatus(statusEl, 'error', { title: 'Ses kayması anlaşılamadı.', hint: 'Saniye olarak yazın (en fazla ±10): ses geç geliyorsa eksi (−0,5), erken geliyorsa artı (0,5).' });
      }
      const sub = this.subtitleChoice();
      const extra = { ...sub, subSize: $('#local-sub-size').value, subStyle: $('#local-sub-style').value };
      if ($('#local-dialog').checked) extra.dialogBoost = true;
      if ($('#local-crop').value) extra.crop = $('#local-crop').value;
      // Geçmişten / "İzlemeye devam et"ten açılınca: kayıtlı konum sunucuda bulunur
      if (resume && !startAt) extra.resume = true;
      // Eksi = altyazı daha erken görünür (geç kalan altyazı için), artı = daha geç (sunucuyla aynı yön)
      if (subDelay) extra.subDelay = subDelay;
      if (audioDelay) extra.audioDelay = audioDelay;
      if (this.info && this.info.audio.length > 1) extra.audioIndex = Number($('#local-audio').value);
      // Altyazı görüntüye yazılacaksa veya ses dili seçildiyse FFmpeg şart
      // Doğrudan / kopyalama / dönüştürme kararını sunucu verir (Ayarlar › Bilgisayardaki dosyalar)
      const useFfmpeg = !!(sub.subtitleUrl || sub.subtitleTrack !== undefined || extra.audioIndex !== undefined) || Settings.localMode() !== 'direct';
      await castVideo({
        videoUrl: this.video, subtitleUrl: sub.subtitleUrl, title: baseName(this.video), useFfmpeg, startAt,
        duration: (this.info && this.info.duration) || 0, streamType: 'file', extra,
        statusEl, button: $('#btn-cast-local'),
        busyLabel: sub.subtitleTrack !== undefined ? 'Altyazı hazırlanıyor…' : 'Başlatılıyor…',
        history: { kind: 'local', title: baseName(this.video), url: this.video, subtitle: sub.subtitleUrl || '' }
      });
    }
  };

  // ── Telefondan / bu cihazdan dosya yükleyip TV'de açma ──
  const Upload = {
    xhr: null,
    init() {
      const input = $('#upload-input'), drop = $('#upload-drop');
      input.addEventListener('change', () => { const files = [...input.files]; input.value = ''; this.sendMany(files); });
      ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
      ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
      drop.addEventListener('drop', (e) => this.sendMany([...e.dataTransfer.files]));
      $('#slideshow').addEventListener('click', (e) => {
        const b = e.target.closest('[data-slide]'); if (!b) return;
        let action = b.dataset.slide;
        if (action === 'pause' && SlideUI.state.paused) action = 'resume';
        SlideUI.control(action);
      });
      $('#btn-upload-cancel').addEventListener('click', () => { if (this.xhr) this.xhr.abort(); });
    },
    /**
     * Seçilen dosyalar: tek dosya → TV'de aç; birden fazla fotoğraf → sırayla yükle, slayt gösterisi başlat.
     * Fotoğraf dışı dosyalar çoklu seçimde tek tek yüklenip sadece ilki açılır.
     */
    async sendMany(files) {
      if (!files.length) return;
      const images = files.filter(f => /^image\//.test(f.type) || /\.(jpe?g|png|gif|bmp|webp)$/i.test(f.name));
      if (files.length === 1 || images.length < 2) return this.send(files[0]);
      const statusEl = $('#upload-status');
      const uploaded = [];
      for (let i = 0; i < images.length; i++) {
        const f = await this.send(images[i], { autoPlay: false, label: `${i + 1}/${images.length} · ${images[i].name}` });
        if (f) uploaded.push(f.fileName);
        else if (!this.lastFailed) break; // iptal edildi
      }
      if (uploaded.length < 2) { if (uploaded.length) this.play({ fileName: uploaded[0], name: images[0].name, kind: 'image' }); return; }
      try {
        const data = await api('/api/slideshow', {
          method: 'POST', label: 'Slayt gösterisi',
          body: { files: uploaded, seconds: Number($('#slide-seconds').value), shuffle: $('#slide-shuffle').checked, loop: $('#slide-loop').checked, tvIp: Settings.tvIp() || undefined }
        });
        SlideUI.sync(data.slideshow);
        setStatus(statusEl, 'success', { title: `Slayt gösterisi başladı: ${uploaded.length} fotoğraf`, text: images.length > uploaded.length ? `${images.length - uploaded.length} fotoğraf yüklenemedi.` : '' });
      } catch (err) { showError(statusEl, err, 'Slayt gösterisi başlatılamadı'); }
    },
    send(file, { autoPlay = true, label = '' } = {}) {
      return new Promise((resolve) => this._send(file, { autoPlay, label, resolve }));
    },
    _send(file, { autoPlay, label, resolve }) {
      const statusEl = $('#upload-status');
      this.lastFailed = false;
      if (file.size > 4 * 1024 ** 3) { this.lastFailed = true; resolve(null); return setStatus(statusEl, 'error', { title: 'Dosya çok büyük (en fazla 4 GB).' }); }
      setStatus(statusEl, null);
      $('#upload-drop').classList.add('is-disabled');
      $('#upload-progress').hidden = false;
      $('#upload-name').textContent = label || file.name;
      const startedAt = Date.now();
      const update = (loaded) => {
        const pct = file.size ? Math.min(100, (loaded / file.size) * 100) : 0;
        $('#upload-bar').style.width = `${pct.toFixed(1)}%`;
        $('#upload-pct').textContent = `%${pct.toFixed(0)}`;
        const secs = (Date.now() - startedAt) / 1000;
        const speed = secs > 1 ? ` · ${(loaded / 1048576 / secs).toFixed(1)} MB/s` : '';
        $('#upload-size').textContent = `${fmtMB(loaded)} / ${fmtMB(file.size)}${speed}`;
      };
      update(0);

      const xhr = new XMLHttpRequest();
      this.xhr = xhr;
      xhr.open('POST', `/api/upload?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => update(e.loaded);
      const done = () => { this.xhr = null; $('#upload-drop').classList.remove('is-disabled'); $('#upload-progress').hidden = true; };
      xhr.onerror = () => { done(); this.lastFailed = true; resolve(null); showError(statusEl, new ApiError({ message: 'Yükleme sırasında bağlantı koptu.', hint: 'Telefon ve bilgisayar aynı Wi-Fi ağında mı? Tekrar deneyin.', code: 'UPLOAD_NETWORK' })); };
      xhr.onabort = () => { done(); resolve(null); setStatus(statusEl, 'info', { title: 'Yükleme iptal edildi.' }); };
      xhr.onload = async () => {
        done();
        let data = null; try { data = JSON.parse(xhr.responseText); } catch { }
        if (xhr.status >= 400 || !data || !data.success) {
          const err = new ApiError({ message: (data && data.error) || `Yükleme başarısız (HTTP ${xhr.status}).`, hint: data && data.hint, code: data && data.code });
          LogStore.add('error', `Yükleme: ${err.message}`, { hint: err.hint });
          this.lastFailed = true;
          resolve(null);
          return showError(statusEl, err);
        }
        LogStore.add('success', `Yüklendi: ${file.name}`);
        if (autoPlay) await this.play(data.file);
        resolve(data.file);
      };
      xhr.send(file);
    },
    async play(f) {
      const statusEl = $('#upload-status');
      const title = f.name.replace(/\.[^.]+$/, '');
      if (f.kind === 'video') {
        // Telefon videoları sıkça HEVC'dir (eski kutular çözemez) → her zaman FFmpeg ile dönüştür
        await castVideo({ videoUrl: f.path, title, useFfmpeg: true, statusEl, button: null, history: { kind: 'local', title, url: f.path } });
        return;
      }
      try {
        const { url } = await api(`/api/upload/url?file=${encodeURIComponent(f.fileName)}`, { label: 'Dosya adresi' });
        const endpoint = f.kind === 'image' ? '/api/cast/image' : '/api/cast/music';
        await api(endpoint, { method: 'POST', body: { url, title, tvIp: Settings.tvIp() || undefined }, label: f.kind === 'image' ? 'Fotoğraf gönderme' : 'Müzik gönderme' });
        setStatus(statusEl, 'success', {
          title: `${f.kind === 'image' ? 'Fotoğraf' : 'Müzik'} TV'ye gönderildi: ${title}`,
          actions: [{ label: 'Başka dosya seç', run: () => $('#upload-input').click() }]
        });
        History.add({ kind: f.kind === 'image' ? 'image' : 'music', title, url });
      } catch (err) {
        showError(statusEl, err, 'Gönderilemedi');
      }
    }
  };

  const FileBrowser = {
    target: 'video', dir: '', items: [],
    init() {
      $('#btn-modal-up').addEventListener('click', () => this.up());
      $('#file-filter').addEventListener('input', () => this.renderItems());
      $('#crumbs').addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        b.dataset.path ? this.load(b.dataset.path) : this.drives();
      });
      $('#modal-file-list').addEventListener('click', (e) => {
        const b = e.target.closest('.file'); if (!b || b.disabled) return;
        const item = this.items[Number(b.dataset.i)];
        if (item.type === 'drive' || item.type === 'directory') return this.load(item.path);
        if (this.target === 'video') Local.setVideo(item.path); else Local.setSubtitle(item.path);
        store.set('sungate_last_dir', this.dir);
        Modal.close('#file-browser-modal');
      });
    },
    open(target) {
      this.target = target;
      $('#file-browser-title').textContent = target === 'video' ? 'Video dosyası seç' : 'Altyazı dosyası seç';
      $('#file-filter').value = '';
      Modal.open('#file-browser-modal');
      const last = this.dir || store.get('sungate_last_dir', '');
      last ? this.load(last, true) : this.drives();
    },
    msg(html) { $('#modal-file-list').innerHTML = `<li class="files__msg">${html}</li>`; },
    async drives() {
      this.dir = ''; this.renderCrumbs();
      this.msg('Sürücüler aranıyor…');
      try {
        const data = await api('/api/drives', { label: 'Sürücü listesi' });
        this.items = data.drives.map(d => ({ type: 'drive', name: `Yerel Disk (${d.replace(/\\$/, '')})`, path: d }));
        this.renderItems();
      } catch (err) { this.error(err); }
    },
    async load(dir, fallbackToDrives = false) {
      this.msg('Yükleniyor…');
      try {
        const data = await api(`/api/files?dir=${encodeURIComponent(dir)}`, { label: 'Klasör okuma', quiet: fallbackToDrives });
        this.dir = dir; this.items = data.files; $('#file-filter').value = '';
        this.renderCrumbs(); this.renderItems();
      } catch (err) {
        if (fallbackToDrives) { store.set('sungate_last_dir', ''); return this.drives(); }
        this.error(err);
      }
    },
    error(err) {
      const li = document.createElement('li');
      li.className = 'status'; li.style.margin = '12px';
      $('#modal-file-list').replaceChildren(li);
      showError(li, err);
    },
    up() {
      if (!this.dir) return;
      const trimmed = this.dir.replace(/[\\/]+$/, '');
      if (/^[a-z]:$/i.test(trimmed)) return this.drives();       // C:\ → Bu Bilgisayar
      const parent = trimmed.slice(0, trimmed.lastIndexOf('\\'));
      this.load(/^[a-z]:$/i.test(parent) ? parent + '\\' : parent); // C:\Users → C:\
    },
    renderCrumbs() {
      const c = $('#crumbs');
      if (!this.dir) { c.innerHTML = '<button type="button">Bu Bilgisayar</button>'; $('#btn-modal-up').disabled = true; return; }
      $('#btn-modal-up').disabled = false;
      const parts = this.dir.replace(/[\\/]+$/, '').split('\\');
      let acc = '';
      c.innerHTML = '<button type="button">Bu Bilgisayar</button>' + parts.map((p, i) => {
        acc += (i === 0 ? p + '\\' : (i > 1 ? '\\' : '') + p);
        return `<span>›</span><button type="button" data-path="${escapeHtml(acc)}">${escapeHtml(p)}</button>`;
      }).join('');
    },
    renderItems() {
      const q = $('#file-filter').value.trim().toLocaleLowerCase('tr');
      const list = $('#modal-file-list');
      const visible = this.items.map((it, i) => ({ ...it, i })).filter(it => !q || it.name.toLocaleLowerCase('tr').includes(q));
      if (!visible.length) return this.msg(q ? 'Eşleşen öğe yok.' : 'Bu klasörde video, altyazı veya alt klasör yok.');
      const ICON = { drive: 'drive', directory: 'folder', video: 'film', subtitle: 'sub' };
      list.innerHTML = visible.map(it => {
        const selectable = it.type === 'drive' || it.type === 'directory' || it.type === this.target;
        return `<li><button class="file" type="button" data-i="${it.i}" data-type="${it.type}" ${selectable ? '' : 'disabled'}>
          ${icon(ICON[it.type] || 'folder')}<span class="file__name">${escapeHtml(it.name)}</span>
          ${it.ext ? `<span class="file__ext">${escapeHtml(it.ext.slice(1))}</span>` : ''}
        </button></li>`;
      }).join('');
    }
  };

  // ════════════════════════════════════════════════════════════
  // 11. Torrent + film kataloğu
  // ════════════════════════════════════════════════════════════
  const Torrent = {
    input: $('#torrent-magnet'),
    pollTimer: null,
    init() {
      this.input.addEventListener('input', () => this.update());
      this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('#btn-cast-torrent').disabled) this.start(); });
      $('#btn-clear-torrent').addEventListener('click', () => { this.input.value = ''; this.update(); this.input.focus(); });
      $('#btn-cast-torrent').addEventListener('click', () => this.start());
      this.update();
    },
    update() {
      const v = this.input.value.trim();
      $('#btn-clear-torrent').hidden = !v;
      $('#btn-cast-torrent').disabled = !v;
    },
    async start() {
      const magnet = this.input.value.trim();
      const statusEl = $('#torrent-status');
      if (!/^magnet:\?/i.test(magnet)) {
        return setStatus(statusEl, 'warn', { title: 'Bu bir magnet linki değil.', hint: 'Link "magnet:?xt=urn:btih:" ile başlamalı.' });
      }
      clearInterval(this.pollTimer);
      $('#torrent-progress-card').hidden = true;
      const restore = busy($('#btn-cast-torrent'), 'Hazırlanıyor…');
      setStatus(statusEl, 'loading', { title: 'Torrent bilgisi alınıyor', text: 'Paylaşan kişilere bağlanılıyor; en fazla 30 saniye sürer.', startedAt: Date.now() });
      try {
        const start = await api('/api/torrent/start', { method: 'POST', body: { magnet }, timeout: 45000, label: 'Torrent başlatma' });
        const { infoHash, title, length } = start.metadata;
        $('#torrent-title').textContent = title;
        $('#torrent-downloaded').textContent = `0 / ${fmtMB(length)}`;
        $('#torrent-progress-card').hidden = false;
        restore();
        const streamUrl = `${location.protocol}//${location.host}/api/torrent/stream/${infoHash}`;
        const ok = await castVideo({
          videoUrl: streamUrl, title, useFfmpeg: false,
          statusEl, button: $('#btn-cast-torrent'),
          history: { kind: 'torrent', title, url: magnet }
        });
        if (ok) { this.poll(); this.pollTimer = setInterval(() => { if (!document.hidden) this.poll(); }, 1500); }
      } catch (err) {
        restore();
        showError(statusEl, err, 'Torrent başlatılamadı');
      }
    },
    async poll() {
      try {
        const data = await api('/api/torrent/status', { quiet: true });
        const s = data.status;
        if (!s) { clearInterval(this.pollTimer); return; }
        const pct = s.length ? Math.min(100, (s.downloaded / s.length) * 100) : 0;
        $('#torrent-speed').textContent = `${(s.downloadSpeed / 1048576).toFixed(1)} MB/s`;
        $('#torrent-progress').style.width = `${pct.toFixed(1)}%`;
        $('#torrent-downloaded').textContent = `${fmtMB(s.downloaded)} / ${fmtMB(s.length)} · %${pct.toFixed(0)}`;
        $('#torrent-peers').textContent = `${s.peers} bağlantı`;
      } catch { /* sağlık kontrolü sunucu durumunu gösterir */ }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 12. Geçmiş
  // ════════════════════════════════════════════════════════════
  const History = {
    KEY: 'sungate_history_v2',
    KIND: { url: ['send', 'Web linki'], local: ['folder', 'Yerel dosya'], live: ['satellite', 'Canlı yayın'], torrent: ['magnet', 'Torrent'], music: ['music', 'Müzik'], image: ['image', 'Resim'], m3u: ['list', 'M3U listesi'] },
    items() { return store.get(this.KEY, []); },
    save(items) { store.set(this.KEY, items.slice(0, 20)); },
    migrate() {
      // Eski sürüm başlık ve linki ters kaydediyordu; düzeltip yeni anahtara taşı
      const old = store.get('sungate_history', null);
      if (!Array.isArray(old) || store.get(this.KEY, null)) return;
      const looksLikeSource = (s) => isHttpUrl(s) || isLocalPath(s);
      const fixed = old.map(o => {
        const [url, title] = looksLikeSource(o.title) && !looksLikeSource(o.url) ? [o.title, o.url] : [o.url, o.title];
        return { kind: isLocalPath(url) ? 'local' : 'url', title: title || baseName(url), url, date: o.date || new Date().toISOString() };
      }).filter(o => o.url);
      this.save(fixed);
      try { localStorage.removeItem('sungate_history'); } catch { }
    },
    add(entry) {
      const items = this.items().filter(i => !(i.url === entry.url && i.kind === entry.kind));
      items.unshift({ ...entry, date: new Date().toISOString() });
      this.save(items);
      if (!$('#view-history').hidden) this.render();
    },
    remove(index) { const items = this.items(); items.splice(index, 1); this.save(items); this.render(); },
    render() {
      const items = this.items();
      $('#history-empty').hidden = items.length > 0;
      $('#btn-clear-history').hidden = !items.length;
      $('#history-list').innerHTML = items.map((it, i) => {
        const [ic, label] = this.KIND[it.kind] || this.KIND.url;
        return `<li class="list__item" data-i="${i}">
          <span class="list__icon">${icon(ic)}</span>
          <span class="list__name">${escapeHtml(it.title)}<span class="list__sub">${escapeHtml(label)} · ${escapeHtml(fmtAgo(it.date))}</span></span>
          <span class="list__actions">
            <button class="btn btn--secondary btn--sm" data-act="play" type="button">${icon('play')}Oynat</button>
            <button class="icon-btn icon-btn--sm" data-act="del" type="button" title="Geçmişten sil">${icon('trash')}</button>
          </span>
        </li>`;
      }).join('');
    },
    init() {
      this.migrate();
      $('#btn-clear-history').addEventListener('click', () => { this.save([]); this.render(); toast('info', 'Geçmiş temizlendi'); });
      $('#history-list').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]'); if (!btn) return;
        const i = Number(btn.closest('[data-i]').dataset.i);
        if (btn.dataset.act === 'del') return this.remove(i);
        this.replay(this.items()[i]);
      });
    },
    replay(it) {
      if (!it) return;
      switch (it.kind) {
        case 'local':
          Local.setVideo(it.url); Local.setSubtitle(it.subtitle || ''); showView('local'); Local.cast({ resume: true }); break;
        case 'torrent':
          Torrent.input.value = it.url; Torrent.update(); showView('torrent'); Torrent.start(); break;
        case 'music': case 'image': case 'm3u':
          showView('send'); $('#extra-box').open = true;
          $(`#extra-type [data-type="${it.kind}"]`).click();
          $('#extra-media-url').value = it.url; $('#extra-media-title').value = it.title; Extra.send(); break;
        default:
          Send.input.value = it.url; Send.update(); showView('send');
          if (it.kind === 'live') castVideo({ videoUrl: it.url, title: it.title, useFfmpeg: true, statusEl: $('#send-status'), button: Send.btn, history: it });
          else Send.cast({ resume: true });
      }
    }
  };

  // ════════════════════════════════════════════════════════════
  // 13. Eklenti (yer imi)
  // ════════════════════════════════════════════════════════════
  function setupBookmarklet() {
    const serverUrl = location.origin;
    const btn = $('#bookmarklet-btn');
    // Yer imi kodundaki tek tırnaklı dizeye güvenle koymak için
    const bm = (x) => String(x).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const code = (key) => `javascript:(function(){var s='${serverUrl}';var u=location.href;var f=[].slice.call(document.querySelectorAll('iframe')).map(function(x){return x.src}).filter(function(x){return x&&x.indexOf('http')===0&&x.indexOf('google')<0&&x.indexOf('disqus')<0});if(f.length)u=f[0];var t=document.createElement('div');t.style.cssText='position:fixed;top:20px;right:20px;z-index:2147483647;background:#181b22;color:#e9ebf0;border-left:4px solid #ff8a3d;padding:14px 18px;border-radius:10px;font:14px sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5);max-width:360px';t.textContent='${bm(t("SunGate: TV'ye gönderiliyor…"))}';document.body.appendChild(t);fetch(s+'/api/cast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({videoUrl:u,title:document.title,useFfmpeg:true,key:'${bm(key)}'})}).then(function(r){return r.json()}).then(function(d){t.style.borderLeftColor=d.success?'#3ecf8e':'#f0645c';t.textContent=d.success?'✓ ${bm(t("TV'de oynatılıyor"))}':'✕ '+d.error+(d.hint?' — '+d.hint:'');setTimeout(function(){t.remove()},d.success?4000:9000)}).catch(function(){t.style.borderLeftColor='#f0645c';t.textContent='✕ ${bm(t('SunGate sunucusuna ulaşılamadı. Baslat.bat açık mı?'))}';setTimeout(function(){t.remove()},7000)})})();`;
    // Chrome/Edge eklentisi: klasör yolu sunucudan (proje nerede kuruluysa)
    api('/api/extension/info', { quiet: true }).then((d) => { $('#ext-dir').textContent = d.dir; btn.href = code(d.castKey); }).catch(() => { });
    $('#ext-dir-copy').addEventListener('click', async () => {
      toast((await copyText($('#ext-dir').textContent)) ? 'success' : 'error', 'Klasör yolu kopyalandı', { text: 'Klasör seçme penceresinin adres çubuğuna yapıştırın.' });
    });
    $$('#view-extension [data-copy]').forEach(b => b.addEventListener('click', async () => {
      toast((await copyText(b.dataset.copy)) ? 'success' : 'error', 'Kopyalandı', { text: 'Yeni sekmenin adres çubuğuna yapıştırıp Enter\'a basın.' });
    }));
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      toast('info', 'Bu düğmeye tıklamayın, sürükleyin', { text: 'Düğmeyi tutup tarayıcının yer imleri çubuğuna bırakın.' });
    });
  }

  // ════════════════════════════════════════════════════════════
  // 14. Kumanda + "şu an oynatılıyor"
  // ════════════════════════════════════════════════════════════
  const NowPlaying = {
    current: null, timer: null, stoppedAt: 0,
    // Sunucudan en son alınan oynatmanın kimliği (başlama zamanı). Başka bir cihaz (telefon,
    // zamanlı yayın) yeni bir şey açınca kimlik değişir ve bu ekran da güncellenir.
    syncedAt: null,
    // Konum tahmini: sunucunun bildirdiği konum + o andan beri geçen süre (cihaz saatleri farklı olabilir)
    posBase: 0, posAt: 0,
    /** Sunucudaki "sonraki bölüm geri sayımı" (varsa) */
    setAutoNext(an) {
      if (!this.current) return;
      this.current.autoNext = an ? { ...an, at: Date.now() + an.inSec * 1000 } : null;
      this.renderMeta();
    },
    /** Videonun yaklaşık konumu (sn) */
    position() {
      if (!this.current) return 0;
      return this.posBase + (this.current.isPlaying !== false ? (Date.now() - this.posAt) / 1000 : 0);
    },
    set(pb) {
      this.current = pb && pb.title ? { ...pb } : null;
      // Geri sayım sürerken gelen oynatma: kalan saniyeden bitiş anı (yoksa 'NaN sn' yazıyordu)
      const an0 = this.current && this.current.autoNext;
      if (an0 && an0.at === undefined) this.current.autoNext = { ...an0, at: Date.now() + (Number(an0.inSec) || 0) * 1000 };
      // positionSec sadece sunucudan gelen oynatma bilgisinde bulunur (yerel kanal gezme onu içermez)
      if (pb && pb.positionSec !== undefined) this.syncedAt = pb.startedAt;
      this.posBase = this.current ? Number(this.current.positionSec ?? this.current.startOffset) || 0 : 0;
      this.posAt = Date.now();
      if (this.current) this.stoppedAt = 0;
      // Canlı yayınsa "Kaydet" düğmesi görünür
      if (typeof Record !== 'undefined') { Record.recordable = !!(this.current && this.current.recordable); Record.render(); }
      this.render();
      clearInterval(this.timer);
      if (this.current) this.timer = setInterval(() => this.renderMeta(), 1000);
      $('#remote-fab').classList.toggle('is-live', !!(this.current && this.current.isPlaying !== false));
    },
    setPlaying(isPlaying) {
      if (!this.current) return;
      // Sayaç duraklatılırken dursun, devam edince kaldığı yerden saysın
      this.posBase = this.position();
      this.posAt = Date.now();
      this.current.isPlaying = isPlaying;
      this.render();
    },
    render() {
      const box = $('#now-playing');
      const pp = $('#rc-playpause use');
      // "Dakikaya git" sadece canlı olmayan videolarda (film, dosya, YouTube) anlamlı
      $('#seek-box').hidden = !(this.current && this.current.seekable);
      // Film parça parça (VOD) gidiyorsa TV'nin kendi kumandasıyla sarması da konuma yansır
      $('#seek-pos').title = this.current && this.current.vodId
        ? 'Yaklaşık konum. TV\'nin kendi kumandasıyla sarma ve duraklatma da hesaba katılır.'
        : 'Yaklaşık konum. TV\'nin kendi kumandasıyla yapılan duraklatma ve sarma buraya yansımaz.';
      NextEpisode.check(this.current);
      Tracks.check(this.current);
      SubSyncUI.render(this.current);
      Scenes.check(this.current);
      Transcript.check(this.current);
      PhoneListen.check(this.current);
      Sleep.render(); // "Bu bölüm bitince" düğmesi sonu belli video oynarken görünür
      if (!$('#view-home').hidden) Home.renderNow();
      if (!this.current) {
        box.dataset.state = 'idle';
        $('#now-label').textContent = 'Şu an bir şey oynatılmıyor';
        $('#now-title').textContent = '—';
        $('#now-meta').textContent = 'Kumanda yine de TV\'yi kontrol eder.';
        pp.setAttribute('href', '#i-play');
        return;
      }
      const playing = this.current.isPlaying !== false;
      box.dataset.state = playing ? 'playing' : 'paused';
      $('#now-label').textContent = playing ? 'Oynatılıyor' : this.current.tvAway ? t('Duraklatıldı · TV kapalı görünüyor') : 'Duraklatıldı';
      $('#now-title').textContent = this.current.title;
      $('#now-title').title = this.current.title;
      pp.setAttribute('href', playing ? '#i-pause' : '#i-play');
      this.renderMeta();
    },
    renderMeta() {
      if (!this.current) return;
      if (!$('#view-home').hidden) Home.renderNow();
      const ip = this.current.tvIp && this.current.tvIp !== '255.255.255.255' ? this.current.tvIp : 'tüm ağ';
      const since = this.current.startedAt ? ` · ${fmtDuration((Date.now() - this.current.startedAt) / 1000)} önce başladı` : '';
      $('#now-meta').textContent = `${ip}${since}`;
      const an = this.current.autoNext;
      $('#autonext').hidden = !an;
      if (an) {
        const left = Math.max(0, Math.ceil((an.at - Date.now()) / 1000));
        $('#autonext-text').textContent = an.queue ? `⏭ ${left} sn sonra sıradaki: ${an.name}` : `⏭ ${left} sn sonra: ${an.name.replace(/\.[^.]+$/, '')}`;
      }
      // Intro'nun içindeyken "Introyu atla" (otomatik atlama kapalıysa ya da beklerken)
      const intro = this.current.intro;
      const posNow = this.position();
      const inIntro = !!(intro && this.current.seekable && !Seek.busy && posNow >= intro.start - 1 && posNow < intro.end - 3);
      $('#skip-intro').hidden = !inIntro;
      if (inIntro) $('#skip-intro').textContent = `⏭ Introyu atla (${fmtDuration(intro.end - posNow)})`;
      if (this.current.seekable && !Seek.busy) {
        const total = this.current.duration ? ` / ${fmtDuration(this.current.duration)}` : '';
        const pos = this.current.duration ? Math.min(this.position(), this.current.duration) : this.position();
        const inCredits = this.current.credits && pos >= this.current.credits && pos < this.current.duration;
        const ch = Chapters.at(pos);
        $('#seek-pos').textContent = `≈ ${fmtDuration(pos)}${total} · ${pos >= this.current.duration && this.current.duration ? 'bitti' : inCredits ? 'kapanış jeneriği' : ch ? ch.title : 'yaklaşık konum'}`;
      }
      Chapters.render(this.current);
    }
  };

  // ── Oynarken bölümler (film dosyasındaki ya da YouTube videosundaki): ⏮ [liste] ⏭ ──
  const Chapters = {
    forKey: null,
    list() { const c = NowPlaying.current; return (c && c.seekable && Array.isArray(c.chapters)) ? c.chapters : []; },
    /** Konumun içinde olduğu bölüm (yoksa null) */
    at(pos) { let cur = null; for (const c of this.list()) if (c.start <= pos + 1) cur = c; return cur; },
    init() {
      $('#now-chapter').addEventListener('change', (e) => {
        const v = e.target.value;
        if (v !== '') Seek.go(Number(v));
      });
      $('#chapter-prev').addEventListener('click', () => {
        const list = this.list(), pos = NowPlaying.position();
        const i = list.lastIndexOf(this.at(pos));
        if (i < 0) return Seek.go(0);
        // Bölümün ilk 5 sn'sindeyse bir öncekine, değilse bu bölümün başına (müzik çalarlardaki gibi)
        const target = pos - list[i].start > 5 || i === 0 ? list[i] : list[i - 1];
        Seek.go(target.start);
      });
      $('#chapter-next').addEventListener('click', () => {
        const pos = NowPlaying.position();
        const next = this.list().find(c => c.start > pos + 1);
        if (next) Seek.go(next.start);
      });
    },
    render(pb) {
      const list = this.list();
      $('#now-chapters').hidden = !list.length;
      if (!list.length) { this.forKey = null; return; }
      const sel = $('#now-chapter');
      const key = `${pb.startedAt}|${list.length}`;
      if (key !== this.forKey) {
        this.forKey = key;
        sel.innerHTML = list.map((c, i) => `<option value="${c.start}">${i + 1}. ${escapeHtml(c.title)} · ${escapeHtml(fmtDuration(c.start))}</option>`).join('');
      }
      const pos = NowPlaying.position();
      const cur = this.at(pos);
      if (document.activeElement !== sel) sel.value = cur ? String(cur.start) : String(list[0].start);
      $('#chapter-next').disabled = Seek.busy || !list.some(c => c.start > pos + 1);
      $('#chapter-prev').disabled = Seek.busy;
    }
  };

  // ── Cihaz testi: TV'de test videoları açılır, kullanıcı görüntü geldi mi der (Ayarlar) ──
  const DevTest = {
    tests: [], profile: null, run: null,
    init() {
      $('#devtest-start').addEventListener('click', () => this.start());
      $('#devtest-yes').addEventListener('click', () => this.answer(true));
      $('#devtest-no').addEventListener('click', () => this.answer(false));
      $('#devtest-again').addEventListener('click', () => this.playCurrent());
      $('#devtest-cancel').addEventListener('click', () => this.finish(null));
      $('#devtest-reset').addEventListener('click', async () => {
        try { this.apply(await api('/api/profile', { method: 'DELETE', label: 'Cihaz testi sonucunu silme' })); toast('info', 'Cihaz testi sonucu silindi', { text: 'Varsayılan (güvenli) kurallar kullanılıyor.' }); }
        catch (err) { toast('error', 'Silinemedi', { text: err.message }); }
      });
      $('#btn-settings').addEventListener('click', () => this.load());
      this.load();
    },
    async load() {
      try { this.apply(await api('/api/profile', { label: 'Cihaz testi', quiet: true })); } catch { /* bölüm eski haliyle kalır */ }
    },
    apply(data) {
      if (!data) return;
      if (Array.isArray(data.tests)) this.tests = data.tests;
      this.profile = data.profile || null;
      this.renderState();
    },
    renderState() {
      const p = this.profile;
      $('#devtest-reset').hidden = !p;
      $('.btn__label', $('#devtest-start')).textContent = p ? 'Yeniden test et' : 'Testi başlat';
      if (!p) { $('#devtest-state').textContent = 'Henüz test edilmedi: H.265 ve 60 karelik videolar dönüştürülerek gönderiliyor.'; return; }
      const names = (ok) => this.tests.filter(x => !x.control && p.results[x.id] === ok).map(x => t(x.label)).join(', ');
      const yes = names(true), no = names(false);
      const when = p.testedAt ? new Date(p.testedAt).toLocaleDateString(document.documentElement.lang || undefined) : '';
      $('#devtest-state').textContent = [
        when ? t('Son test: {0}.', when) : '',
        yes ? t("TV'nin açtıkları (dönüştürülmeden gider): {0}.", yes) : t('Yeni bir biçim açılmadı.'),
        no ? t('Açmadıkları (dönüştürülür): {0}.', no) : ''
      ].filter(Boolean).join(' ');
    },
    start() {
      if (!this.tests.length) return toast('error', 'Test listesi alınamadı', { text: 'Sayfayı yenileyip tekrar deneyin.' });
      this.run = { i: 0, results: {} };
      $('#devtest-step').hidden = false;
      $('#devtest-start').disabled = true;
      this.playCurrent();
    },
    async playCurrent() {
      const run = this.run;
      if (!run) return;
      const test = this.tests[run.i];
      $('#devtest-count').textContent = `Test ${run.i + 1} / ${this.tests.length}`;
      $('#devtest-title').textContent = `${t(test.label)} · ${t(test.detail)}`;
      $('#devtest-q').textContent = 'TV\'de açılıyor… (ilk seferde test videosu birkaç saniyede hazırlanır)';
      ['#devtest-yes', '#devtest-no', '#devtest-again'].forEach(s => { $(s).disabled = true; });
      try {
        await api('/api/profile/play', { method: 'POST', body: { id: test.id, tvIp: Settings.tvIp() || undefined }, timeout: 150000, label: 'Test videosunu açma' });
        if (this.run !== run) return;
        $('#devtest-q').textContent = `TV'de renkli çubuklar, "SUNGATE TEST ${run.i + 1}/${this.tests.length}" yazısı ve bip sesi takılmadan geliyor mu? Video 12 saniye sürer; açılması 10 saniyeyi bulabilir.`;
      } catch (err) {
        if (this.run !== run) return;
        $('#devtest-q').textContent = `Test videosu gönderilemedi: ${err.message}`;
      } finally {
        if (this.run === run) ['#devtest-yes', '#devtest-no', '#devtest-again'].forEach(s => { $(s).disabled = false; });
      }
    },
    answer(ok) {
      const run = this.run;
      if (!run) return;
      const test = this.tests[run.i];
      run.results[test.id] = ok;
      // Kontrol videosu bile açılmadıysa sorun biçimde değil bağlantıdadır: sonuç kaydedilmez
      if (test.control && !ok) {
        this.finish(null);
        toast('warn', 'TV, kesin açtığı videoyu da göstermedi', { text: 'Sorun biçimde değil, bağlantıda görünüyor. Ayarlar\'daki TV adresini kontrol edip normal bir videoyla deneyin; sonra testi yeniden başlatın.' });
        return;
      }
      run.i++;
      if (run.i < this.tests.length) return this.playCurrent();
      this.finish(run.results);
    },
    async finish(results) {
      this.run = null;
      $('#devtest-step').hidden = true;
      $('#devtest-start').disabled = false;
      if (!results) return;
      try {
        const r = await api('/api/profile', { method: 'POST', body: { results, tvIp: Settings.tvIp() || undefined }, label: 'Cihaz testini kaydetme' });
        this.profile = r.profile;
        this.renderState();
        toast('success', 'Cihaz testi kaydedildi', { text: $('#devtest-state').textContent });   // metin t() ile hazır
      } catch (err) {
        toast('error', 'Cihaz testi kaydedilemedi', { text: err.message, hint: err.hint });
      }
    }
  };

  // ── İzleme sırası: çalan video bitince sıradaki açılır (sunucuda, bütün cihazlarda ortak) ──
  const Queue = {
    items: [], version: -1,
    init() {
      $('#home-quick-queue').addEventListener('click', () => {
        const input = $('#home-quick-url');
        const v = input.value.trim();
        if (!v) { input.focus(); return; }
        const kind = classifyUrl(v)?.kind;
        if (kind === 'magnet' || kind === 'playlist') {
          toast('warn', 'Bu link sıraya eklenemez', { text: 'Torrent ve kanal listeleri sıraya eklenmez; "TV\'de aç" ile açın.' });
          return;
        }
        const body = { videoUrl: v };   // ad sunucuda bulunur (YouTube'da videonun kendi adı)
        this.add(body, $('#home-quick-queue')).then(ok => { if (ok) input.value = ''; });
      });
      $('#btn-queue-local').addEventListener('click', () => {
        if (Local.video) this.add({ videoUrl: Local.video, title: baseName(Local.video).replace(/\.[^.]+$/, '') }, $('#btn-queue-local'));
      });
      $('#queue-list').addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        const row = b && b.closest('[data-id]');
        if (!row) return;
        const id = row.dataset.id;
        if (b.dataset.act === 'play') this.play(id, b);
        else if (b.dataset.act === 'up') this.call(`/api/queue/${encodeURIComponent(id)}/move`, 'POST', { to: Math.max(0, Number(row.dataset.i) - 1) }, 'Sırayı değiştirme');
        else if (b.dataset.act === 'remove') this.call(`/api/queue/${encodeURIComponent(id)}`, 'DELETE', undefined, 'Sıradan çıkarma');
      });
      $('#queue-next').addEventListener('click', () => this.play(undefined, $('#queue-next')));
      $('#queue-clear').addEventListener('click', () => {
        if (confirm(t('Sıradaki {0} video çıkarılsın mı?', this.items.length))) this.call('/api/queue', 'DELETE', undefined, 'Sırayı temizleme');
      });
      this.load();
    },
    apply(data) {
      if (!data || !Array.isArray(data.items)) return;
      this.items = data.items;
      this.version = data.version;
      this.render();
    },
    async load() {
      try { this.apply(await api('/api/queue', { label: 'İzleme sırası', quiet: true })); } catch { /* sonra yeniden denenir */ }
    },
    async call(url, method, body, label) {
      try { this.apply(await api(url, { method, body, label })); }
      catch (err) { toast('error', 'Sıra değiştirilemedi', { text: err.message, hint: err.hint }); this.load(); }
    },
    async add(body, btn) {
      const restore = busy(btn, 'Ekleniyor…');
      try {
        const r = await api('/api/queue', { method: 'POST', body, label: 'Sıraya ekleme' });
        this.apply(r);
        toast('success', `Sıraya eklendi (${r.items.length}. sırada)`, { text: NowPlaying.current ? r.item.title : `${r.item.title} · Şu an bir şey oynamıyor; "Sıradakini aç" ile başlatabilirsin.` });
        return true;
      } catch (err) {
        toast('error', 'Sıraya eklenemedi', { text: err.message, hint: err.hint });
        return false;
      } finally { restore(); }
    },
    async play(id, btn) {
      const restore = busy(btn, 'Açılıyor…');
      try {
        const r = await api('/api/queue/play', { method: 'POST', body: id ? { id } : {}, timeout: 150000, label: 'Sıradakini açma' });
        this.apply(r.queue);
        if (r.playback) NowPlaying.set(r.playback);
        toast('success', `"${r.item.title}" TV'ye gönderildi`);
      } catch (err) {
        toast('error', 'Sıradaki video açılamadı', { text: err.message, hint: err.hint });
      } finally { restore(); }
    },
    /** Linkin kaynağı: "youtube.com" ya da "Dosya · klasör" */
    source(v) {
      if (isLocalPath(v)) return `Dosya · ${v.replace(/[\\/][^\\/]*$/, '')}`;
      try { return new URL(v).hostname.replace(/^www\./, ''); } catch { return v; }
    },
    render() {
      const n = this.items.length;
      $('#shelf-queue').hidden = !n;
      $('#queue-count').textContent = n ? String(n) : '';
      $('#queue-list').innerHTML = this.items.map((x, i) => `<li class="queue__item" data-id="${escapeHtml(x.id)}" data-i="${i}">
        <span class="queue__n">${i + 1}</span>
        <span class="queue__text"><span class="queue__title" title="${escapeHtml(x.title)}">${escapeHtml(x.title)}</span><span class="queue__src" title="${escapeHtml(x.videoUrl)}">${escapeHtml(this.source(x.videoUrl))}</span></span>
        <span class="queue__btns">
          <button class="seek__btn" type="button" data-act="play" title="Şimdi aç" aria-label="Şimdi aç">▶</button>
          ${i ? '<button class="seek__btn" type="button" data-act="up" title="Bir öne al" aria-label="Bir öne al">↑</button>' : ''}
          <button class="seek__btn" type="button" data-act="remove" title="Sıradan çıkar" aria-label="Sıradan çıkar">✕</button>
        </span>
      </li>`).join('');
    }
  };

  // ── Sonraki bölüm: oynatılan yerel dosyanın klasöründeki sıradaki video ──
  const NextEpisode = {
    key: null, next: null,
    init() {
      $('#next-ep').addEventListener('click', async () => {
        if (!this.next) return;
        const btn = $('#next-ep');
        btn.disabled = true;
        try { await Local.playFile(this.next.path, { resume: true }); }
        finally { btn.disabled = false; }
      });
    },
    async check(pb) {
      const key = pb && pb.seekable && pb.resumeKey && isLocalPath(pb.resumeKey) ? pb.resumeKey : null;
      if (key === this.key) return;
      this.key = key; this.next = null;
      $('#next-ep').hidden = true;
      if (!key) return;
      try {
        const { next } = await api(`/api/files/neighbors?path=${encodeURIComponent(key)}`, { label: 'Sonraki bölüm' });
        if (this.key !== key || !next) return;
        this.next = next;
        const btn = $('#next-ep');
        btn.textContent = `Sonraki: ${next.name.replace(/\.[^.]+$/, '')} ▶`;
        btn.title = `${next.name} — altyazı, ses dili ve boyut ayarlarınla açılır`;
        btn.hidden = false;
      } catch { /* düğme gösterilmez */ }
    }
  };

  // ── Ses / altyazı değiştir: oynatılan bilgisayar dosyasında, kaldığı dakikadan yeni seçimle ──
  // ── Otomatik altyazı senkronu: sesi altyazıyla eşleştir, film aynı dakikadan düzeltilmiş sürsün ──
  const SubSyncUI = {
    busy: false,
    init() {
      $('#subsync').addEventListener('click', () => this.run());
    },
    render(pb) {
      const btn = $('#subsync');
      btn.hidden = !(pb && pb.subSync);
      if (!this.busy) btn.disabled = false;
    },
    async run() {
      if (this.busy || Seek.busy || !NowPlaying.current) return;
      const btn = $('#subsync');
      this.busy = true;
      Seek.busy = true;
      btn.disabled = true;
      const label = btn.textContent;
      const started = Date.now();
      const tick = setInterval(() => { btn.textContent = `🎯 Ses dinleniyor… ${Math.floor((Date.now() - started) / 1000)} sn`; }, 1000);
      btn.textContent = '🎯 Ses dinleniyor…';
      try {
        const data = await api('/api/subsync', { method: 'POST', body: {}, timeout: 300000, label: 'Altyazı hizalama' });
        if (data.playback) NowPlaying.set(data.playback);
        const off = Number(data.offset) || 0;
        const offText = `${off > 0 ? '+' : ''}${off.toFixed(1).replace('.', ',')} sn`;
        const rateText = Math.abs((Number(data.rate) || 1) - 1) > 1e-4 ? ' ve kare hızı farkı' : '';
        if (data.changed) toast('success', 'Altyazı sese hizalandı', { text: `Kayma ${offText}${rateText} düzeltildi; film aynı dakikadan sürüyor.` });
        else toast('success', 'Altyazı zaten sese oturuyor', { text: `Bulunan kayma: ${offText}.` });
      } catch (err) {
        toast('error', 'Altyazı hizalanamadı', { text: err.message, hint: err.hint, logId: LogStore.client.at(-1)?.id });
      } finally {
        clearInterval(tick);
        btn.textContent = label;
        this.busy = false;
        Seek.busy = false;
        btn.disabled = false;
        NowPlaying.renderMeta();
      }
    }
  };

  const Tracks = {
    key: null, info: null, subOptions: [],
    init() {
      $('#tr-apply').addEventListener('click', () => this.apply());
    },
    async check(pb) {
      const key = pb && pb.seekable && pb.resumeKey ? pb.resumeKey : null;
      if (key === this.key) { if (key) this.render(pb); return; }
      this.key = key; this.info = null;
      $('#tracks').hidden = !key;
      if (!key) return;
      this.render(pb);
      if (!isLocalPath(key)) return; // internetteki videoda sadece görüntü seçilir
      try {
        const info = await api(`/api/media/info?path=${encodeURIComponent(key)}`, { label: 'Ses/altyazı listesi', quiet: true });
        if (this.key !== key || info.error) return;
        this.info = info;
        this.render(NowPlaying.current);
      } catch { /* bölüm gösterilmez */ }
    },
    render(pb) {
      const info = this.info;
      const pic = (pb && pb.picture) || {};
      if (document.activeElement !== $('#tr-crop') && !$('#tracks').open) $('#tr-crop').value = pic.crop || 'auto';
      $('#tr-audio-wrap').hidden = $('#tr-sub-wrap').hidden = !info;
      if (!info) return;
      const sel = (pb && pb.tracks) || {};
      const audio = info.audio || [];
      $('#tr-audio-wrap').hidden = audio.length < 2;
      if (audio.length > 1 && document.activeElement !== $('#tr-audio')) {
        const cur = sel.audioIndex ?? (audio.find(a => a.default) || audio[0]).index;
        $('#tr-audio').innerHTML = audio.map(a => `<option value="${a.index}"${a.index === cur ? ' selected' : ''}>${escapeHtml(Local.trackLabel(a, 'audio'))}</option>`).join('');
      }
      const opts = [{ value: '', label: 'Altyazı yok' }];
      const nearby = info.nearby || [];
      const own = nearby.filter(n => n.match);
      for (const n of (own.length || nearby.length > 8 ? own : nearby)) opts.push({ value: 'f:' + n.path, kind: 'file', path: n.path, label: n.name });
      if (sel.subtitleUrl && !opts.some(o => o.path === sel.subtitleUrl)) opts.push({ value: 'f:' + sel.subtitleUrl, kind: 'file', path: sel.subtitleUrl, label: baseName(sel.subtitleUrl) });
      for (const t of info.subtitles || []) {
        if (t.supported) opts.push({ value: 't:' + t.index, kind: 'track', index: t.index, label: `Videonun içinde: ${Local.trackLabel(t, 'sub')}` });
      }
      this.subOptions = opts;
      if (document.activeElement !== $('#tr-sub')) {
        const cur = sel.subtitleUrl ? 'f:' + sel.subtitleUrl : sel.subtitleTrack !== null && sel.subtitleTrack !== undefined ? 't:' + sel.subtitleTrack : '';
        $('#tr-sub').innerHTML = opts.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('');
        $('#tr-sub').value = opts.some(o => o.value === cur) ? cur : '';
      }
      $('#tr-sub-wrap').hidden = opts.length < 2;
    },
    async apply() {
      const cur = NowPlaying.current;
      if (!cur || Seek.busy) return;
      const opt = this.subOptions.find(o => o.value === $('#tr-sub').value) || {};
      const tracks = {
        audioIndex: this.info && this.info.audio.length > 1 ? Number($('#tr-audio').value) : null,
        subtitleUrl: opt.kind === 'file' ? opt.path : null,
        subtitleTrack: opt.kind === 'track' ? opt.index : null
      };
      const crop = $('#tr-crop').value;
      const btn = $('#tr-apply');
      btn.disabled = true;
      Seek.busy = true;
      const at = Math.max(0, Math.round(NowPlaying.position()) - 5); // birkaç sn geriden: cümle kaçmasın
      $('#seek-pos').textContent = `${fmtDuration(at)} konumundan yeni seçimle başlatılıyor… (5–20 sn)`;
      try {
        const data = await api('/api/seek', { method: 'POST', body: { seconds: at, crop, ...(this.info ? { tracks } : {}) }, timeout: 190000, label: 'Ses/altyazı değiştirme' });
        Seek.busy = false;
        NowPlaying.set(data.playback);
        $('#tracks').open = false;
        const pic = (data.playback && data.playback.picture) || {};
        if (crop === 'fill' && !pic.cropped) toast('info', 'Kesilecek şerit bulunamadı', { text: 'Görüntü zaten ekranı dolduruyor ya da ölçülemedi; film olduğu gibi sürüyor.' });
        else toast('success', 'Yeni seçimle devam ediyor');
      } catch (err) {
        toast('error', 'Seçim uygulanamadı', { text: err.message, hint: err.hint, logId: LogStore.client.at(-1)?.id });
      } finally {
        Seek.busy = false;
        btn.disabled = false;
        NowPlaying.renderMeta();
      }
    }
  };

  // ── İzlemeye devam et: yarım kalan filmler ──
  // ── Ne izlesem?: TMDB ile bilgisayardaki film vitrini ve öneriler ──
  const Recs = {
    status: null, lib: null, filter: 'all', mood: '', max: 0, page: 1, totalPages: 1,
    lists: {},          // ızgara adı → kart verileri (tıklanınca bulmak için)
    loading: false,
    init() {
      $('#btn-tmdb-save').addEventListener('click', () => this.saveKey());
      $('#tmdb-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.saveKey(); });
      $('#btn-recs-key').addEventListener('click', () => { $('#recs-setup').hidden = false; $('#tmdb-key').focus(); });
      $('#recs-moods').addEventListener('click', (e) => {
        const c = e.target.closest('[data-mood]'); if (!c) return;
        this.mood = this.mood === c.dataset.mood ? '' : c.dataset.mood;
        $$('#recs-moods .chip').forEach(x => x.classList.toggle('is-active', x.dataset.mood === this.mood));
        this.tonight(1);
      });
      $('#recs-len').addEventListener('click', (e) => {
        const c = e.target.closest('[data-max]'); if (!c) return;
        this.max = Number(c.dataset.max) || 0;
        $$('#recs-len .chip').forEach(x => x.classList.toggle('is-active', x === c));
        if ($('#recs-tonight').children.length) this.tonight(1);
      });
      ['#recs-turkish', '#recs-only-local'].forEach(s => $(s).addEventListener('change', () => { if ($('#recs-tonight').children.length) this.tonight(1); }));
      $('#btn-recs-tonight').addEventListener('click', () => this.tonight(1));
      $('#btn-recs-more').addEventListener('click', () => this.tonight(this.page >= this.totalPages ? 1 : this.page + 1));
      $('#recs-lib-filter').addEventListener('click', (e) => {
        const c = e.target.closest('[data-f]'); if (!c) return;
        this.filter = c.dataset.f;
        $$('#recs-lib-filter .chip').forEach(x => x.classList.toggle('is-active', x === c));
        this.renderLib();
      });
      $('#btn-recs-rescan').addEventListener('click', () => this.loadLib(true));
      $('#btn-recs-folders').addEventListener('click', () => this.saveFolders());
      $('#view-recs').addEventListener('click', (e) => {
        const p = e.target.closest('.poster[data-list]'); if (!p) return;
        const it = (this.lists[p.dataset.list] || [])[Number(p.dataset.i)];
        if (it) this.open(it);
      });
      $('#recs-modal-x').addEventListener('click', () => this.close());
      $('#recs-modal').addEventListener('click', (e) => { if (e.target.id === 'recs-modal') this.close(); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#recs-modal').hidden) this.close(); });
    },
    /** Sekme açılınca */
    async show() {
      if (this.loading) return;
      if (!this.status) await this.loadStatus();
      if (this.status && this.status.configured && !this.lib) { this.loadLib(); this.forYou(); }
    },
    async loadStatus() {
      try { this.status = await api('/api/recs/status', { label: 'Öneriler', quiet: true }); } catch { this.status = null; return; }
      const ok = this.status.configured;
      $('#recs-setup').hidden = ok;
      $('#recs-main').hidden = !ok;
      $('#recs-moods').innerHTML = Object.entries(this.status.moods || {}).map(([k, v]) =>
        `<button type="button" class="chip${k === this.mood ? ' is-active' : ''}" data-mood="${escapeHtml(k)}">${escapeHtml(v)}</button>`).join('');
      $('#recs-folders-now').textContent = `Şu an taranan: ${(this.status.folders || []).join(' · ') || '(klasör bulunamadı)'}`;
      if (this.status.customFolders && typeof Settings !== 'undefined' && Settings.data) $('#recs-folders').value = (Settings.data.libraryFolders || []).join('\n');
    },
    async saveKey() {
      const key = $('#tmdb-key').value.trim();
      const statusEl = $('#recs-setup-status');
      if (!key) { setStatus(statusEl, 'warn', { title: 'Anahtarı yapıştırın.' }); return; }
      const restore = busy($('#btn-tmdb-save'), 'Deneniyor…');
      try {
        const old = (Settings.data && Settings.data.tmdbKey) || '';
        await api('/api/settings', { method: 'POST', body: { tmdbKey: key }, label: 'TMDB anahtarı' });
        try {
          await api('/api/recs/status?check=1', { label: 'TMDB anahtarı', quiet: true });
        } catch (err) {
          await api('/api/settings', { method: 'POST', body: { tmdbKey: old }, quiet: true }).catch(() => {});
          throw err;
        }
        if (Settings.data) Settings.data.tmdbKey = key;
        $('#tmdb-key').value = '';
        setStatus(statusEl, null);
        toast('success', 'TMDB anahtarı çalışıyor', { text: 'Bilgisayarındaki filmler taranıyor.' });
        this.status = null; this.lib = null;
        await this.show();
      } catch (err) {
        showError(statusEl, err, 'Anahtar kaydedilemedi');
      } finally { restore(); }
    },
    async saveFolders() {
      const restore = busy($('#btn-recs-folders'), 'Kaydediliyor…');
      try {
        const list = $('#recs-folders').value.split('\n').map(s => s.trim()).filter(Boolean);
        const r = await api('/api/settings', { method: 'POST', body: { libraryFolders: list }, label: 'Klasörler' });
        if (Settings.data) Settings.data.libraryFolders = r.settings.libraryFolders;
        await this.loadStatus();
        await this.loadLib(true);
      } catch (err) { showError($('#recs-lib-status'), err, 'Klasörler kaydedilemedi'); } finally { restore(); }
    },
    async loadLib(refresh = false) {
      const statusEl = $('#recs-lib-status');
      setStatus(statusEl, 'loading', { title: 'Filmlerin taranıyor', text: 'İlk taramada her film TMDB\'de aranır; birkaç saniye sürebilir. Sonra hemen açılır.', startedAt: Date.now() });
      try {
        this.lib = await api(`/api/recs/library${refresh ? '?refresh=1' : ''}`, { timeout: 180000, label: 'Kütüphane' });
        setStatus(statusEl, null);
        this.renderLib();
      } catch (err) {
        showError(statusEl, err, 'Kütüphane taranamadı');
      }
    },
    renderLib() {
      const lib = this.lib; if (!lib) return;
      const f = this.filter;
      const items = lib.items.filter(it => f === 'all' ? true : f === 'new' ? !it.watched : f === 'resume' ? !!it.resume : it.kind === f);
      const movies = lib.items.filter(i => i.kind === 'movie').length, series = lib.items.length - movies;
      $('#recs-lib-sum').textContent = lib.items.length
        ? `${movies} film, ${series} dizi bulundu. Karta dokun: ayrıntı, fragman ve TV'de aç.`
        : 'Taranan klasörlerde film ya da dizi bulunamadı. Aşağıdan klasör ekleyebilirsin.';
      this.lists.lib = items;
      $('#recs-lib').innerHTML = items.length ? items.map((it, i) => this.poster(it, 'lib', i)).join('') : (lib.items.length ? '<p class="recs-note">Bu filtrede bir şey yok.</p>' : '');
      const unk = lib.unknown || [];
      $('#recs-unknown').hidden = !unk.length;
      $('#recs-unknown summary').textContent = `${unk.length} dosya tanınmadı (ev videosu, kayıt vb. olabilir)`;
      $('#recs-unknown-list').innerHTML = unk.slice(0, 60).map(u => `<li>${escapeHtml(baseName(u.play.path))}</li>`).join('');
      this.hookImages('#recs-lib');
    },
    async forYou() {
      try {
        const r = await api('/api/recs/foryou', { timeout: 60000, label: 'Sana göre', quiet: true });
        this.lists.foryou = r.items || [];
        $('#recs-foryou-card').hidden = !this.lists.foryou.length;
        if (r.seeds && r.seeds.length) $('#recs-foryou-why').textContent = `${r.seeds.slice(0, 3).map(s => s.title).join(', ')} izlediğin için.`;
        $('#recs-foryou').innerHTML = this.lists.foryou.map((it, i) => this.poster(it, 'foryou', i)).join('');
        this.hookImages('#recs-foryou');
      } catch { $('#recs-foryou-card').hidden = true; }
    },
    async tonight(page) {
      const statusEl = $('#recs-tonight-status');
      const restore = busy($('#btn-recs-tonight'), 'Bakılıyor…');
      setStatus(statusEl, 'loading', { title: 'Öneriler hazırlanıyor', startedAt: Date.now() });
      try {
        const q = new URLSearchParams({ mood: this.mood, max: String(this.max), page: String(page) });
        if ($('#recs-turkish').checked) q.set('tr', '1');
        if ($('#recs-only-local').checked) q.set('local', '1');
        const r = await api(`/api/recs/tonight?${q}`, { timeout: 120000, label: 'Bu akşam' });
        this.page = r.page; this.totalPages = r.totalPages;
        // Bilgisayardakiler önce; sonra TMDB'nin önerdikleri (her "Başka öner"de farklı sayfa)
        const local = (r.local || []).slice(0, 12);
        this.lists.tonight = [...local, ...(r.remote || []).slice(0, Math.max(6, 18 - local.length))];
        $('#recs-tonight').innerHTML = this.lists.tonight.map((it, i) => this.poster(it, 'tonight', i)).join('');
        this.hookImages('#recs-tonight');
        $('#btn-recs-more').hidden = $('#recs-only-local').checked || !(r.remote || []).length;
        if (!this.lists.tonight.length) setStatus(statusEl, 'warn', { title: 'Bu seçimle bir şey bulunamadı.', hint: 'Süre sınırını kaldırmayı ya da başka bir ruh hali seçmeyi deneyin.' });
        else setStatus(statusEl, null);
      } catch (err) {
        showError(statusEl, err, 'Öneriler alınamadı');
      } finally { restore(); }
    },
    /** Kart: afiş, puan, "bilgisayarda" / "izlendi" işareti, yarım kaldıysa ilerleme çubuğu */
    poster(it, list, i) {
      const lib = !!it.play;                        // kütüphane kaydı
      const local = lib || !!it.local;
      const watched = lib ? it.watched : !!(it.local && it.local.watched);
      const resume = lib ? it.resume : it.local && it.local.resume;
      const pct = resume && resume.duration ? Math.min(100, Math.round(resume.pos / resume.duration * 100)) : 0;
      const sub = [it.year || '', lib && it.kind === 'tv' ? `${it.episodes} bölüm` : (it.genres || []).slice(0, 2).join(', ')].filter(Boolean).join(' · ');
      const because = it.because && it.because.length ? `${it.because[0]} gibi` : '';
      return `<button class="poster" type="button" data-list="${list}" data-i="${i}" title="${escapeHtml(it.title)}">
        <span class="poster__img">${it.poster ? `<img src="${escapeHtml(safeUrl(it.poster))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}<span class="poster__ph"${it.poster ? ' hidden' : ''}>${escapeHtml(it.title)}</span>
          <span class="poster__badges">${local && list !== 'lib' ? '<span class="poster__badge poster__badge--pc">Bilgisayarda</span>' : ''}${watched ? '<span class="poster__badge poster__badge--done">✓ İzlendi</span>' : ''}</span>
          ${it.rating ? `<span class="poster__rate">★ ${escapeHtml(String(it.rating).replace('.', ','))}</span>` : ''}
          ${pct ? `<span class="poster__bar"><span style="width:${pct}%"></span></span>` : ''}
        </span>
        <span class="poster__title">${escapeHtml(it.title)}</span>
        <span class="poster__sub">${escapeHtml(because || sub)}</span>
      </button>`;
    },
    hookImages(sel) {
      $$(`${sel} .poster__img img`).forEach(img => img.addEventListener('error', () => { const ph = img.nextElementSibling; img.remove(); if (ph) ph.hidden = false; }, { once: true }));
    },
    /** Ayrıntı penceresi */
    async open(it) {
      const ref = it.tmdb || (it.id ? { type: it.type, id: it.id } : null);
      const body = $('#recs-modal-body');
      $('#recs-modal').hidden = false;
      document.body.style.overflow = 'hidden';
      body.innerHTML = '<div class="recs-m__hero"><p class="recs-note">Yükleniyor…</p></div>';
      let d = null;
      if (ref) { try { d = (await api(`/api/recs/title?type=${ref.type}&id=${ref.id}`, { timeout: 30000, label: 'Film ayrıntısı', quiet: true })).item; } catch { /* aşağıda kart bilgisiyle */ } }
      if ($('#recs-modal').hidden) return;
      d = d || { title: it.title, year: it.year, poster: it.poster, overview: it.overview || '', genres: it.genres || [], rating: it.rating };
      // Kütüphane kartı: hangi dosya / bölüm açılacak
      const play = it.play ? { path: it.play.path, label: it.play.label, resume: it.resume } : d.local;
      const meta = [d.year, d.runtime ? (ref && ref.type === 'tv' ? `bölüm ≈ ${d.runtime} dk` : fmtDuration(d.runtime * 60)) : '', d.seasons ? `${d.seasons} sezon` : '', ...(d.genres || []).slice(0, 3)].filter(Boolean);
      body.innerHTML = `
        <div class="recs-m__hero${d.poster ? '' : ' is-noposter'}">
          ${d.poster ? `<img src="${escapeHtml(safeUrl(d.poster))}" alt="" referrerpolicy="no-referrer">` : ''}
          <div>
            <h2 class="recs-m__title" id="recs-m-title">${escapeHtml(d.title)}</h2>
            ${d.originalTitle && d.originalTitle !== d.title ? `<p class="recs-m__orig">${escapeHtml(d.originalTitle)}</p>` : ''}
            <div class="recs-m__meta">${d.rating ? `<span class="is-rate">★ ${escapeHtml(String(d.rating).replace('.', ','))}</span>` : ''}${meta.map(m => `<span>${escapeHtml(m)}</span>`).join('')}${d.watched ? '<span>✓ İzledin</span>' : ''}</div>
            <p class="recs-m__overview">${escapeHtml(d.overview || 'Türkçe konu özeti yok.')}</p>
            <div class="recs-m__actions">
              ${play ? `<button class="btn btn--primary" type="button" data-act="play"><svg class="ic"><use href="#i-play"/></svg><span class="btn__label">${play.resume ? 'Kaldığın yerden TV\'de aç' : 'TV\'de aç'}${play.label ? ` (${escapeHtml(play.label)})` : ''}</span></button>` : ''}
              ${d.trailer ? `<button class="btn btn--ghost" type="button" data-act="trailer"><svg class="ic"><use href="#i-film"/></svg><span class="btn__label">Fragmanı TV'de izle</span></button>` : ''}
              ${ref ? '<button class="btn btn--ghost" type="button" data-act="similar"><span class="btn__label">Benzerleri</span></button>' : ''}
            </div>
            ${play ? `<p class="recs-m__local">📁 ${escapeHtml(baseName(play.path))}</p>` : ''}
            ${!play && d.providers && d.providers.length ? `<div class="recs-m__where">Türkiye'de: ${d.providers.map(p => p.logo ? `<img src="${escapeHtml(safeUrl(p.logo))}" alt="${escapeHtml(p.name)}" title="${escapeHtml(p.name)}" referrerpolicy="no-referrer">` : escapeHtml(p.name)).join('')}</div>` : ''}
            ${!play && !(d.providers && d.providers.length) ? '<p class="recs-note">Bilgisayarında yok; Türkiye\'deki platformlarda da görünmüyor.</p>' : ''}
            ${it.play && ref ? '<button class="recs-m__forget" type="button" data-act="forget">Bu film değil (yanlış tanındı)</button>' : ''}
            <div class="status" id="recs-m-status" hidden></div>
          </div>
        </div>
        <div class="recs-m__similar" id="recs-m-similar" hidden><h3>Benzerleri</h3><div class="posters posters--row" id="recs-m-sim"></div></div>`;
      body.onclick = async (e) => {
        const a = e.target.closest('[data-act]'); if (!a) return;
        const act = a.dataset.act, statusEl = $('#recs-m-status');
        if (act === 'play') { this.close(); Local.playFile(play.path, { resume: true }); }
        if (act === 'trailer') {
          const ok = await castVideo({ videoUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(d.trailer.key)}`, title: `${d.title} · fragman`, useFfmpeg: true, statusEl, button: a, busyLabel: 'Açılıyor…', history: null });
          if (ok) toast('success', `${d.title} fragmanı TV'de açılıyor`);
        }
        if (act === 'similar') {
          const restore = busy(a, 'Bakılıyor…');
          try {
            const r = await api(`/api/recs/similar?type=${ref.type}&id=${ref.id}`, { timeout: 30000, label: 'Benzerleri' });
            this.lists.sim = r.items || [];
            $('#recs-m-similar').hidden = false;
            $('#recs-m-sim').innerHTML = this.lists.sim.length ? this.lists.sim.map((x, i) => this.poster(x, 'sim', i)).join('') : '<p class="recs-note">Benzer film bulunamadı.</p>';
            this.hookImages('#recs-m-sim');
            $('#recs-m-similar').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          } catch (err) { showError(statusEl, err, 'Benzerleri alınamadı'); } finally { restore(); }
        }
        if (act === 'forget') {
          try {
            await api('/api/recs/forget', { method: 'POST', body: { key: it.key }, label: 'Eşleşmeyi kaldırma' });
            toast('info', `"${d.title}" eşleşmesi kaldırıldı`, { text: 'Dosya artık "tanınmadı" listesinde.' });
            this.close(); this.loadLib(true);
          } catch (err) { showError(statusEl, err, 'Kaldırılamadı'); }
        }
      };
      // (Benzerlerden birine dokununca o açılır: #view-recs'teki genel kart dinleyicisi "sim" listesini kullanır)
      $('#recs-modal-x').focus();
    },
    close() {
      $('#recs-modal').hidden = true;
      document.body.style.overflow = '';
    }
  };

  const Continue = {
    items: [],
    init() {
      $('#continue-list').addEventListener('click', (e) => {
        const row = e.target.closest('.cont'); if (!row) return;
        const it = this.items[Number(row.dataset.i)]; if (!it) return;
        if (e.target.closest('[data-forget]')) {
          e.stopPropagation();
          api(`/api/resume?key=${encodeURIComponent(it.key)}`, { method: 'DELETE', label: 'Listeden çıkarma' }).finally(() => this.load());
          return;
        }
        if (isLocalPath(it.key)) Local.playFile(it.key, { resume: true });
        else castVideo({ videoUrl: it.key, title: it.title, useFfmpeg: true, extra: { resume: true }, duration: it.duration, statusEl: $('#local-status'), button: null, history: { kind: 'url', title: it.title, url: it.key } });
      });
      this.load();
    },
    async load() {
      try {
        const { items } = await api('/api/resume/list?limit=6', { label: 'Yarım kalanlar' });
        this.items = items || [];
      } catch { this.items = []; }
      $('#continue-card').hidden = !this.items.length;
      $('#continue-list').innerHTML = this.items.map((it, i) => {
        const pct = it.duration ? Math.min(100, Math.round(it.pos / it.duration * 100)) : 0;
        const left = it.duration ? ` · ${fmtDuration(Math.max(0, it.duration - it.pos))} kaldı` : '';
        return `<div class="cont" role="button" tabindex="0" data-i="${i}" title="${escapeHtml(it.key)}">
          <span class="cont__title">${escapeHtml(it.title || baseName(it.key))}</span>
          <button class="icon-btn icon-btn--sm cont__x" type="button" data-forget title="Listeden çıkar"><svg class="ic"><use href="#i-x"/></svg></button>
          <span class="cont__time">${escapeHtml(fmtDuration(it.pos))}${it.duration ? ' / ' + escapeHtml(fmtDuration(it.duration)) : ''}${escapeHtml(left)}</span>
          ${pct ? `<span class="cont__bar"><span style="width:${pct}%"></span></span>` : ''}
        </div>`;
      }).join('');
    }
  };

  // ── Dakikaya git: oynatılan videoyu istenen yerden yeniden başlatır ──
  const Seek = {
    busy: false,
    init() {
      $('#seek-box').addEventListener('click', (e) => {
        const b = e.target.closest('[data-seek]');
        if (b) this.go(Math.max(0, Math.round(NowPlaying.position() + Number(b.dataset.seek))));
      });
      // Önizleme: yazılan dakikadaki sahne (sadece bilgisayardaki dosyalarda)
      let previewTimer = null;
      $('#seek-input').addEventListener('input', () => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(() => this.preview(parseStart($('#seek-input').value)), 350);
      });
      $('#seek-preview-img').addEventListener('error', () => { $('#seek-preview').hidden = true; });
      $('#seek-preview-img').addEventListener('load', () => { $('#seek-preview').hidden = false; });
      $('#skip-intro').addEventListener('click', async () => {
        const btn = $('#skip-intro');
        if (Seek.busy || !NowPlaying.current || !NowPlaying.current.intro) return;
        btn.disabled = true; this.busy = true;
        $('#seek-pos').textContent = 'Intro atlanıyor…';
        try {
          const data = await api('/api/intro/skip', { method: 'POST', timeout: 190000, label: 'Introyu atlama' });
          this.busy = false;
          NowPlaying.set(data.playback);
          toast('success', 'Intro atlandı');
        } catch (err) {
          toast('error', 'Intro atlanamadı', { text: err.message, hint: err.hint });
        } finally { btn.disabled = false; this.busy = false; NowPlaying.renderMeta(); }
      });
      $('#autonext-cancel').addEventListener('click', async () => {
        $('#autonext').hidden = true;
        if (NowPlaying.current) NowPlaying.current.autoNext = null;
        try { await api('/api/autonext/cancel', { method: 'POST', label: 'Sonraki bölümü iptal' }); toast('info', 'Sonraki bölüm açılmayacak'); } catch { }
      });
      $('#seek-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const raw = $('#seek-input').value.trim();
        const sec = parseStart(raw);
        if (!raw || sec === null) return toast('warn', 'Süre anlaşılamadı', { text: 'Dakika olarak (45) veya saat:dakika (1:20) biçiminde yazın.' });
        this.go(sec);
      });
    },
    preview(sec) {
      const cur = NowPlaying.current;
      const ok = cur && cur.resumeKey && isLocalPath(cur.resumeKey) && sec !== null && $('#seek-input').value.trim();
      if (!ok) { $('#seek-preview').hidden = true; return; }
      $('#seek-preview-cap').textContent = fmtDuration(sec);
      // Aynı kare tarayıcı önbelleğinden gelir; 5 sn'ye yuvarlanır (sunucuyla aynı)
      $('#seek-preview-img').src = `/api/seek/preview?t=${Math.floor(sec / 5) * 5}&k=${encodeURIComponent(cur.startedAt)}`;
    },
    async go(seconds) {
      if (this.busy || !NowPlaying.current) return;
      $('#seek-preview').hidden = true;
      this.busy = true;
      const controls = $$('#seek-box button, #seek-input, #now-chapter');
      controls.forEach(c => { c.disabled = true; });
      // Film parça parça (VOD) gidiyorsa hazır parçalar kullanılır: birkaç saniye yeter
      const fastSeek = !!(NowPlaying.current && NowPlaying.current.vodId);
      $('#seek-pos').textContent = `${fmtDuration(seconds)} konumuna gidiliyor… (${fastSeek ? 'birkaç sn' : '5–20 sn'})`;
      try {
        const data = await api('/api/seek', { method: 'POST', body: { seconds }, timeout: 190000, label: 'Dakikaya gitme' });
        $('#seek-input').value = '';
        this.busy = false;
        NowPlaying.set(data.playback);
        toast('success', `${fmtDuration(seconds)} konumundan devam ediyor`);
      } catch (err) {
        toast('error', 'İstenen dakikaya gidilemedi', { text: err.message, hint: err.hint, logId: LogStore.client.at(-1)?.id });
      } finally {
        this.busy = false;
        controls.forEach(c => { c.disabled = false; });
        NowPlaying.renderMeta();
      }
    }
  };

  // ── Telefonda altyazı / "Ne dedi?": oynatılan filmin altyazısı telefonda canlı akar ──
  // Altyazı TV'de görüntüye yazılmadan (film doğrudan, işlemci harcamadan) gönderilse de telefondan
  // okunabilir; kaçırılan replik geri sarmadan son söylenenler listesinden okunur.
  const Transcript = {
    cues: [], key: null, loading: false, timer: null, lastIdx: -2, wake: null,
    delay: 0,
    init() {
      try { this.delay = Number(localStorage.getItem('sungate_tr_delay')) || 0; } catch { /* yok */ }
      this.renderDelay();
      const d = $('#transcript');
      d.addEventListener('toggle', () => { if (d.open) this.ensure(); this.loop(); });
      $('#tr-back').addEventListener('click', () => Seek.go(Math.max(0, Math.floor(NowPlaying.position() - 10))));
      d.addEventListener('click', (e) => {
        const n = e.target.closest('[data-tr-nudge]');
        if (n) {
          this.delay = Math.round((this.delay + Number(n.dataset.trNudge)) * 10) / 10;
          try { localStorage.setItem('sungate_tr_delay', String(this.delay)); } catch { /* yok */ }
          this.renderDelay(); this.lastIdx = -2; this.tick();
        }
        const li = e.target.closest('[data-tr-t]');
        if (li) Seek.go(Math.max(0, Math.floor(Number(li.dataset.trT) - 1)));
      });
      $('#tr-full').addEventListener('click', () => this.full(true));
      // Bu kareyi kaydet: TV'de görünen an (konum tahmini olduğu için 1 sn öncesi) tam boy indirilir
      $('#snap').addEventListener('click', () => {
        const t = Math.max(0, NowPlaying.position() - 1);
        const a = document.createElement('a');
        a.href = `/api/snapshot?t=${t.toFixed(1)}`;
        a.download = '';
        document.body.appendChild(a); a.click(); a.remove();
        toast('success', `📸 ${fmtDuration(t)} karesi indiriliyor`, { text: 'Tam boy JPEG olarak bu cihazın İndirilenler klasörüne kaydedilir.' });
      });
      $('#tr-exit').addEventListener('click', () => this.full(false));
      document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) this.full(false, true); });
      document.addEventListener('visibilitychange', () => { this.loop(); if (!document.hidden && this.isFull) this.keepAwake(); });
    },
    renderDelay() {
      $('#tr-delay').textContent = `gecikme ${this.delay > 0 ? '+' : ''}${this.delay.toFixed(1).replace('.', ',')} sn`;
    },
    /** Kumanda: sadece bilgisayardaki film oynarken görünür */
    check(cur) {
      const ok = !!(cur && cur.seekable && cur.resumeKey && isLocalPath(cur.resumeKey));
      $('#transcript').hidden = !ok;
      $('#snap').hidden = !ok; // "Bu kareyi kaydet" de sadece bilgisayardaki filmlerde
      const key = ok ? `${cur.resumeKey}|${JSON.stringify(cur.tracks || {})}` : null;
      if (key !== this.key) { this.key = key; this.cues = []; this.lastIdx = -2; if (ok && $('#transcript').open) this.ensure(); }
      if (!ok && this.isFull) this.full(false);
      this.loop();
    },
    async ensure() {
      if (this.cues.length || this.loading || !this.key) return;
      const key = this.key, status = $('#tr-status');
      this.loading = true;
      status.hidden = false; status.classList.remove('is-error');
      status.textContent = 'Altyazı yükleniyor…';
      try {
        const r = await api('/api/transcript', { timeout: 200000, label: 'Telefonda altyazı', quiet: true });
        if (key !== this.key) return;
        this.cues = r.cues;
        status.textContent = `${r.cues.length} satır · ${r.source}`;
      } catch (err) {
        status.classList.add('is-error');
        status.textContent = err.message + (err.hint ? ` ${err.hint}` : '');
      } finally { this.loading = false; this.lastIdx = -2; this.tick(); }
    },
    loop() {
      const run = !!(this.key && ($('#transcript').open || this.isFull) && !document.hidden);
      if (run && !this.timer) this.timer = setInterval(() => this.tick(), 200);
      if (!run && this.timer) { clearInterval(this.timer); this.timer = null; }
    },
    /** t anında son başlamış satırın sırası (yoksa -1) */
    indexAt(t) {
      let lo = 0, hi = this.cues.length - 1, ans = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (this.cues[m][0] <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
      return ans;
    },
    tick() {
      if (!this.cues.length) return;
      const t = NowPlaying.position() - this.delay;
      const i = this.indexAt(t);
      const active = i >= 0 && t < this.cues[i][1] + 0.3;
      const sig = `${i}|${active}`;
      if (sig === this.lastIdx) return;
      this.lastIdx = sig;
      const now = $('#tr-now');
      now.classList.toggle('is-idle', !active);
      now.textContent = active ? this.cues[i][2] : (NowPlaying.current && NowPlaying.current.isPlaying === false ? '⏸ Duraklatıldı' : '·  ·  ·');
      // Son söylenenler: o anki satırdan önceki 4 satır (dokununca oraya sarılır)
      const from = Math.max(0, (active ? i : i + 1) - 4), to = active ? i : i + 1;
      $('#tr-history').innerHTML = this.cues.slice(from, to).map(c =>
        `<li data-tr-t="${c[0]}" title="Buraya sar"><time>${escapeHtml(fmtDuration(c[0]))}</time>${escapeHtml(c[2])}</li>`).join('');
    },
    async keepAwake() {
      try { if ('wakeLock' in navigator && !this.wake) { this.wake = await navigator.wakeLock.request('screen'); this.wake.addEventListener('release', () => { this.wake = null; }); } } catch { /* desteklenmiyor */ }
    },
    /** Telefonu altyazı ekranı yapar: siyah zemin, büyük yazı, ekran kararmaz */
    async full(on, fromEvent = false) {
      const el = $('#tr-screen');
      this.isFull = on;
      // Kumanda paneli kendi katmanında: tam ekranda başlık çubuğu üste çıkmasın diye sayfanın
      // en üstüne taşınır, çıkınca yerine döner
      if (on && el.parentElement !== document.body) {
        this.home = this.home || document.createComment('tr-screen');
        el.replaceWith(this.home);
        document.body.appendChild(el);
      } else if (!on && this.home && this.home.parentNode) {
        this.home.replaceWith(el);
      }
      el.classList.toggle('is-full', on);
      if (on) {
        this.ensure();
        try { if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' }); } catch { /* iPhone: sabit katman yeter */ }
        this.keepAwake();
      } else {
        if (!fromEvent && document.fullscreenElement) document.exitFullscreen().catch(() => {});
        if (this.wake) { this.wake.release().catch(() => {}); this.wake = null; }
      }
      this.lastIdx = -2; this.loop(); this.tick();
    }
  };

  // ── Kulaklıkla dinle: görüntü TV'de, ses telefonda ──
  // Sunucu sesi istenen saniyeden MP3 olarak akıtır. Telefon kendi çalma konumunu TV'nin tahmini
  // konumuyla (/api/phone-audio/pos, gidiş-dönüş süresi düşülerek) karşılaştırır: küçük farkı hızı
  // hafifçe değiştirerek, büyük farkı (sarma, duraklatma) sesi yeni yerden isteyerek kapatır.
  const PhoneListen = {
    on: false, k: null, t0: 0, base: null, delay: 0, timer: null, poller: null, waitUntil: 0, restarting: false, audio: null,
    lead: 1.5, askedAt: 0,
    init() {
      this.audio = $('#ph-audio');
      try { this.delay = Number(localStorage.getItem('sungate_ph_delay')) || 0; } catch { /* yok */ }
      this.renderDelay();
      $('#ph-toggle').addEventListener('click', () => (this.on ? this.stop() : this.start()));
      $('#ph-mute').addEventListener('click', (e) => Remote.press('mute', e.currentTarget));
      $('#phones').addEventListener('click', (e) => {
        const n = e.target.closest('[data-ph-nudge]');
        if (!n) return;
        this.delay = Math.round((this.delay + Number(n.dataset.phNudge)) * 10) / 10;
        try { localStorage.setItem('sungate_ph_delay', String(this.delay)); } catch { /* yok */ }
        this.renderDelay();
        this.tick();
      });
      this.audio.addEventListener('playing', () => {
        // Sunucunun sesi başlatma süresi öğrenilir: bir dahaki istek o kadar ileriden yapılır
        if (this.askedAt) { this.lead = Math.min(8, Math.max(0.8, (performance.now() - this.askedAt) / 1000 + 0.4)); this.askedAt = 0; }
        this.status(''); this.tick();
      });
      this.audio.addEventListener('waiting', () => { if (this.on) this.status('Ses yükleniyor…'); });
      this.audio.addEventListener('error', () => { if (this.on && !this.restarting) this.failed(); });
      this.audio.addEventListener('ended', () => {
        if (!this.on) return;
        // Filmin sonu: ses de biter (yeniden istenmez)
        if (this.duration && this.target() >= this.duration - 3) { this.stop(); this.status('Film bitti.'); return; }
        this.restart();
      });
    },
    renderDelay() {
      $('#ph-delay').textContent = `gecikme ${this.delay > 0 ? '+' : ''}${this.delay.toFixed(1).replace('.', ',')} sn`;
    },
    status(text, error = false) {
      const s = $('#ph-status');
      s.hidden = !text;
      s.textContent = text;
      s.classList.toggle('is-error', error);
    },
    /** Kumanda: sadece telefondan dinlenebilen (sarılabilen) video oynarken görünür */
    check(cur) {
      const ok = !!(cur && cur.phoneAudio);
      $('#phones').hidden = !ok;
      if (!ok && this.on) this.stop();
      // Yeni oynatma ya da kumandadan duraklat / devam: konum hemen sorulur (beklenirse ses TV'den ileri kaçar)
      else if (this.on && cur && (cur.startedAt !== this.k || (this.base && (cur.isPlaying !== false) !== this.base.playing))) this.sync();
    },
    /** TV'nin şu anki tahmini konumu (sn) */
    tvPos() {
      const b = this.base;
      if (!b) return 0;
      return b.playing ? b.pos + (performance.now() - b.at) / 1000 : b.pos;
    },
    /** Sesin bulunması gereken yer: TV konumu − gecikme ayarı */
    target() { return this.tvPos() - this.delay; },
    async sync() {
      const t = performance.now();
      const r = await api('/api/phone-audio/pos', { quiet: true, timeout: 8000, label: 'Kulaklık' }).catch(() => null);
      if (!r || !this.on) return;
      if (!r.available) { this.stop(); this.status('Oynatma bitti ya da bu video telefondan dinlenemiyor.'); return; }
      const now = performance.now();
      this.base = { pos: r.pos + (r.playing ? (now - t) / 2000 : 0), at: now, playing: r.playing };
      this.duration = r.duration || 0;
      if (r.k !== this.k) { this.k = r.k; this.title = r.title; this.restart(); return; }
      this.tick();
    },
    async start() {
      this.on = true;
      $('#ph-toggle').textContent = '⏹ Durdur';
      this.status('Ses hazırlanıyor…');
      // Ses dokunma anında başlatılır (telefon tarayıcıları kendiliğinden ses başlatmaz): konum önce kumandanın
      // tahmininden alınır, sunucudan gelen daha kesin konumla hemen düzeltilir
      const cur = NowPlaying.current;
      this.k = cur ? cur.startedAt : null;
      this.title = cur ? cur.title : '';
      this.base = { pos: NowPlaying.position(), at: performance.now(), playing: !cur || cur.isPlaying !== false };
      this.restart();
      await this.sync();
      if (!this.on) return;
      clearInterval(this.timer); clearInterval(this.poller);
      this.timer = setInterval(() => this.tick(), 250);
      this.poller = setInterval(() => this.sync(), 2000);
    },
    stop() {
      this.on = false;
      clearInterval(this.timer); clearInterval(this.poller);
      this.timer = this.poller = null;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      $('#ph-toggle').textContent = '▶ Dinle';
      this.status('');
    },
    /** Sesi TV'nin bulunduğu yerden yeniden ister */
    restart() {
      if (!this.on || !this.base) return;
      this.restarting = true;
      // Sunucunun sesi başlatması zaman alır: o kadar ileriden istenir, ses gelince TV yetişene kadar beklenir
      this.t0 = Math.max(0, this.target() + this.lead);
      this.waitUntil = 0;
      this.askedAt = performance.now();
      this.audio.playbackRate = 1;
      this.audio.src = `/api/phone-audio?t=${this.t0.toFixed(2)}&k=${encodeURIComponent(this.k)}`;
      this.audio.play().catch((e) => {
        // Tarayıcı izin vermedi (dokunmadan ses başlatılamaz): kullanıcı yeniden dokunur
        if (e && e.name === 'NotAllowedError') { this.stop(); this.status('Telefon sesi başlatmaya izin vermedi: "Dinle"ye yeniden dokunun.', true); }
      }).finally(() => { this.restarting = false; });
      if ('mediaSession' in navigator && window.MediaMetadata) {
        try { navigator.mediaSession.metadata = new MediaMetadata({ title: this.title || 'SunGate', artist: "TV'deki film" }); } catch { /* yok */ }
      }
    },
    async failed() {
      const r = await api('/api/phone-audio/pos', { quiet: true, timeout: 8000 }).catch(() => null);
      this.stop();
      this.status(r && !r.available ? 'Bu video telefondan dinlenemiyor.' : 'Ses alınamadı. Bilgisayardaki günlüğe bakın; videonun sesi okunamıyor olabilir.', true);
    },
    tick() {
      if (!this.on || !this.base || !this.audio.src || this.restarting) return;
      const a = this.audio;
      if (!this.base.playing) { if (!a.paused) a.pause(); return; }
      if (this.waitUntil) {
        if (performance.now() < this.waitUntil) return;
        this.waitUntil = 0;
      }
      if (a.readyState < 3) return; // daha ses gelmedi
      const diff = (this.t0 + a.currentTime) - this.target(); // + : ses TV'den ileride
      // Büyük fark (TV sarıldı, ses çok geride kaldı): ses yeni yerden istenir
      if (diff > 6 || diff < -0.8) { this.restart(); return; }
      if (diff > 0.3) {
        // Ses önde: TV yetişene kadar bekle
        a.pause();
        this.waitUntil = performance.now() + diff * 1000;
        setTimeout(() => { if (this.on && this.base && this.base.playing) a.play().catch(() => {}); }, diff * 1000);
        return;
      }
      if (a.paused) a.play().catch(() => {});
      a.preservesPitch = true;
      // Küçük fark: hız ±%8'e kadar değişir (ses perdesi korunur), fark birkaç saniyede kapanır
      const rate = Math.abs(diff) < 0.04 ? 1 : Math.min(1.08, Math.max(0.92, 1 - diff * 0.4));
      if (Math.abs(a.playbackRate - rate) > 0.005) a.playbackRate = rate;
    }
  };

  // ── Replik ara: filmin altyazısında bir sözü arayıp o sahneye gitme / oradan başlatma ──
  const Scenes = {
    forKey: null,
    /** Sunucudaki aramayla aynı sadeleştirme (vurgulamak için) */
    norm(s) {
      return String(s || '').toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/['’`´]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    },
    init() {
      this.bind({
        form: '#scenes-form', input: '#scenes-input', status: '#scenes-status', list: '#scenes-list',
        url: (q) => `/api/scenes?q=${encodeURIComponent(q)}`,
        thumb: (t) => NowPlaying.current ? `/api/seek/preview?t=${Math.floor(t / 5) * 5}&k=${encodeURIComponent(NowPlaying.current.startedAt)}` : '',
        action: 'Bu sahneye git',
        pick: (t) => Seek.go(Math.max(0, Math.floor(t - 2)))
      });
      this.bind({
        form: '#local-scenes-form', input: '#local-scenes-input', status: '#local-scenes-status', list: '#local-scenes-list',
        url: (q) => {
          const sub = Local.subtitleChoice();
          const delay = Number($('#local-sub-delay').value.trim().replace(',', '.').replace('−', '-')) || 0;
          return `/api/scenes?q=${encodeURIComponent(q)}&path=${encodeURIComponent(Local.video)}`
            + (sub.subtitleUrl ? `&subtitleUrl=${encodeURIComponent(sub.subtitleUrl)}` : '')
            + (sub.subtitleTrack !== undefined ? `&subtitleTrack=${sub.subtitleTrack}` : '')
            + (delay ? `&subDelay=${delay}` : '');
        },
        thumb: (t) => Local.video ? `/api/media/thumb?path=${encodeURIComponent(Local.video)}&t=${Math.floor(t)}` : '',
        action: 'Buradan başlat',
        pick: (t) => {
          Local.setStart(Math.max(0, Math.floor(t - 2)));
          reveal($('#local-start')).scrollIntoView({ block: 'center', behavior: 'smooth' });
          toast('info', `Başlangıç: ${fmtDuration(Math.max(0, t - 2))}`, { text: '"TV\'de aç" ile o sahneden açılır.' });
        }
      });
    },
    bind(o) {
      $(o.form).addEventListener('submit', async (e) => {
        e.preventDefault();
        const q = $(o.input).value.trim();
        const status = $(o.status);
        status.hidden = false; status.classList.remove('is-error');
        if (this.norm(q).length < 2) { status.textContent = 'En az iki harf yazın.'; return; }
        status.textContent = 'Altyazıda aranıyor… (videonun içindeki altyazı ilk seferde birkaç saniye sürebilir)';
        $(o.list).innerHTML = '';
        try {
          const r = await api(o.url(q), { timeout: 200000, label: 'Replik arama', quiet: true });
          this.render(o, r, q);
        } catch (err) {
          status.classList.add('is-error');
          status.textContent = err.message + (err.hint ? ` ${err.hint}` : '');
        }
      });
      $(o.list).addEventListener('click', (e) => {
        const b = e.target.closest('[data-t]');
        if (b) o.pick(Number(b.dataset.t));
      });
    },
    /** Aranan kelimeleri (ek almış hâlleriyle) vurgular */
    mark(text, words) {
      return text.split(/(\s+)/).map(tok => {
        const n = this.norm(tok);
        const hit = n && words.some(w => n.startsWith(w) || (w.length >= 5 && n.startsWith(w.slice(0, -1))));
        return hit ? `<mark>${escapeHtml(tok)}</mark>` : escapeHtml(tok);
      }).join('');
    },
    render(o, r, q) {
      const status = $(o.status), list = $(o.list);
      const words = this.norm(q).split(' ').filter(Boolean);
      if (!r.results.length) {
        status.textContent = `"${q}" bulunamadı (${r.lines} satırlık altyazıda: ${r.source}). Daha kısa ya da farklı bir söz deneyin.`;
        return;
      }
      status.textContent = `${r.results.length} sahne · ${r.source}`;
      list.innerHTML = r.results.map((x, i) => {
        const src = o.thumb(x.t);
        return `<li><button type="button" class="scene" data-t="${x.t}" title="${escapeHtml(o.action)} (${escapeHtml(fmtDuration(x.t))})">
          <span class="scene__thumb">${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async"${i > 11 ? ' fetchpriority="low"' : ''} onerror="this.remove()">` : ''}<span class="scene__time">${escapeHtml(fmtDuration(x.t))}</span></span>
          <span class="scene__body">
            ${x.prev ? `<span class="scene__ctx">${escapeHtml(x.prev)}</span>` : ''}
            <span class="scene__text">${this.mark(x.text, words)}</span>
            ${x.next ? `<span class="scene__ctx">${escapeHtml(x.next)}</span>` : ''}
          </span>
        </button></li>`;
      }).join('');
    },
    /** Kumandada: sadece bilgisayardaki film oynarken; film değişince eski sonuçlar silinir */
    check(cur) {
      const key = cur && cur.seekable && cur.resumeKey && isLocalPath(cur.resumeKey) ? cur.resumeKey : null;
      $('#scenes').hidden = !key;
      if (key !== this.forKey) {
        this.forKey = key;
        $('#scenes-list').innerHTML = '';
        $('#scenes-status').hidden = true;
      }
    }
  };

  // ── Dokunmatik yüzey: telefonda yön tuşlarını aramadan kaydırarak gezinme ──
  const Touchpad = {
    init() {
      const pad = $('#rc-touchpad'), btn = $('#rc-toggle-pad');
      const apply = (on) => {
        pad.hidden = !on;
        $('.dpad').hidden = on;
        btn.setAttribute('aria-pressed', String(on));
        store.set('sungate_touchpad', on);
      };
      // Telefonda varsayılan açık; masaüstünde kapalı (fareyle tuş daha kolay)
      apply(store.get('sungate_touchpad', matchMedia('(pointer: coarse)').matches));
      btn.addEventListener('click', () => apply(pad.hidden));
      let start = null, longTimer = null, repeatTimer = null;
      const flash = (txt) => {
        const f = $('#touchpad-flash');
        f.textContent = txt; f.classList.add('is-on');
        requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('is-on')));
        if (navigator.vibrate) navigator.vibrate(12);
      };
      const send = (cmd, label) => { flash(label); Remote.press(cmd, null); };
      const stopTimers = () => { clearTimeout(longTimer); clearInterval(repeatTimer); longTimer = repeatTimer = null; };
      pad.addEventListener('pointerdown', (e) => {
        pad.setPointerCapture(e.pointerId);
        start = { x: e.clientX, y: e.clientY, t: Date.now(), moved: false, long: false };
        longTimer = setTimeout(() => { if (start && !start.moved) { start.long = true; send('back', '↩'); } }, 600);
      });
      pad.addEventListener('pointermove', (e) => {
        if (!start) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.hypot(dx, dy) < 28) return;
        // Kaydırma algılandı: yönü gönder, parmak kalkmazsa basılı tutulmuş yön tuşu gibi tekrarla
        if (!start.moved) {
          start.moved = true;
          clearTimeout(longTimer);
          const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? ['right', '→'] : ['left', '←']) : (dy > 0 ? ['down', '↓'] : ['up', '↑']);
          send(...dir);
          start.dir = dir;
          repeatTimer = setTimeout(() => { repeatTimer = setInterval(() => send(...start.dir), 260); }, 450);
        }
      });
      const end = () => {
        if (!start) return;
        if (!start.moved && !start.long && Date.now() - start.t < 600) send('enter', 'OK');
        stopTimers();
        start = null;
      };
      pad.addEventListener('pointerup', end);
      pad.addEventListener('pointercancel', () => { stopTimers(); start = null; });
    }
  };

  // ── Slayt gösterisi kontrolleri (durum sunucudan; başka cihazdan başlatılmış olabilir) ──
  const SlideUI = {
    state: { active: false },
    sync(st) {
      this.state = st || { active: false };
      const box = $('#slideshow');
      box.hidden = !this.state.active;
      if (!this.state.active) return;
      $('#slideshow-info').textContent = `🖼️ ${this.state.index + 1}/${this.state.total} · ${this.state.title || ''}${this.state.paused ? ' · duraklatıldı' : ` · ${this.state.seconds} sn`}`;
      $('#slide-pp').textContent = this.state.paused ? '▶︎' : '⏸';
      $('#slide-pp').title = this.state.paused ? 'Devam' : 'Duraklat';
    },
    async control(action) {
      try {
        const data = await api('/api/slideshow/control', { method: 'POST', body: { action }, label: 'Slayt gösterisi' });
        this.sync(data.slideshow);
      } catch (err) { showError($('#upload-status'), err, 'Komut gönderilemedi'); }
    }
  };

  // Basılı tutunca tekrarlanan tuşlar (ses, kanal, yön)
  const REPEAT_CMDS = new Set(['volume_up', 'volume_down', 'channel_up', 'channel_down', 'up', 'down', 'left', 'right']);

  const Remote = {
    lastErrorAt: 0, powerArmedUntil: 0, skipClickUntil: 0,
    init() {
      $('#remote').addEventListener('click', (e) => {
        const b = e.target.closest('[data-cmd]'); if (!b) return;
        // Basılı tutup bırakınca gelen tıklama: tuş zaten tekrarlandı, bir daha gönderme
        if (Date.now() < this.skipClickUntil) { this.skipClickUntil = 0; return; }
        this.press(b.dataset.cmd, b);
      });
      this.initHold();
      // Büyük tuşlar: telefonda / gözü az görenler için kumanda tuşları büyür
      const big = $('#rc-toggle-big');
      const applyBig = (on) => { $('#remote').classList.toggle('is-big', on); big.setAttribute('aria-pressed', String(on)); store.set('sungate_rc_big', on); };
      applyBig(!!store.get('sungate_rc_big', false));
      big.addEventListener('click', () => applyBig(!$('#remote').classList.contains('is-big')));
      $('#now-zap').addEventListener('click', (e) => { if (e.target.closest('[data-act="zap-back"]')) Zapper.back(); });
      Touchpad.init();
      $('#rc-toggle-num').addEventListener('click', (e) => {
        const pad = $('#rc-numpad');
        pad.hidden = !pad.hidden;
        e.currentTarget.setAttribute('aria-expanded', String(!pad.hidden));
      });
      document.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target.closest('input, textarea, select, [contenteditable]') || Modal.topOpen()) return;
        if (e.code === 'Backspace' && Zapper.active() && Zapper.prev) { e.preventDefault(); Zapper.back(); return; }
        const map = { Space: 'playpause', ArrowLeft: 'rewind', ArrowRight: 'fast_forward', ArrowUp: 'volume_up', ArrowDown: 'volume_down', KeyM: 'mute', PageUp: 'channel_up', PageDown: 'channel_down' };
        let cmd = map[e.code];
        // Rakam tuşları sadece kanal gezme modunda (listedeki kanal numarası)
        const digit = /^(Digit|Numpad)(\d)$/.exec(e.code);
        if (!cmd && digit && Zapper.active()) cmd = `num${digit[2]}`;
        if (!cmd) return;
        e.preventDefault();
        this.press(cmd, $(`#remote [data-cmd="${cmd}"]`));
      });
    },
    /** Ses / kanal / yön tuşu basılı tutulunca tuş tekrar tekrar gönderilir (bir önceki gitmeden yenisi gönderilmez) */
    initHold() {
      let hold = null;
      const stop = () => {
        if (!hold) return;
        clearTimeout(hold.timer); clearTimeout(hold.next);
        if (hold.fired) this.skipClickUntil = Date.now() + 400;
        hold = null;
      };
      $('#remote').addEventListener('pointerdown', (e) => {
        const b = e.target.closest('[data-cmd]');
        if (!b || !REPEAT_CMDS.has(b.dataset.cmd) || e.button > 0) return;
        stop();
        const h = hold = { fired: false };
        const cmd = b.dataset.cmd, gap = cmd.startsWith('volume') ? 150 : 250;
        const tick = async () => {
          if (hold !== h) return;
          h.fired = true;
          await this.press(cmd, b);
          if (hold === h) h.next = setTimeout(tick, gap);
        };
        h.timer = setTimeout(tick, 450);
        b.addEventListener('pointerleave', stop, { once: true });
      });
      for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, stop);
      // Uzun basışta telefonun "kopyala / menü" balonu çıkmasın
      $('#remote').addEventListener('contextmenu', (e) => { if (e.target.closest('[data-cmd]')) e.preventDefault(); });
    },
    async press(cmd, btn) {
      if (cmd === 'playpause') cmd = NowPlaying.current && NowPlaying.current.isPlaying === false ? 'play' : 'pause';
      // Güç tuşu yanlışlıkla basılmasın: 3 saniye içinde ikinci basışta gider
      if (cmd === 'power' && btn) {
        if (Date.now() > this.powerArmedUntil) {
          this.powerArmedUntil = Date.now() + 3000;
          btn.classList.add('is-armed');
          setTimeout(() => btn.classList.remove('is-armed'), 3000);
          if (navigator.vibrate) navigator.vibrate([15, 60, 15]);
          toast('info', 'Güç tuşu: onaylamak için 3 saniye içinde bir daha bas');
          return;
        }
        this.powerArmedUntil = 0;
        btn.classList.remove('is-armed');
      }
      if (btn) {
        btn.classList.add('is-pressed'); setTimeout(() => btn.classList.remove('is-pressed'), 160);
        // Telefonda tuşa basıldığı hissedilsin
        if (navigator.vibrate && matchMedia('(pointer: coarse)').matches) navigator.vibrate(10);
      }
      // Bir listeden kanal açıksa KNL +/− ve rakamlar o listede gezinir (TV'ye tuş gönderilmez).
      // Liste yoksa tuşlar TV'ye gider (TV'nin kendi uydu kanalları değişir).
      if (Zapper.active()) {
        if (cmd === 'channel_up' && Zapper.step(+1)) return;
        if (cmd === 'channel_down' && Zapper.step(-1)) return;
        const n = /^num(\d)$/.exec(cmd);
        if (n && Zapper.digit(n[1])) return;
      }
      if (cmd === 'stop') Zapper.clear();
      try {
        const data = await api('/api/remote', { method: 'POST', body: { command: cmd, tvIp: Settings.tvIp() || undefined }, timeout: 12000, label: `Kumanda (${cmd})` });
        btn && btn.classList.remove('is-error');
        if (cmd === 'pause') NowPlaying.setPlaying(false);
        if (cmd === 'play') NowPlaying.setPlaying(true);
        if (cmd === 'stop') { NowPlaying.set(null); NowPlaying.stoppedAt = Date.now(); toast('info', 'Oynatma durduruldu'); }
        if (data.playback && cmd !== 'stop') NowPlaying.current && Object.assign(NowPlaying.current, { tvIp: data.playback.tvIp });
      } catch (err) {
        btn && btn.classList.add('is-error');
        // Art arda basışlarda bildirim yağmuru olmasın
        if (Date.now() - this.lastErrorAt > 4000) {
          toast('error', `Kumanda komutu gönderilemedi`, { text: err.message, hint: err.hint, logId: LogStore.client.at(-1)?.id });
          this.lastErrorAt = Date.now();
        }
      }
    }
  };

  // ── Canlı yayın kaydı ──
  const Record = {
    status: { active: false }, recordable: false, timer: null, listCache: [],
    init() {
      $('#btn-record').addEventListener('click', () => this.toggle());
      $('#recordings-list').addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        const r = this.listCache.find(x => x.fileName === b.closest('[data-file]').dataset.file); if (!r) return;
        if (b.dataset.act === 'play') this.play(r);
        else if (b.dataset.act === 'del') this.remove(r);
        else if (b.dataset.act === 'mp4') this.toMp4(r, b);
        else if (b.dataset.act === 'clip') this.toggleClip(r, b.closest('[data-file]'));
        else if (b.dataset.act === 'clip-go') this.clip(r, b);
      });
      this.loadList();
    },
    /** Sunucudan gelen durumu uygula (sağlık kontrolü veya kayıt işlemleri sonrası) */
    sync(status) {
      const wasActive = this.status.active;
      this.status = status || { active: false };
      if (wasActive && !this.status.active) this.loadList(); // kayıt bitti → listeye ekle
      this.render();
    },
    render() {
      const box = $('#rec-box');
      const active = !!this.status.active;
      box.hidden = !active && !this.recordable;
      box.classList.toggle('is-recording', active);
      clearInterval(this.timer);
      const label = $('#btn-record .btn__label');
      if (active) {
        label.textContent = 'Durdur';
        const tick = () => {
          const sec = (Date.now() - this.status.startedAt) / 1000;
          const mb = (this.status.bytes || 0) / 1048576;
          // Disk bu hızla ne kadar yeter? 3 saatten azsa uyar (kayıt 400 MB kalınca kendiliğinden durur)
          const fm = this.status.freeMinutes;
          const disk = fm !== null && fm !== undefined && fm < 180 ? ` · ⚠ disk ~${fm < 60 ? fm + ' dk' : Math.floor(fm / 60) + ' sa ' + (fm % 60) + ' dk'} yeter` : '';
          $('#rec-state').textContent = `● KAYIT ${fmtDuration(sec)}${mb ? ` · ${mb.toFixed(0)} MB` : ''} · en fazla ${this.status.maxMinutes} dk${disk}`;
        };
        tick(); this.timer = setInterval(tick, 1000);
      } else {
        label.textContent = 'Kaydet';
        $('#rec-state').textContent = 'Canlı yayın — kaydedilebilir';
      }
    },
    async toggle() {
      const btn = $('#btn-record');
      const restore = busy(btn);
      try {
        if (this.status.active) {
          await api('/api/record/stop', { method: 'POST', label: 'Kaydı durdurma' });
          toast('info', 'Kayıt durduruluyor', { text: 'Birkaç saniye içinde "Dosyalar › Kayıtlar"da görünür.' });
          this.sync({ active: false });
        } else {
          const res = await api('/api/record/start', { method: 'POST', body: { maxMinutes: 180 }, timeout: 30000, label: 'Kayıt başlatma' });
          toast('success', 'Kayıt başladı', { text: `${res.status.title} · en fazla ${res.status.maxMinutes} dk. Durdurmak için tekrar basın.` });
          this.sync(res.status);
        }
      } catch (err) {
        toast('error', err.message, { hint: err.hint, logId: LogStore.client.at(-1)?.id });
      } finally { restore(); }
    },
    async loadList() {
      try {
        const data = await api('/api/record', { quiet: true });
        this.listCache = data.recordings || [];
        if (data.status) { this.status = data.status; this.render(); }
        this.renderList();
      } catch { /* sunucu kapalıysa sağlık kontrolü söyler */ }
    },
    renderList() {
      $('#recordings-card').hidden = !this.listCache.length;
      $('#recordings-list').innerHTML = this.listCache.map(r => {
        const name = r.fileName.replace(/\.(ts|mp4)$/i, '').replace(/_/g, ' ');
        const isTs = /\.ts$/i.test(r.fileName);
        return `<li class="list__item" data-file="${escapeHtml(r.fileName)}">
          <span class="list__icon">${icon('film')}</span>
          <span class="list__name">${escapeHtml(name)}<span class="list__sub">${isTs ? 'TS' : 'MP4'} · ${escapeHtml(fmtMB(r.size))} · ${escapeHtml(fmtAgo(new Date(r.date).toISOString()))}${r.converting ? ' · MP4\'e çevriliyor…' : ''}</span></span>
          <span class="list__actions">
            <button class="btn btn--secondary btn--sm" data-act="play" type="button">${icon('play')}TV'de aç</button>
            <button class="btn btn--secondary btn--sm" data-act="clip" type="button" title="Kayıttan bir bölümü ayrı dosya olarak çıkar (isteğe bağlı dikey 9:16)">✂ Kesit</button>
            ${isTs ? `<button class="btn btn--secondary btn--sm" data-act="mp4" type="button" title="Telefonda ve bilgisayarda her oynatıcıda açılır; görüntü bozulmaz, birkaç saniye sürer"${r.converting ? ' disabled' : ''}>MP4'e çevir</button>` : ''}
            <a class="icon-btn icon-btn--sm" href="/api/record/file/${encodeURIComponent(r.fileName)}" download title="Bu cihaza indir">${icon('download')}</a>
            <button class="icon-btn icon-btn--sm" data-act="del" type="button" title="Kaydı sil"${r.converting ? ' disabled' : ''}>${icon('trash')}</button>
          </span>
        </li>`;
      }).join('');
    },
    play(r) {
      const title = r.fileName.replace(/\.(ts|mp4)$/i, '').replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}_/, '');
      castVideo({ videoUrl: r.path, title, useFfmpeg: Settings.useFfmpeg(), statusEl: $('#recordings-status'), button: null, history: { kind: 'local', title, url: r.path } });
    },
    async toMp4(r, btn) {
      const restore = busy(btn, 'Çevriliyor…');
      try {
        const data = await api(`/api/record/${encodeURIComponent(r.fileName)}/mp4`, { method: 'POST', timeout: 600000, label: "MP4'e çevirme" });
        this.listCache = data.recordings || [];
        this.renderList();
        toast('success', 'MP4 hazır', { text: `${data.fileName} — indirme düğmesiyle telefona alabilirsiniz.` });
      } catch (err) {
        restore();
        showError($('#recordings-status'), err, "MP4'e çevrilemedi");
      }
    },
    /** Kayıt satırının altında kesit formu (başlangıç, bitiş, biçim) */
    toggleClip(r, li) {
      const open = li.querySelector('.clip-form');
      if (open) { open.remove(); return; }
      li.insertAdjacentHTML('beforeend', `<div class="clip-form">
        <label class="select"><span class="field__label">Başlangıç</span><input class="field__input field__input--boxed" data-clip="start" placeholder="1:05:30" inputmode="numeric"></label>
        <label class="select"><span class="field__label">Bitiş</span><input class="field__input field__input--boxed" data-clip="end" placeholder="1:07:00" inputmode="numeric"></label>
        <label class="select"><span class="field__label">Biçim</span><select data-clip="format">
          <option value="copy">Yatay, aynen (birkaç saniye)</option>
          <option value="vertical">Dikey 9:16, ortadan kırp</option>
          <option value="blur">Dikey 9:16, tamamı + bulanık arka</option>
        </select></label>
        <button class="btn btn--primary btn--sm" data-act="clip-go" type="button">Kesit al</button>
        <p class="clip-form__note">Süreleri saat:dakika:saniye (1:05:30) ya da dakika:saniye (5:30) yazın. Aynen kesit en yakın anahtar kareden başlar; dikey kesit yeniden kodlanır (en fazla 15 dk).</p>
      </div>`);
      li.querySelector('[data-clip="start"]').focus();
    },
    async clip(r, btn) {
      const form = btn.closest('.clip-form');
      // Burada "5:30" = 5 dakika 30 saniye (kayıt içinde gezinirken doğal olan bu)
      const sec = (v) => {
        const p = String(v).trim().split(':').map(Number);
        if (!p.length || p.some(n => !Number.isFinite(n))) return NaN;
        return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p.length === 2 ? p[0] * 60 + p[1] : p[0] * 60;
      };
      const start = sec(form.querySelector('[data-clip="start"]').value);
      const end = sec(form.querySelector('[data-clip="end"]').value);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return showError($('#recordings-status'), new ApiError({ message: 'Başlangıç ve bitişi yazın.', hint: 'Örnek: 1:05:30 ve 1:07:00' }), 'Kesit alınamadı');
      const restore = busy(btn, 'Hazırlanıyor…');
      try {
        const data = await api(`/api/record/${encodeURIComponent(r.fileName)}/clip`, {
          method: 'POST', timeout: 900000, label: 'Kesit alma',
          body: { start, end, format: form.querySelector('[data-clip="format"]').value }
        });
        this.listCache = data.recordings || [];
        this.renderList();
        toast('success', 'Kesit hazır', { text: `${data.fileName} — indirme düğmesiyle telefona alabilirsiniz.` });
      } catch (err) {
        restore();
        showError($('#recordings-status'), err, 'Kesit alınamadı');
      }
    },
    async remove(r) {
      if (!confirm(t('"{0}" kaydı kalıcı olarak silinsin mi? ({1})', r.fileName, fmtMB(r.size)))) return;
      try {
        const data = await api(`/api/record/${encodeURIComponent(r.fileName)}`, { method: 'DELETE', label: 'Kayıt silme' });
        this.listCache = data.recordings || [];
        this.renderList();
        toast('info', 'Kayıt silindi');
      } catch (err) { showError($('#recordings-status'), err, 'Silinemedi'); }
    }
  };

  // ── Zamanlı yayın ──
  const Schedules = {
    items: [],
    init() {
      $('#sch-days').addEventListener('click', (e) => {
        const b = e.target.closest('[data-day]'); if (!b) return;
        b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
      });
      $('#schedule-form-wrap').addEventListener('click', (e) => {
        const p = e.target.closest('[data-preset]'); if (!p) return;
        const set = { all: [0, 1, 2, 3, 4, 5, 6], week: [1, 2, 3, 4, 5], weekend: [0, 6] }[p.dataset.preset];
        $$('#sch-days [data-day]').forEach(b => b.setAttribute('aria-pressed', String(set.includes(Number(b.dataset.day)))));
      });
      $('#sch-channel').addEventListener('change', () => { $('#sch-url-wrap').hidden = $('#sch-channel').value !== '__custom'; });
      $('#sch-action').addEventListener('change', () => {
        const rec = $('#sch-action').value === 'record';
        $('#sch-duration-wrap').hidden = !rec;
        $('#sch-power-wrap').hidden = rec; // kayıtta TV açılmaz
      });
      $('#schedule-form-wrap').addEventListener('toggle', () => { if ($('#schedule-form-wrap').open) this.fillChannels(); });
      $('#btn-sch-add').addEventListener('click', () => this.add());
      $('#schedule-list').addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        const s = this.items.find(x => x.id === b.closest('[data-id]').dataset.id); if (!s) return;
        if (b.dataset.act === 'del') this.remove(s);
        else if (b.dataset.act === 'run') this.runNow(s, b);
      });
      $('#schedule-list').addEventListener('change', (e) => {
        const t = e.target.closest('[data-act="toggle"]'); if (!t) return;
        const s = this.items.find(x => x.id === t.closest('[data-id]').dataset.id);
        if (s) this.save({ ...s, enabled: t.checked }, 'Program güncellendi');
      });
      this.load();
    },
    fillChannels() {
      const sel = $('#sch-channel');
      const keep = sel.value;
      const favs = Favorites.list();
      sel.innerHTML =
        `<optgroup label="Ulusal kanallar">${NATIONAL_CHANNELS.map(c => `<option value="${escapeHtml(c.url)}">${escapeHtml(c.name)}</option>`).join('')}</optgroup>` +
        (favs.length ? `<optgroup label="Favorilerim">${favs.map(c => `<option value="${escapeHtml(c.url)}">${escapeHtml(c.name)}</option>`).join('')}</optgroup>` : '') +
        '<option value="__custom">Başka bir link…</option>';
      if (keep) sel.value = keep;
      $('#sch-url-wrap').hidden = sel.value !== '__custom';
    },
    async load() {
      try {
        const data = await api('/api/schedules', { quiet: true });
        this.items = data.schedules || [];
        this.render();
      } catch { /* sağlık kontrolü sunucu durumunu gösterir */ }
    },
    render() {
      const list = $('#schedule-list');
      if (!this.items.length) { list.innerHTML = '<li class="muted" style="padding:4px 2px">Henüz program yok.</li>'; return; }
      list.innerHTML = this.items.map(s => {
        const next = s.next ? new Date(s.next) : null;
        const nextText = next ? `Sonraki: ${next.toLocaleDateString(LOCALE, { weekday: 'long' })} ${s.time}` : 'Kapalı';
        return `<li class="list__item ${s.enabled ? '' : 'is-off'}" data-id="${escapeHtml(s.id)}">
          <span class="sch__time">${escapeHtml(s.time)}</span>
          <span class="list__name">${escapeHtml(s.title)}<span class="list__sub">${escapeHtml(s.summary.replace(` · ${s.title}`, ''))} · ${escapeHtml(nextText)}</span></span>
          <span class="list__actions">
            <label class="toggle sch__toggle" title="Aç / kapat"><input type="checkbox" data-act="toggle" ${s.enabled ? 'checked' : ''}><span class="toggle__track"></span></label>
            <button class="btn btn--ghost btn--sm" data-act="run" type="button" title="${s.action === 'record' ? 'Saatini beklemeden kaydı şimdi başlat' : 'Saatini beklemeden şimdi TV\'de aç'}">${icon('play')}${s.action === 'record' ? 'Şimdi kaydet' : 'Dene'}</button>
            <button class="icon-btn icon-btn--sm" data-act="del" type="button" title="Sil">${icon('trash')}</button>
          </span>
        </li>`;
      }).join('');
    },
    async save(body, okText) {
      const statusEl = $('#schedule-status');
      try {
        const data = await api('/api/schedules', { method: 'POST', body, label: 'Zamanlı yayın' });
        this.items = data.schedules || [];
        this.render();
        toast('success', okText);
        return true;
      } catch (err) {
        showError(statusEl, err, 'Kaydedilemedi');
        return false;
      }
    },
    async add() {
      const sel = $('#sch-channel');
      const custom = sel.value === '__custom';
      const url = custom ? $('#sch-url').value.trim() : sel.value;
      const title = custom ? (Send.titleFor(url) || 'Zamanlı yayın') : sel.options[sel.selectedIndex].textContent;
      const days = $$('#sch-days [aria-pressed="true"]').map(b => Number(b.dataset.day));
      const restore = busy($('#btn-sch-add'), 'Kaydediliyor…');
      const action = $('#sch-action').value;
      const ok = await this.save({
        url, title, time: $('#sch-time').value, days, once: $('#sch-once').checked,
        action, durationMin: Number($('#sch-duration').value) || 120,
        powerOn: action === 'play' && $('#sch-power').checked
      }, action === 'record' ? `Zamanlı kayıt kaydedildi: ${title}` : `Program kaydedildi: ${title}`);
      restore();
      if (ok) { setStatus($('#schedule-status'), null); $('#schedule-form-wrap').open = false; }
    },
    async remove(s) {
      try {
        const data = await api(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE', label: 'Program silme' });
        this.items = data.schedules || [];
        this.render();
        toast('info', `Program silindi: ${s.title}`);
      } catch (err) { showError($('#schedule-status'), err, 'Silinemedi'); }
    },
    async runNow(s, btn) {
      const restore = busy(btn, 'Açılıyor…');
      try {
        await api(`/api/schedules/${encodeURIComponent(s.id)}/run`, { method: 'POST', timeout: 180000, label: 'Program deneme' });
        if (s.action === 'record') { toast('success', `Kayıt başladı: ${s.title}`, { text: `${s.durationMin} dk sürecek; kumandadan durdurabilirsiniz.` }); Health.check(); }
        else toast('success', `${s.title} TV'de açılıyor`);
      } catch (err) { showError($('#schedule-status'), err, 'Açılamadı'); }
      finally { restore(); }
    }
  };

  // ── Uyku zamanlayıcısı (sunucuda çalışır; bu sadece görüntü ve kontrol) ──
  // ── Boşta ekran: TV'de saat, hava durumu, fotoğraflar (sunucuda üretilen canlı yayın) ──
  // Zaman makinesi (src/TimeMachine.js): seçilen yılın televizyonu
  const TimeMachineUI = {
    st: { active: false }, touched: false, busy: false,
    DECADES: { 1960: "60'lar", 1970: "70'ler", 1980: "80'ler", 1990: "90'lar", 2000: "2000'ler", 2010: "2010'lar" },
    init() {
      const range = $('#tm-range');
      try {
        const y = Number(localStorage.getItem('sungate-tm-year'));
        if (y >= Number(range.min) && y <= Number(range.max)) range.value = String(y);
        $('#tm-crt').checked = localStorage.getItem('sungate-tm-crt') !== '0';
      } catch (e) { /* gizli pencere */ }
      range.addEventListener('input', () => { this.touched = true; this.render(); });
      const step = (d) => { range.value = String(Number(range.value) + d); this.touched = true; this.render(); };
      $('#tm-minus').addEventListener('click', () => step(-1));
      $('#tm-plus').addEventListener('click', () => step(1));
      $('#tm-random').addEventListener('click', () => {
        // Arşivin en dolu olduğu yıllar
        let y; do { y = 1974 + Math.floor(Math.random() * 35); } while (y === Number(range.value));
        range.value = String(y);
        this.go();
      });
      $('#tm-go').addEventListener('click', () => this.go());
      $('#tm-crt').addEventListener('change', () => {
        try { localStorage.setItem('sungate-tm-crt', $('#tm-crt').checked ? '1' : '0'); } catch (e) { /* gizli pencere */ }
        if (this.st.active) this.go(this.st.year);
      });
      $('#tm-skip').addEventListener('click', () => this.post('next', undefined, 'Sıradaki programa geçiliyor'));
      $('#tm-stop').addEventListener('click', async () => { if (await this.post('stop')) NowPlaying.set(null); });
      this.render();
    },
    async go(year = Number($('#tm-range').value)) {
      try { localStorage.setItem('sungate-tm-year', String(year)); } catch (e) { /* gizli pencere */ }
      this.touched = true;
      const was = this.st.active;
      if (await this.post('start', { year, crt: $('#tm-crt').checked, tvIp: Settings.tvIp() || undefined }, was ? 'Kanal değişiyor' : "Zaman makinesi TV'de açıldı")) {
        this.touched = false;
        this.render();
        Health.check(true);
      }
    },
    async post(what, body, done) {
      if (this.busy) return false;
      this.busy = what;
      this.render();
      try {
        const res = await api(`/api/timemachine/${what}`, { method: 'POST', body, timeout: 90000, label: 'Zaman makinesi' });
        this.st = res.timeMachine;
        if (done) toast('success', done, what === 'start' && !this.st.now ? {} : { text: "TV'de birkaç saniye içinde görünür." });
        return true;
      } catch (err) {
        toast('error', 'Zaman makinesi çalıştırılamadı', { text: err.message, hint: err.hint });
        return false;
      } finally { this.busy = false; this.render(); }
    },
    sync(st) { if (!st || this.busy) return; this.st = st; this.render(); },
    render() {
      const { st } = this, on = !!st.active, range = $('#tm-range');
      // Yıl başka cihazdan değiştiyse kadran da ona gelir; kullanıcı çevirdiyse dokunulmaz
      if (on && !this.touched) range.value = String(st.year);
      const y = Number(range.value);
      $('#tm-year').textContent = String(y);
      $('#tm-decade').textContent = this.DECADES[Math.floor(y / 10) * 10] || '';
      $('#tm').classList.toggle('is-active', on);
      $('#tm-state').textContent = this.busy === 'start' || st.starting || st.changing ? 'Arşiv taranıyor…' : on ? `Yayında · ${st.year}` : '';
      $('#tm-help').hidden = on;
      $('#tm-now').hidden = !on || !st.now;
      if (on && st.now) {
        $('#tm-now-kind').textContent = st.now.kind;
        $('#tm-now-title').textContent = st.now.title;
        $('#tm-next').textContent = st.next && st.next.length ? t('Sırada: {0}', st.next.map(v => v.title).join('  ·  ')) : '';
      }
      $('#tm-go-label').textContent = on && y !== st.year ? 'Bu yıla git' : on ? 'Yayında' : "TV'de aç";
      for (const id of ['tm-go', 'tm-random', 'tm-skip', 'tm-stop', 'tm-crt']) $(`#${id}`).disabled = !!this.busy;
      if (on && y === st.year) $('#tm-go').disabled = true;
      $('#tm-skip').hidden = $('#tm-stop').hidden = !on;
    }
  };

  // "Hangi yıl?" yarışması (src/YearGame.js): TV eski görüntü oynatır, telefonlar yılı tahmin eder
  const YearGameUI = {
    st: { active: false, players: [] }, busy: false, qrFor: '',
    init() {
      $('#yg-go').addEventListener('click', async () => {
        if (await this.post('start', { count: Number($('#yg-count').value), tvIp: Settings.tvIp() || undefined })) {
          toast('success', "Yarışma TV'de açıldı", { text: 'Herkes karekodu okutunca oyunu başlatın.' });
          Health.check(true);
        }
      });
      $('#yg-begin').addEventListener('click', () => this.post('begin'));
      $('#yg-stop').addEventListener('click', async () => { if (await this.post('stop')) NowPlaying.set(null); });
      this.render();
    },
    async post(what, body) {
      if (this.busy) return false;
      this.busy = what;
      this.render();
      try {
        this.st = (await api(`/api/yeargame/${what}`, { method: 'POST', body, timeout: 60000, label: 'Hangi yıl? yarışması' })).yearGame;
        return true;
      } catch (err) {
        toast('error', 'Yarışma çalıştırılamadı', { text: err.message, hint: err.hint });
        return false;
      } finally { this.busy = false; this.render(); }
    },
    async sync(st) {
      if (!st || this.busy) return;
      if (!st.active) { this.st = { ...st, players: [] }; return this.render(); }
      try { this.st = (await api('/api/yeargame', { quiet: true })).yearGame; } catch (e) { /* eldeki durumla sürer */ }
      this.render();
    },
    render() {
      const { st } = this, on = !!st.active, lobby = on && st.phase === 'lobby';
      $('#yg').classList.toggle('is-active', on);
      $('#yg-state').textContent = this.busy === 'start' || st.starting ? 'Hazırlanıyor…' : !on ? '' : lobby ? 'Oyuncular bekleniyor'
        : st.phase === 'final' ? 'Oyun bitti' : st.no ? `Soru ${st.no} / ${st.total}` : 'Başlıyor…';
      $('#yg-help').hidden = on && st.players.length > 0;
      $('#yg-players').hidden = !on || !st.players.length;
      const scores = st.players.some(p => p.score > 0);
      $('#yg-players').replaceChildren(...st.players.map(p => {
        const li = document.createElement('li'), name = document.createElement('span');
        name.textContent = p.name;
        li.append(name);
        if (scores) { const b = document.createElement('b'); b.textContent = String(p.score); li.append(b); }
        return li;
      }));
      $('#yg-count').hidden = $('#yg-go').hidden = on;
      $('#yg-begin').hidden = !lobby;
      $('#yg-join').hidden = $('#yg-stop').hidden = !on;
      for (const id of ['yg-go', 'yg-begin', 'yg-stop']) $(`#${id}`).disabled = !!this.busy;
      if (lobby && !st.players.length) $('#yg-begin').disabled = true;
      // Karekod yalnız yeni açılışta yüklenir
      $('#yg-qr').hidden = !on;
      if (on && st.joinUrl && this.qrFor !== st.joinUrl) {
        this.qrFor = st.joinUrl;
        $('#yg-join').href = st.joinUrl;
        $('#yg-qr').src = `/api/yeargame/qr.svg?${Date.now()}`;
      }
    }
  };

  // Çoklu ekran (src/MultiView.js): 2–4 canlı kanal aynı anda, ses dokunulan kanaldan
  const MultiUI = {
    st: { active: false, channels: [] }, picking: false, picked: [], busy: false, max: 4,
    init() {
      $('#mv-pick').addEventListener('click', () => (this.picking ? this.cancel() : this.pick()));
      $('#mv-cancel').addEventListener('click', () => this.cancel());
      $('#mv-edit').addEventListener('click', () => this.pick());
      $('#mv-go').addEventListener('click', () => this.go());
      $('#mv-stop').addEventListener('click', async () => { if (await this.post('stop')) { NowPlaying.set(null); Health.check(true); } });
      $('#mv-screen').addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]'); if (!b) return;
        const i = Number(b.dataset.i);
        if (i !== this.st.sound) this.post('sound', { index: i }, t('Ses: {0}', this.st.channels[i].name));
      });
      $('#mv-full').addEventListener('click', () => this.full());
    },
    /** Kanal adresleri sağlık bilgisinde yoktur; gerekince ayrıca istenir */
    async withUrls() {
      try { this.st = (await api('/api/multiview', { quiet: true })).multiView; } catch (e) { /* eldeki durumla sürer */ }
      return this.st.channels.filter(c => c.url);
    },
    async full() {
      const list = await this.withUrls();
      const c = list[this.st.sound];
      if (c) Zapper.play(list.map(x => ({ name: x.name, url: x.url })), list.indexOf(c), 'Çoklu ekran', $('#home-status'));
    },
    async pick() {
      this.picked = this.st.active ? (await this.withUrls()).map(c => ({ name: c.name, url: c.url })) : [];
      this.picking = true;
      Home.renderLive();
      this.render();
    },
    cancel() { this.picking = false; this.picked = []; Home.renderLive(); this.render(); },
    /** Seçim sürerken kanal kartına dokunuldu. true: kart kanal açmasın */
    toggle(c) {
      if (!this.picking) return false;
      const at = this.picked.findIndex(x => x.url === c.url);
      if (at >= 0) this.picked.splice(at, 1);
      else if (this.picked.length >= this.max) toast('info', 'En çok 4 kanal seçilebilir', { text: 'Önce seçtiklerinden birini kaldır.' });
      else this.picked.push({ name: c.name, url: c.url });
      this.render();
      return true;
    },
    async go() {
      const was = this.st.active;
      if (await this.post('start', { channels: this.picked, tvIp: Settings.tvIp() || undefined }, was ? 'Kanallar değişiyor' : "Çoklu ekran TV'de açıldı")) {
        this.cancel();
        Health.check(true);
      }
    },
    async post(what, body, done) {
      if (this.busy) return false;
      this.busy = what;
      this.render();
      try {
        this.st = (await api(`/api/multiview/${what}`, { method: 'POST', body, timeout: 60000, label: 'Çoklu ekran' })).multiView;
        if (done) toast('success', done, what === 'start' && this.st.channels.length ? {} : { text: "TV'de birkaç saniye içinde duyulur." });
        return true;
      } catch (err) {
        toast('error', 'Çoklu ekran çalıştırılamadı', { text: err.message, hint: err.hint });
        return false;
      } finally { this.busy = false; this.render(); }
    },
    sync(st) { if (!st || this.busy) return; this.st = st; this.render(); },
    render() {
      const { st, picking, picked } = this;
      $('#mv').hidden = !st.active || picking;
      $('#mv-bar').hidden = !picking;
      $('#mv-pick').hidden = st.active && !picking;
      $('#mv-pick').setAttribute('aria-pressed', String(picking));
      $('#mv-go').disabled = !!this.busy || picked.length < 2;
      $('#mv-go-label').textContent = this.busy === 'start' ? 'Kanallar hazırlanıyor…' : picked.length ? t("TV'de aç ({0})", picked.length) : "TV'de aç";
      for (const id of ['mv-cancel', 'mv-full', 'mv-edit', 'mv-stop']) $(`#${id}`).disabled = !!this.busy;
      this.mark();
      if (!st.active) return;
      const html = st.channels.map((c, i) => `<button class="mv__tile${i === st.sound ? ' is-loud' : ''}" type="button" data-i="${i}" aria-pressed="${i === st.sound}">
        <b>${escapeHtml(c.name)}</b><small>${i === st.sound ? 'Ses burada' : c.state === 'failed' ? 'Yayın alınamıyor' : c.state === 'connecting' ? 'Bağlanıyor…' : ''}</small></button>`).join('');
      const box = $('#mv-screen');
      box.className = `mv__screen mv__screen--${st.channels.length}`;
      if (this.html !== html) { this.html = html; box.innerHTML = html; }
    },
    /** Kanal kartlarına seçim sırasını yazar (kartlar yeniden çizilince de çağrılır) */
    mark() {
      const row = $('#shelf-live-row');
      row.classList.toggle('is-picking', this.picking);
      $$('.live-card', row).forEach((el) => {
        const c = Home.live[Number(el.dataset.i)];
        const at = this.picking && c ? this.picked.findIndex(x => x.url === c.url) : -1;
        el.classList.toggle('is-picked', at >= 0);
        if (at >= 0) el.dataset.pick = String(at + 1); else delete el.dataset.pick;
      });
    }
  };

  const AmbientUI = {
    state: { active: false },
    init() {
      $('#ambient-start').addEventListener('click', (e) => this.start(e.currentTarget));
      $('#ambient-stop').addEventListener('click', (e) => this.stop(e.currentTarget));
      $('#ambient-settings').addEventListener('click', () => {
        RemoteSheet.close(); // telefonda kumanda perdesi ayarların önünde kalmasın
        Settings.open();
        setTimeout(() => { const c = $('#ambient-city'); c.scrollIntoView({ block: 'center' }); }, 60);
      });
      $('#quake-demo').addEventListener('click', async (e) => {
        const restore = busy(e.currentTarget);
        try {
          await api('/api/ambient/quake-demo', { method: 'POST', label: 'Deprem bildirimi' });
          toast('success', "Deneme uyarısı 1 dakika TV'de");
        } catch (err) {
          toast('error', 'Deneme gösterilemedi', { text: err.message, hint: err.hint });
        } finally { restore(); }
      });
    },
    /** Yeni deprem: her cihazda bir kez bildirim */
    quake(q) {
      if (!q) return;
      let seen = null;
      try { seen = localStorage.getItem('sungate-quake'); } catch (e) { /* gizli pencere */ }
      if (this.quakeKey === q.key || seen === q.key) return;
      this.quakeKey = q.key;
      try { localStorage.setItem('sungate-quake', q.key); } catch (e) { /* gizli pencere */ }
      toast('warn', q.title, { text: q.detail, duration: 30000 });
    },
    sync(st) {
      this.state = st || { active: false };
      const on = !!this.state.active;
      $('#ambient-box').classList.toggle('is-active', on);
      $('#ambient-stop').hidden = !on;
      $('#ambient-start').textContent = on ? 'Yeniden başlat' : "TV'de aç";
      const w = this.state.weather;
      $('#ambient-state').textContent = this.state.starting ? 'Hazırlanıyor…' : on ? (w ? `Açık · ${w.temp}° ${w.sky}` : 'Açık') : '';
    },
    async start(btn) {
      const restore = busy(btn, 'Hazırlanıyor…');
      try {
        const res = await api('/api/ambient/start', { method: 'POST', body: { tvIp: Settings.tvIp() || undefined }, timeout: 90000, label: 'Boşta ekran' });
        this.sync(res.ambient);
        toast('success', "Boşta ekran TV'de açıldı", { text: "TV'de başka bir şey açınca kendiliğinden kapanır." });
        Health.check(true);
      } catch (err) {
        toast('error', 'Boşta ekran açılamadı', { text: err.message, hint: err.hint });
      } finally { restore(); this.sync(this.state); } // busy() eski yazıyı geri koyar: güncel duruma göre yeniden yaz
    },
    async stop(btn) {
      const restore = busy(btn);
      try {
        const res = await api('/api/ambient/stop', { method: 'POST', label: 'Boşta ekran' });
        this.sync(res.ambient);
        NowPlaying.set(null);
        Health.check(true);
      } catch (err) {
        toast('error', 'Boşta ekran kapatılamadı', { text: err.message, hint: err.hint });
      } finally { restore(); this.sync(this.state); } // busy() eski yazıyı geri koyar: güncel duruma göre yeniden yaz
    }
  };

  const Sleep = {
    state: null, timer: null,
    init() {
      $('#sleep-buttons').addEventListener('click', (e) => {
        const b = e.target.closest('[data-min]'); if (!b) return;
        this.set(b.dataset.min === 'end' ? 'end' : Number(b.dataset.min), b);
      });
    },
    async set(minutes, btn) {
      const restore = busy(btn);
      try {
        const end = minutes === 'end';
        const body = end ? { untilEnd: true, powerOff: $('#sleep-power').checked } : { minutes, powerOff: $('#sleep-power').checked };
        const res = await api('/api/sleep', { method: 'POST', body, label: 'Uyku zamanlayıcısı' });
        this.sync(res.sleep);
        const when = end ? (res.sleep.atCredits ? 'Kapanış jeneriği başlayınca' : 'Bölüm bitince') : 'Süre dolunca';
        toast(minutes ? 'success' : 'info', end ? `🌙 Bu bölüm bitince kapanacak (≈ ${fmtDuration(res.sleep.remainingSec)})` : minutes ? `Uyku zamanlayıcısı: ${minutes} dk` : 'Uyku zamanlayıcısı iptal edildi',
          minutes ? { text: `${when} yayın durdurulacak${res.sleep.powerOff ? ' ve TV kapatılacak' : ''}.${end ? ' Sonraki bölüm açılmaz.' : ' Tarayıcıyı kapatsanız da çalışır.'}` } : {});
      } catch (err) {
        toast('error', 'Uyku zamanlayıcısı ayarlanamadı', { text: err.message, hint: err.hint });
      } finally { restore(); }
    },
    sync(s) {
      this.state = s && s.active ? { ...s, endsAt: Date.now() + s.remainingSec * 1000 } : null;
      clearInterval(this.timer);
      this.render();
      if (this.state) this.timer = setInterval(() => this.render(), 1000);
    },
    render() {
      const box = $('#sleep');
      const active = !!this.state;
      box.classList.toggle('is-active', active);
      $('#sleep-cancel').hidden = !active;
      // "Bu bölüm bitince" sadece sonu belli bir video oynarken
      const cur = NowPlaying.current;
      $('#sleep-end').hidden = !(cur && cur.seekable && cur.duration) && !(active && this.state.untilEnd);
      $$('#sleep-buttons [data-min]').forEach(b => b.classList.toggle('is-active', active && (b.dataset.min === 'end' ? !!this.state.untilEnd : !this.state.untilEnd && Number(b.dataset.min) === this.state.minutes)));
      if (!active) { $('#sleep-left').textContent = ''; return; }
      const left = (this.state.endsAt - Date.now()) / 1000;
      if (left <= 0) { $('#sleep-left').textContent = 'şimdi'; clearInterval(this.timer); return; }
      // Bölüm sonunda kapatmada duraklatınca kalan süre de durur
      if (this.state.untilEnd && NowPlaying.current && NowPlaying.current.isPlaying === false) this.state.endsAt += 1000;
      $('#sleep-left').textContent = `${this.state.untilEnd ? (this.state.atCredits ? 'jeneriğe ' : 'bölüm sonuna ') : ''}${fmtDuration(left)} kaldı${this.state.powerOff ? ' · TV kapanacak' : ''}`;
    }
  };

  // ════════════════════════════════════════════════════════════
  // 15. Ayarlar, sistem durumu, başlangıç
  // ════════════════════════════════════════════════════════════
  const Settings = {
    data: {},
    tvIp() { return (this.data.defaultTvIp || '').trim(); },
    useFfmpeg() { return !!this.data.useFfmpeg; },
    /** Bilgisayardaki dosyanın gönderim yöntemi (sunucudaki ConfigManager.localMode ile aynı) */
    localMode() { return this.data.localMode || (this.useFfmpeg() ? 'vod' : 'direct'); },
    init() {
      $('#btn-settings').addEventListener('click', () => this.open());
      $('#tv-chip').addEventListener('click', () => this.open());
      $('#btn-save-settings').addEventListener('click', () => this.save());
      $('#btn-os-check').addEventListener('click', () => this.checkOs());
      $('#btn-discover-tv').addEventListener('click', () => this.discover());
      const langSel = $('#ui-lang');
      langSel.value = I18N.lang === 'en' ? 'en' : 'tr';
      langSel.addEventListener('change', () => I18N.setLang(langSel.value));
      $('#btn-refresh-health').addEventListener('click', () => Health.check(true));
      $('#btn-ytdlp-update').addEventListener('click', async () => {
        const restore = busy($('#btn-ytdlp-update'), 'Güncelleniyor…');
        $('#ytdlp-info').textContent = 'yt-dlp güncelleniyor; internet hızına göre 10–60 saniye sürebilir…';
        try {
          const r = await api('/api/ytdlp/update', { method: 'POST', timeout: 200000, label: 'yt-dlp güncelleme' });
          $('#ytdlp-info').textContent = `${r.result || 'Tamam'}${r.version ? ` (sürüm ${r.version})` : ''}`;
          toast('success', 'yt-dlp güncellendi', { text: r.version ? `Sürüm: ${r.version}` : r.result });
          Health.check(true);
        } catch (err) {
          $('#ytdlp-info').textContent = `${err.message} ${err.hint || ''}`;
        } finally { restore(); }
      });
      $('#tv-ip').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.save(); });
      $('#btn-copy-phone-url').addEventListener('click', async () => {
        const ok = await copyText($('#phone-url').value);
        toast(ok ? 'success' : 'error', ok ? 'Adres kopyalandı' : 'Kopyalanamadı', ok ? { text: 'Telefona mesajla gönderip açabilirsiniz.' } : {});
      });
    },
    async load() {
      try {
        const res = await api('/api/settings', { label: 'Ayarları okuma', quiet: true });
        this.data = res.settings || {};
        $('#cast-ffmpeg').checked = this.useFfmpeg();
        $('#video-quality').value = this.data.defaultQuality || '720p';
      } catch { /* sunucu kapalı uyarısı sağlık kontrolünden gelir */ }
    },
    fill() {
      $('#tv-ip').value = this.data.defaultTvIp || '';
      $('#server-port').value = this.data.serverPort || 3000;
      $('#default-quality').value = this.data.defaultQuality || '720p';
      $('#default-encoder').value = this.data.defaultEncoder || 'libx264';
      $('#default-mode').value = this.data.defaultMode || 'pipe';
      $('#use-ffmpeg').checked = this.useFfmpeg();
      $('#normalize-audio').checked = !!this.data.normalizeAudio;
      $('#live-fruc').checked = this.data.liveFruc !== false;
      $('#picture-enhance').checked = this.data.pictureEnhance !== false;
      $('#auto-next-episode').checked = !!this.data.autoNextEpisode;
      $('#auto-update-ytdlp').checked = this.data.autoUpdateYtdlp !== false;
      $('#record-max-gb').value = this.data.recordMaxGb ? String(this.data.recordMaxGb) : '';
      $('#pc-sleep-min').value = this.data.pcSleepMin ? String(this.data.pcSleepMin) : '';
      $('#local-mode').value = this.data.localMode || '';
      $('#local-quality').value = this.data.localQuality || '';
      $('#prefer-audio').value = this.data.preferAudio || 'tr';
      $('#auto-subtitle').checked = this.data.autoSubtitle !== false;
      $('#auto-resume').checked = this.data.autoResume !== false;
      $('#black-bars').value = this.data.blackBars || 'auto';
      $('#auto-skip-intro').checked = this.data.autoSkipIntro !== false;
      $('#sponsor-block').checked = this.data.sponsorBlock !== false;
      $('#youtube-subtitles').checked = this.data.youtubeSubtitles === true;
      $('#os-key').value = this.data.osKey || '';
      $('#os-user').value = this.data.osUser || '';
      $('#os-pass').value = '';
      $('#os-pass').placeholder = this.data.osPassSet ? '•••••• (kayıtlı, değiştirmek için yaz)' : '';
      $('#subtitle-lang').value = this.data.subtitleLang || 'tr';
      $('#subtitle-autofind').checked = this.data.subtitleAutoFind !== false;
      $('#epg-url').value = this.data.epgUrl || '';
      $('#ambient-city').value = this.data.ambientCity || '';
      $('#ambient-seconds').value = String(this.data.ambientSeconds || 40);
      if (!$('#ambient-seconds').value) $('#ambient-seconds').value = '40';
      $('#ambient-auto').checked = this.data.ambientAuto === true;
      $('#ambient-city-photos').checked = this.data.ambientCityPhotos !== false;
      $('#ambient-places').value = this.data.ambientPlaces || '';
      $('#ambient-prayer').checked = this.data.ambientPrayer !== false;
      $('#ambient-market').checked = this.data.ambientMarket !== false;
      $('#ambient-qr').checked = this.data.ambientQr !== false;
      $('#ambient-team').value = this.data.ambientTeam || '';
      $('#quake-alert').checked = this.data.quakeAlert !== false;
      $('#quake-min').value = String(this.data.quakeMin || 3);
      if (!$('#quake-min').value) $('#quake-min').value = '3';
      EpgUI.renderStatus();
      setStatus($('#os-check-status'), null);
      setStatus($('#settings-status'), null);
      this.renderTvStatus();
    },
    /** İnternetten altyazı alanları (şifre boşsa değiştirilmez) */
    osPayload() {
      const out = {
        osKey: $('#os-key').value.trim(), osUser: $('#os-user').value.trim(),
        subtitleLang: $('#subtitle-lang').value, subtitleAutoFind: $('#subtitle-autofind').checked
      };
      if ($('#os-pass').value) out.osPass = $('#os-pass').value;
      return out;
    },
    /** "Kaydet ve dene": sadece altyazı ayarlarını kaydedip OpenSubtitles'a bağlanmayı dener */
    async checkOs() {
      const st = $('#os-check-status');
      const restore = busy($('#btn-os-check'), 'Deneniyor…');
      const prevKey = this.data.osKey || '';
      const payload = this.osPayload();
      try {
        if (!payload.osKey) return setStatus(st, 'error', { title: 'Önce API anahtarını yapıştır.' });
        const res = await api('/api/settings', { method: 'POST', body: payload, label: 'Altyazı ayarları' });
        this.data = res.settings || this.data;
        $('#os-pass').value = '';
        $('#os-pass').placeholder = this.data.osPassSet ? '•••••• (kayıtlı, değiştirmek için yaz)' : '';
        const r = await api('/api/subs/status?check=1', { timeout: 30000, label: 'OpenSubtitles bağlantısı' });
        setStatus(st, 'success', {
          title: r.loggedIn ? `Bağlandı ve oturum açıldı${r.allowed ? ` · günde ${r.allowed} indirme` : ''}` : 'Anahtar çalışıyor',
          hint: r.loggedIn ? '' : 'Kullanıcı adı girmeden de indirilebilir; günlük hak daha az olur.'
        });
      } catch (err) {
        // Çalışmayan anahtar kayıtlı kalmasın: öncekine dön
        if (err.code === 'OS_BAD_KEY' && prevKey !== payload.osKey) {
          try { this.data = (await api('/api/settings', { method: 'POST', body: { osKey: prevKey }, label: 'Altyazı ayarları' })).settings || this.data; } catch { /* önemli değil */ }
        }
        setStatus(st, 'error', { title: err.message, hint: err.hint, detail: err.detail });
      } finally { restore(); }
    },
    open(scrollToHealth = false) {
      this.fill();
      Modal.open('#settings-modal');
      Health.check(true);
      if (scrollToHealth) setTimeout(() => $('#health-list').scrollIntoView({ block: 'center' }), 50);
    },
    renderTvStatus() {
      const el = $('#tv-status-text');
      const tv = Health.last && Health.last.tv;
      el.className = 'help';
      if (tv && tv.online && tv.device) {
        el.classList.add('help--ok');
        el.textContent = `● ${tv.device.name} çevrimiçi (${tv.device.ip}:${tv.device.s_port})`;
      } else if (this.tvIp()) {
        el.textContent = 'TV\'den sinyal alınmıyor. TV açıksa adres yine de doğru olabilir; "TV\'yi bul" ile kontrol edin.';
      } else {
        el.textContent = 'Boş bırakılırsa komut ağdaki tüm cihazlara gönderilir. "TV\'yi bul" ile otomatik doldurun.';
      }
    },
    async discover() {
      const restore = busy($('#btn-discover-tv'), 'Aranıyor…');
      const el = $('#tv-status-text');
      el.className = 'help';
      el.textContent = 'Ağ dinleniyor… TV açık olmalı (en fazla 3 sn).';
      try {
        const res = await api('/api/discover', { method: 'POST', timeout: 10000, label: 'TV arama' });
        if (res.devices && res.devices.length) {
          const dev = res.devices[0];
          $('#tv-ip').value = dev.ip;
          el.classList.add('help--ok');
          el.textContent = `● ${dev.name} bulundu (${dev.ip}). Kaydetmeyi unutmayın.`;
          LogStore.add('success', `TV bulundu: ${dev.name} (${dev.ip})`);
        } else {
          el.classList.add('help--warn');
          el.textContent = 'TV bulunamadı. TV açık mı ve bilgisayarla aynı modeme mi bağlı? Bulunamazsa IP adresini TV\'nin ağ ayarlarından bakıp elle girin.';
        }
      } catch (err) {
        el.classList.add('help--warn');
        el.textContent = `${err.message} ${err.hint || ''}`;
      } finally { restore(); }
    },
    async save() {
      const statusEl = $('#settings-status');
      const ip = $('#tv-ip').value.trim();
      const port = parseInt($('#server-port').value, 10);
      if (ip && !/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(ip)) {
        return setStatus(statusEl, 'error', { title: 'IP adresi geçersiz (örnek: 192.168.1.52).' });
      }
      if (!(port >= 1 && port <= 65535)) {
        return setStatus(statusEl, 'error', { title: 'Port 1 ile 65535 arasında olmalı.' });
      }
      const payload = {
        defaultTvIp: ip, serverPort: port,
        defaultQuality: $('#default-quality').value,
        defaultEncoder: $('#default-encoder').value,
        defaultMode: $('#default-mode').value,
        useFfmpeg: $('#use-ffmpeg').checked,
        normalizeAudio: $('#normalize-audio').checked,
        liveFruc: $('#live-fruc').checked,
        pictureEnhance: $('#picture-enhance').checked,
        autoNextEpisode: $('#auto-next-episode').checked,
        autoUpdateYtdlp: $('#auto-update-ytdlp').checked,
        recordMaxGb: $('#record-max-gb').value.trim() === '' ? 0 : Number($('#record-max-gb').value),
        pcSleepMin: $('#pc-sleep-min').value.trim() === '' ? 0 : Number($('#pc-sleep-min').value),
        localMode: $('#local-mode').value,
        localQuality: $('#local-quality').value,
        preferAudio: $('#prefer-audio').value,
        autoSubtitle: $('#auto-subtitle').checked,
        autoResume: $('#auto-resume').checked,
        blackBars: $('#black-bars').value,
        autoSkipIntro: $('#auto-skip-intro').checked,
        sponsorBlock: $('#sponsor-block').checked,
        youtubeSubtitles: $('#youtube-subtitles').checked,
        epgUrl: $('#epg-url').value.trim(),
        ambientCity: $('#ambient-city').value.trim(),
        ambientSeconds: Number($('#ambient-seconds').value) || 40,
        ambientAuto: $('#ambient-auto').checked,
        ambientCityPhotos: $('#ambient-city-photos').checked,
        ambientPlaces: $('#ambient-places').value.trim(),
        ambientPrayer: $('#ambient-prayer').checked,
        ambientMarket: $('#ambient-market').checked,
        ambientQr: $('#ambient-qr').checked,
        ambientTeam: $('#ambient-team').value.trim(),
        quakeAlert: $('#quake-alert').checked,
        quakeMin: Number($('#quake-min').value) || 3,
        ...this.osPayload()
      };
      const restore = busy($('#btn-save-settings'), 'Kaydediliyor…');
      try {
        const portChanged = Number(this.data.serverPort) !== port;
        const res = await api('/api/settings', { method: 'POST', body: payload, label: 'Ayarları kaydetme' });
        this.data = res.settings || payload;
        $('#cast-ffmpeg').checked = this.useFfmpeg();
        $('#video-quality').value = this.data.defaultQuality;
        // Seçili dosyanın gönderim bilgisi yeni ayara göre yenilensin
        if (Local.video) Local.setVideo(Local.video);
        Modal.close('#settings-modal');
        toast('success', 'Ayarlar kaydedildi', portChanged ? { text: 'Yeni port, sunucu yeniden başlatılınca geçerli olur.' } : {});
        Health.check(true);
        EpgUI.reset(); // rehber adresi değişmiş olabilir
      } catch (err) {
        setStatus(statusEl, 'error', { title: err.message, hint: err.hint });
      } finally { restore(); }
    }
  };

  const Health = {
    last: null, down: false, timer: null,
    async check(renderList = false) {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.last = await res.json();
        if (this.down) {
          this.down = false;
          $('#server-banner').hidden = true;
          toast('success', 'Sunucu bağlantısı geri geldi');
          LogStore.add('success', 'Sunucu bağlantısı geri geldi');
          Settings.load();
        }
        this.renderChip();
        SlideUI.sync(this.last.slideshow);
        AmbientUI.sync(this.last.ambient);
        TimeMachineUI.sync(this.last.timeMachine);
        MultiUI.sync(this.last.multiView);
        YearGameUI.sync(this.last.yearGame);
        AmbientUI.quake(this.last.quake);
        // Kayıt durumu (başka cihazdan başlatılmış/bitmiş olabilir)
        const rec = this.last.recording || { active: false };
        if (rec.active !== !!Record.status.active || (rec.active && rec.bytes !== Record.status.bytes)) Record.sync(rec);
        // Oynatılan yayının kaydedilebilirliği
        const recordable = !!(this.last.playback && this.last.playback.recordable && this.last.playback.isPlaying);
        if (recordable !== Record.recordable) { Record.recordable = recordable; Record.render(); }
        // Favoriler başka cihazda değiştiyse çek
        if (typeof this.last.favoritesVersion === 'number' && this.last.favoritesVersion !== Favorites.version) Favorites.load();
        if (typeof this.last.queueVersion === 'number' && this.last.queueVersion !== Queue.version) Queue.load();
        // Uyku zamanlayıcısı başka cihazdan kurulduysa / süresi dolduysa eşitle
        const s = this.last.sleep;
        const localActive = !!Sleep.state;
        if (s && (s.active !== localActive || (s.active && Math.abs((Sleep.state.endsAt - Date.now()) / 1000 - s.remainingSec) > 5))) Sleep.sync(s);
        // Kumandayı sunucuyla eşitle: sayfa yenilenince süren yayın, başka cihazdan (telefon) ya da
        // zamanlı yayınla açılan yeni video, başka cihazdan yapılan duraklatma/dakikaya gitme.
        // (Eskiden bu bilgisayarda bir kez "Durdur"a basılınca telefondan açılan videolar sayfa
        // yenilenene kadar burada hiç görünmüyordu.)
        const spb = this.last.playback;
        const cur = NowPlaying.current;
        if (cur && spb && cur.startedAt === spb.startedAt) {
          // Intro / jenerik oynatma başladıktan sonra bulunabilir
          Object.assign(cur, { intro: spb.intro || null, credits: spb.credits || null, introDone: !!spb.introDone, chapters: spb.chapters || [] });
          NowPlaying.setAutoNext(spb.autoNext);
        }
        if (spb && spb.startedAt !== NowPlaying.syncedAt) {
          NowPlaying.set(spb);
        } else if (spb && cur && cur.startedAt === spb.startedAt && !Seek.busy
          && (cur.isPlaying !== spb.isPlaying || Math.abs(NowPlaying.position() - spb.positionSec) > 15)) {
          NowPlaying.set(spb);
        } else if (!spb && cur && cur.positionSec !== undefined) {
          NowPlaying.set(null); // başka cihazdan durduruldu
        }
        if (renderList || !$('#settings-modal').hidden) { this.renderList(); Settings.renderTvStatus(); }
      } catch {
        this.markDown();
      }
    },
    markDown() {
      if (!this.down) LogStore.add('error', 'Sunucuya ulaşılamıyor', { hint: 'Baslat.bat penceresi kapanmış olabilir.' });
      this.down = true;
      $('#server-banner').hidden = false;
      const chip = $('#tv-chip');
      chip.dataset.state = 'down';
      $('#tv-chip-label').textContent = 'Sunucu kapalı';
    },
    renderChip() {
      const chip = $('#tv-chip');
      const tv = this.last.tv;
      Satellite.applyCapability(tv.device);
      if (tv.online && tv.device) {
        chip.dataset.state = 'online';
        $('#tv-chip-label').textContent = `${tv.device.name} · ${tv.device.ip}`;
        chip.title = 'TV çevrimiçi — ayarlar için tıklayın';
      } else if (tv.ip) {
        chip.dataset.state = 'offline';
        $('#tv-chip-label').textContent = `${tv.ip} · sinyal yok`;
        chip.title = 'TV\'den son 15 saniyede sinyal gelmedi. TV kapalı olabilir; açıksa gönderim yine de çalışabilir.';
      } else {
        chip.dataset.state = 'unknown';
        $('#tv-chip-label').textContent = 'TV ayarlı değil';
        chip.title = 'TV IP adresini ayarlamak için tıklayın';
      }
    },
    renderList() {
      const h = this.last; if (!h) return;
      const phoneUrl = `http://${h.server.localIp}:${h.server.port}/#kumanda`;
      const qr = $('#phone-qr');
      if ($('#phone-url').value !== phoneUrl || qr.hidden) { qr.onload = () => { qr.hidden = false; }; qr.onerror = () => { qr.hidden = true; }; qr.src = `/api/phone-qr.svg?${encodeURIComponent(h.server.localIp)}`; }
      $('#phone-url').value = phoneUrl;
      const encName = { libx264: 'İşlemci (CPU)', nvenc: 'NVIDIA', qsv: 'Intel QuickSync' };
      const chosen = $('#default-encoder').value || Settings.data.defaultEncoder || 'libx264';
      const encOk = chosen === 'libx264' ? true : h.ffmpeg.encoders[chosen];
      const items = [
        { ok: true, name: 'Sunucu', text: `TV bu bilgisayara http://${h.server.localIp}:${h.server.port} adresinden bağlanır. (Node ${h.server.node})` },
        h.ffmpeg.available === null
          ? { ok: 'pending', name: 'FFmpeg', text: 'Kontrol ediliyor…' }
          : h.ffmpeg.available
            ? { ok: true, name: 'FFmpeg', text: 'Kurulu ve çalışıyor.' }
            : { ok: false, name: 'FFmpeg bulunamadı', text: 'Dönüştürme gerektiren yayınlar çalışmaz. FFmpeg\'i kurup PATH\'e ekleyin, sonra Baslat.bat\'ı yeniden açın.' },
        h.ffmpeg.available && encOk === false
          ? { ok: 'warn', name: `Kodlayıcı: ${encName[chosen]}`, text: 'Bu bilgisayarda çalışmıyor; otomatik olarak işlemci (CPU) kullanılacak.' }
          : h.ffmpeg.available ? { ok: true, name: `Kodlayıcı: ${encName[chosen]}`, text: 'Çalışıyor.' } : null,
        h.ffmpeg.fruc === true
          ? { ok: true, name: 'Maçlarda ara kare', text: 'Hazır: maç yayınları sesinden tanınır; 25/30 kare ekran kartıyla 50/60 kareye çıkarılır.' }
          : h.ffmpeg.fruc === false && h.ffmpeg.encoders && h.ffmpeg.encoders.nvenc
            ? { ok: 'warn', name: 'Maçlarda ara kare', text: 'Kullanılamıyor: ara kare eklemek için vendor/ffmpeg klasöründe FFmpeg 9.1 (full build) gerekir.' }
            : null,
        h.ytdlp.available
          ? (h.ytdlp.ageDays !== null && h.ytdlp.ageDays > 14
            ? { ok: 'warn', name: `yt-dlp ${h.ytdlp.version || ''}`, text: `${h.ytdlp.ageDays} günlük sürüm. Bazı siteler çözülemeyebilir; aşağıdan güncelleyin.${h.ytdlp.updating ? ' (Şu an güncelleniyor…)' : ''}` }
            : { ok: true, name: `yt-dlp ${h.ytdlp.version || ''}`, text: `${h.ytdlp.ageDays !== null ? h.ytdlp.ageDays + ' günlük sürüm. ' : ''}YouTube ve 1800+ sitedeki videolar çözülebilir.${h.ytdlp.updating ? ' (Şu an güncelleniyor…)' : ''}` })
          : { ok: false, name: 'yt-dlp bulunamadı', text: 'YouTube/Twitch linkleri çalışmaz. SunGate uygulamasını Baslat dosyasıyla yeniden açın; yt-dlp kendiliğinden indirilir.' },
        h.tv.online
          ? { ok: true, name: 'TV', text: `${h.tv.device.name} çevrimiçi (${h.tv.device.ip}).` }
          : h.tv.ip
            ? { ok: 'warn', name: 'TV', text: `${h.tv.ip} adresinden sinyal alınmıyor${h.tv.lastSeenSec !== null ? ` (son sinyal ${h.tv.lastSeenSec} sn önce)` : ''}. TV kapalı olabilir.` }
            : { ok: false, name: 'TV', text: 'TV adresi ayarlı değil. Yukarıdan "TV\'yi bul" düğmesini kullanın.' }
      ].filter(Boolean);
      const ICON = { true: 'check', false: 'alert', warn: 'alert', pending: 'info' };
      $('#health-list').innerHTML = items.map(i => `
        <li class="health__item" data-ok="${i.ok}">${icon(ICON[i.ok])}
          <div><div class="health__name">${escapeHtml(i.name)}</div><div class="health__text">${escapeHtml(i.text)}</div></div>
        </li>`).join('');
    },
    start() {
      this.check();
      clearInterval(this.timer);
      // Sekme arka plandayken (telefon kilitli vb.) yoklama yapma; geri dönünce visibilitychange tazeler
      this.timer = setInterval(() => { if (!document.hidden) this.check(); }, 8000);
    }
  };

  // ─── Başlangıç ───
  // ════════════════════════════════════════════════════════════
  // TV rehberi (EPG): kanal kartlarında "şu an / sırada"
  // ════════════════════════════════════════════════════════════
  const hhmm = (ms) => new Date(ms).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
  /** Kanal kartına konacak rehber satırı (EpgUI.fill doldurur) */
  const epgSlot = (name, id) => `<span class="epg" data-epg="${escapeHtml(name || '')}"${id ? ` data-epg-id="${escapeHtml(id)}"` : ''} hidden></span>`;
  /** Kanalın yayın akışı düğmesi (kartın tıklama işleyicilerine karışmaz: data-act yok) */
  const guideBtn = (name, id, cls = 'icon-btn icon-btn--sm') => `<button class="${cls}" type="button" data-guide="${escapeHtml(name || '')}"${id ? ` data-guide-id="${escapeHtml(id)}"` : ''} title="Yayın akışı" aria-label="${escapeHtml(name || '')} yayın akışı" hidden>${icon('guide')}</button>`;

  const EpgUI = {
    cache: new Map(),    // "id|ad" → { at, data }
    enabled: true, retry: null,
    key: (c) => `${c.id || ''}|${c.name}`,
    /** root içindeki [data-epg] satırlarını doldurur (1 dk'dan eski olanları yeniler) */
    async fill(root = document) {
      if (!this.enabled) return;
      const now = Date.now();
      const els = $$('[data-epg]', root).filter(el => !el.dataset.epgAt || now - Number(el.dataset.epgAt) > 60000);
      if (!els.length) return;
      const want = [], waiting = new Map();
      for (const el of els) {
        const c = { id: el.dataset.epgId || undefined, name: el.dataset.epg };
        if (!c.name && !c.id) continue;
        const k = this.key(c), hit = this.cache.get(k);
        if (hit && now - hit.at < 120000) { this.paint(el, hit.data); continue; }
        if (!waiting.has(k)) { waiting.set(k, []); want.push(c); }
        waiting.get(k).push(el);
      }
      for (let i = 0; i < want.length; i += 500) {
        const part = want.slice(i, i + 500);
        let res;
        try { res = await api('/api/epg/now', { method: 'POST', body: { channels: part }, timeout: 40000, quiet: true, label: 'TV rehberi' }); }
        catch { return; } // rehber alınamadı: kartlar rehbersiz görünür
        if (res.enabled === false) { this.enabled = false; return; }
        if (res.pending) { clearTimeout(this.retry); this.retry = setTimeout(() => this.fill(root), 6000); return; }
        part.forEach((c, j) => {
          const data = res.items[j] || null;
          this.cache.set(this.key(c), { at: Date.now(), data });
          for (const el of waiting.get(this.key(c)) || []) this.paint(el, data);
        });
      }
    },
    paint(el, d) {
      el.dataset.epgAt = String(Date.now());
      const card = el.closest('.channel, .tile, .list__item, .live-card');
      const gb = card && $('[data-guide]', card);
      if (gb) gb.hidden = !d || (!d.now && !d.next);
      if (!d || (!d.now && !d.next)) { el.hidden = true; return; }
      el.hidden = false;
      const n = d.now, x = d.next;
      const pct = n ? Math.max(0, Math.min(100, Math.round((Date.now() - n.start) / (n.end - n.start) * 100))) : 0;
      el.innerHTML = (n ? `<span class="epg__now"><b>${escapeHtml(n.title)}</b></span>` : '')
        + (x ? `<span class="epg__next">${escapeHtml(hhmm(x.start))} ${escapeHtml(x.title)}</span>` : '')
        + (n ? `<span class="epg__bar" aria-hidden="true"><span style="width:${pct}%"></span></span>` : '');
      // İki satır ayrı ayrı çevrilir (birleşik metin sözlükte bulunmaz); program adları olduğu gibi kalır
      el.title = [n ? t('Şimdi: {0} ({1}–{2})', n.title, hhmm(n.start), hhmm(n.end)) : '', x ? t('Sırada: {0} {1}', hhmm(x.start), x.title) : ''].filter(Boolean).join('\n');
    },
    async openGuide(name, id) {
      $('#guide-title').textContent = `${name} · bugün`;
      const list = $('#guide-list');
      list.innerHTML = '<li class="guide__empty">Yükleniyor…</li>';
      $('#guide-src').textContent = '';
      Modal.open('#guide-modal');
      try {
        const r = await api(`/api/epg/schedule?name=${encodeURIComponent(name)}${id ? `&id=${encodeURIComponent(id)}` : ''}`, { timeout: 40000, label: 'Yayın akışı' });
        const now = Date.now();
        if (!r.items.length) { list.innerHTML = '<li class="guide__empty">Bu kanal için rehberde bilgi yok.</li>'; return; }
        list.innerHTML = r.items.map(p => {
          const state = p.end <= now ? 'is-past' : p.start <= now ? 'is-now' : '';
          const pct = state === 'is-now' ? Math.round((now - p.start) / (p.end - p.start) * 100) : 0;
          return `<li class="guide__item ${state}">
            <span class="guide__time">${escapeHtml(hhmm(p.start))}</span>
            <span class="guide__body"><span class="guide__title">${escapeHtml(p.title)}${p.episode ? ` <small class="muted">${escapeHtml(p.episode)}</small>` : ''}</span>${p.category ? `<span class="guide__cat">${escapeHtml(p.category)}</span>` : ''}
            ${p.desc && state !== 'is-past' ? `<span class="guide__desc">${escapeHtml(p.desc)}</span>` : ''}
            ${state === 'is-now' ? `<span class="epg__bar"><span style="width:${pct}%"></span></span>` : ''}</span>
          </li>`;
        }).join('');
        const cur = $('.guide__item.is-now', list);
        if (cur) cur.scrollIntoView({ block: 'center' });
        $('#guide-src').textContent = 'Kaynak: Ayarlar › TV rehberi';
      } catch (err) {
        list.innerHTML = `<li class="guide__empty">${escapeHtml(err.message)}</li>`;
      }
    },
    reset() {
      this.cache.clear(); this.enabled = true;
      $$('[data-epg]').forEach(el => { delete el.dataset.epgAt; });
      this.fill();
    },
    async renderStatus() {
      const el = $('#epg-status');
      try {
        const s = await api('/api/epg/status', { quiet: true });
        if (!s.enabled) { el.textContent = 'Rehber kapalı. Açmak için bir XMLTV adresi girin (Xtream hesabı eklerseniz onun rehberi kendiliğinden kullanılır).'; return; }
        if (s.error) { el.textContent = `Rehber alınamadı: ${s.error.message}`; return; }
        el.textContent = (s.source === 'xtream' ? 'Kaynak: Xtream hesabının rehberi. ' : '') + (s.fetchedAt
          ? `${s.channels} kanalın programı var · son güncelleme ${new Date(s.fetchedAt).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. Günde iki kez yenilenir.`
          : 'Rehber ilk kanal listesi açılınca indirilecek.');
      } catch { /* sunucu kapalı */ }
    },
    init() {
      document.addEventListener('click', (e) => {
        const b = e.target.closest('[data-guide]'); if (!b) return;
        e.stopPropagation();
        this.openGuide(b.dataset.guide, b.dataset.guideId);
      });
      // Programlar değiştikçe açık sayfadaki satırlar tazelensin
      setInterval(() => { if (!document.hidden) this.fill(); }, 60000);
    }
  };

  // ════════════════════════════════════════════════════════════
  // Ana sayfa: şu an TV'de, link kutusu, posterli şeritler
  // ════════════════════════════════════════════════════════════
  const fmtLong = (sec) => {
    sec = Math.round(sec);
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return h ? `${h} sa${m ? ` ${m} dk` : ''}` : `${m} dk`;
  };
  /** Posteri olmayan kart için baş harfler + başlıktan türeyen renk tonu */
  const posterFallback = (title) => {
    let h = 0; for (const ch of String(title)) h = (h * 31 + ch.codePointAt(0)) % 360;
    const letters = String(title).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w.charAt(0).toLocaleUpperCase('tr')).join('');
    return `<span class="pcard__fallback" style="--h:${h}">${escapeHtml(letters || '?')}</span>`;
  };

  const Home = {
    lib: null, libAt: 0, resume: [], live: [], foryou: [], next: [], newEps: [], newEpsAt: 0, loading: null,
    init() {
      $('#home-quick').addEventListener('submit', (e) => { e.preventDefault(); this.quickCast(); });
      $('#home-now-remote').addEventListener('click', () => RemoteSheet.open());
      $('#home-now-stop').addEventListener('click', () => { const b = $('.rc-btn[data-cmd="stop"]'); if (b) b.click(); });
      $('#shelf-continue-row').addEventListener('click', (e) => {
        const card = e.target.closest('[data-i]'); if (!card) return;
        const it = this.resume[Number(card.dataset.i)]; if (!it) return;
        if (e.target.closest('[data-forget]')) {
          api(`/api/resume?key=${encodeURIComponent(it.key)}`, { method: 'DELETE', label: 'Listeden çıkarma' }).finally(() => { this.load(); Continue.load(); });
          return;
        }
        if (isLocalPath(it.key)) Local.playFile(it.key, { resume: true });
        else castVideo({ videoUrl: it.key, title: it.title, useFfmpeg: true, extra: { resume: true }, duration: it.duration, statusEl: $('#home-status'), button: null, history: { kind: 'url', title: it.title, url: it.key } });
      });
      $('#shelf-next-row').addEventListener('click', (e) => {
        const card = e.target.closest('[data-i]'); if (!card) return;
        const it = this.next[Number(card.dataset.i)];
        if (it) Local.playFile(it.play.path, { resume: true });
      });
      $('#shelf-newep-row').addEventListener('click', (e) => {
        const card = e.target.closest('[data-i]'); if (!card) return;
        const it = this.newEps[Number(card.dataset.i)];
        if (it) Recs.open(it);
      });
      $('#shelf-foryou-row').addEventListener('click', (e) => {
        const card = e.target.closest('[data-i]'); if (!card) return;
        const it = this.foryou[Number(card.dataset.i)];
        if (it) Recs.open(it);
      });
      $('#shelf-live-row').addEventListener('click', (e) => {
        if (e.target.closest('[data-guide]')) return;
        const card = e.target.closest('[data-i]'); if (!card) return;
        if (MultiUI.toggle(this.live[Number(card.dataset.i)])) return;
        Zapper.play(this.live, Number(card.dataset.i), 'Ana sayfa', $('#home-status'));
      });
    },
    show() { this.renderNow(); this.load(); },
    quickCast() {
      const input = $('#home-quick-url');
      const v = input.value.trim();
      if (!v) { input.focus(); return; }
      const info = classifyUrl(v);
      if (info && info.kind === 'magnet') { Torrent.input.value = v; Torrent.update(); showView('torrent'); Torrent.start(); input.value = ''; return; }
      if (info && info.kind === 'playlist') { Iptv.input.value = v; Iptv.update(); showView('iptv'); Iptv.load(); input.value = ''; return; }
      if (isLocalPath(v)) { Local.playFile(v, { resume: true }); input.value = ''; return; }
      const title = Send.titleFor(v);
      castVideo({ videoUrl: v, title, useFfmpeg: Settings.useFfmpeg(), quality: Settings.data.defaultQuality, statusEl: $('#home-status'), button: $('#home-quick .btn'), history: { kind: 'url', title, url: v } })
        .then(() => { input.value = ''; });
    },
    /** "Şu an TV'de" kartı (NowPlaying her değiştiğinde çağırır) */
    renderNow() {
      const pb = NowPlaying.current;
      const box = $('#home-now');
      box.hidden = !pb;
      if (!pb) return;
      const playing = pb.isPlaying !== false;
      $('#home-now-label').textContent = playing ? "Şu an TV'de" : 'Duraklatıldı';
      box.classList.toggle('is-paused', !playing);
      $('#home-now-title').textContent = pb.title;
      const dur = pb.duration || 0, pos = NowPlaying.position();
      const bar = $('#home-now-bar');
      bar.hidden = !(pb.seekable && dur);
      if (!bar.hidden) $('span', bar).style.width = `${Math.min(100, pos / dur * 100)}%`;
      $('#home-now-meta').textContent = pb.seekable && dur
        ? `${fmtDuration(Math.min(pos, dur))} / ${fmtDuration(dur)} · ${fmtLong(Math.max(0, dur - pos))} kaldı`
        : pb.recordable ? 'Canlı yayın' : `${fmtDuration((Date.now() - (pb.startedAt || Date.now())) / 1000)} önce başladı`;
      // Arka plan: kütüphanede bu filmin görseli varsa
      const art = this.artFor(pb.resumeKey || pb.sourceUrl);
      const bg = $('#home-now-bg');
      const url = art && (art.backdrop || art.poster);
      if (bg.dataset.src !== (url || '')) {
        bg.dataset.src = url || '';
        bg.style.backgroundImage = url ? `url("${encodeURI(safeUrl(url) || '')}")` : '';
      }
    },
    /** Dosya yolu → kütüphane kaydı (poster / arka plan için) */
    artFor(key) {
      if (!key || !this.lib) return null;
      return this.lib.find(it => it.play && it.play.path === key) || null;
    },
    async load() {
      if (this.loading) return this.loading;
      this.loading = (async () => {
        const quiet = { quiet: true };
        const [resume, lib, foryou, stats, newEps] = await Promise.all([
          api('/api/resume/list?limit=12', { ...quiet, label: 'Yarım kalanlar' }).catch(() => ({ items: [] })),
          Date.now() - this.libAt < 120000 ? Promise.resolve({ items: this.lib }) : api('/api/recs/library', { ...quiet, timeout: 60000, label: 'Kütüphane' }).catch(() => null),
          api('/api/recs/foryou', { ...quiet, timeout: 30000, label: 'Öneriler' }).catch(() => null),
          api('/api/stats?days=7', { ...quiet, label: 'İstatistik' }).catch(() => null),
          // Yeni bölümler yarım saatte bir yeniden sorulur (TMDB'ye her açılışta gidilmesin)
          Date.now() - this.newEpsAt < 1800000 ? Promise.resolve(null) : api('/api/recs/newepisodes', { ...quiet, timeout: 60000, label: 'Yeni bölümler' }).catch(() => null)
        ]);
        if (newEps && newEps.items) { this.newEps = newEps.items; this.newEpsAt = Date.now(); this.announceNew(); }
        if (lib && lib.items) { this.lib = lib.items; this.libAt = Date.now(); }
        this.resume = resume.items || [];
        this.foryou = (foryou && foryou.items) || [];
        this.renderContinue();
        this.renderNext();
        this.renderNewEps();
        this.renderLive();
        this.renderForYou();
        this.renderWeek(stats);
        this.renderNow();
      })().finally(() => { this.loading = null; });
      return this.loading;
    },
    renderContinue() {
      const row = $('#shelf-continue-row');
      $('#shelf-continue').hidden = !this.resume.length;
      row.innerHTML = this.resume.map((it, i) => {
        const art = this.artFor(it.key);
        const img = art && safeUrl(art.backdrop || art.poster);
        const title = (art && art.title) || it.title || baseName(it.key);
        const sub = art && art.kind === 'tv' && art.play.label ? art.play.label : '';
        const pct = it.duration ? Math.min(100, Math.round(it.pos / it.duration * 100)) : 0;
        const left = it.duration ? `${fmtLong(Math.max(0, it.duration - it.pos))} kaldı` : fmtDuration(it.pos);
        return `<div class="pcard pcard--wide" role="button" tabindex="0" data-i="${i}" title="${escapeHtml(it.title || it.key)}">
          <span class="pcard__art">${img ? `<img src="${escapeHtml(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : posterFallback(title)}
            <span class="pcard__play">${icon('play')}</span>
            ${pct ? `<span class="pcard__bar"><span style="width:${pct}%"></span></span>` : ''}</span>
          <button class="pcard__x" type="button" data-forget title="Listeden çıkar" aria-label="Listeden çıkar">${icon('x')}</button>
          <span class="pcard__title">${escapeHtml(title)}</span>
          <span class="pcard__sub">${escapeHtml([sub, left].filter(Boolean).join(' · '))}</span>
        </div>`;
      }).join('');
    },
    renderNext() {
      const inResume = new Set(this.resume.map(r => r.key));
      this.next = (this.lib || [])
        .filter(it => it.kind === 'tv' && it.started && !it.watched && it.play && !inResume.has(it.play.path))
        .sort((a, b) => (b.activeAt || 0) - (a.activeAt || 0))
        .slice(0, 14);
      $('#shelf-next').hidden = !this.next.length;
      $('#shelf-next-row').innerHTML = this.next.map((it, i) => this.posterCard(it, i, it.play.label || 'Sıradaki bölüm')).join('');
    },
    /** "3. sezon 5. bölüm · dün çıktı" / "· 3 gün sonra" */
    newEpLabel(it) {
      const d = it.days;
      const when = it.state === 'aired'
        ? (d === 0 ? 'bugün çıktı' : d === -1 ? 'dün çıktı' : `${-d} gün önce çıktı`)
        : (d === 0 ? 'bugün çıkıyor' : d === 1 ? 'yarın çıkıyor' : `${d} gün sonra`);
      return `${it.season}. sezon ${it.episode}. bölüm · ${when}`;
    },
    renderNewEps() {
      $('#shelf-newep').hidden = !this.newEps.length;
      $('#shelf-newep-row').innerHTML = this.newEps.map((it, i) => this.posterCard(it, i, this.newEpLabel(it))).join('');
    },
    /** Yeni çıkan bölüm ilk kez görülünce bir kez haber verilir (bu cihazda) */
    announceNew() {
      let seen = [];
      try { seen = JSON.parse(localStorage.getItem('sungate_newep_seen') || '[]'); } catch { /* yok */ }
      const fresh = this.newEps.filter(it => it.state === 'aired' && !seen.includes(it.key));
      if (!fresh.length) return;
      // İlk açılışta (hiç kayıt yokken) eski bölümler için uyarı yağmasın: sadece son 2 gün
      const show = seen.length ? fresh : fresh.filter(it => it.days >= -2);
      if (show.length) {
        const first = show[0];
        toast('info', `📺 Yeni bölüm: ${first.title}`, {
          text: `${first.season}. sezon ${first.episode}. bölüm çıktı${show.length > 1 ? ` (ve ${show.length - 1} dizide daha)` : ''}. Ana sayfada "Yeni bölümler"de.`
        });
      }
      try { localStorage.setItem('sungate_newep_seen', JSON.stringify([...seen, ...fresh.map(it => it.key)].slice(-200))); } catch { /* yok */ }
    },
    renderForYou() {
      $('#shelf-foryou').hidden = !this.foryou.length;
      $('#shelf-foryou-row').innerHTML = this.foryou.slice(0, 18).map((it, i) =>
        this.posterCard(it, i, [it.year, it.rating ? `★ ${Number(it.rating).toFixed(1)}` : '', it.local ? 'bilgisayarda' : ''].filter(Boolean).join(' · '))).join('');
    },
    posterCard(it, i, sub) {
      const img = safeUrl(it.poster);
      return `<div class="pcard" role="button" tabindex="0" data-i="${i}" title="${escapeHtml(it.title)}">
        <span class="pcard__art pcard__art--poster">${img ? `<img src="${escapeHtml(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : posterFallback(it.title)}
          <span class="pcard__play">${icon('play')}</span></span>
        <span class="pcard__title">${escapeHtml(it.title)}</span>
        ${sub ? `<span class="pcard__sub">${escapeHtml(String(sub))}</span>` : ''}
      </div>`;
    },
    renderLive() {
      const favs = Favorites.list();
      this.live = favs.length ? favs.slice(0, 24) : NATIONAL_CHANNELS.map(c => ({ name: c.name, url: c.url, group: c.category }));
      // Çoklu ekran için seçim yapılırken favorisi az olan da dört kanal bulabilsin
      if (favs.length && MultiUI.picking) this.live.push(...NATIONAL_CHANNELS.filter(c => !favs.some(f => f.url === c.url || f.name === c.name)).map(c => ({ name: c.name, url: c.url, group: c.category })));
      $('#shelf-live-sub').textContent = favs.length ? 'favorilerin · şu an yayında' : 'şu an yayında · ☆ ile favori ekleyebilirsin';
      $('#shelf-live-row').innerHTML = this.live.map((c, i) => {
        const logo = safeUrl(c.logo);
        const letters = escapeHtml(String(c.name || '?').replace(/[^A-Za-zÇĞİÖŞÜçğıöşü0-9 ]/g, '').split(/\s+/).map(w => w.charAt(0)).join('').slice(0, 3).toLocaleUpperCase('tr'));
        return `<div class="live-card${Zapper.isCurrent(c.url) ? ' is-current' : ''}" role="button" tabindex="0" data-i="${i}" title="${escapeHtml(c.name)}">
          <span class="live-card__logo">${logo ? `<img src="${escapeHtml(logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span>${letters}</span>`}</span>
          <span class="live-card__body"><span class="live-card__name">${escapeHtml(c.name)}</span>${epgSlot(c.name, c.tvgId)}</span>
          ${guideBtn(c.name, c.tvgId, 'icon-btn icon-btn--sm live-card__guide')}
        </div>`;
      }).join('');
      $$('#shelf-live-row img').forEach(img => img.addEventListener('error', () => { img.replaceWith(Object.assign(document.createElement('span'), { textContent: img.closest('.live-card').title.charAt(0) })); }, { once: true }));
      EpgUI.fill($('#shelf-live-row'));
      MultiUI.mark();
    },
    renderWeek(stats) {
      const box = $('#home-week');
      box.hidden = !stats || !stats.total;
      if (box.hidden) return;
      $('#home-week-total').textContent = fmtLong(stats.total);
      $('#home-week-sub').textContent = `bu hafta izledin${stats.top[0] ? ` · en çok: ${stats.top[0].title}` : ''}`;
      const max = Math.max(...stats.perDay.map(d => d.sec), 1);
      $('#home-week-bars').innerHTML = stats.perDay.map(d => `<span style="height:${Math.max(6, Math.round(d.sec / max * 100))}%"${d.sec ? '' : ' class="is-zero"'}></span>`).join('');
    }
  };

  // ════════════════════════════════════════════════════════════
  // İzleme istatistikleri
  // ════════════════════════════════════════════════════════════
  const KIND_INFO = {
    dizi: { label: 'Dizi', color: 'var(--series-1)' },
    film: { label: 'Film', color: 'var(--series-2)' },
    canli: { label: 'Canlı TV', color: 'var(--series-3)' },
    web: { label: 'Web / YouTube', color: 'var(--series-4)' }
  };
  const Stats = {
    days: 7, data: null,
    init() {
      segmented($('#stats-range'), (b) => { this.days = Number(b.dataset.days); this.load(); });
      $('#btn-stats-reset').addEventListener('click', async () => {
        if (!confirm(t('Tüm izleme istatistikleri silinsin mi? Bu geri alınamaz.'))) return;
        await api('/api/stats', { method: 'DELETE', label: 'İstatistikleri sıfırlama' }).catch(() => { });
        this.load();
      });
      window.addEventListener('resize', debounce(() => { if (this.data && !$('#view-stats').hidden) this.renderDays(this.data); }, 200));
    },
    async load() {
      try { this.data = await api(`/api/stats?days=${this.days}`, { label: 'İstatistik' }); }
      catch (err) { toast('error', 'İstatistik alınamadı', { text: err.message }); return; }
      this.render();
    },
    render() {
      const d = this.data;
      const empty = !d.total;
      $('#stats-empty').hidden = !empty;
      const span = d.days || d.perDay.length;
      const avg = d.total / Math.max(1, span);
      const tile = (label, value, sub = '') => `<div class="stat-tile"><span class="stat-tile__label">${escapeHtml(label)}</span><span class="stat-tile__value">${escapeHtml(value)}</span>${sub ? `<span class="stat-tile__sub">${escapeHtml(sub)}</span>` : ''}</div>`;
      $('#stats-tiles').innerHTML = [
        tile('Toplam', fmtLong(d.total), d.days ? `son ${d.days} gün` : 'tüm zamanlar'),
        tile('Günlük ortalama', fmtLong(avg)),
        tile('İzlenen gün', `${d.activeDays}`, `/ ${span} gün`),
        tile('Seri', `${d.streak} gün`, 'art arda izlenen')
      ].join('');
      $('#stats-avg').textContent = empty ? '' : `ortalama ${fmtLong(avg)} / gün`;
      this.renderDays(d);
      // En çok izlenenler: yatay çubuk (tek seri → tek renk)
      const maxTop = Math.max(...d.top.map(t => t.sec), 1);
      $('#stats-top').innerHTML = d.top.map(t => `<li class="toplist__item">
          <span class="toplist__head"><span class="toplist__name">${escapeHtml(t.title)}</span><span class="toplist__val">${escapeHtml(fmtLong(t.sec))}</span></span>
          <span class="toplist__meta"><span class="kind-dot" style="--c:${KIND_INFO[t.kind] ? KIND_INFO[t.kind].color : 'var(--muted)'}"></span>${escapeHtml(KIND_INFO[t.kind] ? KIND_INFO[t.kind].label : t.kind)} · ${t.days} gün</span>
          <span class="toplist__bar" title="${escapeHtml(`${t.title}: ${fmtLong(t.sec)}`)}"><span style="width:${(t.sec / maxTop * 100).toFixed(1)}%"></span></span>
        </li>`).join('') || '<li class="muted">—</li>';
      // Türler: tek yığılmış çubuk + her zaman görünen etiketli açıklama
      const kinds = Object.entries(d.byKind).filter(([, s]) => s > 0);
      $('#stats-kinds').innerHTML = kinds.length ? `<div class="kinds__bar">${kinds.map(([k, s]) => `<span style="flex:${s};--c:${KIND_INFO[k].color}" title="${escapeHtml(`${KIND_INFO[k].label}: ${fmtLong(s)} (%${Math.round(s / d.total * 100)})`)}"></span>`).join('')}</div>
        <ul class="kinds__legend">${kinds.map(([k, s]) => `<li><span class="kind-dot" style="--c:${KIND_INFO[k].color}"></span>${escapeHtml(KIND_INFO[k].label)}<b>${escapeHtml(fmtLong(s))}</b><span class="muted">%${Math.round(s / d.total * 100)}</span></li>`).join('')}</ul>` : '<p class="muted">—</p>';
      // Günün saatleri (tüm zamanlar)
      const maxH = Math.max(...d.hours, 1);
      $('#stats-hours').innerHTML = `<div class="hours__bars">${d.hours.map((s, h) => `<span class="hours__col" title="${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00 · ${escapeHtml(fmtLong(s))}"><span style="height:${s ? Math.max(4, s / maxH * 100) : 0}%"></span></span>`).join('')}</div>
        <div class="hours__axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>`;
    },
    /** Günlere göre sütun grafik (SVG): tek seri, ince sütunlar, üzerine gelince değer */
    renderDays(d) {
      const box = $('#stats-chart');
      let pts = d.perDay;
      // 1 yıl / tümü: haftalık toplamlara indir (365 ince sütun okunmaz)
      let unit = 'gün';
      if (pts.length > 62) {
        unit = 'hafta';
        const weeks = [];
        for (let i = 0; i < pts.length; i += 7) { const w = pts.slice(i, i + 7); weeks.push({ date: w[0].date, end: w[w.length - 1].date, sec: w.reduce((a, b) => a + b.sec, 0) }); }
        pts = weeks;
      }
      // Kutunun gerçek genişliğinde çiz: telefonda yazılar küçülmesin
      const W = Math.max(300, Math.min(900, box.clientWidth || 720)), H = W < 500 ? 180 : 220, padL = 40, padB = 26, padT = 10;
      const max = Math.max(...pts.map(p => p.sec), 60);
      const stepH = max > 4 * 3600 ? 3600 : max > 7200 ? 1800 : max > 3600 ? 900 : 600; // eksen adımı (sn)
      const top = Math.ceil(max / stepH) * stepH;
      const y = (s) => padT + (H - padT - padB) * (1 - s / top);
      const slot = (W - padL) / pts.length;
      const bw = Math.max(2, Math.min(28, slot - 2));
      const fmtDay = (iso) => { const [yy, mm, dd] = iso.split('-').map(Number); return new Date(yy, mm - 1, dd).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' }); };
      const wd = (iso) => { const [yy, mm, dd] = iso.split('-').map(Number); return new Date(yy, mm - 1, dd).toLocaleDateString(LOCALE, { weekday: 'short' }); };
      const ticks = [];
      for (let s = 0; s <= top; s += stepH) ticks.push(s);
      const maxLabels = W < 500 ? 6 : 10;
      const every = Math.ceil(pts.length / maxLabels);
      box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart__svg" role="img" aria-label="Günlere göre izleme süresi">
        ${ticks.map(s => `<line x1="${padL}" x2="${W}" y1="${y(s)}" y2="${y(s)}" class="chart__grid"/><text x="${padL - 6}" y="${y(s) + 4}" class="chart__tick" text-anchor="end">${s >= 3600 ? `${+(s / 3600).toFixed(1)} sa` : `${Math.round(s / 60)} dk`}</text>`).join('')}
        ${pts.map((p, i) => {
          const x = padL + i * slot + (slot - bw) / 2, yy = y(p.sec), h = Math.max(0, H - padB - yy);
          const r = Math.min(4, bw / 2, h);
          const label = unit === 'hafta' ? `${fmtDay(p.date)}–${fmtDay(p.end)}` : `${fmtDay(p.date)} ${wd(p.date)}`;
          const bar = h > 0 ? `<path class="chart__bar" d="M${x},${H - padB} v${-(h - r)} q0,${-r} ${r},${-r} h${bw - 2 * r} q${r},0 ${r},${r} v${h - r} z"/>` : '';
          const show = pts.length <= maxLabels + 1 || i % every === 0;
          return `<g class="chart__col"><title>${escapeHtml(label)}: ${escapeHtml(fmtLong(p.sec))}</title>
            <rect x="${padL + i * slot}" y="${padT}" width="${slot}" height="${H - padT - padB}" class="chart__hit"/>${bar}
            ${show ? `<text x="${x + bw / 2}" y="${H - 8}" class="chart__tick" text-anchor="middle">${escapeHtml(unit === 'hafta' || pts.length > 10 ? fmtDay(p.date) : wd(p.date))}</text>` : ''}</g>`;
        }).join('')}
        <line x1="${padL}" x2="${W}" y1="${H - padB}" y2="${H - padB}" class="chart__base"/>
      </svg>`;
    }
  };

  LogDrawer.init(); ClientReport.init();
  EpgUI.init();
  Home.init();
  Stats.init();
  Settings.init();
  Send.init();
  Extra.init();
  Satellite.init();
  Iptv.init();
  Xtream.init();
  EpgGrid.init();
  Favorites.init();
  Films.init();
  FreeFilms.init();
  Sleep.init();
  AmbientUI.init();
  TimeMachineUI.init();
  MultiUI.init();
  YearGameUI.init();
  // ── Canlı yayın takibi (X): yayın bitince aynı aramayla sıradaki canlı yayın ──
  const FollowUI = {
    data: null,
    timer: null,
    init() {
      $('#follow-form').addEventListener('submit', (e) => { e.preventDefault(); this.start(); });
      $('#follow-stop').addEventListener('click', (e) => this.stop(e.currentTarget));
      $('#follow-login').addEventListener('click', (e) => this.login(e.currentTarget));
      $('#follow-logout').addEventListener('click', (e) => this.logout(e.currentTarget));
      $('#follow-skip').addEventListener('click', (e) => this.skip(e.currentTarget));
      $('#follow-lists-form').addEventListener('submit', (e) => { e.preventDefault(); this.saveLists(); });
      $('#follow-cands').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-act]');
        if (!b) return;
        const li = b.closest('li');
        if (b.dataset.act === 'open') this.open(b, li.dataset.url);
        else if (b.dataset.act === 'block') this.block(b, li.dataset.handle || li.dataset.author);
      });
      this.refresh();
      // Takip açıkken ya da sayfa görünürken durum güncel kalsın
      this.timer = setInterval(() => {
        if (document.hidden) return;
        const visible = !$('#view-send').hidden;
        if (visible || (this.data && this.data.follow && this.data.follow.active)) this.refresh();
      }, 5000);
    },
    async refresh() {
      try { this.render(await api('/api/livefollow', { quiet: true, timeout: 10000 })); } catch (e) { /* sunucu kapalı: Health gösterir */ }
    },
    render(res) {
      this.data = res || {};
      const f = this.data.follow || { active: false };
      const x = this.data.x || {};
      $('#follow-stop').hidden = !f.active;
      $('#follow-start .btn__label').textContent = f.active ? t('Aramayı değiştir') : t('Takip et');
      const q = $('#follow-q');
      if (f.active && document.activeElement !== q && !q.value) q.value = f.query;
      const st = $('#follow-state');
      st.hidden = !f.active;
      st.dataset.state = f.active ? f.state : '';
      if (f.active) {
        const head = t('"{0}" takip ediliyor', f.query) + (f.switches ? ' · ' + t('{0} kez yayın değişti', f.switches) : '');
        const who = f.current ? (f.current.author || f.current.text || f.current.url) : '';
        const msg = f.state === 'watching' && who ? t('İzleniyor: {0}', who) : f.state === 'opening' && who ? t('Açılıyor: {0}', who) : t(f.message || '');
        // Arka planda bulunan yedek yayın: bu yayın bitince aramadan hemen buna geçilir
        const bk = f.state === 'watching' && f.backup ? ' · ' + t('Yedek hazır: {0}', f.backup.author || f.backup.text || f.backup.url) : '';
        st.textContent = `${head} — ${msg}${bk}`;
      }
      this.renderCands(f);
      const lists = this.data.lists;
      if (lists && !$('#follow-prefs').contains(document.activeElement)) {
        $('#follow-prefer').value = (lists.prefer || []).map(this.fmtAcct).join(', ');
        $('#follow-block').value = (lists.block || []).map(this.fmtAcct).join(', ');
      }
      $('#follow-x').textContent = x.loginOpen ? t('Giriş penceresi açık') : x.loggedIn ? t('X oturumu açık') : x.loggedIn === false ? t('X girişi gerekli') : '';
      $('#follow-login').hidden = !!x.loggedIn && !(f.active && f.state === 'login');
      $('#follow-login-help').hidden = $('#follow-login').hidden;
      $('#follow-logout').hidden = !x.loggedIn;
      $('#follow-login').disabled = !!x.loginOpen;
    },
    /** "trthaber" → "@trthaber"; görünen ad (boşluklu vb.) olduğu gibi */
    fmtAcct(s) { return /^[a-z0-9_]{1,15}$/.test(s) ? '@' + s : s; },
    renderCands(f) {
      const box = $('#follow-cands-box');
      const list = f.active && Array.isArray(f.candidates) ? f.candidates : [];
      box.hidden = !f.active;
      if (!f.active) return;
      $('#follow-skip').disabled = !['watching', 'waiting'].includes(f.state);
      const ul = $('#follow-cands');
      if (!list.length) {
        ul.innerHTML = `<li class="follow__empty muted">${escapeHtml(t('Henüz arama yapılmadı; ilk aramadan sonra burada listelenir.'))}</li>`;
        return;
      }
      const busyNow = !['watching', 'waiting'].includes(f.state);
      ul.innerHTML = list.map((c) => {
        const name = c.author || (c.handle ? '@' + c.handle : '') || c.url;
        const badge = c.current ? t('İzleniyor') : c.live === true ? t('Canlı') : c.live === false ? t('Bitti') : c.tried ? t('Denendi') : t('Bakılmadı');
        const kind = c.current ? 'current' : c.live === true ? 'live' : c.live === false ? 'off' : 'unknown';
        const acct = c.handle || '';
        return `<li class="follow__cand" data-url="${escapeHtml(c.url)}" data-handle="${escapeHtml(acct)}" data-author="${escapeHtml(c.author || '')}">
          <span class="follow__badge" data-kind="${kind}">${escapeHtml(badge)}</span>
          <span class="follow__who"><b>${escapeHtml(name)}</b>${acct && c.author ? ` <small class="muted">@${escapeHtml(acct)}</small>` : ''}<br><small class="muted">${escapeHtml(c.text || '')}</small></span>
          ${c.current ? '' : `<button class="btn btn--ghost" type="button" data-act="open" ${busyNow || c.live === false ? 'disabled' : ''}>${escapeHtml(t('Aç'))}</button>`}
          ${acct || c.author ? `<button class="btn btn--ghost" type="button" data-act="block" title="${escapeHtml(t('Bu hesabın yayınları bir daha açılmasın'))}">${escapeHtml(t('Engelle'))}</button>` : ''}
        </li>`;
      }).join('');
    },
    async post(btn, body, label) {
      const restore = busy(btn, '…');
      try { const res = await api('/api/livefollow', { method: 'POST', body, label: 'Canlı yayın takibi' }); this.render(res); return res; }
      catch (err) { toast('error', label, { text: err.message, hint: err.hint }); return null; }
      finally { restore(); this.render(this.data); }
    },
    async skip(btn) {
      if (await this.post(btn, { skip: true }, t('Sıradakine geçilemedi'))) toast('info', t('Sıradaki canlı yayın aranıyor…'), { text: t('Başka açık yayın yoksa bu yayında kalınır.') });
    },
    async open(btn, url) {
      if (await this.post(btn, { open: url }, t('Yayın açılamadı'))) toast('info', t('Seçilen yayın açılıyor…'));
    },
    async block(btn, who) {
      if (!who) return;
      const shown = this.fmtAcct(String(who).toLowerCase());
      if (!confirm(t('{0} hesabının yayınları bir daha açılmasın mı?', shown))) return;
      const cur = (this.data.lists && this.data.lists.block) || [];
      if (await this.post(btn, { block: [...cur, who] }, t('Kaydedilemedi'))) toast('success', t('{0} engellendi', shown), { text: t('İzlenen yayın buysa "Sıradakine geç" ile bırakabilirsiniz.') });
    },
    async saveLists() {
      const res = await this.post($('#follow-lists-save'), { prefer: $('#follow-prefer').value, block: $('#follow-block').value }, t('Kaydedilemedi'));
      if (res) toast('success', t('Hesap tercihleri kaydedildi'));
    },
    async start() {
      const q = $('#follow-q').value.trim();
      if (q.length < 2) { toast('warn', 'Aranacak bir şey yazın', { text: 'ör. cumhurbaşkanı canlı yayın' }); return; }
      const restore = busy($('#follow-start'), '…');
      try {
        const res = await api('/api/livefollow', { method: 'POST', body: { query: q, tvIp: Settings.tvIp() || undefined }, label: 'Canlı yayın takibi' });
        this.render(res);
        toast('success', t('Takip başladı'), { text: res.follow && res.follow.state === 'watching' ? t('Açık yayın bitince X\'te sıradakine geçilecek.') : t('X\'te canlı yayın aranıyor…') });
      } catch (err) {
        toast('error', 'Takip başlatılamadı', { text: err.message, hint: err.hint });
      } finally { restore(); this.render(this.data); }
    },
    async stop(btn) {
      const restore = busy(btn, '…');
      try { this.render(await api('/api/livefollow', { method: 'POST', body: { off: true }, label: 'Canlı yayın takibi' })); toast('info', t('Takip bırakıldı')); }
      catch (err) { toast('error', 'Takip bırakılamadı', { text: err.message, hint: err.hint }); }
      finally { restore(); this.render(this.data); }
    },
    async logout(btn) {
      if (!confirm(t('X oturumu bu bilgisayardan silinsin mi? Canlı yayın takibi için yeniden aktarmanız gerekir.'))) return;
      const restore = busy(btn, '…');
      try { this.render(await api('/api/livefollow/logout', { method: 'POST', body: {}, timeout: 30000, label: 'X oturumu' })); toast('success', t('X oturumu silindi')); }
      catch (err) { toast('error', 'X oturumu silinemedi', { text: err.message, hint: err.hint }); }
      finally { restore(); this.render(this.data); }
    },
    async login(btn) {
      const restore = busy(btn, '…');
      try {
        const res = await api('/api/livefollow/login', { method: 'POST', body: {}, timeout: 60000, label: 'X girişi' });
        this.render(res);
        toast('info', t('X giriş penceresi bilgisayarda açıldı'), { text: t('Orada X\'e kendiniz giriş yapın; giriş görülünce pencere kendiliğinden kapanır.') });
      } catch (err) {
        toast('error', 'X giriş penceresi açılamadı', { text: err.message, hint: err.hint });
      } finally { restore(); this.render(this.data); }
    }
  };
  FollowUI.init();
  Schedules.init();
  Record.init();
  Local.init();
  Upload.init();
  FileBrowser.init();
  Torrent.init();
  History.init();
  Remote.init();
  Seek.init();
  NextEpisode.init();
  Chapters.init();
  Queue.init();
  DevTest.init();
  Tracks.init();
  SubSyncUI.init();
  Scenes.init();
  Transcript.init();
  PhoneListen.init();
  Continue.init();
  Recs.init();
  setupBookmarklet();
  NowPlaying.set(null);

  showView(location.hash.slice(1) || 'home', { push: true });
  Settings.load();
  Health.start();
  pollServerLogs();
  setInterval(() => { if (!LogDrawer.isOpen() && !Health.down && !document.hidden) pollServerLogs(); }, 6000);
  // ── YouTube "Yansıt" düğmesi (Ayarlar içinde) ──
  const YtCast = {
    timer: null,
    init() {
      $('#ytcast-on').addEventListener('change', (e) => this.set(e.target.checked));
      $('#ytcast-pair').addEventListener('click', () => this.pair());
      // Ayarlar penceresi açıkken durumu 3 sn'de bir tazele
      const modal = $('#settings-modal');
      new MutationObserver(() => {
        clearInterval(this.timer);
        if (!modal.hidden) { this.load(); this.timer = setInterval(() => this.load(), 3000); }
      }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
    },
    async load() {
      try { const r = await api('/api/ytcast', { quiet: true, timeout: 5000 }); this.render(r.ytcast); } catch { /* sunucu kapalı */ }
    },
    async set(on) {
      try { const r = await api('/api/ytcast', { method: 'POST', body: { enabled: on }, label: 'YouTube yansıtma' }); this.render(r.ytcast); toast('success', on ? 'YouTube yansıtma açık' : 'YouTube yansıtma kapatıldı'); }
      catch { $('#ytcast-on').checked = !on; }
    },
    async pair() {
      try { const r = await api('/api/ytcast/pair', { method: 'POST', body: { on: true }, label: 'TV kodu' }); this.render(r.ytcast); } catch { /* api toast gösterir */ }
    },
    render(y) {
      if (!y) return;
      $('#ytcast-on').checked = !!y.enabled;
      const st = $('#ytcast-status');
      st.className = 'help';
      if (y.available === false) { st.classList.add('help--warn'); st.textContent = 'Bileşen kurulu değil: SunGate klasöründeki Islemler.bat dosyasını çift tıklayıp "YouTube Yansıt bileşenini kur"u seçin, sonra SunGate\'i yeniden başlatın.'; }
      else if (!y.enabled) st.textContent = 'Kapalı.';
      else if (!y.running) { st.classList.add('help--warn'); st.textContent = y.error || 'Başlatılıyor…'; }
      else if (y.videoId) { st.classList.add('help--ok'); st.textContent = `● YouTube'dan oynatılıyor: ${y.title || y.videoId}`; }
      else if (y.senders && y.senders.length) { st.classList.add('help--ok'); st.textContent = `● Bağlı: ${y.senders.join(', ')} — YouTube'da bir video seçin.`; }
      else { st.classList.add('help--ok'); st.textContent = '● Hazır. Telefonda YouTube → yansıt simgesi → "SunGate". Telefon bu bilgisayarla aynı Wi-Fi\'de olmalı.'; }
      const code = $('#ytcast-code');
      if (y.pairing && (y.pairing.code || y.pairing.error)) {
        code.hidden = false;
        code.innerHTML = y.pairing.code
          ? `Telefonda YouTube → profil → <b>Ayarlar → TV'de izle → TV koduyla bağla</b> ve şu kodu yazın:<br><b style="font-size:1.5em;letter-spacing:.08em">${escapeHtml(y.pairing.code)}</b><br><small>Kod 5 dakikada bir yenilenir.</small>`
          : `Kod alınamadı: ${escapeHtml(y.pairing.error)}`;
      } else if (y.pairing) { code.hidden = false; code.textContent = 'Kod isteniyor…'; }
      else code.hidden = true;
    }
  };
  YtCast.init();

  // ── Güvenlik: panel şifresi (Ayarlar içinde) ──
  const Security = {
    init() {
      $('#sec-set').addEventListener('click', () => this.set($('#sec-pin').value));
      $('#sec-clear').addEventListener('click', () => { if (confirm(t('Panel şifresi kaldırılsın mı? Ev ağındaki her cihaz panele girebilir.'))) this.set(''); });
      $('#sec-logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST', label: 'Çıkış' }).catch(() => {}); location.href = '/giris'; });
      new MutationObserver(() => { if (!$('#settings-modal').hidden) this.load(); }).observe($('#settings-modal'), { attributes: true, attributeFilter: ['hidden'] });
    },
    async load() {
      try { const r = await api('/api/security', { quiet: true }); this.render(r.security); } catch { }
      Guest.load();
    },
    render(s) {
      const st = $('#sec-status');
      st.className = 'help ' + (s.pin ? 'help--ok' : 'help--warn');
      st.textContent = s.pin ? '● Panel şifresi açık. Telefon uygulamasında da TV sekmesi › Bilgisayar paneli bölümüne aynı şifreyi yazın.' : 'Panel şifresi kapalı: ev ağındaki her cihaz panele girebilir.';
      $('#sec-cur-field').hidden = !s.pin || s.local;
      $('#sec-clear').hidden = !s.pin;
      $('#sec-logout').hidden = !s.pin || s.local;
      $('#sec-set').textContent = s.pin ? 'Şifreyi değiştir' : 'Şifre koy';
    },
    async set(pin) {
      try {
        const r = await api('/api/security', { method: 'POST', body: { pin, current: $('#sec-cur').value }, label: 'Panel şifresi' });
        $('#sec-pin').value = $('#sec-cur').value = '';
        this.render(r.security);
        Guest.load();
        toast('success', pin ? 'Panel şifresi kaydedildi' : 'Panel şifresi kaldırıldı');
      } catch { /* api toast gösterir */ }
    }
  };
  Security.init();

  // Misafir modu (Ayarlar › Güvenlik): seçenekler hemen kaydedilir
  const Guest = {
    init() {
      $('#guest-on').addEventListener('change', (e) => this.set({ on: e.target.checked }, e.target.checked ? 'Misafir modu açıldı' : 'Misafir modu kapatıldı'));
      $('#guest-channels').addEventListener('change', (e) => this.set({ channels: e.target.checked }, 'Misafir ayarı kaydedildi'));
      $('#guest-reset').addEventListener('click', () => this.set({ reset: true }, 'Karekod yenilendi, misafirler çıkarıldı'));
    },
    async load() {
      try { this.render((await api('/api/security/guest', { quiet: true })).guest); } catch { }
    },
    render(g) {
      $('#guest-on').checked = g.active;
      $('#guest-box').hidden = !g.active;
      $('#guest-channels').checked = g.channels;
      if (g.active) $('#guest-qr').src = `/api/security/guest-qr.svg?${Date.now()}`;
    },
    async set(body, done) {
      try {
        this.render((await api('/api/security/guest', { method: 'POST', body, label: 'Misafir modu' })).guest);
        // TV'deki karekod yayının içine çizilir: açık ekran eskisini göstermeye devam eder
        const stale = body.channels === undefined && Health.last && Health.last.ambient && Health.last.ambient.active;
        toast('success', done, stale ? { text: 'TV\'deki karekodun değişmesi için boşta ekranı kapatıp açın.' } : {});
      } catch { this.load(); /* api toast gösterir */ }
    }
  };
  Guest.init();

  // Sekme arka plandan dönünce durumu hemen tazele
  document.addEventListener('visibilitychange', () => { if (!document.hidden) Health.check(); });
})();
