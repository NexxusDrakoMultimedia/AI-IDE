'use strict';
// A chat as Markdown, for pasting into an issue, a PR or notes.

const fence = (text) => {
  const t = String(text || '');
  const ticks = '`'.repeat(Math.max(3, ...(t.match(/`+/g) || []).map((m) => m.length + 1)));
  return `${ticks}\n${t}\n${ticks}`;
};
const when = (t) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');

// Secrets found in the chat are replaced with [redacted] unless redact is false.
function toMarkdown(s, { steps = true, redact = true } = {}) {
  const md = render(s, { steps });
  return redact ? require('./secrets').redact(md) : md;
}
function render(s, { steps }) {
  const out = [];
  out.push(`# ${String(s.number).padStart(4, '0')}: ${s.title}`, '');
  const meta = [`Repository: ${s.repo}`, s.model ? `Model: ${s.model}` : null, `Started: ${when(s.createdAt)}`, s.worktree ? `Branch: ${s.worktree.branch}` : null, s.cost ? `Estimated cost: $${s.cost.toFixed(2)}` : null].filter(Boolean);
  out.push(meta.map((m) => `- ${m}`).join('\n'), '');
  for (const t of s.transcript) {
    switch (t.kind) {
      case 'user':
        out.push(`## You${t.at ? ` · ${when(t.at)}` : ''}`, '', t.text || '', ...(t.images && t.images.length ? ['', `_${t.images.length} image${t.images.length === 1 ? '' : 's'} attached_`] : []), '');
        break;
      case 'assistant':
        out.push('## Claude', '', t.text || '', '');
        break;
      case 'steps':
        if (steps) out.push(`<details><summary>${t.items.length} step${t.items.length === 1 ? '' : 's'} · ${t.label}</summary>\n\n${t.items.map((x) => `- ${x}`).join('\n')}\n\n</details>`, '');
        break;
      case 'diff':
        if (steps) out.push(`Changed \`${t.file}\`:`, '', fence(t.lines.map((l) => `${l.sign} ${l.text}`).join('\n')).replace(/^```+/, (m) => m + 'diff'), '');
        break;
      case 'approval':
        out.push(`> 🔐 Claude asked to ${t.summary.charAt(0).toLowerCase() + t.summary.slice(1)}: ${{ allowed: 'allowed', always: 'allowed and remembered', denied: 'denied', expired: 'not answered', pending: 'waiting' }[t.state] || t.state}`, '');
        break;
      case 'warning':
        out.push(`> ⚠ ${t.title}${t.sub ? `: ${t.sub}` : ''}`, '');
        break;
      case 'note':
        out.push(`_${t.text}_`, '');
        break;
      default:
        break;
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

module.exports = { toMarkdown };
