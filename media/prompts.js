/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
/**
 * The agent's two blocking channels to the user, rendered as cards in the transcript:
 * approval requests (`write`/`command`/`mcp`) and `ask_user` questions.
 *
 * Split out of main.js and given its dependencies as arguments so it can be driven by
 * `scripts/test-prompt-cards.mjs` against a small DOM stand-in — main.js is one large
 * IIFE that reaches for a live workbench on load, so nothing inside it can be exercised
 * directly. These cards are the one part of the webview where a silent failure doesn't
 * just look wrong, it strands an agent run waiting for an answer.
 *
 * Two deliberate constraints keep that testable and safe:
 *   * every node is built with createElement/textContent — no innerHTML, so no escaping
 *     to get wrong on text that comes from a model,
 *   * child nodes are kept as direct references — no querySelector, so the stand-in
 *     needs no selector engine to be faithful.
 */
(function () {
	'use strict';

	/** @typedef {{ label: string, description?: string }} AskOption */
	/**
	 * A prompt the host is waiting on. `chosen` is scratch state for a multi-select,
	 * stored here rather than in a closure so a card survives being re-rendered when the
	 * user switches chat tabs and back.
	 * @typedef {{ id: string, type: string, sessionId?: string, title?: string, detail?: string,
	 *   preview?: string, previewLanguage?: string, question?: string, options?: AskOption[],
	 *   multiSelect?: boolean, chosen?: string[], saveable?: boolean, once?: boolean }} PromptRequest
	 */

	/**
	 * @param {string} tag
	 * @param {string} [className]
	 * @param {string} [text]
	 */
	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) { node.className = className; }
		if (text !== undefined) { node.textContent = text; }
		return node;
	}

	/**
	 * A single-line text input. Separate from {@link el} so `.value` is typed.
	 * @param {string} className
	 * @param {string} placeholder
	 * @returns {HTMLInputElement}
	 */
	function textInput(className, placeholder) {
		const node = /** @type {HTMLInputElement} */ (el('input', className));
		node.setAttribute('type', 'text');
		node.setAttribute('placeholder', placeholder);
		return node;
	}

	/** Preview lines drawn before "Show all"; a longer change is one click away, never silently cut. */
	const PREVIEW_LINES = 40;

	/**
	 * What kind of diff line this is, as a class suffix.
	 * @param {string} line
	 */
	function diffKind(line) {
		if (line.startsWith('@@')) { return 'hunk'; }
		if (line.startsWith('+')) { return 'add'; }
		if (line.startsWith('-')) { return 'del'; }
		return line.startsWith('… [') ? 'note' : 'ctx';
	}

	/**
	 * A diff or a plain preview, one element per line so added and removed lines are coloured.
	 * Past `limit` lines the rest waits behind a "Show all" button that says how many there are.
	 * Shared with the edit rows in the transcript (main.js).
	 * @param {string} text
	 * @param {{ language?: string, limit?: number, className?: string }} [opts]
	 */
	function previewView(text, opts = {}) {
		const isDiff = opts.language === 'diff';
		const lines = String(text).split('\n');
		const limit = opts.limit ?? PREVIEW_LINES;
		const box = el('div', 'diff-view');
		const pre = el('pre', `${opts.className || 'prompt-preview'} prompt-lang-${opts.language || 'text'}`);
		/** @param {number} from @param {number} to */
		const draw = (from, to) => {
			for (let i = from; i < to; i++) {
				// The newline stays in the text, so a copied selection is the diff itself.
				pre.appendChild(el('span', isDiff ? `diff-line diff-${diffKind(lines[i])}` : 'diff-line', lines[i] + (i < lines.length - 1 ? '\n' : '')));
			}
		};
		// A handful of lines over the limit is drawn: a button to reveal three lines is only in the way.
		const first = lines.length > limit + 5 ? limit : lines.length;
		draw(0, first);
		box.appendChild(pre);
		if (first < lines.length) {
			const more = el('button', 'diff-more', `Show all ${lines.length} lines`);
			more.setAttribute('type', 'button');
			more.addEventListener('click', () => {
				if (more.hidden) { return; }
				more.hidden = true;
				draw(first, lines.length);
			});
			box.appendChild(more);
		}
		// The host's own last line when it had to cut a long file.
		const cut = isDiff ? null : /\n… \[(\d+ more character\(s\)) are not shown here\]$/.exec(String(text));
		if (cut) {
			box.appendChild(el('div', 'diff-cut', `The preview stops here: ${cut[1]} are not shown.`));
		}
		return box;
	}

	/** How long a new card ignores presses: long enough that a key or click already on its way misses it. */
	const GUARD_MS = 500;

	/**
	 * Creates the prompt-card controller.
	 *
	 * @param {{
	 *   container: { appendChild(node: any): void },
	 *   post: (message: any) => void,
	 *   scroll?: () => void,
	 *   activeSessionId?: () => string,
	 *   focusComposer?: () => void,
	 *   mayTakeFocus?: () => boolean,
	 *   guardMs?: number,
	 *   now?: () => number,
	 *   later?: (fn: () => void, ms: number) => void,
	 *   modKey?: string,
	 * }} deps
	 */
	function create(deps) {
		const scroll = deps.scroll || (() => { });
		const guardMs = deps.guardMs ?? GUARD_MS;
		const now = deps.now || (() => Date.now());
		const later = deps.later || ((fn, ms) => { if (typeof setTimeout === 'function') { setTimeout(fn, ms); } });
		const modKey = deps.modKey || 'Ctrl';
		/**
		 * Unanswered requests, keyed by prompt id, each with the node currently showing it.
		 * Holding the request (not just the node) is what lets a card be redrawn after the
		 * transcript is rebuilt; holding the node is what lets it be retired without a
		 * DOM query.
		 * `armedAt` is when the card starts taking answers; `decide` is an approval's own answer
		 * function, for the keyboard.
		 * @type {Map<string, { request: PromptRequest, card: any, armedAt?: number, decide?: (act: 'allow' | 'always' | 'project' | 'deny') => void }>}
		 */
		const open = new Map();

		/**
		 * Retires a card in place, leaving a one-line record of the outcome.
		 * @param {string} id
		 * @param {string} summary
		 * @param {string} stateClass
		 */
		function retire(id, summary, stateClass) {
			const entry = open.get(id);
			if (!entry) { return false; }
			open.delete(id);
			const { card, request } = entry;
			// A prompt tracked for a background tab has no card yet; nothing to redraw.
			if (!card) { return true; }
			card.classList.remove('prompt-open');
			card.classList.add(stateClass);
			card.textContent = '';
			card.removeAttribute?.('role');
			card.removeAttribute?.('tabindex');
			// Keep a record of what was decided, not just that something was: "Allowed: Run npm test".
			const subject = request.type === 'askRequest' ? request.question : request.title;
			card.appendChild(el('div', 'prompt-resolved', subject ? `${summary}: ${subject}` : summary));
			const isDiff = request.previewLanguage === 'diff';
			const command = isDiff ? '' : previewHead(request);
			// "Allowed: Run a command?" says nothing a day later; the command itself does.
			if (command) { card.appendChild(el('code', 'prompt-resolved-command', command)); }
			const first = String(request.detail || '').split('\n').find(line => line.trim());
			if (first) { card.appendChild(el('div', 'prompt-resolved-detail', first.trim())); }
			if (request.preview && (isDiff || String(request.preview).trim() !== command)) {
				const record = el('details', 'prompt-record');
				record.appendChild(el('summary', 'tool-summary', 'What was asked'));
				record.appendChild(previewView(request.preview, { language: request.previewLanguage, limit: Infinity }));
				card.appendChild(record);
			}
			return true;
		}

		/**
		 * The first line with text in a prompt's preview (the command, the address), shortened.
		 * @param {PromptRequest} request
		 */
		function previewHead(request) {
			const line = String(request.preview || '').split('\n').find(l => l.trim()) || '';
			const flat = line.trim();
			return flat.length > 200 ? flat.slice(0, 199) + '…' : flat;
		}

		/**
		 * Whether a card takes answers yet. For its first moments it does not: a card appears in
		 * the middle of whatever the user was doing, and a click or key already on its way must
		 * not approve something nobody has read.
		 * @param {string} id
		 */
		function armed(id) {
			const entry = open.get(id);
			return !!entry && now() >= (entry.armedAt || 0);
		}

		/**
		 * Holds a card's buttons for the guard time, then lets them go.
		 * @param {PromptRequest} request
		 * @param {any[]} buttons
		 */
		function arm(request, buttons) {
			const entry = open.get(request.id);
			if (!entry || guardMs <= 0) { return; }
			entry.armedAt = now() + guardMs;
			for (const button of buttons) { button.disabled = true; }
			later(() => { for (const button of buttons) { button.disabled = false; } }, guardMs);
		}

		/**
		 * Gives a new card focus only when nothing else is being used: never while a text box
		 * (the composer, above all) has it, and never onto a button that would answer the card.
		 * @param {any} card
		 */
		function offerFocus(card) {
			if (deps.mayTakeFocus && deps.mayTakeFocus()) { card.focus?.({ preventScroll: true }); }
		}

		/**
		 * Sends the user's decision to the host and retires the card. Guarded by the
		 * `open` lookup so a double click can't answer the same prompt twice — the host
		 * discards the second reply, but the card would still lie about the outcome.
		 * @param {string} id
		 * @param {Record<string, unknown>} response
		 * @param {string} summary
		 */
		function answer(id, response, summary) {
			if (!retire(id, summary, 'prompt-answered')) { return; }
			deps.post({ type: 'promptResponse', promptId: id, response });
			scroll();
			// The card held focus; hand it back so the user can keep typing.
			deps.focusComposer?.();
		}

		/** @param {PromptRequest} request */
		function shell(request, className) {
			const card = el('div', `prompt-card prompt-open ${className}`);
			card.setAttribute('data-prompt-id', request.id);
			// A card that blocks the run is an alert: announced when it appears, and focusable.
			card.setAttribute('role', 'alertdialog');
			card.setAttribute('tabindex', '-1');
			const title = String(request.title || request.question || 'The agent needs your answer');
			const head = request.type === 'askRequest' || request.previewLanguage === 'diff' ? '' : previewHead(request);
			card.setAttribute('aria-label', head ? `${title} ${head}` : title);
			open.set(request.id, { request, card });
			deps.container.appendChild(card);
			return card;
		}

		/** @param {PromptRequest} request */
		function renderApproval(request) {
			const card = shell(request, 'prompt-approval');
			card.appendChild(el('div', 'prompt-title', request.title || 'Allow this action?'));
			if (request.detail) {
				card.appendChild(el('div', 'prompt-detail', request.detail));
			}
			if (request.preview) {
				card.appendChild(previewView(request.preview, { language: request.previewLanguage }));
			}
			const actions = el('div', 'prompt-actions');
			/** @type {any[]} */
			const buttons = [];
			const feedback = textInput('prompt-feedback', 'Optional: tell the agent what to do instead…');

			/** @param {'allow'|'always'|'project'|'deny'} act */
			const decide = act => {
				if (!armed(request.id)) { return; }
				answer(
					request.id,
					{ approved: act !== 'deny', always: act === 'always', ...(act === 'project' ? { project: true } : {}), feedback: String(feedback.value || '').trim() },
					act === 'deny' ? 'Denied' : act === 'project' ? 'Allowed (always in this project)' : act === 'always' ? 'Allowed (and for the rest of this run)' : 'Allowed',
				);
			};
			const entry = open.get(request.id);
			if (entry) { entry.decide = decide; }

			for (const [act, label, extra] of /** @type {[('allow'|'always'|'project'|'deny'), string, string][]} */ ([
				['allow', 'Allow', 'prompt-primary'],
				// A yes to a private file holds for the chat as it is.
				...(request.once ? [] : [['always', 'Allow for this run', '']]),
				// This exact command. The host offers it only where it may be saved.
				...(request.saveable ? [['project', 'Always allow in this project', '']] : []),
				['deny', 'Deny', 'prompt-deny'],
			])) {
				const button = el('button', `prompt-btn ${extra}`.trim(), label);
				button.setAttribute('data-act', act);
				button.setAttribute('type', 'button');
				if (act === 'allow' || act === 'deny') { button.setAttribute('aria-keyshortcuts', act === 'allow' ? 'Control+Enter' : 'Escape'); }
				button.addEventListener('click', () => decide(act));
				buttons.push(button);
				actions.appendChild(button);
			}
			// Keys that nobody types by accident: Enter alone sends a message, so it never allows.
			actions.appendChild(el('span', 'prompt-keys', `${modKey}+Enter allows, Esc denies`));
			card.appendChild(actions);
			// Enter in the feedback box denies: the text only changes that answer, and
			// giving a reason is precisely why someone types there.
			feedback.addEventListener('keydown', e => {
				if (e.isComposing || e.keyCode === 229) { return; }
				if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault?.(); decide('deny'); }
			});
			card.appendChild(feedback);
			arm(request, buttons);
			scroll();
			offerFocus(card);
			return card;
		}

		/** @param {PromptRequest} request */
		function renderAsk(request) {
			const card = shell(request, 'prompt-ask');
			const options = Array.isArray(request.options) ? request.options : [];
			const multi = !!request.multiSelect;
			card.appendChild(el('div', 'prompt-title', `${request.question || 'The agent has a question'}`));
			if (request.detail) {
				card.appendChild(el('div', 'prompt-detail', request.detail));
			}
			if (multi) {
				card.appendChild(el('div', 'prompt-detail', 'Pick as many as apply, then Send.'));
			}

			const answerBox = textInput('prompt-answer', '…or type your own answer');
			/** @type {Set<string>} */
			const chosen = new Set(Array.isArray(request.chosen) ? request.chosen : []);
			/** @type {{ label: string, button: any }[]} */
			const buttons = [];

			const syncChoices = () => {
				request.chosen = [...chosen];
				answerBox.value = request.chosen.join(', ');
				for (const { label, button } of buttons) {
					button.classList.toggle('prompt-option-on', chosen.has(label));
					button.setAttribute('aria-pressed', chosen.has(label) ? 'true' : 'false');
				}
			};
			/** @param {string} text */
			const submit = text => {
				const value = String(text || '').trim();
				if (!value || !armed(request.id)) { return; }
				// A multi-select answer goes out as an array too, so a label that itself contains a
				// comma cannot be split apart; `answer` stays a string for hosts that read only that.
				const picked = multi && chosen.size && value === [...chosen].join(', ');
				answer(request.id, picked ? { answer: value, answers: [...chosen] } : { answer: value }, value);
			};

			const list = el('div', 'prompt-options');
			for (const option of options) {
				const label = String(option && option.label || '');
				if (!label) { continue; }
				const button = el('button', 'prompt-option');
				button.setAttribute('type', 'button');
				if (multi) { button.setAttribute('aria-pressed', chosen.has(label) ? 'true' : 'false'); }
				button.appendChild(el('span', 'prompt-option-label', label));
				if (option.description) {
					button.appendChild(el('span', 'prompt-option-desc', String(option.description)));
				}
				button.addEventListener('click', () => {
					if (!multi) { return submit(label); }
					// Multi-select accumulates into the text box so the answer stays
					// editable before it is sent.
					if (chosen.has(label)) { chosen.delete(label); } else { chosen.add(label); }
					syncChoices();
				});
				buttons.push({ label, button });
				list.appendChild(button);
			}
			card.appendChild(list);

			const actions = el('div', 'prompt-actions');
			actions.appendChild(answerBox);
			const send = el('button', 'prompt-btn prompt-primary', 'Send');
			send.setAttribute('data-act', 'send');
			send.setAttribute('type', 'button');
			send.addEventListener('click', () => submit(answerBox.value));
			actions.appendChild(send);
			card.appendChild(actions);
			answerBox.addEventListener('keydown', e => {
				if (e.isComposing || e.keyCode === 229) { return; }
				if (e.key === 'Enter') { e.preventDefault?.(); submit(answerBox.value); }
			});
			if (chosen.size) { syncChoices(); }
			arm(request, [...buttons.map(b => b.button), send]);
			scroll();
			offerFocus(card);
			return card;
		}

		return {
			/**
			 * Draws the card for a request and starts waiting on it.
			 * @param {PromptRequest} request
			 */
			render(request) {
				return request.type === 'askRequest' ? renderAsk(request) : renderApproval(request);
			},
			/**
			 * Records a request without drawing it — used when it belongs to a chat tab
			 * that isn't on screen, so {@link reattach} can draw it later.
			 * @param {PromptRequest} request
			 */
			track(request) {
				if (!open.has(request.id)) {
					open.set(request.id, { request, card: undefined });
				}
			},
			/**
			 * Redraws every unanswered card belonging to `sessionId`. Called after the
			 * transcript is rebuilt, which throws away the previous nodes.
			 * @param {string} sessionId
			 */
			reattach(sessionId) {
				for (const { request } of [...open.values()]) {
					if (request.sessionId === sessionId) {
						open.delete(request.id);
						this.render(request);
					}
				}
			},
			/**
			 * The prompt can no longer be answered here. `reason` distinguishes why: a run
			 * that was stopped (the default, and every reason but the one below) vs. a reply
			 * that arrived from another sink first — first-answer-wins, so this one lost the
			 * race rather than being cancelled outright.
			 * @param {string} id
			 * @param {string} [reason]
			 */
			cancel(id, reason) {
				const summary = reason === 'answered'
					? 'Answered on another device.'
					: 'Cancelled: the run was stopped.';
				retire(id, summary, 'prompt-answered');
			},
			/**
			 * Answers the oldest approval card on screen from the keyboard. Returns whether there
			 * was one, so the key is not also read as something else (Esc stops a run otherwise);
			 * during the guard time it is swallowed without answering.
			 * @param {string} sessionId
			 * @param {'allow' | 'deny'} act
			 */
			key(sessionId, act) {
				for (const { request, card, decide } of open.values()) {
					if (card && decide && (!request.sessionId || request.sessionId === sessionId)) {
						decide(act);
						return true;
					}
				}
				return false;
			},
			/**
			 * Whether a chat has a card waiting for its user, drawn or not.
			 * @param {string} sessionId
			 */
			waiting(sessionId) { return [...open.values()].some(({ request }) => request.sessionId === sessionId); },
			/** @param {string} id */
			has(id) { return open.has(id); },
			/** How many prompts are still waiting; used by the tests. */
			size() { return open.size; },
		};
	}

	// @ts-ignore — the webview's own namespace, consumed by main.js and the card tests.
	globalThis.StormPrompts = { create, previewView };
}());
