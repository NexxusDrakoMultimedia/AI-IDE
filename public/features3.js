'use strict';
/* Worktree setup, checks, triage inbox, batches, sync, overlap warnings, the watchdog card,
   the secret scanner, Stop everything, the setup check, the folder picker and shipping pull
   requests. Shares app.js globals (ui, api, esc, toast, open, num, …). */

const f3 = { overlaps: {}, triage: { sel: 0, items: [] }, browse: { path: '' }, pr: null };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const shortTime = (ms) => (!ms ? '' : ms < 60e3 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60e3)}m ${String(Math.round((ms % 60e3) / 1000)).padStart(2, '0')}s`);

/* ---------- badges on rows and in the chat header ---------- */
const CHECK_ICON = { pass: '✓', fail: '✗', error: '✗', stale: '◌', running: '…' };
function checksChip(c, id) {
  if (!c || !c.state) return '';
  const label = c.state === 'running' ? (c.queued ? 'checks queued' : 'checks running') : c.state === 'pass' ? 'checks pass' : c.state === 'stale' ? 'checks stale' : 'checks failed';
  return `<span class="chk chk-${c.state}" ${id ? `id="${id}" role="button" tabindex="0"` : ''} title="${esc(c.command || 'Checks')}${c.ms ? ` · ${shortTime(c.ms)}` : ''}">${CHECK_ICON[c.state] || ''} ${label}</span>`;
}
function rowBadges(s) {
  const b = [];
  if (s.demo) b.push('<span class="rb rb-sample" title="A sample chat from the demo">Sample</span>');
  if (s.batch && s.batch.state === 'queued') b.push(`<span class="rb" title="Waiting for a slot in its batch">${s.batch.held ? '⏸ held' : '⏳ queued'}</span>`);
  if (s.setup && s.setup.state === 'running') b.push('<span class="rb" title="Setting up its worktree">⚙ setup</span>');
  if (s.setup && s.setup.state === 'failed') b.push('<span class="rb rb-bad" title="Worktree setup failed">⚙ setup failed</span>');
  if (s.checks && s.checks.state && s.checks.state !== 'running') b.push(`<span class="rb chk-${s.checks.state}" title="${esc(s.checks.command || '')}">${CHECK_ICON[s.checks.state]}</span>`);
  const o = f3.overlaps[s.id];
  if (o && o.length) b.push(`<span class="rb rb-warn" title="Also edited in ${esc(o.map((x) => `${num(x)}: ${x.files.join(', ')}`).join('; '))}">⇄ ${o.map((x) => num(x)).join(', ')}</span>`);
  if (s.pr) b.push(`<span class="rb ${prTone(s.pr)}" title="${esc(prText(s.pr))}">PR #${s.pr.number}</span>`);
  if (s.snoozedUntil && s.snoozedUntil > Date.now()) b.push(`<span class="rb" title="Snoozed until ${esc(clock(s.snoozedUntil))}">💤</span>`);
  if (s.unattended) b.push('<span class="rb" title="Unattended: the unattended permission mode and a stricter watchdog">🤖</span>');
  return b.length ? ` <span class="rbs">${b.join('')}</span>` : '';
}
function secretBadge(t) {
  if (!t.secrets || !t.secrets.length) return '';
  return `<span class="secret-badge" title="${esc(t.secrets.map((h) => `${h.label}: ${h.preview}`).join('\n'))}">⚠ possible ${esc(t.secrets[0].label)}${t.secrets.length > 1 ? ` +${t.secrets.length - 1}` : ''}</span>`;
}
function prTone(p) {
  if (p.state === 'MERGED') return 'rb-good';
  if (p.state === 'CLOSED') return '';
  if (p.checks && p.checks.fail) return 'rb-bad';
  if (p.review === 'CHANGES_REQUESTED') return 'rb-warn';
  if (p.checks && !p.checks.pending && p.review === 'APPROVED') return 'rb-good';
  return '';
}
function prText(p) {
  const bits = [p.state === 'OPEN' ? (p.draft ? 'draft' : 'open') : String(p.state || '').toLowerCase()];
  if (p.review) bits.push({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'review required' }[p.review] || p.review.toLowerCase());
  if (p.checks) bits.push(`checks ${p.checks.pass}✓ ${p.checks.fail}✗${p.checks.pending ? ` ${p.checks.pending}…` : ''}`);
  if (p.error) bits.push(p.error);
  return bits.join(' · ');
}
function headExtras3(s) {
  const b = [];
  if (s.setup && (s.setup.state === 'running' || s.setup.state === 'failed')) b.push(`<button class="head-btn ${s.setup.state === 'failed' ? 'bad' : ''}" id="setupBtn" title="Worktree setup: ${esc(s.setup.command || 'copy files')}">${s.setup.state === 'running' ? '⚙ Setting up…' : '⚙ Setup failed'}</button>`);
  if (s.checks && s.checks.state) b.push(`<button class="head-btn chk-${s.checks.state}" id="checksBtn" title="${esc(s.checks.command || '')}">${CHECK_ICON[s.checks.state]} ${s.checks.state === 'running' ? 'Checks…' : s.checks.state === 'pass' ? 'Checks pass' : s.checks.state === 'stale' ? 'Checks stale' : 'Checks failed'}</button>`);
  else if (s.cwd && !s.demo) b.push('<button class="head-btn" id="checksBtn" title="Run the repository’s checks (tests, lint) in this chat’s folder">✓ Checks</button>');
  const o = f3.overlaps[s.id];
  if (o && o.length) b.push(`<button class="head-btn warn" id="overlapBtn" title="Other chats edited the same files">⇄ Overlaps ${o.map((x) => num(x)).join(', ')}</button>`);
  if (s.pr) b.push(`<button class="head-btn ${prTone(s.pr)}" id="prBtn" title="${esc(prText(s.pr))}">⇪ PR #${s.pr.number} · ${esc(prText(s.pr).split(' · ').slice(0, 2).join(' · '))}</button>`);
  else if ((s.worktree && !s.worktree.removed) || s.cwd) b.push('<button class="head-btn" id="prBtn" title="Claude drafts a pull request; the IDE pushes and opens it with gh">⇪ Ship</button>');
  if (s.unattended) b.push('<span class="head-btn" title="Unattended chat">🤖 Unattended</span>');
  return b;
}

