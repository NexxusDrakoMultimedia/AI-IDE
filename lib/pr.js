'use strict';
// Ship from the chat: Claude drafts a pull request's title and body from the branch's commits,
// the IDE pushes the branch and runs `gh pr create`, then polls the PR's state, review and
// checks about once a minute. A failed check's log can go back to Claude.
//
// s.pr = { url, number, state, draft, review, checks: { pass, fail, pending }, failing: [..], at, polledAt, error }

const config = require('./config');
const platform = require('./platform');
const store = require('./store');
const gitlib = require('./git');
const shell = require('./shell');
const { claudeJson } = require('./claude-json');

function gh(args, cwd, { input, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = platform.execFileBin('gh', args, { cwd, timeout, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout || ''), err: err ? (err.code === 'ENOENT' ? 'gh was not found' : String(stderr || err.message).trim()) : '', missing: !!(err && err.code === 'ENOENT') })
      );
    } catch (e) {
      return resolve({ ok: false, out: '', err: e.message });
    }
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // gh may exit before reading it all (EPIPE)
      child.stdin.end(input);
    }
  });
}
let ghState = null; // { ok, at }
async function ghAvailable() {
  if (ghState && Date.now() - ghState.at < 5 * 60_000) return ghState.ok;
  const r = await gh(['--version'], process.cwd(), { timeout: 8000 });
  ghState = { ok: r.ok, at: Date.now() };
  return r.ok;
}
async function noGh(top) {
  const e = new Error('The GitHub CLI (gh) is not installed or not on PATH, so the IDE cannot open the pull request itself. Install it from cli.github.com and run gh auth login, or open the pull request on the web.');
  e.code = 'nogh';
  try {
    e.compare = (await gitlib.prUrl(top)).url;
  } catch {}
  return e;
}

