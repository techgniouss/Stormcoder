/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
(function () {
	const vscode = acquireVsCodeApi();

	/**
	 * True when this webview is the detached Settings editor tab (see `openSettingsWindow`
	 * in chatViewProvider). The same UI serves both surfaces; this flag hides the chat
	 * chrome and pins the settings panel open so it fills the editor column.
	 */
	const SETTINGS_ONLY = !!(/** @type {any} */ (window).__STORM_SETTINGS_ONLY__);

	/**
	 * URI of the brand mark shown on a fresh chat, handed over by the host because a
	 * relative path here would resolve against the webview document, not `media/`.
	 * Always set by `getHtml`; `test-webview` fails if that ever stops being true.
	 */
	const HERO_URI = /** @type {string} */ (window.__STORM_HERO_URI__ || '');

	/** Sentinel provider id for the role-routed Auto pipeline (mirrors chatViewProvider). */
	const AUTO_PROVIDER = '__auto__';
	const ROLE_LABELS = { plan: 'Planning', code: 'Implementation', review: 'Review' };

	/** Agent approval levels (mirrors `stormcoder.guardrails.approval`), most permissive first. */
	const APPROVAL_OPTIONS = [
		{ value: 'yolo', label: 'Full Auto', desc: 'Runs without asking, except before a push to main or throwing away uncommitted work. File tools stay in the project and blocked commands stay blocked, but a command can reach your whole computer unless the sandbox is on.' },
		{ value: 'auto-edits', label: 'Default', desc: 'Edits files in the project freely and asks before commands. Commands that only look (ls, git status, a search) and ones you always allow run without a card. Reading a private file (.env, keys) asks once.' },
		{ value: 'always', label: 'Always Ask', desc: 'Asks before every file change and every command (safest). Reading and searching the project does not ask, except for private files (.env, keys), once each.' },
	];

	/**
	 * @typedef {{ role: string, label?: string, provider?: string, model?: string, source?: string }} AutoPhase
	 * @typedef {{ id?: string, role: 'user'|'assistant'|'tool', content: string, images?: {mimeType:string,data:string}[], attachments?: {label:string}[], kind?: 'info'|'error'|'auto'|'event', event?: any, local?: boolean, phases?: AutoPhase[], fromAgentSession?: {id:string,title:string}, steering?: boolean, fromEditor?: boolean, page?: {id:string,title:string}, interrupted?: 'stopped'|'error'|'closed', action?: 'continue', unconfirmed?: boolean, switchModel?: {provider:string,model:string} }} Msg
	 * @typedef {{ label: string, content: string, keep?: boolean }} Attached text attached to the composer; `keep` marks what an edited prompt already had, whose text only the host holds
	 * @typedef {{ mentions?: string[], images?: {mimeType:string,data:string}[], context?: Attached }} Extras what a queued message carries besides its text
	 * @typedef {{ content: string, status: 'pending'|'in_progress'|'completed' }} Todo
	 * @typedef {{ id: string, title: string, messages: Msg[], streaming: boolean, pending: string|null, queue: string[], queueExtras?: Extras[], queuePaused?: boolean, todos?: Todo[], runId?: string, runMode?: string, steerable?: boolean, contextUsage?: any, compactSummary?: string, compactedBefore?: string, mode?: string, effort?: string, provider?: string, model?: string, lastSent?: { turnId: string, extras: Extras }, undo?: { runId: string, files: string[] }, worktree?: { path: string, branch: string } }} Session
	 */
	/**
	 * All chat tabs — the RENDERING CACHE, not the source of truth. Session ownership lives
	 * on the extension host now (`SessionStore`); this array and `activeSessionId` are written
	 * only by the `sessions`/`transcript` message handlers below, never mutated locally except
	 * for a few small optimistic UI updates (e.g. `setMode`) that the next `sessions` push
	 * confirms or corrects.
	 *
	 * Both start empty and stay that way until the host's first `sessions` + `transcript` push
	 * arrives — a reply to the `ready` message posted at the very end of this file's init, one
	 * message round-trip, same process, typically a handful of milliseconds. That window is
	 * real, though: `cur()` returns `undefined` until then, so every function that calls it has
	 * to tolerate that rather than assume a session already exists (see the guards in
	 * `renderAll`, `updateComposer`, `renderQueueChips`, `sendText`, `send`, `enhance`). Nothing
	 * here fabricates a placeholder session to paper over the gap — that would just reintroduce
	 * the local ownership this refactor exists to retire.
	 * @type {Session[]}
	 */
	let sessions = [];
	let activeSessionId = '';
	/** @type {{mimeType:string,data:string}[]} pending image attachments for the next send */
	let pendingImages = [];
	const MAX_IMAGE_DIM = 1568; // Claude's own internal long-edge cap; a sane default everywhere.
	const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
	const MAX_IMAGES_PER_MESSAGE = 5;
	/** @type {any[]} */
	let providers = [];
	/** The provider the picker shows: the one this chat runs on. */
	let selectedProvider = '';
	/** The provider last picked anywhere: what a chat that has not picked one starts with. */
	let defaultProvider = '';
	/** The slash-command catalog, pushed by the host's `commands` message (single source of
	 * truth — this used to be a hardcoded local list; see `SLASH_COMMANDS` in `src/session/slash.ts`). */
	let slashCommands = [];
	/** @type {{ roles: any[], reviewEnabled: boolean, decompose?: boolean }} */
	let autoConfig = { roles: [], reviewEnabled: true };
	/** Current agent approval level (synced from `stormcoder.guardrails.approval`). */
	let approval = 'auto-edits';
	/** Mirrors `stormcoder.systemPrompt` / `maxTokens` / `rules` / `agent.max*`, synced on every 'config'. */
	let generalConfig = { systemPrompt: '', maxTokens: 8192, rules: '', maxSteps: 100, maxRunMinutes: 30, memoryEnabled: true, memoryRecentRuns: 5, notifications: 'attention', keepAwake: 'whileRunning', toolCalls: 'grouped', voiceProvider: 'off', voiceModel: '' };
	/** @type {Attached | null} */
	let currentContext = null;
	/** The DOM bubble of the active session's in-flight assistant turn (model of record is `session.pending`). */
	/** @type {HTMLElement | null} */
	let activeAssistantBody = null;
	/** @type {Map<string, ToolCard>} running tool blocks (active session only), keyed by session + call id */
	const toolEls = new Map();
	let toolSeq = 0;
	/**
	 * Per-session record of everything that is drawn in the transcript but is not a message:
	 * tool cards (with their result), resolved approval cards, edit-proposal bars, Auto phase
	 * headers. `at` is how many messages the session had when it happened, so `renderAll` can
	 * put each back in its place. The host keeps the same record in its transcript, and every
	 * transcript it sends rebuilds this one (see `adoptTranscript`).
	 * @type {Map<string, any[]>}
	 */
	const sessionEvents = new Map();
	/** Per chat. Rows are only drawn with the messages around them (WINDOW_STEP), so this bounds memory, not drawing. */
	const EVENT_CAP = 5000;
	/**
	 * @param {Session} s
	 * @param {any} ev
	 */
	function recordEvent(s, ev) {
		ev.at = s.messages.length;
		let list = sessionEvents.get(s.id);
		if (!list) { list = []; sessionEvents.set(s.id, list); }
		list.push(ev);
		if (list.length > EVENT_CAP) { list.splice(0, list.length - EVENT_CAP); }
		return ev;
	}
	/** How many trailing messages a transcript draws; "Show earlier" widens it per session. */
	const WINDOW_STEP = 60;
	/** @type {Map<string, number>} */
	const windowSizes = new Map();
	/**
	 * `stormcoder.chat.toolCalls`: fold runs of finished cards into one group, show every
	 * card, or drop a card once it ends without error.
	 * @type {'grouped' | 'all' | 'hideSuccessful'}
	 */
	let toolCallsMode = 'grouped';
	/**
	 * Separator for composite map keys. A NUL can't occur in a session or call id, so it
	 * can't collide — spelled as an escape rather than a literal so this file stays plain
	 * text and greppable (a raw NUL makes grep treat main.js as binary).
	 */
	const SEP = '\u0000';
	/** Scopes a tool block to its chat tab so parallel runs can't close each other's blocks. */
	function toolKey(sessionId, callId) { return sessionId + SEP + callId; }

	function newSessionId() { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
	/** Names a turn sent from here; the host keeps the name, so both sides mean the same turn by it. */
	function newTurnId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
	function newRunId() { return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
	/**
	 * The active session, or `undefined` during the brief bootstrap window before the host's
	 * first `sessions` push has arrived (see the doc on `sessions` above) — no longer
	 * guaranteed to exist the way it was when the webview minted its own session locally.
	 */
	function cur() { return sessions.find(s => s.id === activeSessionId) || sessions[0]; }
	/** The active session's chat mode, or 'ask' as a sane default before `cur()` exists. */
	function curMode() { return (cur() && cur().mode) || 'ask'; }
	/**
	 * The session a host message belongs to, or null when it belongs to no live run:
	 * an unknown tab, or a run that has already been superseded by a newer one. Both
	 * used to fall through to the active tab, corrupting whatever was streaming there.
	 */
	function sessionFor(msg) {
		const s = sessions.find(x => x.id === msg.sessionId);
		if (!s) { return msg.sessionId ? null : cur(); }
		if (msg.runId && s.runId && msg.runId !== s.runId) { return null; }
		return s;
	}

	/** Known todo statuses; anything else from the host falls back to 'pending'. */
	const TODO_STATUSES = ['pending', 'in_progress', 'completed'];

	/** The chat whose task list the user opened or closed by hand, so updates leave it alone. */
	let todoToggled = '';
	/** Renders the agent's task checklist for the active session (hidden when empty). */
	function renderTodos() {
		let panel = document.getElementById('todoPanel');
		if (!panel) {
			panel = document.createElement('div');
			panel.id = 'todoPanel';
			panel.className = 'todo-panel hidden';
			// Folded or not is the user's choice once they have made one; see below.
			panel.addEventListener('click', e => {
				if (e.target instanceof Element && e.target.closest('summary')) { todoToggled = cur()?.id || ''; }
			});
			// The transcript always has a parent in the served markup; bail rather than
			// throw if that ever stops being true, since a missing checklist is a far
			// smaller problem than a render path that dies partway through.
			if (!els.messages.parentElement) { return; }
			els.messages.parentElement.insertBefore(panel, els.messages);
		}
		const items = (cur() && cur().todos) || [];
		if (!items.length) {
			panel.classList.add('hidden');
			panel.innerHTML = '';
			return;
		}
		const said = s => s === 'completed' ? 'Done' : s === 'in_progress' ? 'In progress' : 'To do';
		const statuses = items.map(t => TODO_STATUSES.includes(t.status) ? t.status : 'pending');
		const done = statuses.filter(s => s === 'completed').length;
		const now = items[statuses.indexOf('in_progress')];
		const finished = done === items.length;
		const old = /** @type {HTMLDetailsElement | null} */ (panel.querySelector('details'));
		// Open while there is work left, one line once it is all done or the run is over.
		const open = old && todoToggled === cur().id ? old.open : cur().streaming && !finished;
		if (todoToggled !== cur().id) { todoToggled = ''; }
		panel.innerHTML = `<details${open ? ' open' : ''}><summary class="todo-title"><span class="todo-count">${done} of ${items.length}</span>`
			+ `<span class="todo-now">${escapeHtml(finished ? 'All done' : now ? now.content : 'Tasks')}</span></summary><ul class="todo-list">`
			+ items.map((t, i) => `<li class="todo-item todo-${statuses[i]}"><span class="todo-icon" aria-hidden="true"></span><span class="sr-only">${said(statuses[i])}: </span><span>${escapeHtml(t.content)}</span></li>`).join('')
			+ '</ul></details>';
		panel.classList.remove('hidden');
	}

	/** @typedef {{ wrap: HTMLElement, out: HTMLElement, details: HTMLDetailsElement, summary: HTMLElement, children: HTMLElement | null }} ToolCard */

	const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
	const els = {
		modeSelect: /** @type {HTMLSelectElement} */ ($('modeSelect')),
		approvalSelect: /** @type {HTMLSelectElement} */ ($('approvalSelect')),
		approvalList: $('approvalList'),
		savedCommands: $('savedCommands'),
		engineList: $('engineList'),
		engineStatus: $('engineStatus'),
		engineInstall: $('engineInstall'),
		engineRestart: $('engineRestart'),
		engineFastSelect: /** @type {HTMLSelectElement} */ ($('engineFastSelect')),
		engineNotice: $('engineNotice'),
		providerSelect: /** @type {HTMLSelectElement} */ ($('providerSelect')),
		modelSelect: /** @type {HTMLSelectElement} */ ($('modelSelect')),
		effortSelect: /** @type {HTMLSelectElement} */ ($('effortSelect')),
		modelGone: /** @type {HTMLButtonElement} */ ($('modelGone')),
		contextMeter: $('contextMeter'),
		contextPopover: $('contextPopover'),
		autoSummary: $('autoSummary'),
		refreshModels: $('refreshModels'),
		settingsButton: $('settingsButton'),
		settingsPanel: $('settingsPanel'),
		closeSettings: $('closeSettings'),
		providerList: $('providerList'),
		autoRoutingList: $('autoRoutingList'),
		systemPromptInput: /** @type {HTMLTextAreaElement} */ ($('systemPromptInput')),
		maxTokensInput: /** @type {HTMLInputElement} */ ($('maxTokensInput')),
		rulesInput: /** @type {HTMLTextAreaElement} */ ($('rulesInput')),
		maxStepsInput: /** @type {HTMLInputElement} */ ($('maxStepsInput')),
		maxRunMinutesInput: /** @type {HTMLInputElement} */ ($('maxRunMinutesInput')),
		enableMemory: /** @type {HTMLInputElement} */ ($('enableMemory')),
		keepAwakeSelect: /** @type {HTMLSelectElement} */ ($('keepAwakeSelect')),
		notificationsSelect: /** @type {HTMLSelectElement} */ ($('notificationsSelect')),
		toolCallsSelect: /** @type {HTMLSelectElement} */ ($('toolCallsSelect')),
		voiceProviderSelect: /** @type {HTMLSelectElement} */ ($('voiceProviderSelect')),
		voiceModelSelect: /** @type {HTMLSelectElement} */ ($('voiceModelSelect')),
		memoryRecentRunsInput: /** @type {HTMLInputElement} */ ($('memoryRecentRunsInput')),
		settingsNotice: $('settingsNotice'),
		settingsNoticeText: $('settingsNoticeText'),
		settingsNoticeClose: $('settingsNoticeClose'),
		systemPromptState: $('systemPromptState'),
		rulesState: $('rulesState'),
		maxTokensState: $('maxTokensState'),
		maxStepsState: $('maxStepsState'),
		maxRunMinutesState: $('maxRunMinutesState'),
		memoryRecentRunsState: $('memoryRecentRunsState'),
		memoryAutoPropose: /** @type {HTMLInputElement} */ ($('memoryAutoPropose')),
		memoryStatus: $('memoryStatus'),
		memoryNotice: $('memoryNotice'),
		memorySuggestions: $('memorySuggestions'),
		memoryProject: $('memoryProject'),
		memoryUser: $('memoryUser'),
		memoryProjectTitle: $('memoryProjectTitle'),
		memoryClearProject: $('memoryClearProject'),
		memoryClearUser: $('memoryClearUser'),
		memoryNewScope: $('memoryNewScope'),
		memoryNewType: $('memoryNewType'),
		memoryNewText: /** @type {HTMLInputElement} */ ($('memoryNewText')),
		memoryAddBtn: $('memoryAddBtn'),
		enableDecompose: /** @type {HTMLInputElement} */ ($('enableDecompose')),
		enableReview: /** @type {HTMLInputElement} */ ($('enableReview')),
		messages: $('messages'),
		contextChip: $('contextChip'),
		imageChips: $('imageChips'),
		attachButton: $('attachButton'),
		imageButton: $('imageButton'),
		input: /** @type {HTMLTextAreaElement} */ ($('input')),
		slashMenu: $('slashMenu'),
		mentionMenu: $('mentionMenu'),
		enhanceButton: /** @type {HTMLButtonElement} */ ($('enhanceButton')),
		micButton: /** @type {HTMLButtonElement} */ ($('micButton')),
		sendButton: /** @type {HTMLButtonElement} */ ($('sendButton')),
		stopButton: /** @type {HTMLButtonElement} */ ($('stopButton')),
		skillChip: $('skillChip'),
		queueChips: $('queueChips'),
		skillList: $('skillList'),
		newSkill: $('newSkill'),
		mcpList: $('mcpList'),
		mcpAdd: $('mcpAdd'),
		mcpReconnectBtn: $('mcpReconnectBtn'),
		mcpOpenConfig: $('mcpOpenConfig'),
		historyButton: $('historyButton'),
		historyPanel: $('historyPanel'),
		closeHistory: $('closeHistory'),
		historyList: $('historyList'),
		historySearch: /** @type {HTMLInputElement} */ ($('historySearch')),
		remotePanel: $('remotePanel'),
	};
	/** @type {{id:string,name:string,description:string}[]} */
	let skillsList = [];
	/** Ids of all currently active skills (multiple can be active at once). */
	let activeSkills = [];
	let enhancing = false;

	/**
	 * Closed conversations, newest first: a read-only mirror of the list the host pushes, shown in
	 * the History panel and the empty-state "Recent chats" list. The host reads a conversation
	 * itself when it is reopened.
	 * @type {{id:string,title:string,count:number,savedAt:number,pinned:boolean}[]}
	 */
	let history = [];

	/**
	 * Version stamp for `vscode.setState()`'s shape, and the migration marker: once it's
	 * present, the one-time legacy `adopt` below has already run (or never needed to), so
	 * that branch can never fire a second time. Bump this if the minimal shape below changes
	 * in a way an older build's bootstrap check would misread.
	 */
	const UI_STATE_VERSION = 1;

	/**
	 * Persists UI-only preferences across reloads — no session/message/history state, which
	 * is the host's job now (`SessionStore`, kept in `workspaceState`); mirroring a copy here
	 * would let a stale local cache race the host's authoritative one, exactly what this phase
	 * exists to stop.
	 */
	/**
	 * A pasted text longer than this becomes an attachment chip instead of filling the box:
	 * a log or a whole file in the composer cannot be read or edited there anyway.
	 */
	const LARGE_PASTE_CHARS = 32768;
	/** Parked drafts, one per chat, by session id (see `toggleStash`). Kept across restarts. */
	const MAX_STASHES = 50;
	/** @type {Record<string, string>} */
	const stashes = Object.create(null);

	/** Unsent text of each chat's box, kept across restarts. @type {Record<string, string>} */
	const drafts = Object.create(null);

	function saveState() {
		if (activeSessionId) {
			const text = els.input.value;
			delete drafts[activeSessionId];
			if (text.trim() && text.length <= LARGE_PASTE_CHARS) {
				const ids = Object.keys(drafts);
				if (ids.length >= MAX_STASHES) { delete drafts[ids[0]]; }
				drafts[activeSessionId] = text;
			}
		}
		vscode.setState({ uiStateVersion: UI_STATE_VERSION, selectedProvider: defaultProvider, stashes, drafts });
	}

	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let draftTimer;
	/** Saves the draft shortly after the last keystroke. */
	function saveDraftSoon() {
		clearTimeout(draftTimer);
		draftTimer = setTimeout(saveState, 500);
	}

	/**
	 * One-time migration for a build from before session ownership moved to the host: its
	 * `vscode.getState()` still has the pre-Phase-2 `{sessions, activeSessionId, mode,
	 * selectedProvider, history}` shape (see `media/main.js`'s old bootstrap, before this
	 * rewrite, and `adoptLegacyState` on the host, which knows how to import exactly this
	 * shape). Hand it to the host once via `adopt` — its reply is the normal `sessions` +
	 * `transcript` push, so nothing else here needs to touch `sessions`/`history` directly —
	 * then immediately stamp `vscode.setState()` with the new minimal shape so this branch
	 * can never fire again. A fresh install or an already-migrated build has no legacy shape
	 * to find, so nothing is posted and the webview just waits for the `ready`-triggered
	 * pushes the host already sends.
	 */
	const persisted = vscode.getState();
	if (persisted) {
		selectedProvider = defaultProvider = persisted.selectedProvider || '';
		for (const [from, to] of [[persisted.stashes, stashes], [persisted.drafts, drafts]]) {
			for (const [id, text] of Object.entries(from && typeof from === 'object' ? from : {}).slice(-MAX_STASHES)) {
				if (typeof text === 'string' && text) { to[id] = text; }
			}
		}
		if (!persisted.uiStateVersion &&
			(Array.isArray(persisted.sessions) || Array.isArray(persisted.messages) || Array.isArray(persisted.history))) {
			vscode.postMessage({ type: 'adopt', state: persisted });
		}
	}
	saveState();

	// ---- Markdown ---------------------------------------------------------------

	// The renderer itself lives in media/markdown.js — pure string → HTML, so it can be
	// driven directly by scripts/test-markdown.mjs, which nothing inside this IIFE can be.
	const { render: renderMarkdown, escapeHtml } = StormMarkdown;

	/**
	 * Renders markdown into a message body, preserving which reasoning blocks the user had
	 * opened. The streaming bubble is rebuilt on every token, so without this a block
	 * snaps shut the instant the next token lands.
	 */
	function setBodyMarkdown(body, text) {
		const wasOpen = new Set();
		for (const el of body.querySelectorAll('details.thinking[open]')) {
			wasOpen.add(el.dataset.think);
		}
		body.innerHTML = renderMarkdown(text);
		for (const el of body.querySelectorAll('details.thinking')) {
			if (wasOpen.has(el.dataset.think)) { el.open = true; }
		}
		// The source, for Copy message: the rendered text loses fences and adds UI labels.
		body.dataset.raw = text;
		delete (/** @type {any} */ (body)).stormPieces;
	}

	/**
	 * Draws `text` into a message body piece by piece (see `StormMarkdown.pieces`): a piece that
	 * has not changed keeps the nodes already on screen, so only the end of a streaming answer is
	 * redrawn. Selections, scrolled code and opened reasoning in the finished part survive, code
	 * blocks can be copied before the answer ends, and what is left at the end is exactly what a
	 * reload draws, so nothing moves.
	 * @param {HTMLElement} body
	 * @param {string} text
	 */
	function setStreamingMarkdown(body, text) {
		const holder = /** @type {HTMLElement & { stormPieces?: { key: string, nodes: ChildNode[] }[] }} */ (body);
		let drawn = holder.stormPieces;
		if (!drawn) {
			body.innerHTML = '';
			drawn = holder.stormPieces = [];
		}
		const next = StormMarkdown.pieces(text);
		let same = 0;
		while (same < next.length && same < drawn.length && drawn[same].key === next[same].key) { same++; }
		const openThinking = new Set();
		for (const { nodes } of drawn.splice(same)) {
			for (const node of nodes) {
				if (node instanceof HTMLDetailsElement && node.open) { openThinking.add(node.dataset.think); }
				node.remove();
			}
		}
		for (const { key, html } of next.slice(same)) {
			const tpl = document.createElement('template');
			tpl.innerHTML = html();
			enhanceCodeBlocks(tpl.content);
			const nodes = Array.from(tpl.content.childNodes);
			for (const node of nodes) {
				if (node instanceof HTMLDetailsElement && openThinking.has(node.dataset.think)) { node.open = true; }
			}
			body.append(...nodes);
			drawn.push({ key, nodes });
		}
		body.dataset.raw = text;
	}
	/**
	 * Copies text to the clipboard, falling back to a hidden-textarea selection copy where the
	 * async clipboard is refused (a frame without the permission). Resolves to whether it worked.
	 * @param {string} text
	 * @returns {Promise<boolean>}
	 */
	async function copyToClipboard(text) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
			document.body.appendChild(ta);
			ta.select();
			let ok = false;
			try { ok = document.execCommand('copy'); } catch { ok = false; }
			ta.remove();
			return ok;
		}
	}
	/** Adds a header — the fence's language, then Copy / Insert — above each finalized code block. */
	function enhanceCodeBlocks(container) {
		for (const pre of container.querySelectorAll('pre')) {
			if (pre.dataset.enhanced) { continue; }
			pre.dataset.enhanced = '1';
			const code = pre.querySelector('code');
			if (!code) { continue; }
			const bar = document.createElement('div');
			bar.className = 'code-actions';
			// Always present, empty when the fence named no language: it is also what pushes
			// the buttons to the right edge.
			const lang = document.createElement('span');
			lang.className = 'code-lang';
			lang.textContent = code.dataset.language || '';
			bar.appendChild(lang);
			const copyBtn = document.createElement('button');
			copyBtn.type = 'button';
			copyBtn.textContent = 'Copy';
			copyBtn.setAttribute('aria-label', 'Copy code');
			const insertBtn = document.createElement('button');
			insertBtn.type = 'button';
			insertBtn.textContent = 'Insert';
			insertBtn.setAttribute('aria-label', 'Insert code at the cursor');
			bar.appendChild(copyBtn);
			// The standalone app (the chat inside the desktop shell frame) has no active
			// editor to insert into, so the button would do nothing there.
			if (window.parent === window) { bar.appendChild(insertBtn); }
			copyBtn.addEventListener('click', async () => {
				const ok = await copyToClipboard(code.textContent || '');
				copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
				setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
			});
			insertBtn.addEventListener('click', () => {
				vscode.postMessage({ type: 'insertAtCursor', content: code.textContent || '' });
			});
			pre.parentNode?.insertBefore(bar, pre);
		}
	}

	// ---- Messages ---------------------------------------------------------------

	// ---- Icons ------------------------------------------------------------------

	/**
	 * The panel's one icon set, drawn on a 16px grid. `fill` entries are the composer's own
	 * glyphs (shared with webviewHtml.ts so the two stay one family); `stroke` entries are
	 * outline marks at a 1.3px stroke that matches their weight. Emoji and text glyphs (✕, 📎,
	 * 🔧) used to stand in for these — they render in whatever colour font the OS ships, at a
	 * size and baseline no stylesheet controls, and ignore the theme's foreground entirely.
	 */
	const ICONS = {
		close: { fill: 'M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z' },
		chevronDown: { fill: 'M8 11.3 3.4 6.7l.9-.9L8 9.5l3.7-3.7.9.9z' },
		paperclip: { fill: 'M10.57 2.27a2.75 2.75 0 0 1 3.89 3.89l-6.72 6.72a4.25 4.25 0 0 1-6.01-6.01l6.01-6.01.71.71-6.01 6.01a3.25 3.25 0 1 0 4.6 4.6l6.72-6.72a1.75 1.75 0 1 0-2.48-2.48L4.92 9.34a.75.75 0 0 0 1.06 1.06l5.66-5.66.71.71-5.66 5.66a1.75 1.75 0 0 1-2.48-2.48l6.36-6.36z' },
		clock: { fill: 'M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 1.3a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 8 2.8zm.65 1.7v3.23l2.55 1.53-.67 1.11L7.35 8.6V4.5h1.3z' },
		sparkle: { fill: 'M8 1l1.5 4L14 6.5 9.5 8 8 12 6.5 8 2 6.5 6.5 5 8 1zm5 9l.75 2 2 .75-2 .75L13 15.5l-.75-2-2-.75 2-.75L13 10z' },
		globe: { stroke: 'M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0z M1.5 8h13 M8 1.5c2 1.8 3 4 3 6.5s-1 4.7-3 6.5c-2-1.8-3-4-3-6.5s1-4.7 3-6.5z' },
		chat: { stroke: 'M2 3h12v8H7l-3 2.5V11H2z' },
		more: { fill: 'M3.5 7a1 1 0 1 1 0 2 1 1 0 0 1 0-2zM8 7a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm4.5 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2z' },
		file: { stroke: 'M4 1.5h5l3 3v10H4z M9 1.5v3h3' },
		folder: { stroke: 'M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z' },
		search: { stroke: 'M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0z M10.3 10.3l4.2 4.2' },
		pencil: { stroke: 'M11 2.5l2.5 2.5L6 12.5l-3.2.7.7-3.2z M9.5 4l2.5 2.5' },
		terminal: { stroke: 'M1.5 3.5a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z M4.5 6.5l2 1.5-2 1.5 M8.5 10.5h3' },
		checklist: { stroke: 'M2 4.5l1.2 1.2L5.5 3.4 M2 10.5l1.2 1.2 2.3-2.3 M8 4.5h6 M8 10.5h6' },
		question: { stroke: 'M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0z M6.2 6.2a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.4 M8 11.6v.1' },
		branch: { stroke: 'M3.5 2v5.5a3 3 0 0 0 3 3h7 M11 8l2.5 2.5L11 13' },
		plug: { stroke: 'M6 1.5v3 M10 1.5v3 M4 4.5h8v2.5a4 4 0 0 1-8 0z M8 11v3.5' },
		bulb: { stroke: 'M6 12.5h4 M6.5 14.5h3 M8 1.5a4.5 4.5 0 0 0-2.6 8.2c.4.3.6.7.6 1.1v.2h4v-.2c0-.4.2-.8.6-1.1A4.5 4.5 0 0 0 8 1.5z' },
		slash: { stroke: 'M1.5 3.5a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z M9.5 5l-3 6' },
		pin: { stroke: 'M5.5 1.5h5 M6.3 1.5v5L4 9h8L9.7 6.5v-5 M8 9v5.5' },
		book: { stroke: 'M1.5 3h4.2A2.3 2.3 0 0 1 8 5.3v8.2a1.7 1.7 0 0 0-1.7-1.7H1.5z M14.5 3h-4.2A2.3 2.3 0 0 0 8 5.3v8.2a1.7 1.7 0 0 1 1.7-1.7h4.8z' },
		trash: { stroke: 'M2.5 4h11 M6 4V2.5h4V4 M3.8 4l.7 9.5h7l.7-9.5 M6.5 6.5v4.5 M9.5 6.5v4.5' },
	};

	/**
	 * Inline SVG markup for one of {@link ICONS}, sized in px and coloured by `currentColor`.
	 * @param {keyof typeof ICONS} name
	 * @param {number} [size]
	 */
	function icon(name, size = 14) {
		const def = /** @type {{ fill?: string, stroke?: string }} */ (ICONS[name]);
		const paint = def.fill
			? `fill="currentColor"><path d="${def.fill}"/>`
			: `fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="${def.stroke}"/>`;
		return `<svg class="ui-icon" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" ${paint}</svg>`;
	}

	/**
	 * Gives a <select> the author button of a customizable select: `<button><selectedcontent>`.
	 * Under `appearance: base-select` (see main.css's Dropdowns section) the browser's own
	 * button cannot ellipsize — a long model id clipped mid-word and shoved the chevron out of
	 * the pill — while a `<selectedcontent>` mirrors the chosen option and can. Engines without
	 * customizable select never render a button inside a select, so this is inert there.
	 * @param {HTMLSelectElement} select
	 */
	function withSelectButton(select) {
		if (!select.querySelector(':scope > button')) {
			const button = document.createElement('button');
			button.type = 'button';
			button.tabIndex = -1;
			button.appendChild(document.createElement('selectedcontent'));
			select.prepend(button);
		}
		return select;
	}

	/**
	 * Empties a select's options but keeps its {@link withSelectButton} button, which
	 * `innerHTML = ''` would take with them.
	 * @param {HTMLSelectElement} select
	 */
	function clearOptions(select) {
		for (const child of [...select.children]) {
			if (child.tagName !== 'BUTTON') { child.remove(); }
		}
	}

	/** A stable hue (0-359) for a provider id, so each card keeps its own tint across renders. */
	function hueOf(id) {
		let h = 0;
		for (const ch of String(id)) { h = (h * 31 + ch.charCodeAt(0)) % 360; }
		// Steer clear of violet and indigo, which the visual identity keeps out of the interface.
		return h >= 240 && h < 300 ? (h + 70) % 360 : h;
	}

	/** One or two capital letters standing in for a provider's logo. */
	function monogram(label) {
		const words = String(label).replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
		return ((words[0] || '?')[0] + (words.length > 1 ? words[1][0] : '')).toUpperCase();
	}

	/** Quick-start suggestions shown on the empty chat; clicking one primes the composer. */
	const EMPTY_SUGGESTIONS = /** @type {{ icon: keyof typeof ICONS, label: string, hint: string, mode: string, prompt: string }[]} */ ([
		{ icon: 'bulb', label: 'Explain this project', hint: 'A guided tour of the code', mode: 'ask', prompt: 'Give me a tour of this project: what it does, how it is laid out, and where to start reading.' },
		{ icon: 'checklist', label: 'Plan a feature', hint: 'Think it through first', mode: 'plan', prompt: 'Plan how to add ' },
		{ icon: 'sparkle', label: 'Fix something', hint: 'The agent edits and runs code', mode: 'agent', prompt: 'Find and fix ' },
		{ icon: 'slash', label: 'See all commands', hint: 'Slash commands and tips', mode: '', prompt: '/help' },
	]);

	/** Name of the open project folder, '' when none is open. */
	let workspaceName = '';

	/**
	 * Puts the first steps on the home screen, above the starter cards, or takes them away once they
	 * are done: a model that can answer, a folder to work in, and a first message. Someone who has
	 * chatted before and has a model is past this, folder or not.
	 * @param {HTMLElement} empty
	 */
	function placeFirstRun(empty) {
		// A provider that signs in outside the app (Codex CLI and the like) counts once it is the one chosen.
		const chosen = currentProvider();
		const model = providers.some(isProviderConfigured) || !!(chosen && !chosen.requiresApiKey && chosen.id !== 'custom');
		const talked = history.length > 0 || sessions.some(s => s.messages.length > 0);
		const show = providers.length > 0 && !(model && talked);
		// Every config push comes through here; redrawing the same steps would replay their entrance.
		const now = JSON.stringify([show, model, workspaceName, talked]);
		if (empty.dataset.firstRun === now) { return; }
		empty.dataset.firstRun = now;
		empty.querySelector('.first-run')?.remove();
		empty.classList.toggle('starting', show);
		if (!show) { return; }
		/** @type {{ done: boolean, title: string, hint: string, actions: [string, string][] }[]} */
		const steps = [
			{ done: model, title: 'Connect a model', hint: model ? 'Ready' : 'A Claude or ChatGPT plan, an API key, or a local server', actions: [['Connect', 'providers']] },
			{ done: !!workspaceName, title: 'Open a folder', hint: workspaceName || 'The project the agent reads and changes', actions: [['Open', 'openFolder'], ['Use an empty one', 'newScratch']] },
			{ done: talked, title: 'Give it a first task', hint: 'Pick a card below or type your own', actions: [] },
		];
		const next = steps.findIndex(s => !s.done);
		const list = document.createElement('ol');
		list.className = 'first-run';
		list.setAttribute('aria-label', 'First steps');
		steps.forEach((step, n) => {
			const li = document.createElement('li');
			li.className = step.done ? 'done' : n === next ? 'next' : '';
			const mark = document.createElement('span');
			mark.className = 'first-mark';
			mark.textContent = step.done ? '✓' : String(n + 1);
			mark.setAttribute('aria-label', step.done ? 'Done' : 'To do');
			const text = document.createElement('span');
			text.className = 'first-text';
			const title = document.createElement('strong');
			title.textContent = step.title;
			const hint = document.createElement('span');
			hint.textContent = step.hint;
			text.append(title, hint);
			li.append(mark, text);
			if (!step.done) {
				step.actions.forEach(([label, to], i) => {
					const b = document.createElement('button');
					b.type = 'button';
					b.className = 'mini-button' + (n === next && i === 0 ? ' first-go' : '');
					b.textContent = label;
					b.addEventListener('click', () => goTo(to));
					li.appendChild(b);
				});
			}
			list.appendChild(li);
		});
		empty.insertBefore(list, empty.querySelector('.empty-chips'));
	}

	/** Set around a `renderAll` that must leave the scroll position alone ("Show earlier"). */
	let renderKeepScroll = false;
	/** True while the transcript is being rebuilt: what it draws was there before and does not arrive again. */
	let rebuilding = false;
	/** Rebuilds the visible chat from its messages and recorded events. */
	function renderAll() {
		// The whole transcript is about to be rebuilt, `pending` included.
		cancelStreamRender();
		// The log is a live region: a rebuild is not news to a screen reader.
		els.messages.setAttribute('aria-busy', 'true');
		rebuilding = true;
		try { drawTranscript(); } finally {
			rebuilding = false;
			syncBusy();
		}
	}

	/** The transcript is announced when it settles, not on every repaint of a streaming answer. */
	function syncBusy() {
		els.messages.setAttribute('aria-busy', String(!!cur()?.streaming));
	}

	/** The ring that shows how full the active chat's context is; it belongs to the chat, like the transcript. */
	const contextMeter = typeof StormContextMeter === 'undefined' ? undefined : StormContextMeter.create({
		button: els.contextMeter,
		popover: els.contextPopover,
		canCompact: () => !cur()?.streaming,
		onCompact: () => { const s = cur(); if (s) { postSlash(s, '/compact', {}, false); } },
	});

	function drawTranscript() {
		const s = cur();
		contextMeter?.show(s?.contextUsage);
		const keepScroll = renderKeepScroll;
		renderStashChip();
		if (pendingEdit && (!s || pendingEdit.sessionId !== s.id)) { pendingEdit = null; }
		renderEditChip();
		els.messages.innerHTML = '';
		activeAssistantBody = null;
		toolEls.clear();
		renderTodos();
		if (s) {
			// Open approval cards are redrawn (and re-recorded) by `prompts.reattach` below.
			const kept = (sessionEvents.get(s.id) || []).filter(ev => !(ev.kind === 'node' && ev.node.classList.contains('prompt-open')));
			sessionEvents.set(s.id, kept);
		}
		if (!s) {
			// Bootstrap window: the host's first `sessions` + `transcript` push hasn't landed
			// yet (see the doc on `sessions` near the top of this file). Nothing to draw —
			// `els.messages` is already cleared above — rather than fabricate a local session.
			return;
		}
		const isEmpty = s.messages.length === 0 && s.pending === null;
		els.messages.classList.toggle('is-empty', isEmpty);
		if (isEmpty) {
			const empty = document.createElement('div');
			empty.className = 'empty';
			// The mark only ever appears here, on a fresh chat, and is torn out with the rest
			// of the hero the moment a first message lands — a watermark left behind the
			// transcript would sit under body text at whatever contrast the theme happens
			// to give it, which is exactly the readability trade we don't want to make.
			// `alt` is empty because the title right below already names the panel; a
			// screen reader announcing the mark as well would just say it twice.
			empty.innerHTML = `
				<img class="empty-hero" src="${HERO_URI}" alt="" draggable="false" />
				<div class="empty-title">Stormcoder</div>
				<div class="empty-sub">Ask about your code, plan a change, or hand the whole task to the agent, with the provider and model you choose.</div>
				<div class="empty-chips"></div>
				<div class="empty-keys"><span><kbd>Enter</kbd> send</span><span><kbd>Shift</kbd><kbd>Enter</kbd> new line</span><span><kbd>/</kbd> commands</span></div>
`;
			placeFirstRun(empty);
			const chips = /** @type {HTMLElement} */ (empty.querySelector('.empty-chips'));
			for (const s of EMPTY_SUGGESTIONS) {
				const chip = document.createElement('button');
				chip.className = 'empty-chip';
				chip.innerHTML = `<span class="chip-icon">${icon(s.icon)}</span><span class="chip-text"><span class="chip-title">${escapeHtml(s.label)}</span><span class="chip-hint">${escapeHtml(s.hint)}</span></span>`;
				chip.addEventListener('click', () => {
					if (s.mode) { setMode(s.mode); }
					els.input.value = s.prompt;
					autoSize();
					els.input.focus();
					els.input.setSelectionRange(s.prompt.length, s.prompt.length);
				});
				chips.appendChild(chip);
			}
			// Previous conversations, right on the landing screen: click to reopen.
			if (history.length) {
				const recent = document.createElement('div');
				recent.className = 'empty-recent';
				const title = document.createElement('div');
				title.className = 'empty-recent-title';
				title.textContent = 'Recent chats';
				recent.appendChild(title);
				for (const h of history.slice(0, 6)) {
					const item = document.createElement('button');
					item.className = 'empty-recent-item';
					item.title = 'Reopen this conversation';
					item.innerHTML = `<span class="recent-name">${escapeHtml(h.title || 'Untitled chat')}</span><span class="recent-time">${escapeHtml(relTime(h.savedAt))}</span>`;
					item.addEventListener('click', () => restoreChat(h.id));
					recent.appendChild(item);
				}
				if (history.length > 6) {
					const more = document.createElement('button');
					more.className = 'empty-recent-more';
					more.textContent = `All ${history.length} chats…`;
					more.addEventListener('click', () => openHistoryPanel());
					recent.appendChild(more);
				}
				empty.appendChild(recent);
			}
			els.messages.appendChild(empty);
			return;
		}
		const total = s.messages.length;
		const first = Math.max(0, total - (windowSizes.get(s.id) || WINDOW_STEP));
		if (first > 0) {
			const more = document.createElement('button');
			more.type = 'button';
			more.className = 'show-earlier';
			more.textContent = `Show earlier messages (${first})`;
			more.addEventListener('click', () => {
				const m = els.messages;
				const fromBottom = m.scrollHeight - m.scrollTop;
				windowSizes.set(s.id, (windowSizes.get(s.id) || WINDOW_STEP) + WINDOW_STEP);
				renderKeepScroll = true;
				try { renderAll(); } finally { renderKeepScroll = false; }
				m.scrollTop = m.scrollHeight - fromBottom;
			});
			els.messages.appendChild(more);
		}
		const events = sessionEvents.get(s.id) || [];
		/** @type {Map<string, any>} tool cards drawn so far, so a delegate's calls nest under it */
		const cards = new Map();
		let nextEvent = 0;
		const drawEventsUpTo = (limit) => {
			while (nextEvent < events.length && events[nextEvent].at <= limit) {
				const ev = events[nextEvent++];
				if (ev.at >= first) { renderEvent(s, ev, cards); }
			}
		};
		for (let at = first; at < total; at++) {
			drawEventsUpTo(at);
			const m = s.messages[at];
			// The Auto run's model summary is a transcript entry like any other, so it survives
			// a tab switch and a reload — the record of which models ran is the whole point of
			// it, and a DOM node appended once does not survive either.
			if (m.kind === 'auto' && m.phases?.length) {
				appendAutoSummary(m.phases);
				continue;
			}
			if (m.page) {
				appendPageEl(m.page);
				continue;
			}
			if (m.kind === 'error') {
				appendNoticeEl(s, m, at);
				continue;
			}
			if (m.kind === 'info') {
				const said = appendInfoEl(m.content);
				if (said) { annotate(said, s, m, at); }
				continue;
			}
			const body = appendMessageEl(m.role, m.content, m.images);
			if (m.kind) { body.parentElement?.classList.add(m.kind === 'auto' ? 'info' : m.kind); }
			// Which transcript entry this bubble is, for "Edit and resend" (see beginPromptEdit).
			if (body.parentElement) { body.parentElement.dataset.index = String(at); }
			annotate(body, s, m, at);
			// A message delivered by another chat tab's agent (send_agent_message) — carries
			// no `kind` (it's a real, sendable turn, unlike an 'info'/'error' notice), so it
			// is marked distinctly here instead, mirroring the `.steering` class below.
			if (m.fromAgentSession) {
				body.parentElement?.classList.add('agent-message');
				addBadge(body.parentElement, 'From agent', true);
			}
			if (m.steering) {
				body.parentElement?.classList.add('steering');
				addBadge(body.parentElement, 'Steering');
			}
		}
		drawEventsUpTo(Infinity);
		if (toolCallsMode === 'hideSuccessful') {
			for (const el of [...els.messages.querySelectorAll(':scope > .tool')]) { settleToolCard(/** @type {HTMLElement} */ (el)); }
		} else {
			foldToolCards();
		}
		foldWork(s);
		renderChanges(s);
		// Re-attach the in-flight assistant bubble when switching back to a streaming tab.
		if (s.pending !== null) {
			activeAssistantBody = appendMessageEl('assistant', '');
			setStreamingMarkdown(activeAssistantBody, s.pending);
			activeAssistantBody.parentElement?.classList.add('streaming');
			if (s.pending === '') { activeAssistantBody.parentElement?.classList.add('awaiting'); }
		}
		// The strip belongs to whichever tab is on screen: start it for a live run, and drop
		// a strip left over from the tab we just switched away from.
		if (s.streaming) { startWorking(); } else { stopWorking(); }
		renderOpenPrompts();
		renderPlanBar(s);
		linkFiles();
		if (!keepScroll) { scrollToBottom(true); }
	}

	/** Why a reply ends where it does. */
	const CUT_TEXT = { stopped: 'Stopped here', error: 'Cut off by an error', closed: 'Cut off when the app closed' };

	/**
	 * Adds what goes with a message besides its text: what was attached to it, why it ends early,
	 * and the offer to continue the run that a notice says has ended.
	 * @param {HTMLElement} body
	 * @param {Session} s
	 * @param {Msg} m
	 * @param {number} at
	 */
	function annotate(body, s, m, at) {
		if (m.attachments && m.attachments.length) {
			const row = document.createElement('div');
			row.className = 'message-attachments';
			for (const a of m.attachments) {
				const chip = document.createElement('span');
				chip.className = 'context-chip';
				chip.innerHTML = `${icon('paperclip', 12)}<span class="chip-text">${escapeHtml(a.label || 'Attachment')}</span>`;
				row.appendChild(chip);
			}
			body.appendChild(row);
		}
		if (m.interrupted) {
			const note = document.createElement('div');
			note.className = 'message-cut';
			note.textContent = CUT_TEXT[m.interrupted] || CUT_TEXT.stopped;
			body.appendChild(note);
		}
		if (m.kind && body.parentElement) {
			body.parentElement.dataset.turn = m.id || '';
			if (at === offerAt(s)) { addNoticeActions(body.parentElement, s, m); }
		}
	}

	/**
	 * The notice that may offer Retry and Continue: the latest that reports how the last run ended
	 * badly, with nothing said since. -1 while a run is going.
	 * @param {Session} s
	 */
	function offerAt(s) {
		for (let i = s.streaming ? -1 : s.messages.length - 1; i >= 0 && s.messages[i].kind; i--) {
			if (!s.messages[i].local && (s.messages[i].kind === 'error' || s.messages[i].action === 'continue')) { return i; }
		}
		return -1;
	}

	/**
	 * @param {HTMLElement} wrap
	 * @param {Session} s
	 * @param {Msg} m
	 */
	function addNoticeActions(wrap, s, m) {
		let actions = /** @type {HTMLElement | null} */ (wrap.querySelector(':scope > .notice-actions'));
		if (!actions) {
			actions = document.createElement('div');
			actions.className = 'notice-actions';
			wrap.appendChild(actions);
		}
		const add = (/** @type {string} */ cls, /** @type {string} */ label, /** @type {string} */ title, /** @type {() => void} */ run) => {
			if (actions?.querySelector('.' + cls)) { return; }
			const button = document.createElement('button');
			button.type = 'button';
			button.className = cls;
			button.textContent = label;
			button.title = title;
			button.addEventListener('click', run);
			actions?.prepend(button);
		};
		if (m.kind === 'error' && lastUserTurn(s) >= 0) {
			add('notice-retry', 'Retry', 'Send the last message again', () => retryLastTurn(s));
		}
		if (m.action === 'continue') {
			add('notice-continue', 'Continue', 'Carry on from where the run ended', () => continueRun(s));
		}
	}

	/** Shows the offers of a run that has just ended, on the notice it left. @param {Session} s */
	function offerAfterRun(s) {
		const at = offerAt(s);
		const m = at >= 0 ? s.messages[at] : undefined;
		const wrap = m && m.id ? /** @type {HTMLElement | null} */ (els.messages.querySelector(`[data-turn="${CSS.escape(m.id)}"]`)) : null;
		if (m && wrap) { addNoticeActions(wrap, s, m); }
	}

	/** Carries on with the task whose run was cut short. @param {Session} s */
	function continueRun(s) {
		if (s.streaming) { return; }
		sendText('Continue where you left off.', { mode: s.mode, detached: true }, s);
	}

	/**
	 * Marks a message with where it came from, as the first child of its body.
	 * @param {HTMLElement | null} wrap
	 * @param {string} text
	 * @param {boolean} [agent]
	 */
	function addBadge(wrap, text, agent = false) {
		const body = wrap && wrap.querySelector(':scope > .body');
		if (!body) { return; }
		const badge = document.createElement('span');
		badge.className = agent ? 'msg-badge agent' : 'msg-badge';
		badge.textContent = text;
		body.insertBefore(badge, body.firstChild);
	}

	/**
	 * Draws one recorded transcript event (see `sessionEvents`).
	 * @param {Session} s
	 * @param {any} ev
	 * @param {Map<string, any>} cards
	 */
	function renderEvent(s, ev, cards) {
		if (ev.kind === 'phase') {
			appendPhaseHeader(ev.label, ev.provider, ev.model, ev.source);
		} else if (ev.kind === 'run' || ev.kind === 'changes') {
			// Drawn by foldWork and renderChanges, which need to know where the run ended.
			const mark = document.createElement('span');
			mark.className = 'run-mark';
			mark.hidden = true;
			runMarks.set(mark, ev);
			els.messages.appendChild(mark);
		} else if (ev.kind === 'node') {
			// Cards still waiting on an answer are redrawn by `prompts.reattach`; only the
			// settled ones (and edit bars) are kept as nodes.
			if (!ev.node.classList.contains('prompt-open')) { els.messages.appendChild(ev.node); }
		} else if (ev.kind === 'tool') {
			const parent = ev.parentCallId ? cards.get(ev.parentCallId) : undefined;
			const t = appendToolEl(ev.name, ev.args, parent ? childrenContainer(parent) : undefined);
			cards.set(ev.id, t);
			if (ev.running && s.streaming) {
				toolEls.set(toolKey(s.id, ev.id), t);
			} else if (ev.running) {
				// The run ended without this call reporting back.
				ev.running = false;
				ev.stopped = true;
			}
			if (ev.stopped) { markToolStopped(t); } else if (!ev.running) { finishToolCard(t, ev); }
		}
	}

	/** Marks a card whose run ended before the call reported back. */
	function markToolStopped(t) {
		t.wrap.classList.remove('running');
		t.summary.textContent = 'stopped';
	}

	/** The recorded event behind each hidden marker `renderEvent` leaves. @type {WeakMap<Element, any>} */
	const runMarks = new WeakMap();

	/** Longest tool output drawn in full; beyond it the middle is cut (Copy still has it all). */
	const TOOL_OUT_MAX = 4000;
	/** @param {string} text */
	function clipToolOutput(text) {
		if (text.length <= TOOL_OUT_MAX) { return text; }
		const head = text.slice(0, 2800);
		const tail = text.slice(-1000);
		return `${head}\n… ${text.length - head.length - tail.length} more chars omitted …\n${tail}`;
	}

	/** Whether a finished call is an edit whose row shows what changed. @param {any} ev */
	function isEditRow(ev) {
		return !ev.isError && typeof ev.diff === 'string' && ev.diff !== '';
	}

	/**
	 * "+12 -3" for a changed file, as two coloured numbers.
	 * @param {number} added
	 * @param {number} removed
	 */
	function lineCounts(added, removed) {
		const box = document.createElement('span');
		box.className = 'line-counts';
		box.innerHTML = `<span class="count-add">+${Number(added) || 0}</span> <span class="count-del">-${Number(removed) || 0}</span>`;
		return box;
	}

	/**
	 * Fills a card from a finished tool event.
	 * @param {ToolCard} t
	 * @param {any} ev
	 */
	function finishToolCard(t, ev) {
		const full = String(ev.result ?? '');
		const edit = isEditRow(ev);
		t.wrap.classList.remove('running');
		t.wrap.classList.toggle('tool-error', !!ev.isError);
		t.wrap.classList.toggle('tool-edit', edit);
		if (edit) {
			t.summary.replaceChildren(lineCounts(ev.added, ev.removed));
			t.out.replaceWith(StormPrompts.previewView(ev.diff, { language: 'diff', className: 'tool-diff' }));
			t.wrap.classList.add('has-output');
			return;
		}
		t.out.textContent = clipToolOutput(full);
		t.summary.textContent = StormToolGroups.result(ev.name, full, !!ev.isError);
		t.wrap.classList.toggle('has-output', !!full.trim());
		// Failures stay open: an error the user has to click to discover is a bug report waiting to happen.
		t.details.open = !!ev.isError;
		if (!full || t.details.querySelector(':scope > .tool-out-bar')) { return; }
		const bar = document.createElement('div');
		bar.className = 'tool-out-bar';
		const copy = document.createElement('button');
		copy.type = 'button';
		copy.className = 'tool-copy';
		copy.textContent = 'Copy';
		copy.setAttribute('aria-label', 'Copy tool output');
		copy.addEventListener('click', async () => {
			const ok = await copyToClipboard(full);
			copy.textContent = ok ? 'Copied' : 'Copy failed';
			setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
		});
		const expand = document.createElement('button');
		expand.type = 'button';
		expand.className = 'tool-expand';
		expand.textContent = 'Expand';
		expand.setAttribute('aria-expanded', 'false');
		expand.addEventListener('click', () => {
			const on = t.out.classList.toggle('expanded');
			expand.textContent = on ? 'Collapse' : 'Expand';
			expand.setAttribute('aria-expanded', String(on));
		});
		bar.append(copy, expand);
		t.details.appendChild(bar);
	}

	/**
	 * Draws "Changed 3 files, +86 -12" for every run that changed files, where that run ended: a
	 * row per file that opens its diff, and, on the latest run while the host can still take it
	 * back, Undo. The host keeps what to restore, so Undo is still there after a restart.
	 * @param {Session} s
	 */
	function renderChanges(s) {
		els.messages.querySelectorAll('.changes-card').forEach(n => n.remove());
		const recorded = (sessionEvents.get(s.id) || []).filter(ev => ev.kind === 'changes');
		if (s.undo && s.undo.files.length && !recorded.some(ev => ev.runId === s.undo?.runId)) {
			// Known to be undoable, but its record is gone (the saved state was cleared).
			els.messages.appendChild(changesCard(s, { runId: s.undo.runId, files: s.undo.files.map(path => ({ path: path.replace(/ \(new\)$/, ''), created: / \(new\)$/.test(path) })) }));
		}
		for (const mark of els.messages.querySelectorAll('.run-mark')) {
			const ev = runMarks.get(mark);
			if (ev?.kind === 'changes') { mark.after(changesCard(s, ev)); }
		}
	}

	/**
	 * @param {Session} s
	 * @param {{ runId: string, undone?: boolean, files: { path: string, created?: boolean, added?: number, removed?: number }[] }} ev
	 */
	function changesCard(s, ev) {
		const undoable = !!s.undo && s.undo.runId === ev.runId && s.undo.files.length > 0;
		const card = document.createElement('div');
		card.className = 'changes-card' + (undoable ? ' undo-bar' : '');
		const head = document.createElement('div');
		head.className = 'changes-head';
		const title = document.createElement('span');
		title.className = 'changes-title';
		title.textContent = `${ev.undone ? 'Undone: changes to' : 'Changed'} ${ev.files.length} file${ev.files.length === 1 ? '' : 's'}`;
		head.appendChild(title);
		const counted = ev.files.every(f => typeof f.added === 'number');
		if (counted && !ev.undone) {
			head.appendChild(lineCounts(ev.files.reduce((n, f) => n + (f.added || 0), 0), ev.files.reduce((n, f) => n + (f.removed || 0), 0)));
		}
		const actions = document.createElement('span');
		actions.className = 'changes-actions';
		if (undoable && s.undo) {
			const undo = s.undo;
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'quiet-button';
			button.textContent = 'Undo';
			button.title = 'Put these files back as they were before this run. Changes made by commands it ran are not tracked.';
			button.addEventListener('click', () => {
				button.disabled = true;
				button.textContent = 'Undoing…';
				vscode.postMessage({ type: 'undoRun', sessionId: s.id, runId: undo.runId });
			});
			actions.appendChild(button);
		}
		// Inside the desktop shell the chat is a frame; the shell owns the Changes view.
		if (window.parent !== window && !ev.undone) {
			const review = document.createElement('button');
			review.type = 'button';
			review.className = 'quiet-button';
			review.textContent = 'Review changes';
			review.title = 'See what changed, then stage, commit and push';
			review.addEventListener('click', () => openChanges(ev.files.map(f => f.path)));
			actions.appendChild(review);
		}
		head.appendChild(actions);
		card.appendChild(head);
		if (ev.undone) { return card; }
		const SHOWN = 8;
		const list = document.createElement('ul');
		list.className = 'changes-files';
		const row = f => {
			const li = document.createElement('li');
			const open = document.createElement('button');
			open.type = 'button';
			open.className = 'changes-file';
			const name = document.createElement('span');
			name.className = 'changes-path';
			// The folder part gives way first in a narrow window, so the file's own name stays.
			const cut = f.path.lastIndexOf('/') + 1;
			const dir = document.createElement('span');
			dir.className = 'changes-dir';
			dir.textContent = f.path.slice(0, cut);
			const base = document.createElement('span');
			base.className = 'changes-base';
			base.textContent = f.path.slice(cut);
			name.append(dir, base);
			open.append(name);
			if (f.created) {
				const tag = document.createElement('span');
				tag.className = 'changes-new';
				tag.textContent = 'new';
				open.append(tag);
			}
			if (typeof f.added === 'number') { open.append(lineCounts(f.added, f.removed || 0)); }
			open.title = `Show what changed in ${f.path}`;
			open.addEventListener('click', () => openFileRef(f.path, undefined, true));
			open.dataset.path = f.path;
			li.appendChild(open);
			return li;
		};
		for (const f of ev.files.slice(0, SHOWN)) { list.appendChild(row(f)); }
		if (ev.files.length > SHOWN) {
			const li = document.createElement('li');
			const more = document.createElement('button');
			more.type = 'button';
			more.className = 'changes-file changes-more';
			more.textContent = `${ev.files.length - SHOWN} more`;
			more.addEventListener('click', () => { li.replaceWith(...ev.files.slice(SHOWN).map(row)); });
			li.appendChild(more);
			list.appendChild(li);
		}
		card.appendChild(list);
		return card;
	}

	/** Opens the shell's Changes view on these files. @param {string[]} files */
	function openChanges(files) {
		window.parent.postMessage({ mj: 'openChanges', files }, location.origin);
	}

	// ---- Files named in the chat ----------------------------------------------------
	// `src/client.ts:42` in an answer, a file link, the path on a tool row: a link once the host
	// has said that the file is in the project. Click opens its diff when this chat changed it,
	// the user's editor otherwise; right-click, or the menu key, offers both and its folder.

	/** What the host has said about each path in each chat: its name in the project, or '' for not a file. @type {Map<string, string>} */
	const knownFiles = new Map();
	const fileKey = path => (cur()?.id || '') + SEP + path;

	/** Asks about the paths on screen that have not been looked up, and links the ones that have. */
	function linkFiles() {
		const s = cur();
		if (!s || SETTINGS_ONLY) { return; }
		/** @type {Set<string>} */
		const ask = new Set();
		/** @param {HTMLElement} el @param {string} path @param {number} [line] */
		const consider = (el, path, line) => {
			const known = knownFiles.get(fileKey(path));
			if (known === undefined) { ask.add(path); return; }
			if (!known || el.classList.contains('file-link')) { return; }
			el.classList.add('file-link');
			el.dataset.path = known;
			if (line) { el.dataset.line = String(line); }
			el.tabIndex = 0;
			el.setAttribute('role', 'link');
			el.title = `Open ${known}${line ? ` at line ${line}` : ''}`;
		};
		for (const el of /** @type {NodeListOf<HTMLElement>} */ (els.messages.querySelectorAll('.message.assistant:not(.streaming) .body code:not(pre code):not(.file-link)'))) {
			const target = StormMarkdown.fileTarget(el.textContent || '');
			if (target) { consider(el, target.path, target.line); }
		}
		for (const el of /** @type {NodeListOf<HTMLElement>} */ (els.messages.querySelectorAll('.file-ref:not(.file-link)'))) {
			if (el.dataset.path && !el.closest('.streaming')) { consider(el, el.dataset.path, Number(el.dataset.line) || undefined); }
		}
		if (ask.size) {
			const paths = [...ask].slice(0, 200);
			// Unknown until answered; marked now so the same question is not asked on every redraw.
			for (const path of paths) { knownFiles.set(fileKey(path), ''); }
			vscode.postMessage({ type: 'fileRefs', sessionId: s.id, paths });
		}
	}

	/** Files this chat's runs changed, by path. @param {Session} s */
	function changedPaths(s) {
		return new Set((sessionEvents.get(s.id) || []).filter(ev => ev.kind === 'changes' && !ev.undone).flatMap(ev => ev.files.map(f => f.path)));
	}

	/**
	 * `path`, then the other files of the last run that changed it: the Changes view selects the
	 * first and lists them all as "This run", so opening one file does not hide the rest.
	 * @param {Session} s @param {string} path
	 */
	function runOf(s, path) {
		const run = (sessionEvents.get(s.id) || []).filter(ev => ev.kind === 'changes' && !ev.undone && ev.files.some(f => f.path === path)).pop();
		return [path, ...(run ? run.files.map(f => f.path).filter(p => p !== path) : [])];
	}

	/**
	 * @param {string} path
	 * @param {number} [line]
	 * @param {boolean} [diff] the diff is wanted, whatever is known about the file
	 */
	function openFileRef(path, line, diff = false) {
		const s = cur();
		if (!s) { return; }
		if (window.parent !== window && (diff || changedPaths(s).has(path))) { openChanges(runOf(s, path)); return; }
		vscode.postMessage({ type: 'openFile', sessionId: s.id, path, line, where: 'editor' });
	}

	/** @param {HTMLElement} el @param {any} anchor */
	function openFileMenu(el, anchor) {
		const s = cur();
		const path = el.dataset.path || '';
		const menu = /** @type {any} */ (window).StormMenu;
		if (!s || !menu || !path) { return false; }
		const line = Number(el.dataset.line) || undefined;
		const items = [];
		if (window.parent !== window && changedPaths(s).has(path)) { items.push({ label: 'Show changes', onSelect: () => openChanges(runOf(s, path)) }); }
		items.push({ label: line ? `Open in editor at line ${line}` : 'Open in editor', onSelect: () => vscode.postMessage({ type: 'openFile', sessionId: s.id, path, line, where: 'editor' }) });
		items.push({ label: 'Show in folder', onSelect: () => vscode.postMessage({ type: 'openFile', sessionId: s.id, path, where: 'folder' }) });
		items.push({ label: 'Copy path', onSelect: () => { void copyToClipboard(path); } });
		menu.open({ anchor, placement: anchor instanceof Element ? 'bottom-start' : 'point', items, minWidth: 200, ariaLabel: path });
		return true;
	}

	/** @param {Event} e @returns {HTMLElement | null} */
	const fileLinkOf = e => e.target instanceof Element ? /** @type {HTMLElement | null} */ (e.target.closest('.file-link, .changes-file[data-path]')) : null;
	els.messages.addEventListener('click', e => {
		const el = fileLinkOf(e);
		if (!el || !el.classList.contains('file-link')) { return; }
		// On a tool row the path sits in the row's own summary, which would open or close too.
		e.preventDefault();
		e.stopPropagation();
		openFileRef(el.dataset.path || '', Number(el.dataset.line) || undefined);
	});
	els.messages.addEventListener('keydown', e => {
		const el = fileLinkOf(e);
		if (!el) { return; }
		if ((e.key === 'Enter' || e.key === ' ') && el.classList.contains('file-link')) { e.preventDefault(); openFileRef(el.dataset.path || '', Number(el.dataset.line) || undefined); }
		if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); openFileMenu(el, el); }
	});
	// Before the shell's own message menu (shell/frame.js listens on the document).
	els.messages.addEventListener('contextmenu', e => {
		const el = fileLinkOf(e);
		if (el && openFileMenu(el, { x: e.clientX, y: e.clientY })) { e.preventDefault(); e.stopPropagation(); }
	});

	/**
	 * A page the agent wrote (`show_page`), shown in the transcript. The frame is sealed: no
	 * scripts, no origin of its own, no network, no way to reach this document (the host
	 * serves it with the policy in host/pages.ts, and the empty `sandbox` here says the same:
	 * an empty value grants nothing). It is loaded by id from
	 * the app's own page route; the HTML never passes through this script. Outside the
	 * desktop shell there is no such route, so only the title is shown.
	 * @param {{ id: string, title: string }} page
	 */
	function appendPageEl(page) {
		els.messages.querySelector('.empty')?.remove();
		els.messages.classList.remove('is-empty');
		const wrap = document.createElement('div');
		wrap.className = 'message page';
		const head = document.createElement('div');
		head.className = 'page-head';
		const title = document.createElement('span');
		title.className = 'page-title';
		title.textContent = String(page.title || 'Page');
		head.appendChild(title);
		wrap.appendChild(head);
		const base = pageBase();
		if (base && /^[0-9a-f]{16}$/.test(String(page.id))) {
			const frame = document.createElement('iframe');
			frame.className = 'page-frame';
			frame.setAttribute('sandbox', '');
			frame.setAttribute('referrerpolicy', 'no-referrer');
			frame.setAttribute('loading', 'lazy');
			frame.title = String(page.title || 'Page');
			frame.src = base + page.id;
			const grow = document.createElement('button');
			grow.type = 'button';
			grow.className = 'page-grow';
			grow.textContent = 'Larger';
			grow.addEventListener('click', () => {
				const tall = wrap.classList.toggle('tall');
				grow.textContent = tall ? 'Smaller' : 'Larger';
			});
			head.appendChild(grow);
			wrap.appendChild(frame);
		}
		addToTranscript(wrap);
		return wrap;
	}

	/** The app's page route, or '' when this view is not inside the desktop shell. */
	function pageBase() {
		const hero = /** @type {any} */ (window).__STORM_HERO_URI__;
		const cut = typeof hero === 'string' ? hero.lastIndexOf('/shell/') : -1;
		return window.parent !== window && cut > 0 ? hero.slice(0, cut) + '/page/' : '';
	}

	function appendMessageEl(role, content, images) {
		// The first real message replaces the empty-state hero.
		els.messages.querySelector('.empty')?.remove();
		els.messages.classList.remove('is-empty');
		const wrap = document.createElement('div');
		wrap.className = `message ${role}`;
		const roleEl = document.createElement('div');
		roleEl.className = 'role';
		roleEl.textContent = role === 'user' ? 'You' : 'Assistant';
		const body = document.createElement('div');
		body.className = 'body';
		if (role === 'user') {
			// What the user typed is shown as typed, not read as markdown.
			body.innerHTML = StormMarkdown.renderPlain(content);
			body.dataset.raw = content;
		} else {
			setBodyMarkdown(body, content);
		}
		if (images && images.length) {
			const gallery = document.createElement('div');
			gallery.className = 'message-images';
			images.forEach((img, n) => {
				const el = document.createElement('img');
				el.src = `data:${img.mimeType};base64,${img.data}`;
				el.alt = `Attached image ${n + 1}`;
				el.tabIndex = 0;
				el.setAttribute('role', 'button');
				const open = () => openImageViewer(el.src, el.alt);
				el.addEventListener('click', open);
				el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
				gallery.appendChild(el);
			});
			body.insertBefore(gallery, body.firstChild);
		}
		enhanceCodeBlocks(body);
		wrap.appendChild(roleEl);
		wrap.appendChild(body);
		addToTranscript(wrap);
		return body;
	}

	/**
	 * Adds an element at the end of the transcript. The working strip stays below it by its flex
	 * order, not by being moved, and only something new plays the entrance: rebuilding the
	 * transcript, or something leaving it, makes nothing already read fade in again.
	 * @param {HTMLElement} el
	 * @param {Element | null} [before]
	 */
	function addToTranscript(el, before = null) {
		if (!rebuilding) {
			el.classList.add('enter');
			el.addEventListener('animationend', e => { if (e.target === el) { el.classList.remove('enter'); } });
		}
		els.messages.insertBefore(el, before);
	}

	/** The host's token count for a finished run: small print, so it goes inside the folded work. @param {string} text */
	function isRunLedger(text) {
		return /^Run finished in .+ estimated input tokens /.test(text);
	}

	/**
	 * An information line in the transcript.
	 * @param {string} content
	 * @param {Element | null} [before]
	 */
	function appendInfoEl(content, before = null) {
		// Said by the "Changed files" card, with the counts and the Undo button themselves.
		if (/^This run changed \d+ file\(s\): .* \/undo to restore them/s.test(content)) { return null; }
		const wrap = document.createElement('div');
		wrap.className = 'message assistant info' + (isRunLedger(content) ? ' run-ledger' : '');
		const body = document.createElement('div');
		body.className = 'body';
		setBodyMarkdown(body, content);
		wrap.appendChild(body);
		els.messages.querySelector('.empty')?.remove();
		els.messages.classList.remove('is-empty');
		addToTranscript(wrap, before);
		return body;
	}
	/**
	 * Shows an attached image enlarged in a modal dialog (Esc or a click closes it).
	 * @param {string} src
	 * @param {string} alt
	 */
	function openImageViewer(src, alt) {
		const dialog = /** @type {HTMLDialogElement} */ (document.createElement('dialog'));
		dialog.className = 'image-viewer';
		dialog.setAttribute('aria-label', alt);
		dialog.style.cssText = 'padding:0;border:0;background:transparent;max-width:92vw;max-height:92vh;overflow:visible';
		const big = document.createElement('img');
		big.src = src;
		big.alt = alt;
		big.style.cssText = 'display:block;max-width:92vw;max-height:92vh;object-fit:contain;cursor:zoom-out';
		dialog.appendChild(big);
		dialog.addEventListener('click', () => dialog.close());
		dialog.addEventListener('close', () => dialog.remove());
		document.body.appendChild(dialog);
		dialog.showModal();
	}

	/**
	 * An error notice: plain text (never markdown) with Retry and Open settings where they apply.
	 * @param {Session} s
	 * @param {Msg} m
	 * @param {number} at
	 * @param {Element | null} [before]
	 */
	function appendNoticeEl(s, m, at, before) {
		els.messages.querySelector('.empty')?.remove();
		els.messages.classList.remove('is-empty');
		const wrap = document.createElement('div');
		wrap.className = 'message assistant error';
		const roleEl = document.createElement('div');
		roleEl.className = 'role';
		roleEl.textContent = 'Error';
		const body = document.createElement('div');
		body.className = 'body';
		body.textContent = m.content;
		body.dataset.raw = m.content;
		wrap.append(roleEl, body);
		wrap.dataset.turn = m.id || '';
		const wantsKey = /api key|sign in|signed in|credential|no key|provider key|unauthori[sz]ed|40[13]/i.test(m.content);
		const swap = m.switchModel;
		if (at === offerAt(s)) { addNoticeActions(wrap, s, m); }
		if (wantsKey || swap) {
			const actions = wrap.querySelector(':scope > .notice-actions') || document.createElement('div');
			actions.className = 'notice-actions';
			if (swap) {
				const change = document.createElement('button');
				change.type = 'button';
				change.className = 'notice-switch';
				change.textContent = `Switch to ${shortModel(swap.model)}`;
				change.title = swap.model;
				change.addEventListener('click', () => {
					chooseModel(swap.provider, swap.model);
					change.remove();
					showNotice(`Now using ${swap.model}. Send the message again to continue.`, false);
				});
				actions.appendChild(change);
			}
			if (wantsKey) {
				const settings = document.createElement('button');
				settings.type = 'button';
				settings.className = 'notice-settings';
				settings.textContent = 'Open settings';
				settings.addEventListener('click', () => {
					if (SETTINGS_ONLY) { els.settingsPanel.classList.remove('hidden'); renderSettings(); }
					else { vscode.postMessage({ type: 'requestOpenSettings' }); }
				});
				actions.appendChild(settings);
			}
			wrap.appendChild(actions);
		}
		addToTranscript(wrap, before);
		return wrap;
	}

	/** Index of the session's last real user turn, or -1. @param {Session} s */
	function lastUserTurn(s) {
		for (let i = s.messages.length - 1; i >= 0; i--) {
			const m = s.messages[i];
			if (m.role === 'user' && !m.kind && !m.fromAgentSession && !m.steering) { return i; }
		}
		return -1;
	}

	/**
	 * Sends the last user turn again (an error ended the run), with what was attached to it. The
	 * failed attempt is cut out of the transcript first when the host allows editing that turn.
	 * @param {Session} s
	 */
	function retryLastTurn(s) {
		const at = lastUserTurn(s);
		if (at < 0 || s.streaming) { return; }
		const m = s.messages[at];
		els.messages.querySelectorAll('.notice-actions').forEach(n => n.remove());
		sendText(m.content, {
			detached: true, images: m.images, keptLabels: m.attachments,
			editTurnId: s.id === activeSessionId && canEditPrompt(at) ? m.id : undefined,
		}, s);
	}

	/** A long path without its middle, so that the file's name is never the part cut off. @param {string} path */
	function shortPath(path) {
		const parts = path.split('/');
		return path.length <= 72 || parts.length < 4 ? path : `${parts[0]}/…/${parts.slice(-2).join('/')}`;
	}

	/**
	 * Renders a tool call as one row: icon, what it did, a muted result, and a chevron when there
	 * is output to open. `container`, when given, is a sub-agent's `.tool-children` group (see
	 * `childrenContainer`) rather than the top-level transcript, so a delegate's own tool activity
	 * nests under its `spawn_subagent` row.
	 * @returns {ToolCard}
	 */
	function appendToolEl(name, args, container) {
		const wrap = document.createElement('div');
		wrap.className = 'tool running';
		wrap.dataset.tool = String(name);
		const details = document.createElement('details');
		const head = document.createElement('summary');
		head.className = 'tool-head';
		head.innerHTML = icon(/** @type {keyof typeof ICONS} */ (StormToolGroups.icon(name)), 14);
		const label = document.createElement('span');
		label.className = 'tool-label';
		const what = StormToolGroups.target(name, args);
		if (what.path) {
			const file = document.createElement('span');
			file.className = 'file-ref';
			file.dataset.path = what.path;
			if (what.line) { file.dataset.line = String(what.line); }
			file.textContent = shortPath(what.text);
			label.append(what.verb + ' ', file);
		} else if (name === 'run_command' || name === 'Bash') {
			const command = document.createElement('span');
			command.className = 'tool-cmd';
			command.textContent = what.text;
			label.append(what.verb + ' ', command);
		} else {
			label.textContent = StormToolGroups.label(name, args);
		}
		label.title = StormToolGroups.label(name, args);
		const summary = document.createElement('span');
		summary.className = 'tool-result';
		summary.textContent = 'running…';
		// A tool call is the longest wait in a run, so it gets an animated mark too. An <svg> holds
		// no text, so summary.textContent stays exactly 'running…', which the stop path compares.
		const mark = document.createElement('span');
		mark.className = 'tool-glyph';
		mark.setAttribute('aria-hidden', 'true');
		mark.innerHTML = pickToolGlyph();
		summary.insertBefore(mark, summary.firstChild);
		// The space is not drawn; it keeps the two apart when the row is read out.
		head.append(label, ' ', summary);
		// Nothing to open until there is output (or a delegate's own calls).
		head.addEventListener('click', e => { if (!wrap.classList.contains('has-output')) { e.preventDefault(); } });
		const out = document.createElement('pre');
		out.className = 'tool-out';
		details.append(head, out);
		wrap.appendChild(details);
		if (container) { container.appendChild(wrap); } else { addToTranscript(wrap); }
		scrollToBottom();
		return { wrap, out, details, summary, children: null };
	}

	/**
	 * Lazily creates (and caches on `parent`) the nested-activity group a delegated
	 * sub-agent's own tool cards render into, so several of them visually collect under one
	 * `spawn_subagent` card rather than each getting its own container element.
	 */
	function childrenContainer(parent) {
		if (!parent.children) {
			parent.children = document.createElement('div');
			parent.children.className = 'tool-children';
			parent.wrap.appendChild(parent.children);
		}
		return parent.children;
	}
	/**
	 * Whether a finished card may be folded into a group or hidden. A running card is the
	 * thing the user is waiting on and a failed one is the thing they need to see, so neither
	 * ever is, and nor is a delegate's card while anything nested in it is running or failed.
	 * @param {Element} el
	 */
	function isFoldableTool(el) {
		return el.classList.contains('tool')
			&& !el.classList.contains('running')
			&& !el.classList.contains('tool-error')
			// An edit is what the user came for: its row, with its counts, stays in view.
			&& !el.classList.contains('tool-edit')
			&& !el.querySelector('.tool.running, .tool.tool-error');
	}

	/**
	 * Applies `stormcoder.chat.toolCalls` to a card that just finished: `hideSuccessful`
	 * removes it when nothing in it failed, `grouped` folds it with its neighbours.
	 * @param {HTMLElement} wrap
	 */
	function settleToolCard(wrap) {
		if (toolCallsMode === 'hideSuccessful') {
			if (isFoldableTool(wrap)) { wrap.remove(); }
			return;
		}
		foldToolCards();
	}

	/**
	 * Folds each run of consecutive finished, successful top-level tool cards into one
	 * collapsed group with a one-line summary ("Read 4 files, ran 2 commands"), once the run
	 * has `StormToolGroups.MIN_GROUP` cards. A group already on screen takes in the cards that
	 * finish next to it and keeps its open or closed state. Anything else in the transcript
	 * (a message, a running or failed card, an approval) ends a run.
	 */
	function foldToolCards() {
		if (toolCallsMode !== 'grouped' || typeof StormToolGroups === 'undefined') { return; }
		/** @type {HTMLElement[]} */
		let run = [];
		const flush = () => {
			const members = run;
			run = [];
			/** @type {HTMLElement[]} */
			const cards = [];
			for (const el of members) {
				if (el.classList.contains('tool-group')) {
					const inner = el.querySelector(':scope > .tool-group-body');
					cards.push(.../** @type {HTMLElement[]} */ (Array.from(inner ? inner.children : [])));
				} else {
					cards.push(el);
				}
			}
			const loose = members.some(el => !el.classList.contains('tool-group'));
			if (!loose || cards.length < StormToolGroups.MIN_GROUP) { return; }
			const existing = members.find(el => el.classList.contains('tool-group'));
			const group = existing || document.createElement('details');
			if (!existing) {
				group.className = 'tool-group';
				const head = document.createElement('summary');
				head.className = 'tool-summary tool-group-summary';
				const inner = document.createElement('div');
				inner.className = 'tool-group-body';
				group.appendChild(head);
				group.appendChild(inner);
			}
			els.messages.insertBefore(group, members[0]);
			const body = /** @type {HTMLElement} */ (group.querySelector(':scope > .tool-group-body'));
			for (const card of cards) { body.appendChild(card); }
			for (const el of members) {
				if (el !== group && el.classList.contains('tool-group')) { el.remove(); }
			}
			const summary = /** @type {HTMLElement} */ (group.querySelector(':scope > .tool-group-summary'));
			summary.textContent = StormToolGroups.summarize(cards.map(c => c.dataset.tool || ''));
		};
		for (const el of /** @type {HTMLElement[]} */ (Array.from(els.messages.children))) {
			if (el.classList.contains('tool-group') || isFoldableTool(el)) {
				run.push(el);
			} else {
				flush();
			}
		}
		flush();
	}

	/**
	 * Folds what each finished run did, from the prompt to its answer, into one line ("Worked for
	 * 2m 14s, 18 steps") that opens again, so the answer stands next to the question. Failed calls,
	 * errors, notices of something that did not work, pages and approvals still open stay in view below it. A run that ended without an
	 * answer is left as it is: there the work is all there is to read. So is everything when the
	 * user asked to see every call (`toolCalls: all`).
	 * @param {Session} s
	 */
	function foldWork(s) {
		if (toolCallsMode === 'all') { return; }
		/** @type {HTMLElement[]} */
		let segment = [];
		const isPrompt = el => el.classList.contains('message') && el.classList.contains('user')
			&& !el.classList.contains('steering') && !el.classList.contains('agent-message');
		const isAnswer = el => el.classList.contains('assistant') && !el.classList.contains('info')
			&& !el.classList.contains('error') && !el.classList.contains('page');
		const isStep = el => el.matches('.tool, .tool-group');
		// A step that is tried again is not news once the run has got past it.
		const isTrouble = el => el.matches('.message.info') && /\b(?:could not|failed|unavailable|refused)\b/i.test(el.textContent || '') && !/retrying/i.test(el.textContent || '');
		const flush = () => {
			const els_ = segment;
			segment = [];
			if (els_.some(el => el.classList.contains('work-fold'))) { return; }
			let answer = els_.length - 1;
			while (answer >= 0 && !isAnswer(els_[answer])) { answer--; }
			// Work after the last words means they were not the answer (a stopped run).
			if (answer < 1 || els_.slice(answer + 1).some(isStep)) { return; }
			// A reviewer's verdict comes with the answer it is about, not in place of it.
			const phase = els_.slice(0, answer).map(el => el.classList.contains('auto-phase')).lastIndexOf(true);
			if (phase > 0 && !els_.slice(phase, answer).some(isStep)) {
				let before = phase - 1;
				while (before > 0 && !isAnswer(els_[before]) && !isStep(els_[before])) { before--; }
				if (before > 0 && isAnswer(els_[before])) { answer = before; }
			}
			const work = els_.slice(0, answer);
			const steps = work.reduce((n, el) => n + (el.classList.contains('tool') ? 1 : 0) + (el.classList.contains('tool-group') ? el.querySelectorAll(':scope > .tool-group-body > .tool').length : 0), 0);
			const inside = work.filter(el => !el.matches('.tool-error, .message.error, .message.page, .prompt-open, .run-mark') && !isTrouble(el));
			if (!steps || inside.length < 2) { return; }
			const run = els_.map(el => runMarks.get(el)).find(ev => ev?.kind === 'run');
			const failed = work.filter(el => el.classList.contains('tool-error'));
			const fold = document.createElement('details');
			fold.className = 'work-fold';
			const head = document.createElement('summary');
			head.className = 'tool-summary work-summary';
			head.textContent = StormToolGroups.workSummary(steps, run?.ms, failed.length);
			const body = document.createElement('div');
			body.className = 'work-body';
			fold.append(head, body);
			els.messages.insertBefore(fold, els_[0]);
			body.append(...inside, ...els_.filter(el => el.classList.contains('run-ledger')));
			// Shut, like every other row: the answer says how it was dealt with.
			for (const el of failed) { const d = el.querySelector('details'); if (d) { d.open = false; } }
		};
		for (const el of /** @type {HTMLElement[]} */ (Array.from(els.messages.children))) {
			if (el === workingEl || el.classList.contains('changes-card')) { continue; }
			if (isPrompt(el)) { flush(); } else if (!el.classList.contains('show-earlier')) { segment.push(el); }
		}
		// The last run is only folded once it is over.
		if (!s.streaming) { flush(); }
	}

	/**
	 * After a finished plan: build it, or say what to change. A reply that is not a plan (a
	 * question back, a greeting) gets no bar.
	 * @param {Session} s
	 */
	function renderPlanBar(s) {
		els.messages.querySelector('.plan-bar')?.remove();
		if (s.streaming || s.mode !== 'plan' || (s.runMode && s.runMode !== 'plan') || s.queue.length) { return; }
		const last = s.messages.filter(m => m.kind !== 'info' && m.kind !== 'auto').at(-1);
		if (!last || last.role !== 'assistant' || last.kind || !looksLikePlan(last.content)) { return; }
		const bar = document.createElement('div');
		bar.className = 'plan-bar';
		const build = document.createElement('button');
		build.type = 'button';
		build.className = 'plan-build';
		build.textContent = 'Start building';
		build.title = 'Switch to Agent and carry out this plan';
		build.addEventListener('click', () => {
			if (s.streaming) { return; }
			bar.remove();
			if (!isAuto()) { ensureAgentModel(); }
			setMode('agent');
			sendText('Go ahead and build this plan.', { mode: 'agent' }, s);
		});
		const change = document.createElement('button');
		change.type = 'button';
		change.className = 'quiet-button';
		change.textContent = 'Change the plan';
		change.addEventListener('click', () => {
			bar.remove();
			els.input.placeholder = 'What should change in the plan?';
			els.input.focus({ preventScroll: true });
		});
		bar.append(build, change);
		addToTranscript(bar);
	}

	/** Whether a Plan reply lays out steps, rather than asking something or saying hello. @param {string} text */
	function looksLikePlan(text) {
		const answer = text.replace(/\*Thinking…\*[\s\S]*?\n\n---\n\n/g, '');
		const steps = (answer.match(/^\s*(?:\d+[.)]|[-*+])\s+\S/gm) || []).length;
		return steps >= 2 && !/\?\s*$/.test(answer.trim());
	}

	/**
	 * Whether the transcript follows new output. Every token, tool card and notice used to scroll
	 * to the bottom unconditionally, so scrolling up to re-read something mid-run was undone by
	 * the next token. Now output follows only while the reader is at the bottom; scrolling away
	 * stops it, scrolling back (or "Jump to latest") resumes it.
	 */
	let followOutput = true;
	/** Distance from the bottom, in px, that still counts as "at the bottom". */
	const FOLLOW_SLACK = 48;

	/** Floating "Jump to latest" pill over the composer, shown while output is not followed. */
	const jumpEl = document.createElement('button');
	jumpEl.type = 'button';
	jumpEl.className = 'jump-latest hidden';
	jumpEl.title = 'Scroll to the newest message';
	jumpEl.innerHTML = `${icon('chevronDown', 12)}Jump to latest`;
	jumpEl.addEventListener('click', () => scrollToBottom(true));
	$('composer').appendChild(jumpEl);

	/** Where the last scroll event left the transcript, and its height then, to tell which way it moved. */
	let lastScroll = { top: 0, height: 0 };
	els.messages.addEventListener('scroll', () => {
		const m = els.messages;
		const gap = m.scrollHeight - m.scrollTop - m.clientHeight;
		// Any move up is the reader leaving, however small; content that got shorter is not a move.
		const up = m.scrollTop < lastScroll.top - 1 && m.scrollHeight >= lastScroll.height;
		const down = m.scrollTop > lastScroll.top + 1;
		lastScroll = { top: m.scrollTop, height: m.scrollHeight };
		// Coming back needs a move down (or the very end): an event without a move changes nothing.
		if (up || gap > FOLLOW_SLACK) { followOutput = false; } else if (down || gap <= 2) { followOutput = true; }
		if (followOutput) { jumpEl.classList.add('hidden'); }
	}, { passive: true });
	els.messages.addEventListener('wheel', e => {
		if (e.deltaY < 0 && els.messages.scrollTop > 0) { followOutput = false; }
	}, { passive: true });

	/**
	 * Scrolls the transcript to its newest output. Without `force` it only does so while the
	 * reader is following (see `followOutput`) — otherwise it offers "Jump to latest" instead.
	 * `force` is for the user's own actions and for things that block on them: sending,
	 * steering, switching tabs, an approval card.
	 * @param {boolean} [force]
	 */
	function scrollToBottom(force = false) {
		// While a whole transcript is being drawn, drawTranscript scrolls once at the end: measuring
		// after every row laid the page out hundreds of times and made a long chat slow to open.
		if (rebuilding && !force) { return; }
		if (!force && !followOutput) {
			jumpEl.classList.remove('hidden');
			return;
		}
		els.messages.scrollTop = els.messages.scrollHeight;
		lastScroll = { top: els.messages.scrollTop, height: els.messages.scrollHeight };
		followOutput = true;
		jumpEl.classList.add('hidden');
	}

	/** Renders a notice bubble in the active session (no host round-trip); Settings has no chat, so there it is a line at the foot of the page. */
	function showNotice(message, isError) {
		if (SETTINGS_ONLY) { settingsNotice(message, isError); return; }
		addNotice(cur(), message, isError, { local: true });
	}

	let settingsNoticeTimer = 0;
	/** The Settings page's own notice line. An error stays until it is closed or replaced. @param {string} message @param {boolean} [isError] */
	function settingsNotice(message, isError) {
		clearTimeout(settingsNoticeTimer);
		els.settingsNoticeText.textContent = message;
		els.settingsNotice.classList.toggle('bad', !!isError);
		els.settingsNotice.classList.toggle('hidden', !message);
		if (message && !isError) { settingsNoticeTimer = window.setTimeout(() => settingsNotice('', false), 8000); }
	}
	els.settingsNoticeClose.addEventListener('click', () => settingsNotice('', false));

	// ---- Approval & question cards -----------------------------------------------
	// The agent's blocking channels to the user. Built in media/prompts.js so they can be
	// tested against a DOM stand-in: this file is one big IIFE that needs a live workbench
	// to load, and these cards are the one place where a silent rendering failure strands
	// an agent run rather than merely looking wrong.
	const prompts = StormPrompts.create({
		// Cards append straight into the transcript, which would leave them below the
		// working strip — the run is still going, so the strip has to stay at the foot.
		container: { appendChild: node => {
			addToTranscript(node);
			// Kept so a card that has been answered is still there after the transcript is rebuilt.
			const s = cur();
			if (s) { recordEvent(s, { kind: 'node', node }); }
		} },
		// Answering a card hands the wait back to the model, so the strip's clock starts
		// over — the seconds the user spent reading a diff are not the model being slow.
		post: m => {
			if (m && m.type === 'promptResponse') { noteWorkingProgress(); }
			vscode.postMessage(m);
			renderTabs();
		},
		// A card blocks the run on the user, so it is brought into view even mid-scroll.
		scroll: () => scrollToBottom(true),
		focusComposer: () => els.input.focus({ preventScroll: true }),
		// Only when nothing is in use: the user may be in the middle of a word somewhere.
		mayTakeFocus: () => !document.activeElement || document.activeElement === document.body,
		modKey: /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl',
	});

	/**
	 * Remote-control status indicator + "Pair a device" card, built in `media/pairing.js` for
	 * the same testability reasons as `prompts` above. Lives in the Settings panel
	 * (`#remotePanel`), not the transcript.
	 */
	const pairing = StormPairing.create({ container: els.remotePanel, post: m => vscode.postMessage(m) });

	/** Re-attaches every unanswered card for the active tab after a transcript rebuild. */
	function renderOpenPrompts() {
		prompts.reattach(activeSessionId);
	}

	/**
	 * Records an info/error notice in a session's transcript (marked `kind` so it is
	 * never sent back to the model) and renders it when that session is on screen. `from` is the
	 * host's message when the notice came from there: its transcript holds the same entry. `local`
	 * marks one said by this view about something the user did here, not about a run: it neither
	 * ends the turn being streamed nor offers to run it again.
	 * @param {Session | null | undefined} s
	 * @param {string} text
	 * @param {boolean} isError
	 * @param {{ turnId?: string, action?: 'continue', local?: boolean, switchModel?: {provider:string,model:string} }} [from]
	 */
	function addNotice(s, text, isError, from = {}) {
		if (!s) { return; }
		const local = !!from.local;
		// An error ends the turn, so what was streamed comes before it. Anything else is said in
		// passing: it goes above the answer being written instead of cutting it (and any open
		// code block) in two.
		if (isError && !local && s.pending !== null) { commitPending(s); }
		/** @type {Msg} */
		const note = { id: from.turnId || newTurnId(), role: 'assistant', content: text, kind: isError ? 'error' : 'info', action: from.action, ...(from.switchModel ? { switchModel: from.switchModel } : {}), ...(local ? { local } : {}) };
		s.messages.push(note);
		if (isError && !local) { failedRuns.add(s.id); }
		if (s.id === activeSessionId) {
			if (isError) {
				appendNoticeEl(s, note, s.messages.length - 1, local ? activeAssistantBody?.parentElement : null);
			} else {
				const body = appendInfoEl(text, activeAssistantBody?.parentElement ?? null);
				if (body) { annotate(body, s, note, s.messages.length - 1); }
			}
			scrollToBottom();
		}
		saveState();
	}

	// ---- Chat tabs ---------------------------------------------------------------

	const tabsEl = $('tabs');

	/** Chats whose current or last run reported an error; cleared by looking, or by the next run. @type {Set<string>} */
	const failedRuns = new Set();
	/** Chats that finished while another was on screen. @type {Set<string>} */
	const unreadChats = new Set();

	/**
	 * What a tab says about its chat: waiting for the user outranks everything, since nothing
	 * happens there until they come.
	 * @param {Session} s
	 * @returns {'waiting' | 'busy' | 'failed' | 'unread' | ''}
	 */
	function tabState(s) {
		if (s.streaming && prompts.waiting(s.id)) { return 'waiting'; }
		if (s.streaming) { return 'busy'; }
		if (s.id === activeSessionId || !unreadChats.has(s.id)) { return ''; }
		return failedRuns.has(s.id) ? 'failed' : 'unread';
	}
	const TAB_WORDS = { waiting: 'needs your answer', busy: 'running', failed: 'failed', unread: 'finished' };

	/**
	 * Opens a new chat tab. The host owns tab creation now — this just asks for one; its
	 * reply (`sessions` + `transcript`) is what actually adds the tab and renders it, via
	 * `case 'sessions':`/`case 'transcript':` below.
	 */
	function createSession(activate = true) {
		vscode.postMessage({ type: 'createSession', activate, mode: curMode() });
	}

	function switchSession(id) {
		if (id === activeSessionId || !sessions.some(s => s.id === id)) { return; }
		vscode.postMessage({ type: 'switchSession', sessionId: id });
	}

	/** Human-friendly relative timestamp for history entries. */
	function relTime(ts) {
		if (!ts) { return ''; }
		const min = Math.floor((Date.now() - ts) / 60000);
		if (min < 1) { return 'just now'; }
		if (min < 60) { return `${min}m ago`; }
		const hr = Math.floor(min / 60);
		if (hr < 24) { return `${hr}h ago`; }
		const day = Math.floor(hr / 24);
		if (day < 7) { return `${day}d ago`; }
		return new Date(ts).toLocaleDateString();
	}

	/**
	 * Deletes one archived conversation. Sent by id: the host owns the archive, and sending the
	 * whole list back (the old `saveHistory`) could only be merged into it, so a deleted entry
	 * came back with the next archive save. The host's `history` push confirms the removal.
	 */
	function deleteHistory(id) {
		vscode.postMessage({ type: 'deleteHistory', historyId: id });
	}

	/**
	 * Reopens a saved conversation from history as a live tab. The host owns history and tab
	 * creation now — this just asks for it; the reply (`sessions` + `transcript`) does the
	 * actual work, same as `createSession`/`switchSession` above.
	 */
	function restoreChat(id) {
		els.historyPanel.classList.add('hidden');
		vscode.postMessage({ type: 'restoreSession', historyId: id, mode: curMode() });
		els.input.focus();
	}

	/**
	 * Closes a chat tab. The host owns archiving and stopping a streaming run now
	 * (`SessionStore.closeSession`'s `abortSessionId`) — this just asks for it.
	 */
	function closeSession(id) {
		vscode.postMessage({ type: 'closeSession', sessionId: id });
	}

	// Links in rendered markdown: the frame's CSP blocks navigation, so an unhandled click
	// blanks the chat. Delegated on the transcript (bubbles are rebuilt constantly) and handed
	// to the host, which opens http(s)/mailto in the system browser. Ctrl/Cmd and middle click
	// take the same path.
	/** @param {MouseEvent} e */
	function onTranscriptLink(e) {
		const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
		if (!a || !els.messages.contains(a)) { return; }
		if (e.type === 'auxclick' && e.button !== 1) { return; }
		e.preventDefault();
		const url = a.getAttribute('href') || '';
		if (/^(https?:\/\/|mailto:)/i.test(url)) {
			vscode.postMessage({ type: 'openExternal', url });
		}
	}
	els.messages.addEventListener('click', onTranscriptLink);
	els.messages.addEventListener('auxclick', onTranscriptLink);

	/**
	 * The tabs scroll inside their own list, with + outside it: tabs keep a readable minimum
	 * width, so a narrow sidebar with many chats overflows, and + inside the scroller could then
	 * sit off-screen behind a hidden scrollbar — the one way to start a chat, unreachable.
	 */
	/** Session id an arrow key just selected; focus follows once its tab renders as active. */
	let pendingTabFocus = '';
	function renderTabs() {
		if (!tabsEl) { return; }
		const previousScroll = tabsEl.querySelector('.tab-list')?.scrollLeft || 0;
		// The strip is rebuilt on every push, which would drop keyboard focus: remember which
		// tab (or its close button) held it and give it back afterwards.
		const focusedEl = document.activeElement instanceof HTMLElement && tabsEl.contains(document.activeElement)
			? document.activeElement : null;
		const focusedTab = focusedEl?.closest('.chat-tab');
		const focusedId = focusedTab instanceof HTMLElement ? focusedTab.dataset.sid : undefined;
		const focusedClose = !!focusedEl?.classList.contains('tab-close');
		tabsEl.innerHTML = '';
		const list = document.createElement('div');
		list.className = 'tab-list';
		list.setAttribute('role', 'tablist');
		list.setAttribute('aria-label', 'Chats');
		for (const s of sessions) {
			const active = s.id === activeSessionId;
			const tab = document.createElement('div');
			const state = tabState(s);
			tab.className = 'chat-tab' + (active ? ' active' : '') + (state ? ' ' + state : '');
			tab.title = (s.worktree ? `${s.title || 'New chat'} (worktree: ${s.worktree.branch})` : (s.title || 'New chat')) + (state ? `: ${TAB_WORDS[state]}` : '');
			tab.dataset.sid = s.id;
			// Roving tabindex: the selected tab is the one Tab stop; arrows move within the strip.
			tab.tabIndex = active ? 0 : -1;
			tab.setAttribute('role', 'tab');
			tab.setAttribute('aria-selected', String(active));
			// The close control is a real button outside the tab's tab order (Delete on the tab
			// closes it from the keyboard), not a focusable link nested in role=tab.
			tab.innerHTML = `<span class="tab-dot" aria-hidden="true"></span><span class="tab-title">${escapeHtml(s.title || 'New chat')}</span>${state ? `<span class="sr-only">, ${TAB_WORDS[state]}</span>` : ''}${s.worktree ? '<span class="tab-wt">worktree</span>' : ''}`
				+ `<button type="button" class="tab-close" tabindex="-1" title="Close chat (saved to History)" aria-label="Close chat: ${escapeHtml(s.title || 'New chat')}">${icon('close', 12)}</button>`;
			tab.addEventListener('click', () => switchSession(s.id));
			tab.addEventListener('keydown', (e) => {
				if (e.target !== tab) { return; }
				const tabs = /** @type {HTMLElement[]} */ (Array.from(list.querySelectorAll('.chat-tab')));
				const at = tabs.indexOf(tab);
				let to = -1;
				if (e.key === 'ArrowRight') { to = (at + 1) % tabs.length; }
				else if (e.key === 'ArrowLeft') { to = (at - 1 + tabs.length) % tabs.length; }
				else if (e.key === 'Home') { to = 0; }
				else if (e.key === 'End') { to = tabs.length - 1; }
				if (to >= 0) {
					e.preventDefault();
					const target = tabs[to];
					const id = target.dataset.sid;
					if (id) { pendingTabFocus = id; switchSession(id); }
				} else if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					switchSession(s.id);
				} else if (e.key === 'Delete') {
					e.preventDefault();
					closeSession(s.id);
				}
			});
			tab.querySelector('.tab-close')?.addEventListener('click', (e) => {
				e.preventDefault();
				e.stopPropagation();
				closeSession(s.id);
			});
			list.appendChild(tab);
		}
		tabsEl.appendChild(list);
		const add = document.createElement('button');
		add.className = 'tab-add';
		add.title = 'New chat (runs in parallel)';
		add.setAttribute('aria-label', 'New chat');
		add.textContent = '+';
		add.addEventListener('click', () => createSession());
		tabsEl.appendChild(add);
		// Hand keyboard focus back to what had it before the rebuild (or to the tab an arrow key
		// just selected, whose render may arrive in a later push).
		const wantId = pendingTabFocus || focusedId;
		if (wantId) {
			const el = /** @type {HTMLElement | null} */ (Array.from(list.querySelectorAll('.chat-tab')).find(t => t instanceof HTMLElement && t.dataset.sid === wantId) || null);
			if (el && (pendingTabFocus === wantId ? el.classList.contains('active') : true)) {
				const toClose = focusedClose && pendingTabFocus !== wantId;
				pendingTabFocus = '';
				(toClose ? /** @type {HTMLElement | null} */ (el.querySelector('.tab-close')) : el)?.focus({ preventScroll: true });
			}
		}
		// A re-render (every `sessions` push) must not jump the strip back to the start; then the
		// tab being read is brought into view if it is not — by scrollLeft on the list alone,
		// since scrollIntoView would also scroll every ancestor.
		list.scrollLeft = previousScroll;
		showActiveTab();
	}

	/** Scrolls the strip, and nothing around it, until the open chat's tab is in view. */
	function showActiveTab() {
		const list = /** @type {HTMLElement | null | undefined} */ (tabsEl?.querySelector('.tab-list'));
		const tab = /** @type {HTMLElement | null | undefined} */ (list?.querySelector('.chat-tab.active'));
		if (!list || !tab) { return; }
		// `.tab-list` is positioned, so this is the tab's offset within the list itself.
		const left = tab.offsetLeft;
		const right = left + tab.offsetWidth;
		if (left < list.scrollLeft) {
			list.scrollLeft = left;
		} else if (right > list.scrollLeft + list.clientWidth) {
			list.scrollLeft = right - list.clientWidth;
		}
	}
	window.addEventListener('resize', showActiveTab);
	// The strip's scrollbar is hidden, and a plain mouse wheel scrolls vertically, so without
	// this an overflowing strip could only be scrolled with Shift+wheel or a trackpad.
	tabsEl?.addEventListener('wheel', (e) => {
		const list = /** @type {HTMLElement | null} */ (tabsEl.querySelector('.tab-list'));
		if (!list || list.scrollWidth <= list.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) { return; }
		list.scrollLeft += e.deltaY;
		e.preventDefault();
	}, { passive: false });

	/**
	 * Reads an image File (pasted or picked), downscales it to at most MAX_IMAGE_DIM on its long edge,
	 * re-encodes as JPEG, and resolves a base64 payload ready to attach to a message.
	 * Rejects if the result is still over MAX_IMAGE_BYTES.
	 * @param {File} file
	 * @returns {Promise<{mimeType: string, data: string}>}
	 */
	function resizeImage(file) {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onerror = () => reject(reader.error || new Error('Failed to read image.'));
			reader.onload = () => {
				const img = new Image();
				img.onerror = () => reject(new Error('Failed to decode image.'));
				img.onload = () => {
					let width = img.naturalWidth;
					let height = img.naturalHeight;
					const longEdge = Math.max(width, height);
					if (longEdge > MAX_IMAGE_DIM) {
						const scale = MAX_IMAGE_DIM / longEdge;
						width = Math.round(width * scale);
						height = Math.round(height * scale);
					}
					const canvas = document.createElement('canvas');
					canvas.width = width;
					canvas.height = height;
					const ctx = canvas.getContext('2d');
					if (!ctx) { reject(new Error('Canvas unavailable.')); return; }
					// JPEG has no alpha: transparent pixels were encoded as black, so a transparent
					// PNG (a logo, a diagram, a UI icon) reached the model as dark shapes on black.
					// White is what such an image is almost always drawn to sit on.
					ctx.fillStyle = '#ffffff';
					ctx.fillRect(0, 0, width, height);
					ctx.drawImage(img, 0, 0, width, height);
					const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
					const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
					const approxBytes = base64.length * 0.75;
					if (approxBytes > MAX_IMAGE_BYTES) {
						reject(new Error('Image is too large even after resizing (over 5MB). Try a smaller image.'));
						return;
					}
					resolve({ mimeType: 'image/jpeg', data: base64 });
				};
				img.src = /** @type {string} */ (reader.result);
			};
			reader.readAsDataURL(file);
		});
	}

	/** Renders the pending-attachment chips above the composer. */
	function renderImageChips() {
		els.imageChips.innerHTML = '';
		if (!pendingImages.length) {
			els.imageChips.classList.add('hidden');
			return;
		}
		els.imageChips.classList.remove('hidden');
		pendingImages.forEach((img, index) => {
			const chip = document.createElement('span');
			chip.className = 'image-chip';
			const thumb = document.createElement('img');
			thumb.src = `data:${img.mimeType};base64,${img.data}`;
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.title = 'Remove image';
			remove.setAttribute('aria-label', 'Remove image');
			remove.innerHTML = icon('close', 10);
			remove.addEventListener('click', (e) => {
				e.preventDefault();
				pendingImages.splice(index, 1);
				renderImageChips();
			});
			chip.appendChild(thumb);
			chip.appendChild(remove);
			els.imageChips.appendChild(chip);
		});
	}

	// ---- Providers / models -----------------------------------------------------

	function currentProvider() { return providers.find(p => p.id === selectedProvider); }

	/**
	 * Mirrors entrySupportsTools() in src/providers/types.ts — keep them in sync.
	 * Prefers the provider catalog's own capability report (fetched model metadata)
	 * over the heuristic patterns.
	 */
	function modelSupportsTools(provider, model) {
		if (!provider || !provider.supportsTools) { return false; }
		const entry = (fetchedModels[provider.id] || []).find(e => e.id === model);
		if (entry && typeof entry.toolCapable === 'boolean') { return entry.toolCapable; }
		const patterns = provider.toolModelPatterns || [];
		if (!patterns.length) { return true; }
		return patterns.some(p => {
			try { return new RegExp(p, 'i').test(model || ''); } catch { return false; }
		});
	}

	/** Mirrors entrySupportsVision() in src/providers/types.ts — keep them in sync. */
	function modelSupportsVision(provider, model) {
		if (!provider) { return false; }
		const entry = (fetchedModels[provider.id] || []).find(e => e.id === model);
		if (entry && typeof entry.visionCapable === 'boolean') { return entry.visionCapable; }
		const patterns = provider.visionModelPatterns || [];
		if (!patterns.length) { return true; }
		return patterns.some(p => {
			try { return new RegExp(p, 'i').test(model || ''); } catch { return false; }
		});
	}

	function isAuto() { return selectedProvider === AUTO_PROVIDER; }

	function renderProviderSelect() {
		clearOptions(els.providerSelect);
		const autoOpt = document.createElement('option');
		autoOpt.value = AUTO_PROVIDER;
		autoOpt.textContent = 'Auto';
		els.providerSelect.appendChild(autoOpt);
		const needsKey = p => p.requiresApiKey && !p.hasApiKey;
		const ready = providers.filter(p => !needsKey(p));
		const locked = providers.filter(needsKey);
		/** Ready providers first; ones missing a key sit in their own group, tagged with a badge. */
		const addGroup = (label, list) => {
			if (!list.length) { return; }
			/** @type {HTMLElement} */
			let parent = els.providerSelect;
			if (ready.length && locked.length) {
				const group = document.createElement('optgroup');
				group.label = label;
				els.providerSelect.appendChild(group);
				parent = group;
			}
			for (const p of list) {
				const opt = document.createElement('option');
				opt.value = p.id;
				opt.textContent = p.label + (needsKey(p) ? ' · needs key' : '');
				parent.appendChild(opt);
			}
		};
		addGroup('Ready', ready);
		addGroup('Needs an API key', locked);
		if (selectedProvider) { els.providerSelect.value = selectedProvider; }
		applyProviderUiMode();
		renderModelSelect();
		updateModeAvailability();
	}

	/** Shows the provider and model of the visible chat: its own, or for a new chat what was picked last. */
	function applyPicker() {
		const known = id => id === AUTO_PROVIDER || providers.some(p => p.id === id);
		const own = cur()?.provider;
		selectedProvider = own && known(own) ? own : known(defaultProvider) ? defaultProvider : (providers[0] && providers[0].id) || '';
		renderProviderSelect();
	}

	/** Records what the picker shows as this chat's own choice, so coming back to it finds the same model. */
	function setChatModel() {
		const s = cur();
		if (!s) { return; }
		s.provider = selectedProvider;
		s.model = isAuto() ? '' : els.modelSelect.value;
		vscode.postMessage({ type: 'setSessionModel', sessionId: s.id, provider: s.provider, model: s.model });
	}

	/** Short, readable model name for the toolbar summary (drops any path prefix). */
	function shortModel(model) {
		if (!model) { return '—'; }
		const slash = model.lastIndexOf('/');
		return slash === -1 ? model : model.slice(slash + 1);
	}

	/** Toggles the model picker vs the Auto routing summary based on the selection. */
	function applyProviderUiMode() {
		const auto = isAuto();
		els.modelSelect.classList.toggle('hidden', auto);
		els.refreshModels.classList.toggle('hidden', auto);
		els.autoSummary.classList.toggle('hidden', !auto);
		renderEffortSelect();
		renderModelGone();
		if (auto) { renderAutoSummary(); }
	}

	function renderAutoSummary() {
		const byRole = {};
		for (const r of autoConfig.roles || []) { byRole[r.role] = r; }
		const parts = ['plan', 'code', 'review'].map(role => {
			const r = byRole[role];
			if (role === 'review' && !autoConfig.reviewEnabled) { return 'Review: off'; }
			if (!r) { return `${ROLE_LABELS[role]}: —`; }
			const warn = r.ready ? '' : ' (not ready)';
			return `${ROLE_LABELS[role]}: ${shortModel(r.model)}${warn}`;
		});
		els.autoSummary.textContent = parts.join('  ·  ');
	}

	/**
	 * Live model lists fetched from each provider's API, keyed by provider id. Each
	 * entry is `{ id, free?, toolCapable? }` (see ModelEntry in src/providers/types.ts).
	 */
	const fetchedModels = {};
	/** The chosen model a provider no longer lists, and what to switch to, keyed by provider id. @type {Record<string, {model: string, replacement?: string} | undefined>} */
	const missingModels = {};
	/** Why a provider's last catalog fetch failed, keyed by provider id — cleared by the next success. */
	const modelErrors = {};
	/** Providers whose catalog the user explicitly asked to reload (⟳) and is still waiting on. */
	const refreshingModels = new Set();
	/** Auto-Routing role rows' model pickers, by role — refilled in place when a catalog lands. */
	const roleModelFillers = new Map();
	/** Sentinel value of the "Custom model id…" entry in an Auto-Routing model picker. */
	const CUSTOM_MODEL = '__custom__';

	/** Accepts entries or bare id strings (older host builds) and normalizes to entries. */
	function normalizeModelEntries(models) {
		return (models || [])
			.map(m => (typeof m === 'string' ? { id: m } : m))
			.filter(m => m && typeof m.id === 'string' && m.id);
	}

	/** The names of the reasoning efforts, weakest first; mirrors EFFORT_LABELS in src/providers/effort.ts. */
	const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

	/** The efforts the selected model takes, as the host worked them out. */
	function effortLevels() {
		const p = currentProvider();
		if (!p || isAuto() || engineConfig.running === 'claude-code') { return []; }
		const model = els.modelSelect.value || p.model || '';
		const entry = (fetchedModels[p.id] || []).find(e => e.id === model);
		return (entry && Array.isArray(entry.effort) ? entry.effort : (p.efforts || {})[model]) || [];
	}

	/**
	 * Fills the effort picker for the chat and model on screen; hidden when the model has no such
	 * setting. A level kept from another model that this one lacks is shown as what will be sent:
	 * the nearest one below it (mirrors clampEffort() in src/providers/effort.ts).
	 */
	function renderEffortSelect() {
		if (!els.effortSelect) { return; }
		const levels = effortLevels();
		const order = Object.keys(EFFORT_NAMES);
		const wanted = (cur() || {}).effort || '';
		clearOptions(els.effortSelect);
		for (const level of ['auto', ...levels]) {
			const opt = document.createElement('option');
			opt.value = level;
			opt.textContent = level === 'auto' ? 'Auto' : EFFORT_NAMES[level] || level;
			els.effortSelect.appendChild(opt);
		}
		const shown = !wanted ? 'auto'
			: [...levels].reverse().find(l => order.indexOf(l) <= order.indexOf(wanted)) || levels[0] || 'auto';
		els.effortSelect.value = shown;
		els.effortSelect.classList.toggle('hidden', !levels.length);
	}

	/** The button beside the model picker that replaces a model its provider no longer lists. */
	function renderModelGone() {
		if (!els.modelGone) { return; }
		const gone = isAuto() ? undefined : missingModels[selectedProvider];
		const to = gone && gone.model === els.modelSelect.value ? gone.replacement : undefined;
		els.modelGone.classList.toggle('hidden', !to);
		if (gone && to) {
			els.modelGone.textContent = `${shortModel(gone.model)} is no longer offered. Switch to ${shortModel(to)}`;
			els.modelGone.title = `${gone.model} is no longer listed by this provider. Switch to ${to}.`;
			els.modelGone.dataset.model = to;
		}
	}

	/** Selects `model` for `provider` here and on the host. */
	function chooseModel(provider, model) {
		const p = providers.find(x => x.id === provider);
		if (!p) { return; }
		p.model = model;
		delete missingModels[provider];
		vscode.postMessage({ type: 'setModel', provider, model });
		const s = cur();
		if (s && provider === selectedProvider) { s.provider = provider; s.model = model; }
		if (provider === selectedProvider) { renderModelSelect(); updateModeAvailability(); setChatModel(); }
	}

	function renderModelSelect() {
		const p = currentProvider();
		if (!p) { return; }
		const chat = cur();
		// The model this chat runs on, or for one that has not picked any, the provider's own setting.
		const model = (chat && chat.provider === p.id && chat.model) || p.model;
		const gone = missingModels[p.id];
		const live = fetchedModels[p.id] || [];
		// Once a live list has been fetched it is authoritative: show it (plus the
		// configured model) instead of mixing in possibly-stale suggested ids. The
		// suggested models are only the fallback while nothing has been fetched.
		const entries = [];
		const seen = new Set();
		const add = e => { if (e && e.id && !seen.has(e.id)) { seen.add(e.id); entries.push(e); } };
		if (live.length) {
			if (model) { add(live.find(e => e.id === model) || { id: model }); }
			for (const e of live) { add(e); }
		} else {
			if (model) { add({ id: model }); }
			for (const m of p.suggestedModels || []) { add({ id: m }); }
		}
		clearOptions(els.modelSelect);
		for (const e of entries) {
			const opt = document.createElement('option');
			// "tools" = tool-capable (works in Agent mode); "free" = costs nothing on this provider.
			opt.value = e.id;
			opt.textContent = e.id
				+ (gone && gone.model === e.id ? '  · no longer listed' : '')
				+ (modelSupportsTools(p, e.id) ? '  · tools' : '')
				+ (e.free ? '  · free' : '');
			els.modelSelect.appendChild(opt);
		}
		els.modelSelect.value = model;
		els.modelSelect.title = modelErrors[p.id]
			? `Couldn't load ${p.label}'s models (${modelErrors[p.id]}). These are suggested models`
			: live.length
				? `${live.length} models fetched from the provider · "tools" = supports Agent mode · "free" = no cost`
				: 'Suggested models: the live list has not loaded yet · "tools" = supports Agent mode';
		els.refreshModels.classList.toggle('busy', refreshingModels.has(p.id));
		renderEffortSelect();
		renderModelGone();
	}

	function updateModeAvailability() {
		const agentOpt = /** @type {HTMLOptionElement | null} */ (els.modeSelect.querySelector('option[value="agent"]'));
		if (!agentOpt) { return; }
		// Agent is always selectable: picking it auto-switches to a tool-capable model
		// (see ensureAgentModel) instead of greying the option out.
		agentOpt.disabled = false;
		if (isAuto()) {
			els.modeSelect.title = 'Auto runs plan → implement → review across your configured models.';
			return;
		}
		const p = currentProvider();
		const model = els.modelSelect.value || (p && p.model) || '';
		els.modeSelect.title = (!p || modelSupportsTools(p, model))
			? 'Chat mode'
			: `Model "${model}" doesn't support tool calling. Choosing Agent switches to a model that does.`;
	}

	/**
	 * Called when the user picks Agent mode: if the current model can't call tools,
	 * switch to the first tool-capable model in the dropdown (so Agent always remains
	 * selectable) and tell the user what happened.
	 */
	function ensureAgentModel() {
		const p = currentProvider();
		if (!p) { return; }
		const model = els.modelSelect.value || p.model || '';
		if (modelSupportsTools(p, model)) { return; }
		const alt = [...els.modelSelect.options].map(o => o.value).find(m => modelSupportsTools(p, m));
		if (alt) {
			els.modelSelect.value = alt;
			vscode.postMessage({ type: 'setModel', provider: selectedProvider, model: alt });
			setChatModel();
			showNotice(`"${model}" can't run Agent mode (no tool calling), so the model is now "${alt}".`, false);
		} else {
			showNotice(`No listed ${p.label} model reports tool-calling support, so Agent runs may fail. Try another provider (e.g. NVIDIA or OpenRouter) or type a tool-capable model id.`, true);
		}
	}

	function renderSettings() {
		// A field with something typed in it keeps it: a refresh caused by saving anything else
		// (a key, another setting, a change made on a phone) must not take that text away.
		for (const f of autoSaved) { f.refresh(); }
		if (els.enableMemory) { els.enableMemory.checked = !!generalConfig.memoryEnabled; }
		if (els.keepAwakeSelect) { els.keepAwakeSelect.value = generalConfig.keepAwake; }
		if (els.notificationsSelect) { els.notificationsSelect.value = generalConfig.notifications; }
		if (els.toolCallsSelect) { els.toolCallsSelect.value = generalConfig.toolCalls; }
		fillVoiceSelects();
		if (els.memoryRecentRunsInput) { els.memoryRecentRunsInput.disabled = !generalConfig.memoryEnabled; }
		keepEdits(els.providerList, '.provider-card', card => card.dataset.provider || '', renderProviderCards);
		keepEdits(els.autoRoutingList, '.role-row', row => row.dataset.role || '', renderAutoRouting);
		renderApprovalList();
		renderEngine();
		fillVoiceSelects();
		renderSkillList();
		vscode.postMessage({ type: 'listMcp' });
		vscode.postMessage({ type: 'savedCommands' });
		memoryPost({ type: 'memoryList' });
	}

	/** Sends the person to another part of the app (see `stormcoder-go` in shell/frame.js). @param {string} to */
	function goTo(to) { window.dispatchEvent(new CustomEvent('stormcoder-go', { detail: to })); }

	/**
	 * Rebuilds a list of cards without losing what is being typed in them, nor the keyboard's place.
	 * A text counts as typed when it differs from what the card was drawn with (`defaultValue`).
	 * @param {HTMLElement} root @param {string} itemSelector
	 * @param {(item: HTMLElement) => string} keyOf a name for the card that survives the rebuild
	 * @param {() => void} rebuild
	 */
	function keepEdits(root, itemSelector, keyOf, rebuild) {
		const items = () => /** @type {HTMLElement[]} */ ([...root.querySelectorAll(itemSelector)]);
		/** Where an element sits in its card: its own class and its place among the others with it. */
		const placeOf = (item, el) => { const cls = '.' + CSS.escape(el.classList[0] || ''); return { cls, at: [...item.querySelectorAll(cls)].indexOf(el) }; };
		const typed = [];
		/** @type {{ key: string, cls: string, at: number, start: number | null, end: number | null } | null} */
		let focus = null;
		const opened = [];
		for (const item of items()) {
			const key = keyOf(item);
			for (const el of /** @type {NodeListOf<HTMLInputElement | HTMLTextAreaElement>} */ (item.querySelectorAll('input, textarea'))) {
				if (el.value !== el.defaultValue) { typed.push({ key, ...placeOf(item, el), value: el.value, shown: !el.classList.contains('hidden') }); }
			}
			for (const el of /** @type {NodeListOf<HTMLDetailsElement>} */ (item.querySelectorAll('details.provider-advanced[open]'))) { opened.push({ key, ...placeOf(item, el) }); }
			const active = document.activeElement;
			if (active instanceof HTMLElement && item.contains(active) && active.classList.length) {
				const text = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
				focus = { key, ...placeOf(item, active), start: text && text.selectionStart, end: text && text.selectionEnd };
			}
		}
		rebuild();
		const find = p => { const item = items().find(i => keyOf(i) === p.key); return item ? /** @type {any} */ (item.querySelectorAll(p.cls)[p.at]) : undefined; };
		for (const p of opened) { const el = find(p); if (el) { el.open = true; } }
		for (const p of typed) { const el = find(p); if (el) { el.value = p.value; if (p.shown) { el.classList.remove('hidden'); } } }
		if (focus) {
			const el = find(focus);
			if (el) {
				el.focus({ preventScroll: true });
				if (focus.start !== null) { try { el.setSelectionRange(focus.start, focus.end); } catch { /* not a text field */ } }
			}
		}
	}

	/** Text and number settings that save themselves; see {@link autoSave}. @type {{ refresh: () => void }[]} */
	const autoSaved = [];

	/**
	 * Makes a field save itself when it is left or Enter is pressed (Ctrl+Enter in a text area), and
	 * say so beside it. "Saved" is shown only once the host reports the value it now has; Esc puts
	 * the saved value back.
	 * @param {HTMLInputElement | HTMLTextAreaElement} input
	 * @param {HTMLElement} state where the outcome is shown
	 * @param {{ get: () => string, parse: (text: string) => { value?: any, problem?: string }, send: (value: any) => void }} field
	 */
	function autoSave(input, state, field) {
		if (!input) { return; }
		let dirty = false;
		/** The text sent and not yet confirmed. @type {string | null} */
		let waiting = null;
		let timer = 0;
		const say = (text, kind) => {
			clearTimeout(timer);
			state.textContent = text;
			state.className = 'save-state' + (kind ? ' ' + kind : '');
			input.toggleAttribute('aria-invalid', kind === 'bad');
		};
		const commit = () => {
			if (!dirty) { return; }
			const { value, problem } = field.parse(input.value);
			if (problem) { say(problem, 'bad'); return; }
			dirty = false;
			const text = String(value);
			input.value = text;
			if (text === field.get()) { say('', ''); return; }
			waiting = text;
			say('Saving…', '');
			timer = window.setTimeout(() => { if (waiting !== null) { waiting = null; dirty = true; say('Not saved. Press Enter to try again.', 'bad'); } }, 5000);
			field.send(value);
		};
		input.addEventListener('input', () => { dirty = true; waiting = null; say('', ''); });
		input.addEventListener('blur', commit);
		input.addEventListener('keydown', ev => {
			const e = /** @type {KeyboardEvent} */ (ev);
			if (e.key === 'Enter' && (input instanceof HTMLInputElement || e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
			else if (e.key === 'Escape' && dirty) { e.preventDefault(); e.stopPropagation(); dirty = false; input.value = field.get(); say('', ''); }
		});
		autoSaved.push({ refresh: () => {
			if (waiting !== null && field.get() === waiting) {
				waiting = null;
				say('Saved', 'ok');
				timer = window.setTimeout(() => say('', ''), 1800);
			}
			if (!dirty && waiting === null) { input.value = field.get(); }
		} });
	}

	/** Reads a whole number from `min` to `max`. @param {number} min @param {number} [max] */
	function wholeNumber(min, max) {
		return text => {
			const n = Number(text.trim());
			const ok = text.trim() !== '' && Number.isInteger(n) && n >= min && (max === undefined || n <= max);
			return ok ? { value: n } : { problem: max === undefined ? `Enter a whole number, ${min} or more.` : `Enter a whole number from ${min} to ${max}.` };
		};
	}

	/** How often each provider is the one people start with; the rest follow in the host's order. */
	const PROVIDER_ORDER = ['anthropic', 'openai', 'openrouter', 'copilot', 'nvidia', 'gemini', 'custom', 'groq', 'grok', 'antigravity'];
	/** What it takes to use a provider, for its one-line row. */
	const PROVIDER_OFFER = {
		anthropic: 'Claude plan or API key', openai: 'ChatGPT plan or API key', openrouter: 'One sign-in, many models', copilot: 'GitHub Copilot plan',
		nvidia: 'Free API key', custom: 'Ollama, LM Studio and similar', grok: 'Grok account', antigravity: 'Google account', kiro: 'Kiro account',
		'claude-code-cli': 'Uses its own sign-in', 'codex-cli': 'Uses its own sign-in',
	};
	/** Providers not set up yet whose row the user has opened. @type {Set<string>} */
	const openRows = new Set();
	/** What to say on a card once the host reports that it took what was sent. @type {Record<string, { done: (p: any) => boolean, message: string }>} */
	const cardSaves = {};

	/** Says something on a provider's card, beside its buttons. @param {HTMLElement} card @param {string} id @param {string} message @param {boolean} ok */
	function cardSays(card, id, message, ok) {
		testResults[id] = { ok, message };
		showTestResult(card, testResults[id]);
	}

	/** Draws every provider: the ones in use as full cards, the others as rows that open. */
	function renderProviderCards() {
		els.providerList.innerHTML = '';
		/** Providers with nothing set up live in one collapsed disclosure so the list stays short. */
		const unconfiguredBody = document.createElement('div');
		unconfiguredBody.className = 'provider-group-body';
		let unconfiguredCount = 0;
		const place = p => { const at = PROVIDER_ORDER.indexOf(p.id); return at < 0 ? PROVIDER_ORDER.length : at; };
		for (const p of [...providers].sort((a, b) => place(a) - place(b))) {
			const save = cardSaves[p.id];
			if (save && save.done(p)) { delete cardSaves[p.id]; testResults[p.id] = { ok: true, message: save.message }; }
			const card = document.createElement('div');
			card.className = 'provider-card';
			card.dataset.provider = p.id;
			const activeAccount = p.accounts?.find(account => account.active);
			const status = p.authKind === 'oauth'
				? '<span class="ok">● signed in</span>'
				: p.hasApiKey
					? `<span class="ok">● key set${activeAccount?.kind === 'env' ? ' (env)' : ''}</span>`
					: (p.requiresApiKey ? '<span class="warn">● no key</span>' : '<span>no key needed</span>');
			const signInLabel = p.id === 'anthropic' ? 'Add Claude account (browser)'
				: p.id === 'openai' ? 'Add ChatGPT account'
					: p.id === 'antigravity' ? 'Add Google account'
					: p.id === 'copilot' ? (p.accounts?.length ? 'Add another GitHub account' : 'Sign in with GitHub')
					: p.id === 'grok' ? (p.accounts?.length ? 'Add another Grok account' : 'Sign in with Grok')
					: p.id === 'kiro' ? (p.accounts?.length ? 'Import current Kiro account' : 'Import Kiro sign-in')
						: p.id === 'openrouter' ? 'Sign in with OpenRouter'
							: (p.accounts?.length ? 'Add another account' : 'Sign in');
			const signInTitle = p.id === 'anthropic'
				? 'Log in with your Claude (claude.ai) account. Works with a Claude subscription, no API key needed'
				: p.id === 'openai'
					? 'Log in with your ChatGPT (openai.com) account. Works with a ChatGPT subscription, no API key needed'
					: p.id === 'copilot'
						? 'Opens GitHub\u2019s device sign-in. To add a second account, switch to it on github.com first'
					: p.id === 'kiro'
						? 'Imports the account Kiro\u2019s own IDE or CLI is signed into. Sign in there as another account, then import again'
					: p.id === 'antigravity'
						? 'Log in with a Google account that has Antigravity access. Add several accounts and Stormcoder switches to the next one when one runs out of allowance'
						: p.id === 'openrouter'
							? 'One-click login at openrouter.ai (Google, GitHub or email). An API key is created for you'
							: (p.authUrl ? 'Sign in with your configured web login' : 'Opens the provider’s sign-in page in a browser, then paste the key back here');
			// Cloudflare Workers AI needs the account id too — a token alone can't
			// authenticate, since the id goes in the request URL, not a header.
			const hasAccountId = p.cloudflareAccountId !== undefined;
			const isCustom = p.id === 'custom';
			// Most providers never need this — it's a collapsed <details> so 11 provider
			// cards don't each grow a row nobody but the "point this at my own gateway /
			// local Ollama" user wants open by default.
			const hasBaseUrl = p.baseUrlOverride !== undefined;
			// Cloudflare needs both fields to authenticate, so they share ONE Save button.
				// Two independent buttons each trigger their own full settings refresh
				// (saveKey/setCloudflareAccountId both call postConfig), which rebuilds every
				// provider card from the persisted config — including whichever of the two
				// fields had not been saved yet, wiping out whatever was still typed there.
				// One button that saves both together closes that window.
				card.innerHTML = `
				<div class="provider-title"><span class="provider-avatar" style="--h:${hueOf(p.id)}" aria-hidden="true">${escapeHtml(monogram(p.label))}</span><strong>${escapeHtml(p.label)}</strong> ${status}
					${p.supportsTools ? '<span class="tag">agent</span>' : ''}</div>
				${isCustom ? `
				<p class="hint">Works with any OpenAI-compatible server: Ollama, LM Studio, llama.cpp, vLLM and similar, on this computer or elsewhere. Only the address is needed; add an API key only if your server asks for one.</p>
				<label class="field-label">Server address</label>
				<div class="provider-row">
					<input type="text" class="base-url-input" aria-label="${escapeHtml(p.label)} server address" placeholder="http://localhost:11434/v1" value="${escapeHtml(p.baseUrlOverride || '')}" />
					<button class="save-base-url">Save</button>
				</div>
				<label class="field-label">Model name</label>
				<div class="provider-row">
					<input type="text" class="custom-model-input" aria-label="${escapeHtml(p.label)} model name" placeholder="llama3.1" value="${escapeHtml(p.model || '')}" />
					<button class="save-custom-model" title="Used when the server does not list its models. Models it does list appear in the model picker.">Save</button>
				</div>
				<label class="field-label">API key (optional)</label>` : ''}
				<div class="provider-row">
					<input type="password" class="key-input" aria-label="${escapeHtml(p.label)} API key" placeholder="${p.requiresApiKey ? 'Paste API key…' : isCustom ? 'Only if your server needs one…' : 'Paste API key… (optional)'}" />
					${hasAccountId ? '' : '<button class="save-key">Add key</button>'}
				</div>
				${hasAccountId ? `
				<div class="provider-row">
					<input type="text" class="account-id-input" aria-label="Cloudflare account id" placeholder="Cloudflare account id…"
						value="${escapeHtml(p.cloudflareAccountId || '')}" />
					<button class="save-credentials" title="Saves the API token above together with this account id">Save</button>
				</div>` : ''}
				<div class="provider-actions">
					${isCustom ? '' : `<button class="sign-in" aria-label="${signInTitle}">${signInLabel}</button>`}
					${p.id === 'anthropic' && !p.authUrl ? '<button class="sign-in-code">Use authorization code</button>' : ''}
					${p.apiKeyUrl ? '<button type="button" class="link-button get-key">Get API key</button>' : ''}
					${(p.hasApiKey || isCustom) ? '<button type="button" class="link-button test-key">Test connection</button>' : ''}
					${p.hasEnvKey ? '<span class="muted" title="Set via environment variable; unset it (and restart) to remove.">Environment key configured</span>' : ''}
					<span class="test-result" role="status"></span>
				</div>
				<details class="provider-accounts"></details>
				${hasBaseUrl && !isCustom ? `
				<details class="provider-advanced">
					<summary>Base URL</summary>
					<div class="provider-row">
						<input type="text" class="base-url-input" aria-label="${escapeHtml(p.label)} base URL"
							placeholder="${p.id === 'custom' ? 'http://localhost:11434/v1' : 'Default endpoint'}"
							value="${escapeHtml(p.baseUrlOverride || '')}" />
						<button class="save-base-url">Save</button>
					</div>
				</details>` : ''}
				${(p.requiresApiKey || p.id === 'web_gemini') ? `
				<details class="provider-advanced">
					<summary>Additional API keys${p.extraApiKeyCount ? ` (${p.extraApiKeyCount} saved)` : ''}</summary>
					<div class="provider-row">
						<textarea class="extra-keys-input" aria-label="${escapeHtml(p.label)} additional keys" rows="3"
							placeholder="${p.id === 'web_gemini'
								? 'One Chrome user-data-directory path per line — one per additional Google account, rotated in the same way a backup key would be'
								: 'One backup key per line — replaces the saved backup keys; use Add key to add one account at a time'}"></textarea>
					</div>
					<div class="provider-row">
						<button class="save-extra-keys">Replace backup keys</button>
					</div>
				</details>` : ''}`;
			const accountList = /** @type {HTMLDetailsElement | null} */ (card.querySelector('.provider-accounts'));
			// With nothing saved the section would show the browser's default "Details" label.
			if (accountList && !p.accounts?.length) { accountList.remove(); }
			if (accountList && p.accounts?.length) {
				const now = Date.now();
				const cooling = p.accounts.filter(a => a.cooldownUntil > now).length;
				const active = p.accounts.find(a => a.active);
				accountList.open = openAccountPanels.has(p.id);
				accountList.addEventListener('toggle', () => {
					if (accountList.open) { openAccountPanels.add(p.id); } else { openAccountPanels.delete(p.id); }
				});
				const summary = document.createElement('summary');
				const count = document.createElement('span');
				count.className = 'accounts-count';
				count.textContent = `${p.accounts.length} saved account${p.accounts.length === 1 ? '' : 's'}`;
				const sum = document.createElement('span');
				sum.className = 'accounts-sum';
				sum.textContent = [active ? `${active.label} in use` : '', cooling ? `${cooling} cooling down` : ''].filter(Boolean).join(' · ');
				summary.append(count, sum);
				accountList.appendChild(summary);
				for (const account of p.accounts) {
					const row = document.createElement('div');
					row.className = 'provider-account';
					const coolingDown = account.cooldownUntil > now;
					const dot = document.createElement('span');
					dot.className = 'account-dot';
					dot.dataset.state = coolingDown ? 'cooling' : account.active ? 'active' : 'ready';
					dot.setAttribute('aria-hidden', 'true');
					const name = document.createElement('span');
					name.className = 'provider-account-name';
					name.textContent = account.label;
					const status = document.createElement('span');
					status.className = 'provider-account-status';
					status.textContent = coolingDown
						? `Cooling down until ${new Date(account.cooldownUntil).toLocaleTimeString()}`
						: account.active ? 'Active' : 'Ready for fallback';
					row.append(dot, name, status);
					if (account.removable) {
						const remove = document.createElement('button');
						remove.textContent = 'Remove';
						remove.className = 'account-remove';
						remove.setAttribute('aria-label', `Remove ${account.label}`);
						remove.addEventListener('click', () => {
							vscode.postMessage({ type: 'removeAccount', provider: p.id, accountId: account.id });
						});
						row.appendChild(remove);
					}
					accountList.appendChild(row);
				}
				const foot = document.createElement('div');
				foot.className = 'accounts-foot';
				const hint = document.createElement('span');
				hint.textContent = 'Stormcoder moves to the next account when one reaches its limit, so allowances add up.';
				const refresh = document.createElement('button');
				refresh.className = 'refresh-accounts';
				refresh.textContent = 'Refresh status';
				refresh.addEventListener('click', () => vscode.postMessage({ type: 'refreshAccounts' }));
				foot.append(hint, refresh);
				accountList.appendChild(foot);
				if (p.hasApiKey && !p.hasEnvKey) {
					// Asks first, in the host (`clearKey`): keys are never shown again, so this cannot be put back.
					const clear = document.createElement('button');
					clear.type = 'button';
					clear.className = 'clear-key';
					clear.textContent = 'Remove all saved accounts…';
					clear.addEventListener('click', () => vscode.postMessage({ type: 'clearKey', provider: p.id }));
					accountList.appendChild(clear);
				}
			}
			const keyInput = /** @type {HTMLInputElement} */ (card.querySelector('.key-input'));
			if (hasAccountId) {
				const accountIdInput = /** @type {HTMLInputElement} */ (card.querySelector('.account-id-input'));
				card.querySelector('.save-credentials')?.addEventListener('click', () => {
					// The key is optional here (an env var or an already-saved key may cover it),
					// so an empty box is left alone rather than clearing a stored key: "Remove" in the
					// accounts list does that explicitly.
					if (keyInput.value.trim()) {
						vscode.postMessage({ type: 'saveKey', provider: p.id, key: keyInput.value });
						keyInput.value = '';
					}
					const accountId = accountIdInput.value.trim();
					accountIdInput.defaultValue = accountIdInput.value;
					cardSaves[p.id] = { done: x => (x.cloudflareAccountId || '') === accountId, message: 'Saved.' };
					vscode.postMessage({ type: 'setCloudflareAccountId', text: accountId });
				});
			} else {
				card.querySelector('.save-key')?.addEventListener('click', () => {
					// The box is always blank after a refresh (keys never leave SecretStorage), and
					// the host treats an empty key as "clear", so an empty box must not be sent.
					if (!keyInput.value.trim()) {
						cardSays(card, p.id, 'Paste a key first.', false);
						keyInput.focus();
						return;
					}
					delete testResults[p.id];
					const before = p.accounts?.length || 0;
					cardSaves[p.id] = { done: x => (x.accounts?.length || 0) > before, message: 'Key added.' };
					vscode.postMessage({ type: 'saveKey', provider: p.id, key: keyInput.value });
					keyInput.value = '';
				});
			}
			if (isCustom) {
				const modelInput = /** @type {HTMLInputElement} */ (card.querySelector('.custom-model-input'));
				card.querySelector('.save-custom-model')?.addEventListener('click', () => {
					const model = modelInput.value.trim();
					if (!model) { cardSays(card, p.id, 'Type the model name first.', false); modelInput.focus(); return; }
					modelInput.defaultValue = modelInput.value;
					cardSaves[p.id] = { done: x => x.model === model, message: 'Model saved.' };
					vscode.postMessage({ type: 'setModel', provider: p.id, model });
				});
			}
			if (hasBaseUrl) {
				const baseUrlInput = /** @type {HTMLInputElement} */ (card.querySelector('.base-url-input'));
				card.querySelector('.save-base-url')?.addEventListener('click', () => {
					delete testResults[p.id];
					const address = baseUrlInput.value.trim();
					baseUrlInput.defaultValue = baseUrlInput.value;
					// The host may tidy the address (a trailing slash, a missing /v1), so any answer in kind counts.
					cardSaves[p.id] = { done: x => !!x.baseUrlOverride === !!address, message: address ? 'Address saved.' : 'Back to the default address.' };
					vscode.postMessage({ type: 'setBaseUrl', provider: p.id, text: address });
				});
			}
			if (p.requiresApiKey || p.id === 'web_gemini') {
				// Never pre-filled from `p` — the actual key values never leave SecretStorage,
				// only the count does (see `extraApiKeyCount`), matching the primary key-input's
				// own always-blank-on-refresh behavior above.
				const extraKeysInput = /** @type {HTMLTextAreaElement} */ (card.querySelector('.extra-keys-input'));
				card.querySelector('.save-extra-keys')?.addEventListener('click', () => {
					const keys = extraKeysInput.value.split('\n').map(k => k.trim()).filter(Boolean);
					if (!keys.length) { cardSays(card, p.id, 'Paste backup keys first. Use Remove beside an account to delete it.', false); extraKeysInput.focus(); return; }
					cardSaves[p.id] = { done: x => (x.extraApiKeyCount || 0) >= 1, message: 'Backup keys replaced.' };
					vscode.postMessage({ type: 'saveExtraKeys', provider: p.id, keys });
					// Like the primary key box: saved keys are not left sitting on screen.
					extraKeysInput.value = '';
				});
			}
			card.querySelector('.get-key')?.addEventListener('click', (e) => {
				e.preventDefault(); vscode.postMessage({ type: 'openExternal', url: p.apiKeyUrl });
			});
			card.querySelector('.sign-in')?.addEventListener('click', (e) => {
				e.preventDefault(); vscode.postMessage({ type: 'signIn', provider: p.id, authMethod: 'browser' });
			});
			card.querySelector('.sign-in-code')?.addEventListener('click', () => {
				vscode.postMessage({ type: 'signIn', provider: p.id, authMethod: 'code' });
			});
			showTestResult(card, testResults[p.id]);
			card.querySelector('.test-key')?.addEventListener('click', (e) => {
				e.preventDefault();
				testResults[p.id] = { ok: true, message: 'Testing…', pending: true };
				showTestResult(card, testResults[p.id]);
				vscode.postMessage({ type: 'testKey', provider: p.id });
			});
			if (isProviderConfigured(p)) {
				openRows.delete(p.id);
				els.providerList.appendChild(card);
			} else {
				unconfiguredCount++;
				foldCard(card, p);
				unconfiguredBody.appendChild(card);
			}
		}
		if (unconfiguredCount) {
			const group = document.createElement('details');
			group.className = 'provider-accounts provider-unconfigured';
			// With nothing configured at all, hiding every card would leave an empty page.
			group.open = unconfiguredOpen === null ? unconfiguredCount === providers.length : unconfiguredOpen;
			const summary = document.createElement('summary');
			summary.setAttribute('aria-expanded', String(group.open));
			const label = document.createElement('span');
			label.className = 'accounts-count';
			label.textContent = `Not configured (${unconfiguredCount})`;
			const hint = document.createElement('span');
			hint.className = 'accounts-sum';
			hint.textContent = unconfiguredCount === providers.length ? 'Open one to sign in or add a key' : 'Add a key or sign in to use these';
			summary.append(label, hint);
			group.append(summary, unconfiguredBody);
			group.addEventListener('toggle', () => {
				unconfiguredOpen = group.open;
				summary.setAttribute('aria-expanded', String(group.open));
			});
			els.providerList.appendChild(group);
		}
	}

	/**
	 * Turns the card of a provider that is not set up into one row, its name and what it takes, that
	 * opens to the full card. The choice survives the rebuild every save causes.
	 * @param {HTMLElement} card @param {any} p
	 */
	function foldCard(card, p) {
		const title = /** @type {HTMLElement} */ (card.querySelector('.provider-title'));
		const body = document.createElement('div');
		body.className = 'provider-body';
		body.id = 'provider-body-' + p.id;
		while (title.nextSibling) { body.appendChild(title.nextSibling); }
		const head = document.createElement('button');
		head.type = 'button';
		head.className = 'provider-head';
		head.setAttribute('aria-controls', body.id);
		title.querySelectorAll('.ok, .warn, .tag, :scope > span:not(.provider-avatar)').forEach(el => el.remove());
		const offer = document.createElement('span');
		offer.className = 'provider-offer';
		offer.textContent = PROVIDER_OFFER[p.id] || (p.requiresApiKey ? 'API key' : 'No key needed');
		title.appendChild(offer);
		head.appendChild(title);
		card.classList.add('folded');
		card.append(head, body);
		const show = open => {
			head.setAttribute('aria-expanded', String(open));
			body.classList.toggle('hidden', !open);
			card.classList.toggle('open', open);
			if (open) { openRows.add(p.id); } else { openRows.delete(p.id); }
		};
		show(openRows.has(p.id));
		head.addEventListener('click', () => show(!openRows.has(p.id)));
	}

	// ---- Memory panel ----------------------------------------------------------
	/** @type {{ enabled: boolean, autoPropose: boolean, hasProject: boolean, trusted: boolean, tokens: number, types: string[], project?: any, user?: any } | null} */
	let memoryState = null;
	let memoryNewScope = 'project';
	/** Whether the "Not configured" provider group is open; null until the user toggles it. @type {boolean | null} */
	let unconfiguredOpen = null;
	/**
	 * A provider counts as configured once it has a key, an environment key, a sign-in or
	 * saved accounts, or (for the custom server) an address.
	 * @param {any} p
	 */
	function isProviderConfigured(p) {
		return !!(p.hasApiKey || p.hasEnvKey || p.authKind === 'oauth' || p.accounts?.length || (p.id === 'custom' && p.baseUrlOverride));
	}
	/** Last "Test connection" outcome per provider, shown on its card and kept across card rebuilds. */
	const testResults = {};
	/** @param {Element | null} card @param {{ ok: boolean, message: string, pending?: boolean } | undefined} result */
	function showTestResult(card, result) {
		const el = card?.querySelector('.test-result');
		if (!el) { return; }
		el.textContent = result ? result.message : '';
		el.className = 'test-result' + (result && !result.pending ? (result.ok ? ' ok' : ' bad') : '');
	}
	/** Providers whose account list the user has expanded; kept across the card rebuilds a refresh causes. */
	const openAccountPanels = new Set();
	let memoryNewType = 'note';
	/** The line being edited, by its exact text, so a re-render does not drop the edit box. */
	let memoryEditing = '';
	/** Clear buttons that were pressed once and now ask to be pressed again. */
	const memoryArmed = new Set();

	/** Posts a Memory panel request. */
	function memoryPost(message) {
		vscode.postMessage(message);
	}

	/**
	 * One button of a small button group (used instead of a native select, which the app's
	 * styling cannot reach). `pressed` marks the current choice.
	 * @param {HTMLElement} group @param {string[][]} options [value, label] pairs
	 * @param {string} current @param {(value: string) => void} onPick @param {string[]} [disabled] values to disable
	 */
	function buttonGroup(group, options, current, onPick, disabled = []) {
		group.textContent = '';
		for (const [value, label] of options) {
			const b = document.createElement('button');
			b.className = 'mini-button';
			b.textContent = label;
			b.disabled = disabled.includes(value);
			b.setAttribute('aria-pressed', String(value === current));
			b.addEventListener('click', () => onPick(value));
			group.appendChild(b);
		}
	}

	/**
	 * One saved line: its kind, text and date, with pin, edit and delete. A line from the
	 * pre-rename folder is shown but cannot be changed here.
	 * @param {any} e @param {string} scope
	 */
	function memoryRow(e, scope) {
		const row = document.createElement('div');
		row.className = 'skill-row mem-row' + (e.pinned ? ' pinned' : '') + (e.legacy ? ' legacy' : '');
		const info = document.createElement('div');
		info.className = 'skill-info';
		if (memoryEditing === e.raw && !e.legacy) {
			const input = document.createElement('input');
			input.type = 'text';
			input.className = 'settings-textarea mem-edit';
			input.maxLength = 300;
			input.value = e.text;
			const save = document.createElement('button');
			save.className = 'mini-button';
			save.textContent = 'Save';
			save.addEventListener('click', () => {
				memoryEditing = '';
				memoryPost({ type: 'memoryEdit', memoryScope: scope, memoryRaw: e.raw, memoryText: input.value });
			});
			const cancel = document.createElement('button');
			cancel.className = 'mini-button';
			cancel.textContent = 'Cancel';
			cancel.addEventListener('click', () => { memoryEditing = ''; renderMemory(); });
			input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { save.click(); } else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel.click(); } });
			info.append(input);
			const actions = document.createElement('div');
			actions.className = 'mem-actions';
			actions.append(save, cancel);
			row.append(info, actions);
			setTimeout(() => input.focus(), 0);
			return row;
		}
		if (e.type) {
			const tag = document.createElement('span');
			tag.className = 'mem-tag';
			tag.textContent = e.type + (e.pinned ? ' · pinned' : '');
			info.appendChild(tag);
		} else if (e.legacy) {
			const tag = document.createElement('span');
			tag.className = 'mem-tag';
			tag.textContent = 'from .openvs';
			info.appendChild(tag);
		}
		const text = document.createElement('span');
		text.className = 'mem-text';
		text.textContent = e.text;
		info.appendChild(text);
		if (e.date) {
			const d = document.createElement('div');
			d.className = 'skill-desc';
			d.textContent = e.date;
			info.appendChild(d);
		}
		row.appendChild(info);
		if (!e.legacy) {
			const actions = document.createElement('div');
			actions.className = 'mem-actions';
			const mk = (label, handler) => {
				const b = document.createElement('button');
				b.className = 'mini-button';
				b.textContent = label;
				b.addEventListener('click', handler);
				actions.appendChild(b);
			};
			if (e.type) {
				mk(e.pinned ? 'Unpin' : 'Pin', () => memoryPost({ type: 'memoryEdit', memoryScope: scope, memoryRaw: e.raw, memoryPinned: !e.pinned }));
			}
			mk('Edit', () => { memoryEditing = e.raw; renderMemory(); });
			if (scope === 'project') {
				// Moves the note into .stormcoder/rules.md, which is meant to be committed; asks twice because it changes who sees it.
				const key = 'share:' + e.raw;
				mk(memoryArmed.has(key) ? 'Click again to move to rules.md' : 'Share', () => {
					if (!memoryArmed.has(key)) { memoryArmed.add(key); renderMemory(); return; }
					memoryArmed.delete(key);
					memoryPost({ type: 'memoryShare', memoryScope: scope, memoryRaw: e.raw });
				});
			}
			mk('Delete', () => memoryPost({ type: 'memoryDelete', memoryScope: scope, memoryRaw: e.raw }));
			row.appendChild(actions);
		}
		return row;
	}

	/** Renders the whole Memory panel from the last state the host sent. */
	function renderMemory() {
		if (!els.memoryStatus || !memoryState) { return; }
		const st = memoryState;
		els.enableMemory.checked = !!st.enabled;
		els.memoryAutoPropose.checked = !!st.autoPropose;
		els.memoryAutoPropose.disabled = !st.enabled;
		els.memoryRecentRunsInput.disabled = !st.enabled;
		els.memoryStatus.textContent = !st.enabled
			? 'Memory is off: new chats start without it, and the agent cannot save or search notes.'
			: `New chats start with about ${st.tokens} tokens of memory.`
				+ (st.hasProject && !st.trusted ? ' This folder is not trusted, so its project memory is not read.' : '')
				+ (!st.hasProject ? ' No folder is open, so only your own notes apply.' : '');
		els.memorySuggestions.textContent = '';
		const waiting = (st.project && st.project.proposals) || [];
		if (waiting.length) {
			const h = document.createElement('div');
			h.className = 'settings-header';
			h.innerHTML = '<h2>Suggested notes</h2>';
			els.memorySuggestions.appendChild(h);
			for (const p of waiting) {
				const row = document.createElement('div');
				row.className = 'skill-row mem-row';
				const info = document.createElement('div');
				info.className = 'skill-info';
				const tag = document.createElement('span');
				tag.className = 'mem-tag';
				tag.textContent = p.type;
				const text = document.createElement('span');
				text.className = 'mem-text';
				text.textContent = p.text;
				const why = document.createElement('div');
				why.className = 'skill-desc';
				why.textContent = p.goal ? `After: ${p.goal}` : p.date;
				info.append(tag, text, why);
				const actions = document.createElement('div');
				actions.className = 'mem-actions';
				for (const [label, accept] of [['Accept', true], ['Dismiss', false]]) {
					const b = document.createElement('button');
					b.className = 'mini-button';
					b.textContent = String(label);
					b.addEventListener('click', () => memoryPost({ type: 'memoryProposal', memoryScope: 'project', suggestionId: p.id, suggestionAccept: accept }));
					actions.appendChild(b);
				}
				row.append(info, actions);
				els.memorySuggestions.appendChild(row);
			}
		}
		/** @type {Array<[HTMLElement, any, string, string]>} */
		const lists = [[els.memoryProject, st.project, 'project', 'Nothing saved for this project yet.'], [els.memoryUser, st.user, 'user', 'No personal notes yet.']];
		for (const [host, view, scope, empty] of lists) {
			host.textContent = '';
			const entries = (view && view.entries) || [];
			if (!entries.length) {
				const p = document.createElement('div');
				p.className = 'mem-empty';
				p.textContent = scope === 'project' && !st.trusted ? 'Not available until the folder is trusted.' : empty;
				host.appendChild(p);
			}
			for (const e of entries) { host.appendChild(memoryRow(e, scope)); }
		}
		if (memoryHasJournal(st)) {
			els.memoryProjectTitle.textContent = `This project (${st.project.journalRuns} run${st.project.journalRuns === 1 ? '' : 's'} journaled)`;
		} else {
			els.memoryProjectTitle.textContent = 'This project';
		}
		/** @type {Array<[HTMLElement, string]>} */
		const clears = [[els.memoryClearProject, 'project'], [els.memoryClearUser, 'user']];
		for (const [btn, scope] of clears) {
			btn.textContent = memoryArmed.has(scope) ? 'Click again to clear' : 'Clear';
			btn.classList.toggle('hidden', scope === 'user' ? !st.user : !st.project);
		}
		// Project notes cannot be written until the folder is trusted: default to personal notes.
		if (!st.trusted && memoryNewScope === 'project') { memoryNewScope = 'user'; }
		buttonGroup(els.memoryNewScope, [['project', 'This project'], ['user', 'Every project']], memoryNewScope, v => { memoryNewScope = v; renderMemory(); }, st.trusted ? [] : ['project']);
		buttonGroup(els.memoryNewType, (st.types || []).map(t => [t, t]), memoryNewType, v => { memoryNewType = v; renderMemory(); });
	}

	/** @param {{ project?: any }} st */
	function memoryHasJournal(st) {
		return !!(st.project && typeof st.project.journalRuns === 'number');
	}

	/** Updates the one-line outcome under the memory status. @param {string | undefined} message @param {boolean | undefined} isError */
	function memoryFeedback(message, isError) {
		if (!els.memoryNotice) { return; }
		els.memoryNotice.textContent = message || '';
		els.memoryNotice.classList.toggle('mem-error', !!isError);
	}

	/** Renders the skills section in the settings panel. */
	function renderSkillList() {
		if (!els.skillList) { return; }
		els.skillList.innerHTML = '';
		for (const skill of skillsList) {
			const active = activeSkills.includes(skill.id);
			const row = document.createElement('div');
			row.className = 'skill-row' + (active ? ' active' : '');
			row.innerHTML = `
				<div class="skill-info">
					<strong>${escapeHtml(skill.name)}</strong> <code>/skill ${escapeHtml(skill.id)}</code>
					<div class="skill-desc">${escapeHtml(skill.description || '')}</div>
				</div>
				<button class="skill-toggle">${active ? 'Deactivate' : 'Activate'}</button>`;
			row.querySelector('.skill-toggle')?.addEventListener('click', () => {
				vscode.postMessage({ type: 'toggleSkill', text: skill.id });
			});
			els.skillList.appendChild(row);
		}
	}

	/**
	 * A designed empty state: an icon tile, a headline and a sentence on what to do next.
	 * @param {string} kind selects the icon in CSS (`history`, `mcp`)
	 * @param {string} title
	 * @param {string} text
	 */
	function emptyCard(kind, title, text) {
		const card = document.createElement('div');
		card.className = `empty-card empty-card-${kind}`;
		const icon = document.createElement('div');
		icon.className = 'empty-card-icon';
		const h = document.createElement('strong');
		h.textContent = title;
		const p = document.createElement('p');
		p.textContent = text;
		card.append(icon, h, p);
		return card;
	}

	/** Renders MCP server status lines in the settings panel. */
	function renderMcpList(status, toolCount, engineServers) {
		if (!els.mcpList) { return; }
		els.mcpList.innerHTML = '';
		const noServers = !status || !status.length || (status.length === 1 && /no mcp servers/i.test(status[0]));
		if (!toolCount && !engineServers && noServers) {
			els.mcpList.appendChild(emptyCard('mcp', 'No MCP servers yet', 'Add one to give the agent databases, browsers and APIs.'));
			return;
		}
		const summary = document.createElement('div');
		summary.className = 'mcp-summary';
		summary.textContent = engineServers > 0
			? `${engineServers} MCP server${engineServers === 1 ? '' : 's'} will be connected by the Claude Code engine in Agent chats.`
			: toolCount > 0
				? `${toolCount} MCP tool${toolCount === 1 ? '' : 's'} available to the agent.`
				: 'No MCP tools available yet.';
		els.mcpList.appendChild(summary);
		for (const line of status || []) {
			const row = document.createElement('div');
			row.className = 'mcp-row' + (line.includes('failed') || line.includes('skipped') ? ' warn' : '');
			row.textContent = line;
			els.mcpList.appendChild(row);
		}
	}

	const ENGINE_OPTIONS = [
		{ value: 'builtin', label: 'Built-in agent', desc: 'Stormcoder\'s own agent loop, tools and Auto mode.' },
		{ value: 'claude-code', label: 'Claude Code engine', desc: 'The Claude Code harness with any provider and model you pick. Needs the Claude Agent SDK, which Stormcoder can install for you.' },
	];
	/** What the host reports about the engine: the setting, what is running, and the SDK on disk. */
	let engineConfig = { selected: 'builtin', running: 'builtin', installed: '', loaded: '', fastModel: '', installing: false, notice: '' };
	/** A fast-model value sent to the host and not yet confirmed back in a config message. */
	let pendingFastModel = /** @type {string | null} */ (null);
	/** Whether the notice line is currently showing a message the host sent (an install problem). */
	let hostNoticeShown = false;

	/** Renders the Agent-engine cards, SDK status and buttons (radio-style, one selected). */
	/** Price tier from a model's name, mirroring `src/providers/modelCost.ts` (the page cannot import it): 0 is cheapest. */
	function costTier(id) {
		if (/nano|lite|tiny|\b1b\b|-1b\b/i.test(id)) { return 0; }
		if (/(?<![a-z])mini(?![a-z])|ministral|small|instant|haiku|flash|\b[2-9]b\b|-[2-9]b\b/i.test(id)) { return 1; }
		if (/(?<![a-z])pro(?![a-z])|opus|\bmax\b|ultra|-high\b|thinking/i.test(id)) { return 3; }
		return 2;
	}

	/** The first dotted number of a model id, as numbers, for ordering versions. @param {string} id */
	function versionOf(id) {
		const m = /(\d+(?:\.\d+)*)/.exec(id);
		return m ? m[1].split('.').map(Number) : [0];
	}

	/** Cheapest first; within a price tier the older version leads. @param {string[]} ids */
	function byCheapest(ids) {
		return [...ids].sort((a, b) => {
			if (costTier(a) !== costTier(b)) { return costTier(a) - costTier(b); }
			const va = versionOf(a);
			const vb = versionOf(b);
			for (let i = 0; i < Math.max(va.length, vb.length); i++) {
				if ((va[i] || 0) !== (vb[i] || 0)) { return (va[i] || 0) - (vb[i] || 0); }
			}
			return 0;
		});
	}

	/** Providers the user has a key for (a subscription sign-in is not a key). */
	function keyedProviders() { return providers.filter(p => p.hasApiKey || p.hasEnvKey); }

	const requestedCatalogs = new Set();
	/** Asks the host for a provider's live model list once, for the pickers that offer it. @param {string} id */
	function ensureCatalog(id) {
		if (fetchedModels[id] || requestedCatalogs.has(id)) { return; }
		requestedCatalogs.add(id);
		vscode.postMessage({ type: 'listModels', provider: id });
	}

	/** Adds an <option> to a select or group and returns it. @param {Node} parent @param {string} value @param {string} text */
	function addOption(parent, value, text) {
		const opt = document.createElement('option');
		opt.value = value;
		opt.textContent = text;
		parent.appendChild(opt);
		return opt;
	}

	/**
	 * Fills the engine's fast-model picker: "Automatic" (the cheapest linked model) and every model the
	 * user's linked providers list right now, cheapest first. A saved value no longer offered stays
	 * visible, so the page never shows something other than what is stored.
	 */
	function fillEngineFastSelect() {
		const sel = els.engineFastSelect;
		if (!sel) { return; }
		const current = engineConfig.fastModel || '';
		clearOptions(sel);
		addOption(sel, '', 'Automatic · cheapest linked');
		let found = current === '';
		for (const p of keyedProviders()) {
			ensureCatalog(p.id);
			const ids = byCheapest((fetchedModels[p.id] || []).map(e => e.id));
			if (!ids.length) { continue; }
			const group = document.createElement('optgroup');
			group.label = p.label;
			for (const id of ids) {
				addOption(group, p.id + ':' + id, id);
				if (p.id + ':' + id === current) { found = true; }
			}
			sel.appendChild(group);
		}
		if (!found) { addOption(sel, current, current + ' · not in your linked list'); }
		sel.value = current;
	}

	/** A model that can transcribe speech, by name. */
	const SPEECH_MODEL = /whisper|transcribe|stt|speech|parakeet|canary/i;
	/** What the host uses when no speech model is chosen. @param {string} provider */
	function defaultVoiceModel(provider) { return provider === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1'; }

	/**
	 * Voice settings: only providers with an API key can be chosen (the others stay listed, greyed, with
	 * the reason), and the model list is the chosen provider's own speech models, not a blank box.
	 */
	function fillVoiceSelects() {
		const provSel = els.voiceProviderSelect;
		const modelSel = els.voiceModelSelect;
		const chosen = generalConfig.voiceProvider || 'off';
		if (provSel) {
			for (const opt of [...provSel.options]) {
				if (opt.value === 'off') { continue; }
				const p = providers.find(x => x.id === opt.value);
				const base = opt.dataset.label || (opt.dataset.label = opt.textContent.replace(/ · .*$/, ''));
				const usable = opt.value === 'custom' ? !!(p && (p.baseUrlOverride || p.hasApiKey)) : !!(p && (p.hasApiKey || p.hasEnvKey) && p.authKind !== 'oauth');
				opt.disabled = !usable && opt.value !== chosen;
				opt.textContent = usable || opt.value === chosen ? base : base + (opt.value === 'custom' ? ' · set an address first' : ' · no API key');
			}
			provSel.value = chosen;
		}
		if (!modelSel) { return; }
		const current = generalConfig.voiceModel || '';
		clearOptions(modelSel);
		addOption(modelSel, '', chosen === 'off' ? 'Provider default' : 'Provider default · ' + defaultVoiceModel(chosen));
		modelSel.disabled = chosen === 'off';
		let found = current === '';
		if (chosen !== 'off') {
			ensureCatalog(chosen);
			const all = (fetchedModels[chosen] || []).map(e => e.id);
			// A self-hosted server may name its speech models anything, so it is offered everything it lists.
			for (const id of chosen === 'custom' ? all : all.filter(m => SPEECH_MODEL.test(m))) {
				addOption(modelSel, id, id);
				if (id === current) { found = true; }
			}
		}
		if (!found) { addOption(modelSel, current, current + ' · saved'); }
		modelSel.value = current;
	}

	function renderEngine() {
		if (!els.engineList) { return; }
		const held = focusedCard(els.engineList);
		els.engineList.innerHTML = '';
		for (const opt of ENGINE_OPTIONS) {
			const selected = engineConfig.selected === opt.value;
			const card = document.createElement('div');
			card.className = 'approval-card' + (selected ? ' active' : '');
			card.setAttribute('role', 'radio');
			card.setAttribute('aria-checked', selected ? 'true' : 'false');
			card.dataset.value = opt.value;
			card.tabIndex = selected ? 0 : -1;
			const tag = engineConfig.running === opt.value ? 'running' : selected ? 'after restart' : '';
			card.innerHTML = `
				<div class="approval-head"><strong>${escapeHtml(opt.label)}</strong>
					${tag ? `<span class="tag">${tag}</span>` : ''}</div>
				<div class="approval-desc">${escapeHtml(opt.desc)}</div>`;
			// The selected card is inert, except the Claude Code one when its SDK has gone missing: that installs it.
			const needsSdk = opt.value === 'claude-code' && !engineConfig.installed;
			const choose = () => { if (!engineConfig.installing && (!selected || needsSdk)) { vscode.postMessage({ type: 'setEngine', engine: opt.value }); } };
			card.addEventListener('click', choose);
			card.addEventListener('keydown', (e) => cardKeys(e, card, choose));
			els.engineList.appendChild(card);
		}
		focusCard(els.engineList, held);
		const pending = engineConfig.selected !== engineConfig.running;
		const sdk = engineConfig.installed
			? `Claude Agent SDK ${engineConfig.installed} is installed.${engineConfig.loaded && engineConfig.loaded !== engineConfig.installed ? ' Restart to use this version.' : ''}`
			: 'The Claude Agent SDK is not installed. It is a separate package under Anthropic\'s own terms; choosing the Claude Code engine offers to download it.';
		const label = (ENGINE_OPTIONS.find(o => o.value === engineConfig.selected) || ENGINE_OPTIONS[0]).label;
		let status = pending ? `${sdk} Restart Stormcoder to switch to the ${label}.` : sdk;
		if (engineConfig.selected === 'claude-code' && !engineConfig.installed) {
			status = 'The Claude Code engine is selected but its SDK is not installed, so messages use the built-in agent until it is. Install it below.';
		}
		if (engineConfig.installing) { status = 'Downloading the Claude Agent SDK…'; }
		if (els.engineStatus) { els.engineStatus.textContent = status; }
		if (els.engineInstall) {
			els.engineInstall.textContent = engineConfig.installed ? 'Update Claude Agent SDK' : 'Install Claude Agent SDK';
			els.engineInstall.toggleAttribute('disabled', engineConfig.installing);
		}
		els.engineRestart?.toggleAttribute('disabled', false);
		// What to tell the user under the field: an install problem, or what happened to the value just saved.
		if (els.engineNotice) {
			if (engineConfig.notice) {
				els.engineNotice.textContent = engineConfig.notice;
				hostNoticeShown = true;
			} else if (hostNoticeShown) {
				els.engineNotice.textContent = ''; // the problem it described is over
				hostNoticeShown = false;
			} else if (pendingFastModel !== null) {
				els.engineNotice.textContent = engineConfig.fastModel === pendingFastModel
					? (pendingFastModel ? 'Saved. The engine uses it from its next request.' : 'Saved. The engine picks the cheapest linked model for background requests.')
					: 'That choice was not accepted.';
				pendingFastModel = null;
			}
		}
		els.engineRestart?.classList.toggle('hidden', !pending);
		fillEngineFastSelect();
	}

	/** Renders the Agent-permissions cards in the settings panel (radio-style, one active). */
	function renderApprovalList() {
		if (!els.approvalList) { return; }
		const held = focusedCard(els.approvalList);
		els.approvalList.innerHTML = '';
		els.approvalList.setAttribute('role', 'radiogroup');
		els.approvalList.setAttribute('aria-label', 'Agent permissions');
		for (const opt of APPROVAL_OPTIONS) {
			const active = approval === opt.value;
			const card = document.createElement('div');
			card.className = 'approval-card' + (active ? ' active' : '');
			card.dataset.value = opt.value;
			card.setAttribute('role', 'radio');
			card.setAttribute('aria-checked', String(active));
			card.tabIndex = active ? 0 : -1;
			card.innerHTML = `
				<div class="approval-head"><strong>${escapeHtml(opt.label)}</strong>
					${active ? '<span class="tag">active</span>' : ''}</div>
				<div class="approval-desc">${escapeHtml(opt.desc)}</div>`;
			const choose = () => { setApproval(opt.value); renderApprovalList(); };
			card.addEventListener('click', choose);
			card.addEventListener('keydown', e => cardKeys(e, card, choose));
			els.approvalList.appendChild(card);
		}
		focusCard(els.approvalList, held);
	}

	/**
	 * The commands allowed for good in this project, each with a way to take it back.
	 * @param {{ command: string, dir: string }[]} commands
	 */
	function renderSavedCommands(commands) {
		if (!els.savedCommands) { return; }
		els.savedCommands.textContent = '';
		if (!commands.length) {
			const none = document.createElement('p');
			none.className = 'hint';
			none.textContent = 'None yet. Choose "Always allow in this project" on a command\'s card to add it here.';
			els.savedCommands.append(none);
			return;
		}
		for (const { command, dir } of commands) {
			const row = document.createElement('div');
			row.className = 'saved-command';
			const text = document.createElement('code');
			text.textContent = command;
			const where = document.createElement('span');
			where.className = 'saved-command-dir';
			where.textContent = dir ? `in ${dir}` : '';
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'mini-button';
			remove.textContent = 'Remove';
			remove.setAttribute('aria-label', `Remove ${command}`);
			remove.addEventListener('click', () => vscode.postMessage({ type: 'savedCommands', forget: { command, dir } }));
			row.append(text, where, remove);
			els.savedCommands.append(row);
		}
	}

	/**
	 * Keys on a card that is one choice of a group: arrows move between the cards, Enter or Space
	 * chooses. Moving does not choose, because these choices matter (Full Auto, a download).
	 * @param {KeyboardEvent} e @param {HTMLElement} card @param {() => void} choose
	 */
	function cardKeys(e, card, choose) {
		if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); return; }
		const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
		if (!step || !card.parentElement) { return; }
		e.preventDefault();
		const cards = /** @type {HTMLElement[]} */ ([...card.parentElement.children]);
		cards[(cards.indexOf(card) + step + cards.length) % cards.length].focus();
	}

	/** The value of the card that has the keyboard, so a redraw can give it back. @param {HTMLElement} list */
	function focusedCard(list) {
		const el = document.activeElement;
		return el instanceof HTMLElement && list.contains(el) ? el.dataset.value : undefined;
	}

	/** @param {HTMLElement} list @param {string | undefined} value */
	function focusCard(list, value) {
		if (value === undefined) { return; }
		const card = [...list.children].find(c => c instanceof HTMLElement && c.dataset.value === value);
		if (card instanceof HTMLElement) { card.focus({ preventScroll: true }); }
	}

	/** Applies an approval level locally and persists it via the host. */
	function setApproval(value) {
		approval = value;
		if (els.approvalSelect) { els.approvalSelect.value = value; }
		vscode.postMessage({ type: 'setApproval', approval: value });
	}

	function renderAutoRouting() {
		els.autoRoutingList.innerHTML = '';
		roleModelFillers.clear();
		for (const r of autoConfig.roles || []) {
			const pinned = r.source === 'configured';
			const row = document.createElement('div');
			row.className = 'role-row' + (r.ready ? '' : ' not-ready');
			row.dataset.role = r.role;
			const provOpts = ['<option value="">Auto-select</option>']
				.concat(providers.map(p =>
					`<option value="${escapeHtml(p.id)}"${pinned && p.id === r.providerId ? ' selected' : ''}>${escapeHtml(p.label)}</option>`))
				.join('');
			const sourceText = pinned
				? 'pinned'
				: `auto → ${escapeHtml(shortModel(r.model) || '—')}${r.ready ? '' : ' (not ready)'}`;
			row.innerHTML = `
				<div class="role-head"><strong>${escapeHtml(r.roleLabel)}</strong>
					<span class="role-source">${sourceText}</span></div>
				<div class="role-controls">
					<select class="role-provider" aria-label="${escapeHtml(r.roleLabel)} provider">${provOpts}</select>
					<select class="role-model" aria-label="${escapeHtml(r.roleLabel)} model"></select>
				</div>
				<input class="role-model-custom hidden" type="text" placeholder="Exact model id, e.g. vendor/model-name" />
				${r.problem ? `<div class="role-problem">${escapeHtml(r.problem)}</div>` : ''}`;
			const provSel = withSelectButton(/** @type {HTMLSelectElement} */ (row.querySelector('.role-provider')));
			const modelSel = withSelectButton(/** @type {HTMLSelectElement} */ (row.querySelector('.role-model')));
			const customInput = /** @type {HTMLInputElement} */ (row.querySelector('.role-model-custom'));
			/** The model this row is pinned to right now — survives catalog refreshes and provider re-renders. */
			let pinnedModel = pinned ? r.model : '';
			const save = () => {
				vscode.postMessage(provSel.value && pinnedModel
					? { type: 'setRole', role: r.role, provider: provSel.value, model: pinnedModel }
					: { type: 'setRole', role: r.role, provider: '', model: '' });
			};
			// A <select> of what the provider actually offers, not a free-text box over a
			// <datalist>: Chromium filters a datalist's suggestions by the text already in the
			// box, so a pinned role only ever offered the one or two ids that happened to contain
			// its current value — the list looked random and never showed the real catalog.
			const fill = () => {
				const providerId = provSel.value;
				clearOptions(modelSel);
				if (!providerId) {
					const o = document.createElement('option');
					o.value = '';
					o.textContent = r.model ? `Auto → ${shortModel(r.model)}` : 'Chosen automatically';
					modelSel.appendChild(o);
					modelSel.disabled = true;
					customInput.classList.add('hidden');
					return;
				}
				modelSel.disabled = false;
				const p = providers.find(x => x.id === providerId);
				const live = fetchedModels[providerId] || [];
				// Only what the provider reports: hardcoded suggestions can name models the account
				// does not have, and a pinned role never substitutes them.
				const ids = live.map(e => e.id);
				const add = (id, label) => {
					const o = document.createElement('option');
					o.value = id;
					o.textContent = label;
					modelSel.appendChild(o);
				};
				if (!ids.length) {
					add('', modelErrors[providerId] ? 'Couldn’t load models'
						: (p && p.requiresApiKey && !p.hasApiKey) ? 'Add a key to list models' : 'Loading models…');
				}
				const known = new Set(ids);
				if (pinnedModel && !known.has(pinnedModel)) {
					add(pinnedModel, `${pinnedModel}  · not in catalog`);
				}
				for (const id of ids) {
					const entry = live.find(e => e.id === id);
					add(id, id + (modelSupportsTools(p, id) ? '  · tools' : '') + (entry && entry.free ? '  · free' : ''));
				}
				add(CUSTOM_MODEL, 'Custom model id…');
				// A provider switch has no model yet; take the first one the catalog reports as
				// soon as it arrives, so the row is never left pinned to nothing.
				if (!pinnedModel && ids.length) {
					pinnedModel = ids[0];
					save();
				}
				modelSel.value = pinnedModel || '';
				if (modelSel.value !== pinnedModel) { modelSel.selectedIndex = -1; }
				modelSel.title = modelErrors[providerId]
					? `Couldn't load models: ${modelErrors[providerId]}`
					: (live.length ? `${live.length} models from ${p ? p.label : providerId}` : 'Loading the live catalog…');
			};
			const ensureLiveModels = (providerId) => {
				if (!providerId || fetchedModels[providerId]) { return; }
				// Skip providers with no credentials: listModels would just fail — it's
				// re-requested once a key is saved, since saving one re-posts the config.
				const p = providers.find(x => x.id === providerId);
				if (p && p.requiresApiKey && !p.hasApiKey) { return; }
				vscode.postMessage({ type: 'listModels', provider: providerId });
			};
			roleModelFillers.set(r.role, { providerOf: () => provSel.value, fill });
			fill();
			ensureLiveModels(provSel.value);
			provSel.addEventListener('change', () => {
				ensureLiveModels(provSel.value);
				customInput.classList.add('hidden');
				// A model the previous provider offered cannot follow the switch: pinning
				// `anthropic:meta/llama-3.3-70b-instruct` 404s on the first request of every
				// Auto run and, being pinned, is never substituted. Keep it only if the new
				// provider offers it too, else take that provider's first model.
				const offered = (fetchedModels[provSel.value] || []).map(e => e.id);
				if (!provSel.value || !offered.includes(pinnedModel)) {
					pinnedModel = provSel.value ? (offered[0] || '') : '';
				}
				fill();
				save();
			});
			modelSel.addEventListener('change', () => {
				if (modelSel.value === CUSTOM_MODEL) {
					customInput.classList.remove('hidden');
					customInput.value = pinnedModel;
					// Later than the menu, which hands the keyboard back to its button as it closes.
					setTimeout(() => customInput.focus(), 0);
					fill();
					return;
				}
				customInput.classList.add('hidden');
				pinnedModel = modelSel.value;
				save();
			});
			customInput.addEventListener('change', () => {
				const value = customInput.value.trim();
				if (!value) { return; }
				pinnedModel = value;
				customInput.classList.add('hidden');
				fill();
				save();
			});
			els.autoRoutingList.appendChild(row);
			// The searchable menu every other picker has (shell/frame.js); without it these stay native selects.
			const picker = /** @type {any} */ (window).StormPicker;
			if (picker) { picker.build(provSel); picker.build(modelSel); }
		}
		if (els.enableReview) { els.enableReview.checked = !!autoConfig.reviewEnabled; }
		if (els.enableDecompose) { els.enableDecompose.checked = !!autoConfig.decompose; }
	}

	// ---- History panel ----------------------------------------------------------

	function openHistoryPanel() {
		els.settingsPanel.classList.add('hidden');
		els.historySearch.value = '';
		historyMatches = new Map();
		renamingHistory = '';
		els.historyPanel.classList.remove('hidden');
		renderHistoryPanel();
		(history.length ? els.historySearch : els.closeHistory)?.focus();
	}

	/** Chats whose text mentions the search, by id, with the words around it. @type {Map<string, string>} */
	let historyMatches = new Map();
	let historySearchTimer = 0;
	/** The chat whose title is being edited. */
	let renamingHistory = '';

	/** Narrows the list as the search is typed: titles at once, what was said once the host has looked. */
	function searchHistory() {
		historyMatches = new Map();
		renderHistoryPanel();
		clearTimeout(historySearchTimer);
		const query = els.historySearch.value.trim();
		if (query.length < 2) { return; }
		historySearchTimer = window.setTimeout(() => vscode.postMessage({ type: 'searchHistory', query }), 200);
	}

	/** How long a deleted conversation can still be brought back. */
	const HISTORY_UNDO_MS = 6000;
	/** Conversations being deleted, with the timer that does it. @type {Map<string, number>} */
	const historyDeleting = new Map();

	function renderHistoryPanel() {
		const held = document.activeElement instanceof HTMLElement && els.historyList.contains(document.activeElement) ? document.activeElement : null;
		const heldAt = held ? `.${held.classList.contains('history-undo') ? 'history-undo' : 'history-info'}[data-id="${CSS.escape(held.dataset.id || '')}"]` : '';
		drawHistory();
		if (heldAt) { /** @type {HTMLElement | null} */ (els.historyList.querySelector(heldAt))?.focus({ preventScroll: true }); }
	}

	/** Fills the History panel from the archive. */
	function drawHistory() {
		els.historyList.innerHTML = '';
		els.historySearch.classList.toggle('hidden', !history.length);
		$('historyHint')?.classList.toggle('hidden', !history.length);
		if (!history.length) {
			els.historyList.appendChild(emptyCard('history', 'No saved chats yet', 'Close a chat tab and its conversation lands here, ready to reopen.'));
			return;
		}
		const query = els.historySearch.value.trim().toLowerCase();
		const shown = history.filter(h => !query || (h.title || '').toLowerCase().includes(query) || historyMatches.has(h.id));
		if (!shown.length) {
			const none = document.createElement('p');
			none.className = 'hint';
			none.textContent = 'No chat matches that.';
			els.historyList.appendChild(none);
			return;
		}
		for (const h of [...shown.filter(x => x.pinned), ...shown.filter(x => !x.pinned)]) {
			els.historyList.appendChild(historyRow(h, query));
		}
	}

	/**
	 * One closed chat: a click opens it; pin, rename and delete show on hover or focus.
	 * @param {{id:string,title:string,count:number,savedAt:number,pinned:boolean}} h
	 * @param {string} query
	 */
	function historyRow(h, query) {
		const title = h.title || 'Untitled chat';
		const row = document.createElement('div');
		row.className = 'history-row' + (h.pinned ? ' pinned' : '');
		if (historyDeleting.has(h.id)) {
			row.classList.add('deleted');
			const said = document.createElement('span');
			said.setAttribute('role', 'status');
			said.textContent = `Deleted "${title}".`;
			const undo = document.createElement('button');
			undo.type = 'button';
			undo.className = 'mini-button history-undo';
			undo.dataset.id = h.id;
			undo.textContent = 'Undo';
			undo.addEventListener('click', () => {
				clearTimeout(historyDeleting.get(h.id));
				historyDeleting.delete(h.id);
				renderHistoryPanel();
				/** @type {HTMLElement | null} */ (els.historyList.querySelector(`.history-info[data-id="${CSS.escape(h.id)}"]`))?.focus();
			});
			row.append(said, undo);
			return row;
		}
		if (renamingHistory === h.id) {
			const input = document.createElement('input');
			input.className = 'history-rename';
			input.value = title;
			input.maxLength = 120;
			input.setAttribute('aria-label', 'Chat title');
			const finish = (/** @type {boolean} */ save) => {
				if (renamingHistory !== h.id) { return; }
				renamingHistory = '';
				const next = input.value.trim();
				if (save && next && next !== title) {
					h.title = next;
					vscode.postMessage({ type: 'renameHistory', historyId: h.id, title: next });
				}
				renderHistoryPanel();
			};
			input.addEventListener('keydown', e => {
				if (e.key === 'Enter') { e.preventDefault(); finish(true); }
				else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
			});
			input.addEventListener('blur', () => finish(true));
			row.appendChild(input);
			setTimeout(() => { input.focus(); input.select(); });
			return row;
		}
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'history-info';
		open.dataset.id = h.id;
		open.title = 'Reopen this conversation';
		const name = document.createElement('strong');
		name.textContent = title;
		const meta = document.createElement('span');
		meta.className = 'history-meta';
		meta.textContent = `${h.pinned ? 'Pinned · ' : ''}${relTime(h.savedAt)} · ${h.count} message${h.count === 1 ? '' : 's'}`;
		open.append(name, meta);
		const snippet = query && historyMatches.get(h.id);
		if (snippet) {
			const words = document.createElement('span');
			words.className = 'history-snippet';
			words.textContent = snippet;
			open.appendChild(words);
		}
		open.addEventListener('click', () => restoreChat(h.id));
		row.appendChild(open);
		const act = (/** @type {string} */ cls, /** @type {string} */ label, /** @type {string} */ svg, /** @type {() => void} */ run) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'history-action ' + cls;
			button.title = label;
			button.setAttribute('aria-label', `${label}: ${title}`);
			button.innerHTML = svg;
			button.addEventListener('click', run);
			row.appendChild(button);
		};
		act('history-pin', h.pinned ? 'Unpin' : 'Pin', icon('pin'), () => {
			h.pinned = !h.pinned;
			vscode.postMessage({ type: 'pinHistory', historyId: h.id, pinned: h.pinned });
			renderHistoryPanel();
		});
		act('history-edit', 'Rename', icon('pencil'), () => { renamingHistory = h.id; renderHistoryPanel(); });
		act('history-delete', 'Delete', icon('trash'), () => {
			// Gone for good only after a few seconds in which Undo is offered; closing the app before that keeps it.
			historyDeleting.set(h.id, window.setTimeout(() => {
				historyDeleting.delete(h.id);
				history = history.filter(x => x.id !== h.id);
				deleteHistory(h.id);
				if (!els.historyPanel.classList.contains('hidden')) { renderHistoryPanel(); }
			}, HISTORY_UNDO_MS));
			renderHistoryPanel();
			/** @type {HTMLElement | null} */ (els.historyList.querySelector(`.history-undo[data-id="${CSS.escape(h.id)}"]`))?.focus();
		});
		return row;
	}

	// ---- Modes ------------------------------------------------------------------

	function placeholderFor() {
		const s = cur();
		if (s && s.streaming) {
			return s.runMode === 'agent' && s.steerable !== false
				? 'Write to steer the agent while it works…'
				: 'Write your next message. It is sent when this answer is done…';
		}
		const m = curMode();
		return m === 'plan'
			? 'Describe what to plan. Nothing is changed yet…'
			: m === 'agent'
				? 'Give the agent a task. It can edit files and run commands…'
				: 'Ask anything about this project…';
	}

	/**
	 * Reflects the active session's mode in the mode picker and composer without posting a
	 * change — used whenever something other than the user's own mode pick may have changed
	 * which session (and thus which mode) is on screen: `switchSession`, `createSession`,
	 * `restoreSession`, or a `sessions` push from a remote client's own `setMode`.
	 */
	function syncModeUI() {
		const m = curMode();
		els.modeSelect.value = m;
		// The permissions pill only matters in Agent mode; keep the bar clean otherwise.
		els.approvalSelect?.classList.toggle('hidden', m !== 'agent');
		els.input.placeholder = placeholderFor();
		renderEffortSelect();
	}

	/** Sets the active session's mode: updates locally (optimistic — same-machine, effectively
	 * synchronous) and tells the host, which is what's authoritative on the next `sessions` push. */
	function setMode(next) {
		const s = cur();
		if (s) { s.mode = next; }
		syncModeUI();
		if (s) {
			vscode.postMessage({ type: 'setMode', sessionId: s.id, mode: next });
			renderPlanBar(s);
		}
	}

	// ---- Context ----------------------------------------------------------------

	function renderContext() {
		if (!currentContext) { els.contextChip.classList.add('hidden'); return; }
		els.contextChip.classList.remove('hidden');
		els.contextChip.innerHTML = `${icon('paperclip', 12)}<span class="chip-text">${escapeHtml(currentContext.label)}</span>`
			+ `<button type="button" id="removeCtx" class="chip-remove" title="Remove attachment" aria-label="Remove attachment">${icon('close', 10)}</button>`;
		els.contextChip.querySelector('#removeCtx')?.addEventListener('click', (e) => {
			e.preventDefault(); currentContext = null; renderContext();
		});
	}

	/**
	 * Turns a very large paste into the composer's attachment chip. Returns false, leaving
	 * the paste to land in the box as usual, when the text is short or something is already
	 * attached (there is one attachment slot and a paste must not silently replace it).
	 * @param {string} text
	 */
	function takeLargePaste(text) {
		if (text.length <= LARGE_PASTE_CHARS || currentContext) { return false; }
		const lines = text.split('\n').length;
		currentContext = { label: `Pasted text, ${lines} line${lines === 1 ? '' : 's'}`, content: `Pasted text:\n\n${text}` };
		renderContext();
		return true;
	}

	/**
	 * Ctrl/Cmd+Shift+S: parks the draft in the box so something else can be sent first, and
	 * brings it back when pressed again. With a draft in the box and one parked, the two swap,
	 * so neither is lost.
	 */
	function toggleStash() {
		const s = cur();
		if (!s) { return; }
		const draft = els.input.value;
		const parked = stashes[s.id] || '';
		if (!draft.trim() && !parked) { return; }
		if (draft.trim()) {
			delete stashes[s.id];
			const ids = Object.keys(stashes);
			if (ids.length >= MAX_STASHES) { delete stashes[ids[0]]; }
			stashes[s.id] = draft;
		} else {
			delete stashes[s.id];
		}
		els.input.value = parked;
		autoSize();
		saveState();
		renderStashChip();
	}

	/** Shows that this chat has a parked draft, with a click to bring it back. */
	function renderStashChip() {
		const s = cur();
		const parked = s ? stashes[s.id] : '';
		let chip = document.getElementById('stashChip');
		if (!parked) { chip?.remove(); return; }
		if (!chip) {
			chip = document.createElement('button');
			chip.id = 'stashChip';
			chip.className = 'stash-chip';
			/** @type {HTMLButtonElement} */ (chip).type = 'button';
			chip.addEventListener('click', toggleStash);
			els.contextChip.parentElement?.insertBefore(chip, els.contextChip);
		}
		chip.textContent = 'Stashed draft';
		chip.title = 'Bring the stashed draft back (Ctrl+Shift+S)';
	}

	function renderSkillChip() {
		const active = skillsList.filter(s => activeSkills.includes(s.id));
		if (!active.length) { els.skillChip.classList.add('hidden'); els.skillChip.innerHTML = ''; return; }
		els.skillChip.classList.remove('hidden');
		els.skillChip.innerHTML = active.map(skill =>
			`<span class="skill-chip-item">${icon('book', 12)}<span class="chip-text">${escapeHtml(skill.name)}</span>`
			+ `<button type="button" class="chip-remove" data-skill="${escapeHtml(skill.id)}" title="Deactivate this skill" aria-label="Deactivate skill">${icon('close', 10)}</button></span>`
		).join('');
		for (const link of els.skillChip.querySelectorAll('button[data-skill]')) {
			link.addEventListener('click', (e) => {
				e.preventDefault();
				vscode.postMessage({ type: 'toggleSkill', text: link.getAttribute('data-skill') });
			});
		}
	}

	/** What the box held, and in which chat, when an enhance was requested. @type {{ sessionId: string, text: string } | null} */
	let enhanceRequest = null;
	function enhance() {
		const text = els.input.value.trim();
		const s = cur();
		if (!text || !s || s.streaming || enhancing) { return; }
		enhanceRequest = { sessionId: s.id, text };
		enhancing = true;
		els.enhanceButton.disabled = true;
		els.enhanceButton.classList.add('busy');
		vscode.postMessage({ type: 'enhancePrompt', text, provider: selectedProvider, model: els.modelSelect.value });
	}
	function endEnhance() {
		enhancing = false;
		els.enhanceButton.disabled = false;
		els.enhanceButton.classList.remove('busy');
	}

	// ---- Send / streaming -------------------------------------------------------

	/**
	 * Reflects the ACTIVE session's state in the composer; other tabs stream on their
	 * own. The input stays enabled during a run: typed messages queue up (Ask/Plan)
	 * or steer the live agent run.
	 */
	function updateComposer() {
		const s = cur();
		const on = !!(s && s.streaming);
		els.sendButton.classList.toggle('hidden', on);
		els.stopButton.classList.toggle('hidden', !on);
		els.enhanceButton.disabled = on || enhancing;
		els.input.placeholder = placeholderFor();
		renderQueueChips();
	}

	/** Renders the active session's queued messages as removable chips above the input. */
	/**
	 * Mirrors a session's queue to the host, which owns it and hands it to every client in each
	 * `sessions` push. Nothing did after session state moved to the host — `saveState` keeps UI
	 * preferences only — so the next `sessions` push (opening or switching a tab mid-run)
	 * replaced this panel's queue with the host's empty one, and a follow-up typed during a run
	 * silently never sent. `pwa/app.js`'s `persistQueue` is the same call.
	 */
	function persistQueue(s) {
		vscode.postMessage({ type: 'setQueue', sessionId: s.id, queue: s.queue.slice() });
	}

	/**
	 * Adds a follow-up to a session's queue, with the files, images and text it should carry
	 * (kept in step with `queue`; the host only stores the text, so they are local).
	 * @param {Session} s
	 * @param {string} text
	 * @param {Extras} extras
	 */
	function pushQueue(s, text, extras) {
		const carried = s.queueExtras || (s.queueExtras = []);
		while (carried.length < s.queue.length) { carried.push({}); }
		carried.length = s.queue.length;
		s.queue.push(text);
		carried.push(extras);
		persistQueue(s);
	}

	/**
	 * Sends the next queued follow-up if the tab is idle and Stop has not paused the queue.
	 * @param {Session} s
	 * @param {boolean} [asked] the user asked for it, so it is an ordinary send and not the drain
	 *   that every connected device tries when a run ends
	 */
	function drainQueue(s, asked = false) {
		if (!s.queue.length || s.queuePaused || s.streaming) { return; }
		const next = /** @type {string} */ (s.queue.shift());
		const extras = (s.queueExtras && s.queueExtras.length === s.queue.length + 1 ? s.queueExtras.shift() : undefined) || {};
		persistQueue(s);
		if (s.id === activeSessionId) { renderQueueChips(); }
		if (slashCommand(next)) { postSlash(s, next, extras, !asked); return; }
		sendText(next, { ...extras, detached: true, fromQueue: !asked, mode: s.runMode && s.runMode !== 'edit' ? s.runMode : undefined }, s);
	}

	/** Takes what is attached to the composer, leaving it empty. @param {string} text @returns {Extras} */
	function takeExtras(text) {
		/** @type {Extras} */
		const extras = {};
		const mentions = collectMentions(text);
		if (mentions && mentions.length) { extras.mentions = mentions; }
		if (pendingImages.length) { extras.images = pendingImages; }
		if (currentContext) { extras.context = currentContext; }
		mentionPaths.clear();
		pendingImages = [];
		currentContext = null;
		renderImageChips();
		renderContext();
		return extras;
	}

	/** Stops the visible tab's run; queued follow-ups wait until the user resumes or clears them. */
	function stopActiveRun() {
		const s = cur();
		if (s && s.queue.length) { s.queuePaused = true; renderQueueChips(); }
		vscode.postMessage({ type: 'stop', sessionId: activeSessionId });
		// Stop goes away with the run; without this, focus would fall off the page with it.
		els.input.focus({ preventScroll: true });
	}

	function renderQueueChips() {
		if (!els.queueChips) { return; }
		const s = cur();
		els.queueChips.innerHTML = '';
		if (!s || !s.queue.length) {
			els.queueChips.classList.add('hidden');
			return;
		}
		els.queueChips.classList.remove('hidden');
		if (s.queuePaused) {
			const note = document.createElement('span');
			note.className = 'queue-chip queue-paused';
			note.setAttribute('role', 'status');
			const label = document.createElement('span');
			label.className = 'chip-text';
			label.textContent = `Queue paused, ${s.queue.length} waiting`;
			const resume = document.createElement('button');
			resume.type = 'button';
			resume.className = 'queue-resume';
			resume.textContent = 'Resume';
			resume.addEventListener('click', () => {
				s.queuePaused = false;
				renderQueueChips();
				drainQueue(s, true);
			});
			const clear = document.createElement('button');
			clear.type = 'button';
			clear.className = 'queue-clear';
			clear.textContent = 'Clear';
			clear.addEventListener('click', () => {
				s.queue.length = 0;
				s.queueExtras = [];
				s.queuePaused = false;
				renderQueueChips();
				persistQueue(s);
			});
			note.append(label, resume, clear);
			els.queueChips.appendChild(note);
		}
		s.queue.forEach((text, index) => {
			const chip = document.createElement('span');
			chip.className = 'queue-chip';
			const extras = s.queueExtras && s.queueExtras.length === s.queue.length ? s.queueExtras[index] : undefined;
			const carries = !!extras && !!(extras.context || extras.images?.length);
			chip.title = text + (carries ? ' (with its attachment)' : '');
			chip.innerHTML = `${icon(carries ? 'paperclip' : 'clock', 12)}<span class="chip-text">${escapeHtml(text || 'Image')}</span>`
				+ `<button type="button" class="chip-remove" title="Remove from queue" aria-label="Remove queued message">${icon('close', 10)}</button>`;
			chip.querySelector('button')?.addEventListener('click', () => {
				s.queue.splice(index, 1);
				persistQueue(s);
				s.queueExtras?.splice(index, 1);
				if (!s.queue.length) { s.queuePaused = false; }
				renderQueueChips();
			});
			els.queueChips.appendChild(chip);
		});
	}

	/** Injects a steering message into the session's live agent run. */
	function steer(s, text) {
		const turnId = newTurnId();
		s.messages.push({ id: turnId, role: 'user', content: text, steering: true, unconfirmed: true });
		if (s.id === activeSessionId) {
			const body = appendMessageEl('user', text);
			body.parentElement?.classList.add('steering');
			if (body.parentElement) { body.parentElement.dataset.turn = turnId; }
			addBadge(body.parentElement, 'Steering');
			scrollToBottom(true);
		}
		saveState();
		// Optimistic: the bubble says "delivered" before the host has said it can be. The
		// host bounces it back (see 'steerRejected') when the run has no agent loop, and
		// undoSteer puts it in the queue instead — where the user can see and edit it.
		// Stamped with the run it was typed into, exactly like every other run-scoped
		// message. Without it a correction typed as one run finished was delivered to
		// whichever run started next in this tab — the user watched their instruction be
		// applied to the wrong task.
		vscode.postMessage({ type: 'steer', sessionId: s.id, runId: s.runId, turnId, text });
	}

	/** Takes a turn that was only shown here out of the transcript again. @param {Session} s @param {string} turnId */
	function dropTurn(s, turnId) {
		const at = turnId ? s.messages.findIndex(m => m.id === turnId) : -1;
		if (at < 0) { return; }
		s.messages.splice(at, 1);
		if (s.id === activeSessionId) { els.messages.querySelector(`[data-turn="${CSS.escape(turnId)}"]`)?.remove(); }
	}

	/**
	 * Takes back a steering message the host could not deliver and queues it as an ordinary
	 * follow-up, sent when the run finishes. The optimistic turn is removed from both the
	 * transcript and the DOM first — leaving it would send the model an instruction it was
	 * never given an answer to, and show the user a message that was silently ignored.
	 */
	function undoSteer(s, text, turnId) {
		dropTurn(s, turnId);
		// The bounce can arrive after the run already ended, and the queue is only drained
		// by the 'done' that has then been and gone — so send it straight away instead of
		// leaving it as a chip the user has to notice. Same mode the drain would have used.
		if (s.streaming) {
			pushQueue(s, text, {});
			if (s.id === activeSessionId) { renderQueueChips(); }
			return;
		}
		saveState();
		sendText(text, { detached: true, mode: s.runMode && s.runMode !== 'edit' ? s.runMode : undefined }, s);
	}

	// ---- Working indicator ------------------------------------------------------
	// Claude-style "…doing something" feedback: an empty streaming bubble immediately
	// shows a whimsical cycling verb + elapsed time, so a queued or slow model never
	// looks like the chat went idle. The first real token replaces it.

	// Seven lists on purpose. The plain verbs read as "a mind is working" and carry the message; the
	// others are the character. A pick rolls the list first (20% plain, 16% Asgard, 13% storm, 13%
	// doomsday, 8% Doom and gauntlet, 10% Spider-Man, 20% quest) so no list drowns the others.
	const PLAIN_WORDS = [
		'Thinking',
		'Pondering',
		'Musing',
		'Imagining',
		'Percolating',
		'Noodling',
		'Brewing',
		'Cogitating',
		'Ruminating',
		'Marinating',
		'Conjuring',
		'Untangling',
		'Scheming',
		'Simmering',
		'Whirring',
		'Crunching',
		'Focusing',
		'Deliberating',
		'Reticulating splines',
		'Herding tokens',
		'Warming neurons',
		'Wrangling bits',
	];
	const ASGARD_WORDS = [
		'Summoning lightning', 'Swinging Stormcoder', 'Charging Stormbreaker', 'Calling the storm',
		'Gathering thunder', 'Proving worthy', 'Sharpening the axe', 'Consulting Heimdall',
		'Opening the Bifrost', 'Channeling the Odinforce', 'Rousing Asgard', 'Waking the Warriors Three',
		'Out-scheming Loki', 'Assembling the Avengers', 'Rallying the Revengers', 'Consulting the Ancient One',
		'Checking 14,000,605 outcomes', 'Bargaining with the Grandmaster',
	];
	const STORM_WORDS = [
		'Gathering clouds', 'Charging the coil', 'Chasing lightning', 'Tracing the thunder',
		'Reading the wind', 'Grounding the current', 'Sparking ideas', 'Arcing between files',
		'Bottling lightning', 'Measuring the surge', 'Tempering the diff', 'Forging a patch',
		'Following the static', 'Rewiring the stack', 'Tuning the flux',
	];

	const VILLAIN_WORDS = [
		'Consulting Doctor Doom', 'Doom has foreseen this', 'Reciting Latverian decrees', 'Forging Doombots',
		'Gazing from behind the iron mask', 'Bowing before Doom', 'Snapping the gauntlet', 'Gathering the Infinity Stones',
		'Doom is never wrong',
	];
	const SPIDER_WORDS = [
		'Spinning a web', 'Tingling spider-sense', 'Swinging between skyscrapers', 'Thwip!',
		'Crawling the walls', 'Catching bugs in the web', 'Great power, great responsibility', 'Your friendly neighborhood agent',
		'Slinging web fluid', 'Dodging with spider-sense',
	];
	const DOOM_WORDS = [
		'Counting down to doomsday', 'Reading the Doomsday Clock', 'Awaiting the apocalypse', 'Ragnarok incoming',
		'Summoning Surtur', 'Binding Fenrir', 'Descending into Hel',
		'Staring into the abyss', 'Feeding the black hole', 'Dodging asteroids', 'Cracking the planet',
		'Brewing Armageddon', 'Awakening Galactus', 'Eclipsing the sun', 'Forging the end times',
		'Outrunning the singularity', 'Crossing the event horizon', 'Sifting the ashes', 'Bracing for impact',
		'Watching the sky fall', 'Racing the extinction event',
	];
	const QUEST_WORDS = [
		'Igniting the boosters', 'Plotting a course for orbit', 'Waiting for liftoff',
		'Finding true north', 'Charting unknown code', 'Checking the compass',
		'Mixing the potion', 'Adding a pinch of logic', 'Waiting for the right bubbles',
		'Gazing into the crystal ball', 'Asking the mist for answers',
		'Trying every key', 'Unlocking the next step',
		'Stoking the campfire', 'Adding another log',
		'Digging for treasure', 'Prying the chest open',
		'Raising the shields', 'Holding the line', 'Guarding the tests',
		'Drawing the blade', 'Slaying the last bug', 'Cutting through the noise',
		'Leafing through the spellbook', 'Deciphering the margins', 'Reading the fine print',
		'Following the clues', 'Searching for fingerprints', 'Looking closer',
		'Turning the gears', 'Oiling the machinery', 'Fitting the last cog',
		'Riding out the twister', 'Spinning up a whirlwind',
		'Keeping a cool head', 'Letting it crystallize', 'Freezing the bugs',
		'Waking the volcano', 'Letting the pressure build',
		'Releasing the kraken', 'Untangling the tentacles', 'Juggling eight things at once',
	];

	/**
	 * Lines that name what they show, by drawing: "Trying every key" always comes with the key. A line
	 * that is not here takes any drawing of its list. scripts/test-glyphs.mjs checks both sides.
	 * @type {Record<string, string[]>}
	 */
	const GLYPH_LINES = {
		hammer: ['Swinging Stormcoder', 'Proving worthy'],
		axe: ['Charging Stormbreaker', 'Sharpening the axe'],
		helm: ['Consulting Heimdall', 'Rousing Asgard', 'Waking the Warriors Three'],
		goldbolt: ['Summoning lightning'],
		cloud: ['Gathering clouds', 'Tracing the thunder', 'Reading the wind'],
		star: ['Sparking ideas'],
		brackets: ['Tempering the diff', 'Forging a patch', 'Rewiring the stack'],
		plasma: ['Charging the coil', 'Chasing lightning', 'Arcing between files', 'Bottling lightning', 'Measuring the surge', 'Following the static'],
		skull: ['Awaiting the apocalypse', 'Descending into Hel'],
		meteor: ['Dodging asteroids', 'Bracing for impact', 'Watching the sky fall'],
		blackhole: ['Staring into the abyss', 'Feeding the black hole', 'Outrunning the singularity', 'Crossing the event horizon'],
		hourglass: ['Counting down to doomsday', 'Reading the Doomsday Clock'],
		cracked: ['Cracking the planet'],
		doommask: ['Consulting Doctor Doom', 'Doom has foreseen this', 'Reciting Latverian decrees', 'Forging Doombots', 'Gazing from behind the iron mask', 'Bowing before Doom', 'Doom is never wrong'],
		gauntlet: ['Snapping the gauntlet', 'Gathering the Infinity Stones'],
		spider: ['Crawling the walls'],
		web: ['Spinning a web', 'Catching bugs in the web', 'Slinging web fluid'],
		rocket: ['Igniting the boosters', 'Plotting a course for orbit', 'Waiting for liftoff'],
		compass: ['Finding true north', 'Charting unknown code', 'Checking the compass'],
		potion: ['Mixing the potion', 'Adding a pinch of logic', 'Waiting for the right bubbles', 'Brewing', 'Percolating'],
		crystal: ['Gazing into the crystal ball', 'Asking the mist for answers', 'Imagining'],
		key: ['Trying every key', 'Unlocking the next step'],
		campfire: ['Stoking the campfire', 'Adding another log', 'Simmering', 'Warming neurons'],
		chest: ['Digging for treasure', 'Prying the chest open'],
		shield: ['Raising the shields', 'Holding the line', 'Guarding the tests'],
		sword: ['Drawing the blade', 'Slaying the last bug', 'Cutting through the noise'],
		spellbook: ['Leafing through the spellbook', 'Deciphering the margins', 'Reading the fine print', 'Conjuring'],
		magnifier: ['Following the clues', 'Searching for fingerprints', 'Looking closer', 'Focusing'],
		gears: ['Turning the gears', 'Oiling the machinery', 'Fitting the last cog', 'Whirring', 'Crunching'],
		twister: ['Riding out the twister', 'Spinning up a whirlwind'],
		snowflake: ['Keeping a cool head', 'Letting it crystallize', 'Freezing the bugs'],
		volcano: ['Waking the volcano', 'Letting the pressure build'],
		kraken: ['Releasing the kraken', 'Untangling the tentacles', 'Juggling eight things at once', 'Untangling'],
	};

	// The drawings beside the verb live in media/glyphs.js (StormGlyphs). The Asgard lines get the
	// hammer, axe, helm and golden bolt; the storm-and-code lines get Stormcoder's own line glyphs;
	// a plain verb draws from the Asgard and storm sets (never doom, which would make "Marinating" look
	// ominous). A line in GLYPH_LINES gets its own drawing, which is what makes "Charging Stormbreaker"
	// arrive with an axe rather than a cloud.
	// A missing glyphs.js (a stripped build, a blocked script) must cost the drawings, not the whole chat.
	const GLYPHS = typeof StormGlyphs === 'undefined'
		? { asgard: [], storm: [], doom: [], villain: [], spiderman: [], quest: [], all: [] }
		: StormGlyphs;
	const NEUTRAL_GLYPHS = [...GLYPHS.asgard, ...GLYPHS.storm];
	const GLYPH_SETS = { asgard: GLYPHS.asgard, storm: GLYPHS.storm, doom: GLYPHS.doom, villain: GLYPHS.villain, spider: GLYPHS.spiderman, quest: GLYPHS.quest, plain: NEUTRAL_GLYPHS };
	const WORD_POOLS = { plain: PLAIN_WORDS, asgard: ASGARD_WORDS, storm: STORM_WORDS, doom: DOOM_WORDS, villain: VILLAIN_WORDS, spider: SPIDER_WORDS, quest: QUEST_WORDS };
	/** The drawing a line always comes with. @type {Map<string, string>} */
	const LINE_GLYPH = new Map();
	for (const svg of GLYPHS.all) {
		const name = /-glyph (\w+)"/.exec(svg)?.[1] ?? '';
		for (const words of GLYPH_LINES[name] ?? []) { LINE_GLYPH.set(words, svg); }
	}
	let workingTimer = 0;
	let lastWorkingWord = '';
	let lastWordKind = 'plain';
	let lastGlyph = '';
	/** The live status strip, or null when the visible tab has nothing running. */
	let workingEl = null;

	/** Picks a verb, never the one already on screen nor one with the same drawing, and remembers which list it came from. */
	function pickWorkingWord() {
		let word = lastWorkingWord;
		while (word === lastWorkingWord || (lastGlyph && LINE_GLYPH.get(word) === lastGlyph)) {
			const roll = Math.random();
			const kind = roll < 0.2 ? 'plain' : roll < 0.36 ? 'asgard' : roll < 0.49 ? 'storm' : roll < 0.62 ? 'doom' : roll < 0.7 ? 'villain' : roll < 0.8 ? 'spider' : 'quest';
			const pool = WORD_POOLS[kind];
			word = pool[Math.floor(Math.random() * pool.length)];
			lastWordKind = kind;
		}
		lastWorkingWord = word;
		return word;
	}

	/** The drawing of the last verb, or any of its set's but the one already on screen. */
	function pickGlyph() {
		const own = LINE_GLYPH.get(lastWorkingWord);
		if (own) {
			lastGlyph = own;
			return own;
		}
		const set = GLYPH_SETS[lastWordKind];
		if (!set.length) { return ''; }
		let glyph = lastGlyph;
		while (glyph === lastGlyph && set.length > 1) {
			glyph = set[Math.floor(Math.random() * set.length)];
		}
		lastGlyph = glyph;
		return glyph;
	}

	/**
	 * A tool card's mark. It ignores the verb on screen: a skull or a web next to "read_file" is
	 * decoration with no line to explain it, so cards draw from the neutral Asgard and storm sets.
	 */
	function pickToolGlyph() {
		return NEUTRAL_GLYPHS.length ? NEUTRAL_GLYPHS[Math.floor(Math.random() * NEUTRAL_GLYPHS.length)] : '';
	}

	/** When each chat's current run started, for its total time. @type {Map<string, number>} */
	const runClock = new Map();
	/** Notes that a chat's run is starting now. @param {string} sessionId */
	function startRunClock(sessionId) {
		runClock.set(sessionId, Date.now());
		failedRuns.delete(sessionId);
		unreadChats.delete(sessionId);
	}

	/**
	 * When the current silence began. Reset on every sign of progress: the "no output" hint is
	 * about this wait, not about the run, whose own time the strip shows beside the activity.
	 */
	let workingSince = 0;
	/** Whether the provider-queue hint is currently on the strip. */
	let workingHintShown = false;

	function stopWorking() {
		clearInterval(workingTimer);
		workingTimer = 0;
		workingEl?.remove();
		workingEl = null;
		workingHintShown = false;
	}

	/**
	 * Something visibly happened (a token, a tool starting or finishing, a new phase): the strip
	 * says what the run is doing now, and takes back the "no output" hint, which is a claim about
	 * silence and is false once output is moving again.
	 */
	function noteWorkingProgress() {
		if (!workingEl) { return; }
		workingSince = Date.now();
		if (workingHintShown) {
			workingEl.querySelector('.working-hint')?.remove();
			workingHintShown = false;
		}
		drawActivity();
	}

	/**
	 * What the visible chat's run is doing, in a few words: the card it waits on, the tool that is
	 * running, the answer being written, or thinking.
	 */
	function currentActivity() {
		const s = cur();
		if (!s) { return 'Working'; }
		if (prompts.waiting(s.id)) { return 'Waiting for your answer'; }
		const running = (sessionEvents.get(s.id) || []).filter(ev => ev.kind === 'tool' && ev.running);
		const last = running[running.length - 1];
		if (last) {
			const more = running.length - 1;
			return StormToolGroups.activity(last.name, last.args) + (more ? ` and ${more} more` : '');
		}
		const text = s.pending || '';
		return text && !(text.includes('*Thinking…*') && !text.includes('\n\n---\n\n')) ? 'Writing the answer' : 'Thinking';
	}

	/** Puts the current activity and the run's total time on the strip. */
	function drawActivity() {
		if (!workingEl) { return; }
		const now = currentActivity();
		const el = /** @type {HTMLElement} */ (workingEl.querySelector('.working-now'));
		if (el.textContent !== now) { el.textContent = now; el.title = now; }
		// While the run waits for the user, the card is the one thing to look at: the strip holds still.
		workingEl.classList.toggle('asking', !!activeSessionId && prompts.waiting(activeSessionId));
		const since = runClock.get(activeSessionId);
		const ms = since === undefined ? 0 : Date.now() - since;
		const clock = ms >= 1000 ? StormToolGroups.elapsed(ms) : '';
		const meta = /** @type {HTMLElement} */ (workingEl.querySelector('.working-meta'));
		if (meta.textContent !== clock) { meta.textContent = clock; }
	}

	/**
	 * Shows the working strip for the visible tab's run: what it is doing, for how long in all,
	 * and one of the app's own lines with its drawing beside it as the small print.
	 *
	 * It is a strip at the foot of the transcript rather than a placeholder inside the empty
	 * streaming bubble, because that bubble's first token overwrote it about a second in. The
	 * strip lives as long as the run does.
	 *
	 * Idempotent: every agent step re-opens a stream, so a second call keeps the existing strip.
	 */
	function startWorking() {
		if (workingEl) {
			// A transcript rebuild (tab switch, history restore) empties #messages and detaches the
			// strip without the run having ended. Re-attach the same element.
			if (!workingEl.isConnected) { els.messages.appendChild(workingEl); }
			drawActivity();
			return;
		}
		stopWorking();
		workingSince = Date.now();
		if (!runClock.has(activeSessionId)) { runClock.set(activeSessionId, Date.now()); }
		const el = document.createElement('div');
		el.className = 'working';
		// The strip is for the eye: its words change every few seconds. A screen reader is told
		// once that a run started and once that it ended (see `announce`).
		el.innerHTML = '<span class="working-glyph" aria-hidden="true"></span><span class="working-line"><span class="working-now" aria-hidden="true"></span><span class="working-meta" aria-hidden="true"></span><span class="working-word" aria-hidden="true"></span></span>';
		els.messages.appendChild(el);
		workingEl = el;
		const glyphEl = /** @type {HTMLElement} */ (el.querySelector('.working-glyph'));
		const wordEl = /** @type {HTMLElement} */ (el.querySelector('.working-word'));
		let word = pickWorkingWord();
		let glyph = pickGlyph();
		// Compared against the string we last wrote, not against glyphEl.innerHTML: the DOM
		// re-serializes the SVG (attribute order, self-closing form), so reading it back
		// never matches and the glyph was being rewritten every tick, which restarted the
		// CSS animation each second, so the swing/hover never played through.
		let drawn = '';
		const render = () => {
			const secs = Math.floor((Date.now() - workingSince) / 1000);
			if (drawn !== glyph) { glyphEl.innerHTML = glyph; drawn = glyph; }
			wordEl.textContent = `${word}…`;
			drawActivity();
			// Long silence: say so once, without guessing why (it differs by provider). 25s of
			// *silence*, not of run time. An open approval or question card is not silence: there the
			// run is blocked on the user, who is looking at the card.
			if (secs >= 25 && !workingHintShown && !prompts.waiting(activeSessionId)) {
				workingHintShown = true;
				const hint = document.createElement('span');
				hint.className = 'working-hint';
				hint.textContent = 'No output for 25s. Waiting on the model. ';
				const stop = document.createElement('button');
				stop.type = 'button';
				stop.className = 'working-stop';
				stop.textContent = 'Stop';
				stop.addEventListener('click', stopActiveRun);
				hint.appendChild(stop);
				el.appendChild(hint);
			}
		};
		render();
		let ticks = 0;
		workingTimer = window.setInterval(() => {
			// Strip gone (transcript re-rendered out from under it): self-dispose.
			if (!el.isConnected) {
				stopWorking();
				return;
			}
			ticks++;
			if (ticks % 9 === 0) { word = pickWorkingWord(); glyph = pickGlyph(); }
			render();
		}, 1000);
	}

	/** The one line read out to a screen reader when a run starts, ends, or needs an answer. */
	const announceEl = document.createElement('div');
	announceEl.className = 'sr-only';
	announceEl.setAttribute('role', 'status');
	document.body.appendChild(announceEl);
	/** @param {string} text */
	function announce(text) { announceEl.textContent = text; }

	/** Starts an in-flight assistant turn on a session (DOM bubble only when visible). */
	function openStream(s) {
		// A frame queued against the bubble this replaces would otherwise paint the new
		// session's text into the old element (or the old text into the new one).
		flushStreamRender();
		s.pending = '';
		if (s.id === activeSessionId) {
			activeAssistantBody = appendMessageEl('assistant', '');
			// 'awaiting' hides the bubble until its first token: with the strip carrying the
			// status, an empty bubble is a grey box with a lone caret in it.
			activeAssistantBody.parentElement?.classList.add('streaming', 'awaiting');
			startWorking();
			// Agent steps and Auto phases re-open a stream mid-run; that is a new wait.
			noteWorkingProgress();
		}
	}

	/**
	 * Normalizes finished assistant text before it is stored and re-sent as history:
	 * strips trailing spaces, collapses 3+ blank lines to one, and trims the ends. Content
	 * inside fenced ``` code blocks is left byte-for-byte untouched so code/indentation
	 * survives. Cuts wasted characters (and thus tokens) without changing meaning.
	 */
	function tidyResponse(text) {
		if (!text) { return text; }
		const parts = text.split(/(```[\s\S]*?```)/g);
		const cleaned = parts.map((part, i) => {
			if (i % 2 === 1) { return part; } // odd chunks are fenced code blocks — keep as-is
			return part
				.replace(/[ \t]+$/gm, '')      // trailing whitespace per line
				.replace(/\n{3,}/g, '\n\n');   // no runs of blank lines
		}).join('');
		return cleaned.trim();
	}

	/**
	 * Coalesced repaint of the streaming bubble.
	 *
	 * A token used to repaint synchronously: re-render the WHOLE accumulated answer to
	 * markdown, reparse it through innerHTML, walk it twice for open thinking blocks, and
	 * scroll. That is O(n²) over a response — and reasoning models stream thousands of
	 * tokens — so a long answer progressively froze the panel and starved the message pump
	 * the same run was using to report its progress. `s.pending` is still updated on every
	 * token, so the model of record is unchanged; only the painting is rate-limited to one
	 * frame.
	 * @type {number}
	 */
	let streamFrame = 0;
	/** When the streaming bubble last repainted, for the ~90ms throttle. */
	let streamLastPaint = 0;
	const STREAM_PAINT_MS = 90;
	/** @type {Session | null} The session whose pending text the queued frame will paint. */
	let streamTarget = null;

	/**
	 * @param {boolean} [force] repaint even while text is selected inside the bubble (the commit path)
	 */
	function paintStream(force = false) {
		const s = streamTarget;
		if (!s || s.id !== activeSessionId || !activeAssistantBody) { streamTarget = null; return; }
		// A repaint replaces the nodes under a selection and drops it: hold off while the
		// reader is selecting text in this bubble, and retry on the next token.
		if (!force) {
			const sel = window.getSelection();
			if (sel && !sel.isCollapsed && sel.anchorNode && activeAssistantBody.contains(sel.anchorNode)) { return; }
		}
		streamTarget = null;
		streamLastPaint = performance.now();
		activeAssistantBody.parentElement?.classList.remove('awaiting');
		setStreamingMarkdown(activeAssistantBody, s.pending || '');
		scrollToBottom();
	}

	/** Requests a repaint of `s`'s streaming bubble on the next frame (at most one queued). */
	function scheduleStreamRender(s) {
		streamTarget = s;
		if (streamFrame) { return; }
		const wait = Math.max(0, STREAM_PAINT_MS - (performance.now() - streamLastPaint));
		streamFrame = window.setTimeout(() => { streamFrame = 0; paintStream(); }, wait);
	}

	/**
	 * Paints any queued frame immediately. Every path that reads the bubble's DOM or
	 * replaces it has to call this first, or the last tokens before a step/tool boundary
	 * would be dropped from the rendered turn while still present in `s.pending`.
	 */
	function flushStreamRender() {
		if (!streamFrame && !streamTarget) { return; }
		clearTimeout(streamFrame);
		streamFrame = 0;
		paintStream(true);
	}

	/**
	 * Drops a queued frame without painting it. For callers that are about to rebuild the
	 * transcript wholesale — painting into DOM that is one statement away from being
	 * discarded is pure waste, and the rebuild renders `pending` itself.
	 */
	function cancelStreamRender() {
		if (streamFrame) { clearTimeout(streamFrame); streamFrame = 0; }
		streamTarget = null;
	}

	/** Commits a session's in-flight assistant turn into its transcript. */
	function commitPending(s) {
		// The queued frame holds tokens that are in `s.pending` but not yet on screen.
		flushStreamRender();
		// Only the visible tab owns the working indicator; a background tab finishing must
		// not cancel the one running for the active tab. The `streaming` guard matters as
		// much: this runs at every tool call and agent step too, and the strip has to
		// outlive those — only the terminal 'done' (which clears the flag first) ends it.
		if (s.id === activeSessionId && !s.streaming) {
			stopWorking();
		}
		if (s.pending) {
			s.messages.push({ role: 'assistant', content: tidyResponse(s.pending) });
		}
		if (s.id === activeSessionId && activeAssistantBody) {
			const wrap = activeAssistantBody.parentElement;
			wrap?.classList.remove('streaming');
			if (s.pending) {
				// Drawn in pieces that together are exactly what a reload would show, so there is
				// nothing to draw again and nothing moves.
				setStreamingMarkdown(activeAssistantBody, s.pending);
				linkFiles();
			} else {
				wrap?.remove();
			}
			activeAssistantBody = null;
		}
		s.pending = null;
		saveState();
	}

	/**
	 * Sends a message in `target` (the visible chat by default).
	 *
	 * What is attached to the composer goes with a message typed there and nothing else: a queued
	 * follow-up, a retry or a returned correction is `detached` and brings its own, whatever the
	 * user has staged meanwhile, in this chat or another.
	 * @param {string} text
	 * @param {Extras & { mode?: string, detached?: boolean, fromQueue?: boolean, inline?: boolean, fromEditor?: boolean, editTurnId?: string, keptLabels?: {label:string}[] }} [opts]
	 * @param {Session} [target]
	 */
	function sendText(text, opts = {}, target) {
		const s = target || cur();
		if (!s || s.streaming) { return; }
		const isActiveSend = s.id === activeSessionId;
		const extras = isActiveSend && !opts.detached ? takeExtras(text) : { mentions: opts.mentions, images: opts.images, context: opts.context };
		const images = extras.images && extras.images.length ? extras.images.slice() : undefined;
		// What an edited or retried prompt already had: the host still holds it and adds it again.
		const kept = opts.keptLabels && opts.keptLabels.length ? opts.keptLabels : extras.context && extras.context.keep ? [{ label: extras.context.label }] : [];
		const context = extras.context && !extras.context.keep ? { label: extras.context.label, content: extras.context.content } : undefined;
		if (!text && !images) { return; }
		// Inline code actions run in the internal 'edit' mode without changing the
		// session's own mode — they pass it as an override instead.
		const sendMode = opts.mode || s.mode || 'ask';
		// A manual send ends a Stop-paused queue; a queue drain is not manual.
		if (!opts.fromQueue) { s.queuePaused = false; }
		// The new run supersedes the last run's Undo and any Retry on an old error.
		s.undo = undefined;
		if (isActiveSend) {
			renderChanges(s);
			els.messages.querySelector('.plan-bar')?.remove();
			els.messages.querySelectorAll('.notice-actions').forEach(n => n.remove());
		}
		startRunClock(s.id);
		// "Edit and resend": the chat is cut back to just before the prompt being replaced.
		// The host does the same to its own copy, or refuses and sends the whole transcript back.
		const cutAt = opts.editTurnId ? s.messages.findIndex(m => m.id === opts.editTurnId) : -1;
		if (cutAt >= 0) {
			s.messages.length = cutAt;
			sessionEvents.set(s.id, (sessionEvents.get(s.id) || []).filter(e => e.at <= cutAt));
			if (isActiveSend) { renderAll(); }
		}
		const labels = [...kept, ...(context ? [{ label: context.label }] : [])];
		/** @type {Msg} */
		const turn = { id: newTurnId(), role: 'user', content: text, images, attachments: labels.length ? labels : undefined, unconfirmed: true };
		s.messages.push(turn);
		s.lastSent = { turnId: turn.id || '', extras };
		if (!s.title && text) {
			s.title = text.length > 28 ? text.slice(0, 27) + '…' : text;
		}
		if (isActiveSend) {
			const body = appendMessageEl('user', text, images);
			// Its place in the transcript, so this bubble can be edited and resent as well.
			if (body.parentElement) {
				body.parentElement.dataset.index = String(s.messages.length - 1);
				body.parentElement.dataset.turn = turn.id || '';
			}
			annotate(body, s, turn, s.messages.length - 1);
			// The chat keeps running on what the picker showed when it was sent.
			s.provider = selectedProvider;
			s.model = isAuto() ? '' : els.modelSelect.value;
		}
		// Remember how this run was started so mid-run input knows whether to steer or
		// queue. Agent runs steer, everything else queues — Auto included, since its
		// implementer phase is an agent loop and the orchestrator forwards steering to it.
		s.runMode = sendMode;
		// Assume the run can be steered; the host says otherwise (see the 'steerable'
		// message) for a turn it answers without an agent loop. Reset per run, or one
		// downgraded turn would leave the tab unable to steer every run after it.
		s.steerable = true;
		const provider = s.provider || selectedProvider;

		// In Auto mode the per-phase header creates its own bubble; otherwise pre-create one
		// for non-agent streaming. (openStream only touches the DOM for the visible tab.)
		if (sendMode !== 'agent' && provider !== AUTO_PROVIDER) {
			openStream(s);
		} else if (s.id === activeSessionId) {
			// Agent and Auto open their own bubbles later (per step / per phase), so the
			// strip has to start here or the first — longest — wait shows nothing at all.
			startWorking();
		}
		s.streaming = true;
		if (isActiveSend) { announce('Working'); }
		syncBusy();
		renderTabs();
		updateComposer();
		saveState();
		scrollToBottom(true);
		// Stamped on every message the host posts back, so a superseded run's stragglers
		// can be ignored instead of ending the run that replaced it.
		s.runId = newRunId();
		// `text`/`images`/`context` are the new turn itself — the host appends it to the session
		// store before reading history back out, since `send` no longer carries the whole
		// conversation. Must match what was just pushed into `s.messages` above.
		// `fromQueue` marks a queue drain: a paired phone drains the same queue on the same
		// `done`, and the host accepts only the first drain per finished run (see handleSend).
		vscode.postMessage({
			type: 'send',
			turnId: turn.id,
			editTurnId: opts.editTurnId,
			keepAttachments: opts.editTurnId ? kept.length > 0 : undefined,
			sessionId: s.id,
			runId: s.runId,
			mode: sendMode,
			provider,
			model: provider === AUTO_PROVIDER ? '' : s.model || els.modelSelect.value,
			context,
			inline: !!opts.inline,
			fromEditor: !!opts.fromEditor,
			fromQueue: !!opts.fromQueue,
			text: text,
			images: images,
			mentions: extras.mentions,
		});
	}

	function send() {
		hideSlashMenu();
		hideMentionMenu();
		const s = cur();
		if (!s) { return; }
		const text = els.input.value.trim();
		if (!text && !pendingImages.length) { return; }
		const slash = slashCommand(text);
		// A command that would start a run waits for the one that is going; every other one acts now.
		const waits = !!slash && (slash.run === 'always' || (slash.run === 'text' && !!slash.rest));
		if (slash && !(s.streaming && waits)) {
			handleSlash(s, text, slash);
			return;
		}
		if (s.streaming) {
			// Mid-run input: steer a live agent run, queue for anything else.
			if (pendingEdit) {
				// A run started (a queued follow-up, another client) while an earlier prompt
				// was being rewritten. Steering with that text would not be what was meant.
				endPromptEdit();
				showNotice('Editing was cancelled because a run is in progress. Your text is still in the box.', true);
				return;
			}
			// Steering carries only words, so a message with files or images waits its turn and keeps them.
			const extras = takeExtras(text);
			const plain = !slash && !extras.mentions && !extras.images && !extras.context;
			if (s.runMode === 'agent' && s.steerable !== false && plain) {
				steer(s, text);
			} else {
				pushQueue(s, text, extras);
				renderQueueChips();
			}
			clearInput();
			return;
		}
		if (pendingImages.length && !isAuto() && !modelSupportsVision(currentProvider(), els.modelSelect.value)) {
			showNotice(`The model "${els.modelSelect.value}" doesn't support image input. Remove the attachment or pick a vision-capable model.`, true);
			return;
		}
		clearInput();
		const editing = pendingEdit && pendingEdit.sessionId === s.id ? pendingEdit.turnId : undefined;
		pendingEdit = null;
		renderEditChip();
		sendText(text, { editTurnId: editing });
	}

	/** Empties the box, and with it the draft kept for this chat. */
	function clearInput() {
		els.input.value = '';
		autoSize();
		saveState();
	}

	/**
	 * Puts a message that could not be sent back in the chat's composer. Whatever has been typed
	 * there since stays, below it.
	 * @param {Session} s
	 * @param {string} text
	 * @param {Extras} [extras]
	 */
	function giveBack(s, text, extras = {}) {
		if (s.id !== activeSessionId) {
			const parked = composers.get(s.id) || emptyComposer();
			composers.set(s.id, { ...parked, text: parked.text ? `${text}\n\n${parked.text}` : text, images: extras.images || parked.images, context: extras.context || parked.context });
			return;
		}
		els.input.value = els.input.value.trim() ? `${text}\n\n${els.input.value}` : text;
		if (extras.images && !pendingImages.length) { pendingImages = extras.images; renderImageChips(); }
		if (extras.context && !currentContext) { currentContext = extras.context; renderContext(); }
		autoSize();
		saveState();
	}

	// Each chat has its own composer: text, attachments and an edit in progress stay with the chat
	// they were typed in. This holds those of the chats that are not on screen.
	/** @typedef {{ text: string, images: {mimeType:string,data:string}[], context: Attached | null, mentions: string[], edit: { sessionId: string, turnId: string } | null }} ComposerState */
	/** @type {Map<string, ComposerState>} */
	const composers = new Map();
	/** @returns {ComposerState} */
	function emptyComposer() { return { text: '', images: [], context: null, mentions: [], edit: null }; }

	/** Swaps the composer over from one chat to another. @param {string} from @param {string} to */
	function swapComposer(from, to) {
		// Before the first chat is known the box may already have been typed in; that text belongs to it.
		const typed = els.input.value;
		if (from) {
			composers.set(from, { text: typed, images: pendingImages, context: currentContext, mentions: [...mentionPaths], edit: pendingEdit });
		}
		const next = composers.get(to) || { ...emptyComposer(), text: drafts[to] || '' };
		composers.delete(to);
		els.input.value = !from && typed ? typed : next.text;
		pendingImages = next.images;
		currentContext = next.context;
		pendingEdit = next.edit;
		mentionPaths.clear();
		for (const file of next.mentions) { mentionPaths.add(file); }
		hideMentionMenu();
		hideSlashMenu();
		renderImageChips();
		renderContext();
		autoSize();
	}

	/**
	 * The earlier prompt the composer is rewriting, if any: sending replaces that prompt and
	 * everything after it. Cleared by sending, by Escape, or by leaving the chat.
	 * @type {{ sessionId: string, turnId: string } | null}
	 */
	let pendingEdit = null;

	/**
	 * Whether the prompt at `index` of the visible chat may be edited and resent: a prompt
	 * the user typed, in an idle chat, not yet folded into the compaction summary, and not
	 * under the Claude Code engine (whose conversation lives in the harness). The host
	 * checks the same things again (`SessionStore.truncateForEdit`).
	 * @param {number} index
	 */
	function canEditPrompt(index) {
		const s = cur();
		const m = s && s.messages[index];
		if (!s || !m || s.streaming || m.role !== 'user' || !m.id || m.kind || m.steering || m.fromAgentSession || m.fromEditor) { return false; }
		if (engineConfig.running === 'claude-code') { return false; }
		if (s.compactedBefore === undefined) { return true; }
		const first = s.messages.findIndex(x => x.id === s.compactedBefore);
		return first >= 0 && index >= first;
	}

	/**
	 * Loads an earlier prompt into the composer for rewriting. Nothing changes until it is
	 * sent: Escape, or switching chats, leaves the conversation as it was.
	 * @param {number} index
	 */
	function beginPromptEdit(index) {
		const s = cur();
		if (!s || !canEditPrompt(index)) { return; }
		const m = s.messages[index];
		pendingEdit = { sessionId: s.id, turnId: m.id || '' };
		els.input.value = m.content;
		// What was attached to it goes along, unless it is removed here.
		if (m.images && m.images.length) { pendingImages = m.images.slice(); renderImageChips(); }
		if (m.attachments && m.attachments.length) {
			currentContext = { label: m.attachments.map(a => a.label).join(', '), content: '', keep: true };
			renderContext();
		}
		autoSize();
		els.input.focus();
		renderEditChip();
	}

	/** Leaves edit mode without sending; the text stays in the box. */
	function endPromptEdit() {
		if (!pendingEdit) { return; }
		pendingEdit = null;
		if (currentContext && currentContext.keep) { currentContext = null; renderContext(); }
		renderEditChip();
	}

	/** Says, above the composer, that sending will replace an earlier message. */
	function renderEditChip() {
		const s = cur();
		const on = !!(pendingEdit && s && pendingEdit.sessionId === s.id);
		let chip = document.getElementById('editChip');
		if (!on) { chip?.remove(); return; }
		if (!chip) {
			chip = document.createElement('button');
			chip.id = 'editChip';
			chip.className = 'stash-chip edit-chip';
			/** @type {HTMLButtonElement} */ (chip).type = 'button';
			chip.addEventListener('click', endPromptEdit);
			els.contextChip.parentElement?.insertBefore(chip, els.contextChip);
		}
		chip.textContent = 'Editing an earlier message: sending replaces it and everything after. Click to cancel.';
		chip.title = 'Cancel editing (Esc)';
	}

	// "New chat in a worktree" from the desktop shell's tab menu (shell/frame.js). The host
	// creates the worktree and the chat together, or explains why it cannot.
	window.addEventListener('stormcoder-new-worktree-chat', () => {
		vscode.postMessage({ type: 'createSession', activate: true, mode: curMode(), worktree: true });
	});

	// The desktop shell's message menu asks for these (shell/frame.js); a plain event keeps
	// this file free of any dependency on the shell.
	window.addEventListener('stormcoder-edit-prompt', e => {
		const detail = /** @type {CustomEvent} */ (e).detail || {};
		if (detail.query) { detail.allowed = canEditPrompt(Number(detail.index)); return; }
		beginPromptEdit(Number(detail.index));
	});

	// ---- @ mentions ---------------------------------------------------------------
	// Typing `@` after whitespace opens a list of the project's files, narrowed as more is typed. Enter
	// or Tab puts `@path ` in the box; when the message is sent the host reads each file named that way
	// into the turn (see docs/AT-MENTIONS.md). The list comes from the host, which withholds keys and .env.

	/** Files chosen from the list; one is attached only while its `@path` is still in the text. @type {Set<string>} */
	const mentionPaths = new Set();
	/** What the open list shows, which row is highlighted, where in the box the `@` sits, and which request is current. */
	let mentionItems = /** @type {string[]} */ ([]);
	let mentionIndex = 0;
	let mentionStart = -1;
	let mentionRequestId = 0;
	let mentionTimer = 0;

	function mentionMenuOpen() { return !!els.mentionMenu && !els.mentionMenu.classList.contains('hidden'); }

	function hideMentionMenu() {
		clearTimeout(mentionTimer);
		mentionRequestId++; // an answer still on its way is no longer wanted
		mentionStart = -1;
		mentionItems = [];
		if (els.mentionMenu && !els.mentionMenu.classList.contains('hidden')) {
			els.mentionMenu.classList.add('hidden');
			els.mentionMenu.innerHTML = '';
		}
		syncComboboxAria();
	}

	/**
	 * Tells assistive tech which list the composer is driving and which row is current.
	 * Called whenever either popup menu opens, moves or closes.
	 */
	function syncComboboxAria() {
		const mention = mentionMenuOpen() && mentionItems.length > 0;
		const slash = slashMenuOpen() && slashMatches.length > 0;
		const input = els.input;
		input.setAttribute('role', 'combobox');
		input.setAttribute('aria-autocomplete', 'list');
		input.setAttribute('aria-expanded', String(mention || slash));
		if (mention) {
			input.setAttribute('aria-controls', 'mentionMenu');
			input.setAttribute('aria-activedescendant', 'mentionOption' + mentionIndex);
		} else if (slash) {
			input.setAttribute('aria-controls', 'slashMenu');
			input.setAttribute('aria-activedescendant', 'slashOption' + slashIndex);
		} else {
			input.removeAttribute('aria-controls');
			input.removeAttribute('aria-activedescendant');
		}
	}

	/** The `@` being typed at the caret: `@` at the start or after whitespace, then non-space characters. */
	function mentionAtCaret() {
		const caret = els.input.selectionStart ?? els.input.value.length;
		const before = els.input.value.slice(0, caret);
		const m = /(^|\s)@([^\s@]*)$/.exec(before);
		return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
	}

	function renderMentionMenu(notice) {
		els.mentionMenu.innerHTML = '';
		if (notice) {
			const row = document.createElement('div');
			row.className = 'mention-empty';
			row.textContent = notice;
			els.mentionMenu.appendChild(row);
		}
		mentionItems.forEach((file, i) => {
			const slash = file.lastIndexOf('/');
			const row = document.createElement('div');
			row.className = 'slash-item' + (i === mentionIndex ? ' active' : '');
			row.id = 'mentionOption' + i;
			row.setAttribute('role', 'option');
			row.setAttribute('aria-selected', String(i === mentionIndex));
			row.innerHTML = `<span class="slash-cmd">${escapeHtml(file.slice(slash + 1))}</span><span class="slash-desc">${escapeHtml(slash > 0 ? file.slice(0, slash) : '')}</span>`;
			// mousedown, not click, so the box keeps focus and the caret (as the slash menu does).
			row.addEventListener('mousedown', e => { e.preventDefault(); mentionIndex = i; applyMention(); });
			els.mentionMenu.appendChild(row);
		});
		els.mentionMenu.querySelector('.slash-item.active')?.scrollIntoView({ block: 'nearest' });
		els.mentionMenu.classList.toggle('hidden', !mentionItems.length && !notice);
		syncComboboxAria();
	}

	/** Called after every edit of the box: opens, narrows or closes the list. */
	function updateMentionMenu() {
		if (!els.mentionMenu || SETTINGS_ONLY) { return; }
		const at = mentionAtCaret();
		if (!at || els.input.value.startsWith('/')) { hideMentionMenu(); return; }
		mentionStart = at.start;
		clearTimeout(mentionTimer);
		const id = ++mentionRequestId;
		mentionTimer = window.setTimeout(() => vscode.postMessage({ type: 'mentionSearch', sessionId: activeSessionId, mentionQuery: at.query, mentionRequest: id }), 60);
	}

	function moveMentionSelection(delta) {
		if (!mentionItems.length) { return; }
		mentionIndex = (mentionIndex + delta + mentionItems.length) % mentionItems.length;
		renderMentionMenu();
	}

	/** Replaces the `@…` being typed with the chosen file, ready for the rest of the message. */
	function applyMention() {
		const file = mentionItems[mentionIndex];
		const at = mentionAtCaret();
		if (!file || !at) { hideMentionMenu(); return; }
		const caret = els.input.selectionStart ?? els.input.value.length;
		const value = els.input.value;
		els.input.value = value.slice(0, at.start) + '@' + file + ' ' + value.slice(caret);
		const pos = at.start + file.length + 2;
		els.input.setSelectionRange(pos, pos);
		mentionPaths.add(file);
		hideMentionMenu();
		autoSize();
		els.input.focus();
	}

	/** The files to attach with `text`: the chosen ones whose `@path` is still in it. @param {string} text */
	function collectMentions(text) {
		return [...mentionPaths].filter(file => isMentioned(text, file));
	}

	/**
	 * Whether `text` names `file` as a whole `@path`: preceded by the start or whitespace and
	 * followed by the end, whitespace or closing punctuation, so `@a.ts` does not match
	 * `@a.ts.bak`. Works for paths that contain spaces, since the full path is matched.
	 * @param {string} text
	 * @param {string} file
	 */
	function isMentioned(text, file) {
		const needle = '@' + file;
		let from = 0;
		for (;;) {
			const at = text.indexOf(needle, from);
			if (at < 0) { return false; }
			const after = text.slice(at + needle.length);
			if ((at === 0 || /\s/.test(text[at - 1])) && (after === '' || /^([\s,;:!?)\]}'"]|\.(\s|$))/.test(after))) { return true; }
			from = at + 1;
		}
	}

	/**
	 * The skills as commands: `/<id> text` runs the text with that skill. A command of the same name wins.
	 * @returns {{ cmd: string, desc: string, run: 'always' }[]}
	 */
	function skillCommands() {
		return skillsList.filter(s => !slashCommands.some(c => c.cmd === s.id.toLowerCase()))
			.map(s => ({ cmd: s.id, desc: `Skill: ${s.description || s.name}`, run: /** @type {'always'} */ ('always') }));
	}

	/** Filtered matches currently shown in the slash menu, and which one is highlighted. */
	let slashMatches = [];
	let slashIndex = 0;

	function slashMenuOpen() {
		return !!els.slashMenu && !els.slashMenu.classList.contains('hidden');
	}

	function hideSlashMenu() {
		if (!els.slashMenu || els.slashMenu.classList.contains('hidden')) { return; }
		els.slashMenu.classList.add('hidden');
		els.slashMenu.innerHTML = '';
		slashMatches = [];
		syncComboboxAria();
	}

	function renderSlashMenu() {
		els.slashMenu.innerHTML = '';
		for (let i = 0; i < slashMatches.length; i++) {
			const c = slashMatches[i];
			const row = document.createElement('div');
			row.className = 'slash-item' + (i === slashIndex ? ' active' : '');
			row.id = 'slashOption' + i;
			row.setAttribute('role', 'option');
			row.setAttribute('aria-selected', String(i === slashIndex));
			row.innerHTML = `<span class="slash-cmd">/${escapeHtml(c.cmd)}</span><span class="slash-desc">${escapeHtml(c.desc)}</span>`;
			// mousedown, not click: it fires before the textarea would blur, so preventing
			// it here keeps focus (and the caret) in the composer instead of tearing the
			// menu down before the click is read.
			row.addEventListener('mousedown', (e) => {
				e.preventDefault();
				slashIndex = i;
				applySlashSelection();
			});
			els.slashMenu.appendChild(row);
		}
		syncComboboxAria();
	}

	/**
	 * Shows or hides the slash-command menu for the composer's current content.
	 *
	 * Only while the whole draft is still just `/` plus the command word being typed —
	 * once a space follows, the command is decided and `handleSlash` takes it from there;
	 * suggesting matches against a command already chosen would be noise, not help.
	 */
	function updateSlashMenu() {
		if (!els.slashMenu) { return; }
		const m = /^\/([\w.-]*)$/.exec(els.input.value);
		if (!m) { hideSlashMenu(); return; }
		const partial = m[1].toLowerCase();
		slashMatches = [...slashCommands, ...skillCommands()].filter(c => c.cmd.toLowerCase().startsWith(partial));
		if (!slashMatches.length) { hideSlashMenu(); return; }
		slashIndex = 0;
		els.slashMenu.classList.remove('hidden');
		renderSlashMenu();
	}

	function moveSlashSelection(delta) {
		if (!slashMatches.length) { return; }
		slashIndex = (slashIndex + delta + slashMatches.length) % slashMatches.length;
		renderSlashMenu();
	}

	/** Completes the composer with the highlighted command, ready for its argument. */
	function applySlashSelection() {
		const chosen = slashMatches[slashIndex];
		if (!chosen) { return; }
		els.input.value = '/' + chosen.cmd + ' ';
		hideSlashMenu();
		autoSize();
		els.input.focus();
		const len = els.input.value.length;
		els.input.setSelectionRange(len, len);
	}

	/**
	 * The command a line starts with, or null when it starts with none: a path such as
	 * `/src/app.ts` and a word the catalog does not have are ordinary messages.
	 * @param {string} text
	 * @returns {{ cmd: string, rest: string, run?: 'always' | 'text' } | null}
	 */
	function slashCommand(text) {
		const m = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text);
		const cmd = m ? m[1].toLowerCase() : '';
		const known = slashCommands.find(c => c.cmd === cmd) || (cmd === 'edit' ? { run: 'text' } : skillCommands().find(c => c.cmd.toLowerCase() === cmd));
		return m && known ? { cmd, rest: (m[2] || '').trim(), run: known.run } : null;
	}

	/**
	 * Acts on a slash command. `/history` and `/enhance` are the two the host has no
	 * business acting on — opening a UI panel and filling the composer are inherently
	 * client-owned (see `src/session/slash.ts`'s `runSlash` doc) — so they stay fully local.
	 * Everything else forwards the whole line to the host via `slash`, which owns mode/
	 * provider switches, clearing/archiving the session, skills, and MCP (Phase 6a of
	 * "remote control"); the `sessions` push that follows brings the picker along.
	 * @param {Session} s
	 * @param {string} text
	 * @param {{ cmd: string, rest: string, run?: string }} slash
	 */
	function handleSlash(s, text, slash) {
		if (slash.cmd === 'history') { clearInput(); openHistoryPanel(); return; }
		if (slash.cmd === 'enhance') { els.input.value = slash.rest; autoSize(); enhance(); return; }
		const extras = slash.run || slash.cmd === 'clear' ? takeExtras(text) : {};
		clearInput();
		postSlash(s, text, slash.cmd === 'clear' ? {} : extras, false);
	}

	/**
	 * Sends a command to the host with what is attached to it.
	 * @param {Session} s
	 * @param {string} text
	 * @param {Extras} extras
	 * @param {boolean} fromQueue
	 */
	function postSlash(s, text, extras, fromQueue) {
		const context = extras.context && !extras.context.keep ? { label: extras.context.label, content: extras.context.content } : undefined;
		vscode.postMessage({ type: 'slash', sessionId: s.id, command: text, context, images: extras.images, mentions: extras.mentions, fromQueue });
	}

	function appendPhaseHeader(label, provider, model, source) {
		const el = document.createElement('div');
		el.className = 'auto-phase';
		const modelText = `${provider || ''} · ${model || ''}`;
		el.innerHTML =
			`<span class="phase-name">${escapeHtml(label || '')}</span>` +
			`<span class="phase-model" title="${escapeHtml(modelText)}">${escapeHtml(modelText)}</span>` +
			`<span class="phase-tag">${source === 'configured' ? 'pinned' : 'auto'}</span>`;
		els.messages.appendChild(el);
		scrollToBottom();
	}

	/**
	 * Closing "which models ran" line for an Auto run. Auto chooses the models, and the
	 * per-phase headers are scrolled away by the time the run ends — and after a fallback
	 * they no longer name the model that actually answered. `phases` is what really ran.
	 */
	function appendAutoSummary(phases) {
		if (!Array.isArray(phases) || !phases.length) { return; }
		const el = document.createElement('div');
		el.className = 'auto-summary';
		const label = document.createElement('span');
		label.className = 'summary-label';
		label.textContent = 'Models used';
		el.appendChild(label);
		for (const phase of phases) {
			const item = document.createElement('span');
			item.className = 'summary-item';
			const role = document.createElement('b');
			role.textContent = phase.label || phase.role || '';
			const model = document.createElement('code');
			model.textContent = `${phase.provider || ''} · ${phase.model || ''}`;
			const tag = document.createElement('i');
			tag.textContent = phase.source === 'configured' ? 'pinned' : 'auto';
			item.append(role, model, tag);
			el.appendChild(item);
		}
		els.messages.appendChild(el);
		scrollToBottom();
	}

	function autoSize() {
		els.input.style.height = 'auto';
		els.input.style.height = Math.min(els.input.scrollHeight, 200) + 'px';
	}

	// The empty-state hero reserves room for the composer; publish its real height so the
	// starter chips never sit behind it, and re-fit the input if its frame was hidden at load.
	const composerEl = document.getElementById('composer');
	if (composerEl && typeof ResizeObserver !== 'undefined') {
		new ResizeObserver(() => {
			document.documentElement.style.setProperty('--composer-h', composerEl.offsetHeight + 'px');
			autoSize();
			// A growing draft takes room from the transcript; whoever was at its end stays there.
			if (followOutput) { scrollToBottom(); }
		}).observe(composerEl);
	}

	// ---- Events -----------------------------------------------------------------

	els.modeSelect.addEventListener('change', () => {
		if (els.modeSelect.value === 'agent' && !isAuto()) { ensureAgentModel(); }
		setMode(els.modeSelect.value);
	});
	els.approvalSelect?.addEventListener('change', () => setApproval(els.approvalSelect.value));
	els.engineInstall?.addEventListener('click', () => vscode.postMessage({ type: 'installEngine' }));
	els.engineRestart?.addEventListener('click', () => vscode.postMessage({ type: 'restartApp' }));
	els.engineFastSelect?.addEventListener('change', () => {
		// Not "saved" until the host says so: the next config message carries what it kept.
		els.engineNotice.textContent = 'Saving…';
		pendingFastModel = els.engineFastSelect.value;
		vscode.postMessage({ type: 'setEngineFast', text: pendingFastModel });
	});
	els.providerSelect.addEventListener('change', () => {
		selectedProvider = defaultProvider = els.providerSelect.value;
		saveState();
		const chat = cur();
		if (chat) { chat.provider = selectedProvider; chat.model = ''; }
		applyProviderUiMode();
		renderModelSelect(); updateModeAvailability();
		setChatModel();
		// Already in Agent mode? Keep the invariant: the selected model must do tools.
		if (curMode() === 'agent' && !isAuto()) { ensureAgentModel(); }
		vscode.postMessage({ type: 'setProvider', provider: selectedProvider });
		// Ask for the live model list the first time this provider is selected.
		if (!isAuto() && !fetchedModels[selectedProvider]) {
			vscode.postMessage({ type: 'listModels', provider: selectedProvider });
		}
	});
	els.enableReview?.addEventListener('change', () => {
		vscode.postMessage({ type: 'setReviewEnabled', reviewEnabled: els.enableReview.checked });
	});
	els.enableDecompose?.addEventListener('change', () => {
		vscode.postMessage({ type: 'setDecompose', decompose: els.enableDecompose.checked });
	});
	const anyText = text => ({ value: text });
	autoSave(els.systemPromptInput, els.systemPromptState, { get: () => generalConfig.systemPrompt, parse: anyText, send: text => vscode.postMessage({ type: 'setSystemPrompt', text }) });
	autoSave(els.rulesInput, els.rulesState, { get: () => generalConfig.rules, parse: anyText, send: text => vscode.postMessage({ type: 'setRules', text }) });
	autoSave(els.maxTokensInput, els.maxTokensState, { get: () => String(generalConfig.maxTokens), parse: wholeNumber(1), send: n => vscode.postMessage({ type: 'setMaxTokens', maxTokens: n }) });
	autoSave(els.maxStepsInput, els.maxStepsState, { get: () => String(generalConfig.maxSteps), parse: wholeNumber(1), send: n => vscode.postMessage({ type: 'setMaxSteps', maxSteps: n }) });
	autoSave(els.maxRunMinutesInput, els.maxRunMinutesState, { get: () => String(generalConfig.maxRunMinutes), parse: wholeNumber(0), send: n => vscode.postMessage({ type: 'setMaxRunMinutes', maxRunMinutes: n }) });
	autoSave(els.memoryRecentRunsInput, els.memoryRecentRunsState, { get: () => String(generalConfig.memoryRecentRuns), parse: wholeNumber(0, 20), send: n => vscode.postMessage({ type: 'setMemoryRecentRuns', memoryRecentRuns: n }) });
	// Opening the Memory tab reloads it: the agent may have saved a fact, or a run queued a
	// suggestion, since the list was last drawn.
	document.addEventListener('click', ev => {
		const target = /** @type {HTMLElement | null} */ (ev.target instanceof HTMLElement ? ev.target.closest('.area-nav button') : null);
		if (target && target.dataset.area === 'memory') { memoryPost({ type: 'memoryList' }); }
	});
	els.memoryAutoPropose?.addEventListener('change', () => {
		memoryPost({ type: 'setMemoryAutoPropose', memoryAutoPropose: els.memoryAutoPropose.checked });
	});
	els.memoryAddBtn?.addEventListener('click', () => {
		const text = els.memoryNewText.value.trim();
		if (!text) { memoryFeedback('Write the note first.', true); return; }
		memoryPost({ type: 'memoryAdd', memoryScope: memoryNewScope, memoryType: memoryNewType, memoryText: text });
	});
	els.memoryNewText?.addEventListener('keydown', ev => { if (ev.key === 'Enter') { els.memoryAddBtn.click(); } });
	/** @type {Array<[HTMLElement, string]>} */
	const clearButtons = [[els.memoryClearProject, 'project'], [els.memoryClearUser, 'user']];
	for (const [btn, scope] of clearButtons) {
		btn?.addEventListener('click', () => {
			// Two presses: clearing cannot be undone, and the second one is the confirmation.
			if (!memoryArmed.has(scope)) {
				memoryArmed.add(scope);
				renderMemory();
				setTimeout(() => { if (memoryArmed.delete(scope)) { renderMemory(); } }, 4000);
				return;
			}
			memoryArmed.delete(scope);
			memoryPost({ type: 'memoryClear', memoryScope: scope });
		});
	}
	// Settings with a few named values, and the speech-to-text model. The host checks every
	// value against what the setting allows before saving it (`setPreference`).
	for (const [select, key] of /** @type {[HTMLSelectElement, string][]} */ ([[els.keepAwakeSelect, 'agent.keepAwake'], [els.notificationsSelect, 'notifications'], [els.toolCallsSelect, 'chat.toolCalls'], [els.voiceProviderSelect, 'voice.provider']])) {
		select?.addEventListener('change', () => vscode.postMessage({ type: 'setPreference', key, choice: select.value }));
	}
	els.voiceModelSelect?.addEventListener('change', () => {
		vscode.postMessage({ type: 'setPreference', key: 'voice.model', choice: els.voiceModelSelect.value });
	});
	els.voiceProviderSelect?.addEventListener('change', () => { generalConfig.voiceProvider = els.voiceProviderSelect.value; fillVoiceSelects(); });
	els.enableMemory?.addEventListener('change', () => {
		generalConfig.memoryEnabled = els.enableMemory.checked;
		els.memoryRecentRunsInput.disabled = !generalConfig.memoryEnabled;
		vscode.postMessage({ type: 'setMemoryEnabled', memoryEnabled: els.enableMemory.checked });
	});
	els.modelGone?.addEventListener('click', () => {
		if (els.modelGone.dataset.model) { chooseModel(selectedProvider, els.modelGone.dataset.model); }
	});
	els.effortSelect?.addEventListener('change', () => {
		const s = cur();
		if (!s) { return; }
		const level = els.effortSelect.value;
		s.effort = level === 'auto' ? undefined : level;
		vscode.postMessage({ type: 'setEffort', sessionId: s.id, effort: level });
	});
	els.modelSelect.addEventListener('change', () => {
		updateModeAvailability();
		renderEffortSelect();
		renderModelGone();
		vscode.postMessage({ type: 'setModel', provider: selectedProvider, model: els.modelSelect.value });
		setChatModel();
	});
	els.refreshModels.addEventListener('click', () => {
		if (isAuto() || refreshingModels.has(selectedProvider)) { return; }
		refreshingModels.add(selectedProvider);
		els.refreshModels.classList.add('busy');
		// `refresh` skips the host's cached catalog — without it ⟳ re-posted the very list
		// it was pressed to replace.
		vscode.postMessage({ type: 'listModels', provider: selectedProvider, refresh: true });
	});
	els.settingsButton.addEventListener('click', () => {
		// From the chat, the gear opens Settings (a proper, roomy
		// window) rather than the cramped in-sidebar overlay.
		vscode.postMessage({ type: 'requestOpenSettings' });
	});
	els.closeSettings.addEventListener('click', () => {
		if (SETTINGS_ONLY) { vscode.postMessage({ type: 'closeSettingsWindow' }); }
		else { els.settingsPanel.classList.add('hidden'); }
	});
	els.historyButton?.addEventListener('click', () => {
		if (els.historyPanel.classList.contains('hidden')) { openHistoryPanel(); }
		else { els.historyPanel.classList.add('hidden'); }
	});
	els.closeHistory?.addEventListener('click', () => els.historyPanel.classList.add('hidden'));
	els.historySearch?.addEventListener('input', searchHistory);
	// The history panel is a modal dialog: Tab stays inside it, and a click elsewhere closes it.
	els.historyPanel?.addEventListener('keydown', e => {
		if (e.key !== 'Tab') { return; }
		const items = /** @type {HTMLElement[]} */ (Array.from(els.historyPanel.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])')))
			.filter(el => !(/** @type {HTMLButtonElement} */ (el)).disabled && el.offsetParent !== null);
		if (!items.length) { return; }
		const first = items[0], last = items[items.length - 1];
		if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
		else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
	});
	document.addEventListener('mousedown', e => {
		const panel = els.historyPanel;
		if (!panel || panel.classList.contains('hidden')) { return; }
		const t = /** @type {Node} */ (e.target);
		if (panel.contains(t) || els.historyButton?.contains(t)) { return; }
		panel.classList.add('hidden');
	});
	els.newSkill?.addEventListener('click', () => vscode.postMessage({ type: 'createSkill' }));
	els.mcpAdd?.addEventListener('click', () => vscode.postMessage({ type: 'mcpAdd' }));
	els.mcpReconnectBtn?.addEventListener('click', () => {
		if (els.mcpList) { els.mcpList.textContent = 'Reconnecting…'; }
		vscode.postMessage({ type: 'mcpReconnect' });
	});
	els.mcpOpenConfig?.addEventListener('click', () => vscode.postMessage({ type: 'mcpOpenConfig' }));
	els.attachButton.addEventListener('click', () => vscode.postMessage({ type: 'attachContext' }));
	els.imageButton.addEventListener('click', () => {
		// Said before the dialog, not after: otherwise the user picks files only to have every
		// one of them refused.
		if (pendingImages.length >= MAX_IMAGES_PER_MESSAGE) {
			showNotice(`You can attach at most ${MAX_IMAGES_PER_MESSAGE} images per message. Remove one to add another.`, true);
			return;
		}
		vscode.postMessage({ type: 'pickImages' });
	});
	/**
	 * Resizes image files and queues them for the next send, within the per-message cap. The
	 * one path for every way an image arrives — a paste, or files from the "Attach image"
	 * dialog (see 'pickedImages').
	 * @param {File[]} files
	 */
	function addImageFiles(files) {
		const availableSlots = Math.max(0, MAX_IMAGES_PER_MESSAGE - pendingImages.length);
		if (files.length > availableSlots) {
			showNotice(`You can attach at most ${MAX_IMAGES_PER_MESSAGE} images per message.`, true);
		}
		for (const file of files.slice(0, availableSlots)) {
			resizeImage(file).then(resized => {
				// Re-checked here: the slots above were counted before any resize finished, so two
				// quick pastes could both claim them.
				if (pendingImages.length >= MAX_IMAGES_PER_MESSAGE) {
					showNotice(`You can attach at most ${MAX_IMAGES_PER_MESSAGE} images per message.`, true);
					return;
				}
				pendingImages.push(resized);
				renderImageChips();
			}).catch(err => {
				showNotice(err instanceof Error ? err.message : String(err), true);
			});
		}
	}
	els.input.addEventListener('paste', (e) => {
		const items = e.clipboardData ? [...e.clipboardData.items] : [];
		const imageItems = items.filter(it => it.type.startsWith('image/'));
		if (!imageItems.length) {
			if (takeLargePaste(e.clipboardData ? e.clipboardData.getData('text/plain') : '')) { e.preventDefault(); }
			return;
		}
		e.preventDefault();
		addImageFiles(/** @type {File[]} */ (imageItems.map(item => item.getAsFile()).filter(Boolean)));
	});
	// ---- Drag and drop ----------------------------------------------------------
	// Files dragged over the window light up the composer. Dropping attaches images and reads small text
	// files into the box as a fenced block. Everything else is named and skipped. Without these handlers
	// the browser would navigate to the dropped file.

	/** Largest text file read into the box, in bytes. */
	const MAX_DROPPED_TEXT_BYTES = 100 * 1024;
	const TEXT_FILE = /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|jsx|ts|tsx|py|java|kt|c|h|cc|cpp|hpp|cs|go|rs|rb|php|swift|sh|bash|ps1|bat|yml|yaml|toml|ini|cfg|xml|html|htm|css|scss|csv|tsv|log|sql|vue|svelte|gradle|properties)$/i;
	let dragDepth = 0;
	const composerBox = document.querySelector('.composer-box');
	/** @param {DragEvent} e */
	const carriesFiles = e => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
	const clearDropTarget = () => { dragDepth = 0; composerBox?.classList.remove('drop-target'); };

	/** Wraps text in a code fence long enough not to be closed by anything inside it. @param {string} name @param {string} text */
	function fenced(name, text) {
		let fence = '```';
		while (text.includes(fence)) { fence += '`'; }
		return `${name}\n${fence}\n${text.replace(/\n$/, '')}\n${fence}\n`;
	}

	/** @param {File[]} files */
	async function takeDroppedFiles(files) {
		const images = files.filter(f => f.type.startsWith('image/'));
		const skipped = [];
		if (images.length) { addImageFiles(images); }
		for (const file of files.filter(f => !f.type.startsWith('image/'))) {
			const readable = file.type.startsWith('text/') || TEXT_FILE.test(file.name);
			if (!readable || file.size > MAX_DROPPED_TEXT_BYTES) { skipped.push(file.name); continue; }
			try {
				insertText(els.input, fenced(file.name, await file.text()));
			} catch {
				skipped.push(file.name);
			}
		}
		if (skipped.length) {
			showNotice(`Not attached: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ` and ${skipped.length - 3} more` : ''}. Images and text files up to ${MAX_DROPPED_TEXT_BYTES / 1024} KB can be dropped here.`, true);
		}
		els.input.focus();
	}

	document.addEventListener('dragenter', e => {
		if (!carriesFiles(e)) { return; }
		e.preventDefault();
		if (!SETTINGS_ONLY) { dragDepth++; composerBox?.classList.add('drop-target'); }
	});
	document.addEventListener('dragover', e => {
		if (!carriesFiles(e)) { return; }
		e.preventDefault();
		if (e.dataTransfer) { e.dataTransfer.dropEffect = SETTINGS_ONLY ? 'none' : 'copy'; }
	});
	document.addEventListener('dragleave', e => {
		if (!carriesFiles(e)) { return; }
		dragDepth = Math.max(0, dragDepth - 1);
		if (!dragDepth) { composerBox?.classList.remove('drop-target'); }
	});
	document.addEventListener('drop', e => {
		if (!carriesFiles(e)) { return; }
		e.preventDefault();
		clearDropTarget();
		if (SETTINGS_ONLY || !e.dataTransfer) { return; }
		void takeDroppedFiles(Array.from(e.dataTransfer.files));
	});
	window.addEventListener('blur', clearDropTarget);
	els.enhanceButton.addEventListener('click', enhance);

	// ---- Voice input ------------------------------------------------------------
	// Click the microphone to record, click again to finish. The recording goes to the host,
	// which has it transcribed by the provider chosen in settings; the text comes back into
	// the box (`dictation`) for review. Nothing here sends a message. The button exists only
	// while voice input is switched on, and only the desktop app grants the microphone.

	/** The longest single recording; the host refuses anything over its own size cap too. */
	const MAX_DICTATION_MS = 5 * 60 * 1000;
	/** @type {{ recorder: MediaRecorder, stream: MediaStream, chunks: Blob[], timer: number, discard: boolean } | null} */
	let dictation = null;

	/** Shows whether voice input is available, and what the button is doing. */
	function renderMic(state) {
		els.micButton.classList.toggle('recording', state === 'recording');
		els.micButton.classList.toggle('busy', state === 'busy');
		els.micButton.disabled = state === 'busy';
		els.micButton.setAttribute('aria-pressed', String(state === 'recording'));
		els.micButton.title = state === 'recording' ? 'Finish dictating (Esc discards)' : state === 'busy' ? 'Transcribing…' : 'Dictate (click to start, click again to finish)';
	}

	/** Stops the recording. `discard` throws it away; otherwise it is sent to be transcribed. */
	function stopDictation(discard) {
		if (!dictation) { return; }
		dictation.discard = discard;
		clearTimeout(dictation.timer);
		try { dictation.recorder.stop(); } catch { finishDictation(); }
	}

	/** Releases the microphone and, unless discarded, hands the recording to the host. */
	function finishDictation() {
		const d = dictation;
		dictation = null;
		if (!d) { return; }
		for (const track of d.stream.getTracks()) { track.stop(); }
		const blob = new Blob(d.chunks, { type: d.recorder.mimeType || 'audio/webm' });
		if (d.discard || !blob.size) { renderMic('idle'); return; }
		renderMic('busy');
		const reader = new FileReader();
		reader.onload = () => {
			const url = String(reader.result || '');
			vscode.postMessage({ type: 'transcribe', audio: url.slice(url.indexOf(',') + 1), mimeType: blob.type });
		};
		reader.onerror = () => { renderMic('idle'); showNotice('Could not read the recording.', true); };
		reader.readAsDataURL(blob);
	}

	async function startDictation() {
		if (dictation || els.micButton.disabled) { return; }
		if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
			showNotice('Voice input is not available here.', true);
			return;
		}
		let stream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		} catch {
			showNotice('The microphone could not be opened. Check that one is connected and that Stormcoder may use it.', true);
			return;
		}
		const recorder = new MediaRecorder(stream);
		const state = { recorder, stream, chunks: /** @type {Blob[]} */ ([]), timer: 0, discard: false };
		recorder.addEventListener('dataavailable', e => { if (e.data && e.data.size) { state.chunks.push(e.data); } });
		recorder.addEventListener('stop', finishDictation);
		state.timer = window.setTimeout(() => stopDictation(false), MAX_DICTATION_MS);
		dictation = state;
		recorder.start();
		renderMic('recording');
	}

	els.micButton.addEventListener('click', () => { if (dictation) { stopDictation(false); } else { void startDictation(); } });
	document.addEventListener('keydown', e => { if (e.key === 'Escape' && dictation) { e.preventDefault(); stopDictation(true); } }, true);
	els.sendButton.addEventListener('click', () => { send(); els.input.focus({ preventScroll: true }); });
	els.stopButton.addEventListener('click', stopActiveRun);
	els.input.addEventListener('input', () => { autoSize(); updateSlashMenu(); updateMentionMenu(); });
	els.input.addEventListener('click', updateMentionMenu);
	els.input.addEventListener('blur', () => setTimeout(hideMentionMenu, 120));
	els.input.addEventListener('blur', hideSlashMenu);
	els.input.addEventListener('keydown', (e) => {
		// An input method (Chinese, Japanese, Korean…) confirms its candidate with Enter; that
		// keystroke belongs to the IME, and treating it as "send" sent a half-typed message.
		// keyCode 229 is how some Chromium builds report the same keystroke instead.
		if (e.isComposing || e.keyCode === 229) { return; }
		if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
			e.preventDefault();
			toggleStash();
			return;
		}
		if (mentionMenuOpen()) {
			if (e.key === 'ArrowDown') { e.preventDefault(); moveMentionSelection(1); return; }
			if (e.key === 'ArrowUp') { e.preventDefault(); moveMentionSelection(-1); return; }
			if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && mentionItems.length) { e.preventDefault(); applyMention(); return; }
			if (e.key === 'Escape') { e.preventDefault(); hideMentionMenu(); return; }
		}
		if (slashMenuOpen()) {
			if (e.key === 'ArrowDown') { e.preventDefault(); moveSlashSelection(1); return; }
			if (e.key === 'ArrowUp') { e.preventDefault(); moveSlashSelection(-1); return; }
			if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
				e.preventDefault();
				// The command is already fully typed and unambiguous ("/ask" with only
				// "ask" matching) — Enter sends it, same as it would with the menu closed.
				// Completing it instead (a no-op: it already reads "/ask") would eat the
				// Enter and leave the user pressing it a second time to actually send.
				// Tab never sends — it only completes, so it stays predictable either way.
				const chosen = slashMatches[slashIndex];
				if (e.key === 'Enter' && chosen && els.input.value.toLowerCase() === '/' + chosen.cmd) {
					hideSlashMenu();
					send();
				} else {
					applySlashSelection();
				}
				return;
			}
			if (e.key === 'Escape') { e.preventDefault(); hideSlashMenu(); return; }
		}
		if (e.key === 'Escape' && pendingEdit) { e.preventDefault(); endPromptEdit(); return; }
		// With something typed, Ctrl+Enter is somebody sending it, not an answer to a card.
		if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !els.input.value.trim() && prompts.key(activeSessionId, 'allow')) { e.preventDefault(); return; }
		if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && recallPrompt(e.key === 'ArrowUp' ? -1 : 1)) { e.preventDefault(); return; }
		if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
	});

	/** Which earlier prompt the box shows, counted back from the newest, and its text; null when it holds the user's own. @type {{ sessionId: string, back: number, text: string } | null} */
	let recalled = null;
	/**
	 * Up in an empty box brings back the prompts sent in this chat, newest first; Down goes the
	 * other way and ends on an empty box. As soon as a recalled prompt is changed it is a draft
	 * like any other, and the arrows only move the caret again.
	 * @param {-1 | 1} step -1 for older
	 * @returns {boolean} whether the key was used
	 */
	function recallPrompt(step) {
		const s = cur();
		if (!s || pendingEdit) { return false; }
		const box = els.input;
		const holding = !!recalled && recalled.sessionId === s.id && recalled.text === box.value;
		if (!holding && (box.value !== '' || step > 0)) { return false; }
		// In a recalled prompt of several lines the arrows walk its lines first.
		if (holding && box.selectionStart === box.selectionEnd) {
			const at = box.selectionStart ?? 0;
			if (step < 0 ? box.value.lastIndexOf('\n', at - 1) !== -1 && at > 0 : box.value.indexOf('\n', at) !== -1) { return false; }
		}
		/** @type {string[]} */
		const sent = [];
		for (const m of s.messages) {
			if (m.role === 'user' && !m.kind && !m.fromAgentSession && !m.fromEditor && m.content && m.content !== sent[sent.length - 1]) { sent.push(m.content); }
		}
		const back = (holding && recalled ? recalled.back : 0) - step;
		if (back > sent.length) { return holding; }
		if (back < 1) {
			recalled = null;
			box.value = '';
		} else {
			recalled = { sessionId: s.id, back, text: sent[sent.length - back] };
			box.value = recalled.text;
		}
		autoSize();
		box.setSelectionRange(box.value.length, box.value.length);
		return true;
	}

	// Esc, with nothing left to close: denies the approval on screen, else stops the run. Listens
	// last (bubbling, on the window), so a menu, a dialog, dictation or an open panel that used
	// the key has already said so with preventDefault.
	window.addEventListener('keydown', e => {
		if (SETTINGS_ONLY || e.isComposing || e.keyCode === 229 || e.defaultPrevented) { return; }
		if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !editableTarget() && prompts.key(activeSessionId, 'allow')) { e.preventDefault(); return; }
		if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) { return; }
		if (document.querySelector('dialog[open], .sc-menu')) { return; }
		const at = document.activeElement;
		if (at instanceof HTMLInputElement && at.closest('.prompt-card')) {
			// Writing in a card: Esc only leaves its box.
			e.preventDefault();
			els.input.focus({ preventScroll: true });
			return;
		}
		if (prompts.key(activeSessionId, 'deny')) { e.preventDefault(); return; }
		if (cur()?.streaming) { e.preventDefault(); stopActiveRun(); }
	});

	// ---- Clipboard & editing shortcuts --------------------------------------------
	// Keystrokes inside the webview are also forwarded to the workbench for keybinding
	// dispatch, and on some setups that swallows the native clipboard shortcuts before
	// Chromium's default editing behaviour runs. Paste, select-all, undo and redo are handled here
	// so they always work in the chat box and key fields. Copy and cut are the browser's own: a
	// script's clipboard write can be refused, and a cut that then removes the text loses it.

	/** The focused editable element (chat box or a settings input), if any. */
	function editableTarget() {
		const el = document.activeElement;
		if (el instanceof HTMLTextAreaElement) { return el; }
		if (el instanceof HTMLInputElement && ['text', 'password', 'search', 'url'].includes(el.type)) { return el; }
		return null;
	}

	/**
	 * Inserts text at the element's cursor, replacing any selection.
	 * @param {HTMLTextAreaElement | HTMLInputElement} el
	 * @param {string} text
	 */
	function insertText(el, text) {
		el.setRangeText(text, el.selectionStart ?? 0, el.selectionEnd ?? 0, 'end');
		el.dispatchEvent(new Event('input', { bubbles: true }));
	}

	/**
	 * Pastes clipboard content into the element. For the chat box a rich read is
	 * attempted first so copied screenshots become image attachments (mirroring the
	 * `paste` event handler above, which doesn't fire when we handle the keystroke).
	 * @param {HTMLTextAreaElement | HTMLInputElement} el
	 */
	async function pasteFromClipboard(el) {
		try {
			let text = '';
			if (el === els.input && navigator.clipboard?.read) {
				const items = await navigator.clipboard.read();
				/** @type {File[]} */
				const images = [];
				for (const item of items) {
					const imageType = item.types.find(t => t.startsWith('image/'));
					if (imageType) {
						images.push(new File([await item.getType(imageType)], 'pasted', { type: imageType }));
						continue;
					}
					if (item.types.includes('text/plain')) {
						text += await (await item.getType('text/plain')).text();
					}
				}
				if (images.length) { addImageFiles(images); }
			} else {
				text = await navigator.clipboard.readText();
			}
			if (text && !(el === els.input && takeLargePaste(text))) { insertText(el, text); }
		} catch {
			// Rich read can be refused where plain text is still allowed — retry.
			try {
				const text = await navigator.clipboard.readText();
				if (text && !(el === els.input && takeLargePaste(text))) { insertText(el, text); }
			} catch (err) {
				showNotice('Could not read the clipboard: ' + (err instanceof Error ? err.message : String(err)), true);
			}
		}
	}

	/** Set by any `paste` event; the Ctrl+V handler below checks it to know the native paste worked. */
	let nativePasteSeen = false;
	document.addEventListener('paste', () => { nativePasteSeen = true; }, true);

	document.addEventListener('keydown', (e) => {
		// Escape closes the settings / history panels from anywhere in the view.
		// (The Settings page is always open: hiding it there would only stop it from updating.)
		if (e.key === 'Escape' && !SETTINGS_ONLY && !els.settingsPanel.classList.contains('hidden')) {
			e.preventDefault();
			els.settingsPanel.classList.add('hidden');
			els.input.focus();
			return;
		}
		if (e.key === 'Escape' && els.historyPanel && !els.historyPanel.classList.contains('hidden')) {
			e.preventDefault();
			els.historyPanel.classList.add('hidden');
			els.input.focus();
			return;
		}
		const mod = e.ctrlKey || e.metaKey;
		if (!mod || e.altKey) { return; }
		const key = e.key.toLowerCase();
		const el = editableTarget();
		if (key === 'a' && el) {
			e.preventDefault();
			el.select();
		} else if (key === 'v' && !e.shiftKey && el) {
			// Let the native paste run: it fires `paste` with the clipboard's images and text, and needs no
			// permission. navigator.clipboard.read() is refused in the desktop app ("Read permission
			// denied"), which is why pasted screenshots never arrived. Only if no paste event shows up
			// (a host that swallows the shortcut) fall back to the async clipboard.
			nativePasteSeen = false;
			setTimeout(() => { if (!nativePasteSeen) { void pasteFromClipboard(el); } }, 200);
		} else if (key === 'z' && el) {
			e.preventDefault();
			document.execCommand(e.shiftKey ? 'redo' : 'undo');
		} else if (key === 'y' && el) {
			e.preventDefault();
			document.execCommand('redo');
		}
	});

	/**
	 * Takes over a transcript from the host, which owns it: its conversation becomes the chat's
	 * messages, and its record of tool calls, phases and settled questions becomes the events drawn
	 * between them. Two things here may be newer than what it sent: a turn it has not taken in yet,
	 * and the card of a question that was answered in this window, which is drawn as it was.
	 * @param {Session} s
	 * @param {Msg[]} list
	 */
	function adoptTranscript(s, list) {
		const cards = new Map();
		const bars = [];
		for (const ev of sessionEvents.get(s.id) || []) {
			if (ev.kind !== 'node') { continue; }
			const id = ev.node.getAttribute('data-prompt-id');
			if (id) { cards.set(id, ev.node); } else { bars.push(ev); }
		}
		/** @type {Msg[]} */
		const messages = [];
		const events = [];
		for (const m of list) {
			if (m.kind !== 'event') { messages.push(m); continue; }
			const e = m.event || {};
			const at = messages.length;
			if (e.type === 'tool') { events.push({ ...e, kind: 'tool', at }); }
			else if (e.type === 'phase' || e.type === 'run' || (e.type === 'changes' && Array.isArray(e.files))) { events.push({ ...e, kind: e.type, at }); }
			else if (e.type === 'prompt') {
				const node = cards.get(e.id);
				events.push({ kind: 'node', at, node: node && !node.classList.contains('prompt-open') ? node : settledPrompt(e) });
			}
		}
		const have = new Set(messages.map(m => m.id));
		messages.push(...s.messages.filter(m => m.unconfirmed && !have.has(m.id)));
		for (const bar of bars) { events.push({ ...bar, at: Math.min(bar.at, messages.length) }); }
		events.sort((a, b) => a.at - b.at);
		s.messages = messages;
		sessionEvents.set(s.id, events.slice(-EVENT_CAP));
	}

	/** The card of an approval or question that was settled earlier, as media/prompts.js leaves one. */
	function settledPrompt(e) {
		const card = document.createElement('div');
		card.className = 'prompt-card prompt-answered';
		card.setAttribute('data-prompt-id', String(e.id || ''));
		const add = (/** @type {string} */ cls, /** @type {string} */ text) => {
			const line = document.createElement('div');
			line.className = cls;
			line.textContent = text;
			card.appendChild(line);
		};
		add('prompt-resolved', e.subject ? `${e.summary}: ${e.subject}` : String(e.summary || ''));
		if (e.detail) { add('prompt-resolved-detail', e.detail); }
		return card;
	}

	/**
	 * Chat-stream messages the host broadcasts to every webview. The detached Settings tab
	 * shares no live conversation, so it must ignore these — otherwise they would mutate a
	 * phantom session and race the sidebar over persisted history.
	 *
	 * `'remote'` deliberately does NOT belong here, even though it looks like it fits the
	 * "session-ownership traffic" group below: connection status, pairing replies, device
	 * lists and errors are the desktop's one global remote-control state, not chat/session
	 * data, and the "Remote control" section lives inside the Settings panel itself — which
	 * IS the detached tab whenever it's opened via the gear icon (`requestOpenSettings` →
	 * `openSettingsWindow`). Filtering it out here left that tab's status dot stuck at "off"
	 * forever regardless of the real connection state, and silently dropped every pairing
	 * reply and error `media/pairing.js` needed to show — see `scripts/test-webview.mjs`'s
	 * assertion on this list for the guard against it recurring.
	 */
	const CHAT_ONLY_MESSAGES = [
		'token', 'agentStepStart', 'agentStepEnd', 'toolStart', 'toolEnd',
		'done', 'newChat', 'inline', 'autoPhase', 'autoSummary', 'editProposal', 'compacted', 'steerable', 'steerRejected', 'turnRejected',
		'historyResults', 'contextUsage', 'approvalRequest', 'askRequest', 'promptCancel', 'mentionResults',
		// Session-ownership traffic (see i-need-your-help-unified-scott.md's "remote control"
		// plan): the detached Settings tab shares no live conversation, so a `sessions`/
		// `transcript` push (or a run announcing itself via `runStart`) has nothing to attach
		// to there.
		'sessions', 'transcript', 'runStart', 'userTurn', 'commands',
		// Images for the composer, which the Settings tab does not show.
		'pickedImages',
		'fileRefs',
	];

	window.addEventListener('message', (event) => {
		// Only the host speaks here. A frame embedded in the chat (a page the agent wrote) or
		// any other window posting a look-alike message is ignored; shell/bridge.js drops those
		// first, and this holds where there is no bridge.
		if (event.source && event.source !== window && event.source !== window.parent) { return; }
		const msg = event.data;
		if (SETTINGS_ONLY && CHAT_ONLY_MESSAGES.includes(msg.type)) { return; }
		switch (msg.type) {
			case 'config': {
				providers = msg.providers || [];
				if (msg.auto) { autoConfig = msg.auto; }
				if (msg.approval) {
					approval = msg.approval;
					if (els.approvalSelect) { els.approvalSelect.value = approval; }
				}
				if (msg.engine && typeof msg.engine === 'object') {
					const e = msg.engine;
					engineConfig = {
						selected: e.selected === 'claude-code' ? 'claude-code' : 'builtin',
						running: e.running === 'claude-code' ? 'claude-code' : 'builtin',
						installed: typeof e.installed === 'string' ? e.installed : '',
						loaded: typeof e.loaded === 'string' ? e.loaded : '',
						fastModel: typeof e.fastModel === 'string' ? e.fastModel : '',
						installing: e.installing === true,
						notice: typeof e.notice === 'string' ? e.notice : '',
					};
				}
				if (msg.toolCalls === 'grouped' || msg.toolCalls === 'all' || msg.toolCalls === 'hideSuccessful') { toolCallsMode = msg.toolCalls; generalConfig.toolCalls = msg.toolCalls; }
				if (typeof msg.keepAwake === 'string') { generalConfig.keepAwake = msg.keepAwake; }
				if (typeof msg.notifications === 'string') { generalConfig.notifications = msg.notifications; }
				if (typeof msg.voiceProvider === 'string') { generalConfig.voiceProvider = msg.voiceProvider; }
				if (typeof msg.voiceModel === 'string') { generalConfig.voiceModel = msg.voiceModel; }
				if (typeof msg.voice === 'boolean') {
					els.micButton.classList.toggle('hidden', !msg.voice);
					if (!msg.voice) { stopDictation(true); }
				}
				if (typeof msg.systemPrompt === 'string') { generalConfig.systemPrompt = msg.systemPrompt; }
				if (typeof msg.maxTokens === 'number') { generalConfig.maxTokens = msg.maxTokens; }
				if (typeof msg.rules === 'string') { generalConfig.rules = msg.rules; }
				if (typeof msg.maxSteps === 'number') { generalConfig.maxSteps = msg.maxSteps; }
				if (typeof msg.maxRunMinutes === 'number') { generalConfig.maxRunMinutes = msg.maxRunMinutes; }
				if (typeof msg.memoryEnabled === 'boolean') { generalConfig.memoryEnabled = msg.memoryEnabled; }
				if (typeof msg.memoryRecentRuns === 'number') { generalConfig.memoryRecentRuns = msg.memoryRecentRuns; }
				// Auto stays local-only (the host never persists it as `defaultProvider`), so it's
				// never touched here. Otherwise, always follow the host's `selectedProvider`: it's
				// the one shared setting every connected client (this tab, a detached Settings
				// window, a paired phone) can change, and a change made anywhere — including a
				// remote client's own `setProvider` — has to reach every other one, not just get
				// picked up once this tab's own selection happens to have gone invalid (e.g. its
				// provider's key was removed). Falling back to "keep the invalid selection" here
				// used to mean a provider switch made on a phone silently never showed up in the
				// desktop panel.
				// That is what a chat starts with; one that has run or had a model picked keeps its own.
				if (defaultProvider !== AUTO_PROVIDER && typeof msg.selectedProvider === 'string' && providers.some(p => p.id === msg.selectedProvider)) {
					defaultProvider = msg.selectedProvider;
				}
				applyPicker();
				// The welcome screen may already be up from before this config arrived.
				workspaceName = typeof msg.workspaceName === 'string' ? msg.workspaceName : '';
				{ const empty = els.messages.querySelector('.empty'); if (empty instanceof HTMLElement) { placeFirstRun(empty); } }
				if (!els.settingsPanel.classList.contains('hidden')) { renderSettings(); }
				break;
			}
			case 'selectProvider':
				if (msg.provider === AUTO_PROVIDER || providers.some(p => p.id === msg.provider)) {
					selectedProvider = defaultProvider = msg.provider;
					const chat = cur();
					if (chat) { chat.provider = msg.provider; chat.model = ''; }
					saveState();
					applyPicker();
					setChatModel();
				}
				break;
			case 'openSettings':
				els.settingsPanel.classList.remove('hidden'); renderSettings();
				break;
			case 'memoryState':
				memoryState = msg.state;
				// What was added or changed is shown; a rejected edit leaves the box as typed.
				if (msg.message) { memoryFeedback(msg.message, !!msg.error); }
				if (/^Remembered/.test(msg.message || '')) { els.memoryNewText.value = ''; }
				renderMemory();
				break;
			case 'models':
				fetchedModels[msg.provider] = normalizeModelEntries(msg.models);
				missingModels[msg.provider] = msg.missing && typeof msg.missing.model === 'string' ? msg.missing : undefined;
				if (typeof msg.error === 'string' && msg.error) {
					modelErrors[msg.provider] = msg.error;
					// Only an explicit ⟳ earns a notice; the background refresh after every
					// settings change would otherwise repeat the same failure on each one.
					if (refreshingModels.has(msg.provider)) { showNotice(msg.error, true); }
				} else {
					delete modelErrors[msg.provider];
				}
				if (refreshingModels.delete(msg.provider) && msg.provider === selectedProvider) {
					els.refreshModels.classList.remove('busy');
				}
				if (msg.provider === selectedProvider) {
					renderModelSelect(); updateModeAvailability();
					// The live catalog may reveal the current model can't do tools.
					if (curMode() === 'agent' && !isAuto()) { ensureAgentModel(); }
				}
				// Refill any Auto-Routing role picker showing this provider in place — not a
				// full renderAutoRouting(), which would drop an in-progress custom id.
				for (const filler of roleModelFillers.values()) {
					if (filler.providerOf() === msg.provider) { filler.fill(); }
				}
				fillEngineFastSelect();
				fillVoiceSelects();
				break;
			case 'token': {
				const s = sessionFor(msg);
				if (!s) { break; }
				if (s.pending === null) { openStream(s); }
				s.pending += msg.delta;
				if (s.id === activeSessionId && activeAssistantBody) {
					noteWorkingProgress();
					scheduleStreamRender(s);
				}
				break;
			}
			case 'autoPhase': {
				// Finalize whatever the previous phase streamed, then open this phase.
				const s = sessionFor(msg);
				if (!s) { break; }
				commitPending(s);
				recordEvent(s, { kind: 'phase', label: msg.label, provider: msg.provider, model: msg.model, source: msg.source });
				if (s.id === activeSessionId) {
					noteWorkingProgress();
					appendPhaseHeader(msg.label, msg.provider, msg.model, msg.source);
				}
				if (msg.streaming) { openStream(s); }
				break;
			}
			case 'autoSummary': {
				// Posted once per Auto run, just before 'done'. Recorded in the transcript
				// (with a `kind`, so it is never sent back to a model as conversation) rather
				// than only drawn: a background tab renders nothing at all, and the drawn node
				// is thrown away by the next renderAll.
				const s = sessionFor(msg);
				if (!s || !Array.isArray(msg.phases) || !msg.phases.length) { break; }
				commitPending(s);
				const text = 'Models used: ' + msg.phases
					.map(p => `${p.label || p.role}: ${p.provider} · ${p.model} (${p.source === 'configured' ? 'pinned' : 'auto'})`)
					.join('; ');
				s.messages.push({ id: msg.turnId, role: 'assistant', content: text, kind: 'auto', phases: msg.phases });
				saveState();
				if (s.id === activeSessionId) { appendAutoSummary(msg.phases); }
				break;
			}
			case 'steerable': {
			// The host answered this turn without an agent loop even though the tab sent it
			// as one — a greeting in Auto. Steering only reaches a live loop, so input typed
			// into this run has to be queued instead; `runMode` deliberately stays as it was,
			// since a queued follow-up must still run in the mode the user picked.
			const s = sessionFor(msg);
			if (!s) { break; }
			s.steerable = !!msg.steerable;
			// Not persisted, and must not be: saveState keeps only the transcript-shaped
			// fields, and a reload restores `streaming: false` with no `runMode` at all —
			// so the reloaded tab cannot steer anything regardless of this flag.
			if (s.id === activeSessionId) { updateComposer(); }
			break;
		}
		case 'steerRejected': {
			const s = sessionFor(msg);
			if (!s || typeof msg.text !== 'string') { break; }
			undoSteer(s, msg.text, msg.turnId);
			break;
		}
		case 'turnRejected': {
			// The host did not take a message this window already shows: an edit it refused, or a
			// queued follow-up another device sent first. The transcript it sends next has the rest.
			const s = sessions.find(x => x.id === msg.sessionId);
			if (!s) { break; }
			dropTurn(s, msg.turnId);
			if (msg.runId && msg.runId === s.runId) { s.streaming = false; s.pending = null; }
			if (msg.restore) {
				giveBack(s, String(msg.text || ''), s.lastSent && s.lastSent.turnId === msg.turnId ? s.lastSent.extras : undefined);
			}
			renderTabs();
			if (s.id === activeSessionId) { stopWorking(); updateComposer(); }
			break;
		}
		case 'agentStepStart': {
				// Open a fresh streaming bubble for the implementer's next step.
				const s = sessionFor(msg);
				if (!s) { break; }
				commitPending(s);
				openStream(s);
				break;
			}
			case 'agentStepEnd': {
				// Authoritative full text for the step (covers non-streaming providers too).
				const s = sessionFor(msg);
				if (!s) { break; }
				if (typeof msg.content === 'string' && msg.content) {
					if (s.pending === null) { openStream(s); }
					cancelStreamRender();
					s.pending = msg.content;
					if (s.id === activeSessionId && activeAssistantBody) {
						activeAssistantBody.parentElement?.classList.remove('awaiting');
						setStreamingMarkdown(activeAssistantBody, msg.content);
					}
				} else if (msg.content === '' && s.pending) {
					// The runner's word for "drop what was streamed": an attempt that failed and is
					// about to be made again, or a closing reply that only repeats the last one.
					cancelStreamRender();
					s.pending = '';
				}
				commitPending(s);
				scrollToBottom();
				break;
			}
			case 'toolStart': {
				// Commit any open assistant bubble so the tool block renders after it.
				const s = sessionFor(msg);
				if (!s) { break; }
				commitPending(s);
				// Recorded for every tab, so the card is still there after a tab switch or any
				// transcript rebuild; drawn live only for the visible one.
				const id = msg.id || ('t' + (toolSeq++));
				recordEvent(s, { kind: 'tool', id, name: msg.name, args: msg.args, parentCallId: msg.parentCallId, running: true });
				if (s.id === activeSessionId) {
					noteWorkingProgress();
					// `parentCallId` names a delegate's `spawn_subagent` card; when that card
					// is still on screen this call nests under it. A named parent that is not
					// found (e.g. scrolled out of a windowed transcript) falls back to a plain
					// top-level card — visible but unparented beats vanishing silently.
					const parent = msg.parentCallId ? toolEls.get(toolKey(s.id, msg.parentCallId)) : undefined;
					const el = appendToolEl(msg.name, msg.args, parent ? childrenContainer(parent) : undefined);
					toolEls.set(toolKey(s.id, id), el);
					linkFiles();
				}
				break;
			}
			case 'toolEnd': {
				const s = sessionFor(msg);
				if (!s) { break; }
				const events = sessionEvents.get(s.id) || [];
				const ev = msg.id
					? events.find(e => e.kind === 'tool' && e.id === msg.id)
					: events.find(e => e.kind === 'tool' && e.running);
				if (ev) {
					ev.running = false;
					ev.result = String(msg.result ?? '');
					ev.isError = !!msg.isError;
					if (msg.name) { ev.name = msg.name; }
					if (typeof msg.diff === 'string') { ev.diff = msg.diff; ev.added = Number(msg.added) || 0; ev.removed = Number(msg.removed) || 0; }
				}
				// Cards are drawn only for the visible tab; a background tab's result is kept
				// above and shows when the tab is next drawn.
				if (s.id !== activeSessionId) { break; }
				// Outside the block lookup: a tool that started while this tab was in the
				// background has no block here, but its finishing is still progress.
				noteWorkingProgress();
				const key = ev ? toolKey(s.id, ev.id) : undefined;
				const t = key ? toolEls.get(key) : undefined;
				if (key && t && ev) {
					finishToolCard(t, ev);
					toolEls.delete(key);
					settleToolCard(t.wrap);
					// A file the call created was not one when the row was first looked up.
					if (isEditRow(ev)) {
						for (const f of t.wrap.querySelectorAll('.file-ref')) { knownFiles.delete(fileKey(/** @type {HTMLElement} */ (f).dataset.path)); }
						linkFiles();
					}
					scrollToBottom();
				}
				break;
			}
			case 'approvalRequest':
			case 'askRequest': {
				// Prompts belong to a live run: a straggler from a superseded one has no
				// answerable question, and the host has already torn its promise down.
				const s = sessionFor(msg);
				if (!s) { break; }
				commitPending(s);
				if (s.id === activeSessionId) {
					prompts.render(msg);
					noteWorkingProgress();
				} else {
					// Belongs to a background tab: remember it so switching there draws it,
					// rather than losing a card the run is still blocked on.
					prompts.track(msg);
				}
				renderTabs();
				break;
			}
			case 'promptCancel':
				prompts.cancel(msg.id, msg.reason);
				renderTabs();
				noteWorkingProgress();
				break;
			case 'compacted': {
				const s = sessionFor(msg);
				if (!s) { break; }
				s.compactSummary = typeof msg.summary === 'string' && msg.summary ? msg.summary : s.compactSummary;
				// Turns before this one are part of the summary now and can no longer be edited.
				s.compactedBefore = msg.compactedBefore;
				saveState();
				break;
			}
			case 'editProposal': {
				const s = sessionFor(msg);
				if (!s) { break; }
				commitPending(s);
				const bar = document.createElement('div');
				bar.className = 'edit-apply edit-proposal';
				const label = document.createElement('span');
				label.append('Proposed changes to ');
				const code = document.createElement('code');
				code.textContent = msg.path || 'file';
				label.appendChild(code);
				const apply = document.createElement('button');
				apply.type = 'button';
				apply.className = 'apply-edit-btn';
				apply.textContent = 'Apply';
				apply.addEventListener('click', () => {
					vscode.postMessage({ type: 'applyEdit', proposalId: msg.proposalId });
					apply.disabled = true;
					apply.textContent = 'Applied';
				});
				bar.append(label, apply);
				// Kept as a node: the bar (and whether it was applied) survives a rebuild.
				recordEvent(s, { kind: 'node', node: bar });
				if (s.id === activeSessionId) {
					els.messages.appendChild(bar);
								scrollToBottom();
				}
				break;
			}
			case 'context':
				currentContext = msg.context; renderContext();
				break;
			case 'pickedImages': {
				// The host's reply to 'pickImages': files it read and typed by their bytes, still
				// full size — they go through the same resize and cap as a pasted screenshot.
				const picked = Array.isArray(msg.images) ? msg.images : [];
				addImageFiles(picked.map(img => {
					const binary = atob(String(img.data || ''));
					const bytes = new Uint8Array(binary.length);
					for (let i = 0; i < binary.length; i++) { bytes[i] = binary.charCodeAt(i); }
					return new File([bytes], String(img.name || 'image'), { type: String(img.mimeType || '') });
				}));
				if (Array.isArray(msg.skipped) && msg.skipped.length) {
					showNotice(`Not attached: ${msg.skipped.join(', ')}.`, true);
				}
				els.input.focus();
				break;
			}
			case 'savedCommands':
				renderSavedCommands(Array.isArray(msg.commands) ? msg.commands : []);
				break;
			case 'changes':
			case 'usageReport':
				// Answers to a paired phone's request, sent to the device that asked. This panel
				// never asks: the desktop has its own Changes view and Usage sheet.
				break;
			case 'dictation':
				renderMic('idle');
				if (typeof msg.text === 'string' && msg.text) {
					const at = els.input.selectionStart ?? els.input.value.length;
					const lead = at > 0 && !/\s$/.test(els.input.value.slice(0, at)) ? ' ' : '';
					insertText(els.input, lead + msg.text);
					els.input.focus();
				} else if (typeof msg.error === 'string') {
					showNotice(msg.error, true);
				}
				break;
			case 'enhancedPrompt':
				endEnhance();
				if (enhanceRequest && enhanceRequest.sessionId === activeSessionId && els.input.value.trim() === enhanceRequest.text) {
					els.input.value = msg.text || els.input.value;
					autoSize(); els.input.focus();
				} else if (msg.text) {
					showNotice('Enhanced prompt ready, but the box changed while it ran, so it was not applied:\n\n' + msg.text, false);
				}
				enhanceRequest = null;
				break;
			case 'enhanceError':
				endEnhance();
				showNotice(msg.message, false);
				break;
			case 'skills':
				skillsList = msg.skills || [];
				// The host sends an array; tolerate the legacy single-string form.
				activeSkills = Array.isArray(msg.active) ? msg.active : (msg.active ? [msg.active] : []);
				renderSkillChip();
				if (!els.settingsPanel.classList.contains('hidden')) { renderSkillList(); }
				break;
			case 'history': {
				// Host-persisted archive (survives restarts). Nothing populates `history`
				// locally anymore — closing/clearing a tab archives on the host now — so this
				// is a plain replace rather than the old client/host merge.
				const emptyBefore = !cur()?.messages.length;
				history = Array.isArray(msg.history)
					? msg.history.filter(h => h && typeof h === 'object' && typeof h.id === 'string')
						.map(h => ({ ...h, title: String(h.title || ''), count: Number(h.count) || 0, pinned: h.pinned === true }))
					: [];
				// Not under the title being edited: the push that confirms something else would close it.
				if (!els.historyPanel.classList.contains('hidden') && !renamingHistory) { renderHistoryPanel(); }
				if (emptyBefore) { renderAll(); }
				break;
			}
			case 'historyResults':
				if (msg.query === els.historySearch.value.trim()) {
					historyMatches = new Map((Array.isArray(msg.results) ? msg.results : []).map(r => [String(r.id), String(r.snippet || '')]));
					if (!renamingHistory) { renderHistoryPanel(); }
				}
				break;
			case 'mcp':
				renderMcpList(msg.status, msg.toolCount || 0, msg.engineServers || 0);
				break;
			case 'checkpoint': {
				const s = sessionFor(msg);
				if (!s) { break; }
				const files = Array.isArray(msg.files) ? msg.files.map(String) : [];
				const runId = String(msg.checkpointRunId || '');
				const known = (sessionEvents.get(s.id) || []).find(ev => ev.kind === 'changes' && ev.runId === runId);
				if (files.length) {
					s.undo = { runId, files };
					if (!known) {
						const stats = Array.isArray(msg.stats) ? msg.stats.filter(f => f && typeof f.path === 'string')
							: files.map(f => ({ path: f.replace(/ \(new\)$/, ''), created: / \(new\)$/.test(f) }));
						const ev = recordEvent(s, { kind: 'changes', runId, files: stats });
						if (s.id === activeSessionId) { renderEvent(s, ev, new Map()); }
					}
				} else {
					if (s.undo && s.undo.runId === runId) { s.undo = undefined; }
					if (known) { known.undone = true; }
				}
				if (s.id === activeSessionId) { renderChanges(s); linkFiles(); scrollToBottom(); }
				break;
			}
			case 'contextUsage': {
				const s = sessionFor(msg);
				if (!s) { break; }
				s.contextUsage = msg.usage || undefined;
				if (s.id === activeSessionId) { contextMeter?.show(s.contextUsage); }
				break;
			}
			case 'todos': {
				const s = sessionFor(msg);
				if (!s) { break; }
				s.todos = Array.isArray(msg.items) ? msg.items : [];
				if (s.id === activeSessionId) { renderTodos(); }
				break;
			}
			case 'info':
				// What a chat was told belongs to that chat; Settings shows only what is about the app.
				if (SETTINGS_ONLY) { if (!msg.sessionId) { settingsNotice(msg.message, false); } break; }
				addNotice(sessionFor(msg), msg.message, false, msg);
				break;
			case 'testKeyResult':
				testResults[msg.provider] = { ok: !!msg.ok, message: String(msg.message || '') };
				showTestResult(document.querySelector(`.provider-card[data-provider="${CSS.escape(msg.provider)}"]`), testResults[msg.provider]);
				// The card says it, next to the button; the host's general notice about the same test is not needed too.
				if (SETTINGS_ONLY) { settingsNotice('', false); }
				break;
			case 'error': {
				if (SETTINGS_ONLY) { if (!msg.sessionId) { settingsNotice(msg.message, true); } }
				else { addNotice(sessionFor(msg), msg.message, true, msg); }
				// A missing key needs Settings, but not stuffed into the cramped sidebar
				// overlay over top of the chat — open it the same way the settings button does,
				// as its own roomy editor tab. (Already the case if this webview IS that tab.)
				if (msg.needsKey) {
					if (SETTINGS_ONLY) { els.settingsPanel.classList.remove('hidden'); renderSettings(); }
					else { vscode.postMessage({ type: 'requestOpenSettings' }); goTo('providers'); }
				}
				break;
			}
			case 'done': {
				const s = sessionFor(msg);
				if (!s) { break; }
				s.streaming = false;
				for (const m of s.messages) { m.unconfirmed = undefined; }
				const began = runClock.get(s.id);
				runClock.delete(s.id);
				for (const ev of sessionEvents.get(s.id) || []) {
					if (ev.kind === 'tool' && ev.running) { ev.running = false; ev.stopped = true; }
				}
				// A run that ends between toolStart and toolEnd — an abort, or an error
				// thrown out of an approval the user never answered — leaves its block
				// spinning forever. Close every one this tab still has open.
				for (const [key, t] of [...toolEls]) {
					if (!key.startsWith(toolKey(s.id, ''))) { continue; }
					t.wrap.classList.remove('running');
					if (t.summary.textContent === 'running…') { t.summary.textContent = 'stopped'; }
					toolEls.delete(key);
				}
				commitPending(s);
				const ran = recordEvent(s, { kind: 'run', ms: began === undefined ? undefined : Date.now() - began });
				if (s.id === activeSessionId) {
					renderEvent(s, ran, new Map());
					foldToolCards();
					foldWork(s);
					renderPlanBar(s);
					renderTodos();
					syncBusy();
					announce(failedRuns.has(s.id) ? 'The run failed' : 'Done');
					updateComposer();
					scrollToBottom();
				} else {
					unreadChats.add(s.id);
				}
				renderTabs();
				if (s.id === activeSessionId) { offerAfterRun(s); }
				// A queued follow-up starts as soon as the tab is idle again, unless Stop paused the queue.
				drainQueue(s);
				break;
			}
			case 'inline':
				// Triggered by an editor command / code action. Runs in the requested mode
				// ('edit' for Fix/Doc/Optimize/Edit, 'ask' for Explain) without touching the
				// user's selected chat mode — 'edit' is no longer a selectable option.
				// `fromEditor`: the prompt embeds the desktop's selected code, which the host
				// keeps off paired phones (see remoteSink.ts's redactForRemote).
				sendText(msg.prompt, { inline: !!msg.inline, mode: msg.mode, fromEditor: true, detached: true });
				break;
			case 'newChat':
				// The + button opens a fresh tab; existing chats keep running in parallel.
				createSession();
				break;
			case 'sessions': {
				// Metadata for every tab — never a transcript (see `SessionSummary`, which
				// excludes `messages`). Merge by id so a metadata-only update (e.g. after a
				// `setMode`/`toggleSkill` round trip) doesn't blank every open tab's transcript;
				// a session this cache has never seen yet starts with an empty one until its
				// own `transcript` push arrives.
				const prevById = new Map(sessions.map(s => [s.id, s]));
				const prevActive = activeSessionId;
				sessions = (Array.isArray(msg.sessions) ? msg.sessions : [])
					.filter(s => s && typeof s === 'object' && typeof s.id === 'string')
					.map(s => {
						const prev = prevById.get(s.id);
						if (!prev) { return { ...s, messages: [] }; }
						return {
							...s,
							// Client-only state the host's summary does not carry.
							messages: prev.messages, queueExtras: prev.queueExtras, lastSent: prev.lastSent,
							undo: s.undo || prev.undo,
							// Stop on any device pauses the queue for all of them, so the host says so.
							queuePaused: s.queuePaused === true || !!(prev.queuePaused && prev.streaming && s.streaming),
							// The reply being streamed is this window's own copy: the push only names it.
							pending: prev.pending,
							...(prev.streaming ? { streaming: true, runId: prev.runId, runMode: prev.runMode, steerable: prev.steerable } : {}),
						};
					});
				activeSessionId = msg.activeSessionId;
				unreadChats.delete(activeSessionId);
				for (const id of [...sessionEvents.keys(), ...composers.keys()]) {
					if (!sessions.some(x => x.id === id)) { sessionEvents.delete(id); composers.delete(id); }
				}
				syncModeUI();
				renderTabs();
				// Only a different tab needs the transcript redrawn; a metadata-only push
				// (title, mode, queue) must not collapse open tool output or jump the scroll.
				if (activeSessionId !== prevActive) {
					// What was typed and attached in one chat must not follow the user into another.
					swapComposer(prevActive, activeSessionId);
					renderAll();
				}
				const picked = cur();
				if (picked && picked.provider ? picked.provider !== selectedProvider || (picked.model && picked.model !== els.modelSelect.value) : activeSessionId !== prevActive) {
					applyPicker();
				}
				updateComposer();
				break;
			}
			case 'transcript': {
				// For this phase always the full transcript (`truncated` is always false) —
				// windowing is a later phase's work.
				const s = sessions.find(x => x.id === msg.sessionId);
				if (!s) { break; }
				adoptTranscript(s, Array.isArray(msg.messages) ? msg.messages.filter(m => m && typeof m === 'object') : []);
				if (msg.pending !== undefined) { s.pending = msg.pending; }
				if (s.id === activeSessionId) { renderAll(); }
				break;
			}
			case 'runStart': {
				// Not `sessionFor`: this message is what *sets* `runId` in the first place, so
				// fencing on it matching would reject the very run it announces.
				const s = sessions.find(x => x.id === msg.sessionId);
				if (!s) { break; }
				s.runId = msg.runId;
				s.runMode = msg.mode;
				if (!s.streaming) { startRunClock(s.id); }
				// A new run supersedes the last run's Undo (summarizing the chat is not one).
				if (!msg.housekeeping) {
					s.undo = undefined;
					if (s.id === activeSessionId) { renderChanges(s); els.messages.querySelector('.plan-bar')?.remove(); }
				}
				// A run this panel didn't start (a paired phone sent it) arrives with nothing set
				// up locally: without this the tab never showed as running, Stop stayed hidden,
				// and every agent step's commitPending took `!s.streaming` as the run being over
				// and tore the working strip down mid-run. A local send already did all of it.
				if (!s.streaming) {
					s.streaming = true;
					s.steerable = true;
					if (s.id === activeSessionId) { startWorking(); }
					renderTabs();
					if (s.id === activeSessionId) { updateComposer(); }
				}
				break;
			}
			case 'page': {
				// A page the agent showed (`show_page`); the host has already put the matching
				// notice in the transcript it owns.
				const s = sessions.find(x => x.id === msg.sessionId);
				if (!s || typeof msg.id !== 'string') { break; }
				const page = { id: msg.id, title: typeof msg.title === 'string' ? msg.title : 'Page' };
				commitPending(s);
				s.messages.push({ role: 'assistant', content: `Showed a page: ${page.title}`, kind: 'info', page });
				if (s.id === activeSessionId) {
					appendPageEl(page);
					scrollToBottom();
				}
				break;
			}
			case 'userTurn': {
				// A turn typed on another client — this panel's own sends are echoed by
				// sendText and never come back (the host skips the sink that sent them).
				const s = sessions.find(x => x.id === msg.sessionId);
				if (!s) { break; }
				const content = typeof msg.content === 'string' ? msg.content : '';
				const images = Array.isArray(msg.images) && msg.images.length ? msg.images : undefined;
				if (msg.turnId && s.messages.some(m => m.id === msg.turnId)) { break; }
				/** @type {Msg} */
				const turn = { id: msg.turnId, role: 'user', content, images, attachments: Array.isArray(msg.attachments) ? msg.attachments : undefined, steering: msg.steering === true };
				s.messages.push(turn);
				if (s.id === activeSessionId) {
					const body = appendMessageEl('user', content, images);
					if (body.parentElement) {
						body.parentElement.dataset.index = String(s.messages.length - 1);
						if (turn.steering) { body.parentElement.classList.add('steering'); addBadge(body.parentElement, 'Steering'); }
					}
					annotate(body, s, turn, s.messages.length - 1);
					scrollToBottom();
				}
				break;
			}
			case 'mentionResults':
				// Only the newest request is wanted; a slower, older answer must not replace it.
				if (SETTINGS_ONLY || msg.mentionRequest !== mentionRequestId || mentionStart < 0) { break; }
				mentionItems = Array.isArray(msg.items) ? msg.items.filter(x => typeof x === 'string') : [];
				mentionIndex = 0;
				renderMentionMenu(msg.error || (mentionItems.length ? '' : 'No matching files'));
				break;
			case 'commands':
				slashCommands = Array.isArray(msg.commands) ? msg.commands : [];
				if (slashMenuOpen()) { updateSlashMenu(); }
				break;
			case 'fileRefs': {
				const s = sessionFor(msg);
				if (!s || !Array.isArray(msg.files)) { break; }
				for (const f of msg.files) {
					if (f && typeof f.path === 'string' && typeof f.file === 'string') { knownFiles.set(s.id + SEP + f.path, f.file); }
				}
				if (s.id === activeSessionId) { linkFiles(); }
				break;
			}
			case 'remote':
				pairing.update(msg);
				break;
		}
	});

	// ---- Init -------------------------------------------------------------------

	for (const select of [els.modeSelect, els.approvalSelect, els.providerSelect, els.modelSelect]) {
		withSelectButton(select);
	}
	// `sessions`/`activeSessionId` start empty (see their own doc) — nothing to reflect in
	// the mode picker yet, so this just applies the 'ask' default rather than a real session's
	// mode. The host's first `sessions` push (see `case 'sessions':` above) is what replaces it.
	syncModeUI();
	renderTabs();
	renderAll();
	renderContext();
	renderImageChips();
	updateComposer();
	autoSize();
	if (SETTINGS_ONLY) {
		// Detached Settings tab: pin the panel open; the incoming config push renders it.
		els.settingsPanel.classList.remove('hidden');
		renderSettings();
	}
	vscode.postMessage({ type: 'ready' });
}());
