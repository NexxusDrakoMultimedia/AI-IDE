// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Finds worktrees and ide/* branches that no chat owns any more (a chat was deleted, state.json
// was restored from a backup, a folder was left behind) and lets you adopt, archive or delete
// them. Nothing is ever dropped silently: an archive keeps every commit (and the uncommitted
// files, as a snapshot) under a ref in refs/ide/archive/, and a delete refuses unless the
// checkout is clean and its commits are already on the base branch.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const snapshot = require('./snapshot');
const worktree = require('./worktree');
const { mainTop } = require('./repoconf');

const run = worktree.run;
const BRANCH_PREFIX = 'ide/';
const SIZE_CAP = 20_000; // entries counted before the size is reported as "at least"

const norm = (p) => {
  if (!p) return '';
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {}
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const idOf = (...parts) => crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16);
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';

// Folders of every repository some chat works in (the main checkout, once each).
async function knownRepos(sessions) {
  const seen = new Map();
  for (const s of sessions) {
    const dir = s.worktree ? s.worktree.base : s.cwd;
    if (!dir || !fs.existsSync(dir)) continue;
    const top = await mainTop(dir).catch(() => null);
    if (top && !seen.has(norm(top))) seen.set(norm(top), top);
  }
  return [...seen.values()];
}

async function worktreeEntries(top) {
  const r = await run(top, ['worktree', 'list', '--porcelain', '-z']);
  if (!r.ok) return [];
  const out = [];
  let cur = null;
  for (const f of r.out.split('\0')) {
    if (!f) {
      if (cur) out.push(cur);
      cur = null;
    } else if (f.startsWith('worktree ')) cur = { path: path.resolve(f.slice(9)) };
    else if (cur && f.startsWith('HEAD ')) cur.head = f.slice(5);
    else if (cur && f.startsWith('branch ')) cur.branch = f.slice(7).replace(/^refs\/heads\//, '');
    else if (cur && f === 'detached') cur.detached = true;
    else if (cur && f === 'bare') cur.bare = true;
    else if (cur && f.startsWith('locked')) cur.locked = true;
    else if (cur && f.startsWith('prunable')) cur.prunable = true;
  }
  if (cur) out.push(cur);
  return out;
}

// Counts bytes without blocking the server: it reads one folder at a time and gives up past SIZE_CAP entries.
async function sizeOf(dir) {
  let bytes = 0;
  let n = 0;
  const stack = [dir];
  while (stack.length && n < SIZE_CAP) {
    const d = stack.pop();
    let ents;
    try {
      ents = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (++n >= SIZE_CAP) break;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          bytes += (await fs.promises.lstat(p)).size;
        } catch {}
      }
    }
  }
  return { bytes, atLeast: n >= SIZE_CAP };
}

async function describe(top, base, item, withSize = true) {
  const ref = item.kind === 'worktree' && !item.branch ? item.head : `refs/heads/${item.branch}`;
  const last = await run(top, ['log', '-1', '--format=%H%x00%ct%x00%s', ref]);
  if (last.ok && last.out) {
    const [sha, ct, subject] = last.out.split('\0');
    item.lastCommit = { sha, at: Number(ct) * 1000, subject };
  } else item.lastCommit = null;
  item.base = base;
  item.ahead = null;
  item.behind = null;
  item.merged = false;
  if (base && item.lastCommit) {
    const c = await run(top, ['rev-list', '--left-right', '--count', `${base}...${item.lastCommit.sha}`]);
    if (c.ok) {
      const [behind, ahead] = c.out.split(/\s+/).map(Number);
      item.behind = behind;
      item.ahead = ahead;
      item.merged = ahead === 0;
    }
  }
  if (item.kind === 'worktree' && !item.missing) {
    const st = await run(item.path, ['status', '--porcelain']);
    item.dirty = st.ok ? (st.out ? st.out.split('\n').length : 0) : null;
    item.size = withSize ? await sizeOf(item.path) : null;
  } else {
    item.dirty = 0;
    item.size = null;
  }
  return item;
}

