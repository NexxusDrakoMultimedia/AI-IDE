'use strict';
// Rules from corrections: the IDE notices what you keep doing by hand and offers to make it a
// rule, saved in one click.
//   - a command you denied twice or more  -> a deny rule
//   - a command you allowed three times or more -> an allow rule
//   - a message that corrects Claude ("don't …", "always …", "use X instead") -> a CLAUDE.md line
// Nothing is saved until you press Save; Dismiss hides a suggestion for good.
//
// Each approval card gets card.ruleHint when it is made (see hintFor), so the rule matches what
// Claude Code itself would have suggested when it offered one.

const path = require('path');
const store = require('./store');
const secrets = require('./secrets');
const claudeconfig = require('./claudeconfig');
const { gitx } = require('./git');

const DENY_AT = 2;
const ALLOW_AT = 3;
const MAX_DISMISSED = 500;
// Commands whose second word says what they do: "npm test", "git push", "docker compose".
const TWO_WORD = /^(npm|pnpm|yarn|bun|npx|git|gh|docker|kubectl|cargo|go|pip|pip3|python|python3|node|make|bundle|rails|dotnet|mvn|gradle|terraform|helm|brew|apt|apt-get|uv|poetry|deno|swift|flutter|composer|php)$/;
// Never suggest allowing a whole shell or interpreter: Bash(python:*) allows any program.
const BROAD = /^Bash\((bash|sh|zsh|fish|dash|env|xargs|eval|exec|find|timeout|nohup|nice|time|watch|perl|ruby|lua|php|osascript|powershell|pwsh|cmd|ssh|scp|rsync|sudo|su|doas|curl|wget|rm|dd|chmod|chown|mv|cp|kill|pkill|killall)(:\*)?\)$|^Bash\((python3?|node|deno|bun|npx|pnpx|bunx|uv)( (-\w*|run|exec|x))?(:\*)?\)$|^Bash(\(\*?\))?$/;
// Never suggest allowing these, however often you allowed them.
const RISKY = /\b(rm\s+-[a-z]*[rf]|sudo|curl[^|]*\|\s*(ba)?sh|wget[^|]*\|\s*(ba)?sh|git\s+push\s+.*(--force|-f\b)|git\s+reset\s+--hard|chmod\s+-R|mkfs|dd\s+if=|>\s*\/dev\/)/;

function bashPrefix(cmd) {
  // The first command of a chain, without leading env assignments.
  const first = String(cmd || '').split(/&&|\|\||;|\|/)[0].trim();
  const words = first.split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w));
  if (!words.length || !words[0]) return null;
  const head = words[0].replace(/^.*\//, '');
  if (!/^[\w.+-]+$/.test(head)) return null;
  const second = words[1];
  if (TWO_WORD.test(head)) {
    // "git" alone would allow every git command: only "git status", "npm test" and the like.
    if (second && /^[\w:.-]+$/.test(second) && !second.startsWith('-')) return `${head} ${second}`;
    return null;
  }
  return head;
}

// The rule an approval would make. Claude Code's own suggestion first, when it gave one.
function hintFor(tool, input = {}, suggestions = []) {
  for (const x of Array.isArray(suggestions) ? suggestions : []) {
    if (x && x.type === 'addRules' && Array.isArray(x.rules) && x.rules[0] && x.rules[0].toolName) {
      const r = x.rules[0];
      return r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
    }
  }
  if (tool === 'Bash') {
    const p = bashPrefix(input.command);
    return p ? `Bash(${p}:*)` : null;
  }
  if (tool === 'WebFetch') {
    try {
      return `WebFetch(domain:${new URL(input.url).hostname})`;
    } catch {
      return null;
    }
  }
  if (/^mcp__/.test(tool) || ['WebSearch', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return tool;
  return null;
}

// A message that corrects Claude rather than asking for something new.
const CORRECTION = /^(no[,.!]|nope|stop\b|don'?t\b|do not\b|never\b|always\b|please (don'?t|do not|always|never|stop)\b|you (should|shouldn'?t|must|forgot|need to)\b|that'?s (wrong|not)\b|wrong\b|instead\b|actually\b|remember\b)|\b(instead of|rather than|from now on|every time|in the future|next time)\b/i;

function isCorrection(text) {
  const t = String(text || '').trim();
  return t.length >= 12 && t.length <= 600 && !t.includes('\n\n') && CORRECTION.test(t);
}

// A CLAUDE.md line from a correction, without the chat's context words.
function lineFrom(text) {
  let t = secrets.redact(String(text).trim().replace(/\s+/g, ' '));
  t = t.replace(/^(no|nope|wrong|actually|ok|okay)[,.!:]?\s+/i, '').replace(/^please\s+/i, '');
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!?]$/.test(t)) t += '.';
  return `- ${t}`;
}

