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
	/** How often the remote is asked for news while the view is open. */
	const FETCH_EVERY_MS = 5 * 60 * 1000;
	/** Operations that can take long and can be cancelled. */
	const CANCELLABLE = new Set(['commit', 'push', 'pull', 'fetch', 'continue']);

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
	/** @type {{ kind?: string, title: string, rows: string[][], label: string, danger?: boolean, run: () => void, extra?: { label: string, run: () => void }, focused?: boolean } | null} A question the git bar is asking before it does something it cannot take back. */
	let confirm = null;
	let docked = false;
	/** The stash open in the right-hand pane, as its ref, and the stash commit it was when opened. */
	let stashSel = '';
	let stashSha = '';
	/** A chat run is in flight; stashing then would pull files out from under the agent. */
	let running = false;
	/** The chat in front. Which files its agent changed, and which its last run did, are kept per chat. */
	let chatId = '';
	/** @type {Map<string, Set<string>>} Paths each chat's agent changed, as the chat reported them. */
	const agentFiles = new Map();
	/** @type {Map<string, Set<string>>} The same for each chat's last run alone. */
	const runFiles = new Map();
	/** 'run' lists only what this chat's last run changed. */
	let scope = 'all';
	/** @type {Map<string, string>} Commit messages being written, by folder: each checkout keeps its own. */
	const drafts = new Map();
	/** @type {Map<string, Array<{ path: string, line: number, old: boolean, text: string }>>} Comments on lines, by folder, until they are added to the chat. */
	const comments = new Map();
	/** A comment is being written; the diff under it is not redrawn until it is done. */
	let writing = false;
	/** @type {Map<string, number>} When each folder's remote was last asked, whether or not it answered. */
	const fetchTried = new Map();
	/** The merge message git prepared that was already offered in the box. */
	let offered = '';
	/** What the last drawing was made from, so a refresh that found nothing new leaves the buttons alone. */
	let drawn = '';
	let treeStale = false;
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
		// Names the control across redraws, whatever count its label carries.
		b.dataset.act = label.replace(/[\d\s]+$/, '');
		b.addEventListener('click', onClick);
		return b;
	}

	/**
	 * Calls a git command; failures resolve as { ok: false } rather than throwing. The folder on screen
	 * goes with it, and the host refuses the call when another chat's folder has become the active one.
	 * @param {string} op
	 * @param {...any} args
	 */
	async function git(op, ...args) {
		try {
			if (op === 'status' || op === 'cancelDraft') { return await api.command('git.' + op, ...args); }
			return await api.command('git.' + op, { folder: folderKey() }, ...args);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err), kind: 'failed' };
		}
	}

	/** The repository-relative form of a path the chat reported (relative to the opened folder). @param {string} p */
	function agentKey(p) { return st && st.prefix ? st.prefix + '/' + p : p; }
	/** The folder the view shows, as the host named it. */
	function folderKey() { return st && st.folder ? st.folder : ''; }
	/** Whether this chat's set of reported paths holds a repository path. @param {Map<string, Set<string>>} sets @param {string} p */
	function reported(sets, p) {
		const set = sets.get(chatId);
		return !!set && (set.has(p) || (!!st && !!st.prefix && p.startsWith(st.prefix + '/') && set.has(p.slice(st.prefix.length + 1))));
	}
	/** @param {string} p */
	function isAgent(p) { return reported(agentFiles, p); }
	/** @param {string} p */
	function inRun(p) { return reported(runFiles, p); }
	/** The files the list shows: all of them, or this chat's last run's. */
	function shownFiles() { return scope === 'run' ? st.files.filter(f => f.conflict || inRun(f.path)) : st.files; }
	/** @param {string[]} files */
	function cleanNames(files) { return files.map(f => String(f).replace(/ \(new\)$/, '')); }
	/** @param {any} f Whether ticking the row can do something. */
	function stageable(f) { return f.submodule !== 'inside'; }

	/** How long ago, in words. @param {number} ms */
	function ago(ms) {
		const min = Math.floor((Date.now() - ms) / 60000);
		if (min < 1) { return 'just now'; }
		if (min < 60) { return min + ' min ago'; }
		const h = Math.floor(min / 60);
		return h < 24 ? h + ' h ago' : Math.floor(h / 24) + ' d ago';
	}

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
		const before = folderKey();
		if (!res.ok) {
			st = null;
			fatal = res.error;
		} else {
			st = res.value;
			fatal = '';
			if (st.gitMissing) { fatal = 'Git is not installed or not on the PATH.'; }
		}
		if (before && folderKey() !== before) { moveFolder(before); }
		treeStale = true;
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
			if (scope === 'run' && !st.files.some(f => inRun(f.path))) { scope = 'all'; }
			const offer = st.merging && st.suggestedMessage ? folderKey() + st.suggestedMessage : '';
			if (!offer && offered && message && offered === folderKey() + message) { message = ''; offered = ''; drawn = ''; }
			if (offer && offered !== offer && !message) { message = st.suggestedMessage; offered = offer; drawn = ''; }
		}
		// Clicking into the docked view focuses the window, which refreshes: when nothing changed the
		// buttons must stay the ones the pointer went down on.
		if (viewShowing && signature() !== drawn) { render(); }
		else if (viewShowing && tab === 'changes' && st && st.isRepo) { void loadView(); }
		if (viewShowing && tab === 'files') { void loadTree(); }
		autoFetch();
	}

	/** Everything the list and the buttons are drawn from. */
	function signature() { return JSON.stringify([st, fatal, tab, sel, mode, stashSel, scope]); }

	/** The active chat works in another folder now: nothing asked or picked for the last one may carry over. @param {string} from */
	function moveFolder(from) {
		drafts.set(from, message);
		message = drafts.get(folderKey()) || '';
		sel = null;
		stashSel = ''; stashSha = '';
		confirm = null;
		banner = null;
		writing = false;
		scope = 'all';
		tree = null;
		treeSel = '';
		drawSeq++;
		viewToken++;
		lastView = null;
		slot.code.textContent = '';
	}

	/** Asks the remote for news now and then while the view is open, so "in sync" means something. Silent when it fails. */
	function autoFetch() {
		if (!viewShowing || !trusted || busy || !st || !st.isRepo || !st.upstream) { return; }
		const folder = folderKey();
		if (Date.now() - Math.max(st.fetchedAt || 0, fetchTried.get(folder) || 0) < FETCH_EVERY_MS) { return; }
		fetchTried.set(folder, Date.now());
		void git('fetch', true).then(res => { if (res.ok && folder === folderKey()) { void refresh(); } });
	}

	/** @param {any} f @param {string} area */
	function areaValid(f, area) {
		return area === 'staged' ? f.staged : area === 'conflict' ? f.conflict : !!(f.unstaged && !f.conflict);
	}

	function firstSelection() {
		if (!st) { return null; }
		const files = shownFiles();
		const c = files.find(f => f.conflict);
		if (c) { return { path: c.path, area: 'conflict' }; }
		const u = files.find(f => f.unstaged);
		if (u) { return { path: u.path, area: 'unstaged' }; }
		const s = files.find(f => f.staged);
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
		slot.notes = el('div', 'ch-notes hidden');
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
		root.append(tabs, body, slot.notes, slot.git);
		slot.code.addEventListener('mouseover', onCodeHover);
		slot.code.addEventListener('mouseleave', () => addNote.remove());
		slot.code.addEventListener('click', onCodeClick);
		window.addEventListener('resize', () => {
			const now = window.innerWidth >= 1000;
			if (now !== wide) { wide = now; if (viewShowing) { renderTabs(); } }
		});
	}

	function render() {
		canWrite = !!(st && st.isRepo) && trusted;
		drawn = signature();
		renderTabs();
		renderNotes();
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
			if (!tree || treeStale) { void loadTree(); }
			if (treeSel) { void openTreeFile(treeSel); }
			else { slot.code.append(el('div', 'ch-empty', 'Select a file to read it.')); }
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
			const published = !!st.upstream && !st.tracksOther;
			const counts = st.ahead || st.behind ? `${st.ahead} ahead, ${st.behind} behind` : 'in sync';
			const sync = !st.branch ? 'detached HEAD' : !published ? (noRemote() ? 'no remote' : 'not published') : counts + (st.fetchedAt ? `, checked ${ago(st.fetchedAt)}` : '');
			const b = el('span', 'ch-branch', st.branch || 'detached');
			b.title = st.branch || 'detached';
			const text = sync + (st.stashes ? `, ${st.stashes} stash${st.stashes === 1 ? '' : 'es'}` : '');
			const s = el('span', 'ch-sync', text);
			s.title = (st.upstream ? `Compared with ${st.upstream}. ` : '') + text;
			t.append(b, s);
			if (st.upstream && trusted) {
				const pull = button(st.behind ? `Pull ${st.behind}` : 'Fetch', 'ch-link ch-fetch', () => void act(st.behind ? 'pull' : 'fetch', []), !!busy);
				pull.title = st.behind ? `Bring in the new commits from ${st.upstream}` : `Ask ${st.upstream.split('/')[0]} for new commits`;
				t.append(pull);
			}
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
		if (st && st.problem) { title = 'Git will not read this repository'; text = st.problem.text; }
		const noFolder = !!fatal && /project folder/i.test(fatal) && !(st && st.gitMissing);
		if (noFolder) { title = 'No project open'; text = 'Open a project folder to see its changes and files.'; }
		box.append(el('strong', '', title), el('span', '', text));
		if (st && st.problem && st.problem.fix) {
			const fix = st.problem.fix;
			box.append(el('span', '', 'If you trust this folder, run this once in a terminal, then come back:'), el('code', 'ch-fix', fix), button('Copy command', 'ch-open', () => { void navigator.clipboard.writeText(fix); }));
		}
		if (noFolder) { box.append(button('Open folder…', 'ch-open', () => { void api.command('app.openFolder'); })); }
		slot.list.append(box);
		if (tab === 'files' || (st && !st.isRepo && !st.gitMissing && !st.problem)) {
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
		if (area !== 'conflict' && stageable(f)) {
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
		if (f.submodule) { const t = el('span', 'ch-tag ch-tag-plain', 'submodule'); t.title = 'A repository of its own. Commit its files there; here only the commit it is on can be staged.'; btn.append(t); }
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
		if (scope === 'run' || st.files.some(f => inRun(f.path))) { slot.list.append(scopeBar()); }
		const files = shownFiles();
		const conflicts = files.filter(f => f.conflict);
		const staged = files.filter(f => f.staged);
		const unstaged = files.filter(f => f.unstaged && !f.conflict);
		if (!st.files.length) {
			const box = el('div', 'ch-empty');
			box.append(el('strong', '', 'Working tree clean'), el('span', '', st.unpushed.length ? (noRemote() ? 'Nothing to stage.' : 'Nothing to stage. Your commit is local until you push it.') : 'Nothing has changed since the last commit.'));
			slot.list.append(box);
		}
		if (conflicts.length) { group('Conflicts', conflicts, 'conflict', '', () => { /* none */ }); }
		if (staged.length) { group('Staged', staged, 'staged', 'Unstage all', () => void act('unstage', [staged.flatMap(unstagePaths)])); }
		if (unstaged.length) {
			const can = unstaged.filter(stageable);
			group('Not staged', unstaged, 'unstaged', can.length ? 'Stage all' : '', () => void act('stage', [can.map(f => f.path)]), can.some(f => !f.submodule) ? 'Discard all' : '', () => askDiscard(can.filter(f => !f.submodule)));
		}
		const hidden = st.files.length - files.length;
		if (hidden) { slot.list.append(el('div', 'ch-note', `${hidden} other changed file${hidden === 1 ? '' : 's'} not from this run.`)); }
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

	/** "All" or "This run": whether the list holds every change or only what this chat's last run made. */
	function scopeBar() {
		const seg = el('div', 'ch-seg ch-scope');
		seg.setAttribute('role', 'group');
		seg.setAttribute('aria-label', 'Which changes');
		for (const [key, label] of [['all', 'All changes'], ['run', 'This run']]) {
			const b = el('button', scope === key ? 'on' : '', label);
			b.type = 'button';
			b.dataset.nav = 'scope:' + key;
			b.setAttribute('aria-pressed', String(scope === key));
			b.addEventListener('click', () => {
				if (scope === key) { return; }
				scope = key;
				if (sel && !shownFiles().some(f => f.path === sel.path)) { sel = firstSelection(); }
				render();
			});
			seg.append(b);
		}
		return seg;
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
		if (canWrite && cur && sel.area === 'conflict') {
			const file = sel.path;
			const mk = (label, title, fn) => { const b = button(label, 'ch-link', fn, !!busy); b.title = title; slot.head.append(b); };
			mk('Mark resolved', 'Accept the file as it is now', () => void markResolved(file, false));
			mk('Use current', 'Keep the version of the branch you are on', () => askSide(file, 'ours'));
			mk('Use incoming', 'Take the version being brought in', () => askSide(file, 'theirs'));
			mk('Ask the agent', 'Write a message asking the agent to resolve the conflicts', () => askAgent());
		}
		if (canWrite && cur && sel.area !== 'conflict') {
			const c = button('Comment', 'ch-link', () => commentHere(), false);
			c.title = 'Comment on the selected line, or the first change in view. You can also click a line number.';
			slot.head.append(c);
		}
		if (canWrite && cur && sel.area === 'unstaged' && !cur.submodule) { slot.head.append(button('Discard', 'ch-link ch-link-danger', () => askDiscard([cur]))); }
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
		// The comment being typed sits between the lines; the new text is drawn once it is done.
		if (sameFile && writing) { return; }
		writing = false;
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
			show('none', String(!!st.files.length), p => p.append(el('div', 'ch-empty', st.files.length ? 'Select a file to see what changed.' : 'Changes show up here as you or the agent edit files.')));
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
			: await git('diff', chosen.path, chosen.area === 'staged' ? 'staged' : chosen.area === 'conflict' ? 'conflict' : f && f.untracked ? 'untracked' : 'unstaged', chosen.area === 'staged' && f && f.from ? f.from : undefined);
		if (token !== viewToken || sel !== chosen) { return; }
		const key = JSON.stringify([chosen.path, chosen.area, mode, canWrite]);
		if (!res.ok) { if (res.kind === 'moved') { void refresh(); return; } show(key, 'err:' + res.error, p => p.append(el('div', 'ch-empty', res.error))); return; }
		show(key, JSON.stringify(res.value), (p, id) => {
			if (wantFile) { drawText(p, id, res.value, chosen.path); } else { drawDiff(p, id, res.value, chosen.area, chosen.path); }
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

	/** @param {HTMLElement} pane @param {number} id @param {any} v @param {string} file */
	function drawText(pane, id, v, file) {
		if (v.binary) { pane.append(el('div', 'ch-empty', 'Binary file.')); return; }
		const lines = v.text.split('\n');
		if (lines.length && lines[lines.length - 1] === '') { lines.pop(); }
		drawChunked(pane, id, lines.length, i => noted(codeLine('', String(i + 1), '', lines[i]), file, i + 1, false), v.truncated ? 'Showing the first part of a large file.' : '');
	}

	/** @param {HTMLElement} pane @param {number} id @param {any} v @param {string} area @param {string} file */
	function drawDiff(pane, id, v, area, file) {
		if (v.note) { pane.append(el('div', 'ch-note', v.note)); }
		if (v.binary) { pane.append(el('div', 'ch-empty', 'Binary file changed.')); return; }
		if (!v.rows.length && v.note) { return; }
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
			const old = r.k === 'd';
			return noted(codeLine(r.k, r.o === undefined ? '' : String(r.o), r.n === undefined ? '' : String(r.n), r.t), file, old ? r.o : r.n, old);
		}, v.truncated ? 'Showing the first part of a large diff.' : '');
	}

	/** How each kind of line is tinted: added, deleted, and in a conflict the marker lines and the two sides. */
	const KIND_CLASS = { a: ' ch-a', d: ' ch-d', m: ' ch-m', o: ' ch-o', t: ' ch-t' };

	/** One code line; a very long one is cut with an expander so layout stays fast. @param {string} kind @param {string} o @param {string} n @param {string} text */
	function codeLine(kind, o, n, text) {
		const line = el('div', 'ch-ln' + (KIND_CLASS[kind] || ''));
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

	// ------------------------------------------------------------------ comments on lines

	/** The one "add a comment" button; it moves to the line under the pointer. */
	const addNote = el('button', 'ch-add-note', '+');
	addNote.type = 'button';
	addNote.tabIndex = -1;
	addNote.setAttribute('aria-label', 'Comment on this line');

	function notesHere() { return comments.get(folderKey()) || []; }

	/** Tells a line which file and line it is, and puts the comments already made on it below it. @param {any} line @param {string} file @param {number | undefined} n @param {boolean} old */
	function noted(line, file, n, old) {
		if (!n || !file) { return line; }
		line.dataset.file = file;
		line.dataset.n = String(n);
		if (old) { line.dataset.old = '1'; }
		const mine = notesHere().filter(c => c.path === file && c.line === n && c.old === old);
		if (!mine.length) { return line; }
		const frag = document.createDocumentFragment();
		frag.append(line, ...mine.map(noteCard));
		return frag;
	}

	/** @param {any} c */
	function noteCard(c) {
		const card = el('div', 'ch-comment');
		card.append(el('span', '', c.text), button('Remove', 'ch-link', () => {
			comments.set(folderKey(), notesHere().filter(x => x !== c));
			card.remove();
			renderNotes();
		}));
		return card;
	}

	/** @param {MouseEvent} e */
	function onCodeHover(e) {
		const line = e.target instanceof HTMLElement ? e.target.closest('.ch-ln') : null;
		if (line instanceof HTMLElement && line.dataset.n && canWrite && addNote.parentElement !== line) { line.append(addNote); }
	}

	/** @param {MouseEvent} e */
	function onCodeClick(e) {
		const t = e.target;
		if (!(t instanceof HTMLElement) || !canWrite || (t !== addNote && t.tagName !== 'I')) { return; }
		const line = t.closest('.ch-ln');
		if (line instanceof HTMLElement && line.dataset.n) { openNote(line); }
	}

	/** Comments on the line the text selection is in, or else the first change in view. */
	function commentHere() {
		const at = window.getSelection()?.anchorNode;
		const picked = at && slot.code.contains(at) ? (at instanceof HTMLElement ? at : at.parentElement)?.closest('.ch-ln') : null;
		const top = slot.code.getBoundingClientRect().top;
		const lines = Array.from(slot.code.querySelectorAll('.ch-ln[data-n]'));
		const visible = lines.filter(l => l.getBoundingClientRect().bottom > top + 4);
		const line = picked instanceof HTMLElement && picked.dataset.n ? picked : visible.find(l => l.matches('.ch-a, .ch-d')) || visible[0];
		if (line instanceof HTMLElement) { openNote(line); }
	}

	/** Opens the box for a comment under a line. @param {HTMLElement} line */
	function openNote(line) {
		slot.code.querySelector('.ch-comment-edit')?.remove();
		addNote.remove();
		writing = true;
		const edit = el('div', 'ch-comment ch-comment-edit');
		const box = document.createElement('textarea');
		box.className = 'ch-msg';
		box.rows = 2;
		box.placeholder = 'What should change here?';
		box.setAttribute('aria-label', `Comment on ${line.dataset.file} line ${line.dataset.n}`);
		const close = () => {
			writing = false;
			edit.remove();
			slot.code.focus({ preventScroll: true });
			void loadView();
		};
		const save = () => {
			const text = box.value.trim();
			if (text) {
				const c = { path: String(line.dataset.file), line: Number(line.dataset.n), old: line.dataset.old === '1', text };
				comments.set(folderKey(), [...notesHere(), c]);
				edit.before(noteCard(c));
				renderNotes();
			}
			close();
		};
		box.addEventListener('keydown', e => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
			if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
		});
		const acts = el('div', 'ch-actions');
		acts.append(el('span', 'ch-spacer'), button('Cancel', '', close), button('Add comment', 'btn-primary', save));
		edit.append(box, acts);
		let after = line;
		while (after.nextElementSibling instanceof HTMLElement && after.nextElementSibling.classList.contains('ch-comment')) { after = after.nextElementSibling; }
		after.after(edit);
		edit.scrollIntoView({ block: 'nearest' });
		box.focus({ preventScroll: true });
	}

	/** The bar that hands the collected comments to the chat. */
	function renderNotes() {
		const list = st && st.isRepo ? notesHere() : [];
		slot.notes.classList.toggle('hidden', !list.length);
		slot.notes.textContent = '';
		if (!list.length) { return; }
		slot.notes.append(
			el('span', 'ch-info', `${list.length} comment${list.length === 1 ? '' : 's'}`), el('span', 'ch-spacer'),
			button('Clear', 'ch-link', () => { comments.delete(folderKey()); clearNotes(); }),
			button('Add to message', 'btn-primary', () => {
				const lines = [...list].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)
					.map(c => `- ${chatPath(c.path)}:${c.line}${c.old ? ' (removed line)' : ''}: ${c.text.replace(/\s*\n\s*/g, ' ')}`);
				comments.delete(folderKey());
				clearNotes();
				compose(`Please address these review comments:\n${lines.join('\n')}`);
			}));
	}

	/** Takes the comments off the pane once they are cleared or handed over. */
	function clearNotes() {
		for (const card of slot.code.querySelectorAll('.ch-comment:not(.ch-comment-edit)')) { card.remove(); }
		renderNotes();
	}

	/** A repository path as the chat's agent knows it: relative to the opened folder. @param {string} p */
	function chatPath(p) { return st && st.prefix && p.startsWith(st.prefix + '/') ? p.slice(st.prefix.length + 1) : p; }

	/** Puts text into the chat's message box for the user to read, finish and send. @param {string} text */
	function compose(text) { window.dispatchEvent(new CustomEvent('changes-compose', { detail: { text } })); }

	// ------------------------------------------------------------------ files tab

	async function loadTree() {
		const folder = folderKey();
		const res = await git('files');
		if (folder !== folderKey()) { return; }
		treeStale = false;
		const next = res.ok ? res.value : { files: [], truncated: false };
		const same = !!tree && JSON.stringify(tree) === JSON.stringify(next);
		tree = next;
		if (treeSel && res.ok && !tree.files.includes(treeSel) && !tree.truncated) { treeSel = ''; lastView = null; drawSeq++; slot.code.textContent = ''; }
		if (tab !== 'files' || !viewShowing) { return; }
		if (!same) {
			const top = slot.list.scrollTop;
			render();
			slot.list.scrollTop = top;
		}
		if (treeSel) { void readTreeFile(treeSel); }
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
		await readTreeFile(path);
	}

	/** Shows a file's text, leaving the pane alone when it already shows exactly that. @param {string} path */
	async function readTreeFile(path) {
		const token = ++viewToken;
		const res = await git('file', path);
		if (token !== viewToken || tab !== 'files') { return; }
		const key = JSON.stringify(['tree', path]);
		if (!res.ok) { show(key, 'err:' + res.error, p => p.append(el('div', 'ch-empty', res.error))); return; }
		show(key, JSON.stringify(res.value), (p, id) => drawText(p, id, res.value, path));
	}

	// ------------------------------------------------------------------ git bar

	const OPERATIONS = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };

	/** When the running operation began, so a long one can say how long it has been going. */
	let busySince = 0;
	/** @type {any} */
	let busyTimer = 0;

	/** Marks an operation as running, or (with '') as over. @param {string} op @param {string} [note] */
	function setBusyOp(op, note) {
		busy = op;
		busyNote = note || '';
		clearInterval(busyTimer);
		if (!op) { return; }
		busySince = Date.now();
		busyTimer = setInterval(() => {
			const at = slot.gitBottom.querySelector('.ch-info');
			if (at) { at.textContent = busyText(); }
		}, 1000);
	}

	/** The running operation in words, with its age once it is worth saying. */
	function busyText() {
		const s = Math.floor((Date.now() - busySince) / 1000);
		return busyWords() + (s < 5 ? '' : s < 60 ? ` ${s} s` : ` ${Math.floor(s / 60)} min ${s % 60} s`);
	}

	/** What a running operation shows in the git bar. */
	function busyWords() {
		if (busyNote) { return busyNote; }
		const labels = { commit: 'Committing…', push: 'Pushing…', pull: 'Pulling…', stash: 'Stashing…', stashApply: 'Applying stash…', stashPop: 'Restoring stash…', stashDrop: 'Dropping stash…', discard: 'Discarding…', stage: 'Staging…', unstage: 'Unstaging…', stageHunk: 'Updating hunk…', undoCommit: 'Undoing commit…', abort: 'Aborting…', continue: 'Continuing…', fetch: 'Asking the remote…', resolve: 'Resolving…', mergeBack: 'Merging into the project…' };
		return labels[busy] || 'Working…';
	}

	/** Draws the git bar, keeping keyboard focus on the control it was on. */
	function renderGit() {
		const a = document.activeElement;
		const act = a instanceof HTMLElement && slot.git.contains(a) ? a.dataset.act || '' : '';
		drawGit();
		if (!act || slot.git.contains(document.activeElement)) { return; }
		const again = Array.from(slot.git.querySelectorAll('[data-act]')).find(n => n instanceof HTMLElement && n.dataset.act === act);
		if (again instanceof HTMLElement) { again.focus({ preventScroll: true }); }
	}

	function drawGit() {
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
		if (st.operation) {
			const name = OPERATIONS[st.operation];
			top.append(note('warn', `${name} in progress`, hasConflict ? 'Resolve each file under Conflicts to go on.' : st.merging ? 'Commit to finish the merge.' : `Continue to finish the ${name.toLowerCase()}.`));
		} else if (hasConflict) {
			top.append(note('warn', 'Conflicts to resolve', 'Nothing can be committed until each file under Conflicts is resolved.'));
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
			row2.append(el('span', 'ch-spacer'), cancel);
			if (ask.extra) { const more = ask.extra; row2.append(button(more.label, '', () => { confirm = null; more.run(); })); }
			row2.append(button(ask.label, ask.danger ? 'ch-danger' : 'btn-primary', () => { confirm = null; ask.run(); }));
			dlg.append(row2);
			dlg.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); confirm = null; renderGit(); } });
			top.append(dlg);
			if (!ask.focused) { ask.focused = true; cancel.focus({ preventScroll: true }); }
			return;
		}

		const showBox = !!(stagedCount || message || drafting || st.merging);
		box.classList.toggle('hidden', !showBox);
		if (showBox) {
			box.disabled = drafting;
			box.placeholder = drafting ? 'Reading the staged diff…' : 'Commit message (or press Generate)';
			if (box.value !== message) { box.value = message; }
		}

		const acts = el('div', 'ch-actions');
		const info = busy ? busyText() : stagedCount ? `${stagedCount} staged` : !st.unpushed.length ? '0 staged' : st.upstream ? `${st.ahead || st.unpushed.length} ahead of ${st.upstream}` : commitCount(st.unpushed.length) + (noRemote() ? ', no remote set up' : ' not published');
		const infoEl = el('span', 'ch-info', info);
		if (busy) { infoEl.setAttribute('role', 'status'); }
		acts.append(infoEl);
		if (CANCELLABLE.has(busy)) {
			acts.append(button('Cancel', 'ch-link', () => { void git('cancelDraft'); }));
		}
		if (!drafting && st.files.length && !st.operation && !hasConflict) {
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
		if ((st.files.length || st.merging) && (!st.operation || st.merging)) { acts.append(commitBtn); }
		if (!st.operation) {
			if ((!st.upstream || st.tracksOther) && st.branch) {
				// Without a remote it only leads to git's explanation, so it is not the suggested step.
				acts.append(button('Publish branch', stagedCount || noRemote() ? '' : 'btn-primary', () => askPush(), !!busy));
			} else if (st.unpushed.length) {
				acts.append(button(`Push ${st.unpushed.length}`, stagedCount ? '' : 'btn-primary', () => askPush(), !!busy));
			}
		}
		bot.append(acts);

		const canPr = !!st.upstream && !st.tracksOther && !st.unpushed.length && !!st.branch && !/^(main|master)$/.test(st.branch);
		if (st.canUndoCommit || st.operation || st.behind || canPr || st.worktree) {
			const p = el('div', 'ch-actions');
			if (st.canUndoCommit) { p.append(button('Undo commit', '', () => void act('undoCommit', []), !!busy)); }
			if (st.operation) { p.append(button(`Abort ${OPERATIONS[st.operation].toLowerCase()}`, 'ch-danger', () => askAbort(), !!busy)); }
			p.append(el('span', 'ch-spacer'));
			if (st.behind && !st.operation) { p.append(button('Pull', '', () => void act('pull', []), !!busy)); }
			if (st.operation && !st.merging) { p.append(button('Continue', 'btn-primary', () => void act('continue', []), !!busy || hasConflict)); }
			if (st.worktree && !st.operation) {
				const m = button('Merge into project', '', () => void askMergeBack(), !!busy || running);
				m.title = running ? 'Wait for the run to finish' : 'Merge this chat\'s branch into the branch your project folder is on';
				p.append(m);
			}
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

	/** @param {number} n */
	function commitCount(n) { return `${n} commit${n === 1 ? '' : 's'}`; }

	/** The repository has nowhere to publish this branch to. */
	function noRemote() { return !!st.branch && !st.upstream && !st.pushTarget; }

	/** Where a push goes: the branch's upstream, or, when it has none of its own, where publishing would create it. */
	function pushTarget() { return st.upstream && !st.tracksOther ? st.upstream : st.pushTarget || (st.branch ? 'origin/' + st.branch : 'origin'); }

	/** Asks before a push or publish; the dialog names the target and says force is never used. */
	function askPush() {
		const publish = !st.upstream || st.tracksOther;
		const target = pushTarget();
		confirm = {
			kind: 'push',
			title: publish ? 'Publish this branch?' : `Push to ${target.split('/')[0]}?`,
			rows: [['To', target], ['Sends', commitCount(st.unpushed.length)], ['Force', 'never']],
			label: publish ? 'Confirm publish' : 'Confirm push',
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

	/** Asks before a merge or rebase is given up, because the conflicts resolved so far go with it. */
	function askAbort() {
		const name = OPERATIONS[st.operation].toLowerCase();
		confirm = {
			kind: 'abort',
			title: `Abort the ${name}?`,
			rows: [['Effect', `back to where you were before the ${name}`], ['Lost', 'conflicts you resolved since it started']],
			label: `Abort ${name}`,
			danger: true,
			run: () => void act('abort', []),
		};
		renderGit();
	}

	/** Asks before one side of a conflict replaces the file. @param {string} file @param {string} side */
	function askSide(file, side) {
		confirm = {
			kind: 'side',
			title: side === 'ours' ? 'Use the current version?' : 'Use the incoming version?',
			rows: [['File', file], ['Effect', `the whole file becomes the ${side === 'ours' ? 'current' : 'incoming'} version`], ['Lost', 'the other version, and edits made to this file while resolving']],
			label: side === 'ours' ? 'Use current' : 'Use incoming',
			danger: true,
			run: () => void act('resolve', [file, side]),
		};
		renderGit();
	}

	/** Accepts a conflicted file as it is; asks once more when git's markers are still in it. @param {string} file @param {boolean} force */
	async function markResolved(file, force) {
		const res = await act('resolve', [file, 'mark', force], true);
		if (!res || res.ok || res.kind !== 'markers') { return; }
		confirm = {
			kind: 'side',
			title: 'Conflict markers are still in this file',
			rows: [['File', file], ['Found', 'lines starting with <<<<<<< and >>>>>>>']],
			label: 'Mark resolved anyway',
			danger: true,
			run: () => void markResolved(file, true),
		};
		renderGit();
	}

	/** Writes the message that asks the agent to resolve every conflict; the user sends it. */
	function askAgent() {
		const files = st.files.filter(f => f.conflict).map(f => '- ' + chatPath(f.path));
		const what = st.operation ? `The ${OPERATIONS[st.operation].toLowerCase()} stopped on conflicts` : 'There are conflicts';
		compose(`${what} in:\n${files.join('\n')}\n\nResolve them: read both sides, keep what each was for, remove the conflict markers, and tell me what you chose. Do not commit.`);
	}

	/** Shows what merging this worktree chat's branch would bring into the project, and asks. */
	async function askMergeBack() {
		const folder = folderKey();
		const res = await git('mergeInfo');
		if (folder !== folderKey()) { return; }
		const info = res.value;
		if (!res.ok) { banner = failure(res); }
		else if (info.dirty) { banner = { level: 'warn', text: 'Commit this chat\'s changes first', detail: 'Only commits can be merged into the project.' }; }
		else if (!info.commits.length) { banner = { level: 'inf', text: `${info.into} already has everything from this chat.` }; }
		else {
			banner = null;
			confirm = {
				kind: 'merge',
				title: `Merge into ${info.into}?`,
				rows: [['From', info.branch], ['Into', `${info.into}, in your project folder`], ['Brings', `${info.commits.length} commit${info.commits.length === 1 ? '' : 's'}: ${info.commits.slice(0, 3).map(c => c.subject).join('; ')}${info.commits.length > 3 ? '…' : ''}`], ['On conflict', 'taken back, nothing changes']],
				label: 'Merge',
				run: () => void act('mergeBack', [info.into]),
			};
		}
		renderGit();
	}

	/** Both sides have commits: git needs to know how to join them. */
	function askPullHow() {
		confirm = {
			kind: 'pull',
			title: 'Both sides have new commits',
			rows: [['Merge', 'joins them with a merge commit'], ['Rebase', 'puts your commits on top of theirs, which rewrites yours']],
			label: 'Merge',
			extra: { label: 'Rebase', run: () => void act('pull', ['rebase']) },
			run: () => void act('pull', ['merge']),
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
		const staged = st.merging || (st.stagedTotal !== undefined ? st.stagedTotal > 0 : st.files.some(f => f.staged));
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

	/** A failed call as a banner: its first line, then a few more. @param {any} res */
	function failure(res) {
		if (res.error === 'Cancelled.') { return { level: 'inf', text: 'Cancelled.' }; }
		const lines = String(res.error).split('\n');
		return { level: 'err', text: lines[0], detail: lines.slice(1, 9).join('\n').trim() };
	}

	/** What a finished call says. @param {string} op @param {any} value */
	function success(op, value) {
		const said = { undoCommit: 'Commit undone; its changes are staged again.', pull: 'Pulled the latest commits.', stash: 'Stashed your changes. Find them under Stashes.', stashApply: 'Stash applied. It is still on the list.', stashPop: 'Stash applied and removed from the list.', stashDrop: 'Stash dropped.', discard: 'Changes discarded.', abort: 'Aborted. You are back where you were.', continue: 'Done.' };
		if (op === 'mergeBack') { return { level: 'ok', text: `Merged ${value.commits} commit${value.commits === 1 ? '' : 's'} into ${value.into}.` }; }
		if (op === 'fetch') { return { level: 'inf', text: st && st.behind ? `${st.behind} new commit${st.behind === 1 ? '' : 's'} to pull.` : 'No new commits.' }; }
		return said[op] ? { level: 'ok', text: said[op] } : null;
	}

	/**
	 * Runs a git call, then re-reads the repository. The answer is returned; with `quiet` a failure is
	 * the caller's to show.
	 * @param {string} op @param {any[]} args @param {boolean} [quiet]
	 */
	async function act(op, args, quiet) {
		if (busy) { return undefined; }
		const folder = folderKey();
		setBusyOp(op);
		banner = null;
		if (st && st.isRepo && tab === 'changes') { renderGit(); renderTabs(); }
		const res = await git(op, ...args);
		setBusyOp('');
		if (op === 'fetch') { fetchTried.set(folder, Date.now()); }
		if (res.ok && (op === 'stashPop' || op === 'stashDrop')) { stashSel = ''; stashSha = ''; }
		if (res.ok && op === 'undoCommit' && res.value && !message.trim() && folder === folderKey()) { message = res.value.message; }
		await refresh();
		const next = res.ok ? success(op, res.value) : quiet && res.kind !== 'moved' ? null : failure(res);
		// The answer belongs to the folder it was asked for; if another chat is in front now, say so.
		banner = next && folder !== folderKey() && res.kind !== 'moved' ? Object.assign(next, { text: 'In the other chat\'s folder: ' + next.text }) : next;
		if (res.kind === 'diverged' && folder === folderKey()) { banner = null; askPullHow(); }
		if (viewShowing) { render(); }
		return res;
	}

	async function draft() {
		const folder = folderKey();
		drafting = true;
		banner = null;
		renderGit();
		const res = await git('draft');
		drafting = false;
		if (folder !== folderKey()) {
			// Another chat's folder is on screen now: the message waits with the one it describes.
			if (res.ok) { drafts.set(folder, String(res.value)); }
			if (viewShowing && st && st.isRepo && tab === 'changes') { renderGit(); }
			return;
		}
		if (res.ok) { message = String(res.value); banner = { level: 'inf', text: 'Message written from the staged diff. Edit it before committing if you like.' }; }
		else if (res.error !== 'Cancelled.') { banner = { level: 'err', text: res.error }; }
		renderGit();
	}

	async function doCommit() {
		if (!canCommit()) { return; }
		const folder = folderKey();
		setBusyOp('commit');
		banner = null;
		renderGit();
		const res = await git('commit', message);
		setBusyOp('');
		/** @type {any} */
		let next;
		if (res.ok) {
			if (folder === folderKey()) { message = ''; } else { drafts.delete(folder); }
			next = { level: 'ok', text: 'Committed ' + res.value.hash };
		} else if (res.kind === 'identity') {
			next = { level: 'err', text: 'Git needs your name and email', detail: 'Run git config user.name and git config user.email once, then commit.' };
		} else if (res.kind === 'hook') {
			next = { level: 'err', text: 'Commit blocked by a git hook', detail: res.error.split('\n').slice(-12).join('\n') };
		} else {
			next = failure(res);
		}
		await refresh();
		banner = next;
		if (viewShowing) { render(); }
	}

	async function doPush() {
		const publish = !st.upstream || !!st.tracksOther;
		const target = pushTarget();
		setBusyOp('push', (publish ? 'Publishing ' : 'Pushing to ') + target + '…');
		banner = null;
		confirm = null;
		renderGit();
		const res = await git('push', publish);
		setBusyOp('');
		/** @type {any} */
		let next;
		if (res.ok) {
			next = { level: 'ok', text: 'Pushed to ' + res.value.target };
			if (st && st.branch && !/^(main|master)$/.test(st.branch)) { next.action = { label: 'Open pull request', run: () => void openPR() }; }
		} else if (res.error === 'Cancelled.') {
			next = { level: 'inf', text: 'Push cancelled.' };
		} else if (res.kind === 'rejected') {
			next = { level: 'err', text: 'Push rejected', detail: 'The remote has commits you do not have. Pull first, then push again. Stormcoder never force pushes.', action: { label: 'Pull', run: () => void act('pull', []) } };
		} else if (res.kind === 'hook') {
			next = { level: 'err', text: 'Push blocked by a git hook', detail: res.error.split('\n').slice(-12).join('\n') };
		} else {
			next = failure(res);
		}
		await refresh();
		banner = next;
		if (viewShowing) { render(); }
	}

	// ------------------------------------------------------------------ public

	build();

	window.StormChanges = {
		refresh: refresh,
		/** Called when the view is shown or hidden; `files` are paths to select first. */
		show(files) {
			viewShowing = true;
			drawn = '';
			if (Array.isArray(files)) {
				const names = cleanNames(files);
				agentFiles.set(chatId, new Set([...(agentFiles.get(chatId) || []), ...names]));
				// "Review changes" under a run: show that run's files.
				runFiles.set(chatId, new Set(names));
				scope = 'run';
			}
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
		/** The view is no longer on screen; a question left open must not be waiting when it returns. */
		hide() { viewShowing = false; confirm = null; },
		/** Another chat is in front. It may work in another folder, so what was asked is dropped and the folder read again. @param {string} id */
		setChat(id) {
			if (id === chatId) { return; }
			chatId = id;
			confirm = null;
			scope = 'all';
			drawn = '';
			if (viewShowing && st && st.isRepo) { render(); }
			void refresh();
		},
		setRunning(value) { if (running !== value) { running = value; if (viewShowing && st && st.isRepo) { renderHead(); renderGit(); } } },
		setDocked(value) { docked = value; if (viewShowing) { renderTabs(); } },
		setTrusted(value) { if (trusted !== value) { trusted = value; if (viewShowing) { render(); } } },
		/** Remembers which files a chat's agent touched in a run, so rows can say so and "This run" can list them. An empty list means the run was undone. @param {string[]} files @param {string} [id] */
		noteAgentFiles(files, id) {
			const key = id || chatId;
			const names = cleanNames(files || []);
			agentFiles.set(key, new Set([...(agentFiles.get(key) || []), ...names]));
			runFiles.set(key, new Set(names));
			if (viewShowing) { render(); }
		},
		forget() { refreshSeq++; drawSeq++; lastView = null; tree = null; st = null; sel = null; message = ''; banner = null; confirm = null; writing = false; scope = 'all'; treeSel = ''; drawn = ''; stashSel = ''; stashSha = ''; agentFiles.clear(); runFiles.clear(); drafts.clear(); comments.clear(); },
	};
}());
