'use strict';
// Git snapshots of a chat's files, taken before each turn without touching the repository's
// branch, index or working tree. Used to rewind a turn and to review everything a chat changed.
//
// A snapshot is a commit object of the working tree as it was (tracked and untracked files,
// .gitignore respected), built with a temporary index and kept alive by a ref under refs/ide/.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_UNTRACKED = 5000; // skip snapshots when a repo has this many untracked files
const ID_ENV = { GIT_AUTHOR_NAME: 'Claude Code IDE', GIT_AUTHOR_EMAIL: 'ide@localhost', GIT_COMMITTER_NAME: 'Claude Code IDE', GIT_COMMITTER_EMAIL: 'ide@localhost' };

function git(cwd, args, { env = {}, input, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile('git', args, { cwd, timeout, maxBuffer: 100 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env } }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || ''), err: err ? String(stderr || err.message).trim() : '' })
    );
    if (input !== undefined) child.stdin.end(input);
  });
}
const line = (r) => (r.ok ? r.out.trim() : null);

async function topOf(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = line(await git(cwd, ['rev-parse', '--show-toplevel'], { timeout: 5000 }));
  return top ? path.resolve(top) : top; // git prints C:/x on Windows
}

// Run fn with a temporary index, seeded from the real one so unchanged files are not re-hashed.
async function withTempIndex(top, fn) {
  const tmp = path.join(os.tmpdir(), `ide-index-${crypto.randomUUID()}`);
  const real = line(await git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']));
  try {
    if (real && fs.existsSync(real)) fs.copyFileSync(real, tmp);
    return await fn({ GIT_INDEX_FILE: tmp });
  } finally {
    fs.rm(tmp, { force: true }, () => {});
  }
}

// The tree of the working tree as it is now.
async function currentTree(top) {
  return withTempIndex(top, async (env) => {
    const add = await git(top, ['add', '-A', '--', '.'], { env });
    if (!add.ok) throw new Error(`Could not read the working tree: ${add.err}`);
    const tree = line(await git(top, ['write-tree'], { env }));
    if (!tree) throw new Error('Could not record the working tree');
    return tree;
  });
}

// Snapshot cwd's repository. Returns { top, head, tree, commit, at } or { skipped: reason }.
async function take(cwd, label = 'snapshot') {
  const top = await topOf(cwd);
  if (!top) return { skipped: 'not a git repository' };
  const untracked = await git(top, ['ls-files', '--others', '--exclude-standard', '-z'], { timeout: 20000 });
  if (!untracked.ok) return { skipped: untracked.err };
  if (untracked.out.split('\0').length > MAX_UNTRACKED) return { skipped: `more than ${MAX_UNTRACKED} untracked files (add them to .gitignore to enable rewind)` };
  try {
    const tree = await currentTree(top);
    const head = line(await git(top, ['rev-parse', '--verify', '-q', 'HEAD']));
    const commit = line(await git(top, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `IDE ${label}`], { env: ID_ENV }));
    if (!commit) return { skipped: 'could not write the snapshot' };
    await git(top, ['update-ref', `refs/ide/snapshots/${commit}`, commit]);
    return { top, head, tree, commit, at: Date.now() };
  } catch (e) {
    return { skipped: e.message };
  }
}

// Drop snapshot refs nobody uses any more, so git can collect them.
async function release(snaps) {
  const byTop = new Map();
  for (const s of snaps) if (s && s.commit && s.top) (byTop.get(s.top) || byTop.set(s.top, []).get(s.top)).push(s.commit);
  for (const [top, commits] of byTop) {
    if (!fs.existsSync(top)) continue;
    await git(top, ['update-ref', '--stdin'], { input: commits.map((c) => `delete refs/ide/snapshots/${c}\n`).join('') });
  }
}

// Paths that differ between two trees: { added, changed } (changed = modified or deleted in b).
async function differing(top, a, b) {
  const r = await git(top, ['diff', '--name-status', '--no-renames', '-z', a, b]);
  if (!r.ok) throw new Error(r.err);
  const parts = r.out.split('\0').filter(Boolean);
  const added = [];
  const changed = [];
  for (let i = 0; i < parts.length; i += 2) (parts[i] === 'A' ? added : changed).push(parts[i + 1]);
  return { added, changed };
}

