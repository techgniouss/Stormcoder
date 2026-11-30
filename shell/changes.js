// The Changes view: what changed in the project, a diff or the file for each, and the git steps
// to get it out (stage, commit, push). It talks to the host through `git.*` commands, which
// answer { ok, value } or { ok: false, error, kind }. Every string from git or the file system
// is written with textContent.
(function () {
	'use strict';
	const api = window.stormcoder;
	const root = document.getElementById('view-changes');
	if (!api || !root) { return; }

	/** Rows drawn in one go before the rest wait for an idle moment. */
	const FIRST_CHUNK = 300;
	const NEXT_CHUNK = 500;
	/** Rows drawn before "Show full diff" is offered. */
	const ROW_CAP = 3000;
	/** Characters of one line drawn before it gets an expander (a minified file is one line). */
	const LINE_CAP = 2000;
	/** Above this many rows the list does not slide rows to their new place. */
	const ANIMATE_CAP = 200;

	/** @type {any} Latest repository status, or null before the first answer. */
	let st = null;
	/** The latest answer's problem, shown instead of the list (git missing, no folder). */
	let fatal = '';
	let tab = 'changes';
	/** @type {{ path: string, area: string } | null} */
	let sel = null;
	let mode = 'diff';
	let message = '';
	let drafting = false;
	let busy = '';
	/** What a running operation says it is doing ("Pushing to origin/main…"). */
	let busyNote = '';
	/** @type {{ level: string, text: string, detail?: string, action?: { label: string, run: () => void } } | null} */
	let banner = null;
	/** @type {{ kind?: string, title: string, rows: string[][], label: string, danger?: boolean, run: () => void, focused?: boolean } | null} A question the git bar is asking before it does something it cannot take back. */
	let confirm = null;
	let docked = false;
	/** The stash open in the right-hand pane, as its ref, and the stash commit it was when opened. */
	let stashSel = '';
	let stashSha = '';
	/** A chat run is in flight; stashing then would pull files out from under the agent. */
	let running = false;
	/** Paths the agent changed in this session, as the chat reported them. */
	const agentFiles = new Set();
	/** @type {{ files: string[], truncated: boolean } | null} */
	let tree = null;
	let treeSel = '';
	/** Newest request wins when the user clicks faster than git answers. */
	let viewToken = 0;
	/** Newest status read wins, so a slow older answer cannot overwrite a newer one. */
	let refreshSeq = 0;
	/** Identifies the drawing in progress; a new drawing stops the chunked one before it. */
	let drawSeq = 0;
	/** @type {{ key: string, sig: string } | null} What the code pane shows now. */
	let lastView = null;
	let canWrite = false;
	let viewShowing = false;
	/** Whether the open folder is trusted; staging, commit and push are off when it is not. */
	let trusted = true;
	let wide = window.innerWidth >= 1000;
	/** @type {any} */
	let bannerTimer = 0;
	let timedBanner = null;

	const slot = {};

	/**
	 * @param {string} tag
	 * @param {string} [cls]
	 * @param {string} [text]
	 */
	function el(tag, cls, text) {
		const n = document.createElement(tag);
		if (cls) { n.className = cls; }
		if (text !== undefined) { n.textContent = text; }
		return n;
	}

	/**
	 * @param {string} label
	 * @param {string} cls
	 * @param {() => void} onClick
	 * @param {boolean} [disabled]
	 */
	function button(label, cls, onClick, disabled) {
		const b = el('button', 'btn ' + cls, label);
		b.type = 'button';
		b.disabled = !!disabled;
		b.addEventListener('click', onClick);
		return b;
	}

	/**
	 * Calls a git command; failures resolve as { ok: false } rather than throwing.
	 * @param {string} op
	 * @param {...any} args
	 */
	async function git(op, ...args) {
		try {
			return await api.command('git.' + op, ...args);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err), kind: 'failed' };
		}
	}

	/** The repository-relative form of a path the chat reported (relative to the opened folder). @param {string} p */
	function agentKey(p) { return st && st.prefix ? st.prefix + '/' + p : p; }
	/** @param {string} p */
	function isAgent(p) { return agentFiles.has(p) || (!!st && !!st.prefix && agentFiles.has(p.slice(st.prefix.length + 1))); }

	function baseName(p) { return p.split('/').pop() || p; }

	/** The target a stash action sends: the ref plus the stash commit, so a shifted list is refused. @param {string} ref */
	function stashTok(ref) {
		const e = st && st.stashList.find(x => x.ref === ref);
		return e && e.sha ? ref + '#' + e.sha : ref;
	}

	/** The paths that unstage a file: a staged rename must also take its old name out, or the deletion stays staged. @param {any} f */
	function unstagePaths(f) { return f.from ? [f.path, f.from] : [f.path]; }

	/** How many files the status knows of, listed or not. */
	function fileTotal() { return st && st.isRepo ? st.files.length + (st.moreFiles || 0) : 0; }

	// ------------------------------------------------------------------ data

	/** Re-reads the repository. Cheap enough to call on focus and after every action. */
	async function refresh() {
		const seq = ++refreshSeq;
		const res = await git('status');
		if (seq !== refreshSeq) { return; }
		if (!res.ok) {
			st = null;
			fatal = res.error;
		} else {
			st = res.value;
			fatal = '';
			if (st.gitMissing) { fatal = 'Git is not installed or not on the PATH.'; }
		}
		const count = fileTotal();
		const badge = document.getElementById('changesBadge');
		if (badge) {
			badge.textContent = count > 99 ? '99+' : String(count);
			badge.classList.toggle('hidden', count === 0);
		}
		if (st && st.isRepo) {
			if (stashSel) {
				// The list can shift under an open stash: follow it by commit, not by position.
				const e = st.stashList.find(x => stashSha && x.sha === stashSha) || (stashSha ? null : st.stashList.find(x => x.ref === stashSel));
				if (e) { stashSel = e.ref; } else { stashSel = ''; stashSha = ''; }
			}
			const present = sel && st.files.some(f => f.path === sel.path && areaValid(f, sel.area));
			if (!present) { sel = firstSelection(); }
			if (confirm && confirm.kind === 'push' && st.unpushed.length === 0) { confirm = null; }
		}
		if (viewShowing) { render(); }
	}

	/** @param {any} f @param {string} area */
	function areaValid(f, area) {
		return area === 'staged' ? f.staged : area === 'conflict' ? f.conflict : !!(f.unstaged && !f.conflict);
	}

	function firstSelection() {
		if (!st) { return null; }
		const c = st.files.find(f => f.conflict);
		if (c) { return { path: c.path, area: 'conflict' }; }
		const u = st.files.find(f => f.unstaged);
		if (u) { return { path: u.path, area: 'unstaged' }; }
		const s = st.files.find(f => f.staged);
		return s ? { path: s.path, area: 'staged' } : null;
	}

	/** @param {string} id */
	function fileFor(id) { return st && st.files.find(f => f.path === id); }

	// ------------------------------------------------------------------ rendering

	function build() {
		root.textContent = '';
		const tabs = el('div', 'ch-tabs');
		slot.tabs = tabs;
		const body = el('div', 'ch-body');
		body.id = 'ch-panel';
		body.setAttribute('role', 'tabpanel');
		slot.body = body;
		slot.list = el('div', 'ch-list');
		slot.list.addEventListener('keydown', onListKey);
		const pane = el('div', 'ch-pane');
		slot.head = el('div', 'ch-pane-head');
		slot.code = el('div', 'ch-code');
		slot.code.tabIndex = 0;
		pane.append(slot.head, slot.code);
		body.append(slot.list, pane);
		slot.git = el('div', 'ch-git');
		// The message box lives here for good: rebuilding it on every refresh would drop the caret, the selection and focus.
		slot.gitTop = el('div', 'ch-git-top');
		const box = document.createElement('textarea');
		box.className = 'ch-msg hidden';
		box.rows = 3;
		box.setAttribute('aria-label', 'Commit message');
		box.addEventListener('input', () => { message = box.value; if (commitBtn) { commitBtn.disabled = !canCommit(); } });
		slot.msg = box;
		slot.gitBottom = el('div', 'ch-git-bottom');
		slot.git.append(slot.gitTop, box, slot.gitBottom);
		root.append(tabs, body, slot.git);
		window.addEventListener('resize', () => {
			const now = window.innerWidth >= 1000;
			if (now !== wide) { wide = now; if (viewShowing) { renderTabs(); } }
		});
	}

	function render() {
		canWrite = !!(st && st.isRepo) && trusted;
		renderTabs();
		if (!st || !st.isRepo) {
			renderNoRepo();
			return;
		}
		slot.list.classList.toggle('ch-tree', tab === 'files');
		if (tab === 'files') {
			renderTree();
			renderFileHead();
			slot.git.classList.add('hidden');
			return;
		}
		slot.git.classList.remove('hidden');
		renderList();
		renderHead();
		renderGit();
		void loadView();
	}

	/** @param {string} key */
	function setTab(key) {
		if (tab === key) { return; }
		tab = key;
		// The other tab's code must not linger in the pane while this one loads.
		drawSeq++;
		lastView = null;
		slot.code.textContent = '';
		if (key === 'files') {
			if (!tree) { void loadTree(); }
			if (treeSel) { void openTreeFile(treeSel); }
		}
		render();
	}

	function renderTabs() {
		const t = slot.tabs;
		const hadFocus = t.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement.dataset.tab || '' : '';
		t.textContent = '';
		const list = el('div', 'ch-tablist');
		list.setAttribute('role', 'tablist');
		list.setAttribute('aria-label', 'Project');
		const keys = ['changes', 'files'];
		const add = (key, label, count) => {
			const b = el('button', 'ch-tab' + (tab === key ? ' on' : ''), label);
			b.type = 'button';
			b.id = 'ch-tab-' + key;
			b.dataset.tab = key;
			b.setAttribute('role', 'tab');
			b.setAttribute('aria-selected', String(tab === key));
			b.setAttribute('aria-controls', 'ch-panel');
			b.tabIndex = tab === key ? 0 : -1;
			if (count) { b.append(el('span', 'ch-pill', String(count))); }
			b.addEventListener('click', () => setTab(key));
			b.addEventListener('keydown', e => {
				const i = keys.indexOf(key);
				let to = -1;
				if (e.key === 'ArrowRight') { to = (i + 1) % keys.length; }
				else if (e.key === 'ArrowLeft') { to = (i + keys.length - 1) % keys.length; }
				else if (e.key === 'Home') { to = 0; }
				else if (e.key === 'End') { to = keys.length - 1; }
				if (to < 0) { return; }
				e.preventDefault();
				setTab(keys[to]);
				const next = slot.tabs.querySelector('[data-tab="' + keys[to] + '"]');
				if (next instanceof HTMLElement) { next.focus(); }
			});
			list.append(b);
		};
		add('changes', 'Changes', fileTotal());
		add('files', 'Files', 0);
		t.append(list);
		slot.body.setAttribute('aria-labelledby', 'ch-tab-' + tab);
		t.append(el('span', 'ch-spacer'));
		if (wide) {
			const dock = button(docked ? 'Undock' : 'Dock beside chat', 'ch-link', () => window.dispatchEvent(new CustomEvent('changes-dock')));
			dock.classList.add('ch-dock');
			t.append(dock);
		}
		if (st && st.isRepo) {
			const sync = !st.branch ? 'detached HEAD' : !st.upstream ? 'not published' : st.ahead || st.behind ? `${st.ahead} ahead, ${st.behind} behind` : 'in sync with origin';
			const b = el('span', 'ch-branch', st.branch || 'detached');
			b.title = st.branch || 'detached';
			const text = sync + (st.stashes ? `, ${st.stashes} stash${st.stashes === 1 ? '' : 'es'}` : '');
			const s = el('span', 'ch-sync', text);
			s.title = text;
			t.append(b, s);
		}
		if (hadFocus) {
			const n = t.querySelector('[data-tab="' + hadFocus + '"]');
			if (n instanceof HTMLElement) { n.focus({ preventScroll: true }); }
		}
	}

	function renderNoRepo() {
		slot.git.classList.add('hidden');
		slot.list.textContent = '';
		slot.head.textContent = '';
		slot.code.textContent = '';
		lastView = null;
		const box = el('div', 'ch-empty');
		let title = 'No git here';
		let text = 'This folder is not a git repository. You can still read its files; initialising one is left to you.';
		if (fatal && !(st && st.gitMissing)) { title = 'Cannot read the project'; text = fatal; }
		if (st && st.gitMissing) { title = 'Git is missing'; text = 'Install git and restart Stormcoder to use this view.'; }
		const noFolder = !!fatal && /project folder/i.test(fatal) && !(st && st.gitMissing);
		if (noFolder) { title = 'No project open'; text = 'Open a project folder to see its changes and files.'; }
		box.append(el('strong', '', title), el('span', '', text));
		if (noFolder) { box.append(button('Open folder…', 'ch-open', () => { void api.command('app.openFolder'); })); }
		slot.list.append(box);
		if (tab === 'files' || (st && !st.isRepo && !st.gitMissing)) {
			if (!tree) { void loadTree(); }
			if (tab === 'files') { renderTree(); }
		}
	}

	/** Runs `fn`, which rebuilds the list, and puts keyboard focus back on the same row or box. @param {() => void} fn */
	function keepFocus(fn) {
		const a = document.activeElement;
		let nav = '';
		let chk = '';
		if (a instanceof HTMLElement && slot.list.contains(a)) { nav = a.dataset.nav || ''; chk = a.dataset.chk || ''; }
		fn();
		if (!nav && !chk) { return; }
		const all = Array.from(slot.list.querySelectorAll('[data-nav], [data-chk]'));
		const hit = all.find(n => n instanceof HTMLElement && (nav ? n.dataset.nav === nav : n.dataset.chk === chk));
		if (hit instanceof HTMLElement) { hit.focus({ preventScroll: true }); }
	}

	/** Arrow keys move between the list's rows; Home and End jump. @param {KeyboardEvent} e */
	function onListKey(e) {
		const t = e.target;
		if (!(t instanceof HTMLElement) || !t.dataset.nav) { return; }
		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') { return; }
		const items = Array.from(slot.list.querySelectorAll('[data-nav]'));
		const i = items.indexOf(t);
		const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : e.key === 'ArrowDown' ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
		e.preventDefault();
		if (items[to] instanceof HTMLElement) { items[to].focus(); }
	}

	/** @param {string} title @param {any[]} files @param {string} area @param {string} action @param {() => void} onAll @param {string} [extra] @param {() => void} [onExtra] */
	function group(title, files, area, action, onAll, extra, onExtra) {
		const head = el('div', 'ch-group');
		head.append(el('span', '', `${title} (${files.length})`));
		if (canWrite && (action || extra)) {
			const links = el('span', 'ch-links');
			if (extra && onExtra) { links.append(button(extra, 'ch-link ch-link-danger', onExtra)); }
			if (action) { links.append(button(action, 'ch-link', onAll)); }
			head.append(links);
		}
		slot.list.append(head);
		for (const f of files) { slot.list.append(row(f, area)); }
	}

	/** @param {any} f @param {string} area */
	function row(f, area) {
		const on = !stashSel && sel && sel.path === f.path && sel.area === area;
		const r = el('div', 'ch-row' + (on ? ' on' : ''));
		r.dataset.path = f.path;
		if (area !== 'conflict') {
			const box = document.createElement('input');
			box.type = 'checkbox';
			box.className = 'ch-check';
			box.checked = area === 'staged';
			box.disabled = !canWrite || !!busy;
			box.dataset.chk = f.path;
			box.setAttribute('aria-label', (area === 'staged' ? 'Unstage ' : 'Stage ') + f.path);
			box.addEventListener('click', e => { e.stopPropagation(); void act(area === 'staged' ? 'unstage' : 'stage', [area === 'staged' ? unstagePaths(f) : [f.path]]); });
			r.append(box);
		}
		// The checkbox is its own control; the rest of the row is one button, so no control sits inside another.
		const btn = el('button', 'ch-rowbtn');
		btn.type = 'button';
		btn.dataset.nav = area + ':' + f.path;
		btn.append(el('span', 'ch-st ch-st-' + f.status, f.status));
		const name = el('span', 'ch-name', baseName(f.path));
		name.title = f.path;
		btn.append(name);
		if (isAgent(f.path)) { btn.append(el('span', 'ch-tag', 'agent')); }
		if (f.conflict) {
			btn.append(el('span', 'ch-count ch-del', 'conflict'));
		} else {
			// Each group counts its own side: a file staged and edited again shows two different numbers.
			const added = area === 'staged' ? f.stagedAdded : f.unstagedAdded;
			const removed = area === 'staged' ? f.stagedRemoved : f.unstagedRemoved;
			if (added) { btn.append(el('span', 'ch-count ch-add', '+' + added)); }
			if (removed) { btn.append(el('span', 'ch-count ch-del', '−' + removed)); }
		}
		r.append(btn);
		const select = () => { sel = { path: f.path, area: area }; stashSel = ''; stashSha = ''; mode = 'diff'; render(); };
		r.addEventListener('click', select);
		return r;
	}

	/**
	 * Rebuilds the list, sliding each row that survived from where it was to where it now is, so
	 * staging a file visibly travels between "Not staged" and "Staged" instead of snapping. A
	 * long list is rebuilt without the slide: measuring and animating thousands of rows costs more
	 * than the effect is worth.
	 */
	function renderList() {
		const animate = !!st && st.files.length <= ANIMATE_CAP;
		/** @type {Map<string, number>} */
		const before = new Map();
		if (animate) {
			for (const r of slot.list.querySelectorAll('.ch-row[data-path]')) {
				before.set(/** @type {HTMLElement} */ (r).dataset.path || '', r.getBoundingClientRect().top);
			}
		}
		// The list is the scroll container; rebuilding it would otherwise snap it back to the top, so
		// staging a file far down the list threw the view away.
		const scrolled = slot.list.scrollTop;
		keepFocus(buildList);
		slot.list.scrollTop = scrolled;
		if (!before.size) { return; }
		const ms = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--t-ui')) || 240;
		for (const r of slot.list.querySelectorAll('.ch-row[data-path]')) {
			const row = /** @type {HTMLElement} */ (r);
			const from = before.get(row.dataset.path || '');
			if (from === undefined || typeof row.animate !== 'function') { continue; }
			const dy = from - row.getBoundingClientRect().top;
			if (Math.abs(dy) < 2) { continue; }
			row.classList.add('ch-moved');
			row.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: Math.max(ms, 1) * 1.6, easing: 'cubic-bezier(.16, 1, .3, 1)' });
			setTimeout(() => row.classList.remove('ch-moved'), ms * 4);
		}
	}

	function buildList() {
		slot.list.textContent = '';
		const files = st.files;
		const conflicts = files.filter(f => f.conflict);
		const staged = files.filter(f => f.staged);
		const unstaged = files.filter(f => f.unstaged && !f.conflict);
		if (!files.length) {
			const box = el('div', 'ch-empty');
			box.append(el('strong', '', 'Working tree clean'), el('span', '', st.unpushed.length ? 'Nothing to stage. Your commit is local until you push it.' : 'Nothing has changed since the last commit.'));
			slot.list.append(box);
		}
		if (conflicts.length) { group('Conflicts', conflicts, 'conflict', '', () => { /* none */ }); }
		if (staged.length) { group('Staged', staged, 'staged', 'Unstage all', () => void act('unstage', [staged.flatMap(unstagePaths)])); }
		if (unstaged.length) { group('Not staged', unstaged, 'unstaged', 'Stage all', () => void act('stage', [unstaged.map(f => f.path)]), 'Discard all', () => askDiscard(unstaged)); }
		if (st.moreFiles) {
			slot.list.append(el('div', 'ch-note', `${st.moreFiles}${st.moreFilesApprox ? '+' : ''} more file${st.moreFiles === 1 ? '' : 's'} not listed. Add build output to .gitignore.`));
		}
		if (st.unpushed.length) {
			const head = el('div', 'ch-group');
			head.append(el('span', '', `Not pushed (${st.unpushed.length})`));
			slot.list.append(head);
			for (const c of st.unpushed) {
				const r = el('div', 'ch-commit');
				r.append(el('code', '', c.hash), el('span', '', c.subject));
				slot.list.append(r);
			}
		}
		if (st.stashList.length) {
			const head = el('div', 'ch-group');
			head.append(el('span', '', `Stashes (${st.stashList.length})`));
			slot.list.append(head);
			for (const entry of st.stashList) { slot.list.append(stashRow(entry)); }
		}
	}

	/** @param {any} entry */
	function stashRow(entry) {
		const r = el('div', 'ch-row' + (stashSel === entry.ref ? ' on' : ''));
		r.tabIndex = 0;
		r.setAttribute('role', 'button');
		r.dataset.nav = 'stash:' + entry.ref;
		const name = el('span', 'ch-name', entry.message || entry.ref);
		name.title = entry.ref;
		r.append(name, el('span', 'ch-when', entry.when));
		const open = () => { stashSel = entry.ref; stashSha = entry.sha || ''; render(); };
		r.addEventListener('click', open);
		r.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
		return r;
	}

	function renderHead() {
		slot.head.textContent = '';
		if (stashSel) {
			const entry = st.stashList.find(x => x.ref === stashSel);
			slot.head.append(el('code', 'ch-path', entry ? entry.message : stashSel), el('span', 'ch-spacer'));
			if (canWrite) {
				const off = running || !!busy;
				const tip = running ? 'Wait for the run to finish' : '';
				const mk = (label, cls, fn) => { const b = button(label, cls, fn, off); if (tip) { b.title = tip; } return b; };
				slot.head.append(
					mk('Apply', 'ch-link', () => void act('stashApply', [stashTok(stashSel)])),
					mk('Pop', 'ch-link', () => void act('stashPop', [stashTok(stashSel)])),
					mk('Drop', 'ch-link ch-link-danger', () => askDropStash(stashSel)));
			}
			return;
		}
		if (!sel) { return; }
		const path = el('code', 'ch-path', sel.path);
		const seg = el('div', 'ch-seg');
		seg.setAttribute('role', 'group');
		seg.setAttribute('aria-label', 'View');
		for (const [key, label] of [['diff', 'Diff'], ['file', 'File']]) {
			const b = el('button', mode === key ? 'on' : '', label);
			b.type = 'button';
			b.setAttribute('aria-pressed', String(mode === key));
			b.addEventListener('click', () => { mode = key; renderHead(); void loadView(); });
			seg.append(b);
		}
		slot.head.append(path, el('span', 'ch-spacer'));
		const cur = fileFor(sel.path);
		if (canWrite && cur && sel.area === 'unstaged') { slot.head.append(button('Discard', 'ch-link ch-link-danger', () => askDiscard([cur]))); }
		slot.head.append(seg);
	}

	function renderFileHead() {
		slot.head.textContent = '';
		if (treeSel) { slot.head.append(el('code', 'ch-path', treeSel)); }
	}

	/**
	 * Draws the code pane for `key` from `value`, unless it already shows exactly that (a focus
	 * refresh found nothing new): then it is left alone, scroll position and all.
	 * @param {string} key @param {string} sig @param {(pane: HTMLElement, id: number) => void} draw
	 */
	function show(key, sig, draw) {
		const pane = slot.code;
		if (lastView && lastView.key === key && lastView.sig === sig) { return; }
		const sameFile = !!lastView && lastView.key === key;
		const top = sameFile ? pane.scrollTop : 0;
		lastView = { key, sig };
		const id = ++drawSeq;
		pane.textContent = '';
		draw(pane, id);
		if (top) { pane.scrollTop = top; }
	}

	/** Fills the code pane for the current selection. */
	async function loadView() {
		const token = ++viewToken;
		const pane = slot.code;
		if (stashSel) {
			const shown = await git('stashShow', stashTok(stashSel));
			if (token !== viewToken) { return; }
			const key = JSON.stringify(['stash', stashSha || stashSel]);
			if (!shown.ok) { show(key, 'err:' + shown.error, p => p.append(el('div', 'ch-empty', shown.error))); return; }
			show(key, JSON.stringify(shown.value), (p, id) => {
				if (!shown.value.files.length) { p.append(el('div', 'ch-empty', 'This stash holds no line changes.')); return; }
				/** @type {Array<() => Node>} */
				const items = [];
				for (const f of shown.value.files) {
					items.push(() => el('div', 'ch-filehead', f.path));
					if (f.binary) { items.push(() => el('div', 'ch-note', 'Binary file.')); continue; }
					for (const r of f.rows) {
						items.push(() => r.k === 'h' ? el('div', 'ch-hunk', r.t) : codeLine(r.k, r.o === undefined ? '' : String(r.o), r.n === undefined ? '' : String(r.n), r.t));
					}
				}
				drawChunked(p, id, items.length, i => items[i](), shown.value.truncated ? 'Showing the first part of a large stash.' : '');
			});
			return;
		}
		if (!sel) {
			show('none', '', p => p.append(el('div', 'ch-empty', 'Select a file to see what changed.')));
			return;
		}
		const f = fileFor(sel.path);
		const wantFile = mode === 'file';
		if (wantFile && f && f.status === 'D') {
			show('deleted', '', p => p.append(el('div', 'ch-empty', 'This file was deleted. Switch to Diff to see what it held.')));
			return;
		}
		// The selection can be dropped while git is answering (a refresh found the file gone,
		// or the view moved to another chat's folder), so it is read once, before the wait.
		const chosen = sel;
		const res = wantFile
			? await git('file', chosen.path)
			: await git('diff', chosen.path, chosen.area === 'staged' ? 'staged' : f && f.untracked ? 'untracked' : 'unstaged');
		if (token !== viewToken || sel !== chosen) { return; }
		const key = JSON.stringify([chosen.path, chosen.area, mode, canWrite]);
		if (!res.ok) { show(key, 'err:' + res.error, p => p.append(el('div', 'ch-empty', res.error))); return; }
		show(key, JSON.stringify(res.value), (p, id) => {
			if (wantFile) { drawText(p, id, res.value); } else { drawDiff(p, id, res.value, chosen.area, chosen.path); }
		});
	}

	/**
	 * Adds `total` nodes to the pane without stalling layout: the first few hundred at once, the
	 * rest as the browser has time. Past ROW_CAP it stops and offers the full list. A newer
	 * drawing (a different `id`) ends this one.
	 * @param {HTMLElement} pane @param {number} id @param {number} total @param {(i: number) => Node} build @param {string} [footer]
	 */
	function drawChunked(pane, id, total, build, footer) {
		let i = 0;
		let limit = Math.min(total, ROW_CAP);
		const idle = typeof window.requestIdleCallback === 'function' ? (fn) => window.requestIdleCallback(fn, { timeout: 200 }) : (fn) => setTimeout(fn, 16);
		const finish = () => {
			if (id !== drawSeq) { return; }
			if (limit < total) {
				const bar = el('div', 'ch-note');
				bar.append(`Showing the first ${limit} of ${total} lines. `);
				bar.append(button('Show full diff', 'ch-link', () => { bar.remove(); limit = total; step(NEXT_CHUNK); }));
				pane.append(bar);
			} else if (footer) {
				pane.append(el('div', 'ch-note', footer));
			}
		};
		/** @param {number} n */
		const step = (n) => {
			if (id !== drawSeq) { return; }
			const frag = document.createDocumentFragment();
			const end = Math.min(i + n, limit);
			for (; i < end; i++) { frag.append(build(i)); }
			pane.append(frag);
			if (i < limit) { idle(() => step(NEXT_CHUNK)); } else { finish(); }
		};
		step(FIRST_CHUNK);
	}

	/** @param {HTMLElement} pane @param {number} id @param {any} v */
	function drawText(pane, id, v) {
		if (v.binary) { pane.append(el('div', 'ch-empty', 'Binary file.')); return; }
		const lines = v.text.split('\n');
		if (lines.length && lines[lines.length - 1] === '') { lines.pop(); }
		drawChunked(pane, id, lines.length, i => codeLine('', String(i + 1), '', lines[i]), v.truncated ? 'Showing the first part of a large file.' : '');
	}

	/** @param {HTMLElement} pane @param {number} id @param {any} v @param {string} area @param {string} file */
	function drawDiff(pane, id, v, area, file) {
		if (v.binary) { pane.append(el('div', 'ch-empty', 'Binary file changed.')); return; }
		if (!v.rows.length) { pane.append(el('div', 'ch-empty', v.truncated ? 'The diff is too large to show.' : 'No line changes to show (mode change, or an empty file).')); return; }
		drawChunked(pane, id, v.rows.length, i => {
			const r = v.rows[i];
			if (r.k === 'h') {
				const h = el('div', 'ch-hunk');
				h.append(el('span', '', r.t));
				if (v.hunkable && canWrite && (area === 'staged' || area === 'unstaged')) {
					h.append(button(area === 'staged' ? 'Unstage hunk' : 'Stage hunk', 'ch-link', () => void act('stageHunk', [file, area, r.i, r.t])));
				}
				return h;
			}
			return codeLine(r.k, r.o === undefined ? '' : String(r.o), r.n === undefined ? '' : String(r.n), r.t);
		}, v.truncated ? 'Showing the first part of a large diff.' : '');
	}

	/** One code line; a very long one is cut with an expander so layout stays fast. @param {string} kind @param {string} o @param {string} n @param {string} text */
	function codeLine(kind, o, n, text) {
		const line = el('div', 'ch-ln' + (kind === 'a' ? ' ch-a' : kind === 'd' ? ' ch-d' : ''));
		const body = el('span', '', text.length > LINE_CAP ? text.slice(0, LINE_CAP) : text);
		if (text.length > LINE_CAP) {
			const more = el('button', 'ch-more', `… ${text.length - LINE_CAP} more characters`);
			more.type = 'button';
			more.addEventListener('click', () => { body.textContent = text; });
			body.append(more);
		}
		line.append(el('i', '', o), el('i', '', n), el('b', '', kind === 'a' ? '+' : kind === 'd' ? '−' : ''), body);
		return line;
	}

	// ------------------------------------------------------------------ files tab

	async function loadTree() {
		const res = await git('files');
		tree = res.ok ? res.value : { files: [], truncated: false };
		if (tab === 'files') { render(); }
	}

	function renderTree() {
		keepFocus(() => {
			slot.list.textContent = '';
			if (!tree) { slot.list.append(el('div', 'ch-empty', 'Reading the project…')); return; }
			const changed = new Map((st && st.isRepo ? st.files : []).map(f => [f.path, f.status]));
			const frag = document.createDocumentFragment();
			const seen = new Set();
			for (const p of tree.files) {
				const parts = p.split('/');
				let acc = '';
				for (let i = 0; i < parts.length - 1; i++) {
					acc += parts[i] + '/';
					if (!seen.has(acc)) { seen.add(acc); frag.append(treeRow(parts[i] + '/', i, '', true)); }
				}
				frag.append(treeRow(parts[parts.length - 1], parts.length - 1, p, false, changed.get(p)));
			}
			slot.list.append(frag);
			if (tree.truncated) { slot.list.append(el('div', 'ch-note', 'Showing the first part of a large project.')); }
		});
	}

	/** @param {string} label @param {number} depth @param {string} path @param {boolean} dir @param {string} [status] */
	function treeRow(label, depth, path, dir, status) {
		const r = el('div', 'ch-row ch-tree-row' + (dir ? ' ch-dir' : '') + (!dir && path === treeSel ? ' on' : ''));
		r.style.paddingLeft = (12 + depth * 14) + 'px';
		r.append(el('span', 'ch-name', label));
		if (status) { r.append(el('span', 'ch-st ch-st-' + status, status)); }
		if (!dir) {
			r.tabIndex = 0;
			r.setAttribute('role', 'button');
			r.dataset.nav = 'tree:' + path;
			const open = () => { void openTreeFile(path); };
			r.addEventListener('click', open);
			r.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
		}
		return r;
	}

	/** @param {string} path */
	async function openTreeFile(path) {
		treeSel = path;
		renderTree();
		renderFileHead();
		const token = ++viewToken;
		const res = await git('file', path);
		if (token !== viewToken || tab !== 'files') { return; }
		const id = ++drawSeq;
		lastView = null;
		slot.code.textContent = '';
		if (!res.ok) { slot.code.append(el('div', 'ch-empty', res.error)); return; }
		drawText(slot.code, id, res.value);
	}

	// ------------------------------------------------------------------ git bar

	/** What a running operation shows in the git bar. */
	function busyText() {
		if (busyNote) { return busyNote; }
		const labels = { commit: 'Committing…', push: 'Pushing…', pull: 'Pulling…', stash: 'Stashing…', stashApply: 'Applying stash…', stashPop: 'Restoring stash…', stashDrop: 'Dropping stash…', discard: 'Discarding…', stage: 'Staging…', unstage: 'Unstaging…', stageHunk: 'Updating hunk…', undoCommit: 'Undoing commit…', abortMerge: 'Aborting merge…' };
		return labels[busy] || 'Working…';
	}

	function renderGit() {
		const top = slot.gitTop;
		const bot = slot.gitBottom;
		const box = slot.msg;
		top.textContent = '';
		bot.textContent = '';
		const stagedCount = st.stagedTotal !== undefined ? st.stagedTotal : st.files.filter(f => f.staged).length;
		const hasConflict = st.files.some(f => f.conflict);

		if (!trusted) {
			box.classList.add('hidden');
			top.append(note('warn', 'Read-only', 'This folder is not trusted. You can view diffs only.'));
			return;
		}
		if (st.merging) {
			top.append(note('warn', 'Merge in progress', hasConflict ? 'Commit is disabled until the conflicts are resolved.' : 'Commit to finish the merge.'));
		}
		if (banner) {
			const n = note(banner.level, banner.text, banner.detail);
			if (banner.action) { n.append(button(banner.action.label, 'ch-link', banner.action.run)); }
			top.append(n);
			armBannerTimer();
		}

		if (confirm) {
			box.classList.add('hidden');
			const ask = confirm;
			const dlg = el('div', 'ch-confirm');
			dlg.setAttribute('role', 'alertdialog');
			dlg.setAttribute('aria-labelledby', 'ch-confirm-title');
			const title = el('strong', '', ask.title);
			title.id = 'ch-confirm-title';
			dlg.append(title);
			const kv = el('div', 'ch-kv');
			for (const [k, v] of ask.rows) { kv.append(el('i', '', k), el('span', '', v)); }
			dlg.append(kv);
			const row2 = el('div', 'ch-actions');
			const cancel = button('Cancel', '', () => { confirm = null; renderGit(); });
			row2.append(el('span', 'ch-spacer'), cancel, button(ask.label, ask.danger ? 'ch-danger' : 'btn-primary', () => { confirm = null; ask.run(); }));
			dlg.append(row2);
			dlg.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); confirm = null; renderGit(); } });
			top.append(dlg);
			if (!ask.focused) { ask.focused = true; cancel.focus(); }
			return;
		}

		const showBox = !!(stagedCount || message || drafting);
		box.classList.toggle('hidden', !showBox);
		if (showBox) {
			box.disabled = drafting;
			box.placeholder = drafting ? 'Reading the staged diff…' : 'Commit message (or press Generate)';
			if (box.value !== message) { box.value = message; }
		}

		const acts = el('div', 'ch-actions');
		const info = busy ? busyText() : stagedCount ? `${stagedCount} staged` : st.unpushed.length ? `${st.ahead || st.unpushed.length} ahead of ${st.upstream || 'origin'}` : '0 staged';
		const infoEl = el('span', 'ch-info', info);
		if (busy) { infoEl.setAttribute('role', 'status'); }
		acts.append(infoEl);
		if (busy === 'push' || busy === 'pull') {
			acts.append(button('Cancel', 'ch-link', () => { void git('cancelDraft'); }));
		}
		if (!drafting && st.files.length && !st.merging) {
			const stashBtn = button('Stash', 'ch-link', () => void act('stash', []), running || !!busy);
			if (running) { stashBtn.title = 'Wait for the run to finish'; }
			acts.append(stashBtn);
		}
		acts.append(el('span', 'ch-spacer'));
		if (drafting) {
			acts.append(button('Cancel', '', () => { void git('cancelDraft'); }));
		} else if (stagedCount) {
			acts.append(button(message.trim() ? 'Regenerate' : 'Generate', '', () => void draft(), !!busy));
		}
		commitBtn = button(stagedCount ? `Commit ${stagedCount}` : 'Commit', stagedCount || !st.unpushed.length ? 'btn-primary' : '', () => void doCommit());
		commitBtn.disabled = !canCommit();
		if (st.files.length) { acts.append(commitBtn); }
		if (!st.merging) {
			if (!st.upstream && st.branch) {
				acts.append(button('Publish branch', stagedCount ? '' : 'btn-primary', () => askPush(), !!busy));
			} else if (st.unpushed.length) {
				acts.append(button(`Push ${st.unpushed.length}`, stagedCount ? '' : 'btn-primary', () => askPush(), !!busy));
			}
		}
		bot.append(acts);

		const canPr = !!st.upstream && !st.unpushed.length && !!st.branch && !/^(main|master)$/.test(st.branch);
		if (st.canUndoCommit || st.merging || st.behind || canPr) {
			const p = el('div', 'ch-actions');
			if (st.canUndoCommit) { p.append(button('Undo commit', '', () => void act('undoCommit', []), !!busy)); }
			if (st.merging) { p.append(button('Abort merge', 'ch-danger', () => void act('abortMerge', []), !!busy)); }
			p.append(el('span', 'ch-spacer'));
			if (st.behind) { p.append(button('Pull', '', () => void act('pull', []), !!busy)); }
			if (canPr) { p.append(button('Open pull request', '', () => void openPR())); }
			bot.append(p);
		}
	}

	/** A banner is news, not state: it clears itself after a few seconds. */
	function armBannerTimer() {
		if (!banner || banner === timedBanner) { return; }
		timedBanner = banner;
		clearTimeout(bannerTimer);
		const shown = banner;
		bannerTimer = setTimeout(() => {
			if (banner === shown) { banner = null; if (viewShowing && st && st.isRepo && tab === 'changes') { renderGit(); } }
		}, shown.level === 'err' || shown.action ? 15000 : 6000);
	}

	/** Asks before a push or publish; the dialog names the target and says force is never used. */
	function askPush() {
		const target = st.upstream || (st.branch ? 'origin/' + st.branch : '');
		confirm = {
			kind: 'push',
			title: 'Push to origin?',
			rows: [['To', target], ['Sends', `${st.unpushed.length} commit${st.unpushed.length === 1 ? '' : 's'}`], ['Force', 'never']],
			label: st.upstream ? 'Confirm push' : 'Confirm publish',
			run: () => void doPush(),
		};
		renderGit();
	}

	/** Asks before throwing away working-tree changes, which cannot be taken back. @param {any[]} files */
	function askDiscard(files) {
		const names = files.map(f => f.path);
		confirm = {
			kind: 'discard',
			title: 'Discard changes?',
			rows: [['Files', names.length === 1 ? names[0] : `${names.length} files (${names.slice(0, 2).map(baseName).join(', ')}…)`], ['Effect', 'back to the staged or committed text; new files are deleted'], ['Undo', 'not possible']],
			label: 'Discard',
			danger: true,
			run: () => void act('discard', [names]),
		};
		renderGit();
	}

	/** Asks before a stash is deleted for good. The stash is named by commit, so a list that shifts meanwhile is refused. @param {string} ref */
	function askDropStash(ref) {
		const entry = st.stashList.find(x => x.ref === ref);
		const tok = stashTok(ref);
		confirm = {
			kind: 'drop',
			title: 'Drop this stash?',
			rows: [['Stash', entry ? entry.message : ref], ['Saved', entry ? entry.when : ''], ['Undo', 'not possible']],
			label: 'Drop stash',
			danger: true,
			run: () => void act('stashDrop', [tok]),
		};
		renderGit();
	}

	async function openPR() {
		const res = await git('prUrl');
		if (!res.ok) { banner = { level: 'err', text: res.error }; renderGit(); return; }
		window.open(res.value, '_blank', 'noopener');
	}

	/** @type {HTMLButtonElement | undefined} */
	let commitBtn;

	function canCommit() {
		if (!st || busy || drafting) { return false; }
		if (st.files.some(f => f.conflict)) { return false; }
		const staged = st.stagedTotal !== undefined ? st.stagedTotal > 0 : st.files.some(f => f.staged);
		return staged && message.trim().length > 0;
	}

	/** @param {string} level @param {string} text @param {string} [detail] */
	function note(level, text, detail) {
		const n = el('div', 'ch-note-box ch-' + level);
		n.setAttribute('role', level === 'err' ? 'alert' : 'status');
		n.append(el('b', '', text));
		if (detail) { n.append(el('span', '', detail)); }
		return n;
	}

	// ------------------------------------------------------------------ actions

	/** Runs a stage/unstage-style call, then re-reads the repository. @param {string} op @param {any[]} args */
	async function act(op, args) {
		if (busy) { return; }
		busy = op;
		busyNote = '';
		banner = null;
		if (st && st.isRepo && tab === 'changes') { renderGit(); }
		const res = await git(op, ...args);
		busy = '';
		if (!res.ok && res.error === 'Cancelled.') { banner = { level: 'inf', text: 'Cancelled.' }; }
		else if (!res.ok) { banner = { level: 'err', text: res.error.split('\n')[0], detail: res.error.split('\n').slice(1, 6).join('\n') }; }
		else if (op === 'undoCommit') { banner = { level: 'ok', text: 'Commit undone; its changes are staged again.' }; }
		else if (op === 'pull') { banner = { level: 'ok', text: 'Pulled the latest commits.' }; }
		else if (op === 'stash') { banner = { level: 'ok', text: 'Stashed your changes. Find them under Stashes.' }; }
		else if (op === 'stashApply') { banner = { level: 'ok', text: 'Stash applied. It is still on the list.' }; }
		else if (op === 'stashPop') { banner = { level: 'ok', text: 'Stash applied and removed from the list.' }; stashSel = ''; stashSha = ''; }
		else if (op === 'stashDrop') { banner = { level: 'ok', text: 'Stash dropped.' }; stashSel = ''; stashSha = ''; }
		else if (op === 'discard') { banner = { level: 'ok', text: 'Changes discarded.' }; }
		await refresh();
		if (!viewShowing) { return; }
		render();
	}

	async function draft() {
		drafting = true;
		banner = null;
		renderGit();
		const res = await git('draft');
		drafting = false;
		if (res.ok) { message = String(res.value); banner = { level: 'inf', text: 'Message written from the staged diff. Edit it before committing if you like.' }; }
		else if (res.error !== 'Cancelled.') { banner = { level: 'err', text: res.error }; }
		renderGit();
	}

	async function doCommit() {
		if (!canCommit()) { return; }
		busy = 'commit';
		busyNote = '';
		banner = null;
		renderGit();
		const res = await git('commit', message);
		busy = '';
		if (res.ok) {
			message = '';
			banner = { level: 'ok', text: 'Committed ' + res.value.hash };
		} else if (res.kind === 'identity') {
			banner = { level: 'err', text: 'Git needs your name and email', detail: 'Run git config user.name and git config user.email once, then commit.' };
		} else if (res.kind === 'hook') {
			banner = { level: 'err', text: 'Commit blocked by a git hook', detail: res.error.split('\n').slice(0, 8).join('\n') };
		} else {
			banner = { level: 'err', text: res.error.split('\n')[0], detail: res.error.split('\n').slice(1, 8).join('\n') };
		}
		await refresh();
		render();
	}

	async function doPush() {
		const publish = !st.upstream;
		busy = 'push';
		busyNote = (publish ? 'Publishing ' : 'Pushing to ') + (st.upstream || (st.branch ? 'origin/' + st.branch : 'origin')) + '…';
		banner = null;
		confirm = null;
		renderGit();
		const res = await git('push', publish);
		busy = '';
		busyNote = '';
		if (res.ok) {
			banner = { level: 'ok', text: 'Pushed to ' + res.value.target };
			if (st.branch && !/^(main|master)$/.test(st.branch)) { banner.action = { label: 'Open pull request', run: () => void openPR() }; }
		} else if (res.error === 'Cancelled.') {
			banner = { level: 'inf', text: 'Push cancelled.' };
		} else if (res.kind === 'rejected') {
			banner = { level: 'err', text: 'Push rejected', detail: 'The remote has commits you do not have. Pull first, then push again. Stormcoder never force pushes.' };
		} else if (res.kind === 'hook') {
			banner = { level: 'err', text: 'Push blocked by a git hook', detail: res.error.split('\n').slice(0, 8).join('\n') };
		} else {
			banner = { level: 'err', text: res.error.split('\n')[0], detail: res.error.split('\n').slice(1, 8).join('\n') };
		}
		await refresh();
		render();
	}

	// ------------------------------------------------------------------ public

	build();

	window.StormChanges = {
		refresh: refresh,
		/** Called when the view is shown or hidden; `files` are paths to select first. */
		show(files) {
			viewShowing = true;
			if (Array.isArray(files)) { for (const f of files) { agentFiles.add(String(f).replace(/ \(new\)$/, '')); } }
			void refresh().then(() => {
				if (Array.isArray(files) && st && st.isRepo) {
					const first = files.map(f => agentKey(String(f).replace(/ \(new\)$/, ''))).find(p => st.files.some(f => f.path === p));
					if (first) {
						const f = fileFor(first);
						sel = { path: first, area: f.unstaged ? 'unstaged' : 'staged' };
						tab = 'changes';
					}
				}
				render();
			});
			render();
		},
		hide() { viewShowing = false; },
		setRunning(value) { if (running !== value) { running = value; if (viewShowing && st && st.isRepo) { renderHead(); renderGit(); } } },
		setDocked(value) { docked = value; if (viewShowing) { renderTabs(); } },
		setTrusted(value) { if (trusted !== value) { trusted = value; if (viewShowing) { render(); } } },
		/** Remembers which files the agent touched so rows can say so. */
		noteAgentFiles(files) {
			for (const f of files || []) { agentFiles.add(String(f).replace(/ \(new\)$/, '')); }
			if (viewShowing) { render(); }
		},
		forget() { refreshSeq++; drawSeq++; lastView = null; tree = null; st = null; sel = null; message = ''; banner = null; stashSel = ''; stashSha = ''; agentFiles.clear(); },
	};
}());