/* ---------- the watchdog card ---------- */
function itemExtra(t) {
  if (t.kind === 'resume-repair') {
    if (t.resolved) return `<div class="ap-done">Claude’s saved session was missing · ${t.resolved === 'briefing' ? 'continued in a new session with a summary' : 'tried again unchanged'}</div>`;
    return `<div class="wd-card" data-resume-card="${esc(t.id)}">
    <div class="ap-kind">SESSION NOT FOUND</div>
    <div class="ap-title">Claude’s saved session for this chat is gone</div>
    <div class="ap-sub">Your message was not sent and nothing in your folder changed. Continue in a new session with a short summary of this chat so far (credentials removed), or try again unchanged, for example if the session is only temporarily out of reach.</div>
    <div class="ap-btns"><button class="ap-yes" data-resume-act="briefing" data-resume-id="${esc(t.id)}">Continue with a summary</button>
      <button class="ap-no" data-resume-act="retry" data-resume-id="${esc(t.id)}">Try again unchanged</button></div></div>`;
  }
  if (t.kind !== 'watchdog') return '';
  if (t.resolved) return `<div class="ap-done">Watchdog: ${esc(t.reason)} · continued</div>`;
  return `<div class="wd-card" data-wd="${esc(t.id)}">
    <div class="ap-kind">🐕 ${t.limitOnly ? 'SPEND LIMIT REACHED' : 'STOPPED BY THE WATCHDOG'}${t.unattended ? ' · UNATTENDED LIMITS' : ''}</div>
    <div class="ap-title">${esc(t.reason.charAt(0).toUpperCase() + t.reason.slice(1))}</div>
    <div class="ap-sub">${t.tools ? `${plural(t.tools, 'tool call')} this turn. ` : ''}Check what it was doing before letting it go on. Limits are in Settings → Safety &amp; watchdog.</div>
    <div class="ap-btns"><button class="ap-yes" data-wd-act="continue" data-wd-id="${esc(t.id)}">Continue</button>
      <button class="ap-always" data-wd-act="hint" data-wd-id="${esc(t.id)}">Continue with a hint…</button>
      ${t.rewindTo ? `<button class="ap-no" data-wd-act="rewind" data-wd-to="${esc(t.rewindTo)}">Rewind files…</button>` : ''}</div></div>`;
}
async function watchdogAct(btn) {
  const s = ui.sessions.get(ui.active);
  if (!s) return;
  if (btn.dataset.wdAct === 'rewind') return openRewind(btn.dataset.wdTo);
  let hint = '';
  if (btn.dataset.wdAct === 'hint') {
    hint = prompt('What should Claude do differently?');
    if (hint === null || !hint.trim()) return;
  }
  btn.disabled = true;
  try {
    await api(`sessions/${s.id}/watchdog`, { body: { action: 'continue', cardId: btn.dataset.wdId, hint } });
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
  }
}

/* ---------- log dialog (setup, checks) ---------- */
function showLog(title, html) {
  $('diffTitle').textContent = title;
  $('diffBody').innerHTML = html;
  if (!$('diffDialog').open) $('diffDialog').showModal();
}
function setupHtml(s) {
  const st = s.setup || {};
  const bits = [];
  if (st.copied && st.copied.length) bits.push(`Copied ${st.copied.map((f) => `<code>${esc(f)}</code>`).join(', ')}`);
  if (st.missing && st.missing.length) bits.push(`Not in the main checkout: ${st.missing.map((f) => `<code>${esc(f)}</code>`).join(', ')}`);
  const queued = (s.setupQueue || []).length;
  return `<p class="muted">${st.state === 'running' ? 'Running' : st.state === 'failed' ? `<b class="bad">Failed</b>: ${esc(st.error || '')}` : esc(st.state || '')}${st.command ? ` · <code>${esc(st.command)}</code>` : ''}${st.ms ? ` · ${shortTime(st.ms)}` : ''}</p>
    ${bits.length ? `<p class="muted">${bits.join(' · ')}</p>` : ''}
    ${queued ? `<p>${plural(queued, 'message')} will go to Claude once setup finishes.</p>` : ''}
    <pre class="log">${esc(st.log || '(no output yet)')}</pre>
    <menu class="inline">${st.state === 'failed' || st.state === 'running' ? `<button type="button" data-setup="skip">Skip setup${queued ? ' and send' : ''}</button>` : ''}${st.state === 'failed' ? '<button type="button" class="btn-primary" data-setup="retry">Retry</button>' : ''}<button type="button" data-repo-settings>Repository settings…</button></menu>`;
}
function checksHtml(s) {
  const c = s.checks || {};
  return `<p class="muted">${checksChip(c)}${c.command ? ` · <code>${esc(c.command)}</code>` : ''}${c.code !== undefined && c.code !== null ? ` · exit ${c.code}` : ''}${c.ms ? ` · ${shortTime(c.ms)}` : ''}${c.at ? ` · ${clock(c.at)}` : ''}</p>
    ${c.state === 'stale' ? '<p>The files changed since these checks ran.</p>' : ''}
    <pre class="log">${esc(c.log || (c.state ? '(no output)' : 'The checks have not run in this chat yet.'))}</pre>
    <menu class="inline"><button type="button" data-repo-settings>Repository settings…</button><span class="spacer"></span>
      ${c.state === 'running' ? '<button type="button" data-checks="cancel">Cancel</button>' : '<button type="button" data-checks="run">Run checks</button>'}
      ${c.state === 'fail' || c.state === 'error' ? '<button type="button" class="btn-primary" data-checks="send">Send failure to Claude</button>' : ''}</menu>`;
}
async function openChecks(s) {
  if (!s.checks || !s.checks.state) {
    // Nothing yet: run them if a command is set, else ask for one.
    try {
      const rc = await api(`repo-config?cwd=${encodeURIComponent(s.worktree && !s.worktree.removed ? s.worktree.base : s.cwd)}`);
      if (!rc.config.checks.command) return openRepoSettings(s, { focus: 'checks', detected: rc });
      await api(`sessions/${s.id}/checks`, { body: { action: 'run' } });
      toast('Running the checks…');
    } catch (e) {
      toast(e.message);
    }
    return;
  }
  f3.logFor = { id: s.id, kind: 'checks' };
  showLog(`Checks · ${num(s)}: ${s.title}`, checksHtml(s));
}
function openSetup(s) {
  f3.logFor = { id: s.id, kind: 'setup' };
  showLog(`Worktree setup · ${num(s)}: ${s.title}`, setupHtml(s));
}
// Keep an open log dialog current as the session changes.
function refreshLog(s) {
  if (!f3.logFor || f3.logFor.id !== s.id || !$('diffDialog').open) return;
  if (f3.logFor.kind === 'pr') {
    if (s.pr) openPrState(s);
    return;
  }
  if (f3.logFor.kind !== 'checks' && f3.logFor.kind !== 'setup') return;
  const pre = $('diffBody').querySelector('pre.log');
  const atEnd = pre && pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
  $('diffBody').innerHTML = f3.logFor.kind === 'checks' ? checksHtml(s) : setupHtml(s);
  const p2 = $('diffBody').querySelector('pre.log');
  if (p2 && atEnd) p2.scrollTop = p2.scrollHeight;
}

