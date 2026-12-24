// "Hangi yıl?" yarışmasının telefon sayfası: yalnız /api/yeargame/play ucunu kullanır (kuralları sunucu uygular)
const $ = (id) => document.getElementById(id);
const key = new URLSearchParams(location.search).get('k') || '';
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* gizli pencere */ } }
};
// Oyuncu kimliği bu oyuna özeldir: sayfa yenilense de aynı oyuncu kalınır
let id = store.get('sungate-oyun-id-' + key) || '';
let shown = 0, sendTimer = null, over = false, asking = false, offline = false;

function say(text, err = false) { $('msg').textContent = text; $('msg').className = err ? 'msg err' : 'msg'; }

async function call(action, more) {
  let d;
  try {
    const r = await fetch('/api/yeargame/play', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ k: key, id, action, ...more }) });
    d = await r.json();
  } catch (e) { offline = true; say('Sunucuya ulaşılamadı.', true); return null; }
  if (offline) { offline = false; say(''); }
  if (!d.success) {
    if (d.code === 'GAME_OVER') return finish();
    say(d.error || 'Olmadı, tekrar deneyin.', true);
    return null;
  }
  if (d.game.me && d.game.me.id !== id) { id = d.game.me.id; store.set('sungate-oyun-id-' + key, id); }
  return d.game;
}

function finish() {
  over = true;
  clearInterval(timer);
  document.querySelectorAll('section').forEach(s => { s.hidden = true; });
  $('no').textContent = '';
  say("Bu yarışma kapandı. Yeni oyun için TV'deki karekodu okutun.", true);
  return null;
}

function setYear(y) {
  const r = $('range');
  r.value = String(Math.min(Number(r.max), Math.max(Number(r.min), y)));
  $('year').textContent = r.value;
}

/** Kadran durunca tahmin kendiliğinden gider; süre bitene kadar değiştirilebilir */
function changed() {
  $('year').textContent = $('range').value;
  $('year').classList.remove('idle');
  $('saved').textContent = '…';
  clearTimeout(sendTimer);
  sendTimer = setTimeout(async () => {
    sendTimer = null;
    const g = await call('guess', { year: Number($('range').value) });
    if (g) { say(''); if (!sendTimer) render(g); } else if (!over) $('saved').textContent = '';
  }, 250);
}

function render(g) {
  const phase = g.me ? g.phase : 'join';
  for (const p of ['join', 'lobby', 'soon', 'guess', 'result', 'final']) $('s-' + p).hidden = p !== phase;
  $('no').textContent = g.no ? `${g.no} / ${g.total}` : '';

  if (phase === 'guess') {
    if (shown !== g.no) {
      // Yeni soru: kadran ortaya döner, dokunulmadan tahmin sayılmaz
      shown = g.no;
      $('range').min = String(g.minYear); $('range').max = String(g.maxYear);
      setYear(g.guess || 1990);
      $('year').classList.toggle('idle', !g.guess);
    }
    $('bar').style.transform = `scaleX(${Math.min(1, Math.max(0, (g.left - 1) / 20))})`;
    if (!sendTimer) $('saved').textContent = g.guess ? 'Tahminin kaydedildi. Süre bitene kadar değiştirebilirsin.' : 'Kadranı çevir, tahminin kendiliğinden kaydolur.';
  } else shown = 0;

  if (phase === 'result') {
    $('answer').textContent = String(g.year);
    $('title').textContent = g.title;
    $('gained').textContent = `+${g.gained}`;
    $('gained').className = g.gained === 1000 ? 'full' : '';
    $('mine').textContent = g.guess ? (g.guess === g.year ? 'Tam isabet!' : `Senin tahminin: ${g.guess}`) : 'Tahmin yapmadın';
  }
  if (phase === 'final') $('winner').textContent = g.players.filter(p => p.score === g.players[0].score).map(p => p.name).join(' & ');

  const scores = g.players.some(p => p.score > 0);
  $('s-list').hidden = !g.players.length || phase === 'guess';
  $('list-title').textContent = scores ? 'Puan durumu' : 'Katılanlar';
  $('list').replaceChildren(...g.players.map((p, i) => {
    const li = document.createElement('li');
    if (p.me) li.className = 'me';
    const cell = (tag, s) => { const e = document.createElement(tag); e.textContent = s; li.append(e); };
    cell('span', String(i + 1));
    cell('span', p.name);
    if (scores) cell('b', String(p.score));
    return li;
  }));
}

$('range').addEventListener('input', changed);
document.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => { setYear(Number($('range').value) + Number(b.dataset.step)); changed(); }));
$('join').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('name').value.trim();
  if (!name) return;
  store.set('sungate-oyun-ad', name);
  const g = await call('join', { name });
  if (g) { say(''); render(g); }
});
$('start').addEventListener('click', async () => {
  $('start').disabled = true;
  const g = await call('start');
  $('start').disabled = false;
  if (g) { say(''); render(g); }
});

async function refresh() {
  if (document.hidden || over || asking) return;
  asking = true;
  const g = await call('state');
  asking = false;
  if (g) render(g);
}
const timer = setInterval(refresh, 1000);
document.addEventListener('visibilitychange', refresh);
$('name').value = store.get('sungate-oyun-ad') || '';
refresh();
