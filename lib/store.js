'use strict';
// JSON-file persistence for sessions. Everything lives in data/state.json.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { seedState } = require('./seed');
const config = require('./config');

const DATA_DIR = require('./platform').dataDir();
const FILE = path.join(DATA_DIR, 'state.json');

let state = null;
let saveTimer = null;

function load() {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    state = process.env.NO_SEED ? { nextNumber: 1, sessions: [] } : seedState();
    save(true);
  }
  // A server restart ends any turn that was running.
  for (const s of state.sessions) {
    // Setup and checks do not survive a restart.
    if (s.setup && s.setup.state === 'running') {
      s.setup.state = 'failed';
      s.setup.error = 'Interrupted by a server restart';
      s.status = 'waiting';
    }
    if (s.checks && s.checks.state === 'running') {
      s.checks.state = 'stale';
      s.checks.queued = false;
    }
    if (s.review && s.review.state === 'running') Object.assign(s.review, { state: 'error', error: 'Interrupted by a server restart' });
    if (s.status === 'working') s.status = 'ready';
    if (s.insightsState === 'mining') s.insightsState = 'ready';
    s.needsApproval = 0;
    for (const t of s.transcript) {
      if (t.kind === 'suggestion' && t.state === 'accepting') t.state = 'open';
      if (t.kind === 'approval' && t.state === 'pending') t.state = 'expired';
      if (t.live) delete t.live;
      if (t.kind === 'agent' && t.status === 'running') t.status = 'stopped';
    }
    if (Array.isArray(s.todos)) s.todos = s.todos.filter((x) => x && !x.toolUseId);
  }
  return state;
}

function save(now = false) {
  clearTimeout(saveTimer);
  const write = () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
    fs.renameSync(tmp, FILE);
  };
  if (now) write();
  else saveTimer = setTimeout(write, 250);
}

function sessions() {
  return load().sessions;
}

function get(id) {
  return sessions().find((s) => s.id === id);
}

function create({ title, repo, cwd, icon, pinned, parentId } = {}) {
  const st = load();
  const number = st.nextNumber++;
  const now = Date.now();
  const s = {
    id: crypto.randomUUID(),
    number,
    title: title || 'New chat',
    repo: repo || path.basename(cwd || config.get('defaultCwd') || process.cwd()),
    cwd: cwd || config.get('defaultCwd') || process.cwd(),
    icon: icon || '💬',
    pinned: !!pinned,
    parentId: parentId || null,
    status: 'ready',
    questions: 0,
    createdAt: now,
    lastActivity: now,
    claudeSessionId: null,
    model: null,
    context: { used: 0, total: 1_000_000, cacheReused: 0, fresh: 0, out: 0 },
    transcript: [],
    insights: [],
    choice: null,
  };
  st.sessions.push(s);
  save();
  return s;
}

function update(id, patch) {
  const s = get(id);
  if (!s) return null;
  Object.assign(s, patch);
  save();
  return s;
}

function remove(id) {
  const st = load();
  const s = get(id);
  if (s) {
    // A fork shares its original's images: keep any that another chat still shows.
    const kept = new Set(st.sessions.filter((o) => o.id !== id).flatMap((o) => o.transcript.flatMap((t) => (t.images || []).map((im) => im.id))));
    require('./uploads').removeAll(s.transcript.flatMap((t) => t.images || []).filter((im) => !kept.has(im.id)));
  }
  st.sessions = st.sessions.filter((s) => s.id !== id);
  save();
}

module.exports = { load, save, sessions, get, create, update, remove };
