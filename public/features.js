'use strict';
/* Usage meter, fork, export, capabilities, file viewer, saved prompts, terminal and schedules.
   Loaded after app.js and shares its globals (ui, api, $, esc, toast, open, num). */

/* ---------- subscription usage meter ---------- */
function renderUsage(u) {
  const el = $('usageMeter');
  ui.usage = u || null;
  const wins = u ? [['5h', u.fiveHour], ['7d', u.sevenDay]].filter(([, w]) => w) : [];
  el.hidden = !wins.length;
  if (!wins.length) return;
  const pct = (w) => Math.round(Math.min(1, Math.max(0, w.used)) * 100);
  const worst = Math.max(...wins.map(([, w]) => pct(w)));
  el.className = `chip usage ${worst >= 90 || u.status === 'rejected' ? 'hot' : worst >= 75 ? 'warn' : ''}`;
  el.innerHTML = wins.map(([k, w]) => `<span>${k}</span><i><b style="width:${pct(w)}%"></b></i>${pct(w)}%`).join(' ');
  const reset = (w) => (w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '');
  el.title = [
    'Subscription usage, as Claude Code last reported it',
    ...wins.map(([k, w]) => `${k === '5h' ? '5-hour window' : '7-day window'}: ${pct(w)}% used${reset(w)}`),
    u.overage ? 'Now using extra usage' : '',
    `Updated ${new Date(u.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`,
  ].filter(Boolean).join('\n');
}