// The folder the chat's branch is checked out in.
async function topOf(s) {
  if (s.worktree && !s.worktree.removed) return s.worktree.path;
  const t = await gitlib.git(s.cwd, ['rev-parse', '--show-toplevel']);
  if (!t) throw new Error('This chat is not in a git repository');
  return require('path').resolve(t);
}
async function baseOf(s, top) {
  if (s.worktree && s.worktree.baseBranch) return s.worktree.baseBranch;
  const branch = await gitlib.git(top, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const remote = (await gitlib.git(top, ['config', `branch.${branch}.remote`])) || 'origin';
  const head = await gitlib.git(top, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
  if (head) return head.replace(`${remote}/`, '');
  // No remote HEAD recorded: the remote's main or master, else a local one.
  for (const ref of [`refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`, 'refs/heads/main', 'refs/heads/master']) {
    if ((await gitlib.gitx(top, ['rev-parse', '-q', '--verify', ref], 5000)).ok) return ref.split('/').pop();
  }
  return 'main';
}

// Ask Claude for a title and body.
async function draft(s) {
  const top = await topOf(s);
  const base = await baseOf(s, top);
  const branch = await gitlib.git(top, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') throw new Error('Not on a branch');
  if (branch === base) throw new Error(`You are on ${base}, the branch a pull request would go into. Work on another branch (a worktree chat has its own).`);
  const [log, stat, diff] = await Promise.all([gitlib.gitx(top, ['log', '--no-color', '--format=- %s%n%b', `${base}..HEAD`]), gitlib.gitx(top, ['diff', '--stat', '--no-color', `${base}...HEAD`]), gitlib.gitx(top, ['diff', '--no-color', '--no-ext-diff', `${base}...HEAD`])]);
  for (const x of [log, stat, diff]) if (!x.ok) throw new Error(`Could not compare ${branch} with ${base}: ${x.err.split('\n').pop() || 'git failed'}`);
  if (!log.out.trim()) throw new Error(`${branch} has no commits that ${base} lacks. Commit the work first.`);
  const asks = s.transcript.filter((t) => t.kind === 'user' && t.text).slice(0, 5).map((t) => `- ${String(t.text).slice(0, 400)}`).join('\n');
  if (config.get('demo') || s.demo) return { title: String(s.title).slice(0, 70), body: `## Summary\n\n${log.out.trim()}\n`, base, branch };
  const prompt = `Write a GitHub pull request title and body for this branch. Title: imperative, at most 70 characters. Body in Markdown: a "## Summary" with 1–5 bullets on what changed and why, then a "## Testing" section with what was run or should be checked. Base it on the commits and diff only; do not invent tests that were not run.

What was asked in the chat:
${asks || '(nothing recorded)'}

Commits:
${log.out.slice(0, 8000)}

Files:
${stat.out.slice(0, 4000)}

<diff>
${diff.out.slice(0, 40_000)}${diff.out.length > 40_000 ? '\n[diff truncated]' : ''}
</diff>`;
  const { data, cost } = await claudeJson({ prompt, schema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title', 'body'] }, model: config.get('suggestModel') || config.get('insightsModel'), timeoutMs: 120_000 });
  return { title: String(data.title || '').trim().slice(0, 200), body: String(data.body || '').trim(), base, branch, cost };
}

const PR_URL = /^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/(\d+)$/;
async function create(s, { title, body, draft: isDraft = false, base } = {}) {
  title = String(title || '').trim();
  if (!title) throw new Error('Write a title');
  if (/[\r\n\0]/.test(title)) throw new Error('The title must be one line');
  const top = await topOf(s);
  if (!(await ghAvailable())) throw await noGh(top);
  base = String(base || (await baseOf(s, top)));
  if (!/^[\w./-]{1,200}$/.test(base) || base.startsWith('-')) throw new Error('That base branch name is not valid');
  const pushed = await gitlib.push(top);
  const args = ['pr', 'create', '--title', title, '--body-file', '-', '--base', base, '--head', pushed.branch];
  if (isDraft) args.push('--draft');
  const r = await gh(args, top, { input: String(body || ''), timeout: 90_000 });
  if (!r.ok) {
    if (r.missing) throw await noGh(top);
    const existing = /already exists:?\s*(https:\/\/\S+)/.exec(r.err);
    if (existing) return attach(s, existing[1].trim());
    throw new Error(r.err.split('\n').slice(-4).join('\n') || 'gh pr create failed');
  }
  const url = r.out.trim().split('\n').pop().trim();
  return attach(s, url, { draft: isDraft });
}
function attach(s, url, extra = {}) {
  const m = PR_URL.exec(url);
  if (!m) throw new Error(`gh did not print a pull request address (${url.slice(0, 200)})`);
  s.pr = { url, number: Number(m[1]), state: 'OPEN', at: Date.now(), checks: null, ...extra };
  s.transcript.push({ kind: 'note', text: `Opened pull request #${m[1]}: ${url}` });
  store.save();
  return s.pr;
}

function summarize(view) {
  const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
  const checks = { pass: 0, fail: 0, pending: 0 };
  const failing = [];
  for (const c of rollup) {
    const concl = String(c.conclusion || c.state || '').toUpperCase();
    const status = String(c.status || '').toUpperCase();
    if (status && status !== 'COMPLETED' && !c.state) checks.pending++;
    else if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(concl)) checks.pass++;
    else if (['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS'].includes(concl) || !concl) checks.pending++;
    else {
      checks.fail++;
      failing.push({ name: c.name || c.context || 'check', url: c.detailsUrl || c.targetUrl || null });
    }
  }
  return { state: view.state || null, draft: !!view.isDraft, review: view.reviewDecision || null, mergedAt: view.mergedAt || null, checks: rollup.length ? checks : null, failing: failing.slice(0, 10) };
}

async function poll(s) {
  if (!s.pr || !s.pr.url) return null;
  const top = await topOf(s).catch(() => s.cwd);
  const r = await gh(['pr', 'view', s.pr.url, '--json', 'state,isDraft,reviewDecision,statusCheckRollup,mergedAt,number,url'], top, { timeout: 30_000 });
  s.pr.polledAt = Date.now();
  if (!r.ok) {
    s.pr.error = r.err.split('\n').pop().slice(0, 300);
    return s.pr;
  }
  try {
    Object.assign(s.pr, summarize(JSON.parse(r.out)), { error: null });
  } catch (e) {
    s.pr.error = `Unexpected output from gh: ${e.message}`;
  }
  return s.pr;
}

// The end of the first failing GitHub Actions run's log, for Claude.
async function failureLog(s) {
  if (!s.pr) throw new Error('This chat has no pull request');
  const f = (s.pr.failing || []).find((x) => x.url && /\/actions\/runs\/\d+/.test(x.url));
  if (!f) throw new Error('No failing GitHub Actions check to read; open the check on GitHub instead');
  const run = /\/actions\/runs\/(\d+)/.exec(f.url)[1];
  const top = await topOf(s).catch(() => s.cwd);
  const r = await gh(['run', 'view', run, '--log-failed'], top, { timeout: 90_000 });
  if (!r.ok) throw new Error(r.err.split('\n').slice(-3).join('\n') || 'gh run view failed');
  // Lines look like "job\tstep\t2026-01-01T00:00:00.0000000Z text"; keep the text.
  const text = r.out.split('\n').map((l) => l.replace(/^[^\t]*\t[^\t]*\t\S+Z /, '')).join('\n');
  return { check: f.name, run, log: shell.tail(text, 150, 12_000) };
}
const failureMessage = (s, f) => `The pull request’s check “${f.check}” failed on GitHub (${s.pr.url}). Find the cause and fix it, then commit and push. The end of the failed log:\n\n\`\`\`\n${f.log}\n\`\`\``;

// Poll open PRs, about once a minute, a few at a time.
let timer = null;
function start({ changed }, everyMs = 60_000) {
  stop();
  const tick = async () => {
    if (!(await ghAvailable())) return;
    const open = store.sessions().filter((s) => s.pr && s.pr.url && !['MERGED', 'CLOSED'].includes(s.pr.state) && !(s.demo || config.get('demo')));
    for (const s of open.slice(0, 20)) {
      // polledAt changes every time; only a real change is saved and sent.
      const sig = () => JSON.stringify({ ...s.pr, polledAt: undefined });
      const before = sig();
      await poll(s).catch(() => {});
      if (sig() !== before) {
        store.save();
        changed(s);
      }
    }
  };
  timer = setInterval(() => tick().catch(() => {}), everyMs);
  timer.unref();
}
function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { draft, create, poll, failureLog, failureMessage, summarize, start, stop, ghAvailable, PR_URL };
