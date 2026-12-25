/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { TranscriptEntry } from './types';

/**
 * Bounds on what the transcript keeps of a tool call. A card shows the head and the tail of a
 * long result, so that is what is kept; the model never reads these copies.
 */
const RESULT_HEAD = 4_000;
const RESULT_TAIL = 2_000;
const ARG_CHARS = 6_000;
/** Results of older calls are let go once a chat holds this much, newest kept first. */
export const MAX_EVENT_BYTES = 1_500_000;

/** A tool result cut to what its card shows. */
export function clipResult(text: string): string {
	const cut = text.length - RESULT_HEAD - RESULT_TAIL;
	return cut <= 200 ? text : `${text.slice(0, RESULT_HEAD)}\n… ${cut} more characters were not kept …\n${text.slice(-RESULT_TAIL)}`;
}

/** A tool call's arguments with long texts (a whole file's content) cut short. */
export function clipArgs(args: unknown): Record<string, unknown> {
	const seen = (value: unknown, depth: number): unknown => {
		if (typeof value === 'string') {
			return value.length > ARG_CHARS ? `${value.slice(0, ARG_CHARS)}\n… ${value.length - ARG_CHARS} more characters` : value;
		}
		if (typeof value !== 'object' || value === null) {
			return value;
		}
		if (depth > 4) {
			return '…';
		}
		if (Array.isArray(value)) {
			return value.slice(0, 100).map(v => seen(v, depth + 1));
		}
		return Object.fromEntries(Object.entries(value).slice(0, 100).map(([k, v]) => [k, seen(v, depth + 1)]));
	};
	const clipped = seen(args, 0);
	return typeof clipped === 'object' && clipped !== null && !Array.isArray(clipped) ? clipped as Record<string, unknown> : {};
}

/**
 * The entries to store: once the tool calls together pass {@link MAX_EVENT_BYTES}, the older ones
 * keep only their name and outcome, so a long chat's file (and every save of it) stays small.
 */
export function boundEvents(messages: readonly TranscriptEntry[]): TranscriptEntry[] {
	let left = MAX_EVENT_BYTES;
	const out: TranscriptEntry[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		const event = m.event;
		if (event?.type !== 'tool') {
			out.push(m);
			continue;
		}
		const size = (event.result?.length ?? 0) + (event.diff?.length ?? 0) + (event.args ? JSON.stringify(event.args).length : 0);
		if (size <= left) {
			left -= size;
			out.push(m);
		} else {
			const short = event.args ? Object.fromEntries(Object.entries(event.args).filter(([, v]) => typeof v !== 'string' || v.length <= 200)) : undefined;
			out.push({ ...m, event: { ...event, args: short, diff: undefined, result: event.result === undefined ? undefined : '(the output of this older step was not kept)' } });
		}
	}
	return out.reverse();
}
