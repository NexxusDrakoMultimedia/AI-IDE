// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Keyboard triage keys and the "?" cheat sheet. One table (SHORTCUTS) drives both the
// cheat sheet and, for the plain keys, the handler, so every binding is listed.
(function (root) {
  // keys: display labels. plain: the bare key this file handles itself (not typed into a field).
  const SHORTCUTS = [
    { group: 'Triage', keys: [']'], plain: ']', action: 'next', label: 'Next chat in the list' },
    { group: 'Triage', keys: ['['], plain: '[', action: 'prev', label: 'Previous chat in the list' },
    { group: 'Triage', keys: ['W'], plain: 'w', action: 'waiting', label: 'Next chat waiting on you' },
    { group: 'Triage', keys: ['Ctrl/Cmd+J'], label: 'Open the waiting-on-you inbox' },
    { group: 'Triage', keys: ['?'], plain: '?', action: 'help', label: 'Show this cheat sheet' },
    { group: 'Chats', keys: ['Ctrl/Cmd+K'], label: 'Command palette' },
    { group: 'Chats', keys: ['Ctrl/Cmd+N'], label: 'New chat' },
    { group: 'Chats', keys: ['Ctrl/Cmd+W'], label: 'Close the current tab' },
    { group: 'Chats', keys: ['Ctrl/Cmd+1 to 9'], label: 'Jump to the nth open tab' },
    { group: 'Chats', keys: ['Ctrl/Cmd+F'], label: 'Search chats' },
    { group: 'Chats', keys: ['Ctrl/Cmd+Shift+F'], label: 'Find in this chat' },
    { group: 'Chats', keys: ['Up', 'Down'], label: 'Recall earlier messages in the message box (on its first or last line)' },
    { group: 'Chats', keys: ['Esc'], label: 'Stop the running turn' },
    { group: 'Other', keys: ['Ctrl+`'], label: 'Show or hide the terminal' },
    { group: 'Other', keys: ['Ctrl/Cmd+,'], label: 'Settings' },
  ];

  // Order of chats as the list shows them: group order, newest activity first (pinned by number).
  // `groupOf` and `groups` come from app.js, so the buckets stay the one definition.
  function listOrder(sessions, groupOf, groups, now) {
    const buckets = {};
    for (const [k] of groups) buckets[k] = [];
    for (const s of sessions) {
      const g = groupOf(s, now);
      if (g && buckets[g]) buckets[g].push(s);
    }
    const out = [];
    for (const [k] of groups) {
      buckets[k].sort(k === 'pinned' ? (a, b) => a.number - b.number : (a, b) => b.lastActivity - a.lastActivity);
      out.push(...buckets[k].map((s) => ({ s, group: k })));
    }
    return out;
  }
  // The chat to go to from `activeId`. `waiting` skips to chats in the waiting bucket; wraps round.
  function pick(order, activeId, dir, waiting) {
    const list = waiting ? order.filter((o) => o.group === 'waiting' || o.s.id === activeId) : order;
    if (!list.length) return null;
    const i = list.findIndex((o) => o.s.id === activeId);
    if (i < 0) return (dir < 0 ? list[list.length - 1] : list[0]).s.id;
    const next = list[(i + dir + list.length) % list.length].s.id;
    return next === activeId ? null : next;
  }
  // True when the key press is going to text entry, so a plain key must not fire.
  function isTyping(t) {
    if (!t) return false;
    const tag = String(t.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!t.isContentEditable;
  }
  // The action for a key event, or null. Never acts with a modifier held or while typing.
  function actionFor(e) {
    if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return null;
    const hit = SHORTCUTS.find((x) => x.plain === e.key);
    return hit ? hit.action : null;
  }
  // Cheat sheet HTML. `esc` escapes text for HTML; every table cell goes through it.
  function sheetHtml(esc) {
    let html = '';
    let group = null;
    for (const x of SHORTCUTS) {
      if (x.group !== group) {
        if (group) html += '</dl>';
        group = x.group;
        html += `<h4>${esc(group)}</h4><dl class="keys-list">`;
      }
      html += `<dt>${x.keys.map((k) => `<kbd>${esc(k)}</kbd>`).join(' ')}</dt><dd>${esc(x.label)}</dd>`;
    }
    return html + '</dl>';
  }

  const api = { SHORTCUTS, listOrder, pick, isTyping, actionFor, sheetHtml };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Shortcuts = api;
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    const act = Shortcuts.actionFor(e);
    if (!act || e.defaultPrevented) return;
    if (!$('palette').hidden || !$('settings').hidden) return;
    if (act === 'help') {
      if (document.querySelector('dialog[open]:not(#keysDialog)')) return;
      e.preventDefault();
      return $('keysDialog').open ? $('keysDialog').close() : openKeysSheet();
    }
    if (document.querySelector('dialog[open]')) return;
    const sessions = [...ui.sessions.values()].filter(matches);
    const order = Shortcuts.listOrder(sessions, groupOf, GROUPS, Date.now()).filter((o) => o.group !== 'archived' && o.group !== 'closed');
    const id = Shortcuts.pick(order, ui.active, act === 'prev' ? -1 : 1, act === 'waiting');
    e.preventDefault();
    if (id) {
      open(id);
      const t = ui.sessions.get(id);
      if (t) say(`Opened ${t.title}${t.needsApproval ? ', needs your approval' : t.status === 'waiting' ? ', waiting on you' : ''}`);
    } else if (act === 'waiting') toast('Nothing else is waiting on you');
  });
  function openKeysSheet() {
    $('keysBody').innerHTML = Shortcuts.sheetHtml(esc);
    $('keysDialog').showModal();
  }
}