// Write paths from snap's tree into the working tree, leaving the real index alone.
async function checkoutPaths(top, tree, paths) {
  if (!paths.length) return;
  await withTempIndex(top, async (env) => {
    const rt = await git(top, ['read-tree', tree], { env });
    if (!rt.ok) throw new Error(rt.err);
    for (let i = 0; i < paths.length; i += 500) {
      const r = await git(top, ['checkout-index', '-f', '-z', '--stdin'], { env, input: paths.slice(i, i + 500).join('\0') + '\0' });
      if (!r.ok) throw new Error(r.err);
    }
  });
}
function removePaths(top, paths) {
  for (const p of paths) {
    const abs = path.join(top, p);
    if (!abs.startsWith(top + path.sep)) continue;
    fs.rmSync(abs, { force: true });
    // Tidy folders the turn created and left empty.
    let dir = path.dirname(abs);
    while (dir !== top && dir.startsWith(top + path.sep)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
}

// Put the files back as they were in snap. If commits were made since, move the branch back
// too (they stay reachable from the reflog), unless they were already pushed.
async function restore(snap) {
  const top = snap.top;
  if (!fs.existsSync(top)) throw new Error(`The folder no longer exists: ${top}`);
  const head = line(await git(top, ['rev-parse', '--verify', '-q', 'HEAD']));
  let movedFrom = null;
  if (head && snap.head && head !== snap.head) {
    const ancestor = await git(top, ['merge-base', '--is-ancestor', snap.head, head]);
    if (!ancestor.ok) throw new Error('The branch has moved somewhere else since then (another branch was checked out or history was rewritten), so the files cannot be rewound safely. Rewind the conversation only.');
    const pushed = line(await git(top, ['branch', '-r', '--contains', head]));
    if (pushed) throw new Error(`Commits made since then are already pushed (${pushed.split('\n')[0].trim()}). Rewind the conversation only, or revert those commits.`);
    const reset = await git(top, ['reset', '-q', '--mixed', snap.head]);
    if (!reset.ok) throw new Error(reset.err);
    movedFrom = head;
  }
  const cur = await currentTree(top);
  const { added, changed } = await differing(top, snap.tree, cur);
  removePaths(top, added);
  await checkoutPaths(top, snap.tree, changed);
  // Unstage what was staged for the restored paths, so `git status` matches the files.
  const touched = [...added, ...changed];
  if (touched.length && (snap.head || head)) {
    for (let i = 0; i < touched.length; i += 500) await git(top, ['reset', '-q', 'HEAD', '--', ...touched.slice(i, i + 500)]);
  }
  return { removed: added.length, restored: changed.length, movedFrom };
}

// Unified diff from a snapshot to now, parsed per file and hunk.
async function changes(snap) {
  const top = snap.top;
  if (!fs.existsSync(top)) throw new Error(`The folder no longer exists: ${top}`);
  const cur = await currentTree(top);
  const r = await git(top, ['diff', '-M', '--no-color', '--no-ext-diff', '-U3', snap.tree, cur]);
  if (!r.ok) throw new Error(r.err);
  return { tree: cur, files: parseDiff(r.out) };
}

function parseDiff(text) {
  const files = [];
  let f = null;
  let h = null;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(l);
      f = { path: m ? m[2] : l, oldPath: m ? m[1] : null, status: 'modified', add: 0, del: 0, binary: false, header: [l], hunks: [] };
      files.push(f);
      h = null;
      continue;
    }
    if (!f) continue;
    if (!h) {
      if (l.startsWith('@@')) {
        h = { header: l, lines: [] };
        f.hunks.push(h);
        continue;
      }
      f.header.push(l);
      if (l.startsWith('new file')) f.status = 'added';
      else if (l.startsWith('deleted file')) f.status = 'deleted';
      else if (l.startsWith('rename from ')) (f.status = 'renamed'), (f.oldPath = l.slice(12));
      else if (l.startsWith('rename to ')) f.path = l.slice(10);
      else if (l.startsWith('Binary files')) f.binary = true;
      continue;
    }
    if (l.startsWith('@@')) {
      h = { header: l, lines: [] };
      f.hunks.push(h);
    } else if (/^[ +\-\\]/.test(l)) {
      h.lines.push(l);
      if (l[0] === '+') f.add++;
      else if (l[0] === '-') f.del++;
    }
  }
  if (files.length && !files[files.length - 1].oldPath) files[files.length - 1].oldPath = null;
  return files;
}

// Undo the changes to one file since snap.
async function revertFile(snap, file) {
  const top = snap.top;
  const { files } = await changes(snap);
  const f = files.find((x) => x.path === file);
  if (!f) throw new Error(`${file} has no changes since then`);
  const back = f.oldPath && f.oldPath !== f.path ? [f.oldPath] : f.status === 'added' ? [] : [f.path];
  if (f.status === 'added' || (f.oldPath && f.oldPath !== f.path)) removePaths(top, [f.path]);
  await checkoutPaths(top, snap.tree, back);
  return f;
}

// Undo one hunk of one file. header guards against the diff having changed since it was shown.
async function revertHunk(snap, file, index, header) {
  const top = snap.top;
  const { files } = await changes(snap);
  const f = files.find((x) => x.path === file);
  const h = f && f.hunks[index];
  if (!h || h.header !== header) throw new Error('The file changed since the diff was shown. Refresh and try again.');
  if (f.status === 'renamed' || f.binary) throw new Error('Revert the whole file for renamed or binary files');
  const patch = [...f.header, h.header, ...h.lines, ''].join('\n');
  const r = await git(top, ['apply', '-R', '--whitespace=nowarn', '-'], { input: patch });
  if (!r.ok) throw new Error(`Could not revert that change: ${r.err}`);
  return f;
}

module.exports = { take, restore, changes, revertFile, revertHunk, release, parseDiff, topOf };
