/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The full text of tool output the model was shown only part of.
 *
 * A long build log reaches the model as its first and last lines. What was in between used to be
 * gone, so the only way to see it was to run the build again. Here it is kept for the rest of the
 * run, and the note left in its place names the id `read_output` takes. The idea is DeepSeek
 * Harness's "spill"; unlike it, nothing is written to disk, so output that contains a secret does
 * not outlive the run and no path outside the workspace has to be readable.
 */

import { sliceText } from '../textSlice';

/** Most characters kept of one output; the oldest part goes first, since errors land at the end. */
export const MAX_KEPT_OUTPUT = 4_000_000;
/** Most characters kept across a run; the oldest outputs go first. */
const MAX_KEPT_TOTAL = 24_000_000;
/** A page when the caller names no size. */
const DEFAULT_PAGE_CHARS = 16_000;
/** Longer lines are shown in pieces this long, so one minified line cannot fill a page unseen. */
const MAX_LINE_CHARS = 2_000;
/** Lines shown either side of a match. */
const QUERY_CONTEXT = 2;

/** One request to {@link OutputStore.read}. */
export interface OutputQuery {
	/** 1-based first line; the start when absent. */
	readonly offset?: number;
	/** Most lines to return. */
	readonly limit?: number;
	/** Return only the lines containing this text (case-insensitive), with a little context. */
	readonly query?: string;
	/** Most characters to return. */
	readonly maxChars?: number;
}

/** Output kept for one run, by id. */
export class OutputStore {
	private readonly kept = new Map<string, string>();
	private readonly byCall = new Map<string, string>();
	private total = 0;
	private next = 1;

	/**
	 * Starts another run of the same chat. What is kept stays readable, since its ids stand in the
	 * conversation; calls are forgotten, because providers that number them start again from zero.
	 * `after` is the highest number the conversation mentions, so no old id comes to mean something new.
	 */
	nextRun(after: number): void {
		this.byCall.clear();
		this.next = Math.max(this.next, after + 1);
	}

	/** Keeps `text` and returns its id. */
	save(text: string): string {
		const body = text.length > MAX_KEPT_OUTPUT ? sliceText(text, -MAX_KEPT_OUTPUT) : text;
		const id = `out${this.next++}`;
		this.kept.set(id, body);
		this.total += body.length;
		for (const [old, value] of this.kept) {
			if (this.total <= MAX_KEPT_TOTAL || old === id) {
				break;
			}
			this.kept.delete(old);
			this.total -= value.length;
		}
		return id;
	}

	/** The id for the result of one tool call, saving it the first time it is asked for, or when it was dropped since. */
	forCall(callId: string, text: string): string {
		const known = this.byCall.get(callId);
		if (known !== undefined && this.kept.has(known)) {
			return known;
		}
		const id = this.save(text);
		this.byCall.set(callId, id);
		return id;
	}

	/** Remembers that a call's full output is already kept as `id`. */
	link(callId: string, id: string): void {
		this.byCall.set(callId, id);
	}

	/** One page of a kept output, or why there is none. */
	read(id: string, q: OutputQuery): { readonly result: string; readonly isError: boolean } {
		const text = this.kept.get(id);
		if (text === undefined) {
			const known = [...this.kept.keys()].slice(-10);
			return {
				result: `There is no kept output "${id}".${known.length ? ` Kept: ${known.join(', ')}.` : ' Nothing has been kept in this run.'} Ids come from the "omitted" notes in earlier results; an old one may have been dropped to save memory.`,
				isError: true,
			};
		}
		const lines: string[] = [];
		/** Lines that are only a piece: the next one goes on where it stops. */
		const goesOn = new Set<number>();
		for (const line of text.split('\n')) {
			const pieces = splitLongLine(line);
			for (let i = 0; i < pieces.length - 1; i++) {
				goesOn.add(lines.length + i);
			}
			for (const piece of pieces) {
				lines.push(piece);
			}
		}
		const max = Math.max(400, q.maxChars && q.maxChars > 0 ? q.maxChars : DEFAULT_PAGE_CHARS);
		const first = Math.max(1, Math.floor(q.offset ?? 1));
		const limit = q.limit !== undefined && q.limit > 0 ? Math.floor(q.limit) : lines.length;
		return q.query?.trim()
			? { result: search(id, lines, goesOn, q.query.trim(), first, limit, max), isError: false }
			: page(id, lines, first, limit, max);
	}
}

