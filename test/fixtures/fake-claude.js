#!/usr/bin/env node
'use strict';
// Stands in for `claude -p --input-format stream-json ...` in tests. Reads one user message,
// asks permission for a Write, then reports what it was told and how many images it saw.
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let images = 0;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'user') {
    const c = m.message.content;
    images = Array.isArray(c) ? c.filter((b) => b.type === 'image').length : 0;
    out({ type: 'system', subtype: 'init', session_id: 'fake-session', model: 'fake-model' });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: process.cwd() + '/x.txt', content: 'hi' } }] } });
    out({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: process.cwd() + '/x.txt', content: 'hi' }, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], tool_use_id: 'tu1' } });
  } else if (m.type === 'control_response') {
    const r = m.response.response;
    const text = `decision=${r.behavior} images=${images} remembered=${r.updatedPermissions ? r.updatedPermissions.length : 0}`;
    out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    out({ type: 'result', subtype: 'success', result: text, session_id: 'fake-session', total_cost_usd: 0.001 });
  }
});
rl.on('close', () => process.exit(0));
