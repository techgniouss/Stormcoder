/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as repo from '../src/git/repo';
import { USAGE_FILE, UsageLog, usageReport } from '../src/usage/usageLog';
import { voiceProvider } from '../src/voice/transcribe';
import { configureHost, HostEnvironment, quarantineFile, readJsonFileChecked, stripBom, UiEvent, ViewId, writeJsonFile } from './env';
import { attentionFor, AttentionKind, attentionLevel, AttentionThrottle } from './attention';
import { isPageId, MAX_PAGE_BYTES } from './pages';
import { RunTracker, StopReason } from './runs';
import { cancelProgress, commands, createContext, deliverToView, deliverUri, ExtensionContext, registeredCommands, reloadSettings, resetHost, runCommand, settingDefaults, workspace } from './vscode';
import COMMAND_LIST from './command-list.json';
import type { UpdateService } from './updater';

/** What the embedding process (Electron main, or the browser dev host) supplies. */
export interface ControllerOptions {
	appRoot: string;
	userDataDir: string;
	uriScheme: string;
	appVersion: string;
	platform: NodeJS.Platform;
	secureStorage: boolean;
	codec: Pick<HostEnvironment, 'encrypt' | 'decrypt'>;
	/** Delivers a message to the shell page. */
	send(channel: string, payload: unknown): void;
	openExternal(url: string): Promise<boolean>;
	/** Opens a file in the user's code editor at a line, or (`reveal`) shows it in the file manager. */
	openFile?(file: string, how: { line?: number; reveal?: boolean }): Promise<boolean>;
	readClipboard(): Promise<string>;
	writeClipboard(text: string): Promise<void>;
	/** Moves a path to the OS trash (used for `useTrash` deletes). */
	trashItem?(file: string): Promise<void>;
	pickFolder(): Promise<string | undefined>;
	pickFiles(opts: { title?: string; folders: boolean; files: boolean; many: boolean; defaultPath?: string }): Promise<string[] | undefined>;
	confirmTrust(folder: string): Promise<'trust' | 'readonly' | 'cancel'>;
	/**
	 * Asks whether to stop the `running` chats that are still working. Only called when there
	 * are some. Without it, nothing is asked.
	 */
	confirmStop?(running: number, reason: StopReason): Promise<boolean>;
	/** Holds the computer awake while true: chats are running, and `stormcoder.agent.keepAwake` allows it. */
	keepAwake?(on: boolean): void;
	showFatal(title: string, detail: string): void;
	/** The engine's `fetch`; see {@link HostEnvironment.fetch}. */
	fetch?: HostEnvironment['fetch'];
	onExternalActivity?(): void;
	/**
	 * A chat wants the user back: a run is waiting for an approval or an answer, or it finished.
	 * Only the kind and the chat's id are passed, never the message, so the embedder has
	 * nothing sensitive to show. The id is for {@link Controller.openChat} when the user
	 * clicks the notification.
	 */
	attention?(kind: AttentionKind, sessionId: string | undefined): void;
	/** App-level commands the shell can ask for (`app.quit`, `app.checkUpdates`, `app.openLogs`, `app.zoom`…). */
	appCommand?(id: string, args: unknown[]): void | Promise<void>;
	/** Keeps the app current from GitHub releases; its state is pushed to the shell as `app:update`. */
	updates?: UpdateService;
}

interface AppState {
	folder?: string;
	recent: string[];
	trusted: string[];
}

/** Reads the saved state, dropping whatever is not the shape it should be. A file that is not JSON is kept aside, as other state files are. */
function readAppState(file: string): AppState {
	const read = readJsonFileChecked<unknown>(file, {});
	const damaged = read.error !== undefined && !/\b(EBUSY|EACCES|EPERM|EMFILE|ENFILE|EIO|EAGAIN|EISDIR)\b/.test(read.error);
	if (damaged) {
		console.error(`app-state.json could not be read (${read.error}); ${quarantineFile(file) ? 'kept aside' : 'left in place'} and starting with an empty list of projects.`);
	}
	const raw = (typeof read.value === 'object' && read.value !== null ? read.value : {}) as Record<string, unknown>;
	const folders = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];
	return { folder: typeof raw.folder === 'string' && raw.folder ? raw.folder : undefined, recent: folders(raw.recent), trusted: folders(raw.trusted) };
}

