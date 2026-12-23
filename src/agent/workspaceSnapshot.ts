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
}

/** What {@link CommandTracker.finish} found. */
export interface CommandChanges {
	readonly changes: readonly CommandChange[];
	/** Files that changed but cannot be put back, with the reason in {@link note}. */
	readonly untracked: number;
	readonly note?: string;
}

/** Fingerprint used to tell whether a file is still what a command left. */
export function fingerprint(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

/** Whether `rel` names something that must never be copied into the store (keys, `.env`). */
export type IsSecret = (rel: string) => boolean;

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

	constructor(private readonly root: string, private readonly dir: string, private readonly isSecret: IsSecret) { }

	/** Creates the store and takes the first look. Safe to call any number of times. */
	prepare(): Promise<boolean> {
		return this.ready ??= this.create().catch(err => {
			this.disabled = err instanceof Error ? err.message : String(err);
			return false;
		});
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
		const own = await this.projectExcludes();
		await fs.promises.writeFile(path.join(this.dir, 'info', 'exclude'), `${EXCLUDED_DIRS.map(d => `${d}/`).join('\n')}\n${own}`);
		await this.sync(FIRST_SYNC_MS);
		return true;
	}

	/** The project's own `.git/info/exclude`, which its `.gitignore` files do not include. */
	private async projectExcludes(): Promise<string> {
		const r = await runGit(['rev-parse', '--git-path', 'info/exclude'], this.root, cleanEnv(), SYNC_MS).catch(() => undefined);
		if (!r || r.code !== 0) {
			return '';
		}
		return fs.promises.readFile(path.resolve(this.root, r.stdout.toString('utf8').trim()), 'utf8').catch(() => '');
	}

	private git(args: string[], timeout: number, input?: string): Promise<GitResult> {
		return runGit(['--literal-pathspecs', '-c', 'core.bare=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
			'-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.longpaths=true', '-c', 'core.quotePath=false',
			'-c', `core.hooksPath=${path.join(this.dir, 'no-hooks')}`, ...args],
			this.root, { ...cleanEnv(), GIT_DIR: this.dir, GIT_WORK_TREE: this.root }, timeout, input);
	}

	/** Paths whose content on disk may differ from the index: changed, deleted and new files. */
	private async candidates(timeout: number): Promise<string[]> {
		const r = await this.git(['ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'], timeout);
		if (r.code !== 0) {
			throw new Error('git ls-files failed');
		}
		const seen = new Set<string>();
		for (const rel of r.stdout.toString('utf8').split('\0')) {
			// A nested repository is listed as `name/`; what is inside belongs to it.
			if (rel && !rel.endsWith('/') && !rel.includes('\n') && !this.isSecret(rel)) {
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
		for (const rel of list) {
			const info = await fs.promises.lstat(path.join(this.root, rel)).catch(() => undefined);
			if (!info || (info.isFile() && info.size <= MAX_FILE_BYTES)) {
				keep.push(rel);
				this.skipped.delete(rel);
				continue;
			}
			// A file that grew past the limit leaves the index, so an old version is never put back over it.
			if (!this.skipped.has(rel)) {
				drop.push(rel);
			}
			this.skipped.set(rel, stampOf(info));
		}
		await this.updateIndex(['--force-remove'], drop, timeout);
		await this.updateIndex(['--add', '--remove', '--replace'], keep, timeout);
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
	async changes(): Promise<CommandChanges> {
		const list: string[] = [];
		let untracked = 0;
		for (const rel of await this.candidates(SYNC_MS)) {
			const known = this.skipped.get(rel);
			const info = known === undefined ? undefined : await fs.promises.lstat(path.join(this.root, rel)).catch(() => undefined);
			if (known === undefined || !info) {
				list.push(rel);
			} else if (stampOf(info) !== known) {
				untracked++;
				list.push(rel);
			}
		}
		if (list.length > MAX_CHANGED_FILES) {
			await this.sync(FIRST_SYNC_MS, list);
			return { changes: [], untracked: list.length, note: `it changed ${list.length} files, more than Undo keeps` };
		}
		const before = await this.indexed(list);
		const changes: CommandChange[] = [];
		for (const rel of list) {
			if (this.skipped.has(rel)) {
				continue;
			}
			const old = before.get(rel);
			const file = path.join(this.root, rel);
			const info = await fs.promises.lstat(file).catch(() => undefined);
			const now = info?.isFile() && info.size <= MAX_FILE_BYTES ? await fs.promises.readFile(file).catch(() => undefined) : undefined;
			if (old === 'too much' || (info && !now)) {
				untracked++;
				continue;
			}
			const after = now && fingerprint(now);
			// Only touched, or there and gone again before anyone looked.
			if ((old && fingerprint(old)) !== after) {
				changes.push({ path: rel, before: old, after });
			}
		}
		await this.sync(SYNC_MS, list);
		return { changes, untracked, note: untracked ? 'some files were too large to keep, or not ordinary files' : undefined };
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

	/** @param store Folder the private repositories go in; created on first use. */
	constructor(private readonly store: string, private readonly isSecret: IsSecret = () => false) { }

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
				shadow.disabled = err instanceof Error ? err.message : String(err);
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
		const none = (note: string): CommandChanges => ({ changes: [], untracked: 0, note });
		const shadow = this.shadow(watch.root);
		try {
			return await this.queued(watch.root, async () => {
				const found = await shadow.changes();
				if (!found.changes.length && !found.untracked) {
					return found;
				}
				if (watch.shared) {
					return { changes: [], untracked: found.changes.length + found.untracked, note: 'another chat was running a command in this folder at the same time' };
				}
				// A checkout, commit, merge or reset moved the project to another commit. Putting the files
				// back would leave them out of step with it; git itself is the way to undo that.
				if (await shadow.head() !== watch.head) {
					return { changes: [], untracked: found.changes.length + found.untracked, note: 'it moved the repository to another commit, so use git to go back' };
				}
				return found;
			});
		} catch (err) {
			shadow.disabled = err instanceof Error ? err.message : String(err);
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
			found = new Shadow(root, path.join(this.store, String(process.pid), key), this.isSecret);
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

function stampOf(info: fs.Stats): string {
	return `${info.size}:${info.mtimeMs}`;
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
				reject(new Error(failure));
			} else {
				resolve({ code: code ?? 1, stdout: Buffer.concat(chunks) });
			}
		});
		child.stdin.on('error', () => { /* git closed early; its exit code says why */ });
		child.stdin.end(input ?? '');
	});
}
