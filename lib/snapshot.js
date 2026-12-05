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
const ID_ENV = { GIT_AUTHOR_NAME: 'AI IDE', GIT_AUTHOR_EMAIL: 'ide@localhost', GIT_COMMITTER_NAME: 'AI IDE', GIT_COMMITTER_EMAIL: 'ide@localhost' };

function git(cwd, args, { env = {}, input, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(require('./platform').gitBin(), args, { cwd, timeout, maxBuffer: 100 * 1024 * 1024, env: require('./platform').childEnv({ GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env }) }, (err, stdout, stderr) =>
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
    if (real && fs.existsSync(real)) {
      fs.copyFileSync(real, tmp);
      // Keep the index's own timestamp: git re-checks files modified at or after it ("racily
      // clean"). A fresh mtime would make a same-size edit from that second look unchanged.
      const st = fs.statSync(real);
      fs.utimesSync(tmp, st.atime, st.mtime);
    }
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
    // Once per ref: git refuses the whole transaction if a ref appears twice (a chat's base
    // snapshot is also its first message's).
    await git(top, ['update-ref', '--stdin'], { input: [...new Set(commits)].map((c) => `delete refs/ide/snapshots/${c}\n`).join('') });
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

// Of `paths` (new since the snapshot), the ones the snapshot's own .gitignore files ignored.
// They were never in the snapshot, so they must not be treated as created since: a turn that
// edits .gitignore would otherwise make .env or node_modules look new, and rewinding would
// delete them for good. Checked with the snapshot's .gitignore files in a scratch work tree.
async function ignoredBySnapshot(top, tree, paths) {
  const out = new Set();
  if (!paths.length) return out;
  const ls = await git(top, ['ls-tree', '-r', '-z', '--name-only', tree]);
  if (!ls.ok) return out;
  const ignoreFiles = ls.out.split('\0').filter((p) => p === '.gitignore' || p.endsWith('/.gitignore'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ignore-'));
  try {
    for (const f of ignoreFiles) {
      const blob = await git(top, ['cat-file', 'blob', `${tree}:${f}`]);
      if (!blob.ok) continue;
      fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), blob.out);
    }
    const r = await git(top, [`--work-tree=${dir}`, 'check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') + '\0' });
    for (const p of r.out.split('\0')) if (p) out.add(p);
  } finally {
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }
  return out;
}
const touchesIgnore = (paths) => paths.some((p) => p === '.gitignore' || p.endsWith('/.gitignore'));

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
// Delete files created since the snapshot. Folders (a nested repository the turn made,
// which git records as one entry) are left alone and reported, never deleted recursively.
function removePaths(top, paths) {
  const skipped = [];
  const removed = [];
  for (const p of paths) {
    const abs = path.join(top, p);
    if (!abs.startsWith(top + path.sep)) continue;
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue; // already gone
    }
    if (st.isDirectory()) {
      skipped.push(p);
      continue;
    }
    try {
      fs.rmSync(abs, { force: true });
      removed.push(p);
    } catch {
      skipped.push(p);
      continue;
    }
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
  return { removed, skipped };
}

const under = (within) => (p) => !within || p === within || p.startsWith(within.replace(/\/$/, '') + '/');

// What restore would do, without doing it: { head, movedFrom, removed: [], restored: [] }.
// `within` (a path relative to the top, with /) limits it to the chat's folder.
async function plan(snap, { within = '' } = {}) {
  const top = snap.top;
  if (!fs.existsSync(top)) throw new Error(`The folder no longer exists: ${top}`);
  const head = line(await git(top, ['rev-parse', '--verify', '-q', 'HEAD']));
  let movedFrom = null;
  if (head && snap.head && head !== snap.head) {
    const ancestor = await git(top, ['merge-base', '--is-ancestor', snap.head, head]);
    if (!ancestor.ok) throw new Error('The branch has moved somewhere else since then (another branch was checked out or history was rewritten), so the files cannot be rewound safely. Rewind the conversation only.');
    // Every commit since then, not only the newest, must be unpushed.
    const all = line(await git(top, ['rev-list', '--count', `${snap.head}..${head}`]));
    const local = line(await git(top, ['rev-list', '--count', `${snap.head}..${head}`, '--not', '--remotes']));
    if (all !== local) throw new Error('Some commits made since then are already pushed. Rewind the conversation only, or revert those commits.');
    movedFrom = head;
  }
  // Compare with the files as they would be after moving the branch back: the working tree.
  const cur = await currentTree(top);
  let { added, changed } = await differing(top, snap.tree, cur);
  if (touchesIgnore([...added, ...changed])) {
    const ignored = await ignoredBySnapshot(top, snap.tree, added);
    added = added.filter((p) => !ignored.has(p));
  }
  const keep = under(within);
  return { head, movedFrom, removed: added.filter(keep), restored: changed.filter(keep) };
}

// Put the files back as they were in snap. If commits were made since, move the branch back
// too (they stay reachable from the reflog), unless any of them were already pushed.
// Returns { removed, restored, movedFrom, skipped: [paths left alone] }.
async function restore(snap, opts = {}) {
  const top = snap.top;
  const p = await plan(snap, opts);
  if (p.movedFrom) {
    const reset = await git(top, ['reset', '-q', '--mixed', snap.head]);
    if (!reset.ok) throw new Error(reset.err);
  }
  // Put changed files back first, so a problem deleting new ones never leaves them half done.
  await checkoutPaths(top, snap.tree, p.restored);
  const { removed, skipped } = removePaths(top, p.removed);
  // Unstage what was staged for the restored paths, so `git status` matches the files.
  const touched = [...p.removed, ...p.restored];
  if (touched.length && (snap.head || p.head)) {
    for (let i = 0; i < touched.length; i += 500) await git(top, ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...touched.slice(i, i + 500)]);
  }
  return { removed, restored: p.restored, movedFrom: p.movedFrom, skipped };
}

// Unified diff from a snapshot to now, per file and hunk. Paths and statuses come from
// `--name-status -z`, never from parsing the `diff --git` line (names can contain " b/",
// spaces, quotes or newlines).
const STATUS = { A: 'added', D: 'deleted', M: 'modified', T: 'modified', R: 'renamed', C: 'added' };
async function changes(snap) {
  const top = snap.top;
  if (!fs.existsSync(top)) throw new Error(`The folder no longer exists: ${top}`);
  const cur = await currentTree(top);
  const ns = await git(top, ['-c', 'core.quotePath=false', 'diff', '-M', '--name-status', '-z', snap.tree, cur]);
  if (!ns.ok) throw new Error(ns.err);
  const parts = ns.out.split('\0');
  const all = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const code = parts[i][0];
    if (code === 'R' || code === 'C') {
      all.push({ status: STATUS[code], oldPath: parts[i + 1], path: parts[i + 2] });
      i += 3;
    } else {
      all.push({ status: STATUS[code] || 'modified', oldPath: null, path: parts[i + 1] });
      i += 2;
    }
  }
  if (!all.length) return { tree: cur, files: [] };
  // One diff, split per file; git writes files in the same order as --name-status. If the
  // counts ever disagree, diff the files one at a time instead.
  const diffArgs = ['-c', 'core.quotePath=false', 'diff', '-M', '--no-color', '--no-ext-diff', '-U3', snap.tree, cur];
  const whole = await git(top, diffArgs);
  if (!whole.ok) throw new Error(whole.err);
  const blocks = splitDiff(whole.out);
  const paired = blocks.length === all.length;
  let entries = all.map((e, i) => ({ ...e, block: paired ? blocks[i] : null }));
  const newOnes = entries.filter((e) => e.status === 'added').map((e) => e.path);
  if (newOnes.length && touchesIgnore(entries.map((e) => e.path))) {
    const ignored = await ignoredBySnapshot(top, snap.tree, newOnes);
    entries = entries.filter((e) => !(e.status === 'added' && ignored.has(e.path)));
  }
  const files = [];
  for (const { block, ...e } of entries) {
    let text = block;
    if (text === null) {
      const one = await git(top, ['--literal-pathspecs', ...diffArgs, '--', ...(e.oldPath ? [e.oldPath] : []), e.path]);
      text = splitDiff(one.out)[0] || '';
    }
    files.push({ ...e, ...parseBlock(text) });
  }
  return { tree: cur, files };
}
function splitDiff(text) {
  const blocks = [];
  let cur = null;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) blocks.push((cur = [l]));
    else if (cur) cur.push(l);
  }
  return blocks.map((b) => b.join('\n'));
}
// Header lines, hunks and counts of one file's diff.
function parseBlock(text) {
  const f = { add: 0, del: 0, binary: false, header: [], hunks: [] };
  let h = null;
  for (const l of text.split('\n')) {
    if (!h && !l.startsWith('@@')) {
      if (l) f.header.push(l);
      if (l.startsWith('Binary files') || l === 'GIT binary patch') f.binary = true;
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
  return f;
}
// Kept for callers and tests that parse a whole diff: paths from the ---/+++ lines.
function parseDiff(text) {
  return splitDiff(text).map((b) => {
    const f = parseBlock(b);
    const minus = f.header.find((l) => l.startsWith('--- '));
    const plus = f.header.find((l) => l.startsWith('+++ '));
    const strip = (l) => (l && l.slice(4) !== '/dev/null' ? l.slice(4).replace(/^"?[ab]\//, '').replace(/"$/, '') : null);
    const status = f.header.some((l) => l.startsWith('new file')) ? 'added' : f.header.some((l) => l.startsWith('deleted file')) ? 'deleted' : f.header.some((l) => l.startsWith('rename from')) ? 'renamed' : 'modified';
    return { path: strip(plus) || strip(minus), oldPath: strip(minus), status, ...f };
  });
}

// Undo the changes to one file since snap.
async function revertFile(snap, file) {
  const top = snap.top;
  const { files } = await changes(snap);
  const f = files.find((x) => x.path === file);
  if (!f) throw new Error(`${file} has no changes since then`);
  // A rename: remove the new name and put the old one back. Added: remove it. Otherwise restore it.
  if (f.status === 'added' || f.status === 'renamed') {
    const r = removePaths(top, [f.path]);
    if (r.skipped.length) throw new Error(`${f.path} is a folder or could not be removed; remove it yourself`);
  }
  const back = f.status === 'renamed' ? [f.oldPath] : f.status === 'added' ? [] : [f.path];
  await checkoutPaths(top, snap.tree, back);
  return f;
}

// Put just these files ({ path, oldPath, status }, as changes() lists them) back as they were in
// snap, leaving everything else alone. Returns { restored, removed, skipped }.
async function restorePaths(snap, entries) {
  const top = snap.top;
  if (!fs.existsSync(top)) throw new Error(`The folder no longer exists: ${top}`);
  const drop = [];
  const back = [];
  for (const f of entries) {
    if (f.status === 'added' || f.status === 'renamed') drop.push(f.path);
    if (f.status === 'renamed') back.push(f.oldPath);
    else if (f.status !== 'added') back.push(f.path);
  }
  await checkoutPaths(top, snap.tree, back);
  const { removed, skipped } = removePaths(top, drop);
  return { restored: back, removed, skipped };
}
// The same list seen from the other side, for undoing a restorePaths.
const invertEntries = (entries) => entries.map((f) => (f.status === 'added' ? { ...f, status: 'deleted' } : f.status === 'deleted' ? { ...f, status: 'added' } : f.status === 'renamed' ? { status: 'renamed', path: f.oldPath, oldPath: f.path } : f));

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

module.exports = { restorePaths, invertEntries, take, plan, restore, changes, revertFile, revertHunk, release, parseDiff, topOf, currentTree };