/* ---------- repository settings: setup recipe, checks, secret allowlist ---------- */
async function openRepoSettings(s, { detected } = {}) {
  const cwd = s.worktree && !s.worktree.removed ? s.worktree.base : s.cwd;
  let rc = detected;
  try {
    rc = rc || (await api(`repo-config?cwd=${encodeURIComponent(cwd)}`));
  } catch (e) {
    return toast(e.message);
  }
  f3.repo = { cwd };
  const c = rc.config;
  $('repoTitle').textContent = `Repository settings · ${rc.name}`;
  $('repoError').textContent = '';
  $('repoBody').innerHTML = `
    <h4>Worktree setup</h4>
    <p class="muted">Runs when a chat gets its own worktree. Its first message waits until setup finishes.</p>
    <label>Files to copy from the main checkout, one per line (files git does not track, such as .env) <textarea id="rcCopy" rows="3" placeholder=".env&#10;config/local.json">${esc(c.setup.copy.join('\n'))}</textarea></label>
    <label>Setup command <input id="rcSetup" value="${esc(c.setup.command)}" placeholder="npm ci"></label>
    <h4>Checks</h4>
    <p class="muted">Tests or lint, run in the chat’s folder after a turn that changed files. Merge warns when they failed or are out of date.</p>
    <label>Checks command <input id="rcChecks" value="${esc(c.checks.command)}" placeholder="${esc(rc.detected.checks || 'npm test')}"></label>
    ${rc.detected.checks && rc.detected.checks !== c.checks.command ? `<p class="muted">Found in the repository: <code>${esc(rc.detected.checks)}</code> <button type="button" class="mini-btn" id="rcUseDetected">Use it</button></p>` : ''}
    <label class="check"><input type="checkbox" id="rcAuto" ${c.checks.auto ? 'checked' : ''}> Run automatically after each turn that changed files</label>
    <label>When they fail, send the failure to Claude automatically up to <input id="rcFix" type="number" min="0" max="5" value="${c.checks.autoFix}" class="narrow"> times (0: never)</label>
    <label>Time limit <input id="rcTimeout" type="number" min="10" max="3600" value="${c.checks.timeoutSec}" class="narrow"> seconds</label>
    <h4>Protected paths</h4>
    <p class="muted">Claude asks before editing these (unattended chats may not edit them at all), and a merge that touches them asks first. One pattern per line, like .gitignore. On top of Settings → Safety &amp; watchdog: <code>${esc((rc.protectDefaults || []).join(', ') || 'none')}</code></p>
    <label>Also protect in this repository <textarea id="rcProtect" rows="3" placeholder="infra/**&#10;package-lock.json">${esc((c.protect || []).join('\n'))}</textarea></label>
    <h4>Secret scanner</h4>
    <p class="muted">${c.secretsAllow.length ? `${plural(c.secretsAllow.length, 'value')} marked as not secret. <button type="button" class="mini-btn" id="rcClearAllow">Forget them</button>` : 'Nothing marked as not secret.'}</p>`;
  $('repoDialog').showModal();
  const use = document.getElementById('rcUseDetected');
  if (use) use.onclick = () => ($('rcChecks').value = rc.detected.checks);
  const clr = document.getElementById('rcClearAllow');
  if (clr) clr.onclick = () => ((f3.repo.clearAllow = true), (clr.parentNode.textContent = 'The list will be cleared when you save.'));
}
async function saveRepoSettings() {
  try {
    await api('repo-config', {
      body: {
        cwd: f3.repo.cwd,
        setup: { copy: $('rcCopy').value, command: $('rcSetup').value },
        checks: { command: $('rcChecks').value, auto: $('rcAuto').checked, autoFix: Number($('rcFix').value), timeoutSec: Number($('rcTimeout').value) },
        protect: $('rcProtect').value,
        ...(f3.repo.clearAllow ? { secretsAllow: [''] } : {}),
      },
    });
    $('repoDialog').close();
    toast('Saved');
  } catch (e) {
    $('repoError').textContent = e.message;
  }
}

/* ---------- sync with the base branch ---------- */
function syncBits(s, st, busy) {
  const w = s.worktree;
  if (!st || !st.exists || !w.baseBranch) return '';
  if (st.sync && st.sync.merging) {
    const n = st.sync.conflicts.length;
    return `<span class="sync-warn">${n ? `Sync conflicts in ${plural(n, 'file')}` : 'Sync merge waiting to be committed'}</span>
      <button class="wt-btn" data-sync="resolve" ${busy} title="${esc(st.sync.conflicts.join(', '))}">Ask Claude to resolve</button>
      <button class="wt-btn danger" data-sync="abort" ${busy}>Abort sync</button>`;
  }
  if (!st.behind) return '';
  return `<button class="wt-btn" data-sync="start" ${busy} ${st.uncommitted ? 'disabled title="Commit first"' : `title="Merge ${esc(w.baseBranch)} into ${esc(w.branch)} in the worktree"`}>Sync with ${esc(w.baseBranch)} (${st.behind} newer)</button>`;
}
async function syncAction(s, act) {
  if (act === 'abort' && !confirm('Abort the sync? The worktree goes back to how it was before the merge, and conflict fixes made so far are lost.')) return;
  try {
    const r = await api(`sessions/${s.id}/sync`, { body: { action: act } });
    if (r.upToDate) toast(`Already up to date with ${s.worktree.baseBranch}`);
    else if (r.merged) toast(`Synced ${plural(r.merged, 'commit')} from ${s.worktree.baseBranch}`);
    else if (r.aborted) toast('Sync aborted');
    else if (r.conflicts && r.conflicts.length && act === 'start' && confirm(`Merging ${s.worktree.baseBranch} conflicts in ${r.conflicts.join(', ')}. Ask Claude to resolve them now?`)) return syncAction(s, 'resolve');
    else if (act === 'resolve') toast('Asked Claude to resolve the conflicts');
  } catch (e) {
    toast(e.message);
  }
  refreshWorktree(s);
}