const topCache = new Map();
async function topOf(s) {
  // A worktree chat's rules belong to its repository (the worktree's base), removed or not.
  const dir = (s.worktree && s.worktree.base) || s.cwd;
  if (!dir) return null;
  if (topCache.has(dir)) return topCache.get(dir);
  const r = await gitx(dir, ['rev-parse', '--show-toplevel'], 10_000);
  const top = r.ok && r.out.trim() ? path.resolve(r.out.trim()) : null;
  if (top) topCache.set(dir, top); // a folder that is not a repository yet may become one
  return top;
}

const keyOf = (x) => `${x.kind}:${x.top || ''}:${x.rule || x.line}`;
function dismissed() {
  const st = store.load();
  return new Set(Array.isArray(st.rulesDismissed) ? st.rulesDismissed : []);
}

// Rules a settings file already has, so they are not suggested again.
function existing(top) {
  const have = new Set();
  const add = (f) => {
    if (!f || !f.permissions) return;
    for (const k of ['allow', 'deny', 'ask']) for (const r of f.permissions[k] || []) have.add(r);
  };
  try {
    const u = claudeconfig.read('user');
    add(u.files.settings);
  } catch {}
  if (top) {
    try {
      const p = claudeconfig.read('project', top);
      add(p.files.settings);
      add(p.files.local);
      if (p.files.claudeMd && p.files.claudeMd.text) have.add({ md: p.files.claudeMd.text });
    } catch {}
  }
  return have;
}

