'use strict';
const { execFile } = require('child_process');
const path = require('path');
const config = require('./config');
const { claudeJson } = require('./claude-json');

function git(cwd, args) {
  return new Promise((resolve) =>
    execFile(require('./platform').gitBin(), args, { cwd, timeout: 4000, env: require('./platform').childEnv() }, (err, out) => resolve(err ? null : out.trim()))
  );
}
// Like git() but slower commands are allowed and the error text comes back.
function gitx(cwd, args, timeout = 120000) {
  return new Promise((resolve) =>
    execFile(require('./platform').gitBin(), args, { cwd, timeout, maxBuffer: 50 * 1024 * 1024, env: require('./platform').childEnv({ GIT_TERMINAL_PROMPT: '0' }) }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || ''), err: err ? String(stderr || err.message).trim() : '' })
    )
  );
}

// Name, build (commit count), last commit, pushed state and uncommitted files of the repo at cwd.
async function repoInfo(cwd) {
  const raw = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!raw) return null;
  const top = path.resolve(raw); // git prints C:/x on Windows
  const [log, status, count, ahead, branch, upstream] = await Promise.all([
    git(top, ['log', '-1', '--format=%s%x1f%ct']),
    gitx(top, ['status', '--porcelain'], 4000).then((r) => (r.ok ? r.out.replace(/\n+$/, '') : null)), // keep the leading space of " M file"
    git(top, ['rev-list', '--count', 'HEAD']),
    git(top, ['rev-list', '--count', '@{u}..HEAD']),
    git(top, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
  ]);
  const [summary, ts] = (log || '').split('\x1f');
  return {
    name: path.basename(top),
    top,
    path: top,
    branch: branch || null,
    upstream: upstream || null,
    ahead: ahead === null ? null : Number(ahead),
    build: Number(count) || 0,
    summary: summary || '',
    lastCommit: Number(ts) * 1000 || 0,
    pushed: ahead === '0',
    uncommitted: status ? status.split('\n').map((l) => l.slice(3)) : [],
    live: true,
  };
}

const MAX_DIFF = 400_000;
// Everything uncommitted: tracked changes against HEAD plus new files.
async function diff(top) {
  const [tracked, untracked, stat] = await Promise.all([
    gitx(top, ['diff', 'HEAD', '--no-color', '--no-ext-diff']),
    gitx(top, ['ls-files', '--others', '--exclude-standard']),
    gitx(top, ['diff', 'HEAD', '--stat', '--no-color']),
  ]);
  if (!tracked.ok && !/ambiguous argument 'HEAD'/.test(tracked.err)) throw new Error(tracked.err || 'git diff failed');
  const text = tracked.out;
  return {
    diff: text.length > MAX_DIFF ? text.slice(0, MAX_DIFF) : text,
    truncated: text.length > MAX_DIFF,
    stat: stat.out.trim(),
    untracked: untracked.out.split('\n').filter(Boolean),
  };
}

// The secret scanner's verdict on a diff: throws { code: 'secrets', hits } when it finds any
// that the repository's allowlist does not cover.
// diffText: the diff, or null when it could not be read in full; then nothing can be
// vouched for, so the gate refuses (with no hits) unless forced.
const MAX_SCAN = 5_000_000;
async function secretGate(top, diffText, what) {
  const secrets = require('./secrets');
  const repoconf = require('./repoconf');
  const main = await repoconf.mainTop(top);
  if (diffText === null || diffText === undefined) {
    const e = new Error(`The changes that would be ${what} could not be scanned for secrets in full (the diff failed or is over ${MAX_SCAN / 1e6} MB). Check them yourself, then go ahead anyway.`);
    e.code = 'secrets';
    e.hits = [];
    e.incomplete = true;
    e.repo = main;
    throw e;
  }
  const hits = secrets.scanDiff(diffText, { allow: repoconf.get(main).secretsAllow });
  if (!hits.length) return;
  const e = new Error(`${hits.length === 1 ? 'A secret' : `${hits.length} secrets`} would be ${what}: ${hits.slice(0, 3).map((h) => `${h.label} in ${h.file}:${h.line}`).join('; ')}${hits.length > 3 ? '; …' : ''}`);
  e.code = 'secrets';
  e.hits = hits.slice(0, 50);
  e.repo = main;
  throw e;
}
const literal = (files) => ['--literal-pathspecs', ...files];

// Stage everything and commit. Returns the new commit's short hash and subject.
// exclude: paths left out of the commit. force: commit even if the scanner finds secrets.
async function commit(top, message, { exclude = [], force = false } = {}) {
  message = String(message || '').trim();
  if (!message) throw new Error('Write a commit message');
  const add = await gitx(top, ['add', '-A']);
  if (!add.ok) throw new Error(add.err);
  const skip = (Array.isArray(exclude) ? exclude : []).map(String).filter((f) => f && !f.includes('\0')).slice(0, 200);
  if (skip.length) {
    const r = await gitx(top, [...literal([]), 'reset', '-q', '--', ...skip]);
    if (!r.ok && !/ambiguous argument 'HEAD'|unknown revision/.test(r.err)) {
      // A repository with no commits yet: unstage with rm --cached instead.
      const rm = await gitx(top, [...literal([]), 'rm', '-q', '--cached', '--ignore-unmatch', '--', ...skip]);
      if (!rm.ok) throw new Error(rm.err);
    }
  }
  const staged = await gitx(top, ['diff', '--cached', '--quiet']);
  if (staged.ok) throw new Error('Nothing to commit');
  if (!force) {
    const d = await gitx(top, ['diff', '--cached', '--no-color', '--no-ext-diff', '-U0']);
    try {
      await secretGate(top, d.ok && d.out.length <= MAX_SCAN ? d.out : null, 'committed');
    } catch (e) {
      await gitx(top, ['reset', '-q']); // leave nothing staged by this attempt
      throw e;
    }
  }
  const r = await gitx(top, ['commit', '-m', message]);
  if (!r.ok) throw new Error(r.err || 'git commit failed');
  const head = await gitx(top, ['log', '-1', '--format=%h %s']);
  return { commit: head.out.trim() };
}