/* ---------- merge, commit and push with the gates ---------- */
async function mergeWithGates(s, body) {
  // Only a merge has gates; remove's force is a plain true/false.
  if (body.action !== 'merge') return api(`sessions/${s.id}/worktree`, { body });
  body = { ...body, force: { ...(body.force || {}) } };
  for (;;) {
    try {
      return await api(`sessions/${s.id}/worktree`, { body });
    } catch (e) {
      if (e.code === 'checks' || e.code === 'overlap' || e.code === 'protected' || e.code === 'review' || e.code === 'preflight') {
        const tail = e.code === 'preflight' && e.preflight && e.preflight.log ? `\n\n${String(e.preflight.log).split('\n').slice(-12).join('\n')}` : '';
        if (!confirm(e.message + tail)) return null;
        body.force[e.code] = true;
        continue;
      }
      if (e.code === 'secrets') {
        const go = await secretsPrompt(e, { what: 'merged', actions: ['anyway'] });
        if (!go) return null;
        body.force.secrets = true;
        continue;
      }
      throw e;
    }
  }
}
async function commitWithScan(repoPath, message) {
  let opts = {};
  for (;;) {
    try {
      return await api('git/commit', { body: { path: repoPath, message, ...opts } });
    } catch (e) {
      if (e.code !== 'secrets') throw e;
      const choice = await secretsPrompt(e, { what: 'committed', actions: ['exclude', 'ignore', 'anyway'] });
      if (!choice) return null;
      const files = [...new Set(e.hits.map((h) => h.file).filter(Boolean))];
      if (choice === 'exclude') opts = { ...opts, exclude: files };
      else if (choice === 'ignore') {
        await api('git/ignore', { body: { path: repoPath, files } });
        opts = { ...opts, exclude: files };
      } else opts = { ...opts, force: true };
    }
  }
}
async function pushWithScan(repoPath) {
  try {
    return await api('git/push', { body: { path: repoPath } });
  } catch (e) {
    if (e.code !== 'secrets') throw e;
    if (!(await secretsPrompt(e, { what: 'pushed', actions: ['anyway'] }))) return null;
    return api('git/push', { body: { path: repoPath, force: true } });
  }
}
// Show the hits; resolve with the chosen action ('exclude' | 'ignore' | 'anyway' | 'allowed') or null.
// One prompt at a time: a new one settles the previous with null.
var pendingSecrets = null;
function secretsPrompt(err, { what, actions }) {
  const hits = err.hits || [];
  if (pendingSecrets) pendingSecrets(null, true); // the dialog stays open for this prompt
  if (!hits.length) {
    // The scan could not finish (err.incomplete): nothing to list or allow, only go ahead or not.
    actions = actions.filter((a) => a === 'anyway');
    $('secretsTitle').textContent = `The changes that would be ${what} were not fully scanned`;
    $('secretsWhat').textContent = err.message;
  } else {
    $('secretsTitle').textContent = `${hits.length === 1 ? 'A possible secret' : `${hits.length} possible secrets`} would be ${what}`;
    $('secretsWhat').textContent = 'Check each one. A real key should leave the commit and be rotated if it was ever shared.';
  }
  $('secretsList').innerHTML = hits.map((h) => `<div class="secret-row"><b>${esc(h.label)}</b> <code>${esc(h.file || '')}${h.line ? `:${h.line}` : ''}</code><pre>${esc(h.preview)}</pre></div>`).join('');
  const labels = { exclude: 'Remove these files from the commit', ignore: 'Add them to .gitignore', anyway: `${what === 'committed' ? 'Commit' : what === 'pushed' ? 'Push' : 'Merge'} anyway` };
  $('secretsActions').innerHTML = `${err.repo && hits.length ? '<button type="button" data-sec="allowed" title="Remember these values as not secret in this repository">Not secrets</button>' : ''}<span class="spacer"></span><button type="button" data-sec="">Cancel</button>${actions.map((a) => `<button type="button" data-sec="${a}" class="${a === 'anyway' ? 'danger' : 'btn-primary'}">${labels[a]}</button>`).join('')}`;
  return new Promise((resolve) => {
    const dlg = $('secretsDialog');
    const done = (v, keepOpen = false) => {
      if (pendingSecrets !== done) return;
      pendingSecrets = null;
      $('secretsActions').onclick = null;
      dlg.onclose = null;
      if (dlg.open && !keepOpen) dlg.close();
      resolve(v);
    };
    $('secretsActions').onclick = async (e) => {
      const b = e.target.closest('[data-sec]');
      if (!b) return;
      if (b.dataset.sec === 'allowed') {
        try {
          await api('repo-config', { body: { action: 'allow', cwd: err.repo, fingerprints: hits.map((h) => h.fingerprint) } });
          return done('anyway');
        } catch (x) {
          return toast(x.message);
        }
      }
      done(b.dataset.sec || null);
    };
    pendingSecrets = done;
    dlg.onclose = () => done(null);
    if (!dlg.open) dlg.showModal();
  });
}

/* ---------- overlaps ---------- */
var overlapTimer = null;
function refreshOverlaps(soon = false) {
  clearTimeout(overlapTimer);
  overlapTimer = setTimeout(async () => {
    try {
      const o = await api('overlaps');
      if (JSON.stringify(o) !== JSON.stringify(f3.overlaps)) {
        f3.overlaps = o;
        renderList();
        if (ui.active) renderChat();
      }
    } catch {}
  }, soon ? 1500 : 0);
}
function showOverlaps(s) {
  const o = f3.overlaps[s.id] || [];
  showLog(`Overlapping edits · ${num(s)}`, `<p class="muted">These chats in the same repository edited the same files. Merging both may conflict; merge one, then sync the other.</p>${o.map((x) => `<div class="secret-row"><b><a href="#" data-open-chat="${esc(x.id)}">${num(x)}: ${esc(x.title)}</a></b><div>${x.files.map((f) => `<code>${esc(f)}</code>`).join(' ')}${x.more ? ` and ${x.more} more` : ''}</div></div>`).join('')}`);
}

