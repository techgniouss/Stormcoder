// Stormcoder Relay — Cloudflare Worker + Durable Object + PWA
//
// Approval / ask_user card rendering for the PWA — a port of
// `extensions/openvs-chat/media/prompts.js`'s shape (same reply fields: `approved`/`always`/
// `feedback` for an approval, `answer` for a question) and the same no-`innerHTML` discipline,
// so a future contract check can compare the two the way `test-prompt-cards.mjs` does for the
// real extension. Deliberately simpler than `prompts.js`: no multi-select accumulation UI, no
// preview syntax highlighting — a phone screen answering "allow / deny / type an answer" is the
// whole job here.
'use strict';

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

/** @typedef {{ label: string, description?: string }} AskOption */
/**
 * @typedef {{ id: string, type: string, sessionId?: string, title?: string, detail?: string,
 *   preview?: string, previewLanguage?: string, question?: string, options?: AskOption[],
 *   reviewOnDesktop?: boolean, hiddenBytes?: number }} PromptRequest
 */

/** What a card says when it was settled by anything but this phone's own answer. */
const SETTLED_ELSEWHERE = 'Already answered on another device, or no longer needed.';

/**
 * Creates the prompt-card controller. Mirrors `prompts.js`'s `create(deps)` shape, except that an
 * answer has to travel: `post` returns false if there is no connection to send it over, and otherwise
 * calls one of its handlers once it is known whether the answer arrived. A card says "Allowed" only
 * after the desktop confirmed that this answer is the one that counted.
 * @param {{ container: { appendChild(node: any): void },
 *   post: (message: any, handlers: { settled(applied: boolean): void, lost(gaveUp: boolean): void }) => unknown }} deps
 */
