'use strict';
// AI IDE server: static UI, JSON API and a server-sent event stream.
// No dependencies. Start with `npm start` (real Claude Code) or `npm run demo`.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const store = require('./lib/store');
const runner = require('./lib/runner');
const insights = require('./lib/insights');
const suggest = require('./lib/suggest');
const uploads = require('./lib/uploads');
const worktree = require('./lib/worktree');
const importer = require('./lib/import');
const auth = require('./lib/auth');
const files = require('./lib/files');
const terminal = require('./lib/terminal');
const schedule = require('./lib/schedule');
const snapshot = require('./lib/snapshot');
const spend = require('./lib/spend');
const P = require('./lib/parse');
const preview = require('./lib/preview');
const claudeconfig = require('./lib/claudeconfig');
// For browsers on other machines, previews go through a proxy on the next port.
const PREVIEW_PORT = Number(process.env.IDE_PREVIEW_PORT) || null;
let previewStarted = null; // the proxy's port once it listens
const { toMarkdown } = require('./lib/exportmd');
const gitlib = require('./lib/git');
const { repoInfo } = gitlib;
const platform = require('./lib/platform');
const setup = require('./lib/setup');
const checks = require('./lib/checks');
const batch = require('./lib/batch');
const overlap = require('./lib/overlap');
const doctor = require('./lib/doctor');
const resume = require('./lib/resume');
const orphans = require('./lib/orphans');
const dirs = require('./lib/dirs');
const prlib = require('./lib/pr');
const repoconf = require('./lib/repoconf');
const secrets = require('./lib/secrets');
const alerts = require('./lib/alerts');
const followups = require('./lib/followups');
const digest = require('./lib/digest');
const review = require('./lib/review');
const protect = require('./lib/protect');
const issues = require('./lib/issues');
const wrapup = require('./lib/wrapup');
const handoff = require('./lib/handoff');
const actions = require('./lib/actions');
const webpush = require('./lib/webpush');
const diffnotes = require('./lib/diffnotes');
const shot = require('./lib/shot');
const playbooks = require('./lib/playbooks');
const waitfor = require('./lib/waitfor');
const split = require('./lib/split');
const judge = require('./lib/judge');
const report = require('./lib/report');
const rules = require('./lib/rules');
const share = require('./lib/share');
const audit = require('./lib/audit');

const config = require('./lib/config');
const PORT = config.get('port');
const HOST = config.get('host');
const BUILD = require('./package.json').version;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

const clients = new Set();
function broadcast(type, data) {
  if (type === 'session' && data && Array.isArray(data.transcript)) {
    // Give new transcript items a time (for the catch-up briefing), and check for alerts.
    digest.stamp(data);
    try {
      alerts.scan(data);
    } catch (e) {
      console.error(`Alert scan: ${e.message}`);
    }
  }
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    // A browser that was logged out (or lost its login to a password change) stops getting updates.
    if (auth.enabled() && !auth.validKey(res.authKey)) {
      clients.delete(res);
      res.end();
      continue;
    }
    res.write(msg);
  }
}
runner.onChange((s) => broadcast('session', s));
runner.onUsage((u) => broadcast('usage', u));
terminal.onEvent((ev) => {
  broadcast('term', ev);
  // A dev server's address in the terminal offers a preview.
  if (ev.chunk) {
    const s = store.get(ev.id);
    const before = s && JSON.stringify(s.previewPorts || []);
    if (s) runner.notePorts(s, ev.chunk);
    if (s && JSON.stringify(s.previewPorts || []) !== before) {
      store.save();
      broadcast('session', s);
    }
  }
});
spend.onEvent((ev) => broadcast('budget', ev));
spend.onEvent((ev) => {
  if (ev.type !== 'forecast') return;
  const usd = (n) => `$${n.toFixed(2)}`;
  alerts.notify({ key: 'spend-forecast', kind: 'budget', problem: true, title: 'Spend is on pace to pass your daily budget', text: `Today’s estimated spend is ${usd(ev.spent)} and the pace points to about ${usd(ev.projected)} by midnight, against a budget of ${usd(ev.budget)}.` });
});
schedule.start({ send: (id, text, opts) => runner.send(id, text, opts), playbook: (s, ref, task, opts) => runPlaybookOn(s, ref, task, (t) => runner.send(s.id, t, opts), opts), isRunning: runner.isRunning, changed: (s) => broadcast('session', s) });
const changed = (s) => broadcast('session', s);
setup.init({ send: (id, text, opts) => runner.send(id, text, opts), changed });
checks.init({ send: (id, text) => runner.send(id, text), changed, done: (s) => followups.checksDone(s) });
followups.init({ send: (id, text, o) => runner.send(id, text, { auto: 'queued', unattended: !!(o && o.unattended) }), changed, isRunning: (id) => runner.isRunning(id), checksGate: (s) => checks.gate(s), checksRunning: (id) => checks.isRunning(id), runChecks: (s) => checks.request(s), step: playbookStep });
// The steps a playbook runs itself: the second look (stops on blocking problems) and a draft
// pull request (titled and described by the model, as the Pull request button does).
async function playbookStep(s, kind) {
  if (kind === 'review') {
    if (budgetRefusal()) return { ok: false, reason: budgetRefusal() };
    const r = await review.run(s);
    if (!r) return { ok: false, reason: 'The chat was removed' };
    if (r.verdict === 'blocking') return { ok: false, reason: `The second look found blocking problems: ${P.short(r.summary || '', 200)} Fix them (Send to Claude in the review panel), then Resume.` };
    return { ok: true, text: `Second look: ${r.verdict === 'looks-good' ? 'looks good' : 'some concerns'}. ${P.short(r.summary || '', 300)}` };
  }
  if (kind === 'pr') {
    if (s.pr && s.pr.state === 'OPEN') return { ok: true, text: `This chat already has pull request #${s.pr.number}.` };
    if (budgetRefusal()) return { ok: false, reason: budgetRefusal() };
    const d = await prlib.draft(s);
    if (d.cost) {
      s.suggestCost = (s.suggestCost || 0) + d.cost;
      spend.record({ session: s, kind: 'pr', usd: d.cost });
    }
    await prlib.create(s, { title: d.title, body: d.body, draft: true, base: d.base });
    return { ok: true };
  }
  return { ok: false, reason: `Unknown step ${kind}` };
}
// A queue left from before a restart has no turn end or checks run left to send it: pause it
// with the reason, so the panel offers Resume.
for (const s of store.sessions()) {
  followups.clearRunning(s);
  if (followups.list(s).length && !s.followupsPaused) s.followupsPaused = 'The IDE restarted; resume to send';
}
review.init({ changed, send: (id, text) => runner.send(id, text) });
alerts.init({ port: PORT, host: HOST });
// A new chat's first message: worktree setup first (messages wait for it), then the turn.
// Look up the worktree's setup recipe first: with one, setup starts and holds the message;
// without, the message goes straight to Claude (no "waiting for setup" note).
// With ref ({ id }), text is the task for that playbook: its first step goes out now and the
// rest wait in the follow-up queue.
async function startChat(s, text, ref) {
  if (s.worktree && !s.worktree.removed) {
    const recipe = await setup.recipeOf(s.worktree).catch(() => null);
    if (setup.needed(recipe)) setup.start(s);
  }
  const go = (t) => runner.send(s.id, t, { auto: 'batch' });
  return ref ? runPlaybookOn(s, ref, text, go, { unattended: !!s.unattended }) : go(text);
}
// Resolve a playbook (yours or the repository's), send its first step with `send`, then queue
// the rest. Nothing is queued when the first step cannot be sent.
async function runPlaybookOn(s, ref, task, send, opts = {}) {
  const book = await playbooks.fromRef(ref, s.cwd);
  const steps = playbooks.prepare(s, book, task);
  const r = await send(steps[0].text);
  playbooks.add(s, book, steps.slice(1), { nudge: false, unattended: !!opts.unattended });
  return r;
}
batch.init({ start: startChat, changed });
waitfor.init({
  changed,
  start: async (s, w) => {
    if (budgetRefusal()) throw new Error(budgetRefusal());
    if (w.worktree && !s.worktree) {
      s.worktree = await worktree.create(s.cwd, s.number, s.title === 'New chat' ? w.text : s.title);
      s.cwd = s.worktree.cwd;
      store.save();
      changed(s);
    }
    await startChat(s, w.text);
  },
});
// After a turn: start the checks, then (once they are queued) the next follow-up.
runner.onTurnEnd(async (s, info) => {
  try {
    await checks.afterTurn(s, { error: info.error || info.stopped });
  } finally {
    await followups.turnEnded(s, info);
  }
});
runner.onTurnEnd((s, info) => batch.turnEnded(s, info));
runner.onTurnEnd((s, info) => waitfor.turnEnded(s, info));
// A split's turn ended: check the files are as they were, with nothing left over.
runner.onTurnEnd(async (s) => {
  if (!s.split || s.split.state !== 'running') return;
  try {
    const sp = await split.check(s);
    if (sp && sp.state === 'changed') s.transcript.push({ kind: 'warning', title: 'The split changed the work', sub: `${sp.problem}. Undo puts the branch back as it was before the split.` });
    else if (sp) s.transcript.push({ kind: 'note', text: `Split into ${sp.commits} commit${sp.commits === 1 ? '' : 's'}; the files are exactly as before.` });
  } catch (e) {
    s.split.state = 'changed';
    s.split.problem = `Could not check the split: ${e.message}`;
  }
  store.save();
  changed(s);
});
// Screenshot the preview after a turn that changed front-end files, when the chat asks for it.
runner.onTurnEnd(async (s, info) => {
  const auto = s.prefs && s.prefs.autoShot;
  if (!auto || info.error || info.stopped || !auto.port) return;
  try {
    if (!(await shot.changedFrontEnd(s))) return;
    const r = await shot.take({ port: auto.port, path: auto.path || '/', size: auto.size || 'desktop' });
    s.transcript.push({ kind: 'shot', image: r.image, url: r.url, size: r.size, at: Date.now(), auto: true });
    store.save();
    changed(s);
    // Send only after a turn of yours (not one answering the last screenshot), and not when Claude asked you something.
    const lastUser = [...s.transcript].reverse().find((t) => t.kind === 'user' && !t.steer);
    const fromShot = lastUser && /^(This is the preview after your last change\.\n\n)?Here is a screenshot of /.test(lastUser.text || '');
    if (auto.send && !fromShot && !runner.isRunning(s.id) && !followups.list(s).length && s.status !== 'waiting' && !s.questions && !s.choice && !s.needsApproval) runner.send(s.id, shot.message(r, 'This is the preview after your last change.'), { images: [r.image] });
  } catch (e) {
    s.transcript.push({ kind: 'note', text: `Could not take the automatic screenshot: ${e.message}` });
    changed(s);
  }
});
prlib.start({ changed, send: (id, text, opts) => runner.send(id, text, opts), isRunning: (id) => runner.isRunning(id) });
insights.onChange((s) => broadcast('session', s));
suggest.onChange((s) => broadcast('session', s));

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    let b = '';
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      b += c;
      if (b.length > max) {
        over = true;
        b = '';
        reject(Object.assign(new Error(`Request is over ${Math.round(max / 1e6)} MB`), { status: 413 }));
      }
    });
    req.on('end', () => {
      if (over) return;
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

// Live git state for every repo the sessions run in, merged over the stored demo repos.
async function repos() {
  const st = store.load();
  const byName = new Map((st.repos || []).map((r) => [r.name, { ...r }]));
  const live = new Map(); // top -> info
  const worktreeOwner = new Map(); // worktree folder -> session
  for (const s of store.sessions()) if (s.worktree && !s.worktree.removed) worktreeOwner.set(s.worktree.path, s);
  // One git lookup per folder, not per chat.
  const dirs = [...new Set(store.sessions().filter((s) => !(s.worktree && s.worktree.removed)).map((s) => s.cwd))].filter((d) => d && fs.existsSync(d));
  for (const dir of dirs) {
    const info = await repoInfo(dir);
    if (!info || live.has(info.top) || !info.lastCommit) continue;
    const owner = worktreeOwner.get(info.top);
    if (owner) {
      info.worktreeOf = { session: owner.id, number: owner.number, base: path.basename(owner.worktree.base) };
      info.name = `${info.worktreeOf.base} · ${String(owner.number).padStart(4, '0')}`;
    }
    byName.delete(info.name);
    live.set(info.top, info);
  }
  return [...byName.values(), ...[...live.values()].map(({ top, ...r }) => r)].sort((a, b) => b.lastCommit - a.lastCommit);
}

// Git actions run only in repositories that a chat works in.
async function knownRepo(p) {
  if (!p || typeof p !== 'string' || !path.isAbsolute(p)) return null;
  for (const cwd of new Set(store.sessions().map((s) => s.cwd))) {
    if (!cwd || !fs.existsSync(cwd)) continue;
    const top = await gitlib.git(cwd, ['rev-parse', '--show-toplevel']);
    if (top && path.resolve(top) === path.resolve(p)) return path.resolve(top);
  }
  return null;
}

function listFiles(dir) {
  const root = path.resolve(dir);
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.') && d.name !== 'node_modules')
    .map((d) => ({ name: d.name, dir: d.isDirectory(), path: path.join(root, d.name) }))
    .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
}

// The API can run commands, so it only answers this machine's own pages:
// - the Host header must be local (blocks DNS rebinding),
// - a request that changes something must be JSON (a cross-site page cannot send that
//   without a CORS preflight, which this server never approves) and, if the browser
//   sends an Origin, it must be this server.
// Host name without port, lower case, IPv6 in brackets: "[::1]:4317" -> "[::1]", "fe80::1" -> "[fe80::1]".
function hostName(h) {
  h = String(h || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const colons = (h.match(/:/g) || []).length;
  if (colons > 1) return `[${h}]`; // bare IPv6 address
  return colons === 1 ? h.slice(0, h.indexOf(':')) : h;
}
// Port in a Host header ("[::1]:4317" -> "4317"); this server speaks plain HTTP, so 80 by default.
function portOf(h) {
  const m = String(h || '').match(/(?:^|\]|[^:]):(\d+)$/);
  return m ? m[1] : '80';
}
// Loopback names, the address the server listens on (unless it is a wildcard), and any
// extra names in IDE_ALLOWED_HOSTS (comma separated) for setups that serve other machines.
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
if (!['0.0.0.0', '[::]', ''].includes(hostName(HOST))) ALLOWED_HOSTS.add(hostName(HOST));
for (const h of String(process.env.IDE_ALLOWED_HOSTS || '').split(',')) if (h.trim()) ALLOWED_HOSTS.add(hostName(h));
function guard(req) {
  const host = hostName(req.headers.host);
  // With a password on, the login cookie proves who is asking, so any address may be used.
  if (!auth.enabled() && !ALLOWED_HOSTS.has(host)) return `This server only answers ${[...ALLOWED_HOSTS].join(', ')}. Add other names to IDE_ALLOWED_HOSTS, or set a password.`;
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return 'Requests must be JSON';
  const origin = req.headers.origin;
  if (origin) {
    let o;
    try {
      o = new URL(origin);
    } catch {
      return 'Bad origin';
    }
    const originPort = o.port || (o.protocol === 'https:' ? '443' : '80');
    if (hostName(o.host) !== host || originPort !== portOf(req.headers.host)) return 'Cross-site requests are not allowed';
  }
  return null;
}

function run(bin, args, timeout = 10000) {
  return new Promise((resolve) =>
    platform.execFileBin(bin, args, { timeout, env: platform.childEnv() }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? (err.code === 'ENOENT' ? `${bin} was not found` : String(stderr || err.message).trim().slice(0, 300)) : null })
    )
  );
}

