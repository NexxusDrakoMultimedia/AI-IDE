'use strict';
// Read and edit Claude Code's own configuration: CLAUDE.md, permission rules and hooks in
// settings.json (user and project), and MCP servers through `claude mcp`, which owns them.

const fs = require('fs');
const os = require('os');
const path = require('path');
const platform = require('./platform');
const config = require('./config');

const home = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

// The files for a scope. Project files live in the repository; .local is for you only.
function filesFor(scope, top) {
  if (scope === 'user') return { settings: path.join(home(), 'settings.json'), claudeMd: path.join(home(), 'CLAUDE.md') };
  if (scope === 'project' && top) return { settings: path.join(top, '.claude', 'settings.json'), local: path.join(top, '.claude', 'settings.local.json'), claudeMd: path.join(top, 'CLAUDE.md') };
  throw new Error('Choose user, or a project');
}

function readJson(file) {
  if (!fs.existsSync(file)) return { exists: false, json: {} };
  const text = fs.readFileSync(file, 'utf8');
  try {
    const json = text.trim() ? JSON.parse(text) : {};
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('not an object');
    return { exists: true, json };
  } catch (e) {
    return { exists: true, json: null, error: `${path.basename(file)} is not valid JSON (${e.message}). Fix it by hand first.` };
  }
}

function read(scope, top) {
  const f = filesFor(scope, top);
  const out = { scope, files: {} };
  for (const [k, file] of Object.entries(f)) {
    if (k === 'claudeMd') {
      out.files.claudeMd = { path: file, exists: fs.existsSync(file), text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' };
    } else {
      const r = readJson(file);
      const j = r.json || {};
      out.files[k] = { path: file, exists: r.exists, error: r.error || null, permissions: normPerms(j.permissions), hooks: j.hooks || {}, other: Object.keys(j).filter((x) => x !== 'permissions' && x !== 'hooks') };
    }
  }
  return out;
}

const RULES = ['allow', 'ask', 'deny'];
const MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'];
function normPerms(p) {
  p = p && typeof p === 'object' ? p : {};
  return { allow: arr(p.allow), ask: arr(p.ask), deny: arr(p.deny), additionalDirectories: arr(p.additionalDirectories), defaultMode: p.defaultMode || '' };
}
const arr = (x) => (Array.isArray(x) ? x.filter((v) => typeof v === 'string') : []);

function validatePerms(p) {
  if (!p || typeof p !== 'object') throw new Error('Permissions must be an object');
  const out = {};
  for (const k of [...RULES, 'additionalDirectories']) {
    if (p[k] === undefined) continue;
    if (!Array.isArray(p[k]) || p[k].some((v) => typeof v !== 'string' || !v.trim() || v.length > 500)) throw new Error(`${k} must be a list of rules`);
    out[k] = [...new Set(p[k].map((v) => v.trim()))];
  }
  if (p.defaultMode !== undefined && p.defaultMode !== '' && !MODES.includes(p.defaultMode)) throw new Error('Unknown default mode');
  if (p.defaultMode !== undefined) out.defaultMode = p.defaultMode;
  return out;
}
const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'UserPromptSubmit', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionStart', 'SessionEnd', 'PermissionRequest'];
function validateHooks(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error('Hooks must be an object keyed by event, such as PostToolUse');
  for (const [ev, groups] of Object.entries(h)) {
    if (!/^[A-Za-z]{2,40}$/.test(ev)) throw new Error(`“${ev}” is not a hook event`);
    if (!Array.isArray(groups)) throw new Error(`${ev} must be a list of { matcher, hooks: [...] }`);
    for (const g of groups) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) throw new Error(`Each entry in ${ev} needs a hooks list`);
      for (const x of g.hooks) if (!x || typeof x !== 'object' || typeof x.type !== 'string') throw new Error(`Each hook in ${ev} needs a type, such as "command"`);
    }
  }
  return h;
}

// Write keys into a settings file, keeping everything else in it. A copy of the old file is
// kept in the IDE's data folder (see backupOf), never next to the file, where a commit could pick it up.
function writeSettings(scope, top, which, { permissions, hooks }) {
  const f = filesFor(scope, top);
  const file = which === 'local' ? f.local : f.settings;
  if (!file) throw new Error('That file does not exist for this scope');
  const cur = readJson(file);
  if (cur.error) throw new Error(cur.error);
  const json = cur.json;
  if (permissions !== undefined) {
    const p = { ...(json.permissions || {}), ...validatePerms(permissions) };
    for (const k of Object.keys(p)) if ((Array.isArray(p[k]) && !p[k].length) || p[k] === '') delete p[k];
    if (Object.keys(p).length) json.permissions = p;
    else delete json.permissions;
  }
  if (hooks !== undefined) {
    validateHooks(hooks);
    if (Object.keys(hooks).length) json.hooks = hooks;
    else delete json.hooks;
  }
  atomicWrite(file, JSON.stringify(json, null, 2) + '\n', cur.exists);
  return read(scope, top);
}

