/**
 * Provider-agnostic heuristics for ordering model ids by price and age, used wherever the app has to
 * pick a model on its own (a stale setting, a rejected model) and should not spend more than needed.
 * Names are all there is to go on: no vendor publishes a price in its model list.
 */

/** The first dotted number in a model id (`gpt-5.5-mini` is [5, 5]); `[0]` when it has none. */
function modelVersion(id: string): number[] {
	const match = /(\d+(?:\.\d+)*)/.exec(id);
	return match ? match[1].split('.').map(Number) : [0];
}

/** Sort order putting the highest-versioned model id first. */
export function compareVersionsDesc(a: string, b: string): number {
	const va = modelVersion(a);
	const vb = modelVersion(b);
	for (let i = 0; i < Math.max(va.length, vb.length); i++) {
		const diff = (vb[i] ?? 0) - (va[i] ?? 0);
		if (diff) { return diff; }
	}
	return 0;
}

/**
 * A price tier from the model's name: 0 is the cheapest class (nano, lite, tiny, flash-lite),
 * 1 the small/fast class (mini, flash, haiku, small, instant), 2 everything else, 3 the
 * premium class (pro, opus, max, ultra), which is never picked while anything cheaper exists.
 */
export function costTier(id: string): number {
	if (/nano|lite|tiny|\b1b\b|-1b\b/i.test(id)) { return 0; }
	if (/(?<![a-z])mini(?![a-z])|ministral|small|instant|haiku|flash|\b[2-9]b\b|-[2-9]b\b/i.test(id)) { return 1; }
	if (/(?<![a-z])pro(?![a-z])|opus|\bmax\b|ultra|-high\b|thinking/i.test(id)) { return 3; }
	return 2;
}

/** Orders model ids cheapest first; within a tier the older version leads, as price tends to rise with each release. */
export function byCheapest(ids: readonly string[]): string[] {
	return [...ids].sort((a, b) => costTier(a) - costTier(b) || compareVersionsDesc(b, a));
}

/** The cheapest model among `ids` that is not in `exclude`, or undefined when none is left. */
export function cheapestModel(ids: readonly string[], exclude: ReadonlySet<string> = new Set()): string | undefined {
	return byCheapest(ids.filter(id => !exclude.has(id)))[0];
}
