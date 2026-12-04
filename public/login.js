'use strict';
// Only same-site paths are allowed as the page to return to.
function nextPath() {
  const n = new URLSearchParams(location.search).get('next') || '/';
  return n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/';
}
fetch('/api/auth')
  .then((r) => r.json())
  .then((a) => {
    if (!a.enabled || a.loggedIn) location.replace(nextPath());
  })
  .catch(() => {});
document.getElementById('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const go = document.getElementById('go');
  const err = document.getElementById('error');
  go.disabled = true;
  err.textContent = '';
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('password').value }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || r.statusText);
    location.replace(nextPath());
  } catch (x) {
    err.textContent = x.message;
    document.getElementById('password').select();
  } finally {
    go.disabled = false;
  }
});
