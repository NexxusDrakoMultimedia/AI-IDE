'use strict';
/* Rewind, change review, mode and model switcher, to-dos, subagent cards, compare, preview,
   Claude Code files, spend history, tags, archive and find in chat. Shares app.js globals. */

// claude-opus-5-5 → Opus 5.5; anything else is shown as given.
const shortModel = (m) => {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(String(m || ''));
  return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? '.' + x[3] : ''}` : String(m || '');
};
const usd = (n) => (!n ? '$0' : n >= 100 ? `$${n.toFixed(0)}` : n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
const msText = (ms) => (!ms ? '–' : ms < 60e3 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60e3)}m ${String(Math.round((ms % 60e3) / 1000)).padStart(2, '0')}s`);

/* ---------- chat header extras ---------- */
function headExtras(s) {
  const b = [];
  if (s.baseSnapshot) b.push(`<button class="head-btn" id="reviewBtn" title="Every change this chat made, with revert">± Review</button>`);
  if (s.compare) b.push(`<button class="head-btn" id="compareBtn" title="Compare the chats that got the same message">⚖ Compare</button>`);
  if ((s.previewPorts || []).length) b.push(`<button class="head-btn" id="previewBtn" title="Preview the dev server">▶ :${s.previewPorts[0]}</button>`);
  b.push(...headExtras3(s));
  b.push(`<button class="head-btn" id="findBtn" title="Find in this chat (⌘⇧F)">⌕</button>`);
  return b.join('');
}

/* ---------- mode, model and effort for this chat ---------- */
const MODE_LABELS = { default: 'Ask every time', acceptEdits: 'Accept edits', plan: 'Plan first', dontAsk: 'Don’t ask', bypassPermissions: 'Bypass permissions' };
function renderComposerBar(s) {
  const bar = $('cbar');
  bar.hidden = !s;
  if (!s) return;
  const p = s.prefs || {};
  const st = ui.settings;
  const modeNow = p.mode || (s.sessionPerms && s.sessionPerms.mode) || '';
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  const models = [...new Set([...(st.models || []), ...(p.model ? [p.model] : [])])];
  const sig = JSON.stringify([s.id, modeNow, p.model, p.effort, st.permissionMode, st.chatModel, st.chatEffort, s.status === 'working', s.liveMode]);
  if (bar.dataset.sig === sig) return; // keep an open select open
  bar.dataset.sig = sig;
  bar.innerHTML = `
    <label title="What Claude may do without asking, for this chat">
      <select id="modeSel">${opt('', `Mode: default (${MODE_LABELS[st.permissionMode] || st.permissionMode})`, modeNow)}${['default', 'acceptEdits', 'plan', 'dontAsk'].map((m) => opt(m, MODE_LABELS[m], modeNow)).join('')}${modeNow === 'bypassPermissions' ? opt('bypassPermissions', MODE_LABELS.bypassPermissions, modeNow) : ''}</select></label>
    <label title="Model for this chat"><select id="modelSel">${opt('', `Model: ${st.chatModel ? shortModel(st.chatModel) : 'default'}`, p.model || '')}${models.map((m) => opt(m, shortModel(m), p.model || '')).join('')}<option value="__other">Other…</option></select></label>
    <label title="How hard Claude thinks"><select id="effortSel">${opt('', `Effort: ${st.chatEffort || 'default'}`, p.effort || '')}${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => opt(e, e, p.effort || '')).join('')}</select></label>
    ${modeNow === 'plan' ? '<span class="plan-badge" title="Claude will propose a plan and wait for your approval before changing anything">Plan first</span>' : ''}
    ${s.status === 'working' ? '<span class="muted cbar-note">Changes apply from the next turn</span>' : ''}`;
}
async function setPref(key, value) {
  const s = ui.sessions.get(ui.active);
  if (!s) return;
  if (value === '__other') {
    value = prompt('Model name or alias (for example claude-opus-5-5, sonnet)', (s.prefs && s.prefs.model) || '');
    if (value === null) {
      $('cbar').dataset.sig = ''; // repaint, so the select stops showing "Other…"
      return renderComposerBar(s);
    }
  }
  try {
    await api(`sessions/${s.id}/prefs`, { body: { [key]: value } });
  } catch (e) {
    toast(e.message);
    $('cbar').dataset.sig = '';
    renderComposerBar(s);
  }
}

/* ---------- to-do list ---------- */
function renderTodos(s) {
  const el = $('todos');
  const list = (s && s.todos) || [];
  el.hidden = !list.length;
  if (!list.length) return;
  const done = list.filter((t) => t.status === 'completed').length;
  const now = list.find((t) => t.status === 'in_progress');
  const open = localStorage.getItem('todosOpen') !== '0';
  el.innerHTML = `<div class="todo-head" data-todo-toggle><span class="chev">${open ? '⌄' : '›'}</span><b>To-do</b><span class="todo-count">${done}/${list.length}</span>
      <i class="todo-bar"><b style="width:${(done / list.length) * 100}%"></b></i>${now ? `<span class="todo-now">${esc(now.activeForm || now.content)}</span>` : done === list.length ? '<span class="todo-now">All done</span>' : ''}</div>
    ${open ? `<ul class="todo-list">${list.map((t) => `<li class="${t.status}"><span>${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'}</span>${esc(t.content)}</li>`).join('')}</ul>` : ''}`;
}

