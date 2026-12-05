'use strict';
/* Round 6: presence and "since you left", unread markers, claim receipts, the second review,
   protected paths and PR comments in dialogs, chats from GitHub issues, per-chat instructions
   and subagents, open in editor, end-of-day wrap-up, send to another chat, and the follow-up
   queue above the composer. Shares app.js globals (ui, api, esc, toast, open, num, …) and
   wraps a few render hooks from the earlier files. */

(() => {
  const f4 = { handoff: null, issues: { list: [], sel: new Set() }, wrap: { rows: [], sel: new Set() }, persona: null, seenSent: new Map() };
  const AWAY_MS = 20 * 60e3;
  const clientId = sessionStorage.getItem('ideClient') || (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  sessionStorage.setItem('ideClient', clientId);
  const visible = () => document.visibilityState === 'visible';
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const money = (n) => (!n ? '$0' : n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
  const ago = (t) => (t ? `${dur(Date.now() - t)} ago` : '');

  /* ---------- open in editor ---------- */
  const EDITORS = { vscode: 'VS Code', cursor: 'Cursor', windsurf: 'Windsurf', zed: 'Zed', jetbrains: 'JetBrains', custom: 'your editor' };
  const isAbs = (p) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);
  function joinAbs(base, rel) {
    rel = String(rel || '');
    if (!rel || isAbs(rel) || !base) return rel;
    return `${String(base).replace(/[\\/]+$/, '')}/${rel.replace(/^\.\//, '')}`;
  }
  function editorHref(p, line) {
    const st = ui.settings || {};
    if (!st.editor || !p || !isAbs(p)) return null;
    const path = String(p).replace(/\\/g, '/');
    const lead = path.startsWith('/') ? '' : '/';
    const l = Math.max(1, Number(line) || 1);
    if (st.editor === 'custom') {
      const tpl = String(st.editorUrl || '');
      if (!tpl.includes('{path}') || /^\s*(javascript|data|vbscript):/i.test(tpl)) return null;
      return tpl.replace(/\{path\}/g, () => encodeURI(path)).replace(/\{line\}/g, () => String(l));
    }
    const scheme = { vscode: 'vscode', cursor: 'cursor', windsurf: 'windsurf' }[st.editor];
    if (scheme) {
      return st.editorRemote
        ? `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(st.editorRemote)}${lead}${encodeURI(path)}:${l}`
        : `${scheme}://file${lead}${encodeURI(path)}:${l}`;
    }
    if (st.editor === 'zed') return `zed://file${lead}${encodeURI(path)}:${l}`;
    if (st.editor === 'jetbrains') return `idea://open?file=${encodeURIComponent(path)}&line=${l}`;
    return null;
  }
  function edLink(p, line, cls = 'ed-link') {
    const h = editorHref(p, line);
    return h ? `<a class="${cls}" href="${esc(h)}" title="Open in ${esc(EDITORS[ui.settings.editor] || 'your editor')}${line ? ` at line ${Number(line)}` : ''}">↗</a>` : '';
  }
  // Paths with a line number in a log (src/a.js:12:5) become editor links.
  function linkifyLog(html, base) {
    if (!ui.settings.editor) return html;
    return html.replace(/(^|[\s(“"'])((?:\.{0,2}\/)?[\w@.\-/\\]+\.[A-Za-z]\w{0,7}):(\d+)(?::\d+)?/gm, (m, pre, file, line) => {
      const h = editorHref(joinAbs(base, file), line);
      return h ? `${pre}<a class="log-link" href="${esc(h)}">${file}:${line}</a>${m.slice(pre.length + file.length + line.length + 1)}` : m;
    });
  }
  const chatDir = (s) => (s.worktree && !s.worktree.removed ? s.worktree.path : s.cwd);

  /* ---------- presence, unread and "since you left" ---------- */
  async function beat() {
    if (visible()) localStorage.setItem('lastHere', String(Date.now()));
    try {
      await api('presence', { body: { id: clientId, visible: visible() } });
    } catch {}
  }
  const unread = (s) => !s.demo && !s.archived && ((s.endedAt || 0) > (s.seenAt || 0) || (!!s.needsApproval && (s.lastActivity || 0) > (s.seenAt || 0)));
  function markSeen(s) {
    if (!s || !visible() || !unread(s)) return;
    const mark = Math.max(s.endedAt || 0, s.lastActivity || 0);
    if (f4.seenSent.get(s.id) === mark) return;
    f4.seenSent.set(s.id, mark);
    api('seen', { body: { ids: [s.id] } }).catch(() => f4.seenSent.delete(s.id));
  }
  // `last`: when a tab was last visible, read before this tab's own heartbeat moves it.
  async function maybeCatchUp(last) {
    if (last && Date.now() - last >= AWAY_MS) f4.awaySince = last; // for the palette's "Since you left"
    if (!last || Date.now() - last < AWAY_MS || f4.catchupShownFor === last) return;
    f4.catchupShownFor = last;
    let d;
    try {
      d = await api(`digest?since=${last}`);
    } catch {
      return;
    }
    if (!d.rows.length) return;
    f4.digest = d;
    const t = d.totals;
    const bar = $('catchup');
    bar.innerHTML = `<b>Since you left</b> <span class="muted">${dur(Date.now() - last)} ago</span> · ${pl(t.chats, 'chat')} worked · ${pl(t.turns, 'turn')}${t.waiting ? ` · <span class="warn-t">${t.waiting} waiting on you</span>` : ''}${t.problems ? ` · <span class="bad-t">${pl(t.problems, 'problem')}</span>` : ''} · ${money(t.cost)}
      <span class="spacer"></span><button class="wt-btn" data-cu="show">Show</button><button class="icon-btn" data-cu="close" title="Dismiss">✕</button>`;
    bar.hidden = false;
  }
  async function openDigest(since) {
    $('catchup').hidden = true;
    let d = f4.digest && f4.digest.since === since ? f4.digest : null;
    if (!d) {
      try {
        d = await api(`digest?since=${since}`);
      } catch (e) {
        return toast(e.message);
      }
    }
    f4.digest = d;
    const t = d.totals;
    const rows = d.rows
      .map((r) => {
        const tone = r.waiting ? 'warn' : r.failed || r.checks === 'fail' || r.events.some((e) => e.kind === 'problem') ? 'bad' : '';
        const bits = [r.turns ? `${pl(r.turns, 'turn')}${r.failed ? ` (${r.failed} failed)` : ''}` : '', r.cost ? money(r.cost) : '', r.checks ? `checks ${r.checks}` : '', r.pr ? `PR #${r.pr.number} ${String(r.pr.state || '').toLowerCase()}` : '', r.waiting ? `waiting for ${r.waiting === 'approval' ? 'an approval' : 'your reply'}` : ''].filter(Boolean);
        return `<div class="dg-row ${tone}"><div class="dg-head"><span class="ico">${esc(r.icon)}</span><a href="#" data-open-chat="${esc(r.id)}"><b>${String(r.number).padStart(4, '0')}: ${esc(r.title)}</b></a><span class="muted">${esc(r.repo || '')}</span><span class="spacer"></span><span class="muted">${esc(bits.join(' · '))}</span></div>
          ${r.events.length ? `<ul class="dg-ev">${r.events.map((e) => `<li class="${e.kind === 'problem' ? 'bad-t' : ''}">${esc(e.text)}</li>`).join('')}</ul>` : ''}
          ${r.reply ? `<div class="dg-reply">${esc(r.reply)}</div>` : ''}</div>`;
      })
      .join('');
    showLog(
      'Since you left',
      `<p class="muted">Since ${esc(new Date(d.since).toLocaleString())} · ${pl(t.chats, 'chat')} · ${pl(t.turns, 'turn')} · ${money(t.cost)}${t.waiting ? ` · ${t.waiting} waiting on you` : ''}</p>
      ${rows || '<p class="muted">Nothing happened.</p>'}
      <menu class="inline"><button type="button" data-dg-since="${Date.now() - 24 * 3600e3}">Last 24 hours</button><button type="button" data-wrapup>Wrap up the day…</button><span class="spacer"></span><button type="button" class="btn-primary" data-seen-all>Mark all read</button></menu>`,
    );
    f3.logFor = { kind: 'digest' };
  }

  /* ---------- claim receipts ---------- */
  const CLAIM = {
    verified: (c) => ['✓', `${c.label} ran`, `The last ${c.label} run in this turn passed after the last edit: ${c.command}`],
    stale: (c) => ['◌', `${c.label}: ran before later edits`, `“${c.quote}”: ${c.command} passed, but files were edited after it ran`],
    contradicted: (c) => ['✗', `${c.label}: the last run failed`, `“${c.quote}”, but the last run (${c.command}) failed`],
    none: (c) => ['?', `${c.label}: no run seen`, `“${c.quote}”, but no ${c.label} command ran in this turn`],
  };
  function claimsHtml(t, i) {
    if (!Array.isArray(t.claims) || !t.claims.length) return '';
    return `<div class="claims">${t.claims
      .map((c, k) => {
        const [icon, label, title] = (CLAIM[c.state] || CLAIM.none)(c);
        return `<button class="claim claim-${esc(c.state)}" data-claim="${i}:${k}" title="${esc(title)}">${icon} ${esc(label)}</button>`;
      })
      .join('')}</div>`;
  }
  function showClaim(s, i, k) {
    const t = s.transcript[i];
    const c = t && t.claims && t.claims[k];
    if (!c) return;
    const [icon, , title] = (CLAIM[c.state] || CLAIM.none)(c);
    showLog(`${icon} Claim check: ${c.label}`, `<p>${esc(title)}.</p>
      ${c.command ? `<p class="muted">Command: <code>${esc(c.command)}</code>${c.edited ? ` · edited afterwards: ${esc([].concat(c.edited).join(', '))}` : ''}</p>` : ''}
      ${c.output ? `<pre class="log">${linkifyLog(esc(c.output), chatDir(s))}</pre>` : ''}
      <p class="muted">The IDE compares what Claude says at the end of a turn with the commands that ran in it. It does not run anything itself.</p>
      <menu class="inline"><span class="spacer"></span>${c.state !== 'verified' ? `<button type="button" class="btn-primary" data-claim-ask="${esc(c.kind)}">Ask Claude to run it</button>` : ''}</menu>`);
    f3.logFor = { id: s.id, kind: 'claim' };
  }

  /* ---------- second review ---------- */
  const SEV = { bug: '🐞', risk: '⚠', question: '?', nit: '·' };
  function reviewBtn(s) {
    if (s.demo || !(s.baseSnapshot || (s.worktree && !s.worktree.removed))) return '';
    const r = s.review;
    if (!r) return '<button class="head-btn" id="review4Btn" title="Another model reads this chat’s changes against what you asked for, before you merge or ship">🔍 Second look</button>';
    if (r.state === 'running') return '<button class="head-btn" id="review4Btn" title="The second review is reading the changes">🔍 Reviewing…</button>';
    if (r.state === 'error') return `<button class="head-btn bad" id="review4Btn" title="${esc(r.error || '')}">🔍 Review failed</button>`;
    const open = (r.notes || []).filter((n) => !n.sent).length;
    const tone = r.verdict === 'blocking' ? 'bad' : r.verdict === 'concerns' ? 'warn' : 'rb-good';
    return `<button class="head-btn ${tone}" id="review4Btn" title="${esc(r.summary || '')}">🔍 ${r.verdict === 'looks-good' ? 'Looks good' : r.verdict === 'blocking' ? 'Blocking' : 'Concerns'}${open ? ` · ${open}` : ''}</button>`;
  }
  function noteHtml(n, s, base) {
    const file = n.file ? joinAbs(base, n.file) : '';
    return `<div class="rn rn-${esc(n.severity)}${n.sent ? ' sent' : ''}"><label class="rn-head"><input type="checkbox" data-rn="${esc(n.id)}" ${n.sent ? '' : 'checked'}><span class="rn-sev">${SEV[n.severity] || ''} ${esc(n.severity)}</span><b>${esc(n.title)}</b></label>
      <div class="rn-where"><code>${esc(n.file)}${n.line ? `:${n.line}` : ''}</code>${file ? edLink(file, n.line) : ''}${n.sent ? ` <span class="muted">· sent ${clock(n.sent)}</span>` : ''}</div>
      <div class="rn-detail">${md(n.detail)}</div></div>`;
  }
  function openSecondLook(s) {
    const r = s.review;
    const base = chatDir(s);
    let body;
    if (!r) {
      body = `<p>Another model reads this chat’s changes against what you asked for and pins likely bugs, risks and questions to files and lines. Each note can go back to Claude to fix.</p>
        <p class="muted">Uses ${esc(ui.settings.reviewBeforeMerge ? 'the review model; merges ask for a fresh review' : 'the review model')} (Settings → Safety &amp; watchdog). It costs a model call.</p>
        <menu class="inline"><span class="spacer"></span><button type="button" class="btn-primary" data-rv4="run">Review the changes</button></menu>`;
    } else if (r.state === 'running') {
      body = `<p><i class="set-spin"></i> Reading ${pl(r.files || 0, 'changed file')}${r.model ? ` with ${esc(r.model)}` : ''}… started ${clock(r.at)}.</p><menu class="inline"><span class="spacer"></span><button type="button" data-rv4="cancel">Cancel</button></menu>`;
    } else if (r.state === 'error') {
      body = `<p class="form-error">${esc(r.error || 'The review failed')}</p><menu class="inline"><button type="button" data-rv4="dismiss">Dismiss</button><span class="spacer"></span><button type="button" class="btn-primary" data-rv4="run">Try again</button></menu>`;
    } else {
      const notes = r.notes || [];
      body = `<p class="rv4-verdict rv4-${esc(r.verdict)}"><b>${r.verdict === 'looks-good' ? '✓ Looks good' : r.verdict === 'blocking' ? '✗ Blocking problems' : '⚠ Concerns'}</b> · ${esc(r.summary)}</p>
        <p class="muted">${pl(r.files || 0, 'file')} read at ${clock(r.at)}${r.model ? ` by ${esc(r.model)}` : ''}${r.cost ? ` · ${money(r.cost)}` : ''}${r.truncated ? ' · the diff was too long and was cut short' : ''}. If the files changed since, run it again.</p>
        <div class="rn-list">${notes.map((n) => noteHtml(n, s, base)).join('') || '<p class="muted">No notes.</p>'}</div>
        <menu class="inline"><button type="button" data-rv4="dismiss">Dismiss</button><button type="button" data-rv4="run">Run again</button>${notes.length ? '<button type="button" data-handoff-src="review">Send to another chat…</button>' : ''}<span class="spacer"></span>${notes.length ? '<button type="button" class="btn-primary" data-rv4="send">Send checked notes to Claude</button>' : ''}</menu>`;
    }
    showLog('Second look', body);
    f3.logFor = { id: s.id, kind: 'review4' };
  }
  async function reviewAct(s, act) {
    const body = { action: act };
    if (act === 'send') {
      body.ids = [...$('diffBody').querySelectorAll('[data-rn]:checked')].map((x) => x.dataset.rn);
      if (!body.ids.length) return toast('Check the notes to send');
    }
    try {
      await api(`sessions/${s.id}/review`, { body });
      if (act === 'send' || act === 'dismiss') $('diffDialog').close();
      if (act === 'send') toast('Sent the notes to Claude');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- PR review comments ---------- */
  function threadsHtml(s) {
    const th = (s.pr && s.pr.threads) || [];
    const open = th.filter((t) => !t.resolved);
    if (!th.length) return '';
    const base = chatDir(s);
    return `<h4>Review comments <span class="muted">${open.length} open${th.length > open.length ? ` · ${th.length - open.length} resolved` : ''}</span></h4>
      <div class="th-list">${open
        .map((t) => {
          const last = t.comments[t.comments.length - 1] || {};
          return `<div class="th${t.sentAt ? ' sent' : ''}"><label class="rn-head"><input type="checkbox" data-th="${esc(t.id)}" ${t.sentAt ? '' : 'checked'}><code>${esc(t.path || 'general')}${t.line ? `:${t.line}` : ''}</code>${t.path ? edLink(joinAbs(base, t.path), t.line) : ''}${t.outdated ? ' <span class="muted">outdated</span>' : ''}<span class="spacer"></span><span class="muted">${pl(t.comments.length, 'comment')}${t.sentAt ? ` · sent ${clock(t.sentAt)}` : ''}</span></label>
            ${t.comments.slice(-3).map((c) => `<div class="th-c"><b>@${esc(c.author)}</b> <span class="muted">${c.at ? clock(c.at) : ''}</span><div>${md(c.body.slice(0, 1200))}</div></div>`).join('')}
            <div class="th-acts">${last.url ? `<a href="${esc(last.url)}" target="_blank" rel="noopener">On GitHub</a>` : ''}<span class="spacer"></span><button type="button" class="mini-btn" data-th-reply="${esc(t.id)}">Reply…</button><button type="button" class="mini-btn" data-th-resolve="${esc(t.id)}">Resolve</button></div></div>`;
        })
        .join('') || '<p class="muted">Every thread is resolved.</p>'}</div>
      ${open.length ? '<menu class="inline"><span class="spacer"></span><button type="button" class="btn-primary" data-th-send>Send checked comments to Claude</button></menu>' : ''}`;
  }
  async function threadAct(s, b) {
    try {
      if (b.hasAttribute('data-th-send')) {
        const ids = [...$('diffBody').querySelectorAll('[data-th]:checked')].map((x) => x.dataset.th);
        if (!ids.length) return toast('Check the comments to send');
        await api(`sessions/${s.id}/pr`, { body: { action: 'send-threads', ids } });
        $('diffDialog').close();
        return toast('Sent the review comments to Claude');
      }
      if (b.dataset.thReply) {
        const text = prompt('Reply on GitHub:');
        if (!text || !text.trim()) return;
        const resolve = confirm('Resolve the thread too?');
        await api(`sessions/${s.id}/pr`, { body: { action: 'reply', threadId: b.dataset.thReply, body: text, resolve } });
        toast(resolve ? 'Replied and resolved' : 'Replied');
      }
      if (b.dataset.thResolve) {
        await api(`sessions/${s.id}/pr`, { body: { action: 'resolve', threadId: b.dataset.thResolve } });
        toast('Resolved');
      }
      const r = await api(`sessions/${s.id}/pr`, { body: { action: 'poll' } });
      if (r.pr) openPrState({ ...s, pr: r.pr });
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- send to another chat ---------- */
  function openHandoff(s, source) {
    f4.handoff = { from: s.id, source, to: null };
    const what = source.kind === 'item' ? { assistant: 'Claude’s reply', user: 'your message', diff: 'this change', agent: 'the subagent’s result', note: 'this note', warning: 'this note' }[(s.transcript[source.index] || {}).kind] || 'this item' : source.kind === 'checks' ? 'the checks output' : source.kind === 'review' ? 'the review notes' : 'the selected text';
    $('hoWhat').textContent = `Send ${what} from ${num(s)}: ${s.title} to another chat. It arrives as a quoted block that names where it came from; secrets are masked.`;
    $('hoFilter').value = '';
    $('hoNote').value = '';
    $('hoNow').checked = false;
    $('hoError').textContent = '';
    renderHandoffList();
    $('handoffDialog').showModal();
    $('hoFilter').focus();
  }
  function renderHandoffList() {
    const q = $('hoFilter').value.trim().toLowerCase();
    const list = [...ui.sessions.values()]
      .filter((x) => x.id !== f4.handoff.from && !x.archived && !x.demo)
      .filter((x) => !q || `${num(x)} ${x.title} ${x.repo}`.toLowerCase().includes(q))
      .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))
      .slice(0, 40);
    if (!list.some((x) => x.id === f4.handoff.to)) f4.handoff.to = list[0] ? list[0].id : null;
    $('hoList').innerHTML = list.length
      ? list.map((x) => `<label class="ho-row ${x.id === f4.handoff.to ? 'sel' : ''}"><input type="radio" name="hoTo" value="${esc(x.id)}" ${x.id === f4.handoff.to ? 'checked' : ''}><span class="ico">${esc(x.icon)}</span><b>${num(x)}: ${esc(x.title)}</b><span class="muted">${esc(x.repo || '')}${x.status === 'working' ? ' · working' : ''}</span></label>`).join('')
      : '<p class="muted">No other chat matches.</p>';
  }
  async function sendHandoff() {
    const h = f4.handoff;
    if (!h || !h.to) return ($('hoError').textContent = 'Choose a chat');
    $('hoGo').disabled = true;
    try {
      const r = await api(`sessions/${h.from}/handoff`, { body: { to: h.to, source: h.source, note: $('hoNote').value, now: $('hoNow').checked } });
      $('handoffDialog').close();
      const to = ui.sessions.get(h.to);
      toast(r.queued ? `Queued for ${to ? num(to) : 'that chat'}: it goes in after its turn` : `Sent to ${to ? num(to) : 'that chat'}`);
    } catch (e) {
      $('hoError').textContent = e.message;
    } finally {
      $('hoGo').disabled = false;
    }
  }

  /* ---------- per-chat instructions, output style and subagents ---------- */
  function personaSet(p) {
    return !!(p && (p.instructions || p.outputStyle || (p.agents && p.agents.length)));
  }
  function agentRow(a = {}) {
    return `<div class="ps-agent"><div class="ps-agent-head"><input class="ps-name" placeholder="name (lowercase-with-dashes)" value="${esc(a.name || '')}"><input class="ps-tools" placeholder="tools (optional): Read, Grep, Bash" value="${esc((a.tools || []).join(', '))}"><button type="button" class="icon-btn" data-ps-del title="Remove">✕</button></div>
      <input class="ps-desc" placeholder="When Claude should use it" value="${esc(a.description || '')}">
      <textarea class="ps-prompt" rows="3" placeholder="Its instructions">${esc(a.prompt || '')}</textarea></div>`;
  }
  function openPersona(s) {
    const p = s.prefs || {};
    f4.persona = s.id;
    $('psTitle').textContent = `Instructions for ${num(s)}: ${s.title}`;
    $('psInstr').value = p.instructions || '';
    $('psStyle').value = p.outputStyle || '';
    $('psAgents').innerHTML = (p.agents || []).map(agentRow).join('');
    $('psError').textContent = '';
    $('personaDialog').showModal();
  }
  function readAgents() {
    return [...$('psAgents').querySelectorAll('.ps-agent')]
      .map((el) => ({ name: el.querySelector('.ps-name').value.trim(), description: el.querySelector('.ps-desc').value.trim(), prompt: el.querySelector('.ps-prompt').value.trim(), tools: el.querySelector('.ps-tools').value.split(',').map((x) => x.trim()).filter(Boolean) }))
      .filter((a) => a.name || a.description || a.prompt);
  }
  async function savePersona() {
    try {
      await api(`sessions/${f4.persona}/prefs`, { body: { instructions: $('psInstr').value, outputStyle: $('psStyle').value.trim(), agents: readAgents() } });
      $('personaDialog').close();
      toast('Saved; it applies from the next turn');
    } catch (e) {
      $('psError').textContent = e.message;
    }
  }

  /* ---------- follow-ups ---------- */
  function renderFollowups(s) {
    const box = $('fups');
    const list = (s && s.followups) || [];
    box.hidden = !s || (!list.length && !s.followupsPaused);
    $('later').hidden = !s || !!s.demo;
    if (box.hidden) {
      box.dataset.sig = '';
      return (box.innerHTML = '');
    }
    const sig = JSON.stringify([s.id, list, s.followupsPaused]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.innerHTML = `<div class="fup-head"><b>⏱ Follow-ups</b><span class="muted">${list.length ? `${list.length} waiting` : ''}</span>${s.followupsPaused ? `<span class="fup-paused">Paused: ${esc(s.followupsPaused)}</span><button class="mini-btn" data-fup="resume">Resume</button>` : ''}<span class="spacer"></span>${list.length > 1 ? '<button class="mini-btn" data-fup="clear">Clear</button>' : ''}</div>
      ${list
        .map((f, i) => {
          const step = f.kind && f.kind !== 'message';
          const label = step ? { review: '🔍 Second look at the changes', pr: '⇪ Open a draft pull request' }[f.kind] || f.kind : f.text.slice(0, 300);
          return `<div class="fup${step ? ' fup-step' : ''}" data-fup-id="${esc(f.id)}"><span class="fup-n">${i + 1}</span>${f.playbook ? `<span class="fup-pb" title="From the playbook “${esc(f.playbook)}”">▶</span>` : ''}<span class="fup-text" title="${esc(step ? label : f.text)}">${esc(label)}</span>
          <select data-fup-when title="When it goes"><option value="turn" ${f.when === 'turn' ? 'selected' : ''}>after this turn</option><option value="checks" ${f.when === 'checks' ? 'selected' : ''}>after checks pass</option><option value="you" ${f.when === 'you' ? 'selected' : ''}>when you resume</option></select>
          <button class="icon-btn" data-fup="up" ${i ? '' : 'disabled'} title="Move up">↑</button>${step ? '' : '<button class="icon-btn" data-fup="edit" title="Edit">✎</button>'}<button class="icon-btn" data-fup="remove" title="Remove">✕</button></div>`;
        })
        .join('')}`;
  }
  async function fupAct(s, body) {
    try {
      const r = await api(`sessions/${s.id}/followups`, { body });
      if (body.action === 'resume' && r.sent === false) toast('Nothing to send yet; it waits for its condition');
    } catch (e) {
      toast(e.message);
    }
  }
  async function addLater(when) {
    const s = ui.sessions.get(ui.active);
    const text = $('input').value.trim();
    if (!s) return;
    if (!text) return toast('Type the message to send later');
    if (ui.attachments.length) return toast('A follow-up cannot carry images yet: send it now, or remove the images first');
    try {
      await api(`sessions/${s.id}/followups`, { body: { action: 'add', text, when } });
      $('input').value = '';
      $('input').dispatchEvent(new Event('input'));
      toast(when === 'checks' ? 'Queued: sent when the checks pass' : s.status === 'working' ? 'Queued: sent when this turn ends' : 'Sent');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- GitHub issues ---------- */
  function openIssues(cwd) {
    const s = ui.sessions.get(ui.active);
    $('isCwd').value = cwd || (s && !s.demo ? (s.worktree ? s.worktree.base : s.cwd) : '') || '';
    $('isError').textContent = '';
    f4.issues = { list: [], sel: new Set() };
    $('isList').innerHTML = '';
    if (window.fillBookSelect) fillBookSelect('isPlaybook', $('isCwd').value.trim(), $('isPlaybook').value);
    $('issuesDialog').showModal();
    loadIssues();
  }
  async function loadIssues() {
    $('isList').innerHTML = '<p class="muted pad">Loading issues…</p>';
    $('isError').textContent = '';
    const q = new URLSearchParams({ cwd: $('isCwd').value.trim(), q: $('isQ').value.trim(), label: $('isLabel').value.trim() });
    if (!q.get('cwd')) q.delete('cwd');
    // Picks belong to one repository: a search in another folder starts over.
    if (f4.issues.cwd !== q.get('cwd')) {
      f4.issues.sel = new Set();
      f4.issues.list = [];
      renderIssues();
      $('isList').innerHTML = '<p class="muted pad">Loading issues…</p>';
    }
    f4.issues.cwd = q.get('cwd');
    try {
      f4.issues.list = (await api(`issues?${q}`)).issues;
    } catch (e) {
      $('isList').innerHTML = '';
      return ($('isError').textContent = e.message);
    }
    renderIssues();
  }
  function renderIssues() {
    const { list, sel } = f4.issues;
    $('isList').innerHTML = list.length
      ? list.map((i) => `<label class="is-row"><input type="checkbox" data-issue="${i.number}" ${sel.has(i.number) ? 'checked' : ''}><b>#${i.number}</b><span class="is-title">${esc(i.title)}</span>${i.labels.map((l) => `<span class="rb">${esc(l)}</span>`).join('')}<span class="spacer"></span><span class="muted">${i.comments ? `💬 ${i.comments} · ` : ''}${i.updatedAt ? ago(i.updatedAt) : ''}</span></label>`).join('')
      : '<p class="muted pad">No open issues match.</p>';
    $('isCount').textContent = sel.size ? `${pl(sel.size, 'issue')} → ${pl(sel.size, 'chat')}` : '';
    $('isGo').disabled = !sel.size;
  }
  async function startIssues() {
    // The picks were made in the folder last searched: an edited folder needs a new search.
    if (($('isCwd').value.trim() || null) !== f4.issues.cwd) return ($('isError').textContent = 'The folder changed: search it first, then pick its issues');
    $('isGo').disabled = true;
    try {
      const r = await api('issues/start', {
        body: { cwd: $('isCwd').value.trim() || undefined, numbers: [...f4.issues.sel], worktree: $('isWorktree').checked, concurrency: Number($('isConc').value) || 2, prefix: $('isPrefix').value, playbook: $('isPlaybook').value ? { id: $('isPlaybook').value } : undefined, instructions: $('isInstr').value || undefined, unattended: $('isUnattended').checked },
      });
      $('issuesDialog').close();
      toast(`Started ${pl(r.ids.length, 'chat')} from issues`);
      ui.openWhenArrives = r.ids[0];
    } catch (e) {
      $('isError').textContent = e.message;
      $('isGo').disabled = false;
    }
  }

  /* ---------- wrap-up ---------- */
  const WSTATE = { dirty: ['Uncommitted', 'bad'], unmerged: ['Not merged', 'warn'], merged: ['Merged', 'good'], clean: ['Nothing to merge', 'good'], gone: ['Folder gone', ''], error: ['Error', 'bad'] };
  async function openWrapup() {
    $('wuBody').innerHTML = '<p class="muted pad">Looking at every worktree…</p>';
    $('wuError').textContent = '';
    if (!$('wrapupDialog').open) $('wrapupDialog').showModal();
    try {
      f4.wrap.rows = (await api('wrapup')).rows;
    } catch (e) {
      return ($('wuBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`);
    }
    // Safe to remove by default: merged or nothing to merge, and not running.
    f4.wrap.sel = new Set(f4.wrap.rows.filter((r) => (r.state === 'merged' || r.state === 'clean' || r.state === 'gone') && !r.running).map((r) => r.id));
    renderWrapup();
  }
  function renderWrapup(results = {}) {
    const rows = f4.wrap.rows;
    const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.round(b / 1e3)} KB`);
    $('wuBody').innerHTML = rows.length
      ? `<table class="wu"><thead><tr><th></th><th>Chat</th><th>Branch</th><th>State</th><th>Details</th></tr></thead><tbody>${rows
          .map((r) => {
            const [label, tone] = WSTATE[r.state] || [r.state, ''];
            const res = results[r.id];
            const bits = [r.uncommitted ? `${r.uncommitted} uncommitted` : '', r.ahead ? `${r.ahead} to merge` : '', r.behind ? `${r.behind} behind` : '', r.unpushed ? `${r.unpushed} unpushed` : r.unpushed === null && r.ahead ? 'not pushed' : '', r.checks ? `checks ${r.checks}` : '', r.pr ? `PR #${r.pr.number} ${String(r.pr.state || '').toLowerCase()}` : '', r.size ? `${mb(r.size.bytes)}${r.size.partial ? '+' : ''}` : '', r.running ? 'working now' : '', r.note || ''].filter(Boolean);
            return `<tr class="${res ? (res.ok ? 'wu-ok' : 'wu-bad') : ''}"><td><input type="checkbox" data-wu="${esc(r.id)}" ${f4.wrap.sel.has(r.id) ? 'checked' : ''}></td>
              <td><a href="#" data-open-chat="${esc(r.id)}">${esc(r.icon || '')} ${String(r.number).padStart(4, '0')}: ${esc(r.title)}</a></td>
              <td><code>${esc(r.branch || '')}</code>${r.baseBranch ? ` <span class="muted">→ ${esc(r.baseBranch)}</span>` : ''}${r.path ? edLink(r.path) : ''}</td>
              <td><span class="wu-st ${tone}">${esc(label)}</span></td><td class="muted">${esc(bits.join(' · '))}${res && !res.ok ? `<div class="bad-t">${esc(res.error)}</div>` : res ? '<div class="good-t">Done</div>' : ''}</td></tr>`;
          })
          .join('')}</tbody></table>`
      : '<p class="muted pad">No chat has a worktree left. All tidy.</p>';
    $('wuCount').textContent = f4.wrap.sel.size ? `${f4.wrap.sel.size} selected` : '';
    $('wuBtns').querySelectorAll('button').forEach((b) => (b.disabled = !f4.wrap.sel.size));
  }
  async function wrapupAct(action) {
    const ids = [...f4.wrap.sel];
    if (!ids.length) return;
    const words = { merge: 'Merge', push: 'Push', remove: 'Remove the worktrees of', archive: 'Archive' };
    if (!confirm(`${words[action]} ${pl(ids.length, 'chat')}?${action === 'remove' ? ' Only worktrees with nothing uncommitted or unmerged are removed.' : action === 'merge' ? ' Each merge passes its gates (checks, secrets, overlaps, protected paths, review); a refused one is listed with the reason.' : ''}`)) return;
    $('wuBtns').querySelectorAll('button').forEach((b) => (b.disabled = true));
    let r;
    try {
      r = await api('wrapup', { body: { action, ids } });
    } catch (e) {
      $('wuError').textContent = e.message;
      return renderWrapup();
    }
    const results = Object.fromEntries((r.results || []).map((x) => [x.id, x]));
    const ok = (r.results || []).filter((x) => x.ok).length;
    toast(`${ok} of ${ids.length} done`);
    try {
      f4.wrap.rows = (await api('wrapup')).rows;
    } catch {}
    f4.wrap.sel = new Set([...f4.wrap.sel].filter((id) => results[id] && !results[id].ok && f4.wrap.rows.some((x) => x.id === id)));
    // Keep removed rows visible with their result until the dialog is reopened.
    renderWrapup(results);
    refreshRepos();
  }

  /* ---------- wrapping earlier render hooks ---------- */
  const item0 = item;
  item = function (t, i) {
    let h = item0(t, i);
    const s = ui.sessions.get(ui.active);
    const ho = s && !s.demo ? `<button class="ho-btn" data-handoff="${i}" title="Send to another chat">↪</button>` : '';
    if (t.kind === 'assistant' && !t.live) h = h.replace(/<\/div>$/, () => `${claimsHtml(t, i)}${ho}</div>`);
    else if (t.kind === 'diff' && s) h = h.replace(' ⧉</span>', () => ` ⧉${edLink(joinAbs(chatDir(s), t.file))}</span>`).replace(/<\/div>$/, () => `${ho}</div>`);
    else if (t.kind === 'agent' && t.status !== 'running' && ho) h = `<div class="ho-wrap">${h}${ho}</div>`;
    return h;
  };
  const rowBadges0 = rowBadges;
  rowBadges = function (s) {
    let h = rowBadges0(s);
    const fu = (s.followups || []).length;
    const extra = [];
    if (unread(s) && !(s.id === ui.active && visible())) extra.push('<span class="rb rb-unread" title="New since you last looked">●</span>');
    if (fu) extra.push(`<span class="rb" title="${pl(fu, 'follow-up')} waiting${s.followupsPaused ? ` · paused: ${esc(s.followupsPaused)}` : ''}">⏱ ${fu}${s.followupsPaused ? ' ⏸' : ''}</span>`);
    if (s.review && s.review.state === 'done' && s.review.verdict === 'blocking') extra.push('<span class="rb rb-bad" title="The second review found blocking problems">🔍</span>');
    if (!extra.length) return h;
    return h ? h.replace('<span class="rbs">', () => `<span class="rbs">${extra.join('')}`) : ` <span class="rbs">${extra.join('')}</span>`;
  };
  const headExtras30 = headExtras3;
  headExtras3 = function (s) {
    const b = headExtras30(s);
    const rv = reviewBtn(s);
    if (rv) b.push(rv);
    const dir = chatDir(s);
    if (dir && ui.settings.editor && !s.demo) {
      const h = editorHref(dir);
      if (h) b.push(`<a class="head-btn" href="${esc(h)}" title="Open this chat’s folder in ${esc(EDITORS[ui.settings.editor] || 'your editor')}">↗ Editor</a>`);
    }
    return b;
  };
  const afterRenderChat0 = afterRenderChat;
  afterRenderChat = function (s) {
    afterRenderChat0(s);
    renderFollowups(s);
    const bar = $('cbar');
    if (s && !bar.hidden && !s.demo) {
      let btn = document.getElementById('personaBtn');
      if (!btn) {
        bar.insertAdjacentHTML('beforeend', '<button type="button" class="cbar-btn" id="personaBtn" title="Instructions, output style and subagents for this chat"></button>');
        btn = document.getElementById('personaBtn');
      }
      const on = personaSet(s.prefs);
      btn.textContent = on ? '✎ Instructions •' : '✎ Instructions';
      btn.classList.toggle('on', on);
    }
  };
  const renderReview0 = renderReview;
  renderReview = function () {
    renderReview0();
    const s = ui.sessions.get(rv.session);
    const d = rv.data;
    if (!s || !d || !d.files.length) return;
    const f = d.files.find((x) => x.path === rv.file) || d.files[0];
    const fh = $('reviewBody').querySelector('.rv-fh');
    if (fh && d.top && f.status !== 'deleted') fh.querySelector('[data-rv-open]')?.insertAdjacentHTML('beforebegin', edLink(joinAbs(d.top, f.path), (f.hunks[0] && /\+(\d+)/.exec(f.hunks[0].header) || [])[1], 'wt-btn ed-btn'));
    const notes = ((s.review && s.review.state === 'done' && s.review.notes) || []).filter((n) => n.file === f.path || f.path.endsWith(`/${n.file}`));
    if (notes.length && fh) fh.insertAdjacentHTML('afterend', `<div class="rn-inline"><b>🔍 Second look on this file</b>${notes.map((n) => noteHtml(n, s, d.top)).join('')}</div>`);
    // Mark files with notes in the list.
    const withNotes = new Set(((s.review && s.review.notes) || []).map((n) => n.file));
    $('reviewBody').querySelectorAll('[data-rv-file]').forEach((el) => {
      if (withNotes.has(el.dataset.rvFile)) el.querySelector('.rv-name').insertAdjacentHTML('afterbegin', '<span title="The second review has notes on this file">🔍 </span>');
    });
  };
  const paletteExtras0 = paletteExtras;
  paletteExtras = function (s) {
    const c = paletteExtras0(s);
    // lastHere moves every 30 seconds while the tab is open: use when you came back instead.
    c.push({ label: 'Since you left…', hint: 'what every chat did', run: () => openDigest(Math.min(f4.awaySince || Date.now(), Date.now() - 3600e3)) });
    c.push({ label: 'Wrap up the day…', hint: 'worktrees: merge, push, clean up', run: openWrapup });
    c.push({ label: 'Start chats from GitHub issues…', run: () => openIssues() });
    if (s && !s.demo) {
      c.push({ label: 'Second look: review this chat’s changes', run: () => openSecondLook(s) });
      c.push({ label: 'Instructions, output style and subagents for this chat…', run: () => openPersona(s) });
      const lastReply = s.transcript.map((t, i) => [t, i]).reverse().find(([t]) => t.kind === 'assistant' && !t.live);
      if (lastReply) c.push({ label: 'Send Claude’s last reply to another chat…', run: () => openHandoff(s, { kind: 'item', index: lastReply[1] }) });
      if ((s.followups || []).length) c.push({ label: 'Clear this chat’s follow-ups', run: () => fupAct(s, { action: 'clear' }) });
      const dir = chatDir(s);
      const h = dir && editorHref(dir);
      if (h) c.push({ label: `Open this chat’s folder in ${EDITORS[ui.settings.editor]}`, run: () => (location.href = h) });
      if (s.pr && (s.pr.threads || []).some((t) => !t.resolved && !t.sentAt)) c.push({ label: `Send PR #${s.pr.number} review comments to Claude`, run: () => api(`sessions/${s.id}/pr`, { body: { action: 'send-threads' } }).catch((e) => toast(e.message)) });
    }
    return c;
  };
  const triageItems0 = triageItems;
  triageItems = function () {
    const out = triageItems0();
    const have = new Set(out.map((it) => it.s.id));
    for (const s of ui.sessions.values()) {
      if (have.has(s.id) || s.archived || s.demo || s.status === 'working' || (s.snoozedUntil && s.snoozedUntil > Date.now())) continue;
      const lastA = [...s.transcript].reverse().find((t) => t.kind === 'assistant');
      const bad = lastA && (lastA.claims || []).find((c) => c.state === 'contradicted' || c.state === 'none');
      if (s.review && s.review.state === 'done' && s.review.verdict === 'blocking' && (s.review.notes || []).some((n) => !n.sent)) out.push({ s, why: 'review' });
      else if (s.pr && s.pr.state === 'OPEN' && (s.pr.threads || []).some((t) => !t.resolved && !t.sentAt)) out.push({ s, why: 'comments' });
      else if (bad && unread(s)) out.push({ s, why: 'claim', claim: bad });
    }
    return out;
  };
  const triageReason0 = triageReason;
  triageReason = function (it) {
    const s = it.s;
    if (it.why === 'review') return `<b>The second review found blocking problems</b>: ${esc(s.review.summary)}`;
    if (it.why === 'comments') return `<b>PR #${s.pr.number}: ${pl(s.pr.threads.filter((t) => !t.resolved && !t.sentAt).length, 'new review comment')}</b>`;
    if (it.why === 'claim') return `<b>Said “${esc(it.claim.quote)}”</b>: ${it.claim.state === 'none' ? `no ${esc(it.claim.label)} run in that turn` : 'the last run failed'}`;
    return triageReason0(it);
  };

  /* ---------- wiring ---------- */
  function bind() {
    document.addEventListener('visibilitychange', () => {
      if (visible()) {
        maybeCatchUp(Number(localStorage.getItem('lastHere')) || 0);
        markSeen(ui.sessions.get(ui.active));
      }
      beat();
    });
    setInterval(beat, 30_000);
    $('catchup').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cu]');
      if (!b) return;
      if (b.dataset.cu === 'show' && f4.digest) openDigest(f4.digest.since);
      $('catchup').hidden = true;
    });
    $('chatHead').addEventListener('click', (e) => {
      const s = ui.sessions.get(ui.active);
      if (s && e.target.closest('#review4Btn')) openSecondLook(s);
    });
    $('cbar').addEventListener('click', (e) => {
      const s = ui.sessions.get(ui.active);
      if (s && e.target.closest('#personaBtn')) openPersona(s);
    });
    $('transcript').addEventListener('mousedown', (e) => {
      // Remember a selection inside the item before the click clears it.
      const b = e.target.closest('[data-handoff]');
      if (!b) return;
      const sel = window.getSelection();
      const host = b.parentElement;
      f4.selection = sel && !sel.isCollapsed && host.contains(sel.anchorNode) ? sel.toString() : '';
    });
    $('transcript').addEventListener('click', (e) => {
      const s = ui.sessions.get(ui.active);
      if (!s) return;
      const c = e.target.closest('[data-claim]');
      if (c) {
        const [i, k] = c.dataset.claim.split(':').map(Number);
        return showClaim(s, i, k);
      }
      const h = e.target.closest('[data-handoff]');
      if (h) {
        const text = f4.selection;
        f4.selection = '';
        return openHandoff(s, text ? { kind: 'text', text } : { kind: 'item', index: Number(h.dataset.handoff) });
      }
    });
    $('diffBody').addEventListener('click', async (e) => {
      const s = ui.sessions.get((f3.logFor && f3.logFor.id) || ui.active);
      const b = e.target.closest('button, a');
      if (!b) return;
      if (b.hasAttribute('data-seen-all')) {
        await api('seen', { body: { all: true } }).catch((x) => toast(x.message));
        return $('diffDialog').close();
      }
      if (b.dataset.dgSince) return openDigest(Number(b.dataset.dgSince));
      if (b.hasAttribute('data-wrapup')) {
        $('diffDialog').close();
        return openWrapup();
      }
      if (!s) return;
      if (b.dataset.rv4) return reviewAct(s, b.dataset.rv4);
      if (b.dataset.handoffSrc) {
        $('diffDialog').close();
        return openHandoff(s, { kind: b.dataset.handoffSrc });
      }
      if (b.dataset.claimAsk) {
        $('diffDialog').close();
        const k = b.dataset.claimAsk;
        const word = { tests: 'the tests', build: 'the build', lint: 'the linter', types: 'the type check' }[k] || k;
        return api(`sessions/${s.id}/message`, { body: { text: `You said ${word} pass, but I don’t see a successful run of ${word} after your last edit. Run ${word} now and show me the result; fix anything that fails.` } }).catch((x) => toast(x.message));
      }
      if (b.hasAttribute('data-th-send') || b.dataset.thReply || b.dataset.thResolve) return threadAct(s, b);
    });
    // Handoff dialog.
    $('hoFilter').addEventListener('input', renderHandoffList);
    $('hoFilter').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendHandoff();
      }
    });
    $('hoList').addEventListener('change', (e) => {
      if (e.target.name === 'hoTo') {
        f4.handoff.to = e.target.value;
        renderHandoffList();
      }
    });
    $('hoGo').onclick = sendHandoff;
    // Persona dialog.
    $('psAdd').onclick = () => $('psAgents').insertAdjacentHTML('beforeend', agentRow());
    $('psAgents').addEventListener('click', (e) => {
      if (e.target.closest('[data-ps-del]')) e.target.closest('.ps-agent').remove();
    });
    $('psSave').onclick = savePersona;
    // Follow-ups.
    $('later').onclick = (e) => addLater(e.shiftKey ? 'checks' : 'turn');
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.target === $('input') && e.key === 'Enter' && e.altKey && !e.isComposing) {
          e.preventDefault();
          e.stopImmediatePropagation();
          addLater(e.shiftKey ? 'checks' : 'turn');
        }
      },
      true,
    );
    $('fups').addEventListener('click', async (e) => {
      const s = ui.sessions.get(ui.active);
      const b = e.target.closest('[data-fup]');
      if (!s || !b) return;
      const row = b.closest('[data-fup-id]');
      const id = row && row.dataset.fupId;
      const act = b.dataset.fup;
      if (act === 'edit') {
        const f = (s.followups || []).find((x) => x.id === id);
        const text = f && prompt('Edit the follow-up:', f.text);
        if (text === null || text === undefined) return;
        return fupAct(s, { action: 'edit', id, text });
      }
      if (act === 'clear' && !confirm('Remove every follow-up of this chat?')) return;
      fupAct(s, act === 'up' ? { action: 'move', id, dir: 'up' } : { action: act, id });
    });
    $('fups').addEventListener('change', (e) => {
      const s = ui.sessions.get(ui.active);
      const sel = e.target.closest('[data-fup-when]');
      if (s && sel) fupAct(s, { action: 'edit', id: sel.closest('[data-fup-id]').dataset.fupId, when: sel.value });
    });
    // Issues.
    $('newIssues').onclick = () => {
      const cwd = $('newCwd').value.trim();
      $('newDialog').close();
      openIssues(cwd);
    };
    $('isSearch').onclick = loadIssues;
    ['isQ', 'isLabel', 'isCwd'].forEach((id) =>
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          loadIssues();
        }
      }),
    );
    $('isList').addEventListener('change', (e) => {
      const n = Number(e.target.dataset.issue);
      if (!n) return;
      if (e.target.checked) f4.issues.sel.add(n);
      else f4.issues.sel.delete(n);
      renderIssues();
    });
    $('isGo').onclick = startIssues;
    // Wrap-up.
    $('wuBody').addEventListener('change', (e) => {
      const id = e.target.dataset.wu;
      if (!id) return;
      if (e.target.checked) f4.wrap.sel.add(id);
      else f4.wrap.sel.delete(id);
      renderWrapup();
    });
    $('wuBody').addEventListener('click', (e) => {
      const a = e.target.closest('[data-open-chat]');
      if (!a) return;
      e.preventDefault();
      $('wrapupDialog').close();
      open(a.dataset.openChat);
    });
    $('wuBtns').addEventListener('click', (e) => {
      const b = e.target.closest('[data-wu-act]');
      if (b) wrapupAct(b.dataset.wuAct);
    });
    $('wuRefresh').onclick = openWrapup;
  }

  // Called from connect() via onSession3.
  const onSession30 = onSession3;
  onSession3 = function (s, prev) {
    onSession30(s, prev);
    if (s.id === ui.active) markSeen(s);
    if ($('diffDialog').open && f3.logFor && f3.logFor.id === s.id) {
      if (f3.logFor.kind === 'review4' && JSON.stringify((prev || {}).review) !== JSON.stringify(s.review)) openSecondLook(s);
    }
  };
  const open0 = open;
  open = function (id) {
    open0(id);
    markSeen(ui.sessions.get(id));
  };
  const openPrState0 = openPrState;
  openPrState = function (s) {
    // The dialog is rebuilt on every update of the chat: keep what was checked.
    const was = $('diffDialog').open && f3.logFor && f3.logFor.kind === 'pr' && f3.logFor.id === s.id ? new Map([...$('diffBody').querySelectorAll('[data-th]')].map((x) => [x.dataset.th, x.checked])) : null;
    openPrState0(s);
    const th = threadsHtml(s);
    if (th) $('diffBody').insertAdjacentHTML('beforeend', th);
    if (was) $('diffBody').querySelectorAll('[data-th]').forEach((x) => was.has(x.dataset.th) && (x.checked = was.get(x.dataset.th)));
  };
  const checksHtml0 = checksHtml;
  checksHtml = function (s) {
    let h = checksHtml0(s);
    h = h.replace(/(<pre class="log">)([\s\S]*?)(<\/pre>)/, (m, a, body, z) => a + linkifyLog(body, chatDir(s)) + z);
    if (s.checks && s.checks.log) h = h.replace('<span class="spacer"></span>', '<button type="button" data-handoff-src="checks">Send to another chat…</button><span class="spacer"></span>');
    return h;
  };

  // After the first state arrives (app.js init calls it).
  window.afterInit = function () {
    const id = new URLSearchParams(location.search).get('chat');
    if (id && ui.sessions.has(id)) {
      open(id);
      history.replaceState(null, '', location.pathname);
    }
    const last = Number(localStorage.getItem('lastHere')) || 0;
    beat().then(() => maybeCatchUp(last));
    markSeen(ui.sessions.get(ui.active));
  };
  window.ideEditorHref = editorHref; // for the file viewer
  window.ideEdLink = edLink;
  bind();
})();