// Add paths to the repository's .gitignore (once each).
async function ignore(top, files) {
  const fs = require('fs');
  const list = (Array.isArray(files) ? files : []).map((f) => String(f).replace(/\\/g, '/').trim()).filter((f) => f && !/[\r\n\0]/.test(f) && !f.startsWith('..')).slice(0, 100);
  if (!list.length) throw new Error('No files to ignore');
  const file = path.join(top, '.gitignore');
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
  // Escape the characters .gitignore treats as patterns, and anchor at the top.
  const lines = list.map((f) => '/' + f.replace(/^\/+/, '').replace(/([*?[\]!#\\])/g, '\\$1')).filter((l) => !have.has(l));
  if (lines.length) fs.writeFileSync(file, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n');
  // Already tracked files stay tracked unless they leave the index.
  await gitx(top, ['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--', ...list]);
  return { added: lines };
}

// What a push would send that no remote has yet, as one diff for the scanner.
async function unpushedDiff(top) {
  // --cc: also the changes a merge commit itself brings in (a resolved conflict).
  const r = await gitx(top, ['log', '-p', '--cc', '--no-color', '--no-ext-diff', '-U0', '--format=', 'HEAD', '--not', '--remotes'], 60_000);
  return r.ok && r.out.length <= MAX_SCAN ? r.out : null;
}

async function push(top, { force = false } = {}) {
  const branch = (await git(top, ['rev-parse', '--abbrev-ref', 'HEAD'])) || '';
  if (!branch || branch === 'HEAD') throw new Error('Not on a branch, so there is nothing to push');
  if (!force) await secretGate(top, await unpushedDiff(top), 'pushed');
  const remote = (await git(top, ['config', `branch.${branch}.remote`])) || 'origin';
  const r = await gitx(top, ['push', '-u', remote, `HEAD:refs/heads/${branch}`]);
  if (!r.ok) throw new Error(r.err.split('\n').slice(-6).join('\n') || 'git push failed');
  return { branch, remote, output: r.err.trim() };
}

// A compare page on GitHub (or GitLab) for opening a pull request from the current branch.
function webBase(remoteUrl) {
  const u = String(remoteUrl || '').trim();
  let m = u.match(/^git@([^:]+):(.+?)(\.git)?$/) || u.match(/^ssh:\/\/git@([^/:]+)(?::\d+)?\/(.+?)(\.git)?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = u.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}` : null;
}
function compareUrl(base, host, defaultBranch, branch) {
  if (/gitlab/.test(host)) return `${base}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(branch)}&merge_request[target_branch]=${encodeURIComponent(defaultBranch)}`;
  return `${base}/compare/${encodeURIComponent(defaultBranch)}...${encodeURIComponent(branch)}?expand=1`;
}
async function prUrl(top) {
  const branch = await git(top, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') throw new Error('Not on a branch');
  const remote = (await git(top, ['config', `branch.${branch}.remote`])) || 'origin';
  const url = await git(top, ['remote', 'get-url', remote]);
  const base = webBase(url);
  if (!base) throw new Error(`Can't tell the web address of the remote ${remote}${url ? ` (${url})` : ''}`);
  const head = await git(top, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
  const defaultBranch = head ? head.replace(`${remote}/`, '') : 'main';
  if (defaultBranch === branch) throw new Error(`You are on ${branch}, the default branch. Work on another branch to open a pull request.`);
  const pushed = await git(top, ['rev-list', '--count', `${remote}/${branch}..HEAD`]);
  return { url: compareUrl(base, new URL(base).host, defaultBranch, branch), branch, defaultBranch, pushed: pushed === '0' };
}

// Ask Claude for a commit message for the uncommitted changes.
async function suggestMessage(top) {
  const d = await diff(top);
  if (!d.diff && !d.untracked.length) throw new Error('Nothing to commit');
  if (config.get('demo')) return { message: 'Update files', cost: 0 };
  const body = d.diff.slice(0, 40_000);
  const prompt = `Write a git commit message for these changes. First line: imperative mood, at most 60 characters, no trailing period. If the change needs explaining, add a blank line and a short body wrapped at 72 characters. Describe what changed and why, from the diff only.

Files changed:
${d.stat}
${d.untracked.length ? `New files: ${d.untracked.slice(0, 50).join(', ')}` : ''}

<diff>
${body}${d.diff.length > body.length ? '\n[diff truncated]' : ''}
</diff>`;
  const { data, cost } = await claudeJson({ prompt, schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string' } }, required: ['message'] }, model: config.get('suggestModel') || config.get('insightsModel'), timeoutMs: 90_000 });
  return { message: String(data.message || '').trim(), cost };
}

module.exports = { git, gitx, repoInfo, diff, commit, push, prUrl, webBase, suggestMessage, secretGate, ignore, unpushedDiff };