/* ---------- subagent cards ---------- */
function agentCard(t) {
  const icon = { running: '<span class="spinner"></span>', done: '✓', failed: '✕', stopped: '■' }[t.status] || '•';
  const meta = [t.type, t.toolUses ? `${t.toolUses} tool use${t.toolUses === 1 ? '' : 's'}` : '', t.tokens ? `${kTok(t.tokens)} tokens` : '', t.ms ? msText(t.ms) : ''].filter(Boolean).join(' · ');
  const result = t.summary || t.text;
  return `<details class="t-agent ${t.status}" ${t.status === 'running' ? 'open' : ''} data-agent="${esc(t.id)}">
    <summary><span class="ag-ico">${icon}</span><b>${esc(t.description)}</b><span class="muted">${esc(meta)}</span>${t.activity ? `<span class="ag-act">${esc(t.activity)}</span>` : ''}</summary>
    <div class="ag-body">
      <details class="ag-prompt"><summary>Task given</summary><pre>${esc(t.prompt)}</pre></details>
      ${t.steps.length ? `<ul>${t.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="muted">No tool calls yet.</p>'}
      ${result ? `<div class="ag-result"><span class="lbl">${t.status === 'running' ? 'Latest' : 'Result'}</span>${md(result)}</div>` : ''}
    </div></details>`;
}

/* ---------- rewind ---------- */
function rewindButton(t) {
  const s = ui.sessions.get(ui.active);
  if (!s || !t.id || t.steer || s.status === 'working' || s.demo) return '';
  return `<button class="t-rewind" data-rewind="${esc(t.id)}" title="Rewind to before this message">↶ Rewind</button>`;
}
function openRewind(itemId) {
  const s = ui.sessions.get(ui.active);
  const t = s && s.transcript.find((x) => x.id === itemId);
  if (!t) return;
  ui.rewinding = itemId;
  const later = s.transcript.slice(s.transcript.indexOf(t)).filter((x) => x.kind === 'user').length;
  $('rewindQuote').textContent = t.text || '(image)';
  $('rewindInfo').textContent = `This message and ${later - 1 ? `the ${later - 1} after it` : 'Claude’s reply to it'} go away. ${t.snapshot ? `Files can go back to how they were at ${clock(t.snapshot.at)}.` : t.snapshotSkipped ? `Files can’t be rewound: no snapshot (${t.snapshotSkipped}).` : 'Files can’t be rewound: no snapshot was taken before this message.'}`;
  $('rewindBoth').disabled = $('rewindFiles').disabled = !t.snapshot;
  $('rewindError').textContent = '';
  $('rewindFilesList').innerHTML = '';
  $('rewindDialog').showModal();
  if (t.snapshot) loadRewindPreview(s.id, itemId);
}
// Which files rewinding would put back or delete, before anything changes.
async function loadRewindPreview(sid, itemId) {
  const box = $('rewindFilesList');
  box.innerHTML = '<p class="muted">Checking which files would change…</p>';
  try {
    const p = await api(`sessions/${sid}/rewind-preview?itemId=${encodeURIComponent(itemId)}`);
    if (ui.rewinding !== itemId) return;
    const list = (title, paths, cls) =>
      paths.length ? `<details ${paths.length <= 8 ? 'open' : ''}><summary>${title} (${paths.length})</summary><ul class="${cls}">${paths.slice(0, 200).map((f) => `<li>${esc(f)}</li>`).join('')}${paths.length > 200 ? `<li class="muted">and ${paths.length - 200} more</li>` : ''}</ul></details>` : '';
    let html = list('Put back as they were', p.restored || [], 'rw-back') + list('Deleted (made since then)', p.removed || [], 'rw-del');
    if (!html) html = '<p class="muted">No files differ from then, in this chat’s folder.</p>';
    if (p.movedFrom) html += `<p class="muted">The branch also moves back from ${esc(p.movedFrom.slice(0, 7))} (the commits stay in the reflog).</p>`;
    if (p.busy) {
      html += `<p class="form-error">${esc(p.busy)}. Rewinding files is blocked until it finishes.</p>`;
      $('rewindBoth').disabled = $('rewindFiles').disabled = true;
    }
    box.innerHTML = html;
  } catch (e) {
    if (ui.rewinding !== itemId) return;
    box.innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    $('rewindBoth').disabled = $('rewindFiles').disabled = true;
  }
}
async function doRewind(files, conversation) {
  const s = ui.sessions.get(ui.active);
  const btns = $('rewindDialog').querySelectorAll('button');
  btns.forEach((b) => (b.disabled = true));
  try {
    const r = await api(`sessions/${s.id}/rewind`, { body: { itemId: ui.rewinding, files, conversation } });
    $('rewindDialog').close();
    if (conversation && r.text && !$('input').value.trim()) {
      $('input').value = r.text; // ready to edit and send again
      $('input').dispatchEvent(new Event('input'));
      $('input').focus();
    }
    toast(conversation ? 'Rewound. Your message is back in the box.' : 'Files rewound');
    refreshRepos();
  } catch (e) {
    $('rewindError').textContent = e.message;
  } finally {
    btns.forEach((b) => (b.disabled = false));
    const t = s.transcript.find((x) => x.id === ui.rewinding);
    if (t && !t.snapshot) $('rewindBoth').disabled = $('rewindFiles').disabled = true;
  }
}

/* ---------- review every change ---------- */
const rv = { since: 'base', data: null, file: null };
async function openReview(since) {
  const s = ui.sessions.get(ui.active);
  if (!s) return;
  if (rv.session !== s.id) rv.since = 'base';
  rv.since = since || rv.since || 'base';
  rv.session = s.id;
  if (!$('reviewDialog').open) $('reviewDialog').showModal();
  if (!rv.data || rv.data.session !== s.id) $('reviewHead').innerHTML = '';
  $('reviewBody').innerHTML = '<p class="muted">Reading changes…</p>';
  try {
    rv.data = await api(`sessions/${s.id}/changes?since=${encodeURIComponent(rv.since)}`);
  } catch (e) {
    rv.data = null;
    $('reviewHead').innerHTML = '';
    $('reviewBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    return;
  }
  rv.data.session = s.id;
  if (!rv.data.files.some((f) => f.path === rv.file)) rv.file = rv.data.files[0] ? rv.data.files[0].path : null;
  renderReview();
}
function renderReview() {
  const d = rv.data;
  const sel = `<select id="reviewSince"><option value="base" ${rv.since === 'base' ? 'selected' : ''}>Since this chat started</option>${d.points.map((p) => `<option value="${esc(p.id)}" ${rv.since === p.id ? 'selected' : ''}>Since before “${esc(p.text)}” · ${clock(p.at)}</option>`).join('')}</select>`;
  const add = d.files.reduce((n, f) => n + f.add, 0);
  const del = d.files.reduce((n, f) => n + f.del, 0);
  $('reviewHead').innerHTML = `${sel}<span class="muted">${d.files.length} file${d.files.length === 1 ? '' : 's'} · <span class="add-t">+${add}</span> <span class="del-t">−${del}</span> · includes your own edits and uncommitted work</span>`;
  if (!d.files.length) {
    $('reviewBody').innerHTML = '<p class="muted">No changes since then.</p>';
    return;
  }
  const f = d.files.find((x) => x.path === rv.file) || d.files[0];
  const files = d.files
    .map((x) => `<div class="rv-file ${x.path === f.path ? 'sel' : ''}" data-rv-file="${esc(x.path)}"><span class="rv-st rv-${x.status}">${{ added: 'A', deleted: 'D', renamed: 'R', modified: 'M' }[x.status]}</span><span class="rv-name" title="${esc(x.path)}">${esc(x.path)}</span><span class="add-t">+${x.add}</span><span class="del-t">−${x.del}</span></div>`)
    .join('');
  const hunks = f.binary
    ? '<p class="muted">Binary file.</p>'
    : f.hunks
        .map((h, i) => `<div class="rv-hunk"><div class="rv-hh"><code>${esc(h.header)}</code>${f.status === 'renamed' ? '' : `<button class="wt-btn" data-rv-hunk="${i}">Revert this change</button>`}</div><pre>${h.lines
          .map((l) => `<span class="${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx'}">${esc(l)}</span>`)
          .join('')}</pre></div>`)
        .join('');
  $('reviewBody').innerHTML = `<div class="rv-files">${files}</div><div class="rv-diff"><div class="rv-fh"><b>${esc(f.path)}</b>${f.oldPath && f.oldPath !== f.path ? `<span class="muted"> from ${esc(f.oldPath)}</span>` : ''}<span class="spacer"></span>
      <button class="wt-btn" data-rv-open="${esc(f.path)}" ${f.status === 'deleted' ? 'disabled' : ''}>Open</button><button class="wt-btn danger" data-rv-revert="${esc(f.path)}">Revert file</button></div>${hunks}</div>`;
}
async function reviewRevert(file, hunk) {
  const s = ui.sessions.get(rv.session);
  const what = hunk === undefined ? `every change to ${file} since then${(rv.data.files.find((x) => x.path === file) || {}).status === 'added' ? ' (it is a new file, so it is deleted)' : ''}` : 'this change';
  if (!confirm(`Revert ${what}? Your editor or Claude’s later edits to it are undone too.`)) return;
  const f = rv.data.files.find((x) => x.path === file);
  try {
    await api(`sessions/${s.id}/revert`, { body: { since: rv.since, file, hunk, header: hunk === undefined ? undefined : f.hunks[hunk].header } });
    toast('Reverted');
    refreshRepos();
  } catch (e) {
    toast(e.message);
  }
  openReview(rv.since);
}

/* ---------- compare models ---------- */
function openCompareStart() {
  const st = ui.settings;
  const s = ui.sessions.get(ui.active);
  $('cmpText').value = $('input').value;
  $('cmpCwd').value = s ? (s.worktree ? s.worktree.base : s.cwd) : '';
  $('cmpModels').innerHTML = (st.models || []).map((m, i) => `<label class="check"><input type="checkbox" value="${esc(m)}" ${i < 2 ? 'checked' : ''}> ${esc(shortModel(m))}</label>`).join('') + '<label>Other model <input id="cmpOther" placeholder="optional, e.g. sonnet"></label>';
  $('cmpError').textContent = '';
  $('compareStartDialog').showModal();
}
async function startCompare() {
  const models = [...$('cmpModels').querySelectorAll('input[type=checkbox]:checked')].map((x) => x.value);
  if ($('cmpOther').value.trim()) models.push($('cmpOther').value.trim());
  $('cmpGo').disabled = true;
  try {
    const r = await api('compare', { body: { text: $('cmpText').value, cwd: $('cmpCwd').value.trim() || undefined, models } });
    $('compareStartDialog').close();
    ui.compareGroup = r.group;
    ui.openWhenArrives = r.ids[0];
    setTimeout(() => openCompare(r.group), 300);
  } catch (e) {
    $('cmpError').textContent = e.message;
  } finally {
    $('cmpGo').disabled = false;
  }
}
async function openCompare(group) {
  ui.compareGroup = group;
  if (!$('compareDialog').open) $('compareDialog').showModal();
  renderCompare();
  try {
    const r = await api(`compare/${group}`);
    ui.compareStats = Object.fromEntries(r.chats.map((c) => [c.id, c.stat]));
  } catch {}
  renderCompare();
}
function renderCompare() {
  const chats = [...ui.sessions.values()].filter((s) => s.compare && s.compare.group === ui.compareGroup).sort((a, b) => a.number - b.number);
  if (!chats.length) return ($('compareBody').innerHTML = '<p class="muted">These chats were deleted.</p>');
  const stats = ui.compareStats || {};
  $('compareMsg').textContent = chats[0].compare.text;
  $('compareBody').innerHTML = `<table class="cmp"><thead><tr><th>Model</th><th>Status</th><th>Time</th><th>Est. cost</th><th>Changes</th><th></th></tr></thead><tbody>${chats
    .map((s) => {
      const st = stats[s.id];
      const live = s.status === 'working' && s.turnStartedAt ? Date.now() - s.turnStartedAt : 0;
      const wt = s.worktree && !s.worktree.removed;
      return `<tr><td><b>${esc(shortModel(s.compare.model))}</b><div class="muted">${num(s)}</div></td><td>${s.needsApproval ? '🔐 needs approval' : s.status === 'working' ? '<span class="spinner"></span> working' : s.status === 'waiting' ? 'waiting on you' : s.status}</td>
        <td>${live ? msText(live) + '…' : msText(s.totalTurnMs)}</td><td>${s.cost ? usd(s.cost) : '–'}</td>
        <td>${st ? `${st.files} file${st.files === 1 ? '' : 's'} <span class="add-t">+${st.add}</span> <span class="del-t">−${st.del}</span>` : '–'}${!s.baseSnapshot ? '<div class="muted small">Snapshots are off</div>' : ''}</td>
        <td class="cmp-btns"><button class="wt-btn" data-cmp-open="${s.id}">Open</button><button class="wt-btn" data-cmp-review="${s.id}" ${s.baseSnapshot ? '' : 'disabled title="Review needs snapshots (Settings → Workspace)"'}>Review</button>${wt ? `<button class="wt-btn" data-cmp-keep="${s.id}" ${s.status === 'working' ? 'disabled' : ''} title="Merge this one's worktree and remove the others">Keep this one</button>` : ''}</td></tr>`;
    })
    .join('')}</tbody></table><p class="muted">Each chat works on its own branch. Keep this one merges its commits into ${esc((chats[0].worktree && chats[0].worktree.baseBranch) || 'the base branch')} (ask Claude to commit first) and removes the other worktrees.</p>`;
}
async function keepCompare(id) {
  const keep = ui.sessions.get(id);
  const others = [...ui.sessions.values()].filter((s) => s.compare && s.compare.group === keep.compare.group && s.id !== id && s.worktree && !s.worktree.removed);
  let st;
  try {
    st = await api(`sessions/${id}/worktree`);
  } catch (e) {
    return toast(e.message);
  }
  if (st.uncommitted) return toast(`${shortModel(keep.compare.model)} has ${st.uncommitted} uncommitted file${st.uncommitted === 1 ? '' : 's'}. Open that chat and ask Claude to commit, then keep it.`);
  if (!st.ahead) return toast(`${shortModel(keep.compare.model)} has no commits to merge yet. Open that chat and ask Claude to commit its work.`);
  const busy = [keep, ...others].filter((o) => o.status === 'working' || o.needsApproval);
  if (busy.length) return toast(`Stop ${busy.map((o) => shortModel(o.compare.model)).join(', ')} first: ${busy.length === 1 ? 'it is' : 'they are'} still working.`);
  if (!confirm(`Merge ${shortModel(keep.compare.model)}’s commits into ${keep.worktree.baseBranch} and remove the other ${others.length} worktree${others.length === 1 ? '' : 's'}? Uncommitted work in those is deleted.`)) return;
  try {
    await api(`sessions/${id}/worktree`, { body: { action: 'merge' } });
  } catch (e) {
    toast(e.message);
    return renderCompare();
  }
  // Remove the others one by one; one failing does not stop the rest.
  const left = [];
  for (const o of others) {
    try {
      await api(`sessions/${o.id}/worktree`, { body: { action: 'remove', force: true } });
    } catch (e) {
      left.push(`${shortModel(o.compare.model)} (${e.message})`);
    }
  }
  toast(left.length ? `Kept ${shortModel(keep.compare.model)}. Could not remove: ${left.join('; ')}` : `Kept ${shortModel(keep.compare.model)}`);
  refreshRepos();
  renderCompare();
}

/* ---------- preview ---------- */
const pv = { port: null, wide: false };
async function openPreview(port) {
  const s = ui.sessions.get(ui.active);
  port = Number(port || (s && (s.previewPorts || [])[0]));
  if (!port) return toast('No dev server seen yet. Start one in the terminal, or type a port.');
  let r;
  try {
    r = await api('preview', { body: { port } });
  } catch (e) {
    return toast(e.message);
  }
  if (r.note) toast(r.note);
  pv.port = port;
  // On this machine, localhost: a dev server often listens only there, not on 127.0.0.1's name.
  const host = /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/.test(location.hostname) ? 'localhost' : location.hostname;
  pv.url = r.proxyUrl || (r.direct ? `http://${host}:${port}/` : `${location.protocol}//${location.hostname}:${r.proxyPort}/`);
  $('preview').hidden = false;
  document.body.classList.add('preview-open');
  const ports = [...new Set([port, ...((s && s.previewPorts) || [])])];
  $('pvPort').innerHTML = ports.map((p) => `<option value="${p}" ${p === port ? 'selected' : ''}>:${p}</option>`).join('') + '<option value="other">Other port…</option>';
  $('pvOpen').href = pv.url;
  $('pvFrame').src = pv.url;
}
function closePreview() {
  $('preview').hidden = true;
  document.body.classList.remove('preview-open');
  $('pvFrame').src = 'about:blank';
  pv.port = null;
}
function reloadPreview() {
  if (pv.port) $('pvFrame').src = pv.url;
}

/* ---------- find in this chat ---------- */
const fd = { q: '', i: 0, hits: [] };
function openFind() {
  $('findBar').hidden = false;
  $('findInput').focus();
  $('findInput').select();
}
function closeFind() {
  $('findBar').hidden = true;
  fd.q = '';
  clearMarks();
}
function clearMarks() {
  for (const m of [...$('transcript').querySelectorAll('mark.fm')]) m.replaceWith(document.createTextNode(m.textContent));
  $('transcript').normalize();
}
function applyFind(scroll = true) {
  clearMarks();
  fd.hits = [];
  const q = fd.q.toLowerCase();
  if (q.length >= 2) {
    // The page only holds the newest items of a long chat; search all of them.
    if (revealAll()) clearMarks();
    // Open collapsed groups so matches inside are visible.
    const walker = document.createTreeWalker($('transcript'), NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) if (walker.currentNode.nodeValue.toLowerCase().includes(q)) nodes.push(walker.currentNode);
    for (const node of nodes) {
      let n = node;
      let at;
      while (n && (at = n.nodeValue.toLowerCase().indexOf(q)) >= 0) {
        const hit = n.splitText(at);
        n = hit.splitText(q.length);
        const mark = document.createElement('mark');
        mark.className = 'fm';
        hit.replaceWith(mark);
        mark.appendChild(hit);
        fd.hits.push(mark);
      }
    }
  }
  fd.i = Math.min(fd.i, Math.max(0, fd.hits.length - 1));
  $('findCount').textContent = fd.q.length < 2 ? '' : fd.hits.length ? `${fd.i + 1} of ${fd.hits.length}` : 'No matches';
  fd.hits.forEach((m, i) => m.classList.toggle('cur', i === fd.i)); // keep the highlight on re-render
  if (scroll) showHit();
}
function showHit() {
  fd.hits.forEach((m, i) => m.classList.toggle('cur', i === fd.i));
  const m = fd.hits[fd.i];
  if (!m) return;
  for (let d = m.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
  m.scrollIntoView({ block: 'center' });
  $('findCount').textContent = `${fd.i + 1} of ${fd.hits.length}`;
}
function stepFind(dir) {
  if (!fd.hits.length) return;
  fd.i = (fd.i + dir + fd.hits.length) % fd.hits.length;
  showHit();
}

/* ---------- tags and archive ---------- */
function tagChips(s) {
  return (s.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
}
function renderTagBar() {
  const tags = new Map();
  for (const s of ui.sessions.values()) for (const t of s.tags || []) tags.set(t, (tags.get(t) || 0) + 1);
  if (ui.tagFilter && !tags.has(ui.tagFilter)) ui.tagFilter = null;
  $('tagBar').hidden = !tags.size;
  $('tagBar').innerHTML = [...tags]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([t, n]) => `<button class="tag ${ui.tagFilter === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)} <i>${n}</i></button>`)
    .join('');
}
async function editTags(s) {
  const v = prompt('Tags for this chat, separated by commas', (s.tags || []).join(', '));
  if (v === null) return;
  await api(`sessions/${s.id}/patch`, { body: { tags: v.split(',') } });
}

/* ---------- spend history (Settings → Account & usage) ---------- */
const SPEND_KINDS = [
  // Literal values because SVG fill attributes can't read CSS variables: brand gold, then
  // neutrals that differ in lightness, so the stacked series stay apart without a third hue.
  ['chat', 'Chat turns', '#ffd900'],
  ['miner', 'Prompt Miner', '#e3dcdc'],
  ['topic', 'Topic checks', '#9c8f8f'],
  ['commit', 'Commit messages', '#5e5252'],
  ['pr', 'Pull request text', '#b3364a'],
];
async function renderSpend(el, days = Number(localStorage.getItem('spendDays')) || 30) {
  el.innerHTML = '<div class="set-card"><i class="set-spin"></i> Loading spend history…</div>';
  let d;
  try {
    d = await api(`spend?days=${days}`);
  } catch (e) {
    el.innerHTML = `<div class="set-card bad">${esc(e.message)}</div>`;
    return;
  }
  const W = 640, H = 170, padL = 44, padB = 22, padT = 10;
  const max = Math.max(d.budget || 0, ...d.days.map((x) => x.total), 0.01);
  const nice = (m) => { const p = 10 ** Math.floor(Math.log10(m)); return [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= m); };
  const top = nice(max);
  const bw = (W - padL) / d.days.length;
  const y = (v) => padT + (H - padT - padB) * (1 - v / top);
  const ticks = [0, top / 2, top];
  let bars = '';
  d.days.forEach((day, i) => {
    const x = padL + i * bw + 1;
    const w = Math.max(2, bw - 2);
    let base = 0;
    const segs = SPEND_KINDS.filter(([k]) => day[k] > 0);
    segs.forEach(([k, , color], j) => {
      const y0 = y(base), y1 = y(base + day[k]);
      const h = Math.max(1, y0 - y1 - (j < segs.length - 1 ? 2 : 0)); // 2px gap between segments
      const topSeg = j === segs.length - 1;
      bars += topSeg && h > 4 ? `<path d="M${x},${y0 - (j ? 2 : 0)} V${y1 + 3} q0,-3 3,-3 H${x + w - 3} q3,0 3,3 V${y0 - (j ? 2 : 0)} Z" fill="${color}"/>` : `<rect x="${x}" y="${y1}" width="${w}" height="${h}" fill="${color}"/>`;
      base += day[k];
    });
    bars += `<rect class="sp-hit" x="${padL + i * bw}" y="${padT}" width="${bw}" height="${H - padT - padB}" data-day="${i}" fill="transparent"/>`;
  });
  const labelEvery = Math.ceil(d.days.length / 6);
  const xLabels = d.days.map((day, i) => ((i % labelEvery === 0 && d.days.length - 1 - i >= labelEvery / 2) || i === d.days.length - 1 ? `<text x="${i === d.days.length - 1 ? W : padL + i * bw + bw / 2}" y="${H - 6}" text-anchor="${i === d.days.length - 1 ? 'end' : 'middle'}">${day.day.slice(5)}</text>` : '')).join('');
  const grid = ticks.map((t) => `<line x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}" class="sp-grid"/><text x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${usd(t)}</text>`).join('');
  const budgetLine = d.budget ? `<line x1="${padL}" x2="${W}" y1="${y(d.budget)}" y2="${y(d.budget)}" class="sp-budget"/><text x="${W}" y="${y(d.budget) - 4}" text-anchor="end" class="sp-budget-t">daily budget ${usd(d.budget)}</text>` : '';
  const f = d.forecast || {};
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const forecastLine = f.perHour > 0
    ? `Pace ${usd(f.perHour)} an hour, about ${usd(f.projected)} by midnight.${f.budget ? (f.runsOutAt ? ` At this pace the budget runs out around ${clock(f.runsOutAt)}.` : f.over ? ' Over the budget by midnight.' : ' Within the budget for today.') : ''}`
    : 'Not enough spend yet today to forecast.';
  const num = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
  const modelRows = (d.models || []).map((m) => `<tr><td>${esc(m.model)}</td><td>${esc(m.effort || '–')}</td><td>${usd(m.usd)}</td><td>${num(m.input)}</td><td>${num(m.output)}</td><td>${num(m.cacheRead)}</td><td>${num(m.cacheWrite)}</td><td>${m.cacheHitRate == null ? '–' : `${Math.round(m.cacheHitRate * 100)}%`}</td></tr>`).join('');
  el.innerHTML = `<div class="set-card spend-hist">
      <div class="sp-head"><h3>Spend history</h3><span class="muted">Today ${usd(d.today)}${d.budget ? ` of ${usd(d.budget)} budget` : ''} · ${usd(d.total)} in ${days} days</span><span class="spacer"></span>
        <select id="spendDays">${[7, 30, 90].map((n) => `<option value="${n}" ${n === days ? 'selected' : ''}>${n} days</option>`).join('')}</select></div>
      <p class="sp-forecast ${f.over ? 'bad-text' : 'muted'}">${f.over ? 'Warning: ' : ''}${esc(forecastLine)}</p>
      <div class="sp-legend">${SPEND_KINDS.map(([, label, c]) => `<span><i style="background:${c}"></i>${label}</span>`).join('')}</div>
      <div class="sp-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Estimated spend per day for the last ${days} days">${grid}${bars}${budgetLine}${xLabels}</svg><div class="sp-tip" id="spTip" hidden></div></div>
      <div class="sp-cols">
        <div><h4>By repository</h4>${d.repos.length ? `<ul class="spend-top">${d.repos.slice(0, 8).map((r) => `<li><span>${esc(r.repo)}</span><span>${usd(r.usd)}</span></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}</div>
        <div><h4>Costliest chats</h4>${d.chats.length ? `<ul class="spend-top">${d.chats.map((c) => `<li>${c.number ? `<a href="#" data-goto="${c.id}">${String(c.number).padStart(4, '0')}: ${esc(c.title)}</a>` : esc(c.title)}<span>${usd(c.usd)}</span></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}</div>
      </div>
      <details><summary>By model and effort</summary><table class="sp-table"><thead><tr><th>Model</th><th>Effort</th><th>Spend</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Cache hit</th></tr></thead><tbody>${modelRows || '<tr><td colspan="8">No spend recorded yet.</td></tr>'}</tbody></table><p class="muted">Tokens are counted from when this version started recording them. Cache hit is cache reads as a share of all input.</p></details>
      <details><summary>Table</summary><table class="sp-table"><thead><tr><th>Day</th>${SPEND_KINDS.map(([, l]) => `<th>${l}</th>`).join('')}<th>Total</th></tr></thead><tbody>${d.days
        .filter((x) => x.total)
        .reverse()
        .map((x) => `<tr><td>${x.day}</td>${SPEND_KINDS.map(([k]) => `<td>${usd(x[k])}</td>`).join('')}<td><b>${usd(x.total)}</b></td></tr>`)
        .join('') || `<tr><td colspan="${SPEND_KINDS.length + 2}">No spend recorded yet.</td></tr>`}</tbody></table></details>
      <p class="muted">Estimates from Claude Code, recorded from when this version of the IDE started logging them.</p></div>`;
  const svg = el.querySelector('svg');
  svg.addEventListener('mousemove', (e) => {
    const hit = e.target.closest('.sp-hit');
    const tip = el.querySelector('#spTip');
    if (!hit) return (tip.hidden = true);
    const day = d.days[Number(hit.dataset.day)];
    tip.hidden = false;
    tip.innerHTML = `<b>${day.day}</b> · ${usd(day.total)}${SPEND_KINDS.filter(([k]) => day[k]).map(([k, l, c]) => `<div><i style="background:${c}"></i>${l} ${usd(day[k])}</div>`).join('')}`;
    const box = svg.getBoundingClientRect();
    tip.style.left = `${Math.min(e.clientX - box.left + 12, box.width - 160)}px`;
    tip.style.top = `${e.clientY - box.top - 10}px`;
  });
  svg.addEventListener('mouseleave', () => (el.querySelector('#spTip').hidden = true));
  el.querySelector('#spendDays').onchange = (e) => {
    localStorage.setItem('spendDays', e.target.value);
    renderSpend(el, Number(e.target.value));
  };
}

/* ---------- Claude Code files (Settings) ---------- */
const cc = { scope: 'user', repo: null, data: null, mcp: null, draft: {}, file: 'settings' };
function ccScopes() {
  return [{ v: 'user', label: 'You, everywhere (~/.claude)' }, ...ui.repos.filter((r) => r.path).map((r) => ({ v: r.path, label: `Project: ${r.name}` }))];
}
async function renderCcFiles(el, reload = true) {
  cc.el = el;
  if (reload || !cc.data) {
    if (!ccScopes().some((x) => x.v === cc.scope)) cc.scope = 'user'; // that repository has no chat any more
    el.innerHTML = '<div class="set-card"><i class="set-spin"></i> Reading files…</div>';
    const scope = cc.scope;
    let data;
    try {
      data = await api(`claude-config?scope=${scope === 'user' ? 'user' : 'project'}${scope === 'user' ? '' : `&repo=${encodeURIComponent(scope)}`}`);
    } catch (e) {
      if (scope !== cc.scope) return;
      // Keep the scope picker, so another scope can still be chosen.
      el.innerHTML = `<div class="set-card"><label>Edit <select id="ccScope">${ccScopes().map((x) => `<option value="${esc(x.v)}" ${x.v === cc.scope ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label></div><div class="set-card bad">${esc(e.message)}</div>`;
      return;
    }
    if (scope !== cc.scope) return; // the scope changed while this was loading
    cc.data = data;
  }
  const d = cc.data;
  const fileKey = d.files.local ? cc.file : 'settings';
  const f = d.files[fileKey];
  const dr = cc.draft[`${cc.scope}|${fileKey}`] || {};
  const md = cc.draft[`${cc.scope}|claudeMd`];
  const perms = f.permissions;
  const lines = (k) => (dr[k] !== undefined ? dr[k] : perms[k].join('\n'));
  el.innerHTML = `
    <div class="set-card"><div class="cc-row"><label>Edit <select id="ccScope">${ccScopes().map((x) => `<option value="${esc(x.v)}" ${x.v === cc.scope ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
      ${d.files.local ? `<label>File <select id="ccFile"><option value="settings" ${fileKey === 'settings' ? 'selected' : ''}>.claude/settings.json (shared, committed)</option><option value="local" ${fileKey === 'local' ? 'selected' : ''}>.claude/settings.local.json (just you)</option></select></label>` : ''}</div>
      <p class="muted">Changes apply to Claude Code everywhere, including the CLI, from the next turn. The previous version of each file is kept in the IDE’s data folder, under <code>backups</code>.</p></div>
    <div class="set-card"><h3>CLAUDE.md <span class="muted">${esc(d.files.claudeMd.path)}</span></h3>
      <textarea id="ccMd" class="cc-text" rows="10" spellcheck="true" placeholder="Instructions Claude reads at the start of every chat${cc.scope === 'user' ? ', in every project' : ' in this project'}">${esc(md !== undefined ? md : d.files.claudeMd.text)}</textarea>
      <div class="cc-actions"><span class="muted" id="ccMdState">${md !== undefined && md !== d.files.claudeMd.text ? 'Not saved' : ''}</span><button class="set-btn" data-cc-save="claudeMd">Save CLAUDE.md</button></div></div>
    <div class="set-card"><h3>Permission rules <span class="muted">${esc(f.path)}</span></h3>
      ${f.error ? `<p class="bad-text">${esc(f.error)}</p>` : ''}
      <p class="muted">One rule per line, such as <code>Bash(npm test:*)</code>, <code>Edit(src/**)</code>, <code>WebFetch(domain:docs.example.com)</code> or <code>mcp__github</code>. Deny wins over ask, ask over allow.</p>
      <div class="cc-perms">${['allow', 'ask', 'deny'].map((k) => `<label>${{ allow: 'Allow without asking', ask: 'Always ask', deny: 'Never allow' }[k]}<textarea class="cc-text" data-cc-perm="${k}" rows="6" spellcheck="false">${esc(lines(k))}</textarea></label>`).join('')}</div>
      <div class="cc-row"><label>Default mode <select data-cc-perm="defaultMode">${[...new Set(['', 'default', 'acceptEdits', 'plan', 'dontAsk', dr.defaultMode !== undefined ? dr.defaultMode : perms.defaultMode || ''])].map((m) => `<option value="${m}" ${(dr.defaultMode !== undefined ? dr.defaultMode : perms.defaultMode) === m ? 'selected' : ''}>${m ? MODE_LABELS[m] || m : 'Not set'}</option>`).join('')}</select></label>
        <label class="grow">Extra folders Claude may use <textarea class="cc-text" data-cc-perm="additionalDirectories" rows="2" spellcheck="false">${esc(lines('additionalDirectories'))}</textarea></label></div>
      <div class="cc-actions"><button class="set-btn" data-cc-save="permissions" ${f.error ? 'disabled' : ''}>Save permission rules</button></div></div>
    <div class="set-card"><h3>Hooks</h3>
      <p class="muted">Commands Claude Code runs on events, as JSON keyed by event: <code>PreToolUse</code>, <code>PostToolUse</code>, <code>UserPromptSubmit</code>, <code>Stop</code>, <code>Notification</code>, <code>SessionStart</code>… Example: <code>{"PostToolUse": [{"matcher": "Edit|Write", "hooks": [{"type": "command", "command": "npx prettier --write \\"$CLAUDE_FILE_PATHS\\""}]}]}</code></p>
      <textarea id="ccHooks" class="cc-text" rows="8" spellcheck="false">${esc(dr.hooks !== undefined ? dr.hooks : JSON.stringify(f.hooks, null, 2))}</textarea>
      <div class="cc-actions"><span class="bad-text" id="ccHooksErr"></span><button class="set-btn" data-cc-save="hooks" ${f.error ? 'disabled' : ''}>Save hooks</button></div></div>
    <div class="set-card"><h3>MCP servers</h3><div id="ccMcp">${mcpHtml()}</div>
      <details class="cc-add"><summary>Add a server</summary>
        <div class="cc-row"><label>Name <input id="mcpName" placeholder="github"></label>
          <label>Type <select id="mcpTransport"><option value="stdio">Command (stdio)</option><option value="http">HTTP</option><option value="sse">SSE</option></select></label>
          <label>Scope <select id="mcpScope"><option value="local">This project, just you</option><option value="project">This project, shared (.mcp.json)</option><option value="user">You, everywhere</option></select></label></div>
        <label>Command or URL <input id="mcpTarget" placeholder="npx -y @modelcontextprotocol/server-github   or   https://example.com/mcp"></label>
        <label>Environment variables or headers <textarea id="mcpEnv" class="cc-text" rows="2" spellcheck="false" placeholder="KEY=value (one per line) for commands; Header: value for HTTP"></textarea></label>
        <div class="cc-actions"><span class="bad-text" id="mcpErr"></span><button class="set-btn" data-mcp-add>Add server</button></div></details></div>`;
  if (!cc.mcp) loadMcp();
}
function mcpHtml() {
  if (!cc.mcp) return '<p class="muted"><i class="set-spin"></i> Checking servers (this runs each one’s health check)…</p>';
  if (cc.mcp.error) return `<p class="bad-text">${esc(cc.mcp.error)}</p>`;
  if (!cc.mcp.servers.length) return '<p class="muted">No MCP servers configured for this scope.</p>';
  return `<ul class="caps-mcp">${cc.mcp.servers
    .map((m) => `<li><span class="mcp-dot ${m.ok ? 'ok' : /auth|pending/i.test(m.status) ? 'wait' : 'bad'}"></span><b>${esc(m.name)}</b> <span class="muted">${esc(m.target)} · ${esc(m.status)}</span>${m.plugin ? ' <span class="muted">(from a plugin)</span>' : ` <button class="set-btn small" data-mcp-remove="${esc(m.name)}">Remove</button>`}</li>`)
    .join('')}</ul>`;
}
async function loadMcp() {
  const scope = cc.scope;
  let r;
  try {
    r = await api('mcp', { body: { action: 'list', repo: scope === 'user' ? undefined : scope } });
  } catch (e) {
    r = { error: e.message };
  }
  if (scope !== cc.scope) return; // a list for the scope shown before
  cc.mcp = r;
  const box = document.getElementById('ccMcp');
  if (box) box.innerHTML = mcpHtml();
}
async function ccSave(what) {
  const fileKey = cc.data.files.local ? cc.file : 'settings';
  const base = { scope: cc.scope === 'user' ? 'user' : 'project', repo: cc.scope === 'user' ? undefined : cc.scope };
  const el = cc.el;
  try {
    if (what === 'claudeMd') {
      cc.data = await api('claude-config', { body: { ...base, file: 'claudeMd', text: el.querySelector('#ccMd').value } });
      delete cc.draft[`${cc.scope}|claudeMd`];
    } else if (what === 'permissions') {
      const val = (k) => el.querySelector(`[data-cc-perm="${k}"]`).value;
      const list = (k) => val(k).split('\n').map((x) => x.trim()).filter(Boolean);
      cc.data = await api('claude-config', { body: { ...base, file: fileKey, permissions: { allow: list('allow'), ask: list('ask'), deny: list('deny'), additionalDirectories: list('additionalDirectories'), defaultMode: val('defaultMode') } } });
      const dr = cc.draft[`${cc.scope}|${fileKey}`] || {};
      ['allow', 'ask', 'deny', 'additionalDirectories', 'defaultMode'].forEach((k) => delete dr[k]);
    } else {
      let hooks;
      try {
        hooks = JSON.parse(el.querySelector('#ccHooks').value || '{}');
      } catch (e) {
        el.querySelector('#ccHooksErr').textContent = `Not valid JSON: ${e.message}`;
        return;
      }
      cc.data = await api('claude-config', { body: { ...base, file: fileKey, hooks } });
      delete (cc.draft[`${cc.scope}|${fileKey}`] || {}).hooks;
    }
    toast('Saved');
    renderCcFiles(el, false);
  } catch (e) {
    if (what === 'hooks') el.querySelector('#ccHooksErr').textContent = e.message;
    else toast(e.message);
  }
}
async function mcpAdd() {
  const el = cc.el;
  const transport = el.querySelector('#mcpTransport').value;
  const raw = el.querySelector('#mcpTarget').value.trim();
  const parts = transport === 'stdio' ? raw.match(/"[^"]*"|\S+/g) || [] : [raw];
  const unq = (x) => x.replace(/^"(.*)"$/, '$1');
  const extra = Object.fromEntries(el.querySelector('#mcpEnv').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => (transport === 'stdio' ? l.split(/=(.*)/s) : l.split(/:\s*(.*)/s)).slice(0, 2)));
  try {
    await api('mcp', { body: { action: 'add', repo: cc.scope === 'user' ? undefined : cc.scope, name: el.querySelector('#mcpName').value.trim(), scope: cc.scope === 'user' ? 'user' : el.querySelector('#mcpScope').value, transport, target: unq(parts[0] || ''), args: parts.slice(1).map(unq), [transport === 'stdio' ? 'env' : 'headers']: extra } });
    toast('Server added');
    cc.mcp = null;
    renderCcFiles(el, false);
  } catch (e) {
    el.querySelector('#mcpErr').textContent = e.message;
  }
}
function bindCcFiles(el) {
  el.addEventListener('input', (e) => {
    if (!cc.data) return;
    const fileKey = cc.data.files.local ? cc.file : 'settings';
    const dr = (cc.draft[`${cc.scope}|${fileKey}`] ||= {});
    if (e.target.id === 'ccMd') {
      cc.draft[`${cc.scope}|claudeMd`] = e.target.value;
      el.querySelector('#ccMdState').textContent = 'Not saved';
    } else if (e.target.dataset.ccPerm) dr[e.target.dataset.ccPerm] = e.target.value;
    else if (e.target.id === 'ccHooks') dr.hooks = e.target.value;
  });
  el.addEventListener('change', (e) => {
    if (e.target.id === 'ccScope') {
      cc.scope = e.target.value;
      cc.mcp = null;
      cc.file = 'settings';
      renderCcFiles(el);
    } else if (e.target.id === 'ccFile') {
      cc.file = e.target.value;
      renderCcFiles(el, false);
    } else if (e.target.dataset.ccPerm === 'defaultMode') {
      const fileKey = cc.data.files.local ? cc.file : 'settings';
      (cc.draft[`${cc.scope}|${fileKey}`] ||= {}).defaultMode = e.target.value;
    }
  });
  el.addEventListener('click', async (e) => {
    const sv = e.target.closest('[data-cc-save]');
    if (sv) return ccSave(sv.dataset.ccSave);
    if (e.target.closest('[data-mcp-add]')) return mcpAdd();
    const rm = e.target.closest('[data-mcp-remove]');
    if (rm && confirm(`Remove the MCP server “${rm.dataset.mcpRemove}”?`)) {
      try {
        await api('mcp', { body: { action: 'remove', repo: cc.scope === 'user' ? undefined : cc.scope, name: rm.dataset.mcpRemove } });
        cc.mcp = null;
        loadMcp();
        const box = document.getElementById('ccMcp');
        if (box) box.innerHTML = mcpHtml();
      } catch (x) {
        toast(x.message);
      }
    }
  });
}

/* ---------- wiring ---------- */
function afterRenderChat(s) {
  renderComposerBar(s);
  renderTodos(s);
  if (!$('findBar').hidden && fd.q) applyFind(false);
}
function bindFeatures2() {
  $('budgetChip').onclick = () => window.openSettings && window.openSettings('account');
  refreshBudget();
  $('cbar').addEventListener('change', (e) => {
    if (e.target.id === 'modeSel') setPref('mode', e.target.value);
    if (e.target.id === 'modelSel') setPref('model', e.target.value);
    if (e.target.id === 'effortSel') setPref('effort', e.target.value);
  });
  $('todos').addEventListener('click', (e) => {
    if (!e.target.closest('[data-todo-toggle]')) return;
    localStorage.setItem('todosOpen', localStorage.getItem('todosOpen') === '0' ? '1' : '0');
    renderTodos(ui.sessions.get(ui.active));
  });
  $('transcript').addEventListener('click', (e) => {
    const rw = e.target.closest('[data-rewind]');
    if (rw) openRewind(rw.dataset.rewind);
  });
  $('rewindBoth').onclick = () => doRewind(true, true);
  $('rewindConv').onclick = () => doRewind(false, true);
  $('rewindFiles').onclick = () => doRewind(true, false);
  $('chatHead').addEventListener('click', (e) => {
    const s = ui.sessions.get(ui.active);
    if (e.target.closest('#reviewBtn')) openReview('base');
    if (e.target.closest('#compareBtn') && s) openCompare(s.compare.group);
    if (e.target.closest('#previewBtn')) openPreview();
    if (e.target.closest('#findBtn')) openFind();
  });
  $('reviewDialog').addEventListener('change', (e) => e.target.id === 'reviewSince' && openReview(e.target.value));
  $('reviewBody').addEventListener('click', (e) => {
    const f = e.target.closest('[data-rv-file]');
    if (f) {
      rv.file = f.dataset.rvFile;
      return renderReview();
    }
    const h = e.target.closest('[data-rv-hunk]');
    if (h) return reviewRevert(rv.file || rv.data.files[0].path, Number(h.dataset.rvHunk));
    const r = e.target.closest('[data-rv-revert]');
    if (r) return reviewRevert(r.dataset.rvRevert);
    const o = e.target.closest('[data-rv-open]');
    if (o) {
      $('reviewDialog').close();
      openFile(rv.data.top + '/' + o.dataset.rvOpen);
    }
  });
  $('cmpGo').onclick = startCompare;
  $('compareBody').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.cmpOpen) {
      $('compareDialog').close();
      open(b.dataset.cmpOpen);
    } else if (b.dataset.cmpReview) {
      $('compareDialog').close();
      open(b.dataset.cmpReview);
      openReview('base');
    } else if (b.dataset.cmpKeep) keepCompare(b.dataset.cmpKeep);
  });
  $('pvClose').onclick = closePreview;
  $('pvReload').onclick = reloadPreview;
  $('pvWide').onclick = () => document.body.classList.toggle('preview-wide');
  $('pvPort').onchange = (e) => {
    const v = e.target.value === 'other' ? prompt('Port of the dev server', '') : e.target.value;
    if (v) openPreview(v);
    else e.target.value = String(pv.port);
  };
  $('findInput').addEventListener('input', (e) => {
    fd.q = e.target.value;
    fd.i = 0;
    applyFind();
  });
  $('findInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepFind(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    }
  });
  $('findPrev').onclick = () => stepFind(-1);
  $('findNext').onclick = () => stepFind(1);
  $('findClose').onclick = closeFind;
  $('tagBar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tag]');
    if (!t) return;
    ui.tagFilter = ui.tagFilter === t.dataset.tag ? null : t.dataset.tag;
    renderList();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f' && ui.active && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      e.stopPropagation();
      openFind();
    }
  }, true);
}
bindFeatures2();

/* ---------- over-budget chip: stays until tomorrow or until the budget is raised ---------- */
var budgetTimer = null; // var: refreshBudget can run before this line does
function refreshBudget() {
  clearTimeout(budgetTimer);
  budgetTimer = setTimeout(async () => {
    try {
      const b = await api('spend/today');
      const chip = $('budgetChip');
      chip.hidden = !b.over;
      chip.textContent = b.over ? `Over budget · ${usd(b.spent)} / ${usd(b.budget)}${b.stop ? ' · new turns paused' : ''}` : '';
    } catch {}
  }, 300);
}
