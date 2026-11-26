// SunGate Cast — video adresi tanıma kuralları (eklenti ve testler ortak kullanır)
/* global module */
(function (root) {
  'use strict';

  // Reklam / ölçüm adresleri: bunlardan gelen videolar listelenmez
  const AD = /doubleclick|googlesyndication|google-analytics|imasdk|googleads|adservice|adnxs|\/ads?[\/._-]|[?&]ad[_-]?(id|unit|tag)=|vast|vpaid|preroll|midroll|adserver|advert|pubmatic|criteo|taboola|outbrain|exoclick|juicyads|trafficjunky|popads|propeller/i;
  // Bu sitelerin parça parça video istekleri işe yaramaz; sayfa linki (yt-dlp) kullanılır
  const PAGE_ONLY_HOSTS = /(^|\.)(googlevideo\.com|youtube\.com|ytimg\.com|twimg\.com|ttvnw\.net|vimeocdn\.com|fbcdn\.net|cdninstagram\.com|tiktokcdn\.com|dailymotion\.com|dmcdn\.net)$/i;
  // Sayfa linkini yt-dlp'nin doğrudan açabildiği siteler
  const YTDLP_PAGES = /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|vimeo\.com|x\.com|twitter\.com|dailymotion\.com|facebook\.com|instagram\.com|tiktok\.com|kick\.com|reddit\.com|soundcloud\.com|bilibili\.com|rumble\.com|ok\.ru|vk\.com)$/i;

  const SMALL_FILE = 2 * 1024 * 1024; // bundan küçük .mp4 çoğunlukla reklam ya da önizleme

  function parse(u) {
    try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x : null; } catch (e) { return null; }
  }

  /**
   * Adrese bakarak ne olduğunu söyler.
   * @returns {'hls'|'dash'|'file'|'sub'|'seg'|null}
   */
  function classifyUrl(url) {
    const u = parse(url);
    if (!u || AD.test(u.href) || PAGE_ONLY_HOSTS.test(u.hostname)) return null;
    const p = u.pathname.toLowerCase();
    if (/\.m3u8?$/.test(p) || /[?&](format|type|ext|output)=m3u8/i.test(u.search)) return 'hls';
    if (/\.mpd$/.test(p)) return 'dash';
    if (/\.(mp4|m4v|webm|mkv|mov)$/.test(p)) return 'file';
    if (/\.(vtt|srt|ass|ssa)$/.test(p)) return 'sub';
    if (/\.(ts|m4s|m4a|aac|key|cmfv|cmfa)$/.test(p) || /\/seg(ment)?[-_]?\d+/i.test(p)) return 'seg';
    return null;
  }

  /**
   * Sunucunun bildirdiği içerik tipine bakarak ne olduğunu söyler (adı belli olmayan adresler için).
   * @returns {'hls'|'dash'|'file'|'seg'|'sub'|null}
   */
  function classifyType(url, contentType) {
    const u = parse(url);
    if (!u || AD.test(u.href) || PAGE_ONLY_HOSTS.test(u.hostname)) return null;
    const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
    if (/mpegurl/.test(ct)) return 'hls';
    if (ct === 'application/dash+xml') return 'dash';
    if (ct === 'video/mp2t' || ct === 'video/iso.segment' || ct === 'audio/mp2t') return 'seg';
    if (ct === 'text/vtt') return 'sub';
    if (/^video\/(mp4|webm|x-matroska|quicktime|x-m4v)$/.test(ct)) return 'file';
    return null;
  }

  /** Tarayıcının gönderdiği başlıklardan sunucunun da göndermesi gerekenler */
  function pickHeaders(requestHeaders) {
    const out = {};
    for (const h of requestHeaders || []) {
      const n = String(h.name || '').toLowerCase();
      if (['cookie', 'referer', 'origin', 'user-agent', 'authorization'].includes(n) && typeof h.value === 'string' && h.value) out[n] = h.value;
    }
    return out;
  }

  /** Altyazı dilini adresten tahmin eder */
  function langOf(url) {
    let s = String(url);
    try { s = decodeURIComponent(s); } catch (e) { /* bozuk kodlama */ }
    const m = /(?:^|[\/_.\-=])(tr|tur|turkce|türkçe|en|eng|english|de|ger|fr|fre|ar|ara|ru|rus|es|spa)(?=[\/_.\-&]|$)/i.exec(s);
    if (!m) return '';
    const k = m[1].toLowerCase();
    return /^(tr|tur|turkce|türkçe)$/.test(k) ? 'Türkçe' : /^(en|eng|english)$/.test(k) ? 'İngilizce'
      : /^(de|ger)$/.test(k) ? 'Almanca' : /^(fr|fre)$/.test(k) ? 'Fransızca' : /^(ar|ara)$/.test(k) ? 'Arapça'
        : /^(ru|rus)$/.test(k) ? 'Rusça' : 'İspanyolca';
  }

  const LANG_NAMES = { tr: 'Türkçe', en: 'İngilizce', de: 'Almanca', fr: 'Fransızca', ar: 'Arapça', ru: 'Rusça', es: 'İspanyolca', it: 'İtalyanca', ja: 'Japonca', ko: 'Korece' };
  const LANG_ALIAS = { tur: 'tr', eng: 'en', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', ara: 'ar', rus: 'ru', spa: 'es', ita: 'it', jpn: 'ja', kor: 'ko' };
  /** "en-US" / "eng" → "en" */
  function langCode(l) {
    const k = String(l || '').toLowerCase().split(/[-_]/)[0];
    return LANG_ALIAS[k] || k;
  }
  /** Altyazı metninin dilini kabaca tahmin eder (Türkçe harfler / sık kelimeler) */
  function langOfText(text) {
    const t = String(text || '').slice(0, 20000).toLowerCase();
    const words = (t.match(/[a-zçğıöşüäß]+/g) || []);
    if (words.length < 20) return '';
    const count = (re) => words.filter(w => re.test(w)).length / words.length;
    if (count(/[ğış]/) > 0.03 || count(/^(bir|ve|bu|ne|için|değil|ben|sen|evet|hayır)$/) > 0.04) return 'Türkçe';
    if (count(/^(the|you|and|to|is|it|what|that|of)$/) > 0.06) return 'İngilizce';
    if (count(/^(der|die|und|ich|nicht|das|ist|du)$/) > 0.06) return 'Almanca';
    return '';
  }
  function attrs(line) {
    const o = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(line))) o[m[1]] = m[3] !== undefined ? m[3] : m[2];
    return o;
  }
  /**
   * HLS ana listesi: ayrı ses/altyazı seçenekleri ve kalite listeleri.
   * @returns {{ audios: {name:string, lang:string, url:string, def:boolean}[], subs: {name:string, lang:string, url:string}[], variants: string[] }}
   */
  function parseMaster(text, baseUrl) {
    const out = { audios: [], subs: [], variants: [] };
    const lines = String(text || '').split(/\r?\n/);
    const abs = (u) => { try { return new URL(u, baseUrl).href; } catch (e) { return ''; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const a = attrs(line);
        const url = a.URI ? abs(a.URI) : '';
        if (!url) continue;
        const lang = String(a.LANGUAGE || '').toLowerCase();
        const name = String(a.NAME || LANG_NAMES[langCode(lang)] || lang || '').slice(0, 60);
        if (a.TYPE === 'AUDIO') out.audios.push({ name, lang, url, def: a.DEFAULT === 'YES' });
        else if (a.TYPE === 'SUBTITLES') out.subs.push({ name, lang, url });
      } else if (line.startsWith('#EXT-X-STREAM-INF')) {
        const next = (lines[i + 1] || '').trim();
        if (next && !next.startsWith('#')) out.variants.push(abs(next));
      }
    }
    return out;
  }
  /** Dublaj olmayan (orijinal) ses: Türkçe olmayan ilki */
  function isTurkishAudio(a) { return langCode(a.lang) === 'tr' || /t[uü]rk|dublaj/i.test(a.name); }

  /** Puan: yüksek olan önce. Yayın listesi > dosya; küçük dosya ve "önizleme" adları geriye. */
  function score(it) {
    let s = it.kind === 'hls' ? 30 : it.kind === 'dash' ? 20 : 10;
    if (it.kind === 'file' && it.size && it.size < SMALL_FILE) s -= 25;
    if (/master|playlist|index|manifest/i.test(it.url)) s += 4;
    if (/preview|thumb|trailer|teaser|sprite|intro/i.test(it.url)) s -= 8;
    if (it.kind === 'hls' && /(^|[\/_-])(audio|aud|subs?|text)[\/_.-]/i.test(it.url)) s -= 12; // sadece ses/altyazı listesi
    return s;
  }

  /** Bulunanları en olasıdan başlayarak sıralar (eşitse önce görülen önce) */
  function rank(items) {
    return items.slice().sort((a, b) => score(b) - score(a) || a.at - b.at);
  }

  /** "Film Adı izle | Site" → "Film Adı" */
  function cleanTitle(t) {
    let s = String(t || '').replace(/\s+/g, ' ').trim();
    const parts = s.split(/\s+[|–—]\s+|\s+-\s+(?=[^-]{2,30}$)/);
    if (parts.length > 1 && parts[parts.length - 1].length <= 30) s = parts.slice(0, -1).join(' - ');
    s = s.replace(/\s*[-–]?\s*((full\s*)?(hd|4k|1080p|720p)?\s*(online\s*)?[iİı]zle|watch online)(\s.*)?$/i, '').trim();
    return s.slice(0, 150) || 'SunGate Video';
  }

  function isYtdlpPage(url) {
    const u = parse(url);
    return !!(u && YTDLP_PAGES.test(u.hostname));
  }

  const api = { classifyUrl, classifyType, pickHeaders, langOf, langOfText, langCode, parseMaster, isTurkishAudio, LANG_NAMES, score, rank, cleanTitle, isYtdlpPage, SMALL_FILE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SGDetect = api;
})(typeof self !== 'undefined' ? self : this);
