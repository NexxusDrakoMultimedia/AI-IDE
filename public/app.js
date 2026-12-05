'use strict';
/* AI IDE — client. Vanilla JS, talks to server.js over fetch + SSE. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ui = {
  sessions: new Map(),
  openTabs: [],
  active: null,
  query: '',
  collapsed: new Set(JSON.parse(localStorage.getItem('collapsed') || '["stale","closed"]')),
  pane: 'sessions',
  repos: [],
  machine: '',
  build: '',
  stick: true,
  pendingSg: new Set(),
  pendingAp: new Set(),
  attachments: [], // [{ data, name, url }] waiting in the message box
  settings: { staleHours: 6, closedHours: 24, demo: false, worktreeDefault: false, notify: true },
  wt: new Map(), // session id -> worktree status from the server
};

/* ---------- formatting ---------- */
function dur(ms) {
  ms = Math.max(0, ms);
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  if (d) return `${d}d ${p(h)}h ${p(m)}m`;
  if (h) return `${h}h ${p(m)}m ${p(sec)}s`;
  return `${m}m ${p(sec)}s`;
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const kTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const kSmall = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
const num = (s) => String(s.number).padStart(4, '0');
function md(text) {
  return esc(text)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
}
function highlight(text) {
  const t = esc(text);
  if (!ui.query) return t;
  const q = ui.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return t.replace(new RegExp(`(${esc(q)})`, 'ig'), '<mark>$1</mark>');
}

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const res = await fetch(`/api/${path}`, {
    method: opts.body ? 'POST' : opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.login) {
    location.href = `${data.login}?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('Log in first');
  }
  // Keep the server's extra fields (hits, repo, files, compare…) on the error.
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), data, { status: res.status, code: data.code || null });
  return data;
}

/* ---------- grouping ---------- */
function groupOf(s, now = Date.now()) {
  const snoozed = s.snoozedUntil && s.snoozedUntil > now; // set from the triage inbox
  if (s.needsApproval && !snoozed) return 'waiting'; // even archived: it is blocked on you
  if (s.archived) return 'archived';
  if (s.status === 'closed') return now - (s.closedAt || s.lastActivity) < ui.settings.closedHours * 3600e3 ? 'closed' : null;
  if (s.pinned) return 'pinned';
  if (s.needsApproval && !snoozed) return 'waiting';
  if (s.status === 'working') return 'active';
  if (s.status === 'waiting' && !snoozed && now - s.lastActivity < 24 * 3600e3) return 'waiting';
  if (now - s.lastActivity > ui.settings.staleHours * 3600e3) return 'stale';
  return 'chats';
}
const GROUPS = [
  ['pinned', null],
  ['waiting', '🔔 Waiting on you'],
  ['active', '⚙️ Active'],
  ['stale', '⏸ Stale'],
  ['chats', 'Chats'],
  ['closed', '✓ Recently closed'],
  ['archived', '🗄 Archived'],
];
function matches(s) {
  if (ui.tagFilter && !(s.tags || []).includes(ui.tagFilter)) return false;
  if (!ui.query) return true;
  if ((s.tags || []).some((t) => t.toLowerCase().includes(ui.query.toLowerCase()))) return true;
  const q = ui.query.toLowerCase();
  if (s.title.toLowerCase().includes(q) || s.repo.toLowerCase().includes(q)) return true;
  return s.transcript.some((t) => (t.text || '').toLowerCase().includes(q));
}
function subline(s) {
  if (s.needsApproval) return `${esc(s.repo)} · needs your approval`;
  if (s.status === 'working') return `<span class="spinner"></span>${esc(s.repo)} · working`;
  if (s.status === 'waiting') return `${esc(s.repo)} · waiting on you${s.questions ? ` · ${s.questions} question${s.questions === 1 ? '' : 's'}` : ''}`;
  if (s.status === 'closed') return `${esc(s.repo)} · closed`;
  return `${esc(s.repo)} · ready`;
}

/* ---------- render: sessions list ---------- */
function renderList() {
  const now = Date.now();
  updateBadge();
  renderTagBar();
  const all = [...ui.sessions.values()].filter(matches);
  const children = new Map();
  for (const s of all) if (s.parentId) (children.get(s.parentId) || children.set(s.parentId, []).get(s.parentId)).push(s);
  const buckets = Object.fromEntries(GROUPS.map(([k]) => [k, []]));
  for (const s of all) {
    if (s.parentId && ui.sessions.has(s.parentId) && ui.sessions.get(s.parentId).pinned) continue;
    const g = groupOf(s, now);
    if (g) buckets[g].push(s);
  }
  for (const k in buckets) buckets[k].sort((a, b) => b.lastActivity - a.lastActivity);
  buckets.pinned.sort((a, b) => a.number - b.number);

  let html = '';
  for (const [key, label] of GROUPS) {
    const list = buckets[key];
    if (!list.length) continue;
    if (label) {
      const c = (key === 'archived' ? !ui.collapsed.has('archived-open') : ui.collapsed.has(key)) && !ui.query;
      html += `<div class="group-head ${c ? 'collapsed' : ''}" data-group="${key}"><span class="chev">⌄</span>${label} · ${list.length}</div>`;
      if (c) continue;
    }
    for (const s of list) {
      html += row(s, key, now);
      for (const ch of children.get(s.id) || []) html += childRow(ch, now);
    }
  }
  if (!html) html = `<div class="file-path">${ui.query ? 'No session matches.' : 'No sessions yet.'}</div>`;
  $('sessionList').innerHTML = html;
}
function row(s, group, now) {
  const blink = group === 'waiting';
  const sel = s.id === ui.active ? 'selected' : '';
  const dot = s.status === 'ready' && group !== 'stale' ? 'ready' : s.status;
  return `<div class="row ${blink ? 'blink' : ''} ${sel}" data-id="${s.id}" title="${esc(s.title)}">
    <span class="sdot ${dot}"></span><span class="ico">${esc(s.icon)}</span>
    <div class="meta"><div class="name">${highlight(s.title)}${tagChips(s)}${rowBadges(s)}</div><div class="sub">${subline(s)}</div></div>
    <span class="age" data-since="${s.createdAt}">${dur(now - s.createdAt)}</span></div>`;
}
function childRow(s, now) {
  return `<div class="row child ${s.id === ui.active ? 'selected' : ''}" data-id="${s.id}">
    <span class="sdot ${s.status}"></span>
    <div class="meta"><div class="name">${highlight(s.title)}</div><div class="sub">${esc(s.repo)} · ${subline(s).split(' · ').slice(1).join(' · ')}</div></div>
    <span class="age" data-since="${s.createdAt}">${dur(now - s.createdAt)}</span></div>`;
}

/* ---------- render: tabs ---------- */
function renderTabs() {
  ui.openTabs = ui.openTabs.filter((id) => ui.sessions.has(id));
  $('tabs').innerHTML = ui.openTabs
    .map((id) => {
      const s = ui.sessions.get(id);
      return `<div class="tab ${id === ui.active ? 'active' : ''} ${s.status}" data-id="${id}" title="${esc(s.title)}">
        <span class="tdot ${s.status}"></span><span>${esc(s.icon)}</span>
        <span class="tname">${num(s)}: ${esc(s.title)}</span>
        <span class="tclose" data-close="${id}">×</span></div>`;
    })
    .join('');
  const a = $('tabs').querySelector('.tab.active');
  if (a) a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/* ---------- render: chat ---------- */
function renderChat() {
  const s = ui.sessions.get(ui.active);
  $('empty').hidden = !!s;
  afterRenderChat(s);
  if (!s) {
    $('chatHead').innerHTML = '';
    $('asked').hidden = true;
    paintTranscript($('transcript'), null);
    $('ctxLabel').textContent = '';
    $('ctxFill').style.width = '0';
    document.title = $('windowTitle').textContent = `AI IDE — Build ${ui.build}`;
    return;
  }
  const pct = Math.round((s.context.used / s.context.total) * 100);
  const working = s.status === 'working';
  document.title = `${s.status === 'waiting' ? '● ' : ''}${s.title} — AI IDE`;
  $('windowTitle').textContent = `AI IDE — Build ${ui.build} · ${s.title}`;
  $('chatHead').innerHTML = `
    <div class="chat-title"><span>${esc(s.icon)}</span><span class="grow">${num(s)}: ${esc(s.title)} · ${esc(s.repo)}</span>
      ${s.capabilities ? `<button class="head-btn" id="capsBtn" title="Tools, MCP servers, slash commands and skills this chat can use">🧰 ${s.capabilities.tools.length} tools${s.capabilities.mcp.length ? ` · ${s.capabilities.mcp.length} MCP` : ''}</button>` : ''}
      ${headExtras(s)}
      <button class="head-btn" id="schedBtn" title="Run a message in this chat on a schedule">${s.schedule && s.schedule.enabled ? `⏰ ${esc(scheduleLabel(s.schedule))}` : '⏰'}</button>
      ${working ? '<button class="stop-btn" id="stopBtn">Stop esc</button>' : ''}</div>
    <div class="chat-meta">${esc(s.repo)} · session ${num(s)}${s.model ? ' · ' + esc(s.model) : ''}${rememberedText(s)}</div>
    ${worktreeBar(s)}
    <div class="chat-meta">Context: ${pct}% (${kTok(s.context.used)}/${kTok(s.context.total)}) &nbsp; Cache: ${kTok(s.context.cacheReused || 0)} reused · ${kSmall(s.context.fresh || 0)} new · ${kSmall(s.context.out || 0)} out &nbsp; ${working ? 'Active now · cache warm' : 'Idle ' + dur(Date.now() - s.lastActivity)}${s.cost ? ` · est. $${s.cost.toFixed(2)}` : ''}</div>`;

  const users = s.transcript.map((t, i) => [t, i]).filter(([t]) => t.kind === 'user');
  const last = users[users.length - 1];
  $('asked').hidden = !last;
  if (last) $('asked').innerHTML = `<div class="lbl">YOU ASKED<span>${clock(last[0].at)}</span></div><div class="txt">${esc(last[0].text)}</div><button class="jump" data-jump="${last[1]}" title="Jump to it">↑</button>`;

  const box = $('transcript');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  paintTranscript(box, s);
  if (atBottom || ui.stick) box.scrollTop = box.scrollHeight;
  ui.stick = false;

  $('ctxFill').style.width = `${Math.max(pct, 1)}%`;
  $('ctxFill').className = `ctx-fill ${pct > 80 ? 'hot' : pct > 50 ? 'warn' : ''}`;
  $('ctxLabel').textContent = `Context ${pct}% (${kTok(s.context.used)}/${kTok(s.context.total)})`;
  afterRenderChat(s);
  $('input').placeholder = working ? 'Claude is working. Type and press Return any time; it reads it next.' : `Message ${num(s)}: ${s.title}`;
}
/* ---------- transcript: incremental paint and windowing ---------- */
// Each item is rendered to an HTML string; only items whose string changed touch the page, so
// text selection, open <details> and scroll position survive a streaming reply. Long chats show
// only the newest items until "Show earlier" is pressed (TranscriptDiff, transcript-diff.js).
const tr = { id: null, entries: [], extra: new Map() };
function trNodes(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html; // html comes from item(), which escapes everything it embeds
  tpl.content.querySelectorAll('details').forEach((d) => (d.dataset.init = d.open ? '1' : '0'));
  return [...tpl.content.childNodes];
}
function trFirstNode(from) {
  for (let i = from; i < tr.entries.length; i++) if (tr.entries[i].nodes.length) return tr.entries[i].nodes[0];
  return null;
}
// Character offsets of the selection within one entry's nodes, or null when it is elsewhere.
function trSelection(nodes) {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  const within = (n) => nodes.some((x) => x === n || x.contains(n));
  if (!within(r.startContainer) || !within(r.endContainer)) return null;
  const off = (container, offset) => {
    let total = 0;
    for (const root of nodes) {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        if (w.currentNode === container) return total + offset;
        total += w.currentNode.nodeValue.length;
      }
      if (root === container) return total;
    }
    return total;
  };
  return { start: off(r.startContainer, r.startOffset), end: off(r.endContainer, r.endOffset) };
}
function trRestoreSelection(nodes, pos) {
  const at = (target) => {
    let total = 0;
    let lastNode = null;
    for (const root of nodes) {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const len = w.currentNode.nodeValue.length;
        if (target <= total + len) return [w.currentNode, target - total];
        total += len;
        lastNode = w.currentNode;
      }
    }
    return lastNode ? [lastNode, lastNode.nodeValue.length] : null;
  };
  const a = at(pos.start);
  const b = at(pos.end);
  if (!a || !b) return;
  const r = document.createRange();
  r.setStart(a[0], a[1]);
  r.setEnd(b[0], b[1]);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}
function trPlace(box, nodes, before) {
  for (const n of nodes) box.insertBefore(n, before);
}
function trDrop(nodes) {
  for (const n of nodes) n.remove();
}
function paintTranscript(box, s) {
  if (!s) {
    box.textContent = '';
    tr.id = null;
    tr.entries = [];
    return;
  }
  if (tr.id !== s.id) {
    box.textContent = '';
    tr.id = s.id;
    tr.entries = [];
  }
  const total = s.transcript.length;
  const from = TranscriptDiff.windowStart(total, tr.extra.get(s.id));
  const next = [];
  if (from > 0) next.push({ key: 'earlier', html: `<div class="show-earlier"><button type="button" class="mini-btn" data-show-earlier>Show earlier (${from} hidden)</button></div>` });
  for (let i = from; i < total; i++) next.push({ key: TranscriptDiff.keyOf(s.transcript[i], i), html: item(s.transcript[i], i) });
  const ops = TranscriptDiff.diff(tr.entries, next);
  const index = (key) => tr.entries.findIndex((e) => e.key === key);
  for (const o of ops) {
    if (o.op === 'remove') {
      const i = index(o.key);
      trDrop(tr.entries[i].nodes);
      tr.entries.splice(i, 1);
    } else if (o.op === 'update') {
      const e = tr.entries[index(o.key)];
      const sel = trSelection(e.nodes);
      // Carry over details the reader opened or closed by hand.
      const touched = e.nodes.flatMap((n) => (n.querySelectorAll ? [...(n.matches && n.matches('details') ? [n] : []), ...n.querySelectorAll('details')] : []));
      const state = touched.map((d) => (d.dataset.init !== (d.open ? '1' : '0') ? d.open : null));
      const fresh = trNodes(o.html);
      const freshDetails = fresh.flatMap((n) => (n.querySelectorAll ? [...(n.matches && n.matches('details') ? [n] : []), ...n.querySelectorAll('details')] : []));
      if (freshDetails.length === touched.length) state.forEach((v, k) => v !== null && (freshDetails[k].open = v));
      trPlace(box, fresh, e.nodes.length ? e.nodes[0] : trFirstNode(index(o.key) + 1));
      trDrop(e.nodes);
      e.nodes = fresh;
      e.html = o.html;
      if (sel) trRestoreSelection(fresh, sel);
    } else if (o.op === 'insert') {
      const at = o.before === null ? tr.entries.length : index(o.before);
      const nodes = trNodes(o.html);
      trPlace(box, nodes, trFirstNode(at));
      tr.entries.splice(at, 0, { key: o.key, html: o.html, nodes });
    } else if (o.op === 'move') {
      const [e] = tr.entries.splice(index(o.key), 1);
      const at = o.before === null ? tr.entries.length : index(o.before);
      trPlace(box, e.nodes, trFirstNode(at));
      tr.entries.splice(at, 0, e);
    }
  }
}
// Show items that are hidden above the window, keeping what the reader is looking at in place.
function showEarlier(count) {
  const s = ui.sessions.get(ui.active);
  if (!s) return;
  const box = $('transcript');
  const before = box.scrollHeight - box.scrollTop;
  tr.extra.set(s.id, (tr.extra.get(s.id) || 0) + (count || TranscriptDiff.STEP));
  ui.stick = false;
  renderChat();
  box.scrollTop = box.scrollHeight - before;
}
// Make sure transcript item `i` is on the page (for jumps from search and "You asked").
function revealItem(i) {
  const s = ui.sessions.get(ui.active);
  if (!s || document.getElementById('t' + i)) return;
  const need = TranscriptDiff.extraToShow(s.transcript.length, i);
  if (need > (tr.extra.get(s.id) || 0)) {
    tr.extra.set(s.id, need);
    ui.stick = false;
    renderChat();
  }
}
// Put every item of the open chat on the page (Find reads the page, so it needs them all).
// Returns true when items were hidden and the transcript was drawn again.
function revealAll() {
  const s = ui.sessions.get(ui.active);
  if (!s || TranscriptDiff.windowStart(s.transcript.length, tr.extra.get(s.id)) <= 0) return false;
  tr.extra.set(s.id, s.transcript.length);
  ui.stick = false;
  renderChat();
  return true;
}
function rememberedText(s) {
  const r = s.sessionPerms;
  if (!r) return '';
  const bits = [r.mode === 'acceptEdits' ? 'accepting edits' : r.mode, ...(r.allow || []), ...(r.dirs || []).map((d) => `access to ${d}`)].filter(Boolean);
  return bits.length ? ` · <span title="Chosen with Allow and remember">remembered: ${esc(bits.join(', '))}</span>` : '';
}

/* ---------- worktree bar ---------- */
function worktreeBar(s) {
  const w = s.worktree;
  if (!w) return '';
  const mu = s.mergeUndo && !s.mergeUndo.undone ? s.mergeUndo : null;
  const undoBtn = mu ? `<button class="wt-btn" data-wt="undo-merge" ${s.status === 'working' ? 'disabled' : ''} title="Put ${esc(mu.into)} back to how it was before this merge. Uncommitted changes in the main checkout are kept.">Undo merge</button>` : '';
  if (w.removed) return `<div class="wt-bar off">🌿 Worked in its own worktree on <code>${esc(w.branch)}</code>; the worktree has been removed.<span class="grow"></span>${undoBtn}</div>`;
  const st = ui.wt.get(s.id);
  const bits = !st ? 'checking…' : !st.exists ? 'folder missing' : [st.ahead ? `${st.ahead} commit${st.ahead === 1 ? '' : 's'} to merge` : 'nothing to merge yet', st.uncommitted ? `${st.uncommitted} uncommitted` : '', st.behind && st.ahead ? `${w.baseBranch} has ${st.behind} newer` : ''].filter(Boolean).join(' · ');
  const busy = s.status === 'working' ? 'disabled title="Wait for the turn to end"' : '';
  return `<div class="wt-bar">🌿 Own worktree · <code>${esc(w.branch)}</code>${w.baseBranch ? ` from <code>${esc(w.baseBranch)}</code>` : ''} · <span>${esc(bits)}</span>
    <span class="grow"></span>
    ${syncBits(s, st, busy)}
    ${w.baseBranch ? `<button class="wt-btn" data-wt="merge" ${busy} ${st && st.ahead && !st.uncommitted && !(st.sync && st.sync.merging) ? '' : 'disabled'}>Merge into ${esc(w.baseBranch)}</button>` : ''}
    ${undoBtn}
    <button class="wt-btn" data-wt="remove" ${busy}>Remove worktree…</button></div>`;
}
async function refreshWorktree(s) {
  if (!s || !s.worktree || s.worktree.removed) return;
  try {
    ui.wt.set(s.id, await api(`sessions/${s.id}/worktree`));
  } catch {
    ui.wt.set(s.id, { exists: false });
  }
  if (s.id === ui.active) renderChat();
}
async function worktreeAction(act) {
  const s = ui.sessions.get(ui.active);
  if (!s || !s.worktree) return;
  const w = s.worktree;
  const st = ui.wt.get(s.id) || {};
  let body = { action: act };
  if (act === 'merge' && !confirm(`Merge ${st.ahead} commit${st.ahead === 1 ? '' : 's'} from ${w.branch} into ${w.baseBranch} in ${w.base}?`)) return;
  if (act === 'undo-merge') {
    const u = s.mergeUndo;
    if (!u || !confirm(`Undo the merge into ${u.into}? ${u.into} goes back to how it was before (${String(u.preHead).slice(0, 8)}). Uncommitted changes in ${u.top} are kept, and the merged commits are kept under refs/ide/undone/.`)) return;
    try {
      try {
        await api(`sessions/${s.id}/worktree`, { body: { action: act } });
      } catch (e) {
        if (e.code !== 'moved' || !confirm(e.message)) throw e.code === 'moved' ? Object.assign(new Error('Nothing was undone'), { quiet: true }) : e;
        await api(`sessions/${s.id}/worktree`, { body: { action: act, force: true } });
      }
      toast(`Undid the merge into ${u.into}`);
      refreshRepos();
      refreshWorktree(s);
    } catch (e) {
      toast(e.message);
    }
    return;
  }
  if (act === 'remove') {
    const msg = st.uncommitted
      ? `The worktree has ${st.uncommitted} uncommitted file${st.uncommitted === 1 ? '' : 's'}. Removing it deletes them. Remove anyway?`
      : `Remove the worktree folder ${w.path}? ${st.ahead ? `Its ${st.ahead} unmerged commit${st.ahead === 1 ? '' : 's'} stay on the branch ${w.branch}.` : 'Nothing unmerged is lost.'} The chat will be closed.`;
    if (!confirm(msg)) return;
    body.force = !!st.uncommitted;
  }
  try {
    const r = await mergeWithGates(s, body);
    if (!r) return renderChat();
    ui.wt.set(s.id, r);
    toast(act === 'merge' ? `Merged into ${w.baseBranch}` : 'Worktree removed');
    refreshRepos();
  } catch (e) {
    if (e.code === 'conflict' && confirm(`${e.message}\n\nSync now and ask Claude to resolve the conflicts in the worktree?`)) syncAction(s, 'resolve');
    else toast(e.message);
  }
  renderChat();
}

// Extra fields for a new chat (features5: wait for another chat, run a playbook). Throws to refuse.
function newChatExtras() {
  return {};
}
function item(t, i) {
  switch (t.kind) {
    case 'user': {
      const imgs = (t.images || []).map((im) => `<a href="/api/uploads/${esc(im.id)}" target="_blank" rel="noopener"><img src="/api/uploads/${esc(im.id)}" alt="Attached image"></a>`).join('');
      return `<div class="t-user${t.steer ? ' steer' : ''}" id="t${i}">${imgs ? `<div class="t-imgs">${imgs}</div>` : ''}${md(t.text)}<div class="at">${t.steer ? `<span title="Sent while Claude was working; Claude reads it at its next step">${t.done ? 'read mid-turn' : 'sent mid-turn'} · </span>` : ''}${clock(t.at)}${rewindButton(t)}</div></div>`;
    }
    case 'agent':
      return agentCard(t);
    case 'approval':
      return approvalCard(t);
    case 'assistant':
      return `<div class="t-assistant${t.live ? ' live' : ''}" id="t${i}">${Markdown.render(t.text)}${t.live ? '<span class="cursor"></span>' : ''}</div>`;
    case 'steps':
      return `<details class="t-steps" id="t${i}" ${t.live ? 'open' : ''}><summary><span class="chev">⌄</span><span class="ok">${t.live ? '…' : '✓'}</span>${t.items.length} step${t.items.length === 1 ? '' : 's'} · ${esc(t.label)} · ${clock(t.at)}</summary><ul>${t.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`;
    case 'hooks':
      return `<details class="t-steps"><summary><span class="chev">⌄</span><span class="ok">✓</span>${t.count} hook${t.count === 1 ? '' : 's'} · ${esc(t.names.join(', '))}${t.at ? ' · ' + clock(t.at) : ''}</summary><ul><li>Show ${t.count} hooks</li>${t.names.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></details>`;
    case 'diff': {
      const lines = t.lines.map((l) => `<span class="${l.sign === '+' ? 'add' : 'del'}">${l.sign}  ${esc(l.text)}</span>`).join('');
      return `<div class="t-diff" id="t${i}"><span class="file">Changed <a href="#" data-file="${esc(t.file)}" title="Open in the file viewer">${esc(t.file)}</a> ⧉</span>${secretBadge(t)}<pre>${lines}</pre>${t.hooks ? `<div class="more">Show ${t.hooks} hooks</div>` : ''}</div>`;
    }
    case 'warning':
      return `<div class="t-warning"><b>⚠ ${esc(t.title)}</b>${t.sub ? `<div>${esc(t.sub)}</div>` : ''}${/was not found|Could not start/.test(t.sub || '') ? '<button class="mini-btn" data-doctor>Run the setup check</button>' : ''}</div>`;
    case 'protected':
      return `<div class="t-warning" data-protected="${esc(t.id)}"><b>⚠ ${esc(t.title)}</b><div>${esc(t.sub || '')}${t.more > 0 ? esc(` and ${t.more} more`) : ''}</div><button class="mini-btn" data-protected-act="${t.state === 'restored' ? 'undo' : 'restore'}" data-protected-id="${esc(t.id)}">${t.state === 'restored' ? 'Restored. Undo' : 'Restore from before the turn'}</button></div>`;
    case 'note':
      return `<div class="t-note" id="t${i}">${esc(t.text)}</div>`;
    case 'thinking':
      return `<div class="t-thinking"><i></i>Thinking</div>`;
    case 'suggestion':
      return suggestionCard(t);
    default:
      return itemExtra(t, i);
  }
}

/* ---------- approval cards ---------- */
function approvalDetailHtml(d) {
  if (!d) return '';
  if (d.kind === 'command') return `<pre class="ap-cmd">$ ${esc(d.text)}</pre>`;
  if (d.kind === 'diff') return `<div class="t-diff"><span class="file">${esc(d.file)}</span><pre>${d.lines.map((l) => `<span class="${l.sign === '+' ? 'add' : 'del'}">${l.sign}  ${esc(l.text)}</span>`).join('')}</pre></div>`;
  return `<pre class="ap-text">${esc(d.text)}</pre>`;
}
function approvalCard(t) {
  if (t.state !== 'pending') {
    const word = { allowed: '✓ Allowed', always: '✓ Allowed, and remembered', denied: '✕ Denied', expired: '– Not answered before the turn ended' }[t.state] || t.state;
    return `<div class="ap-done ap-${t.state}">${esc(t.tool)} · ${esc(t.summary)} · ${word}</div>`;
  }
  const busy = ui.pendingAp.has(t.id) ? 'disabled' : '';
  const plan = t.tool === 'ExitPlanMode';
  return `<div class="ap" data-ap="${esc(t.id)}">
    <div class="ap-kind">🔐 ${plan ? 'APPROVE THE PLAN?' : 'CLAUDE WANTS TO'}</div>
    <div class="ap-title">${plan ? 'Claude has a plan and is waiting before changing anything' : esc(t.summary)}</div>
    ${!plan && t.description && t.description !== t.summary ? `<div class="ap-sub">${esc(t.description)}</div>` : ''}
    ${plan && t.detail ? `<div class="ap-plan">${md(t.detail.text)}</div>` : approvalDetailHtml(t.detail)}
    <div class="ap-btns">
      <button class="ap-yes" data-ap-act="allow" data-ap-id="${esc(t.id)}" ${busy} ${plan ? 'title="Claude asks before each edit"' : ''}>${plan ? 'Approve plan' : 'Allow'}</button>
      ${t.canAlways ? `<button class="ap-always" data-ap-act="always" data-ap-id="${esc(t.id)}" ${busy} title="${esc(t.alwaysText)}">${plan ? 'Approve and accept edits' : 'Allow and remember'}<span>${esc(plan ? 'Claude edits files without asking for the rest of this chat' : t.alwaysText)}</span></button>` : ''}
      <button class="ap-no" data-ap-act="deny" data-ap-id="${esc(t.id)}" ${busy}>${plan ? 'Keep planning' : 'Deny'}</button>
      <button class="ap-no ap-why" data-ap-act="deny-why" data-ap-id="${esc(t.id)}" ${busy}>${plan ? 'Keep planning, with feedback…' : 'Deny and say why…'}</button>
    </div></div>`;
}
async function answerApproval(id, act) {
  const s = ui.sessions.get(ui.active);
  if (!s || ui.pendingAp.has(id)) return;
  let message;
  if (act === 'deny-why') {
    message = prompt('Tell Claude why, or what to do instead:');
    if (message === null) return;
    act = 'deny';
  }
  ui.pendingAp.add(id);
  try {
    await api(`sessions/${s.id}/approval`, { body: { id, decision: act, message } });
  } catch (e) {
    toast(e.message);
  } finally {
    ui.pendingAp.delete(id);
    renderChat();
  }
}

/* ---------- suggestion cards ---------- */
const SUGGEST = {
  new_topic: { icon: '🔀', label: 'New topic', yes: 'Open it in a new chat', yesSub: (t, s) => `in ${esc((t.brief && t.brief.repo && t.brief.repo.name) || s.repo)}, with what it needs from here`, no: 'Keep it here', noSub: 'Claude carries on in this chat' },
  claude_md: { icon: '📝', label: 'Save to CLAUDE.md', yes: 'Add it', yesSub: () => 'Claude edits CLAUDE.md in this chat', no: 'Not now', noSub: 'Dismiss this suggestion' },
  follow_up: { icon: '🧵', label: 'Loose end', yes: 'Start it in a new chat', yesSub: () => 'with the brief below', no: 'Leave it', noSub: 'Dismiss this suggestion' },
  next_step: { icon: '➡️', label: 'Next step', yes: 'Send it', yesSub: () => 'to Claude in this chat', no: 'Edit first', noSub: 'Put it in the message box', edit: true },
  compact: { icon: '🗜', label: 'Context', yes: 'Compact now', yesSub: () => 'summarize and free room', no: 'Later', noSub: 'Keep the full history' },
};
function briefHtml(b) {
  const rows = [];
  if (b.justHappened) rows.push(`<li><b>Just happened:</b> ${esc(b.justHappened)}</li>`);
  if (b.carry && b.carry.length) rows.push(`<li><b>Worth carrying over:</b> ${b.carry.map((c) => `<code>${esc(c)}</code>`).join(', ')}</li>`);
  if (b.repo) rows.push(`<li><b>Repo:</b> ${esc(b.repo.name)}, Build ${b.repo.build}, ${b.repo.uncommitted ? `${b.repo.uncommitted} uncommitted` : 'clean'}</li>`);
  if (b.leftBehind) rows.push(`<li><b>Left behind there:</b> ${esc(b.leftBehind)}; not carried over</li>`);
  return `<div class="sg-brief"><p><b>Picking up from session ${String(b.from.number).padStart(4, '0')}</b> (${esc(b.from.title)}). <b>Your ask:</b> “${esc(b.ask)}”</p>${rows.length ? `<ul>${rows.join('')}</ul>` : ''}</div>`;
}
function suggestionCard(t) {
  const k = SUGGEST[t.type];
  const s = ui.sessions.get(ui.active);
  if (!k || !s) return '';
  if (t.state !== 'open' && t.state !== 'accepting') {
    let msg = { accepted: 'Accepted', dismissed: t.type === 'new_topic' ? 'Kept here' : 'Dismissed', expired: 'Replaced by newer suggestions' }[t.state] || t.state;
    if (t.movedTo) msg = `${t.type === 'new_topic' ? 'Moved to' : 'Started in'} <a href="#" data-open="${t.movedTo.id}">${String(t.movedTo.number).padStart(4, '0')} →</a>`;
    return `<div class="sg-done sg-${t.type}">${k.icon} ${esc(k.label)} · ${esc(t.title)} · ${msg}</div>`;
  }
  // Show exactly what Accept sends, expanded, as plain text.
  const extra = t.type === 'new_topic' && t.brief
    ? `<details class="sg-more" open><summary>What the new chat gets</summary>${briefHtml(t.brief)}</details>`
    : t.prompt ? `<details class="sg-more" open><summary>${t.type === 'follow_up' ? 'What the new chat gets' : 'What will be sent'}</summary><div class="sg-brief"><p class="sg-exact">${esc(t.prompt)}</p></div></details>` : '';
  const busy = t.state === 'accepting' || ui.pendingSg.has(t.id) ? 'disabled' : '';
  return `<div class="sg sg-${t.type}" data-sg="${t.id}">
    <div class="sg-kind">${k.icon} ${esc(k.label.toUpperCase())}</div>
    ${t.type === 'new_topic' ? `<div class="sg-sub">This chat: ${esc(s.title)} · ${esc(s.repo)}</div>` : ''}
    <div class="sg-title">${esc(t.title)}</div>
    ${t.detail ? `<div class="sg-detail">${esc(t.detail)}</div>` : ''}
    <div class="sg-btns">
      <button class="sg-yes" data-sg-act="accept" data-sg-id="${t.id}" ${busy}><b>${esc(k.yes)}</b><span>${k.yesSub(t, s)}</span></button>
      <button class="sg-no" data-sg-act="${k.edit ? 'edit' : 'dismiss'}" data-sg-id="${t.id}" ${busy}><b>${esc(k.no)}</b><span>${esc(k.noSub)}</span></button>
    </div>${extra}</div>`;
}
async function actSuggestion(id, action) {
  const s = ui.sessions.get(ui.active);
  if (!s || ui.pendingSg.has(id)) return;
  const card = s.transcript.find((t) => t.id === id);
  if (!card) return;
  ui.pendingSg.add(id); // survives re-renders, so a second click is ignored
  try {
    if (action === 'edit') {
      $('input').value = card.prompt;
      $('input').dispatchEvent(new Event('input'));
      $('input').focus();
      action = 'dismiss';
    }
    const r = await api(`sessions/${s.id}/suggestion`, { body: { id, action } });
    if (r.session) {
      await new Promise((ok) => setTimeout(ok, 150));
      open(r.session.id);
    }
  } catch (e) {
    toast(e.message);
  } finally {
    ui.pendingSg.delete(id);
    renderChat();
  }
}

/* ---------- render: Prompt Miner ---------- */
function renderMiner() {
  const s = ui.sessions.get(ui.active);
  if (!s) {
    $('minerSub').textContent = '';
    $('minerRefresh').classList.remove('spinning');
    $('minerRefresh').title = 'Write a fresh summary of this chat';
    $('minerBody').innerHTML = '<div class="mi-body">No session open.</div>';
    return;
  }
  const users = s.transcript.filter((t) => t.kind === 'user');
  const cards = s.insights || [];
  const todo = cards.filter((c) => (c.doable ?? 'done' in c) && !c.done).length;
  const mining = s.insightsState === 'mining';
  const stale = cards.length && s.insightsTurns && users.length > s.insightsTurns;
  $('minerSub').textContent = `This session · ${users.length} turn${users.length === 1 ? '' : 's'} · ${todo} to do`;
  $('minerRefresh').classList.toggle('spinning', mining);
  $('minerRefresh').title = mining ? 'Writing the summary…' : 'Write a fresh summary of this chat';

  const first = users[0];
  let html = first ? `<div class="mi-time">${clock(first.at)}</div><div class="mi-quote" title="Click to expand">“${esc(first.text)}”</div>` : '';
  if (mining) html += `<div class="mi-status"><i></i>${cards.length ? 'Updating' : 'Writing'} the summary…</div>`;
  else if (s.insightsState === 'error') html += `<div class="mi-status err">Could not write the summary: ${esc(s.insightsError)} <button class="mi-retry" data-mine>Try again</button></div>`;
  else if (stale) html += `<div class="mi-status">Summary covers ${s.insightsTurns} of ${users.length} turns. <button class="mi-retry" data-mine>Update</button></div>`;
  html += cards
    .map(
      (c) => `<div class="mi-card"><div class="mi-title"><span class="mi-dot ${c.dot}"></span><span>${esc(c.title)}${c.done ? '<span class="badge-done">DONE</span>' : ''}</span></div>
      <div class="mi-body ${c.done && /^Done/.test(c.body) ? 'done' : ''}">${esc(c.body)}</div></div>`
    )
    .join('');
  if (!cards.length && !mining && s.insightsState !== 'error') {
    html += users.length
      ? `<div class="mi-body">No summary yet. <button class="mi-retry" data-mine>Write one</button></div>`
      : '<div class="mi-body">Send a message to start mining.</div>';
  }
  if (s.insightsAt && !mining) html += `<div class="mi-foot">Written ${clock(s.insightsAt)}${s.insightsCost ? ` · est. $${s.insightsCost.toFixed(2)} so far` : ''}</div>`;
  $('minerBody').innerHTML = html;
}
function mine() {
  const s = ui.sessions.get(ui.active);
  if (!s || s.insightsState === 'mining') return;
  api(`sessions/${s.id}/insights`, { body: {} }).catch((e) => toast(e.message));
}

/* ---------- render: right rail ---------- */
function renderRail() {
  const s = ui.sessions.get(ui.active);
  const choiceSess = s && s.choice ? s : [...ui.sessions.values()].find((x) => x.choice && x.status === 'waiting');
  const running = [...ui.sessions.values()].filter((x) => x.status === 'working');
  let html = '';
  if (choiceSess) {
    html += `<div class="choice"><div class="q">${esc(choiceSess.icon)} ${num(choiceSess)}: ${esc(choiceSess.title)}</div>
      <div class="btns"><button class="yes" data-choice="${choiceSess.id}">✓ Yes</button><button class="no" data-decline="${choiceSess.id}">✕ Decline</button></div>
      <div class="hint">Yes sends “${esc(choiceSess.choice.sends)}” to this chat</div></div>`;
  }
  html += `<div class="rail-head">⌄ ◷ In progress · ${running.length ? running.length + ' running' : 'nothing running'}</div>`;
  html += running.length
    ? running.map((r) => `<div class="run-item" data-id="${r.id}"><span class="spinner" style="width:10px;height:10px;border:2px solid var(--line-2);border-top-color:var(--accent);border-radius:50%;animation:spin .8s linear infinite"></span>${esc(r.icon)} ${esc(r.title)}</div>`).join('')
    : '<div class="rail-sub">Nothing running in the background</div>';
  html += `<div class="rail-head">⌄ ✅ Shipped · ${ui.repos.reduce((n, r) => n + (r.pushed ? 1 : 0), 0)} · ${ui.repos.length} repos</div>`;
  html += ui.repos
    .map((r) => {
      const open = ui.expandedRepo === r.name;
      const shown = open ? r.uncommitted : r.uncommitted.slice(0, 5);
      const acts = r.path
        ? `<div class="repo-acts">
            <button data-git="diff" data-path="${esc(r.path)}" ${r.uncommitted.length ? '' : 'disabled'}>Diff</button>
            <button data-git="commit" data-path="${esc(r.path)}" ${r.uncommitted.length ? '' : 'disabled'}>Commit…</button>
            <button data-git="push" data-path="${esc(r.path)}" ${r.pushed || !r.branch || r.branch === 'HEAD' ? 'disabled' : ''}>Push</button>
            <button data-git="pr" data-path="${esc(r.path)}" ${!r.branch || r.branch === 'HEAD' ? 'disabled' : ''}>Open PR</button></div>`
        : '';
      const pushedText = r.path && !r.upstream ? 'no upstream yet' : r.pushed ? 'pushed' : r.ahead ? `${r.ahead} not pushed` : 'not pushed';
      return `<div class="repo"><div class="repo-top"><b>${esc(r.name)}</b><span class="build">Build ${r.build}</span></div>
        ${r.branch ? `<div class="branch">⎇ ${esc(r.branch)}</div>` : ''}
        <div class="sum">${esc(r.summary)}</div>
        <div class="commit ${r.pushed ? '' : 'unpushed'}">Last commit ${clock(r.lastCommit)}, ${pushedText}</div>
        ${r.uncommitted.length ? `<div class="unc">${r.uncommitted.length} uncommitted file${r.uncommitted.length === 1 ? '' : 's'}:</div><ul>${shown.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>${r.uncommitted.length > 5 ? `<div class="and" data-repo="${esc(r.name)}">${open ? 'Show less' : `and ${r.uncommitted.length - 5} more`}</div>` : ''}` : ''}
      ${acts}</div>`;
    })
    .join('');
  $('rail').innerHTML = html;
}

/* ---------- git actions ---------- */
function diffHtml(d) {
  if (!d.diff && !d.untracked.length) return '<p class="muted">No uncommitted changes.</p>';
  let html = '';
  if (d.stat) html += `<pre class="diff-stat">${esc(d.stat)}</pre>`;
  if (d.untracked.length) html += `<p class="muted">New files not yet tracked: ${d.untracked.map((f) => `<code>${esc(f)}</code>`).join(', ')}</p>`;
  const lines = d.diff.split('\n').map((l) => {
    const c = l.startsWith('diff --git') ? 'fh' : l.startsWith('@@') ? 'hunk' : l.startsWith('+++') || l.startsWith('---') ? 'fh2' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
    return `<span class="${c}">${esc(l) || ' '}</span>`;
  });
  html += `<pre class="diff-full">${lines.join('')}</pre>`;
  if (d.truncated) html += '<p class="muted">The diff is long; only the first 400 KB is shown.</p>';
  return html;
}
async function gitAction(act, repoPath, btn) {
  const repo = ui.repos.find((r) => r.path === repoPath);
  const name = repo ? repo.name : repoPath;
  if (act === 'diff') {
    $('diffTitle').textContent = `Uncommitted changes · ${name}`;
    $('diffBody').innerHTML = '<p class="muted">Loading…</p>';
    $('diffDialog').showModal();
    try {
      $('diffBody').innerHTML = diffHtml(await api(`git/diff?path=${encodeURIComponent(repoPath)}`));
    } catch (e) {
      $('diffBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    }
    return;
  }
  if (act === 'commit') return openCommit(repoPath, name);
  if (btn) btn.disabled = true;
  try {
    if (act === 'push') {
      if (!confirm(`Push ${repo && repo.branch ? repo.branch : 'this branch'} of ${name} to its remote?`)) return;
      const r = await pushWithScan(repoPath);
      if (!r) return;
      toast(`Pushed ${r.branch} to ${r.remote}`);
    }
    if (act === 'pr') {
      // Open the tab now, while the click still counts, or the browser blocks it as a popup.
      const w = window.open('about:blank', '_blank');
      try {
        const r = await api(`git/pr?path=${encodeURIComponent(repoPath)}`);
        if (!r.pushed) {
          if (!confirm(`${r.branch} has commits that are not on the remote yet. Push it first, then open the pull request page?`)) {
            if (w) w.close();
            return;
          }
          if (!(await pushWithScan(repoPath))) {
            if (w) w.close();
            return;
          }
        }
        if (w) {
          w.opener = null;
          w.location = r.url;
        } else toast(`Open ${r.url} to create the pull request`);
      } catch (e) {
        if (w) w.close();
        throw e;
      }
    }
  } catch (e) {
    toast(e.message);
  } finally {
    if (btn) btn.disabled = false;
    refreshRepos();
  }
}
function openCommit(repoPath, name) {
  const repo = ui.repos.find((r) => r.path === repoPath);
  const f = $('commitForm');
  f.reset();
  f.dataset.path = repoPath;
  $('commitTitle').textContent = `Commit · ${name}${repo && repo.branch ? ` on ${repo.branch}` : ''}`;
  $('commitFiles').textContent = repo ? `${repo.uncommitted.length} file${repo.uncommitted.length === 1 ? '' : 's'}: ${repo.uncommitted.slice(0, 8).join(', ')}${repo.uncommitted.length > 8 ? '…' : ''}` : '';
  $('commitError').textContent = '';
  $('commitDialog').showModal();
  $('commitMsg').focus();
}

/* ---------- import from the CLI ---------- */
const imp = { list: [], picked: new Set() };
async function openImport() {
  imp.picked.clear();
  $('importSearch').value = '';
  $('importError').textContent = '';
  $('importList').innerHTML = '<p class="muted">Reading your Claude Code history…</p>';
  $('importDialog').showModal();
  try {
    const r = await api('import');
    imp.list = r.sessions;
    $('importDir').textContent = `From ${r.dir}. Imported chats resume the same conversation.`;
  } catch (e) {
    imp.list = [];
    $('importError').textContent = e.message;
  }
  renderImport();
}
function renderImport() {
  const q = $('importSearch').value.trim().toLowerCase();
  const rows = imp.list.filter((x) => !q || x.title.toLowerCase().includes(q) || (x.cwd || '').toLowerCase().includes(q));
  $('importList').innerHTML = rows.length
    ? rows.map((x) => `<label class="imp-row ${x.imported ? 'done' : ''}"><input type="checkbox" data-imp="${esc(x.id)}" ${x.imported ? 'disabled' : imp.picked.has(x.id) ? 'checked' : ''}>
        <div><div class="imp-title">${esc(x.title)}</div><div class="imp-sub">${esc(x.cwd || 'unknown folder')}${x.branch ? ` · ⎇ ${esc(x.branch)}` : ''} · ${new Date(x.updatedAt).toLocaleString()}${x.imported ? ' · already here' : ''}</div></div></label>`).join('')
    : `<p class="muted">${imp.list.length ? 'Nothing matches.' : 'No Claude Code chats found.'}</p>`;
  $('importCount').textContent = imp.picked.size ? `${imp.picked.size} selected` : '';
  $('importGo').disabled = !imp.picked.size;
}
async function runImport() {
  $('importGo').disabled = true;
  try {
    const r = await api('import', { body: { ids: [...imp.picked] } });
    if (r.errors.length) $('importError').textContent = r.errors.map((e) => e.error).join('; ');
    else $('importDialog').close();
    if (r.imported.length) {
      toast(`Imported ${r.imported.length} chat${r.imported.length === 1 ? '' : 's'}`);
      await new Promise((ok) => setTimeout(ok, 150));
      open(r.imported[0].id);
    }
  } catch (e) {
    $('importError').textContent = e.message;
  }
  $('importGo').disabled = !imp.picked.size;
}

/* ---------- desktop notifications ---------- */
const canNotify = () => 'Notification' in window;
function updateNotifyChip() {
  $('notifyChip').hidden = !(canNotify() && ui.settings.notify && Notification.permission === 'default');
}
async function enableNotifications() {
  if (!canNotify()) return toast('This browser does not support notifications');
  const p = await Notification.requestPermission();
  updateNotifyChip();
  if (p === 'denied') toast('Notifications are blocked for this page. Allow them in your browser’s site settings.');
  else if (p === 'granted') {
    try {
      new Notification('AI IDE', { body: 'Notifications are on.', tag: 'ide-test' });
    } catch {
      toast('Notifications are allowed, but this browser only shows them for installed apps.');
    }
  }
}
// Compare the old and new copy of a session and tell you what changed, if you are elsewhere.
function notifyChange(prev, s) {
  if (!prev) return;
  let title = null;
  let body = '';
  if ((s.needsApproval || 0) > (prev.needsApproval || 0)) {
    const ap = [...s.transcript].reverse().find((t) => t.kind === 'approval' && t.state === 'pending');
    title = `${num(s)} needs your approval`;
    body = ap ? ap.summary : s.title;
  } else if (prev.status === 'working' && s.status === 'waiting') {
    title = `${num(s)} is waiting on you`;
    body = lastReply(s) || s.title;
  } else if (prev.status === 'working' && s.status === 'ready') {
    const warn = s.transcript[s.transcript.length - 1];
    title = warn && warn.kind === 'warning' ? `${num(s)} stopped with an error` : `${num(s)} finished`;
    body = lastReply(s) || s.title;
  }
  if (!title) return;
  // Screen readers hear it whether or not browser notifications are on.
  say(`${title}: ${s.title}`, /approval|error/.test(title));
  if (!ui.settings.notify || !canNotify() || Notification.permission !== 'granted') return;
  const looking = !document.hidden && document.hasFocus() && s.id === ui.active && $('settings').hidden;
  if (looking) return;
  const n = new Notification(`${title} · ${s.title}`, { body: body.slice(0, 180), tag: `ide-${s.id}` });
  n.onclick = () => {
    window.focus();
    open(s.id);
    n.close();
  };
}
function lastReply(s) {
  const a = [...s.transcript].reverse().find((t) => t.kind === 'assistant');
  return a ? a.text.replace(/\s+/g, ' ') : '';
}

async function logout() {
  await api('logout', { body: {} }).catch(() => {});
  location.href = '/login.html';
}

/* ---------- command palette ---------- */
const pal = { items: [], sel: 0 };
function activeRepoPath() {
  const s = ui.sessions.get(ui.active);
  if (!s) return null;
  const r = ui.repos.find((x) => x.path && (s.cwd === x.path || s.cwd.startsWith(x.path + '/')));
  return r ? r.path : null;
}
function paletteCommands() {
  const s = ui.sessions.get(ui.active);
  const repo = activeRepoPath();
  const cmds = [
    { label: 'New chat', hint: '⌘N', run: () => $('newSession').click() },
    { label: 'Import chats from Claude Code', run: openImport },
    { label: 'Settings', hint: '⌘,', run: () => $('openSettings').click() },
    { label: document.querySelector('.ide').classList.contains('miner-hidden') ? 'Show the Prompt Miner' : 'Hide the Prompt Miner', run: toggleMiner },
    { label: 'Search every chat', hint: '⌘F', run: () => $('search').focus() },
    { label: 'Open the terminal', hint: '⌃`', run: () => toggleTerminal(true) },
    { label: 'Save the message box as a prompt…', run: () => openPrompts({ text: $('input').value }) },
    { label: 'Manage saved prompts…', run: () => openPrompts() },
    { label: 'Compare models…', hint: 'same message, 2–4 models', run: openCompareStart },
    { label: 'Preview a dev server…', run: () => { const p = prompt('Port of the dev server', String(((ui.sessions.get(ui.active) || {}).previewPorts || [])[0] || '')); if (p) openPreview(p); } },
  ];
  if (canNotify() && Notification.permission === 'default') cmds.push({ label: 'Turn on desktop notifications', run: enableNotifications });
  if (ui.authEnabled) cmds.push({ label: 'Log out', run: logout });
  if (s) {
    cmds.push(
      { label: 'Write a fresh Prompt Miner summary', run: mine },
      ...(PromptHistory.prompts(s.transcript).length ? [{ label: 'Resend last message', hint: 'send your last prompt again', run: () => resendLast() }] : []),
      { label: 'Compact this chat', run: () => $('compact').click() },
      { label: s.pinned ? 'Unpin this chat' : 'Pin this chat', run: () => api(`sessions/${s.id}/patch`, { body: { pinned: !s.pinned } }) },
      { label: s.status === 'closed' ? 'Reopen this chat' : 'Close this chat', run: () => api(`sessions/${s.id}/patch`, { body: { status: s.status === 'closed' ? 'ready' : 'closed' } }) },
      { label: 'Fork this chat', hint: 'new chat, same conversation', run: () => forkChat(s) },
      { label: 'Export this chat as Markdown', run: () => exportChat(s) },
      { label: 'Find in this chat', hint: '⌘⇧F', run: openFind },
      { label: 'Tag this chat…', run: () => editTags(s) },
      { label: s.archived ? 'Unarchive this chat' : 'Archive this chat', run: () => api(`sessions/${s.id}/patch`, { body: { archived: !s.archived } }) },
      ...(s.baseSnapshot ? [{ label: 'Review every change in this chat', run: () => openReview('base') }] : []),
      ...(s.compare ? [{ label: 'Show the model comparison', run: () => openCompare(s.compare.group) }] : []),
      { label: 'Run this chat on a schedule…', run: () => openSchedule(s) },
      ...(s.capabilities ? [{ label: 'Show tools, MCP servers and commands', run: () => openCaps(s) }] : []),
      { label: 'Rename this chat…', run: () => { const t = prompt('Session title', s.title); if (t) api(`sessions/${s.id}/patch`, { body: { title: t } }); } },
    );
    if (s.status === 'working') cmds.push({ label: 'Stop the running turn', hint: 'esc', run: () => api(`sessions/${s.id}/stop`, { body: {} }) });
    if (s.worktree && !s.worktree.removed) cmds.push({ label: `Merge worktree into ${s.worktree.baseBranch || 'its base'}`, run: () => worktreeAction('merge') }, { label: 'Remove this chat’s worktree…', run: () => worktreeAction('remove') });
  }
  if (repo) {
    const r = ui.repos.find((x) => x.path === repo);
    cmds.push(
      { label: `Show uncommitted changes · ${r.name}`, run: () => gitAction('diff', repo) },
      { label: `Commit… · ${r.name}`, run: () => gitAction('commit', repo) },
      { label: `Push · ${r.name}`, run: () => gitAction('push', repo) },
      { label: `Open a pull request · ${r.name}`, run: () => gitAction('pr', repo) },
    );
  }
  cmds.push(...paletteExtras(s));
  return cmds.map((c) => ({ ...c, kind: 'cmd' }));
}
function openPalette() {
  if (!$('settings').hidden || document.querySelector('dialog[open]')) return;
  $('palette').hidden = false;
  $('palInput').value = '';
  pal.sel = 0;
  renderPalette();
  $('palInput').focus();
}
function closePalette() {
  $('palette').hidden = true;
}
function renderPalette() {
  const q = $('palInput').value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const hit = (text) => words.every((w) => text.toLowerCase().includes(w));
  const chats = [...ui.sessions.values()]
    .filter((s) => s.status !== 'closed' || q)
    .sort((a, b) => (b.id === ui.active) - (a.id === ui.active) || b.lastActivity - a.lastActivity)
    .map((s) => ({ kind: 'chat', label: `${num(s)}: ${s.title}`, hint: s.repo + (s.needsApproval ? ' · needs approval' : s.status === 'waiting' ? ' · waiting' : s.status === 'working' ? ' · working' : ''), run: () => open(s.id) }));
  const cmds = [...paletteCommands(), ...(ui.active ? (ui.prompts || []).map((p) => ({ kind: 'prompt', label: `Prompt: ${p.name}`, hint: p.text.slice(0, 60), run: () => usePrompt(p) })) : [])];
  const list = q ? [...cmds.filter((c) => hit(c.label)), ...chats.filter((c) => hit(c.label + ' ' + c.hint))] : [...chats.slice(0, 6), ...cmds.filter((c) => c.kind !== 'prompt')];
  pal.items = list.slice(0, 50);
  pal.sel = Math.min(pal.sel, Math.max(0, pal.items.length - 1));
  $('palList').innerHTML = pal.items.length
    ? pal.items.map((it, i) => `<div class="pal-item ${i === pal.sel ? 'sel' : ''}" data-pal="${i}" role="option"><span class="pal-kind">${it.kind === 'chat' ? '💬' : it.kind === 'prompt' ? '✎' : '›'}</span><span class="pal-label">${esc(it.label)}</span>${it.hint ? `<span class="pal-hint">${esc(it.hint)}</span>` : ''}</div>`).join('')
    : '<div class="pal-empty">Nothing matches.</div>';
  $('palList').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function runPalette(i) {
  const it = pal.items[i];
  if (!it) return;
  closePalette();
  Promise.resolve()
    .then(() => it.run())
    .catch((e) => toast(e.message));
}
/* ---------- phone layout: one section at a time ---------- */
const phone = matchMedia('(max-width: 820px)');
function setPane(p) {
  document.body.dataset.mpane = p;
  document.querySelectorAll('#mnav [data-mpane]').forEach((b) => b.classList.toggle('on', b.dataset.mpane === p));
  if (p === 'chat' && phone.matches) {
    const box = $('transcript');
    box.scrollTop = box.scrollHeight;
  }
}
function updateBadge() {
  const n = [...ui.sessions.values()].filter((s) => s.needsApproval || (s.status === 'waiting' && Date.now() - s.lastActivity < 24 * 3600e3)).length;
  $('mnavBadge').hidden = !n;
  $('mnavBadge').textContent = n;
}

function toggleMiner() {
  const hidden = document.querySelector('.ide').classList.toggle('miner-hidden');
  localStorage.setItem('minerHidden', hidden ? '1' : '');
  $('minerShow').hidden = !hidden;
}

/* ---------- files pane ---------- */
async function renderFiles(dir) {
  try {
    const data = await api(`files?session=${ui.active || ''}${dir ? '&path=' + encodeURIComponent(dir) : ''}`);
    const up = data.path.replace(/\/[^/]+\/?$/, '') || '/';
    $('fileList').innerHTML = `<div class="file-path">${esc(data.path)}</div><div class="file" data-dir="${esc(up)}">↰ ..</div>` +
      data.entries.map((e) => `<div class="file" ${e.dir ? `data-dir="${esc(e.path)}"` : `data-insert="${esc(e.path)}"`}>${e.dir ? '🗀' : '·'} ${esc(e.name)}</div>`).join('');
  } catch (e) {
    $('fileList').innerHTML = `<div class="file-path">${esc(e.message)}</div>`;
  }
}

/* ---------- actions ---------- */
// Each chat keeps its own half-written message. The box shows the draft of
// `ui.draftId`; when the active chat changes, the old draft is saved and the new one loaded.
function syncDraft() {
  const box = $('input');
  if (ui.draftId === ui.active) return;
  if (ui.draftId !== undefined && ui.draftId !== null) Drafts.set(ui.draftId, box.value);
  ui.draftId = ui.active;
  box.value = ui.active ? Drafts.get(ui.active) : '';
  box.dispatchEvent(new Event('input')); // resize, and saves nothing new: same text
}
function render() {
  syncDraft();
  renderList();
  renderTabs();
  renderChat();
  renderMiner();
  renderRail();
}
let tabSaveTimer;
function saveTabs() {
  localStorage.setItem('tabs', JSON.stringify({ openTabs: ui.openTabs, active: ui.active }));
  clearTimeout(tabSaveTimer);
  tabSaveTimer = setTimeout(() => api('tabs', { body: { openTabs: ui.openTabs, activeTab: ui.active } }).catch(() => {}), 400);
}
function open(id) {
  if (!ui.sessions.has(id)) return;
  if (phone.matches) setPane('chat');
  if (!ui.openTabs.includes(id)) ui.openTabs.push(id);
  ui.active = id;
  ui.stick = true;
  saveTabs();
  render();
  if (ui.pane === 'files') renderFiles();
  refreshWorktree(ui.sessions.get(id));
  if (term.open) loadTerm();
  if (!phone.matches) $('input').focus(); // on a phone this would pop up the keyboard
}
function closeTab(id) {
  const i = ui.openTabs.indexOf(id);
  ui.openTabs.splice(i, 1);
  if (ui.active === id) ui.active = ui.openTabs[Math.min(i, ui.openTabs.length - 1)] || null;
  saveTabs();
  render();
  if (term.open) loadTerm();
}
async function send() {
  const text = $('input').value.trim();
  const s = ui.sessions.get(ui.active);
  const atts = ui.attachments;
  if ((!text && !atts.length) || !s) return;
  if (s.status === 'working' && !s.demo) {
    // Send it straight into the running turn; Claude reads it at its next step.
    clearComposer();
    ui.stick = true;
    try {
      await api(`sessions/${s.id}/message`, { body: { text, images: atts.map((a) => ({ data: a.data })) } });
      atts.forEach((a) => URL.revokeObjectURL(a.url));
      return;
    } catch (e) {
      if (e.code !== 'BUSY') {
        toast(e.message);
        return restoreFailed(s.id, text, atts);
      }
      // The turn is wrapping up: queue it, and send it now if the turn ended meanwhile.
      atts.forEach((a) => URL.revokeObjectURL(a.url));
      (ui.queue ||= {})[s.id] = [...(ui.queue[s.id] || []), { text, attachments: atts.map((a) => ({ data: a.data })) }];
      toast(`Queued for ${num(s)}; sent when Claude finishes.`);
      const cur = ui.sessions.get(s.id);
      if (cur) flushQueue(cur);
      return;
    }
  }
  if (s.status === 'working') {
    // Queue: each queued message is sent as its own turn once the current one ends.
    atts.forEach((a) => URL.revokeObjectURL(a.url)); // the queue keeps only the image data
    (ui.queue ||= {})[s.id] = [...(ui.queue[s.id] || []), { text, attachments: atts.map((a) => ({ data: a.data })) }];
    ui.attachments = [];
    clearComposer();
    toast(`Queued for ${num(s)}; sent when Claude finishes.`);
    return;
  }
  clearComposer();
  ui.stick = true;
  try {
    await api(`sessions/${s.id}/message`, { body: { text, images: atts.map((a) => ({ data: a.data })) } });
    atts.forEach((a) => URL.revokeObjectURL(a.url));
  } catch (e) {
    toast(e.message);
    restoreFailed(s.id, text, atts);
  }
}
// A message that did not send goes back to the chat it was written in. If you have moved to
// another chat meanwhile, it becomes that chat's draft (ahead of anything already there), and
// the box you are typing in is left alone.
function restoreFailed(sid, text, atts) {
  if (ui.active === sid) {
    $('input').value = text;
    saveDraft();
    ui.attachments = atts;
    return renderAttachments();
  }
  const kept = Drafts.get(sid);
  Drafts.set(sid, kept ? `${text}\n\n${kept}` : text);
  atts.forEach((a) => URL.revokeObjectURL(a.url));
}
function saveDraft() {
  if (ui.draftId) Drafts.set(ui.draftId, $('input').value);
}
function clearComposer() {
  $('input').value = '';
  $('input').dispatchEvent(new Event('input'));
  saveDraft();
  ui.attachments = [];
  renderAttachments();
}
// Send the oldest queued message; the rest wait for the turn it starts to end.
function flushQueue(s) {
  const q = ui.queue && ui.queue[s.id];
  if (s.status === 'working' || !q || !q.length) return;
  const next = q.shift();
  if (!q.length) delete ui.queue[s.id];
  api(`sessions/${s.id}/message`, { body: { text: next.text, images: next.attachments } }).catch((e) => {
    // Put it back so nothing typed is lost.
    (ui.queue[s.id] ||= []).unshift(next);
    toast(`Could not send the queued message to ${num(s)}: ${e.message}`);
  });
}

/* ---------- pasted and dropped images ---------- */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
async function addImages(files) {
  for (const f of files) {
    if (!IMAGE_TYPES.includes(f.type)) {
      toast(`${f.name || 'That file'} is not a PNG, JPEG, GIF or WebP image`);
      continue;
    }
    if (f.size > 5 * 1024 * 1024) {
      toast(`${f.name || 'That image'} is over 5 MB`);
      continue;
    }
    if (ui.attachments.length >= 6) {
      toast('At most 6 images per message');
      break;
    }
    const data = await new Promise((ok, bad) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => bad(r.error);
      r.readAsDataURL(f);
    });
    ui.attachments.push({ data, name: f.name || 'pasted image', url: URL.createObjectURL(f) });
  }
  renderAttachments();
}
function renderAttachments() {
  const box = $('attach');
  box.hidden = !ui.attachments.length;
  box.innerHTML = ui.attachments.map((a, i) => `<span class="att"><img src="${a.url}" alt="${esc(a.name)}"><button data-unattach="${i}" title="Remove" aria-label="Remove ${esc(a.name)}">×</button></span>`).join('');
  $('send').classList.toggle('ready', !!($('input').value.trim() || ui.attachments.length));
}
// Announce text to screen readers. Polite waits its turn; assertive interrupts (approvals, errors).
function say(msg, assertive) {
  const el = $(assertive ? 'liveAssertive' : 'livePolite');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = String(msg); }, 30); // a changed node is what gets read
}
function toast(msg, kind) {
  let host = $('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  const bad = kind === 'error' || /^(could not|couldn.t|failed|error|can.t|cannot)\b/i.test(String(msg));
  el.className = 'toast' + (bad ? ' bad' : '');
  el.setAttribute('role', bad ? 'alert' : 'status');
  el.textContent = (bad ? 'Error: ' : '') + msg; // a word as well as colour
  host.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}
// Dialogs: the browser gives focus back when a modal closes, but only if it was ours to take.
// This makes it certain, and labels dialogs from their heading.
const dialogOpener = new WeakMap();
const nativeShowModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function showModalWithReturn() {
  if (!this.open) dialogOpener.set(this, document.activeElement);
  if (!this.hasAttribute('aria-modal')) this.setAttribute('aria-modal', 'true');
  if (!this.hasAttribute('aria-label') && !this.hasAttribute('aria-labelledby')) {
    const h = this.querySelector('h3, h2');
    if (h) {
      if (!h.id) h.id = `${this.id || 'dlg'}Heading`;
      this.setAttribute('aria-labelledby', h.id);
    }
  }
  return nativeShowModal.call(this);
};
document.addEventListener('close', (e) => {
  if (!(e.target instanceof HTMLDialogElement)) return;
  const back = dialogOpener.get(e.target);
  dialogOpener.delete(e.target);
  if (back && back.isConnected && typeof back.focus === 'function') back.focus();
}, true);
// Icon-only buttons added at run time still get a name from their title.
function labelIconButtons(root) {
  for (const b of (root || document).querySelectorAll('button[title]:not([aria-label]), a[title]:not([aria-label])')) {
    if (!/[A-Za-z0-9]/.test(b.textContent)) b.setAttribute('aria-label', b.title.replace(/\s*\(.*\)\s*$/, ''));
  }
}
new MutationObserver(() => labelIconButtons()).observe(document.body, { childList: true, subtree: true });
labelIconButtons();
function showMenu(x, y, s) {
  const m = $('ctxmenu');
  m.innerHTML = `
    <button data-act="open">Open</button>
    <button data-act="pin">${s.pinned ? 'Unpin' : 'Pin to top'}</button>
    <button data-act="rename">Rename…</button>
    <button data-act="fork" title="A new chat that starts from this conversation; this one is left as it is">Fork</button>
    <button data-act="export">Export as Markdown</button>
    <button data-act="tags">Tags…</button>
    <button data-act="archive">${s.archived ? 'Unarchive' : 'Archive'}</button>
    <button data-act="${s.status === 'closed' ? 'reopen' : 'close'}">${s.status === 'closed' ? 'Reopen' : 'Close session'}</button>
    <button data-act="delete">Delete…</button>`;
  m.style.left = `${Math.min(x, innerWidth - 180)}px`;
  m.style.top = `${Math.min(y, innerHeight - 300)}px`;
  m.hidden = false;
  m.onclick = async (e) => {
    const act = e.target.dataset.act;
    m.hidden = true;
    try {
      if (act === 'open') open(s.id);
      if (act === 'pin') await api(`sessions/${s.id}/patch`, { body: { pinned: !s.pinned } });
      if (act === 'rename') {
        const t = prompt('Session title', s.title);
        if (t) await api(`sessions/${s.id}/patch`, { body: { title: t } });
      }
      if (act === 'fork') await forkChat(s);
      if (act === 'export') exportChat(s);
      if (act === 'tags') await editTags(s);
      if (act === 'archive') await api(`sessions/${s.id}/patch`, { body: { archived: !s.archived } });
      if (act === 'close') await api(`sessions/${s.id}/patch`, { body: { status: 'closed' } });
      if (act === 'reopen') await api(`sessions/${s.id}/patch`, { body: { status: 'ready' } });
      if (act === 'delete' && confirm(`Delete “${s.title}” and its transcript? This cannot be undone.`)) await api(`sessions/${s.id}`, { method: 'DELETE' });
    } catch (err) {
      toast(err.message);
    }
  };
}

/* ---------- events ---------- */
function bind() {
  $('sessionList').addEventListener('click', (e) => {
    const g = e.target.closest('.group-head');
    if (g) {
      const k = g.dataset.group;
      const ck = k === 'archived' ? 'archived-open' : k;
      ui.collapsed.has(ck) ? ui.collapsed.delete(ck) : ui.collapsed.add(ck);
      localStorage.setItem('collapsed', JSON.stringify([...ui.collapsed]));
      return renderList();
    }
    const r = e.target.closest('.row');
    if (r) open(r.dataset.id);
  });
  $('sessionList').addEventListener('contextmenu', (e) => {
    const r = e.target.closest('.row');
    if (!r) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, ui.sessions.get(r.dataset.id));
  });
  // Copy button on a code block in an assistant reply.
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-md-copy]');
    if (!b) return;
    const code = b.closest('.md-code')?.querySelector('code');
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent);
      b.textContent = 'Copied';
    } catch {
      b.textContent = 'Copy failed';
    }
    setTimeout(() => { b.textContent = 'Copy'; }, 1500);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.ctxmenu')) $('ctxmenu').hidden = true;
  });
  $('tabs').addEventListener('click', (e) => {
    if (e.target.dataset.close) return closeTab(e.target.dataset.close);
    const t = e.target.closest('.tab');
    if (t) open(t.dataset.id);
  });
  $('tabs').addEventListener('auxclick', (e) => {
    const t = e.target.closest('.tab');
    if (t && e.button === 1) closeTab(t.dataset.id);
  });
  $('search').addEventListener('input', (e) => {
    ui.query = e.target.value.trim();
    renderList();
  });
  $('input').addEventListener('keydown', (e) => {
    if (slashKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  $('input').addEventListener('input', () => {
    $('send').classList.toggle('ready', !!($('input').value.trim() || ui.attachments.length));
    $('input').style.height = 'auto';
    $('input').style.height = Math.min($('input').scrollHeight, 200) + 'px';
    renderSlash();
  });
  $('input').addEventListener('blur', () => setTimeout(() => document.activeElement !== $('input') && hideSlash(), 150));
  $('send').onclick = send;
  $('input').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) {
      e.preventDefault();
      addImages(files);
    }
  });
  const composer = document.querySelector('.composer');
  composer.addEventListener('dragover', (e) => {
    if ([...e.dataTransfer.types].includes('Files')) {
      e.preventDefault();
      composer.classList.add('drop');
    }
  });
  composer.addEventListener('dragleave', () => composer.classList.remove('drop'));
  composer.addEventListener('drop', (e) => {
    composer.classList.remove('drop');
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    addImages([...e.dataTransfer.files]);
  });
  $('attachBtn').onclick = () => $('attachFile').click();
  $('attachFile').onchange = (e) => {
    addImages([...e.target.files]);
    e.target.value = '';
  };
  $('attach').addEventListener('click', (e) => {
    const i = e.target.dataset.unattach;
    if (i === undefined) return;
    URL.revokeObjectURL(ui.attachments[i].url);
    ui.attachments.splice(Number(i), 1);
    renderAttachments();
  });
  $('compact').onclick = () => ui.active && api(`sessions/${ui.active}/compact`, { body: {} }).catch((e) => toast(e.message));
  $('chatHead').addEventListener('click', (e) => {
    if (e.target.id === 'stopBtn') api(`sessions/${ui.active}/stop`, { body: {} });
    if (e.target.closest('#capsBtn')) openCaps(ui.sessions.get(ui.active));
    if (e.target.closest('#schedBtn')) openSchedule(ui.sessions.get(ui.active));
    const w = e.target.closest('[data-wt]');
    if (w && !w.disabled) worktreeAction(w.dataset.wt);
  });
  $('transcript').addEventListener('click', (e) => {
    if (e.target.closest('[data-show-earlier]')) return showEarlier();
    const ap = e.target.closest('[data-ap-act]');
    if (ap) return answerApproval(ap.dataset.apId, ap.dataset.apAct);
    const b = e.target.closest('[data-sg-act]');
    if (b) {
      b.closest('.sg-btns').querySelectorAll('button').forEach((x) => (x.disabled = true));
      return actSuggestion(b.dataset.sgId, b.dataset.sgAct);
    }
    const fl = e.target.closest('[data-file]');
    if (fl) {
      e.preventDefault();
      return openFile(fl.dataset.file);
    }
    const o = e.target.closest('[data-open]');
    if (o) {
      e.preventDefault();
      open(o.dataset.open);
    }
  });
  $('asked').addEventListener('click', (e) => {
    const j = e.target.closest('[data-jump]');
    if (j) revealItem(Number(j.dataset.jump));
    if (j) $('t' + j.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('minerBody').addEventListener('click', (e) => {
    if (e.target.classList.contains('mi-quote')) e.target.classList.toggle('open');
    if (e.target.dataset.mine !== undefined) mine();
  });
  $('minerCollapse').onclick = toggleMiner;
  $('minerShow').onclick = toggleMiner;
  if (localStorage.getItem('minerHidden')) toggleMiner();
  $('notifyChip').onclick = enableNotifications;
  $('mnav').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mpane]');
    if (b) setPane(b.dataset.mpane);
  });
  setPane(ui.active ? 'chat' : 'sessions');
  $('paletteOpen').onclick = openPalette;
  $('palInput').addEventListener('input', () => {
    pal.sel = 0;
    renderPalette();
  });
  $('palInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pal.sel = (pal.sel + (e.key === 'ArrowDown' ? 1 : -1) + pal.items.length) % Math.max(1, pal.items.length);
      renderPalette();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runPalette(pal.sel);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
    }
  });
  $('palList').addEventListener('click', (e) => {
    const it = e.target.closest('[data-pal]');
    if (it) runPalette(Number(it.dataset.pal));
  });
  $('palette').addEventListener('mousedown', (e) => {
    if (e.target === $('palette')) closePalette();
  });
  $('minerRefresh').onclick = mine;
  $('rail').addEventListener('click', async (e) => {
    const g = e.target.closest('[data-git]');
    if (g) return gitAction(g.dataset.git, g.dataset.path, g);
    const t = e.target.closest('[data-choice],[data-decline],[data-repo],[data-id]');
    if (!t) return;
    if (t.dataset.repo) {
      ui.expandedRepo = ui.expandedRepo === t.dataset.repo ? null : t.dataset.repo;
      return renderRail();
    }
    if (t.dataset.id) return open(t.dataset.id);
    const s = ui.sessions.get(t.dataset.choice || t.dataset.decline);
    const text = t.dataset.choice ? s.choice.sends : 'No, decline that. Do not go ahead.';
    try {
      await api(`sessions/${s.id}/message`, { body: { text } });
    } catch (err) {
      toast(err.message);
    }
  });
  document.querySelectorAll('.stab').forEach((b) =>
    b.addEventListener('click', () => {
      ui.pane = b.dataset.pane;
      document.querySelectorAll('.stab').forEach((x) => x.classList.toggle('active', x === b));
      $('sessionList').hidden = ui.pane !== 'sessions';
      $('fileList').hidden = ui.pane !== 'files';
      if (ui.pane === 'files') renderFiles();
    })
  );
  $('fileList').addEventListener('click', (e) => {
    const f = e.target.closest('.file');
    if (!f) return;
    if (f.dataset.dir) renderFiles(f.dataset.dir);
    else if (f.dataset.insert) {
      if (ui.active) openFile(f.dataset.insert);
      else mention(f.dataset.insert);
    }
  });

  $('importOpen').onclick = openImport;
  $('importSearch').addEventListener('input', renderImport);
  $('importList').addEventListener('change', (e) => {
    const id = e.target.dataset.imp;
    if (!id) return;
    e.target.checked ? imp.picked.add(id) : imp.picked.delete(id);
    renderImport();
  });
  $('importGo').onclick = runImport;
  document.querySelectorAll('[data-close-dialog]').forEach((b) => (b.onclick = () => b.closest('dialog').close()));
  $('commitSuggest').onclick = async () => {
    const b = $('commitSuggest');
    b.disabled = true;
    b.textContent = '✳ Writing…';
    $('commitError').textContent = '';
    try {
      const r = await api('git/message', { body: { path: $('commitForm').dataset.path } });
      $('commitMsg').value = r.message;
    } catch (e) {
      $('commitError').textContent = e.message;
    } finally {
      b.disabled = false;
      b.textContent = '✳ Write it for me';
    }
  };
  $('commitForm').addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    $('commitGo').disabled = true;
    try {
      const r = await commitWithScan($('commitForm').dataset.path, $('commitMsg').value);
      if (!r) return;
      $('commitDialog').close();
      toast(`Committed ${r.commit}`);
      refreshRepos();
      refreshWorktree(ui.sessions.get(ui.active));
    } catch (err) {
      $('commitError').textContent = err.message;
    } finally {
      $('commitGo').disabled = false;
    }
  });

  const dlg = $('newDialog');
  const newSession = () => {
    $('newForm').reset();
    $('newWorktree').checked = !!ui.settings.worktreeDefault;
    $('newError').textContent = '';
    dlg.showModal();
    loadRecentFolders();
  };
  $('newSession').onclick = newSession;
  window.openNewChat = newSession;
  $('emptyNew').onclick = newSession;
  $('newForm').addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    const f = new FormData($('newForm'));
    const body = Object.fromEntries([...f.entries()].filter(([, v]) => String(v).trim()));
    body.pinned = f.get('pinned') === 'on';
    body.worktree = f.get('worktree') === 'on';
    body.unattended = f.get('unattended') === 'on';
    try {
      Object.assign(body, newChatExtras(body));
      const s = await api('sessions', { body });
      ui.sessions.set(s.id, s);
      dlg.close();
      open(s.id);
    } catch (err) {
      $('newError').textContent = err.message;
    }
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      return $('palette').hidden ? openPalette() : closePalette();
    }
    if (e.ctrlKey && e.key === '`') {
      e.preventDefault();
      return toggleTerminal();
    }
    if (!$('palette').hidden) return; // the palette has its own keys
    if (document.querySelector('dialog[open]')) return; // Esc closes the dialog, nothing else
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      $('search').focus();
      $('search').select();
    } else if (mod && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newSession();
    } else if (mod && e.key.toLowerCase() === 'w' && ui.active) {
      e.preventDefault();
      closeTab(ui.active);
    } else if (e.key === 'Escape' && !dlg.open && !$('findBar').hidden) {
      closeFind(); // Esc closes the find bar before it ever stops a turn
    } else if (e.key === 'Escape' && !dlg.open) {
      const s = ui.sessions.get(ui.active);
      if (s && s.status === 'working') api(`sessions/${s.id}/stop`, { body: {} });
      $('ctxmenu').hidden = true;
    } else if (mod && /^[1-9]$/.test(e.key)) {
      const id = ui.openTabs[Number(e.key) - 1];
      if (id) {
        e.preventDefault();
        open(id);
      }
    }
  });
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('session', (e) => {
    const s = JSON.parse(e.data);
    const prev = ui.sessions.get(s.id);
    ui.sessions.set(s.id, s);
    if (ui.openWhenArrives === s.id) {
      ui.openWhenArrives = null;
      open(s.id);
    }
    if (prev && prev.status === 'working' && s.status !== 'working') {
      flushQueue(s);
      refreshRepos();
      refreshWorktree(s);
      if (s.id === ui.active) reloadPreview();
      refreshBudget();
      if ($('compareDialog').open && s.compare && s.compare.group === ui.compareGroup) openCompare(ui.compareGroup);
    }
    if ($('compareDialog').open && s.compare) renderCompare();
    // Rebuilding the transcript loses in-flight clicks, so only do it for the chat on screen.
    renderList();
    renderTabs();
    renderRail();
    if (s.id === ui.active) {
      renderChat();
      renderMiner();
    }
    try {
      onSession3(s, prev);
    } catch (x) {
      console.error(x);
    }
    try {
      notifyChange(prev, s);
    } catch {} // some browsers only allow notifications from a service worker
  });
  es.addEventListener('settings', (e) => {
    const d = JSON.parse(e.data);
    if (typeof refreshBudget === 'function') refreshBudget();
    $('machineName').textContent = d.machine;
    $('demoBadge').hidden = !d.demo;
    ui.settings = d.client;
    updateNotifyChip();
    applyTermSetting();
    renderList();
    if (window.settingsChanged) window.settingsChanged();
  });
  es.addEventListener('usage', (e) => renderUsage(JSON.parse(e.data)));
  es.addEventListener('prompts', (e) => {
    ui.prompts = JSON.parse(e.data);
    if ($('promptsDialog').open) renderPrompts();
  });
  es.addEventListener('term', (e) => termEvent(JSON.parse(e.data)));
  es.addEventListener('budget', (e) => {
    const d = JSON.parse(e.data);
    refreshBudget();
    if (d.type === 'forecast') return toast(`On pace for about ${usd(d.projected)} today, past your daily budget of ${usd(d.budget)}.`);
    const msg = `Today’s estimated spend (${usd(d.spent)}) passed your daily budget of ${usd(d.budget)}.${ui.settings.dailyBudgetStop ? ' New turns are paused until tomorrow or until you raise the budget.' : ''}`;
    toast(msg);
    try {
      if (canNotify() && Notification.permission === 'granted') new Notification('Daily budget reached', { body: msg });
    } catch {}
  });
  // Demo mode was switched: new sample chats need a fresh page; removed ones only the repositories.
  es.addEventListener('demo', (e) => {
    if (JSON.parse(e.data).seeded) return location.reload();
    refreshRepos();
  });
  es.addEventListener('removed', (e) => {
    const gone = JSON.parse(e.data).id;
    ui.sessions.delete(gone);
    Drafts.remove(gone);
    if (ui.draftId === gone) ui.draftId = null; // do not write the box back under a deleted chat
    render();
    if (term.open) loadTerm();
  });
  es.onopen = () => {
    $('machineName').parentElement.querySelector('.dot-green').style.background = '';
    if (ui.esDropped) termReconnected();
    ui.esDropped = false;
  };
  es.onerror = () => {
    ui.esDropped = true;
    $('machineName').parentElement.querySelector('.dot-green').style.background = 'var(--danger)';
  };
}

