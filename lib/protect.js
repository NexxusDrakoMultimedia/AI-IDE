'use strict';
// Protected paths: files Claude must ask before editing (CI workflows, migrations, CLAUDE.md,
// .claude/ …). They come from Settings (every repository) plus the repository's own list,
// written gitignore-style from the repository's top. Each turn gets them as Claude Code
// permission rules through --settings: "ask" rules normally, "deny" rules when unattended.
// Merge uses the same patterns to warn when a chat's changes touch them.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('./config');
const repoconf = require('./repoconf');

// Repository tops by folder, looked up once (synchronously: a turn starts from sync code).
const cache = new Map(); // cwd → { at, top, main }
function tops(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit;
  let r = null;
  try {
    const out = execFileSync(require('./platform').gitBin(), ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim().split('\n');
    const top = path.resolve(out[0]);
    const common = path.resolve(out[1] || '');
    r = { top, main: path.basename(common) === '.git' ? path.dirname(common) : top };
  } catch {}
  cache.set(cwd, { at: Date.now(), ...(r || { top: null, main: null }) });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return r;
}

const split = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,\n]/)).map((x) => String(x).trim()).filter(Boolean);
// Clean one pattern: relative, forward slashes, no '..'.
function clean(p) {
  p = String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').includes('..') || /[\0\r\n()]/.test(p)) return null;
  return p.slice(0, 200);
}
// Settings' list plus the repository's.
function patternsFor(main) {
  const extra = main ? repoconf.get(main).protect || [] : [];
  return [...new Set([...split(config.get('protectPaths')), ...split(extra)].map(clean).filter(Boolean))].slice(0, 100);
}

// gitignore-style: a pattern with no slash (other than a trailing one) matches at any depth;
// a trailing slash means everything inside; ** spans folders, * and ? stay inside one.
function toRegExp(p) {
  let pat = p.endsWith('/') ? `${p}**` : p;
  if (!pat.replace(/\/\*\*$/, '').includes('/')) pat = `**/${pat}`;
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*' && pat[i + 1] === '*') {
      if (pat[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i++;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A folder name also covers what is inside it.
  return new RegExp(`^${re}(?:/.*)?$`);
}
function matching(files, patterns) {
  const res = patterns.map((p) => ({ p, re: toRegExp(p) }));
  const hits = [];
  for (const f of files) {
    const rel = String(f).replace(/\\/g, '/');
    const m = res.find((x) => x.re.test(rel));
    if (m) hits.push({ file: rel, pattern: m.p });
  }
  return hits;
}

// Claude Code's absolute path form: //abs/path (Windows drives as //c/...).
function absRule(top, p) {
  let abs = top.replace(/\\/g, '/');
  const drive = /^([a-z]):\//i.exec(abs);
  if (drive) abs = `/${drive[1].toLowerCase()}/${abs.slice(3)}`;
  abs = abs.replace(/\/+$/, '');
  let pat = p.endsWith('/') ? `${p}**` : p;
  if (!pat.replace(/\/\*\*$/, '').includes('/')) pat = `**/${pat}`;
  return `Edit(/${abs}/${pat})`;
}

// Permission rules for a turn in folder cwd: { ask: [...] } or { deny: [...] }, or null.
// The repository's own checkout (a worktree has its own) anchors the paths; the list comes
// from the main checkout's settings.
function rulesFor(cwd, { unattended = false } = {}) {
  const t = tops(cwd);
  if (!t || !t.top) return null;
  const pats = patternsFor(t.main);
  if (!pats.length) return null;
  const rules = pats.map((p) => absRule(t.top, p));
  return unattended ? { deny: rules } : { ask: rules };
}
// The checks command for the repository cwd is in (the claim checker counts it as a test run).
function checksCommandFor(cwd) {
  const t = tops(cwd);
  return t && t.main ? repoconf.get(t.main).checks.command : '';
}

module.exports = { rulesFor, patternsFor, matching, toRegExp, absRule, tops, checksCommandFor, clean };
