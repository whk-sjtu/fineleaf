// Opaque tokens keep code and LaTeX out of Markdown's block and emphasis parsers.
// Only text slots may expand to markup. Link destinations are validated separately.
import { escapeHtml, readInlineLatex } from './latex-preview.mjs';

function link(url, label) {
  if (!/^(?:https?:\/\/|mailto:)/i.test(url) || /[\s\x00-\x1f\x7f]/.test(url)) return null;
  try {
    const href = new URL(url).href;
    return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
  } catch {
    return null;
  }
}

// Stop before enclosing prose punctuation, retaining balanced parentheses in the URL.
function urlLength(raw, inDestination) {
  let depth = 0, end = 0;
  for (; end < raw.length; end++) {
    if (!inDestination && /[。，、；：！？（）【】《》「」『』“”‘’"']/.test(raw[end])) break;
    if (raw[end] === '(') depth++;
    if (raw[end] === ')') {
      if (depth === 0) break;
      depth--;
    }
  }
  if (!inDestination) {
    while (end > 0 && /[.,!?;:*_~]/.test(raw[end - 1])) end--;
  }
  return end;
}

export function renderReviewMarkdown(value, options) {
  const source = String(value ?? '').replace(/\r\n?/g, '\n').replaceAll('\x00', '\uFFFD');
  const slots = [];
  const urls = new Map();
  const fences = new Set();
  function slot(html) {
    return '\x00' + (slots.push(html) - 1) + '\x00';
  }

  const tokens = /^ {0,3}(`{3,})[^`\n]*$|(`+)|(?<![a-z0-9])((?:https?:\/\/|mailto:)[^\s<>\]]+)|~?\\cite(?![a-zA-Z])|\\([a-zA-Z]+|.)|\$/gim;
  let protectedText = '', start = 0;
  for (let token; (token = tokens.exec(source));) {
    let end = tokens.lastIndex, html;
    if (token[1]) {
      const closing = /^ {0,3}(`{3,})[ \t]*$/gm;
      closing.lastIndex = end + 1;
      let match;
      while ((match = closing.exec(source)) && match[1].length < token[1].length) {}
      const code = source.slice(end + 1, match?.index ?? source.length).replace(/\n$/, '');
      html = '<pre><code>' + escapeHtml(code) + '</code></pre>';
      end = match ? closing.lastIndex : source.length;
    } else if (token[2]) {
      const closing = /(`+)|\n/g;
      closing.lastIndex = end;
      let match;
      while ((match = closing.exec(source)) && match[1] && match[1] !== token[2]) {}
      if (match?.[1] !== token[2]) continue;
      html = '<code>' + escapeHtml(source.slice(end, match.index)) + '</code>';
      end = closing.lastIndex;
    } else if (token[3]) {
      const length = urlLength(token[0], source.slice(token.index - 2, token.index) === '](');
      const url = token[0].slice(0, length);
      urls.set(slots.length, url);
      html = escapeHtml(url);
      end = token.index + length;
    } else if (/^\\[*`~>.-]$/.test(token[0])) {
      html = escapeHtml(token[0][1]);
    } else {
      const latex = readInlineLatex(source, token, end, options);
      if (!latex) continue;
      html = latex.html;
      end = latex.end;
    }
    const marker = slot(html);
    if (token[1]) fences.add(marker);
    protectedText += source.slice(start, token.index) + marker;
    start = tokens.lastIndex = end;
  }
  protectedText += source.slice(start);

  function expand(text) {
    return escapeHtml(text).replace(/--/g, '–').replace(/\x00(\d+)\x00/g, (_, index) => slots[index]);
  }

  function emphasis(text) {
    // Match delimiters in source text only. The generated tags are opaque slots too.
    const pairs = [
      [/\*\*(?=\S)(.+?)\*\*/g, 'strong'],
      [/(?<![\p{L}\p{N}_])__(?=\S)(.+?)__(?![\p{L}\p{N}_])/gu, 'strong'],
      [/~~(?=\S)(.+?)~~/g, 'del'],
      [/\*(?=\S)([^*]+?)\*/g, 'em'],
    ];
    for (const [pattern, tag] of pairs) {
      text = text.replace(pattern, (_, body) => slot('<' + tag + '>') + body + slot('</' + tag + '>'));
    }
    return expand(text);
  }

  function inline(text) {
    // URL slots expand as text inside labels, avoiding nested anchors.
    const links = /\[([^\[\]\n]+)\]\(\x00(\d+)\x00\)|\x00(\d+)\x00/g;
    text = text.replace(links, (match, label, destination, bare) => {
      const url = urls.get(Number(destination ?? bare));
      if (!url) return match;
      const html = link(url, label ? emphasis(label) : escapeHtml(url));
      return html ? slot(html) : match;
    });
    return emphasis(text);
  }

  const lines = protectedText.split('\n');
  const blocks = [];
  let plainLines = [];
  function flushPlain(beforeBlock) {
    let text = plainLines.map(inline).join('\n');
    if (blocks.length) text = text.replace(/^\n+/, '');
    if (beforeBlock) text = text.replace(/\n+$/, '');
    if (text) blocks.push(text);
    plainLines = [];
  }
  const list = /^ {0,3}([-*]|\d{1,9}\.)[ \t]+(.*)$/;
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    const heading = /^ {0,3}(#{1,4})[ \t]+(.*)$/.exec(line);
    const item = list.exec(line);
    const quoteLine = line.startsWith('>');
    if (!heading && !item && !quoteLine && !fences.has(line)) {
      plainLines.push(line);
      continue;
    }
    flushPlain(true);
    if (heading) {
      const tag = 'h' + heading[1].length;
      blocks.push('<' + tag + '>' + inline(heading[2]) + '</' + tag + '>');
    } else if (item) {
      const ordered = item[1].endsWith('.');
      const tag = ordered ? 'ol' : 'ul';
      const items = [inline(item[2])];
      let next;
      while (i < lines.length && (next = list.exec(lines[i])) && next[1].endsWith('.') === ordered) {
        items.push(inline(next[2]));
        i++;
      }
      const number = ordered ? parseInt(item[1], 10) : 1;
      blocks.push('<' + tag + (number === 1 ? '' : ' start="' + number + '"') + '><li>' +
        items.join('</li><li>') + '</li></' + tag + '>');
    } else if (quoteLine) {
      const quote = [inline(line.replace(/^> ?/, ''))];
      while (i < lines.length && /^>/.test(lines[i])) quote.push(inline(lines[i++].replace(/^> ?/, '')));
      blocks.push('<blockquote>' + quote.join('\n') + '</blockquote>');
    } else {
      blocks.push(inline(line));
    }
  }
  flushPlain();
  return blocks.join('');
}