/* ---------- triage inbox (⌘J) ---------- */
const DANGER = /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+push\b[^\n]*(--force|-f\b)|\bgit\s+reset\s+--hard|\bgit\s+clean\s+-[a-z]*f|\bsudo\b|\bmkfs|\bdd\s+if=|\bchmod\s+-R\s+777|(curl|wget)[^|\n]*\|\s*(ba|z)?sh\b|\bdrop\s+(table|database)\b|>\s*\/dev\/(sd|nvme)|\bshutdown\b|\breboot\b/i;
function triageItems() {
  const now = Date.now();
  const out = [];
  for (const s of ui.sessions.values()) {
    if (s.snoozedUntil && s.snoozedUntil > now) continue;
    const ap = s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending');
    const wd = s.transcript.find((t) => t.kind === 'watchdog' && !t.resolved);
    let why = null;
    if (ap) why = 'approval';
    else if (s.setup && s.setup.state === 'failed') why = 'setup';
    else if (wd && s.status !== 'working') why = 'watchdog';
    else if (s.status === 'waiting' && !s.archived) why = 'waiting';
    else if (s.checks && (s.checks.state === 'fail' || s.checks.state === 'error') && s.status !== 'working' && !s.archived && s.status !== 'closed') why = 'checks';
    else if (s.pr && s.pr.state === 'OPEN' && s.pr.checks && s.pr.checks.fail && s.status !== 'working') why = 'pr';
    if (why) out.push({ s, why, ap, wd });
  }
  const rank = { approval: 0, setup: 1, watchdog: 2, waiting: 3, checks: 4, pr: 5 };
  return out.sort((a, b) => rank[a.why] - rank[b.why] || b.s.lastActivity - a.s.lastActivity);
}
function updateTriageChip() {
  const n = triageItems().length;
  $('triageOpen').hidden = !n;
  $('triageOpen').textContent = n ? `⌘J · ${n} waiting` : '';
  if ($('triageDialog').open) renderTriage();
}
function triageReason(it) {
  const s = it.s;
  if (it.why === 'approval') return `<b>Wants to ${esc(it.ap.summary.charAt(0).toLowerCase() + it.ap.summary.slice(1))}</b>${DANGER.test(JSON.stringify(it.ap.detail || '')) ? ' <span class="rb rb-bad">dangerous</span>' : ''}${approvalDetailHtml(it.ap.detail)}`;
  if (it.why === 'setup') return `<b>Worktree setup failed</b>: ${esc(s.setup.error || '')}`;
  if (it.why === 'watchdog') return `<b>Stopped by the watchdog</b>: ${esc(it.wd.reason)}`;
  if (it.why === 'checks') return `<b>Checks failed</b> · <code>${esc(s.checks.command || '')}</code>`;
  if (it.why === 'pr') return `<b>PR #${s.pr.number}: checks failed</b> · ${esc(prText(s.pr))}`;
  const last = lastReply(s);
  return `<b>Waiting on you${s.questions ? ` · ${plural(s.questions, 'question')}` : ''}</b><div class="tri-reply">${md(String(last || '').slice(-600))}</div>`;
}
const triageKeyOf = (it) => `${it.s.id}|${it.why}|${(it.ap || it.wd || {}).id || ''}`;
function renderTriage() {
  const items = (f3.triage.items = triageItems());
  // Follow the selected item when the list reorders; else keep the position.
  const at = f3.triage.key ? items.findIndex((it) => triageKeyOf(it) === f3.triage.key) : -1;
  if (at >= 0) f3.triage.sel = at;
  f3.triage.sel = Math.min(f3.triage.sel, Math.max(0, items.length - 1));
  f3.triage.key = items[f3.triage.sel] ? triageKeyOf(items[f3.triage.sel]) : null;
  $('triageCount').textContent = items.length ? `· ${items.length}` : '';
  $('triageBody').innerHTML = items.length
    ? items.map((it, i) => `<div class="tri ${i === f3.triage.sel ? 'sel' : ''}" data-tri="${i}"><div class="tri-head"><span class="ico">${esc(it.s.icon)}</span><b>${num(it.s)}: ${esc(it.s.title)}</b><span class="muted">${esc(it.s.repo)} · ${dur(Date.now() - it.s.lastActivity)} ago</span></div><div class="tri-body">${triageReason(it)}</div>${i === f3.triage.sel ? `<div class="tri-keys">${triageKeys(it)}</div>` : ''}</div>`).join('')
    : '<p class="muted pad">Nothing is waiting on you. 🎉</p>';
  $('triageBody').querySelector('.tri.sel')?.scrollIntoView({ block: 'nearest' });
}
function triageKeys(it) {
  const k = [];
  if (it.ap) k.push('<kbd>A</kbd> allow', '<kbd>D</kbd> deny');
  if (it.why === 'setup') k.push('<kbd>A</kbd> retry setup', '<kbd>D</kbd> skip setup');
  if (it.why === 'watchdog') k.push('<kbd>A</kbd> continue');
  if (it.why === 'checks') k.push('<kbd>A</kbd> send failure to Claude');
  if (it.why === 'pr') k.push('<kbd>A</kbd> send the PR failure to Claude');
  k.push('<kbd>R</kbd> reply');
  if (it.s.baseSnapshot) k.push('<kbd>V</kbd> review');
  if (it.s.worktree && !it.s.worktree.removed && it.s.worktree.baseBranch) k.push('<kbd>M</kbd> merge');
  k.push('<kbd>S</kbd> snooze', '<kbd>⏎</kbd> open');
  return k.join(' · ');
}
function openTriage() {
  if (document.querySelector('dialog[open]') && !$('triageDialog').open) return;
  f3.triage.sel = 0;
  f3.triage.key = null;
  renderTriage();
  if (!$('triageDialog').open) $('triageDialog').showModal();
}
async function triageKey(e) {
  const it = f3.triage.items[f3.triage.sel];
  const k = e.key.toLowerCase();
  if (k === 'j' || e.key === 'ArrowDown') {
    f3.triage.sel = Math.max(0, Math.min(f3.triage.sel + 1, f3.triage.items.length - 1));
    f3.triage.key = null;
    return renderTriage(), e.preventDefault();
  }
  if (k === 'k' || e.key === 'ArrowUp') {
    f3.triage.sel = Math.max(0, f3.triage.sel - 1);
    f3.triage.key = null;
    return renderTriage(), e.preventDefault();
  }
  if (!it || e.metaKey || e.ctrlKey || e.altKey) return;
  const s = it.s;
  const run = async (fn) => {
    e.preventDefault();
    try {
      await fn();
    } catch (x) {
      toast(x.message);
    }
    renderTriage();
  };
  if (e.key === 'Enter') {
    e.preventDefault();
    $('triageDialog').close();
    return open(s.id);
  }
  if (k === 'a') {
    if (it.ap) {
      // A dangerous command needs Shift+A or a confirm.
      if (DANGER.test(JSON.stringify(it.ap.detail || '')) && !e.shiftKey && !confirm(`This looks dangerous:\n\n${(it.ap.detail && it.ap.detail.text) || it.ap.summary}\n\nAllow it? (Shift+A allows without asking.)`)) return e.preventDefault();
      return run(() => api(`sessions/${s.id}/approval`, { body: { id: it.ap.id, decision: 'allow' } }));
    }
    if (it.why === 'setup') return run(() => api(`sessions/${s.id}/setup`, { body: { action: 'retry' } }));
    if (it.why === 'watchdog') return run(() => api(`sessions/${s.id}/watchdog`, { body: { action: 'continue', cardId: it.wd.id } }));
    if (it.why === 'checks') return run(() => api(`sessions/${s.id}/checks`, { body: { action: 'send' } }));
    if (it.why === 'pr') return run(() => api(`sessions/${s.id}/pr`, { body: { action: 'send-failure' } }));
  }
  if (k === 'd') {
    if (it.ap) {
      const message = e.shiftKey ? prompt('Tell Claude why, or what to do instead:') : undefined;
      if (message === null) return e.preventDefault();
      return run(() => api(`sessions/${s.id}/approval`, { body: { id: it.ap.id, decision: 'deny', message } }));
    }
    if (it.why === 'setup') return run(() => api(`sessions/${s.id}/setup`, { body: { action: 'skip' } }));
  }
  if (k === 'r') {
    e.preventDefault();
    const text = prompt(`Reply to ${num(s)}: ${s.title}`);
    if (!text || !text.trim()) return;
    return run(() => api(`sessions/${s.id}/message`, { body: { text } }));
  }
  if (k === 'v' && s.baseSnapshot) {
    e.preventDefault();
    $('triageDialog').close();
    open(s.id);
    return openReview('base');
  }
  if (k === 'm' && s.worktree && !s.worktree.removed) {
    e.preventDefault();
    $('triageDialog').close();
    open(s.id);
    await refreshWorktree(s);
    return worktreeAction('merge');
  }
  if (k === 's') return run(() => api(`sessions/${s.id}/patch`, { body: { snoozedUntil: Date.now() + 30 * 60e3 } }).then(() => toast(`Snoozed ${num(s)} for 30 minutes`)));
}