/**
 * Whether two paths name the same folder, however they are spelled: a trailing slash, or
 * another case where the disk ignores case. Paths that differ in case are compared on the
 * disk itself, because this also decides whether a folder counts as trusted.
 */
function sameFolder(a: string, b: string): boolean {
	const [x, y] = [path.resolve(a), path.resolve(b)];
	if (x === y) {
		return true;
	}
	if (x.toLowerCase() !== y.toLowerCase()) {
		return false;
	}
	try {
		const [p, q] = [fs.statSync(x, { bigint: true }), fs.statSync(y, { bigint: true })];
		return p.ino !== 0n && p.ino === q.ino && p.dev === q.dev;
	} catch {
		return false;
	}
}

interface EngineModule {
	activate(context: ExtensionContext): void;
	deactivate(): void;
}

/**
 * Owns the lifecycle of the chat engine and the conversation between the engine and the
 * shell page: which folder is open, whether it is trusted, UI requests and their answers,
 * view HTML, and the small set of calls the shell may make.
 *
 * It knows nothing about Electron, so the same class runs under a test or the browser dev host.
 */
export class Controller {
	private readonly stateFile: string;
	private readonly state: AppState;
	private readonly viewHtml = new Map<ViewId, string>();
	private readonly pending = new Map<number, (value: unknown) => void>();
	private requestId = 0;
	/** One desktop notification per kind every five seconds, however many chats ask. */
	private readonly attentionThrottle = new AttentionThrottle(5000);
	private context: ExtensionContext | undefined;
	private chain: Promise<void> = Promise.resolve();
	private rendererReady = false;
	private readonly runs = new RunTracker();
	private awake = false;
	private runsTimer: NodeJS.Timeout | undefined;
	/** Set while the question about stopping runs is on screen, so a second one never joins it. */
	private asking = false;
	private readonly outbox: Array<{ channel: string; payload: unknown }> = [];
	/** Messages held for a shell that has not connected are capped so a missing page cannot grow memory without bound. */
	private static readonly OUTBOX_LIMIT = 500;

	constructor(private readonly opts: ControllerOptions, private readonly engine: EngineModule, private readonly prepareHtml: (html: string) => string) {
		this.stateFile = path.join(opts.userDataDir, 'app-state.json');
		this.state = readAppState(this.stateFile);
		if (this.state.folder && !fs.existsSync(this.state.folder)) {
			this.state.folder = undefined;
		}
		configureHost(this.environment());
		opts.updates?.onChange(state => this.toRenderer('app:update', state));
	}

	// ------------------------------------------------------------------ plumbing

	private toRenderer(channel: string, payload: unknown): void {
		if (this.rendererReady) {
			this.opts.send(channel, payload);
		} else {
			this.outbox.push({ channel, payload });
			if (this.outbox.length > Controller.OUTBOX_LIMIT) {
				this.outbox.splice(0, this.outbox.length - Controller.OUTBOX_LIMIT);
			}
		}
	}

	/** The shell page finished loading and has registered its listeners. */
	rendererIsReady(): void {
		this.rendererReady = true;
		this.opts.send('app:state', this.publicState());
		// A shell that connects (or reloads) after the engine started has missed every
		// `view:reload`; re-announce the views that exist instead of replaying stale ones.
		const queued = this.outbox.splice(0).filter(item => item.channel !== 'view:reload');
		for (const view of this.viewHtml.keys()) {
			this.opts.send('view:reload', { view });
		}
		for (const item of queued) {
			this.opts.send(item.channel, item.payload);
		}
	}

	/** The shell page went away (window closed or reloaded); hold messages until it returns. */
	rendererGone(): void {
		this.rendererReady = false;
		this.resolvePending();
	}

