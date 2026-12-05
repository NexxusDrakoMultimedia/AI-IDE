'use strict';
// One-shot `claude -p` call that returns schema-validated JSON (structured_output).
// No tools, no saved session, run outside any project so no CLAUDE.md or hooks apply.

const platform = require('./platform');
const os = require('os');

const config = require('./config');

// Resolves { data, cost } or rejects with an Error whose message is safe to show.
// `track` (optional) receives the child process so callers can stop it.
function claudeJson({ prompt, schema, model, timeoutMs = 180_000, track }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '', '--no-session-persistence'];
    if (model) args.push('--model', model);
    const bin = config.get('claudeBin');
    let child;
    try {
      child = platform.spawnBin(bin, args, { cwd: os.tmpdir(), env: platform.childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(new Error(e.message));
    }
    if (track) track(child);
    let out = '';
    let err = '';
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      platform.killTree(child, 'SIGTERM');
      done(reject, new Error('Timed out waiting for Claude'));
    }, timeoutMs);
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err = (err + c).slice(-4000)));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('error', (e) => done(reject, new Error(e.code === 'ENOENT' ? `${bin} was not found on PATH. Check Claude Code command in Settings.` : e.message)));
    child.on('close', (code, signal) => {
      if (signal) return done(reject, new Error(`Stopped (${signal})`));
      let res;
      try {
        res = JSON.parse(out);
      } catch {
        return done(reject, new Error(err.trim().slice(0, 300) || `claude exited with code ${code} and no JSON`));
      }
      if (res.is_error || !res.structured_output) return done(reject, new Error(String(res.result || res.subtype || 'No result').slice(0, 300)));
      done(resolve, { data: res.structured_output, cost: res.total_cost_usd || 0 });
    });
  });
}

module.exports = { claudeJson };
