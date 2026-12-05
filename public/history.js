// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Recall earlier prompts in the composer with Up/Down. The prompts come from the open chat's
// transcript, so nothing is stored. Text is untrusted and only ever handled as plain text.
// The per-chat drafts (drafts.js) are separate: the draft you were typing is kept here for the
// walk and handed back when you move past the newest prompt.
(function (root) {
  // Earlier prompts typed by the user, oldest first. Mid-turn steering notes and blanks are
  // skipped, and so is a prompt identical to the one just before it.
  function prompts(transcript) {
    const out = [];
    for (const t of Array.isArray(transcript) ? transcript : []) {
      if (!t || t.kind !== 'user' || t.steer || typeof t.text !== 'string' || !t.text.trim()) continue;
      if (out[out.length - 1] !== t.text) out.push(t.text);
    }
    return out;
  }
  // The caret sits on the first line (no line break before it) / last line (none after it),
  // with nothing selected. Up and Down only recall from there, so they still move the caret
  // inside a multi-line message.
  function onFirstLine(value, start, end) {
    return start === end && !String(value).slice(0, start).includes('\n');
  }
  function onLastLine(value, start, end) {
    return start === end && !String(value).slice(end).includes('\n');
  }
  function fresh() {
    return { index: null, draft: '', shown: null };
  }
  // One Up (dir -1) or Down (dir 1). `list` is prompts(); `value` is the box now.
  // Returns { value, state }, or null when the key should do its normal job.
  function step(state, list, dir, value) {
    if (!list.length) return null;
    let st = state || fresh();
    // The box was edited since the last recall: that is a new draft, so start the walk again.
    if (st.index !== null && value !== st.shown) st = fresh();
    if (st.index === null) {
      if (dir > 0) return null; // nothing newer than the draft
      const index = list.length - 1;
      return { value: list[index], state: { index, draft: value, shown: list[index] } };
    }
    const index = st.index + dir;
    if (index < 0) return { value: st.shown, state: st }; // already at the oldest
    if (index >= list.length) return { value: st.draft, state: fresh() }; // back to the draft
    return { value: list[index], state: { index, draft: st.draft, shown: list[index] } };
  }
  // Whether Up/Down may recall a prompt for this key press. They never do while another popup
  // (the slash menu) is using the arrow keys, or for a modified or already handled key.
  function recallAllowed(e, popupOpen) {
    if (popupOpen || !e || e.defaultPrevented || e.isComposing || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
    return e.key === 'ArrowUp' || e.key === 'ArrowDown';
  }
  // The box after a resend, in the chat it was sent from. A failed send puts the prompt back in
  // the box; that prompt is already in the history, so it is dropped and the draft stays exactly
  // as it was. Anything else the box holds (text typed meanwhile) is kept, with the draft after.
  function afterResend(current, prompt, draft) {
    const now = String(current || '');
    const left = now.trim() === String(prompt).trim() ? '' : now;
    return left ? (draft ? `${left}\n\n${draft}` : left) : draft;
  }
  const api = { prompts, onFirstLine, onLastLine, fresh, step, recallAllowed, afterResend };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PromptHistory = api;
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof document !== 'undefined') {
  (function () {
    let walk = { id: null, st: PromptHistory.fresh() };
    const box = () => document.getElementById('input');
    const sessionList = () => {
      const s = ui.sessions.get(ui.active);
      return s ? PromptHistory.prompts(s.transcript) : [];
    };
    document.addEventListener('DOMContentLoaded', () => {
      box().addEventListener('keydown', (e) => {
        // This listener runs before the slash menu's, so it must check the menu itself.
        if (!PromptHistory.recallAllowed(e, typeof slash !== 'undefined' && slash.open)) return;
        const el = box();
        const up = e.key === 'ArrowUp';
        const edge = up ? PromptHistory.onFirstLine : PromptHistory.onLastLine;
        if (!edge(el.value, el.selectionStart, el.selectionEnd)) return;
        if (walk.id !== ui.active) walk = { id: ui.active, st: PromptHistory.fresh() };
        const r = PromptHistory.step(walk.st, sessionList(), up ? -1 : 1, el.value);
        if (!r) return;
        e.preventDefault();
        walk.st = r.state;
        el.value = r.value;
        el.setSelectionRange(r.value.length, r.value.length);
        el.dispatchEvent(new Event('input')); // resize and update the send button, like typing
      });
    });
    // Send the chat's last prompt again, leaving the half-written message and attachments alone.
    window.resendLast = async function () {
      const list = sessionList();
      if (!list.length) return toast('Nothing to resend yet');
      const el = box();
      const keep = el.value;
      const keepAtts = ui.attachments;
      const sid = ui.active;
      ui.attachments = [];
      const prompt = list[list.length - 1];
      el.value = prompt;
      try {
        await send();
      } finally {
        if (ui.active === sid) {
          // Same chat: put the draft back, after anything typed during the request. If the send
          // failed, the prompt it restored is dropped (it is still in the history on Up).
          el.value = PromptHistory.afterResend(el.value, prompt, keep);
          ui.attachments = [...ui.attachments, ...keepAtts];
          renderAttachments();
          el.dispatchEvent(new Event('input'));
        } else {
          // Moved to another chat meanwhile: the draft goes back to its own chat.
          if (keep) {
            const kept = Drafts.get(sid);
            Drafts.set(sid, kept ? `${keep}\n\n${kept}` : keep);
          }
          keepAtts.forEach((a) => URL.revokeObjectURL(a.url));
        }
      }
    };
  })();
}
