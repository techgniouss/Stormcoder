/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Unit test for media/markdown.js — the renderer every transcript message passes through. Run:
//   node extensions/openvs-chat/scripts/test-markdown.mjs
//
// The module is a plain <script> that assigns `globalThis.StormMarkdown`, so it is loaded
// by evaluating the file rather than importing it. Everything below is string → string:
// no DOM, which is the whole reason the renderer was split out of main.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(fileURLToPath(new URL('../media/markdown.js', import.meta.url)), 'utf8');
const sandbox = { globalThis: undefined };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { render, escapeHtml } = sandbox.StormMarkdown;

// 1. The constructs a model emits every single message. Each of these used to reach the
// transcript as literal punctuation — the table as `|---|---|` rubble, the emphasis as
// asterisks, the quote as a stray `>`.
assert.equal(render('*emphasis* and **strong** and ~~gone~~'),
	'<em>emphasis</em> and <strong>strong</strong> and <del>gone</del><br />');
assert.equal(render('# H1\n###### H6'), '<h1>H1</h1><h6>H6</h6>');
assert.equal(render('> quoted\n> lines'), '<blockquote>quoted<br />lines<br /></blockquote>');
assert.equal(render('a\n\n---\n\nb'), 'a<br /><hr />b<br />');

// 1b. A blank line is a paragraph break only between two lines of prose. Beside a block it is
// the gap the block's own margin already makes, and emitting it too stacked a line of dead
// space above and below every table, list, heading and code block a model wrote.
assert.equal(render('a\n\nb'), 'a<br /><br />b<br />');
assert.equal(render('x\n\n| a |\n|---|\n| 1 |\n\n```\nc\n```\n\ny'),
	'x<br /><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>'
	+ '<pre><code>c</code></pre>y<br />');
assert.equal(render('intro:\n\n## Plan\n\n- one\n\ndone'), 'intro:<br /><h2>Plan</h2><ul><li>one</li></ul>done<br />');

// 2. Tables, including alignment and a ragged row — a model routinely writes one cell short.
assert.equal(
	render('| Model | Cost |\n|:---|---:|\n| a | 1 |\n| b |'),
	'<table><thead><tr><th style="text-align:left">Model</th><th style="text-align:right">Cost</th></tr></thead>'
	+ '<tbody><tr><td style="text-align:left">a</td><td style="text-align:right">1</td></tr>'
	+ '<tr><td style="text-align:left">b</td><td style="text-align:right"></td></tr></tbody></table>');

// 3. Nested lists keep their nesting, an ordered list keeps the number it started at, and a
// checklist renders as checkboxes. Flattening these lost the structure of every plan the
// assistant produced.
assert.equal(render('- one\n  - deep\n- two'),
	'<ul><li>one<ul><li>deep</li></ul></li><li>two</li></ul>');
