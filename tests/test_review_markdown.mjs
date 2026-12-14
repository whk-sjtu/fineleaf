import assert from 'node:assert/strict';
import test from 'node:test';
import { renderReviewMarkdown as render } from '../public/review-markdown.mjs';

test('review Markdown preserves compact plain feedback and renders basic blocks', () => {
  assert.equal(render('One line\n  next line'), 'One line\n  next line');
  assert.equal(render('## A\nb'), '<h2>A</h2>b');
  assert.equal(render('## A\n\nb\n\nc\n\n> d'), '<h2>A</h2>b\n\nc<blockquote>d</blockquote>');
  assert.equal(render(String.raw`\*plain\* -- 2025\. was`), '*plain* – 2025. was');
  assert.equal(render(String.raw`2025\. was`), '2025. was');
  for (let level = 1; level <= 4; level++) {
    assert.equal(render('#'.repeat(level) + ' **Title**'), `<h${level}><strong>Title</strong></h${level}>`);
  }
  assert.equal(render('- **one**\n* __two__\n3. *three*\n4. ~~four~~'),
    '<ul><li><strong>one</strong></li><li><strong>two</strong></li></ul>' +
    '<ol start="3"><li><em>three</em></li><li><del>four</del></li></ol>');
  assert.equal(render('> see\n> this'), '<blockquote>see\nthis</blockquote>');
});

test('math, citations and code are opaque to Markdown, including across block boundaries', () => {
  const calls = [];
  const options = {
    renderMath(latex, display) { calls.push([latex, display]); return '<math></math>'; },
    resolveCitation: key => key === 'paper__*' ? '17' : undefined,
  };
  const body = String.raw`**$x_i * y_j$** \(a_1 + a_2\) $$z_3$$
\[a_i
* b_j\] ~\cite{paper__*} \textit{fine}`;
  assert.equal(render(body, options), '<strong><math></math></strong> <math></math> ' +
    '<span class="math-display-block"><math></math></span>\n' +
    '<span class="math-display-block"><math></math></span> [17] <em>fine</em>');
  assert.deepEqual(calls, [['x_i * y_j', false], ['a_1 + a_2', false], ['z_3', true], ['a_i\n* b_j', true]]);
  const code = 'inline `$x$ **a**`\n```tex\n$foo$\n# **x** <b>\n```';
  assert.equal(render(code, options), 'inline <code>$x$ **a**</code><pre><code>$foo$\n# **x** &lt;b&gt;</code></pre>');
  assert.equal(calls.length, 4);
  assert.equal(render('```\n$pending$'), '<pre><code>$pending$</code></pre>');
  assert.equal(render(String.raw`\$5 and \cite{key_name}`), '$5 and [key_name]');
});

test('bare links end before Chinese punctuation, quotation marks and emphasis delimiters', () => {
  const url = 'https://example.org/a';
  const anchor = '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
  for (const [marker, tag] of [['*', 'em'], ['**', 'strong'], ['__', 'strong'], ['~~', 'del']]) {
    assert.equal(render(marker + url + marker), '<' + tag + '>' + anchor + '</' + tag + '>');
  }
  assert.equal(render('请看' + url + '，然后修改。'), '请看' + anchor + '，然后修改。');
  assert.equal(render('见 ' + url + '。下一句'), '见 ' + anchor + '。下一句');
  assert.equal(render('See "' + url + '".'), 'See &quot;' + anchor + '&quot;.');
  assert.equal(render('[文档](' + url + '，b_)'),
    '<a href="' + url + '%EF%BC%8Cb_" target="_blank" rel="noopener noreferrer">文档</a>');
});

test('only explicit allowed schemes become links and untrusted text stays escaped', () => {
  for (const url of ['https://example.org/p_(1)', 'http://example.org/p', 'mailto:editor@example.org']) {
    assert.equal(render('[**read**](' + url + ')'),
      '<a href="' + url + '" target="_blank" rel="noopener noreferrer"><strong>read</strong></a>');
  }
  assert.match(render('Visit https://example.org/a.'), /<a href="https:\/\/example.org\/a"[^>]+>https:\/\/example.org\/a<\/a>\./);
  assert.match(render('(https://example.org/A_(b)).'), />https:\/\/example.org\/A_\(b\)<\/a>\)\./);
  assert.match(render('[price](https://example.org/?a=$1&b=$2)'), /href="https:\/\/example.org\/\?a=\$1&amp;b=\$2"/);
  assert.equal(render('[https://example.org](https://example.net)').match(/<a /g).length, 1);
  for (const url of ['javascript:alert(1)', 'data:text/html,hello', '//example.org', 'jav&#x61;script:alert(1)']) {
    assert.doesNotMatch(render('[go](' + url + ')'), /<a\b/);
  }
  const markup = render('<img src=x> **<b>** [<svg>](https://example.org/?q="x"&y=1) \x000\x00');
  assert.doesNotMatch(markup, /<(img|b|svg)\b/);
  assert.match(markup, /href="https:\/\/example.org\/\?q=%22x%22&amp;y=1"/);
  assert.match(markup, /&lt;svg&gt;<\/a>/);
  assert.equal(render(String.raw`\cite{key}`, {resolveCitation: () => '<em>'}), '[&lt;em&gt;]');
});
