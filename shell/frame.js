// Loaded last inside the chat and settings frames. Adds what the desktop shell needs on top of
// the unchanged chat UI: one settings area at a time (with a left navigation), and the rail's
// requests to show History or switch area.
(function () {
	'use strict';
	const settingsWindow = document.body.classList.contains('settings-window');
	const AREAS = [
		['providers', 'Providers'], ['general', 'General'], ['permissions', 'Agent permissions'], ['memory', 'Memory'],
		['skills', 'Skills'], ['mcp', 'MCP servers'], ['engine', 'Agent engine'], ['auto', 'Auto routing'], ['remote', 'Remote control'],
	];
	/** 16px outline icons, one per settings area. */
	const AREA_ICONS = {
		providers: '<path d="M3 5.5h10M3 10.5h10"/><circle cx="6" cy="5.5" r="1.6"/><circle cx="10.5" cy="10.5" r="1.6"/>',
		general: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
		permissions: '<path d="M8 1.8l5 1.8v4c0 3-2.1 5.1-5 6.6C5.1 12.7 3 10.6 3 7.6v-4z"/><path d="M5.8 8l1.6 1.6L10.4 6.6"/>',
		memory: '<path d="M3 4.5c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2z"/><path d="M3 4.5v3.5c0 1.1 2.2 2 5 2s5-.9 5-2V4.5M3 8v3.5c0 1.1 2.2 2 5 2s5-.9 5-2V8"/>',
		skills: '<path d="M3.5 2.5h7l2 2v9h-9z"/><path d="M5.5 7h5M5.5 9.5h5"/>',
		mcp: '<path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11.5v2"/>',
		engine: '<rect x="4.5" y="4.5" width="7" height="7" rx="1.4"/><path d="M6.5 1.8v2.7M9.5 1.8v2.7M6.5 11.5v2.7M9.5 11.5v2.7M1.8 6.5h2.7M1.8 9.5h2.7M11.5 6.5h2.7M11.5 9.5h2.7"/>',
		auto: '<path d="M2.5 8h3l2-4 2 8 2-4h2"/>',
		remote: '<rect x="5" y="1.8" width="6" height="12.4" rx="1.4"/><path d="M7.2 12h1.6"/>',
	};

	/** Tells the shell something this frame did, or was asked to do, by itself. @param {Record<string, unknown>} message */
	function tellShell(message) { parent.postMessage(message, location.origin); }

	/** The settings area on screen last time, or the first one. */
	function lastArea() {
		try { return localStorage.getItem('sc-area') || 'providers'; } catch (e) { return 'providers'; }
	}

	/** Shows one settings area. @param {string} id an area id, or 'last' for the one shown before */
	function showArea(id) {
		const wanted = id === 'last' ? lastArea() : id;
		const known = AREAS.some(a => a[0] === wanted) ? wanted : 'providers';
		for (const el of document.querySelectorAll('#settingsPanel .area')) {
			el.classList.toggle('active', el.dataset.area === known);
		}
		for (const b of document.querySelectorAll('.area-nav button')) {
			if (b.dataset.area === known) { b.setAttribute('aria-current', 'true'); } else { b.removeAttribute('aria-current'); }
		}
		const panel = document.getElementById('settingsPanel');
		if (panel) { panel.scrollTop = 0; }
		// Skills and MCP have their own place in the rail, so Settings never comes back to them.
		const own = known === 'skills' || known === 'mcp';
		if (!own) { try { localStorage.setItem('sc-area', known); } catch (e) { /* storage unavailable */ } }
		tellShell({ mj: 'at', view: own ? known : 'settings' });
	}

	/**
	 * Every setting the search can find: its name, what is written about it, its area and the element to go to.
	 * Read from the page each time, so providers, skills and roles are found under the names they have now.
	 * @returns {{ label: string, detail: string, keywords: string, area: string, el: HTMLElement }[]}
	 */
	function settingsIndex() {
		const out = [];
		for (const [area, name] of AREAS) {
			const root = document.querySelector('#settingsPanel .area[data-area="' + area + '"]');
			if (!root) { continue; }
			out.push({ label: name, detail: 'Section', keywords: '', area, el: /** @type {HTMLElement} */ (root) });
			for (const el of root.querySelectorAll('.set-row .field-label, .review-toggle, .settings-header h2, .approval-head strong, .provider-title strong, .skill-info strong, .role-head strong')) {
				const label = (el.textContent || '').trim();
				if (!label || label === name) { continue; }
				const row = el.closest('.set-row, .approval-card, .skill-row, .provider-card, .role-row');
				const hint = row && row.querySelector('.hint, .approval-desc, .skill-desc, .provider-offer');
				out.push({ label, detail: name, keywords: (hint && hint.textContent) || '', area, el: /** @type {HTMLElement} */ (row || el) });
			}
		}
		return out;
	}

	/** Opens the area a search result is in, brings it into view, focuses its control and marks it for a moment. */
	function goToSetting(hit) {
		showArea(hit.area);
		for (let d = hit.el.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) { d.open = true; }
		if (hit.el.classList.contains('area')) { return; }
		const head = hit.el.querySelector(':scope > .provider-head');
		if (head && head.getAttribute('aria-expanded') === 'false') { /** @type {HTMLElement} */ (head).click(); }
		hit.el.scrollIntoView({ block: 'center' });
		const control = [...hit.el.querySelectorAll('input, textarea, button, select')].find(c => c instanceof HTMLElement && c.offsetParent !== null);
		if (control) { /** @type {HTMLElement} */ (control).focus({ preventScroll: true }); }
		hit.el.classList.remove('found');
		void hit.el.offsetWidth;
		hit.el.classList.add('found');
		setTimeout(() => hit.el.classList.remove('found'), 1600);
	}

	/** The search box above the area list. While it holds text, the list shows matching settings instead. @param {HTMLElement} nav */
	function buildSettingsSearch(nav) {
		const box = document.createElement('input');
		box.type = 'search';
		box.id = 'settingsSearch';
		box.placeholder = 'Search settings';
		box.setAttribute('aria-label', 'Search settings');
		box.autocomplete = 'off';
		box.spellcheck = false;
		const results = document.createElement('div');
		results.className = 'area-results hidden';
		results.id = 'settingsResults';
		let hits = [];
		const clear = () => { box.value = ''; draw(); };
		const draw = () => {
			const q = box.value.trim();
			nav.classList.toggle('searching', !!q);
			results.classList.toggle('hidden', !q);
			results.textContent = '';
			if (!q) { return; }
			const index = settingsIndex();
			hits = window.StormFuzzy.rank(index, q).slice(0, 14).map(i => index[i]);
			for (const hit of hits) {
				const b = document.createElement('button');
				b.type = 'button';
				b.className = 'area-hit';
				const label = document.createElement('span');
				label.className = 'area-hit-label';
				label.textContent = hit.label;
				const where = document.createElement('span');
				where.className = 'area-hit-where';
				where.textContent = hit.detail;
				b.append(label, where);
				b.addEventListener('click', () => { clear(); goToSetting(hit); });
				results.appendChild(b);
			}
			if (!hits.length) {
				const none = document.createElement('p');
				none.className = 'area-none';
				none.setAttribute('role', 'status');
				none.textContent = 'No setting with that name here. The full list is in settings.json.';
				const open = document.createElement('button');
				open.type = 'button';
				open.className = 'area-hit';
				open.textContent = 'Edit settings.json';
				open.addEventListener('click', () => tellShell({ mj: 'go', to: 'settingsFile' }));
				results.append(none, open);
			}
		};
		box.addEventListener('input', draw);
		nav.addEventListener('keydown', e => {
			if (!nav.classList.contains('searching')) { return; }
			const rows = /** @type {HTMLElement[]} */ ([box, ...results.querySelectorAll('button')]);
			const at = rows.indexOf(/** @type {HTMLElement} */ (document.activeElement));
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); clear(); box.focus(); }
			else if (e.key === 'ArrowDown') { e.preventDefault(); rows[Math.min(rows.length - 1, at + 1)].focus(); }
			else if (e.key === 'ArrowUp') { e.preventDefault(); rows[Math.max(0, at - 1)].focus(); }
			else if (e.key === 'Enter' && at === 0 && rows[1]) { e.preventDefault(); rows[1].click(); }
		});
		document.addEventListener('keydown', e => {
			if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); box.focus(); box.select(); }
		});
		nav.append(box, results);
	}

	/** Settings > General > Theme. The shell owns the choice; this only shows it and asks for another. @param {string} [choice] */
	function showThemeChoice(choice) {
		for (const b of document.querySelectorAll('#themeChoice button')) {
			const on = b.getAttribute('data-theme-choice') === choice;
			b.setAttribute('aria-checked', String(on));
			/** @type {HTMLElement} */ (b).tabIndex = on ? 0 : -1;
			b.classList.toggle('on', on);
		}
	}

	/** Arrow keys inside a row of `role=radio` buttons choose the next one. @param {HTMLElement} group */
	function radioKeys(group) {
		group.addEventListener('keydown', e => {
			const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
			const all = /** @type {HTMLElement[]} */ ([...group.querySelectorAll('[role=radio]')]);
			const at = all.indexOf(/** @type {HTMLElement} */ (document.activeElement));
			if (!step || at < 0) { return; }
			e.preventDefault();
			const next = all[(at + step + all.length) % all.length];
			next.click();
			next.focus();
		});
	}

	if (settingsWindow) {
		const panel = document.getElementById('settingsPanel');
		const nav = document.createElement('nav');
		nav.className = 'area-nav';
		nav.setAttribute('aria-label', 'Settings');
		const title = document.createElement('h1');
		title.textContent = 'Settings';
		nav.appendChild(title);
		buildSettingsSearch(nav);
		for (const [id, label] of AREAS) {
			const b = document.createElement('button');
			b.dataset.area = id;
			b.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true">' + AREA_ICONS[id] + '</svg>';
			b.appendChild(document.createTextNode(label));
			b.addEventListener('click', () => showArea(id));
			nav.appendChild(b);
		}
		panel.insertBefore(nav, panel.firstChild);
		// Shown before the shell says which one it wants; not announced as a choice.
		showArea('last');
		const themes = document.getElementById('themeChoice');
		if (themes) {
			radioKeys(themes);
			for (const b of themes.querySelectorAll('button')) { b.addEventListener('click', () => tellShell({ mj: 'theme', choice: b.dataset.themeChoice })); }
		}
	}

	/**
	 * Replaces the visible mode dropdown with a segmented control. The real <select> stays in the
	 * page (hidden): the chat UI reads and writes it, so each segment sets it and fires 'change',
	 * and a hook on its value keeps the segments in step when the UI changes the mode itself.
	 */
	function buildModeSwitch() {
		const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById('modeSelect'));
		if (!sel || sel.dataset.seg) { return; }
		sel.dataset.seg = '1';
		const seg = document.createElement('div');
		seg.className = 'seg';
		seg.setAttribute('role', 'radiogroup');
		seg.setAttribute('aria-label', 'Chat mode');
		const thumb = document.createElement('span');
		thumb.className = 'seg-thumb';
		seg.appendChild(thumb);
		const buttons = [];
		for (const opt of Array.from(sel.options)) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'seg-btn';
			b.dataset.value = opt.value;
			b.textContent = opt.textContent;
			b.setAttribute('role', 'radio');
			b.addEventListener('click', () => {
				sel.value = opt.value;
				sel.dispatchEvent(new Event('change', { bubbles: true }));
			});
			// Arrow keys move between modes (roving tabindex: only the chosen one is a tab stop).
			b.addEventListener('keydown', e => {
				const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
				if (!step && e.key !== 'Home' && e.key !== 'End') { return; }
				e.preventDefault();
				const enabled = buttons.filter(x => !x.disabled);
				const at = enabled.indexOf(b);
				const next = e.key === 'Home' ? enabled[0] : e.key === 'End' ? enabled[enabled.length - 1] : enabled[(at + step + enabled.length) % enabled.length];
				if (next) { next.click(); next.focus(); }
			});
			seg.appendChild(b);
			buttons.push(b);
		}
		sel.parentNode.insertBefore(seg, sel);
		sel.classList.add('seg-source');
		const sync = () => {
			const tip = sel.getAttribute('title') || sel.dataset.tip || '';
			for (const b of buttons) {
				const on = b.dataset.value === sel.value;
				b.setAttribute('aria-checked', String(on));
				b.tabIndex = on ? 0 : -1;
				// Same explanation the (hidden) select carries, on each segment.
				const option = Array.from(sel.options).find(o => o.value === b.dataset.value);
				const hint = (option && option.title) || tip;
				if (hint) { b.title = hint; }
				b.classList.toggle('on', on);
				if (on) {
					thumb.style.setProperty('--x', b.offsetLeft + 'px');
					thumb.style.setProperty('--w', b.offsetWidth + 'px');
					thumb.classList.add('ready');
				}
			}
		};
		const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
		Object.defineProperty(sel, 'value', { configurable: true, get() { return desc.get.call(sel); }, set(v) { desc.set.call(sel, v); sync(); } });
		sel.addEventListener('change', sync);
		window.addEventListener('resize', sync);
		if (document.fonts && document.fonts.ready) { document.fonts.ready.then(sync); }
		sync();
	}
	if (!settingsWindow) { buildModeSwitch(); }

	/**
	 * Replaces a native <select> with a styled button that opens a popover menu. The select stays
	 * in the page, hidden, as the source of truth: the chat UI fills it and reads it, so choosing an
	 * item sets its value and fires 'change', and a watcher keeps the button's label, visibility
	 * and tooltip in step with whatever the UI does to the select.
	 * @param {HTMLSelectElement} sel
	 */
	function buildPicker(sel) {
		if (sel.dataset.picker || !window.StormMenu) { return; }
		sel.dataset.picker = '1';
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'picker ' + sel.className.replace(/\bhidden\b/, '').trim();
		if (sel.id) { btn.id = sel.id + 'Button'; }
		btn.setAttribute('aria-haspopup', 'menu');
		btn.setAttribute('aria-expanded', 'false');
		const text = document.createElement('span');
		text.className = 'picker-label';
		btn.appendChild(text);
		const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		chev.setAttribute('viewBox', '0 0 16 16');
		chev.setAttribute('class', 'picker-chev');
		chev.setAttribute('aria-hidden', 'true');
		const cp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		cp.setAttribute('d', 'M4 6.5l4 4 4-4');
		chev.appendChild(cp);
		btn.appendChild(chev);
		sel.parentNode.insertBefore(btn, sel);
		sel.classList.add('seg-source');

		/** "name  · tools  · free" becomes a label plus badges. */
		const split = raw => {
			const parts = String(raw).split(/\s+·\s+/).map(x => x.trim()).filter(Boolean);
			return { label: parts[0] || '', badges: parts.slice(1) };
		};
		const sync = () => {
			const opt = sel.options[sel.selectedIndex];
			// "Auto" alone would not say what is automatic. "High" beside the model does, and is shorter.
			text.textContent = opt ? (sel.dataset.prefix && opt.value === 'auto' ? sel.dataset.prefix + ': ' : '') + split(opt.textContent).label : '';
			btn.disabled = sel.disabled;
			btn.classList.toggle('hidden', sel.classList.contains('hidden'));
			const title = sel.getAttribute('title') || sel.dataset.tip;
			if (title) { btn.dataset.tip = title; btn.removeAttribute('title'); sel.removeAttribute('title'); sel.dataset.tip = title; }
			// Screen readers get "Model: gpt-5", not just the current value.
			btn.setAttribute('aria-label', `${sel.getAttribute('aria-label') || btn.dataset.tip || sel.id}: ${text.textContent}`);
		};
		/** One-line explanations for options whose label alone does not say what they do. */
		const DETAILS = {
			approvalSelect: {
				always: 'Asks before every file write and command',
				'auto-edits': 'Edits files freely, asks before running commands',
				yolo: 'Runs on its own. Commands can reach your whole computer',
			},
			effortSelect: {
				auto: 'The model\'s own default',
				low: 'Quick answers and small, clear tasks',
				medium: 'Balances speed and depth',
				high: 'Harder work with several steps',
				xhigh: 'Long, difficult tasks. Slower, uses more tokens',
				max: 'As much thinking as the model allows. Slowest',
			},
		}[sel.id] || {};
		const items = () => {
			/** @type {any[]} */
			const out = [];
			const addOption = o => {
				const parts = split(o.textContent);
				out.push({ label: parts.label, badges: parts.badges, detail: DETAILS[o.value], checked: o.selected, disabled: o.disabled, onSelect: () => {
					sel.value = o.value;
					sel.dispatchEvent(new Event('change', { bubbles: true }));
					sync();
				} });
			};
			for (const child of Array.from(sel.children)) {
				if (child.tagName === 'OPTGROUP') {
					out.push({ type: 'header', label: child.getAttribute('label') || '' });
					for (const o of Array.from(child.children)) { addOption(o); }
				} else if (child.tagName === 'OPTION') {
					addOption(child);
				}
			}
			return out;
		};
		const openMenu = () => {
			const list = items();
			window.StormMenu.open({
				anchor: btn, placement: 'top-start', items: list, ariaLabel: sel.getAttribute('aria-label') || btn.dataset.tip || 'Choose',
				searchable: list.filter(i => i.type !== 'header').length > 7, searchPlaceholder: 'Search…', minWidth: Math.max(220, btn.offsetWidth), maxWidth: 420,
			});
		};
		btn.addEventListener('click', openMenu);
		btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openMenu(); } });
		const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
		Object.defineProperty(sel, 'value', { configurable: true, get() { return desc.get.call(sel); }, set(v) { desc.set.call(sel, v); sync(); } });
		new MutationObserver(sync).observe(sel, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'disabled', 'title'] });
		sel.addEventListener('change', sync);
		sync();
	}
	for (const id of settingsWindow ? ['keepAwakeSelect', 'notificationsSelect', 'toolCallsSelect', 'voiceProviderSelect', 'voiceModelSelect', 'engineFastSelect'] : ['providerSelect', 'modelSelect', 'effortSelect', 'approvalSelect']) {
		const el = /** @type {HTMLSelectElement | null} */ (document.getElementById(id));
		if (el) { buildPicker(el); }
	}
	// Rows the chat UI draws later (Auto routing) get the same picker.
	window.StormPicker = { build: buildPicker };
	// Its rows may already be there: the host's first answer can arrive before this script has run.
	for (const el of document.querySelectorAll('.role-controls select')) { buildPicker(/** @type {HTMLSelectElement} */ (el)); }
	if (window.StormMenu) { window.StormMenu.tooltips(); }

	// ------------------------------------------------------------------ message actions

	/** The platform's command key, for shortcut labels. */
	const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl';
	const COPY_ICON = 'M5.5 5.5h7v8h-7zM3.5 10.5v-8h7';
	const CHECK_ICON = 'M3.5 8.5l3 3 6-7';
	const CTX = {
		copy: COPY_ICON, plus: 'M8 3v10M3 8h10', close: 'M4 4l8 8M12 4l-8 8', all: 'M3 3h10v10H3zM5.5 6h5M5.5 8h5M5.5 10h3',
		quote: 'M3.5 3.5v9M6.5 5h6M6.5 8h6M6.5 11h4',
		edit: 'M3 13l1-3.5 7-7 2.5 2.5-7 7zM9.5 4l2.5 2.5',
		branch: 'M5 2.5v7M5 12.5a1.5 1.5 0 1 0 0 .01zM11 3.5a1.5 1.5 0 1 0 0 .01zM11 5v1.5a2.5 2.5 0 0 1-2.5 2.5H5',
	};
	/** @param {string} d */
	function actionIcon(d) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', d);
		svg.appendChild(path);
		return svg;
	}

	/** @param {string} text */
	async function copyText(text) {
		try { await navigator.clipboard.writeText(text); return true; } catch (e) {
			// Clipboard permission can be refused in a frame; fall back to a selection copy.
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
			document.body.appendChild(ta);
			ta.select();
			let ok = false;
			try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
			ta.remove();
			return ok;
		}
	}

	/**
	 * The markdown a message body was drawn from (kept on the node by the chat), so a copy
	 * has its code fences and none of the UI labels. Falls back to the visible text.
	 * @param {HTMLElement} body
	 */
	function messageSource(body) {
		return (body.dataset.raw !== undefined ? body.dataset.raw : body.innerText).trim();
	}

	/**
	 * Whether the chat would let this prompt be edited and sent again (media/main.js canEditPrompt).
	 * @param {number} index
	 */
	function canEdit(index) {
		const query = { query: true, index, allowed: false };
		if (Number.isInteger(index)) { window.dispatchEvent(new CustomEvent('stormcoder-edit-prompt', { detail: query })); }
		return query.allowed;
	}

	/** Adds the hover buttons (copy, and edit on the user's own prompts) to each message without them. */
	function decorateMessages() {
		for (const msg of document.querySelectorAll('#messages .message')) {
			if (msg.querySelector(':scope > .msg-actions') || msg.classList.contains('info')) { continue; }
			const bar = document.createElement('div');
			bar.className = 'msg-actions';
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'msg-copy';
			btn.title = 'Copy message';
			btn.setAttribute('aria-label', 'Copy message');
			btn.appendChild(actionIcon(COPY_ICON));
			btn.addEventListener('click', async () => {
				const body = /** @type {HTMLElement | null} */ (msg.querySelector('.body'));
				if (!body) { return; }
				if (await copyText(messageSource(body))) {
					btn.classList.add('done');
					btn.replaceChildren(actionIcon(CHECK_ICON));
					btn.dataset.tip = 'Copied';
					setTimeout(() => { btn.classList.remove('done'); btn.replaceChildren(actionIcon(COPY_ICON)); btn.dataset.tip = 'Copy message'; }, 1400);
				}
			});
			bar.appendChild(btn);
			if (msg instanceof HTMLElement && msg.classList.contains('user') && !msg.classList.contains('agent-message') && !msg.classList.contains('steering')) {
				const edit = document.createElement('button');
				edit.type = 'button';
				edit.className = 'msg-copy';
				edit.title = 'Edit and send again';
				edit.setAttribute('aria-label', 'Edit and send again');
				edit.appendChild(actionIcon(CTX.edit));
				// Asked on every hover: a run, or a newer build of the chat, can change the answer.
				msg.addEventListener('pointerenter', () => { edit.hidden = !canEdit(Number(msg.dataset.index)); });
				edit.addEventListener('click', () => window.dispatchEvent(new CustomEvent('stormcoder-edit-prompt', { detail: { index: Number(msg.dataset.index) } })));
				bar.appendChild(edit);
			}
			msg.appendChild(bar);
		}
	}
	const messagesEl = document.getElementById('messages');
	if (!settingsWindow && messagesEl) {
		new MutationObserver(decorateMessages).observe(messagesEl, { childList: true });
		decorateMessages();
	}

	// ------------------------------------------------------------------ context menus


	/**
	 * Puts `text` into the composer as a Markdown quote at the caret, ready to reply under.
	 * @param {string} text
	 */
	function quoteInComposer(text) {
		const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('input'));
		if (!input) { return; }
		const quoted = text.split(/\r?\n/).map(line => (line ? '> ' + line : '>')).join('\n') + '\n\n';
		const at = input.selectionStart ?? input.value.length;
		const lead = at > 0 && input.value[at - 1] !== '\n' ? '\n' : '';
		input.setRangeText(lead + quoted, at, input.selectionEnd ?? at, 'end');
		input.dispatchEvent(new Event('input', { bubbles: true }));
		input.focus();
	}

	/**
	 * Right-click menus for what the browser has no sensible menu for: messages, code blocks and
	 * chat tabs. Text fields are left alone, so the app's native Cut/Copy/Paste menu serves them.
	 */
	document.addEventListener('contextmenu', e => {
		if (!window.StormMenu || !(e.target instanceof Element)) { return; }
		const t = e.target;
		if (t.closest('input, textarea, select, [contenteditable="true"], .sc-menu')) { return; }
		const selection = String(window.getSelection() || '').trim();
		/** @type {any[]} */
		const items = [];
		const tab = /** @type {HTMLElement | null} */ (t.closest('.chat-tab, .tab-add'));
		const pre = t.closest('pre');
		const msg = t.closest('.message');
		if (tab) {
			items.push({ label: 'New chat', icon: CTX.plus, onSelect: () => { const add = document.querySelector('.tab-add'); if (add) { /** @type {HTMLElement} */ (add).click(); } } });
			items.push({ label: 'New chat in a worktree', icon: CTX.branch, onSelect: () => window.dispatchEvent(new CustomEvent('stormcoder-new-worktree-chat')) });
			if (tab.classList.contains('chat-tab')) { items.push({ label: 'Close chat', icon: CTX.close, onSelect: () => { const x = tab.querySelector('.tab-close'); if (x) { /** @type {HTMLElement} */ (x).click(); } } }); }
		} else {
			if (selection) { items.push({ label: 'Copy selection', icon: CTX.copy, shortcut: [MOD, 'C'], onSelect: () => { void copyText(selection); } }); }
			if (selection && msg && msg.classList.contains('assistant')) {
				items.push({ label: 'Quote in reply', icon: CTX.quote, onSelect: () => quoteInComposer(selection) });
			}
			if (pre) {
				const code = pre.querySelector('code');
				items.push({ label: 'Copy code', icon: CTX.copy, onSelect: () => { void copyText(code ? code.textContent || '' : ''); } });
			}
			if (msg) {
				const body = msg.querySelector('.body');
				items.push({ label: 'Copy message', icon: CTX.copy, onSelect: () => { if (body) { void copyText(messageSource(/** @type {HTMLElement} */ (body))); } } });
			}
			const index = msg instanceof HTMLElement && msg.classList.contains('user') ? Number(msg.dataset.index) : NaN;
			if (canEdit(index)) {
				items.push({ label: 'Edit and resend', icon: CTX.edit, onSelect: () => window.dispatchEvent(new CustomEvent('stormcoder-edit-prompt', { detail: { index } })) });
			}
			if (msg || pre) {
				items.push({ type: 'sep' });
				items.push({ label: 'Select all', icon: CTX.all, shortcut: [MOD, 'A'], onSelect: () => { const r = document.createRange(); r.selectNodeContents(messagesEl || document.body); const sel = window.getSelection(); if (sel) { sel.removeAllRanges(); sel.addRange(r); } } });
			}
		}
		if (!items.length) { return; }
		e.preventDefault();
		window.StormMenu.open({ anchor: { x: e.clientX, y: e.clientY }, placement: 'point', items, minWidth: 190, ariaLabel: 'Actions' });
	});



	// ------------------------------------------------------------------ what the shell asks for

	/**
	 * Does what a menu, a shortcut or the palette asked for by pressing the control the chat has for
	 * it, so there is one way each thing happens.
	 * @param {string} act
	 */
	function chatAct(act) {
		const press = selector => { const el = /** @type {HTMLElement | null} */ (document.querySelector(selector)); if (el) { el.click(); } return !!el; };
		const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('input'));
		const tabs = [...document.querySelectorAll('.chat-tab')];
		const at = tabs.findIndex(t => t.classList.contains('active'));
		if (act === 'newChat') {
			// A chat with nothing in it is already a new chat: go to it instead of stacking up empty tabs.
			const blank = !!document.querySelector('#messages.is-empty') && !!input && !input.value.trim();
			if (!blank) { press('.tab-add'); }
		} else if (act === 'closeChat') { press('.chat-tab.active .tab-close'); }
		else if ((act === 'nextChat' || act === 'prevChat') && tabs.length > 1) {
			/** @type {HTMLElement} */ (tabs[(at + (act === 'nextChat' ? 1 : -1) + tabs.length) % tabs.length]).click();
		} else if (act === 'stop') { press('#stopButton:not(.hidden)'); }
		else if (act === 'model') { press('#modelSelectButton'); return; }
		else if (/^mode:(ask|plan|agent)$/.test(act)) { press('.seg-btn[data-value="' + act.slice(5) + '"]'); }
		if (input) { input.focus(); }
	}

	if (!settingsWindow) {
		// How many chats wait for an answer, as their tabs say it: the rail shows it from any view.
		const tabs = document.getElementById('tabs');
		if (tabs) {
			let told = 0;
			new MutationObserver(() => {
				const count = tabs.querySelectorAll('.chat-tab.waiting').length;
				if (count !== told) { told = count; tellShell({ mj: 'waiting', count }); }
			}).observe(tabs, { childList: true, subtree: true });
		}
		// The chat opens and closes History by itself too (Esc, picking a chat); the shell's rail follows.
		const history = document.getElementById('historyPanel');
		if (history) {
			let was = !history.classList.contains('hidden');
			new MutationObserver(() => {
				const open = !history.classList.contains('hidden');
				if (open !== was) { was = open; tellShell({ mj: 'at', view: open ? 'history' : 'chat' }); }
			}).observe(history, { attributes: true, attributeFilter: ['class'] });
		}
	}
	// The chat UI's own buttons that lead elsewhere in the app ("Connect a model", "Open a folder").
	window.addEventListener('stormcoder-go', e => tellShell({ mj: 'go', to: e.detail }));

	window.addEventListener('stormcoder-nav', e => {
		const d = e.detail || {};
		if (d.theme && document.documentElement.dataset.theme !== d.theme) {
			const root = document.documentElement;
			// Suspend transitions for the switch so every surface changes in the same frame.
			root.classList.add('theme-switching');
			root.dataset.theme = d.theme;
			requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
			setTimeout(() => root.classList.remove('theme-switching'), 150);
		}
		if (settingsWindow && d.area) { showArea(d.area); }
		if (settingsWindow && d.themeChoice) { showThemeChoice(d.themeChoice); }
		if (!settingsWindow && d.act) { chatAct(String(d.act)); }
		if (!settingsWindow && typeof d.compose === 'string') {
			// Added to what is already being written, for the user to finish and send.
			const input = document.getElementById('input');
			if (input instanceof HTMLTextAreaElement) {
				input.value = input.value.trim() ? input.value.replace(/\s*$/, '\n\n') + d.compose : d.compose;
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.focus();
				input.setSelectionRange(input.value.length, input.value.length);
			}
		}
		if (!settingsWindow && d.to) {
			const history = document.getElementById('historyPanel');
			const open = history && !history.classList.contains('hidden');
			if (d.to === 'history' && !open) { document.getElementById('historyButton').click(); }
			if (d.to === 'chat' && open) { document.getElementById('closeHistory').click(); }
		}
	});
}());
