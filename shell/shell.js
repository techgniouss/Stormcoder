// The desktop shell: navigation rail, command palette, prompts, toasts and the file editor.
// The chat UI itself lives in two frames (chat and settings) whose messages this page relays
// between them and the host process.
(function () {
	'use strict';
	const api = window.stormcoder;
	const ORIGIN = location.origin;
	const $ = id => document.getElementById(id);

	const systemLight = matchMedia('(prefers-color-scheme: light)');
	/** What the user chose: 'system' (also when nothing was chosen yet), 'light' or 'dark'. */
	let themeChoice = 'system';
	try { const saved = localStorage.getItem('sc-theme'); if (saved === 'light' || saved === 'dark') { themeChoice = saved; } } catch (e) { /* storage unavailable */ }
	const resolveTheme = () => themeChoice === 'system' ? (systemLight.matches ? 'light' : 'dark') : themeChoice;
	/** The theme on screen: 'dark' or 'light'. */
	let theme = resolveTheme();
	document.documentElement.dataset.theme = theme;
	if (api.setChrome) { api.setChrome(theme); }

	const frames = { chat: $('view-chat'), settings: $('view-settings') };
	const frameReady = { chat: false, settings: false };
	/** Which rail destination is showing; `skills`/`mcp` are areas of the settings frame. */
	let current = 'chat';
	/** Area to select once the settings frame has finished loading. */
	let pendingArea = null;
	/** Things to do in the chat frame once it has finished loading. @type {string[]} */
	const pendingActs = [];
	let appState = { folder: null, recent: [], trusted: false, userDataDir: '', commands: [] };
	/** @type {Array<{id: string, title: string}>} */
	let hostCommands = [];

	// ------------------------------------------------------------------ frames

	function frameUrl(view) { return ORIGIN + '/view/' + view + '?t=' + Date.now() + '&theme=' + theme; }

	function postToFrame(view, message) {
		const w = frames[view].contentWindow;
		if (w) { w.postMessage({ mj: 'toView', message: message }, ORIGIN); }
	}

	function navFrame(view, detail) {
		const w = frames[view].contentWindow;
		if (w) { w.postMessage(Object.assign({ mj: 'nav' }, detail), ORIGIN); }
	}

	for (const view of Object.keys(frames)) {
		frames[view].addEventListener('load', () => {
			if (!frames[view].src || frames[view].src === 'about:blank') { return; }
			frameReady[view] = true;
			navFrame(view, { theme: theme, themeChoice: themeChoice });
			if (view === 'settings' && pendingArea) {
				navFrame('settings', { area: pendingArea });
				pendingArea = null;
			}
			if (view === 'chat') { for (const act of pendingActs.splice(0)) { navFrame('chat', { act }); } }
		});
	}

	window.addEventListener('message', e => {
		const d = e.data;
		if (!d || typeof d.mj !== 'string') { return; }
		if (d.mj === 'toHost' && frames[d.view]) {
			if (e.source !== frames[d.view].contentWindow) { return; }
			api.sendToView(d.view, d.message);
		} else if (d.mj === 'key') {
			// Only the chat and settings frames, from this origin, and not while a dialog or the palette is up.
			const fromFrame = e.origin === ORIGIN && (e.source === frames.chat.contentWindow || e.source === frames.settings.contentWindow);
			if (!fromFrame || overlayOpen() || !/^([1-5,kwn?]|tab|shift\+tab)$/.test(String(d.key))) { return; }
			shortcut(d.key);
		} else if (d.mj === 'at') {
			// A frame changed what it shows by itself (History closed, another settings area): keep the rail and title in step.
			const view = String(d.view);
			if (e.source === frames.chat.contentWindow && (view === 'chat' || view === 'history') && (current === 'chat' || current === 'history')) { mark(view); }
			if (e.source === frames.settings.contentWindow && SETTINGS_VIEWS.includes(view) && SETTINGS_VIEWS.includes(current)) { mark(view); }
		} else if (d.mj === 'waiting' && e.source === frames.chat.contentWindow) {
			showWaiting(Number(d.count) || 0);
		} else if (d.mj === 'theme' && e.source === frames.settings.contentWindow) {
			chooseTheme(d.choice);
		} else if (d.mj === 'go' && (e.source === frames.chat.contentWindow || e.source === frames.settings.contentWindow)) {
			// The few places a frame may send the person; each is something they pressed a button for.
			if (d.to === 'providers') { navigate('settings', undefined, 'providers'); }
			else if (d.to === 'chat') { navigate('chat'); }
			else if (d.to === 'openFolder') { api.command('app.openFolder'); }
			else if (d.to === 'newScratch') { api.command('app.newScratch'); }
			else if (d.to === 'settingsFile') { openSettingsFile(); }
		} else if (d.mj === 'openChanges' && e.source === frames.chat.contentWindow) {
			navigate('changes', Array.isArray(d.files) ? d.files.map(String) : undefined);
		}
	});

	/** Changes view shown beside the chat instead of replacing it (a remembered choice, wide windows only). */
	let docked = false;
	try { docked = localStorage.getItem('sc-dock') === '1'; } catch (e) { /* storage unavailable */ }
	/** The docked panel is open next to the chat. */
	let panelOpen = false;
	const canDock = () => docked && window.innerWidth >= 1000;
	let wasBusy = false;
	/** The folder the Changes view last read, so a switch clears it. */
	let lastFolder = null;
	let storageToastShown = false;
	/** The chat tabs and the archive, titles only, for the palette. */
	let openChats = [];
	let pastChats = [];
	/** The Chat button says how many chats wait for the user, whatever view is open. @param {number} count */
	function showWaiting(count) {
		const badge = $('chatBadge');
		badge.textContent = count > 9 ? '9+' : String(count);
		badge.classList.toggle('hidden', !count);
		document.querySelector('.rail-btn[data-view="chat"]').setAttribute('aria-label', count ? `Chat, ${count} waiting for your answer` : 'Chat');
	}
	/** True while any chat tab has a run in flight; drives the run line and the rail dot. */
	function setBusy(busy) {
		// A run that just ended may have changed files: refresh the Changes badge and view.
		if (wasBusy && !busy) { StormChanges.refresh(); }
		StormChanges.setRunning(busy);
		wasBusy = busy;
		$('runLine').classList.toggle('on', busy);
		document.querySelector('.rail-btn[data-view="chat"]').classList.toggle('busy', busy);
	}

	api.onViewMessage(({ view, message }) => {
		if (message && message.type === 'sessions' && Array.isArray(message.sessions)) {
			setBusy(message.sessions.some(x => x && x.streaming));
			openChats = message.sessions.filter(x => x && typeof x.id === 'string')
				.map(x => ({ id: x.id, title: String(x.title || 'New chat'), streaming: !!x.streaming, active: x.id === message.activeSessionId }));
			// The chat in front decides which folder the Changes view is about.
			if (typeof message.activeSessionId === 'string') { StormChanges.setChat(message.activeSessionId); }
		}
		if (view === 'chat' && message && message.type === 'history' && Array.isArray(message.history)) {
			pastChats = message.history.filter(x => x && typeof x.id === 'string').map(x => ({ id: x.id, title: String(x.title || 'Untitled chat'), savedAt: Number(x.savedAt) || 0 }));
		}
		if (message && message.type === 'checkpoint' && Array.isArray(message.files)) {
			StormChanges.noteAgentFiles(message.files, typeof message.sessionId === 'string' ? message.sessionId : undefined);
			// An empty list means the run was undone; either way the files on disk just changed.
			StormChanges.refresh();
		}
		if (frames[view]) { postToFrame(view, message); }
	});
	api.onViewReload(({ view }) => {
		if (!frames[view]) { return; }
		frameReady[view] = false;
		frames[view].src = frameUrl(view);
	});

	/** Applies and remembers a theme choice: 'system', 'light' or 'dark'. */
	function chooseTheme(choice) {
		themeChoice = choice === 'light' || choice === 'dark' ? choice : 'system';
		try { localStorage.setItem('sc-theme', themeChoice); } catch (e) { /* storage unavailable */ }
		applyTheme();
	}
	const setTheme = next => chooseTheme(next === 'light' ? 'light' : 'dark');

	/** Repaints the shell and both frames in the theme the choice leads to. */
	function applyTheme() {
		theme = resolveTheme();
		const root = document.documentElement;
		root.classList.add('theme-switching');
		// Tell the frames first so they repaint in the same frame as the shell, then flip the shell.
		for (const view of Object.keys(frames)) { navFrame(view, { theme: theme, themeChoice: themeChoice }); }
		root.dataset.theme = theme;
		if (api.setChrome) { api.setChrome(theme); }
		requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
		setTimeout(() => root.classList.remove('theme-switching'), 150);
	}
	window.__setTheme = setTheme;
	systemLight.addEventListener('change', () => { if (themeChoice === 'system') { applyTheme(); } });
	$('themeBtn').addEventListener('click', () => setTheme(theme === 'light' ? 'dark' : 'light'));

	// ------------------------------------------------------------------ navigation

	/** Things the menu and shortcuts can do to chat tabs. */
	const CHAT_ACTS = ['newChat', 'closeChat', 'nextChat', 'prevChat'];

	function showFrame(view) {
		for (const [name, el] of Object.entries(frames)) { el.classList.toggle('hidden', name !== view); }
		if (!(canDock() && panelOpen && view === 'chat')) {
			$('view-changes').classList.add('hidden');
			$('views').classList.remove('split');
			StormChanges.hide();
		}
		const el = frames[view];
		try { el.contentWindow.focus(); } catch (e) { /* cross-origin focus is best effort */ }
	}

	/** Rail destinations that live in the settings frame. */
	const SETTINGS_VIEWS = ['settings', 'skills', 'mcp'];
	const TITLES = { chat: 'Chat', history: 'History', changes: 'Changes', skills: 'Skills', mcp: 'MCP servers', settings: 'Settings' };

	/** Slides the single accent indicator to the active rail button. */
	function placeIndicator() {
		const btn = document.querySelector('.rail-btn[aria-current="page"]');
		const ind = document.querySelector('.rail-ind');
		if (!btn || !ind) { return; }
		const rail = document.getElementById('rail').getBoundingClientRect();
		const box = btn.getBoundingClientRect();
		ind.style.transform = 'translateY(' + Math.round(box.top - rail.top + (box.height - 20) / 2) + 'px)';
		ind.classList.add('on');
	}
	window.addEventListener('resize', placeIndicator);

	function mark(viewKey) {
		const changed = current !== viewKey;
		current = viewKey;
		const title = $('viewTitle');
		if (changed || !title.textContent) {
			title.textContent = TITLES[viewKey] || 'Chat';
			title.classList.remove('swap');
			void title.offsetWidth;
			title.classList.add('swap');
		}
		for (const btn of document.querySelectorAll('.rail-btn[data-view]')) {
			if (btn.dataset.view === viewKey) { btn.setAttribute('aria-current', 'page'); }
			else { btn.removeAttribute('aria-current'); }
		}
		placeIndicator();
	}

	/** Whether a dialog, the palette or a sheet is up; the page behind it takes no shortcuts then. */
	function overlayOpen() { return !!document.querySelector('.overlay:not(.hidden)'); }

	/** Does something in the chat frame (see `stormcoder-nav` in frame.js), once it is there. @param {string} act */
	function inChat(act) {
		navigate('chat');
		if (frameReady.chat) { navFrame('chat', { act }); } else { pendingActs.push(act); }
	}

	/** Shows the chat and its next, previous or a new tab; closes the current one. */
	function chatTab(what) {
		// From another view, closing brings the chat back first: a tab nobody can see is not closed.
		if (what === 'closeChat' && current !== 'chat' && !(panelOpen && current === 'changes')) { navigate('chat'); return; }
		inChat(what);
	}

	/**
	 * @param {string} viewKey @param {string[]} [files] Paths for the Changes view to select first.
	 * @param {string} [settingsArea] A settings area to open; without one, Settings returns to the last.
	 */
	function navigate(viewKey, files, settingsArea) {
		const prev = current;
		mark(viewKey);
		if (viewKey === 'changes') {
			if (canDock()) {
				// Docked: the panel opens beside the chat; the rail button toggles it.
				if (panelOpen && !files && prev === 'changes') { panelOpen = false; navigate('chat'); return; }
				panelOpen = true;
				showFrame('chat');
				navFrame('chat', { to: 'chat' });
				$('views').classList.add('split');
				$('view-changes').classList.remove('hidden');
				StormChanges.show(files);
				return;
			}
			panelOpen = false;
			$('views').classList.remove('split');
			for (const el of Object.values(frames)) { el.classList.add('hidden'); }
			$('view-changes').classList.remove('hidden');
			StormChanges.show(files);
			return;
		}
		if (viewKey !== 'chat') { panelOpen = false; }
		if (viewKey === 'chat' || viewKey === 'history') {
			showFrame('chat');
			navFrame('chat', { to: viewKey });
			return;
		}
		const area = settingsArea || (viewKey === 'settings' ? 'last' : viewKey);
		if (frameReady.settings) {
			navFrame('settings', { area: area });
		} else {
			pendingArea = area;
		}
		showFrame('settings');
		// Idempotent on the host: reveals the panel if it exists, builds it otherwise.
		api.command('stormcoder.openSettings');
	}

	api.onNavigate(({ view }) => {
		// The native menu's shortcuts arrive here even while a question is on screen.
		if (overlayOpen()) { return; }
		if (CHAT_ACTS.includes(view)) { chatTab(view); } else { navigate(view); }
	});
	StormChanges.setDocked(docked);
	window.addEventListener('changes-dock', () => {
		docked = !docked;
		try { localStorage.setItem('sc-dock', docked ? '1' : '0'); } catch (e) { /* storage unavailable */ }
		StormChanges.setDocked(docked);
		if (!docked) { panelOpen = false; }
		if (current === 'changes' || panelOpen) { navigate('changes'); }
	});
	// Text the Changes view wrote for the chat (review comments, a request to resolve conflicts) goes into the message box, unsent.
	window.addEventListener('changes-compose', e => {
		const text = String((/** @type {CustomEvent} */ (e)).detail?.text || '');
		if (!text) { return; }
		if (!(canDock() && panelOpen)) { navigate('chat'); }
		navFrame('chat', { compose: text });
	});
	// A window narrowed below the dock width falls back to the full-width view.
	window.addEventListener('resize', () => { if (panelOpen && !canDock()) { panelOpen = false; navigate('changes'); } });
	api.onPalette(() => { if (closeCommands) { closeCommands(); } else if (!overlayOpen()) { openCommands(); } });
	for (const btn of document.querySelectorAll('.rail-btn[data-view]')) {
		btn.addEventListener('click', () => navigate(btn.dataset.view));
	}
	$('paletteBtn').addEventListener('click', () => openCommands());
	$('projectBtn').addEventListener('click', () => openProjectMenu());
	$('kbdHint').addEventListener('click', () => openCommands());

	function shortcut(key) {
		if (key === 'k') { openCommands(); }
		else if (key === ',') { navigate('settings'); }
		else if (key === '1') { navigate('chat'); }
		else if (key === '2') { navigate('history'); }
		else if (key === '3') { navigate('skills'); }
		else if (key === '4') { navigate('mcp'); }
		else if (key === '5') { navigate('changes'); }
		else if (key === 'n') { chatTab('newChat'); }
		else if (key === 'w') { chatTab('closeChat'); }
		else if (key === 'tab') { chatTab('nextChat'); }
		else if (key === 'shift+tab') { chatTab('prevChat'); }
		else if (key === '?') { openShortcuts(); }
	}
	window.addEventListener('keydown', e => {
		// While a dialog or the palette is up the page behind it does not take shortcuts (the palette handles its own Esc).
		if (overlayOpen()) { return; }
		const t = e.target;
		const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
		if (e.key === '?' && !typing && !e.ctrlKey && !e.metaKey) { e.preventDefault(); shortcut('?'); return; }
		if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); shortcut(e.shiftKey ? 'shift+tab' : 'tab'); return; }
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && /^[1-5,kwn]$/i.test(e.key)) {
			e.preventDefault();
			shortcut(e.key.toLowerCase());
		}
	});

	// ------------------------------------------------------------------ palette

	let paletteBusy = Promise.resolve();

	/** Fills the palette footer with key hints: [[key, what it does], ...]. */
	function setFoot(foot, hints) {
		foot.textContent = '';
		for (const [key, what] of hints) {
			const item = document.createElement('span');
			const k = document.createElement('kbd');
			k.textContent = key;
			item.append(k, ' ' + what);
			foot.appendChild(item);
		}
	}

	/**
	 * One list-and-filter surface serves the command palette and every host prompt (text
	 * input, single and multiple pick). Prompts queue, so two arriving together answer in turn.
	 */
	function palette(opts) {
		const run = () => new Promise(resolve => {
			const overlay = $('palette');
			const input = $('paletteInput');
			const list = $('paletteList');
			const title = $('paletteTitle');
			const prompt = $('palettePrompt');
			const foot = $('paletteFoot');
			const items = opts.items || [];
			const picked = new Set(items.map((it, i) => it.picked ? i : -1).filter(i => i >= 0));
			/** Items on screen, in order, each with its index in `items` and its row. */
			let shown = [];
			let selected = 0;
			input.setAttribute('role', 'combobox');
			input.setAttribute('aria-autocomplete', 'list');
			input.setAttribute('aria-expanded', String(opts.mode !== 'input'));
			input.setAttribute('aria-controls', 'paletteList');
			input.setAttribute('aria-label', opts.title || opts.prompt || opts.placeholder || 'Search commands');
			list.setAttribute('role', 'listbox');
			title.textContent = opts.title || '';
			title.classList.toggle('hidden', !opts.title);
			prompt.textContent = opts.prompt || '';
			prompt.classList.toggle('hidden', !opts.prompt);
			input.type = opts.password ? 'password' : 'text';
			input.placeholder = opts.placeholder || '';
			input.value = opts.value || '';
			list.classList.toggle('hidden', opts.mode === 'input');
			setFoot(foot, opts.mode === 'input' ? [['Enter', 'confirm'], ['Esc', 'cancel']]
				: opts.many ? [['Space', 'toggle'], ['Enter', 'confirm'], ['Esc', 'cancel']] : [['\u2191\u2193', 'move'], ['Enter', 'choose'], ['Esc', 'close']]);

			function render() {
				const q = opts.mode === 'input' ? '' : input.value.trim();
				// Ranked while typing; as given (with its group headings) while the box is empty.
				shown = StormFuzzy.rank(items, q, opts.recent).map(i => ({ it: items[i], i, row: null })).filter(x => q || !x.it.searchOnly);
				if (selected >= shown.length) { selected = Math.max(0, shown.length - 1); }
				list.textContent = '';
				let group = '';
				if (!shown.length && opts.mode !== 'input') {
					const li = document.createElement('li');
					li.className = 'empty';
					li.textContent = 'Nothing matches';
					list.appendChild(li);
					return;
				}
				shown.forEach((x, n) => {
					if (!q && x.it.group && x.it.group !== group) {
						group = x.it.group;
						const head = document.createElement('li');
						head.className = 'head';
						head.setAttribute('role', 'presentation');
						head.textContent = group;
						list.appendChild(head);
					}
					const li = document.createElement('li');
					x.row = li;
					li.setAttribute('role', 'option');
					li.id = 'paletteOpt' + n;
					li.setAttribute('aria-selected', String(n === selected));
					if (opts.many) {
						const c = document.createElement('span');
						c.className = 'check' + (picked.has(x.i) ? ' on' : '');
						li.appendChild(c);
					}
					const label = document.createElement('span');
					label.className = 'label';
					highlight(label, x.it.label.replace(/\$\([a-z-]+\)\s*/g, ''), q);
					li.appendChild(label);
					const about = x.it.description || (q ? x.it.group : '');
					if (about) {
						const d = document.createElement('span');
						d.className = 'desc';
						d.textContent = about.replace(/\$\([a-z-]+\)\s*/g, '');
						li.appendChild(d);
					}
					if (x.it.keys) {
						const k = document.createElement('span');
						k.className = 'keys-k';
						for (const key of x.it.keys) { const kb = document.createElement('kbd'); kb.textContent = key; k.appendChild(kb); }
						li.appendChild(k);
					}
					if (x.it.detail) {
						const d = document.createElement('span');
						d.className = 'detail';
						d.textContent = x.it.detail;
						label.appendChild(d);
					}
					li.addEventListener('mousemove', () => { if (selected !== n) { selected = n; markSelected(); } });
					li.addEventListener('click', () => choose(n));
					list.appendChild(li);
				});
			}

			/** Writes `text` into `el`, wrapping each query word it contains in <mark> (no innerHTML). */
			function highlight(el, text, query) {
				const words = query.split(/\s+/).filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
				if (!words.length) { el.textContent = text; return; }
				const re = new RegExp('(' + words.join('|') + ')', 'ig');
				let last = 0;
				for (const m of text.matchAll(re)) {
					if (m.index > last) { el.appendChild(document.createTextNode(text.slice(last, m.index))); }
					const mark = document.createElement('mark');
					mark.textContent = m[0];
					el.appendChild(mark);
					last = m.index + m[0].length;
				}
				if (last < text.length) { el.appendChild(document.createTextNode(text.slice(last))); }
			}

			function markSelected() {
				shown.forEach((x, n) => { if (x.row) { x.row.setAttribute('aria-selected', String(n === selected)); } });
				const el = shown[selected] && shown[selected].row;
				if (el) { input.setAttribute('aria-activedescendant', el.id); } else { input.removeAttribute('aria-activedescendant'); }
				// The first row scrolls all the way up, so its group heading is seen too.
				if (selected === 0) { list.scrollTop = 0; } else if (el) { el.scrollIntoView({ block: 'nearest' }); }
			}

			function finish(value) {
				overlay.classList.add('hidden');
				input.removeEventListener('keydown', onKey);
				input.removeEventListener('input', onInput);
				overlay.removeEventListener('mousedown', onBackdrop);
				overlay.removeEventListener('keydown', onOverlayKey);
				input.removeAttribute('aria-activedescendant');
				if (opts.commands) { closeCommands = null; }
				release();
				resolve(value);
			}

			function choose(n) {
				const x = shown[n];
				if (!x) { return; }
				if (opts.many) {
					if (picked.has(x.i)) { picked.delete(x.i); } else { picked.add(x.i); }
					render();
				} else {
					finish(x.i);
				}
			}

			function onKey(e) {
				if (e.key === 'Escape') { e.preventDefault(); finish(undefined); }
				else if (opts.commands && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); e.stopPropagation(); finish(undefined); }
				else if (e.key === 'Enter') {
					e.preventDefault();
					if (opts.mode === 'input') { finish(input.value); }
					else if (opts.many) { finish([...picked].sort((a, b) => a - b)); }
					else { choose(selected); }
				} else if (e.key === 'ArrowDown') { e.preventDefault(); selected = Math.min(shown.length - 1, selected + 1); markSelected(); }
				else if (e.key === 'ArrowUp') { e.preventDefault(); selected = Math.max(0, selected - 1); markSelected(); }
				else if (e.key === ' ' && opts.many && !input.value) { e.preventDefault(); choose(selected); }
			}
			function onInput() { selected = 0; render(); markSelected(); }
			/** Esc closes even when focus is on the card's padding rather than the input. */
			function onOverlayKey(e) { if (e.key === 'Escape' && e.target !== input) { e.preventDefault(); finish(undefined); } }
			function onBackdrop(e) {
				if (e.target !== overlay) { return; }
				// A box that waits for something from the browser (a key, a code) is clicked to come back to it, not to leave it.
				if (opts.sticky) { e.preventDefault(); input.focus(); return; }
				finish(undefined);
			}

			const release = trapFocus(overlay);
			if (opts.commands) { closeCommands = () => finish(undefined); }
			input.addEventListener('keydown', onKey);
			input.addEventListener('input', onInput);
			overlay.addEventListener('mousedown', onBackdrop);
			overlay.addEventListener('keydown', onOverlayKey);
			overlay.classList.remove('hidden');
			render();
			markSelected();
			input.focus();
			input.select();
		});
		const next = paletteBusy.then(run, run);
		paletteBusy = next.catch(() => undefined);
		return next;
	}

	/** Closes the command palette while it is the one on screen (Ctrl+K again). @type {(() => void) | null} */
	let closeCommands = null;

	/** Ids of the commands used lately, newest first. @type {string[]} */
	let recentCommands = [];
	try { const saved = JSON.parse(localStorage.getItem('sc-recent-commands') || '[]'); if (Array.isArray(saved)) { recentCommands = saved.filter(x => typeof x === 'string').slice(0, 12); } } catch (e) { /* storage unavailable */ }

	/** Settings areas as [id, name, other words for it]. */
	const SETTINGS_AREAS = [
		['providers', 'Providers', 'api key sign in account model'], ['general', 'General', 'theme system prompt rules notifications voice steps tokens'],
		['permissions', 'Agent permissions', 'approval full auto always ask'], ['memory', 'Memory', 'notes remember'],
		['engine', 'Agent engine', 'claude code'], ['auto', 'Auto routing', 'plan review role'], ['remote', 'Remote control', 'phone pair'],
	];

	/** Commands from the engine that read better under another heading, and those the shell offers itself. */
	const OWN_COMMANDS = new Set(['stormcoder.newChat', 'stormcoder.newWorktreeChat']);

	/** Everything the palette offers, in the order it is listed before anything is typed. */
	function commandItems() {
		const m = MOD();
		/** @type {any[]} */
		const items = [];
		const add = (group, id, label, run, extra) => items.push(Object.assign({ id, label, group, run }, extra));
		const running = openChats.some(c => c.active && c.streaming);
		add('Chat', 'newChat', 'New Chat', () => chatTab('newChat'), { keys: [m, 'N'] });
		add('Chat', 'newWorktreeChat', 'New Chat in a Worktree', () => { navigate('chat'); api.command('stormcoder.newWorktreeChat'); });
		if (running) { add('Chat', 'stop', 'Stop the Running Chat', () => inChat('stop'), { keywords: 'cancel abort' }); }
		add('Chat', 'closeChat', 'Close Chat', () => { navigate('chat'); inChat('closeChat'); }, { keys: [m, 'W'], description: 'Saved to History' });
		if (openChats.length > 1) {
			add('Chat', 'nextChat', 'Next Chat', () => chatTab('nextChat'), { keys: ['Ctrl', 'Tab'] });
			add('Chat', 'prevChat', 'Previous Chat', () => chatTab('prevChat'), { keys: ['Ctrl', 'Shift', 'Tab'] });
		}
		for (const [mode, label, about] of [['ask', 'Ask Mode', 'Answers, changes nothing'], ['plan', 'Plan Mode', 'Plans first, changes nothing'], ['agent', 'Agent Mode', 'Edits files and runs commands']]) {
			add('Chat', 'mode.' + mode, label, () => inChat('mode:' + mode), { description: about });
		}
		add('Chat', 'model', 'Choose Model…', () => inChat('model'), { keywords: 'switch' });
		for (const c of openChats.filter(x => !x.active)) {
			add('Open chats', 'chat:' + c.id, c.title, () => { navigate('chat'); api.sendToView('chat', { type: 'switchSession', sessionId: c.id }); }, { description: c.streaming ? 'Running' : '' });
		}
		for (const [label, key, keys] of [['Go to Chat', 'chat', '1'], ['Go to History', 'history', '2'], ['Go to Changes', 'changes', '5'], ['Go to Skills', 'skills', '3'], ['Go to MCP Servers', 'mcp', '4'], ['Go to Settings', 'settings', ',']]) {
			add('Go to', 'go.' + key, label, () => navigate(key), { keys: [m, keys] });
		}
		for (const [id, label, keywords] of SETTINGS_AREAS) { add('Settings', 'settings.' + id, 'Settings: ' + label, () => navigate('settings', undefined, id), { keywords, weight: -50 }); }
		if (appState.userDataDir) { add('Settings', 'settings.json', 'Edit settings.json', openSettingsFile); }
		add('Project', 'openFolder', 'Open Project Folder…', () => api.command('app.openFolder'), { keys: [m, 'O'] });
		add('Project', 'newScratch', 'New Scratch Chat', () => api.command('app.newScratch'), { description: 'Opens an empty folder of its own' });
		if (appState.folder) { add('Project', 'closeFolder', 'Close Project Folder', () => api.command('app.closeFolder')); }
		for (const f of appState.recent.filter(x => x !== appState.folder)) { add('Project', 'open:' + f, 'Open ' + baseName(f), () => api.command('app.openFolder', f), { description: f }); }
		add('App', 'theme', theme === 'light' ? 'Dark Theme' : 'Light Theme', () => setTheme(theme === 'light' ? 'dark' : 'light'), { keywords: 'toggle theme appearance' });
		add('App', 'theme.system', 'Theme Follows the System', () => chooseTheme('system'), { keywords: 'auto appearance' });
		add('App', 'zoomIn', 'Zoom In', () => api.command('app.zoomIn'), { keys: [m, '+'] });
		add('App', 'zoomOut', 'Zoom Out', () => api.command('app.zoomOut'), { keys: [m, '−'] });
		add('App', 'zoomReset', 'Reset Zoom', () => api.command('app.zoomReset'), { keys: [m, '0'] });
		add('App', 'usage', 'Usage', () => openUsage(), { description: 'Tokens by provider and model' });
		add('App', 'shortcuts', 'Keyboard Shortcuts', () => openShortcuts(), { keys: ['?'] });
		if (update.status === 'ready') { add('App', 'installUpdate', 'Install Update and Restart', () => api.command('app.installUpdate')); }
		add('App', 'checkUpdates', 'Check for Updates', () => api.command('app.checkUpdates'));
		add('App', 'logs', 'Open Logs Folder', () => api.command('app.openLogs'));
		add('App', 'quit', 'Quit Stormcoder', () => api.command('app.quit'), { keywords: 'exit close app' });
		for (const c of hostCommands.filter(x => !OWN_COMMANDS.has(x.id))) { add(c.group && c.group !== 'Command' ? c.group : 'More', c.id, c.title, () => api.command(c.id)); }
		// Past chats are found by typing; listing them all would bury the commands.
		for (const c of pastChats.slice(0, 200)) {
			add('Past chats', 'past:' + c.id, c.title, () => { navigate('chat'); api.sendToView('chat', { type: 'restoreSession', historyId: c.id }); }, { searchOnly: true });
		}
		return items;
	}

	async function openCommands() {
		if (overlayOpen()) { return; }
		const items = commandItems();
		// What was used last comes first, once, under its own heading.
		const lately = recentCommands.map(id => items.find(it => it.id === id && !it.searchOnly)).filter(Boolean).slice(0, 4);
		const listed = [...lately.map(it => Object.assign({}, it, { group: 'Recent' })), ...items.filter(it => !lately.includes(it))];
		const choice = await palette({ mode: 'pick', commands: true, placeholder: 'Type a command, a setting or a chat', items: listed, recent: recentCommands });
		if (typeof choice !== 'number') { return; }
		const it = listed[choice];
		recentCommands = [it.id, ...recentCommands.filter(x => x !== it.id)].slice(0, 12);
		try { localStorage.setItem('sc-recent-commands', JSON.stringify(recentCommands)); } catch (e) { /* storage unavailable */ }
		it.run();
	}

	/** Opens settings.json in the built-in editor. */
	function openSettingsFile() { if (appState.userDataDir) { void openEditor(appState.userDataDir + sep() + 'settings.json'); } }

	function baseName(p) { return String(p).split(/[\\/]/).filter(Boolean).pop() || p; }
	function sep() { return appState.platform === 'win32' ? '\\' : '/'; }


	// ------------------------------------------------------------------ menus

	/** 16px outline icon paths for menu rows. */
	const IC = {
		changes: 'M5 2.5v7M5 12.5a1.5 1.5 0 1 0 0 .01zM11 3.5a1.5 1.5 0 1 0 0 .01zM11 5v1.5a2.5 2.5 0 0 1-2.5 2.5H5',
		chat: 'M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z', plus: 'M8 3v10M3 8h10', folder: 'M2 4.5h4l1.5 1.5H14v6.5H2z',
		history: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2.2 1.4', skills: 'M3.5 2.5h7l2 2v9h-9zM5.5 7h5M5.5 9.5h5',
		mcp: 'M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11.5v2', settings: 'M2.5 4.5h6M11.5 4.5h2M2.5 8h2M7.5 8h6M2.5 11.5h7M12.5 11.5h1',
		palette: 'M5.5 3.5a2 2 0 1 0-2 2h9a2 2 0 1 0-2-2v9a2 2 0 1 0 2-2h-9a2 2 0 1 0 2 2z', usage: 'M3 13V8M6.5 13V4M10 13V9.5M13.5 13V6', keys: 'M2 4.5h12v7H2zM4.5 7h1M7.5 7h1M10.5 7h1M5 9.5h6',
		sun: 'M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zM8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6',
		moon: 'M13 9.6A5.4 5.4 0 0 1 6.4 3a5.4 5.4 0 1 0 6.6 6.6z', refresh: 'M13.5 2.5v4h-4M13.2 6.5A5.5 5.5 0 1 0 14 8',
		logs: 'M3.5 2.5h9v11h-9zM5.5 5.5h5M5.5 8h5M5.5 10.5h3', link: 'M6 3.5H3.5v9h9V10M9 2.5h4.5V7M13.5 2.5L7.5 8.5',
		zoomIn: 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM11 11l3 3M5 7h4M7 5v4', zoomOut: 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM11 11l3 3M5 7h4', power: 'M8 2v6M4.8 4.4a5 5 0 1 0 6.4 0', close: 'M4 4l8 8M12 4l-8 8',
	};
	const MOD = () => appState.platform === 'darwin' ? '⌘' : 'Ctrl';

	/** The app menu: opened from the brand mark, so Windows and Linux (menu bar hidden) have a way in. */
	function openAppMenu() {
		const mod = MOD();
		const recent = appState.recent.filter(f => f !== appState.folder).slice(0, 4);
		const items = [
			{ label: 'New chat', icon: IC.plus, shortcut: [mod, 'N'], onSelect: () => chatTab('newChat') },
			{ label: 'Open project folder…', icon: IC.folder, shortcut: [mod, 'O'], onSelect: () => api.command('app.openFolder') },
			{ label: 'New scratch chat', icon: IC.plus, onSelect: () => api.command('app.newScratch') },
			...(recent.length ? [{ type: 'header', label: 'Recent projects' }, ...recent.map(f => ({ label: baseName(f), detail: f, icon: IC.folder, onSelect: () => api.command('app.openFolder', f) }))] : []),
			{ type: 'sep' },
			{ label: 'Chat', icon: IC.chat, shortcut: [mod, '1'], onSelect: () => navigate('chat') },
			{ label: 'History', icon: IC.history, shortcut: [mod, '2'], onSelect: () => navigate('history') },
			{ label: 'Changes', icon: IC.changes, shortcut: [mod, '5'], onSelect: () => navigate('changes') },
			{ label: 'Skills', icon: IC.skills, shortcut: [mod, '3'], onSelect: () => navigate('skills') },
			{ label: 'MCP servers', icon: IC.mcp, shortcut: [mod, '4'], onSelect: () => navigate('mcp') },
			{ label: 'Settings', icon: IC.settings, shortcut: [mod, ','], onSelect: () => navigate('settings') },
			{ type: 'sep' },
			{ label: 'Command palette', icon: IC.palette, shortcut: [mod, 'K'], onSelect: () => openCommands() },
			{ label: 'Usage', icon: IC.usage, onSelect: () => openUsage() },
			{ label: 'Keyboard shortcuts', icon: IC.keys, shortcut: ['?'], onSelect: () => openShortcuts() },
			{ label: theme === 'light' ? 'Dark theme' : 'Light theme', icon: theme === 'light' ? IC.moon : IC.sun, onSelect: () => setTheme(theme === 'light' ? 'dark' : 'light') },
			{ label: 'Zoom in', icon: IC.zoomIn, shortcut: [mod, '+'], onSelect: () => api.command('app.zoomIn') },
			{ label: 'Zoom out', icon: IC.zoomOut, shortcut: [mod, '−'], onSelect: () => api.command('app.zoomOut') },
			{ label: 'Reset zoom', icon: IC.refresh, shortcut: [mod, '0'], onSelect: () => api.command('app.zoomReset') },
			{ type: 'sep' },
			updateMenuItem(),
			{ label: 'Open logs folder', icon: IC.logs, onSelect: () => api.command('app.openLogs') },
			{ label: 'Stormcoder on GitHub', icon: IC.link, onSelect: () => api.command('app.openGitHub') },
			{ type: 'sep' },
			{ label: 'Quit', icon: IC.power, danger: true, onSelect: () => api.command('app.quit') },
		];
		StormMenu.open({ anchor: $('markBtn'), placement: 'right-start', items, minWidth: 280, ariaLabel: 'Stormcoder menu' });
	}

	/** The project switcher: a popover under the project chip instead of a full palette. */
	function openProjectMenu() {
		const others = appState.recent.filter(f => f !== appState.folder);
		const items = [
			...(appState.folder ? [{ type: 'header', label: 'Current project' }, { label: baseName(appState.folder), detail: appState.folder, icon: IC.folder, checked: true, onSelect: () => undefined }] : []),
			...(others.length ? [{ type: 'header', label: 'Recent' }, ...others.map(f => ({ label: baseName(f), detail: f, icon: IC.folder, onSelect: () => api.command('app.openFolder', f) }))] : []),
			{ type: 'sep' },
			{ label: 'Open project folder…', icon: IC.plus, shortcut: [MOD(), 'O'], onSelect: () => api.command('app.openFolder') },
			{ label: 'New scratch chat', icon: IC.plus, onSelect: () => api.command('app.newScratch') },
			...(appState.folder ? [{ label: 'Close project', icon: IC.close, onSelect: () => api.command('app.closeFolder') }] : []),
		];
		StormMenu.open({ anchor: $('projectBtn'), placement: 'bottom-start', items, minWidth: 320, ariaLabel: 'Project' });
	}

	$('markBtn').addEventListener('click', openAppMenu);

	// ------------------------------------------------------------------ shortcuts sheet

	function shortcutGroups() {
		const m = MOD();
		return [
			['Go to', [['Chat', [m, '1']], ['History', [m, '2']], ['Skills', [m, '3']], ['MCP servers', [m, '4']], ['Changes', [m, '5']], ['Settings', [m, ',']], ['Command palette', [m, 'K']]]],
			['Chat', [['Send', ['Enter']], ['New line', ['Shift', 'Enter']], ['Stop, or deny a question', ['Esc']], ['Allow a question', [m, 'Enter']], ['Earlier prompts', ['↑', '↓']], ['Stash or restore draft', [m, 'Shift', 'S']], ['Slash commands', ['/']], ['New chat', [m, 'N']], ['Close chat', [m, 'W']], ['Next chat', ['Ctrl', 'Tab']], ['Previous chat', ['Ctrl', 'Shift', 'Tab']], ['Open project', [m, 'O']]]],
			['Menus and window', [['Move', ['↑', '↓']], ['Choose', ['Enter']], ['Close', ['Esc']], ['Search a list', ['type']], ['Zoom', [m, '+', '−']], ['Reset zoom', [m, '0']]]],
		];
	}

	function openShortcuts() {
		const body = $('keysBody');
		body.textContent = '';
		for (const [title, rows] of shortcutGroups()) {
			const group = document.createElement('section');
			const h = document.createElement('h3');
			h.textContent = title;
			group.appendChild(h);
			for (const [label, keys] of rows) {
				const row = document.createElement('div');
				row.className = 'keys-row';
				const l = document.createElement('span');
				l.textContent = label;
				const k = document.createElement('span');
				k.className = 'keys-k';
				for (const key of keys) { const kb = document.createElement('kbd'); kb.textContent = key; k.appendChild(kb); }
				row.append(l, k);
				group.appendChild(row);
			}
			body.appendChild(group);
		}
		const overlay = $('keys');
		overlay.classList.remove('hidden');
		const release = trapFocus(overlay);
		const close = () => { overlay.classList.add('hidden'); document.removeEventListener('keydown', onKey, true); overlay.removeEventListener('mousedown', onDown); release(); };
		const onKey = e => { if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); e.stopPropagation(); close(); } };
		const onDown = e => { if (e.target === overlay) { close(); } };
		document.addEventListener('keydown', onKey, true);
		overlay.addEventListener('mousedown', onDown);
		$('keysClose').onclick = close;
		$('keysClose').focus();
	}

	// ------------------------------------------------------------------ usage sheet

	/** 1234567 -> "1.23M", 45678 -> "45.7k", 912 -> "912". */
	function compactCount(n) {
		const v = Number(n) || 0;
		if (v >= 1e6) { return (v / 1e6).toFixed(2) + 'M'; }
		if (v >= 1e4) { return (v / 1e3).toFixed(1) + 'k'; }
		return v.toLocaleString();
	}

	/**
	 * Draws one period of the usage report: four totals, then a row per provider and model.
	 * Every value is written with textContent; provider and model names come from the log.
	 */
	function renderUsage(summary) {
		const body = $('usageBody');
		body.textContent = '';
		if (!summary || !summary.requests) {
			const empty = document.createElement('p');
			empty.className = 'usage-note';
			empty.textContent = 'No usage recorded for this period yet.';
			body.appendChild(empty);
		} else {
			const totals = document.createElement('div');
			totals.className = 'usage-totals';
			const hit = typeof summary.cacheHitRate === 'number' ? Math.round(summary.cacheHitRate * 100) + '%' : 'n/a';
			for (const [value, label] of [[compactCount(summary.input + summary.cacheRead + summary.cacheWrite), 'Prompt tokens'], [compactCount(summary.output), 'Output tokens'], [hit, 'Served from cache'], [summary.requests.toLocaleString(), 'Requests']]) {
				const cell = document.createElement('div');
				cell.className = 'usage-total';
				const b = document.createElement('b');
				b.textContent = value;
				const s = document.createElement('span');
				s.textContent = label;
				cell.append(b, s);
				totals.appendChild(cell);
			}
			const table = document.createElement('table');
			table.className = 'usage-table';
			const head = table.createTHead().insertRow();
			for (const h of ['Model', 'Requests', 'Input', 'Cached', 'Output']) { const th = document.createElement('th'); th.textContent = h; head.appendChild(th); }
			const rows = table.createTBody();
			for (const r of summary.rows) {
				const tr = rows.insertRow();
				for (const text of [r.provider + ' / ' + r.model, r.requests.toLocaleString(), compactCount(r.input + r.cacheWrite), compactCount(r.cacheRead), compactCount(r.output)]) {
					tr.insertCell().textContent = text;
				}
			}
			body.append(totals, table);
		}
		const note = document.createElement('p');
		note.className = 'usage-note';
		note.textContent = 'Token counts as each provider reported them. A provider that reports none is not listed, and nothing is estimated. Kept on this computer for 90 days.';
		body.appendChild(note);
	}

	async function openUsage() {
		let report;
		try { report = await api.command('usage.read'); } catch (e) { report = undefined; }
		const periods = [['today', 'Today'], ['week', '7 days'], ['month', '30 days']];
		let chosen = 'week';
		const tabs = $('usagePeriods');
		const draw = () => {
			tabs.textContent = '';
			for (const [key, label] of periods) {
				const b = document.createElement('button');
				b.type = 'button';
				b.className = 'usage-period';
				b.setAttribute('role', 'tab');
				b.setAttribute('aria-selected', String(key === chosen));
				b.textContent = label;
				b.addEventListener('click', () => { chosen = key; draw(); });
				tabs.appendChild(b);
			}
			renderUsage(report ? report[chosen] : undefined);
		};
		draw();
		const overlay = $('usage');
		overlay.classList.remove('hidden');
		const release = trapFocus(overlay);
		const close = () => { overlay.classList.add('hidden'); document.removeEventListener('keydown', onKey, true); overlay.removeEventListener('mousedown', onDown); release(); };
		const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
		const onDown = e => { if (e.target === overlay) { close(); } };
		document.addEventListener('keydown', onKey, true);
		overlay.addEventListener('mousedown', onDown);
		$('usageClose').onclick = close;
		$('usageClose').focus();
	}

	// ------------------------------------------------------------------ dialogs and toasts

	/**
	 * Keeps Tab inside a modal and hands focus back to whatever opened it. Returns a release
	 * function that removes the trap and restores that focus.
	 * @param {HTMLElement} overlay
	 */
	function trapFocus(overlay) {
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		/** @param {KeyboardEvent} e */
		const onTab = e => {
			if (e.key !== 'Tab') { return; }
			const items = Array.from(overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]'))
				.filter(el => el instanceof HTMLElement && !el.hasAttribute('disabled') && el.tabIndex >= 0 && el.offsetParent !== null);
			if (!items.length) { e.preventDefault(); return; }
			const first = /** @type {HTMLElement} */ (items[0]);
			const last = /** @type {HTMLElement} */ (items[items.length - 1]);
			const cur = document.activeElement;
			if (!overlay.contains(cur)) { e.preventDefault(); first.focus(); }
			else if (e.shiftKey && cur === first) { e.preventDefault(); last.focus(); }
			else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
		};
		document.addEventListener('keydown', onTab, true);
		return () => {
			document.removeEventListener('keydown', onTab, true);
			if (opener && opener.isConnected && !overlay.contains(opener)) { opener.focus(); }
		};
	}

	/** Whether the keyboard is in a text field, here or in one of the frames. */
	function typingNow() {
		let el = document.activeElement;
		try { if (el instanceof HTMLIFrameElement && el.contentDocument) { el = el.contentDocument.activeElement; } } catch (e) { /* not ours to look into */ }
		return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || /** @type {HTMLElement} */ (el).isContentEditable);
	}

	/** Cancels the dialog currently on screen, if any, so a newer one never strands its promise. */
	let cancelPendingDialog = null;

	function dialog(req) {
		if (cancelPendingDialog) { cancelPendingDialog(); }
		return new Promise(resolve => {
			const overlay = $('dialog');
			$('dialogText').textContent = req.text;
			const detail = $('dialogDetail');
			detail.textContent = req.detail || '';
			detail.classList.toggle('hidden', !req.detail);
			const box = $('dialogActions');
			box.textContent = '';
			// A question that arrives while someone types would take their next Enter or Space as its answer.
			const deafUntil = typingNow() ? performance.now() + 500 : 0;
			const release = trapFocus(overlay);
			const done = value => {
				if (cancelPendingDialog === cancel_) { cancelPendingDialog = null; }
				overlay.classList.add('hidden');
				document.removeEventListener('keydown', onKey, true);
				release();
				resolve(value);
			};
			const cancel_ = () => done(undefined);
			cancelPendingDialog = cancel_;
			const actions = req.actions.length ? req.actions : ['OK'];
			// A warning asks before something that costs work or trust: its answer is red, and Cancel has the focus.
			const risky = req.level === 'warn' && req.actions.length > 0;
			actions.forEach((label, n) => {
				const b = document.createElement('button');
				b.className = 'btn' + (n > 0 ? '' : risky ? ' btn-danger' : ' btn-primary');
				b.textContent = label;
				b.addEventListener('click', () => done(req.actions.length ? label : undefined));
				box.appendChild(b);
			});
			if (req.actions.length) {
				const cancel = document.createElement('button');
				cancel.className = 'btn';
				cancel.textContent = 'Cancel';
				cancel.addEventListener('click', () => done(undefined));
				box.appendChild(cancel);
			}
			function onKey(e) {
				if (e.key === 'Escape') { e.stopPropagation(); done(undefined); }
				else if ((e.key === 'Enter' || e.key === ' ') && performance.now() < deafUntil) { e.preventDefault(); e.stopPropagation(); }
			}
			document.addEventListener('keydown', onKey, true);
			overlay.classList.remove('hidden');
			const buttons = box.querySelectorAll('button');
			const start = risky ? buttons[buttons.length - 1] : buttons[0];
			if (start) { start.focus(); }
		});
	}

	/** Notices on screen, oldest first. @type {{ key: string, level: string, el: HTMLElement, answer: Promise<any>, again: () => void, done: (value?: any) => void }[]} */
	const toasts = [];
	const MAX_TOASTS = 3;

	/** Shows a notice at the top right. The same notice again counts up on the one that is there; at most three are shown. */
	function toast(req) {
		const key = JSON.stringify([req.level, req.text, req.actions]);
		const same = toasts.find(t => t.key === key);
		if (same) { same.again(); return same.answer; }
		while (toasts.length >= MAX_TOASTS) { (toasts.find(t => t.level !== 'error') || toasts[0]).done(undefined); }
		const entry = /** @type {any} */ ({ key, level: req.level });
		entry.answer = new Promise(resolve => {
			const el = document.createElement('div');
			el.className = 'toast ' + req.level;
			if (req.level === 'error') { el.setAttribute('role', 'alert'); }
			const head = document.createElement('div');
			head.className = 'toast-head';
			const dot = document.createElement('span');
			dot.className = 'dot';
			const kind = document.createElement('span');
			kind.textContent = req.level === 'error' ? 'Error' : req.level === 'warn' ? 'Warning' : 'Notice';
			const x = document.createElement('button');
			x.className = 'toast-x';
			x.type = 'button';
			x.setAttribute('aria-label', 'Dismiss');
			x.textContent = '×';
			const count = document.createElement('span');
			count.className = 'toast-count hidden';
			head.append(dot, kind, count, x);
			const p = document.createElement('p');
			p.textContent = req.text;
			el.append(head, p);
			let timer;
			const done = value => {
				clearTimeout(timer);
				const at = toasts.indexOf(entry);
				if (at >= 0) { toasts.splice(at, 1); }
				el.classList.add('leaving');
				setTimeout(() => el.remove(), 180);
				resolve(value);
			};
			if (req.actions.length) {
				const row = document.createElement('div');
				row.className = 'toast-actions';
				req.actions.forEach((label, n) => {
					const b = document.createElement('button');
					b.className = 'btn' + (n === 0 ? ' btn-primary' : '');
					b.type = 'button';
					b.textContent = label;
					b.addEventListener('click', () => done(label));
					row.appendChild(b);
				});
				el.appendChild(row);
			}
			x.addEventListener('click', () => done(undefined));
			$('toasts').appendChild(el);
			const ms = req.actions.length ? 45000 : req.level === 'info' ? 6000 : 12000;
			// An error stays until it is dismissed: it is the one a person must not miss.
			const arm = () => { clearTimeout(timer); if (req.level !== 'error') { timer = setTimeout(() => done(undefined), ms); } };
			arm();
			let times = 1;
			entry.el = el;
			entry.done = done;
			entry.again = () => { times++; count.textContent = '×' + times; count.classList.remove('hidden'); arm(); };
			// Hovering or keyboard focus pauses the countdown; leaving restarts it.
			el.addEventListener('mouseenter', () => clearTimeout(timer));
			el.addEventListener('mouseleave', () => { if (!el.contains(document.activeElement)) { arm(); } });
			el.addEventListener('focusin', () => clearTimeout(timer));
			el.addEventListener('focusout', e => { if (!el.contains(e.relatedTarget) && !el.matches(':hover')) { arm(); } });
		});
		toasts.push(entry);
		return entry.answer;
	}

	window.__toast = toast;

	// ------------------------------------------------------------------ editor

	function openEditor(file) {
		return new Promise(async resolve => {
			const overlay = $('editor');
			const text = $('editorText');
			const note = $('editorNote');
			const save = $('editorSave');
			const readOnly = /\.log$/i.test(file);
			$('editorPath').textContent = file;
			note.textContent = '';
			note.className = 'editor-note';
			text.setAttribute('aria-label', 'Contents of ' + file);
			let original = '';
			/** The file could not be read: saving would replace it with whatever is in the box. */
			let loadFailed = false;
			try { original = await api.readFile(file); } catch (err) { original = ''; loadFailed = true; note.textContent = 'Could not read this file: ' + String(err.message || err); note.classList.add('bad'); }
			text.value = original;
			text.readOnly = readOnly || loadFailed;
			save.classList.toggle('hidden', readOnly);
			save.disabled = loadFailed;
			function validate() {
				if (loadFailed) { save.disabled = true; return false; }
				if (!/\.json$/i.test(file)) { save.disabled = false; return true; }
				try { if (text.value.trim()) { JSON.parse(text.value); } note.textContent = ''; note.className = 'editor-note'; save.disabled = false; return true; }
				catch (err) { note.textContent = 'Invalid JSON: ' + err.message; note.className = 'editor-note bad'; save.disabled = true; return false; }
			}
			async function doSave() {
				if (!validate()) { return; }
				try { await api.writeFile(file, text.value); original = text.value; note.textContent = 'Saved'; }
				catch (err) { note.textContent = String(err.message || err); note.classList.add('bad'); }
			}
			let releaseTrap = null;
			/** Closes, asking first when there are edits that were not saved. */
			async function requestClose() {
				if (!readOnly && !loadFailed && text.value !== original) {
					const choice = await dialog({ text: 'Discard unsaved changes to ' + baseName(file) + '?', detail: 'Your edits have not been saved.', level: 'warn', actions: ['Discard'] });
					if (choice !== 'Discard') { text.focus(); return; }
				}
				close();
			}
			function close() {
				overlay.classList.add('hidden');
				if (releaseTrap) { releaseTrap(); }
				save.removeEventListener('click', doSave);
				$('editorClose').removeEventListener('click', requestClose);
				text.removeEventListener('input', validate);
				document.removeEventListener('keydown', onKey, true);
				resolve(undefined);
			}
			function onKey(e) {
				// A dialog on top (the discard question) owns the keyboard.
				if (!$('dialog').classList.contains('hidden')) { return; }
				if (e.key === 'Escape') { e.stopPropagation(); requestClose(); }
				else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); doSave(); }
			}
			save.addEventListener('click', doSave);
			$('editorClose').addEventListener('click', requestClose);
			text.addEventListener('input', validate);
			document.addEventListener('keydown', onKey, true);
			overlay.classList.remove('hidden');
			releaseTrap = trapFocus(overlay);
			validate();
			text.focus();
		});
	}

	// ------------------------------------------------------------------ host requests and events

	api.onRequest(async ({ id, req }) => {
		let value;
		try {
			switch (req.kind) {
				case 'message': value = req.modal ? await dialog(req) : await toast(req); break;
				case 'input': value = await palette({ mode: 'input', title: req.title, prompt: req.prompt, placeholder: req.placeholder, value: req.value, password: req.password, sticky: req.sticky }); break;
				case 'pick': value = await palette({ mode: 'pick', title: req.title, placeholder: req.placeholder, many: req.many, items: req.items, sticky: req.sticky }); break;
				case 'openDialog': value = await api.openDialog(req); break;
				case 'edit': value = await openEditor(req.path); break;
				default: value = undefined;
			}
		} catch (err) {
			console.error('request failed', err);
		}
		api.respond(id, value);
	});

	const progress = new Map();
	const status = new Map();
	/** Progress id the Cancel button currently targets, and ids already asked to cancel. */
	let cancelTarget;
	const cancelling = new Set();
	function renderScope() {
		const label = $('progressLabel');
		const cancel = $('progressCancel');
		const active = [...progress.values()];
		const latest = active[active.length - 1];
		$('progressBar').classList.toggle('hidden', !active.length);
		label.classList.toggle('hidden', !active.length);
		label.textContent = latest ? (cancelling.has(latest.id) ? 'Cancelling…' : (latest.message || latest.title || 'Working…')) : '';
		cancelTarget = latest && latest.cancellable && !cancelling.has(latest.id) ? latest.id : undefined;
		cancel.classList.toggle('hidden', cancelTarget === undefined);
		const box = $('statusItems');
		box.textContent = '';
		for (const s of status.values()) {
			if (!s.visible) { continue; }
			const span = document.createElement('span');
			span.textContent = s.text;
			if (s.tooltip) { span.title = s.tooltip; }
			box.appendChild(span);
		}
	}

	$('progressCancel').addEventListener('click', () => {
		if (cancelTarget === undefined) { return; }
		const id = cancelTarget;
		cancelling.add(id);
		// If the host never reports the task done, give the button back instead of leaving it stuck on "Cancelling".
		setTimeout(() => { if (cancelling.delete(id)) { renderScope(); } }, 15000);
		Promise.resolve(api.command('app.cancelProgress', id)).catch(err => {
			console.error('cancel failed', err);
			cancelling.delete(id);
			renderScope();
		});
		renderScope();
	});

	api.onEvent(ev => {
		if (ev.kind === 'progress') {
			if (ev.done) { progress.delete(ev.id); cancelling.delete(ev.id); } else { progress.set(ev.id, ev); }
			renderScope();
		} else if (ev.kind === 'status') {
			status.set(ev.id, ev);
			renderScope();
		} else if (ev.kind === 'focus') {
			if (ev.view === 'settings') { if (!SETTINGS_VIEWS.includes(current)) { panelOpen = false; mark('settings'); } showFrame('settings'); }
			else { mark('chat'); showFrame('chat'); }
		}
	});

	api.onState(state => {
		appState = state;
		const mac = state.platform === 'darwin';
		document.documentElement.dataset.platform = state.platform;
		$('kbdMod').textContent = mac ? '\u2318' : 'Ctrl';
		if (mac) {
			// Shortcut hints in tooltips say Command, not Ctrl.
			for (const el of document.querySelectorAll('#rail [title], #rail [data-tip]')) {
				for (const attr of ['title', 'data-tip']) { const v = el.getAttribute(attr); if (v) { el.setAttribute(attr, v.replace(/Ctrl\+/g, '\u2318')); } }
			}
		}
		$('projectName').textContent = state.folder ? baseName(state.folder) : 'No folder open';
		$('projectBtn').title = state.folder || 'Open a project folder so the agent can work on it';
		$('trustPill').classList.toggle('hidden', !state.folder || state.trusted);
		StormChanges.setTrusted(!!state.trusted);
		if (state.folder !== lastFolder) {
			lastFolder = state.folder;
			StormChanges.forget();
			if (state.folder) { StormChanges.refresh(); }
		}
		const note = $('storageNote');
		// Not a permanent header notice: say it once, then it lives in the tooltip only.
		const fileStorage = state.secureStorage === false;
		note.classList.add('hidden');
		note.title = 'Keys use file encryption (no OS keychain found)';
		if (fileStorage && !storageToastShown) {
			storageToastShown = true;
			let seen = false;
			try { seen = localStorage.getItem('storm.storageNoteSeen') === '1'; localStorage.setItem('storm.storageNoteSeen', '1'); } catch { /* storage unavailable */ }
			if (!seen) { toast({ level: 'info', text: 'Keys use file encryption: no OS keychain was found on this machine.', actions: [] }); }
		}
		hostCommands = (state.commandList || []).filter(c => state.commands.includes(c.id));
	});


	// ------------------------------------------------------------------ updates

	/** @type {{ status: string, why?: string, current: string, version?: string, percent?: number, releaseUrl?: string, error?: string, manual: boolean, seq: number }} */
	let update = { status: 'idle', current: '', manual: false, seq: 0 };
	const announced = new Set();

	/** The one app-menu row for updates: it says what is happening and does the useful thing. */
	function updateMenuItem() {
		const v = update.version || '';
		switch (update.status) {
			case 'ready': return { label: 'Restart to install ' + v, detail: 'Downloaded', icon: IC.refresh, onSelect: () => api.command('app.installUpdate') };
			case 'available': return { label: 'Download ' + v + ' from GitHub', icon: IC.link, onSelect: () => api.command('app.openRelease') };
			case 'downloading': return { label: 'Downloading ' + v + (update.percent ? ' \u00b7 ' + update.percent + '%' : ''), icon: IC.refresh, disabled: true, onSelect: () => undefined };
			case 'checking': return { label: 'Checking for updates\u2026', icon: IC.refresh, disabled: true, onSelect: () => undefined };
			default: return { label: 'Check for updates\u2026', detail: update.current ? 'v' + update.current : '', icon: IC.refresh, onSelect: () => api.command('app.checkUpdates') };
		}
	}

	function renderUpdate() {
		const pill = $('updatePill');
		const v = update.version || '';
		const text = update.status === 'ready' ? 'Restart to update'
			: update.status === 'available' ? 'Update ' + v + ' available'
				: update.status === 'downloading' ? 'Downloading ' + v + (update.percent ? ' \u00b7 ' + update.percent + '%' : '')
					: update.status === 'checking' && update.manual ? 'Checking for updates\u2026' : '';
		pill.classList.toggle('hidden', !text);
		pill.textContent = text;
		pill.dataset.status = update.status;
		$('updateDot').classList.toggle('hidden', update.status !== 'ready' && update.status !== 'available');
	}

	function openUpdateMenu() {
		const v = update.version || '';
		const items = [];
		if (update.status === 'ready') { items.push({ label: 'Restart and install ' + v, icon: IC.refresh, onSelect: () => api.command('app.installUpdate') }); }
		if (update.status === 'available' && update.why !== 'unsupported') { items.push({ label: 'Try the update again', icon: IC.refresh, onSelect: () => api.command('app.checkUpdates') }); }
		if (update.status === 'available') { items.push({ label: 'Download ' + v + ' from GitHub', icon: IC.link, onSelect: () => api.command('app.openRelease') }); }
		if (update.status === 'downloading') { items.push({ label: 'Downloading in the background\u2026', disabled: true, onSelect: () => undefined }); }
		if (update.status === 'checking') { items.push({ label: 'Checking for updates…', disabled: true, onSelect: () => undefined }); }
		if (update.releaseUrl) { items.push({ label: 'What\u2019s new', icon: IC.link, onSelect: () => api.command('app.openRelease') }); }
		if (update.status === 'ready') { items.push({ type: 'sep' }, { label: 'Later \u2014 installs when you quit', onSelect: () => undefined }); }
		if (!items.some(it => it.label)) { return; }
		StormMenu.open({ anchor: $('updatePill'), placement: 'bottom-end', items, minWidth: 260, ariaLabel: 'Update' });
	}

	/** Tells the person what a check found: always after a manual one, and once when a download finishes by itself. */
	function announceUpdate() {
		const v = update.version || '';
		const once = key => { if (announced.has(key)) { return false; } announced.add(key); return true; };
		if (update.status === 'ready' && once('ready:' + v)) {
			void toast({ level: 'info', text: 'Stormcoder ' + v + ' is ready to install.', actions: ['Restart to update', 'Later'] })
				.then(choice => { if (choice === 'Restart to update') { void api.command('app.installUpdate'); } });
		} else if (update.status === 'available' && update.manual && once('available:' + v + ':' + update.seq)) {
			const retry = update.why === 'unsupported' ? [] : ['Try again'];
			const why = update.why === 'download' ? 'could not be downloaded. Try again, or get it from GitHub.'
				: update.why === 'install' ? 'could not be installed. Try again, or get it from GitHub.'
					: 'is available. This install cannot update itself, so download it from GitHub.';
			void toast({ level: retry.length ? 'warn' : 'info', text: 'Stormcoder ' + v + ' ' + why, actions: [...retry, 'Open release page', 'Later'] })
				.then(choice => {
					if (choice === 'Open release page') { void api.command('app.openRelease'); }
					if (choice === 'Try again') { void api.command('app.checkUpdates'); }
				});
		} else if (update.manual && update.status === 'uptodate') {
			void toast({ level: 'info', text: 'You are on the latest version (' + update.current + ').', actions: [] });
		} else if (update.manual && update.status === 'error') {
			void toast({ level: 'error', text: 'Could not check for updates: ' + (update.error || 'unknown error'), actions: [] });
		}
	}

	if (api.onUpdate) {
		api.onUpdate(state => {
			const fresh = state.seq !== update.seq;
			update = state;
			renderUpdate();
			if (fresh) { announceUpdate(); }
		});
		void api.command('app.updateState').then(state => { if (state) { update = state; renderUpdate(); } }, () => undefined);
		$('updatePill').addEventListener('click', openUpdateMenu);
	}

	// Tooltips for the rail sit beside it.
	for (const el of document.querySelectorAll('#rail .rail-btn, #rail .rail-mark')) { el.dataset.tipSide = 'right'; }
	StormMenu.tooltips();

	// Edits made outside the app show up when the window comes back.
	window.addEventListener('focus', () => { if (appState.folder) { StormChanges.refresh(); } });

	mark('chat');
	api.ready();
}());
