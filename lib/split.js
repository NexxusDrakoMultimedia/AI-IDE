'use strict';
// Split a branch: Claude turns a chat's work into a series of focused commits (or stacked
// pull requests), one per topic, before you ship it. The IDE keeps a safety net around it:
//   - before: a snapshot of the branch and every uncommitted file (a ref, so git keeps it);
//   - after:  the files must be exactly as they were (same tree) with nothing left over, or
//             the chat gets a warning;
//   - undo:   puts the branch and the files back as they were before the split.
//
// s.split = { state: 'running' | 'done' | 'changed' | 'undone', mode, base, head, tree,
//             snap: { top, head, tree, commit }, commits, at, checkedAt }

const snapshot = require('./snapshot');
const { gitx } = require('./git');

const MODES = ['commits', 'stack'];

async function prepare(s) {
  const wt = s.worktree;
  if (!wt || wt.removed) throw new Error('Splitting works on a chat with its own worktree');
  if (!wt.baseBranch) throw new Error('This worktree has no base branch to split from');
  const mb = await gitx(wt.path, ['merge-base', wt.baseBranch, 'HEAD'], 15_000);
  const base = mb.ok && mb.out.trim();
  if (!base) throw new Error(`Could not find where this branch left ${wt.baseBranch}`);
  const snap = await snapshot.take(wt.path, 'before split');
  if (snap.skipped) throw new Error(`Could not save the branch first: ${snap.skipped}`);
  if (snap.tree === (await gitx(wt.path, ['rev-parse', `${base}^{tree}`])).out.trim()) throw new Error(`This branch has no changes from ${wt.baseBranch} to split`);
  return { base, snap };
}

function message(s, { mode, base, topics }) {
  const wt = s.worktree;
  const short = base.slice(0, 12);
  const topicText = String(topics || '').trim();
  const common = `Split the work on branch \`${wt.branch}\` into a series of focused commits, one per topic, each one building and making sense on its own.

How:
1. Run \`git reset --soft ${short}\` (where the branch left \`${wt.baseBranch}\`), then \`git reset\` so nothing is staged. Every change, committed or not, is now in the working tree.
2. For each topic, stage only its files with \`git add <paths>\` (for a file that belongs to two topics, stage part of it with a patch: \`git diff <file>\` to a file, edit it down, then \`git apply --cached\`), and commit with a clear message. Do not use interactive commands (\`git add -p\`, \`git rebase -i\`): they wait for input.
3. Do not change any file's contents. When you are done, the files must be exactly as they are now, and \`git status\` must show nothing left to commit. The IDE checks both.
${topicText ? `\nThe topics I want, in this order:\n${topicText}\n` : '\nChoose the topics yourself from what the changes do; order them so earlier commits do not depend on later ones.\n'}`;
  if (mode === 'stack')
    return `${common}
4. Then make it a stack of pull requests: for commit number N, create branch \`${wt.branch}-N\` pointing at it (\`git branch ${wt.branch}-N <commit>\`), push each branch, and open a draft pull request for each with \`gh pr create --draft\`, the first with base \`${wt.baseBranch}\` and each later one with the previous branch as its base. Put "Part N of M" in each title.

At the end, list the commits (and the pull requests with their links).`;
  return `${common}
At the end, list the commits in order with one line on what each holds.`;
}

// After the split's turn: are the files as they were, with nothing left over?
async function check(s) {
  const sp = s.split;
  if (!sp || sp.state !== 'running') return null;
  const top = s.worktree && s.worktree.path;
  const head = (await gitx(top, ['rev-parse', 'HEAD^{tree}'])).out.trim();
  const dirty = (await gitx(top, ['status', '--porcelain'])).out.trim();
  const commits = Number((await gitx(top, ['rev-list', '--count', `${sp.base}..HEAD`])).out.trim()) || 0;
  sp.checkedAt = Date.now();
  sp.commits = commits;
  sp.head = (await gitx(top, ['rev-parse', 'HEAD'])).out.trim();
  sp.state = head === sp.snap.tree && !dirty ? 'done' : 'changed';
  sp.problem = sp.state === 'done' ? null : head !== sp.snap.tree ? 'The committed files are not the same as before the split' : 'Some changes are left uncommitted';
  return sp;
}

// Put the branch and the files back as they were before the split.
// Work done after the split is not thrown away: the files as they are now are saved first
// (sp.undoSnap, a ref git keeps), and the chat's own branch must be the one checked out.
async function undo(s) {
  const sp = s.split;
  if (!sp || !sp.snap) throw new Error('There is no split to undo');
  const top = sp.snap.top;
  const branch = s.worktree && s.worktree.branch;
  const cur = (await gitx(top, ['symbolic-ref', '--short', '-q', 'HEAD'])).out.trim();
  if (branch && cur !== branch) throw new Error(`The worktree is on ${cur || 'a detached HEAD'}, not ${branch}. Check out ${branch} first.`);
  const now = await snapshot.take(top, 'before undoing the split');
  if (now.skipped) throw new Error(`Could not save the files first: ${now.skipped}`);
  sp.undoSnap = now;
  if (sp.snap.head) {
    const r = await gitx(top, ['reset', '-q', '--hard', sp.snap.head]);
    if (!r.ok) throw new Error(r.err);
  }
  await snapshot.restore(sp.snap);
  sp.state = 'undone';
  sp.undoneAt = Date.now();
  return sp;
}

module.exports = { prepare, message, check, undo, MODES };