	/** Answers every outstanding UI request with "dismissed" so no engine call waits on a prompt nobody can see. */
	private resolvePending(): void {
		const waiting = [...this.pending.values()];
		this.pending.clear();
		for (const resolve of waiting) {
			resolve(undefined);
		}
	}

	/** Tells the embedder when a message bound for the chat view means a chat needs the user, or that a run began or ended. */
	private watchChat(message: unknown): void {
		// Every streamed token passes through here, so the cheap checks on the message come
		// first and the setting is read only for the few messages that could notify.
		const run = this.runs.see(message);
		if (run) {
			// Not at once: the engine clears its own record of the run around the same moment.
			this.scheduleRunCheck(100);
		}
		if (!this.opts.attention || !attentionFor(message, 'all')) {
			return;
		}
		const kind = attentionFor(message, attentionLevel(workspace.getConfiguration('stormcoder').get('notifications')), run?.durationMs);
		if (kind && this.attentionThrottle.allow(kind)) {
			const sessionId = (message as { sessionId?: unknown }).sessionId;
			this.opts.attention(kind, typeof sessionId === 'string' && sessionId ? sessionId : undefined);
		}
	}

	// ------------------------------------------------------------------ runs in flight

	/** How many chats have a run going, asked of the engine itself. */
	async runsInFlight(): Promise<number> {
		let count: unknown;
		try {
			count = await runCommand('stormcoder.runningChats');
		} catch {
			count = 0;
		}
		return typeof count === 'number' && count > 0 ? count : 0;
	}

	/** Counts the runs shortly, and keeps looking while there are any, to keep the computer awake for exactly as long. */
	private scheduleRunCheck(delayMs: number): void {
		if (!this.opts.keepAwake) {
			return;
		}
		clearTimeout(this.runsTimer);
		this.runsTimer = setTimeout(() => {
			void this.runsInFlight().then(count => {
				this.setAwake(count > 0 && workspace.getConfiguration('stormcoder').get('agent.keepAwake') !== 'off');
				if (count) {
					// A run whose end was missed must not keep the computer awake for good.
					this.scheduleRunCheck(30_000);
				}
			});
		}, delayMs);
		this.runsTimer.unref?.();
	}

	private setAwake(on: boolean): void {
		if (on !== this.awake) {
			this.awake = on;
			this.opts.keepAwake?.(on);
		}
	}

	/**
	 * Whether the app may go on with something that ends every run. Asks the user once when
	 * chats are still working, and not at all otherwise.
	 */
	async mayStopRuns(reason: StopReason): Promise<boolean> {
		if (!this.opts.confirmStop) {
			return true;
		}
		if (this.asking) {
			return false;
		}
		this.asking = true;
		try {
			const running = await this.runsInFlight();
			return running === 0 || await this.opts.confirmStop(running, reason);
		} finally {
			this.asking = false;
		}
	}

	private environment(): HostEnvironment {
		const self = this;
		return {
			appRoot: this.opts.appRoot,
			userDataDir: this.opts.userDataDir,
			get workspaceFolder() { return self.state.folder; },
			get workspaceTrusted() { return !!self.state.folder && self.state.trusted.includes(self.state.folder); },
			uriScheme: this.opts.uriScheme,
			appVersion: this.opts.appVersion,
			request: req => new Promise(resolve => {
				const id = ++this.requestId;
				this.pending.set(id, resolve);
				this.toRenderer('ui:request', { id, req });
			}),
			notify: (event: UiEvent) => this.toRenderer('ui:event', event),
			postToView: (view, message) => {
				this.toRenderer('view:message', { view, message });
				if (view === 'chat') {
					this.watchChat(message);
				}
			},
			setViewHtml: (view, html) => {
				this.viewHtml.set(view, this.prepareHtml(html));
				this.toRenderer('view:reload', { view });
			},
			openExternal: url => /^(https?:\/\/|mailto:)/i.test(url) ? this.opts.openExternal(url) : Promise.resolve(false),
			openFile: this.opts.openFile,
			readClipboard: this.opts.readClipboard,
			writeClipboard: this.opts.writeClipboard,
			trash: this.opts.trashItem,
			fetch: this.opts.fetch,
			...this.opts.codec,
		};
	}