/* ---------- batches ---------- */
function openBatch() {
  const s = ui.sessions.get(ui.active);
  $('batchError').textContent = '';
  if (!$('batchCwd').value) $('batchCwd').value = (s && (s.worktree ? s.worktree.baseCwd || s.worktree.base : s.cwd)) || '';
  countBatch();
  if (window.fillBookSelect) fillBookSelect('batchPlaybook', $('batchCwd').value.trim(), $('batchPlaybook').value);
  $('batchDialog').showModal();
  $('batchTasks').focus();
}
function parseTasksClient(text) {
  return String(text || '').split('\n').map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').replace(/^\s*\[[ xX]\]\s+/, '').trim()).filter(Boolean);
}
function countBatch() {
  const n = parseTasksClient($('batchTasks').value).length;
  const c = Math.max(1, Number($('batchConc').value) || 2);
  $('batchCount').textContent = n ? `${plural(n, 'chat')}${n > c ? `, ${c} at a time` : ''}` : '';
}
async function startBatch() {
  $('batchGo').disabled = true;
  try {
    const r = await api('batch', {
      body: { tasks: $('batchTasks').value, cwd: $('batchCwd').value.trim() || undefined, concurrency: Number($('batchConc').value), mode: $('batchMode').value || undefined, model: $('batchModel').value.trim() || undefined, prefix: $('batchPrefix').value, playbook: $('batchPlaybook').value ? { id: $('batchPlaybook').value } : undefined, worktree: $('batchWorktree').checked, unattended: $('batchUnattended').checked, instructions: $('batchInstr').value || undefined },
    });
    $('batchDialog').close();
    $('batchTasks').value = '';
    toast(`Started a batch of ${plural(r.ids.length, 'chat')}`);
    ui.openWhenArrives = r.ids[0];
  } catch (e) {
    $('batchError').textContent = e.message;
  } finally {
    $('batchGo').disabled = false;
  }
}

/* ---------- Stop everything ---------- */
function openStopAll() {
  $('stopAllGrants').checked = false;
  $('stopAllDialog').showModal();
}
async function stopEverything() {
  $('stopAllGo').disabled = true;
  try {
    const r = await api('stop-all', { body: { clearGrants: $('stopAllGrants').checked } });
    $('stopAllDialog').close();
    const bits = [];
    bits.push(r.stopped.length ? `Stopped ${plural(r.stopped.length, 'turn')}: ${r.stopped.map((x) => num(x)).join(', ')}` : 'No turn was running');
    if (r.other.length) bits.push(`stopped ${r.other.map((x) => `${x.what} in ${num(x)}`).join(', ')}`);
    if (r.approvals) bits.push(`expired ${plural(r.approvals, 'approval')}`);
    if (r.schedulesPaused) bits.push(`paused ${plural(r.scheduled, 'scheduled chat')} (turn it back on in Settings → Workspace)`);
    if (r.held.length) bits.push(`held ${plural(r.held.length, 'queued chat')}`);
    if (r.followupsPaused && r.followupsPaused.length) bits.push(`paused the follow-ups of ${r.followupsPaused.map((x) => num(x)).join(', ')} (resume each from its chat)`);
    if (r.grantsCleared) bits.push(`forgot remembered choices in ${plural(r.grantsCleared, 'chat')}`);
    showLog('Stopped everything', `<p>${esc(bits.join('; '))}.</p>${r.held.length ? '<menu class="inline"><button type="button" data-batch-resume>Resume the queued chats</button></menu>' : ''}`);
  } catch (e) {
    toast(e.message);
  } finally {
    $('stopAllGo').disabled = false;
  }
}

