// Misafir kumandası: yalnız /api/guest/* uçlarını kullanır (yetkiyi sunucu denetler)
const $ = (id) => document.getElementById(id);
let state = null, listKey = '', busy = false;

function say(text, err = false) { $('msg').textContent = text; $('msg').className = err ? 'msg err' : 'msg'; }

async function call(url, body) {
  let r, d;
  try {
    r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    d = await r.json();
  } catch (e) { say('Sunucuya ulaşılamadı.', true); return null; }
  if (r.status === 401) { ended(); return null; }
  if (!d.success) { say(d.error || 'Olmadı, tekrar deneyin.', true); return null; }
  return d;
}

function ended() {
  clearInterval(timer);
  document.querySelectorAll('button').forEach(b => { b.disabled = true; });
  say('Misafir girişinin süresi doldu. TV\'deki karekodu yeniden okutun.', true);
}

function render(s) {
  state = s;
  $('now').textContent = s.playing ? (s.playing.title || 'Video') : 'Bilgisayardan bir şey oynatılmıyor';
  $('playpause').disabled = !s.playing;
  $('playpause').textContent = s.playing && !s.playing.isPlaying ? 'Devam et' : 'Duraklat';
  $('sat').hidden = !s.channelKeys;
  $('channels').hidden = !s.channels.length;
  $('q').hidden = s.channels.length < 9;
  const key = JSON.stringify(s.channels);
  if (key !== listKey) { listKey = key; list(); }
}

function list() {
  const q = $('q').value.trim().toLocaleLowerCase('tr');
  $('list').replaceChildren(...state.channels.filter(c => c.name.toLocaleLowerCase('tr').includes(q)).map(c => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = c.name;
    b.disabled = busy;
    if (c.current) b.setAttribute('aria-current', 'true');
    b.addEventListener('click', () => open(c));
    return b;
  }));
}

async function open(c) {
  if (busy) return;
  busy = true; list();
  say('Kanal açılıyor…');
  const d = await call('/api/guest/channel', { id: c.id });
  busy = false; listKey = '';
  if (d) { say(''); render(d); } else if (state) list();
}

async function press(command) {
  const d = await call('/api/guest/key', { command });
  if (d) { say(''); render(d); }
}

document.querySelectorAll('[data-key]').forEach(b => b.addEventListener('click', () => press(b.dataset.key)));
$('playpause').addEventListener('click', () => press(state && state.playing && !state.playing.isPlaying ? 'play' : 'pause'));
$('q').addEventListener('input', list);

async function refresh() {
  if (document.hidden || busy) return;
  const d = await call('/api/guest/state');
  if (d && !busy) render(d);
}
const timer = setInterval(refresh, 4000);
document.addEventListener('visibilitychange', refresh);
refresh();