	/** The HTML currently registered for a view, served by the asset protocol. */
	getViewHtml(view: string): string | undefined {
		return this.viewHtml.get(view as ViewId);
	}

	/**
	 * Brings a chat's tab to the front, as clicking the tab would: used when the user clicks
	 * the desktop notification that chat raised. An id the engine does not know is ignored
	 * there, so this can only ever switch between chats that exist.
	 */
	openChat(sessionId: string | undefined): void {
		if (typeof sessionId === 'string' && sessionId && sessionId.length <= 200) {
			deliverToView('chat', { type: 'switchSession', sessionId });
		}
	}

	/** Whether voice input is switched on, which is the only time the microphone may be granted. */
	voiceEnabled(): boolean {
		try {
			return voiceProvider(workspace.getConfiguration('stormcoder').get('voice.provider')) !== 'off';
		} catch {
			return false;
		}
	}

	/**
	 * The HTML of a page the agent showed in a chat, for the embedder to serve with
	 * `PAGE_HEADERS`. Only a well-formed page id reaches the engine, and an oversized or
	 * non-string answer is dropped.
	 */
	async getPageHtml(id: string): Promise<string | undefined> {
		if (!isPageId(id)) {
			return undefined;
		}
		let html: unknown;
		try {
			html = await runCommand('stormcoder.pageHtml', id);
		} catch {
			return undefined;
		}
		return typeof html === 'string' && Buffer.byteLength(html, 'utf8') <= MAX_PAGE_BYTES ? html : undefined;
	}

	private save(): void {
		writeJsonFile(this.stateFile, this.state);
	}

	publicState() {
		const registered = new Set(registeredCommands());
		return {
			folder: this.state.folder ?? null,
			recent: this.state.recent.filter(f => fs.existsSync(f)),
			trusted: !!this.state.folder && this.state.trusted.includes(this.state.folder),
			version: this.opts.appVersion,
			platform: this.opts.platform,
			secureStorage: this.opts.secureStorage,
			userDataDir: this.opts.userDataDir,
			commands: [...registered],
			commandList: COMMAND_LIST,
		};
	}

	// ------------------------------------------------------------------ engine lifecycle

	/** (Re)starts the engine against the current folder. Calls are serialized. */
	start(): Promise<void> {
		// A failed start must not reject the chain, or every later folder switch would be skipped too.
		this.chain = this.chain.then(() => this.startNow()).catch(err => {
			console.error('engine start failed', err);
			this.opts.showFatal('Stormcoder could not start', err instanceof Error ? (err.stack ?? err.message) : String(err));
		});
		return this.chain;
	}

	/** Deactivates the engine and disposes everything it registered (MCP servers, the remote relay, the gateway), once. */
	private teardownEngine(): void {
		const context = this.context;
		this.context = undefined;
		clearTimeout(this.runsTimer);
		this.runs.clear();
		this.setAwake(false);
		if (!context) {
			return;
		}
		try {
			this.engine.deactivate();
		} catch (err) {
			console.error('deactivate failed', err);
		}
		for (const d of context.subscriptions) {
			try {
				d.dispose();
			} catch (err) {
				console.error('dispose failed', err);
			}
		}
	}

	private startNow(): void {
		this.teardownEngine();
		// Prompts the old engine was waiting on can never be answered meaningfully now.
		this.resolvePending();
		resetHost();
		// Lets the engine ask for a restart (e.g. after the agent engine setting changes) without importing Electron.
		commands.registerCommand('stormcoder.app.relaunch', () => this.opts.appCommand?.('app.relaunch', []));
		this.viewHtml.clear();
		this.context = createContext();
		try {
			this.engine.activate(this.context);
		} catch (err) {
			console.error('activation failed', err);
			this.opts.showFatal('Stormcoder could not start', err instanceof Error ? (err.stack ?? err.message) : String(err));
		}
		this.toRenderer('app:state', this.publicState());
	}

