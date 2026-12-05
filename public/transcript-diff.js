// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Incremental transcript rendering. Pure helpers with no DOM: the page renders each transcript
// item to an HTML string, and these work out the smallest set of changes between two renders so
// only the items that changed are touched. Long chats also show only the newest items.
(function (root) {
  // How many of the newest items a long chat shows before "Show earlier" is needed, and how many
  // more each press reveals.
  const WINDOW = 200;
  const STEP = 200;

  // A stable key: the item's own id when it has one (approval and suggestion cards), otherwise
  // its position, because a transcript only grows at the end. A changed item at the same
  // position is picked up by the html comparison, not the key.
  function keyOf(t, i) {
    return t && typeof t.id === 'string' && t.id ? `id:${t.id}` : `i:${i}`;
  }

  // First transcript index to render, given how many items there are and how many extra
  // "Show earlier" steps have been taken. Never negative, never beyond the end.
  function windowStart(total, extra) {
    const shown = WINDOW + Math.max(0, Number(extra) || 0);
    return Math.max(0, total - shown);
  }

  // The `extra` needed so that item `index` is shown.
  function extraToShow(total, index) {
    if (!(index >= 0) || index >= total) return 0;
    const need = total - index; // items from `index` to the end
    return Math.max(0, need - WINDOW);
  }

  // Changes that turn `prev` into `next`. Both are arrays of { key, html }; keys are unique.
  // The result is a list of operations to apply in order, each against the list as left by the
  // one before it:
  //   { op: 'remove', key }
  //   { op: 'update', key, html }            same place, new html
  //   { op: 'insert', key, html, before }    `before` is a key already in the list, or null for the end
  //   { op: 'move', key, before }
  function diff(prev, next) {
    const ops = [];
    const nextKeys = new Set(next.map((e) => e.key));
    const html = new Map(prev.map((e) => [e.key, e.html]));
    let list = [];
    for (const e of prev) {
      if (nextKeys.has(e.key)) list.push(e.key);
      else ops.push({ op: 'remove', key: e.key });
    }
    // Every key in `list` is also in `next`; walk `next` in order, keeping `list` in step.
    for (let n = 0; n < next.length; n++) {
      const e = next[n];
      const here = list[n];
      if (here === e.key) {
        if (html.get(e.key) !== e.html) ops.push({ op: 'update', key: e.key, html: e.html });
        continue;
      }
      const before = here === undefined ? null : here;
      if (html.has(e.key)) {
        const from = list.indexOf(e.key);
        list.splice(from, 1);
        list.splice(n, 0, e.key);
        ops.push({ op: 'move', key: e.key, before });
        if (html.get(e.key) !== e.html) ops.push({ op: 'update', key: e.key, html: e.html });
      } else {
        list.splice(n, 0, e.key);
        ops.push({ op: 'insert', key: e.key, html: e.html, before });
      }
    }
    return ops;
  }

  // Apply ops to an array of { key, html } and return the new array. The page applies the same
  // ops to the DOM; tests use this to check that diff(prev, next) really produces next.
  function apply(prev, ops) {
    const list = prev.map((e) => ({ ...e }));
    const at = (key) => (key === null ? list.length : list.findIndex((e) => e.key === key));
    for (const o of ops) {
      if (o.op === 'remove') list.splice(at(o.key), 1);
      else if (o.op === 'update') list[at(o.key)].html = o.html;
      else if (o.op === 'insert') list.splice(at(o.before), 0, { key: o.key, html: o.html });
      else if (o.op === 'move') {
        const [e] = list.splice(at(o.key), 1);
        list.splice(at(o.before), 0, e);
      }
    }
    return list;
  }

  const api = { WINDOW, STEP, keyOf, windowStart, extraToShow, diff, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TranscriptDiff = api;
})(typeof window !== 'undefined' ? window : globalThis);
