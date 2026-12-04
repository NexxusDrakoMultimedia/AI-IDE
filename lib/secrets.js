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

// Hits in one piece of text. `file` is only carried into the hits.
function scanText(text, file = null, { allow = [] } = {}) {
  const hits = [];
  const allowed = new Set(allow);
  const seen = new Set();
  const lines = String(text || '').split('\n');
  lines.forEach((lineText, i) => {
    if (lineText.length > 4000) lineText = lineText.slice(0, 4000); // minified files
    const add = (rule, label, secret) => {
      const fp = fingerprint(secret);
      if (allowed.has(fp) || seen.has(fp + i)) return;
      seen.add(fp + i);
      hits.push({ rule, label, file, line: i + 1, preview: lineText.replace(secret, mask(secret)).trim().slice(0, 160), fingerprint: fp });
    };
    for (const r of RULES) {
      r.re.lastIndex = 0;
      let m;
      while ((m = r.re.exec(lineText))) add(r.rule, r.label, m[1]);
    }
    ASSIGN.lastIndex = 0;
    let m;
    while ((m = ASSIGN.exec(lineText))) {
      const value = m[2];
      if (PLACEHOLDER.test(value) || /^[a-z]+$/i.test(value) || /^\d+$/.test(value)) continue;
      if (entropy(value) < 3.5) continue;
      if (hits.some((h) => h.line === i + 1)) continue; // already caught by a specific rule
      add('assignment', `Secret-looking value for ${m[1]}`, value);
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
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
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

// Replace every secret found in text with [redacted].
function redact(text) {
  let out = String(text || '');
  for (const r of RULES) out = out.replace(r.re, (all, secret) => all.replace(secret, '[redacted]'));
  out = out.replace(ASSIGN, (all, name, value) => (PLACEHOLDER.test(value) || entropy(value) < 3.5 || /^[a-z]+$/i.test(value) ? all : all.replace(value, '[redacted]')));
  return out;
}

// A copy of a JSON-like value with every string redacted.
function redactDeep(v, depth = 0) {
  if (typeof v === 'string') return redact(v);
  if (depth > 40 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, depth + 1)]));
}

module.exports = { scanText, scanDiff, redact, redactDeep, fingerprint, entropy, RULES };
