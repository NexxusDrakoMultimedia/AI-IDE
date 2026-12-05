'use strict';
// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
// JSON-file persistence for sessions. Everything lives in data/state.json.
// Rolling copies of it are kept in data/backups/. A state.json that fails to parse is moved aside
// (data/state.corrupt-*.json, bytes untouched) and the newest valid backup is loaded instead.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { seedState } = require('./seed');
const config = require('./config');

const DATA_DIR = require('./platform').dataDir();
const FILE = path.join(DATA_DIR, 'state.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const KEEP_BACKUPS = 10; // rolling copies kept
const KEEP_QUARANTINED = 10; // unreadable files kept
let backupEveryMs = 10 * 60 * 1000; // a save makes a copy of the previous file when the newest copy is older than this

let state = null;
let saveTimer = null;
let lastBackupAt = null;
let notice = null; // { kind, message, at } about a recovery; shown in Settings until dismissed

const validState = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.sessions);
const stamp = (t = Date.now()) => new Date(t).toISOString().replace(/[-:.]/g, '');

function readValid(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return validState(v) ? v : null;
  } catch {
    return null;
  }
}

function listDir(dir, re) {
  try {
    return fs.readdirSync(dir).filter((n) => re.test(n)).sort().reverse(); // names sort by time, newest first
  } catch {
    return [];
  }
}
const BACKUP_RE = /^state-\d{8}T\d{9}Z(-[a-z-]+)?(-\d+)?\.json$/;
const CORRUPT_RE = /^state\.corrupt-\d{8}T\d{9}Z(-\d+)?\.json$/;

// Copy the file on disk into backups/ under a name that sorts by time; never overwrites a copy.
function backupFile(label = '') {
  if (!fs.existsSync(FILE)) return null;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const base = `state-${stamp()}${label ? '-' + label : ''}`;
  let name = `${base}.json`;
  for (let i = 1; fs.existsSync(path.join(BACKUP_DIR, name)); i++) name = `${base}-${i}.json`;
  fs.copyFileSync(FILE, path.join(BACKUP_DIR, name), fs.constants.COPYFILE_EXCL);
  lastBackupAt = Date.now();
  for (const old of listDir(BACKUP_DIR, BACKUP_RE).slice(KEEP_BACKUPS)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch {}
  }
  return name;
}

function backupIfDue() {
  if (lastBackupAt === null) {
    const newest = listDir(BACKUP_DIR, BACKUP_RE)[0];
    try { lastBackupAt = newest ? fs.statSync(path.join(BACKUP_DIR, newest)).mtimeMs : 0; } catch { lastBackupAt = 0; }
  }
  if (Date.now() - lastBackupAt >= backupEveryMs) backupFile();
}

// Move an unreadable state.json aside, keeping its bytes.
function quarantine() {
  const base = `state.corrupt-${stamp()}`;
  let name = `${base}.json`;
  for (let i = 1; fs.existsSync(path.join(DATA_DIR, name)); i++) name = `${base}-${i}.json`;
  try {
    fs.renameSync(FILE, path.join(DATA_DIR, name));
  } catch (e) {
    // A locked or read-only file cannot be moved; keep a copy of its bytes instead.
    fs.copyFileSync(FILE, path.join(DATA_DIR, name), fs.constants.COPYFILE_EXCL);
  }
  for (const old of listDir(DATA_DIR, CORRUPT_RE).slice(KEEP_QUARANTINED)) {
    try { fs.unlinkSync(path.join(DATA_DIR, old)); } catch {}
  }
  return name;
}

