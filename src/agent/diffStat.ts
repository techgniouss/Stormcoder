/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** How many lines a change added and removed. */
export interface LineStat {
	readonly added: number;
	readonly removed: number;
}

/** Largest table (changed lines before times after) worth filling to count exactly. */
const MAX_CELLS = 4_000_000;

/** The lines of a text as a reader counts them: a trailing newline does not add one. */
function linesOf(text: string): string[] {
	if (!text) {
		return [];
	}
	const lines = text.split(/\r?\n/);
	if (lines[lines.length - 1] === '') {
		lines.pop();
	}
	return lines;
}

/**
 * Counts the lines added and removed between two texts, as `git diff --stat` would: the lines
 * outside their longest common subsequence. The common start and end are skipped first, which is
 * all there is to most edits. A change too large to compare exactly counts its whole middle as
 * replaced: too many rather than too few.
 */
export function lineStat(before: string, after: string): LineStat {
	const a = linesOf(before);
	const b = linesOf(after);
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) {
		head++;
	}
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
		tail++;
	}
	const m = a.length - head - tail;
	const n = b.length - head - tail;
	if (!m || !n || m * n > MAX_CELLS) {
		return { added: n, removed: m };
	}
	// One row of the LCS table at a time; only its last cell is needed.
	let row = new Uint32Array(n + 1);
	for (let i = 1; i <= m; i++) {
		const next = new Uint32Array(n + 1);
		for (let j = 1; j <= n; j++) {
			next[j] = a[head + i - 1] === b[head + j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
		}
		row = next;
	}
	return { added: n - row[n], removed: m - row[n] };
}

/** Unchanged lines shown either side of a change. */
const CONTEXT_LINES = 2;
/** Longest diff kept whole; the approval card folds it and shows the rest on request. */
const MAX_DIFF_LINES = 400;
/** In a diff longer than that, removed blocks are cut to this many lines first: what is new matters more than what goes. */
const REMOVED_SHOWN = 10;

/** Which lines of `a` and `b` stay: pairs of indexes, in order. */
function keptLines(a: readonly string[], b: readonly string[]): [number, number][] {
	const m = a.length;
	const n = b.length;
	if (!m || !n || m * n > MAX_CELLS) {
		return [];
	}
	// The whole table this time, filled from the end, so the walk through it runs forwards.
	const width = n + 1;
	const table = new Uint32Array((m + 1) * width);
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
		}
	}
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < m && j < n;) {
		if (a[i] === b[j]) {
			pairs.push([i++, j++]);
		} else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return pairs;
}

/**
 * A `-`/`+` diff with one hunk per change, for the approval card and the transcript. Two edits far
 * apart in a file are two short hunks, not everything in between. Nothing is ever left out without
 * a line that says so.
 */
export function renderDiff(before: string, after: string): string {
	const a = before.split('\n');
	const b = after.split('\n');
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) {
		head++;
	}
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
		tail++;
	}
	if (head + tail === a.length && a.length === b.length) {
		return '(no textual change)';
	}
	const kept = keptLines(a.slice(head, a.length - tail), b.slice(head, b.length - tail)).map(([i, j]) => [i + head, j + head]);
	// The changes between kept lines, as ranges of old and new lines.
	const changes: { a0: number; a1: number; b0: number; b1: number }[] = [];
	let i = head;
	let j = head;
	for (const [ki, kj] of [...kept, [a.length - tail, b.length - tail]]) {
		if (ki > i || kj > j) {
			changes.push({ a0: i, a1: ki, b0: j, b1: kj });
		}
		i = ki + 1;
		j = kj + 1;
	}
	const lines: string[] = [];
	let shownTo = -1;
	for (const [at, c] of changes.entries()) {
		const from = Math.max(0, c.a0 - CONTEXT_LINES);
		if (shownTo < 0 || from > shownTo) {
			lines.push(`@@ line ${c.a0 + 1} @@`, ...a.slice(from, c.a0).map(l => ` ${l}`));
		} else {
			lines.push(...a.slice(shownTo, c.a0).map(l => ` ${l}`));
		}
		lines.push(...a.slice(c.a0, c.a1).map(l => `-${l}`), ...b.slice(c.b0, c.b1).map(l => `+${l}`));
		// The context after a change stops where the next change begins.
		shownTo = Math.min(a.length, c.a1 + CONTEXT_LINES, changes[at + 1]?.a0 ?? Infinity);
		lines.push(...a.slice(c.a1, shownTo).map(l => ` ${l}`));
	}
	return shortened(lines).join('\n');
}

/** `lines` within {@link MAX_DIFF_LINES}: long removed blocks are cut first, then the end, each with a note. */
function shortened(lines: string[]): string[] {
	if (lines.length <= MAX_DIFF_LINES) {
		return lines;
	}
	const out: string[] = [];
	for (let i = 0; i < lines.length;) {
		let end = i;
		while (end < lines.length && lines[end].startsWith('-')) {
			end++;
		}
		if (end - i > REMOVED_SHOWN + 1) {
			out.push(...lines.slice(i, i + REMOVED_SHOWN), `… [${end - i - REMOVED_SHOWN} more removed line(s)]`);
			i = end;
		} else {
			out.push(lines[i++]);
		}
	}
	const rest = out.length - MAX_DIFF_LINES;
	return rest <= 1 ? out : [...out.slice(0, MAX_DIFF_LINES), `… [${rest} more diff line(s), ${out.slice(MAX_DIFF_LINES).filter(l => l.startsWith('+')).length} of them added]`];
}

/** Longest text of a new file shown whole on its card. */
const MAX_PREVIEW_CHARS = 20_000;

/** The start of a text for a card, with a last line that says how much is missing. */
export function previewText(text: string, max = MAX_PREVIEW_CHARS): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n… [${text.length - max} more character(s) are not shown here]`;
}
