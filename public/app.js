'use strict';
/* Claude Code IDE — client. Vanilla JS, talks to server.js over fetch + SSE. */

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
  settings: { staleHours: 6, closedHours: 24, demo: false },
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
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/* ---------- grouping ---------- */
function groupOf(s, now = Date.now()) {
  if (s.status === 'closed') return now - (s.closedAt || s.lastActivity) < ui.settings.closedHours * 3600e3 ? 'closed' : null;
  if (s.pinned) return 'pinned';
  if (s.status === 'working') return 'active';
  if (s.status === 'waiting' && now - s.lastActivity < 24 * 3600e3) return 'waiting';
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
];
function matches(s) {
  if (!ui.query) return true;
  const q = ui.query.toLowerCase();
  if (s.title.toLowerCase().includes(q) || s.repo.toLowerCase().includes(q)) return true;
  return s.transcript.some((t) => (t.text || '').toLowerCase().includes(q));
}
function subline(s) {
  if (s.status === 'working') return `<span class="spinner"></span>${esc(s.repo)} · working`;
  if (s.status === 'waiting') return `${esc(s.repo)} · waiting on you${s.questions ? ` · ${s.questions} question${s.questions === 1 ? '' : 's'}` : ''}`;
  if (s.status === 'closed') return `${esc(s.repo)} · closed`;
  return `${esc(s.repo)} · ready`;
}

