/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Elements dropped together with everything in them. */
const DROPPED = new Set(['script', 'style', 'noscript', 'svg', 'head', 'template']);
/** Elements that end a line. */
const BLOCKS = new Set(['p', 'div', 'section', 'article', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'ul', 'ol', 'table']);
/** Link addresses written out per page; a navigation menu can hold hundreds. */
const MAX_LINKS = 200;
const MAX_LINK_CHARS = 300;

const ENTITIES: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: '\'', amp: '&', mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', copy: '©', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

/** Decodes the entities of `text` in one pass, so `&amp;lt;` stays the literal text `&lt;`. */
function decodeEntities(text: string): string {
	return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole, dec?: string, hex?: string, name?: string) => {
		if (name) {
			return ENTITIES[name.toLowerCase()] ?? whole;
		}
		const point = dec ? Number(dec) : parseInt(hex!, 16);
		return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
	});
}

/** The address of an `<a>` tag, absolute when `base` is known, or undefined when there is nothing to follow. */
function linkOf(tag: string, base: string | undefined): string | undefined {
	const m = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
	const href = decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
	if (!href || href.startsWith('#')) {
		return undefined;
	}
	try {
		const url = new URL(href, base);
		return /^https?:$/.test(url.protocol) && url.href.length <= MAX_LINK_CHARS ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Reduces an HTML document to readable text.
 *
 * Deliberately crude: script, style and head out, tags stripped, entities decoded, blank runs
 * collapsed. The model needs the prose, and what it must NOT be given is 200KB of markup that is
 * sent again on every later step. Two things are kept because the text is of little use without
 * them: the line breaks and indentation of `<pre>` (Python, YAML), and, when `base` is given, where
 * each link goes. One pass over the text, so a malformed page cannot make it slow.
 */
export function htmlToText(html: string, base?: string): string {
	// Pieces rather than one growing string, which looking at its end would make slow on a large page.
	const out: string[] = [];
	let last = '\n';
	let pre = 0;
	let links = 0;
	let link: { href: string; from: number } | undefined;
	const put = (text: string) => {
		if (text) {
			out.push(text);
			last = text[text.length - 1];
		}
	};
	const add = (raw: string) => {
		const text = decodeEntities(raw);
		if (pre) {
			put(text.replace(/\r\n?/g, '\n'));
			return;
		}
		const flat = text.replace(/[\s\u00a0]+/g, ' ');
		put(flat.startsWith(' ') && (last === ' ' || last === '\n') ? flat.slice(1) : flat);
	};
	for (let at = 0; at < html.length;) {
		const open = html.indexOf('<', at);
		add(html.slice(at, open < 0 ? html.length : open));
		if (open < 0) {
			break;
		}
		if (html.startsWith('<!--', open)) {
			const end = html.indexOf('-->', open + 4);
			at = end < 0 ? html.length : end + 3;
			continue;
		}
		const name = /^<(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(open, open + 40));
		const close = name || html[open + 1] === '!' || html[open + 1] === '?' ? html.indexOf('>', open) : -1;
		if (close < 0) {
			add('<');
			at = open + 1;
			continue;
		}
		at = close + 1;
		if (!name) {
			continue;
		}
		const [, ending, rawTag] = name;
		const tag = rawTag.toLowerCase();
		if (!ending && DROPPED.has(tag) && html[close - 1] !== '/') {
			const end = new RegExp(`</${tag}\\s*>`, 'gi');
			end.lastIndex = at;
			const found = end.exec(html);
			at = found ? found.index + found[0].length : html.length;
			add(' ');
		} else if (tag === 'br' || tag === 'hr') {
			put('\n');
		} else if (tag === 'pre') {
			if (ending) {
				pre = Math.max(0, pre - 1);
			}
			put('\n');
			pre += ending ? 0 : 1;
		} else if (ending && BLOCKS.has(tag)) {
			put('\n');
		} else if (tag === 'li') {
			add('- ');
		} else if (tag === 'a') {
			const text = ending && link && links < MAX_LINKS ? out.slice(link.from).join('') : '';
			if (link && text.trim() && !text.includes(link.href)) {
				put(`${last === ' ' ? '' : ' '}(${link.href})`);
				links++;
			}
			const href = ending || base === undefined ? undefined : linkOf(html.slice(open, close + 1), base);
			link = href ? { href, from: out.length } : undefined;
		} else if (!pre) {
			add(' ');
		}
	}
	return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
