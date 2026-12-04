'use strict';
// Sample chats and repositories for demo mode, so the layout looks like a working day. Only
// seeded into an empty list while demo mode is on (see applyDemo in store.js); NO_SEED=1
// turns it off. Times are relative to now.

const crypto = require('crypto');

const M = 60_000;
const H = 60 * M;

function sess(n, o) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    number: n,
    title: o.title,
    repo: o.repo || 'apps',
    cwd: process.cwd(),
    icon: o.icon || '💬',
    pinned: !!o.pinned,
    parentId: o.parentId || null,
    status: o.status || 'ready',
    questions: o.questions || 0,
    createdAt: now - (o.age || H),
    lastActivity: now - (o.idle ?? o.age ?? H),
    closedAt: o.closed ? now - o.closed : null,
    claudeSessionId: null,
    demo: true,
    model: null,
    context: { used: o.ctx || 40_000, total: 1_000_000, cacheReused: (o.ctx || 40_000) - 1400, fresh: 1400, out: 200 },
    transcript: o.transcript || [
      { kind: 'user', text: o.first || o.title, at: now - (o.age || H) },
      { kind: 'assistant', text: o.reply || 'On it.', at: now - (o.age || H) + M },
    ],
    insights: o.insights || [],
    choice: o.choice || null,
  };
}

