'use strict';
// Finds credentials in text: a diff Claude wrote, what is about to be committed, pushed or
// merged, and exports. Rules are plain regular expressions plus an entropy check for
// `key = "long random string"` assignments. No dependencies.
//
// A hit is { rule, label, file, line, preview, fingerprint }. The preview masks the middle of
// the secret so the warning itself never shows it whole. The fingerprint (a short hash of the
// secret) is what the per-repo allowlist stores.

const crypto = require('crypto');

const RULES = [
  { rule: 'aws-key', label: 'AWS access key', re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g },
  { rule: 'github-token', label: 'GitHub token', re: /\b(gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g },
  { rule: 'anthropic-key', label: 'Anthropic API key', re: /\b(sk-ant-[A-Za-z0-9_-]{20,})/g },
  { rule: 'openai-key', label: 'OpenAI API key', re: /\b(sk-(?:proj-)?[A-Za-z0-9_-]{32,})/g },
  { rule: 'slack-token', label: 'Slack token', re: /\b(xox[abprs]-[A-Za-z0-9-]{10,})/g },
  { rule: 'slack-webhook', label: 'Slack webhook', re: /(https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,})/g },
  { rule: 'stripe-key', label: 'Stripe secret key', re: /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})/g },
  { rule: 'google-key', label: 'Google API key', re: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
  { rule: 'private-key', label: 'Private key', re: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----)/g },
  { rule: 'jwt', label: 'JSON Web Token', re: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g },
  { rule: 'url-password', label: 'Password in a connection string', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s@/'"]{6,})@[^\s'"]+/gi },
];
// key = "value" where the name says secret and the value looks random.
const ASSIGN = /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential)[A-Za-z0-9_.-]*)\b\s*[:=]\s*["'`]?([A-Za-z0-9+/=_\-.~]{16,})["'`]?/gi;
// Obvious placeholders are not secrets.
const PLACEHOLDER = /^(x+|\*+|0+|your[_-]?|changeme|example|placeholder|dummy|test|sample|redacted|todo|null|undefined|true|false|<.*>|\$\{.*\}|process\.env|env\.)/i;

function entropy(s) {
  const counts = {};
  for (const c of s) counts[c] = (counts[c] || 0) + 1;
  let e = 0;
  for (const n of Object.values(counts)) {
    const p = n / s.length;
    e -= p * Math.log2(p);
  }
  return e;
}
const fingerprint = (secret) => crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
function mask(secret) {
  if (secret.length <= 8) return '•'.repeat(secret.length);
  return `${secret.slice(0, 4)}${'•'.repeat(Math.min(12, secret.length - 6))}${secret.slice(-2)}`;
}

// Every secret in a piece of text, with its exact position: [{ start, end, rule, label, secret }].
// Positions come from the capture group (the d flag), so a secret that also appears elsewhere
// in its match (a password that equals the user name) is masked where it really is.
const withIndices = (re) => new RegExp(re.source, re.flags.includes('d') ? re.flags : re.flags + 'd');
const RULES_D = RULES.map((r) => ({ ...r, re: withIndices(r.re) }));
const ASSIGN_D = withIndices(ASSIGN);
const looksRandom = (value) => !(PLACEHOLDER.test(value) || /^[a-z]+$/i.test(value) || /^\d+$/.test(value) || entropy(value) < 3.5);
function findAll(text) {
  const found = [];
  for (const r of RULES_D) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(text))) {
      const [a, b] = m.indices[1];
      found.push({ start: a, end: b, rule: r.rule, label: r.label, secret: m[1] });
      if (m[0] === '') r.re.lastIndex++;
    }
  }
  ASSIGN_D.lastIndex = 0;
  let m;
  while ((m = ASSIGN_D.exec(text))) {
    const [a, b] = m.indices[2];
    if (!looksRandom(m[2])) continue;
    if (found.some((f) => f.start < b && a < f.end)) continue; // already caught by a specific rule
    found.push({ start: a, end: b, rule: 'assignment', label: `Secret-looking value for ${m[1]}`, secret: m[2] });
  }
  return found.sort((x, y) => x.start - y.start);
}
// text with each span replaced by fn(span); overlapping spans are merged.
function replaceSpans(text, spans, fn) {
  let out = '';
  let at = 0;
  for (const sp of spans) {
    if (sp.end <= at) continue;
    out += text.slice(at, Math.max(at, sp.start)) + fn(sp, text.slice(Math.max(at, sp.start), sp.end));
    at = sp.end;
  }
  return out + text.slice(at);
}

// Hits in one piece of text. `file` is only carried into the hits.
function scanText(text, file = null, { allow = [] } = {}) {
  const hits = [];
  const allowed = new Set(allow);
  const lines = String(text || '').split('\n');
  lines.forEach((lineText, i) => {
    if (lineText.length > 4000) lineText = lineText.slice(0, 4000); // minified files
    const found = findAll(lineText);
    if (!found.length) return;
    // The preview masks every secret on the line, not only the one it reports.
    const preview = replaceSpans(lineText, found, (sp, part) => mask(part)).trim().slice(0, 160);
    const seen = new Set();
    for (const f of found) {
      const fp = fingerprint(f.secret);
      if (allowed.has(fp) || seen.has(fp)) continue;
      seen.add(fp);
      hits.push({ rule: f.rule, label: f.label, file, line: i + 1, preview, fingerprint: fp });
    }
  });
  return hits;
}

// Hits in the added lines of a unified diff, with the file and the line in the new file.
function scanDiff(diffText, { allow = [] } = {}) {
  const hits = [];
  let file = null;
  let newLine = 0;
  let prev = '';
  for (const l of String(diffText || '').split('\n')) {
    const after = prev;
    prev = l;
    if (l.startsWith('+++ ') && after.startsWith('--- ')) {
      file = l.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
      if (file === '/dev/null') file = null;
      continue;
    }
    const h = /^@@@* (?:-\d+(?:,\d+)? )+\+(\d+)/.exec(l); // @@@ is a merge's combined diff
    if (h) {
      newLine = Number(h[1]);
      continue;
    }
    if (l.startsWith('+')) {
      for (const hit of scanText(l.slice(1), file, { allow })) hits.push({ ...hit, line: newLine });
      newLine++;
    } else if (!l.startsWith('-')) newLine++;
  }
  return hits;
}

// Replace every secret found in text with [redacted]. A private key is removed whole, from
// its BEGIN line to its END line (or to the end of the text when the END is missing).
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/g;
function redact(text) {
  const out = String(text || '').replace(KEY_BLOCK, '[redacted private key]');
  return replaceSpans(out, findAll(out), () => '[redacted]');
}

// A copy of a JSON-like value with every string redacted.
function redactDeep(v, depth = 0) {
  if (typeof v === 'string') return redact(v);
  if (depth > 40 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, depth + 1)]));
}

module.exports = { scanText, scanDiff, redact, redactDeep, fingerprint, entropy, RULES };
