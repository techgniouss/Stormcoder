// @ts-check
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Ranks things a person looks up by typing: palette commands, prompt lists and settings.
 *
 * The tiers are far enough apart that a better kind of match always wins (an exact name beats
 * every prefix, a prefix every word start, and so on); length and recent use only order the
 * entries inside one tier. Letters scattered through a name ("stngs") are matched only when
 * nothing better was found, so a precise query is never padded with noise.
 */
(function () {
	'use strict';

	/** Scores per kind of match, best first. */
	const TIER = { exact: 1000, prefix: 800, words: 600, substring: 400, extra: 200, letters: 100 };
	/** The most that recent use can add: less than the gap between two tiers. */
	const RECENT_BONUS = 60;

	/**
	 * @typedef {{ label: string, description?: string, detail?: string, keywords?: string, group?: string, id?: string, weight?: number }} Entry
	 * `weight` moves an entry among those that match equally well (a page that holds a setting comes
	 * after the command that does the thing); keep it under the gap between two tiers.
	 */

	/** Lower case, without codicon markers, trailing dots or doubled spaces. @param {string} text */
	function clean(text) {
		return String(text || '').toLowerCase().replace(/\$\([a-z-]+\)/g, ' ').replace(/(…|\.{3})\s*$/, '').replace(/\s+/g, ' ').trim();
	}

	/** Whether `word` begins a word of `text`. @param {string} text @param {string} word */
	function startsWord(text, word) {
		for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
			if (at === 0 || !/[a-z0-9]/.test(text[at - 1])) { return true; }
		}
		return false;
	}

	/**
	 * How tightly the letters of `q` appear in order inside `text`: 1 when they are adjacent,
	 * towards 0 when spread out, -1 when they are not all there. The first letter must start a word.
	 * @param {string} text @param {string} q
	 */
	function letters(text, q) {
		let best = -1;
		for (let start = text.indexOf(q[0]); start >= 0; start = text.indexOf(q[0], start + 1)) {
			if (start > 0 && /[a-z0-9]/.test(text[start - 1])) { continue; }
			let at = start;
			let i = 1;
			while (i < q.length) {
				at = text.indexOf(q[i], at + 1);
				if (at < 0) { break; }
				i++;
			}
			if (i === q.length) { best = Math.max(best, q.length / (at - start + 1)); }
		}
		return best;
	}

	/**
	 * How well one entry answers a query; 0 means it does not.
	 * @param {Entry} entry @param {string} query
	 */
	function score(entry, query) {
		const q = clean(query);
		if (!q) { return 1; }
		const label = clean(entry.label);
		// A shorter name is the closer answer, inside a tier only.
		const closeness = 30 * Math.min(1, q.length / Math.max(1, label.length));
		if (label === q) { return TIER.exact; }
		if (label.startsWith(q)) { return TIER.prefix + closeness; }
		const words = q.split(' ');
		if (words.every(w => startsWord(label, w))) { return TIER.words + closeness + (label.includes(q) ? 30 : 0); }
		if (words.every(w => label.includes(w))) { return TIER.substring + closeness; }
		const all = label + ' ' + clean(entry.keywords || '') + ' ' + clean(entry.description || '') + ' ' + clean(entry.detail || '') + ' ' + clean(entry.group || '');
		if (words.every(w => all.includes(w))) { return TIER.extra + (words.every(w => startsWord(all, w)) ? 30 : 0) + closeness; }
		const packed = q.replace(/ /g, '');
		const tight = packed.length > 1 ? letters(label, packed) : -1;
		return tight >= 0.3 ? TIER.letters + 40 * tight + closeness : 0;
	}

	/**
	 * The entries that answer `query`, best first, as indexes into `entries`. With no query the
	 * order is left alone.
	 * @param {Entry[]} entries @param {string} query
	 * @param {string[]} [recent] entry ids used lately, newest first
	 */
	function rank(entries, query, recent) {
		if (!clean(query)) { return entries.map((_e, i) => i); }
		const used = recent || [];
		const hits = [];
		entries.forEach((entry, index) => {
			const value = score(entry, query);
			if (value <= 0) { return; }
			const at = entry.id ? used.indexOf(entry.id) : -1;
			hits.push({ index, value, total: value + (entry.weight || 0) + (at < 0 ? 0 : RECENT_BONUS * (1 - at / Math.max(1, used.length))) });
		});
		const strong = hits.some(h => h.value >= TIER.extra);
		return hits.filter(h => !strong || h.value >= TIER.extra)
			.sort((a, b) => b.total - a.total || a.index - b.index)
			.map(h => h.index);
	}

	// @ts-ignore: shared global, like the other shell modules
	globalThis.StormFuzzy = { score, rank };
}());
