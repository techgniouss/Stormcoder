/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What a shell command changed in the open folder, so Undo can take it back.
 *
 * The file tools know what they wrote. A command (a formatter, a code generator, `rm`) does not
 * say, and Undo used to leave its changes behind. DeepSeek Harness lists a turn's changes by
 * snapshotting the tree with git; this uses the same trick for restoring, which needs two things
 * its version does not: exact bytes (its snapshots go through the project's line-ending rules,
 * so on Windows a restored file would come back with different ones) and never touching the
 * project's own repository.
 *
 * So the index and objects live in a private bare repository in the app's data folder, with every
 * content conversion switched off, and the project folder is only ever its work tree. It works
 * the same in a folder that is not a git repository. What it holds is scratch: the text needed
 * to undo is handed back in memory, and the store is deleted when the app closes.
 */

/** Files larger than this are not tracked. */
const MAX_FILE_BYTES = 2 * 1_048_576;
/** A command that changed more files than this (a branch switch, an install) is not undoable. */
const MAX_CHANGED_FILES = 400;
/** Most "before" text one command may add to the memory Undo holds. */
const MAX_BEFORE_BYTES = 40 * 1_048_576;
/** A first look at the folder that needs longer than this switches tracking off for it. */
const FIRST_SYNC_MS = 20_000;
/** The same for the two looks around each command, so a huge folder never slows every command. */
const SYNC_MS = 5_000;
const MAX_GIT_OUTPUT = 64 * 1_048_576;
/** A folder with more than this to copy is not tracked: the store would be a second copy of it on disk. */
const MAX_STORE_BYTES = 1_500_000_000;
/** Failures in a row after which a folder is given up on. One alone can be a file locked for a moment. */
const MAX_FAILURES = 3;
/** Clocks and file times are not read at the same instant; this much apart they count as the same. */
const TIME_SLACK_MS = 50;

/** Folders never looked into, on top of what the project ignores. */
const EXCLUDED_DIRS = [
	'node_modules', 'bower_components', '.hg', '.svn', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
	'.ruff_cache', '.tox', '.gradle', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit', 'Pods', 'DerivedData',
	'.terraform', '.stormcoder', '.openvs',
];

/** One file a command created, changed or deleted. */
export interface CommandChange {
	/** Path relative to the folder, with forward slashes. */
	readonly path: string;
	/** Bytes before the command; undefined when it created the file. */
	readonly before: Uint8Array | undefined;
	/** Fingerprint of what the command left; undefined when it deleted the file. */
	readonly after: string | undefined;
	/** Permission bits before the command, where the system has them. */
	readonly mode?: number;
}

/** What {@link CommandTracker.finish} found. */
export interface CommandChanges {
	readonly changes: readonly CommandChange[];
	/** Files that changed but cannot be put back, with the reason in {@link note}. */
	readonly untracked: number;
	readonly note?: string;
	/** What changed may not be this command's doing, or is git's to take back: nothing may be put down to it. */
	readonly unsure?: boolean;
	/** The folder holds git repositories of its own, which are never looked into. */
	readonly nested?: boolean;
}

/** Fingerprint used to tell whether a file is still what a command left. */
export function fingerprint(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

/** The same for a link, which is told by where it leads. */
export function linkFingerprint(target: string): string {
	return createHash('sha256').update('link\0').update(target).digest('hex');
}

/** Whether `rel` names something that must never be copied into the store (keys, `.env`). */
export type IsSecret = (rel: string) => boolean;

/** `p` without links or short names. The part that does not exist yet stays as it is. */
function realPath(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		const parent = path.dirname(p);
		return parent === p ? p : path.join(realPath(parent), path.basename(p));
	}
}

/** A folder that is too big or too slow to track, as opposed to a step that failed this once. */
class GiveUp extends Error { }

interface GitResult {
	readonly code: number;
	readonly stdout: Buffer;
}

/** A command being watched; pass it to {@link CommandTracker.finish}. */
export interface Watch {
	readonly root: string;
	readonly head: string | undefined;
	readonly owner: string;
	readonly startedAt: number;
	/** Another chat ran a command in the same folder meanwhile, so nothing can be attributed. */
	shared: boolean;
}