const MAX_CLAUDE_MD = 500_000;
function writeClaudeMd(scope, top, text) {
  if (typeof text !== 'string' || text.length > MAX_CLAUDE_MD) throw new Error(`CLAUDE.md must be text under ${MAX_CLAUDE_MD / 1000} KB`);
  const file = filesFor(scope, top).claudeMd;
  atomicWrite(file, text, fs.existsSync(file));
  return read(scope, top);
}

// Where the previous version of a file is kept: <data>/backups/<name>-<hash of its path>.bak.
function backupOf(file) {
  const id = require('crypto').createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 12);
  return path.join(config.get('dataDir'), 'backups', `${path.basename(file)}-${id}.bak`);
}
// Write through a symlink (dotfiles kept in another folder stay linked), keeping the file's mode.
function atomicWrite(file, text, backup) {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {}
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (backup && fs.existsSync(target)) {
    const bak = backupOf(file);
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.copyFileSync(target, bak);
  }
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.chmodSync(tmp, fs.statSync(target).mode);
  } catch {}
  fs.renameSync(tmp, target);
}

// ---- MCP servers, through the CLI so its own files stay consistent.
function cli(args, cwd, timeout = 45000) {
  return new Promise((resolve) =>
    platform.execFileBin(config.get('claudeBin'), args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, env: process.env }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || ''), err: err ? String(stderr || err.message).trim() : '' })
    )
  );
}
// `claude mcp list` prints "name: target - ✓ Connected" per server, after a health check.
async function mcpList(cwd) {
  const r = await cli(['mcp', 'list'], cwd);
  if (!r.ok) throw new Error(r.err || 'claude mcp list failed');
  const servers = [];
  for (const line of r.out.split('\n')) {
    // Names can contain ':' (plugin servers), but not ': '.
    const m = /^(\S.*?):\s+(\S.*?)\s+-\s+(.*)$/.exec(line.trim());
    if (m) servers.push({ name: m[1], target: m[2], status: m[3].replace(/^[✓✗!⚠]\s*/, ''), ok: /✓|connected/i.test(m[3]), plugin: m[1].startsWith('plugin:') });
  }
  return { servers, raw: r.out.trim() };
}
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
async function mcpAdd(cwd, { name, scope = 'local', transport = 'stdio', target, args = [], env = {}, headers = {} }) {
  if (!NAME.test(String(name || ''))) throw new Error('Name: letters, numbers, dot, dash and underscore only');
  if (!['local', 'project', 'user'].includes(scope)) throw new Error('Unknown scope');
  if (!['stdio', 'http', 'sse'].includes(transport)) throw new Error('Unknown transport');
  target = String(target || '').trim();
  if (!target) throw new Error(transport === 'stdio' ? 'Give the command that starts the server' : 'Give the server URL');
  if (transport !== 'stdio' && !/^https?:\/\//.test(target)) throw new Error('The URL must start with http:// or https://');
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw new Error('Arguments must be text');
  const a = ['mcp', 'add', '--scope', scope, '--transport', transport];
  for (const [k, v] of Object.entries(env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Bad variable name ${k}`);
    a.push('--env', `${k}=${v}`);
  }
  for (const [k, v] of Object.entries(headers || {})) {
    if (!/^[A-Za-z0-9-]+$/.test(k) || /[\r\n]/.test(String(v))) throw new Error(`Bad header ${k}`);
    a.push('--header', `${k}: ${v}`);
  }
  a.push('--', name, target, ...args);
  const r = await cli(a, cwd);
  if (!r.ok) throw new Error(r.err || 'claude mcp add failed');
  return r.out.trim();
}
async function mcpRemove(cwd, name, scope) {
  if (!NAME.test(String(name || ''))) throw new Error('Bad server name');
  const a = ['mcp', 'remove', name];
  if (scope) {
    if (!['local', 'project', 'user'].includes(scope)) throw new Error('Unknown scope');
    a.push('--scope', scope);
  }
  const r = await cli(a, cwd);
  if (!r.ok) throw new Error(r.err || 'claude mcp remove failed');
  return r.out.trim();
}

module.exports = { backupOf, MAX_CLAUDE_MD, read, writeSettings, writeClaudeMd, mcpList, mcpAdd, mcpRemove, validatePerms, validateHooks, filesFor, HOOK_EVENTS };