/* ---------- render: sessions list ---------- */
function renderList() {
  const now = Date.now();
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
      const c = ui.collapsed.has(key) && !ui.query;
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
    <div class="meta"><div class="name">${highlight(s.title)}</div><div class="sub">${subline(s)}</div></div>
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
  if (!s) {
    $('chatHead').innerHTML = '';
    $('asked').hidden = true;
    $('transcript').innerHTML = '';
    $('ctxLabel').textContent = '';
    $('ctxFill').style.width = '0';
    document.title = $('windowTitle').textContent = `Claude Code IDE — Build ${ui.build}`;
    return;
  }
  const pct = Math.round((s.context.used / s.context.total) * 100);
  const working = s.status === 'working';
  document.title = `${s.status === 'waiting' ? '● ' : ''}${s.title} — Claude Code IDE`;
  $('windowTitle').textContent = `Claude Code IDE — Build ${ui.build} · ${s.title}`;
  $('chatHead').innerHTML = `
    <div class="chat-title"><span>${esc(s.icon)}</span><span class="grow">${num(s)}: ${esc(s.title)} · ${esc(s.repo)}</span>
      ${working ? '<button class="stop-btn" id="stopBtn">Stop esc</button>' : ''}</div>
    <div class="chat-meta">${esc(s.repo)} · session ${num(s)}${s.model ? ' · ' + esc(s.model) : ''}</div>
    <div class="chat-meta">Context: ${pct}% (${kTok(s.context.used)}/${kTok(s.context.total)}) &nbsp; Cache: ${kTok(s.context.cacheReused || 0)} reused · ${kSmall(s.context.fresh || 0)} new · ${kSmall(s.context.out || 0)} out &nbsp; ${working ? 'Active now · cache warm' : 'Idle ' + dur(Date.now() - s.lastActivity)}${s.cost ? ` · est. $${s.cost.toFixed(2)}` : ''}</div>`;

  const users = s.transcript.map((t, i) => [t, i]).filter(([t]) => t.kind === 'user');
  const last = users[users.length - 1];
  $('asked').hidden = !last;
  if (last) $('asked').innerHTML = `<div class="lbl">YOU ASKED<span>${clock(last[0].at)}</span></div><div class="txt">${esc(last[0].text)}</div><button class="jump" data-jump="${last[1]}" title="Jump to it">↑</button>`;

  const box = $('transcript');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const openMore = new Set([...box.querySelectorAll('.sg[data-sg] .sg-more[open]')].map((d) => d.closest('.sg').dataset.sg));
  box.innerHTML = s.transcript.map(item).join('');
  openMore.forEach((id) => box.querySelector(`.sg[data-sg="${id}"] .sg-more`)?.setAttribute('open', ''));
  if (atBottom || ui.stick) box.scrollTop = box.scrollHeight;
  ui.stick = false;

  $('ctxFill').style.width = `${Math.max(pct, 1)}%`;
  $('ctxFill').className = `ctx-fill ${pct > 80 ? 'hot' : pct > 50 ? 'warn' : ''}`;
  $('ctxLabel').textContent = `Context ${pct}% (${kTok(s.context.used)}/${kTok(s.context.total)})`;
  $('input').placeholder = working ? 'Claude is working. Type and press Return any time; it reads it next.' : `Message ${num(s)}: ${s.title}`;
}
function item(t, i) {
  switch (t.kind) {
    case 'user':
      return `<div class="t-user" id="t${i}">${md(t.text)}<div class="at">${clock(t.at)}</div></div>`;
    case 'assistant':
      return `<div class="t-assistant">${md(t.text)}</div>`;
    case 'steps':
      return `<details class="t-steps" ${t.live ? 'open' : ''}><summary><span class="chev">⌄</span><span class="ok">${t.live ? '…' : '✓'}</span>${t.items.length} step${t.items.length === 1 ? '' : 's'} · ${esc(t.label)} · ${clock(t.at)}</summary><ul>${t.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`;
    case 'hooks':
      return `<details class="t-steps"><summary><span class="chev">⌄</span><span class="ok">✓</span>${t.count} hook${t.count === 1 ? '' : 's'} · ${esc(t.names.join(', '))}${t.at ? ' · ' + clock(t.at) : ''}</summary><ul><li>Show ${t.count} hooks</li>${t.names.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></details>`;
    case 'diff': {
      const lines = t.lines.map((l) => `<span class="${l.sign === '+' ? 'add' : 'del'}">${l.sign}  ${esc(l.text)}</span>`).join('');
      return `<div class="t-diff"><span class="file">Changed <a href="#" data-file="${esc(t.file)}">${esc(t.file)}</a> ⧉</span><pre>${lines}</pre>${t.hooks ? `<div class="more">Show ${t.hooks} hooks</div>` : ''}</div>`;
    }
    case 'warning':
      return `<div class="t-warning"><b>⚠ ${esc(t.title)}</b>${t.sub ? `<div>${esc(t.sub)}</div>` : ''}</div>`;
    case 'note':
      return `<div class="t-note">${esc(t.text)}</div>`;
    case 'thinking':
      return `<div class="t-thinking"><i></i>Thinking</div>`;
    case 'suggestion':
      return suggestionCard(t);
    default:
      return '';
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
    ? running.map((r) => `<div class="run-item" data-id="${r.id}"><span class="spinner" style="width:10px;height:10px;border:2px solid #34353c;border-top-color:#e8833a;border-radius:50%;animation:spin .8s linear infinite"></span>${esc(r.icon)} ${esc(r.title)}</div>`).join('')
    : '<div class="rail-sub">Nothing running in the background</div>';
  html += `<div class="rail-head">⌄ ✅ Shipped · ${ui.repos.reduce((n, r) => n + (r.pushed ? 1 : 0), 0)} · ${ui.repos.length} repos</div>`;
  html += ui.repos
    .map((r) => {
      const open = ui.expandedRepo === r.name;
      const shown = open ? r.uncommitted : r.uncommitted.slice(0, 5);
      return `<div class="repo"><div class="repo-top"><b>${esc(r.name)}</b><span class="build">Build ${r.build}</span></div>
        <div class="sum">${esc(r.summary)}</div>
        <div class="commit ${r.pushed ? '' : 'unpushed'}">Last commit ${clock(r.lastCommit)}, ${r.pushed ? 'pushed' : 'not pushed'}</div>
        ${r.uncommitted.length ? `<div class="unc">${r.uncommitted.length} uncommitted file${r.uncommitted.length === 1 ? '' : 's'}:</div><ul>${shown.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>${r.uncommitted.length > 5 ? `<div class="and" data-repo="${esc(r.name)}">${open ? 'Show less' : `and ${r.uncommitted.length - 5} more`}</div>` : ''}` : ''}
      </div>`;
    })
    .join('');
  $('rail').innerHTML = html;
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
function render() {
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
  if (!ui.openTabs.includes(id)) ui.openTabs.push(id);
  ui.active = id;
  ui.stick = true;
  saveTabs();
  render();
  if (ui.pane === 'files') renderFiles();
  $('input').focus();
}
function closeTab(id) {
  const i = ui.openTabs.indexOf(id);
  ui.openTabs.splice(i, 1);
  if (ui.active === id) ui.active = ui.openTabs[Math.min(i, ui.openTabs.length - 1)] || null;
  saveTabs();
  render();
}
async function send() {
  const text = $('input').value.trim();
  const s = ui.sessions.get(ui.active);
  if (!text || !s) return;
  if (s.status === 'working') {
    // Queue: delivered as soon as the current turn ends.
    (ui.queue ||= {})[s.id] = [...(ui.queue[s.id] || []), text];
    $('input').value = '';
    toast(`Queued for ${num(s)}; sent when Claude finishes.`);
    return;
  }
  $('input').value = '';
  ui.stick = true;
  try {
    await api(`sessions/${s.id}/message`, { body: { text } });
  } catch (e) {
    toast(e.message);
    $('input').value = text;
  }
}
function flushQueue(s) {
  const q = ui.queue && ui.queue[s.id];
  if (s.status !== 'working' && q && q.length) {
    const text = q.join('\n\n');
    delete ui.queue[s.id];
    api(`sessions/${s.id}/message`, { body: { text } }).catch((e) => toast(e.message));
  }
}
function toast(msg) {
  const el = document.createElement('div');
  el.textContent = msg;
  el.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:#2a2b31;border:1px solid #44454d;padding:8px 14px;border-radius:6px;z-index:20';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}
function showMenu(x, y, s) {
  const m = $('ctxmenu');
  m.innerHTML = `
    <button data-act="open">Open</button>
    <button data-act="pin">${s.pinned ? 'Unpin' : 'Pin to top'}</button>
    <button data-act="rename">Rename…</button>
    <button data-act="${s.status === 'closed' ? 'reopen' : 'close'}">${s.status === 'closed' ? 'Reopen' : 'Close session'}</button>
    <button data-act="delete">Delete…</button>`;
  m.style.left = `${Math.min(x, innerWidth - 180)}px`;
  m.style.top = `${Math.min(y, innerHeight - 180)}px`;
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
      ui.collapsed.has(k) ? ui.collapsed.delete(k) : ui.collapsed.add(k);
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
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  $('input').addEventListener('input', () => {
    $('send').classList.toggle('ready', !!$('input').value.trim());
    $('input').style.height = 'auto';
    $('input').style.height = Math.min($('input').scrollHeight, 200) + 'px';
  });
  $('send').onclick = send;
  $('compact').onclick = () => ui.active && api(`sessions/${ui.active}/compact`, { body: {} }).catch((e) => toast(e.message));
  $('chatHead').addEventListener('click', (e) => e.target.id === 'stopBtn' && api(`sessions/${ui.active}/stop`, { body: {} }));
  $('transcript').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sg-act]');
    if (b) {
      b.closest('.sg-btns').querySelectorAll('button').forEach((x) => (x.disabled = true));
      return actSuggestion(b.dataset.sgId, b.dataset.sgAct);
    }
    const o = e.target.closest('[data-open]');
    if (o) {
      e.preventDefault();
      open(o.dataset.open);
    }
  });
  $('asked').addEventListener('click', (e) => {
    const j = e.target.closest('[data-jump]');
    if (j) $('t' + j.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('minerBody').addEventListener('click', (e) => {
    if (e.target.classList.contains('mi-quote')) e.target.classList.toggle('open');
    if (e.target.dataset.mine !== undefined) mine();
  });
  $('minerCollapse').onclick = () => document.querySelector('.ide').classList.add('miner-hidden');
  $('minerRefresh').onclick = mine;
  $('rail').addEventListener('click', async (e) => {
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
      $('input').value += ($('input').value ? ' ' : '') + '@' + f.dataset.insert;
      $('input').focus();
    }
  });

  const dlg = $('newDialog');
  const newSession = () => {
    $('newForm').reset();
    $('newError').textContent = '';
    dlg.showModal();
  };
  $('newSession').onclick = newSession;
  $('emptyNew').onclick = newSession;
  $('newForm').addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    const f = new FormData($('newForm'));
    const body = Object.fromEntries([...f.entries()].filter(([, v]) => String(v).trim()));
    body.pinned = f.get('pinned') === 'on';
    try {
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
    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      $('search').focus();
      $('search').select();
    } else if (mod && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newSession();
    } else if (mod && e.key.toLowerCase() === 'w' && ui.active) {
      e.preventDefault();
      closeTab(ui.active);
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
    if (prev && prev.status === 'working' && s.status !== 'working') {
      flushQueue(s);
      refreshRepos();
    }
    // Rebuilding the transcript loses in-flight clicks, so only do it for the chat on screen.
    renderList();
    renderTabs();
    renderRail();
    if (s.id === ui.active) {
      renderChat();
      renderMiner();
    }
  });
  es.addEventListener('settings', (e) => {
    const d = JSON.parse(e.data);
    $('machineName').textContent = d.machine;
    $('demoBadge').hidden = !d.demo;
    ui.settings = d.client;
    renderList();
    if (window.settingsChanged) window.settingsChanged();
  });
  es.addEventListener('removed', (e) => {
    ui.sessions.delete(JSON.parse(e.data).id);
    render();
  });
  es.onopen = () => $('machineName').parentElement.querySelector('.dot-green').style.background = '';
  es.onerror = () => ($('machineName').parentElement.querySelector('.dot-green').style.background = '#e25c4b');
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
  st.sessions.forEach((s) => ui.sessions.set(s.id, s));
  const saved = JSON.parse(localStorage.getItem('tabs') || 'null');
  ui.openTabs = (saved ? saved.openTabs : st.openTabs).filter((id) => ui.sessions.has(id));
  ui.active = saved ? saved.active : st.activeTab;
  if (!ui.sessions.has(ui.active)) ui.active = ui.openTabs[0] || null;
  ui.stick = true;
  bind();
  render();
  connect();
  refreshRepos();
  tick();
  setInterval(tick, 1000);
  setInterval(renderList, 60_000); // regroup as sessions go stale
  setInterval(refreshRepos, 30_000);
}

init().catch((e) => {
  document.body.innerHTML = `<p style="padding:20px;color:#e25c4b">Could not reach the IDE server: ${esc(e.message)}</p>`;
});
