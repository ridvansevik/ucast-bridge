/**
 * SunGate Cast — çeviri katmanı (Türkçe / English)
 *
 * Anahtar, Türkçe metnin kendisidir: Türkçe seçiliyken hiçbir şey değişmez (t() metni aynen döndürür,
 * sayfaya dokunulmaz). İngilizce seçiliyse:
 *   - t('Kapat') → 'Close'; değişkenli metinler kalıpla bulunur: '{0} dk önce' → '{0} min ago'
 *   - sayfadaki metinler ve görünen nitelikler (title, placeholder, aria-label…) çevrilir; sonradan
 *     eklenen içerik de (MutationObserver) aynı anda çevrilir
 *   - sözlükte olmayan metin Türkçe kalır ve konsola bir kez uyarı yazılır
 * Sözlük: public/i18n/en.js. Eksikleri bulmak için: node scripts/i18n-extract.js
 *
 * Tarayıcıda window.I18n ve window.t olarak, Node'da (testler) require ile kullanılır.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.I18n = api; api.boot(root); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SUPPORTED = ['tr', 'en'];
  const DEFAULT_LANG = 'tr';
  const STORE_KEY = 'sungate-lang';
  const LOCALES = { tr: 'tr-TR', en: 'en-GB' };
  const TR_CHARS = /[çğıöşüÇĞİÖŞÜ]/;
  const LETTER = /[\p{L}]/u;
  // Baştaki/sondaki süsler (ok, işaret, madde imi, emoji) anahtara dahil değil; çeviride yerinde kalır
  const LEAD = /^[\s →←↑↓⇄✓✔✕✖✗×•·—–\-+*!|»›‹«▸▶◀⏵⏸⏹⚠ℹ★☆♥⬇⬆#\p{Extended_Pictographic}️]+/u;
  const TRAIL = /[\s :→›»·•—–|]+$/u;
  const PH = /\{(\d+)\}/g;

  /** Boşlukları sadeleştirir, baştaki/sondaki süsleri atar. Harf yoksa ''. */
  function normalize(text) {
    return split(text).core;
  }

  /** Metni { pre, core, post } olarak böler: core sözlükte aranan kısım */
  function split(text) {
    const s = String(text ?? '');
    const lead = (s.match(LEAD) || [''])[0];
    let rest = s.slice(lead.length);
    const trail = (rest.match(TRAIL) || [''])[0];
    rest = rest.slice(0, rest.length - trail.length);
    const core = rest.replace(/[\s ]+/g, ' ');
    if (!LETTER.test(core.replace(PH, ''))) return { pre: s, core: '', post: '' };
    return { pre: lead, core, post: trail };
  }

  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** Baştaki/sondaki {n} yer tutucularını atar (ör. '{0} Kapat' → 'Kapat'; ifade bir simgeyse DOM'da metin sadece 'Kapat'tır) */
  function stripEdges(key, val) {
    let k = key, v = val, changed = false;
    for (;;) {
      const m = /^\{(\d+)\}\s*/.exec(k) || /\s*\{(\d+)\}$/.exec(k);
      if (!m) break;
      k = m.index === 0 ? k.slice(m[0].length) : k.slice(0, m.index);
      v = v.replace(new RegExp(`\\s*\\{${m[1]}\\}\\s*`), ' ').trim();
      changed = true;
    }
    return changed ? { k: normalize(k), v } : null;
  }

  /**
   * Çevirmen kurar.
   * @param {{ dict?: Record<string,string>, lang?: string, warn?: (msg: string) => void }} opts
   */
  function create({ dict = {}, lang = DEFAULT_LANG, warn } = {}) {
    const exact = new Map();
    const patterns = [];
    const warned = new Set();
    const warnFn = warn || ((m) => { try { console.warn(m); } catch { /* yok */ } });
    const active = lang !== DEFAULT_LANG;

    const addPattern = (key, val) => {
      const lits = key.split(PH).filter((_, i) => i % 2 === 0);
      if (!lits.some(l => LETTER.test(l))) return;
      const ids = [];
      const re = new RegExp('^' + key.split(/(\{\d+\})/).map(p => {
        const m = /^\{(\d+)\}$/.exec(p);
        if (m) { ids.push(m[1]); return '([\\s\\S]*?)'; } // boş da olabilir: "…sürüm.{1}" ({1} = "")
        return escRe(p);
      }).join('') + '$');
      const chunk = lits.reduce((a, b) => (b.length > a.length ? b : a), '');
      patterns.push({ re, ids, val, chunk });
    };

    for (const [rawKey, val] of Object.entries(dict)) {
      if (typeof val !== 'string' || !val) continue;
      const key = normalize(rawKey);
      if (!key) continue;
      if (/\{\d+\}/.test(key)) {
        addPattern(key, val);
        const e = stripEdges(key, val);
        if (e && e.k) {
          if (/\{\d+\}/.test(e.k)) addPattern(e.k, e.v);
          else if (!exact.has(e.k)) exact.set(e.k, e.v);
        }
      } else exact.set(key, val);
    }

    function lookup(core, depth = 0) {
      const hit = exact.get(core);
      if (hit !== undefined) return hit;
      for (const p of patterns) {
        if (p.chunk && !core.includes(p.chunk)) continue;
        const m = p.re.exec(core);
        if (!m) continue;
        const vals = {};
        p.ids.forEach((id, i) => { vals[id] = depth < 1 ? translate(m[i + 1], { quiet: true, depth: depth + 1 }) : m[i + 1]; }); // yer tutucudaki metin de çevrilir ("İşlem" → "Operation")
        return p.val.replace(PH, (x, id) => (id in vals ? vals[id] : x));
      }
      return undefined;
    }

    /**
     * Türkçe metni seçili dile çevirir. Türkçe seçiliyse aynen döner.
     * @param {string} text
     * @param {{ quiet?: boolean, depth?: number }} [o] quiet: eksikse uyarma (kullanıcı içeriği olabilir)
     */
    function translate(text, o = {}) {
      if (!active || text == null) return text;
      const s = String(text);
      const { pre, core, post } = split(s);
      if (!core) return s;
      const tr = lookup(core, o.depth || 0);
      if (tr !== undefined) return pre + tr + post;
      if (!o.quiet) {
        if (!warned.has(core) && warned.size < 300) {
          warned.add(core);
          warnFn(`[i18n] çevirisi yok (${lang}): "${core}"`);
        }
      } else if (o.depth === undefined && TR_CHARS.test(core) && !domMissing.has(core) && domMissing.size < 1000) {
        // Sayfadaki metin: kanal/program adı gibi veri de olabilir; tek tek değil, toplu uyar
        domMissing.add(core);
        pendingMissing.push(core);
        if (!missTimer) {
          missTimer = setTimeout(() => {
            missTimer = null;
            const list = pendingMissing.splice(0);
            warnFn(`[i18n] sayfada çevirisi olmayan ${list.length} Türkçe metin (veri de olabilir; tümü: I18n.current.missing()): ${list.slice(0, 8).map(x => `"${x}"`).join(', ')}${list.length > 8 ? '…' : ''}`);
          }, 1500);
          if (missTimer && typeof missTimer.unref === 'function') missTimer.unref(); // Node'da (testler) süreci bekletmesin
        }
      }
      return s;
    }
    const domMissing = new Set();
    const pendingMissing = [];
    let missTimer = null;

    /** t('{0} kanal', n) gibi de kullanılabilir: yer tutucular verilen değerlerle doldurulur */
    function t(text, ...vars) {
      if (!vars.length) return translate(text);
      const fill = (s) => String(s).replace(PH, (x, id) => (id < vars.length ? String(vars[id]) : x));
      if (!active) return fill(text);
      const { pre, core, post } = split(String(text));
      const hit = exact.get(core);
      if (hit !== undefined) return pre + fill(hit) + post;
      return translate(fill(text));
    }

    const has = (key) => { const c = normalize(key); return !!c && lookup(c) !== undefined; };

    // ── DOM ──
    const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'label'];
    const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'PRE', 'CODE', 'NOSCRIPT']);
    const done = new WeakMap(); // düğüm → bizim yazdığımız değer (kendi değişikliğimizi tekrar çevirmeyelim)

    const skipped = (el) => {
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        if (SKIP.has(e.tagName) || e.getAttribute('translate') === 'no' || e.isContentEditable) return true;
      }
      return false;
    };
    function textNode(n) {
      const v = n.nodeValue;
      if (!v || done.get(n) === v || !LETTER.test(v)) return;
      const out = translate(v, { quiet: true });
      if (out !== v) { done.set(n, out); n.nodeValue = out; }
    }
    function element(el) {
      for (const a of ATTRS) {
        const v = el.getAttribute(a);
        if (!v) continue;
        const key = `@${a}`;
        if (el[`__i18n${key}`] === v) continue;
        const out = translate(v, { quiet: true });
        if (out !== v) { el[`__i18n${key}`] = out; el.setAttribute(a, out); }
      }
      if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type) && el.value) {
        const out = translate(el.value, { quiet: true });
        if (out !== el.value) el.value = out;
      }
    }
    /** Bir alt ağacı çevirir (Türkçe seçiliyse hiçbir şey yapmaz) */
    function localize(rootNode) {
      if (!active || !rootNode) return;
      if (rootNode.nodeType === 3) { if (!skipped(rootNode.parentElement)) textNode(rootNode); return; }
      if (rootNode.nodeType !== 1 && rootNode.nodeType !== 9 && rootNode.nodeType !== 11) return;
      const start = rootNode.nodeType === 9 ? rootNode.documentElement : rootNode;
      if (start.nodeType === 1 && skipped(start)) return;
      const stack = [start];
      while (stack.length) {
        const node = stack.pop();
        if (node.nodeType === 3) { textNode(node); continue; }
        if (node.nodeType !== 1 && node.nodeType !== 11) continue;
        if (node.nodeType === 1) {
          if (SKIP.has(node.tagName) || node.getAttribute('translate') === 'no') continue;
          element(node);
        }
        for (let c = node.lastChild; c; c = c.previousSibling) stack.push(c);
      }
    }
    /** Sonradan eklenen / değişen içeriği de çevirir */
    function observe(doc) {
      if (!active || typeof MutationObserver === 'undefined') return null;
      const mo = new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === 'childList') r.addedNodes.forEach(localize);
          else if (r.type === 'characterData') { if (!skipped(r.target.parentElement)) textNode(r.target); }
          else if (r.type === 'attributes' && r.target.nodeType === 1 && !skipped(r.target)) element(r.target);
        }
      });
      mo.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
      return mo;
    }

    return { lang, locale: LOCALES[lang] || LOCALES[DEFAULT_LANG], active, t, translate, has, localize, observe, missing: () => [...domMissing] };
  }

  /**
   * Dil seçimi: kayıtlı tercih > tarayıcı dilleri (navigator.languages) > Türkçe
   * @param {{ stored?: string|null, languages?: readonly string[] }} o
   */
  function detect({ stored, languages = [] } = {}) {
    if (SUPPORTED.includes(stored)) return stored;
    for (const l of languages || []) {
      const base = String(l || '').toLowerCase().split(/[-_]/)[0];
      if (SUPPORTED.includes(base)) return base;
    }
    return DEFAULT_LANG;
  }

  /** Tarayıcıda: dili seçer, sayfayı çevirir, window.t'yi kurar */
  function boot(win) {
    if (!win || !win.document) return;
    let stored = null;
    try { stored = win.localStorage.getItem(STORE_KEY); } catch { /* gizli pencere vb. */ }
    const nav = win.navigator || {};
    const lang = detect({ stored, languages: nav.languages && nav.languages.length ? nav.languages : [nav.language] });
    const tr = create({ dict: lang === 'en' ? (win.SUNGATE_I18N_EN || {}) : {}, lang });
    api.current = tr;
    api.lang = lang;
    api.locale = tr.locale;
    win.t = tr.t;
    const doc = win.document;
    doc.documentElement.lang = lang;
    if (tr.active) {
      tr.localize(doc);
      tr.observe(doc);
    }
  }

  /** Dili değiştirir ve sayfayı yeniler (Türkçeye dönüşte sayfanın özgün metinleri gelsin) */
  function setLang(lang, win = typeof window !== 'undefined' ? window : null) {
    if (!SUPPORTED.includes(lang) || !win) return;
    try { win.localStorage.setItem(STORE_KEY, lang); } catch { /* yok */ }
    win.location.reload();
  }

  const api = { SUPPORTED, DEFAULT_LANG, STORE_KEY, LOCALES, normalize, split, create, detect, boot, setLang, lang: DEFAULT_LANG, locale: LOCALES.tr, current: null };
  return api;
});
