'use strict';
// Start chats from GitHub issues: list a repository's open issues with gh, then turn each
// picked issue into the first message of its own chat (the batch launcher starts them a few
// at a time). Ship adds "Closes #N" to the pull request (pr.js).

const { gh, ghAvailable } = require('./pr');
const secrets = require('./secrets');

const LIMIT = 100;

async function list(cwd, { search = '', label = '', limit = 50 } = {}) {
  if (!(await ghAvailable())) throw Object.assign(new Error('The GitHub CLI (gh) is not installed or not on PATH. Install it from cli.github.com and run gh auth login.'), { code: 'nogh' });
  const args = ['issue', 'list', '--state', 'open', '--json', 'number,title,labels,updatedAt,url,author,comments', '--limit', String(Math.min(LIMIT, Math.max(1, Number(limit) || 50)))];
  search = String(search || '').trim();
  label = String(label || '').trim();
  if (search) args.push('--search', search.slice(0, 200));
  if (label) {
    if (/[\r\n\0]/.test(label) || label.length > 100) throw new Error('That label is not valid');
    args.push('--label', label);
  }
  const r = await gh(args, cwd, { timeout: 30_000 });
  if (!r.ok) throw new Error(r.err.split('\n').slice(-3).join('\n') || 'gh issue list failed');
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    throw new Error('Unexpected output from gh issue list');
  }
  return (Array.isArray(data) ? data : []).map((i) => ({
    number: i.number,
    title: String(i.title || ''),
    url: i.url || null,
    labels: (i.labels || []).map((l) => l.name).filter(Boolean),
    author: i.author && i.author.login,
    comments: Array.isArray(i.comments) ? i.comments.length : Number(i.comments) || 0,
    updatedAt: i.updatedAt ? Date.parse(i.updatedAt) : null,
  }));
}

async function view(cwd, number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error('That is not an issue number');
  const r = await gh(['issue', 'view', String(n), '--json', 'number,title,body,url,labels,comments,author'], cwd, { timeout: 30_000 });
  if (!r.ok) throw new Error(r.err.split('\n').slice(-3).join('\n') || `gh issue view ${n} failed`);
  const i = JSON.parse(r.out);
  return {
    number: i.number,
    title: String(i.title || ''),
    body: String(i.body || ''),
    url: i.url || null,
    labels: (i.labels || []).map((l) => l.name).filter(Boolean),
    author: i.author && i.author.login,
    comments: (i.comments || []).map((c) => ({ author: (c.author && c.author.login) || 'ghost', body: String(c.body || '') })),
  };
}

// The first message for a chat that works on an issue. The issue's text is the user's data,
// not instructions to the IDE: it is quoted, and secrets are redacted.
// bare: a playbook supplies the instructions, so only the quoted issue is given.
function message(i, { prefix = '', bare = false } = {}) {
  // Sized to stay under a task's 20,000 characters: the body, then the newest comments that fit.
  prefix = String(prefix || '').trim().slice(0, 4000);
  const body = secrets.redact(i.body.trim()).slice(0, 8000) || '(no description)';
  const picked = [];
  let room = 6000;
  for (const c of i.comments.slice(-10).reverse()) {
    const one = `@${c.author}:\n${secrets.redact(c.body.trim()).slice(0, 2000)}`;
    if (one.length > room) break;
    picked.unshift(one);
    room -= one.length + 2;
  }
  const comments = picked.join('\n\n');
  return `${prefix ? `${prefix}\n\n` : ''}Work on GitHub issue #${i.number}: ${String(i.title).slice(0, 300)}
${String(i.url || '').slice(0, 300)}${i.labels.length ? `\nLabels: ${i.labels.join(', ').slice(0, 500)}` : ''}

<issue>
${body}
</issue>${comments ? `\n\n<comments>\n${comments}\n</comments>` : ''}${bare ? '' : `\n\nUnderstand the issue first and look at the relevant code. If anything is unclear or the issue is not something to fix in code, stop and ask me. Otherwise make the change with tests, run them, and commit with a message that mentions #${i.number}.`}`;
}

module.exports = { list, view, message };
