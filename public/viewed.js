// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Per-file "viewed" marks for the Review dialog. A mark is kept per chat as path -> hash of that
// file's diff, so it clears by itself when the file changes. Pure helpers: the page owns storage.
(function (root) {
  // FNV-1a over the parts of a file diff that a reviewer reads.
  function diffHash(f) {
    const parts = [f.status || '', f.oldPath || '', f.path || '', f.binary ? 'bin' : '', String(f.add), String(f.del)];
    for (const h of f.hunks || []) parts.push(h.header || '', ...(h.lines || []));
    let x = 0x811c9dc5;
    for (const ch of parts.join('\n')) {
      x ^= ch.codePointAt(0);
      x = Math.imul(x, 0x01000193) >>> 0;
    }
    return x.toString(16).padStart(8, '0');
  }
  // Marks that still match the current diff.
  const isViewed = (marks, f) => !!marks && Object.prototype.hasOwnProperty.call(marks, f.path) && marks[f.path] === diffHash(f);
  const count = (marks, files) => files.filter((f) => isViewed(marks, f)).length;
  // Toggle one file; returns a new marks object.
  function toggle(marks, f) {
    const out = { ...(marks || {}) };
    if (isViewed(out, f)) delete out[f.path];
    else out[f.path] = diffHash(f);
    return out;
  }
  // Path of the next unviewed file after `current`, wrapping round; null when all are viewed.
  function nextUnviewed(marks, files, current) {
    const i = files.findIndex((f) => f.path === current);
    for (let k = 1; k <= files.length; k++) {
      const f = files[(i + k + files.length) % files.length];
      if (!isViewed(marks, f)) return f.path;
    }
    return null;
  }
  // Keep only marks for files still in the diff, so storage does not grow without bound.
  function prune(marks, files) {
    const out = {};
    for (const f of files) if (isViewed(marks, f)) out[f.path] = marks[f.path];
    return out;
  }
  const KEY = (id) => `ide.viewed.${id}`;
  function load(store, id) {
    try {
      const v = JSON.parse(store.getItem(KEY(id)) || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  function save(store, id, marks) {
    try {
      if (Object.keys(marks).length) store.setItem(KEY(id), JSON.stringify(marks));
      else store.removeItem(KEY(id));
    } catch {}
  }
  const api = { diffHash, isViewed, count, toggle, nextUnviewed, prune, load, save, KEY };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Viewed = api;
})(typeof window !== 'undefined' ? window : globalThis);
