/**
 * Provider-agnostic heuristics for ordering model ids by price and age, used wherever the app has to
 * pick a model on its own (a stale setting, a rejected model) and should not spend more than needed.
 * Names are all there is to go on: no vendor publishes a price in its model list.
 */

/**
 * The version in a model id: `gpt-5.5-mini` is [5, 5], `claude-sonnet-5-6` is [5, 6], `[0]` when
 * it has none. A size (`70b`), a date and a snapshot number are not versions.
 */
function modelVersion(id: string): number[] {
	const match = /(?<![\d.])(\d{1,2})(?:[.-](\d{1,2}))?(?![\d.]|[bk]\b)/i.exec(id);
	return match ? [Number(match[1]), ...(match[2] !== undefined ? [Number(match[2])] : [])] : [0];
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
	if (/nano|lite|tiny|-luna\b|\b1b\b|-1b\b/i.test(id)) { return 0; }
	if (/(?<![a-z])mini(?![a-z])|ministral|small|instant|haiku|flash|-terra\b|\b[2-9]b\b|-[2-9]b\b/i.test(id)) { return 1; }
	if (/(?<![a-z])pro(?![a-z])|opus|fable|mythos|-astra\b|argon|\bmax\b|ultra|-high\b|thinking/i.test(id)) { return 3; }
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

/**
 * The model among `ids` nearest to `wanted`: the same price class if there is one, else the next
 * nearest and rather the cheaper, and the newest within it. For standing in for a model that is
 * gone, where the cheapest would be a surprise downgrade and the dearest a surprise bill.
 */
export function closestModel(wanted: string, ids: readonly string[], exclude: ReadonlySet<string> = new Set()): string | undefined {
	const tier = costTier(wanted);
	const distance = (id: string) => {
		const d = costTier(id) - tier;
		return d > 0 ? d + 0.5 : -d;
	};
	return ids.filter(id => !exclude.has(id)).sort((a, b) => distance(a) - distance(b) || compareVersionsDesc(a, b))[0];
}