// Every worktree and ide/* branch in `repos` (default: each repository a chat works in) that no chat owns.
async function list({ repos, sessions, size = true } = {}) {
  sessions = sessions || store.sessions();
  const ownedPaths = new Set();
  const ownedBranches = new Set();
  for (const s of sessions) {
    if (s.worktree && !s.worktree.removed) {
      ownedPaths.add(norm(s.worktree.path));
      ownedBranches.add(`${norm(s.worktree.base)}\0${s.worktree.branch}`);
    }
  }
  const root = norm(path.join(config.get('dataDir'), 'worktrees'));
  const items = [];
  for (const top of repos || (await knownRepos(sessions))) {
    const headRef = await run(top, ['symbolic-ref', '-q', '--short', 'HEAD']);
    const base = headRef.ok && headRef.out ? headRef.out : null;
    const entries = await worktreeEntries(top);
    const checkedOut = new Map(); // branch -> checkout folder
    for (const e of entries) if (e.branch) checkedOut.set(e.branch, e.path);
    for (const e of entries.slice(1)) {
      if (e.bare || ownedPaths.has(norm(e.path))) continue;
      // Only ones this IDE would have made: its folder, or an ide/ branch.
      const ours = (e.branch && e.branch.startsWith(BRANCH_PREFIX)) || norm(e.path).startsWith(root + path.sep) || norm(e.path).startsWith(root + '/');
      if (!ours) continue;
      const missing = !fs.existsSync(e.path);
      items.push(await describe(top, base, { id: idOf(top, 'worktree', e.path), kind: 'worktree', repo: top, repoName: path.basename(top), path: e.path, branch: e.branch || null, detached: !!e.detached, locked: !!e.locked, missing, head: e.head }, size));
    }
    const br = await run(top, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BRANCH_PREFIX}`]);
    for (const name of br.ok ? br.out.split('\n').filter(Boolean) : []) {
      if (ownedBranches.has(`${norm(top)}\0${name}`) || checkedOut.has(name)) continue;
      items.push(await describe(top, base, { id: idOf(top, 'branch', name), kind: 'branch', repo: top, repoName: path.basename(top), path: null, branch: name }, size));
    }
  }
  return items;
}

async function summary() {
  try {
    const items = await list({ size: false }); // the setup check needs counts, not sizes
    return { count: items.length, dirty: items.filter((i) => i.dirty).length };
  } catch {
    return { count: 0, dirty: 0 };
  }
}

async function find(id) {
  const item = (await list({ size: false })).find((i) => i.id === String(id));
  if (!item) throw Object.assign(new Error('That worktree or branch is no longer there, or a chat owns it now. Refresh the list.'), { status: 404 });
  return item;
}

// Create a chat attached to the orphan. A branch with no checkout gets a fresh worktree first.
async function adopt(id) {
  const item = await find(id);
  if (item.missing) throw new Error('That worktree’s folder is gone. Archive it to keep its commits, or delete it.');
  let dir = item.path;
  let made = false;
  if (item.kind === 'branch') {
    const n = store.load().nextNumber;
    dir = path.join(config.get('dataDir'), 'worktrees', `${path.basename(item.repo)}-${String(n).padStart(4, '0')}`);
    if (fs.existsSync(dir)) dir += `-${Date.now().toString(36)}`;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const r = await run(item.repo, ['worktree', 'add', dir, item.branch]);
    if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`);
    made = true;
  }
  try {
    const mb = item.base && item.lastCommit ? await run(item.repo, ['merge-base', item.base, item.lastCommit.sha]) : null;
    const s = store.create({ title: `Adopted ${item.branch || path.basename(dir)}`, cwd: dir, icon: '📋' });
    s.worktree = { path: dir, cwd: dir, branch: item.branch, base: item.repo, baseBranch: item.base, baseCwd: item.repo, startCommit: (mb && mb.ok && mb.out) || (item.lastCommit && item.lastCommit.sha) || null, createdAt: Date.now(), adopted: true };
    store.save();
    return { adopted: true, session: s };
  } catch (e) {
    if (made) await run(item.repo, ['worktree', 'remove', '--force', dir]);
    throw e;
  }
}

// Keep everything under refs/ide/archive/, then take the checkout and branch away.
async function archive(id) {
  const item = await find(id);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  const refs = [];
  const sha = item.lastCommit && item.lastCommit.sha;
  if (sha) {
    const ref = `refs/ide/archive/${safeName(item.branch || path.basename(item.path || 'detached'))}-${sha.slice(0, 12)}`;
    const r = await run(item.repo, ['update-ref', ref, sha]);
    if (!r.ok) throw new Error(`Could not keep the commits: ${r.err}`);
    refs.push(ref);
  }
  if (item.kind === 'worktree' && !item.missing && item.dirty !== 0) {
    const snap = await snapshot.take(item.path, `archive ${stamp}`);
    if (!snap.commit) throw new Error(`Could not keep the uncommitted files, so nothing was removed: ${snap.skipped}`);
    const ref = `refs/ide/archive/${safeName(item.branch || 'detached')}-${snap.commit.slice(0, 12)}-uncommitted`;
    await run(item.repo, ['update-ref', ref, snap.commit]);
    refs.push(ref);
  }
  if (!refs.length) throw new Error('There is nothing to archive: no commits were found');
  await removeIt(item, { force: true });
  return { archived: true, refs, note: 'Commits are kept under the refs above. Files that git ignores (build output, node_modules) are not.' };
}

async function removeIt(item, { force }) {
  if (item.kind === 'worktree') {
    if (item.missing) await run(item.repo, ['worktree', 'prune']);
    else {
      const r = await run(item.repo, ['worktree', 'remove', ...(force ? ['--force', '--force'] : []), item.path]);
      if (!r.ok) throw new Error(/modified or untracked|contains/.test(r.err) ? 'The worktree has uncommitted changes, so it was kept.' : `git worktree remove failed: ${r.err}`);
    }
  }
  if (item.branch) {
    // The branch is only dropped once the archive ref (or the base branch) holds its commits.
    const r = await run(item.repo, ['branch', '-D', '--', item.branch]);
    if (!r.ok && !/not found/.test(r.err)) throw new Error(`git branch -D failed: ${r.err}`);
  }
}

// Delete only what loses nothing: clean, and every commit already on the base branch.
async function remove(id) {
  const item = await find(id);
  if (item.locked) throw new Error('The worktree is locked. Unlock it with git first.');
  if (item.dirty) throw new Error(`It has ${item.dirty} uncommitted file${item.dirty === 1 ? '' : 's'}. Adopt it, or Archive it to keep them, instead.`);
  if (item.dirty === null) throw new Error('Could not read its state, so it was not deleted.');
  if (item.lastCommit && !item.merged) throw new Error(`It has ${item.ahead == null ? 'commits' : `${item.ahead} commit${item.ahead === 1 ? '' : 's'}`} that ${item.base || 'the base branch'} does not have. Archive it to keep them, or adopt it.`);
  if (item.kind === 'worktree' && !item.missing) {
    const busy = await worktree.busyWith(item.path);
    if (busy) throw new Error(`${busy} is in progress there. Finish or abort it first.`);
  }
  await removeIt(item, { force: false });
  return { deleted: true };
}

module.exports = { list, summary, adopt, archive, remove, knownRepos };
