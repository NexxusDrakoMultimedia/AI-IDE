'use strict';
/* A read-only shared chat. It only reads /share/<token>/data; there is nothing here that can
   send, approve or change anything in the IDE. */
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const inline = (t) => esc(t).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  // Fenced code blocks as <pre>, the rest as paragraphs.
  function md(text) {
    return String(text || '')
      .split(/^```[^\n]*\n?/m)
      .map((part, i) => (i % 2 ? `<pre>${esc(part.replace(/\n$/, ''))}</pre>` : part.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${inline(p).replace(/\n/g, '<br>')}</p>`).join('')))
      .join('');
  }
  const when = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const box = document.getElementById('share');
  fetch(`${location.pathname.replace(/\/$/, '')}/data`, { credentials: 'omit', cache: 'no-store' })
    .then(async (r) => {
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'This link does not work');
      return d;
    })
    .then((d) => {
      document.title = `${String(d.number).padStart(4, '0')}: ${d.title}`;
      const meta = [d.repo, d.branch && `branch ${d.branch}`, d.model, d.cost ? `est. $${d.cost.toFixed(2)}` : null, `started ${when(d.createdAt)}`].filter(Boolean).map(esc).join(' · ');
      const items = d.items
        .map((t) => {
          if (t.kind === 'user') return `<section class="u"><div class="who">You${t.at ? ` · ${esc(when(t.at))}` : ''}</div>${md(t.text)}${t.images ? `<div class="muted">${t.images} image${t.images === 1 ? '' : 's'} attached</div>` : ''}</section>`;
          if (t.kind === 'assistant') return `<section class="a"><div class="who">Claude</div>${md(t.text)}</section>`;
          if (t.kind === 'steps') return `<div class="step">▸ ${esc(t.label)} <span class="muted">(${t.count} step${t.count === 1 ? '' : 's'})</span></div>`;
          return `<div class="note">${esc(t.text)}</div>`;
        })
        .join('');
      let diff = '';
      if (d.diff && d.diff.error) diff = `<h2>Changes</h2><p class="muted">${esc(d.diff.error)}</p>`;
      else if (d.diff)
        diff = `<h2>Changes <span class="muted">${esc(d.diff.label || '')} · ${d.diff.files} file${d.diff.files === 1 ? '' : 's'}</span></h2><pre class="diff">${esc(d.diff.text)
          .split('\n')
          .map((l) => `<span class="${/^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : /^@@/.test(l) ? 'hunk' : ''}">${l}</span>`)
          .join('\n')}</pre>${d.diff.truncated ? '<p class="muted">The diff was cut short.</p>' : ''}`;
      box.innerHTML = `<header><h1>${esc(String(d.number).padStart(4, '0'))}: ${esc(d.title)}</h1><p class="muted">${meta}</p><p class="muted small">Read-only copy, secrets masked${d.status === 'working' ? '; Claude is still working, reload for more' : ''}. The link works until ${esc(when(d.expires))}.</p></header>${items || '<p class="muted">No messages yet.</p>'}${diff}`;
    })
    .catch((e) => {
      box.innerHTML = `<div class="share-gone"><h1>This link does not work</h1><p>${esc(e.message)}</p></div>`;
    });
})();