/* ---------- setup check (Doctor) ---------- */
async function openDoctor({ auto = false } = {}) {
  $('doctorBody').innerHTML = '<p class="muted">Checking…</p>';
  $('doctorDemo').hidden = true;
  if (!$('doctorDialog').open && !auto) $('doctorDialog').showModal();
  let r;
  try {
    r = await api('doctor');
  } catch (e) {
    $('doctorBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    return;
  }
  if (auto && !r.firstRun) return;
  if (auto && document.querySelector('dialog[open]')) {
    // Another dialog is up: show the check once it closes.
    const other = document.querySelector('dialog[open]');
    other.addEventListener('close', () => setTimeout(() => !document.querySelector('dialog[open]') && openDoctor({ auto: true }), 0), { once: true });
    return;
  }
  $('doctorBody').innerHTML = `${!r.ok ? '<p>Some things need attention before chats can run.</p>' : r.warn ? '<p>Some things need a look.</p>' : '<p>Everything is ready.</p>'}<div class="doc-rows">${r.rows.map((x) => `<div class="doc-row ${x.warn && !x.ok ? 'warn' : x.ok ? 'ok' : 'bad'}"><span class="doc-ico">${x.warn && !x.ok ? '?' : x.ok ? '✓' : '✗'}</span><div><b>${esc(x.label)}</b><div class="muted">${esc(x.detail || '')}</div>${x.fix ? `<div class="doc-fix">${esc(x.fix)}</div>` : ''}</div></div>`).join('')}</div>`;
  $('doctorDemo').hidden = r.ok || r.demo;
  if (auto) {
    $('doctorDialog').showModal();
    api('doctor/seen', { method: 'POST', body: {} }).catch(() => {});
  }
}
async function tryDemo() {
  try {
    await api('settings', { body: { demo: true } });
    ui.settings.demo = true;
    $('demoBadge').hidden = false;
    $('doctorDialog').close();
    toast('Demo mode is on: chats use a built-in sample instead of Claude Code. Turn it off in Settings → Claude Code.');
  } catch (e) {
    toast(e.message);
  }
}

/* ---------- folder picker ---------- */
async function loadRecentFolders() {
  f3.recent = [];
  try {
    f3.recent = await api('recent-folders');
  } catch {}
  renderFolderMenu();
}
function renderFolderMenu() {
  const q = $('newCwd').value.trim().toLowerCase();
  const list = (f3.recent || []).filter((f) => !q || f.path.toLowerCase().includes(q));
  const menu = $('folderMenu');
  if (!list.length || document.activeElement !== $('newCwd')) {
    menu.hidden = true;
    $('newCwd').setAttribute('aria-expanded', 'false');
    return;
  }
  f3.folderSel = Math.min(f3.folderSel || 0, list.length - 1);
  menu.innerHTML = list.map((f, i) => `<span class="fm-item ${i === f3.folderSel ? 'sel' : ''}" role="option" data-folder="${esc(f.path)}"><b>${esc(f.name)}</b><span class="muted">${esc(f.path)}</span>${f.git ? `<span class="rb">${esc(f.branch || 'git')}</span>${f.uncommitted ? `<span class="rb rb-warn" title="Uncommitted files">${f.uncommitted} changed</span>` : ''}` : ''}</span>`).join('');
  menu.hidden = false;
  $('newCwd').setAttribute('aria-expanded', 'true');
}
async function openBrowse(start) {
  $('browseError').textContent = '';
  if (!$('browseDialog').open) $('browseDialog').showModal();
  try {
    const r = await api(`dirs?path=${encodeURIComponent(start || '')}${$('browseHidden').checked ? '&hidden=1' : ''}`);
    f3.browse = r;
    $('browsePath').textContent = r.path;
    $('browseUp').disabled = !r.parent;
    $('browseList').innerHTML = r.dirs.length ? r.dirs.map((d) => `<div class="br-item" role="option" data-dir="${esc(d.name)}">🗀 ${esc(d.name)}${d.git ? ' <span class="rb">git</span>' : ''}</div>`).join('') : '<p class="muted pad">No folders here.</p>';
  } catch (e) {
    $('browseError').textContent = e.message;
  }
}
const joinPath = (a, b) => (a.endsWith('/') || a.endsWith('\\') ? a + b : `${a}${a.includes('\\') && !a.includes('/') ? '\\' : '/'}${b}`);

/* ---------- ship: pull requests ---------- */
async function openShip(s) {
  if (s.pr) return openPrState(s);
  f3.pr = { id: s.id };
  $('prError').textContent = '';
  $('prTitle').value = '';
  $('prBody').value = '';
  $('prInfo').textContent = 'Claude is drafting the title and description from the branch’s commits…';
  $('prDialog').showModal();
  draftPr(s);
}
async function draftPr(s) {
  // A token per draft: a slow answer for another chat, or an older draft, is dropped.
  const token = {};
  f3.prDraft = token;
  const current = () => f3.prDraft === token && f3.pr && f3.pr.id === s.id && $('prDialog').open;
  $('prRedraft').disabled = true;
  try {
    const d = await api(`sessions/${s.id}/pr`, { body: { action: 'draft' } });
    if (!current()) return;
    $('prTitle').value = d.title;
    $('prBody').value = d.body;
    f3.pr.base = d.base;
    $('prInfo').textContent = `${d.branch} → ${d.base}. The IDE pushes the branch, then runs gh pr create.`;
  } catch (e) {
    if (!current()) return;
    $('prInfo').textContent = '';
    $('prError').textContent = e.message;
  } finally {
    if (f3.prDraft === token) $('prRedraft').disabled = false;
  }
}
async function createPr() {
  const s = ui.sessions.get(f3.pr && f3.pr.id);
  if (!s) return;
  $('prGo').disabled = true;
  $('prError').textContent = '';
  try {
    const r = await api(`sessions/${s.id}/pr`, { body: { action: 'create', title: $('prTitle').value, body: $('prBody').value, draft: $('prDraft').checked, base: f3.pr.base } });
    $('prDialog').close();
    toast(`Opened pull request #${r.pr.number}`);
  } catch (e) {
    if (e.code === 'nogh' && e.compare && confirm(`${e.message}\n\nOpen the compare page instead?`)) {
      const w = window.open(e.compare, '_blank', 'noopener');
      if (!w) toast(`Open ${e.compare}`);
    }
    $('prError').textContent = e.message;
  } finally {
    $('prGo').disabled = false;
  }
}
function openPrState(s) {
  const p = s.pr;
  showLog(`Pull request #${p.number}`, `<p><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)}</a></p><p class="muted">${esc(prText(p))}${p.polledAt ? ` · checked ${clock(p.polledAt)}` : ''}</p>
    ${(p.failing || []).length ? `<p>Failing: ${p.failing.map((f) => (f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a>` : esc(f.name))).join(', ')}</p>` : ''}
    <p><label>Automatic fixes <select data-pr-autofix>${[['', 'Use the Settings default'], ['on', 'On for this chat'], ['off', 'Off for this chat']].map(([v, l]) => `<option value="${v}"${(s.prAutoFix === true ? 'on' : s.prAutoFix === false ? 'off' : '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label></p>
    ${p.auto && p.auto.paused ? `<p class="muted">Automatic fixes are paused: ${esc(p.auto.paused)} <button type="button" data-pr-resume>Resume</button></p>` : ''}
    <menu class="inline"><button type="button" data-pr="forget" title="Stop tracking this pull request here">Forget</button><span class="spacer"></span><button type="button" data-pr="poll">Check now</button>${p.checks && p.checks.fail ? '<button type="button" class="btn-primary" data-pr="send-failure">Send failure to Claude</button>' : ''}</menu>`);
  f3.logFor = { id: s.id, kind: 'pr' };
}

/* ---------- palette ---------- */
function paletteExtras(s) {
  const c = [
    { label: 'Start several chats…', hint: 'one per task, a few at a time', run: openBatch },
    { label: 'Triage inbox', hint: '⌘J', run: openTriage },
    { label: 'Stop everything…', run: openStopAll },
    { label: 'Setup check', hint: 'Claude Code, sign-in, git', run: () => openDoctor() },
  ];
  if ([...ui.sessions.values()].some((x) => x.batch && x.batch.held)) c.push({ label: 'Resume held batch chats', run: () => api('batch', { body: { action: 'resume' } }) });
  if (s && !s.demo) {
    c.push({ label: 'Repository settings: setup, checks, secrets…', run: () => openRepoSettings(s) });
    c.push({ label: 'Run checks in this chat', run: () => api(`sessions/${s.id}/checks`, { body: { action: 'run' } }) });
    if (s.checks && (s.checks.state === 'fail' || s.checks.state === 'error')) c.push({ label: 'Send the checks failure to Claude', run: () => api(`sessions/${s.id}/checks`, { body: { action: 'send' } }) });
    if (s.worktree && !s.worktree.removed && s.worktree.baseBranch) c.push({ label: `Sync with ${s.worktree.baseBranch}`, run: () => syncAction(s, 'start') });
    c.push({ label: s.pr ? `Pull request #${s.pr.number}` : 'Ship: open a pull request…', run: () => openShip(s) });
    c.push({ label: s.unattended ? 'Mark this chat attended' : 'Mark this chat unattended', run: () => api(`sessions/${s.id}/patch`, { body: { unattended: !s.unattended } }) });
    if (s.batch && s.batch.state === 'queued') c.push({ label: 'Start this queued chat now', run: () => api(`sessions/${s.id}/batch`, { body: { action: 'start' } }) });
    if (s.snoozedUntil && s.snoozedUntil > Date.now()) c.push({ label: 'Unsnooze this chat', run: () => api(`sessions/${s.id}/patch`, { body: { snoozedUntil: null } }) });
  }
  return c;
}

/* ---------- wiring ---------- */
function bindFeatures3() {
  $('triageOpen').onclick = openTriage;
  $('stopAll').onclick = openStopAll;
  $('stopAllGo').onclick = stopEverything;
  $('doctorAgain').onclick = () => openDoctor();
  $('doctorDemo').onclick = tryDemo;
  $('batchGo').onclick = startBatch;
  $('batchTasks').addEventListener('input', countBatch);
  $('batchConc').addEventListener('input', countBatch);
  $('repoSave').onclick = saveRepoSettings;
  $('prGo').onclick = createPr;
  $('prRedraft').onclick = () => {
    const s = ui.sessions.get(f3.pr && f3.pr.id);
    if (s) draftPr(s);
  };
  $('triageDialog').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return;
    triageKey(e);
  });
  $('triageBody').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tri]');
    if (!t) return;
    if (Number(t.dataset.tri) === f3.triage.sel) {
      $('triageDialog').close();
      return open(f3.triage.items[f3.triage.sel].s.id);
    }
    f3.triage.sel = Number(t.dataset.tri);
    renderTriage();
  });
  $('chatHead').addEventListener('click', (e) => {
    const s = ui.sessions.get(ui.active);
    if (!s) return;
    if (e.target.closest('#setupBtn')) openSetup(s);
    if (e.target.closest('#checksBtn')) openChecks(s);
    if (e.target.closest('#overlapBtn')) showOverlaps(s);
    if (e.target.closest('#prBtn')) openShip(s);
    const sy = e.target.closest('[data-sync]');
    if (sy) syncAction(s, sy.dataset.sync);
  });
  $('transcript').addEventListener('click', (e) => {
    const w = e.target.closest('[data-wd-act]');
    if (w) watchdogAct(w);
    const rr = e.target.closest('[data-resume-act]');
    if (rr) {
      const s = ui.sessions.get(ui.active);
      if (!s) return;
      rr.closest('.ap-btns').querySelectorAll('button').forEach((b) => (b.disabled = true));
      api(`sessions/${s.id}/resume-repair`, { body: { action: rr.dataset.resumeAct, cardId: rr.dataset.resumeId } }).catch((err) => {
        toast(err.message);
        rr.closest('.ap-btns').querySelectorAll('button').forEach((b) => (b.disabled = false));
      });
    }
    if (e.target.closest('[data-doctor]')) openDoctor();
    const pr = e.target.closest('[data-protected-act]');
    if (pr) {
      const s = ui.sessions.get(ui.active);
      if (!s) return;
      pr.disabled = true;
      api(`sessions/${s.id}/protected-restore`, { body: { itemId: pr.dataset.protectedId, undo: pr.dataset.protectedAct === 'undo' } }).catch((err) => {
        toast(err.message);
        pr.disabled = false;
      });
    }
  });
  $('diffBody').addEventListener('click', async (e) => {
    const s = ui.sessions.get((f3.logFor && f3.logFor.id) || ui.active);
    const b = e.target.closest('button, a[data-open-chat]');
    if (!b) return;
    try {
      if (b.dataset.openChat) {
        e.preventDefault();
        $('diffDialog').close();
        return open(b.dataset.openChat);
      }
      if (b.hasAttribute('data-batch-resume')) {
        await api('batch', { body: { action: 'resume' } });
        return $('diffDialog').close();
      }
      if (!s) return;
      if (b.dataset.setup) await api(`sessions/${s.id}/setup`, { body: { action: b.dataset.setup } });
      if (b.dataset.checks) {
        await api(`sessions/${s.id}/checks`, { body: { action: b.dataset.checks } });
        if (b.dataset.checks === 'send') $('diffDialog').close();
      }
      if (b.hasAttribute('data-repo-settings')) {
        $('diffDialog').close();
        openRepoSettings(s);
      }
      if (b.hasAttribute('data-pr-resume')) {
        // Patching prAutoFix (unchanged) clears the pause and starts the attempts afresh.
        await api(`sessions/${s.id}/patch`, { body: { prAutoFix: s.prAutoFix === undefined ? null : s.prAutoFix } });
        return $('diffDialog').close();
      }
      if (b.dataset.pr) {
        const r = await api(`sessions/${s.id}/pr`, { body: { action: b.dataset.pr } });
        if (b.dataset.pr === 'poll' && r.pr) openPrState({ ...s, pr: r.pr });
        else $('diffDialog').close();
      }
    } catch (x) {
      toast(x.message);
    }
  });
  $('diffDialog').addEventListener('change', (e) => {
    const sel = e.target.closest('[data-pr-autofix]');
    const s = f3.logFor && ui.sessions.get(f3.logFor.id);
    if (!sel || !s) return;
    const v = sel.value === 'on' ? true : sel.value === 'off' ? false : null;
    api(`sessions/${s.id}/patch`, { body: { prAutoFix: v } }).catch((x) => toast(x.message));
  });
  $('diffDialog').addEventListener('close', () => (f3.logFor = null));
  // Folder field: recent folders as you type, Browse for the rest.
  const cwd = $('newCwd');
  cwd.addEventListener('focus', () => ((f3.folderSel = 0), renderFolderMenu()));
  cwd.addEventListener('input', () => ((f3.folderSel = 0), renderFolderMenu()));
  cwd.addEventListener('blur', () => setTimeout(renderFolderMenu, 150));
  cwd.addEventListener('keydown', (e) => {
    const items = [...$('folderMenu').querySelectorAll('[data-folder]')];
    if ($('folderMenu').hidden || !items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      f3.folderSel = (f3.folderSel + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      renderFolderMenu();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      cwd.value = items[f3.folderSel].dataset.folder;
      $('folderMenu').hidden = true;
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      $('folderMenu').hidden = true;
    }
  });
  $('folderMenu').addEventListener('mousedown', (e) => {
    const it = e.target.closest('[data-folder]');
    if (!it) return;
    e.preventDefault();
    cwd.value = it.dataset.folder;
    $('folderMenu').hidden = true;
  });
  $('browseBtn').onclick = () => openBrowse(cwd.value.trim());
  $('browseUp').onclick = () => f3.browse.parent && openBrowse(f3.browse.parent);
  $('browseHidden').onchange = () => openBrowse(f3.browse.path);
  $('browseList').addEventListener('click', (e) => {
    const d = e.target.closest('[data-dir]');
    if (d) openBrowse(joinPath(f3.browse.path, d.dataset.dir));
  });
  $('browseChoose').onclick = () => {
    if (f3.browse.path) cwd.value = f3.browse.path;
    $('browseDialog').close();
  };
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j' && $('settings').hidden) {
      e.preventDefault();
      if ($('triageDialog').open) $('triageDialog').close();
      else openTriage();
    }
  }, true);
  // Keep the triage chip, overlaps and open log dialogs current.
  setInterval(updateTriageChip, 5000);
  setInterval(refreshOverlaps, 30_000);
  setTimeout(() => {
    updateTriageChip();
    refreshOverlaps();
    openDoctor({ auto: true });
  }, 800);
}
// Called from connect() for every session update.
function onSession3(s, prev) {
  refreshLog(s);
  if (prev && prev.status === 'working' && s.status !== 'working') refreshOverlaps(true);
  updateTriageChip();
}
bindFeatures3();