// Which account the CLI uses, whether an API key overrides it, and estimated spend.
async function account() {
  const bin = config.get('claudeBin');
  const [ver, auth] = await Promise.all([run(bin, ['--version']), run(bin, ['auth', 'status'])]);
  let status = null;
  try {
    status = JSON.parse(auth.out);
  } catch {}
  const apiKeySet = !!process.env.ANTHROPIC_API_KEY;
  const authTokenSet = !!process.env.ANTHROPIC_AUTH_TOKEN;
  const method = status && status.authMethod ? String(status.authMethod) : null;
  let billing;
  if (!status && !apiKeySet && !authTokenSet) billing = { kind: 'unknown', text: `Could not check the sign-in: ${auth.err || 'claude auth status gave unexpected output'}. Check Claude Code command under Claude Code.` };
  else if (apiKeySet || authTokenSet) billing = { kind: 'api', text: `An ${apiKeySet ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'} is set in the server's environment, so chats bill API credits. Unset it and restart to use a subscription sign-in.` };
  else if (method && /api.?key/i.test(method)) billing = { kind: 'api', text: 'Claude Code is signed in with an API key, so chats bill API credits.' };
  else if (status && status.loggedIn) billing = { kind: 'signin', text: 'Claude Code is signed in to an Anthropic account. A claude.ai Pro or Max sign-in uses your subscription limits; a Console sign-in bills API credits. Run /status in Claude Code to see which.' };
  else billing = { kind: 'none', text: 'Claude Code is not signed in. Run claude, then /login, on this machine.' };

  const sessions = store.sessions().filter((s) => !s.demo);
  const sum = (k) => sessions.reduce((n, s) => n + (s[k] || 0), 0);
  const top = sessions
    .map((s) => ({ id: s.id, number: s.number, title: s.title, total: (s.cost || 0) + (s.insightsCost || 0) + (s.suggestCost || 0) }))
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);
  return {
    cli: { ok: ver.ok, version: ver.out || null, error: ver.err },
    loggedIn: !!(status && status.loggedIn),
    authMethod: method,
    apiKeySet,
    authTokenSet,
    billing,
    spend: { chats: sum('cost'), miner: sum('insightsCost'), suggestions: sum('suggestCost'), commits: store.load().commitMessageCost || 0, top },
  };
}

function isLoopback(h) {
  const n = hostName(h);
  return n === 'localhost' || n === '[::1]' || /^127\./.test(n);
}
function isHttps(req) {
  return req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
}

function settingsPayload() {
  return { ...config.describe(), auth: { enabled: auth.enabled(), host: HOST, loopback: isLoopback(HOST) }, file: config.FILE, machine: config.get('machineName') || os.hostname().split('.')[0], client: config.clientValues() };
}

