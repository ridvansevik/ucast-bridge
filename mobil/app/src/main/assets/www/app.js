/* SunGate Mobil — arayüz. TV ile konuşma Java tarafında (window.Native). */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* dolu */ } }
  };
  // Tarayıcıda deneme için sahte köprü (uygulamada Java sağlar)
  const N = window.Native || {
    state: () => JSON.stringify({ mirror: { active: !!store.get('dev_mirror', 0), audio: true, tvs: 1, mb: 3, since: Math.round((Date.now() - store.get('dev_mirror', 0)) / 1000), error: '', audioSupported: true }, pcUrl: store.get('dev_pc', ''), sleepLeft: Math.max(0, Math.round((store.get('dev_sleep', 0) - Date.now()) / 1000)), tvIp: store.get('dev_tv', ''), devices: [{ ip: '192.168.1.52', name: 'SunGate (deneme)', port: 9098 }], localIp: '192.168.1.20', port: 8899, serving: false, slides: { active: false } }),
    setTv: (ip) => store.set('dev_tv', ip), key: (c) => (console.log('key', c), true), cast: (u, t, ty) => (console.log('cast', u, t, ty), true),
    castItem: (t) => (console.log('castItem', t), true), pick: () => setTimeout(() => __sg.picked([]), 100), slideshow: () => true, slide: () => { },
    stopServing: () => { }, fetch: (id, url) => fetch(url).then(r => r.text()).then(t => __sg.fetched(id, true, t), e => __sg.fetched(id, false, String(e))),
    vibrate: () => { }, version: () => 'web', setPref: (k, v) => store.set('dev_' + k, v),
    setPc: (u) => store.set('dev_pc', u), findPc: () => setTimeout(() => __sg.pcFound(''), 500),
    schedules: () => JSON.stringify({ items: store.get('dev_sched', []).map(x => ({ ...x, nextAt: Date.now() + 3600e3 })), exact: false, battery: false }),
    saveSchedules: (j) => (store.set('dev_sched', JSON.parse(j).map((x, i) => ({ ...x, id: x.id || 1000 + i }))), true),
    openExactSettings: () => { }, openBatterySettings: () => { },
    diag: () => setTimeout(() => __sg.diag({ wifi: true, phoneIp: '192.168.1.20', tvIp: '192.168.1.52', tvSeenSec: 3, sameSubnet: true, devices: 1, pcUrl: 'http://192.168.1.10:3000', pc: 'unreachable', battery: false, tvPing: true }), 400),
    openUrl: (u) => console.log('open', u),
    listen: () => { const t = prompt('Sesli komut (deneme):'); setTimeout(() => __sg.heard(t ? [t] : []), 50); return true; },
    pcCast: (u, t) => setTimeout(() => __sg.pcResult(true, ''), 300), openPanel: () => { },
    playlist: () => true, queue: () => { },
    checkLinks: (id, j) => JSON.parse(j).forEach((u, i, a) => setTimeout(() => __sg.linkProgress(id, i + 1, a.length, i, i % 3 !== 0), 60 * (i + 1))), cancelLinks: () => { },
    mirror: () => (store.set('dev_mirror', Date.now()), true), mirrorStop: () => store.set('dev_mirror', 0), mirrorResend: () => { }, pcCastItem: () => (setTimeout(() => __sg.pcItemResult(true, ''), 300), true),
    sleep: (m, p) => { store.set('dev_sleep', m ? Date.now() + m * 60000 : 0); },
    pcWake: () => setTimeout(() => __sg.pcWoke(true, ''), 800), pcSleep: (f) => setTimeout(() => __sg.pcSlept(!!f, f ? '' : 'Şu an uyutulmadı: yayın açık.', !f), 400),
    openBrowser: (u) => console.log('browser', u)
  };
  const state = () => { try { return JSON.parse(N.state()); } catch { return {}; } };

  let toastTimer;
  function toast(msg, kind = '') {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (kind ? ' is-' + kind : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 5000 : 2500);
  }
  const buzz = (ms = 12) => { try { N.vibrate(ms); } catch { } };

  // ── Sekmeler ──
  function show(view) {
    $$('.view').forEach(v => { v.hidden = v.dataset.view !== view; });
    $$('#tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.view === view)));
    store.set('view', view);
    window.scrollTo(0, 0);
    if (view === 'settings') Devices.render();
    if (view === 'discover' && window.SGDiscover && typeof Discover !== 'undefined') Discover.renderLists();
  }
  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) show(b.dataset.view); });
  $('#tv-chip').addEventListener('click', () => show('settings'));

  // ── Şu an TV'de ──
  const Now = {
    set(title, zap = '') {
      $('#now').hidden = !title;
      $('#now-title').textContent = title || '';
      $('#now-zap').hidden = !zap; $('#now-zap').textContent = zap;
    }
  };
  function castUrl(url, title, type = 'video', extra = {}) {
    if (!N.cast(url, title || url, type)) return false;
    Now.set(title || url);
    playing = true;
    toast(`TV'de açılıyor: ${title || url}`, 'ok');
    History.add({ kind: 'url', url, title: title || url, type, logo: extra.logo || '' });
    return true;
  }

  // ── Son açılanlar (Kumanda sekmesindeki hızlı erişim) ──
  const History = {
    list() { return store.get('history', []); },
    add(it) {
      if (!it.url) return;
      const l = [{ ...it, at: Date.now() }, ...this.list().filter(x => x.url !== it.url)].slice(0, 14);
      store.set('history', l);
      Quick.render();
    },
    clear() { store.set('history', []); Quick.render(); }
  };

  // Logo yoksa: adın baş harfleri, addan türetilen renkli zemin
  const tint = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 55% 42%)`; };
  const initials = (s) => String(s).replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toLocaleUpperCase('tr') || '▶';
  const logoHtml = (name, logo) => logo
    ? `<span class="qbtn__logo" style="background:${tint(name)}"><img src="${esc(logo)}" alt="" loading="lazy" onerror="this.replaceWith(${esc(JSON.stringify(initials(name)))})"></span>`
    : `<span class="qbtn__logo" style="background:${tint(name)}">${esc(initials(name))}</span>`;

  const Quick = {
    init() {
      $('#quick-favs').addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]'); if (!b) return;
        buzz(10); Zap.play(Channels.favs(), Number(b.dataset.i));
      });
      $('#quick-recent').addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]'); if (!b) return;
        const it = History.list()[Number(b.dataset.i)]; if (!it) return;
        buzz(10);
        if (it.kind === 'relay' && N.castRelay) { if (N.castRelay(it.url, it.title)) { Now.set(it.title); History.add(it); toast(`TV'de açılıyor: ${it.title}`, 'ok'); } }
        else castUrl(it.url, it.title, it.type || 'video', { logo: it.logo });
      });
      $('#quick-clear').addEventListener('click', () => History.clear());
      this.ready = true;
      this.render();
    },
    render() {
      if (!this.ready) return;
      const favs = Channels.favs(), hist = History.list();
      const cur = Zap.list && Zap.list[Zap.index] && Zap.list[Zap.index].url;
      $('#quick-favs').innerHTML = favs.map((c, i) => `<button class="qbtn${c.url === cur ? ' is-playing' : ''}" data-i="${i}" type="button">${logoHtml(c.name, c.logo)}<span class="qbtn__name">${esc(c.name)}</span></button>`).join('');
      $('#quick-recent').innerHTML = hist.map((h, i) => `<button class="qbtn" data-i="${i}" type="button">${h.kind === 'relay' ? '<span class="qbtn__logo" style="background:#5a4632">🎞️</span>' : logoHtml(h.title, h.logo)}<span class="qbtn__name">${esc(h.title)}</span></button>`).join('');
      $('#quick-favs').hidden = $('#quick-favs-head').hidden = !favs.length;
      $('#quick-recent').hidden = $('#quick-recent-head').hidden = !hist.length;
      $('#quick').hidden = !favs.length && !hist.length;
    }
  };

  // Kanal değişince ekranın ortasında büyük isim
  let flashT;
  function zapFlash(name, sub = '') {
    if (!store.get('zapFlash', true)) return;
    const f = $('#zapflash');
    f.innerHTML = `${esc(name)}${sub ? `<small>${esc(sub)}</small>` : ''}`;
    f.classList.add('is-on');
    clearTimeout(flashT); flashT = setTimeout(() => f.classList.remove('is-on'), 1300);
  }

  // ── Kumanda ──
  let playing = true;
  const Remote = {
    press(cmd) {
      if (cmd === 'playpause') { cmd = playing ? 'pause' : 'play'; playing = !playing; $('#rc-pp').textContent = playing ? '⏯' : '▶'; }
      // IPTV listesinden açılan kanal varsa KNL +/− listede gezer
      if ((cmd === 'channel_up' || cmd === 'channel_down') && Zap.step(cmd === 'channel_up' ? 1 : -1)) return;
      if (cmd === 'stop') { Now.set(''); Zap.clear(); }
      buzz(8);
      N.key(cmd);
    }
  };
  // Ses ve yön tuşları basılı tutulunca tekrarlar (UCast'taki gibi)
  const REPEAT = new Set(['volume_up', 'volume_down', 'up', 'down', 'left', 'right']);
  let holdT = null, held = false;
  const stopHold = () => { clearTimeout(holdT); clearInterval(holdT); holdT = null; };
  $('.rc').addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-cmd]'); held = false;
    if (!b || !REPEAT.has(b.dataset.cmd)) return;
    stopHold();
    holdT = setTimeout(() => { held = true; Remote.press(b.dataset.cmd); holdT = setInterval(() => Remote.press(b.dataset.cmd), b.dataset.cmd.startsWith('volume') ? 180 : 220); }, 420);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => $('.rc').addEventListener(ev, stopHold));
  $('.rc').addEventListener('contextmenu', (e) => { if (e.target.closest('[data-cmd]')) e.preventDefault(); });
  $('.rc').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cmd]'); if (!b) return;
    if (held) { held = false; return; } // basılı tutma zaten gönderdi
    Remote.press(b.dataset.cmd);
  });
  $('#num-toggle').addEventListener('click', (e) => { const p = $('#numpad'); p.hidden = !p.hidden; e.currentTarget.setAttribute('aria-expanded', String(!p.hidden)); });

  // Dokunmatik yüzey: kaydır = yön (parmak kalkmazsa tekrarlar), dokun = OK, basılı tut = Geri
  const Pad = {
    init() {
      const pad = $('#pad');
      const apply = (on) => { pad.hidden = !on; $('#dpad').hidden = on; $('#pad-toggle').textContent = on ? 'Dokunmatik yerine yön tuşları' : 'Yön tuşları yerine dokunmatik yüzey'; store.set('pad', on); };
      apply(store.get('pad', true));
      $('#pad-toggle').addEventListener('click', () => apply(pad.hidden));
      let st = null, longT = null, repT = null;
      const flash = (t) => { const f = $('#pad-flash'); f.textContent = t; f.classList.add('is-on'); requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('is-on'))); };
      const send = (cmd, label) => { flash(label); Remote.press(cmd); };
      const clear = () => { clearTimeout(longT); clearTimeout(repT); clearInterval(repT); longT = repT = null; };
      pad.addEventListener('pointerdown', (e) => {
        pad.setPointerCapture(e.pointerId);
        st = { x: e.clientX, y: e.clientY, t: Date.now(), moved: false, long: false };
        longT = setTimeout(() => { if (st && !st.moved) { st.long = true; send('back', '↩'); } }, 600);
      });
      pad.addEventListener('pointermove', (e) => {
        if (!st || st.moved) return;
        const dx = e.clientX - st.x, dy = e.clientY - st.y;
        if (Math.hypot(dx, dy) < 28) return;
        st.moved = true; clearTimeout(longT);
        st.dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? ['right', '→'] : ['left', '←']) : (dy > 0 ? ['down', '↓'] : ['up', '↑']);
        send(...st.dir);
        repT = setTimeout(() => { repT = setInterval(() => st && send(...st.dir), 260); }, 450);
      });
      pad.addEventListener('pointerup', () => { if (st && !st.moved && !st.long && Date.now() - st.t < 600) send('enter', 'OK'); clear(); st = null; });
      pad.addEventListener('pointercancel', () => { clear(); st = null; });
    }
  };

  // ── Kanal gezme (IPTV listesinde KNL +/−) ──
  const Zap = {
    list: null, index: -1, prev: null,
    play(list, i) {
      const ch = list[i];
      if (this.list && this.list[this.index] && this.list[this.index].url !== ch.url) this.prev = { list: this.list, index: this.index };
      this.list = list; this.index = i;
      if (castUrl(ch.url, ch.name, 'video', { logo: ch.logo })) {
        Now.set(ch.name, `KNL +/− listede gezer · ${i + 1}/${list.length}`);
        zapFlash(ch.name, `${i + 1} / ${list.length}`);
        $('#now-hint').hidden = list.length < 2;
      }
      $('#now-prev').hidden = !this.prev;
      if (this.prev) $('#now-prev').textContent = `↩ ${this.prev.list[this.prev.index].name}`;
      Channels.markPlaying(ch.url);
      Quick.render();
    },
    back() { if (this.prev) this.play(this.prev.list, this.prev.index); },
    step(d) {
      if (!this.list || !this.list.length) return false;
      this.play(this.list, (this.index + d + this.list.length) % this.list.length);
      return true;
    },
    clear() { this.list = null; this.index = -1; this.prev = null; $('#now-prev').hidden = true; $('#now-hint').hidden = true; }
  };
  // "TV'de" kartını sağa / sola kaydır: sonraki / önceki kanal
  (() => {
    const card = $('#now'); let sx = null, sy = 0;
    card.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; sx = e.clientX; sy = e.clientY; });
    card.addEventListener('pointermove', (e) => { if (sx === null) return; const dx = e.clientX - sx; if (Math.abs(dx) > Math.abs(e.clientY - sy)) card.style.transform = `translateX(${Math.max(-60, Math.min(60, dx / 2))}px)`; });
    const end = (e) => {
      if (sx === null) return;
      const dx = e.clientX - sx; sx = null; card.style.transform = '';
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - sy) && Zap.list) { buzz(12); Zap.step(dx < 0 ? 1 : -1); }
    };
    card.addEventListener('pointerup', end); card.addEventListener('pointercancel', () => { sx = null; card.style.transform = ''; });
  })();
  $('#now-prev').addEventListener('click', () => { buzz(10); Zap.back(); });

  // ── Uyku zamanlayıcısı (Java hizmetinde çalışır; ekran kapalıyken de) ──
  const Sleep = {
    init() {
      $('#sleep-power').checked = store.get('sleepPower', false);
      $('#sleep-power').addEventListener('change', (e) => {
        store.set('sleepPower', e.target.checked);
        const s = state(); if (s.sleepLeft > 0) N.sleep(Math.ceil(s.sleepLeft / 60), e.target.checked);
      });
      $('#sleep-chips').addEventListener('click', (e) => {
        const b = e.target.closest('[data-min]'); if (!b) return;
        const m = Number(b.dataset.min);
        if (!N.sleep) return toast('Bu sürümde yok', 'err');
        N.sleep(m, $('#sleep-power').checked); buzz(10);
        this.active = m;
        toast(m ? `${m} dk sonra ${$('#sleep-power').checked ? 'TV kapanacak' : 'oynatma duracak'}` : 'Uyku zamanlayıcısı kapatıldı', 'ok');
        setTimeout(() => this.render(), 150);
      });
      this.render(); setInterval(() => this.render(), 15000);
    },
    active: 0,
    render() {
      const left = Number(state().sleepLeft) || 0;
      const el = $('#sleep-left');
      el.classList.toggle('is-on', left > 0);
      const mins = Math.ceil(left / 60), h = Math.floor(mins / 60), mm = mins % 60;
      el.textContent = left > 0 ? (h ? `${h} sa${mm ? ` ${mm} dk` : ''} kaldı` : `${mm} dk kaldı`) : 'Kapalı';
      if (!left) this.active = 0;
      $$('#sleep-chips [data-min]').forEach(b => b.classList.toggle('is-on', left > 0 && Number(b.dataset.min) === this.active));
    }
  };

  // ── Telefon: dosya seçip gönderme, slayt gösterisi ──
  const Phone = {
    items: [],
    init() {
      $('#pick').addEventListener('click', () => N.pick(true));
      $('#picked').addEventListener('click', (e) => {
        const li = e.target.closest('[data-token]'); if (!li) return;
        const it = this.items.find(x => x.token === li.dataset.token);
        if (e.target.closest('[data-act="pc"]')) return this.viaPc(it);
        if (e.target.closest('[data-act="direct"]')) return this.cast(it, true);
        this.cast(it);
      });
      $('#slideshow').addEventListener('click', (e) => {
        const b = e.target.closest('[data-slide]'); if (!b) return;
        let a = b.dataset.slide;
        if (a === 'pause' && this.slides.paused) a = 'resume';
        N.slide(a); setTimeout(() => this.poll(), 200);
      });
      $('#queue').addEventListener('click', (e) => {
        const b = e.target.closest('[data-q]'); if (!b) return;
        buzz(8); N.queue(b.dataset.q, 0);
        if (b.dataset.q === 'stop') { N.key('stop'); Now.set(''); }
        setTimeout(() => this.poll(), 400);
      });
      $('#play-all').addEventListener('click', () => this.playAll());
      $('#stop-serving').addEventListener('click', () => { N.stopServing(); setTimeout(() => this.poll(), 300); });
      $('#slide-sec').value = String(store.get('slideSec', 8));
      $('#slide-sec').addEventListener('change', (e) => store.set('slideSec', Number(e.target.value)));
      setInterval(() => this.poll(), 2000);
    },
    slides: { active: false },
    poll() {
      const s = state();
      this.slides = s.slides || { active: false };
      $('#slideshow').hidden = !this.slides.active;
      if (this.slides.active) {
        $('#slide-info').textContent = `🖼️ ${this.slides.index + 1}/${this.slides.total} · ${this.slides.title}${this.slides.paused ? ' · duraklatıldı' : ''}`;
        $('#slide-pp').textContent = this.slides.paused ? '▶' : '⏸';
      }
      const q = s.queue || { active: false };
      $('#queue').hidden = !q.active;
      if (q.active) {
        $('#queue-info').textContent = `🎵 ${q.index + 1}/${q.total} · ${q.title}`;
        if ($('#now-title').textContent !== q.title && !Zap.list) Now.set(q.title, `Çalma listesi · ${q.index + 1}/${q.total} · ⏭ sonraki`);
      }
      $$('#picked .item').forEach(li => { const it = this.items.find(x => x.token === li.dataset.token); li.classList.toggle('is-playing', !!(q.active && it && it.name === q.title)); });
      $('#play-all').hidden = q.active || this.items.filter(x => !/^image\//.test(x.mime)).length < 2;
      $('#serving').hidden = !s.serving;
      Devices.chip(s);
    },
    icon(m) { return /^image\//.test(m) ? '🖼️' : /^audio\//.test(m) ? '🎵' : '🎬'; },
    picked(list) {
      if (!list || !list.length) return;
      this.items = [...list, ...this.items.filter(x => !list.some(y => y.token === x.token))].slice(0, 60);
      this.render();
      show('phone');
      const images = list.filter(x => /^image\//.test(x.mime));
      const media = list.filter(x => !/^image\//.test(x.mime));
      if (media.length >= 2 && media.length >= images.length) {
        toast(`${media.length} dosya inceleniyor, çalma listesi başlıyor…`);
        setTimeout(() => this.playAll(media), 1800); // önce TV uyumluluğu öğrenilsin

      } else if (images.length >= 2) {
        const ok = N.slideshow(JSON.stringify(images.map(x => x.token)), Number($('#slide-sec').value), $('#slide-loop').checked, $('#slide-shuffle').checked);
        if (ok) { toast(`Slayt gösterisi başladı: ${images.length} fotoğraf`, 'ok'); Now.set(`Slayt gösterisi (${images.length} fotoğraf)`); }
        setTimeout(() => this.poll(), 600);
      } else if (/^video\//.test(list[0].mime)) {
        // Videonun incelemesi (TV açar mı?) gelene kadar en fazla 2 sn bekle, sonra doğru yoldan gönder
        this.pendingAuto = list[0].token;
        setTimeout(() => { if (this.pendingAuto === list[0].token) { this.pendingAuto = null; this.cast(list[0]); } }, 2000);
      } else {
        this.cast(list[0]);
      }
    },
    playAll(media = this.items.filter(x => !/^image\//.test(x.mime))) {
      // TV'nin açamayacağı videolar listede siyah ekran olur: çıkarılır (tek tek 💻 ile gönderilebilir)
      const bad = media.filter(x => x.compat && x.compat.ok === false);
      media = media.filter(x => !bad.includes(x));
      if (bad.length) toast(`${bad.length} video (${bad[0].compat.why}) TV'de açılmaz, listeden çıkarıldı — tek tek dokunarak gönderin.`, 'err');
      if (media.length === 1) return this.cast(media[0]);
      if (media.length < 2 || !N.playlist) return;
      if (N.playlist(JSON.stringify(media.map(x => x.token)), $('#slide-loop').checked, $('#slide-shuffle').checked)) {
        toast(`Çalma listesi başladı: ${media.length} dosya (bitince sıradaki açılır)`, 'ok');
        Now.set(media[0].name); playing = true;
      }
      setTimeout(() => this.poll(), 800);
    },
    // Telefonun Java tarafı videoyu inceleyince gelir: TV açabilir mi?
    compat(token, info) {
      const it = this.items.find(x => x.token === token); if (!it) return;
      it.compat = info; this.render();
      if (this.pendingAuto === token) { this.pendingAuto = null; this.cast(it); }
    },
    pcReady() { return !!state().pcUrl && !!N.pcCastItem; },
    viaPc(it) {
      if (!it) return;
      if (!this.pcReady()) return toast('Bilgisayar paneli bulunamadı. TV sekmesinde "Ağda ara"ya basın (bilgisayar açık olmalı).', 'err');
      if (N.pcCastItem(it.token, (it.compat && it.compat.duration) || 0)) {
        Now.set(it.name, 'Bilgisayar dönüştürüyor'); playing = true;
        toast('Bilgisayar videoyu dönüştürüp TV\'ye gönderiyor (10–20 sn sürebilir)…', 'ok');
        this.playingToken = it.token; $$('#picked .item').forEach(li => li.classList.toggle('is-playing', li.dataset.token === it.token));
      }
    },
    cast(it, force = false) {
      if (!it) return;
      // TV açamayacaksa ve bilgisayar açıksa: otomatik olarak bilgisayar üzerinden
      if (!force && it.compat && it.compat.ok === false) {
        if (this.pcReady()) return this.viaPc(it);
        toast(`Uyarı: ${it.compat.why} — TV bu videoyu açamayabilir. Bilgisayardaki SunGate açıksa dönüştürerek gönderebilir.`, 'err');
      }
      if (N.castItem(it.token)) {
        Now.set(it.name); playing = true;
        toast(`TV'de açılıyor: ${it.name}`, 'ok');
        this.playingToken = it.token; $$('#picked .item').forEach(li => li.classList.toggle('is-playing', li.dataset.token === it.token));
        setTimeout(() => this.poll(), 600);
      }
    },
    render() {
      const mb = (b) => b > 0 ? (b / 1048576).toFixed(b > 1048576 * 10 ? 0 : 1) + ' MB' : '';
      const pc = this.pcReady();
      const dur = (s) => s > 0 ? (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`) + (s >= 3600 ? ' sa' : ' dk') : '';
      $('#picked').innerHTML = this.items.map(it => {
        const c = it.compat || {};
        const bad = c.ok === false;
        const meta = [mb(it.size), dur(c.duration), c.height ? `${Math.min(c.width, c.height)}p ${c.video || ''}` : ''].filter(Boolean).join(' · ');
        const sub = bad ? `⚠️ ${c.why} — ${pc ? 'bilgisayar dönüştürerek gönderir' : 'TV açamayabilir'}` : `${meta}${meta ? ' · ' : ''}${c.ok ? '✅ TV açar' : "TV'de açmak için dokunun"}`;
        const acts = /^video\//.test(it.mime) && pc ? (bad
          ? `<button class="mini" data-act="direct" type="button" title="Dönüştürmeden dene">Doğrudan</button>`
          : `<button class="mini" data-act="pc" type="button" title="Bilgisayar dönüştürsün">💻</button>`) : '';
        return `<li class="item${bad ? ' is-warn' : ''}${it.token === this.playingToken ? ' is-playing' : ''}" data-token="${esc(it.token)}">
        <span class="item__icon">${this.icon(it.mime)}</span>
        <span class="item__body"><span class="item__name">${esc(it.name)}</span><span class="item__sub">${esc(sub)}</span></span>${acts}
      </li>`;
      }).join('');
    }
  };

  // ── Link ──
  const Link = {
    init() {
      const inp = $('#url');
      inp.addEventListener('input', () => this.detect());
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.cast(); });
      $('#cast-url').addEventListener('click', () => this.cast());
      $('#open-browser').addEventListener('click', () => {
        const u = $('#url').value.trim();
        if (N.openBrowser) N.openBrowser(/^https?:\/\//i.test(u) && this.kind(u) === 'site' ? u : '');
        else toast('Bu sürümde tarayıcı yok', 'err');
      });
      $('#recent').addEventListener('click', (e) => {
        const li = e.target.closest('[data-i]'); if (!li) return;
        const r = store.get('recent', [])[Number(li.dataset.i)];
        if (r) { $('#url').value = r.url; $('#url-title').value = r.title; this.detect(); this.cast(); }
      });
      this.renderRecent();
    },
    kind(url) {
      const u = url.toLowerCase().split('?')[0];
      if (/youtu\.?be|twitch\.tv|vimeo\.com|dailymotion|x\.com|twitter\.com|instagram\.com|tiktok\.com/.test(url.toLowerCase())) return 'site';
      if (/\.m3u$/.test(u) || /get\.php\?.*type=m3u/.test(url.toLowerCase())) return 'list';
      if (/\.(jpe?g|png|gif|webp|bmp)$/.test(u)) return 'imag';
      if (/\.(mp3|m4a|aac|flac|ogg|wav)$/.test(u)) return 'music';
      return 'video';
    },
    detect() {
      const url = $('#url').value.trim();
      const d = $('#url-detect');
      $('#cast-url').disabled = !/^https?:\/\//i.test(url);
      if (!url) { d.hidden = true; return; }
      const k = this.kind(url);
      d.hidden = false; d.classList.toggle('is-warn', k === 'site');
      const pc = !!state().pcUrl;
      $('#via-pc-wrap').hidden = !pc || k === 'list' || k === 'site';
      d.textContent = { site: pc ? '💻 Site linki (YouTube vb.): bilgisayardaki SunGate paneli çözüp TV\'ye gönderecek.' : '⚠ Bu bir site sayfası (YouTube vb.). Videoyu çözmek için bilgisayardaki SunGate paneli gerekir (TV sekmesi › Ağda ara).', list: '📺 IPTV listesi: IPTV sekmesinde açılacak.', imag: '🖼️ Fotoğraf', music: '🎵 Ses / müzik', video: '🎬 Video' }[k];
    },
    cast() {
      const url = $('#url').value.trim();
      if (!/^https?:\/\//i.test(url)) return;
      const title = $('#url-title').value.trim() || decodeURIComponent(url.split('?')[0].split('/').pop() || '') || url;
      const k = this.kind(url);
      if (k === 'list') { Channels.addList(title.replace(/\.m3u8?$/i, ''), url); show('iptv'); return; }
      const pc = !!state().pcUrl;
      if (pc && (k === 'site' || (k === 'video' && $('#via-pc').checked))) {
        // Bilgisayar üzerinden: yt-dlp / dönüştürme orada yapılır (birkaç saniye sürebilir)
        $('#cast-url').disabled = true; $('#cast-url').textContent = 'Bilgisayar hazırlıyor…';
        this.pending = { url, title };
        N.pcCast(url, title);
        return;
      }
      if (k === 'site' && !confirm('Bu adres bir video dosyası değil; TV büyük ihtimalle açamaz. Yine de denensin mi?')) return;
      if (castUrl(url, title, k === 'site' ? 'video' : k)) {
        const recent = [{ url, title }, ...store.get('recent', []).filter(r => r.url !== url)].slice(0, 15);
        store.set('recent', recent); this.renderRecent();
      }
    },
    pcResult(ok, msg) {
      $('#cast-url').disabled = false; $('#cast-url').textContent = 'TV\'de aç';
      const p = this.pending; this.pending = null;
      if (!ok) return toast(msg || 'Bilgisayar gönderemedi.', 'err');
      if (p) {
        Now.set(p.title); toast(`Bilgisayar üzerinden açılıyor: ${p.title}`, 'ok');
        store.set('recent', [{ url: p.url, title: p.title }, ...store.get('recent', []).filter(r => r.url !== p.url)].slice(0, 15));
        this.renderRecent();
      }
    },
    renderRecent() {
      const r = store.get('recent', []);
      $('#recent').innerHTML = r.length ? r.map((x, i) => `<li class="item" data-i="${i}"><span class="item__icon">🔗</span><span class="item__body"><span class="item__name">${esc(x.title)}</span><span class="item__sub">${esc(x.url)}</span></span></li>`).join('') : '<li class="muted">Henüz yok.</li>';
    },
    fromShare(text) {
      const m = String(text || '').match(/https?:\/\/\S+/);
      if (!m) return toast('Paylaşılan metinde link bulunamadı.', 'err');
      $('#url').value = m[0]; $('#url-title').value = ''; this.detect(); show('link');
      if (this.kind(m[0]) !== 'site' || state().pcUrl) this.cast();
    }
  };

  // ── IPTV ──
  const Channels = {
    all: [], view: [], reqId: 0,
    init() {
      $('#list-load').addEventListener('click', () => this.load());
      $('#list-select').addEventListener('change', () => { store.set('listSel', $('#list-select').value); this.load(); });
      $('#list-save').addEventListener('click', () => {
        const name = $('#list-name').value.trim(), url = $('#list-url').value.trim();
        if (!/^https?:\/\//i.test(url)) return toast('Geçerli bir liste adresi yazın.', 'err');
        this.addList(name || 'Liste', url);
        $('#list-name').value = $('#list-url').value = ''; $('#list-add').open = false;
      });
      $('#list-del').addEventListener('click', () => {
        const lists = store.get('lists', []); const i = Number($('#list-select').value);
        if (!lists[i] || !confirm(`"${lists[i].name}" listesi silinsin mi?`)) return;
        lists.splice(i, 1); store.set('lists', lists); store.set('listSel', 0); this.renderLists(); this.all = []; this.filter();
      });
      let t; $('#ch-search').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => this.filter(), 200); });
      $('#ch-group').addEventListener('change', () => this.filter());
      $('#channels').addEventListener('click', (e) => {
        const li = e.target.closest('[data-i]'); if (!li) return;
        const ch = this.view[Number(li.dataset.i)];
        if (e.target.closest('.star')) { this.toggleFav(ch); return; }
        Zap.play(this.view, Number(li.dataset.i));
      });
      this.renderLists();
      if (store.get('lists', []).length) { if (!this.fromCache()) this.load(); }
      else $('#ch-status').textContent = 'Henüz liste yok. "Liste ekle" ile M3U adresi girin. Favori kanallar burada her zaman görünür.';
      this.filter();
    },
    fromCache() {
      const l = store.get('lists', [])[Number($('#list-select').value)];
      const c = store.get('chCache', null);
      if (!l || !c || c.url !== l.url || !Array.isArray(c.ch) || Date.now() - c.at > 12 * 3600e3) return false;
      this.all = c.ch;
      if (!ChannelIndex.meta().some(m => m.url === l.url)) ChannelIndex.save(l.url, l.name, c.ch);
      const groups = [...new Set(this.all.map(x => x.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'tr'));
      $('#ch-group').innerHTML = `<option value="">Tüm gruplar</option><option value="★">★ Favoriler</option>` + groups.map(g => `<option>${esc(g)}</option>`).join('');
      $('#ch-status').textContent = `${this.all.length} kanal (kayıtlı liste · güncellemek için Yükle)`;
      return true;
    },
    addList(name, url) {
      const lists = store.get('lists', []);
      let i = lists.findIndex(l => l.url === url);
      if (i === -1) { lists.push({ name, url }); i = lists.length - 1; }
      store.set('lists', lists); store.set('listSel', i);
      this.renderLists(); this.load();
    },
    renderLists() {
      const lists = store.get('lists', []);
      $('#list-select').innerHTML = lists.length ? lists.map((l, i) => `<option value="${i}">${esc(l.name)}</option>`).join('') : '<option value="">Liste yok</option>';
      $('#list-select').value = String(Math.min(store.get('listSel', 0), Math.max(0, lists.length - 1)));
    },
    load() {
      const l = store.get('lists', [])[Number($('#list-select').value)];
      if (!l) return;
      const id = String(++this.reqId);
      $('#ch-status').textContent = `"${l.name}" yükleniyor…`;
      this.pending = id;
      N.fetch(id, l.url);
    },
    fetched(id, ok, text) {
      if (id !== this.pending) return;
      if (!ok) { $('#ch-status').textContent = `Liste indirilemedi: ${text}`; return; }
      this.all = this.parse(text);
      // Son yüklenen liste saklanır: uygulama açılışında internetten tekrar indirmeden gösterilir
      const l = store.get('lists', [])[Number($('#list-select').value)];
      if (l && this.all.length) { try { localStorage.setItem('chCache', JSON.stringify({ url: l.url, at: Date.now(), ch: this.all })); } catch { try { localStorage.removeItem('chCache'); } catch { } } }
      if (l && this.all.length) ChannelIndex.save(l.url, l.name, this.all);
      $('#ch-status').textContent = this.all.length ? `${this.all.length} kanal` : 'Listede kanal bulunamadı (M3U biçiminde olmalı).';
      const groups = [...new Set(this.all.map(c => c.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'tr'));
      $('#ch-group').innerHTML = `<option value="">Tüm gruplar</option><option value="★">★ Favoriler</option>` + groups.map(g => `<option>${esc(g)}</option>`).join('');
      this.filter();
    },
    parse(text) {
      const out = []; let cur = null;
      for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('#EXTINF')) {
          const attr = (n) => (line.match(new RegExp(n + '="([^"]*)"', 'i')) || [])[1] || '';
          cur = { name: line.slice(line.lastIndexOf(',') + 1).trim() || attr('tvg-name') || 'Kanal', group: attr('group-title'), logo: attr('tvg-logo') };
        } else if (line && !line.startsWith('#') && cur) {
          cur.url = line; out.push(cur); cur = null;
        }
      }
      return out;
    },
    favs() { return store.get('favs', []); },
    toggleFav(ch) {
      let f = this.favs();
      if (f.some(x => x.url === ch.url)) f = f.filter(x => x.url !== ch.url);
      else f.push({ name: ch.name, url: ch.url, group: ch.group, logo: ch.logo });
      store.set('favs', f); buzz(10); this.filter(); Quick.render();
    },
    filter() {
      const q = $('#ch-search').value.trim().toLocaleLowerCase('tr');
      const g = $('#ch-group').value;
      const favs = this.favs();
      let src = g === '★' || !this.all.length ? favs : this.all;
      if (g && g !== '★') src = src.filter(c => c.group === g);
      if (q) src = src.filter(c => c.name.toLocaleLowerCase('tr').includes(q));
      const health = LinkHealth.map();
      if ($('#ch-alive').checked) src = src.filter(c => !health[c.url] || health[c.url].ok);
      this.view = src.slice(0, 400);
      const favSet = new Set(favs.map(f => f.url));
      $('#channels').innerHTML = this.view.map((c, i) => `<li class="item${Zap.list && Zap.list[Zap.index] && Zap.list[Zap.index].url === c.url ? ' is-playing' : ''}${health[c.url] ? (health[c.url].ok ? ' is-alive' : ' is-dead') : ''}" data-i="${i}" data-url="${esc(c.url)}">
        <span class="item__icon">${c.logo ? `<img src="${esc(c.logo)}" alt="" loading="lazy" onerror="this.remove()">` : '📺'}</span>
        <span class="item__body"><span class="item__name">${esc(c.name)}</span><span class="item__sub">${esc(c.group || '')}</span></span>
        <button class="star${favSet.has(c.url) ? ' is-on' : ''}" type="button" aria-label="Favori">★</button>
      </li>`).join('') + (src.length > 400 ? `<li class="muted">İlk 400 kanal gösteriliyor; aramayı daraltın.</li>` : '');
      if (!this.all.length && !favs.length && store.get('lists', []).length === 0) $('#channels').innerHTML = '';
    },
    markPlaying(url) { $$('#channels .item').forEach(li => li.classList.toggle('is-playing', li.dataset.url === url)); }
  };

  // ── Çalışan kanalları bul: telefon her adresi yoklar; sonuç 12 saat saklanır ──
  const LinkHealth = {
    TTL: 12 * 3600e3, running: null,
    map() {
      const m = store.get('linkHealth', {}), now = Date.now(), out = {};
      for (const [u, v] of Object.entries(m)) if (now - v.at < this.TTL) out[u] = v;
      return out;
    },
    init() {
      $('#ch-check').addEventListener('click', () => this.running ? this.cancel() : this.start());
      $('#ch-alive').checked = store.get('chAlive', false);
      $('#ch-alive').addEventListener('change', (e) => { store.set('chAlive', e.target.checked); Channels.filter(); });
    },
    start() {
      if (!N.checkLinks) return toast('Bu sürümde yok', 'err');
      const fresh = this.map();
      const list = Channels.view.filter(c => !fresh[c.url]); // daha önce bakılanlar atlanır
      if (!list.length) { toast(Channels.view.length ? 'Bu kanallara zaten bakıldı (12 saat geçerli).' : 'Önce bir liste yükleyin.', 'ok'); return; }
      this.running = { id: 'lc' + Date.now(), urls: list.map(c => c.url), alive: 0, done: 0, m: store.get('linkHealth', {}) };
      $('#ch-check').textContent = '■ Durdur';
      N.checkLinks(this.running.id, JSON.stringify(this.running.urls));
      this.status();
    },
    cancel() { if (N.cancelLinks) N.cancelLinks(); this.finish('Kontrol durduruldu'); },
    progress(id, done, total, idx, ok) {
      const r = this.running; if (!r || r.id !== id) return;
      r.done = done; if (ok) r.alive++;
      r.m[r.urls[idx]] = { ok, at: Date.now() };
      if (done % 20 === 0 || done >= total) this.save();
      const li = $(`#channels [data-url="${CSS.escape(r.urls[idx])}"]`);
      if (li) { li.classList.toggle('is-alive', ok); li.classList.toggle('is-dead', !ok); }
      this.status();
      if (done >= total) this.finish(`${total} kanala bakıldı: ${r.alive} tanesi yayında`);
    },
    save() {
      const r = this.running; if (!r) return;
      const keys = Object.keys(r.m); if (keys.length > 4000) for (const k of keys.slice(0, keys.length - 4000)) delete r.m[k];
      store.set('linkHealth', r.m);
    },
    status() { const r = this.running; if (r) $('#ch-status').textContent = `🩺 Bakılıyor: ${r.done}/${r.urls.length} · ${r.alive} çalışıyor`; },
    finish(msg) {
      this.save();
      this.running = null;
      $('#ch-check').textContent = '🩺 Çalışanları bul';
      $('#ch-status').textContent = msg;
      if (!$('#ch-alive').checked) { $('#ch-alive').checked = true; store.set('chAlive', true); }
      Channels.filter(); buzz(20);
      toast(msg + '. "Sadece çalışanlar" açıldı.', 'ok');
    }
  };

  // ── Görünüm: vurgu rengi, açık tema, kanal adı efekti ──
  const Theme = {
    apply() {
      const c = store.get('accent', '#ff8a3d');
      document.documentElement.style.setProperty('--accent', c);
      const n = parseInt(c.slice(1), 16), lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
      document.documentElement.style.setProperty('--accent-ink', lum > 0.55 ? '#1a1300' : '#ffffff');
      document.documentElement.dataset.theme = store.get('light', false) ? 'light' : 'dark';
      $$('#swatches [data-c]').forEach(b => b.classList.toggle('is-on', b.dataset.c === c));
    },
    init() {
      $$('#swatches [data-c]').forEach(b => { b.style.background = b.dataset.c; });
      $('#swatches').addEventListener('click', (e) => { const b = e.target.closest('[data-c]'); if (b) { store.set('accent', b.dataset.c); buzz(8); this.apply(); } });
      $('#pref-light').checked = store.get('light', false);
      $('#pref-light').addEventListener('change', (e) => { store.set('light', e.target.checked); this.apply(); });
      $('#pref-flash').checked = store.get('zapFlash', true);
      $('#pref-flash').addEventListener('change', (e) => { store.set('zapFlash', e.target.checked); if (e.target.checked) zapFlash('TRT 1', 'örnek'); });
      this.apply();
    }
  };

  // ── İlk açılış: TV seçilene kadar karşılama kartı ──
  const Welcome = {
    init() {
      $('#welcome-close').addEventListener('click', () => { store.set('welcomed', true); $('#welcome').hidden = true; });
      $('#welcome-pick').addEventListener('click', () => {
        const d = (state().devices || [])[0];
        if (d) { N.setTv(d.ip); toast(`TV seçildi: ${d.name}`, 'ok'); buzz(20); Devices.chip(state()); this.tick(); }
        else show('settings');
      });
      this.tick(); this.t = setInterval(() => this.tick(), 2000);
    },
    tick() {
      const s = state();
      if (s.tvIp || store.get('welcomed', false)) { $('#welcome').hidden = true; clearInterval(this.t); return; }
      $('#welcome').hidden = false;
      const d = s.devices || [];
      $('#welcome-status').textContent = d.length ? `bulundu: ${d[0].name} ✓` : (s.localIp ? 'aranıyor…' : 'telefon Wi-Fi\'de değil');
      $('#welcome-pick').textContent = d.length ? `${d[0].name} — seç` : 'TV\'yi elle seç';
    }
  };

  // ── TV seçimi ──
  const Devices = {
    init() {
      $('#tv-save').addEventListener('click', () => {
        const ip = $('#tv-ip').value.trim();
        if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return toast('IP adresi 192.168.1.52 biçiminde olmalı.', 'err');
        N.setTv(ip); toast(ip ? `TV: ${ip}` : 'TV seçimi temizlendi', 'ok'); this.render();
      });
      $('#devices').addEventListener('click', (e) => {
        const b = e.target.closest('[data-ip]'); if (!b) return;
        N.setTv(b.dataset.ip); toast(`TV seçildi: ${b.dataset.name}`, 'ok'); this.render();
      });
      setInterval(() => { if (!$('[data-view="settings"]').hidden) this.render(); }, 3000);
      const s0 = state();
      $('#pref-volkeys').checked = s0.volKeys !== false;
      $('#pref-img').checked = s0.imgOptimize !== false;
      $('#pref-img').addEventListener('change', (e) => N.setPref('imgOptimize', e.target.checked));
      $('#pref-notif').checked = !!s0.notifRemote;
      $('#pref-volkeys').addEventListener('change', (e) => N.setPref('volKeys', e.target.checked));
      $('#pref-notif').addEventListener('change', (e) => { N.setPref('notifRemote', e.target.checked); toast(e.target.checked ? 'Kumanda bildirimde ve kilit ekranında' : 'Bildirim kumandası kapatıldı', 'ok'); });
      $('#pc-url').value = s0.pcUrl || '';
      this.renderPc(s0.pcUrl);
      $('#pc-url').addEventListener('change', (e) => {
        let u = e.target.value.trim();
        if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
        if (u && !/:\d+$/.test(u.replace(/\/+$/, ''))) u = u.replace(/\/+$/, '') + ':3000';
        e.target.value = u; N.setPc(u); this.renderPc(u);
      });
      $('#pc-find').addEventListener('click', () => {
        $('#pc-find').disabled = true; $('#pc-find').textContent = 'Aranıyor…';
        $('#pc-status').textContent = 'Ev ağı taranıyor (birkaç saniye)…';
        N.findPc();
      });
      $('#pc-open').addEventListener('click', () => N.openPanel());
      $('#pc-wake').addEventListener('click', () => {
        if (!N.pcWake) return;
        $('#pc-wake').disabled = true; $('#pc-wake').textContent = 'Uyandırılıyor…';
        N.pcWake();
      });
      $('#pc-sleep').addEventListener('click', () => { if (N.pcSleep) { $('#pc-sleep').disabled = true; N.pcSleep(false); } });
      if (s0.pcPinSet) $('#pc-pin').placeholder = 'Şifre kayıtlı (değiştirmek için yazın)';
      $('#pc-pin-save').addEventListener('click', () => {
        if (!N.setPcPin) return;
        N.setPcPin($('#pc-pin').value);
        toast($('#pc-pin').value ? 'Panel şifresi kaydedildi' : 'Panel şifresi silindi', 'ok');
        $('#pc-pin').placeholder = $('#pc-pin').value ? 'Şifre kayıtlı (değiştirmek için yazın)' : 'Panel şifresi (konduysa)';
        $('#pc-pin').value = '';
      });
      // Açılışta sessizce bir kez ara (bilgisayar açıksa link sekmesi hazır olsun)
      if (!s0.pcUrl) setTimeout(() => N.findPc(), 2500);
      // İlk açılışta TV seçili değilse: bulunan ilk TV'yi kendiliğinden seç
      setTimeout(() => this.autoPick(), 4000);
      setTimeout(() => this.autoPick(), 10000);
    },
    autoPick() {
      const s = state();
      if (!s.tvIp && s.devices && s.devices.length === 1) { N.setTv(s.devices[0].ip); toast(`TV bulundu: ${s.devices[0].name}`, 'ok'); }
      this.chip(state());
    },
    chip(s) {
      const found = (s.devices || []).some(d => d.ip === s.tvIp);
      $('#tv-label').textContent = s.tvIp ? `${(s.devices || []).find(d => d.ip === s.tvIp)?.name || 'TV'} · ${s.tvIp}` : 'TV seçilmedi';
      $('#tv-dot').classList.toggle('is-on', found);
    },
    pcWoke(ok, msg) {
      $('#pc-wake').disabled = false; $('#pc-wake').textContent = '☀️ Bilgisayarı uyandır';
      toast(ok ? 'Bilgisayar açık, SunGate hazır' : msg, ok ? 'ok' : 'err');
    },
    pcSlept(ok, msg, busy) {
      $('#pc-sleep').disabled = false;
      if (ok) { toast('Bilgisayar uyku moduna geçiyor. Video gönderince kendiliğinden uyanır.', 'ok'); return; }
      if (busy && confirm(msg + '\n\nYine de uyutulsun mu?')) { N.pcSleep(true); return; }
      if (!busy) toast(msg, 'err');
    },
    renderPc(url) {
      $('#pc-open').disabled = !url;
      $('#pc-wake').disabled = !url; $('#pc-sleep').disabled = !url;
      $('#pc-wake-note').textContent = !url ? '' : state().pcWake
        ? 'Bilgisayar uyurken video gönderildiğinde ya da tam panel açıldığında kendiliğinden uyandırılır. Bilgisayarda Ayarlar › "Boştayken bilgisayarı uyut" ile kendi kendine uyuması açılır.'
        : 'Uyandırma için bilgisayar açıkken uygulamayı bir kez açın (ağ kartının adresi öğrenilir).';
      $('#pc-status').textContent = url ? `✅ Bilgisayar paneli: ${url} — YouTube ve site linkleri onun üzerinden gönderilir.` : 'Bilgisayar paneli bulunamadı. Bilgisayar açıksa "Ağda ara"ya basın veya adresi yazın (ör. 192.168.1.20:3000).';
    },
    pcFound(url) {
      $('#pc-find').disabled = false; $('#pc-find').textContent = 'Ağda ara';
      if (url) { $('#pc-url').value = url; toast('Bilgisayardaki SunGate bulundu', 'ok'); }
      this.renderPc(url || state().pcUrl);
    },
    render() {
      const s = state();
      this.chip(s);
      if (document.activeElement !== $('#tv-ip')) $('#tv-ip').value = s.tvIp || '';
      $('#devices').innerHTML = (s.devices || []).length ? s.devices.map(d => `<li class="item${d.ip === s.tvIp ? ' is-playing' : ''}">
        <span class="item__icon">📺</span><span class="item__body"><span class="item__name">${esc(d.name)}</span><span class="item__sub">${esc(d.ip)}:${esc(d.port)}</span></span>
        ${d.ip === s.tvIp ? '<span class="muted">Seçili</span>' : `<button class="btn" data-ip="${esc(d.ip)}" data-name="${esc(d.name)}" type="button">Seç</button>`}
      </li>`).join('') : '<li class="muted">Henüz TV bulunamadı. TV açık mı, telefon aynı Wi-Fi\'de mi? Bulunamazsa IP adresini elle yazın (TV menüsünde Ağ ayarlarında yazar).</li>';
      $('#phone-ip').textContent = s.localIp ? `Bu telefonun adresi: ${s.localIp}` : 'Telefon Wi-Fi ağına bağlı görünmüyor.';
    }
  };

  // ── Ekran yansıtma ──
  const Mirror = {
    init() {
      $('#mirror-audio').checked = store.get('mirrorAudio', true);
      $('#mirror-audio').addEventListener('change', (e) => store.set('mirrorAudio', e.target.checked));
      $('#mirror-start').addEventListener('click', () => {
        if (!N.mirror) return toast('Bu sürümde yok', 'err');
        if (N.mirror($('#mirror-audio').checked)) toast('Telefon "ekran kaydı / yansıtma" izni soracak: "Tüm ekran" seçip başlatın.', 'ok');
      });
      $('#mirror-stop').addEventListener('click', () => { N.mirrorStop(); Now.set(''); setTimeout(() => this.render(), 600); });
      $('#mirror-resend').addEventListener('click', () => { N.mirrorResend(); toast('TV\'ye yeniden gönderildi', 'ok'); });
      const s = state().mirror;
      if (s && s.audioSupported === false) { $('#mirror-audio').checked = false; $('#mirror-audio').disabled = true; $('#mirror-audio-wrap').title = 'Ses yansıtma Android 10 ve üstünde çalışır'; }
      this.render(); setInterval(() => this.render(), 2000);
    },
    was: false, lastErr: '',
    render() {
      const m = state().mirror || {};
      const on = !!m.active;
      $('#mirror').classList.toggle('is-on', on);
      $('#mirror-start').hidden = on; $('#mirror-stop').hidden = !on; $('#mirror-resend').hidden = !on;
      $('#mirror-audio-wrap').hidden = on;
      if (on) {
        const t = m.since >= 60 ? `${Math.floor(m.since / 60)} dk` : `${m.since} sn`;
        $('#mirror-status').textContent = `● Yansıtılıyor${m.audio ? ' (sesli)' : ' (sessiz)'} · ${t} · ${m.tvs ? 'TV bağlı' : 'TV bağlanıyor…'}${m.mb ? ` · ${m.mb} MB` : ''}`;
        if (!this.was) Now.set('📲 Telefon ekranı', 'Yansıtma açık');
      } else {
        $('#mirror-status').textContent = 'Telefonda ne açarsanız TV\'de görünür: galeri, uygulamalar, oyunlar, sunumlar.';
        if (this.was) Now.set('');
      }
      if (m.error && m.error !== this.lastErr) toast(m.error, 'err');
      this.lastErr = m.error || '';
      this.was = on;
    }
  };

  // ── Sesli komut (🎤) — çözümleme voice.js'te ──
  const Voice = {
    init() {
      $('#mic').addEventListener('click', () => this.listen());
    },
    listen() {
      if (!N.listen) return toast('Bu sürümde yok', 'err');
      if (N.listen()) { $('#mic').classList.add('is-on'); buzz(15); }
    },
    /** IPTV listesi + favoriler (aynı adres bir kez) */
    channels() {
      const seen = new Set(), out = [];
      const idx = [];
      for (const m of ChannelIndex.meta()) for (const [name, url, group, logo] of ChannelIndex.rows(m)) idx.push({ name, url, group, logo });
      for (const c of [...Channels.favs(), ...Channels.all, ...idx]) if (c && c.url && !seen.has(c.url)) { seen.add(c.url); out.push(c); }
      return out;
    },
    heard(list) {
      $('#mic').classList.remove('is-on');
      if (!list || !list.length) return;
      const chans = this.channels();
      for (const text of list) {
        const a = window.SGVoice && SGVoice.parse(text, { channels: chans });
        if (a) { this.exec(a, text, chans); return; }
      }
      // Komut değilse aranan bir şeydir: "harry potter", "belgesel kanalı" → genel arama
      const q = String(list[0]).replace(/\s+(aç|izle|izlet|göster|koy|bul|ara)$/i, '').trim();
      if (q.length >= 2) { Search.open(q); Search.remember(); toast(`🎤 "${list[0]}" — aranıyor`); return; }
      toast(`🎤 "${list[0]}" anlaşılamadı. Örnek: "sesi aç", "TRT 1 aç", "kanal 5", "duraklat", "30 dakika sonra kapat".`, 'err');
    },
    exec(a, text, chans) {
      const said = `🎤 "${text}" → `;
      switch (a.type) {
        case 'key': {
          let i = 0;
          const step = () => { Remote.press(a.cmd); if (++i < a.times) setTimeout(step, 180); };
          step();
          toast(said + a.label, 'ok');
          break;
        }
        case 'channel': Zap.play(chans, a.index); show('remote'); break;
        case 'digits': {
          const ds = a.digits.split('');
          ds.forEach((d, i) => setTimeout(() => N.key('num' + d), i * 350));
          toast(said + a.label, 'ok');
          break;
        }
        case 'sleep':
          N.sleep(a.minutes, a.power); Sleep.render(); store.set('sleepPower', a.power); $('#sleep-power').checked = a.power;
          toast(said + a.label, 'ok');
          break;
        case 'mirror':
          if (a.on) { show('phone'); $('#mirror-start').click(); } else { N.mirrorStop(); toast(said + a.label, 'ok'); }
          break;
        case 'tab': show(a.view); break;
        case 'search': Search.open(a.q); Search.remember(); break;
      }
    }
  };

  // ── Zamanlı açma (telefonda alarm; bilgisayar gerekmez) ──
  const DAY = ['', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'];
  const Sched = {
    data: { items: [] }, editing: null,
    init() {
      if (!N.schedules) { $('#sched-card').hidden = true; return; }
      $('#sched-new').addEventListener('click', () => this.open());
      $('#sched-cancel').addEventListener('click', () => { $('#sched-form').hidden = true; });
      $('#sched-action').addEventListener('change', () => { $('#sched-ch').hidden = $('#sched-action').value !== 'channel'; });
      $('#sched-days').addEventListener('click', (e) => { const b = e.target.closest('[data-d]'); if (b) b.classList.toggle('is-on'); });
      $('.days-quick').addEventListener('click', (e) => {
        const q = e.target.closest('[data-q]'); if (!q) return;
        $$('#sched-days [data-d]').forEach(b => b.classList.toggle('is-on', q.dataset.q === 'all' || (q.dataset.q === 'week' && Number(b.dataset.d) <= 5)));
      });
      $('#sched-save').addEventListener('click', () => this.save());
      $('#sched-list').addEventListener('click', (e) => {
        const li = e.target.closest('[data-id]'); if (!li) return;
        const id = Number(li.dataset.id);
        if (e.target.closest('.sched-del')) { if (confirm('Bu zamanlı iş silinsin mi?')) this.write(this.data.items.filter(x => x.id !== id)); return; }
        if (e.target.closest('.switch')) return; // değişim aşağıda
        this.open(this.data.items.find(x => x.id === id));
      });
      $('#sched-list').addEventListener('change', (e) => {
        const li = e.target.closest('[data-id]'); if (!li) return;
        this.write(this.data.items.map(x => x.id === Number(li.dataset.id) ? { ...x, enabled: e.target.checked } : x));
      });
      $('#sched-warn').addEventListener('click', (e) => {
        if (e.target.closest('#sched-exact')) N.openExactSettings();
        if (e.target.closest('#sched-battery')) N.openBatterySettings();
      });
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.load(); }); // izin ekranından dönünce
      this.load();
    },
    load() { try { this.data = JSON.parse(N.schedules()); } catch { this.data = { items: [] }; } this.render(); },
    chOptions(sel) {
      const seen = new Set(), list = [];
      const cur = Zap.list && Zap.list[Zap.index];
      for (const c of [cur, ...Channels.favs()]) if (c && c.url && !seen.has(c.url)) { seen.add(c.url); list.push(c); }
      if (sel && sel.url && !seen.has(sel.url)) list.unshift(sel);
      $('#sched-ch').innerHTML = list.length ? list.map((c, i) => `<option value="${i}">${esc(c.name)}${cur && c.url === cur.url ? ' (şu an açık)' : ''}</option>`).join('') : '<option value="">Önce bir kanalı ★ favorilere ekleyin</option>';
      this.chList = list;
      if (sel && sel.url) $('#sched-ch').value = String(list.findIndex(c => c.url === sel.url));
    },
    open(it) {
      this.editing = it || null;
      $('#sched-form').hidden = false;
      $('#sched-action').value = it ? it.action : 'channel';
      $('#sched-ch').hidden = $('#sched-action').value !== 'channel';
      this.chOptions(it && it.action === 'channel' ? { url: it.url, name: it.name } : null);
      $('#sched-time').value = it ? it.time : '21:00';
      const days = it ? it.days : [1, 2, 3, 4, 5, 6, 7];
      $$('#sched-days [data-d]').forEach(b => b.classList.toggle('is-on', days.includes(Number(b.dataset.d))));
    },
    save() {
      const action = $('#sched-action').value, time = $('#sched-time').value;
      if (!/^\d{2}:\d{2}$/.test(time)) return toast('Saat seçin.', 'err');
      const it = { id: this.editing ? this.editing.id : 0, time, action, enabled: true, days: $$('#sched-days .is-on').map(b => Number(b.dataset.d)) };
      if (action === 'channel') {
        const c = this.chList && this.chList[Number($('#sched-ch').value)];
        if (!c) return toast('Açılacak kanalı seçin (★ favori kanallar listelenir).', 'err');
        it.url = c.url; it.name = c.name;
      }
      const items = this.editing ? this.data.items.map(x => x.id === it.id ? it : x) : [...this.data.items, it];
      if (this.write(items)) { $('#sched-form').hidden = true; toast(`Kaydedildi: ${this.describe(it)}`, 'ok'); }
    },
    write(items) {
      const ok = N.saveSchedules(JSON.stringify(items.map(({ nextAt, lastRun, ...x }) => x)));
      this.load();
      return ok;
    },
    days(d) {
      if (!d || !d.length) return 'bir kez';
      if (d.length === 7) return 'her gün';
      const s = [...d].sort().join('');
      if (s === '12345') return 'hafta içi';
      if (s === '67') return 'hafta sonu';
      return [...d].sort().map(x => DAY[x]).join(', ');
    },
    what(it) { return it.action === 'channel' ? `${it.name} aç` : it.action === 'power' ? 'TV güç (kapat)' : 'oynatmayı durdur'; },
    describe(it) { return `${it.time} · ${this.days(it.days)} · ${this.what(it)}`; },
    when(ms) {
      if (!(ms > 0)) return 'çalışmayacak';
      const d = new Date(ms), now = new Date();
      const days = Math.round((new Date(d.toDateString()) - new Date(now.toDateString())) / 864e5);
      const hm = d.toTimeString().slice(0, 5);
      return days === 0 ? `bugün ${hm}` : days === 1 ? `yarın ${hm}` : `${DAY[(d.getDay() + 6) % 7 + 1]} ${hm}`;
    },
    render() {
      const items = this.data.items || [];
      $('#sched-list').innerHTML = items.length ? items.map(it => `<li class="item sched-item${it.enabled === false ? ' is-off' : ''}" data-id="${it.id}">
        <span class="item__icon">${it.action === 'channel' ? '📺' : it.action === 'power' ? '⏻' : '⏹'}</span>
        <span class="item__body"><span class="item__name">${esc(it.time)} · ${esc(this.what(it))}</span><span class="item__sub">${esc(this.days(it.days))} · sonraki: ${esc(it.enabled === false ? 'kapalı' : this.when(it.nextAt))}</span></span>
        <label class="switch" aria-label="Açık / kapalı"><input type="checkbox"${it.enabled === false ? '' : ' checked'}><span></span></label>
        <button class="star sched-del" type="button" aria-label="Sil">✕</button>
      </li>`).join('') : '<li class="muted">Örnek: hafta içi 21:45\'te TRT Spor\'u aç, her gece 01:00\'de TV\'yi kapat. Telefon ve TV açık, aynı Wi-Fi\'de olmalı.</li>';
      const w = [];
      if (items.length && this.data.exact === false) w.push(`<span>Tam saatinde çalışması için "Alarm ve hatırlatıcı" izni gerekir (yoksa 1 dk'ya kadar gecikebilir).</span><button class="btn" id="sched-exact" type="button">İzni aç</button>`);
      if (items.length && this.data.battery === false) w.push(`<span>Telefon uykudayken Wi-Fi'ye çıkabilmesi için SunGate'i pil optimizasyonundan muaf tutun.</span><button class="btn" id="sched-battery" type="button">Pil ayarı</button>`);
      $('#sched-warn').innerHTML = w.join('');
      $('#sched-warn').hidden = !w.length;
    }
  };

  // ── Bağlantı testi ──
  const Diag = {
    init() { $('#diag-run').addEventListener('click', () => { $('#diag-run').disabled = true; $('#diag-run').textContent = 'Test ediliyor…'; N.diag ? N.diag() : this.show(null); }); },
    show(d) {
      $('#diag-run').disabled = false; $('#diag-run').textContent = 'Bağlantıyı yeniden test et';
      const out = $('#diag-out'); out.hidden = false;
      if (!d) { out.innerHTML = '<li>Test yapılamadı.</li>'; return; }
      const row = (ok, title, tip) => `<li><span>${ok === true ? '✅' : ok === false ? '❌' : '⚠️'}</span><span>${esc(title)}${tip ? `<small>${esc(tip)}</small>` : ''}</span></li>`;
      const r = [];
      r.push(row(d.wifi, d.wifi ? `Telefon Wi-Fi'de: ${d.phoneIp}` : 'Telefon Wi-Fi\'ye bağlı değil', d.wifi ? '' : 'Mobil veri ile TV\'ye ulaşılamaz; ev Wi-Fi\'sine bağlanın.'));
      if (!d.tvIp) r.push(row(false, 'TV seçilmemiş', 'Yukarıdaki listeden TV\'yi seçin veya IP adresini yazın.'));
      else {
        const seen = d.tvSeenSec >= 0 && d.tvSeenSec < 60;
        r.push(row(seen ? true : d.tvPing ? null : false, seen ? `TV sinyal veriyor (${d.tvIp}, ${d.tvSeenSec} sn önce)` : d.tvPing ? `TV ağda yanıt veriyor (${d.tvIp}) ama sinyal gelmiyor` : `TV'ye ulaşılamıyor (${d.tvIp})`,
          seen ? '' : d.tvPing ? 'Komutlar yine de gidebilir; denemek için kumandadan ses tuşuna basın.' : 'TV açık mı? Modem TV\'ye başka IP vermiş olabilir: TV menüsünden IP\'ye bakın.'));
        if (d.wifi && d.sameSubnet === false) r.push(row(null, 'Telefon ve TV farklı ağ bloklarında', `Telefon ${d.phoneIp}, TV ${d.tvIp}. Misafir Wi-Fi veya ikinci modem olabilir; ikisi aynı modemde olmalı.`));
      }
      r.push(row(d.devices > 0 ? true : null, d.devices > 0 ? `Ağda ${d.devices} TV bulundu` : 'Ağda TV yayını duyulmadı', d.devices > 0 ? '' : 'Bazı modemler cihazlar arası yayını engeller ("AP isolation"); IP\'yi elle yazarak kullanılabilir.'));
      r.push(d.pc === 'none' ? row(null, 'Bilgisayar paneli ayarlı değil', 'YouTube ve dönüştürme için gerekir; "Ağda ara" ile bulun.')
        : d.pc === 'asleep' ? row(null, `Bilgisayar cevap vermiyor, uykuda olabilir (${d.pcUrl})`, 'Video gönderince ya da "Bilgisayarı uyandır"a basınca uyandırılır.')
        : row(d.pc === 'ok', d.pc === 'ok' ? `Bilgisayar paneli çalışıyor (${d.pcUrl})` : `Bilgisayar paneline ulaşılamıyor (${d.pcUrl})`, d.pc === 'ok' ? '' : 'Bilgisayar açık mı, SunGate çalışıyor mu? Windows güvenlik duvarında Node.js\'e "Özel ağ" izni verin.'));
      r.push(row(d.battery ? true : null, d.battery ? 'Pil optimizasyonu kapalı (arka planda güvenilir)' : 'Pil optimizasyonu açık', d.battery ? '' : 'Zamanlı işler ve uzun yayınlar için Zamanlı açma kartındaki "Pil ayarı"na basın.'));
      out.innerHTML = r.join('');
    }
  };

  // ── Keşfet: hazır kanal listeleri + kamu malı film arşivi (discover.js) ──
  const Discover = {
    shelf: null, page: 1, items: [], total: 0, req: 0,
    init() {
      const D = window.SGDiscover; if (!D) return;
      $('#dx-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-seg]'); if (b) this.seg(b.dataset.seg); });
      this.renderLists();
      $('#dx-grid').addEventListener('click', (e) => {
        const b = e.target.closest('[data-list]'); if (!b) return;
        const l = D.LISTS.find(x => x.id === b.dataset.list);
        buzz(10);
        Channels.addList(l.title, l.url); // listeye ekler, seçer ve yükler
        show('iptv');
        toast(`"${l.title}" yükleniyor…`, 'ok');
      });
      $('#dx-shelves').innerHTML = D.SHELVES.map(s => `<button data-shelf="${s.id}">${s.icon} ${esc(s.title)}</button>`).join('');
      $('#dx-shelves').addEventListener('click', (e) => { const b = e.target.closest('[data-shelf]'); if (b) { $('#dx-q').value = ''; this.open(b.dataset.shelf); } });
      $('#dx-go').addEventListener('click', () => this.open(this.shelf ? this.shelf.id : 'top', $('#dx-q').value));
      $('#dx-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#dx-go').click(); });
      $('#dx-more').addEventListener('click', () => this.load(this.page + 1));
      $('#dx-lucky').addEventListener('click', () => this.lucky());
      $('#dx-results').addEventListener('click', (e) => { const li = e.target.closest('[data-id]'); if (li) this.play(li); });
      this.seg(store.get('dxSeg', 'lists'));
    },
    seg(s) {
      store.set('dxSeg', s);
      $$('#dx-seg [data-seg]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.seg === s)));
      $('#dx-lists').hidden = s !== 'lists'; $('#dx-films').hidden = s !== 'films';
      if (s === 'films' && !this.shelf) this.open('top');
    },
    renderLists() {
      const have = new Set(store.get('lists', []).map(l => l.url));
      $('#dx-grid').innerHTML = SGDiscover.LISTS.map(l => `<button class="dx-card${have.has(l.url) ? ' is-added' : ''}" data-list="${l.id}" type="button">
        <span class="dx-ic">${l.icon}</span><b>${esc(l.title)}</b><small>${esc(l.desc)}${have.has(l.url) ? ' · ✓ eklendi' : ''}</small></button>`).join('');
    },
    open(id, q = '') {
      this.shelf = SGDiscover.SHELVES.find(s => s.id === id) || SGDiscover.SHELVES[0];
      this.q = q;
      $$('#dx-shelves [data-shelf]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.shelf === this.shelf.id)));
      this.items = []; $('#dx-results').innerHTML = '';
      this.load(1);
    },
    load(page) {
      this.page = page;
      const id = 'dxs' + (++this.req);
      this.pending = id;
      $('#dx-status').textContent = page === 1 ? 'Aranıyor…' : 'Yükleniyor…';
      $('#dx-more').hidden = true;
      N.fetch(id, SGDiscover.searchUrl(this.shelf, this.q, page));
    },
    fetched(id, ok, text) {
      if (id.startsWith('dxm')) return this.metaDone(id, ok, text);
      if (id !== this.pending) return;
      if (!ok) { $('#dx-status').textContent = `Arşive ulaşılamadı: ${text}`; return; }
      let r; try { r = SGDiscover.parseSearch(JSON.parse(text), this.shelf); } catch { $('#dx-status').textContent = 'Arşivden anlaşılamayan cevap geldi.'; return; }
      this.items.push(...r.items); this.total = r.total;
      $('#dx-status').textContent = this.items.length ? `${this.total} kayıt · dokunun, TV'de açılsın` : 'Sonuç bulunamadı.';
      $('#dx-results').insertAdjacentHTML('beforeend', r.items.map(it => `<li class="item film" data-id="${esc(it.id)}">
        <span class="item__icon"><img src="${esc(it.thumb)}" alt="" loading="lazy" onerror="this.replaceWith('🎞️')"></span>
        <span class="item__body"><span class="item__name">${esc(it.title)}</span><span class="item__sub">${[it.year, it.creator, it.runtime].filter(Boolean).map(esc).join(' · ')}</span></span>
        <span class="muted">▶</span></li>`).join(''));
      $('#dx-more').hidden = this.page * 30 >= this.total;
      if (this.luckyPending && r.items.length) {
        this.luckyPending = false;
        const pick = r.items[Math.floor(Math.random() * r.items.length)];
        const li = $(`#dx-results [data-id="${CSS.escape(pick.id)}"]`);
        if (li) { li.scrollIntoView({ block: 'center', behavior: 'smooth' }); this.play(li); }
      }
    },
    /** Rastgele bir raftan rastgele bir film */
    lucky() {
      const shelves = SGDiscover.SHELVES.filter(s => s.id !== 'prelinger');
      const s = shelves[Math.floor(Math.random() * shelves.length)];
      this.luckyPending = true; buzz(15);
      $('#dx-q').value = '';
      this.open(s.id);
      toast(`🎲 ${s.icon} ${s.title} rafından seçiliyor…`);
    },
    play(li) {
      if (li.classList.contains('is-loading')) return;
      li.classList.add('is-loading');
      const id = 'dxm' + (++this.req) + '|' + li.dataset.id;
      this.metaFor = id;
      toast('Film bilgisi alınıyor…');
      N.fetch(id, `https://archive.org/metadata/${encodeURIComponent(li.dataset.id)}`);
    },
    metaDone(id, ok, text) {
      const ident = id.split('|')[1];
      const li = $(`#dx-results [data-id="${CSS.escape(ident)}"]`);
      if (li) li.classList.remove('is-loading');
      if (id !== this.metaFor) return;
      if (!ok) return toast(`Arşive ulaşılamadı: ${text}`, 'err');
      let r; try { r = SGDiscover.resolveMeta(JSON.parse(text), this.shelf, ident); } catch { r = { error: 'Film bilgisi okunamadı.' }; }
      if (r.error) return toast(r.error, 'err');
      if (!N.castRelay) return castUrl(r.url, r.title);
      if (N.castRelay(r.url, r.title)) {
        Now.set(r.title, r.duration ? `${Math.round(r.duration / 60)} dk · Internet Archive` : 'Internet Archive');
        History.add({ kind: 'relay', url: r.url, title: r.title });
        playing = true;
        toast(`TV'de açılıyor: ${r.title}`, 'ok');
      }
    }
  };

  // ── Kanal dizini: yüklenen her liste telefonda saklanır, genel arama hepsinde arar ──
  const ChannelIndex = {
    MAX_LISTS: 40, TTL: 24 * 3600e3, mem: new Map(),
    meta() { return store.get('idxMeta', []); },
    key(url) { let h = 0; for (const c of url) h = (h * 31 + c.charCodeAt(0)) | 0; return 'idx:' + (h >>> 0).toString(36); },
    save(url, name, chans) {
      if (!url || !chans || !chans.length) return;
      const k = this.key(url);
      const rows = chans.map(c => [c.name, c.url, c.group || '', c.logo || '']);
      let meta = this.meta().filter(m => m.url !== url);
      meta.unshift({ url, name, k, at: Date.now(), n: rows.length });
      // Yer yetmezse en eski listeler silinir
      for (;;) {
        while (meta.length > this.MAX_LISTS) { const old = meta.pop(); try { localStorage.removeItem(old.k); } catch { } this.mem.delete(old.k); }
        try { localStorage.setItem(k, JSON.stringify(rows)); break; }
        catch { if (meta.length <= 1) return; const old = meta.pop(); try { localStorage.removeItem(old.k); } catch { } this.mem.delete(old.k); }
      }
      store.set('idxMeta', meta);
      this.mem.set(k, rows);
    },
    rows(m) {
      if (!this.mem.has(m.k)) this.mem.set(m.k, store.get(m.k, []));
      return this.mem.get(m.k);
    },
    total() { return this.meta().reduce((t, m) => t + m.n, 0); },
    /** Hazır (Keşfet) listelerden indirilmemiş / eskimiş olanlar */
    missingPresets() {
      const have = new Map(this.meta().map(m => [m.url, m.at]));
      return (window.SGDiscover ? SGDiscover.LISTS : []).filter(l => !have.has(l.url) || Date.now() - have.get(l.url) > this.TTL);
    },
    /** Hazır listeleri sırayla indir (arka planda); her biri bitince onEach çağrılır */
    fetchPresets(onEach, onDone) {
      const todo = this.missingPresets();
      let i = 0;
      this.job = { onEach, onDone, todo, total: todo.length };
      const next = () => {
        if (!this.job || i >= todo.length) { const j = this.job; this.job = null; if (j && j.onDone) j.onDone(); return; }
        this.job.cur = todo[i++];
        this.job.next = next;
        N.fetch('ix' + Date.now(), this.job.cur.url);
      };
      next();
    },
    fetched(id, ok, text) {
      const j = this.job; if (!j) return;
      if (ok) this.save(j.cur.url, j.cur.title, Channels.parse(text));
      if (j.onEach) j.onEach(j.todo.indexOf(j.cur) + 1, j.total, j.cur, ok);
      j.next();
    },
    /** Tüm saklı listelerde ara: Türkçe harf / büyük-küçük / "HD, TV" ekleri önemsiz */
    search(q, limit = 80) {
      const fold = window.SGVoice ? SGVoice.fold : (s) => String(s).toLowerCase();
      const fq = fold(q), lq = q.toLocaleLowerCase('tr').trim();
      if (!fq && !lq) return [];
      // "nat geo" → "National Geographic": her sözcük, addaki bir sözcüğün başı (sırayla)
      const words = (s) => String(s).toLocaleLowerCase('tr').replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c').split(/[^a-z0-9]+/).filter(Boolean);
      const qw = words(q);
      const prefixWords = (nameWords) => {
        if (qw.length < 2) return false;
        let j = 0;
        for (const w of nameWords) if (j < qw.length && w.startsWith(qw[j])) j++;
        return j === qw.length;
      };
      const seen = new Map(), out = [];
      const consider = (name, url, group, logo, list) => {
        if (!url) return;
        const fn = fold(name), ln = String(name).toLocaleLowerCase('tr');
        let s = 0;
        if (fn && fn === fq) s = 100;
        else if (fq && fn.startsWith(fq)) s = 80;
        else if (ln.startsWith(lq)) s = 75;
        else if (fq && fn.includes(fq)) s = 60;
        else if (ln.includes(lq)) s = 55;
        else if (prefixWords(words(name))) s = 50;
        else if (lq.length > 2 && String(group).toLocaleLowerCase('tr').includes(lq)) s = 30;
        if (!s) return;
        s -= Math.min(20, Math.abs(fn.length - fq.length) / 2);
        const prev = seen.get(url);
        if (prev) { if (!prev.lists.includes(list)) prev.lists.push(list); if (logo && !prev.logo) prev.logo = logo; return; }
        const r = { name, url, group, logo, lists: [list], s };
        seen.set(url, r); out.push(r);
      };
      for (const f of Channels.favs()) consider(f.name, f.url, f.group, f.logo, '★ Favori');
      for (const m of this.meta()) for (const [n, u, g, l] of this.rows(m)) consider(n, u, g, l, m.name);
      const favs = new Set(Channels.favs().map(f => f.url));
      out.forEach(r => { if (favs.has(r.url)) r.s += 15; });
      return out.sort((a, b) => b.s - a.s || a.name.localeCompare(b.name, 'tr')).slice(0, limit);
    }
  };

  // ── Genel arama ekranı (🔍) ──
  const Search = {
    IDEAS: ['Belgesel', 'Spor', 'Haber', 'Çocuk', 'Film', 'Müzik', 'TRT', 'Discovery', 'National Geographic', 'Chaplin', 'Harry Potter'],
    init() {
      $('#find').addEventListener('click', () => this.open());
      $('#s-close').addEventListener('click', () => this.close());
      let t; $('#s-q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => this.run(), 160); });
      $('#s-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { this.remember(); e.target.blur(); } });
      $('#s-clear').addEventListener('click', () => { store.set('searches', []); this.idle(); });
      const chipGo = (e) => { const b = e.target.closest('[data-q]'); if (b) { $('#s-q').value = b.dataset.q; this.run(); this.remember(); } };
      $('#s-recent').addEventListener('click', chipGo); $('#s-ideas').addEventListener('click', chipGo);
      $('#s-results').addEventListener('click', (e) => this.click(e));
    },
    open(q = '') {
      $('#search').hidden = false; this.isOpen = true;
      $('#s-q').value = q;
      this.idle(); this.run();
      if (!q) setTimeout(() => $('#s-q').focus(), 60);
    },
    close() { $('#search').hidden = true; this.isOpen = false; $('#s-q').blur(); },
    remember() {
      const q = $('#s-q').value.trim(); if (q.length < 2) return;
      store.set('searches', [q, ...store.get('searches', []).filter(x => x.toLocaleLowerCase('tr') !== q.toLocaleLowerCase('tr'))].slice(0, 10));
    },
    idle() {
      const rec = store.get('searches', []);
      $('#s-recent').innerHTML = rec.map(q => `<button data-q="${esc(q)}">🕘 ${esc(q)}</button>`).join('');
      $('#s-recent').previousElementSibling.hidden = $('#s-recent').hidden = !rec.length;
      $('#s-ideas').innerHTML = this.IDEAS.map(q => `<button data-q="${esc(q)}">${esc(q)}</button>`).join('');
      const m = ChannelIndex.meta();
      $('#s-indexinfo').textContent = m.length ? `Aramada ${m.length} liste, ${ChannelIndex.total()} kanal var.` : 'Henüz kanal listesi yok: aşağıdan hazır listeleri indirebilir ya da Keşfet\'ten liste ekleyebilirsiniz.';
    },
    hl(name, q) {
      const i = name.toLocaleLowerCase('tr').indexOf(q.toLocaleLowerCase('tr'));
      return i < 0 || !q ? esc(name) : esc(name.slice(0, i)) + '<mark>' + esc(name.slice(i, i + q.length)) + '</mark>' + esc(name.slice(i + q.length));
    },
    run() {
      const q = $('#s-q').value.trim();
      $('#s-idle').hidden = !!q;
      if (!q) { $('#s-results').innerHTML = this.moreHtml(); return; }
      const lq = q.toLocaleLowerCase('tr');
      const cats = (window.SGDiscover ? SGDiscover.LISTS : []).filter(l => (l.title + ' ' + l.desc).toLocaleLowerCase('tr').includes(lq));
      const hist = History.list().filter(h => h.title.toLocaleLowerCase('tr').includes(lq)).slice(0, 4);
      this.results = ChannelIndex.search(q);
      const favs = new Set(Channels.favs().map(f => f.url));
      let h = '';
      if (cats.length) h += `<div class="s-sec">Kategoriler</div><div class="dx-grid">${cats.map(l => `<button class="dx-card" data-list="${l.id}" type="button"><span class="dx-ic">${l.icon}</span><b>${esc(l.title)}</b><small>${esc(l.desc)}</small></button>`).join('')}</div>`;
      if (hist.length) h += `<div class="s-sec">Son açılanlar</div><ul class="list">${hist.map(x => `<li class="item s-ch" data-hist="${esc(x.url)}"><span class="item__icon">${x.kind === 'relay' ? '🎞️' : logoHtml(x.title, x.logo)}</span><span class="item__body"><span class="item__name">${this.hl(x.title, q)}</span></span><span class="muted">▶</span></li>`).join('')}</ul>`;
      h += `<div class="s-sec">Kanallar <small>${this.results.length ? this.results.length + (this.results.length >= 80 ? '+' : '') + ' sonuç' : ''}</small></div>`;
      h += this.results.length
        ? `<ul class="list">${this.results.map((r, i) => `<li class="item s-ch" data-r="${i}"><span class="item__icon">${logoHtml(r.name, r.logo)}</span>
            <span class="item__body"><span class="item__name">${this.hl(r.name, q)}</span><span class="item__sub"><b>${esc(r.lists[0])}</b>${r.lists.length > 1 ? ` +${r.lists.length - 1}` : ''}${r.group ? ' · ' + esc(r.group) : ''}</span></span>
            <button class="star${favs.has(r.url) ? ' is-on' : ''}" type="button" aria-label="Favori">★</button></li>`).join('')}</ul>`
        : `<p class="muted">Saklı listelerde "${esc(q)}" bulunamadı.</p>`;
      h += `<div class="s-sec">Film / dizi: "${esc(q)}"</div><div class="dx-grid s-film">
        <button class="dx-card" data-where="1" type="button"><span class="dx-ic">📍</span><b>Nerede izlenir?</b><small>Türkiye'de hangi platformda (Netflix, Prime, Disney+…) yayında, kiralık ya da satılık</small></button>
        <button class="dx-card" data-trailer="1" type="button"><span class="dx-ic">▶️</span><b>Fragmanı TV'de aç</b><small>${state().pcUrl ? 'YouTube\'daki fragman, bilgisayar üzerinden' : 'Bilgisayardaki SunGate açık olmalı'}</small></button>
        <button class="dx-card" data-archive="1" type="button"><span class="dx-ic">🎞️</span><b>Ücretsiz arşivde ara</b><small>Telifi dolmuş klasik filmler, kamu malı belgeseller</small></button>
      </div>`;
      h += this.moreHtml();
      $('#s-results').innerHTML = h;
    },
    moreHtml() {
      const miss = ChannelIndex.missingPresets();
      if (ChannelIndex.job) return `<div class="s-more" id="s-more"><span id="s-prog">Hazır listeler indiriliyor…</span><div class="s-bar"><span id="s-progbar" style="width:0"></span></div></div>`;
      if (!miss.length) return '';
      return `<div class="s-more" id="s-more"><span>Aradığınız burada yoksa: ${miss.length} hazır listeyi (belgesel, film, dizi, çocuk…) indirip onlarda da arayın. Bir kez indirilir, 1 gün saklanır.</span><button class="btn" data-fetchall="1" type="button">📥 Tüm hazır listelerde ara</button></div>`;
    },
    fetchAll() {
      ChannelIndex.fetchPresets((i, n, l, ok) => {
        const p = $('#s-prog'), b = $('#s-progbar');
        if (p) p.textContent = `${i}/${n} · ${l.title}${ok ? '' : ' (indirilemedi)'}`;
        if (b) b.style.width = Math.round(i / n * 100) + '%';
      }, () => { buzz(20); toast(`Aramada artık ${ChannelIndex.meta().length} liste, ${ChannelIndex.total()} kanal var`, 'ok'); if (this.isOpen) { this.idle(); this.run(); } });
      this.run();
    },
    click(e) {
      if (e.target.closest('[data-fetchall]')) return this.fetchAll();
      const cat = e.target.closest('[data-list]');
      if (cat) { const l = SGDiscover.LISTS.find(x => x.id === cat.dataset.list); this.close(); Channels.addList(l.title, l.url); show('iptv'); return; }
      if (e.target.closest('[data-where]')) {
        const q = $('#s-q').value.trim(); this.remember();
        // JustWatch: hangi yasal platformda olduğunu gösterir (Türkiye)
        const u = `https://www.justwatch.com/tr/arama?q=${encodeURIComponent(q)}`;
        if (N.openUrl) N.openUrl(u); else window.open(u);
        return;
      }
      if (e.target.closest('[data-trailer]')) {
        const q = $('#s-q').value.trim(); this.remember();
        if (!state().pcUrl) return toast('Fragman için bilgisayardaki SunGate açık olmalı (TV sekmesi › Bilgisayar paneli › Ağda ara).', 'err');
        const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q + ' fragman')}`;
        Link.pending = { url, title: `${q} — fragman` };
        N.pcCast(url, `${q} — fragman`);
        toast('Fragman aranıyor, bilgisayar TV\'ye gönderiyor (10–20 sn)…');
        this.close(); show('remote');
        return;
      }
      if (e.target.closest('[data-archive]')) {
        const q = $('#s-q').value.trim(); this.remember(); this.close(); show('discover'); Discover.seg('films');
        $('#dx-q').value = q; Discover.open('top', q); return;
      }
      const hi = e.target.closest('[data-hist]');
      if (hi) { const it = History.list().find(x => x.url === hi.dataset.hist); this.remember(); this.close(); if (it) { if (it.kind === 'relay' && N.castRelay) { N.castRelay(it.url, it.title); Now.set(it.title); } else castUrl(it.url, it.title, it.type, { logo: it.logo }); } return; }
      const li = e.target.closest('[data-r]'); if (!li) return;
      const r = this.results[Number(li.dataset.r)];
      if (e.target.closest('.star')) { Channels.toggleFav({ name: r.name, url: r.url, group: r.group, logo: r.logo }); e.target.closest('.star').classList.toggle('is-on'); return; }
      this.remember();
      // KNL +/− arama sonuçlarında gezsin
      Zap.play(this.results.map(x => ({ name: x.name, url: x.url, group: x.group, logo: x.logo })), Number(li.dataset.r));
      this.close(); show('remote');
    }
  };

  // ── Ayar yedeği ──
  const Backup = {
    KEYS: ['lists', 'listSel', 'favs', 'recent', 'slideSec', 'pad', 'sleepPower'],
    init() {
      $('#bk-export').addEventListener('click', () => this.export());
      $('#bk-show').addEventListener('click', () => { $('#bk-import').hidden = !$('#bk-import').hidden; });
      $('#bk-apply').addEventListener('click', () => this.apply($('#bk-text').value));
    },
    export() {
      const s = state();
      const data = { sungateBackup: 1, at: new Date().toISOString(), local: {}, prefs: { tvIp: s.tvIp || '', pcUrl: s.pcUrl || '', volKeys: s.volKeys !== false, imgOptimize: s.imgOptimize !== false } };
      try { if (N.schedules) data.schedules = JSON.parse(N.schedules()).items.map(({ nextAt, lastRun, ...x }) => x); } catch { }
      for (const k of this.KEYS) { const v = store.get(k, undefined); if (v !== undefined) data.local[k] = v; }
      const text = JSON.stringify(data);
      if (N.shareText) N.shareText(text, 'SunGate ayar yedeği');
      else { $('#bk-import').hidden = false; $('#bk-text').value = text; }
      const n = (data.local.lists || []).length, f = (data.local.favs || []).length;
      toast(`Yedek hazır: ${n} liste, ${f} favori kanal`, 'ok');
    },
    isBackup(text) { return /^\s*\{\s*"sungateBackup"/.test(String(text || '')); },
    apply(text) {
      let d;
      try { d = JSON.parse(String(text).trim()); } catch { return toast('Yedek metni okunamadı (eksik kopyalanmış olabilir).', 'err'); }
      if (!d || d.sungateBackup !== 1) return toast('Bu bir SunGate yedeği değil.', 'err');
      for (const k of this.KEYS) if (d.local && k in d.local) store.set(k, d.local[k]);
      const p = d.prefs || {};
      if (p.tvIp && /^(\d{1,3}\.){3}\d{1,3}$/.test(p.tvIp)) N.setTv(p.tvIp);
      if (typeof p.pcUrl === 'string' && /^https?:\/\//.test(p.pcUrl)) N.setPc(p.pcUrl);
      if (typeof p.volKeys === 'boolean') N.setPref('volKeys', p.volKeys);
      if (typeof p.imgOptimize === 'boolean') N.setPref('imgOptimize', p.imgOptimize);
      if (Array.isArray(d.schedules) && N.saveSchedules) N.saveSchedules(JSON.stringify(d.schedules));
      try { localStorage.removeItem('chCache'); } catch { }
      toast('Ayarlar geri yüklendi', 'ok');
      setTimeout(() => location.reload(), 900);
    }
  };

  // ── Java'dan gelen olaylar ──
  window.__sg = {
    err(msg) { toast(msg, 'err'); },
    picked(list) { Phone.picked(list); },
    fetched(id, ok, text) {
      const s = String(id);
      if (s.startsWith('dx')) Discover.fetched(id, ok, text);
      else if (s.startsWith('ix')) ChannelIndex.fetched(id, ok, text);
      else Channels.fetched(id, ok, text);
    },
    pcFound(url) { Devices.pcFound(url); },
    pcResult(ok, msg) { Link.pcResult(ok, msg); },
    compat(token, info) { Phone.compat(token, info); },
    heard(list) { Voice.heard(list); },
    linkProgress(id, done, total, idx, ok) { LinkHealth.progress(id, done, total, idx, ok); },
    diag(d) { Diag.show(d); },
    info(msg) { toast(msg); },
    pcWoke(ok, msg) { Devices.pcWoke(ok, msg); },
    pcSlept(ok, msg, busy) { Devices.pcSlept(ok, msg, busy); },
    pcItemResult(ok, msg) { if (ok) toast('Bilgisayar gönderdi; TV birazdan açar.', 'ok'); else { toast(msg || 'Bilgisayar gönderemedi', 'err'); Now.set(''); } },
    shared(o) {
      if (!o) return;
      if (o.type === 'view' && o.view === 'voice') { show('remote'); setTimeout(() => Voice.listen(), 300); }
      else if (o.type === 'view' && o.view === 'mirror') { show('phone'); if (!(state().mirror || {}).active) $('#mirror-start').click(); }
      else if (o.type === 'view') { if (['remote', 'phone', 'link', 'discover', 'iptv', 'settings'].includes(o.view)) show(o.view); }
      else if (o.type === 'text' && Backup.isBackup(o.text)) { show('settings'); $('#bk-import').hidden = false; $('#bk-text').value = o.text; toast('SunGate yedeği algılandı: "Geri yükle"ye basın.', 'ok'); }
      else if (o.type === 'text') Link.fromShare(o.text);
      else if (o.type === 'files') Phone.picked(o.items);
    },
    back() {
      if (Search.isOpen) { Search.close(); return true; }
      if (!$('#numpad').hidden) { $('#num-toggle').click(); return true; }
      if (store.get('view', 'remote') !== 'remote') { show('remote'); return true; }
      return false;
    }
  };

  Pad.init(); Sleep.init(); Phone.init(); Link.init(); Channels.init(); Devices.init(); Backup.init(); Mirror.init(); Voice.init(); Sched.init(); Diag.init(); Discover.init(); LinkHealth.init(); Theme.init(); Quick.init(); Welcome.init(); Search.init();
  $('#ver').textContent = N.version();
  show(store.get('view', 'remote'));
  Phone.poll();
})();
