'use strict';
/* Settings page. Uses $, esc, api, toast, open and ui from app.js. */
// Wrapped so its names (row, save, …) cannot clash with app.js globals.
(() => {

  const S = {
    data: null, // { groups, settings, machine, client, file }
    account: null,
    group: 'claude',
    query: '',
    status: {}, // key -> { kind: 'saving'|'saved'|'error', text }
  };

  const fmtUsd = (n) => (n >= 100 ? `$${n.toFixed(0)}` : `$${(n || 0).toFixed(2)}`);
  const SOURCE = {
    saved: () => '<span class="src src-saved" title="Set on this page">Saved</span>',
    env: (d) => `<span class="src src-env" title="From the ${esc(d.env)} environment variable. Saving here overrides it.">From ${esc(d.env)}</span>`,
    default: () => '<span class="src">Default</span>',
    cli: () => '<span class="src src-env" title="Set on the command line for this run; it wins over this page until the IDE restarts without it">From the command line</span>',
  };

  window.openSettings = (group) => openSettings(group);
  async function openSettings(group) {
    if (group) S.group = group;
    $('settings').hidden = false;
    $('setSearch').value = S.query = '';
    try {
      S.data = await api('settings');
    } catch (e) {
      toast(e.message);
      return closeSettings();
    }
    await loadBackups();
    S.orphansLoaded = false; // loaded when the Server group is shown, not here
    await loadSecurity();
    S.remount = S.group === 'account' ? 'spend' : S.group;
    renderSettings();
    if (S.group === 'account') loadAccount();
    $('setSearch').focus();
  }
  function closeSettings() {
    $('settings').hidden = true;
  }

  function visible(def) {
    if (!S.query) return def.group === S.group;
    const q = S.query.toLowerCase();
    return [def.label, def.help, def.key, def.env || ''].some((x) => String(x).toLowerCase().includes(q));
  }

  function renderSettings() {
    if (!S.data) return;
    if (S.group === 'server' && !S.query && !S.orphansLoaded) {
      S.orphansLoaded = true;
      loadOrphans().then(renderSettings);
    }
    const counts = {};
    for (const d of S.data.settings) if (visible({ ...d, group: d.group })) counts[d.group] = (counts[d.group] || 0) + 1;
    $('setGroups').innerHTML = S.data.groups
      .map((g) => {
        const n = S.query ? counts[g.id] || 0 : null;
        const dim = S.query && !n && !['account', 'ccfiles'].includes(g.id) ? 'dim' : '';
        return `<button class="set-group ${g.id === S.group && !S.query ? 'active' : ''} ${dim}" data-group="${g.id}"><span>${g.icon}</span>${esc(g.label)}${n ? `<i>${n}</i>` : ''}</button>`;
      })
      .join('');
    $('setFile').textContent = S.data.file ? `Saved to ${S.data.file}` : '';

    let html = '';
    if (S.query) {
      const hits = S.data.settings.filter(visible);
      html += `<h2>Results for “${esc(S.query)}”</h2>`;
      html += hits.length ? hits.map(row).join('') : '<p class="set-empty">No setting matches.</p>';
    } else {
      const g = S.data.groups.find((x) => x.id === S.group);
      html += `<h2>${g.icon} ${esc(g.label)}</h2>${intro(S.group)}`;
      if (S.group === 'account') html += accountHtml() + '<div data-mount="spend"></div>';
      if (S.group === 'ccfiles') html += '<div data-mount="ccfiles"></div>';
      html += S.data.settings.filter((d) => d.group === S.group).map(row).join('');
      if (S.group === 'server') html += dataActionsHtml() + backupsHtml() + orphansHtml() + securityHtml();
      if (S.group === 'alerts') html += '<div class="set-row" id="pushRow"></div>';
      if (S.group === 'alerts') html += `<div class="set-row"><div class="set-label"><label>Test</label><p>Send a sample alert to the address above, to check it arrives.</p></div><div class="set-control"><button class="set-btn" data-test-alert>Send a test alert</button></div></div>`;
    }
    // Keep focus, caret and anything typed but not yet saved across the rebuild.
    const a = document.activeElement;
    const keep = a && $('setMain').contains(a) && a.dataset.key
      ? { key: a.dataset.key, type: a.type, value: a.value, radio: a.type === 'radio' ? a.value : null, start: a.selectionStart, end: a.selectionEnd }
      : null;
    $('setMain').innerHTML = html;
    if ($('pushRow') && typeof renderPushRow === 'function') renderPushRow($('pushRow'));
    mountPanels();
    if (keep) {
      const el = keep.radio !== null
        ? $('setMain').querySelector(`input[data-key="${keep.key}"][value="${CSS.escape(keep.radio)}"]`)
        : $('setMain').querySelector(`[data-key="${keep.key}"]`);
      if (el) {
        if (keep.type === 'text' || keep.type === 'number') el.value = keep.value;
        el.focus();
        if (keep.type === 'text' && keep.start !== null) el.setSelectionRange(keep.start, keep.end);
      }
    }
  }

  // Panels that keep their own state (drafts, open selects) across rebuilds of the page.
  const panels = {};
  function mountPanels() {
    for (const slot of $('setMain').querySelectorAll('[data-mount]')) {
      const k = slot.dataset.mount;
      let el = panels[k];
      const fresh = !el;
      if (fresh) {
        el = panels[k] = document.createElement('div');
        if (k === 'ccfiles') bindCcFiles(el);
      }
      slot.replaceWith(el);
      if (fresh || S.remount === k) (k === 'ccfiles' ? renderCcFiles : renderSpend)(el);
    }
    S.remount = null;
  }

  // Chats that run on a schedule, with a link to each.
  function scheduledHtml() {
    const list = [...ui.sessions.values()].filter((x) => x.schedule);
    const prompts = (ui.prompts || []).length;
    const rows = list
      .map((x) => `<li><a href="#" data-goto="${x.id}">${esc(num(x))}: ${esc(x.title)}</a> · ${esc(scheduleLabel(x.schedule))}${x.schedule.enabled ? (x.schedule.nextRun ? ` · next ${esc(new Date(x.schedule.nextRun).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }))}` : '') : ' · off'}</li>`)
      .join('');
    return `<div class="set-intro"><b>Scheduled chats</b>${list.length ? `<ul class="sched-list">${rows}</ul>` : '<p class="muted">None. Use ⏰ in a chat’s header to send it a message on a schedule.</p>'}
      <b>Saved prompts</b><p class="muted">${prompts} saved · <a href="#" data-manage-prompts>Manage saved prompts</a> · insert one with <code>/</code> in the message box.</p></div>`;
  }

  function intro(group) {
    return (
      {
        claude: '<p class="set-intro">How the IDE runs Claude Code for every chat. Changes apply to the next message you send.</p>',
        ccfiles: '<p class="set-intro">Claude Code’s own files: CLAUDE.md, permission rules, hooks and MCP servers. The CLI reads the same files.</p>',
        account: '<p class="set-intro">Which account your chats use and what they have cost so far. Amounts are Claude Code’s estimates, not charges.</p>',
        miner: '<p class="set-intro">The insight cards in the left column. Each summary is one Claude call.</p>',
        suggest: '<p class="set-intro">Cards Claude offers inside a chat. Each kind can be turned off.</p>',
        workspace: '<p class="set-intro">How chats are listed and started.</p>' + scheduledHtml(),
        server: '<p class="set-intro">These are read when the server starts. Change them with environment variables and restart.</p>',
        remote: remoteIntro(),
        alerts: '<p class="set-intro">Alerts on your phone or in a chat app when a chat finishes, needs an approval or stops, while you are away. Each alert links back to the chat. The text has secrets masked, but it still leaves this computer: use a private topic or webhook.</p>',
      }[group] || ''
    );
  }

  function row(d) {
    const st = S.status[d.key];
    const reset = d.source === 'saved' && d.type !== 'secret' ? `<button class="set-reset" data-reset="${d.key}" title="Go back to ${d.envSet ? 'the environment value' : 'the default'}">Reset</button>` : '';
    const note = st ? `<div class="set-status ${st.kind}">${esc(st.text)}</div>` : '';
    return `<div class="set-row ${d.launch ? 'launch' : ''}" id="row-${d.key}">
      <div class="set-label"><label for="f-${d.key}">${esc(d.label)}</label>${SOURCE[d.source](d)}${reset}
        <p>${esc(d.help)}</p>${note}</div>
      <div class="set-control">${control(d)}</div></div>`;
  }

  function control(d) {
    const id = `f-${d.key}`;
    if (d.launch) return `<code class="set-ro">${esc(d.value)}</code>`;
    switch (d.type) {
      case 'secret':
        return `<span class="set-text set-secret"><input type="password" id="${id}" data-secret="${d.key}" autocomplete="new-password" placeholder="${d.isSet ? 'New password' : 'At least 8 characters'}">
          <button class="set-btn" data-set-secret="${d.key}">${d.isSet ? 'Change' : 'Set password'}</button></span>
          <div class="set-secret-state">${d.isSet ? `🔒 A password is set${d.source === 'env' ? ' (from IDE_PASSWORD)' : ''}.` : '🔓 No password. Only this computer can open the IDE.'}
          ${d.source === 'saved' ? `<button class="set-btn danger" data-clear-secret="${d.key}">Remove</button>` : ''}</div>`;
      case 'bool':
        return `<label class="switch"><input type="checkbox" id="${id}" data-key="${d.key}" ${d.value ? 'checked' : ''}><span></span></label>`;
      case 'enum':
        if (d.options.some((o) => o.help))
          return `<div class="set-choices">${d.options
            .map(
              (o) => `<label class="choice ${o.danger ? 'danger' : ''} ${o.value === d.value ? 'on' : ''}"><input type="radio" name="${id}" data-key="${d.key}" value="${esc(o.value)}" ${o.value === d.value ? 'checked' : ''}>
              <b>${esc(o.label)}</b><span>${esc(o.help)}</span></label>`
            )
            .join('')}</div>`;
        return `<select id="${id}" data-key="${d.key}">${d.options.map((o) => `<option value="${esc(o.value)}" ${o.value === d.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
      case 'number':
        return `<span class="set-num"><input type="number" id="${id}" data-key="${d.key}" value="${esc(d.value)}" min="${d.min ?? ''}" max="${d.max ?? ''}" step="${d.step ?? 1}">${d.unit ? `<em>${esc(d.unit)}</em>` : ''}</span>`;
      default: {
        const list = d.suggestions ? `<datalist id="dl-${d.key}">${d.suggestions.map((m) => `<option value="${esc(m)}">`).join('')}</datalist>` : '';
        const test = d.key === 'claudeBin' ? `<button class="set-btn" data-test-cli>Test</button>` : '';
        return `<span class="set-text"><input type="text" id="${id}" data-key="${d.key}" value="${esc(d.value)}" placeholder="${esc(d.placeholder || '')}" ${d.suggestions ? `list="dl-${d.key}"` : ''} spellcheck="false">${test}</span>${list}`;
      }
    }
  }

  function remoteIntro() {
    const a = (S.data && S.data.auth) || {};
    const port = location.port || '80';
    const steps = a.loopback
      ? `<ol><li>Set a password below.</li><li>Restart the server with <code>HOST=0.0.0.0</code> (all networks) or your VPN address, for example <code>HOST=0.0.0.0 npm start</code>.</li><li>On the other device, open <code>http://&lt;this computer’s address&gt;:${esc(port)}</code> and log in. On a phone you can add it to the home screen.</li></ol>`
      : `<p>The server listens on <code>${esc(a.host)}</code>, so other devices can reach it at port ${esc(port)}.</p>`;
    return `<p class="set-intro">Open the IDE from your phone or another computer. Traffic is plain HTTP, so use it over a VPN such as Tailscale, an SSH tunnel or an HTTPS proxy, never the open internet.</p>
      <div class="set-card">${steps}${a.enabled ? '<p><button class="set-btn" data-logout>Log out of this browser</button></p>' : ''}</div>`;
  }

  /* ---------- account ---------- */
  async function loadAccount() {
    S.account = 'loading';
    renderSettings();
    try {
      S.account = await api('settings/account');
    } catch (e) {
      S.account = { error: e.message };
    }
    if (S.group === 'account' && !S.query) renderSettings();
  }
  function accountHtml() {
    const a = S.account;
    if (!a || a === 'loading') return '<div class="set-card"><i class="set-spin"></i> Checking Claude Code…</div>';
    if (a.error) return `<div class="set-card bad">${esc(a.error)}</div>`;
    const badge = { api: ['API credits', 'api'], signin: ['Signed in', 'ok'], none: ['Not signed in', 'bad'], unknown: ['Could not check', 'api'] }[a.billing.kind];
    const s = a.spend;
    const total = s.chats + s.miner + s.suggestions + (s.commits || 0);
    return `<div class="set-card">
        <div class="acct-top"><span class="pill ${badge[1]}">${badge[0]}</span>
          <span>${a.cli.ok ? `Claude Code ${esc(a.cli.version)}` : `<b class="bad-text">CLI problem:</b> ${esc(a.cli.error)}`}</span>
          ${a.authMethod ? `<span class="muted">· ${esc(a.authMethod.replace(/_/g, ' '))}</span>` : ''}
          <button class="set-btn" data-refresh-account>Check again</button></div>
        <p>${esc(a.billing.text)}</p>
      </div>
      <div class="set-card">
        <h3>Estimated spend <span class="muted">· your chats, not demo ones</span></h3>
        <div class="spend">
          <div><b>${fmtUsd(total)}</b><span>Total</span></div>
          <div><b>${fmtUsd(s.chats)}</b><span>Chat turns</span></div>
          <div><b>${fmtUsd(s.miner)}</b><span>Prompt Miner</span></div>
          <div><b>${fmtUsd(s.suggestions)}</b><span>New topic checks</span></div>
          <div><b>${fmtUsd(s.commits || 0)}</b><span>Commit messages</span></div>
        </div>
        ${s.top.length ? `<ul class="spend-top">${s.top.map((t) => `<li><a href="#" data-open-session="${t.id}">${String(t.number).padStart(4, '0')}: ${esc(t.title)}</a><span>${fmtUsd(t.total)}</span></li>`).join('')}</ul>` : '<p class="muted">Nothing spent yet.</p>'}
        <p class="muted">To spend less: lower Effort, set a Spend cap per turn, or use a cheaper model for the Prompt Miner and New topic check.</p>
      </div>`;
  }

  /* ---------- data actions ---------- */
  function dataActionsHtml() {
    const demo = [...ui.sessions.values()].filter((s) => s.demo).length;
    return `<h3 class="set-sub">Data</h3>
      <div class="set-row"><div class="set-label"><label>Export</label><p>Download every chat and your saved settings as one JSON file.</p></div>
        <div class="set-control"><a class="set-btn" href="/api/export" download>Export</a></div></div>
      <div class="set-row"><div class="set-label"><label>Demo chats</label><p>${demo ? `${demo} sample chat${demo === 1 ? '' : 's'} from the first run are in your list.` : 'No sample chats left.'}</p></div>
        <div class="set-control"><button class="set-btn danger" data-remove-demo ${demo ? '' : 'disabled'}>Remove demo chats</button></div></div>`;
  }

  /* ---------- state.json backups ---------- */
  async function loadBackups() {
    try {
      S.backups = await api('state-backups');
    } catch {
      S.backups = null;
    }
  }
  function backupsHtml() {
    const b = S.backups;
    if (!b) return '';
    const when = (t) => new Date(t).toLocaleString();
    const kb = (n) => `${Math.max(1, Math.round(n / 1024))} KB`;
    const rows = b.backups
      .map((x) => `<li>${esc(when(x.mtime))} · ${x.sessions === null ? 'unreadable' : `${x.sessions} chat${x.sessions === 1 ? '' : 's'}`} · ${esc(kb(x.size))} <button class="set-btn" data-restore-backup="${esc(x.name)}" ${x.sessions === null ? 'disabled' : ''}>Restore</button></li>`)
      .join('');
    const kept = b.quarantined.length
      ? `<p class="muted">Unreadable state files kept aside in the data folder: ${b.quarantined.map((x) => esc(x.name)).join(', ')}.</p>`
      : '';
    const note = b.notice
      ? `<div class="set-intro" role="alert"><b>Recovered on start-up.</b> ${esc(b.notice.message)} <button class="set-btn" data-dismiss-backup-notice>Dismiss</button></div>`
      : '';
    return `<h3 class="set-sub">Backups</h3>${note}
      <div class="set-row"><div class="set-label"><label>Chat list backups</label><p>The IDE keeps up to ${b.keep} rolling copies of your chats (state.json) in the data folder. Restoring one backs up the current list first, so you can restore that copy to undo it.</p></div>
        <div class="set-control"><button class="set-btn" data-backup-now>Back up now</button></div></div>
      ${rows ? `<ul class="sched-list">${rows}</ul>` : '<p class="muted">No backups yet.</p>'}${kept}`;
  }

  /* ---------- devices and the audit log ---------- */
  async function loadSecurity() {
    try {
      S.devices = await api('devices');
      S.audit = (await api('audit?limit=30')).events;
    } catch {
      S.devices = S.audit = null;
    }
  }
  function securityHtml() {
    if (!S.devices || !S.audit) return '';
    const when = (t) => new Date(t).toLocaleString();
    const devs = S.devices.devices
      .map((d) => `<li data-device="${esc(d.id)}">${esc(d.label)}${d.current ? ' (this device)' : ''} · ${esc(d.address || 'address unknown')} · first seen ${esc(when(d.firstSeen))} · last seen ${esc(when(d.lastSeen))} <button class="set-btn" data-device-revoke>${d.current ? 'Sign out' : 'Revoke'}</button></li>`)
      .join('');
    const evs = S.audit
      .map((e) => `<li>${esc(when(Date.parse(e.ts)))} · <b>${esc(e.type)}</b> · ${esc(e.actor)}${e.ip ? ` · ${esc(e.ip)}` : ''}${Object.keys(e.detail || {}).length ? ` · <span class="muted">${esc(Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join(', '))}</span>` : ''}</li>`)
      .join('');
    const v = S.auditResult;
    const result = v ? `<p role="status">${v.ok ? `Verified: ${v.records} record${v.records === 1 ? '' : 's'} in ${v.files} file${v.files === 1 ? '' : 's'}, chain intact.` : `Broken: ${esc(v.broken.file)}, line ${v.broken.line}. ${esc(v.broken.reason)}`}</p>` : '';
    return `<h3 class="set-sub">Devices and audit log</h3>
      <div class="set-row"><div class="set-label"><label>Signed-in devices</label><p>${S.devices.enabled ? 'Each browser that logged in with the password. Revoking one signs it out at once.' : 'No password is set, so there are no logins to list.'}</p></div></div>
      ${devs ? `<ul class="sched-list">${devs}</ul>` : '<p class="muted">No devices.</p>'}
      <div class="set-row"><div class="set-label"><label>Audit log</label><p>Logins, share links, approvals, settings changes and Stop everything, each linked to the one before so any edit shows. Secrets are never recorded.</p></div>
        <div class="set-control"><button class="set-btn" data-audit-verify>Verify</button></div></div>
      ${result}${evs ? `<ul class="sched-list">${evs}</ul>` : '<p class="muted">Nothing recorded yet.</p>'}`;
  }

  /* ---------- leftover worktrees and branches ---------- */
  async function loadOrphans() {
    try {
      S.orphans = (await api('orphans')).items;
    } catch {
      S.orphans = null;
    }
  }
  function orphansHtml() {
    const items = S.orphans;
    if (!items) return '';
    const ago = (t) => (t ? new Date(t).toLocaleDateString() : 'unknown');
    const size = (z) => (z ? `${z.atLeast ? 'at least ' : ''}${z.bytes >= 1048576 ? `${(z.bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(z.bytes / 1024))} KB`}` : '');
    const rows = items
      .map((i) => {
        const bits = [
          i.kind === 'worktree' ? (i.missing ? 'worktree (folder missing)' : 'worktree') : 'branch only',
          i.lastCommit ? `last commit ${ago(i.lastCommit.at)}: ${i.lastCommit.subject}` : 'no commits',
          i.ahead == null ? '' : `${i.ahead} ahead, ${i.behind} behind ${i.base}`,
          i.dirty ? `${i.dirty} uncommitted file${i.dirty === 1 ? '' : 's'}` : i.kind === 'worktree' && !i.missing ? 'clean' : '',
          size(i.size),
        ].filter(Boolean);
        return `<li data-orphan="${esc(i.id)}"><b>${esc(i.branch || i.path)}</b> in ${esc(i.repoName)}${i.path ? ` <span class="muted">${esc(i.path)}</span>` : ''}<br><span class="muted">${bits.map(esc).join(' · ')}</span><br>
          <button class="set-btn" data-orphan-act="adopt" ${i.missing ? 'disabled' : ''}>Adopt as a chat</button>
          <button class="set-btn" data-orphan-act="archive">Archive</button>
          <button class="set-btn danger" data-orphan-act="delete">Delete</button></li>`;
      })
      .join('');
    return `<h3 class="set-sub">Leftover worktrees and branches</h3>
      <div class="set-row"><div class="set-label"><label>Not owned by a chat</label><p>Worktrees and ide/ branches in your repositories that no chat uses. Adopt starts a chat in one. Archive keeps its commits (and any uncommitted files) under a ref in the repository, then removes it. Delete only works when it is clean and already merged.</p></div>
        <div class="set-control"><button class="set-btn" data-orphans-refresh>Refresh</button></div></div>
      ${rows ? `<ul class="sched-list">${rows}</ul>` : '<p class="muted">Nothing left over.</p>'}`;
  }

  /* ---------- saving ---------- */
  async function save(key, value) {
    const d = S.data.settings.find((x) => x.key === key);
    if (key === 'permissionMode' && value === 'bypassPermissions' && !confirm('Bypass permissions lets Claude run any command and edit any file without checks, in every chat. Only use it in a disposable folder or sandbox. Turn it on?')) {
      return renderSettings();
    }
    S.status[key] = { kind: 'saving', text: 'Saving…' };
    updateRowStatus(key);
    try {
      S.data = { ...S.data, ...(await api('settings', { body: { [key]: value } })) };
      S.status[key] = { kind: 'saved', text: d.type === 'secret' ? (value === null ? 'Password removed' : 'Password saved. Other browsers must log in again.') : value === null ? `Reset to ${d.envSet ? 'the environment value' : 'the default'}` : 'Saved' };
      setTimeout(() => {
        if (S.status[key] && S.status[key].kind === 'saved') {
          delete S.status[key];
          updateRowStatus(key);
        }
      }, 2200);
    } catch (e) {
      S.status[key] = { kind: 'error', text: e.message };
    }
    renderSettings();
  }
  // Update just the status line of one row; the row's field and buttons stay in place,
  // so a click that is already under way (Test, Reset) still lands.
  function updateRowStatus(key) {
    const label = document.querySelector(`#row-${key} .set-label`);
    if (!label) return;
    let el = label.querySelector('.set-status');
    const st = S.status[key];
    if (!st) return el && el.remove();
    if (!el) {
      el = document.createElement('div');
      label.appendChild(el);
    }
    el.className = `set-status ${st.kind}`;
    el.textContent = st.text;
  }

  function valueOf(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'number') return el.value === '' ? NaN : Number(el.value);
    return el.value;
  }

  // Called by app.js when settings change anywhere (another tab, another client).
  window.settingsChanged = async () => {
    if ($('settings').hidden) return;
    try {
      S.data = await api('settings');
      renderSettings();
    } catch {}
  };

  /* ---------- events ---------- */
  $('openSettings').onclick = () => openSettings();
  $('closeSettings').onclick = closeSettings;
  $('setSearch').addEventListener('input', (e) => {
    S.query = e.target.value.trim();
    renderSettings();
  });
  $('setGroups').addEventListener('click', (e) => {
    const b = e.target.closest('[data-group]');
    if (!b) return;
    S.group = b.dataset.group;
    $('setSearch').value = S.query = '';
    S.remount = S.group === 'account' ? 'spend' : S.group;
    renderSettings();
    if (S.group === 'account') loadAccount();
  });
  $('setMain').addEventListener('change', (e) => {
    const el = e.target.closest('[data-key]');
    if (!el) return;
    const d = S.data.settings.find((x) => x.key === el.dataset.key);
    const v = valueOf(el);
    if (typeof v === 'number' && !Number.isFinite(v)) {
      // An empty or unreadable number is a mistake, not a reset (Reset does that).
      el.value = d.value;
      S.status[d.key] = { kind: 'error', text: `${d.label} needs a number; it is still ${d.value}${d.unit ? ' ' + d.unit : ''}.` };
      return updateRowStatus(d.key);
    }
    if (String(v) === String(d.value)) return;
    if (d.key === 'notify' && v === true && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().then(() => window.updateNotifyChip && updateNotifyChip());
    }
    save(d.key, v);
  });
  $('setMain').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.dataset.secret) return $('setMain').querySelector(`[data-set-secret="${e.target.dataset.secret}"]`).click();
    if (e.key === 'Enter' && e.target.matches('input[type=text],input[type=number]')) e.target.blur();
  });
  $('setMain').addEventListener('click', async (e) => {
    const go = e.target.closest('[data-goto]');
    if (go) {
      e.preventDefault();
      closeSettings();
      return open(go.dataset.goto);
    }
    if (e.target.closest('[data-manage-prompts]')) {
      e.preventDefault();
      closeSettings();
      return openPrompts();
    }
    const t = e.target;
    if (t.dataset.reset) return save(t.dataset.reset, null);
    if (t.dataset.setSecret) {
      const key = t.dataset.setSecret;
      const input = $(`f-${key}`);
      if (input.value.length < 8) {
        S.status[key] = { kind: 'error', text: 'Use at least 8 characters.' };
        return updateRowStatus(key);
      }
      const v = input.value;
      input.value = '';
      return save(key, v);
    }
    if (t.dataset.clearSecret) {
      if (!confirm('Remove the password? Only this computer will be able to open the IDE.')) return;
      return save(t.dataset.clearSecret, null);
    }
    if (t.matches('[data-logout]')) {
      await api('logout', { body: {} }).catch(() => {});
      location.href = '/login.html';
      return;
    }
    if (t.matches('[data-test-alert]')) {
      t.disabled = true;
      try {
        await api('alerts/test', { body: {} });
        toast('Test alert sent');
      } catch (x) {
        toast(x.message);
      } finally {
        t.disabled = false;
      }
      return;
    }
    if (t.matches('[data-refresh-account]')) return loadAccount();
    if (t.matches('[data-open-session]')) {
      e.preventDefault();
      closeSettings();
      return open(t.dataset.openSession);
    }
    if (t.matches('[data-device-revoke]')) {
      const id = t.closest('[data-device]').dataset.device;
      if (!confirm('Sign this device out?')) return;
      try {
        const r = await api('devices', { body: { action: 'revoke', id } });
        if (r.current) return location.reload();
        await loadSecurity();
      } catch (err) {
        toast(err.message);
      }
      return renderSettings();
    }
    if (t.matches('[data-audit-verify]')) {
      try {
        S.auditResult = await api('audit/verify');
      } catch (err) {
        return toast(err.message);
      }
      return renderSettings();
    }
    if (t.matches('[data-orphans-refresh]')) {
      await loadOrphans();
      return renderSettings();
    }
    if (t.matches('[data-orphan-act]')) {
      const act = t.dataset.orphanAct;
      const id = t.closest('[data-orphan]').dataset.orphan;
      if (act === 'archive' && !confirm('Archive this? Its commits and uncommitted files are kept under a ref in the repository, then the worktree and branch are removed.')) return;
      if (act === 'delete' && !confirm('Delete this? It is only deleted if it is clean and already merged.')) return;
      try {
        const r = await api('orphans', { body: { action: act, id } });
        S.orphans = r.items;
        toast(act === 'archive' ? `Archived. Kept as ${r.refs.join(', ')}` : act === 'adopt' ? 'Adopted as a new chat' : 'Deleted');
        if (act === 'adopt') {
          closeSettings();
          return open(r.id);
        }
      } catch (err) {
        toast(err.message);
      }
      return renderSettings();
    }
    if (t.matches('[data-backup-now]')) {
      try {
        S.backups = await api('state-backups', { body: { action: 'backup' } });
        toast('Backup made');
      } catch (err) {
        toast(err.message);
      }
      return renderSettings();
    }
    if (t.matches('[data-dismiss-backup-notice]')) {
      try {
        S.backups = await api('state-backups', { body: { action: 'dismiss' } });
      } catch (err) {
        toast(err.message);
      }
      return renderSettings();
    }
    if (t.matches('[data-restore-backup]')) {
      const name = t.dataset.restoreBackup;
      if (!confirm('Restore your chats from this backup? Chats changed since then go back to how they were. The current list is backed up first.')) return;
      try {
        await api('state-backups', { body: { action: 'restore', name } });
        toast('Restored. Reloading…');
        setTimeout(() => location.reload(), 600);
      } catch (err) {
        toast(err.message);
      }
      return;
    }
    if (t.matches('[data-test-cli]')) {
      const bin = $('f-claudeBin').value;
      t.disabled = true;
      t.textContent = 'Testing…';
      try {
        const r = await api('settings/test-cli', { body: { bin } });
        S.status.claudeBin = r.ok ? { kind: 'saved', text: `Works: ${r.version}` } : { kind: 'error', text: r.error || 'Did not run' };
      } catch (err) {
        S.status.claudeBin = { kind: 'error', text: err.message };
      }
      return renderSettings();
    }
    if (t.matches('[data-remove-demo]')) {
      const n = [...ui.sessions.values()].filter((s) => s.demo).length;
      if (!confirm(`Remove ${n} demo chat${n === 1 ? '' : 's'}? Your own chats are kept. This cannot be undone.`)) return;
      try {
        const r = await api('demo-sessions/remove', { body: {} });
        toast(`Removed ${r.removed} demo chat${r.removed === 1 ? '' : 's'}`);
      } catch (err) {
        toast(err.message);
      }
      return renderSettings();
    }
  });
  document.addEventListener(
    'keydown',
    (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === ',') {
        e.preventDefault();
        return $('settings').hidden ? openSettings() : closeSettings();
      }
      if ($('settings').hidden) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        const t = e.target;
        const d = t.dataset && t.dataset.key && S.data && S.data.settings.find((x) => x.key === t.dataset.key);
        // First Escape undoes an unsaved edit in a field; the next one closes Settings.
        if (d && (t.type === 'text' || t.type === 'number') && t.value !== String(d.value)) {
          t.value = d.value;
          return t.blur();
        }
        if (t === $('setSearch') && t.value) {
          t.value = S.query = '';
          return renderSettings();
        }
        return closeSettings();
      }
      // The IDE's own shortcuts would act on chats hidden behind this page.
      if (mod && ['w', 'f', 'n'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key.toLowerCase() === 'w') closeSettings();
        if (e.key.toLowerCase() === 'f') $('setSearch').focus();
      } else if (mod && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true
  );

  // A chat list recovered from a backup at start-up is worth telling about once the page opens.
  api('state-backups').then((b) => {
    if (b.notice) toast(`${b.notice.message} See Settings, Server.`);
  }).catch(() => {});
})();