async function refreshRepos() {
  ui.repos = await api('repos').catch(() => ui.repos);
  renderRail();
}

function tick() {
  const now = Date.now();
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  document.querySelectorAll('[data-since]').forEach((el) => (el.textContent = dur(now - Number(el.dataset.since))));
}

async function init() {
  const st = await api('state');
  ui.machine = st.machine;
  ui.build = st.build;
  $('machineName').textContent = st.machine;
  $('demoBadge').hidden = !st.demo;
  if (st.settings) ui.settings = st.settings;
  updateNotifyChip();
  applyTermSetting();
  ui.authEnabled = !!st.authEnabled;
  ui.prompts = st.prompts || [];
  renderUsage(st.usage);
  st.sessions.forEach((s) => ui.sessions.set(s.id, s));
  const saved = JSON.parse(localStorage.getItem('tabs') || 'null');
  ui.openTabs = (saved ? saved.openTabs : st.openTabs).filter((id) => ui.sessions.has(id));
  ui.active = saved ? saved.active : st.activeTab;
  if (!ui.sessions.has(ui.active)) ui.active = ui.openTabs[0] || null;
  ui.stick = true;
  Drafts.prune(new Set(ui.sessions.keys()));
  bind();
  $('input').addEventListener('input', saveDraft);
  render();
  connect();
  refreshRepos();
  refreshWorktree(ui.sessions.get(ui.active));
  if (typeof window.afterInit === 'function') window.afterInit();
  tick();
  setInterval(tick, 1000);
  setInterval(renderList, 60_000); // regroup as sessions go stale
  setInterval(refreshRepos, 30_000);
}

init().catch((e) => {
  document.body.innerHTML = `<p style="padding:20px;color:var(--danger)">Could not reach the IDE server: ${esc(e.message)}</p>`;
});
