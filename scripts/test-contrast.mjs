/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Contrast of the colour pairs the app really draws, computed from shell/tokens.css for both
// themes, so a changed token cannot quietly make text or a focus ring unreadable. Text needs
// 4.5:1, the edge of a control and a focus ring 3:1 (WCAG 2.2 AA).
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../shell/tokens.css', import.meta.url), 'utf8');

/** The custom properties of the rule that starts with `selector`. */
function tokens(selector) {
	const start = css.search(selector);
	assert.ok(start >= 0, `no rule for ${selector}`);
	const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
	return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
}
const dark = tokens(/^:root \{/m);
const themes = { dark, light: { ...dark, ...tokens(/^:root\[data-theme="light"\] \{/m) } };

/** [r, g, b, alpha] of a token, following `var(--other)`. */
function colour(theme, name) {
	const value = theme[name];
	assert.ok(value, `no token --${name}`);
	const ref = /^var\(--([\w-]+)\)$/.exec(value);
	if (ref) { return colour(theme, ref[1]); }
	const hex = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(value);
	if (hex) {
		const h = hex[1].length === 3 ? [...hex[1]].map(c => c + c).join('') : hex[1];
		return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)).concat(1);
	}
	const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
	assert.ok(rgb, `--${name} is not a plain colour: ${value}`);
	const [r, g, b, a = 1] = rgb[1].split(',').map(Number);
	return [r, g, b, a];
}
const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
function luminance(c) {
	const [r, g, b] = c.slice(0, 3).map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
	const [x, y] = [luminance(a), luminance(b)];
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** [colour, background or "background+wash laid over it", what it is] */
const TEXT = [
	['text', 'ground', 'body text'], ['text-2', 'ground', 'secondary text'], ['muted', 'ground', 'hints'], ['muted', 'surface', 'hints on a card'],
	['muted', 'panel', 'hints on a panel'], ['muted', 'raised', 'menu details'], ['text-2', 'raised+active-bg', 'details in the selected menu or palette row'],
	['muted', 'surface+active-bg', 'settings areas'], ['text-2', 'raised+pill-negative-bg', 'details in the selected danger row'],
	['faint', 'ground', 'line numbers'], ['faint', 'surface', 'line numbers in a card'],
	['accent', 'ground', 'links'], ['accent', 'surface', 'links on a card'], ['accent', 'raised', 'matches in the palette'],
	['pill-positive-ink', 'surface', '"Connected"'], ['pill-positive-ink', 'ground', '"Saved"'], ['pill-positive-ink', 'surface+pill-positive-bg', 'positive pill'],
	['pill-negative-ink', 'surface', 'an error on a card'], ['pill-negative-ink', 'ground', 'an error under a setting'], ['pill-negative-ink', 'raised', 'Quit, and the risky answer in a dialog'],
	['pill-negative-ink', 'raised+pill-negative-bg', 'Quit, selected'], ['pill-negative-ink', 'ground+pill-negative-bg', 'negative pill'],
	['pill-warning-ink', 'surface', 'a warning on a card'], ['pill-warning-ink', 'ground+pill-warning-bg', 'warning pill'], ['pill-neutral-ink', 'surface+pill-neutral-bg', 'neutral pill'],
	...['comment', 'string', 'number', 'keyword', 'type', 'punct', 'prop', 'fn'].map(t => [`tk-${t}`, 'surface', `code: ${t}`]),
];
const EDGES = [
	['focus', 'ground', 'focus ring'], ['focus', 'surface', 'focus ring on a card'], ['focus', 'raised', 'focus ring in a dialog'], ['focus', 'panel', 'focus ring on a panel'],
	['field-border', 'surface', 'edge of a field'], ['field-border', 'ground', 'edge of a field on the page'], ['field-border', 'raised', 'empty checkbox in the palette'],
];
const failures = [];
for (const [name, theme] of Object.entries(themes)) {
	for (const [pairs, need] of [[TEXT, 4.5], [EDGES, 3]]) {
		for (const [fg, bg, what] of pairs) {
			const [base, wash] = bg.split('+');
			let under = colour(theme, base);
			if (wash) { under = over(colour(theme, wash), under); }
			const got = ratio(over(colour(theme, fg), under), under);
			if (got < need) { failures.push(`${name}: --${fg} on ${bg} (${what}) is ${got.toFixed(2)}, needs ${need}`); }
		}
	}
	for (const stop of theme['accent-fill'].match(/#[0-9a-f]{6}/gi)) {
		const got = ratio(colour({ stop }, 'stop'), colour(theme, 'accent-ink'));
		if (got < 4.5) { failures.push(`${name}: text on the accent fill is ${got.toFixed(2)} at ${stop}`); }
	}
}
assert.deepEqual(failures, []);
console.log('contrast: all assertions passed');
