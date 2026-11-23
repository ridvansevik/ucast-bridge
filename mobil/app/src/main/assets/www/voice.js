/* SunGate Mobil — sesli komut çözümleyici (Türkçe).
 * Konuşma tanımanın verdiği metni bir eyleme çevirir; TV ile konuşmaz (app.js uygular).
 * Tarayıcıdan bağımsızdır: Node ile test edilir (module.exports). */
(function (root) {
  'use strict';

  const low = (s) => String(s || '').toLocaleLowerCase('tr').replace(/[’'`´]/g, "'").replace(/[.,!?;:"]/g, ' ').replace(/\s+/g, ' ').trim();

  // Kanal adı karşılaştırması: büyük/küçük, Türkçe harf, boşluk ve "HD/TV" ekleri önemsiz
  const fold = (s) => low(s).replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
    .replace(/\b(hd|fhd|uhd|sd|4k|1080p?|720p?|tr|turk|turkiye|canli|yayin|yayini|tv)\b/g, ' ').replace(/[^a-z0-9]+/g, '');

  const ONES = { sıfır: 0, bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9 };
  const TENS = { on: 10, yirmi: 20, otuz: 30, kırk: 40, elli: 50, altmış: 60, yetmiş: 70, seksen: 80, doksan: 90 };

  /** "yirmi beş" → 25, "45" → 45, "yüz" → 100; sayı yoksa null */
  function number(text) {
    const t = low(text);
    const d = t.match(/\d+/);
    if (d) return Number(d[0]);
    let n = null, cur = 0, seen = false;
    for (const w of t.split(' ')) {
      if (w === 'yüz') { cur = (cur || 1) * 100; seen = true; }
      else if (w in TENS) { cur += TENS[w]; seen = true; }
      else if (w in ONES) { cur += ONES[w]; seen = true; }
      else if (seen) break;
    }
    if (seen) n = cur;
    if (n === null && /\b(yarım saat)\b/.test(t)) n = 30;
    return n;
  }

  // Basit tuş komutları: söylenen kalıp → TV tuşu
  const KEYS = [
    [/^(sessiz|sesi kapat|sesi sustur|sustur|ses kapa)/, 'mute', 'Sessiz'],
    [/^(sesi geri aç|sesi aç sessiz)/, 'mute', 'Sessiz kapat'],
    [/^(duraklat|bekle|dur bir|pause)/, 'pause', 'Duraklat'],
    [/^(devam|devam et|oynat|başlat|play)$/, 'play', 'Oynat'],
    [/^(durdur|stop|yayını durdur|videoyu durdur)$/, 'stop', 'Durdur'],
    [/^(menü|menüyü aç|menu)$/, 'menu', 'Menü'],
    [/^(geri|geri dön|bir önceki ekran)$/, 'back', 'Geri'],
    [/^(çık|çıkış)$/, 'exit', 'Çıkış'],
    [/^(tamam|ok|okey|seç|onayla)$/, 'enter', 'OK'],
    [/^(yukarı)$/, 'up', '▲'], [/^(aşağı)$/, 'down', '▼'], [/^(sol|sola)$/, 'left', '◀'], [/^(sağ|sağa)$/, 'right', '▶'],
    [/^(bilgi|info)$/, 'info', 'Bilgi'],
    [/^(yayın akışı|epg|program rehberi)$/, 'epg', 'EPG'],
    [/^(altyazı|altyazıyı aç|altyazıyı değiştir)$/, 'subtitle', 'Altyazı'],
    [/^(ses dili|dil değiştir|dublaj)$/, 'audio', 'Ses dili'],
    [/^(ileri sar|ileri)$/, 'fast_forward', '⏩'],
    [/^(geri sar)$/, 'rewind', '⏪'],
    [/^(sonraki|sıradaki|sonraki video)$/, 'next', '⏭'],
    [/^(önceki video)$/, 'previous', '⏮'],
    [/^(kırmızı)$/, 'red', 'Kırmızı'], [/^(yeşil)$/, 'green', 'Yeşil'], [/^(sarı)$/, 'yellow', 'Sarı'], [/^(mavi)$/, 'blue', 'Mavi']
  ];

  /**
   * @param {string} text  konuşma tanımanın metni
   * @param {{ channels?: Array<{name:string}> }} [ctx]  aranabilecek kanallar (IPTV listesi + favoriler)
   * @returns {null | {type:string, ...}}
   *   key:     { cmd, times, label }
   *   channel: { index, name }         (ctx.channels içindeki sıra)
   *   digits:  { digits }              (uydu kanal numarası: rakam tuşları)
   *   sleep:   { minutes, power }      (0 = iptal)
   *   mirror:  { on }
   *   tab:     { view }
   */
  function parse(text, ctx = {}) {
    let t = low(text);
    if (!t) return null;
    t = t.replace(/^(hey |tamam |lütfen |sungate |televizyon |tv )+/, '').replace(/ (lütfen|yap|et|ver)$/, '').trim();

    // Uyku: "30 dakika sonra kapat", "bir saat sonra tv'yi kapat", "uyku zamanlayıcısını iptal et"
    if (/uyku|sonra .*(kapat|kapan|dur)/.test(t)) {
      if (/iptal|kapat(ıl)?$|vazgeç/.test(t) && !/sonra/.test(t)) return { type: 'sleep', minutes: 0, power: false, label: 'Uyku zamanlayıcısı iptal' };
      let n = number(t);
      if (n !== null) {
        if (/saat/.test(t)) n = Math.round(n * 60 * (/buçuk/.test(t) ? 1.5 : 1));
        else if (/buçuk/.test(t) && n < 10) n = Math.round((n + 0.5) * 60);
        n = Math.max(1, Math.min(600, n));
        const power = /(tv|televizyon)('?y?i)? (de )?kapat|kapat$|kapan/.test(t) && !/sadece durdur|dursun/.test(t);
        return { type: 'sleep', minutes: n, power, label: `${n} dk sonra ${power ? 'TV kapanacak' : 'duracak'}` };
      }
    }

    // Arama: "national geographic ara", "belgesel bul", "harry potter nerede izlenir"
    let sm = t.match(/^(.+?) (ara|bul|arat|nerede izlenir|nereden izlerim|nerede var|izlemek istiyorum)$/) || t.match(/^(ara|bul) (.+)$/);
    if (sm) { const q = (sm[1] === 'ara' || sm[1] === 'bul') ? sm[2] : sm[1]; return { type: 'search', q, label: `Ara: ${q}` }; }

    // Yansıtma
    if (/yansıt|ekranı (göster|paylaş|tv)/.test(t)) {
      const off = /(durdur|kapat|bitir|kes)/.test(t);
      return { type: 'mirror', on: !off, label: off ? 'Yansıtmayı durdur' : 'Ekranı yansıt' };
    }

    // Güç: "televizyonu kapat", "tv'yi aç", "güç"
    if (/^(güç|power|kapat|(televizyonu|tv'?yi|tvyi|cihazı|uyduyu) (kapat|aç))$/.test(t)) return { type: 'key', cmd: 'power', times: 1, label: 'Güç' };

    // Ses: "sesi aç", "sesi 5 aç", "sesi biraz kıs", "sesi çok aç"
    let m = t.match(/^(sesi?|volüm|volume)( (\S+))?( (\S+))? (aç|arttır|artır|yükselt|aç biraz|kıs|azalt|düşür)/) || t.match(/^(sesi?) (aç|arttır|artır|yükselt|kıs|azalt|düşür)( (\S+))?/);
    if (m || /^ses (artı|\+)/.test(t) || /^ses (eksi|-)/.test(t)) {
      if (!/sesi kapat|sesi sustur/.test(t)) {
        const up = /(aç|arttır|artır|yükselt|artı|\+)/.test(t);
        let n = number(t.replace(/^ses\w*/, ''));
        if (n === null) n = /biraz|azıcık|bir tık/.test(t) ? 2 : /çok|epey|bayağı/.test(t) ? 8 : 3;
        n = Math.max(1, Math.min(20, n));
        return { type: 'key', cmd: up ? 'volume_up' : 'volume_down', times: n, label: `Ses ${up ? '+' : '−'}${n}` };
      }
    }

    for (const [re, cmd, label] of KEYS) if (re.test(t)) return { type: 'key', cmd, times: 1, label };

    // Kanal +/−
    if (/^(kanal (ileri|artı|yukarı|değiştir)|sonraki kanal|kanal atla)$/.test(t)) return { type: 'key', cmd: 'channel_up', times: 1, label: 'Kanal +' };
    if (/^(kanal (geri|eksi|aşağı)|önceki kanal)$/.test(t)) return { type: 'key', cmd: 'channel_down', times: 1, label: 'Kanal −' };

    // Sekme: "kumandayı aç", "iptv'yi aç"
    const TABS = [[/^(kumanda)/, 'remote'], [/^(telefon|galeri)/, 'phone'], [/^(iptv|kanal listesi|kanallar)/, 'iptv'], [/^(ayarlar)/, 'settings']];
    for (const [re, view] of TABS) if (re.test(t) && /(aç|göster|git)$/.test(t)) return { type: 'tab', view, label: 'Sekme' };

    // Kanal adı: "TRT 1 aç", "show tv'yi aç", "kanal d", "atv'ye geç"; listede yoksa numara
    let name = t.replace(/(kanal(ı|ını)?|kanalına)? ?('?(y?[ıiuü]|y?[ae]|n[ıiuü]|d[ae]n?|t[ae]n?) )?(aç|açar mısın|açsana|koy|geç|git|izle|izlet)$/, '').replace(/'(y?[ıiuü]|y?[ae]|n[ıiuü])$/, '').trim();
    name = name.replace(/^(kanal|kanalı) /, '').trim();
    const num = /^\d{1,4}$/.test(name) ? Number(name) : (/^(kanal )?\S+$/.test(t) ? null : null);
    const chans = (ctx.channels || []);
    if (name && chans.length) {
      const q = fold(name);
      if (q) {
        let best = -1, score = 0;
        chans.forEach((c, i) => {
          const f = fold(c.name);
          if (!f) return;
          let s = 0;
          if (f === q) s = 100;
          else if (f.startsWith(q) || q.startsWith(f)) s = 80 - Math.abs(f.length - q.length);
          else if (f.includes(q)) s = 60 - Math.abs(f.length - q.length);
          if (s > score) { score = s; best = i; }
        });
        if (best >= 0 && score >= 40) return { type: 'channel', index: best, name: chans[best].name, label: chans[best].name };
      }
    }
    // "kanal 5", "5. kanal", "beşinci kanal" yerine rakam söylenir: uydu kanal numarası
    m = t.match(/^(kanal (\d{1,4})|(\d{1,4})\.? ?(inci|ıncı|uncu|üncü|ncı|nci|ncu|ncü)? ?kanal|(\d{1,4}))( aç| geç)?$/);
    if (m) {
      const d = m[2] || m[3] || m[5];
      return { type: 'digits', digits: d, label: `Kanal ${d}` };
    }
    if (num !== null) return { type: 'digits', digits: String(num), label: `Kanal ${num}` };
    return null;
  }

  const api = { parse, number, fold };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SGVoice = api;
})(this);
