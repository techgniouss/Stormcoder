// @ts-check
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * The context meter: a small ring in the message box that fills as the chat does, and a popover
 * saying what fills it. Quiet until 70%, where the share is written beside it. Numbers come from the
 * host (`contextUsage`, see src/agent/contextUsage.ts); text is only written with textContent.
 */
(function () {
	'use strict';

	const SVG_NS = 'http://www.w3.org/2000/svg';
	const RADIUS = 6;
	const LENGTH = 2 * Math.PI * RADIUS;
	const LOUD = 0.7;

	/**
	 * @typedef {{ used: number, limit: number, window: number, model: string,
	 *   parts: { instructions: number, rules: number, tools: number, chat: number } }} Usage
	 */

	/** @type {[keyof Usage['parts'], string][]} */
	const PARTS = [['instructions', 'Instructions'], ['rules', 'Rules, memory, skills'], ['tools', 'Tools'], ['chat', 'Chat']];

	/** 950, 4.2k, 128k, 1.05M. @param {number} n */
	function tokens(n) {
		const short = v => String(Number(v < 10 ? v.toFixed(1) : v.toFixed(0)));
		return n < 1000 ? String(Math.round(n)) : n < 999500 ? `${short(n / 1000)}k` : `${Number((n / 1e6).toFixed(2))}M`;
	}

	/** How full, for people: a chat already past the point where it is summarized is simply full. @param {Usage} u */
	function percent(u) { return Math.min(100, Math.round(u.used / Math.max(1, u.limit) * 100)); }

	/** @param {string} tag @param {string} [className] @param {string} [text] */
	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) { node.className = className; }
		if (text !== undefined) { node.textContent = text; }
		return node;
	}

	/** @param {string} className */
	function circle(className) {
		const c = document.createElementNS(SVG_NS, 'circle');
		for (const [k, v] of Object.entries({ class: className, cx: '8', cy: '8', r: String(RADIUS) })) { c.setAttribute(k, v); }
		return c;
	}

	/**
	 * @param {{ button: HTMLElement, popover: HTMLElement, onCompact: () => void, canCompact: () => boolean }} deps
	 */
	function create(deps) {
		const { button, popover } = deps;
		/** @type {Usage | null} */
		let usage = null;
		const svg = document.createElementNS(SVG_NS, 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		const fill = circle('meter-fill');
		fill.setAttribute('stroke-dasharray', String(LENGTH));
		svg.append(circle('meter-track'), fill);
		const label = el('span', 'meter-label');
		button.replaceChildren(svg, label);

		const isOpen = () => !popover.classList.contains('hidden');

		/** @param {boolean} [refocus] */
		function close(refocus) {
			if (!isOpen()) { return; }
			popover.classList.add('hidden');
			button.setAttribute('aria-expanded', 'false');
			if (refocus) { button.focus(); }
		}

		function draw() {
			if (!usage) { return; }
			const u = usage;
			const scale = Math.max(u.limit, u.used, 1);
			const head = el('div', 'meter-head');
			head.append(el('strong', '', `${tokens(u.used)} of ${tokens(u.limit)} tokens`), el('span', 'meter-share', `${percent(u)}%`));
			const bar = el('div', 'meter-bar');
			bar.setAttribute('aria-hidden', 'true');
			const list = el('dl', 'meter-parts');
			for (const [key, name] of PARTS) {
				const n = u.parts[key];
				if (n > 0) {
					const part = el('span', `meter-part ${key}`);
					part.style.width = `${n / scale * 100}%`;
					bar.append(part);
				}
				const row = el('div');
				const term = el('dt');
				term.append(el('span', `meter-dot ${key}`), name);
				row.append(term, el('dd', '', tokens(n)));
				list.append(row);
			}
			const note = el('p', 'meter-note', `Older turns are summarized at ${tokens(u.limit)} to make room. Sizes are estimates.`);
			const compact = /** @type {HTMLButtonElement} */ (el('button', 'mini-button', 'Compact now'));
			compact.type = 'button';
			compact.disabled = !deps.canCompact();
			compact.addEventListener('click', () => { close(true); deps.onCompact(); });
			popover.replaceChildren(head, bar, list, note, compact);
		}

		button.addEventListener('click', () => {
			if (isOpen()) { close(); return; }
			draw();
			popover.classList.remove('hidden');
			button.setAttribute('aria-expanded', 'true');
			popover.focus();
		});
		document.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); close(true); } }, true);
		document.addEventListener('pointerdown', e => {
			if (isOpen() && e.target instanceof Node && !popover.contains(e.target) && !button.contains(e.target)) { close(); }
		});
		window.addEventListener('blur', () => close());

		return {
			/** Shows a chat's numbers, or nothing for a chat that has none yet. @param {Usage | null | undefined} next */
			show(next) {
				usage = next && next.limit > 0 ? next : null;
				button.classList.toggle('hidden', !usage);
				if (!usage) { close(); return; }
				const share = usage.used / usage.limit;
				const full = percent(usage);
				const loud = share >= LOUD;
				fill.setAttribute('stroke-dashoffset', String(LENGTH * (1 - Math.min(1, share))));
				button.classList.toggle('loud', loud);
				label.textContent = loud ? `${full}%` : '';
				const text = `Context ${full}% full`;
				button.setAttribute('aria-label', text);
				button.title = `${text}: ${tokens(usage.used)} of ${tokens(usage.limit)} tokens`;
				if (isOpen()) { draw(); }
			},
		};
	}

	/** @type {any} */ (globalThis).StormContextMeter = { create, tokens };
})();
