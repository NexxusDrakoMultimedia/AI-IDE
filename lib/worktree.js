'use strict';
// A chat can work in its own git worktree: a separate checkout of the repo on its own
// branch, so two chats in one repo never edit the same files. When the work is done,
// merge() brings the branch back into the branch the chat started from.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = require('./config');
const snapshot = require('./snapshot');

function run(cwd, args, timeout = 60000) {
  return new Promise((resolve) =>
    execFile(require('./platform').gitBin(), args, { cwd, timeout, maxBuffer: 20 * 1024 * 1024, env: require('./platform').childEnv() }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? String(stderr || err.message).trim() : '' })
    )
  );
}

function slug(t) {
  return (
    String(t || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '') || 'chat'
  );
}

function root() {
  return path.join(config.get('dataDir'), 'worktrees');
}

// Make a worktree for chat `number` from the repo at `cwd`. Returns the info stored on the session.
async function create(cwd, number, title) {
  const rawTop = (await run(cwd, ['rev-parse', '--show-toplevel'])).out;
  const top = rawTop && path.resolve(rawTop); // git prints C:/x on Windows
  if (!top) throw new Error(`${cwd} is not in a git repository, so it cannot have its own worktree`);
  const head = await run(top, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok) throw new Error('The repository has no commits yet; commit something first');
  const baseBranch = (await run(top, ['rev-parse', '--abbrev-ref', 'HEAD'])).out;
  // .native on both sides: git's path and the chat's may differ in Windows short names or case.
  const sub = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(cwd));
  let branch = `ide/${String(number).padStart(4, '0')}-${slug(title)}`;
  if ((await run(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok) branch += `-${Date.now().toString(36)}`;
  const dir = path.join(root(), `${path.basename(top)}-${String(number).padStart(4, '0')}`);
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
  fs.mkdirSync(root(), { recursive: true });
  const r = await run(top, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  if (!r.ok) throw new Error(`git worktree add failed: ${r.err}`);
  const wcwd = sub && !sub.startsWith('..') ? path.join(dir, sub) : dir;
  return { path: dir, cwd: wcwd, branch, base: top, baseBranch: baseBranch === 'HEAD' ? null : baseBranch, baseCwd: cwd, startCommit: head.out, createdAt: Date.now() };
}

// Commits on the chat's branch that its base branch does not have, and uncommitted files.
async function status(wt) {
  if (!wt || wt.removed || !fs.existsSync(wt.path)) return { exists: false };
  const [dirty, ahead, behind] = await Promise.all([
    run(wt.path, ['status', '--porcelain']),
    wt.baseBranch ? run(wt.base, ['rev-list', '--count', `${wt.baseBranch}..${wt.branch}`]) : Promise.resolve({ out: '0' }),
    wt.baseBranch ? run(wt.base, ['rev-list', '--count', `${wt.branch}..${wt.baseBranch}`]) : Promise.resolve({ out: '0' }),
  ]);
  return { exists: true, uncommitted: dirty.out ? dirty.out.split('\n').length : 0, ahead: Number(ahead.out) || 0, behind: Number(behind.out) || 0 };
}

// Is a merge, rebase, cherry-pick or revert already under way in this checkout?
async function busyWith(top) {
  for (const [ref, what] of [['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert']]) {
    if ((await run(top, ['rev-parse', '-q', '--verify', ref])).ok) return what;
  }
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const p = (await run(top, ['rev-parse', '--git-path', dir])).out;
    if (p && fs.existsSync(path.resolve(top, p))) return 'a rebase';
  }
  return null;
}

// One merge at a time per main checkout.
const locks = new Map();
async function merge(wt, message) {
  const key = wt && wt.base;
  if (locks.has(key)) throw new Error('Another merge into this repository is already running');
  locks.set(key, true);
  try {
    return await mergeUnlocked(wt, message);
  } finally {
    locks.delete(key);
  }
}

// Merge the chat's branch into its base branch, in the main checkout.
async function mergeUnlocked(wt, message) {
  if (!wt || wt.removed) throw new Error('This chat has no worktree');
  if (!wt.baseBranch) throw new Error('The chat started from a detached HEAD, so there is no branch to merge into');
  const st = await status(wt);
  if (!st.exists) throw new Error(`The worktree at ${wt.path} is gone`);
  if (st.uncommitted) throw new Error(`The worktree has ${st.uncommitted} uncommitted file${st.uncommitted === 1 ? '' : 's'}. Commit them first (Commit in the right rail, or ask Claude).`);
  if (!st.ahead) throw new Error(`${wt.branch} has no commits that ${wt.baseBranch} lacks; nothing to merge`);
  const current = (await run(wt.base, ['rev-parse', '--abbrev-ref', 'HEAD'])).out;
  if (current !== wt.baseBranch) throw new Error(`The main checkout at ${wt.base} is on ${current}, not ${wt.baseBranch}. Switch it back to merge.`);
  const busy = await busyWith(wt.base);
  if (busy) throw new Error(`${busy} is in progress in ${wt.base}. Finish or abort it there first.`);
  // Note where the target was, and snapshot the main checkout (kept under refs/ide/, nothing
  // else touched), so the merge can be undone and uncommitted work there is never at risk.
  const preHead = (await run(wt.base, ['rev-parse', '--verify', 'HEAD'])).out;
  const snap = await snapshot.take(wt.base, 'before merge').catch((e) => ({ skipped: e.message }));
  const r = await run(wt.base, ['merge', '--no-ff', '-m', message || `Merge ${wt.branch}`, '--', wt.branch]);
  if (!r.ok) {
    const conflicts = (await run(wt.base, ['diff', '--name-only', '--diff-filter=U'])).out;
    // Only undo the merge this call started.
    if ((await run(wt.base, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) await run(wt.base, ['merge', '--abort']);
    if (conflicts) {
      const e = new Error(`Merging would conflict in ${conflicts.split('\n').join(', ')}. Nothing was changed. Sync with ${wt.baseBranch} and ask Claude to resolve the conflicts in the chat’s worktree, then merge again.`);
      e.code = 'conflict';
      e.files = conflicts.split('\n');
      throw e;
    }
    throw new Error(`git merge failed: ${r.err}`);
  }
  const mergeCommit = (await run(wt.base, ['rev-parse', '--verify', 'HEAD'])).out;
  const undo = { top: wt.base, into: wt.baseBranch, branch: wt.branch, preHead, mergeCommit, at: Date.now(), ...(snap && snap.commit ? { snapshot: { top: snap.top, commit: snap.commit, head: snap.head, tree: snap.tree } } : {}) };
  return { merged: st.ahead, into: wt.baseBranch, undo };
}

// Undo a merge made by mergeUnlocked: move the target branch back to where it was, keeping
// uncommitted changes in the main checkout (git reset --keep refuses rather than overwrite
// them). If the branch has moved on since, refuse unless `force`, which reverts the merge as
// a new commit instead, so later commits stay. The merge's commits stay reachable from a ref.
async function undoMerge(undo, { force = false } = {}) {
  if (!undo || !undo.mergeCommit || !undo.preHead) throw new Error('There is no merge to undo');
  const top = undo.top;
  if (!fs.existsSync(top)) throw new Error(`The folder ${top} is gone`);
  const busy = await busyWith(top);
  if (busy) throw new Error(`${busy} is in progress in ${top}. Finish or abort it there first.`);
  const current = (await run(top, ['rev-parse', '--abbrev-ref', 'HEAD'])).out;
  if (current !== undo.into) throw new Error(`The main checkout at ${top} is on ${current}, not ${undo.into}. Switch it back to undo the merge.`);
  const head = (await run(top, ['rev-parse', '--verify', 'HEAD'])).out;
  const parents = (await run(top, ['rev-list', '--parents', '-n', '1', undo.mergeCommit])).out.split(' ').slice(1);
  if (parents[0] !== undo.preHead) throw new Error('The merge commit is not what was recorded, so it cannot be undone safely');
  // Keep the merged commits alive whatever happens to the branch.
  await run(top, ['update-ref', `refs/ide/undone/${undo.mergeCommit}`, undo.mergeCommit]);
  if (head === undo.mergeCommit) {
    const r = await run(top, ['reset', '--keep', undo.preHead]);
    if (!r.ok) throw new Error(`Your uncommitted changes in ${top} overlap files the merge changed, so nothing was undone. Commit or stash them first. (${r.err.split('\n')[0]})`);
    return { undone: true, mode: 'reset' };
  }
  const contains = (await run(top, ['merge-base', '--is-ancestor', undo.mergeCommit, head])).ok;
  if (!contains) throw Object.assign(new Error(`${undo.into} no longer contains the merge, so there is nothing to undo`), { code: 'gone' });
  if (!force) throw Object.assign(new Error(`${undo.into} has moved on since the merge. Undoing now means adding a commit that reverses the merge. Undo anyway?`), { code: 'moved' });
  const r = await run(top, ['revert', '-m', '1', '--no-edit', undo.mergeCommit]);
  if (!r.ok) {
    if (await busyWith(top)) await run(top, ['revert', '--abort']);
    throw new Error(`Could not reverse the merge cleanly, so nothing was changed. ${r.err.split('\n')[0]}`);
  }
  return { undone: true, mode: 'revert' };
}

// Pre-flight: merge base and branch in a throwaway detached worktree outside the repository
// and call fn(dir) there. The base branch, index and main checkout are never touched.
async function withTempMerge(wt, fn) {
  if (!wt || wt.removed || !wt.baseBranch) throw new Error('This chat has no branch to merge into');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-preflight-'));
  const add = await run(wt.base, ['worktree', 'add', '--detach', '--force', dir, wt.baseBranch]);
  try {
    if (!add.ok) throw new Error(`Could not make a temporary copy: ${add.err}`);
    const m = await run(dir, ['-c', 'user.name=AI IDE', '-c', 'user.email=ide@localhost', 'merge', '--no-commit', '--no-ff', '--', wt.branch]);
    if (!m.ok) {
      const files = (await run(dir, ['diff', '--name-only', '--diff-filter=U'])).out.split('\n').filter(Boolean);
      return { conflict: true, files, error: m.err };
    }
    return await fn(dir);
  } finally {
    await run(wt.base, ['worktree', 'remove', '--force', dir]);
    await run(wt.base, ['worktree', 'prune']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Sync: merge the base branch into the chat's branch, inside its worktree. A conflict is left
// in the worktree for Claude (or you) to resolve; abortSync() undoes it.
async function sync(wt) {
  if (!wt || wt.removed) throw new Error('This chat has no worktree');
  if (!wt.baseBranch) throw new Error('The chat started from a detached HEAD, so there is no branch to sync with');
  const st = await status(wt);
  if (!st.exists) throw new Error(`The worktree at ${wt.path} is gone`);
  const busy = await busyWith(wt.path);
  if (busy === 'a merge') return { conflicts: await conflictsIn(wt.path), already: true };
  if (busy) throw new Error(`${busy} is in progress in the worktree. Finish or abort it first.`);
  if (st.uncommitted) throw new Error(`The worktree has ${st.uncommitted} uncommitted file${st.uncommitted === 1 ? '' : 's'}. Commit them first, so syncing cannot mix them into the merge.`);
  if (!st.behind) return { upToDate: true, behind: 0 };
  const r = await run(wt.path, ['merge', '--no-edit', '-m', `Merge ${wt.baseBranch} into ${wt.branch}`, '--', wt.baseBranch]);
  if (r.ok) return { merged: st.behind };
  const conflicts = await conflictsIn(wt.path);
  if (conflicts.length) return { conflicts };
  if ((await run(wt.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) await run(wt.path, ['merge', '--abort']);
  throw new Error(`git merge failed: ${r.err}`);
}
async function conflictsIn(dir) {
  const r = await run(dir, ['diff', '--name-only', '--diff-filter=U']);
  return r.out ? r.out.split('\n').filter(Boolean) : [];
}
async function abortSync(wt) {
  if (!wt || wt.removed) throw new Error('This chat has no worktree');
  if (!(await run(wt.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) throw new Error('No merge is in progress in the worktree');
  const r = await run(wt.path, ['merge', '--abort']);
  if (!r.ok) throw new Error(`git merge --abort failed: ${r.err}`);
  return { aborted: true };
}
// Is a sync (merge of the base branch) waiting in the worktree, and with which conflicts?
async function syncState(wt) {
  if (!wt || wt.removed || !fs.existsSync(wt.path)) return null;
  if (!(await run(wt.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) return null;
  return { merging: true, conflicts: await conflictsIn(wt.path) };
}
const resolveMessage = (wt, files) =>
  `I merged ${wt.baseBranch} into this branch (${wt.branch}) and it conflicts in ${files.length === 1 ? 'this file' : 'these files'}:\n\n${files.map((f) => `- ${f}`).join('\n')}\n\nResolve each conflict: keep both sides’ intent, remove every conflict marker, and make sure the code still builds and its tests pass. Then stage the files and finish the merge with \`git commit --no-edit\`. Don’t abort the merge or reset the branch. If a conflict needs a decision only I can make, stop and ask me.`;

// Remove the worktree folder. Without force, refuses when there is uncommitted work.
// The branch is deleted only if it is fully merged, so no commit is lost.
async function remove(wt, { force = false } = {}) {
  if (!wt || wt.removed) return { removed: false };
  if (fs.existsSync(wt.path)) {
    const r = await run(wt.base, ['worktree', 'remove', ...(force ? ['--force'] : []), wt.path]);
    if (!r.ok) throw new Error(/modified or untracked|contains/.test(r.err) ? 'The worktree has uncommitted changes. Commit or discard them, or remove it anyway.' : `git worktree remove failed: ${r.err}`);
  } else await run(wt.base, ['worktree', 'prune']);
  // Delete the branch only when the base branch already contains every commit on it.
  const merged = wt.baseBranch && (await run(wt.base, ['merge-base', '--is-ancestor', wt.branch, wt.baseBranch])).ok;
  const del = merged ? await run(wt.base, ['branch', '-D', wt.branch]) : { ok: false };
  return { removed: true, branchDeleted: del.ok };
}

module.exports = { create, status, merge, undoMerge, withTempMerge, sync, abortSync, syncState, conflictsIn, resolveMessage, remove, slug, run, busyWith };
