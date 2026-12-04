'use strict';
// Receipts for claims. When Claude's reply at the end of a turn says the tests pass (or the
// build, lint or type check), look at what actually ran in that turn:
//   verified      the last matching command after the last edit succeeded
//   stale         it succeeded, but files were edited after it
//   contradicted  the last matching command failed
//   none          nothing matching ran in this turn
// No model call: plain patterns over the reply and the turn's Bash commands and results.

const KINDS = {
  tests: {
    label: 'tests',
    claim: /\b(all\s+(?:the\s+)?(?:\d+\s+)?tests?\s+(?:now\s+)?(?:pass|passed|passing|are\s+passing|succeed)|tests?\s+(?:now\s+|all\s+|still\s+)?(?:pass|passed|passing|are\s+(?:now\s+)?(?:passing|green)|succeed(?:ed)?)|test\s+suite\s+(?:now\s+)?(?:passes|passed|is\s+green)|(?:\d+|all)\s+(?:of\s+\d+\s+)?tests?\s+passed|tests?\s+are\s+green|(?:verified|confirmed)\s+(?:that\s+)?(?:the\s+)?tests?\s+pass)\b/i,
    cmd: /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?|npx\s+(?:jest|vitest|mocha|playwright\s+test)|jest|vitest|mocha|pytest|python3?\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+(?:test|nextest)|node\s+--test|deno\s+test|phpunit|rspec|rake\s+test|mvn\b[^|&;]*\btest|gradlew?\b[^|&;]*\btest|make\s+(?:test|check)|ctest|dotnet\s+test|tox|nox|mix\s+test|swift\s+test|bundle\s+exec\s+rspec)\b/i,
  },
  build: {
    label: 'build',
    claim: /\b(?:(?:the\s+)?build\s+(?:now\s+)?(?:passes|passed|succeeds|succeeded|is\s+green|works)|builds\s+(?:cleanly|successfully|fine|without\s+errors)|compiles\s+(?:cleanly|successfully|fine|without\s+(?:errors|warnings)))\b/i,
    cmd: /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|cargo\s+build|go\s+build|make(?:\s+all)?(?=\s|$)|mvn\b[^|&;]*\b(?:package|compile|install)|gradlew?\b[^|&;]*\b(?:build|assemble)|dotnet\s+build|tsc(?!\s+--noEmit)|vite\s+build|next\s+build|webpack|swift\s+build|xcodebuild)\b/i,
  },
  lint: {
    label: 'lint',
    claim: /\b(?:lint(?:ing|er)?\s+(?:now\s+)?(?:passes|passed|is\s+clean|is\s+happy|reports\s+no)|no\s+lint(?:ing)?\s+(?:errors|warnings|issues)|(?:eslint|ruff|clippy|flake8|rubocop|golangci-lint)\s+(?:passes|is\s+clean|reports\s+no))\b/i,
    cmd: /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint|eslint|ruff(?:\s+check)?|flake8|pylint|rubocop|golangci-lint|cargo\s+clippy|biome\s+(?:check|lint)|stylelint|shellcheck)\b/i,
  },
  types: {
    label: 'type check',
    claim: /\b(?:type[- ]?checks?\s+(?:now\s+)?(?:passes|passed|cleanly|clean|without\s+errors)|no\s+type\s+errors|(?:tsc|mypy|pyright)\s+(?:passes|is\s+clean|reports\s+no))\b/i,
    cmd: /\b(?:tsc\s+--noEmit|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|tsc|check-types)|mypy|pyright|vue-tsc|flow\s+check)\b/i,
  },
};
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Output that says a run failed even when the tool did not flag an error.
const FAILED_OUTPUT = /(?:^|\n)\s*(?:FAIL\b|FAILED\b|✗|✖|not ok \d)|\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b|\bnpm ERR!|Traceback \(most recent call last\)|exit(?:ed)? (?:with )?code [1-9]|\bpanicked at\b/i;

// A negated or hedged claim ("tests don't pass", "should pass", "I couldn't run the tests")
// is not a claim of success.
const HEDGE = /(?:\b(?:not|never|no longer|unable|cannot|should|would|will|might|may|expect|hopefully|once|if|until|unless|before|after you|try|make sure|ensure|so that|whether|check|verify that|run)\b|n't\b)[^.\n]{0,40}$/i;

function claimsIn(text) {
  const found = [];
  const t = String(text || '');
  for (const [kind, k] of Object.entries(KINDS)) {
    const re = new RegExp(k.claim.source, 'gi');
    let m;
    while ((m = re.exec(t))) {
      const before = t.slice(Math.max(0, m.index - 60), m.index);
      const sentenceStart = before.lastIndexOf('.') >= 0 ? before.slice(before.lastIndexOf('.') + 1) : before;
      if (HEDGE.test(sentenceStart)) continue;
      found.push({ kind, quote: m[0] });
      break;
    }
  }
  return found;
}

// Did a run fail? The tool's error flag wins; otherwise read the output.
function runFailed(run) {
  if (run.error) return true;
  const out = String(run.output || '');
  if (FAILED_OUTPUT.test(out) && !/\b0\s+failed\b/i.test(out)) return true;
  return false;
}

// events: the turn in order — { type: 'run', command, error, output, done } and
// { type: 'edit', file }. extra: { checksCommand } counts as a test command.
function judge(text, events, { checksCommand = '' } = {}) {
  const claims = claimsIn(text);
  if (!claims.length) return [];
  const extra = String(checksCommand || '').trim();
  return claims.map(({ kind, quote }) => {
    const k = KINDS[kind];
    const matches = (cmd) => k.cmd.test(cmd) || (kind === 'tests' && extra && cmd.includes(extra));
    let lastRun = -1;
    let lastEdit = -1;
    events.forEach((e, i) => {
      if (e.type === 'edit') lastEdit = i;
      else if (e.type === 'run' && e.done && matches(String(e.command || ''))) lastRun = i;
    });
    if (lastRun < 0) return { kind, label: k.label, quote, state: 'none' };
    const run = events[lastRun];
    const base = { kind, label: k.label, quote, command: String(run.command).slice(0, 200) };
    if (runFailed(run)) return { ...base, state: 'contradicted', output: String(run.output || '').slice(-600) };
    if (lastEdit > lastRun) return { ...base, state: 'stale', edited: events[lastEdit].file || null };
    return { ...base, state: 'verified' };
  });
}

// Per-turn recorder kept on the CLI process.
function recorder() {
  const events = [];
  const byId = new Map();
  return {
    events,
    tool(name, input, id) {
      if (name === 'Bash' && input && input.command) {
        const e = { type: 'run', command: String(input.command), done: false };
        events.push(e);
        if (id) byId.set(id, e);
      } else if (EDIT_TOOLS.has(name)) events.push({ type: 'edit', file: input && (input.file_path || input.notebook_path) });
    },
    result(id, { error, text }) {
      const e = byId.get(id);
      if (!e) return;
      byId.delete(id);
      e.done = true;
      e.error = !!error;
      e.output = String(text || '').slice(-4000);
    },
  };
}

module.exports = { judge, claimsIn, runFailed, recorder, KINDS };