	async shutdown(): Promise<void> {
		await this.chain;
		// Disposing the subscriptions too: without it, stdio MCP servers and the remote relay's child
		// processes outlived the app (they were only ever stopped when the folder changed).
		this.teardownEngine();
	}

	/**
	 * Stops the engine at once, without waiting for anything. For the moment the system is
	 * shutting down and gives the app no time.
	 */
	shutdownNow(): void {
		this.teardownEngine();
	}

	/**
	 * Starts the engine when the app opens: on `folder` when one was named on the command
	 * line, otherwise on the project that was open last.
	 */
	async launch(folder?: string): Promise<void> {
		const known = folder && this.state.trusted.find(f => sameFolder(f, folder));
		if (known && fs.existsSync(known)) {
			return this.enter(known);
		}
		await this.start();
		if (folder) {
			await this.openFolder(folder);
		}
	}

	async openFolder(folder?: string): Promise<void> {
		const picked = folder ?? await this.opts.pickFolder();
		if (!picked) {
			return;
		}
		if (!fs.existsSync(picked) || !fs.statSync(picked).isDirectory()) {
			this.opts.showFatal('Stormcoder', `${picked} is not a folder.`);
			return;
		}
		// One spelling per folder (a trailing slash, or `c:` for `C:`), or trust and history would not be found again.
		const target = [...this.state.trusted, ...this.state.recent].find(f => sameFolder(f, picked)) ?? path.resolve(picked);
		// With an engine on it: at the start the folder is only the one remembered from last time.
		const alreadyOpen = this.context !== undefined && this.state.folder !== undefined && sameFolder(this.state.folder, target);
		const trusted = this.state.trusted.includes(target);
		if (alreadyOpen && trusted) {
			return;
		}
		let trust = false;
		if (!trusted) {
			const answer = await this.opts.confirmTrust(target);
			// Opening read-only what is already open read-only changes nothing either.
			if (answer === 'cancel' || (answer === 'readonly' && alreadyOpen)) {
				return;
			}
			trust = answer === 'trust';
		}
		if (!await this.mayStopRuns('openFolder')) {
			return;
		}
		if (trust) {
			this.state.trusted.push(target);
		}
		await this.enter(target);
	}

	/** Makes `target` the open project. Every question has been answered by now. */
	private async enter(target: string): Promise<void> {
		this.state.folder = target;
		this.state.recent = [target, ...this.state.recent.filter(f => f !== target)].slice(0, 12);
		this.save();
		await this.start();
	}

	/**
	 * "New scratch chat": a chat with no project of the user's behind it. Creates an empty
	 * folder under the app's own data directory, named by date and time, and opens it as the
	 * project. It is trusted without asking, because the app made it and it is empty: there
	 * is no cloned content in it that could have been written to steer the agent. It is an
	 * ordinary folder afterwards (it appears under recent projects, and can be moved or
	 * opened like any other), and the agent stays confined to it like any project.
	 */
	async newScratch(): Promise<void> {
		if (!await this.mayStopRuns('scratch')) {
			return;
		}
		const pad = (n: number) => String(n).padStart(2, '0');
		const d = new Date();
		const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
		const root = path.join(this.opts.userDataDir, 'scratch');
		let dir = path.join(root, stamp);
		for (let n = 2; fs.existsSync(dir); n++) {
			dir = path.join(root, `${stamp}-${n}`);
		}
		fs.mkdirSync(dir, { recursive: true });
		if (!this.state.trusted.includes(dir)) {
			this.state.trusted.push(dir);
		}
		await this.enter(dir);
	}

	async closeFolder(): Promise<void> {
		if (!this.state.folder || !await this.mayStopRuns('closeFolder')) {
			return;
		}
		this.state.folder = undefined;
		this.save();
		await this.start();
	}

	recentFolders(): string[] {
		return this.state.recent.filter(f => fs.existsSync(f));
	}

