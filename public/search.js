// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Search every chat's history (archived too) and jump to the exact message. The server sends
// plain-text snippets with highlight ranges; this file escapes each piece before it is shown.
(function () {
  const KIND = { user: 'You', assistant: 'Claude', steps: 'Tool output', diff: 'Edit', note: 'Note' };
  const st = { items: [], sel: 0, seq: 0, timer: null };

  // Snippet text with its ranges wrapped in <mark>; every piece is escaped first.
  function highlight(text, ranges) {
    let out = '';
    let at = 0;
    for (const [a, b] of ranges || []) {
      if (a < at) continue;
      out += esc(text.slice(at, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>';
      at = b;
    }
    return out + esc(text.slice(at));
  }

  function render(r) {
    const list = $('searchList');
    st.items = r ? r.results : [];
    st.sel = 0;
    if (!r) list.innerHTML = '<div class="pal-empty">Type to search every chat, archived ones too.</div>';
    else if (!r.results.length) list.innerHTML = '<div class="pal-empty">Nothing matches.</div>';
    else {
      list.innerHTML =
        r.results
          .map(
            (h, i) =>
              `<div class="pal-item search-hit ${i === st.sel ? 'sel' : ''}" data-hit="${i}" role="option"><div class="search-meta"><b>${esc(String(h.number).padStart(4, '0'))}: ${esc(h.title)}</b><span>${esc(KIND[h.kind] || h.kind)}${h.archived ? ' · archived' : ''}${h.at ? ' · ' + esc(new Date(h.at).toLocaleDateString()) : ''}</span></div><div class="search-snip">${highlight(h.snippet, h.ranges)}</div></div>`,
          )
          .join('') + (r.truncated ? `<div class="pal-empty">Showing the best ${r.results.length} of ${r.total}. Add words to narrow it down.</div>` : '');
    }
  }
  function move(d) {
    if (!st.items.length) return;
    st.sel = (st.sel + d + st.items.length) % st.items.length;
    document.querySelectorAll('#searchList [data-hit]').forEach((el, i) => el.classList.toggle('sel', i === st.sel));
    $('searchList').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }

  async function run() {
    const q = $('searchInput').value.trim();
    const seq = ++st.seq;
    if (!q) return render(null);
    try {
      const r = await api('search?q=' + encodeURIComponent(q) + ($('searchArchived').checked ? '' : '&archived=0'));
      if (seq === st.seq) render(r);
    } catch (e) {
      if (seq === st.seq) $('searchList').innerHTML = `<div class="pal-empty">${esc(e.message)}</div>`;
    }
  }

  function jump(h) {
    if (!h) return;
    $('searchDialog').close();
    if (!ui.sessions.has(h.chatId)) return toast('That chat is no longer there');
    open(h.chatId);
    ui.stick = false;
    if (/^\d+$/.test(String(h.msgId))) revealItem(Number(h.msgId));
    requestAnimationFrame(() => {
      const el = $('t' + h.msgId);
      if (!el) return toast('Opened the chat; that message is not shown separately');
      el.scrollIntoView({ block: 'center' });
      el.classList.add('hit-flash');
      setTimeout(() => el.classList.remove('hit-flash'), 2500);
    });
  }

  window.openSearch = function () {
    const d = $('searchDialog');
    if (!d.open) {
      if (document.querySelector('dialog[open]') || !$('settings').hidden) return;
      d.showModal();
    }
    $('searchInput').select();
    $('searchInput').focus();
    run();
  };

  document.addEventListener('DOMContentLoaded', () => {
    $('searchInput').addEventListener('input', () => {
      clearTimeout(st.timer);
      st.timer = setTimeout(run, 200);
    });
    $('searchArchived').addEventListener('change', run);
    $('searchInput').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') (e.preventDefault(), move(1));
      else if (e.key === 'ArrowUp') (e.preventDefault(), move(-1));
      else if (e.key === 'Enter') (e.preventDefault(), jump(st.items[st.sel]));
    });
    $('searchList').addEventListener('click', (e) => {
      const el = e.target.closest('[data-hit]');
      if (el) jump(st.items[Number(el.dataset.hit)]);
    });
  });

  const extras = paletteExtras;
  paletteExtras = function (s) {
    const c = extras(s);
    c.push({ label: 'Search all chat history…', hint: 'every chat, archived too', run: () => window.openSearch() });
    return c;
  };
})();