export function create(deps) {
	/** `sending`: the answer is on its way, and the card can be neither answered again nor retired as stale. @type {Map<string, { request: PromptRequest, card: any, sending?: boolean, state?: any }>} */
	const open = new Map();

	/** Every button and input inside `node`. */
	function controls(node, out = []) {
		for (const child of node.children || []) {
			if (child.tagName === 'BUTTON' || child.tagName === 'INPUT') { out.push(child); }
			controls(child, out);
		}
		return out;
	}

	/** Shows one line at the bottom of an open card: that its answer is being sent, or was not. */
	function setState(entry, text) {
		if (!entry.state) {
			entry.state = el('div', 'prompt-state');
			entry.state.setAttribute('role', 'status');
			entry.card.appendChild(entry.state);
		}
		entry.state.textContent = text;
	}

	/** Locks or unlocks a card while its answer is on its way. */
	function setSending(entry, on) {
		entry.sending = on;
		entry.card.classList.toggle('prompt-sending', on);
		entry.card.classList.toggle('prompt-open', !on);
		for (const control of controls(entry.card)) { control.disabled = on; }
	}

	/**
	 * @param {string} id
	 * @param {string} summary
	 */
	function retire(id, summary) {
		const entry = open.get(id);
		if (!entry) { return false; }
		open.delete(id);
		const { card } = entry;
		card.classList.remove('prompt-open');
		card.classList.remove('prompt-sending');
		card.classList.add('prompt-answered');
		card.replaceChildren();
		card.appendChild(el('div', 'prompt-resolved', summary));
		return true;
	}

	/**
	 * @param {string} id
	 * @param {Record<string, unknown>} response
	 * @param {string} summary
	 */
	function answer(id, response, summary) {
		const entry = open.get(id);
		if (!entry || entry.sending) { return; }
		setSending(entry, true);
		setState(entry, `Sending: ${summary}`);
		const sent = deps.post({ type: 'promptResponse', promptId: id, response }, {
			settled(applied) { retire(id, applied ? summary : SETTLED_ELSEWHERE); },
			lost() {
				if (open.get(id) !== entry) { return; }
				setSending(entry, false);
				setState(entry, 'Your answer did not reach your computer. Answer again.');
			},
		});
		if (sent === false) {
			setSending(entry, false);
			setState(entry, 'Not connected, so nothing was sent. Answer again once connected.');
		}
	}

	/**
	 * @param {PromptRequest} request
	 * @param {string} className
	 * @param {boolean} attach whether to show it now — a prompt raised in a background tab
	 *   waits in {@link open} until {@link reattach} shows it with its tab.
	 */
	function shell(request, className, attach) {
		const card = el('div', `prompt-card prompt-open ${className}`);
		card.setAttribute('data-prompt-id', request.id);
		// Announced when it appears: a run is blocked on this, and a screen reader should hear that.
		card.setAttribute('role', 'alertdialog');
		card.setAttribute('aria-label', String(request.title || request.question || 'The agent needs an answer'));
		open.set(request.id, { request, card });
		if (attach) { deps.container.appendChild(card); }
		return card;
	}

	/** @param {PromptRequest} request */
	function renderApproval(request, attach) {
		const card = shell(request, 'prompt-approval', attach);
		card.appendChild(el('div', 'prompt-title', request.title || 'Allow this action?'));
		if (request.detail) {
			card.appendChild(el('div', 'prompt-detail', request.detail));
		}
		if (request.preview) {
			card.appendChild(el('pre', 'prompt-preview', request.preview));
		}
		// Too long to review on a phone (the host kept both ends and said how much it hid): the only
		// answer offered here is Deny. Allowing something that could not be read is the one thing
		// this card must not make easy; it is answered on the computer.
		const hidden = request.reviewOnDesktop === true;
		if (hidden) {
			card.appendChild(el('div', 'prompt-detail prompt-hidden-note', `Part of this (${Number(request.hiddenBytes) || 'a lot'} bytes) is too long to show on a phone. Check it on the computer to allow it, or deny it here.`));
		}
		const actions = el('div', 'prompt-actions');
		for (const [act, label] of /** @type {['allow'|'always'|'deny', string][]} */ ([
			['allow', 'Allow'],
			['always', 'Allow for run'],
			['deny', 'Deny'],
		]).filter(([act]) => !hidden || act === 'deny')) {
			const button = el('button', `prompt-btn prompt-${act}`, label);
			button.addEventListener('click', () => answer(
				request.id,
				{ approved: act !== 'deny', always: act === 'always', feedback: '' },
				act === 'deny' ? 'Denied' : act === 'always' ? 'Allowed for this run' : 'Allowed',
			));
			actions.appendChild(button);
		}
		card.appendChild(actions);
		return card;
	}

	/** @param {PromptRequest} request */
	function renderAsk(request, attach) {
		const card = shell(request, 'prompt-ask', attach);
		card.appendChild(el('div', 'prompt-title', request.question || 'The agent has a question'));
		if (request.detail) {
			card.appendChild(el('div', 'prompt-detail', request.detail));
		}
		const options = Array.isArray(request.options) ? request.options : [];
		if (options.length) {
			const list = el('div', 'prompt-options');
			for (const option of options) {
				const label = String((option && option.label) || '');
				if (!label) { continue; }
				// The description is the agent's own note on what each choice means — dropping
				// it left a phone deciding from bare labels the desktop card explains.
				const button = el('button', 'prompt-option');
				button.appendChild(el('span', 'prompt-option-label', label));
				const description = String((option && option.description) || '');
				if (description) {
					button.appendChild(el('span', 'prompt-option-desc', description));
				}
				button.addEventListener('click', () => answer(request.id, { answer: label }, `Answered: ${label}`));
				list.appendChild(button);
			}
			card.appendChild(list);
		}
		const answerBox = /** @type {HTMLInputElement} */ (el('input', 'prompt-answer'));
		answerBox.setAttribute('type', 'text');
		answerBox.setAttribute('placeholder', 'Type your answer…');
		const send = el('button', 'prompt-btn prompt-primary', 'Send');
		const submit = () => {
			const value = String(answerBox.value || '').trim();
			if (!value) { return; }
			answer(request.id, { answer: value }, `Answered: ${value}`);
		};
		send.addEventListener('click', submit);
		answerBox.addEventListener('keydown', e => {
			if (e.key === 'Enter') { submit(); }
		});
		const actions = el('div', 'prompt-actions');
		actions.appendChild(answerBox);
		actions.appendChild(send);
		card.appendChild(actions);
		return card;
	}

	return {
		/**
		 * @param {PromptRequest} request
		 * @param {boolean} [attach] show it now (default) or hold it for its tab — see `shell`
		 */
		render(request, attach = true) {
			if (open.has(request.id)) { return open.get(request.id).card; }
			return request.type === 'askRequest' ? renderAsk(request, attach) : renderApproval(request, attach);
		},
		/**
		 * Re-appends every still-open prompt belonging to `sessionId` (or to no session) — the
		 * transcript view is rebuilt from scratch on a tab switch or fresh transcript, which
		 * used to drop a waiting approval off the screen while its run sat blocked on it.
		 * @param {string} sessionId
		 */
		reattach(sessionId) {
			for (const { request, card } of open.values()) {
				if (!request.sessionId || request.sessionId === sessionId) {
					deps.container.appendChild(card);
				}
			}
		},
		/**
		 * @param {string} id
		 * @param {string} [reason]
		 */
		cancel(id, reason) {
			// The desktop tells every device that a prompt was answered, this one included. While this
			// phone's own answer is on its way, its confirmation says whose answer it was.
			if (reason === 'answered' && open.get(id)?.sending) { return; }
			retire(id, reason === 'answered' ? 'Answered on another device.' : 'Cancelled — the run was stopped.');
		},
		/**
		 * Retires every card the desktop no longer waits on: it was settled while this phone was not
		 * connected to hear about it.
		 * @param {string[]} ids the prompts still waiting
		 */
		retain(ids) {
			for (const [id, entry] of [...open]) {
				if (!entry.sending && !ids.includes(id)) { retire(id, 'No longer waiting for an answer.'); }
			}
		},
		/** @param {string} id */
		has(id) { return open.has(id); },
		size() { return open.size; },
	};
}
