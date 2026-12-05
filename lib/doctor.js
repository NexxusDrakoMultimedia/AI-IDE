'use strict';
// First-run setup check: is everything the IDE needs on this machine, and if not, how to fix it.
// Each row: { id, label, ok, warn, detail, fix }.

const fs = require('fs');
const path = require('path');
const config = require('./config');
const platform = require('./platform');

function run(bin, args, timeout = 10000) {
  return new Promise((resolve) => {
    try {
      platform.execFileBin(bin, args, { timeout, env: platform.childEnv() }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? (err.code === 'ENOENT' ? 'not found' : String(stderr || err.message).trim().slice(0, 300)) : null })
      );
    } catch (e) {
      resolve({ ok: false, out: '', err: e.message });
    }
  });
}

async function check({ port, host, orphans, resume } = {}) {
  const bin = config.get('claudeBin');
  const [ver, auth, git] = await Promise.all([run(bin, ['--version']), run(bin, ['auth', 'status']), run(platform.gitBin(), ['--version'])]);
  const rows = [];
  rows.push({
    id: 'cli',
    label: 'Claude Code is installed',
    ok: ver.ok,
    detail: ver.ok ? `${ver.out} (${bin})` : `${bin}: ${ver.err}`,
    fix: ver.ok ? null : 'Install Claude Code (npm install -g @anthropic-ai/claude-code, or the installer from claude.com/claude-code), or set the full path under Settings → Claude Code → Claude Code command.',
  });
  let status = null;
  try {
    status = JSON.parse(auth.out);
  } catch {}
  const key = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  const signedIn = key || !!(status && status.loggedIn);
  rows.push({
    id: 'auth',
    label: 'Signed in',
    ok: ver.ok && signedIn,
    warn: ver.ok && !status && !key,
    detail: !ver.ok ? 'Needs Claude Code first' : key ? 'An API key is set in the server’s environment' : status ? (status.loggedIn ? `Signed in${status.authMethod ? ` (${status.authMethod})` : ''}` : 'Not signed in') : `Could not tell: ${auth.err || 'unexpected output from claude auth status'}`,
    fix: ver.ok && !signedIn ? 'Run claude in a terminal on this machine and type /login, then check again.' : null,
  });
  rows.push({
    id: 'git',
    label: 'git is installed',
    ok: git.ok,
    detail: git.ok ? git.out : git.err,
    fix: git.ok ? null : platform.WIN ? 'Install Git for Windows from git-scm.com, then restart the IDE.' : 'Install git with your package manager (apt install git, brew install git), then restart the IDE.',
  });
  if (platform.WIN) {
    const sh = platform.bash();
    rows.push({ id: 'bash', label: 'Git Bash is available', ok: !!sh, detail: sh ? sh.bin : 'Not found', fix: sh ? null : 'Claude Code on Windows needs Git Bash: install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to bash.exe.' });
  }
  const dir = config.get('dataDir');
  let writable = false;
  let err = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    writable = true;
  } catch (e) {
    err = e.message;
  }
  rows.push({ id: 'data', label: 'Data folder is writable', ok: writable, detail: writable ? dir : `${dir}: ${err}`, fix: writable ? null : 'Choose another folder with IDE_DATA_DIR (or --data), or fix its permissions.' });
  rows.push({ id: 'port', label: 'Listening', ok: !!port, detail: port ? `http://${host === '0.0.0.0' || host === '::' ? 'localhost' : host || 'localhost'}:${port}` : 'Not listening', fix: port ? null : 'Another program may use the port: start with --port or PORT=… .' });
  if (orphans && orphans.count) {
    rows.push({ id: 'orphans', label: 'Leftover worktrees and branches', ok: false, warn: true, detail: `${orphans.count} worktree${orphans.count === 1 ? '' : 's'} or ide/ branch${orphans.count === 1 ? '' : 'es'} no chat owns${orphans.dirty ? `, ${orphans.dirty} with uncommitted files` : ''}`, fix: 'Open Settings → Server → Leftover worktrees to adopt, archive or delete them. Nothing is deleted without keeping your work.' });
  }
  if (resume && resume.count) {
    const names = resume.chats.map((c) => `${String(c.number).padStart(4, '0')} “${c.title}”`).join(', ');
    rows.push({ id: 'sessions', label: 'Chats whose Claude session file is missing', ok: false, warn: true, detail: `${resume.count} chat${resume.count === 1 ? '' : 's'} point${resume.count === 1 ? 's' : ''} at a Claude session that is no longer on disk: ${names}${resume.count > resume.chats.length ? ' and more' : ''}`, fix: 'Send a message in the chat. It will offer to continue in a new session with a summary of the chat, or to try again unchanged. Nothing is lost.' });
  }
  // A warning does not stop chats from running, but the page shows it as one, not as a tick.
  return { ok: rows.every((r) => r.ok || r.warn), warn: rows.some((r) => !r.ok && r.warn), rows, demo: !!config.get('demo') };
}

module.exports = { check };
