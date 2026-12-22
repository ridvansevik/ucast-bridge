// Panel şifresi giriş sayfası
if (new URLSearchParams(location.search).get('misafir')) document.getElementById('err').textContent = 'Misafir karekodunun süresi dolmuş ya da yenilenmiş. TV\'deki karekodu yeniden okutun.';
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('go'), err = document.getElementById('err');
  btn.disabled = true; err.textContent = '';
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: document.getElementById('pin').value }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.success) { location.replace('/' + location.hash); return; }
    err.textContent = d.error || 'Giriş yapılamadı.';
    document.getElementById('pin').select();
  } catch (x) {
    err.textContent = 'Sunucuya ulaşılamadı.';
  } finally { btn.disabled = false; }
});
