'use strict';
const { execFile } = require('child_process');
const path = require('path');

function git(cwd, args) {
  return new Promise((resolve) =>
    execFile('git', args, { cwd, timeout: 4000 }, (err, out) => resolve(err ? null : out.trim()))
  );
}

// Name, build (commit count), last commit, pushed state and uncommitted files of the repo at cwd.
async function repoInfo(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const [log, status, count, ahead] = await Promise.all([
    git(top, ['log', '-1', '--format=%s%x1f%ct']),
    git(top, ['status', '--porcelain']),
    git(top, ['rev-list', '--count', 'HEAD']),
    git(top, ['rev-list', '--count', '@{u}..HEAD']),
  ]);
  const [summary, ts] = (log || '').split('\x1f');
  return {
    name: path.basename(top),
    top,
    build: Number(count) || 0,
    summary: summary || '',
    lastCommit: Number(ts) * 1000 || 0,
    pushed: ahead === '0',
    uncommitted: status ? status.split('\n').map((l) => l.slice(3)) : [],
    live: true,
  };
}

module.exports = { git, repoInfo };
