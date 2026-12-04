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
  let fresh = false;
  try {
    state = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    state = { nextNumber: 1, sessions: [] };
    fresh = true;
  }
  // Seed a fresh list in demo mode; drop demo chats left from an earlier run once it is off.
  if (applyDemo().changed || fresh) save(true);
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

// Demo data exists only while demo mode is on. A fresh install starts empty unless it starts in
// demo mode (--demo, DEMO=1 or the Settings switch), which seeds the sample chats and repositories
// into an empty list; NO_SEED=1 never seeds. With demo mode off, the sample chats, the sample
// repositories behind "Shipped" and their tabs are removed. Chats you made are never touched.
// Returns { seeded, removed, changed }: removed lists the ids of the chats it took out.
function applyDemo() {
  const removed = [];
  if (config.get('demo')) {
    if (process.env.NO_SEED || state.sessions.length) return { seeded: false, removed, changed: false };
    const seed = seedState();
    Object.assign(state, seed, { nextNumber: Math.max(state.nextNumber || 1, seed.nextNumber) });
    return { seeded: true, removed, changed: true };
  }
  for (const s of state.sessions) if (s.demo) removed.push(s.id);
  if (removed.length) {
    const gone = new Set(removed);
    state.sessions = state.sessions.filter((s) => !gone.has(s.id));
    if (Array.isArray(state.openTabs)) state.openTabs = state.openTabs.filter((id) => !gone.has(id));
    if (gone.has(state.activeTab)) state.activeTab = (state.openTabs || [])[0] || null;
  }
  const hadRepos = !!state.repos;
  delete state.repos; // only the demo ever stores repositories; live ones come from git
  return { seeded: false, removed, changed: hadRepos || removed.length > 0 };
}

// After the demo setting changes while the server runs.
function syncDemo() {
  load();
  const r = applyDemo();
  if (r.changed) save(true);
  return r;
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

module.exports = { load, save, sessions, get, create, update, remove, syncDemo };
