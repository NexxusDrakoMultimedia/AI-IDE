'use strict';
// Settings that belong to one repository, not to the IDE: the worktree setup recipe, the
// checks command and the secret scanner's allowlist. Kept in state.json under `repoConfig`, keyed
// by the main checkout's folder, so every worktree of a repository shares them.

const fs = require('fs');
const path = require('path');
const store = require('./store');
const { gitx } = require('./git');

const DEFAULTS = {
  setup: { copy: [], command: '', timeoutSec: 600 },
  checks: { command: '', auto: true, autoFix: 0, timeoutSec: 600 },
  secretsAllow: [],
  protect: [],
};

// The main checkout of the repository cwd is in (for a worktree, the repository it belongs to).
async function mainTop(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const r = await gitx(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 5000);
  if (!r.ok || !r.out.trim()) return null;
  const common = path.resolve(r.out.trim());
  // .../repo/.git → .../repo. A bare or unusual layout falls back to the top of cwd.
  if (path.basename(common) === '.git') return path.dirname(common);
  const top = await gitx(cwd, ['rev-parse', '--show-toplevel'], 5000);
  return top.ok && top.out.trim() ? path.resolve(top.out.trim()) : null;
}

function all() {
  const st = store.load();
  if (!st.repoConfig || typeof st.repoConfig !== 'object' || Array.isArray(st.repoConfig)) st.repoConfig = {};
  return st.repoConfig;
}
function get(top) {
  const c = (top && all()[top]) || {};
  return {
    setup: { ...DEFAULTS.setup, ...(c.setup || {}) },
    checks: { ...DEFAULTS.checks, ...(c.checks || {}) },
    secretsAllow: Array.isArray(c.secretsAllow) ? c.secretsAllow : [],
    protect: Array.isArray(c.protect) ? c.protect : [],
  };
}

function cleanList(v, max = 50) {
  return (Array.isArray(v) ? v : String(v || '').split('\n'))
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, max);
}
// A relative path inside the repository: no absolute paths, no .., no drive letters.
function safeRel(p) {
  const n = p.split(/[\\/]+/).filter(Boolean);
  return !path.isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && n.length && !n.includes('..') ? n.join('/') : null;
}

function update(top, patch = {}) {
  if (!top) throw new Error('Not a git repository');
  const cur = get(top);
  if (patch.setup) {
    const copy = cleanList(patch.setup.copy);
    const bad = copy.filter((p) => !safeRel(p));
    if (bad.length) throw new Error(`Files to copy must be paths inside the repository: ${bad.join(', ')}`);
    const command = String(patch.setup.command ?? cur.setup.command).trim();
    if (command.length > 2000 || /[\r\n\0]/.test(command)) throw new Error('The setup command must be one line');
    const t = Number(patch.setup.timeoutSec ?? cur.setup.timeoutSec);
    cur.setup = { copy: copy.map(safeRel), command, timeoutSec: Number.isFinite(t) ? Math.min(3600, Math.max(10, t)) : 600 };
  }
  if (patch.checks) {
    const command = String(patch.checks.command ?? cur.checks.command).trim();
    if (command.length > 2000 || /[\r\n\0]/.test(command)) throw new Error('The checks command must be one line');
    const t = Number(patch.checks.timeoutSec ?? cur.checks.timeoutSec);
    const fix = Number(patch.checks.autoFix ?? cur.checks.autoFix);
    cur.checks = { command, auto: patch.checks.auto !== undefined ? !!patch.checks.auto : cur.checks.auto, autoFix: Number.isInteger(fix) ? Math.min(5, Math.max(0, fix)) : 0, timeoutSec: Number.isFinite(t) ? Math.min(3600, Math.max(10, t)) : 600 };
  }
  if (patch.protect !== undefined) {
    const list = cleanList(patch.protect, 100);
    const { clean } = require('./protect');
    const bad = list.filter((p) => !clean(p));
    if (bad.length) throw new Error(`Protected paths must be relative to the repository: ${bad.join(', ')}`);
    cur.protect = list.map(clean);
  }
  if (patch.secretsAllow) cur.secretsAllow = cleanList(patch.secretsAllow, 500).filter((f) => /^[0-9a-f]{16}$/.test(f));
  all()[top] = cur;
  store.save();
  return cur;
}
function allowSecret(top, fingerprints) {
  const cur = get(top);
  return update(top, { secretsAllow: [...new Set([...cur.secretsAllow, ...fingerprints])] });
}

// A checks command guessed from the repository's files, or ''.
function detectChecks(top) {
  const has = (f) => fs.existsSync(path.join(top, f));
  try {
    if (has('package.json')) {
      const pkg = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8'));
      const sc = pkg.scripts || {};
      const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
      const run = (s) => (pm === 'npm' ? (s === 'test' ? 'npm test' : `npm run ${s}`) : `${pm} ${s}`);
      const parts = [];
      if (sc.lint) parts.push(run('lint'));
      if (sc.typecheck) parts.push(run('typecheck'));
      if (sc.test && !/no test specified/.test(sc.test)) parts.push(run('test'));
      if (parts.length) return parts.join(' && ');
    }
  } catch {}
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.cfg')) return 'python -m pytest -q';
  if (has('Makefile')) {
    try {
      if (/^test:/m.test(fs.readFileSync(path.join(top, 'Makefile'), 'utf8'))) return 'make test';
    } catch {}
  }
  return '';
}

// Playbooks a repository carries in .ai-ide/playbooks/*.json. The files are untrusted (a
// cloned repository wrote them): each is size-capped, parsed and re-validated like a saved
// playbook, symlinks are skipped, and nothing runs on load. A playbook only runs when someone
// starts it. Returns { books, problems }; ids are "repo:<file name>".
const PB_MAX_FILES = 20;
const PB_MAX_BYTES = 64 * 1024;
function loadPlaybooks(top) {
  const out = { books: [], problems: [] };
  if (!top) return out;
  const dir = path.join(top, '.ai-ide', 'playbooks');
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f)).sort();
  } catch {
    return out;
  }
  const { clean } = require('./playbooks');
  for (const f of names.slice(0, PB_MAX_FILES)) {
    const base = f.replace(/\.json$/i, '');
    try {
      if (!/^[\w.\-]{1,60}$/.test(base)) throw new Error('the file name may only use letters, digits, dots, dashes and underscores');
      const file = path.join(dir, f);
      const st = fs.lstatSync(file);
      if (!st.isFile()) throw new Error('not a regular file');
      if (st.size > PB_MAX_BYTES) throw new Error('larger than 64 KB');
      const body = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
      const c = clean({ name: body.name || base, steps: body.steps });
      out.books.push({ id: `repo:${base}`, name: c.name, steps: c.steps, repo: true });
    } catch (e) {
      out.problems.push(`${f}: ${e.message}`);
    }
  }
  if (names.length > PB_MAX_FILES) out.problems.push(`Only the first ${PB_MAX_FILES} playbook files are read`);
  return out;
}

module.exports = { mainTop, get, update, loadPlaybooks, allowSecret, detectChecks, safeRel, DEFAULTS };
