/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * How far the four-characters-a-token estimate is off for each model, learned from the prompt
 * sizes its provider reports. Prose comes out about right; dense code runs a third over the
 * estimate and Hindi or Chinese several times over, so a budget held to the bare estimate either
 * overran the window or was cut long before it was full.
 *
 * Kept in memory only: the first answer of a session sets it again.
 */

/** What a ratio may be. Below, a budget would be stretched on thin evidence; above, a chat could not hold a file. */
const MIN_RATIO = 0.75;
const MAX_RATIO = 4;
/** A reported size further off than this did not count what we sent (a harness adding its own prompt, say). */
const MAX_BELIEVABLE = 6;
/** Requests smaller than this say more about fixed overhead than about the text. */
const MIN_SAMPLE = 1_500;
/** Weight of the newest report: a chat moves from prose to code quickly, but one odd step should not decide. */
const NEWEST_WEIGHT = 0.5;

const ratios = new Map<string, number>();

const keyOf = (provider: string, model: string): string => `${provider}\n${model}`;

/** Takes in one request: the tokens it was estimated at, and the prompt tokens the provider counted (cached ones included). */
export function noteTokens(provider: string, model: string, estimated: number, reported: number): void {
	if (!(estimated >= MIN_SAMPLE) || !(reported > 0)) {
		return;
	}
	const sample = reported / estimated;
	if (sample > MAX_BELIEVABLE || sample < 1 / MAX_BELIEVABLE) {
		return;
	}
	const key = keyOf(provider, model);
	const known = ratios.get(key);
	const next = known === undefined ? sample : known + (sample - known) * NEWEST_WEIGHT;
	ratios.set(key, Math.min(MAX_RATIO, Math.max(MIN_RATIO, next)));
}

/** Real tokens per estimated token for a model; 1 until it has answered once. */
export function tokenRatio(provider: string, model: string): number {
	return ratios.get(keyOf(provider, model)) ?? 1;
}

/** A budget in real tokens, in the units the estimate counts in. 0 (no budget) stays 0. */
export function inEstimate(provider: string, model: string, tokens: number): number {
	return tokens > 0 ? Math.max(1, Math.floor(tokens / tokenRatio(provider, model))) : tokens;
}

/** Forgets everything learned. For tests. */
export function resetTokenRatios(): void {
	ratios.clear();
}
