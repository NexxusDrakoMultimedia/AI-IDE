#!/usr/bin/env node
'use strict';
// Stands in for `claude -p --input-format stream-json ...` in tests. Echoes each user message
// when it starts on it (as --replay-user-messages does). A message containing "plain" gets a streamed reply with no
// tools; any other asks permission for a Write, then reports what it was told and how many
// images it saw. FAKE_USAGE=1 also emits a rate_limit_event.
if (process.argv.includes('--version')) {
  process.stdout.write('9.9.9 (Claude Code)\n');
  process.exit(0);
}
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\n');
  process.exit(0);
}
// One-shot --json-schema calls (second review, PR drafts, insights): read the prompt from stdin
// and answer with structured_output. A review of a diff that contains BLOCKME is blocking.
if (process.argv.includes('--json-schema')) {
  const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);
  let prompt = '';
  process.stdin.on('data', (c) => (prompt += c));
  process.stdin.on('end', () => {
    if (process.env.FAKE_ARGS_FILE) require('fs').appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(['json-schema', prompt.slice(0, 2000)]) + '\n');
    let data;
    if (schema.properties && schema.properties.winner) {
      // Best of N: score the attempts in the prompt; the one whose diff says WINME wins.
      const parts = [...prompt.matchAll(/<attempt label="([A-D])">([\s\S]*?)<\/attempt>/g)];
      const win = (parts.find((m) => /WINME/.test(m[2])) || parts[0] || [])[1] || 'none';
      data = { attempts: parts.map((m) => ({ label: m[1], score: m[1] === win ? 9 : 4, strengths: `strong ${m[1]}`, weaknesses: `weak ${m[1]}` })), winner: win, summary: `${win} does what was asked.` };
    } else if (schema.properties && schema.properties.verdict) {
      const file = (/^=== (\S+)/m.exec(prompt) || [])[1] || 'unknown';
      data = /BLOCKME/.test(prompt)
        ? { verdict: 'blocking', summary: 'It deletes the user table.', notes: [{ file, line: 1, severity: 'bug', title: 'Drops data', detail: 'BLOCKME removes everything.' }, { file, severity: 'nit', title: 'Naming', detail: 'Rename it.' }] }
        : { verdict: 'looks-good', summary: 'Matches the request.', notes: [] };
    } else {
      data = {};
      for (const [k, v] of Object.entries(schema.properties || {})) data[k] = v.type === 'array' ? [] : v.type === 'boolean' ? false : v.type === 'integer' || v.type === 'number' ? 0 : `fake ${k}`;
    }
    const delay = Number(process.env.FAKE_JSON_DELAY || 0);
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: data, total_cost_usd: 0.002 }));
      process.exit(0);
    }, delay);
  });
  return;
}
// FAKE_MISSING_SESSION=1: resuming fails as it does when the session file is gone.
if (process.env.FAKE_MISSING_SESSION && process.argv.includes('--resume')) {
  process.stdin.resume();
  process.stderr.write(`No conversation found with session ID: ${process.argv[process.argv.indexOf('--resume') + 1]}\n`);
  process.exit(1);
}
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let images = 0;
let turns = 0;
let cost = 0;
const textOf = (c) => (typeof c === 'string' ? c : c.filter((b) => b.type === 'text').map((b) => b.text).join(''));
const queue = [];
// --fork-session makes the CLI start a new session id, as the real one does.
const SID = process.argv.includes('--fork-session') ? 'fake-fork-session' : 'fake-session';
const AT = process.argv.includes('--resume-session-at') ? process.argv[process.argv.indexOf('--resume-session-at') + 1] : null;
let busy = false;
function result(text) {
  cost += 0.001;
  out({ type: 'assistant', uuid: `msg-${SID}-${turns}`, message: { content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', result: text, session_id: SID, total_cost_usd: cost, usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 } });
  busy = false;
  next();
}
function next() {
  if (busy || !queue.length) return;
  busy = true;
  const m = queue.shift();
  // Like the real CLI, a queued message is echoed when work on it starts.
  out({ type: 'user', isReplay: true, message: m.message });
  const c = m.message.content;
  turns++;
  images = Array.isArray(c) ? c.filter((b) => b.type === 'image').length : 0;
  if (turns === 1) out({ type: 'system', subtype: 'init', session_id: SID, model: 'fake-model', tools: ['Read', 'Write', 'Bash'], mcp_servers: (process.env.FAKE_MCP_FAILED ? process.env.FAKE_MCP_FAILED.split(',') : []).map((name) => ({ name, status: 'failed' })).concat([{ name: 'docs', status: 'connected' }]), slash_commands: ['compact', 'review'], skills: ['pdf'], permissionMode: 'default', claude_code_version: '9.9.9' });
  if (process.env.FAKE_USAGE) out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1900000000 } });
  const text = textOf(c);
  if (process.env.FAKE_ARGS_FILE) require('fs').appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(process.argv.slice(2)) + '\n');
  // Records the --mcp-config file as it is while the turn runs, and its mode.
  if (process.env.FAKE_MCP_DUMP && process.argv.includes('--mcp-config')) {
    const f = process.argv[process.argv.indexOf('--mcp-config') + 1];
    const fs = require('fs');
    fs.writeFileSync(process.env.FAKE_MCP_DUMP, JSON.stringify({ file: f, mode: fs.statSync(f).mode & 0o777, text: fs.readFileSync(f, 'utf8') }));
  }
  // "envdump" writes this process's environment to FAKE_ENV_FILE as JSON.
  if (/envdump/.test(text) && process.env.FAKE_ENV_FILE) {
    require('fs').writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify(process.env));
    return result('env dumped');
  }
  // "edit:NAME=TEXT" writes a file in the folder and replies, so snapshots have something to rewind.
  const edit = /edit:(\S+?)=(\S+)/.exec(text);
  if (edit) {
    require('fs').writeFileSync(require('path').join(process.cwd(), edit[1]), edit[2] + '\n');
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tw' + turns, name: 'Write', input: { file_path: process.cwd() + '/' + edit[1], content: edit[2] } }] } });
    return result(`wrote ${edit[1]}`);
  }
  // "claim:pass|fail|none|stale" runs npm test (or not) and then says the tests pass.
  const claim = /claim:(pass|fail|none|stale)/.exec(text);
  if (claim) {
    const k = claim[1];
    if (k !== 'none') {
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cb' + turns, name: 'Bash', input: { command: 'npm test' } }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cb' + turns, is_error: k === 'fail', content: k === 'fail' ? 'FAIL test/a.test.js\n1 failed' : '# pass 12\n# fail 0' }] } });
    }
    if (k === 'stale') {
      require('fs').writeFileSync(require('path').join(process.cwd(), 'late.txt'), 'late\n');
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cw' + turns, name: 'Write', input: { file_path: process.cwd() + '/late.txt', content: 'late' } }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cw' + turns, content: 'ok' }] } });
    }
    return result('Done. All tests pass.');
  }
  // "loop:N" runs the same Bash command N times, slowly, for the watchdog.
  const loop = /loop:(\d+)/.exec(text);
  if (loop) {
    let i = 0;
    const tick = () => {
      if (i++ >= Number(loop[1])) return result('looped');
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `lp${turns}-${i}`, name: 'Bash', input: { command: 'npm test' } }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `lp${turns}-${i}`, content: 'FAIL 1 test' }] } });
      setTimeout(tick, 60);
    };
    return tick();
  }
  if (/todos/.test(text)) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'td' + turns, name: 'TodoWrite', input: { todos: [{ content: 'Read the code', status: 'completed', activeForm: 'Reading the code' }, { content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing the bug' }, { content: 'Run tests', status: 'pending', activeForm: 'Running tests' }] } }] } });
    return result('made a list');
  }
  if (/subagent/.test(text)) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ag1', name: 'Agent', input: { description: 'Find the config', subagent_type: 'Explore', prompt: 'Look for config files' } }] } });
    out({ type: 'system', subtype: 'task_started', tool_use_id: 'ag1', description: 'Find the config' });
    out({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'tool_use', id: 'sub1', name: 'Grep', input: { pattern: 'config' } }] } });
    out({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'text', text: 'Found it in lib/config.js' }] } });
    out({ type: 'system', subtype: 'task_notification', tool_use_id: 'ag1', status: 'completed', summary: 'Config lives in lib/config.js', usage: { total_tokens: 1234, tool_uses: 1, duration_ms: 2000 } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ag1', content: [{ type: 'text', text: 'Config lives in lib/config.js' }] }] } });
    return result('the subagent found it; dev server at http://localhost:5173/');
  }
  if (/makeplan/.test(text)) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'pl' + turns, name: 'ExitPlanMode', input: { plan: '# Plan\n1. Do it' } }] } });
    out({ type: 'control_request', request_id: 'req-' + turns, request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '# Plan\n1. Do it', planFilePath: '/tmp/plan.md' }, tool_use_id: 'pl' + turns, permission_suggestions: [{ type: 'setMode', mode: (/makeplan:(\w+)/.exec(text) || [])[1] || 'acceptEdits', destination: 'session' }] } });
    return;
  }
  // "askbash:CMD" asks to run a Bash command (approvals, rules from corrections).
  const ab = /askbash:(.+)$/m.exec(text);
  if (ab) {
    const input = { command: ab[1].trim(), description: 'run it' };
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ab' + turns, name: 'Bash', input }] } });
    out({ type: 'control_request', request_id: 'req-' + turns, request: { subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: 'ab' + turns, permission_suggestions: [] } });
    return;
  }
  if (/plain/.test(text)) {
    const reply = `echo: ${text}${AT ? ` (forked at ${AT})` : ''}`;
    out({ type: 'stream_event', event: { type: 'message_start' } });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    for (const part of [reply.slice(0, 4), reply.slice(4)]) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } } });
    setTimeout(() => result(reply), Number(process.env.FAKE_DELAY || 0));
    return;
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: process.cwd() + '/x.txt', content: 'hi' } }] } });
  out({ type: 'control_request', request_id: 'req-' + turns, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: process.cwd() + '/x.txt', content: 'hi' }, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], tool_use_id: 'tu1' } });
}
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'user') {
    queue.push(m);
    next();
  } else if (m.type === 'control_response') {
    const r = m.response.response;
    result(`decision=${r.behavior} images=${images} remembered=${r.updatedPermissions ? r.updatedPermissions.length : 0}`);
  }
});
let closed = false;
rl.on('close', () => (closed = true));
setInterval(() => closed && !busy && !queue.length && process.exit(0), 20);