/** One folder's private repository. */
class Shadow {
	private ready: Promise<boolean> | undefined;
	/** Set once this folder proved too slow or git failed: its commands are simply not tracked. */
	disabled: string | undefined;
	/** Files left out (too large, links), with the size and time they had, so only a real change counts. */
	private readonly skipped = new Map<string, string>();
	/** Files that were ignored or private and only then became visible. Not copied, and not undone. */
	private readonly hidden = new Set<string>();
	/** Permission bits at the last look, which a private index does not keep in full. */
	private readonly modes = new Map<string, number>();
	/** Which file on disk each name stood for at the last look, so that one moved and changed at once is still known. */
	private readonly ids = new Map<string, string>();
	private nested = false;
	private failures = 0;
	private stored = 0;
	/** The project's top folder: its `.gitignore` files count even when only a part of it is open. */
	private top: string;

	constructor(private readonly root: string, private readonly dir: string, private readonly secretTest: () => IsSecret, private readonly appData: string | undefined) {
		this.top = root;
	}

	/** Creates the store and takes the first look. Safe to call any number of times. */
	prepare(): Promise<boolean> {
		return this.ready ??= this.create().catch(err => {
			this.giveUp(err);
			return false;
		});
	}

	/** Counts a failed look. The folder is given up on, and its store deleted, once trying again makes no sense. */
	failed(err: unknown): void {
		if (err instanceof GiveUp || ++this.failures >= MAX_FAILURES) {
			this.giveUp(err);
		}
	}

	private giveUp(err: unknown): void {
		this.disabled = err instanceof Error ? err.message : String(err);
		void fs.promises.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
	}

