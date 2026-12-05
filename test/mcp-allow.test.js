// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-mcp-test-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');
process.env.FAKE_MCP_DUMP = path.join(tmp, 'mcp-dump.json');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj);
fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({
  mcpServers: { docs: { command: 'node', args: ['docs.js'], env: { DOCS_TOKEN: 'SECRET-TOKEN-1' } }, other: { type: 'http', url: 'https://example.invalid/mcp' } },
}));
fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { local1: { command: 'x' } } }));

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const cc = require('../lib/claudeconfig');

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};
const lastArgs = () => JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n').pop());
const idle = (s) => until(() => s.status !== 'working' && !runner.isRunning(s.id));
const turn = async (s, text, opts) => {
  const before = s.transcript.length;
  runner.send(s.id, text, opts);
  await until(() => runner.isRunning(s.id) || s.transcript.length > before + 1);
  await idle(s);
};
const mk = () => store.create({ cwd: proj, title: 'mcp' });

test('parseAllow and resolveAllow', () => {
  assert.strictEqual(cc.parseAllow(''), null);
  assert.deepStrictEqual(cc.parseAllow('-'), []);
  assert.deepStrictEqual(cc.parseAllow('a, b ,a'), ['a', 'b']);
  assert.deepStrictEqual(cc.resolveAllow(['a', 'b'], ['b', 'c']), ['b']);
  assert.deepStrictEqual(cc.resolveAllow(null, ['c']), ['c']);
  assert.strictEqual(cc.resolveAllow(null, null), null);
});

test('mcpConfigured lists names without definitions', () => {
  const list = cc.mcpConfigured(proj);
  assert.deepStrictEqual(list.map((x) => x.name).sort(), ['docs', 'local1', 'other']);
  assert.ok(!JSON.stringify(list).includes('SECRET-TOKEN-1'));
});

test('default passes no MCP flags', async () => {
  const s = mk();
  await turn(s, 'plain one');
  const a = lastArgs();
  assert.ok(!a.includes('--mcp-config') && !a.includes('--strict-mcp-config'));
});

test('a chat allow-list builds a private strict config and removes it after the turn', async () => {
  const s = mk();
  s.prefs = { mcp: ['docs', 'missing'] };
  await turn(s, 'plain two');
  const a = lastArgs();
  assert.ok(a.includes('--strict-mcp-config'));
  const dump = JSON.parse(fs.readFileSync(process.env.FAKE_MCP_DUMP, 'utf8'));
  assert.strictEqual(a[a.indexOf('--mcp-config') + 1], dump.file);
  assert.deepStrictEqual(Object.keys(JSON.parse(dump.text).mcpServers), ['docs']);
  if (process.platform !== 'win32') assert.strictEqual(dump.mode, 0o600);
  await until(() => !fs.existsSync(dump.file));
  assert.ok(!fs.existsSync(path.dirname(dump.file)));
  assert.ok(!JSON.stringify(s.transcript).includes('SECRET-TOKEN-1'));
});

test('unattended setting limits servers; an empty chat list means none', async () => {
  config.update({ unattendedMcp: 'other', unattendedNoSnapshot: 'allow' });
  const s = mk();
  await turn(s, 'plain three', { unattended: true });
  let dump = JSON.parse(fs.readFileSync(process.env.FAKE_MCP_DUMP, 'utf8'));
  assert.deepStrictEqual(Object.keys(JSON.parse(dump.text).mcpServers), ['other']);
  config.update({ unattendedMcp: '' });
  const n = mk();
  n.prefs = { mcp: [] };
  await turn(n, 'plain four');
  dump = JSON.parse(fs.readFileSync(process.env.FAKE_MCP_DUMP, 'utf8'));
  assert.deepStrictEqual(JSON.parse(dump.text).mcpServers, {});
});

test('a failed allowed server raises a card; unrestricted chats stay quiet', async () => {
  process.env.FAKE_MCP_FAILED = 'docs,other';
  try {
    const s = mk();
    s.prefs = { mcp: ['docs'] };
    await turn(s, 'plain five');
    const cards = s.transcript.filter((t) => t.kind === 'warning' && t.mcp);
    assert.strictEqual(cards.length, 1);
    assert.match(cards[0].title, /docs/);
    assert.ok(!/other/.test(cards[0].title));
    const q = mk();
    await turn(q, 'plain six');
    assert.strictEqual(q.transcript.filter((t) => t.mcp).length, 0);
  } finally {
    delete process.env.FAKE_MCP_FAILED;
  }
});

test('project .mcp.json servers are left out until Claude itself has approved them', () => {
  const local1 = () => cc.mcpConfigured(proj).find((x) => x.name === 'local1');
  assert.strictEqual(local1().approved, false);
  assert.deepStrictEqual(cc.writeMcpConfig(proj, ['docs', 'local1']).names, ['docs']);
  const cj = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  const orig = fs.readFileSync(cj, 'utf8');
  try {
    const j = JSON.parse(orig);
    j.projects = { [proj]: { enabledMcpjsonServers: ['local1'] } };
    fs.writeFileSync(cj, JSON.stringify(j));
    assert.strictEqual(local1().approved, true);
    const m = cc.writeMcpConfig(proj, ['docs', 'local1']);
    assert.deepStrictEqual(m.names.sort(), ['docs', 'local1']);
    cc.dropMcpConfig(m.dir);
    // A disabled entry wins over enable-all.
    j.projects = { [proj]: { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['local1'] } };
    fs.writeFileSync(cj, JSON.stringify(j));
    assert.strictEqual(local1().approved, false);
    j.projects = { [proj]: { enableAllProjectMcpServers: true } };
    fs.writeFileSync(cj, JSON.stringify(j));
    assert.strictEqual(local1().approved, true);
  } finally {
    fs.writeFileSync(cj, orig);
  }
});

test('project keys match with either slash and, on Windows, any letter case', () => {
  const projects = { 'C:/Users/x/proj': { mcpServers: { s: { command: 'x' } } } };
  assert.ok(cc.findProject(projects, 'C:\\Users\\x\\proj', true).mcpServers.s);
  assert.ok(cc.findProject(projects, 'c:\\users\\X\\proj\\', true).mcpServers.s);
  assert.deepStrictEqual(cc.findProject(projects, 'c:\\users\\x\\proj', false), {});
  assert.deepStrictEqual(cc.findProject(projects, 'C:\\Users\\x\\other', true), {});
  // Local-scope servers are found through an injected .claude.json that uses forward slashes.
  const cj = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  const orig = fs.readFileSync(cj, 'utf8');
  try {
    const j = JSON.parse(orig);
    j.projects = { [proj.replace(/\\/g, '/') + '/']: { mcpServers: { viaslash: { command: 'y' } } } };
    fs.writeFileSync(cj, JSON.stringify(j));
    assert.ok(cc.mcpConfigured(proj).some((x) => x.name === 'viaslash' && x.scope === 'local'));
  } finally {
    fs.writeFileSync(cj, orig);
  }
});