let unkept = false; // state.json is unreadable and could not be moved or copied: do not overwrite it
function load() {
  if (state) return state;
  let fresh = false;
  if (!fs.existsSync(FILE)) {
    state = { nextNumber: 1, sessions: [] };
    fresh = true;
  } else if ((state = readValid(FILE))) {
    try { backupIfDue(); } catch {}
  } else {
    // Unreadable: keep the bytes, then recover from the newest backup that parses.
    let moved = null;
    try { moved = quarantine(); } catch {}
    // Its bytes could not be kept at all: do not write over them. The chats run from memory.
    if (!moved) unkept = true;
    const from = listDir(BACKUP_DIR, BACKUP_RE).find((n) => readValid(path.join(BACKUP_DIR, n)));
    state = from ? readValid(path.join(BACKUP_DIR, from)) : { nextNumber: 1, sessions: [] };
    fresh = !unkept; // write state.json again, unless that would lose the unreadable bytes
    notice = {
      kind: from ? 'recovered' : 'reset',
      at: Date.now(),
      message: `state.json could not be read. ${moved ? `It was kept as ${moved}. ` : 'It could not be kept aside, so it has been left as it is and changes will not be saved until it is fixed or removed. '}${from ? `Your chats were restored from the backup ${from}; anything after that backup is missing.` : 'No usable backup was found, so the list of chats started empty.'}`,
    };
    console.error(`[store] ${notice.message}`);
  }
  normalize();
  // Seed a fresh list in demo mode; drop demo chats left from an earlier run once it is off.
  if (applyDemo().changed || fresh) save(true);
  return state;
}

function normalize() {
  if (!Array.isArray(state.sessions)) state.sessions = [];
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
    if (unkept) return; // never overwrite an unreadable state.json that could not be kept aside
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try { backupIfDue(); } catch {} // a failed copy must not stop the save
    const tmp = FILE + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(state, null, 1));
      fs.fsyncSync(fd); // on disk before the rename, so a crash leaves the old or the new file whole
    } finally {
      fs.closeSync(fd);
    }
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

const meta = (dir, name) => {
  try {
    const st = fs.statSync(path.join(dir, name));
    return { name, size: st.size, mtime: st.mtimeMs };
  } catch {
    return null;
  }
};

// What Settings shows: the rolling backups (newest first), unreadable files kept aside and any notice.
function backups() {
  return {
    backups: listDir(BACKUP_DIR, BACKUP_RE).map((n) => meta(BACKUP_DIR, n)).filter(Boolean).map((b) => ({ ...b, sessions: (readValid(path.join(BACKUP_DIR, b.name)) || { sessions: null }).sessions?.length ?? null })),
    quarantined: listDir(DATA_DIR, CORRUPT_RE).map((n) => meta(DATA_DIR, n)).filter(Boolean),
    notice,
    keep: KEEP_BACKUPS,
  };
}

function dismissNotice() {
  notice = null;
}

// Make a backup now (Settings button). Returns its name.
function backupNow() {
  load();
  save(true);
  return backupFile('manual');
}

// Replace everything with a backup. The current file is backed up first, so this can be undone by
// restoring that copy. Refuses while a turn runs, because a restart-style reset would cut it off.
function restore(name) {
  load();
  if (!BACKUP_RE.test(String(name))) throw new Error('That is not a backup name');
  const file = path.join(BACKUP_DIR, name);
  const next = readValid(file);
  if (!next) throw new Error('That backup is missing or cannot be read');
  if (state.sessions.some((s) => s.status === 'working')) throw new Error('A chat is still running. Stop it or wait for it to finish, then restore.');
  save(true); // flush pending changes so the copy is complete
  const before = backupFile('before-restore');
  state = next;
  unkept = false; // replacing the file is what you asked for
  normalize();
  save(true);
  notice = null;
  return { restored: name, backedUpAs: before };
}

// For tests.
function _reset(opts = {}) {
  clearTimeout(saveTimer);
  state = null;
  notice = null;
  unkept = false;
  lastBackupAt = null;
  if (opts.backupEveryMs !== undefined) backupEveryMs = opts.backupEveryMs;
}

module.exports = { load, save, sessions, get, create, update, remove, syncDemo, backups, backupNow, restore, dismissNotice, FILE, BACKUP_DIR, _reset };