	private async create(): Promise<boolean> {
		await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
		const init = await runGit(['init', '--bare', '--quiet', this.dir], this.dir, cleanEnv(), FIRST_SYNC_MS);
		if (init.code !== 0) {
			throw new Error('git is not available');
		}
		await fs.promises.mkdir(path.join(this.dir, 'info'), { recursive: true });
		// Bytes in, bytes out: no line-ending, encoding or filter conversion, whatever the project says.
		// This file outranks every `.gitattributes` in the tree.
		await fs.promises.writeFile(path.join(this.dir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding -eol -diff -merge\n');
		await this.findTop();
		const own = await this.projectExcludes();
		await fs.promises.writeFile(path.join(this.dir, 'info', 'exclude'), `${EXCLUDED_DIRS.map(d => `${d}/`).join('\n')}\n${this.appDataExclude()}${own}`);
		await this.sync(FIRST_SYNC_MS);
		return true;
	}

	/** Finds the top of the project the folder is part of, unless that project ignores the folder. */
	private async findTop(): Promise<void> {
		const found = await this.project(['rev-parse', '--show-toplevel']);
		const top = found?.code === 0 ? found.stdout.toString('utf8').trim() : '';
		if (top && (await this.project(['check-ignore', '-q', '.']))?.code !== 0) {
			this.top = path.resolve(top);
		}
	}

	/** The app's own files, when the open folder is above them (the home folder): never something a command changed. */
	private appDataExclude(): string {
		// Compared as the disk names them: git answers with the real path, while the app may know the
		// same folder through a link or a Windows short name (RUNNER~1).
		const rel = this.appData && path.relative(realPath(this.top), realPath(this.appData));
		return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `/${rel.split(path.sep).join('/').replace(/[*?[\]\\!# ]/g, '\\$&')}/\n` : '';
	}

	/** A question to the project's own repository. Undefined when it could not be asked. */
	private project(args: string[]): Promise<GitResult | undefined> {
		// Started from the store, never from the project: Windows would run a `git.exe` lying in it.
		return runGit(['-C', this.root, ...args], this.dir, cleanEnv(), SYNC_MS).catch(() => undefined);
	}

	/** The project's own `.git/info/exclude`, which its `.gitignore` files do not include. */
	private async projectExcludes(): Promise<string> {
		const r = await this.project(['rev-parse', '--git-path', 'info/exclude']);
		if (!r || r.code !== 0) {
			return '';
		}
		return fs.promises.readFile(path.resolve(this.root, r.stdout.toString('utf8').trim()), 'utf8').catch(() => '');
	}

	private git(args: string[], timeout: number, input?: string): Promise<GitResult> {
		return runGit(['-C', this.root, '--literal-pathspecs', '-c', 'core.bare=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
			'-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.longpaths=true', '-c', 'core.quotePath=false',
			'-c', `core.hooksPath=${path.join(this.dir, 'no-hooks')}`, ...args],
			this.dir, { ...cleanEnv(), GIT_DIR: this.dir, GIT_WORK_TREE: this.top }, timeout, input);
	}

	/** Paths whose content on disk may differ from the index: changed, deleted and new files. */
	private async candidates(timeout: number): Promise<string[]> {
		const r = await this.git(['ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'], timeout);
		if (r.code !== 0) {
			throw new Error('git ls-files failed');
		}
		const seen = new Set<string>();
		const isSecret = this.secretTest();
		this.nested = false;
		for (const rel of r.stdout.toString('utf8').split('\0')) {
			// A nested repository is listed as `name/`; what is inside belongs to it.
			if (rel.endsWith('/')) {
				this.nested = true;
			} else if (rel && !rel.includes('\n') && !isSecret(rel)) {
				seen.add(rel);
			}
		}
		return [...seen];
	}

	/** Brings the index in line with the folder. `paths` limits it to files already known to differ. */
	async sync(timeout: number, paths?: string[]): Promise<void> {
		const list = paths ?? await this.candidates(timeout);
		const keep: string[] = [];
		const drop: string[] = [];
		const skip = (rel: string, info: Look) => {
			// A file that grew past the limit leaves the index, so an old version is never put back over it.
			if (!this.skipped.has(rel)) {
				drop.push(rel);
			}
			this.skipped.set(rel, info.stamp);
			this.modes.delete(rel);
			this.ids.delete(rel);
		};
		for (const rel of list) {
			const info = await look(path.join(this.root, rel));
			if (!info) {
				this.hidden.delete(rel);
			}
			if (info && (this.hidden.has(rel) || !info.isFile || info.size > MAX_FILE_BYTES)) {
				skip(rel, info);
				continue;
			}
			keep.push(rel);
			this.skipped.delete(rel);
			if (info) {
				this.modes.set(rel, info.mode);
				if (info.id) {
					this.ids.set(rel, info.id);
				}
				this.stored += info.size;
			} else {
				this.modes.delete(rel);
				this.ids.delete(rel);
			}
		}
		if (this.stored > MAX_STORE_BYTES) {
			throw new GiveUp('the folder is too large');
		}
		await this.updateIndex(['--force-remove'], drop, timeout);
		try {
			await this.updateIndex(['--add', '--remove', '--replace'], keep, timeout);
		} catch (err) {
			if (err instanceof GiveUp) {
				throw err;
			}
			// One file that cannot be read (no permission, or locked by another program) fails them all.
			drop.length = 0;
			const readable: string[] = [];
			for (const rel of keep) {
				const file = path.join(this.root, rel);
				const info = await look(file);
				if (info && !await canRead(file)) {
					skip(rel, info);
				} else {
					readable.push(rel);
				}
			}
			if (readable.length === keep.length) {
				throw err;
			}
			await this.updateIndex(['--force-remove'], drop, timeout);
			await this.updateIndex(['--add', '--remove', '--replace'], readable, timeout);
		}
		this.failures = 0;
	}

	private async updateIndex(flags: string[], paths: string[], timeout: number): Promise<void> {
		if (!paths.length) {
			return;
		}
		const r = await this.git(['update-index', ...flags, '-z', '--stdin'], timeout, paths.map(p => `${p}\0`).join(''));
		if (r.code !== 0) {
			throw new Error('git update-index failed');
		}
	}

	/** Everything that differs from the last {@link sync}, with the bytes from before. */
	async changes(since: number): Promise<CommandChanges> {
		const list: string[] = [];
		const untracked: string[] = [];
		const hidden: string[] = [];
		for (const rel of await this.candidates(SYNC_MS)) {
			const known = this.skipped.get(rel);
			const info = known === undefined ? undefined : await look(path.join(this.root, rel));
			if (known === undefined || !info) {
				list.push(rel);
			} else if (info.stamp !== known) {
				untracked.push(rel);
				list.push(rel);
			}
		}
		// Left out of the index, so git does not list it when it is gone.
		for (const rel of [...this.skipped.keys()]) {
			if (!await fs.promises.lstat(path.join(this.root, rel)).catch(() => undefined)) {
				this.skipped.delete(rel);
				untracked.push(rel);
			}
		}
		const { nested } = this;
		if (list.length > MAX_CHANGED_FILES) {
			await this.sync(FIRST_SYNC_MS, list);
			return { changes: [], untracked: list.length, nested, note: `it changed ${list.length} files, more than Undo keeps` };
		}
		const before = await this.indexed(list);
		const changes: CommandChange[] = [];
		const older: { change: CommandChange; id: string | undefined }[] = [];
		for (const rel of list) {
			if (this.skipped.has(rel)) {
				continue;
			}
			const old = before.get(rel);
			const file = path.join(this.root, rel);
			const info = await look(file);
			const now = info?.isFile && info.size <= MAX_FILE_BYTES ? await fs.promises.readFile(file).catch(() => undefined) : undefined;
			// A file whose name a folder or a link has now is gone, and its text is known.
			const link = old && info?.isLink ? await fs.promises.readlink(file).catch(() => undefined) : undefined;
			if (old === 'too much' || (info && !now && link === undefined && !(old && info.isFolder))) {
				untracked.push(rel);
				continue;
			}
			const after = now ? fingerprint(now) : link === undefined ? undefined : linkFingerprint(link);
			const mode = process.platform === 'win32' ? undefined : this.modes.get(rel);
			// Only touched, or there and gone again before anyone looked.
			if ((old && fingerprint(old)) === after && (!info || mode === undefined || mode === info.mode)) {
				continue;
			}
			const change = { path: rel, before: old, after, mode };
			if (!old && info && info.birthtimeMs > 0 && info.birthtimeMs < since - TIME_SLACK_MS) {
				older.push({ change, id: info.id });
			} else {
				changes.push(change);
			}
		}
		// "New", yet older than the command. Moved here from a path that is gone now, it is still the
		// command's doing. Otherwise it was there all along and the command only made it visible (it
		// changed `.gitignore`, or renamed an ignored folder), and undoing that must not throw it away.
		const gone = changes.filter(c => c.after === undefined && c.before);
		const moved = new Set(gone.map(c => fingerprint(c.before!)));
		const movedIds = new Set(gone.map(c => this.ids.get(c.path)));
		for (const { change, id } of older) {
			if (change.after !== undefined && (moved.has(change.after) || (id && movedIds.has(id)))) {
				changes.push(change);
			} else {
				this.hidden.add(change.path);
				hidden.push(change.path);
			}
		}
		await this.sync(SYNC_MS, list);
		const notes = [
			...(untracked.length ? [`some files were too large to keep, or not ordinary files (${some(untracked)})`] : []),
			...(hidden.length ? [`some files were ignored or private before (${some(hidden)})`] : []),
		];
		return { changes, untracked: untracked.length + hidden.length, nested, note: notes.join('; ') || undefined };
	}

	/**
	 * The bytes the index holds for each path that has any, read in one go: a process per file
	 * would take seconds on Windows. Paths past {@link MAX_BEFORE_BYTES} come back as `too much`.
	 */
	private async indexed(paths: string[]): Promise<Map<string, Uint8Array | 'too much'>> {
		const out = new Map<string, Uint8Array | 'too much'>();
		if (!paths.length) {
			return out;
		}
		const ask = (rels: string[]) => rels.map(p => `:./${p}\n`).join('');
		const sizes = (await this.git(['cat-file', '--batch-check'], SYNC_MS, ask(paths))).stdout.toString('utf8').split('\n');
		const wanted: string[] = [];
		let total = 0;
		paths.forEach((rel, i) => {
			const size = /^[0-9a-f]+ blob (\d+)$/.exec(sizes[i] ?? '')?.[1];
			if (size === undefined) {
				return;
			}
			total += Number(size);
			if (total > MAX_BEFORE_BYTES) {
				out.set(rel, 'too much');
			} else {
				wanted.push(rel);
			}
		});
		if (wanted.length) {
			const data = (await this.git(['cat-file', '--batch'], SYNC_MS, ask(wanted))).stdout;
			let at = 0;
			for (const rel of wanted) {
				const eol = data.indexOf(10, at);
				const size = Number(/ blob (\d+)$/.exec(data.toString('utf8', at, eol))?.[1] ?? NaN);
				if (eol < 0 || !Number.isFinite(size)) {
					throw new Error('git cat-file failed');
				}
				out.set(rel, new Uint8Array(data.subarray(eol + 1, eol + 1 + size)));
				at = eol + 1 + size + 1;
			}
		}
		return out;
	}

	/** The project's current commit, so a command that moved it can be told apart. */
	async head(): Promise<string | undefined> {
		const r = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], this.root, cleanEnv(), SYNC_MS).catch(() => undefined);
		return r?.code === 0 ? r.stdout.toString('utf8').trim() : undefined;
	}
}