	deliverDeepLink(url: string): void {
		deliverUri(url);
	}

	// ------------------------------------------------------------------ calls from the shell

	/** Resolves symlinks in the longest existing prefix of `file`, so a path that does not exist yet is still judged by where it would land. */
	private realPathLoose(file: string): string {
		let head = path.resolve(file);
		const tail: string[] = [];
		for (;;) {
			try {
				return path.join(fs.realpathSync(head), ...tail.reverse());
			} catch {
				const parent = path.dirname(head);
				if (parent === head) {
					return path.resolve(file);
				}
				tail.push(path.basename(head));
				head = parent;
			}
		}
	}

	/**
	 * The built-in editor may only touch the settings file, the MCP config files and skills of a trusted
	 * project, and (read-only) the logs. Never secrets, the encryption key or app state. Each
	 * allowed path must also resolve to itself after following symlinks, so a `.vscode` that links
	 * to `~/.ssh` cannot be used to escape.
	 */
	private isEditable(file: string, forWrite: boolean): boolean {
		const resolved = path.resolve(file);
		const allowed: Array<{ base: string; rel: string; prefix?: boolean }> = [{ base: this.opts.userDataDir, rel: 'settings.json' }];
		if (!forWrite) {
			allowed.push({ base: this.opts.userDataDir, rel: 'logs', prefix: true });
		}
		const folder = this.state.folder;
		if (folder && this.state.trusted.includes(folder)) {
			allowed.push(
				{ base: folder, rel: path.join('.stormcoder', 'mcp.json') },
				{ base: folder, rel: path.join('.openvs', 'mcp.json') },
				{ base: folder, rel: path.join('.vscode', 'mcp.json') },
				{ base: folder, rel: '.mcp.json' },
				{ base: folder, rel: path.join('.stormcoder', 'skills'), prefix: true },
				{ base: folder, rel: path.join('.openvs', 'skills'), prefix: true },
			);
		}
		return allowed.some(a => {
			const lexical = path.join(path.resolve(a.base), a.rel);
			const matches = resolved === lexical || (a.prefix === true && resolved.startsWith(lexical + path.sep));
			if (!matches) {
				return false;
			}
			const expected = path.join(this.realPathLoose(a.base), path.relative(path.resolve(a.base), resolved));
			return this.realPathLoose(resolved) === expected;
		});
	}

	/**
	 * The folder git calls apply to: the active chat's worktree when it has one, the project
	 * otherwise. The engine names the folder, so it is checked here: only a directory inside
	 * the app's own worktrees root is accepted in the project's place.
	 */
	private async gitFolder(project: string): Promise<string> {
		let named: unknown;
		try {
			named = await runCommand('stormcoder.activeFolder');
		} catch {
			return project;
		}
		if (typeof named !== 'string' || !named) {
			return project;
		}
		const root = path.resolve(this.opts.userDataDir, 'worktrees');
		const rel = path.relative(root, path.resolve(named));
		const inside = rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
		return inside ? path.resolve(named) : project;
	}

	/** Git calls that change something, or that make git talk to a server: they need a trusted folder. */
	private static readonly GIT_WRITES = new Set(['stage', 'unstage', 'stageHunk', 'discard', 'resolve', 'stash', 'stashApply', 'stashPop', 'stashDrop', 'commit', 'push', 'pull', 'fetch', 'undoCommit', 'abort', 'continue', 'mergeBack', 'draft']);
	/** Git calls that are not about one folder's contents, so they carry no folder. */
	private static readonly GIT_UNBOUND = new Set(['status', 'cancelDraft']);