async function suggest({ sessions = store.sessions() } = {}) {
  const groups = new Map(); // top -> { perms: Map(rule -> {allow, deny, examples, chats}), corrections: [] }
  for (const s of sessions) {
    if (s.demo) continue;
    const top = await topOf(s);
    if (!top) continue;
    if (!groups.has(top)) groups.set(top, { perms: new Map(), corrections: [], repo: s.repo, sid: s.id });
    const g = groups.get(top);
    let seenUser = false;
    for (const t of s.transcript) {
      if (t.kind === 'approval' && t.ruleHint && (t.state === 'denied' || t.state === 'allowed' || t.state === 'always') && !t.timedOut) {
        const e = g.perms.get(t.ruleHint) || { allow: 0, deny: 0, examples: [], chats: new Set(), risky: false };
        if (t.state === 'denied') e.deny++;
        else e.allow++;
        if (t.detail && t.detail.kind === 'command' && RISKY.test(t.detail.text)) e.risky = true;
        e.chats.add(s.number);
        const ex = t.detail && t.detail.kind === 'command' ? t.detail.text.split('\n')[0] : t.summary;
        if (ex && e.examples.length < 3 && !e.examples.includes(ex)) e.examples.push(secrets.redact(String(ex)).slice(0, 200));
        g.perms.set(t.ruleHint, e);
      }
      if (t.kind === 'user' && !t.auto) {
        if (seenUser && isCorrection(t.text)) g.corrections.push({ text: secrets.redact(t.text).slice(0, 600), chat: s.number, at: t.at || s.createdAt });
        seenUser = true;
      }
    }
  }
  const gone = dismissed();
  const out = [];
  for (const [top, g] of groups) {
    const have = existing(top);
    const md = [...have].find((x) => typeof x === 'object');
    for (const [rule, e] of g.perms) {
      const base = { top, repo: g.repo, sid: g.sid, rule, examples: e.examples, chats: [...e.chats].sort((a, b) => a - b) };
      if (have.has(rule)) continue;
      if (e.deny >= DENY_AT && e.deny > e.allow) out.push({ ...base, kind: 'deny', count: e.deny, why: `You denied this ${e.deny} times` });
      else if (e.allow >= ALLOW_AT && !e.deny && !e.risky && !RISKY.test(e.examples.join('\n')) && !BROAD.test(rule) && !/^Bash\((rm|sudo|curl|wget|dd|chmod|chown|mv|cp|git push)\b/.test(rule)) out.push({ ...base, kind: 'allow', count: e.allow, why: `You allowed this ${e.allow} times` });
    }
    const seen = new Set();
    for (const c of g.corrections.slice(-20)) {
      const line = lineFrom(c.text);
      if (seen.has(line) || (md && md.md.includes(line.slice(2)))) continue;
      seen.add(line);
      out.push({ top, repo: g.repo, sid: g.sid, kind: 'claudeMd', line, source: c.text, chats: [c.chat], why: `You corrected Claude in chat ${String(c.chat).padStart(4, '0')}` });
    }
  }
  return out.filter((x) => !gone.has(keyOf(x))).map((x) => ({ ...x, key: keyOf(x) }));
}

// Save one suggestion. scope: 'local' (.claude/settings.local.json, just you), 'project'
// (.claude/settings.json, shared through the repository) or 'user' (every project).
function apply({ kind, rule, line, top, scope }) {
  scope = ['local', 'project', 'user'].includes(scope) ? scope : 'local';
  if (kind === 'claudeMd') {
    line = String(line || '').trim();
    if (!line || line.length > 600 || line.includes('\n')) throw new Error('Write the line to add, on one line');
    if (!line.startsWith('- ')) line = `- ${line}`;
    const where = scope === 'user' ? 'user' : 'project';
    const cur = claudeconfig.read(where, where === 'project' ? top : undefined).files.claudeMd;
    if (cur.text.includes(line)) return { saved: false, path: cur.path, note: 'CLAUDE.md already has that line' };
    const text = cur.text.trim() ? `${cur.text.replace(/\s*$/, '')}\n${line}\n` : `# Notes for Claude\n\n${line}\n`;
    claudeconfig.writeClaudeMd(where, where === 'project' ? top : undefined, text);
    return { saved: true, path: cur.path };
  }
  if (kind !== 'allow' && kind !== 'deny') throw new Error('Unknown kind of rule');
  rule = String(rule || '').trim();
  if (!rule || rule.length > 500 || !/^[\w-]+(\(.+\))?$/.test(rule)) throw new Error('That is not a permission rule');
  const where = scope === 'user' ? 'user' : 'project';
  const which = scope === 'local' ? 'local' : 'settings';
  const cur = claudeconfig.read(where, where === 'project' ? top : undefined).files[which === 'local' ? 'local' : 'settings'];
  if (cur.error) throw new Error(cur.error);
  const list = cur.permissions[kind] || [];
  if (list.includes(rule)) return { saved: false, path: cur.path, note: 'That rule is already there' };
  // The other list must not keep the opposite rule.
  const other = kind === 'allow' ? 'deny' : 'allow';
  claudeconfig.writeSettings(where, where === 'project' ? top : undefined, which, { permissions: { [kind]: [...list, rule], [other]: (cur.permissions[other] || []).filter((r) => r !== rule) } });
  return { saved: true, path: cur.path };
}

function dismiss(key) {
  key = String(key || '').slice(0, 1200);
  if (!key) throw new Error('Nothing to dismiss');
  const st = store.load();
  st.rulesDismissed = [...(Array.isArray(st.rulesDismissed) ? st.rulesDismissed : []).filter((k) => k !== key), key].slice(-MAX_DISMISSED);
  store.save();
}

module.exports = { suggest, apply, dismiss, hintFor, bashPrefix, isCorrection, lineFrom, topOf, DENY_AT, ALLOW_AT };
