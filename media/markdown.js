/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
/**
 * The transcript's markdown renderer.
 *
 * Split out of main.js for the same reason `prompts.js` was: main.js is one large IIFE that
 * reaches for a live workbench on load, so nothing inside it can be exercised directly, and
 * this is the one part of the webview every single message goes through. It is pure
 * string → HTML with no DOM access at all, which is what lets `scripts/test-markdown.mjs`
 * drive it directly.
 *
 * Two rules hold this together:
 *   * text that came from a model is escaped exactly once, at the point it enters the
 *     output — every construct below either escapes its own text or holds already-escaped
 *     HTML in the token table,
 *   * inline constructs are resolved against a token table rather than against the growing
 *     HTML string, so a later rule can never reach inside an earlier rule's output. That is
 *     what stopped `` `**x**` `` from rendering bold *inside* a code span, and what keeps
 *     the autolinker off the href it just wrote.
 */
(function () {
	'use strict';

	/** Stormcoder's bolt, drawn once and reused by every bolt mark in the UI. */
	const STORM_BOLT_PATH = 'M14 2 5 14h6l-1.5 8 9.5-13h-6Z';

	// Reasoning arrives inline in the token stream, fenced by these markers (see
	// src/persona/thinking.ts, which also stamps the duration just inside the closer).
	const THINK_OPEN = '*Thinking…*\n\n';
	const THINK_CLOSE = '\n\n---\n\n';
	const THINK_DURATION = /\n*\[thought for (\d+)s\]\s*$/;

	/**
	 * Placeholder delimiters for the inline token table. Control characters, so no model
	 * output can spell one: anything a model actually types is escaped before these are
	 * substituted back in, and a NUL cannot survive that escaping as itself.
	 */
	const TOK_OPEN = '\u0000';
	const TOK_CLOSE = '\u0001';
	const TOKEN_RE = /\u0000(\d+)\u0001/g;

	/** A GFM table's delimiter row — what separates a header from a table's body. */
	const TABLE_DELIM = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
	/** A horizontal rule: three or more of the same marker, nothing else on the line. */
	const HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
	const QUOTE = /^\s*>\s?(.*)$/;
	const HEADING = /^(#{1,6})\s+(.*)$/;
	const BULLET = /^(\s*)[-*+]\s+(.*)$/;
	const NUMBERED = /^(\s*)(\d+)[.)]\s+(.*)$/;
	/** Output that ends on a closed block construct, i.e. not on a line of prose. */
	const BLOCK_END = /(?:<\/(?:table|blockquote|ul|ol|pre|h[1-6])>|<hr \/>)$/;
	/** A fence's opening line: indent, a run of 3+ backticks or tildes, then the info string. */
	const FENCE_OPEN = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
	/** The one-line stand-in renderProse leaves where a fenced block was lifted out (U+0002 n U+0003). */
	const CODE_LINE = /^(\s*)\u0002(\d+)\u0003$/;

	/** @param {string} text */
	function escapeHtml(text) {
		return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
	}

	/**
	 * A link's href, or undefined when the target is not one we are willing to emit.
	 * Only http(s) and mailto: a model can write any string it likes here, and `javascript:`
	 * in an anchor is a click away from script execution.
	 * @param {string} url
	 */
	function safeHref(url) {
		const trimmed = url.trim();
		return /^(https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : undefined;
	}

	/**
	 * The lower-cased host a URL-looking string names, or '' when the string does not look
	 * like a URL or domain (ordinary link text such as "docs").
	 * @param {string} value
	 */
	function hostOf(value) {
		const v = value.trim();
		const mail = /^mailto:[^@\s]*@([^\s?]+)/i.exec(v);
		if (mail) { return mail[1].toLowerCase(); }
		const m = /^(?:https?:\/\/)?(?:[^\s\/@?#]*@)?((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*)(?::\d+)?(?:[\/?#]\S*)?$/i.exec(v);
		return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
	}

	/**
	 * Reads "src/client.ts", "src/client.ts:42", "src/client.ts:42-50" or "src/client.ts#L42" as a
	 * file and a line. Only a guess from the shape: the host says whether such a file exists
	 * before anything is made clickable. Undefined for addresses, versions, plain words.
	 * @param {string} text
	 * @returns {{ path: string, line?: number } | undefined}
	 */
	function fileTarget(text) {
		const m = /^((?:[a-z]:[\\/])?[^\s:*?"<>|#`]+?)(?:(?::|#L)(\d{1,7})(?:(?:-L?|:)\d{1,7})?)?$/i.exec(String(text).trim());
		if (!m || m[1].length > 400 || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) { return undefined; }
		const path = m[1];
		const name = path.split(/[\\/]/).pop() || '';
		// A dotted name with a letter in its extension, or a path with a folder in it and a line.
		if (!/\.[a-z][\w-]*$/i.test(name) && !(m[2] && /[\\/]/.test(path)) && !/^(?:Makefile|Dockerfile|LICENSE)$/.test(name)) { return undefined; }
		if (/[(){}=;,]/.test(path)) { return undefined; }
		return m[2] ? { path, line: Number(m[2]) } : { path };
	}

	/**
	 * Renders one line of inline markdown: code spans, links, bold, italic, strikethrough.
	 *
	 * Every construct that produces HTML parks it in `tokens` and leaves a placeholder
	 * behind, so the rules that run after it see the placeholder rather than the markup.
	 * Without that, emphasis leaked into code spans and the autolinker matched the URL
	 * inside an href it had just written.
	 * @param {string} text
	 */
	function renderInline(text) {
		/** @type {string[]} */
		const tokens = [];
		/** @param {string} html */
		const hold = html => `${TOK_OPEN}${tokens.push(html) - 1}${TOK_CLOSE}`;

		let source = String(text).replace(/[\u0000\u0001]/g, '');
		// `\*` is a literal star, except in a line that holds a Windows path, where the backslash is
		// part of what the reader needs to see (`src\*.ts`).
		if (!/\w\\\w/.test(source)) {
			source = source.replace(/\\([*_`~])(?![.\\]\w)/g, (_m, ch) => hold(ch));
		}
		// Code spans come out of the RAW text, before escaping: their content is literal, so
		// nothing inside one may be read as markdown.
		// U+0000/U+0001 delimit the placeholders below; literal ones in the input would be
		// mistaken for them and splice in the wrong token (or undefined).
		let out = source.replace(/`([^`\n]+)`/g, (_m, code) => hold(`<code>${escapeHtml(code)}</code>`));
		out = escapeHtml(out);

		// Explicit links first, so the autolinker below never sees a URL that already has an
		// anchor. An image (`![alt](url)`) is rendered as a link, not an <img>: a transcript
		// that silently fetches a URL a model wrote is an exfiltration channel, and a link
		// the user chooses to open is not.
		// The target may hold one level of balanced parentheses (`…/wiki/Foo_(bar)`), which a plain
		// "up to the first )" cut short — truncating the href and leaving a stray `)` in the text.
		out = out.replace(/(!?)\[([^\]\n]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)\s*\)/g, (m, bang, label, url) => {
			const href = safeHref(url);
			if (!href) {
				const file = bang || /^(?:javascript|data|vbscript):/i.test(url) ? undefined : fileTarget(url);
				if (!file) { return m; }
				// Text for now; the chat turns it into a link once the host has found the file.
				return hold(`<span class="file-ref" data-path="${file.path}"${file.line ? ` data-line="${file.line}"` : ''}>${label.trim() || url}</span>`);
			}
			const text_ = label.trim() || href;
			// The label is what the reader sees and the href is where the click goes; a label
			// that reads as one site while pointing at another is the classic phishing shape.
			// The real destination is always on the title/tooltip, and printed when the two differ.
			const shown = hostOf(text_);
			const real = hostOf(href);
			const suffix = shown && real && shown !== real ? ` (${real})` : '';
			return hold(`<a href="${href}" title="${href}" data-tip="${href}">${bang ? 'Image: ' : ''}${text_}${suffix}</a>`);
		});
		// Bare URLs. Trailing sentence punctuation is left outside the link — "see https://x.com."
		// should not link the full stop.
		out = out.replace(/(^|[\s(])(https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))*(?:[^\s<>().,;:!?'"]|\([^\s<>()]*\)))/g,
			(_m, lead, url) => `${lead}${hold(`<a href="${url}">${url}</a>`)}`);

		/** Italic inside bold: `**bold with *italic* in it**`. @param {string} s */
		const inner = s => s.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, (_m, lead, t) => `${lead}${hold(`<em>${t}</em>`)}`)
			.replace(/(^|[^\w_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\w_])/g, (_m, lead, t) => `${lead}${hold(`<em>${t}</em>`)}`);
		out = out.replace(/\*\*(?=\S)((?:[^*\n]|\*[^*\s](?:[^*\n]*[^*\s])?\*)+?)\*\*(?!\*)/g, (_m, s) => hold(`<strong>${inner(s)}</strong>`));
		out = out.replace(/(?<![\w_])__(?=\S)([^_\n]+)__(?![\w_])/g,
			// `__init__` in prose is Python's name, not the word "init" in bold.
			(m, s) => /^[a-z0-9]+$/.test(s) ? hold(m) : hold(`<strong>${s}</strong>`));
		out = out.replace(/~~([^~\n]+)~~/g, (_m, s) => hold(`<del>${s}</del>`));
		// Italic runs last and is the fussiest: `*` must not match a bullet or a bare
		// multiplication sign, and `_` must not match inside snake_case identifiers, which
		// are everywhere in the code this assistant talks about.
		out = out.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g,
			(_m, lead, s) => `${lead}${hold(`<em>${s}</em>`)}`);
		out = out.replace(/(^|[^\w_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\w_])/g,
			(_m, lead, s) => `${lead}${hold(`<em>${s}</em>`)}`);

		// Substitution repeats because a held anchor's label can itself contain a held code
		// span. Bounded by the table's size: every pass resolves at least one token.
		for (let i = 0; i <= tokens.length && TOKEN_RE.test(out); i++) {
			TOKEN_RE.lastIndex = 0;
			out = out.replace(TOKEN_RE, (_m, index) => tokens[Number(index)] ?? '');
		}
		TOKEN_RE.lastIndex = 0;
		return out;
	}

	/**
	 * A table cell: inline markdown, and `<br>` as the line break models use there (a cell has no
	 * other way to hold two lines). A break inside a code span is left as text.
	 * @param {string} cell
	 */
	function cellHtml(cell) {
		const marked = cell.replace(/\u0004/g, '').replace(/(`[^`]*`)|\s*<br\s*\/?>\s*/gi, (_m, code) => code || '\u0004');
		return renderInline(marked).replace(/\u0004/g, '<br />');
	}

	/**
	 * Renders a GFM pipe table starting at `start`, or undefined when the lines there are
	 * not one. Models reach for a table whenever they compare options, and every one of
	 * them used to land in the transcript as raw `|---|---|` rubble.
	 * @param {string[]} lines
	 * @param {number} start
	 */
	function renderTable(lines, start) {
		if (start + 1 >= lines.length || !lines[start].includes('|') || !TABLE_DELIM.test(lines[start + 1])) {
			return undefined;
		}
		/** @param {string} row */
		const cells = row => {
			const trimmed = row.trim().replace(/^\|/, '').replace(/\|$/, '');
			return trimmed.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
		};
		const header = cells(lines[start]);
		// Alignment is per column and comes from where the colons sit in the delimiter row.
		const align = cells(lines[start + 1]).map(spec => {
			const left = spec.startsWith(':');
			const right = spec.endsWith(':');
			return right ? (left ? 'center' : 'right') : (left ? 'left' : '');
		});
		/** @param {string[]} row @param {string} tag */
		const rowHtml = (row, tag) => '<tr>' + row.map((cell, i) => {
			const style = align[i] ? ` style="text-align:${align[i]}"` : '';
			return `<${tag}${style}>${cellHtml(cell)}</${tag}>`;
		}).join('') + '</tr>';

		let end = start + 2;
		const body = [];
		for (; end < lines.length; end++) {
			const line = lines[end];
			if (!line.trim() || !line.includes('|')) {
				break;
			}
			const row = cells(line);
			// Ragged rows are normal from a model. Pad or trim to the header's width so the
			// table stays rectangular instead of dropping cells off the end.
			while (row.length < header.length) { row.push(''); }
			body.push(rowHtml(row.slice(0, header.length), 'td'));
		}
		const html = `<table><thead>${rowHtml(header, 'th')}</thead>`
			+ (body.length ? `<tbody>${body.join('')}</tbody>` : '') + '</table>';
		return { html, end };
	}

	/**
	 * Whether line `i` opens a block construct — the constructs renderBlocks gives margins of
	 * their own rather than a trailing `<br />`.
	 * @param {string[]} lines
	 * @param {number} i
	 */
	function startsBlock(lines, i) {
		const line = lines[i];
		return (line.includes('|') && i + 1 < lines.length && TABLE_DELIM.test(lines[i + 1]))
			|| CODE_LINE.test(line) || QUOTE.test(line) || HR.test(line) || HEADING.test(line) || BULLET.test(line) || NUMBERED.test(line);
	}

	/**
	 * Renders a non-code segment: headings, lists (nested), tables, blockquotes, rules and
	 * paragraphs.
	 *
	 * Line breaks are preserved literally (`<br />`) rather than folded into paragraphs,
	 * which is what the transcript has always done — a chat answer reads the way the model
	 * laid it out. Block constructs deliberately emit no `<br />` of their own: their own
	 * margins do that spacing, and a stray break either side of a table left a visible gap.
	 * The blank line a model writes around a block is the same gap by another route, so a
	 * blank line only becomes a break between two lines of prose (see `blockAdjacent`).
	 * @param {string} text
	 * @param {string[]} [codes] code blocks lifted out by renderProse
	 * @param {number} [depth] how many quotes this text is inside
	 */
	function renderBlocks(text, codes = [], depth = 0) {
		const lines = String(text).split('\n');
		let html = '';
		/**
		 * Whether the blank line at `i` touches a block: the segment's edge (a fence or the
		 * message's own start/end lies beyond it) or a block construct on either side.
		 * @param {number} i
		 */
		const blockAdjacent = i => {
			if (html === '' || BLOCK_END.test(html)) { return true; }
			let next = i + 1;
			while (next < lines.length && lines[next].trim() === '') { next++; }
			return next >= lines.length || startsBlock(lines, next);
		};
		/**
		 * Open list elements, outermost first: the indent that opened each, its tag, and
		 * whether its current `<li>` is still open. A nested list belongs *inside* the item
		 * it hangs off, so the parent's item stays open across it — closing it first and
		 * emitting the sublist as a sibling is invalid markup that only happens to indent.
		 */
		const stack = /** @type {{ indent: number, tag: 'ul' | 'ol', liOpen: boolean }[]} */ ([]);
		/** Closes every list nested deeper than `toIndent` (all of them by default). */
		const closeLists = (toIndent = -1) => {
			while (stack.length && stack[stack.length - 1].indent > toIndent) {
				const top = /** @type {{ indent: number, tag: 'ul' | 'ol', liOpen: boolean }} */ (stack.pop());
				html += `${top.liOpen ? '</li>' : ''}</${top.tag}>`;
			}
		};

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];

			const code = CODE_LINE.exec(line);
			if (code) {
				const indent = code[1].replace(/\t/g, '    ').length;
				// A fence indented under a list item belongs to that item, inside its <li>.
				if (indent >= 2 && stack.length) { closeLists(indent - 1); } else { closeLists(); }
				html += codes[Number(code[2])] ?? '';
				continue;
			}

			const table = renderTable(lines, i);
			if (table) {
				closeLists();
				html += table.html;
				i = table.end - 1;
				continue;
			}

			const quote = QUOTE.exec(line);
			if (quote) {
				closeLists();
				// The quoted lines are a small document of their own: lists, code and headings work in it.
				const inside = [quote[1]];
				for (let next; i + 1 < lines.length && (next = QUOTE.exec(lines[i + 1])); i++) { inside.push(next[1]); }
				html += `<blockquote>${depth < 6 ? renderProse(inside.join('\n'), depth + 1) : inside.map(l => renderInline(l) + '<br />').join('')}</blockquote>`;
				continue;
			}

			if (HR.test(line) && !stack.length) {
				closeLists();
				html += '<hr />';
				continue;
			}

			const heading = HEADING.exec(line);
			if (heading) {
				closeLists();
				html += `<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`;
				continue;
			}

			const bullet = BULLET.exec(line);
			const numbered = NUMBERED.exec(line);
			if (bullet || numbered) {
				const m = /** @type {RegExpExecArray} */ (bullet ?? numbered);
				const indent = m[1].replace(/\t/g, '    ').length;
				const tag = bullet ? 'ul' : 'ol';
				const content = bullet ? m[2] : m[3];
				// A shallower indent closes back to that level; a deeper one opens a nested
				// list inside the item that is still open above it.
				closeLists(indent);
				let top = stack[stack.length - 1];
				if (!top || top.indent < indent) {
					// `start` keeps a list that begins at 3. from being silently renumbered to 1.
					const start = !bullet && m[2] !== '1' ? ` start="${Number(m[2])}"` : '';
					html += `<${tag}${start}>`;
					stack.push({ indent, tag, liOpen: false });
				} else if (top.tag !== tag) {
					// A bullet list where a numbered one was open (or the reverse) is a new list.
					html += `${top.liOpen ? '</li>' : ''}</${top.tag}><${tag}>`;
					stack.pop();
					stack.push({ indent, tag, liOpen: false });
				}
				top = /** @type {{ indent: number, tag: 'ul' | 'ol', liOpen: boolean }} */ (stack[stack.length - 1]);
				if (top.liOpen) {
					html += '</li>';
				}
				// Task list items render as a real (disabled) checkbox — a plain `[x]` in the
				// text is how a checklist looks when nobody implemented it.
				const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
				if (task) {
					const checked = task[1].toLowerCase() === 'x' ? ' checked' : '';
					html += `<li class="task"><input type="checkbox" disabled${checked} />${renderInline(task[2])}`;
				} else {
					html += `<li>${renderInline(content)}`;
				}
				top.liOpen = true;
				continue;
			}

			// A plain line while a list is open and indented under it is that item's
			// continuation, not a paragraph that should close the list.
			if (stack.length && /^\s{2,}\S/.test(line)) {
				html += renderInline(line.trim()) + '<br />';
				continue;
			}
			if (stack.length && line.trim() === '') {
				// A blank line between items, or before an indented paragraph or fence, is a
				// loose list: it stays one list instead of restarting as a new <ol>.
				let next = i + 1;
				while (next < lines.length && lines[next].trim() === '') { next++; }
				const after = lines[next];
				if (after !== undefined && (BULLET.test(after) || NUMBERED.test(after) || /^\s{2,}\S/.test(after))) {
					continue;
				}
			}
			closeLists();
			if (line.trim() === '') {
				if (!blockAdjacent(i)) { html += '<br />'; }
			} else {
				html += renderInline(line) + '<br />';
			}
		}
		closeLists();
		return html;
	}

	/**
	 * Renders prose: fenced code blocks verbatim, everything else through renderBlocks.
	 * An unterminated fence — the normal state of a streaming answer — is rendered as code
	 * to its end, so a block does not flip between prose and code as it arrives.
	 * @param {string} text
	 * @param {number} [depth] how many quotes this text is inside
	 */
	function renderProse(text, depth = 0) {
		const lines = String(text).replace(/[\u0002\u0003]/g, '').split('\n');
		/** @type {string[]} */
		const codes = [];
		/** @type {string[]} */
		const kept = [];
		for (let i = 0; i < lines.length; i++) {
			const open = FENCE_OPEN.exec(lines[i]);
			// A backtick fence's info string cannot hold a backtick: "```x```" is inline code.
			if (!open || (open[2][0] === '`' && open[3].includes('`'))) {
				kept.push(lines[i]);
				continue;
			}
			const [, indent, marker, info] = open;
			// The closer is the same character, at least as long as the opener, with nothing after
			// it — so a 4-backtick fence can hold a ``` line, and ~~~ never closes a ``` fence.
			let end = lines.length;
			for (let j = i + 1; j < lines.length; j++) {
				const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lines[j]);
				if (close && close[1][0] === marker[0] && close[1].length >= marker.length) { end = j; break; }
			}
			let body = lines.slice(i + 1, end);
			// A fence nested in a list item is indented with the item, and so is its body.
			// Taking that indent back off keeps the code as written instead of shifted.
			if (indent) {
				body = body.map(line => line.startsWith(indent) ? line.slice(indent.length) : line.replace(/^[ \t]+/, ''));
			}
			// Only the first word of the info string is the language (```ts title="a" is ts).
			const word = info.trim().split(/\s+/)[0] || '';
			const language = /^[a-zA-Z0-9+#._-]+$/.test(word) ? word : '';
			// The language is kept on the element so the Copy/Insert bar and any later
			// highlighting have something to key off.
			const attr = language ? ` class="language-${escapeHtml(language)}" data-language="${escapeHtml(language)}"` : '';
			const code = body.join('\n');
			// Highlighting is optional: without the module (or for an unknown language) the code is just escaped.
			const hl = /** @type {any} */ (globalThis).StormHighlight;
			codes.push(`<pre><code${attr}>${hl && language ? hl.highlight(code, language) : escapeHtml(code)}</code></pre>`);
			kept.push(`${indent}\u0002${codes.length - 1}\u0003`);
			i = end;
		}
		// An unterminated fence — the normal state of a streaming answer — ran to the end
		// above, so a block does not flip between prose and code as it arrives.
		return kept.length ? renderBlocks(kept.join('\n'), codes, depth) : '';
	}

	/**
	 * Renders one reasoning block as a collapsed disclosure. A run's thinking is routinely
	 * many times longer than its answer, so inlining it buries the thing the user asked
	 * for; the summary line is all that shows until they open it.
	 * @param {string} inner
	 * @param {number} index
	 */
	function renderThinking(inner, index) {
		const stamp = THINK_DURATION.exec(inner);
		const body = stamp ? inner.slice(0, stamp.index) : inner;
		const label = stamp ? `Thought for ${stamp[1]}s` : 'Thinking…';
		return `<details class="thinking" data-think="${index}">`
			+ `<summary><svg class="storm-glyph bolt still" viewBox="0 0 24 24" width="11" height="11" aria-hidden="true">`
			+ `<path fill="currentColor" d="${STORM_BOLT_PATH}"/></svg> ${escapeHtml(label)}</summary>`
			+ `<div class="thinking-body">${renderProse(body)}</div></details>`;
	}

	/**
	 * Splits prose where one top-level block ends and an unrelated one begins, each part with the
	 * line breaks its trailing blank lines stand for. Rendering the parts one by one and joining
	 * them is the same as rendering the whole, which is what lets a streaming answer keep its
	 * finished blocks on screen and still end up exactly as a reload would draw it.
	 * @param {string} text
	 * @returns {{ src: string, gap: number }[]}
	 */
	function splitProse(text) {
		const lines = String(text).split('\n');
		/** @type {{ src: string, gap: number }[]} */
		const parts = [];
		let from = 0;
		let i = 0;
		while (i < lines.length) {
			const open = FENCE_OPEN.exec(lines[i]);
			if (open && !(open[2][0] === '`' && open[3].includes('`'))) {
				// Same closing rule as renderProse; an unclosed fence runs to the end.
				let end = lines.length;
				for (let j = i + 1; j < lines.length; j++) {
					const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lines[j]);
					if (close && close[1][0] === open[2][0] && close[1].length >= open[2].length) { end = j; break; }
				}
				i = end + 1;
				continue;
			}
			if (lines[i].trim() !== '' || i === from) { i++; continue; }
			let next = i;
			while (next < lines.length && lines[next].trim() === '') { next++; }
			// Not before what may still belong to the block above: a list item, an indented line, a
			// quote or a table row.
			if (next < lines.length && !/^(\s|[-*+]\s|\d+[.)]\s|>|\|)/.test(lines[next])) {
				const block = startsBlock(lines, next) || FENCE_OPEN.test(lines[next]);
				parts.push({ src: lines.slice(from, next).join('\n'), gap: block ? 0 : next - i });
				from = next;
			}
			i = next;
		}
		if (from < lines.length) { parts.push({ src: lines.slice(from).join('\n'), gap: 0 }); }
		return parts;
	}

	/**
	 * Assistant text as a list of independent pieces, in order. A piece whose `key` is unchanged
	 * renders the same HTML, so a view can keep the nodes it already drew for it.
	 *
	 * Reasoning blocks are split out first, before any code-fence handling: reasoning often
	 * contains ``` of its own, which would otherwise pair with a fence in the answer and swallow
	 * the text between them.
	 * @param {string} text
	 * @returns {{ key: string, html: () => string }[]}
	 */
	function pieces(text) {
		/** @type {{ key: string, html: () => string }[]} */
		const out = [];
		/** @param {string} prose */
		const addProse = prose => {
			for (const { src, gap } of splitProse(prose)) {
				out.push({ key: `p${gap}:${src}`, html: () => {
					const html = renderProse(src);
					return html && gap && !BLOCK_END.test(html) ? html + '<br />'.repeat(gap) : html;
				} });
			}
		};
		let rest = String(text);
		for (let i = 0; ; i++) {
			const open = rest.indexOf(THINK_OPEN);
			if (open === -1) {
				if (rest) { addProse(rest); }
				return out;
			}
			// The opener is written "🤔 *Thinking…*" (src/persona/thinking.ts); the face belongs to
			// the marker, so it goes with it instead of showing as a stray emoji above the line.
			const before = rest.slice(0, open).replace(/🤔\s*$/, '');
			if (before.trim()) { addProse(before); }
			const after = rest.slice(open + THINK_OPEN.length);
			const close = after.indexOf(THINK_CLOSE);
			// No closing marker yet: the block is still streaming (or the stream died in it).
			const inner = close === -1 ? after : after.slice(0, close);
			const index = i;
			out.push({ key: `t${index}:${inner}`, html: () => renderThinking(inner, index) });
			if (close === -1) { return out; }
			rest = after.slice(close + THINK_CLOSE.length);
		}
	}

	/**
	 * Renders assistant text to HTML: its {@link pieces}, joined.
	 * @param {string} text
	 */
	function render(text) {
		return pieces(text).map(piece => piece.html()).join('');
	}

	/**
	 * Renders what the user typed: as typed. Only fenced code is drawn as code; everything else is
	 * plain text, because pasted Python or a shell comment read as markdown comes out mangled.
	 * @param {string} text
	 */
	function renderPlain(text) {
		const lines = String(text).split('\n');
		let html = '';
		/** @type {string[]} */
		let plain = [];
		const flush = () => {
			const block = plain.join('\n').replace(/^\n+|\s+$/g, '');
			if (block) { html += `<div class="plain">${escapeHtml(block)}</div>`; }
			plain = [];
		};
		for (let i = 0; i < lines.length; i++) {
			const open = FENCE_OPEN.exec(lines[i]);
			if (!open || (open[2][0] === '`' && open[3].includes('`'))) { plain.push(lines[i]); continue; }
			let end = i + 1;
			while (end < lines.length) {
				const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lines[end]);
				if (close && close[1][0] === open[2][0] && close[1].length >= open[2].length) { break; }
				end++;
			}
			// A fence that is never closed is a person typing three backticks, not a code block.
			if (end >= lines.length) { plain.push(lines[i]); continue; }
			flush();
			html += renderProse(lines.slice(i, end + 1).join('\n'));
			i = end;
		}
		flush();
		return html;
	}

	// @ts-ignore — the webview's own namespace, consumed by main.js and the renderer tests.
	globalThis.StormMarkdown = { render, renderPlain, pieces, fileTarget, escapeHtml, STORM_BOLT_PATH };
}());
