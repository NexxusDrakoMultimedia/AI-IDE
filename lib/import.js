'use strict';
// Bring chats you had in the Claude Code CLI into the IDE. The CLI keeps each conversation
// as JSON lines under ~/.claude/projects/<folder>/<session id>.jsonl; importing one makes an
// IDE chat that resumes the same Claude session, so you carry on where you left off.

const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./store');
const P = require('./parse');

function projectsDir() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEAD_BYTES = 512 * 1024;
const MAX_BYTES = 80 * 1024 * 1024;

function readHead(file, n = HEAD_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const len = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, len).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {} // a cut-off last line, or a format change
  }
  return out;
}

// The text you typed, or null for tool results, slash-command wrappers and other plumbing.
function typedText(ev) {
  if (ev.type !== 'user' || ev.isMeta || ev.isSidechain || ev.isCompactSummary || ev.isVisibleInTranscriptOnly || !ev.message) return null;
  const c = ev.message.content;
  let text = typeof c === 'string' ? c : Array.isArray(c) && !c.some((b) => b.type === 'tool_result') ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
  text = String(text || '').trim();
  if (!text || /^<(command-|local-command|system-reminder|bash-|user-memory)/.test(text) || text.startsWith('Caveat:')) return null;
  return text;
}
function images(ev) {
  const c = ev.message && ev.message.content;
  return Array.isArray(c) ? c.filter((b) => b.type === 'image').length : 0;
}

function files() {
  const dir = projectsDir();
  let projects = [];
  try {
    projects = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  const out = [];
  for (const p of projects) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, p.name));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || !ID.test(n.slice(0, -6))) continue;
      const file = path.join(dir, p.name, n);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.size > 0) out.push({ id: n.slice(0, -6), file, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Recent CLI chats: id, folder, first message, last activity, and whether it is already here.
function list({ limit = 200 } = {}) {
  const have = new Set(store.sessions().map((s) => s.claudeSessionId).filter(Boolean));
  const out = [];
  for (const f of files()) {
    if (out.length >= limit) break;
    let evs;
    try {
      evs = parseLines(readHead(f.file));
    } catch {
      continue;
    }
    const first = evs.find((e) => typedText(e));
    if (!first) continue; // nothing you typed: a background or empty session
    const withCwd = evs.find((e) => e.cwd);
    const withBranch = evs.find((e) => e.gitBranch);
    out.push({
      id: f.id,
      title: P.short(typedText(first), 90),
      cwd: withCwd ? withCwd.cwd : null,
      branch: withBranch ? withBranch.gitBranch : null,
      updatedAt: f.mtime,
      size: f.size,
      imported: have.has(f.id),
    });
  }
  return out;
}

// Rebuild the transcript the IDE shows from the CLI's log.
function transcriptOf(evs) {
  const items = [];
  let model = null;
  let usage = null;
  let first = null;
  let last = null;
  for (const ev of evs) {
    if (ev.isSidechain) continue;
    const at = Date.parse(ev.timestamp) || null;
    if (at) {
      first = first || at;
      last = at;
    }
    const text = typedText(ev);
    if (text !== null) {
      const n = images(ev);
      items.push({ kind: 'user', text: n ? `${text}\n[${n} image${n === 1 ? '' : 's'} in the original chat]` : text, at, done: true });
      continue;
    }
    if (ev.type !== 'assistant' || !ev.message) continue;
    model = ev.message.model || model;
    usage = ev.message.usage || usage;
    for (const b of ev.message.content || []) {
      if (b.type === 'text' && b.text && b.text.trim()) items.push({ kind: 'assistant', text: b.text, at });
      else if (b.type === 'tool_use') {
        const prev = items[items.length - 1];
        const verb = P.toolVerb(b.name);
        const line = P.describeTool(b.name, b.input || {});
        if (prev && prev.kind === 'steps') {
          prev.items.push(line);
          prev.verbs.push(verb);
          prev.label = P.groupLabel(prev.verbs);
        } else items.push({ kind: 'steps', label: verb, verbs: [verb], items: [line], at });
      }
    }
  }
  return { items, model, usage, first, last };
}

function importOne(id) {
  if (!ID.test(String(id))) throw new Error('Not a Claude Code session id');
  const existing = store.sessions().find((s) => s.claudeSessionId === id);
  if (existing) return { session: existing, existed: true };
  const f = files().find((x) => x.id === id);
  if (!f) throw new Error(`No Claude Code session ${id}`);
  if (f.size > MAX_BYTES) throw new Error(`Session ${id} is too large to import (${Math.round(f.size / 1e6)} MB)`);
  const evs = parseLines(fs.readFileSync(f.file, 'utf8'));
  const { items, model, usage, first, last } = transcriptOf(evs);
  const userTurns = items.filter((t) => t.kind === 'user');
  if (!userTurns.length) throw new Error(`Session ${id} has no messages from you`);
  const withCwd = evs.find((e) => e.cwd);
  const cwd = withCwd && fs.existsSync(withCwd.cwd) ? withCwd.cwd : undefined;
  const s = store.create({ title: P.short(userTurns[0].text, 70), cwd, icon: '⤓' });
  s.claudeSessionId = id;
  s.imported = { from: f.file, at: Date.now(), cwdMissing: !!(withCwd && !cwd) ? withCwd.cwd : null };
  s.transcript = items;
  s.model = model;
  s.createdAt = first || s.createdAt;
  s.lastActivity = last || f.mtime;
  const ctx = P.contextFromUsage(usage);
  if (ctx) s.context = { ...s.context, ...ctx };
  if (s.imported.cwdMissing) s.transcript.push({ kind: 'warning', title: 'The original folder is gone', sub: `${s.imported.cwdMissing} no longer exists, so replies run in ${s.cwd} and Claude may not find this conversation to resume it.` });
  s.transcript.push({ kind: 'note', text: `Imported from Claude Code. New messages continue the same conversation.` });
  store.save();
  return { session: s, existed: false };
}

module.exports = { list, importOne, transcriptOf, typedText, projectsDir };