assert.equal(render('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
assert.equal(render('- [x] done\n- [ ] todo'),
	'<ul><li class="task"><input type="checkbox" disabled checked />done</li>'
	+ '<li class="task"><input type="checkbox" disabled />todo</li></ul>');

// 4. Code is literal. Markdown inside a code span is text, not markup — the bug this
// module's token table exists to prevent — and a fenced block keeps its language.
assert.equal(render('`**not bold**` and `a_b_c`'),
	'<code>**not bold**</code> and <code>a_b_c</code><br />');
assert.equal(render('```ts\nconst a = 1;\n```'),
	'<pre><code class="language-ts" data-language="ts">const a = 1;</code></pre>');
// An unterminated fence is the normal state of a streaming answer.
assert.equal(render('```\nhalf'), '<pre><code>half</code></pre>');

// 5. Identifiers must survive. snake_case and a*b are not emphasis, and mangling them in a
// coding assistant's transcript is worse than not supporting emphasis at all.
assert.equal(render('call some_long_name(x) with a*b'), 'call some_long_name(x) with a*b<br />');

// 6. Links: explicit, bare, and hostile. `javascript:` must never reach an href, and an
// image is rendered as a link rather than a fetch the transcript performs on its own —
// a model can write a URL, and an <img> would make that an exfiltration channel.
assert.equal(render('[docs](https://example.com/a)'), '<a href="https://example.com/a" title="https://example.com/a" data-tip="https://example.com/a">docs</a><br />');
assert.equal(render('see https://example.com/x, ok'),
	'see <a href="https://example.com/x">https://example.com/x</a>, ok<br />');
assert.equal(render('[x](javascript:alert(1))'), '[x](javascript:alert(1))<br />');
assert.match(render('![shot](https://example.com/a.png)'), /^<a href="https:\/\/example\.com\/a\.png"[^>]*>Image: shot<\/a>/);

// 7. Model text is escaped exactly once, wherever it lands — prose, a table cell, a code
// block, a link label.
assert.equal(render('<img src=x onerror=alert(1)>'),
	'&lt;img src=x onerror=alert(1)&gt;<br />');
assert.equal(render('| a |\n|---|\n| <b>x</b> |'),
	'<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>&lt;b&gt;x&lt;/b&gt;</td></tr></tbody></table>');
assert.equal(escapeHtml(`<&"'>`), '&lt;&amp;&quot;&#39;&gt;');

// 8. Reasoning blocks still collapse, and the fences inside one do not pair with the
// answer's — the reason the thinking split runs before the code-fence pass at all.
{
	const html = render('*Thinking…*\n\n```js\nx\n```\n[thought for 3s]\n\n---\n\nAnswer');
	assert.match(html, /<details class="thinking" data-think="0">/);
	assert.match(html, /Thought for 3s/);
	assert.match(html, /<\/details>Answer<br \/>$/);
}

// A target holding balanced parentheses (Wikipedia-style) is one link, not a link and a stray `)`.
assert.equal(render('[w](https://en.wikipedia.org/wiki/Foo_(bar))'),
	'<a href="https://en.wikipedia.org/wiki/Foo_(bar)" title="https://en.wikipedia.org/wiki/Foo_(bar)" data-tip="https://en.wikipedia.org/wiki/Foo_(bar)">w</a><br />');
assert.equal(render('see https://en.wikipedia.org/wiki/Foo_(bar) now'),
	'see <a href="https://en.wikipedia.org/wiki/Foo_(bar)">https://en.wikipedia.org/wiki/Foo_(bar)</a> now<br />');
assert.equal(render('(see https://a.com/x).'), '(see <a href="https://a.com/x">https://a.com/x</a>).<br />',
	'an unbalanced closing parenthesis still stays outside the link');

// A fence indented under a list item loses the item's indent, front and back.
assert.match(render('1. a\n   ```js\n   if (x) {\n     y();\n   }\n   ```\n2. b'),
	/<code class="language-js" data-language="js">if \(x\) \{\n  y\(\);\n\}<\/code>/);

// Placeholder delimiters in the input must not collide with the renderer's own: a literal
// U+0000 0 U+0001 beside a code span used to splice the span's HTML in the wrong place.
assert.equal(render('\u00000\u0001 `x`'), '0 <code>x</code><br />');
assert.ok(!/[\u0000\u0001]/.test(render('a\u0000b\u0001c **d**')), 'control characters are stripped');

// Fence info string: only the first word is the language, never printed as code.
assert.equal(render('```ts title="a"\nx\n```'),
	'<pre><code class="language-ts" data-language="ts">x</code></pre>');
// Tilde fences, and a longer fence that holds a shorter one.
assert.equal(render('~~~py\nx\n~~~'), '<pre><code class="language-py" data-language="py">x</code></pre>');
assert.equal(render('````md\n```js\nx\n```\n````\nafter'),
	'<pre><code class="language-md" data-language="md">```js\nx\n```</code></pre>after<br />');
assert.equal(render('~~~\n```\nx\n~~~'), '<pre><code>```\nx</code></pre>');

// Loose lists stay one list, with their fences and paragraphs inside the item.
assert.equal(render('1. a\n\n2. b\n\n3. c'), '<ol><li>a</li><li>b</li><li>c</li></ol>');
assert.equal((render('1. a\n\n   more text\n\n2. b').match(/<ol/g) || []).length, 1);
{
	const html = render('1. a\n\n   ```js\n   x\n   ```\n\n2. b');
	assert.equal((html.match(/<ol/g) || []).length, 1);
	assert.ok(!html.includes('start='));
	assert.match(html, /<li>a<pre><code class="language-js" data-language="js">x<\/code><\/pre><\/li><li>b<\/li>/);
}
assert.equal((render('- a\n\ntext\n\n- b').match(/<ul/g) || []).length, 2, 'prose between lists still splits them');

// A link label cannot disguise its destination.
{
	const html = render('[https://github.com](https://evil.example.com/x)');
	assert.match(html, /title="https:\/\/evil\.example\.com\/x" data-tip="https:\/\/evil\.example\.com\/x"/);
	assert.match(html, /https:\/\/github\.com \(evil\.example\.com\)<\/a>/);
	assert.ok(!/\(github\.com\)/.test(render('[github.com](https://www.github.com/a)')), 'same host adds nothing');
	assert.ok(!render('[docs](https://evil.example.com)').includes('(evil'), 'plain words add nothing');
}

// Emphasis nests, `__init__` keeps its underscores, and an escaped star is a star, except in a
// Windows glob where the backslash is the point.
assert.equal(render('**bold with *italic* inside**'), '<strong>bold with <em>italic</em> inside</strong><br />');
assert.equal(render('***both***'), '<strong><em>both</em></strong><br />');
assert.equal(render('2 ** a and 3 ** b'), '2 ** a and 3 ** b<br />');
assert.equal(render('call __init__ first, __then this__'), 'call __init__ first, <strong>then this</strong><br />');
assert.equal(render('a \\*b\\* c'), 'a *b* c<br />');
assert.equal(render('src\\*.ts and C:\\Users\\_x'), 'src\\*.ts and C:\\Users\\_x<br />');

// A line break inside a table cell, but not one shown as code.
assert.match(render('| a |\n|---|\n| x<br>y `<br>` |'), /<td>x<br \/>y <code>&lt;br&gt;<\/code><\/td>/);

// Lists and code inside a quote.
assert.equal(render('> - one\n> - two\n>\n> ```js\n> x\n> ```\nafter'),
	'<blockquote><ul><li>one</li><li>two</li></ul><pre><code class="language-js" data-language="js">x</code></pre></blockquote>after<br />');

// File links: a hint for the chat, never an href, and nothing for addresses or versions.
assert.equal(render('[client.ts](src/client.ts:42)'), '<span class="file-ref" data-path="src/client.ts" data-line="42">client.ts</span><br />');
assert.ok(!render('[x](src/"onclick=1.ts)').includes('"onclick'), 'a path cannot break out of its attribute');
{
	const target = text => JSON.parse(JSON.stringify(sandbox.StormMarkdown.fileTarget(text) ?? null));
	assert.deepEqual(target('src/client.ts:42'), { path: 'src/client.ts', line: 42 });
	assert.deepEqual(target('src/client.ts:42-50'), { path: 'src/client.ts', line: 42 });
	assert.deepEqual(target('a.ts#L4'), { path: 'a.ts', line: 4 });
	assert.deepEqual(target('C:\\proj\\a.ts:3'), { path: 'C:\\proj\\a.ts', line: 3 });
	assert.deepEqual(target('package.json'), { path: 'package.json' });
	for (const no of ['1.4.6', 'v1.2', 'localhost:3000', 'node:fs', 'foo.bar()', 'https://a.b/c.html', 'npm run build', '']) { assert.equal(target(no), null, no); }
}

// What the user typed is shown as typed: only a closed fence is code.
{
	const { renderPlain } = sandbox.StormMarkdown;
	assert.equal(renderPlain('def __init__(self):\n    x = 1\n# top <b>'), '<div class="plain">def __init__(self):\n    x = 1\n# top &lt;b&gt;</div>');
	assert.equal(renderPlain('see\n```js\nlet a\n```\nok'),
		'<div class="plain">see</div><pre><code class="language-js" data-language="js">let a</code></pre><div class="plain">ok</div>');
	assert.equal(renderPlain('```\nnot closed'), '<div class="plain">```\nnot closed</div>');
}

// Streaming: whatever prefix is on screen is what rendering that prefix gives, a finished piece
// is never drawn again once the next one has begun, and a blank line between paragraphs is
// there from the start instead of appearing when the reply ends.
{
	const { pieces } = sandbox.StormMarkdown;
	const samples = [
		'First para.\n\nSecond para.\n\n\nThird.\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nEnd.',
		'intro\n\n- a\n- b\n\n  more\n\n1. x\n\n2. y\n\ntext\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> q\n\n# H\n\nlast',
		'````md\n```js\nx\n```\n\ninside\n````\n\nafter the four-backtick block',
		'🤔 *Thinking…*\n\nhmm\n\n```\nx\n```\n[thought for 3s]\n\n---\n\nAnswer.\n\nMore.',
	];
	for (const text of samples) {
		/** @type {string[]} */
		let shown = [];
		for (let end = 1; end <= text.length; end++) {
			const now = pieces(text.slice(0, end));
			assert.equal(now.map(p => p.html()).join(''), render(text.slice(0, end)));
			const keys = now.map(p => p.key);
			// All but the last two pieces are settled: the last is growing, and the one before it
			// may still learn whether a gap follows.
			for (let i = 0; i < Math.min(shown.length, keys.length) - 2; i++) { assert.equal(keys[i], shown[i], `piece ${i} was redrawn at ${end} of ${JSON.stringify(text.slice(0, 30))}`); }
			shown = keys;
		}
	}
	assert.equal(render('a\n\nb'), pieces('a\n\nb').map(p => p.html()).join(''));
	assert.equal(pieces('a\n\nb').length, 2, 'two paragraphs are two pieces');
	assert.ok(render(samples[2]).endsWith('after the four-backtick block<br />') && pieces(samples[2]).length === 2, 'a fence inside a longer fence does not end it');
}

console.log('PASS test-markdown.mjs');