/**
 * Watches the folder around the commands runs execute. One per app: chats share folders, and only
 * something that sees them all can tell that two commands overlapped.
 */
export class CommandTracker {
	private readonly shadows = new Map<string, Shadow>();
	private readonly active = new Set<Watch>();
	/** Work on one folder is queued: git allows one writer to an index. */
	private readonly queues = new Map<string, Promise<unknown>>();
	private swept = false;

	/**
	 * @param store Folder the private repositories go in; created on first use.
	 * @param secretTest Asked once per look, so the test it returns can be built once for many files.
	 * @param appData The app's own folder, left out when the open folder is above it.
	 */
	constructor(private readonly store: string, private readonly secretTest: () => IsSecret = () => () => false, private readonly appData?: string) { }

	/** Takes the first look at `root` ahead of time, so the first command does not wait for it. */
	warm(root: string): void {
		void this.queued(root, () => this.shadow(root).prepare()).catch(() => undefined);
	}

	/** Notes the state of `root` before a command. Undefined when this folder cannot be tracked. */
	async start(root: string, owner: string): Promise<Watch | undefined> {
		const shadow = this.shadow(root);
		const head = await this.queued(root, async () => {
			if (!await shadow.prepare() || shadow.disabled) {
				return undefined;
			}
			try {
				await shadow.sync(SYNC_MS);
				return { id: await shadow.head() };
			} catch (err) {
				shadow.failed(err);
				return undefined;
			}
		});
		if (!head) {
			return undefined;
		}
		const watch: Watch = { root, head: head.id, owner, startedAt: Date.now(), shared: false };
		for (const other of this.active) {
			if (other.root === root && other.owner !== owner) {
				other.shared = true;
				watch.shared = true;
			}
		}
		this.active.add(watch);
		return watch;
	}