/* ---------- fork and export ---------- */
async function forkChat(s) {
  if (!s) return;
  if (!s.claudeSessionId && !s.demo) return toast('Send a message first: there is no conversation to fork yet');
  const r = await api(`sessions/${s.id}/fork`, { body: {} });
  if (ui.sessions.has(r.id)) open(r.id);
  else ui.openWhenArrives = r.id;
  toast(`Forked into ${String(r.number).padStart(4, '0')}`);
}
function exportChat(s) {
  if (!s) return;
  const a = document.createElement('a');
  a.href = `/api/sessions/${s.id}/export.md`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------- capabilities ---------- */
function openCaps(s) {
  if (!s || !s.capabilities) return toast('Send a message first; the list comes from Claude Code when a turn starts');
  const c = s.capabilities;
  const chips = (xs, empty) => (xs.length ? `<div class="caps-chips">${xs.map((x) => `<code>${esc(x)}</code>`).join('')}</div>` : `<p class="muted">${empty}</p>`);
  const builtin = c.tools.filter((t) => !t.startsWith('mcp__'));
  const mcpTools = c.tools.filter((t) => t.startsWith('mcp__'));
  $('capsTitle').textContent = `What ${num(s)} can use`;
  $('capsBody').innerHTML = `
    <p class="muted">As Claude Code reported when the last turn started${c.version ? ` (Claude Code ${esc(c.version)})` : ''}${c.permissionMode ? ` · permission mode <code>${esc(c.permissionMode)}</code>` : ''} · ${clock(c.at)}</p>
    <h4>MCP servers</h4>${c.mcp.length ? `<ul class="caps-mcp">${c.mcp.map((m) => `<li><span class="mcp-dot ${m.status === 'connected' ? 'ok' : m.status === 'pending' ? 'wait' : 'bad'}"></span><b>${esc(m.name)}</b> <span class="muted">${esc(m.status)} · ${mcpTools.filter((t) => t.startsWith(`mcp__${m.name}__`)).length} tools</span></li>`).join('')}</ul>` : '<p class="muted">None configured.</p>'}
    <h4>Tools <span class="muted">${builtin.length}</span></h4>${chips(builtin, 'None.')}
    ${mcpTools.length ? `<details><summary>MCP tools <span class="muted">${mcpTools.length}</span></summary>${chips(mcpTools.map((t) => t.replace(/^mcp__/, '')), '')}</details>` : ''}
    <h4>Slash commands <span class="muted">${c.commands.length}</span></h4>${chips(c.commands.map((x) => '/' + x), 'None.')}
    <h4>Skills <span class="muted">${c.skills.length}</span></h4>${chips(c.skills, 'None.')}
    ${c.agents.length ? `<h4>Agents</h4>${chips(c.agents, '')}` : ''}
    ${c.plugins.length ? `<h4>Plugins</h4>${chips(c.plugins, '')}` : ''}
    <p class="muted">Type <code>/</code> in the message box to use a slash command or saved prompt.</p>`;
  $('capsDialog').showModal();
}

/* ---------- file viewer ---------- */
const KW = {
  js: 'async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while yield null undefined true false interface type enum implements readonly',
  py: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield None True False self',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false',
  rs: 'as async await break const continue crate else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while true false',
  c: 'auto break case char const continue default do double else enum extern float for goto if int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected namespace template new delete true false nullptr',
  java: 'abstract boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws try void volatile while true false null var val fun',
  sh: 'if then else elif fi for while until do done case esac function in return local export echo exit set unset source',
  rb: 'begin end def class module if elsif else unless while until for in do return yield self nil true false require',
  sql: 'select from where and or not insert into values update set delete create table index primary key foreign references join left right inner outer on group by order having limit as null distinct union',
};
KW.swift = KW.java;
KW.php = KW.js;
function tokenize(text, lang) {
  if (lang === 'text' || lang === 'md' || text.length > 400_000) return [{ c: '', t: text }];
  const hash = ['py', 'sh', 'yaml', 'rb'].includes(lang);
  const parts = [
    lang === 'html' ? '<!--[\\s\\S]*?-->' : null,
    lang === 'css' || lang === 'html' || (!hash && lang !== 'json') ? '/\\*[\\s\\S]*?\\*/' : null,
    !hash && !['css', 'html', 'json'].includes(lang) ? '//[^\\n]*' : null,
    lang === 'sql' ? '--[^\\n]*' : null,
    hash ? '#[^\\n]*' : null,
    lang === 'py' ? '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'' : null,
    lang === 'js' ? '`(?:\\\\[\\s\\S]|[^`\\\\])*`' : null,
    '"(?:\\\\.|[^"\\\\\\n])*"',
    lang === 'html' || lang === 'css' ? null : "'(?:\\\\.|[^'\\\\\\n])*'",
    lang === 'html' ? '</?[A-Za-z][\\w-]*' : null,
    '\\b\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b|\\b0x[\\da-fA-F]+\\b',
    '[A-Za-z_$][\\w$]*',
  ].filter(Boolean);
  const re = new RegExp(parts.map((p) => `(${p})`).join('|'), 'g');
  const kw = new Set((KW[lang] || '').split(' '));
  const out = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ c: '', t: text.slice(last, m.index) });
    const t = m[0];
    let c = '';
    if (/^(\/\/|\/\*|#|<!--|--)/.test(t) && !(lang === 'css' && t.startsWith('#'))) c = 'cm';
    else if (/^["'`]/.test(t)) c = lang === 'json' && text[m.index + t.length] === ':' ? 'pr' : 'st';
    else if (/^\d|^0x/.test(t)) c = 'nu';
    else if (t.startsWith('<')) c = 'kw';
    else if (kw.has(lang === 'sql' ? t.toLowerCase() : t)) c = 'kw';
    else if (text[m.index + t.length] === '(') c = 'fn';
    out.push({ c, t });
    last = m.index + t.length;
  }
  if (last < text.length) out.push({ c: '', t: text.slice(last) });
  return out;
}
function highlightLines(text, lang) {
  const lines = [''];
  for (const tok of tokenize(text, lang)) {
    tok.t.split('\n').forEach((piece, i) => {
      if (i) lines.push('');
      if (piece) lines[lines.length - 1] += tok.c ? `<span class="${tok.c}">${esc(piece)}</span>` : esc(piece);
    });
  }
  return lines;
}
async function openFile(p) {
  const s = ui.sessions.get(ui.active);
  if (!s) return;
  ui.viewing = p;
  $('fileTitle').textContent = p;
  $('fileMeta').textContent = 'Loading…';
  $('fileBody').innerHTML = '';
  if (!$('fileDialog').open) $('fileDialog').showModal();
  let f;
  const req = (ui.fileReq = (ui.fileReq || 0) + 1);
  try {
    f = await api(`sessions/${s.id}/file?path=${encodeURIComponent(p)}`);
  } catch (e) {
    if (req !== ui.fileReq || !$('fileDialog').open) return;
    $('fileMeta').textContent = '';
    $('fileBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    return;
  }
  if (req !== ui.fileReq || !$('fileDialog').open) return; // a later file was opened meanwhile
  ui.viewing = f.rel || p;
  $('fileTitle').textContent = f.rel || p;
  const added = new Set(f.changes.added);
  const removed = new Set(f.changes.removedAt);
  const n = f.changes.added.length;
  $('fileMeta').textContent = [
    f.size >= 1024 ? `${(f.size / 1024).toFixed(1)} KB` : `${f.size} bytes`,
    f.status === 'new' ? 'new file, not committed' : f.status === 'modified' ? `${n} line${n === 1 ? '' : 's'} changed since the last commit` : 'unchanged since the last commit',
    f.truncated ? 'showing the first 1 MB' : '',
  ].filter(Boolean).join(' · ');
  if (window.ideEdLink) $('fileMeta').insertAdjacentHTML('beforeend', ` ${window.ideEdLink(f.path, (f.changes.added[0] || 1))}`);
  if (f.binary) {
    $('fileBody').innerHTML = '<p class="muted">This is a binary file.</p>';
    return;
  }
  const lines = highlightLines(f.content.replace(/\n$/, ''), f.lang);
  const isNew = f.status === 'new';
  $('fileBody').innerHTML = `<table class="code"><tbody>${lines
    .map((l, i) => `<tr class="${isNew || added.has(i + 1) ? 'chg' : ''}${removed.has(i + 1) ? ' rm' : ''}" id="L${i + 1}"><td class="ln">${i + 1}</td><td class="lc">${l || ' '}</td></tr>`)
    .join('')}</tbody></table>`;
  const first = isNew ? null : f.changes.added[0] || f.changes.removedAt[0];
  if (first) $('L' + first)?.scrollIntoView({ block: 'center' });
  $('fileNext').hidden = !n || isNew;
}
function nextChange() {
  const box = $('fileBody');
  const rows = [...box.querySelectorAll('tr.chg, tr.rm')];
  const top = box.scrollTop + box.clientHeight / 2 + 4;
  const target = rows.find((r, i) => r.offsetTop > top && !(rows[i - 1] && rows[i - 1].offsetTop === r.offsetTop - r.offsetHeight && rows[i - 1].offsetTop > top)) || rows[0];
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function mention(p) {
  const v = $('input').value;
  $('input').value = v + (v && !/\s$/.test(v) ? ' ' : '') + '@' + p + ' ';
  $('input').dispatchEvent(new Event('input'));
  $('input').focus();
}

/* ---------- saved prompts ---------- */
function usePrompt(p) {
  const v = $('input').value;
  $('input').value = v.trim() && !/^\/\S*$/.test(v) ? `${v.replace(/\s*$/, '')}\n\n${p.text}` : p.text;
  $('input').dispatchEvent(new Event('input'));
  $('input').focus();
}
function openPrompts(draft) {
  ui.editingPrompt = draft ? { id: null, name: '', text: draft.text || '', fresh: true } : null;
  renderPrompts();
  $('promptsDialog').showModal();
  if (draft) $('promptName').focus();
}
function renderPrompts() {
  const list = ui.prompts || [];
  const ed = ui.editingPrompt;
  const wasEditing = !$('promptForm').hidden;
  $('promptsList').innerHTML = list.length
    ? list.map((p) => `<div class="prompt-row"><div class="grow"><b>${esc(p.name)}</b><div class="muted">${esc(p.text.slice(0, 140))}</div></div>
        <button data-prompt-use="${p.id}" ${ui.active ? '' : 'disabled'}>Use</button><button data-prompt-edit="${p.id}">Edit</button><button data-prompt-del="${p.id}" title="Delete">✕</button></div>`).join('')
    : '<p class="muted">No saved prompts yet. Save text you send often, then insert it with <code>/</code> in the message box or from ⌘K.</p>';
  $('promptForm').hidden = !ed;
  $('promptAdd').hidden = !!ed;
  // Fill the form only when editing starts, so a list refresh keeps what is being typed.
  if (ed && (!wasEditing || ed.fresh)) {
    $('promptName').value = ed.name;
    $('promptText').value = ed.text;
    $('promptError').textContent = '';
    delete ed.fresh;
  }
}
async function savePrompt() {
  const ed = ui.editingPrompt;
  try {
    await api('prompts', { body: { id: ed.id || undefined, name: $('promptName').value, text: $('promptText').value } });
    ui.editingPrompt = null;
    renderPrompts();
  } catch (e) {
    $('promptError').textContent = e.message;
  }
}

/* ---------- "/" picker in the message box ---------- */
const slash = { items: [], sel: 0, open: false };
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function renderSlash() {
  const m = /^\/([^\s]*)$/.exec($('input').value);
  const s = ui.sessions.get(ui.active);
  if (!m || !s) return hideSlash();
  const q = m[1].toLowerCase();
  const prompts = (ui.prompts || []).map((p) => ({ kind: 'prompt', key: slug(p.name), label: p.name, hint: p.text.slice(0, 70), p }));
  const cmds = ((s.capabilities && s.capabilities.commands) || ['compact', 'review', 'init']).map((c) => ({ kind: 'cmd', key: c, label: '/' + c, hint: 'Claude Code command' }));
  // Exact matches first, then prefixes, then anything containing the text.
  const rank = (x) => (x.key.toLowerCase() === q ? 0 : x.key.toLowerCase().startsWith(q) ? 1 : 2);
  slash.items = [...prompts, ...cmds]
    .filter((x) => x.key.toLowerCase().includes(q) || x.label.toLowerCase().includes(q))
    .map((x, i) => [x, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || (rank(a[0]) === 0 ? (a[0].kind === 'cmd' ? -1 : 1) : 0) || a[1] - b[1])
    .map(([x]) => x)
    .slice(0, 12);
  if (!slash.items.length) return hideSlash();
  slash.sel = Math.min(slash.sel, slash.items.length - 1);
  slash.open = true;
  $('slashPop').hidden = false;
  $('slashPop').innerHTML = slash.items
    .map((x, i) => `<div class="slash-item ${i === slash.sel ? 'sel' : ''}" data-slash="${i}"><span class="pal-kind">${x.kind === 'prompt' ? '✎' : '/'}</span><b>${esc(x.label)}</b><span class="pal-hint">${esc(x.hint)}</span></div>`)
    .join('');
}
function hideSlash() {
  slash.open = false;
  slash.sel = 0;
  $('slashPop').hidden = true;
}
function pickSlash(i) {
  const x = slash.items[i];
  if (!x) return;
  hideSlash();
  if (x.kind === 'prompt') {
    $('input').value = '';
    usePrompt(x.p);
  } else {
    $('input').value = x.label + ' ';
    $('input').dispatchEvent(new Event('input'));
    hideSlash();
  }
}
function slashKey(e) {
  if (!slash.open) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    slash.sel = (slash.sel + (e.key === 'ArrowDown' ? 1 : -1) + slash.items.length) % slash.items.length;
    renderSlash();
  } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && slash.items.some((x) => x.kind === 'cmd' && x.label === $('input').value.trim())) {
    hideSlash(); // a fully typed command: let Return send it
    return false;
  } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
    pickSlash(slash.sel);
  } else if (e.key === 'Escape') {
    hideSlash();
  } else return false;
  e.preventDefault();
  e.stopPropagation();
  return true;
}

/* ---------- terminal ---------- */
const term = { open: false, history: JSON.parse(localStorage.getItem('termHistory') || '[]'), hpos: -1, state: new Map() };
function termState(id) {
  if (!term.state.has(id)) term.state.set(id, { out: '', cwd: '', running: false, loaded: false });
  return term.state.get(id);
}
function applyTermSetting() {
  const off = ui.settings.terminal === false;
  $('termToggle').hidden = off;
  if (off && term.open) toggleTerminal(false);
}
async function toggleTerminal(force) {
  if (ui.settings.terminal === false && force !== false) return toast('The terminal is turned off in Settings → Workspace');
  term.open = force === undefined ? !term.open : force;
  document.querySelector('.chat').classList.toggle('term-open', term.open);
  $('term').hidden = !term.open;
  if (term.open) {
    await loadTerm();
    $('termInput').focus();
  }
}
async function loadTerm() {
  const id = ui.active;
  if (!id) {
    $('termOut').textContent = 'Open a chat: the terminal runs in that chat’s folder.';
    $('termCwd').textContent = '';
    return;
  }
  const st = termState(id);
  if (!st.loaded && !st.loading) {
    st.loading = true;
    st.pending = [];
    try {
      const r = await api(`sessions/${id}/term`);
      Object.assign(st, { out: r.buffer, cwd: r.cwd, running: r.running, loaded: true });
      // Events that arrived while loading and are newer than the snapshot.
      for (const ev of st.pending) if (ev.seq > r.seq) applyTerm(st, ev);
    } catch (e) {
      st.out = e.message + '\n';
    }
    st.loading = false;
    st.pending = null;
  }
  if (id === ui.active) renderTerm();
}
function renderTerm() {
  if (!term.open) return;
  const st = termState(ui.active);
  const box = $('termOut');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.textContent = st.out || 'Commands run one at a time with bash in this chat’s folder. Interactive programs (editors, prompts, REPLs) are not supported. Ctrl+C stops the running command.\n';
  if (atBottom) box.scrollTop = box.scrollHeight;
  $('termCwd').textContent = st.cwd ? st.cwd.replace(/^\/(home|Users)\/[^/]+/, '~') : '';
  $('termStop').hidden = !st.running;
  $('termInput').placeholder = st.running ? 'Running… Ctrl+C to stop' : 'Type a command and press Return';
}
function termEvent(ev) {
  const st = termState(ev.id);
  if (st.loading) return st.pending.push(ev);
  if (!st.loaded) return;
  applyTerm(st, ev);
  if (ev.id === ui.active) renderTerm();
}
// After the event stream reconnects, output may have been missed: reload on next view.
function termReconnected() {
  for (const st of term.state.values()) if (!st.loading) st.loaded = false;
  if (term.open) loadTerm();
}
function applyTerm(st, ev) {
  if (ev.reset) st.out = '';
  if (ev.chunk) st.out = (st.out + ev.chunk).slice(-200_000);
  if (ev.cwd) st.cwd = ev.cwd;
  if (ev.running !== undefined) st.running = ev.running;
}
async function termRun() {
  const id = ui.active;
  const cmd = $('termInput').value;
  if (!id || !cmd.trim()) return;
  try {
    await api(`sessions/${id}/term`, { body: { command: cmd } });
    term.history = [cmd, ...term.history.filter((h) => h !== cmd)].slice(0, 100);
    localStorage.setItem('termHistory', JSON.stringify(term.history));
    term.hpos = -1;
    $('termInput').value = '';
  } catch (e) {
    toast(e.message);
  }
}
function termKey(e) {
  const id = ui.active;
  if (e.key === 'Enter') {
    e.preventDefault();
    termRun();
  } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && e.target.selectionStart === e.target.selectionEnd && !window.getSelection().toString()) {
    e.preventDefault();
    if (id && termState(id).running) api(`sessions/${id}/term`, { body: { signal: 'INT' } }).catch((x) => toast(x.message));
    else $('termInput').value = '';
  } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
    e.preventDefault();
    if (id) api(`sessions/${id}/term`, { body: { clear: true } }).catch(() => {});
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    term.hpos = Math.max(-1, Math.min(term.history.length - 1, term.hpos + (e.key === 'ArrowUp' ? 1 : -1)));
    $('termInput').value = term.hpos < 0 ? '' : term.history[term.hpos];
  } else if (e.key === 'Escape') {
    e.stopPropagation(); // don't stop Claude's turn
    $('input').focus();
  }
}

