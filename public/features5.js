'use strict';
/* Round 7: phone push and the installable app, comments on the diff, preview screenshots for
   Claude, dictation, playbooks, chats that wait for other chats, best of N with a judge,
   splitting a branch, the results report, rules from corrections and read-only share links.
   Shares app.js globals (ui, api, esc, toast, open, num, …) and wraps render hooks from the
   earlier files. */

(() => {
  const f5 = { books: [], editing: null, rules: [], report: null, shareFor: null, judgeTimer: null, rec: null };
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const money = (n) => (n == null ? '–' : !n ? '$0' : n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
  const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
  const active = () => ui.sessions.get(ui.active);
  const live = (s) => s && !s.demo;

  /* ---------- installable app and Web Push ---------- */
  const swOk = () => 'serviceWorker' in navigator && window.isSecureContext;
  const pushOk = () => swOk() && 'PushManager' in window && 'Notification' in window;
  // Kept so the push row can tell a failed registration from one still on its way.
  const swReg = swOk() ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);
  const endpointHash = async (e) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(e)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  const b64ToBytes = (b64) => {
    const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  };
  async function currentSub() {
    if (!pushOk()) return null;
    const reg = await swReg;
    return reg ? reg.pushManager.getSubscription() : null;
  }
  window.renderPushRow = async function (el) {
    if (!el) return;
    const head = '<div class="set-label"><label>Push to this device</label><p>Alerts arrive as notifications even with this page closed, on this phone or computer. On a phone, add the IDE to the home screen first (Share → Add to Home Screen on iPhone). Approvals get Allow and Deny buttons when “Approve from alerts” is on.</p></div>';
    if (!pushOk()) {
      el.innerHTML = `${head}<div class="set-control"><span class="muted">${window.isSecureContext ? 'This browser has no push support.' : 'Push needs HTTPS (or localhost). Reach the IDE through an HTTPS proxy, Tailscale Serve or similar.'}</span></div>`;
      return;
    }
    let info = { subs: [] };
    let mine = null;
    let mineHash = null;
    try {
      info = await api('push');
    } catch {}
    try {
      mine = await currentSub();
      mineHash = mine && (await endpointHash(mine.endpoint));
    } catch {}
    const reg = await swReg;
    if (!reg) {
      el.innerHTML = `${head}<div class="set-control"><span class="muted">The IDE’s service worker did not register in this browser, so push cannot be turned on here. Reload the page to try again.</span></div>`;
      return;
    }
    const here = mineHash && info.subs.find((x) => x.eh === mineHash);
    el.innerHTML = `${head}<div class="set-control push-ctl">
      ${here ? '<button class="set-btn" data-push="off">Turn off for this device</button><button class="set-btn" data-push="test">Send a test</button>' : '<button class="set-btn" data-push="on">Turn on for this device</button>'}
      ${info.subs.length ? `<div class="push-list">${info.subs.map((x) => `<div class="push-sub"><span>${esc(x.label || 'A device')}${mineHash && x.eh === mineHash ? ' <b>(this one)</b>' : ''}</span><span class="muted">${x.lastError ? `last error: ${esc(x.lastError)}` : ''}</span><button class="mini-btn" data-push-rm="${esc(x.id)}">Remove</button></div>`).join('')}</div>` : ''}</div>`;
    el.onclick = async (e) => {
      const b = e.target.closest('[data-push],[data-push-rm]');
      if (!b) return;
      b.disabled = true;
      try {
        if (b.dataset.pushRm) await api('push', { body: { action: 'remove', id: b.dataset.pushRm } });
        else if (b.dataset.push === 'on') {
          if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked for this site in the browser settings');
          const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(info.publicKey) }));
          const ua = navigator.userAgent;
          const label = `${/iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux'} · ${/Edg\//.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser'}`;
          await api('push', { body: { action: 'subscribe', subscription: sub.toJSON(), label } });
          toast('Push is on for this device');
        } else if (b.dataset.push === 'off') {
          const sub = await currentSub();
          if (sub) {
            await api('push', { body: { action: 'remove', endpoint: sub.endpoint } });
            await sub.unsubscribe().catch(() => {});
          }
        } else if (b.dataset.push === 'test') {
          const r = await api('push', { body: { action: 'test' } });
          toast(r.sent ? 'Sent: it should arrive in a moment' : 'Nothing was delivered; see the error next to the device');
        }
      } catch (x) {
        toast(x.message);
      }
      window.renderPushRow(el);
    };
  };

  /* ---------- comments on the diff ---------- */
  // Line numbers for each line of a hunk, from its header (@@ -a,b +c,d @@).
  function hunkLines(h) {
    const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(h.header) || [];
    let o = Number(m[1]) || 1;
    let n = Number(m[2]) || 1;
    return h.lines.map((l) => {
      if (l[0] === '+') return { side: 'new', line: n++, code: l.slice(1) };
      if (l[0] === '-') return { side: 'old', line: o++, code: l.slice(1) };
      if (l[0] === '\\') return null; // "\ No newline at end of file"
      o++;
      return { side: 'new', line: n++, code: l.slice(1) };
    });
  }
  const renderReview4 = renderReview;
  renderReview = function () {
    renderReview4();
    const s = ui.sessions.get(rv.session);
    const d = rv.data;
    if (!live(s) || !d || !d.files.length) return;
    const f = d.files.find((x) => x.path === rv.file) || d.files[0];
    const notes = (s.diffNotes || []).filter((n) => n.file === f.path);
    if (!f.binary) {
      $('reviewBody').querySelectorAll('.rv-hunk').forEach((hk, hi) => {
        const h = f.hunks[hi];
        if (!h) return;
        const nums = hunkLines(h);
        hk.querySelectorAll('pre > span').forEach((sp, li) => {
          const x = nums[li];
          if (!x) return;
          sp.dataset.dn = `${hi}:${li}`;
          sp.title = 'Click to comment on this line';
          const here = notes.filter((n) => n.line === x.line && n.side === x.side);
          for (const n of here.reverse()) sp.insertAdjacentHTML('afterend', noteBox(n));
        });
      });
    }
    // Comments on lines no longer in the diff, or on the whole file.
    const shown = new Set([...$('reviewBody').querySelectorAll('[data-dn-id]')].map((el) => el.dataset.dnId));
    const rest = notes.filter((n) => !shown.has(n.id));
    const fh = $('reviewBody').querySelector('.rv-fh');
    if (fh && rest.length) fh.insertAdjacentHTML('afterend', `<div class="dn-rest">${rest.map(noteBox).join('')}</div>`);
    // Viewed marks: a tick per file, a count, and next-unviewed (button or N key).
    const marks = viewedMarks(s.id);
    $('reviewBody').querySelectorAll('[data-rv-file]').forEach((el) => {
      const x = d.files.find((y) => y.path === el.dataset.rvFile);
      if (x && V.isViewed(marks, x)) {
        el.classList.add('rv-viewed');
        el.querySelector('.rv-name').insertAdjacentHTML('afterbegin', '<span title="Viewed">✓ </span>');
      }
    });
    if (fh) {
      const on = V.isViewed(marks, f);
      fh.querySelector('[data-rv-open]')?.insertAdjacentHTML('beforebegin', `<button class="wt-btn" data-rv-viewed aria-pressed="${on}" title="Mark this file as viewed (V)">${on ? '✓ Viewed' : 'Mark viewed'}</button>`);
    }
    const nViewed = V.count(marks, d.files);
    $('reviewHead').querySelector('.rv-vc')?.remove();
    $('reviewHead').insertAdjacentHTML('beforeend', `<span class="rv-vc"><span class="muted">${nViewed} of ${d.files.length} viewed</span> <button class="wt-btn" data-rv-next title="Go to the next unviewed file (N)" ${nViewed >= d.files.length ? 'disabled' : ''}>Next unviewed</button></span>`);
    const all = s.diffNotes || [];
    let bar = $('reviewHead').querySelector('.dn-bar');
    if (!bar) {
      $('reviewHead').insertAdjacentHTML('beforeend', '<span class="dn-bar"></span>');
      bar = $('reviewHead').querySelector('.dn-bar');
    }
    bar.innerHTML = all.length
      ? `💬 ${pl(all.length, 'comment')} <button class="wt-btn btn-primary" data-dn-send>${s.status === 'working' ? 'Queue for after this turn' : 'Send to Claude'}</button><button class="wt-btn" data-dn-clear>Clear</button>`
      : '<span class="muted">Click a line to comment on it</span>';
  };
  const V = window.Viewed;
  const viewedMarks = (id) => V.load(localStorage, id);
  function currentFile() {
    return rv.data && rv.data.files.find((x) => x.path === rv.file) || (rv.data && rv.data.files[0]);
  }
  function toggleViewed() {
    const s = ui.sessions.get(rv.session);
    const f = currentFile();
    if (!s || !f) return;
    const marks = V.toggle(viewedMarks(s.id), f);
    V.save(localStorage, s.id, V.prune(marks, rv.data.files));
    renderReview();
  }
  function nextUnviewed() {
    const s = ui.sessions.get(rv.session);
    const f = currentFile();
    if (!s || !f) return;
    const p = V.nextUnviewed(viewedMarks(s.id), rv.data.files, f.path);
    if (!p) return toast('Every file is viewed');
    rv.file = p;
    renderReview();
    $('reviewBody').querySelector('.rv-file.sel')?.scrollIntoView({ block: 'nearest' });
  }
  const noteBox = (n) => `<span class="dn" data-dn-id="${esc(n.id)}"><b>💬 ${n.line ? `${n.side === 'old' ? 'removed ' : ''}line ${n.line}` : 'file'}</b> ${esc(n.text)}<button class="icon-btn" data-dn-edit="${esc(n.id)}" title="Edit">✎</button><button class="icon-btn" data-dn-rm="${esc(n.id)}" title="Remove">✕</button></span>`;
  function commentForm(sp) {
    $('reviewBody').querySelectorAll('.dn-form').forEach((x) => x.remove());
    sp.insertAdjacentHTML('afterend', '<span class="dn-form"><textarea rows="2" placeholder="What should change here? (Ctrl+Enter saves)"></textarea><button class="wt-btn btn-primary" data-dn-save>Comment</button><button class="wt-btn" data-dn-cancel>Cancel</button></span>');
    const form = sp.nextElementSibling;
    form.dataset.for = sp.dataset.dn;
    form.querySelector('textarea').focus();
  }
  async function dnAct(body) {
    const s = ui.sessions.get(rv.session);
    if (!s) return;
    try {
      const r = await api(`sessions/${s.id}/diffnotes`, { body });
      if (r.sent) toast('Sent your comments to Claude');
      if (r.queued) toast('Queued: sent when this turn ends');
      return r;
    } catch (e) {
      toast(e.message);
    }
  }
  async function saveComment(form) {
    const s = ui.sessions.get(rv.session);
    const text = form.querySelector('textarea').value.trim();
    if (!text) return form.remove();
    const f = rv.data.files.find((x) => x.path === rv.file) || rv.data.files[0];
    const [hi, li] = form.dataset.for.split(':').map(Number);
    const x = hunkLines(f.hunks[hi])[li];
    const r = await dnAct({ action: 'add', file: f.path, line: x.line, side: x.side, code: x.code, text });
    if (r && r.note) {
      s.diffNotes = [...(s.diffNotes || []), r.note];
      renderReview();
    }
  }

  /* ---------- preview screenshots ---------- */
  function openShot() {
    const s = active();
    if (!live(s)) return toast('Open a chat first');
    if (!pv.port) return toast('Open the preview first');
    const auto = (s.prefs && s.prefs.autoShot) || null;
    $('shotPath').value = (auto && auto.path) || '/';
    $('shotSize').value = (auto && auto.size) || 'desktop';
    $('shotNote').value = '';
    $('shotAuto').checked = !!auto;
    $('shotAutoSend').checked = !!(auto && auto.send);
    $('shotError').textContent = '';
    $('shotPort').textContent = `:${pv.port}`;
    $('shotDialog').showModal();
  }
  async function takeShot(send) {
    const s = active();
    $('shotError').textContent = '';
    const btns = $('shotDialog').querySelectorAll('menu button');
    btns.forEach((b) => (b.disabled = true));
    try {
      const r = await api(`sessions/${s.id}/shot`, { body: { action: 'take', port: pv.port, path: $('shotPath').value.trim() || '/', size: $('shotSize').value, note: $('shotNote').value, send } });
      $('shotDialog').close();
      toast(r.sent ? 'Sent the screenshot to Claude' : r.kept ? 'Claude is working: the screenshot is in the chat' : 'Screenshot added to the chat');
    } catch (e) {
      $('shotError').textContent = e.message;
    } finally {
      btns.forEach((b) => (b.disabled = false));
    }
  }
  async function saveAutoShot() {
    const s = active();
    try {
      const r = await api(`sessions/${s.id}/shot`, { body: { action: 'auto', on: $('shotAuto').checked, port: pv.port, path: $('shotPath').value.trim() || '/', size: $('shotSize').value, send: $('shotAutoSend').checked } });
      s.prefs = { ...(s.prefs || {}), autoShot: r.autoShot };
      toast(r.autoShot ? `After a turn that changes front-end files, the IDE screenshots :${r.autoShot.port}${r.autoShot.send ? ' and sends it to Claude' : ''}` : 'Automatic screenshots are off');
    } catch (e) {
      $('shotError').textContent = e.message;
      $('shotAuto').checked = !$('shotAuto').checked;
    }
  }

  /* ---------- dictation ---------- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function toggleMic() {
    if (f5.rec) return f5.rec.stop();
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || 'en-US';
    const box = $('input');
    let start = box.value;
    let lead = start && !/\s$/.test(start) ? ' ' : '';
    let finals = '';
    let wrote = box.value; // what dictation last put in the box
    // You typed or sent while dictating: carry on from what the box holds now.
    const rebase = () => {
      if (box.value === wrote) return;
      start = box.value;
      lead = start && !/\s$/.test(start) ? ' ' : '';
      finals = '';
    };
    const put = (v) => {
      box.value = wrote = v;
      box.dispatchEvent(new Event('input'));
    };
    rec.onresult = (e) => {
      rebase();
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finals += r[0].transcript;
        else interim += r[0].transcript;
      }
      put(start + lead + finals + interim);
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('The microphone is blocked for this site in the browser settings');
      else if (e.error !== 'no-speech' && e.error !== 'aborted') toast(`Dictation stopped: ${e.error}`);
    };
    rec.onend = () => {
      f5.rec = null;
      $('micBtn').classList.remove('on');
      if (box.value !== wrote) return; // edited or sent since: leave it alone
      put(start + lead + finals);
    };
    try {
      rec.start();
      f5.rec = rec;
      $('micBtn').classList.add('on');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- playbooks ---------- */
  const KIND = { message: 'Message to Claude', review: 'Second look (stops on blocking problems)', pr: 'Open a draft pull request' };
  const WHEN = { turn: 'after the turn before it', checks: 'after the checks pass', you: 'when you resume' };
  async function loadBooks() {
    const s = active();
    const cwd = live(s) ? (s.worktree ? s.worktree.base || s.worktree.baseCwd : s.cwd) : '';
    f5.books = (await api(`playbooks${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`)).playbooks;
    return f5.books;
  }
  // Fill a playbook picker (schedule, batch and issue dialogs) with yours and the folder's own
  // (.ai-ide/playbooks). Names are escaped; a failed lookup leaves just "none".
  window.fillBookSelect = async function (selId, cwd, current) {
    const sel = $(selId);
    const none = sel.options[0] ? sel.options[0].outerHTML : '<option value="">None</option>';
    sel.innerHTML = none;
    try {
      const r = await api(`playbooks${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`);
      sel.innerHTML = none + r.playbooks.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}${b.builtIn ? ' (built in)' : b.repo ? ' (this repository)' : ''}</option>`).join('');
      if (current && r.playbooks.some((b) => b.id === current)) sel.value = current;
      else if (current) sel.insertAdjacentHTML('beforeend', `<option value="${esc(current)}" selected>${esc(current)} (not found)</option>`);
    } catch {}
  };
  async function openPlaybooks(mode = 'run') {
    $('pbError').textContent = '';
    f5.editing = null;
    try {
      await loadBooks();
    } catch (e) {
      return toast(e.message);
    }
    const s = active();
    $('pbTask').value = $('input').value.trim();
    $('pbHere').disabled = !live(s);
    $('pbHere').title = live(s) ? '' : 'Open a chat first';
    renderBooks(mode === 'new' ? 'new' : null);
    $('playbookDialog').showModal();
  }
  function renderBooks(editId, pick) {
    const sel = pick || $('pbSel').value;
    // While editing, the picker and its buttons would throw the edit away.
    for (const id of ['pbSel', 'pbEditBtn', 'pbNew', 'pbDelete']) if ($(id)) $(id).disabled = !!editId;
    $('pbSel').innerHTML = f5.books.map((b) => `<option value="${esc(b.id)}" ${b.id === (editId && editId !== 'new' ? editId : sel) ? 'selected' : ''}>${esc(b.name)}${b.builtIn ? ' (built in)' : b.repo ? ' (this repository)' : ''}</option>`).join('');
    const b = f5.books.find((x) => x.id === $('pbSel').value) || f5.books[0];
    if (editId) {
      const src = editId === 'new' ? { name: '', steps: [{ kind: 'message', when: 'turn', text: '{task}' }] } : f5.books.find((x) => x.id === editId);
      f5.editing = { id: editId === 'new' || src.builtIn ? null : src.id, name: editId !== 'new' && src.builtIn ? `${src.name} (copy)` : src.name, steps: src.steps.map((x) => ({ ...x })) };
      return renderEditor();
    }
    $('pbRun').hidden = false;
    $('pbEdit').hidden = true;
    $('pbSteps').innerHTML = b ? b.steps.map((x, i) => `<li><b>${i + 1}.</b> ${esc(KIND[x.kind])}${x.kind === 'message' ? `: <span class="muted">${esc(x.text.slice(0, 160))}${x.text.length > 160 ? '…' : ''}</span>` : ''} <i class="muted">· ${WHEN[x.when]}</i></li>`).join('') : '';
    $('pbDelete').hidden = !b || !!b.builtIn;
  }
  function renderEditor() {
    const e = f5.editing;
    $('pbRun').hidden = true;
    $('pbEdit').hidden = false;
    $('pbName').value = e.name;
    $('pbEditSteps').innerHTML = e.steps
      .map(
        (x, i) => `<div class="pb-step" data-i="${i}"><span class="pb-n">${i + 1}</span>
      <select data-k="kind">${Object.entries(KIND).map(([k, l]) => `<option value="${k}" ${x.kind === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <select data-k="when">${Object.entries(WHEN).map(([k, l]) => `<option value="${k}" ${x.when === k ? 'selected' : ''}>${i ? esc(l) : k === 'turn' ? 'first' : esc(l)}</option>`).join('')}</select>
      <button class="icon-btn" data-pb-up ${i ? '' : 'disabled'} title="Move up">↑</button><button class="icon-btn" data-pb-rm title="Remove">✕</button>
      ${x.kind === 'message' ? `<textarea data-k="text" rows="2" placeholder="The message; {task} is the task you give when you run it">${esc(x.text)}</textarea>` : ''}</div>`,
      )
      .join('');
  }
  function readEditor() {
    const e = f5.editing;
    e.name = $('pbName').value;
    $('pbEditSteps').querySelectorAll('.pb-step').forEach((row) => {
      const x = e.steps[Number(row.dataset.i)];
      row.querySelectorAll('[data-k]').forEach((el) => (x[el.dataset.k] = el.value));
      if (x.kind !== 'message') x.text = '';
    });
  }
  async function saveBook() {
    readEditor();
    $('pbError').textContent = '';
    try {
      const r = await api('playbooks', { body: { id: f5.editing.id || undefined, name: f5.editing.name, steps: f5.editing.steps } });
      await loadBooks();
      f5.editing = null;
      renderBooks(null, r.playbook.id);
      toast('Saved');
    } catch (e) {
      $('pbError').textContent = e.message;
    }
  }
  async function runBook(where) {
    const id = $('pbSel').value;
    const task = $('pbTask').value.trim();
    $('pbError').textContent = '';
    try {
      if (where === 'here') {
        const s = active();
        const r = await api(`sessions/${s.id}/playbook`, { body: { action: 'run', id, task } });
        toast(r.queued ? `Queued ${pl(r.steps, 'step')} after the current work` : `Started: ${pl(r.steps, 'step')}`);
        if ($('input').value.trim() === task) {
          $('input').value = '';
          $('input').dispatchEvent(new Event('input'));
        }
      } else {
        const s = active();
        const cwd = s && !s.demo ? (s.worktree ? s.worktree.base : s.cwd) : undefined;
        const made = await api('sessions', { body: { cwd, title: task ? task.slice(0, 50) : undefined, worktree: $('pbWorktree').checked, playbook: { id, task } } });
        ui.sessions.set(made.id, made);
        open(made.id);
      }
      $('playbookDialog').close();
    } catch (e) {
      $('pbError').textContent = e.message;
    }
  }

  /* ---------- chats that wait for other chats ---------- */
  function fillAfter() {
    const chats = [...ui.sessions.values()].filter((s) => !s.demo && !s.archived).sort((a, b) => b.number - a.number);
    $('ncAfter').innerHTML = `<option value="">Now</option>${chats.map((s) => `<option value="${esc(s.id)}">After chat ${num(s)} · ${esc(s.title.slice(0, 50))}</option>`).join('')}`;
    $('ncAfterWhen').hidden = true;
    $('ncPlaybook').innerHTML = '<option value="">No playbook</option>';
    loadBooks()
      .then(() => ($('ncPlaybook').innerHTML = `<option value="">No playbook</option>${f5.books.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}`))
      .catch(() => {});
  }
  newChatExtras = function (body) {
    const out = {};
    const after = $('ncAfter').value;
    const book = $('ncPlaybook').value;
    if (after && book) throw new Error('Choose either a playbook or a chat to wait for, not both');
    if (after) {
      const target = ui.sessions.get(after);
      const when = $('ncAfterWhenSel').value;
      if (when === 'merged' && !(target && target.worktree && !target.worktree.removed)) throw new Error(`Chat ${num(target)} has no worktree to merge; wait for it to finish instead`);
      out.after = { id: after, when };
    }
    if (book) {
      out.playbook = { id: book, task: body.text || '' };
      delete body.text;
    }
    return out;
  };
  async function waitAct(s, action) {
    try {
      const r = await api(`sessions/${s.id}/waitfor`, { body: { action } });
      if (action === 'cancel' && r.text) {
        $('input').value = r.text;
        $('input').dispatchEvent(new Event('input'));
      }
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- best of N ---------- */
  const openCompareStart2 = openCompareStart;
  openCompareStart = function () {
    openCompareStart2();
    if (!$('cmpTries')) $('cmpModels').insertAdjacentHTML('afterend', '<label class="cmp-tries">Tries per model <select id="cmpTries"><option value="1">1</option><option value="2">2</option><option value="3">3</option><option value="4">4</option></select> <span class="hint">best of N: the same model several times, then a judge ranks them</span></label>');
    $('cmpTries').value = '1';
  };
  async function startCompare5() {
    const models = [...$('cmpModels').querySelectorAll('input[type=checkbox]:checked')].map((x) => x.value);
    if ($('cmpOther').value.trim()) models.push($('cmpOther').value.trim());
    $('cmpGo').disabled = true;
    try {
      const r = await api('compare', { body: { text: $('cmpText').value, cwd: $('cmpCwd').value.trim() || undefined, models, tries: Number(($('cmpTries') || {}).value) || 1 } });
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
  const openCompare2 = openCompare;
  openCompare = async function (group) {
    if (group !== ui.compareGroup) ui.compareJudge = null;
    await openCompare2(group);
    try {
      const r = await api(`compare/${group}`);
      ui.compareJudge = r.judge;
    } catch {}
    renderCompare();
    clearTimeout(f5.judgeTimer);
    const j = ui.compareJudge;
    if (j && j.state === 'running' && $('compareDialog').open) {
      // A judge runs for minutes at most; past that, stop asking and offer to run it again.
      if (Date.now() - (j.at || f5.judgeSince || Date.now()) > 7 * 60e3) {
        ui.compareJudge = { ...j, state: 'error', error: 'The judge is taking too long. Run it again.' };
        renderCompare();
      } else f5.judgeTimer = setTimeout(() => openCompare(group), 4000);
    }
  };
  const renderCompare2 = renderCompare;
  renderCompare = function () {
    renderCompare2();
    const chats = [...ui.sessions.values()].filter((s) => s.compare && s.compare.group === ui.compareGroup).sort((a, b) => a.number - b.number);
    if (!chats.length) return;
    const j = ui.compareJudge;
    // Name the tries: "sonnet #2".
    $('compareBody').querySelectorAll('tbody tr').forEach((tr, i) => {
      const s = chats[i];
      if (!s) return;
      if (s.compare.try) tr.querySelector('td b').insertAdjacentText('beforeend', ` #${s.compare.try}`);
      const a = j && j.state === 'done' && j.attempts && j.attempts[s.id];
      if (a) {
        const win = j.winner === s.id;
        tr.classList.toggle('cmp-win', win);
        tr.querySelector('td').insertAdjacentHTML('beforeend', `<div class="cmp-score${win ? ' win' : ''}" title="${esc(`Strengths: ${a.strengths}\nWeaknesses: ${a.weaknesses}`)}">${win ? '🏆 ' : ''}${a.score}/10 · #${a.rank}</div>`);
        const keep = tr.querySelector('[data-cmp-keep]');
        if (win && keep) {
          keep.textContent = '🏆 Merge the winner';
          keep.classList.add('btn-primary');
        }
      }
    });
    const busy = chats.some((s) => s.status === 'working' || s.needsApproval);
    const head = `<div class="cmp-judge">${
      !j
        ? `<button class="wt-btn" data-cmp-judge ${busy ? 'disabled title="Wait for every chat to finish"' : ''}>⚖ Judge the attempts</button><span class="muted">A judge model reads every attempt’s changes (shown as A, B, C, D, not by model) and ranks them against the task.</span>`
        : j.state === 'running'
          ? '<span class="spinner"></span> The judge is reading the attempts…'
          : j.state === 'error'
            ? `<span class="form-error">The judge failed: ${esc(j.error)}</span> <button class="wt-btn" data-cmp-judge ${busy ? 'disabled' : ''}>Try again</button>`
            : `<div><b>Judge${j.winner ? '' : ': no attempt is ready to merge'}</b> <span class="muted">${esc(shortModel(j.model || ''))}${j.cost ? ` · ${money(j.cost)}` : ''}</span></div><p>${esc(j.summary)}</p>${Object.entries(j.attempts || {})
                .sort((a, b) => a[1].rank - b[1].rank)
                .map(([id, a]) => {
                  const s = ui.sessions.get(id);
                  return `<div class="cmp-att"><b>${esc(a.label)} · ${s ? esc(shortModel(s.compare.model)) + (s.compare.try ? ` #${s.compare.try}` : '') : 'removed'}</b> ${a.score}/10<div><span class="add-t">+</span> ${esc(a.strengths)}</div><div><span class="del-t">−</span> ${esc(a.weaknesses)}</div></div>`;
                })
                .join('')}<button class="wt-btn" data-cmp-judge ${busy ? 'disabled' : ''}>Judge again</button>`
    }</div>`;
    $('compareBody').insertAdjacentHTML('afterbegin', head);
  };
  async function runJudge() {
    try {
      const r = await api(`compare/${ui.compareGroup}/judge`, { body: {} });
      ui.compareJudge = r.judge;
      f5.judgeSince = Date.now();
      renderCompare();
      clearTimeout(f5.judgeTimer);
      f5.judgeTimer = setTimeout(() => openCompare(ui.compareGroup), 4000);
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- split a branch ---------- */
  function openSplit(s) {
    if (!(s.worktree && !s.worktree.removed)) return toast('Splitting works on a chat with its own worktree');
    $('spBranch').textContent = `${s.worktree.branch} → ${s.worktree.baseBranch || 'its base'}`;
    $('spTopics').value = '';
    $('spError').textContent = '';
    $('splitDialog').showModal();
  }
  async function startSplit() {
    const s = active();
    $('spError').textContent = '';
    try {
      await api(`sessions/${s.id}/split`, { body: { action: 'start', mode: $('splitDialog').querySelector('input[name=spMode]:checked').value, topics: $('spTopics').value } });
      $('splitDialog').close();
      toast('Claude is splitting the branch; the IDE checks the result when the turn ends');
    } catch (e) {
      $('spError').textContent = e.message;
    }
  }
  async function splitAct(s, action) {
    if (action === 'undo' && !confirm('Put the branch and every file back as they were before the split? Commits made by the split are dropped (pushed branches and pull requests stay on GitHub).')) return;
    try {
      await api(`sessions/${s.id}/split`, { body: { action } });
      if (action === 'undo') toast('Undid the split');
    } catch (e) {
      toast(e.message);
    }
  }

  /* ---------- the chat's banner: waiting, split ---------- */
  function renderBanner(s) {
    const box = $('f5bar');
    let h = '';
    if (s && s.waitFor) {
      const w = s.waitFor;
      h = `<div class="f5-banner wait">⏳ <span>${w.gone ? `Chat ${String(w.number).padStart(4, '0')} was deleted.` : `Waits for chat ${String(w.number).padStart(4, '0')} to ${w.when === 'merged' ? 'merge' : 'finish its turn'}, then starts${w.worktree ? ' in its own worktree' : ''}.`}${w.error ? ` <b>Last try failed:</b> ${esc(w.error)}` : ''}</span><span class="spacer"></span><button class="mini-btn" data-f5="wait-start">Start now</button><button class="mini-btn" data-f5="wait-cancel">Cancel</button></div>`;
    }
    const sp = s && s.split;
    if (sp && sp.state !== 'undone') {
      const txt = {
        running: '<span class="spinner"></span> Splitting the branch into topic commits…',
        done: `✂ Split into ${pl(sp.commits || 0, 'commit')}; the files are exactly as before.`,
        changed: `⚠ <b>The split changed the work:</b> ${esc(sp.problem || '')}`,
      }[sp.state];
      if (txt) h += `<div class="f5-banner split ${sp.state}">${txt}<span class="spacer"></span>${sp.state !== 'running' ? '<button class="mini-btn" data-f5="split-undo">Undo the split</button><button class="mini-btn" data-f5="split-dismiss">Dismiss</button>' : ''}</div>`;
    }
    if (box.dataset.sig === h) return;
    box.dataset.sig = h;
    box.innerHTML = h;
    box.hidden = !h;
  }

  /* ---------- results report ---------- */
  async function openReport() {
    $('reportDialog').showModal();
    loadReport();
  }
  async function loadReport() {
    $('rpBody').innerHTML = '<p class="muted">Counting…</p>';
    try {
      f5.report = await api(`report?days=${$('rpDays').value}`);
    } catch (e) {
      $('rpBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
      return;
    }
    const r = f5.report;
    if (!r.all.chats) return ($('rpBody').innerHTML = `<p class="muted">No chats started in the last ${r.days} days.</p>`);
    const row = (x, all) => `<tr${all ? ' class="rp-all"' : ''}><td>${esc(x.name)}</td><td>${x.chats}</td><td>${x.merged}</td><td>${x.open}</td><td>${x.dropped}</td><td>${money(x.cost)}</td><td>${money(x.costPerMerged)}</td><td>${x.avgTurnMs == null ? '–' : msText(x.avgTurnMs)}</td><td title="${x.claims.verified} held, ${x.claims.contradicted} contradicted, ${x.claims.none} with no run">${pct(x.claimsHeld)}</td><td>${x.reviews['looks-good']}/${x.reviews.concerns}/${x.reviews.blocking}</td><td>${x.checks.pass}/${x.checks.fail}</td></tr>`;
    const list = (title, items, empty) => `<div class="rp-list"><h4>${title}</h4>${items.length ? `<ol>${items.map((x) => `<li><code>${esc(x.text)}</code> <span class="muted">×${x.count}</span></li>`).join('')}</ol>` : `<p class="muted">${empty}</p>`}</div>`;
    $('rpBody').innerHTML = `<table class="rp"><thead><tr><th>Repository</th><th>Chats</th><th>Merged</th><th>Open</th><th>Dropped</th><th>Cost</th><th>Per merged</th><th>Avg turn</th><th title="Claims like “the tests pass” that a run in the same turn backed up">Claims held</th><th title="Second review: looks good / concerns / blocking">Reviews</th><th title="Checks: passing / failing">Checks</th></tr></thead><tbody>${row(r.all, true)}${r.repos.length > 1 ? r.repos.map((x) => row(x)).join('') : ''}</tbody></table>
      <div class="rp-lists">${list('Commands you denied most', r.all.denied, 'None denied.')}${list('Why the watchdog stopped turns', r.all.watchdog, 'The watchdog stopped nothing.')}</div>
      <p class="muted">Merged: merged from its worktree in the IDE, or its pull request merged. Dropped: archived, closed or its worktree removed without merging. Costs are estimates and include reviews, insights and pull request drafts.</p>`;
  }

  /* ---------- rules from corrections ---------- */
  async function openRules() {
    $('rulesDialog').showModal();
    $('ruBody').innerHTML = '<p class="muted">Reading your chats…</p>';
    try {
      f5.rules = (await api('rules')).suggestions;
    } catch (e) {
      $('ruBody').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
      return;
    }
    renderRules();
  }
  function renderRules() {
    if (!f5.rules.length) return ($('ruBody').innerHTML = '<p class="muted">Nothing to suggest yet. Commands you deny twice, commands you allow three times and messages that correct Claude (“don’t…”, “always…”, “use X instead”) show up here.</p>');
    const label = { allow: '✓ Allow', deny: '⛔ Deny', claudeMd: '📝 CLAUDE.md' };
    $('ruBody').innerHTML = f5.rules
      .map((x, i) => {
        const where = x.kind === 'claudeMd' ? '<option value="project">this repository’s CLAUDE.md</option><option value="user">my CLAUDE.md (every project)</option>' : '<option value="local">this repository, just me (settings.local.json)</option><option value="project">this repository, shared (settings.json)</option><option value="user">every project (my settings)</option>';
        return `<div class="ru" data-key="${esc(x.key)}"><div class="ru-head"><span class="ru-kind ru-${x.kind}">${label[x.kind]}</span><b>${esc(x.repo || '')}</b><span class="muted">${esc(x.why)}${x.chats && x.chats.length ? ` · chat${x.chats.length === 1 ? '' : 's'} ${x.chats.map((n) => String(n).padStart(4, '0')).join(', ')}` : ''}</span></div>
        <input class="ru-text" value="${esc(x.rule || x.line)}" spellcheck="false">
        ${x.examples && x.examples.length ? `<div class="muted small">e.g. ${x.examples.map((e) => `<code>${esc(e)}</code>`).join(' ')}</div>` : x.source ? `<div class="muted small">You wrote: “${esc(x.source)}”</div>` : ''}
        <div class="ru-act"><select class="ru-scope">${where}</select><span class="spacer"></span><button class="wt-btn" data-ru="dismiss">Dismiss</button><button class="wt-btn btn-primary" data-ru="apply">Save</button></div></div>`;
      })
      .join('');
  }
  async function ruleAct(row, action) {
    const x = f5.rules.find((y) => y.key === row.dataset.key);
    if (!x) return;
    row.querySelectorAll('button').forEach((b) => (b.disabled = true));
    try {
      if (action === 'dismiss') await api('rules', { body: { action: 'dismiss', key: x.key } });
      else {
        const text = row.querySelector('.ru-text').value.trim();
        const r = await api('rules', { body: { action: 'apply', key: x.key, kind: x.kind, sid: x.sid, scope: row.querySelector('.ru-scope').value, rule: x.kind === 'claudeMd' ? undefined : text, line: x.kind === 'claudeMd' ? text : undefined } });
        toast(r.saved ? `Saved in ${r.path}` : r.note || 'Already there');
      }
      // Only this row goes: the others keep what you typed in them.
      f5.rules = f5.rules.filter((y) => y.key !== x.key);
      row.remove();
      if (!f5.rules.length) renderRules();
    } catch (e) {
      row.querySelectorAll('button').forEach((b) => (b.disabled = false));
      toast(e.message);
    }
  }

  /* ---------- share links ---------- */
  async function openShare(s) {
    f5.shareFor = s.id;
    $('shError').textContent = '';
    $('shResult').hidden = true;
    $('shLabel').value = '';
    $('shareDialog').showModal();
    listShares();
  }
  async function listShares() {
    const s = ui.sessions.get(f5.shareFor);
    if (!s) return;
    const ask = (f5.shareAsk = (f5.shareAsk || 0) + 1);
    try {
      const r = await api(`sessions/${s.id}/share`, { body: { action: 'list' } });
      if (ask !== f5.shareAsk || f5.shareFor !== s.id) return; // another chat's dialog, or a newer list
      $('shList').innerHTML = r.shares.length
        ? `<h4>Links that work now</h4>${r.shares.map((x) => `<div class="sh-row"><span>${esc(x.label || 'Link')} · until ${new Date(x.exp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}${x.includeDiff ? ' · with changes' : ''} · ${pl(x.views, 'view')}</span><button class="mini-btn" data-sh-revoke="${esc(x.id)}" data-sh-sid="${esc(s.id)}">Revoke</button></div>`).join('')}`
        : '';
    } catch (e) {
      if (ask === f5.shareAsk) $('shList').innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
    }
  }
  async function createShare() {
    const s = ui.sessions.get(f5.shareFor);
    $('shError').textContent = '';
    try {
      const r = await api(`sessions/${s.id}/share`, { body: { action: 'create', expires: $('shExpires').value, includeDiff: $('shDiff').checked, label: $('shLabel').value } });
      const url = `${location.origin}${r.share.path}`;
      $('shUrl').value = url;
      $('shResult').hidden = false;
      $('shUrl').select();
      listShares();
    } catch (e) {
      $('shError').textContent = e.message;
    }
  }

  /* ---------- wrapping earlier render hooks ---------- */
  const item4 = item;
  item = function (t, i) {
    if (t.kind === 'shot') {
      const img = t.image ? `<a href="/api/uploads/${esc(t.image.id)}" target="_blank" rel="noopener"><img src="/api/uploads/${esc(t.image.id)}" alt="Screenshot of the preview"></a>` : '';
      return `<div class="t-shot" id="t${i}"><div class="muted">📷 ${t.auto ? 'Automatic screenshot' : 'Screenshot'} of <code>${esc(t.url)}</code> · ${esc(t.size || '')}${t.at ? ` · ${clock(t.at)}` : ''}</div>${img}</div>`;
    }
    return item4(t, i);
  };
  const rowBadges4 = rowBadges;
  rowBadges = function (s) {
    let h = rowBadges4(s);
    const extra = [];
    if (s.waitFor) extra.push(`<span class="rb" title="Waits for chat ${String(s.waitFor.number).padStart(4, '0')} to ${s.waitFor.when === 'merged' ? 'merge' : 'finish'}">⏳ ${String(s.waitFor.number).padStart(4, '0')}</span>`);
    if (s.split && s.split.state === 'changed') extra.push('<span class="rb rb-bad" title="The split changed the work: open the chat to undo it">✂</span>');
    if (!extra.length) return h;
    return h ? h.replace('<span class="rbs">', () => `<span class="rbs">${extra.join('')}`) : ` <span class="rbs">${extra.join('')}</span>`;
  };
  const headExtras4 = headExtras3;
  headExtras3 = function (s) {
    const b = headExtras4(s);
    if (live(s) && !s.waitFor) b.push('<button class="head-btn" id="shareBtn" title="A read-only link to this chat that expires">🔗 Share</button>');
    return b;
  };
  const afterRenderChat4 = afterRenderChat;
  afterRenderChat = function (s) {
    afterRenderChat4(s);
    renderBanner(s);
    // A waiting chat starts from its banner, not the message box.
    $('send').disabled = !!(s && s.waitFor);
  };
  const paletteExtras4 = paletteExtras;
  paletteExtras = function (s) {
    const c = paletteExtras4(s);
    c.push({ label: 'Playbooks…', hint: 'saved multi-step recipes', run: () => openPlaybooks() });
    c.push({ label: 'New playbook…', run: () => openPlaybooks('new') });
    c.push({ label: 'Results report…', hint: 'merged, cost, claims, per repository', run: openReport });
    c.push({ label: 'Rules from corrections…', hint: 'permission rules and CLAUDE.md lines', run: openRules });
    if (live(s)) {
      c.push({ label: 'Run a playbook on this chat…', run: () => openPlaybooks() });
      c.push({ label: 'Share this chat (read-only link)…', run: () => openShare(s) });
      if (s.worktree && !s.worktree.removed) c.push({ label: 'Split this branch into topic commits or stacked PRs…', run: () => openSplit(s) });
      if ((s.diffNotes || []).length) c.push({ label: `Send ${pl(s.diffNotes.length, 'diff comment')} to Claude`, run: () => api(`sessions/${s.id}/diffnotes`, { body: { action: 'send' } }).then((r) => toast(r.queued ? 'Queued' : 'Sent')).catch((e) => toast(e.message)) });
      if (pv.port) c.push({ label: 'Screenshot the preview for Claude…', run: openShot });
      if (s.waitFor) c.push({ label: 'Start this waiting chat now', run: () => waitAct(s, 'start') });
    }
    if (ui.compareGroup && [...ui.sessions.values()].some((x) => x.compare && x.compare.group === ui.compareGroup)) c.push({ label: 'Judge the compared attempts', run: () => openCompare(ui.compareGroup).then(runJudge) });
    return c;
  };

  /* ---------- wiring ---------- */
  function bind() {
    // Preview: screenshot button.
    $('pvReload').insertAdjacentHTML('beforebegin', '<button class="icon-btn" id="pvShot" title="Screenshot this page for Claude">📷</button>');
    $('pvShot').onclick = openShot;
    $('shotSend').onclick = () => takeShot(true);
    $('shotKeep').onclick = () => takeShot(false);
    $('shotAuto').onchange = saveAutoShot;
    $('shotAutoSend').onchange = () => $('shotAuto').checked && saveAutoShot();
    // Dictation.
    $('later').insertAdjacentHTML('beforebegin', '<button class="compact" id="micBtn" title="Dictate (speak; press again to stop)">🎤</button>');
    $('micBtn').hidden = !SR;
    $('micBtn').onclick = toggleMic;
    // Sending ends the dictation: what was said so far went with the message.
    $('send').addEventListener('click', () => f5.rec && f5.rec.stop(), true);
    // Compare: tries and the judge.
    $('cmpGo').onclick = startCompare5;
    $('compareBody').addEventListener('click', (e) => {
      if (e.target.closest('[data-cmp-judge]')) runJudge();
    });
    $('compareDialog').addEventListener('close', () => clearTimeout(f5.judgeTimer));
    // Review dialog: comments.
    $('reviewBody').addEventListener('click', (e) => {
      if (e.target.closest('[data-rv-viewed]')) return toggleViewed();
      const s = ui.sessions.get(rv.session);
      if (!live(s)) return;
      if (e.target.closest('[data-dn-save]')) return saveComment(e.target.closest('.dn-form'));
      if (e.target.closest('[data-dn-cancel]')) return e.target.closest('.dn-form').remove();
      const rm = e.target.closest('[data-dn-rm]');
      if (rm)
        return dnAct({ action: 'remove', id: rm.dataset.dnRm }).then((r) => {
          if (!r) return; // not removed: keep showing it
          s.diffNotes = (s.diffNotes || []).filter((n) => n.id !== rm.dataset.dnRm);
          renderReview();
        });
      const ed = e.target.closest('[data-dn-edit]');
      if (ed) {
        const n = (s.diffNotes || []).find((x) => x.id === ed.dataset.dnEdit);
        const text = n && prompt('Edit the comment', n.text);
        if (text && text.trim())
          dnAct({ action: 'edit', id: n.id, text }).then((r) => {
            if (r) n.text = r.note.text;
            renderReview();
          });
        return;
      }
      if (e.target.closest('.dn, .dn-form')) return;
      const sp = e.target.closest('[data-dn]');
      if (sp && !window.getSelection().toString()) commentForm(sp);
    });
    $('reviewDialog').addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || !rv.data) return;
      if (e.target.closest('input, textarea, select, button, [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (k === 'v') toggleViewed();
      else if (k === 'n') nextUnviewed();
      else return;
      e.preventDefault();
    });
    $('reviewBody').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.closest('.dn-form')) {
        e.preventDefault();
        saveComment(e.target.closest('.dn-form'));
      }
      if (e.key === 'Escape' && e.target.closest('.dn-form')) {
        e.stopPropagation();
        e.preventDefault();
        e.target.closest('.dn-form').remove();
      }
    });
    $('reviewHead').addEventListener('click', async (e) => {
      if (e.target.closest('[data-rv-next]')) return nextUnviewed();
      const s = ui.sessions.get(rv.session);
      if (!s) return;
      if (e.target.closest('[data-dn-send]')) {
        const r = await dnAct({ action: 'send' });
        if (r) {
          s.diffNotes = [];
          $('reviewDialog').close();
        }
      } else if (e.target.closest('[data-dn-clear]') && confirm('Remove every comment?')) {
        if (!(await dnAct({ action: 'clear' }))) return;
        s.diffNotes = [];
        renderReview();
      }
    });
    // Playbooks.
    $('pbSel').onchange = () => renderBooks();
    $('pbNew').onclick = () => renderBooks('new');
    $('pbEditBtn').onclick = () => renderBooks($('pbSel').value);
    $('pbDelete').onclick = async () => {
      const b = f5.books.find((x) => x.id === $('pbSel').value);
      if (!b || !confirm(`Delete the playbook “${b.name}”?`)) return;
      try {
        await api(`playbooks/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
        await loadBooks();
        renderBooks();
      } catch (x) {
        $('pbError').textContent = x.message;
      }
    };
    $('pbHere').onclick = () => runBook('here');
    $('pbNewChat').onclick = () => runBook('new');
    $('pbSave').onclick = saveBook;
    $('pbCancel').onclick = () => {
      f5.editing = null;
      renderBooks();
    };
    $('pbAddStep').onclick = () => {
      readEditor();
      if (f5.editing.steps.length >= 12) return toast('At most 12 steps');
      f5.editing.steps.push({ kind: 'message', when: 'turn', text: '' });
      renderEditor();
    };
    $('pbEditSteps').addEventListener('click', (e) => {
      const row = e.target.closest('.pb-step');
      if (!row) return;
      const i = Number(row.dataset.i);
      if (e.target.closest('[data-pb-rm]')) {
        readEditor();
        f5.editing.steps.splice(i, 1);
        renderEditor();
      } else if (e.target.closest('[data-pb-up]') && i) {
        readEditor();
        const st = f5.editing.steps;
        [st[i - 1], st[i]] = [st[i], st[i - 1]];
        renderEditor();
      }
    });
    $('pbEditSteps').addEventListener('change', (e) => {
      if (e.target.dataset.k === 'kind') {
        readEditor();
        renderEditor();
      }
    });
    // New chat: start after another chat, or with a playbook.
    $('newBtn') && $('newBtn').addEventListener('click', () => setTimeout(fillAfter, 0));
    new MutationObserver(() => $('newDialog').open && fillAfter()).observe($('newDialog'), { attributes: true, attributeFilter: ['open'] });
    $('ncAfter').onchange = () => ($('ncAfterWhen').hidden = !$('ncAfter').value);
    // Split.
    $('spGo').onclick = startSplit;
    // Banner.
    $('f5bar').addEventListener('click', (e) => {
      const b = e.target.closest('[data-f5]');
      const s = active();
      if (!b || !s) return;
      const k = b.dataset.f5;
      if (k === 'wait-start') waitAct(s, 'start');
      else if (k === 'wait-cancel') waitAct(s, 'cancel');
      else if (k === 'split-undo') splitAct(s, 'undo');
      else if (k === 'split-dismiss') splitAct(s, 'dismiss');
    });
    // Report.
    $('rpDays').onchange = loadReport;
    // Rules.
    $('ruBody').addEventListener('click', (e) => {
      const b = e.target.closest('[data-ru]');
      if (b) ruleAct(b.closest('.ru'), b.dataset.ru);
    });
    // Share.
    $('chatHead').addEventListener('click', (e) => {
      const s = active();
      if (s && e.target.closest('#shareBtn')) openShare(s);
    });
    $('shGo').onclick = createShare;
    $('shCopy').onclick = async () => {
      try {
        await navigator.clipboard.writeText($('shUrl').value);
        toast('Copied');
      } catch {
        $('shUrl').select();
        document.execCommand('copy');
      }
    };
    $('shList').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-sh-revoke]');
      if (!b) return;
      try {
        b.disabled = true;
        await api(`sessions/${b.dataset.shSid}/share`, { body: { action: 'revoke', id: b.dataset.shRevoke } });
        listShares();
      } catch (x) {
        b.disabled = false;
        toast(x.message);
      }
    });
  }
  bind();
})();
