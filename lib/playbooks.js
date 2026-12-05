'use strict';
// Playbooks: a saved recipe of steps for a task, run through the follow-up queue. Each step is
// a message to Claude or a step the IDE does itself (second look, pull request), with the
// gate it waits for: the turn before it, passing checks, or you. {task} in a step's text is
// replaced by the task you give when you run it.
//
// store.playbooks = [{ id, name, steps: [{ kind, when, text }], at }]

const crypto = require('crypto');
const store = require('./store');
const followups = require('./followups');

const MAX_STEPS = 12;
const MAX_BOOKS = 50;

const BUILT_IN = {
  id: 'builtin-ship',
  name: 'Plan, build, check, review, ship',
  builtIn: true,
  steps: [
    { kind: 'message', when: 'turn', text: '{task}\n\nStart by reading the relevant code. Then write a short plan: what you will change, where, and how you will test it. Do not change any files yet.' },
    { kind: 'message', when: 'you', text: 'Go ahead with the plan. Make the change with tests, run them, and commit with a clear message.' },
    { kind: 'message', when: 'checks', text: 'The checks pass. Read your whole diff once more for leftovers (debug output, commented-out code, TODOs you added) and anything you missed from the plan. Fix and commit if needed; otherwise say it is ready.' },
    { kind: 'review', when: 'turn', text: '' },
    { kind: 'pr', when: 'you', text: '' },
  ],
};

function all() {
  const st = store.load();
  return [BUILT_IN, ...(Array.isArray(st.playbooks) ? st.playbooks : [])];
}
// The playbooks usable in a folder: the built-in one, yours, then the repository's own
// (.ai-ide/playbooks). A repository playbook with the name of one of yours is still listed.
async function forCwd(cwd) {
  const repoconf = require('./repoconf');
  let found = { books: [], problems: [] };
  try {
    found = repoconf.loadPlaybooks(await repoconf.mainTop(cwd));
  } catch {}
  return { playbooks: [...all(), ...found.books], problems: found.problems };
}
// One playbook by id, looking in the folder's repository for "repo:" ids.
async function resolve(id, cwd) {
  id = String(id || '');
  if (!id.startsWith('repo:')) return get(id);
  const b = (await forCwd(cwd)).playbooks.find((x) => x.id === id);
  if (!b) throw Object.assign(new Error('That repository playbook is missing or not valid any more'), { status: 404 });
  return b;
}
function get(id) {
  const b = all().find((x) => x.id === id);
  if (!b) throw Object.assign(new Error('That playbook no longer exists'), { status: 404 });
  return b;
}

function clean(body) {
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!name) throw new Error('Give the playbook a name');
  const steps = Array.isArray(body.steps) ? body.steps : [];
  if (!steps.length) throw new Error('Add at least one step');
  if (steps.length > MAX_STEPS) throw new Error(`At most ${MAX_STEPS} steps`);
  const out = steps.map((x, i) => {
    const kind = followups.KINDS.includes(x && x.kind) ? x.kind : 'message';
    const when = followups.WHEN.includes(x && x.when) ? x.when : 'turn';
    const text = kind === 'message' ? String((x && x.text) || '').trim() : '';
    if (kind === 'message' && !text) throw new Error(`Step ${i + 1} has no message`);
    if (text.length > 10_000) throw new Error(`Step ${i + 1} is too long`);
    return { kind, when, text };
  });
  if (out[0].kind !== 'message') throw new Error('The first step must be a message to Claude');
  return { name, steps: out };
}
// A repository playbook is untrusted and can change after you approve a schedule or batch, so
// those keep a copy of its steps (id, name, steps) and run that, not the file as it is later.
function pin(book) {
  if (!String(book.id || '').startsWith('repo:')) return { id: book.id, name: book.name };
  return { id: book.id, name: book.name, steps: clean(book).steps };
}
// The playbook for a saved reference: the pinned copy if it has one, else look it up.
async function fromRef(ref, cwd) {
  if (ref && Array.isArray(ref.steps)) return { id: ref.id, name: ref.name, ...clean(ref) };
  return resolve(ref && ref.id, cwd);
}
function save(body) {
  const st = store.load();
  st.playbooks ||= [];
  const c = clean(body);
  if (body.id === BUILT_IN.id) throw new Error('The built-in playbook cannot be changed: save a copy under another name');
  let b = body.id && st.playbooks.find((x) => x.id === body.id);
  if (body.id && !b) throw Object.assign(new Error('That playbook no longer exists'), { status: 404 });
  if (!b) {
    if (st.playbooks.length >= MAX_BOOKS) throw new Error(`At most ${MAX_BOOKS} playbooks`);
    st.playbooks.push((b = { id: crypto.randomUUID().slice(0, 8) }));
  }
  Object.assign(b, c, { at: Date.now() });
  st.playbooks.sort((x, y) => x.name.localeCompare(y.name));
  store.save();
  return b;
}
function remove(id) {
  const st = store.load();
  const before = (st.playbooks || []).length;
  st.playbooks = (st.playbooks || []).filter((x) => x.id !== id);
  if (st.playbooks.length === before) throw Object.assign(new Error('That playbook no longer exists'), { status: 404 });
  store.save();
}

// The steps with the task filled in. A first step without {task} gets the task in front.
function expand(book, task) {
  task = String(task || '').trim();
  const needsTask = book.steps.some((x) => x.text.includes('{task}'));
  if (needsTask && !task) throw new Error('This playbook needs a task: describe what to do');
  if (task.length > 8000) throw new Error('The task is too long (8,000 characters at most)');
  return book.steps.map((x, i) => {
    let text = x.text.split('{task}').join(task);
    if (i === 0 && task && !needsTask) text = `${task}\n\n${text}`;
    return { ...x, text };
  });
}

// The steps for a chat, checked to fit its queue. withFirst: the first step goes in the queue
// too (a chat that is busy); otherwise the caller sends it, then queues the rest with add().
function prepare(s, book, task, { withFirst = false } = {}) {
  const steps = expand(book, task);
  const busy = followups.list(s).length;
  if (busy + steps.length - (withFirst ? 0 : 1) > followups.MAX) throw new Error(`This chat already has ${busy} follow-ups; there is no room for ${steps.length} more steps`);
  return steps;
}
// Queue steps. nudge: false when the first message was just sent; the next turn end moves on.
// unattended: the run started unattended, so its later steps keep the unattended profile.
function add(s, book, steps, { nudge = true, unattended = false } = {}) {
  for (const x of steps) followups.add(s, x.text, x.when, { kind: x.kind, playbook: book.name, nudge, unattended });
}
// Queue a whole playbook behind a busy chat's work.
function queue(s, book, task) {
  const steps = prepare(s, book, task, { withFirst: true });
  add(s, book, steps);
  return steps;
}

module.exports = { all, get, forCwd, resolve, pin, fromRef, save, remove, expand, queue, prepare, add, clean, BUILT_IN, MAX_STEPS };