	/**
	 * The Changes view's git calls. Reading needs an open folder; anything that changes the
	 * repository needs a trusted one. Every call but `status` carries, as its first argument,
	 * `{ folder }`: the folder the view was showing when the user pressed the button. It must
	 * still be the active one, because switching chats can switch the folder underneath the view and
	 * a Discard meant for one checkout must never land in another. Failures come back as
	 * `{ ok: false, kind, error }` so the view can show git's own words and choose what to offer next.
	 */
	private async gitCall(op: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; error: string; kind: string }> {
		const project = this.state.folder;
		const trusted = !!project && this.state.trusted.includes(project);
		const folder = project ? await this.gitFolder(project) : undefined;
		const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
		try {
			if (!project || !folder) {
				throw new repo.GitError('Open a project folder first.', 'failed');
			}
			let rest = args;
			if (!Controller.GIT_UNBOUND.has(op)) {
				const target = args[0] as { folder?: unknown } | undefined;
				if (typeof target !== 'object' || target === null || target.folder !== folder) {
					throw new repo.GitError('You switched to a chat that works in another folder. Nothing was changed.', 'moved');
				}
				rest = args.slice(1);
			}
			if (Controller.GIT_WRITES.has(op) && !trusted) {
				throw new repo.GitError('Trust this folder to change its git state.', 'failed');
			}
			return { ok: true, value: await this.gitRun(op, rest, folder, project, list) };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err), kind: err instanceof repo.GitError ? err.kind : 'failed' };
		}
	}

	/** Runs one git call that {@link gitCall} has let through, in `folder`. */
	private async gitRun(op: string, args: unknown[], folder: string, project: string, list: (v: unknown) => string[]): Promise<unknown> {
		switch (op) {
			// `folder` identifies what is shown and comes back with every later call; `worktree` says it is a chat's own checkout.
			case 'status': return { ...await repo.status(folder), folder, worktree: folder !== project };
			case 'diff': return repo.diff(folder, String(args[0]), args[1] === 'staged' || args[1] === 'untracked' || args[1] === 'conflict' ? args[1] : 'unstaged', typeof args[2] === 'string' ? args[2] : undefined);
			case 'file': return repo.fileText(folder, String(args[0]));
			case 'files': return repo.listFiles(folder);
			case 'stage': return repo.stage(folder, list(args[0]));
			case 'unstage': return repo.unstage(folder, list(args[0]));
			case 'stageHunk': return repo.stageHunk(folder, String(args[0]), args[1] === 'staged' ? 'staged' : 'unstaged', Number(args[2]), String(args[3]));
			case 'discard': return repo.discard(folder, list(args[0]));
			case 'resolve': {
				if (args[1] !== 'mark' && args[1] !== 'ours' && args[1] !== 'theirs') {
					throw new repo.GitError('Choose how to resolve the conflict.', 'failed');
				}
				return repo.resolveConflict(folder, String(args[0]), args[1], args[2] === true);
			}
			case 'stash': return repo.stash(folder);
			case 'stashShow': return repo.stashShow(folder, String(args[0]));
			case 'stashApply': return repo.stashRestore(folder, String(args[0]), false);
			case 'stashPop': return repo.stashRestore(folder, String(args[0]), true);
			case 'stashDrop': return repo.stashDrop(folder, String(args[0]));
			case 'prUrl': return repo.pullRequestUrl(folder);
			case 'commit': return repo.commit(folder, String(args[0] ?? ''));
			case 'push': return repo.push(folder, args[0] === true);
			case 'pull': return repo.pull(folder, args[0] === 'merge' || args[0] === 'rebase' ? args[0] : 'ff');
			case 'fetch': return repo.fetchUpstream(folder, args[0] === true);
			case 'undoCommit': return repo.undoCommit(folder);
			case 'continue': return repo.continueOperation(folder);
			case 'abort': return repo.abortOperation(folder);
			case 'mergeInfo':
			case 'mergeBack': {
				if (folder === project) {
					throw new repo.GitError('This chat works in the project folder itself, so there is nothing to merge.', 'nothing');
				}
				return op === 'mergeInfo' ? repo.worktreeMergeInfo(project, folder) : repo.mergeWorktree(project, folder, String(args[0] ?? ''));
			}
			case 'draft': return runCommand('stormcoder.git.draftMessage', folder);
			case 'cancelDraft': return runCommand('stormcoder.git.cancelDraft');
			default: throw new repo.GitError(`Unknown git call: ${op}`, 'failed');
		}
	}

	/** Dispatches one named call from the shell page. Unknown names are rejected. */
	async handleCall(name: string, args: unknown[]): Promise<unknown> {
		switch (name) {
			case 'ready': this.rendererIsReady(); return undefined;
			case 'sendToView': deliverToView(args[0] as ViewId, args[1]); return undefined;
			case 'respond': {
				const id = args[0] as number;
				this.pending.get(id)?.(args[1]);
				this.pending.delete(id);
				return undefined;
			}
			case 'command': {
				const id = String(args[0]);
				const rest = args.slice(1);
				if (id === 'app.openFolder') { return this.openFolder(rest[0] as string | undefined); }
				if (id === 'app.closeFolder') { return this.closeFolder(); }
				if (id === 'app.newScratch') { return this.newScratch(); }
				if (id === 'app.state') { return this.publicState(); }
				if (id === 'app.updateState') { return this.opts.updates?.state(); }
				if (id === 'app.checkUpdates' && this.opts.updates) { return this.opts.updates.check(true); }
				if (id === 'app.installUpdate' && this.opts.updates) {
					if (this.opts.updates.state().status !== 'ready' || !await this.mayStopRuns('update')) { return undefined; }
					return this.opts.updates.install();
				}
				if (id === 'app.openRelease') {
					const url = this.opts.updates?.state().releaseUrl;
					if (url && /^https:\/\/github\.com\//.test(url)) { await this.opts.openExternal(url); }
					return undefined;
				}
				if (id === 'app.cancelProgress') { cancelProgress(Number(rest[0])); return undefined; }
				if (id === 'app.settingsDefaults') { return settingDefaults(); }
				if (id === 'usage.read') {
					// The same file the engine appends to (`context.globalStorageUri`, see host/vscode.ts).
					return usageReport(new UsageLog(path.join(this.opts.userDataDir, 'storage', USAGE_FILE)));
				}
				if (id.startsWith('git.')) { return this.gitCall(id.slice(4), rest); }
				if (id.startsWith('app.')) { return this.opts.appCommand?.(id, rest); }
				return runCommand(id, ...rest);
			}
			case 'readFile': {
				const file = String(args[0]);
				if (!this.isEditable(file, false)) { throw new Error('That file cannot be edited here.'); }
				// A file that does not exist yet reads as empty; any other failure must reach the editor, or Save would overwrite the real file with nothing.
				return fs.promises.readFile(file, 'utf8').catch(err => {
					if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') { return ''; }
					throw err;
				});
			}
			case 'writeFile': {
				const file = String(args[0]);
				if (!this.isEditable(file, true)) { throw new Error('That file cannot be edited here.'); }
				const text = String(args[1]);
				const isSettings = path.resolve(file) === path.join(this.opts.userDataDir, 'settings.json');
				// Settings are validated before they replace the file: a typo must not wipe every setting on reload.
				if (isSettings || /^\.?mcp\.json$/.test(path.basename(file))) {
					let parsed: unknown;
					try {
						parsed = JSON.parse(stripBom(text));
					} catch (err) {
						throw new Error(`${path.basename(file)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
					}
					if (isSettings && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
						throw new Error('settings.json must contain a JSON object.');
					}
				}
				await fs.promises.mkdir(path.dirname(file), { recursive: true });
				// Write beside the file and rename over it, so a crash mid-write cannot leave a half-written settings or mcp.json.
				const tmp = `${file}.${process.pid}.tmp`;
				try {
					await fs.promises.writeFile(tmp, text, 'utf8');
					await fs.promises.rename(tmp, file);
				} catch (err) {
					await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
					throw err;
				}
				if (isSettings) {
					reloadSettings();
				}
				return undefined;
			}
			case 'openDialog': return this.opts.pickFiles(args[0] as Parameters<ControllerOptions['pickFiles']>[0]);
			default: throw new Error(`Unknown call: ${name}`);
		}
	}
}
