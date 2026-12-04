'use strict';
// End of day: every chat's worktree in one list, with what is left hanging in each —
// uncommitted files, commits the base branch lacks, a branch already merged (safe to remove),
// stale or failing checks, open pull requests — so it can be merged, pushed or removed in bulk.

const fs = require('fs');
const store = require('./store');
const worktree = require('./worktree');
const { gitx } = require('./git');

// Size of a folder in bytes, counted up to a limit (node_modules can be huge).
function sizeOf(dir, limit = 20000) {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < limit) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen >= limit) break;
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== '.git') stack.push(p);
      } else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {}
      }
    }
  }
  return { bytes: total, partial: seen >= limit };
}

async function rowFor(s, { running = () => false } = {}) {
  const wt = s.worktree;
  const st = await worktree.status(wt);
  const row = { id: s.id, number: s.number, title: s.title, icon: s.icon, repo: s.repo || null, branch: wt.branch, baseBranch: wt.baseBranch, path: wt.path, running: running(s.id), checks: s.checks ? s.checks.state : null, pr: s.pr ? { number: s.pr.number, state: s.pr.state, url: s.pr.url } : null, lastActivity: s.lastActivity || null };
  if (!st.exists) return { ...row, state: 'gone', note: 'The folder is gone' };
  Object.assign(row, { uncommitted: st.uncommitted, ahead: st.ahead, behind: st.behind });
  // Merged: the base branch contains every commit on the branch, and the branch has some.
  const own = wt.startCommit ? await gitx(wt.base, ['rev-list', '--count', `${wt.startCommit}..${wt.branch}`], 10_000) : { ok: false };
  const hasCommits = own.ok && Number(own.out.trim()) > 0;
  // Pushed: the branch's upstream has every commit.
  const up = await gitx(wt.path, ['rev-list', '--count', '@{upstream}..HEAD'], 10_000);
  row.unpushed = up.ok ? Number(up.out.trim()) || 0 : null; // null: no upstream
  row.size = sizeOf(wt.path);
  if (row.uncommitted) row.state = 'dirty';
  else if (st.ahead) row.state = 'unmerged';
  else if (hasCommits) row.state = 'merged';
  else row.state = 'clean';
  return row;
}

// Every chat with a worktree still on disk (forks sharing one are listed once).
async function list({ running } = {}) {
  const byPath = new Map();
  for (const s of store.sessions()) {
    if (!s.worktree || s.worktree.removed || s.demo) continue;
    const cur = byPath.get(s.worktree.path);
    if (!cur || (s.lastActivity || 0) > (cur.lastActivity || 0)) byPath.set(s.worktree.path, s);
  }
  const rows = [];
  for (const s of byPath.values()) {
    try {
      rows.push(await rowFor(s, { running }));
    } catch (e) {
      rows.push({ id: s.id, number: s.number, title: s.title, state: 'error', note: e.message });
    }
  }
  const order = { dirty: 0, unmerged: 1, merged: 2, clean: 3, gone: 4, error: 5 };
  rows.sort((a, b) => order[a.state] - order[b.state] || (b.lastActivity || 0) - (a.lastActivity || 0));
  return rows;
}

module.exports = { list, rowFor, sizeOf };