	/** What changed since {@link start}. Never throws: a failure is reported as nothing to undo. */
	async finish(watch: Watch): Promise<CommandChanges> {
		const none = (note: string): CommandChanges => ({ changes: [], untracked: 1, note });
		const shadow = this.shadow(watch.root);
		try {
			return await this.queued(watch.root, async () => {
				const found = await shadow.changes(watch.startedAt);
				if (watch.shared) {
					// Said even when nothing is left to see: the other command's look may have taken it in.
					return { ...none('another chat was running a command in this folder at the same time'), unsure: true };
				}
				if (!found.changes.length && !found.untracked) {
					return found;
				}
				// A checkout, commit, merge or reset moved the project to another commit. Putting the files
				// back would leave them out of step with it; git itself is the way to undo that.
				if (await shadow.head() !== watch.head) {
					return { changes: [], untracked: found.changes.length + found.untracked, unsure: true, note: 'it moved the repository to another commit, so use git to go back' };
				}
				return found;
			});
		} catch (err) {
			shadow.failed(err);
			return none('the folder could not be compared');
		} finally {
			this.active.delete(watch);
		}
	}

	/** Deletes everything this process stored. */
	dispose(): void {
		this.shadows.clear();
		try {
			fs.rmSync(path.join(this.store, String(process.pid)), { recursive: true, force: true });
		} catch {
			// Swept at the next start instead.
		}
	}