async function api(req, res, url) {
  const blocked = guard(req);
  if (blocked) return json(res, 403, { error: blocked });
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const method = req.method;

  if (parts[0] === 'search' && parts.length === 1 && method === 'GET') {
    return json(res, 200, require('./lib/search').search(store.sessions(), url.searchParams.get('q') || '', { limit: url.searchParams.get('limit'), archived: url.searchParams.get('archived') !== '0' }));
  }
  if (parts[0] === 'auth' && method === 'GET') return json(res, 200, { enabled: auth.enabled(), loggedIn: auth.enabled() && auth.isLoggedIn(req) });
  if (parts[0] === 'login' && method === 'POST') {
    const ip = req.socket.remoteAddress || '?';
    if (!auth.begin(ip)) return json(res, 429, { error: 'Another login attempt is still being checked. Try again in a moment.' });
    try {
      const body = await readBody(req, 10_000);
      if (!auth.enabled()) return json(res, 400, { error: 'No password is set, so there is nothing to log in to' });
      const ok = auth.verify(body.password);
      await new Promise((r) => setTimeout(r, ok ? 0 : auth.delayFor(ip)));
      if (!ok) {
        auth.failed(ip);
        audit.recordLimited('login-failed', ip, { actor: 'anonymous', ip, detail: { device: auth.labelOf(req.headers['user-agent']) } });
        return json(res, 401, { error: 'Wrong password' });
      }
      auth.succeeded(ip);
      auth.setCookie(res, auth.newLogin(req.headers['user-agent'], ip), isHttps(req));
      const newAddr = auth.noteAddress(ip, auth.labelOf(req.headers['user-agent']));
      audit.record('login', { actor: 'user', ip, detail: { device: auth.labelOf(req.headers['user-agent']), newAddress: newAddr } });
      return json(res, 200, { ok: true });
    } finally {
      auth.end(ip);
    }
  }
  if (parts[0] === 'logout' && method === 'POST') {
    if (auth.enabled() && auth.isLoggedIn(req)) audit.record('logout', { ip: req.socket.remoteAddress });
    auth.logout(req);
    auth.clearCookie(res);
    broadcast('ping', {}); // closes this browser's event streams
    return json(res, 200, { ok: true });
  }

  if (parts[0] === 'devices') {
    if (method === 'GET') return json(res, 200, { enabled: auth.enabled(), devices: auth.devices(req) });
    if (method === 'POST') {
      const body = await readBody(req, 2000);
      if (body.action !== 'revoke') return json(res, 400, { error: 'Unknown action' });
      const r = auth.revokeDevice(body.id, req);
      if (!r) return json(res, 404, { error: 'That device is no longer signed in' });
      audit.record('device-revoked', { ip: req.socket.remoteAddress, detail: { device: String(body.id).slice(0, 12), own: r.current } });
      if (r.current) auth.clearCookie(res);
      broadcast('ping', {}); // closes the revoked device's event streams
      return json(res, 200, { ok: true, devices: auth.devices(req), current: r.current });
    }
    return json(res, 405, { error: 'Not allowed' });
  }
  if (parts[0] === 'audit' && method === 'GET') {
    if (parts[1] === 'verify') return json(res, 200, audit.verify());
    return json(res, 200, { events: audit.recent(url.searchParams.get('limit') || 30) });
  }
  if (parts[0] === 'settings') {
    if (method === 'GET' && !parts[1]) return json(res, 200, settingsPayload());
    if (method === 'GET' && parts[1] === 'account') return json(res, 200, await account());
    if (method === 'POST' && !parts[1]) {
      const body = await readBody(req);
      const passwordChange = Object.prototype.hasOwnProperty.call(body, 'passwordHash');
      if (passwordChange && body.passwordHash === null && !process.env.IDE_PASSWORD && !isLoopback(HOST))
        return json(res, 400, { error: `The server listens on ${HOST}, so it needs a password. Restart it on 127.0.0.1 before removing the password.` });
      const wasDemo = config.get('demo');
      try {
        config.update(body);
        audit.record('settings-changed', { ip: req.socket.remoteAddress, detail: { keys: Object.keys(body) } }); // names only, never values
        // Turning automatic PR fixes back on lifts a pause left by Stop everything.
        if (body.prAutoFix === true) for (const x of store.sessions()) if (x.pr && x.pr.auto && x.pr.auto.paused) x.pr.auto = { ...x.pr.auto, paused: null };
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      if (!config.get('terminal')) terminal.closeAll(); // turning it off stops running commands
      if (config.get('demo') !== wasDemo) {
        // Demo mode off: the sample chats go. On, with no chats: the samples come in.
        const { seeded, removed } = store.syncDemo();
        for (const id of removed) {
          runner.stop(id);
          insights.stop(id);
          suggest.stop(id);
          terminal.close(id);
          broadcast('removed', { id });
        }
        if (seeded || removed.length) broadcast('demo', { seeded, removed: removed.length });
      }
      if (passwordChange) {
        // Everyone logs in again with the new password; this browser stays logged in.
        auth.logoutAll();
        audit.record('devices-signed-out', { ip: req.socket.remoteAddress, detail: { reason: 'password changed' } });
        if (auth.enabled()) auth.setCookie(res, auth.newLogin(req.headers['user-agent'], req.socket.remoteAddress), isHttps(req));
        broadcast('ping', {}); // closes event streams of browsers that were logged out
      }
      const payload = settingsPayload();
      broadcast('settings', { machine: payload.machine, demo: config.get('demo'), client: payload.client });
      return json(res, 200, payload);
    }
    if (method === 'POST' && parts[1] === 'test-cli') {
      const body = await readBody(req);
      let bin;
      try {
        bin = config.validate(config.SETTINGS.find((s) => s.key === 'claudeBin'), body.bin ?? config.get('claudeBin'));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      const r = await run(bin, ['--version'], 8000);
      return json(res, 200, { ok: r.ok, version: r.out || null, error: r.err });
    }
  }
  if (parts[0] === 'prompts') {
    const st = store.load();
    st.prompts ||= [];
    if (method === 'GET' && !parts[1]) return json(res, 200, st.prompts);
    if (method === 'POST' && !parts[1]) {
      const body = await readBody(req, 200_000);
      const name = String(body.name || '').trim().slice(0, 80);
      const text = String(body.text || '').trim();
      if (!name || !text) return json(res, 400, { error: 'A saved prompt needs a name and some text' });
      if (text.length > 50_000) return json(res, 400, { error: 'That prompt is too long (50,000 characters at most)' });
      let p = body.id && st.prompts.find((x) => x.id === body.id);
      if (body.id && !p) return json(res, 404, { error: 'That saved prompt no longer exists' });
      if (!p) st.prompts.push((p = { id: crypto.randomUUID(), createdAt: Date.now() }));
      Object.assign(p, { name, text, updatedAt: Date.now() });
      st.prompts.sort((a, b) => a.name.localeCompare(b.name));
      store.save();
      broadcast('prompts', st.prompts);
      return json(res, 200, p);
    }
    if (method === 'DELETE' && parts[1]) {
      const before = st.prompts.length;
      st.prompts = st.prompts.filter((x) => x.id !== parts[1]);
      if (st.prompts.length === before) return json(res, 404, { error: 'That saved prompt no longer exists' });
      store.save();
      broadcast('prompts', st.prompts);
      return json(res, 200, { ok: true });
    }
  }
  if (parts[0] === 'preview' && method === 'POST') {
    const body = await readBody(req);
    const port = Number(body.port);
    if (!preview.validPort(port) || port === PORT) return json(res, 400, { error: 'Choose a port between 1024 and 65535' });
    const local = isLoopback(hostName(req.headers.host));
    // IDE_PREVIEW_URL: where browsers reach the proxy when something in front of the IDE
    // (an HTTPS reverse proxy, a tunnel) forwards a separate address to it.
    const proxyUrl = process.env.IDE_PREVIEW_URL && /^https?:\/\//.test(process.env.IDE_PREVIEW_URL) ? process.env.IDE_PREVIEW_URL.replace(/\/?$/, '/') : null;
    const proxied = !local && (previewStarted || proxyUrl);
    if (proxied) res.setHeader('Set-Cookie', preview.cookieFor(port, isHttps(req)));
    let note = null;
    if (!local && !proxied) {
      if (!auth.enabled()) note = 'Previews from another device need a password (Settings → Remote access) and a restart.';
      else if (isLoopback(HOST)) note = 'The IDE listens only on this machine, so the preview proxy is off. Start it with --host 0.0.0.0, or set IDE_PREVIEW_URL to the address your reverse proxy forwards to the preview port.';
      else note = 'The preview proxy is not running (see the server log). Showing the port directly.';
    } else if (!local && isHttps(req) && !proxyUrl) note = `The preview opens on port ${previewStarted} over plain HTTP. Behind an HTTPS proxy, forward a second address to that port and set IDE_PREVIEW_URL.`;
    return json(res, 200, { direct: !proxied, proxyPort: proxied && !proxyUrl ? previewStarted : null, proxyUrl, note });
  }
  if (parts[0] === 'orphans') {
    // Worktrees and ide/ branches no chat owns. Actions name an item by an id from the list, never a path.
    if (method === 'GET') return json(res, 200, { items: await orphans.list() });
    const body = await readBody(req, 5_000);
    try {
      if (body.action === 'adopt') {
        const r = await orphans.adopt(body.id);
        broadcast('session', r.session);
        return json(res, 200, { adopted: true, id: r.session.id, items: await orphans.list() });
      }
      if (body.action === 'archive') return json(res, 200, { ...(await orphans.archive(body.id)), items: await orphans.list() });
      if (body.action === 'delete') return json(res, 200, { ...(await orphans.remove(body.id)), items: await orphans.list() });
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
    return json(res, 400, { error: 'Unknown action' });
  }
  if (parts[0] === 'state-backups') {
    // Rolling backups of state.json: list them, make one, restore one, dismiss the recovery notice.
    if (method === 'GET') return json(res, 200, store.backups());
    const body = await readBody(req, 5_000);
    try {
      if (body.action === 'backup') return json(res, 200, { name: store.backupNow(), ...store.backups() });
      if (body.action === 'restore') {
        // Modules keep the chat objects they were given, so nothing may be mid-run when they are replaced.
        const busy = store.sessions().find((s) => runner.isRunning(s.id) || checks.isRunning(s.id) || setup.isRunning(s) || (Array.isArray(s.setupQueue) && s.setupQueue.length));
        if (runner.runningIds().length || busy) return json(res, 409, { error: 'A chat is still working (a turn, its checks or its worktree setup). Stop it or wait for it to finish, then restore.' });
      }
      if (body.action === 'restore') return json(res, 200, { ...store.restore(String(body.name || '')), ...store.backups() });
      if (body.action === 'dismiss') return store.dismissNotice(), json(res, 200, store.backups());
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    return json(res, 400, { error: 'Unknown action' });
  }
  if (parts[0] === 'push') {
    // Web Push: the phone app subscribes; alerts reach it even with the page closed.
    if (method === 'GET') return json(res, 200, { publicKey: webpush.publicKey(), subs: webpush.list() });
    const body = await readBody(req, 20_000);
    try {
      if (body.action === 'subscribe') return json(res, 200, { sub: webpush.add(body.subscription, body.label) });
      if (body.action === 'remove') return json(res, 200, { ok: webpush.remove(String(body.id || body.endpoint || '')) });
      if (body.action === 'test') return json(res, 200, { sent: await webpush.sendAll({ title: 'AI IDE', body: 'Notifications reach this device.', url: '/' }) });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    return json(res, 400, { error: 'Unknown action' });
  }
  if (parts[0] === 'playbooks') {
    if (method === 'GET') {
      const cwd = String(url.searchParams.get('cwd') || '');
      return json(res, 200, cwd && fs.existsSync(cwd) ? await playbooks.forCwd(cwd) : { playbooks: playbooks.all(), problems: [] });
    }
    try {
      if (method === 'POST' && !parts[1]) return json(res, 200, { playbook: playbooks.save(await readBody(req, 200_000)) });
      if (method === 'DELETE' && parts[1]) return playbooks.remove(parts[1]), json(res, 200, { ok: true });
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
    return json(res, 404, { error: 'Not found' });
  }
  if (method === 'GET' && parts[0] === 'report') return json(res, 200, report.compute(Number(url.searchParams.get('days')) || 30));
  if (parts[0] === 'rules') {
    if (method === 'GET') return json(res, 200, { suggestions: await rules.suggest() });
    const body = await readBody(req, 20_000);
    try {
      if (body.action === 'dismiss') return rules.dismiss(body.key), json(res, 200, { ok: true });
      if (body.action === 'apply') {
        // The repository comes from a chat, never from a path the page sends.
        let top = null;
        if (body.scope !== 'user') {
          const s = store.get(String(body.sid || ''));
          if (!s) return json(res, 404, { error: 'That chat no longer exists' });
          top = await rules.topOf(s);
          if (!top) return json(res, 400, { error: 'That chat is not in a git repository; save it for every project instead' });
        }
        const r = rules.apply({ kind: body.kind, rule: body.rule, line: body.line, scope: body.scope, top });
        if (r.saved && body.key) rules.dismiss(body.key);
        return json(res, 200, r);
      }
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    return json(res, 400, { error: 'Unknown action' });
  }
  if (parts[0] === 'shares') {
    if (method === 'GET') return json(res, 200, { shares: share.list().map((x) => ({ ...x, chat: (store.get(x.sid) || {}).number || null, title: (store.get(x.sid) || {}).title || '' })) });
    const body = await readBody(req, 5000);
    try {
      if (body.action === 'revoke') {
        share.revoke(String(body.id || ''));
        audit.record('share-revoked', { ip: req.socket.remoteAddress, detail: { id: String(body.id || '').slice(0, 16) } });
        return json(res, 200, { ok: true });
      }
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
    return json(res, 400, { error: 'Unknown action' });
  }
  if (parts[0] === 'claude-config') {
    // JSON escaping can double the text (and \u escapes more), so allow well over the CLAUDE.md limit.
    const q = method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, claudeconfig.MAX_CLAUDE_MD * 6 + 100_000);
    const scope = q.scope === 'project' ? 'project' : 'user';
    const top = scope === 'project' ? await knownRepo(q.repo) : null;
    if (scope === 'project' && !top) return json(res, 404, { error: 'No chat works in that repository' });
    try {
      if (method === 'GET') return json(res, 200, claudeconfig.read(scope, top));
      if (q.file === 'claudeMd') return json(res, 200, claudeconfig.writeClaudeMd(scope, top, q.text));
      return json(res, 200, claudeconfig.writeSettings(scope, top, q.file === 'local' ? 'local' : 'settings', { permissions: q.permissions, hooks: q.hooks }));
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (parts[0] === 'mcp') {
    // Only POST: listing starts every configured MCP server, so it gets the same JSON and
    // Origin checks as any other action.
    if (method !== 'POST') return json(res, 405, { error: 'Use POST' });
    const q = await readBody(req);
    const top = q.repo ? await knownRepo(q.repo) : null;
    if (q.repo && !top) return json(res, 404, { error: 'No chat works in that repository' });
    const cwd = top || os.homedir();
    try {
      if (q.action === 'list') return json(res, 200, await claudeconfig.mcpList(cwd));
      if (q.action === 'configured') {
        // Names only. For a chat, the servers its own folder would load.
        const chat = q.session ? store.get(String(q.session)) : null;
        return json(res, 200, { servers: claudeconfig.mcpConfigured((chat && chat.cwd) || cwd), unattended: claudeconfig.parseAllow(config.get('unattendedMcp')) });
      }
      if (q.action === 'add') return json(res, 200, { message: await claudeconfig.mcpAdd(cwd, q) });
      if (q.action === 'remove') return json(res, 200, { message: await claudeconfig.mcpRemove(cwd, q.name, q.scope) });
      return json(res, 400, { error: 'Unknown action' });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (method === 'POST' && parts[0] === 'compare') {
    // The same message in two to four chats, each on its own model and its own worktree.
    const body = await readBody(req, 200_000);
    const text = String(body.text || '').trim();
    const models = [...new Set((Array.isArray(body.models) ? body.models : []).map((m) => String(m || '').trim()).filter(Boolean))];
    if (!text) return json(res, 400, { error: 'Write the message to compare' });
    // Best of N: each model can get several tries (the same model more than once).
    const tries = Math.max(1, Math.min(4, Math.floor(Number(body.tries)) || 1));
    const runs = models.flatMap((m) => Array.from({ length: tries }, (_, i) => ({ model: m, try: tries > 1 ? i + 1 : null })));
    if (!models.length || runs.length < 2 || runs.length > 4) return json(res, 400, { error: tries > 1 ? 'Models times tries must come to two to four chats' : 'Choose two to four models, or one model with several tries' });
    if (models.some((m) => !/^[\w.\-\[\]]{1,80}$/.test(m))) return json(res, 400, { error: 'That does not look like a model name' });
    const cwd = body.cwd || config.get('defaultCwd') || process.cwd();
    if (!fs.existsSync(cwd)) return json(res, 400, { error: `Folder not found: ${cwd}` });
    if (budgetRefusal()) return json(res, 409, { error: budgetRefusal() });
    if (!(await gitlib.git(cwd, ['rev-parse', '--show-toplevel']))) return json(res, 400, { error: 'Comparing needs a git repository, so each model works in its own worktree' });
    let persona;
    try {
      persona = cleanPersona(body);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    const group = crypto.randomUUID().slice(0, 8);
    const title = P.short(String(body.title || '').trim() || text, 50);
    const made = [];
    try {
      for (const { model, try: n } of runs) {
        const name = `${model.replace(/^claude-/, '')}${n ? ` #${n}` : ''}`;
        const s = store.create({ title: `${title} · ${name}`, cwd, icon: '⚖' });
        made.push(s);
        s.worktree = await worktree.create(cwd, s.number, `${title}-${model}${n ? `-${n}` : ''}`);
        s.cwd = s.worktree.cwd;
        s.prefs = { model, ...persona };
        s.compare = { group, model, try: n, text: P.short(text, 300), at: Date.now() };
        store.save();
      }
    } catch (e) {
      for (const s of made) {
        if (s.worktree) await worktree.remove(s.worktree, { force: true }).catch(() => {});
        store.remove(s.id);
      }
      return json(res, 400, { error: e.message });
    }
    for (const s of made) {
      broadcast('session', s);
      try {
        await startChat(s, text);
      } catch (e) {
        s.transcript.push({ kind: 'warning', title: 'Could not start', sub: e.message });
        broadcast('session', s);
      }
    }
    return json(res, 201, { group, ids: made.map((s) => s.id) });
  }
  if (method === 'POST' && parts[0] === 'compare' && parts[1] && parts[2] === 'judge') {
    if (budgetRefusal()) return json(res, 409, { error: budgetRefusal() });
    const group = parts[1];
    try {
      judge.check(group);
    } catch (e) {
      return json(res, 409, { error: e.message });
    }
    // The judge takes a minute or more: answer now; the compare dialog asks again until it is done.
    const tell = () => broadcast('judge', { group, judge: judge.get(group) });
    judge.run(group).then(tell, tell);
    return json(res, 202, { judge: judge.get(group) });
  }
  if (method === 'GET' && parts[0] === 'compare' && parts[1]) {
    // Per chat: files and lines changed in its worktree since it started.
    const chats = store.sessions().filter((s) => s.compare && s.compare.group === parts[1]);
    const out = [];
    for (const s of chats) {
      let stat = null;
      const gone = s.worktree && s.worktree.removed;
      if (s.baseSnapshot && !gone) {
        try {
          const { files } = await snapshot.changes(s.baseSnapshot);
          stat = { files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) };
        } catch {}
      } else if (s.worktree && !gone && s.worktree.startCommit && fs.existsSync(s.worktree.path)) {
        // Snapshots off: compare the worktree with the commit it started from.
        const num = await gitlib.git(s.worktree.path, ['diff', '--numstat', s.worktree.startCommit]);
        const untracked = await gitlib.git(s.worktree.path, ['ls-files', '--others', '--exclude-standard']);
        if (num !== null) {
          const rows = num ? num.split('\n').map((l) => l.split('\t')) : [];
          stat = { files: rows.length + (untracked ? untracked.split('\n').length : 0), add: rows.reduce((n, r) => n + (Number(r[0]) || 0), 0), del: rows.reduce((n, r) => n + (Number(r[1]) || 0), 0), noReview: true };
        }
      }
      out.push({ id: s.id, stat, snapshots: !!s.baseSnapshot });
    }
    return json(res, 200, { chats: out, judge: judge.get(parts[1]) });
  }
  if (method === 'GET' && parts[0] === 'spend' && parts[1] === 'today') {
    const budget = config.get('dailyBudgetUsd') || 0;
    const spent = spend.today();
    return json(res, 200, { spent, budget, over: budget > 0 && spent >= budget, stop: !!config.get('dailyBudgetStop') });
  }
  if (method === 'GET' && parts[0] === 'spend') {
    const days = Math.min(120, Math.max(7, Number(url.searchParams.get('days')) || 30));
    return json(res, 200, spend.summary(days));
  }
  if (method === 'GET' && parts[0] === 'export') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="ai-ide-${new Date().toISOString().slice(0, 10)}.json"` });
    return res.end(JSON.stringify({ exportedAt: new Date().toISOString(), settings: config.describe().settings.filter((s) => s.source === 'saved' && s.type !== 'secret').map((s) => ({ key: s.key, value: s.value })), sessions: url.searchParams.get('redact') === '0' ? store.sessions() : secrets.redactDeep(store.sessions()) }, null, 1));
  }
  if (method === 'POST' && parts[0] === 'demo-sessions' && parts[1] === 'remove') {
    const demo = store.sessions().filter((s) => s.demo);
    for (const s of demo) {
      runner.stop(s.id);
      insights.stop(s.id);
      suggest.stop(s.id);
      terminal.close(s.id);
      store.remove(s.id);
      broadcast('removed', { id: s.id });
    }
    return json(res, 200, { removed: demo.length });
  }
  if (method === 'GET' && parts[0] === 'state') {
    const st = store.load();
    return json(res, 200, {
      machine: config.get('machineName') || os.hostname().split('.')[0],
      build: BUILD,
      demo: config.get('demo'),
      settings: config.clientValues(),
      authEnabled: auth.enabled(),
      usage: runner.usage(),
      prompts: st.prompts || [],
      sessions: st.sessions.map((s) => ({ ...s, running: runner.isRunning(s.id) })),
      openTabs: st.openTabs || [],
      activeTab: st.activeTab || null,
    });
  }
  if (method === 'GET' && parts[0] === 'repos') return json(res, 200, await repos());
  if (parts[0] === 'import' && !parts[1]) {
    if (method === 'GET') return json(res, 200, { dir: importer.projectsDir(), sessions: importer.list() });
    if (method === 'POST') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 100) : [];
      const done = [];
      const errors = [];
      for (const id of ids) {
        try {
          const r = importer.importOne(String(id));
          if (!r.existed) broadcast('session', r.session);
          done.push({ id: r.session.id, number: r.session.number, existed: r.existed });
        } catch (e) {
          errors.push({ id, error: e.message });
        }
      }
      return json(res, 200, { imported: done, errors });
    }
  }
  if (parts[0] === 'git' && parts[1]) {
    const q = method === 'GET' ? { path: url.searchParams.get('path') } : await readBody(req);
    const top = await knownRepo(q.path);
    if (!top) return json(res, 404, { error: 'No chat works in that repository' });
    try {
      if (method === 'GET' && parts[1] === 'diff') return json(res, 200, await gitlib.diff(top));
      if (method === 'GET' && parts[1] === 'pr') return json(res, 200, await gitlib.prUrl(top));
      if (method === 'POST' && parts[1] === 'message') {
        const r = await gitlib.suggestMessage(top);
        if (r.cost) {
          store.load().commitMessageCost = (store.load().commitMessageCost || 0) + r.cost;
          const chat = store.sessions().find((x) => x.repo === path.basename(top));
          spend.record({ session: chat ? { id: null, repo: chat.repo } : null, kind: 'commit', usd: r.cost });
          store.save();
        }
        return json(res, 200, { message: r.message });
      }
      if (method === 'POST' && parts[1] === 'commit') return json(res, 200, await gitlib.commit(top, q.message, { exclude: q.exclude, force: !!q.force }));
      if (method === 'POST' && parts[1] === 'push') return json(res, 200, await gitlib.push(top, { force: !!q.force }));
      if (method === 'POST' && parts[1] === 'ignore') return json(res, 200, await gitlib.ignore(top, q.files));
    } catch (e) {
      return json(res, 409, { error: e.message, code: e.code || null, hits: e.hits || undefined, repo: e.repo || undefined, incomplete: e.incomplete || undefined });
    }
    return json(res, 404, { error: 'Unknown git action' });
  }
  if (method === 'GET' && parts[0] === 'uploads' && parts[1]) {
    const f = uploads.file(parts[1]);
    if (!f) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': uploads.mimeOf(parts[1]), 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(f).pipe(res);
  }
  if (method === 'GET' && parts[0] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    res.authKey = auth.keyOf(req);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }
  if (method === 'GET' && parts[0] === 'files') {
    const s = store.get(url.searchParams.get('session'));
    const dir = url.searchParams.get('path') || (s && s.cwd) || process.cwd();
    try {
      return json(res, 200, { path: path.resolve(dir), entries: listFiles(dir) });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  // GET only reads; the page marks the first-run check as seen once it has shown it.
  if (method === 'GET' && parts[0] === 'doctor' && !parts[1]) {
    return json(res, 200, { ...(await doctor.check({ port: PORT, host: HOST, orphans: await orphans.summary(), resume: resume.scan(store.sessions()) })), firstRun: !store.load().doctorSeen });
  }
  if (method === 'POST' && parts[0] === 'doctor' && parts[1] === 'seen') {
    store.load().doctorSeen = Date.now();
    store.save();
    return json(res, 200, { ok: true });
  }
  if (method === 'GET' && parts[0] === 'dirs') {
    try {
      return json(res, 200, dirs.list(url.searchParams.get('path') || '', { hidden: url.searchParams.get('hidden') === '1' }));
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
  }
  if (method === 'GET' && parts[0] === 'recent-folders') return json(res, 200, await recentFolders());
  if (method === 'GET' && parts[0] === 'overlaps') return json(res, 200, await overlap.compute(store.sessions()));
  if (method === 'POST' && parts[0] === 'presence') {
    const body = await readBody(req, 10_000);
    alerts.beat(body.id, !!body.visible);
    return json(res, 200, { ok: true, presentAt: alerts.presentAt() });
  }
  if (method === 'POST' && parts[0] === 'alerts' && parts[1] === 'test') {
    try {
      await alerts.test();
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (method === 'GET' && parts[0] === 'digest') {
    const since = Number(url.searchParams.get('since')) || Date.now() - 8 * 3600e3;
    return json(res, 200, digest.compute(since));
  }
  if (method === 'POST' && parts[0] === 'seen') {
    // Mark chats as read: { ids } or { all: true }.
    const body = await readBody(req, 100_000);
    const ids = body.all ? store.sessions().map((x) => x.id) : (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 1000);
    const now = Date.now();
    for (const id of ids) {
      const x = store.get(id);
      if (x && (x.seenAt || 0) < now) {
        x.seenAt = now;
        broadcast('session', x);
      }
    }
    store.save();
    return json(res, 200, { ok: true });
  }
  if (parts[0] === 'issues') {
    const q = method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, 200_000);
    const cwd = String(q.cwd || config.get('defaultCwd') || process.cwd());
    if (!fs.existsSync(cwd)) return json(res, 400, { error: `Folder not found: ${cwd}` });
    try {
      if (method === 'GET' && !parts[1]) return json(res, 200, { issues: await issues.list(cwd, { search: q.q, label: q.label, limit: q.limit }) });
      if (method === 'POST' && parts[1] === 'start') return await startIssues(res, cwd, q);
    } catch (e) {
      return json(res, e.code === 'nogh' ? 424 : 400, { error: e.message, code: e.code || null });
    }
    return json(res, 404, { error: 'Not found' });
  }
  if (parts[0] === 'wrapup') {
    if (method === 'GET') return json(res, 200, { rows: await wrapup.list({ running: (id) => runner.isRunning(id) }) });
    if (method === 'POST') return json(res, 200, await wrapupAction(await readBody(req, 100_000)));
  }
  if (method === 'POST' && parts[0] === 'stop-all') {
    const body = await readBody(req);
    audit.record('stop-everything', { ip: req.socket.remoteAddress, detail: { clearGrants: !!body.clearGrants } });
    return json(res, 200, await stopEverything({ clearGrants: !!body.clearGrants }));
  }
  if (method === 'POST' && parts[0] === 'batch') {
    const body = await readBody(req, 500_000);
    if (body.action === 'resume') {
      batch.resume(body.group ? String(body.group) : null);
      return json(res, 200, { ok: true });
    }
    return launchBatch(res, body);
  }
  if (parts[0] === 'repo-config') {
    const q = method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, 200_000);
    const main = await knownMain(q.cwd);
    if (!main) return json(res, 404, { error: 'No chat works in that repository' });
    try {
      if (method === 'POST' && q.action === 'allow') repoconf.allowSecret(main, (Array.isArray(q.fingerprints) ? q.fingerprints : []).filter((f) => /^[0-9a-f]{16}$/.test(f)));
      else if (method === 'POST') repoconf.update(main, { setup: q.setup, checks: q.checks, secretsAllow: q.secretsAllow, protect: q.protect });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    return json(res, 200, { top: main, name: path.basename(main), config: repoconf.get(main), detected: { checks: repoconf.detectChecks(main) }, protectDefaults: protect.patternsFor(null) });
  }
  if (method === 'POST' && parts[0] === 'sessions' && !parts[1]) {
    const body = await readBody(req);
    if (body.cwd && !fs.existsSync(body.cwd)) return json(res, 400, { error: `Folder not found: ${body.cwd}` });
    if (body.text && !body.demo && budgetRefusal()) return json(res, 409, { error: budgetRefusal() });
    const { worktree: wantWorktree, unattended, after, playbook, ...fields } = body;
    if (after && playbook) return json(res, 400, { error: 'A chat that waits for another cannot run a playbook yet: start one of them' });
    if (after && !String(body.text || '').trim()) return json(res, 400, { error: 'Write the first message the chat sends when it starts' });
    let book = null;
    if (playbook) {
      try {
        book = await playbooks.resolve(playbook.id, body.cwd || config.get('defaultCwd') || process.cwd());
        playbooks.expand(book, playbook.task);
      } catch (e) {
        return json(res, e.status || 400, { error: e.message });
      }
      if (budgetRefusal()) return json(res, 409, { error: budgetRefusal() });
    }
    const s = store.create(fields);
    if (unattended) s.unattended = true;
    if (after) {
      // Waits for another chat; its worktree is made when it starts, so it has that chat's change.
      try {
        waitfor.set(s, { id: after.id, when: after.when, text: body.text, worktree: !!wantWorktree });
      } catch (e) {
        terminal.close(s.id);
        store.remove(s.id);
        return json(res, 400, { error: e.message });
      }
      broadcast('session', s);
      return json(res, 201, s);
    }
    if (wantWorktree) {
      try {
        s.worktree = await worktree.create(s.cwd, s.number, s.title === 'New chat' ? body.text || 'chat' : s.title);
        s.cwd = s.worktree.cwd;
        store.save();
      } catch (e) {
        terminal.close(s.id);
        store.remove(s.id);
        return json(res, 400, { error: e.message });
      }
    }
    broadcast('session', s);
    if (book) {
      try {
        // The first message goes out first; the rest wait for its turn to end.
        const steps = playbooks.prepare(s, book, playbook.task);
        await startChat(s, steps[0].text);
        playbooks.add(s, book, steps.slice(1), { nudge: false });
        broadcast('session', s);
      } catch (e) {
        s.transcript.push({ kind: 'warning', title: 'Could not start the playbook', sub: e.message });
        store.save();
        broadcast('session', s);
      }
    } else if (body.text) {
      try {
        await startChat(s, body.text);
      } catch (e) {
        s.transcript.push({ kind: 'warning', title: 'Could not start', sub: e.message });
        store.save();
        broadcast('session', s);
      }
    }
    return json(res, 201, s);
  }
  if (parts[0] === 'sessions' && parts[1]) {
    const s = store.get(parts[1]);
    if (!s) return json(res, 404, { error: 'No such session' });
    const action = parts[2];
    if (action === 'term') {
      const body = method === 'POST' ? await readBody(req, 100_000) : {};
      // Stopping a command is always allowed, even with the terminal turned off.
      if (method === 'POST' && body.signal) return json(res, 200, { ok: terminal.signal(s, body.signal === 'KILL' ? 'SIGKILL' : 'SIGINT') });
      if (!config.get('terminal')) return json(res, 403, { error: 'The terminal is turned off in Settings → Workspace' });
      if (method === 'GET') return json(res, 200, terminal.state(s));
      if (method === 'POST') {
        try {
          if (body.clear) {
            terminal.clear(s);
            return json(res, 200, { ok: true });
          }
          terminal.run(s, body.command);
          return json(res, 200, { ok: true });
        } catch (e) {
          return json(res, e.code === 'BUSY' ? 409 : 400, { error: e.message });
        }
      }
    }
    if (method === 'POST' && action === 'schedule') {
      const body = await readBody(req, 100_000);
      try {
        if (body.playbook && !body.remove) {
          const book = await playbooks.resolve(body.playbook.id, s.cwd);
          playbooks.expand(book, body.text);
          body.playbook = playbooks.pin(book); // a repository playbook is run as approved now
        }
        schedule.set(s, body);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      broadcast('session', s);
      return json(res, 200, s);
    }
    if (method === 'POST' && action === 'prefs') {
      const body = await readBody(req);
      const modes = config.SETTINGS.find((d) => d.key === 'permissionMode').options.map((o) => o.value);
      const efforts = config.SETTINGS.find((d) => d.key === 'chatEffort').options.map((o) => o.value);
      const prefs = { ...(s.prefs || {}) };
      if ('mode' in body) {
        if (body.mode && !modes.includes(body.mode)) return json(res, 400, { error: 'Unknown permission mode' });
        if (body.mode === 'bypassPermissions' && config.get('permissionMode') !== 'bypassPermissions') return json(res, 400, { error: 'Bypass permissions can only be chosen in Settings, where it asks you to confirm' });
        prefs.mode = body.mode || null;
        if (s.sessionPerms) s.sessionPerms.mode = null; // an explicit choice replaces a remembered one
      }
      if ('model' in body) {
        const m = String(body.model || '').trim();
        if (m && !/^[\w.\-\[\]]{1,80}$/.test(m)) return json(res, 400, { error: 'That does not look like a model name' });
        prefs.model = m || null;
      }
      if ('effort' in body) {
        if (body.effort && !efforts.includes(body.effort)) return json(res, 400, { error: 'Unknown effort' });
        prefs.effort = body.effort || null;
      }
      if ('mcp' in body) {
        if (body.mcp !== null && (!Array.isArray(body.mcp) || body.mcp.length > 100 || body.mcp.some((n) => typeof n !== 'string' || !claudeconfig.SERVER_NAME.test(n)))) return json(res, 400, { error: 'MCP servers must be a list of server names, or null for all' });
        if (body.mcp === null) delete prefs.mcp;
        else prefs.mcp = [...new Set(body.mcp)];
      }
      try {
        Object.assign(prefs, cleanPersona(body));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      s.prefs = prefs;
      store.save();
      broadcast('session', s);
      return json(res, 200, s);
    }
    if (method === 'POST' && ['setup', 'checks', 'sync', 'watchdog', 'pr', 'batch', 'followups', 'review', 'handoff', 'diffnotes', 'shot', 'waitfor', 'split', 'share', 'playbook', 'resume-repair'].includes(action)) {
      const body = await readBody(req, 200_000);
      try {
        const r = await sessionAction(s, action, body);
        store.save();
        broadcast('session', s);
        return json(res, 200, r || { ok: true });
      } catch (e) {
        return json(res, e.status || 409, { error: e.message, code: e.code || null, compare: e.compare || undefined, files: e.files || undefined, hits: e.hits, repo: e.repo, incomplete: e.incomplete || undefined });
      }
    }
    if (method === 'GET' && action === 'rewind-preview') {
      try {
        return json(res, 200, await runner.rewindPreview(s.id, String(url.searchParams.get('itemId') || '')));
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
    }
    if (method === 'POST' && action === 'protected-restore') {
      const body = await readBody(req);
      try {
        const r = await runner.restoreProtected(s.id, String(body.itemId || ''), { undo: !!body.undo });
        broadcast('session', s);
        return json(res, 200, r);
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
    }
    if (method === 'POST' && action === 'rewind') {
      const body = await readBody(req);
      try {
        const r = await runner.rewind(s.id, String(body.itemId || ''), { files: body.files !== false, conversation: body.conversation !== false });

        return json(res, 200, r);
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
    }
    if (action === 'changes' || action === 'revert') {
      // Everything changed since a point in the chat: its start, or before one of your messages.
      const q = method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req);
      const since = String(q.since || 'base');
      const item = since === 'base' ? null : s.transcript.find((t) => t.kind === 'user' && t.id === since);
      const snap = since === 'base' ? s.baseSnapshot : item && item.snapshot;
      const points = s.transcript.filter((t) => t.kind === 'user' && t.snapshot).map((t) => ({ id: t.id, text: P.short(t.text || 'Image', 80), at: t.at }));
      if (!snap) return json(res, 400, { error: s.baseSnapshot || points.length ? 'No snapshot for that point' : 'Nothing to review yet: snapshots are taken before each turn in a git repository (Settings → Claude Code).', points });
      try {
        if (method === 'GET') return json(res, 200, { since, snapshotAt: snap.at, top: snap.top, points, ...(await snapshot.changes(snap)) });
        if (runner.isRunning(s.id)) return json(res, 409, { error: 'Claude is working in this chat. Wait for the turn to end.' });
        const file = String(q.file || '');
        if (q.hunk === undefined || q.hunk === null) await snapshot.revertFile(snap, file);
        else await snapshot.revertHunk(snap, file, Number(q.hunk), String(q.header || ''));
        s.transcript.push({ kind: 'note', text: `You reverted ${q.hunk === undefined || q.hunk === null ? 'the changes to' : 'a change in'} ${file}.` });
        store.save();
        broadcast('session', s);

        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
    }
    if (method === 'GET' && action === 'export.md') {
      const name = `chat-${String(s.number).padStart(4, '0')}-${s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'export'}.md`;
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `${url.searchParams.get('inline') ? 'inline' : 'attachment'}; filename="${name}"`, 'Cache-Control': 'no-store' });
      return res.end(toMarkdown(s, { steps: url.searchParams.get('steps') !== '0', redact: url.searchParams.get('redact') !== '0' }));
    }
    if (method === 'GET' && action === 'file') {
      try {
        return json(res, 200, await files.read(s, url.searchParams.get('path')));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    if (action === 'worktree') {
      if (!s.worktree) return json(res, 400, { error: 'This chat has no worktree' });
      if (method === 'GET') return json(res, 200, { ...s.worktree, ...(await worktree.status(s.worktree)), sync: await worktree.syncState(s.worktree) });
      if (method !== 'POST') return json(res, 405, { error: 'Use GET or POST' });
      const body = await readBody(req);
      try {
        await worktreeAction(s, body);
      } catch (e) {
        return json(res, e.status || 409, { error: e.message, code: e.code || null, files: e.files || undefined, hits: e.hits, repo: e.repo, incomplete: e.incomplete || undefined, overlaps: e.overlaps, protected: e.protected, review: e.review, preflight: e.preflight });
      }
      store.save();
      broadcast('session', s);
      return json(res, 200, { ...s.worktree, ...(await worktree.status(s.worktree)) });
    }
    if (method === 'DELETE' && !action) {
      runner.stop(s.id);
      setup.cancel(s.id);
      checks.cancel(s.id);
      // Snapshot refs first: a worktree chat's snapshots are released from inside the worktree,
      // which may be removed next.
      const others = new Set(store.sessions().filter((o) => o.id !== s.id).flatMap((o) => snapsOf(o).map((n) => n.commit)));
      await snapshot.release(snapsOf(s).filter((n) => !others.has(n.commit))).catch(() => {});
      // Remove a clean worktree; one with uncommitted work stays on disk.
      const sharedWith = s.worktree && store.sessions().some((o) => o.id !== s.id && o.worktree && !o.worktree.removed && o.worktree.path === s.worktree.path);
      if (s.worktree && !s.worktree.removed && !sharedWith) await worktree.remove(s.worktree).catch(() => {});
      insights.stop(s.id);
      suggest.stop(s.id);
      terminal.close(s.id);
      store.remove(s.id);
      waitfor.removed(s.id);
      try {
        share.removed(s.id);
      } catch {}
      broadcast('removed', { id: s.id });
      return json(res, 200, { ok: true });
    }
    if (method === 'POST') {
      const body = await readBody(req, action === 'message' ? 45e6 : 1e6);
      try {
        if (action === 'message') {
          if (s.waitFor) return json(res, 409, { error: `This chat is waiting for chat ${String(s.waitFor.number).padStart(4, '0')}. Start it now, or cancel the wait first.` });
          const text = String(body.text || '').trim();
          const hasImages = Array.isArray(body.images) && body.images.length > 0;
          if (!text && !hasImages) return json(res, 400, { error: 'Empty message' });
          let images = [];
          try {
            images = uploads.saveAll(body.images);
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
          try {
            runner.send(s.id, text, { images });
          } catch (e) {
            uploads.removeAll(images);
            throw e;
          }
        } else if (action === 'fork') {
          const f = runner.fork(s.id);
          return json(res, 201, { id: f.id, number: f.number });
        } else if (action === 'approval') {
          runner.answer(s.id, String(body.id || ''), String(body.decision || ''), body.message);
          audit.record('approval-decided', { ip: req.socket.remoteAddress, detail: { chat: s.number, decision: String(body.decision || '').slice(0, 20) } });
        } else if (action === 'stop') runner.stop(s.id);
        else if (action === 'compact') runner.send(s.id, '/compact');
        else if (action === 'suggestion') {
          const r = await suggest.act(s, String(body.id || ''), String(body.action || ''), { stopTurn: body.stopTurn });
          if (r.session) broadcast('session', r.session);
          return json(res, 200, { ok: true, session: r.session ? { id: r.session.id } : null });
        } else if (action === 'insights') {
          insights.generate(s.id);
          return json(res, 202, { ok: true, model: config.get('insightsModel') });
        }
        else if (action === 'patch') {
          const allowed = ['title', 'pinned', 'icon', 'status', 'cwd', 'tags', 'archived', 'snoozedUntil', 'unattended', 'prAutoFix'];
          const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
          if ('snoozedUntil' in patch) {
            const t = Number(patch.snoozedUntil);
            if (patch.snoozedUntil !== null && !(Number.isFinite(t) && t > 0 && t < Date.now() + 30 * 86400e3)) return json(res, 400, { error: 'Snooze until a time within 30 days' });
            patch.snoozedUntil = patch.snoozedUntil === null ? null : t;
          }
          if ('unattended' in patch) patch.unattended = !!patch.unattended;
          if ('prAutoFix' in patch) {
            patch.prAutoFix = patch.prAutoFix === null ? null : !!patch.prAutoFix;
            if (patch.prAutoFix !== false && s.pr && s.pr.auto) s.pr.auto = { ...s.pr.auto, paused: null, capNoted: false, attempts: 0 }; // turning it on again starts afresh
          }
          if (patch.status === 'closed') patch.closedAt = Date.now();
          if ('tags' in patch) {
            if (!Array.isArray(patch.tags)) return json(res, 400, { error: 'Tags must be a list' });
            patch.tags = [...new Set(patch.tags.map((t) => String(t).trim().toLowerCase().replace(/\s+/g, '-').slice(0, 30)).filter(Boolean))].slice(0, 12);
          }
          if ('archived' in patch) {
            patch.archived = !!patch.archived;
            if (patch.archived && runner.isRunning(s.id)) return json(res, 409, { error: 'Stop the turn before archiving' });
            patch.archivedAt = patch.archived ? Date.now() : null;
          }
          store.update(s.id, patch);
          broadcast('session', s);
        } else return json(res, 404, { error: 'Unknown action' });
      } catch (e) {
        // BUSY: a turn is wrapping up and cannot take the message; the browser queues it.
        return json(res, 409, { error: e.message, code: e.code || null });
      }
      return json(res, 200, s);
    }
  }
  if (method === 'POST' && parts[0] === 'tabs') {
    const body = await readBody(req);
    store.load().openTabs = body.openTabs || [];
    store.load().activeTab = body.activeTab || null;
    store.save();
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  let rel;
  try {
    rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  } catch {
    return json(res, 400, { error: 'Bad URL' });
  }
  // Only plain relative paths inside public/ (from the source tree, or inside the executable).
  const parts = rel.split(/[\\/]/);
  if (!rel || rel.includes('\0') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || parts.some((p) => p === '..' || p === '')) return json(res, 403, { error: 'Forbidden' });
  const data = platform.readPublic(parts.join('/'));
  if (!data) return json(res, 404, { error: 'Not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream' });
  res.end(data);
}

// Pages a logged-out browser may load: the login page and what it needs.
const OPEN_PATHS = new Set(['/login.html', '/login.js', '/styles.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/sw.js', '/share.css', '/share.js', '/fonts/exo2-latin.woff2', '/fonts/exo2-latin-ext.woff2', '/fonts/orbitron-latin.woff2', '/api/login', '/api/auth']);
// Approve or deny from a phone notification: the one-time link is the permission.
const answerFromLink = (sid, aid, decision) => {
  runner.answer(sid, aid, decision, decision === 'deny' ? 'Denied from a notification.' : undefined);
  audit.record('approval-link-used', { actor: 'approval-link', detail: { chat: (store.get(sid) || {}).number || null, decision } });
  const s = store.get(sid);
  if (s) {
    s.transcript.push({ kind: 'note', text: `${decision === 'allow' ? 'Allowed' : 'Denied'} from a notification.` });
    store.save();
    broadcast('session', s);
  }
};

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return json(res, 400, { error: 'Bad URL' });
  }
  // Links that carry their own one-time or expiring token, for people without a login.
  if (url.pathname.startsWith('/act/')) {
    try {
      if (actions.handle(req, res, url, answerFromLink)) return;
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
    return json(res, 404, { error: 'Not found' });
  }
  if (url.pathname.startsWith('/share/')) {
    share.handle(req, res, url, { readPublic: platform.readPublic, changesOf: review.changesOf }).catch((e) => {
      if (!res.headersSent) json(res, 500, { error: e.message });
    });
    return;
  }
  let allowed = true;
  try {
    allowed = !auth.enabled() || OPEN_PATHS.has(url.pathname) || auth.isLoggedIn(req, req.socket.remoteAddress);
  } catch {
    allowed = false; // fail closed
  }
  if (!allowed) {
    if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'Log in first', login: '/login.html' });
    res.writeHead(302, { Location: `/login.html?next=${encodeURIComponent(url.pathname + url.search)}`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((e) => json(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e instanceof SyntaxError ? 'Request body is not valid JSON' : e.message }));
  } else serveStatic(req, res, url);
});

// Exit after a startup error. A Windows executable started from Explorer has a console of its
// own that closes as soon as the process ends, so wait for Enter (up to a minute) first, or the
// message vanishes unread. From a terminal, or with any option given, exit at once.
function fatalExit() {
  const ownConsole = platform.packaged() && process.platform === 'win32' && process.stdin.isTTY && process.argv.length <= 2;
  if (!ownConsole) process.exit(1);
  console.error('\nPress Enter to close this window.');
  setTimeout(() => process.exit(1), 60000).unref();
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
}

// Start listening. With open, also open the IDE in the browser (the executable does this),
// and if another copy is already on the port, open that one instead.
function start({ open = false } = {}) {
  if (!isLoopback(HOST) && !auth.enabled() && !process.env.IDE_ALLOW_NO_PASSWORD) {
    console.error(`Refusing to listen on ${HOST} without a password: anyone who can reach it could run commands on this machine.
Set one first: start on 127.0.0.1 and use Settings → Remote access, or set IDE_PASSWORD.
If something in front of this server already handles login, set IDE_ALLOW_NO_PASSWORD=1.`);
    return fatalExit();
  }
  store.load();
  alerts.start();
  const pp = previewProxyPort();
  if (pp && (!Number.isInteger(pp) || pp < 1 || pp > 65535 || pp === PORT)) console.error(`Not starting the preview proxy: port ${pp} is not usable. Set IDE_PREVIEW_PORT to a free port.`);
  else if (pp) preview.start(pp, HOST, { idePort: PORT, onListening: (p) => (previewStarted = p), onError: () => (previewStarted = null) });
  const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST.includes(':') ? `[${HOST}]` : HOST;
  const url = `http://${shown}:${PORT}/`;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use${open ? '. If the IDE is already running there, it opens now.' : '.'} To use another port, start with --port <number> (or PORT=<number>).`);
      if (open) platform.openUrl(url);
    } else console.error(`Could not listen on ${HOST}:${PORT}: ${e.message}`);
    fatalExit();
  });
  server.listen(PORT, HOST, () => {
    console.log(`AI IDE on ${url}${config.get('demo') ? '  (demo mode)' : ''}${auth.enabled() ? '  (password required)' : ''}`);
    console.log(`Data: ${config.get('dataDir')}`);
    if (!isLoopback(HOST)) console.log('Traffic is plain HTTP. Reach it over a VPN (for example Tailscale), an SSH tunnel or an HTTPS proxy, not the open internet.');
    if (open) platform.openUrl(url);
  });
  const shutdown = () => {
    // Save first: Windows may end the process soon after a console close event.
    store.save(true);
    runner.stopAll();
    insights.stopAll();
    suggest.stopAll();
    terminal.closeAll();
    store.save(true);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Windows: Ctrl+Break, and closing the console window (which Node reports as SIGHUP).
  if (process.platform === 'win32') for (const sig of ['SIGBREAK', 'SIGHUP']) process.on(sig, shutdown);
  return server;
}
if (require.main === module) start();

// The preview proxy runs only when the IDE is reachable from other machines (with a password).
// Why a new turn would be refused because of the daily budget, or null.
function budgetRefusal() {
  if (config.get('demo')) return null;
  const over = spend.overBudget();
  return over ? `Today’s estimated spend ($${over.spent.toFixed(2)}) is over your daily budget ($${over.budget.toFixed(2)}). Raise it or turn off “Stop new turns over budget” in Settings → Account & usage.` : null;
}
const snapsOf = (x) => [x.baseSnapshot, ...x.transcript.map((t) => t.snapshot)].filter(Boolean);

// The main checkout of a repository some chat works in, or null.
async function knownMain(cwd) {
  if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) return null;
  const want = await repoconf.mainTop(cwd);
  if (!want) return null;
  const seen = new Set();
  for (const s of store.sessions()) {
    const c = s.worktree && !s.worktree.removed ? s.worktree.base : s.cwd;
    if (!c || seen.has(c) || !fs.existsSync(c)) continue;
    seen.add(c);
    if ((await repoconf.mainTop(c)) === want) return want;
  }
  return null;
}

// Folders recent chats started in (a worktree chat counts as its repository), newest first,
// with their branch and uncommitted file count.
async function recentFolders() {
  const seen = new Map();
  const sorted = [...store.sessions()].filter((s) => !s.demo).sort((a, b) => (b.lastActivity || b.createdAt || 0) - (a.lastActivity || a.createdAt || 0));
  for (const s of sorted) {
    const dir = s.worktree ? s.worktree.baseCwd || s.worktree.base : s.cwd;
    if (dir && !seen.has(dir) && fs.existsSync(dir)) seen.set(dir, s.lastActivity || s.createdAt || 0);
    if (seen.size >= 12) break;
  }
  const out = await Promise.all(
    [...seen].map(async ([dir, at]) => {
      const info = await repoInfo(dir).catch(() => null);
      return { path: dir, name: path.basename(dir), at, git: !!info, branch: info ? info.branch : null, uncommitted: info ? info.uncommitted.length : 0 };
    })
  );
  return out;
}

// Stop everything: every turn, setup and check; pause schedules and queued batches; expire
// approvals; optionally forget "allow and remember" choices. Returns what it stopped.
async function stopEverything({ clearGrants = false } = {}) {
  const note = 'Stopped by Stop everything';
  // Hold the batches first, so a stopped turn does not start the next queued task.
  const held = batch.holdAll().map((s) => ({ id: s.id, number: s.number, title: s.title }));
  // And pause queued follow-ups, so a stopped turn does not send the next one.
  const fupsPaused = [];
  for (const s of store.sessions()) {
    if (followups.list(s).length && !s.followupsPaused) {
      s.followupsPaused = note;
      fupsPaused.push(s);
    }
  }
  store.save();
  for (const s of store.sessions()) if (s.pr && s.pr.url) s.pr.auto = { ...s.pr.auto, paused: note }; // no automatic PR fixes until it is turned on again
  const ids = runner.stopAll({ note });
  const stopped = ids.map((id) => store.get(id)).filter(Boolean).map((s) => ({ id: s.id, number: s.number, title: s.title }));
  const other = [];
  for (const s of store.sessions()) {
    if (setup.isRunning(s)) {
      setup.cancel(s.id);
      s.setup.state = 'failed';
      s.setup.error = 'Stopped by Stop everything';
      other.push({ id: s.id, number: s.number, title: s.title, what: 'setup' });
    }
    if (checks.isRunning(s.id)) {
      checks.cancel(s.id);
      other.push({ id: s.id, number: s.number, title: s.title, what: 'checks' });
    }
  }
  const approvals = runner.expirePending();
  let schedulesPaused = false;
  const scheduled = store.sessions().filter((s) => s.schedule && s.schedule.enabled).length;
  if (scheduled && !config.get('schedulesPaused')) {
    try {
      config.update({ schedulesPaused: true });
      schedulesPaused = true;
      const payload = settingsPayload();
      broadcast('settings', { machine: payload.machine, demo: config.get('demo'), client: payload.client });
    } catch (e) {
      console.error(`Could not pause schedules: ${e.message}`);
    }
  }
  let grantsCleared = 0;
  if (clearGrants) {
    for (const s of store.sessions()) {
      if (s.sessionPerms && ((s.sessionPerms.allow || []).length || (s.sessionPerms.dirs || []).length || s.sessionPerms.mode)) {
        grantsCleared++;
        s.sessionPerms = {};
        broadcast('session', s);
      }
    }
  }
  store.save();
  for (const s of store.sessions()) if (other.some((o) => o.id === s.id) || fupsPaused.includes(s)) broadcast('session', s);
  const followupsPaused = fupsPaused.map((s) => ({ id: s.id, number: s.number, title: s.title }));
  return { stopped, other, approvals, schedulesPaused, scheduled, held, grantsCleared, followupsPaused };
}

// Several tasks as separate chats, a few working at a time.
// body.items (from issues): [{ text, title, issue }] instead of body.tasks.
async function launchBatch(res, body) {
  const items = Array.isArray(body.items) ? body.items : null;
  const tasks = items ? items.map((i) => i.text) : (Array.isArray(body.tasks) ? body.tasks.map(String) : batch.parseTasks(body.tasks)).map((t) => t.trim()).filter(Boolean);
  if (!tasks.length) return json(res, 400, { error: 'Write at least one task, one per line' });
  if (tasks.length > batch.MAX_TASKS) return json(res, 400, { error: `At most ${batch.MAX_TASKS} tasks at once` });
  if (tasks.some((t) => t.length > 20_000)) return json(res, 400, { error: 'A task is too long' });
  const cwd = body.cwd || config.get('defaultCwd') || process.cwd();
  if (!fs.existsSync(cwd)) return json(res, 400, { error: `Folder not found: ${cwd}` });
  if (budgetRefusal()) return json(res, 409, { error: budgetRefusal() });
  const conc = Math.min(10, Math.max(1, Number(body.concurrency) || 2));
  const modes = config.SETTINGS.find((d) => d.key === 'permissionMode').options.map((o) => o.value);
  if (body.mode && (!modes.includes(body.mode) || body.mode === 'bypassPermissions')) return json(res, 400, { error: 'Choose a permission mode other than bypass' });
  const model = String(body.model || '').trim();
  if (model && !/^[\w.\-\[\]]{1,80}$/.test(model)) return json(res, 400, { error: 'That does not look like a model name' });
  const prefix = String(body.prefix || '').trim().slice(0, 20_000);
  // A playbook runs for every task, which becomes its {task}.
  let bookRef = null;
  if (body.playbook && body.playbook.id) {
    try {
      const book = await playbooks.resolve(body.playbook.id, cwd);
      for (const t of tasks) playbooks.expand(book, prefix ? `${prefix}\n\n${t}` : t);
      bookRef = playbooks.pin(book);
    } catch (e) {
      return json(res, e.status || 400, { error: e.message });
    }
  }
  if (body.worktree && !(await gitlib.git(cwd, ['rev-parse', '--show-toplevel']))) return json(res, 400, { error: 'Worktrees need a git repository' });
  let persona;
  try {
    persona = cleanPersona(body);
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  const group = crypto.randomUUID().slice(0, 8);
  const made = [];
  try {
    for (const [i, task] of tasks.entries()) {
      const item = items ? items[i] : null;
      const title = item && item.title ? item.title : task;
      const s = store.create({ title: P.short(title, 60), cwd, icon: item ? '🐞' : '📋' });
      made.push(s);
      if (item && item.issue) s.issue = item.issue;
      if (body.worktree) {
        s.worktree = await worktree.create(cwd, s.number, title);
        s.cwd = s.worktree.cwd;
      }
      s.prefs = { ...(body.mode ? { mode: body.mode } : {}), ...(model ? { model } : {}), ...persona };
      if (body.unattended) s.unattended = true;
      s.batch = { group, index: i, state: 'queued', text: prefix ? `${prefix}\n\n${task}` : task, concurrency: conc, total: tasks.length, ...(bookRef ? { playbook: bookRef } : {}) };
    }
    store.save();
  } catch (e) {
    for (const s of made) {
      if (s.worktree) await worktree.remove(s.worktree, { force: true }).catch(() => {});
      store.remove(s.id);
    }
    return json(res, 400, { error: e.message });
  }
  for (const s of made) broadcast('session', s);
  batch.pump();
  return json(res, 201, { group, ids: made.map((s) => s.id) });
}

// Per-chat instructions, output style and subagents (from prefs, batch, issues or compare).
// Only the keys present in body are returned.
const STYLE = /^[\w .\-]{1,40}$/;
function cleanPersona(body) {
  const out = {};
  if ('instructions' in body) {
    const t = String(body.instructions || '').trim();
    if (t.length > 8000) throw new Error('Instructions can be at most 8,000 characters');
    out.instructions = t || null;
  }
  if ('outputStyle' in body) {
    const st = String(body.outputStyle || '').trim();
    if (st && !STYLE.test(st)) throw new Error('That is not an output style name');
    out.outputStyle = st || null;
  }
  if ('agents' in body) {
    if (body.agents !== null && !Array.isArray(body.agents)) throw new Error('Subagents must be a list');
    const agents = (body.agents || []).slice(0, 8).map((a) => ({
      name: String((a && a.name) || '').trim().toLowerCase(),
      description: String((a && a.description) || '').trim().slice(0, 500),
      prompt: String((a && a.prompt) || '').trim().slice(0, 8000),
      tools: (Array.isArray(a && a.tools) ? a.tools : String((a && a.tools) || '').split(',')).map((x) => String(x).trim()).filter((x) => /^[\w*()\-:. ]{1,80}$/.test(x)).slice(0, 30),
    }));
    for (const a of agents) {
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(a.name)) throw new Error(`Subagent names are lowercase letters, digits and dashes (“${a.name || '…'}”)`);
      if (!a.description || !a.prompt) throw new Error(`Subagent “${a.name}” needs a description (when to use it) and a prompt`);
    }
    if (new Set(agents.map((a) => a.name)).size !== agents.length) throw new Error('Two subagents have the same name');
    out.agents = agents.length ? agents : null;
  }
  return out;
}

// Start chats from issues: each picked issue becomes a task in a batch.
async function startIssues(res, cwd, q) {
  const numbers = [...new Set((Array.isArray(q.numbers) ? q.numbers : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!numbers.length) return json(res, 400, { error: 'Pick at least one issue' });
  if (numbers.length > batch.MAX_TASKS) return json(res, 400, { error: `At most ${batch.MAX_TASKS} issues at once` });
  const items = [];
  for (const n of numbers) {
    const i = await issues.view(cwd, n);
    items.push({ text: issues.message(i, { prefix: q.prefix, bare: !!(q.playbook && q.playbook.id) }), title: `#${i.number} ${i.title}`, issue: { number: i.number, url: i.url, title: i.title.slice(0, 200) } });
  }
  return launchBatch(res, { ...q, cwd, items, prefix: '' });
}

// Bulk actions from the wrap-up panel: { action: merge | push | remove | archive, ids }.
// Each chat is done on its own; one failing does not stop the rest.
async function wrapupAction(body) {
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 200);
  const action = String(body.action || '');
  if (!['merge', 'push', 'remove', 'archive'].includes(action)) return { error: 'Unknown action', results: [] };
  const results = [];
  for (const id of ids) {
    const s = store.get(id);
    if (!s) {
      results.push({ id, ok: false, error: 'No such chat' });
      continue;
    }
    try {
      if (action === 'merge') await worktreeAction(s, { action: 'merge' });
      else if (action === 'remove') {
        // Only what is safe: no uncommitted files, nothing unmerged.
        const row = await wrapup.rowFor(s);
        if (row.state === 'dirty' || row.state === 'unmerged') throw new Error(row.state === 'dirty' ? 'It has uncommitted files' : `${row.ahead} commit${row.ahead === 1 ? '' : 's'} not merged yet`);
        await worktreeAction(s, { action: 'remove' });
      } else if (action === 'push') {
        if (!s.worktree || s.worktree.removed) throw new Error('No worktree');
        const r = await gitlib.push(s.worktree.path);
        s.transcript.push({ kind: 'note', text: `Pushed ${r.branch} to ${r.remote}` });
        store.save();
        broadcast('session', s);
      } else if (action === 'archive') {
        if (runner.isRunning(s.id)) throw new Error('Claude is working in this chat');
        store.update(s.id, { archived: true, archivedAt: Date.now() });
        broadcast('session', s);
      }
      results.push({ id, ok: true });
    } catch (e) {
      results.push({ id, ok: false, error: e.message, code: e.code || null });
    }
  }
  return { results };
}

// Merge or remove a chat's worktree. A merge passes its gates first (checks, secrets,
// overlapping chats, protected paths, the second review); each refusal is an error with a
// code the page can confirm and send back in body.force.
const gateError = (message, code, extra = {}) => Object.assign(new Error(message), { code, status: 409 }, extra);
async function worktreeAction(s, body) {
  // Undo works on the main checkout, not on the chat's worktree, so it also works after Remove.
  if (body.action === 'undo-merge') {
    const u = s.mergeUndo;
    if (!u || u.undone) throw gateError('There is no merge to undo', null, { status: 400 });
    const sharing = store.sessions().filter((o) => o.mergeUndo && o.mergeUndo.mergeCommit === u.mergeCommit);
    const busyOne = sharing.find((o) => runner.isRunning(o.id));
    if (busyOne) throw gateError(busyOne.id === s.id ? 'Claude is working in this chat. Wait for the turn to end.' : `Claude is working in chat ${String(busyOne.number).padStart(4, '0')}, which shares this merge. Wait for its turn to end.`, 'BUSY');
    let r;
    try {
      r = await worktree.undoMerge(u, { force: body.force === true });
    } catch (e) {
      throw Object.assign(e, { status: e.status || 409 });
    }
    for (const o of sharing) {
      o.mergeUndo = { ...o.mergeUndo, undone: Date.now() };
      if (o.id !== s.id) broadcast('session', o);
    }
    s.transcript.push({ kind: 'note', text: r.mode === 'revert' ? `Undid the merge into ${u.into} by adding a commit that reverses it. Later commits stay.` : `Undid the merge: ${u.into} is back at ${u.preHead.slice(0, 8)}. Uncommitted changes in the main checkout were kept. The merged commits are kept under refs/ide/undone/.` });
    store.save();
    broadcast('session', s);
    return;
  }
  if (!s.worktree || s.worktree.removed) throw gateError('This chat has no worktree', null, { status: 400 });
  // Forks share their original's worktree: every chat using it is affected.
  const peers = store.sessions().filter((o) => o.worktree && !o.worktree.removed && o.worktree.path === s.worktree.path);
  const busy = peers.find((o) => runner.isRunning(o.id));
  if (busy) throw gateError(busy.id === s.id ? 'Claude is working in this chat. Wait for the turn to end.' : `Claude is working in chat ${String(busy.number).padStart(4, '0')}, which shares this worktree. Wait for its turn to end.`, 'BUSY');
  if (body.action === 'merge') {
    const force = body.force && typeof body.force === 'object' ? body.force : {};
    if (!force.checks) {
      const g = await checks.gate(s);
      if (!g.ok) throw gateError(`${g.reason}. Merge anyway?`, 'checks');
    }
    if (!force.secrets && s.worktree.baseBranch) {
      const d = await gitlib.gitx(s.worktree.base, ['diff', '--no-color', '--no-ext-diff', '-U0', `${s.worktree.baseBranch}...${s.worktree.branch}`]);
      await gitlib.secretGate(s.worktree.base, d.ok && d.out.length <= 5_000_000 ? d.out : null, 'merged');
    }
    if (!force.overlap) {
      const o = (await overlap.compute(store.sessions()))[s.id];
      if (o && o.length) throw gateError(`Chat ${o.map((x) => String(x.number).padStart(4, '0')).join(', ')} also edited ${[...new Set(o.flatMap((x) => x.files))].slice(0, 5).join(', ')}. Merge anyway?`, 'overlap', { overlaps: o });
    }
    if (!force.protected && s.worktree.baseBranch) {
      const names = await gitlib.gitx(s.worktree.base, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '-z', `${s.worktree.baseBranch}...${s.worktree.branch}`]);
      const hits = names.ok ? protect.matching(names.out.split('\0').filter(Boolean), protect.patternsFor(await repoconf.mainTop(s.worktree.base))) : [];
      if (hits.length) throw gateError(`This merge changes protected paths: ${hits.slice(0, 6).map((h) => h.file).join(', ')}${hits.length > 6 ? ` and ${hits.length - 6} more` : ''}. Check those changes. Merge anyway?`, 'protected', { protected: hits.slice(0, 50) });
    }
    if (!force.review) {
      const fr = s.review && s.review.state === 'done' ? await review.freshness(s) : null;
      if (fr && fr.fresh && s.review.verdict === 'blocking') throw gateError(`The second review found blocking problems: ${s.review.summary.slice(0, 300).replace(/[.\s]+$/, '')}. Merge anyway?`, 'review', { review: 'blocking' });
      if (config.get('reviewBeforeMerge') && !(fr && fr.fresh)) throw gateError(`${fr ? fr.reason : s.review && s.review.state === 'running' ? 'The second review is still running' : 'No second review has read these changes'}. Merge anyway?`, 'review', { review: 'missing' });
    }
    if (!force.preflight && config.get('mergePreflight') && s.worktree.baseBranch) {
      const p = await checks.preflight(s).catch((e) => ({ ok: false, log: e.message }));
      if (!p.ok) throw gateError(`${p.conflict ? `Merging would conflict in ${(p.files || []).join(', ')}` : `The checks fail on the merged result (${p.command || 'checks'}${p.code != null ? `, exit code ${p.code}` : ''})`}. Merge anyway?`, 'preflight', { preflight: { conflict: !!p.conflict, log: String(p.log || '').slice(-2000) } });
    }
    const r = await worktree.merge(s.worktree, `Merge chat ${String(s.number).padStart(4, '0')}: ${s.title}`);
    // Every chat sharing the worktree gets the note, so Undo is there whichever one you are in.
    for (const o of peers) {
      o.mergeUndo = r.undo;
      if (o.id !== s.id) broadcast('session', o);
    }
    s.transcript.push({ kind: 'note', text: `Merged ${r.merged} commit${r.merged === 1 ? '' : 's'} from ${s.worktree.branch} into ${r.into}. Undo merge puts ${r.into} back to ${r.undo.preHead.slice(0, 8)}.` });
    setImmediate(() => waitfor.merged(s));
  } else if (body.action === 'remove') {
    // The chats in this worktree can no longer rewind; give their snapshot refs back first.
    const keep = new Set(store.sessions().filter((o) => !peers.includes(o)).flatMap((o) => snapsOf(o).map((n) => n.commit)));
    const theirs = peers.flatMap(snapsOf).filter((n) => !keep.has(n.commit));
    const r = await worktree.remove(s.worktree, { force: body.force === true });
    await snapshot.release(theirs.map((n) => ({ ...n, top: s.worktree.base }))).catch(() => {});
    for (const o of peers) {
      delete o.baseSnapshot;
      for (const t of o.transcript) if (t.snapshot) delete t.snapshot;
    }
    for (const o of peers) {
      o.worktree.removed = true;
      o.status = 'closed';
      o.closedAt = Date.now();
      o.transcript.push({ kind: 'note', text: `${o.id === s.id ? 'Removed the worktree' : `Chat ${String(s.number).padStart(4, '0')} removed the worktree this chat shared`}${r.branchDeleted ? ` and its merged branch ${s.worktree.branch}` : `; the branch ${s.worktree.branch} is kept`}. This chat is closed.` });
      if (o.id !== s.id) broadcast('session', o);
    }
  } else throw gateError('Unknown action', null, { status: 400 });
  store.save();
  broadcast('session', s);
}

// Per-chat actions for setup, checks, sync, the watchdog card, pull requests and batches.
async function sessionAction(s, action, body) {
  const a = String(body.action || '');
  const busy = () => {
    if (runner.isRunning(s.id)) throw Object.assign(new Error('Claude is working in this chat. Wait for the turn to end.'), { code: 'BUSY' });
  };
  if (action === 'setup') return setup.act(s, a) && { ok: true };
  if (action === 'checks') {
    if (a === 'run') return checks.request(s), { ok: true };
    if (a === 'cancel') return checks.cancel(s.id), { ok: true };
    if (a === 'send') return busy(), checks.sendFailure(s), { ok: true };
    throw new Error('Unknown checks action');
  }
  if (action === 'sync') {
    if (!s.worktree || s.worktree.removed) throw new Error('Only a chat with its own worktree can sync');
    const peers = store.sessions().filter((o) => o.worktree && !o.worktree.removed && o.worktree.path === s.worktree.path);
    const working = peers.find((o) => runner.isRunning(o.id));
    // Resolve too: a merge started under a running turn would mix into its edits.
    if (working) throw Object.assign(new Error(working.id === s.id ? 'Claude is working in this chat. Wait for the turn to end.' : `Claude is working in chat ${String(working.number).padStart(4, '0')}, which shares this worktree. Wait for its turn to end.`), { code: 'BUSY' });
    if (a === 'abort') {
      busy();
      await worktree.abortSync(s.worktree);
      s.transcript.push({ kind: 'note', text: `You aborted the sync with ${s.worktree.baseBranch}; the branch is as it was.` });
      return { aborted: true };
    }
    if (a === 'start' || a === 'resolve') {
      busy();
      const r = await worktree.sync(s.worktree);
      if (r.upToDate) return r;
      if (r.merged) {
        s.transcript.push({ kind: 'note', text: `Synced: merged ${r.merged} commit${r.merged === 1 ? '' : 's'} from ${s.worktree.baseBranch} into ${s.worktree.branch}.` });
        return r;
      }
      if (!r.already) s.transcript.push({ kind: 'note', text: `Syncing with ${s.worktree.baseBranch} conflicts in ${r.conflicts.join(', ')}. The merge is waiting in the worktree.` });
      if (a === 'resolve' && r.conflicts.length) runner.send(s.id, worktree.resolveMessage(s.worktree, r.conflicts));
      return r;
    }
    throw new Error('Unknown sync action');
  }
  if (action === 'resume-repair') {
    runner.resumeRepair(s.id, String(body.cardId || ''), a);
    return { ok: true };
  }
  if (action === 'watchdog') {
    if (a !== 'continue') throw new Error('Unknown watchdog action');
    runner.watchdogContinue(s.id, body.cardId ? String(body.cardId) : null);
    const hint = String(body.hint || '').trim();
    runner.send(s.id, hint || 'Continue where you left off. If you were repeating the same step, try a different approach instead.');
    return { ok: true };
  }
  if (action === 'followups') {
    if (a === 'add') return { followup: followups.add(s, body.text, body.when || 'turn') };
    if (a === 'edit') return { followup: followups.edit(s, String(body.id || ''), { text: body.text, when: body.when }) };
    if (a === 'remove') return followups.remove(s, String(body.id || '')), { ok: true };
    if (a === 'move') return followups.move(s, String(body.id || ''), body.dir === 'up' ? 'up' : 'down'), { ok: true };
    if (a === 'clear') return followups.clear(s), { ok: true };
    if (a === 'resume') return { sent: await followups.resume(s) };
    throw new Error('Unknown follow-up action');
  }
  if (action === 'review') {
    if (a === 'run') {
      // Runs in the background; the page follows s.review.
      review.run(s).catch((e) => console.error(`[chat ${s.number}] review: ${e.message}`));
      return { ok: true };
    }
    if (a === 'cancel') return review.cancel(s.id), { ok: true };
    if (a === 'send') return busy(), review.send(s, Array.isArray(body.ids) ? body.ids.map(String) : null), { ok: true };
    if (a === 'dismiss') {
      delete s.review;
      return { ok: true };
    }
    throw new Error('Unknown review action');
  }
  if (action === 'handoff') {
    const to = store.get(String(body.to || ''));
    if (!to || to.id === s.id) throw new Error('Choose another chat to send it to');
    if (to.archived) throw new Error('That chat is archived');
    const text = handoff.build(s, body.source || {}, body.note);
    // A working chat gets it as a follow-up after its turn, unless you asked to steer.
    if (runner.isRunning(to.id) && !body.now) {
      followups.add(to, text, 'turn');
      store.save();
      broadcast('session', to);
      return { queued: true, to: to.id };
    }
    runner.send(to.id, text);
    return { sent: true, to: to.id };
  }
  if (action === 'diffnotes') {
    if (a === 'add') return { note: diffnotes.add(s, body) };
    if (a === 'edit') return { note: diffnotes.edit(s, String(body.id || ''), body.text) };
    if (a === 'remove') return diffnotes.remove(s, String(body.id || '')), { ok: true };
    if (a === 'clear') return (s.diffNotes = []), { ok: true };
    if (a === 'send' || a === 'queue') {
      const text = diffnotes.message(s);
      if (!text) throw new Error('There are no comments to send');
      if (a === 'queue' || runner.isRunning(s.id)) {
        followups.add(s, text, 'turn');
        s.diffNotes = [];
        return { queued: true };
      }
      runner.send(s.id, text);
      s.diffNotes = [];
      return { sent: true };
    }
    throw new Error('Unknown comment action');
  }
  if (action === 'shot') {
    if (a === 'auto') {
      s.prefs ||= {};
      if (!body.on) delete s.prefs.autoShot;
      else {
        const port = Number(body.port);
        const p = String(body.path || '/').trim() || '/';
        shot.urlFor(port, p); // throws on a bad port or path
        s.prefs.autoShot = { port, path: p, size: shot.SIZES[body.size] ? body.size : 'desktop', send: !!body.send };
      }
      return { autoShot: s.prefs.autoShot || null };
    }
    if (a !== 'take') throw new Error('Unknown screenshot action');
    const r = await shot.take({ port: Number(body.port), path: body.path, size: body.size });
    const send = !!body.send;
    if (send && runner.isRunning(s.id)) {
      // Claude is working: keep it in the chat; it is in the message box for later.
      s.transcript.push({ kind: 'shot', image: r.image, url: r.url, size: r.size, at: Date.now() });
      return { shot: r, kept: true };
    }
    if (send) {
      runner.send(s.id, shot.message(r, String(body.note || '').trim()), { images: [r.image] });
      return { shot: r, sent: true };
    }
    s.transcript.push({ kind: 'shot', image: r.image, url: r.url, size: r.size, at: Date.now() });
    return { shot: r };
  }
  if (action === 'waitfor') {
    if (a === 'start') {
      if (!s.waitFor) throw new Error('This chat is not waiting for another');
      if (budgetRefusal()) throw new Error(budgetRefusal());
      await waitfor.start(s, 'You started this chat without waiting.');
      if (s.waitFor && s.waitFor.error) throw new Error(s.waitFor.error);
      return { ok: true };
    }
    if (a === 'cancel') return { text: waitfor.cancel(s) || '' };
    throw new Error('Unknown wait action');
  }
  if (action === 'split') {
    if (a === 'start') {
      busy();
      if (s.waitFor) throw new Error('This chat has not started yet');
      // One split at a time: a second one would lose the first one's way back.
      if (s.split && (s.split.state === 'running' || s.split.state === 'changed')) throw new Error('Undo or dismiss the last split first');
      const mode = split.MODES.includes(body.mode) ? body.mode : 'commits';
      const topics = String(body.topics || '').slice(0, 4000);
      const { base, snap } = await split.prepare(s);
      const old = s.split;
      s.split = { state: 'running', mode, base, snap, at: Date.now() };
      try {
        runner.send(s.id, split.message(s, { mode, base, topics }));
      } catch (e) {
        s.split = old;
        await snapshot.release([snap]).catch(() => {});
        throw e;
      }
      if (old && old.snap) await snapshot.release([old.snap]).catch(() => {});
      store.save();
      return { split: s.split };
    }
    if (a === 'undo') {
      busy();
      const sp = await split.undo(s);
      s.transcript.push({ kind: 'note', text: `Undid the split: the branch and the files are as they were before it. What was there just before the undo is kept as a git ref under refs/ide/snapshots/${sp.undoSnap && sp.undoSnap.commit ? ` (${sp.undoSnap.commit.slice(0, 12)})` : ''} in case you need it.` });
      return { split: sp };
    }
    if (a === 'dismiss') {
      if (s.split && s.split.state === 'running') throw new Error('The split is still running');
      // The snapshot from before the split is no longer needed (the one from before an undo stays).
      if (s.split && s.split.snap && s.split.state !== 'undone') await snapshot.release([s.split.snap]).catch(() => {});
      delete s.split;
      return { ok: true };
    }
    throw new Error('Unknown split action');
  }
  if (action === 'share') {
    if (a === 'create') {
      const made = share.create(s, { expires: body.expires, includeDiff: !!body.includeDiff, label: body.label });
      audit.record('share-created', { detail: { id: made.id, chat: s.number, expires: String(body.expires || '24h'), includeDiff: !!body.includeDiff } });
      return { share: made };
    }
    if (a === 'list') return { shares: share.list(s.id) };
    if (a === 'revoke') {
      const mine = share.list(s.id).some((x) => x.id === String(body.id || ''));
      if (!mine) throw Object.assign(new Error('That link no longer exists'), { status: 404 });
      share.revoke(String(body.id));
      audit.record('share-revoked', { detail: { id: String(body.id).slice(0, 16), chat: s.number } });
      return { ok: true };
    }
    throw new Error('Unknown share action');
  }
  if (action === 'playbook') {
    if (a !== 'run') throw new Error('Unknown playbook action');
    if (s.waitFor) throw new Error('This chat has not started yet');
    if (budgetRefusal()) throw new Error(budgetRefusal());
    const book = await playbooks.resolve(body.id, s.cwd);
    // A working chat (or one with a queue) gets every step queued; an idle one starts now.
    const idle = !runner.isRunning(s.id) && s.status !== 'working' && !s.needsApproval && !followups.list(s).length;
    if (!idle) return playbooks.queue(s, book, body.task), { queued: true, steps: book.steps.length };
    // Send the first message first (nothing is queued if it fails), then the rest.
    const steps = playbooks.prepare(s, book, body.task);
    runner.send(s.id, steps[0].text);
    playbooks.add(s, book, steps.slice(1), { nudge: false });
    return { queued: false, steps: book.steps.length };
  }
  if (action === 'batch') {
    if (a === 'start') return batch.startNow(s), { ok: true };
    throw new Error('Unknown batch action');
  }
  if (action === 'pr') {
    if (a === 'draft') {
      const d = await prlib.draft(s);
      if (d.cost) {
        s.suggestCost = (s.suggestCost || 0) + d.cost;
        spend.record({ session: s, kind: 'pr', usd: d.cost });
      }
      return d;
    }
    if (a === 'create') return { pr: await prlib.create(s, { title: body.title, body: body.body, draft: !!body.draft, base: body.base }) };
    if (a === 'poll') return { pr: await prlib.poll(s) };
    if (a === 'send-failure') {
      busy();
      const f = await prlib.failureLog(s);
      runner.send(s.id, prlib.failureMessage(s, f));
      return { ok: true };
    }
    if (a === 'forget') {
      delete s.pr;
      return { ok: true };
    }
    if (a === 'send-threads') return busy(), prlib.sendThreads(s, Array.isArray(body.ids) ? body.ids.map(String) : null, (id, text) => runner.send(id, text)), { ok: true };
    if (a === 'reply' || a === 'resolve') return { thread: await prlib.reply(s, String(body.threadId || ''), a === 'reply' ? body.body : '', { resolve: a === 'resolve' || !!body.resolve }) };
    throw new Error('Unknown pull request action');
  }
  throw new Error('Unknown action');
}

function previewProxyPort() {
  if (isLoopback(HOST) || !auth.enabled()) return null;
  return PREVIEW_PORT || PORT + 1;
}

module.exports = { server, start, hostName, isLoopback };
