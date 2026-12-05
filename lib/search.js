// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Search across every chat, archived ones included: what you said, what Claude said, tool
// output (step lines and diffs) and notes. A hit carries a short snippet and the character
// ranges to highlight, never HTML, plus the chat id and the message id (its position in the
// chat's transcript, which the page uses to scroll to it). Text goes through the secret
// scanner's redaction before it is matched, so a snippet can never show a credential.

const secrets = require('./secrets');

const MAX_QUERY = 200;
const MAX_TERMS = 8;
const MAX_TEXT = 20000; // characters of one message that are searched
const SNIPPET = 160;
const WEIGHT = { user: 3, assistant: 2.5, note: 1.5, steps: 1, diff: 1 };

const norm = (s) => String(s).toLowerCase();

function terms(q) {
  const seen = new Set();
  for (const w of String(q || '').slice(0, MAX_QUERY).split(/\s+/)) {
    const t = norm(w.trim());
    if (t) seen.add(t);
  }
  return [...seen].slice(0, MAX_TERMS);
}

// The searchable pieces of one transcript item: [{ kind, text }].
function texts(t) {
  switch (t && t.kind) {
    case 'user':
    case 'assistant':
    case 'note':
      return t.text ? [{ kind: t.kind, text: String(t.text) }] : [];
    case 'steps':
      return Array.isArray(t.items) ? [{ kind: 'steps', text: t.items.map(String).join('\n') }] : [];
    case 'diff':
      return Array.isArray(t.lines) ? [{ kind: 'diff', text: [t.file, ...t.lines.map((l) => `${l.sign || ''} ${l.text || ''}`)].join('\n') }] : [];
    default:
      return [];
  }
}

// Where each term occurs in lower-cased text: merged, sorted [start, end] pairs.
function occurrences(lower, ts) {
  const spans = [];
  for (const t of ts) {
    let at = lower.indexOf(t);
    while (at !== -1 && spans.length < 500) {
      spans.push([at, at + t.length]);
      at = lower.indexOf(t, at + t.length);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
    else merged.push([sp[0], sp[1]]);
  }
  return merged;
}

// A window of text around the first hit, with the highlight ranges moved to fit it.
function snippet(text, merged) {
  const first = merged[0];
  let start = Math.max(0, first[0] - Math.floor(SNIPPET / 3));
  let end = Math.min(text.length, start + SNIPPET);
  start = Math.max(0, Math.min(start, end - SNIPPET));
  // Do not cut a surrogate pair in half.
  if (start > 0 && /[\udc00-\udfff]/.test(text[start])) start++;
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
  const slice = text.slice(start, end);
  const lead = start > 0 ? '…' : '';
  const flat = lead + slice.replace(/\s/g, (c) => (c === ' ' ? c : ' ')) + (end < text.length ? '…' : '');
  const shift = lead.length - start;
  const ranges = merged.filter(([a, b]) => a < end && b > start).map(([a, b]) => [Math.max(a, start) + shift, Math.min(b, end) + shift]);
  return { snippet: flat, ranges };
}

// sessions: store.sessions(). Options: limit (default 30, at most 100), archived (default true).
function search(sessions, query, { limit = 30, archived = true } = {}) {
  const ts = terms(query);
  const max = Math.max(1, Math.min(100, Number(limit) || 30));
  if (!ts.length) return { query: String(query || ''), terms: [], total: 0, truncated: false, results: [] };
  const now = Date.now();
  const hits = [];
  for (const s of sessions) {
    if (!archived && s.archived) continue;
    const list = Array.isArray(s.transcript) ? s.transcript : [];
    const titleLower = norm(s.title || '');
    const titleBonus = ts.every((t) => titleLower.includes(t)) ? 2 : 0;
    for (let i = 0; i < list.length; i++) {
      for (const part of texts(list[i])) {
        const text = secrets.redact(part.text.slice(0, MAX_TEXT));
        const lower = norm(text);
        if (!ts.every((t) => lower.includes(t))) continue;
        const merged = occurrences(lower, ts);
        const phrase = ts.length > 1 && lower.includes(ts.join(' ')) ? 2 : 0;
        const whole = merged.filter(([a, b]) => !/[\p{L}\p{N}]/u.test(lower[a - 1] || ' ') && !/[\p{L}\p{N}]/u.test(lower[b] || ' ')).length;
        const ageDays = Math.max(0, (now - (list[i].at || s.lastActivity || now)) / 86400000);
        const score = (WEIGHT[part.kind] || 1) + phrase + titleBonus + Math.min(2, whole * 0.25) + 1 / (1 + ageDays / 7);
        hits.push({
          chatId: s.id,
          number: s.number,
          title: s.title,
          repo: s.repo,
          archived: !!s.archived,
          msgId: i,
          kind: part.kind,
          at: list[i].at || null,
          score: Math.round(score * 100) / 100,
          ...snippet(text, merged),
        });
      }
    }
  }
  hits.sort((a, b) => b.score - a.score || (b.at || 0) - (a.at || 0) || a.number - b.number || a.msgId - b.msgId);
  return { query: String(query).slice(0, MAX_QUERY), terms: ts, total: hits.length, truncated: hits.length > max, results: hits.slice(0, max) };
}

module.exports = { search, terms };
