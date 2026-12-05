// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// A small, safe Markdown renderer for Claude's replies. It is a pure function from text to an
// HTML string. Everything is escaped first and markup is only added around escaped text, so
// nothing from the text can become a tag, an attribute or a script. Raw HTML in the text is shown
// as text. Links must be http, https or mailto. Supported: headings, paragraphs, bold, italic,
// inline code, fenced code blocks (with a language label and a Copy button), ordered and
// unordered lists, blockquotes and links.
(function (root) {
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  const SAFE_URL = /^(https?:\/\/|mailto:)[^\s<>"'`\\]+$/i;

  // Inline markup on one run of text that has no code spans in it.
  function plain(raw) {
    const links = [];
    // Links first: the text is escaped, then the link is pulled out so emphasis can't reach its href.
    let s = esc(raw).replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      // url is already escaped, so it can't break out of the attribute. Entities were escaped
      // too (&amp;), so a url can't smuggle in another scheme.
      if (!SAFE_URL.test(url.replace(/&amp;/g, '&').replace(/&#39;|&quot;|&lt;|&gt;/g, '"'))) return m;
      links.push({ url, label });
      return `\u0000${links.length - 1}\u0000`;
    });
    s = emphasis(s);
    return s.replace(/\u0000(\d+)\u0000/g, (m, n) => {
      const l = links[Number(n)];
      return `<a href="${l.url}" target="_blank" rel="noopener noreferrer">${emphasis(l.label)}</a>`;
    });
  }
  function emphasis(s) {
    return s
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__([^_\n]+?)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\s][^_\n]*?)_(?!\w)/g, '$1<em>$2</em>');
  }
  function inline(text) {
    const src = String(text ?? '').replace(/\u0000/g, '');
    let out = '';
    let last = 0;
    const re = /(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g;
    let m;
    while ((m = re.exec(src))) {
      out += plain(src.slice(last, m.index)) + `<code>${esc(m[2])}</code>`;
      last = m.index + m[0].length;
    }
    return out + plain(src.slice(last));
  }

  function codeBlock(lang, lines) {
    const label = lang ? `<span class="md-lang">${esc(lang)}</span>` : '<span class="md-lang"></span>';
    return `<div class="md-code"><div class="md-code-h">${label}<button type="button" class="md-copy" data-md-copy title="Copy this code">Copy</button></div><pre><code>${esc(lines.join('\n'))}</code></pre></div>`;
  }

  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]{0,24})[^\n]*$/;
  const BULLET = /^ {0,3}[-*+]\s+(.*)$/;
  const ORDERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const QUOTE = /^ {0,3}>\s?(.*)$/;

  function render(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      let m = FENCE.exec(line);
      if (m) {
        const fence = m[1];
        const body = [];
        i++;
        // An unterminated fence runs to the end of the text (a reply that is still streaming).
        while (i < lines.length) {
          const t = lines[i].trim();
          if (t.startsWith(fence[0].repeat(fence.length)) && /^(`+|~+)$/.test(t)) break;
          body.push(lines[i]);
          i++;
        }
        i++; // the closing fence
        out.push(codeBlock(m[2], body));
        continue;
      }
      if ((m = HEADING.exec(line))) {
        const n = m[1].length;
        out.push(`<h${n} class="md-h">${inline(m[2])}</h${n}>`);
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])[1]);
        out.push(`<blockquote>${render(body.join('\n'))}</blockquote>`);
        continue;
      }
      if (BULLET.test(line) || ORDERED.test(line)) {
        const ordered = ORDERED.test(line) && !BULLET.test(line);
        const re = ordered ? ORDERED : BULLET;
        const start = ordered ? Number(ORDERED.exec(line)[1]) : 1;
        const items = [];
        while (i < lines.length) {
          const it = re.exec(lines[i]);
          if (it) { items.push([it[ordered ? 2 : 1]]); i++; continue; }
          // An indented line carries on the item above it. A blank line ends the list.
          if (items.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !FENCE.test(lines[i])) { items[items.length - 1].push(lines[i].trim()); i++; continue; }
          break;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ''}>${items.map((l) => `<li>${l.map(inline).join('<br>')}</li>`).join('')}</${tag}>`);
        continue;
      }
      // A paragraph runs until a blank line or the start of another block.
      const para = [];
      while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !QUOTE.test(lines[i]) && !BULLET.test(lines[i]) && !ORDERED.test(lines[i])) para.push(lines[i++]);
      if (!para.length) para.push(lines[i++]);
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
    return out.join('');
  }

  const api = { render, inline, esc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Markdown = api;
})(typeof window !== 'undefined' ? window : globalThis);
