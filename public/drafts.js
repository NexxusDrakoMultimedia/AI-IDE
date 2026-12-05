// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Per-chat composer drafts, kept in localStorage (this browser only), keyed by chat id.
// Draft text is untrusted: it is only ever read and written as plain text.
(function (root) {
  const PREFIX = 'draft:';
  function make(storage) {
    const safe = (fn, fallback) => {
      try {
        return fn();
      } catch {
        return fallback; // storage can be full or blocked; a draft is never worth an error
      }
    };
    return {
      get: (id) => safe(() => storage.getItem(PREFIX + id) || '', ''),
      set(id, text) {
        if (!id) return;
        if (typeof text === 'string' && text.trim()) safe(() => storage.setItem(PREFIX + id, text));
        else safe(() => storage.removeItem(PREFIX + id));
      },
      remove: (id) => safe(() => storage.removeItem(PREFIX + id)),
      // Drop drafts whose chat no longer exists. `ids` is a Set of live chat ids.
      prune(ids) {
        safe(() => {
          const stale = [];
          for (let i = 0; i < storage.length; i++) {
            const k = storage.key(i);
            if (k && k.startsWith(PREFIX) && !ids.has(k.slice(PREFIX.length))) stale.push(k);
          }
          stale.forEach((k) => storage.removeItem(k));
        });
      },
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { make };
  else root.Drafts = make(root.localStorage);
})(typeof window !== 'undefined' ? window : globalThis);
