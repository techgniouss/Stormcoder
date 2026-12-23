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
