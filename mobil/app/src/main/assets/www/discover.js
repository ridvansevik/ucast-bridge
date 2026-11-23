/* SunGate Mobil — Keşfet: hazır ücretsiz kanal listeleri ve kamu malı film/belgesel arşivi.
 * Sadece yasal kaynaklar:
 *  - iptv-org (github.com/iptv-org/iptv): herkese açık yayın adreslerinin listesi; dosya barındırmaz.
 *  - Free-TV/IPTV (github.com/Free-TV/IPTV): yalnızca resmi olarak ücretsiz yayın yapan kanallar.
 *  - Internet Archive: telifi dolmuş (1930 ve öncesi) filmler ve kamu malı olarak işaretlenmiş
 *    Prelinger belgeselleri. Yıl / lisans kuralı gevşetilmemeli (yeni filmler telifli olabilir).
 * Ağ isteği yapmaz; adresleri ve seçim kurallarını üretir (Node ile test edilir). */
(function (root) {
  'use strict';

  const IO = 'https://iptv-org.github.io/iptv';
  /** Hazır kanal listeleri: [başlık, açıklama, simge, adres] */
  const LISTS = [
    { id: 'tr', title: 'Türkiye kanalları', desc: 'Ulusal ve yerel ücretsiz kanallar', icon: '🇹🇷', url: `${IO}/countries/tr.m3u` },
    { id: 'tur', title: 'Türkçe yayınlar', desc: 'Dünyadan Türkçe kanallar', icon: '🗣️', url: `${IO}/languages/tur.m3u` },
    { id: 'documentary', title: 'Belgesel', desc: 'Doğa, tarih, bilim belgesel kanalları', icon: '🌍', url: `${IO}/categories/documentary.m3u` },
    { id: 'movies', title: 'Film kanalları', desc: 'Sürekli film yayınlayan kanallar', icon: '🎬', url: `${IO}/categories/movies.m3u` },
    { id: 'series', title: 'Dizi kanalları', desc: 'Dizi yayınlayan kanallar', icon: '📺', url: `${IO}/categories/series.m3u` },
    { id: 'classic', title: 'Klasikler', desc: 'Eski film ve diziler', icon: '🎞️', url: `${IO}/categories/classic.m3u` },
    { id: 'comedy', title: 'Komedi', desc: 'Komedi kanalları', icon: '😂', url: `${IO}/categories/comedy.m3u` },
    { id: 'kids', title: 'Çocuk', desc: 'Çocuk kanalları', icon: '🧸', url: `${IO}/categories/kids.m3u` },
    { id: 'animation', title: 'Çizgi film', desc: 'Animasyon kanalları', icon: '🐭', url: `${IO}/categories/animation.m3u` },
    { id: 'science', title: 'Bilim', desc: 'Bilim ve uzay', icon: '🔭', url: `${IO}/categories/science.m3u` },
    { id: 'travel', title: 'Gezi', desc: 'Seyahat kanalları', icon: '✈️', url: `${IO}/categories/travel.m3u` },
    { id: 'outdoor', title: 'Doğa & av', desc: 'Doğa, balık, kamp', icon: '🏕️', url: `${IO}/categories/outdoor.m3u` },
    { id: 'cooking', title: 'Yemek', desc: 'Yemek kanalları', icon: '🍳', url: `${IO}/categories/cooking.m3u` },
    { id: 'music', title: 'Müzik', desc: 'Müzik kanalları', icon: '🎵', url: `${IO}/categories/music.m3u` },
    { id: 'news', title: 'Haber', desc: 'Haber kanalları', icon: '📰', url: `${IO}/categories/news.m3u` },
    { id: 'sports', title: 'Spor', desc: 'Ücretsiz spor kanalları', icon: '⚽', url: `${IO}/categories/sports.m3u` },
    { id: 'freetv', title: 'Dünyadan ücretsiz TV', desc: 'Free-TV: resmi ücretsiz kanallar (Pluto, Samsung TV Plus…)', icon: '🌐', url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8' }
  ];

  const MAX_YEAR = 1930;
  /** Arşiv kategorileri. rule: 'year' = 1930 ve öncesi; 'license' = kamu malı lisanslı */
  const SHELVES = [
    { id: 'top', title: 'En çok izlenen klasikler', icon: '⭐', rule: 'year', coll: 'feature_films OR silent_films', text: '' },
    { id: 'chaplin', title: 'Charlie Chaplin', icon: '🎩', rule: 'year', coll: 'feature_films OR silent_films', text: 'chaplin' },
    { id: 'keaton', title: 'Buster Keaton', icon: '🚂', rule: 'year', coll: 'feature_films OR silent_films', text: 'keaton' },
    { id: 'laurel', title: 'Laurel & Hardy', icon: '🎭', rule: 'year', coll: 'feature_films OR silent_films', text: 'laurel hardy' },
    { id: 'horror', title: 'Korku klasikleri', icon: '🦇', rule: 'year', coll: 'feature_films OR silent_films', text: 'horror' },
    { id: 'scifi', title: 'Bilim kurgu & fantastik', icon: '🚀', rule: 'year', coll: 'feature_films OR silent_films', text: 'science fiction fantasy' },
    { id: 'docclassic', title: 'Belgesel klasikleri', icon: '🎥', rule: 'year', coll: 'feature_films OR silent_films', text: 'documentary' },
    { id: 'cartoon', title: 'Çizgi film klasikleri', icon: '🐱', rule: 'year', coll: 'classic_cartoons OR animationandcartoons', text: '' },
    { id: 'prelinger', title: 'Prelinger belgeselleri', icon: '📽️', rule: 'license', coll: 'prelinger', text: '' }
  ];

  function cleanQuery(q) {
    return String(q || '').replace(/[+\-&|!(){}\[\]^"~*?:\\/]/g, ' ').replace(/\b(AND|OR|NOT|TO)\b/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  /** archive.org arama adresi; rows = sayfa boyu, page = 1'den başlar */
  function searchUrl(shelf, q, page = 1, rows = 30) {
    const text = cleanQuery(q || shelf.text);
    let query = `collection:(${shelf.coll}) AND mediatype:movies`;
    query += shelf.rule === 'year' ? ` AND year:[1888 TO ${MAX_YEAR}]` : ' AND licenseurl:*publicdomain*';
    if (text) query += ` AND (title:(${text}) OR creator:(${text}) OR subject:(${text}) OR description:(${text}))`;
    const p = new URLSearchParams({ q: query, rows: String(rows), page: String(page), output: 'json' });
    for (const f of ['identifier', 'title', 'year', 'creator', 'runtime']) p.append('fl[]', f);
    p.append('sort[]', 'downloads desc');
    return `https://archive.org/advancedsearch.php?${p}`;
  }

  const first = (v) => String(Array.isArray(v) ? v[0] : (v == null ? '' : v));
  /** Başlıkta / kimlikte 1930'dan sonraki bir yıl geçiyorsa (ör. "1930-1932 derlemesi") alma */
  const laterYear = (s) => (String(s).match(/\b(19[3-9]\d|20\d\d)\b/g) || []).some(y => Number(y) > MAX_YEAR);

  function parseSearch(json, shelf) {
    const docs = (json && json.response && json.response.docs) || [];
    return {
      total: (json && json.response && json.response.numFound) || 0,
      items: docs.filter(d => d.identifier && d.title
        && (shelf.rule !== 'year' || (Number(first(d.year)) <= MAX_YEAR && !laterYear(d.identifier + ' ' + first(d.title)))))
        .map(d => ({
          id: String(d.identifier),
          title: first(d.title).slice(0, 140),
          year: Number(first(d.year)) || null,
          creator: (Array.isArray(d.creator) ? d.creator.slice(0, 2).join(', ') : first(d.creator)).slice(0, 80),
          runtime: first(d.runtime),
          thumb: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`
        }))
    };
  }

  /** Kayıttaki dosyalardan TV'ye gidecek olanı seçer (bilgisayar panelindeki ArchiveCatalog ile aynı kural) */
  function pickFile(files) {
    const seconds = (len) => {
      const s = String(len || '');
      if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(Number(s));
      const m = s.split(':').map(Number);
      return m.length > 1 && m.every(Number.isFinite) ? m.reduce((t, x) => t * 60 + x, 0) : 0;
    };
    const rank = (f) => {
      const name = String(f.name || '').toLowerCase(), fmt = String(f.format || '').toLowerCase();
      if (/thumb|sample|trailer/.test(name)) return 0;
      if (name.endsWith('.mp4') && /h\.264|mpeg4/.test(fmt) && !/512kb/.test(fmt)) return 5;
      if (name.endsWith('.mp4')) return 4;
      if (/\.(mpe?g|m4v)$/.test(name)) return 2;
      return 0; // mkv/avi/ogv: TV açamayabilir, telefon dönüştüremez
    };
    const c = (files || []).map(f => ({ name: f.name, rank: rank(f), duration: seconds(f.length), size: Number(f.size) || 0 })).filter(x => x.rank > 0);
    if (!c.length) return null;
    const longest = Math.max(...c.map(x => x.duration));
    const main = c.filter(x => !longest || x.duration >= longest * 0.9);
    main.sort((a, b) => (b.rank - a.rank) || (b.size - a.size));
    return { name: main[0].name, duration: main[0].duration };
  }

  /** Kayıt bilgisinden oynatma adresi; kural dışıysa hata metni */
  function resolveMeta(meta, shelf, id) {
    const md = (meta && meta.metadata) || {};
    if (shelf.rule === 'year') {
      const year = Number(first(md.year)) || Number((/^(\d{4})/.exec(first(md.date)) || [])[1]);
      if (!(year <= MAX_YEAR)) return { error: 'Bu kayıt kamu malı klasikler listesinde değil.' };
    } else if (!/publicdomain/i.test(first(md.licenseurl))) {
      return { error: 'Bu kayıt kamu malı olarak işaretlenmemiş.' };
    }
    const f = pickFile(meta.files);
    if (!f) return { error: 'Bu kayıtta TV\'nin açabileceği video dosyası yok.' };
    return {
      url: `https://archive.org/download/${encodeURIComponent(first(md.identifier) || id || '')}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
      title: first(md.title).slice(0, 140) || 'Film',
      duration: f.duration
    };
  }

  const api = { LISTS, SHELVES, MAX_YEAR, searchUrl, parseSearch, pickFile, resolveMeta, cleanQuery };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SGDiscover = api;
})(this);