	private shadow(root: string): Shadow {
		let found = this.shadows.get(root);
		if (!found) {
			this.sweep();
			const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 16);
			found = new Shadow(root, path.join(this.store, String(process.pid), key), this.secretTest, this.appData);
			this.shadows.set(root, found);
		}
		return found;
	}

	/** Removes what a process that no longer runs (a crash) left behind, and this pid's own leftovers. */
	private sweep(): void {
		if (this.swept) {
			return;
		}
		this.swept = true;
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.store);
		} catch {
			return;
		}
		for (const name of names) {
			if (/^\d+$/.test(name) && (Number(name) === process.pid || !isAlive(Number(name)))) {
				try {
					fs.rmSync(path.join(this.store, name), { recursive: true, force: true });
				} catch {
					// Still held by something; next time.
				}
			}
		}
	}

	private queued<T>(root: string, work: () => Promise<T>): Promise<T> {
		const next = (this.queues.get(root) ?? Promise.resolve()).then(work, work);
		this.queues.set(root, next.catch(() => undefined));
		return next;
	}
}

/** Whether the file can be opened for reading right now. */
async function canRead(file: string): Promise<boolean> {
	try {
		await (await fs.promises.open(file, 'r')).close();
		return true;
	} catch {
		return false;
	}
}

/** What one look at a path on disk says. */
interface Look {
	readonly isFile: boolean;
	readonly isFolder: boolean;
	readonly isLink: boolean;
	readonly size: number;
	/** Permission bits. */
	readonly mode: number;
	readonly birthtimeMs: number;
	/** Changes when the file does. */
	readonly stamp: string;
	/** The same file keeps it when it is moved. Absent where the disk has none, or when it has several names. */
	readonly id: string | undefined;
}

/** Looks at `file` itself, not through a link. Undefined when nothing is there. */
async function look(file: string): Promise<Look | undefined> {
	// Whole numbers: Windows' file ids do not fit in the others.
	const info = await fs.promises.lstat(file, { bigint: true }).catch(() => undefined);
	return info && {
		isFile: info.isFile(), isFolder: info.isDirectory(), isLink: info.isSymbolicLink(),
		size: Number(info.size), mode: Number(info.mode) & 0o777, birthtimeMs: Number(info.birthtimeNs) / 1e6, stamp: `${info.size}:${info.mtimeNs}`,
		id: info.ino > 0n && info.nlink === 1n ? `${info.dev}:${info.ino}` : undefined,
	};
}

/** The first few of `files`, for a note. */
function some(files: readonly string[]): string {
	return `${files.slice(0, 3).join(', ')}${files.length > 3 ? `, and ${files.length - 3} more` : ''}`;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** The environment without git's own variables, which would aim these calls at another repository. */
function cleanEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!/^GIT_/i.test(key)) {
			env[key] = value;
		}
	}
	return { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number, input?: string): Promise<GitResult> {
	return new Promise((resolve, reject) => {
		const child = spawn('git', args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
		const chunks: Buffer[] = [];
		let size = 0;
		let failure: string | undefined;
		const timer = setTimeout(() => { failure = `git ${args.find(a => /^[a-z]/.test(a)) ?? ''} took too long`; child.kill('SIGKILL'); }, timeout);
		child.stdout.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_GIT_OUTPUT) {
				failure = 'git printed too much';
				child.kill('SIGKILL');
				return;
			}
			chunks.push(chunk);
		});
		child.on('error', err => { clearTimeout(timer); reject(err); });
		child.on('close', code => {
			clearTimeout(timer);
			if (failure) {
				reject(new GiveUp(failure));
			} else {
				resolve({ code: code ?? 1, stdout: Buffer.concat(chunks) });
			}
		});
		child.stdin.on('error', () => { /* git closed early; its exit code says why */ });
		child.stdin.end(input ?? '');
	});
}