/* ---------- scheduled chats ---------- */
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function scheduleLabel(sc) {
  if (!sc) return '';
  if (sc.every === 'hourly') return `hourly at :${sc.time.slice(3)}`;
  if (sc.every === 'weekly') return `${DAYS[sc.day].slice(0, 3)} ${sc.time}`;
  return `${sc.every === 'weekdays' ? 'weekdays' : 'daily'} ${sc.time}`;
}
function openSchedule(s) {
  if (!s) return;
  const sc = s.schedule || { enabled: true, every: 'daily', time: '09:00', day: 1, text: '' };
  ui.scheduling = s.id;
  $('schedTitle').textContent = `Schedule ${num(s)}: ${s.title}`;
  $('schedEvery').value = sc.every;
  $('schedTime').value = sc.time;
  $('schedDay').value = String(sc.day ?? 1);
  $('schedText').value = sc.text || '';
  $('schedPlaybook').value = '';
  if (window.fillBookSelect) fillBookSelect('schedPlaybook', s.cwd, sc.playbook && sc.playbook.id).then(schedFields);
  $('schedEnabled').checked = sc.enabled !== false;
  $('schedRemove').hidden = !s.schedule;
  $('schedError').textContent = '';
  schedFields();
  $('schedDialog').showModal();
}
function schedFields() {
  $('schedDayRow').hidden = $('schedEvery').value !== 'weekly';
  const s = ui.sessions.get(ui.scheduling);
  const sc = s && s.schedule;
  $('schedNext').textContent = sc && sc.enabled && sc.nextRun ? `Next run ${new Date(sc.nextRun).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${sc.lastRun ? ` · last ran ${new Date(sc.lastRun).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}` : '';
  $('schedTextLabel').textContent = $('schedPlaybook').value ? 'Task for the playbook (its {task})' : 'Message';
  $('schedHint').textContent = $('schedEvery').value === 'hourly' ? 'Only the minutes are used: it runs at that minute every hour.' : `Times are in the server’s time zone.`;
}
async function saveSchedule(remove) {
  const id = ui.scheduling;
  const body = remove ? { remove: true } : { enabled: $('schedEnabled').checked, every: $('schedEvery').value, time: $('schedTime').value, day: Number($('schedDay').value), text: $('schedText').value, playbook: $('schedPlaybook').value ? { id: $('schedPlaybook').value } : null };
  try {
    await api(`sessions/${id}/schedule`, { body });
    $('schedDialog').close();
    toast(remove ? 'Schedule removed' : 'Schedule saved');
  } catch (e) {
    $('schedError').textContent = e.message;
  }
}

/* ---------- per-chat MCP allow-list ---------- */
const mcpPick = { id: null, servers: [] };
const mcpLimited = (s) => !!(s && s.prefs && Array.isArray(s.prefs.mcp));
async function openMcpPick(s) {
  mcpPick.id = s.id;
  $('mcpPickError').textContent = '';
  $('mcpPickList').textContent = 'Reading your configuration…';
  $('mcpPickDialog').showModal();
  try {
    const r = await api('mcp', { body: { action: 'configured', session: s.id } });
    mcpPick.servers = r.servers || [];
    const chosen = new Set(mcpLimited(s) ? s.prefs.mcp : mcpPick.servers.filter((x) => x.approved !== false).map((x) => x.name));
    $('mcpPickAll').checked = !mcpLimited(s);
    $('mcpPickList').innerHTML = mcpPick.servers.length
      ? mcpPick.servers.map((x, i) => `<label><input type="checkbox" data-mcp-i="${i}" ${chosen.has(x.name) && x.approved !== false ? 'checked' : ''} ${$('mcpPickAll').checked || x.approved === false ? 'disabled' : ''}> ${esc(x.name)} <span class="hint">${esc(x.scope)} · ${esc(x.type)}${x.approved === false ? ' · needs approval in Claude first' : ''}</span></label>`).join('')
      : '<p class="muted">No MCP servers are configured for this folder.</p>';
    $('mcpPickIntro').textContent = r.unattended ? 'Only the servers you tick are loaded in this chat’s turns. Unattended turns are also limited by the setting in Settings → Safety.' : 'Only the servers you tick are loaded in this chat’s turns. Nothing else is started.';
  } catch (e) {
    $('mcpPickList').textContent = '';
    $('mcpPickError').textContent = e.message;
  }
}
async function saveMcpPick() {
  const all = $('mcpPickAll').checked;
  const names = [...$('mcpPickList').querySelectorAll('[data-mcp-i]:checked')].map((b) => mcpPick.servers[Number(b.dataset.mcpI)].name);
  try {
    await api(`sessions/${mcpPick.id}/prefs`, { body: { mcp: all ? null : names } });
    $('mcpPickDialog').close();
  } catch (e) {
    $('mcpPickError').textContent = e.message;
  }
}
window.addEventListener('load', () => {
  // afterRenderChat is defined by a later script, so wrap it once everything has loaded.
  const afterRenderChat1 = afterRenderChat;
  afterRenderChat = function (s) {
    afterRenderChat1(s);
    const bar = $('cbar');
    if (!s || bar.hidden || s.demo) return;
    let btn = document.getElementById('mcpBtn');
    if (!btn) {
      bar.insertAdjacentHTML('beforeend', '<button type="button" class="cbar-btn" id="mcpBtn" title="Choose which MCP servers this chat may use"></button>');
      btn = document.getElementById('mcpBtn');
    }
    const on = mcpLimited(s);
    btn.textContent = on ? `MCP servers (${s.prefs.mcp.length}) •` : 'MCP servers';
    btn.classList.toggle('on', on);
  };
  document.addEventListener('click', (e) => {
    const s = ui.sessions.get(ui.active);
    if (s && e.target.closest('#mcpBtn')) openMcpPick(s);
  });
});

/* ---------- wiring ---------- */
function bindFeatures() {
  $('fileMention').onclick = () => {
    if (ui.viewing) mention(ui.viewing);
    $('fileDialog').close();
  };
  $('fileNext').onclick = nextChange;
  $('promptsList').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const p = (ui.prompts || []).find((x) => x.id === (b.dataset.promptUse || b.dataset.promptEdit || b.dataset.promptDel));
    if (!p) return;
    if (b.dataset.promptUse) {
      $('promptsDialog').close();
      usePrompt(p);
    } else if (b.dataset.promptEdit) {
      ui.editingPrompt = { ...p, fresh: true };
      renderPrompts();
    } else if (confirm(`Delete the saved prompt “${p.name}”?`)) {
      await api(`prompts/${p.id}`, { method: 'DELETE' }).catch((x) => toast(x.message));
    }
  });
  $('promptAdd').onclick = () => {
    ui.editingPrompt = { id: null, name: '', text: '', fresh: true };
    renderPrompts();
    $('promptName').focus();
  };
  $('promptCancel').onclick = () => {
    ui.editingPrompt = null;
    renderPrompts();
  };
  $('promptSave').onclick = savePrompt;
  $('slashPop').addEventListener('mousedown', (e) => {
    const it = e.target.closest('[data-slash]');
    if (!it) return;
    e.preventDefault();
    pickSlash(Number(it.dataset.slash));
  });
  $('termInput').addEventListener('keydown', termKey);
  $('termStop').onclick = () => ui.active && api(`sessions/${ui.active}/term`, { body: { signal: 'INT' } }).catch((x) => toast(x.message));
  $('termClose').onclick = () => toggleTerminal(false);
  $('termToggle').onclick = () => toggleTerminal();
  $('termOut').addEventListener('mouseup', () => !window.getSelection().toString() && $('termInput').focus());
  $('schedEvery').onchange = schedFields;
  $('schedPlaybook').onchange = schedFields;
  $('schedSave').onclick = () => saveSchedule(false);
  $('schedRemove').onclick = () => saveSchedule(true);
  $('mcpPickAll').onchange = () => $('mcpPickList').querySelectorAll('[data-mcp-i]').forEach((b) => (b.disabled = $('mcpPickAll').checked));
  $('mcpPickSave').onclick = saveMcpPick;
  $('usageMeter').onclick = () => window.openSettings && window.openSettings('account');
}
bindFeatures();