function splitLongLine(line: string): string[] {
	if (line.length <= MAX_LINE_CHARS) {
		return [line];
	}
	const parts: string[] = [];
	for (let at = 0; at < line.length;) {
		const part = sliceText(line, at, at + MAX_LINE_CHARS);
		parts.push(part);
		at += part.length;
	}
	return parts;
}

function page(id: string, lines: string[], first: number, limit: number, max: number): { result: string; isError: boolean } {
	if (first > lines.length) {
		return { result: `${id} has ${lines.length} line(s); offset ${first} is past the end.`, isError: true };
	}
	const shown: string[] = [];
	let used = 0;
	let at = first - 1;
	while (at < lines.length && shown.length < limit) {
		const line = lines[at];
		if (used + line.length + 1 > max && shown.length) {
			break;
		}
		shown.push(line.length > max ? `${sliceText(line, 0, max)} [… ${line.length - max} more characters; search with "query" to see them …]` : line);
		used += line.length + 1;
		at++;
	}
	const more = at < lines.length ? ` Continue with offset ${at + 1}.` : ' End of output.';
	return { result: `[${id}: lines ${first}-${at} of ${lines.length}.${more}]\n${shown.join('\n')}`, isError: false };
}

/** The part of `line` around its first match, when the whole of it does not fit. */
function aroundMatch(line: string, needle: string, max: number): string {
	if (line.length <= max) {
		return line;
	}
	// Not found means that it runs on into the next piece, so it starts at the end of this one.
	const found = line.toLowerCase().indexOf(needle);
	const at = found < 0 ? line.length : found;
	const from = Math.min(Math.max(0, at - Math.floor((max - needle.length) / 2)), line.length - max);
	return `${from > 0 ? '…' : ''}${sliceText(line, from, from + max)}${from + max < line.length ? '…' : ''}`;
}

function search(id: string, lines: string[], goesOn: ReadonlySet<number>, query: string, first: number, limit: number, max: number): string {
	const needle = query.toLowerCase();
	const hits: number[] = [];
	for (let i = first - 1; i < lines.length; i++) {
		// A match may lie across the cut between two pieces of one long line.
		const rest = goesOn.has(i) ? lines[i + 1].slice(0, needle.length - 1) : '';
		if ((lines[i] + rest).toLowerCase().includes(needle)) {
			hits.push(i);
		}
	}
	if (!hits.length) {
		return `[${id}: no line contains "${query}"${first > 1 ? ` from line ${first} on` : ''}; it has ${lines.length} line(s).]`;
	}
	const out: string[] = [];
	let used = 0;
	let last = -1;
	let count = 0;
	for (const hit of hits) {
		if (count >= limit) {
			break;
		}
		const from = Math.max(last + 1, hit - QUERY_CONTEXT);
		const to = Math.min(lines.length - 1, hit + QUERY_CONTEXT);
		const block: string[] = [];
		if (last >= 0 && from > last + 1) {
			block.push('--');
		}
		for (let i = from; i <= to; i++) {
			block.push(`${i + 1}: ${lines[i]}`);
		}
		let size = block.reduce((n, l) => n + l.length + 1, 0);
		if (used + size > max) {
			if (out.length) {
				break;
			}
			// The first match always fits: without what is around it, and cut to the part that matched.
			const label = `${hit + 1}: `;
			block.splice(0, block.length, label + aroundMatch(lines[hit], needle, max - label.length - 2));
			size = block[0].length + 1;
		}
		out.push(...block);
		used += size;
		last = Math.max(last, to);
		count++;
	}
	const next = count < hits.length ? ` Showing ${count}; continue with offset ${hits[count] + 1}.` : '';
	return `[${id}: ${hits.length} matching line(s) for "${query}".${next}]\n${out.join('\n')}`;
}
