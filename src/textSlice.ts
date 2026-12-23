/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Whether a cut at `at` would fall between the two halves of one emoji or rare character. */
function splitsPair(text: string, at: number): boolean {
	if (at <= 0 || at >= text.length) {
		return false;
	}
	const before = text.charCodeAt(at - 1);
	const after = text.charCodeAt(at);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * `text.slice(start, end)`, moved inward where it would cut a character in half.
 *
 * Half an emoji is not valid text: some providers answer a request that contains one with a
 * 400, and the whole step fails over a character nobody needed.
 */
export function sliceText(text: string, start: number, end = text.length): string {
	let from = start < 0 ? Math.max(0, text.length + start) : Math.min(start, text.length);
	let to = end < 0 ? Math.max(0, text.length + end) : Math.min(end, text.length);
	from += splitsPair(text, from) ? 1 : 0;
	to -= splitsPair(text, to) ? 1 : 0;
	return text.slice(from, Math.max(from, to));
}