function seedState() {
  const now = Date.now();
  const orch = sess(1, {
    title: 'Orchestrator', icon: '🎛️', pinned: true, status: 'waiting', questions: 5, age: 22 * H + 13 * M,
    reply: 'Five sessions are waiting on you. Want me to go through them in order?',
  });
  const parking = sess(2, {
    title: 'Parking Lot', icon: '🅿️', pinned: true, status: 'waiting', questions: 1, age: 3 * H + 48 * M,
    reply: 'Parked three ideas for later. Should the voice one go first?',
  });
  const mockups = sess(3, {
    title: 'Session color mockups for waiting-on-you', icon: '🎨', repo: 'claude-code-ide', parentId: orch.id,
    status: 'waiting', questions: 4, age: 22 * H + 50 * M,
    reply: 'Here are four palettes. Which one reads best at a glance?',
  });

  const t0 = now - 4 * M;
  const main = sess(201, {
    title: 'Claude Code IDE blinking waiting tabs · Compact at 600K everywhere', icon: '🔔', repo: 'apps',
    status: 'working', age: 25 * M, idle: 0, ctx: 180_000,
    transcript: [
      { kind: 'user', text: 'Okay, I want a special card, kind of like in a quote card format, that shows how this chat started.', at: now - 25 * M },
      { kind: 'assistant', text: 'Added the quote card above the transcript. It pins the first message of every chat.', at: now - 22 * M },
      { kind: 'user', text: "So, can we, let's see here. Can we change it to 600K or is it kind of off or on? That's it?", at: now - 6 * M },
      { kind: 'diff', file: 'cc/claude-settings.json', lines: [{ sign: '+', text: '  "autoCompactWindow": 600000,' }], hooks: 2 },
      { kind: 'assistant', text: 'Now the other four machines, through a small script so each file stays valid JSON.', at: now - 5 * M },
      { kind: 'warning', title: 'Restart into Build 239: How this chat started card (+1 more)', sub: 'Will wait for 🔔 0201: Claude Code IDE blinking waiting tabs: Running your hooks' },
      { kind: 'steps', label: 'Ran commands', at: t0 - M, items: ['Set 600K on the other machines and read back', 'Commit the template change in cc'] },
      { kind: 'user', text: "Can you get me a HTML mock-up of my sessions on the left, my horizontal view of the sessions? I'm thinking we have the pinned ones, right? We have the orchestrator, the parking lot. Then we kind of have all of the blinking ones waiting on you. And then we have like active ones. Like those should be, maybe those have like, maybe those ones are all the ones that are spinning. Like they're literally just working right now. They're active. And then stale. And then recently closed. Maybe there's more, maybe there's less, but I kind of want to start with that and kind of think through that.", at: t0 },
      { kind: 'hooks', count: 11, names: ['Fleet', 'Voice', 'Prompt check', 'Model', 'DCI'], at: t0 },
      { kind: 'assistant', text: 'Compact size is set everywhere. Now the session-list mockup. First I am checking the app\'s real colors and group names so the mockup matches it.', at: t0 },
      { kind: 'steps', label: 'Ran commands', at: now - 2 * M, items: ["Read the app's colors and group names", 'Read theme colors and the list\'s group order', 'Read theme colors and current group order'] },
      { kind: 'assistant', text: "I have the app's real colors and today's group order. Writing the mockup now.", at: now - M },
    ],
    insights: [
      { dot: 'green', title: 'The one thing to learn', body: 'Where a chat began is the fastest reminder of what it is for.' },
      { dot: 'tool', title: 'The one thing to do', done: true, body: 'Done: 💬 How this chat started' },
      { dot: 'blue', title: 'What your message meant', body: "You want each chat's first message pinned in view as a quote card, so you remember why the chat exists." },
      { dot: 'blue', title: 'Why did you have to say it?', body: 'Tab names drift as work goes on, and nothing showed the original ask.' },
      { dot: 'orange', title: 'What should change?', done: true, body: 'Done in the app' },
      { dot: 'orange', title: 'Should CLAUDE.md change?', done: true, body: 'Done: the claude-code-ide CLAUDE.md now describes the card' },
    ],
  });

  const waiting = [
    ['Brainstorm the onboarding flow', '🧠', 4, 2 * M + 16_000],
    ['Mic permissions on first launch', '🎙️', 5, 9 * M + 27_000],
    ['Weekly usage dashboard', '📊', 1, H + 3 * M + 37_000],
    ['Video export settings', '🎬', 7, H + 5 * M],
  ].map(([title, icon, q, age], i) =>
    sess(190 + i, { title, icon, status: 'waiting', questions: q, age, reply: 'A few questions before I go on. Which do you prefer?' })
  );

  // Show the suggestion cards on a fresh install.
  const esc = waiting[1];
  esc.title = 'Select Health payments';
  esc.icon = '🧾';
  esc.repo = 'gmail-helper';
  esc.status = 'ready';
  esc.questions = 0;
  esc.transcript = [
    { kind: 'user', id: 'seed-u1', text: 'Find the Select Health payment receipts from November and total them.', at: now - 9 * M },
    { kind: 'steps', label: 'Browsed', at: now - 8 * M, items: ['Searched Gmail for Select Health receipts', 'Opened the SelectHealth portal link'] },
    { kind: 'note', text: 'Stopped by you' },
    { kind: 'user', id: 'seed-u2', text: 'when I click esc I want to see the same interupt message in the ide like vs code does', at: now - 7 * M },
    {
      kind: 'suggestion', id: 'seed-s1', type: 'new_topic', state: 'open', at: now - 7 * M, forItem: 'seed-u2',
      title: 'Esc interrupt note in Claude Code IDE',
      detail: 'This chat is about payments; the Esc note is an IDE change.',
      brief: {
        from: { number: esc.number, title: 'Select Health payments' },
        ask: 'when I click esc I want to see the same interupt message in the ide like vs code does',
        justHappened: 'you pressed Esc; the turn was stopped mid-way while it opened a SelectHealth link.',
        carry: ['claude-code-ide/logs/2026-12-01.log'],
        repo: { name: 'claude-code-ide', build: 213, uncommitted: 0 },
        leftBehind: '2 open loose ends (portal check, receipt watcher)',
      },
    },
  ];
  main.transcript.splice(main.transcript.length - 1, 0, {
    kind: 'suggestion', id: 'seed-s2', type: 'claude_md', state: 'open', at: now - 2 * M,
    title: 'Save the 600K compact rule',
    detail: 'You set auto-compact to 600K on every machine; new machines will not know.',
    prompt: 'Add this rule to the project CLAUDE.md: "Every machine uses autoCompactWindow 600000 in claude-settings.json; set it when adding a machine."',
  });

  const chats = [
    ['Recipe parser edge cases', '🧠', 'waiting', 10, 48 * H + M],
    ['Terminal font fallback', '🖥️', 'waiting', 1, 48 * H + 20 * M],
    ['Release notes for Build 239', '🧱', 'ready', 0, 27 * M + 48_000],
    ['Crash on car-mode toggle', '🚗', 'ready', 0, 34 * M + 8_000],
    ['Keychain token refresh', '🔑', 'ready', 0, 35 * M + 54_000],
  ].map(([title, icon, status, q, age], i) => sess(170 + i, { title, icon, status, questions: q, age }));

  const stale = Array.from({ length: 6 }, (_, i) =>
    sess(100 + i, {
      title: ['Old lint cleanup', 'Try Swift 6 strict mode', 'Docs site search', 'Theme token audit', 'Flaky snapshot test', 'Sync settings via iCloud'][i],
      icon: ['🧹', '🐦', '🔎', '🎨', '🧪', '☁️'][i], status: 'ready', age: (30 + i * 9) * H,
    })
  );

  const closed = [
    sess(150, { title: 'Fix tab overflow menu', icon: '📑', status: 'closed', age: 5 * H, closed: 40 * M }),
    sess(151, { title: 'Bump node to 22', icon: '🟩', status: 'closed', age: 9 * H, closed: 3 * H }),
  ];

  const choiceSess = sess(205, {
    title: 'Queue first-message quote card for iOS', icon: '📱', repo: 'claude-code-ios', status: 'waiting', questions: 1, age: 12 * M,
    reply: 'iOS build is green. What next?\n\n1. Push to claude-code-ios.\n2. Wait for the IDE build first.',
    choice: { options: [{ key: '1', label: 'Push to claude-code-ios.' }, { key: '2', label: 'Wait for the IDE build first.' }], sends: '1 — Push to claude-code-ios.' },
  });

  return {
    nextNumber: 206,
    openTabs: [main.id, waiting[0].id, waiting[1].id, choiceSess.id, mockups.id],
    activeTab: main.id,
    sessions: [orch, parking, mockups, main, ...waiting, ...chats, ...stale, ...closed, choiceSess],
    repos: [
      { name: 'cc', build: 1294, summary: 'Auto-compact window at 600K', lastCommit: now - M, pushed: true, uncommitted: ['hooks/fleet.sh', 'hooks/voice.sh', 'templates/claude-settings.json', 'bin/sync-machines', 'README.md', 'hooks/model.sh', 'hooks/dci.sh', 'machines.json', 'lib/json-merge.js', 'lib/log.js', 'CHANGELOG.md'] },
      { name: 'claude-code-ide', build: 239, summary: 'Restore checkpoint history, add Dec 2 entry', lastCommit: now - 25 * M, pushed: true, uncommitted: [] },
      { name: 'claude-code-ios', build: 243, summary: 'Queue first-message quote card from IDE Build 239', lastCommit: now - 26 * M, pushed: true, uncommitted: Array.from({ length: 14 }, (_, i) => `Sources/View${i + 1}.swift`) },
    ],
  };
}

module.exports = { seedState };
