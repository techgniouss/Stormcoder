/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The git operations behind the Changes view. It shells out to the `git` command line (there is
 * no editor Git extension here) and imports nothing from `vscode`, so it is tested directly.
 *
 * What it will never do, whatever the caller asks: force-push, delete a branch or remote, or skip
 * hooks (`--no-verify`). Discarding a file's working-tree changes is possible only through
 * {@link discard}, and replacing a conflicted file only through {@link resolveConflict}; the UI
 * reaches both only after the user confirms. Paths are checked before they reach git.
 */

/** How long one ordinary git command may run before it is killed. Commit, push and pull have no limit: see {@link runLong}. */
const TIMEOUT_MS = 120_000;
/** Longest argument list handed to one git command, in characters. Windows allows 32,767 for the whole command line. */
const ARGS_CHARS = 20_000;
/** How long a background fetch may take before it is given up. */
const FETCH_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 32 * 1024 * 1024;
/** The largest diff or file handed to the UI; the rest is cut and flagged. */
const TEXT_CAP = 400_000;
/** Commits listed under "not pushed". */
const UNPUSHED_CAP = 20;
const TREE_CAP = 5000;
/** Most files the status list carries; the rest are counted in `moreFiles`. */
const FILE_CAP = 2000;
/** Output cap for one diff, so a huge or minified file cannot fail the call. */
const DIFF_BUFFER = 8 * 1024 * 1024;

/** A problem worth showing the user as it is, with a coarse kind the UI can act on. */
export class GitError extends Error {
	constructor(
		message: string,
		/**
		 * `rejected`: remote has newer commits. `refused`: the server said no for another reason. `diverged`: both sides have commits.
		 * `identity`: no user.name/email. `hook`: a hook refused. `markers`: conflict markers are still in the file.
		 * `moved`: the call was made for another folder than the active one. `no-remote`/`detached`/`conflict`/`nothing`: preconditions.
		 */
		readonly kind: 'rejected' | 'refused' | 'diverged' | 'identity' | 'hook' | 'markers' | 'moved' | 'no-remote' | 'detached' | 'conflict' | 'nothing' | 'path' | 'failed',
	) {
		super(message);
		this.name = 'GitError';
	}
}

/** One changed path, as the status view lists it. */
export interface RepoFile {
	/** Path relative to the repository root, with forward slashes. */
	readonly path: string;
	/** Where a rename came from. */
	readonly from?: string;
	/** `M`odified, `A`dded (includes untracked), `D`eleted, `R`enamed, `C`onflict. */
	readonly status: 'M' | 'A' | 'D' | 'R' | 'C';
	readonly staged: boolean;
	readonly unstaged: boolean;
	readonly untracked: boolean;
	readonly conflict: boolean;
	/** Lines added and removed across the staged and unstaged changes; null when git does not count them (untracked, binary). */
	readonly added: number | null;
	readonly removed: number | null;
	/** Counts of the staged part alone, and of the unstaged part alone. */
	readonly stagedAdded: number | null;
	readonly stagedRemoved: number | null;
	readonly unstagedAdded: number | null;
	readonly unstagedRemoved: number | null;
	/**
	 * A submodule, or another repository inside this one. Git records only which commit it is on: `moved`
	 * means another commit is checked out, which can be staged; `inside` means only its own files
	 * changed, which can be neither staged nor discarded from here.
	 */
	readonly submodule?: 'moved' | 'inside';
}

/** A commit that exists only locally. */
export interface RepoCommit {
	readonly hash: string;
	readonly subject: string;
}

/** One saved stash. */
export interface StashEntry {
	/** `stash@{n}`; positions shift when one is dropped, so always re-read before acting. */
	readonly ref: string;
	/** The stash commit's hash: an action checks the ref still points at it before acting. */
	readonly sha: string;
	readonly message: string;
	/** When it was saved, as git words it ("2 hours ago"). */
	readonly when: string;
}

/** The files of a stash, each with its own rows. */
export interface StashDiff {
	readonly files: Array<{ path: string; rows: DiffRow[]; binary: boolean }>;
	readonly truncated: boolean;
}

/** The whole picture the Changes view draws. */
export interface RepoStatus {
	readonly isRepo: boolean;
	/** True when the `git` command itself could not be run. */
	readonly gitMissing?: boolean;
	/** Git found a repository but refuses to read it; its own words, and the command that would allow it when git names one. */
	readonly problem?: { readonly text: string; readonly fix?: string };
	/** Repository root; every path below is relative to it. */
	readonly root?: string;
	readonly branch?: string;
	readonly detached?: boolean;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly merging: boolean;
	/** What git is in the middle of, waiting to be finished or abandoned. */
	readonly operation?: RepoOperation;
	/** The upstream is another branch's (`git switch -c x origin/main`) or is gone, so this branch itself is not published. */
	readonly tracksOther?: boolean;
	/** Where publishing this branch would send it (`origin/feature`), when it is not published yet and there is a remote. */
	readonly pushTarget?: string;
	/** When the remote was last asked for news, in ms since 1970. */
	readonly fetchedAt?: number;
	/** The message git prepared for the merge in progress. */
	readonly suggestedMessage?: string;
	readonly files: RepoFile[];
	/** Files beyond the cap that are not in `files` (the count may be a lower bound when git's output was cut). */
	readonly moreFiles: number;
	readonly moreFilesApprox: boolean;
	/** How many files are staged in all, whatever the cap hid. */
	readonly stagedTotal: number;
	readonly unpushed: RepoCommit[];
	/** The newest commit is local only, so it can be taken back with a soft reset. */
	readonly canUndoCommit: boolean;
	/** Entries on the stash list, newest first. */
	readonly stashes: number;
	readonly stashList: StashEntry[];
	/** The opened folder's path inside the repository ('' when it is the root), for matching paths the chat reports. */
	readonly prefix: string;
}

/** A multi-step git command that stopped halfway. */
export type RepoOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

/** One line of a parsed unified diff. */
export interface DiffRow {
	/** `h`unk header, `c`ontext, `a`dded, `d`eleted. In a conflicted file also `m`arker line, `o`ur side, `t`heir side. */
	readonly k: 'h' | 'c' | 'a' | 'd' | 'm' | 'o' | 't';
	readonly o?: number;
	readonly n?: number;
	readonly t: string;
	/** On a hunk header: its position in the file, for staging that hunk alone. */
	readonly i?: number;
}

/** A file's diff or text, capped for the UI. */
export interface FileDiff {
	readonly rows: DiffRow[];
	readonly binary: boolean;
	readonly truncated: boolean;
	/** Hunks can be staged or unstaged one by one (tracked, text, not cut short). */
	readonly hunkable?: boolean;
	/** Said above the rows, or instead of them. */
	readonly note?: string;
}

/** A file's current text. */
export interface FileText {
	readonly text: string;
	readonly binary: boolean;
	readonly truncated: boolean;
}

interface RunResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly code: number;
	/** The output passed the buffer limit; `stdout` holds what arrived before git was stopped. */
	readonly overflow: boolean;
}

interface RunOptions {
	/** Let git read pathspec magic (`:(exclude)`, globs). Off by default. */
	readonly glob?: boolean;
	readonly maxBuffer?: number;
	/** `latin1` maps every byte to one character and back, for text that is handed to git again unread. */
	readonly encoding?: 'utf8' | 'latin1';
}

/**
 * Settings every call is made with. `core.fsmonitor` in a repository's own config names a program
 * git runs on status and diff. A repository is content someone else may have written, so it is
 * switched off for every call made here, read-only ones included.
 */
const BASE_CONFIG = ['-c', 'color.ui=false', '-c', 'core.fsmonitor=false'];

/**
 * The user's own display settings that would change what is parsed or applied here: names quoted and
 * escaped, diffs without the `a/` and `b/` prefixes, submodules shown as logs, whitespace "fixed"
 * while a hunk is staged.
 */
const PARSE_CONFIG = [
	'-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.srcPrefix=a/', '-c', 'diff.dstPrefix=b/',
	'-c', 'diff.submodule=short', '-c', 'apply.whitespace=nowarn',
];

/** The environment git runs in. No prompts: a credential question would hang a window the user cannot see. */
function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...extra };
}

/** Runs git and resolves with its output and exit code; rejects only when git cannot be started. */
function run(args: string[], cwd: string, input?: string, timeout = TIMEOUT_MS, opts: RunOptions = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const encoding = opts.encoding ?? 'utf8';
		// `--literal-pathspecs`: a file name such as `app/[id]/page.tsx` or `*.log` is a name, never a
		// pattern that would match (and stage or delete) other files. Only the stash call, which
		// uses `:(exclude)` magic on purpose, turns it off.
		const child = execFile('git', [...(opts.glob ? [] : ['--literal-pathspecs']), ...BASE_CONFIG, ...PARSE_CONFIG, ...args], {
			cwd,
			maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
			windowsHide: true,
			timeout,
			encoding,
			env: gitEnv(),
		}, (err, stdout, stderr) => {
			if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
				reject(err);
				return;
			}
			const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
			const overflow = !!err && (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
			const timedOut = !!err && !overflow && (err as { killed?: boolean }).killed === true;
			resolve({ stdout: stdout ?? '', stderr: timedOut ? `git ${args[0]} was stopped after ${Math.round(timeout / 1000)} seconds.\n${stderr ?? ''}` : (stderr ?? ''), code, overflow });
		});
		// git can exit before it has read all of its input; that is reported by its exit code.
		child.stdin?.on('error', () => undefined);
		if (input !== undefined) {
			child.stdin?.end(input, encoding);
		}
	});
}

/** Options for {@link runLong}. */
interface LongOptions {
	readonly input?: string;
	/** Stops the command and everything it started. */
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly env?: NodeJS.ProcessEnv;
}

/** Most output kept from a long command; the end is what explains a failure. */
const LONG_OUTPUT_CHARS = 200_000;

/**
 * Runs a git command that may take as long as it needs (a commit whose hooks run the tests, a large
 * push) and can be cancelled together with every process it started. Hooks inherit what is passed
 * here, so only {@link BASE_CONFIG} is: `--literal-pathspecs` would reach a hook's own
 * `git diff -- '*.js'` through the environment and make it match nothing.
 */
function runLong(args: string[], cwd: string, opts: LongOptions = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const child = spawn('git', [...BASE_CONFIG, ...args], {
			cwd,
			windowsHide: true,
			// A process group of its own, so that a hook and its children can be stopped with git.
			detached: process.platform !== 'win32',
			env: gitEnv(opts.env),
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		let settled = false;
		const kill = () => {
			if (child.pid === undefined) {
				return;
			}
			if (process.platform === 'win32') {
				spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
				return;
			}
			try {
				process.kill(-child.pid, 'SIGTERM');
			} catch {
				child.kill();
			}
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (opts.timeoutMs) {
			timer = setTimeout(() => { stderr += `\ngit ${args[0]} was stopped after ${Math.round(opts.timeoutMs! / 1000)} seconds.`; kill(); }, opts.timeoutMs);
		}
		const finish = (code: number | null) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', kill);
			resolve({ stdout, stderr, code: code ?? 1, overflow: false });
		};
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (text: string) => { stdout = (stdout + text).slice(-LONG_OUTPUT_CHARS); });
		child.stderr.on('data', (text: string) => { stderr = (stderr + text).slice(-LONG_OUTPUT_CHARS); });
		child.stdin.on('error', () => undefined);
		child.on('error', err => {
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		child.on('close', finish);
		// A program a hook left running can hold the pipes open; git itself is done.
		child.on('exit', code => { setTimeout(() => finish(code), 2_000).unref(); });
		if (opts.signal?.aborted) {
			kill();
		} else {
			opts.signal?.addEventListener('abort', kill, { once: true });
		}
		child.stdin.end(opts.input ?? '');
	});
}

/** Splits paths into groups that each fit on one command line. */
function batches(paths: readonly string[]): string[][] {
	const out: string[][] = [];
	let cur: string[] = [];
	let chars = 0;
	for (const p of paths) {
		if (cur.length && chars + p.length + 3 > ARGS_CHARS) {
			out.push(cur);
			cur = [];
			chars = 0;
		}
		cur.push(p);
		chars += p.length + 3;
	}
	if (cur.length) {
		out.push(cur);
	}
	return out;
}

/** Runs git and returns stdout; throws a {@link GitError} carrying git's own words when it fails. */
async function ok(args: string[], cwd: string, input?: string, timeout?: number, opts?: RunOptions): Promise<string> {
	const r = await run(args, cwd, input, timeout, opts);
	if (r.code !== 0) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || `git ${args[0]} failed`, 'failed');
	}
	return r.stdout;
}

/**
 * The repository root containing `cwd`, or undefined when it is not inside one. A repository git
 * refuses to read (it belongs to another user, its config is broken) is an error, not "none".
 */
async function repoRoot(cwd: string): Promise<string | undefined> {
	const r = await run(['rev-parse', '--show-toplevel'], cwd);
	if (r.code === 0) {
		return path.resolve(r.stdout.trim());
	}
	const text = r.stderr.trim();
	if (!text || /not a git repository|must be run in a work tree/i.test(text)) {
		return undefined;
	}
	throw new GitError(text, 'failed');
}

/** The repository root for listing or reading files, where a repository git cannot read is just a folder. */
async function readableRoot(cwd: string): Promise<string | undefined> {
	try {
		return await repoRoot(cwd);
	} catch {
		return undefined;
	}
}

/**
 * Checks a repository-relative path before it reaches git or the file system: no absolute
 * paths, no `..`, nothing inside `.git`, no NUL. Returns it with forward slashes.
 */
export function safeRelPath(rel: string): string {
	if (typeof rel !== 'string' || !rel || rel.includes('\0')) {
		throw new GitError('That path is not valid.', 'path');
	}
	const norm = rel.replace(/\\/g, '/');
	if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) {
		throw new GitError('Paths must be inside the project.', 'path');
	}
	const parts = norm.split('/');
	if (parts.some(p => p === '..' || p.toLowerCase() === '.git')) {
		throw new GitError('Paths must be inside the project.', 'path');
	}
	return norm;
}

/** Splits `git diff --numstat -z` output into per-path counts (a rename gives two extra NUL fields). */
function parseNumstat(out: string, into: Map<string, { a: number | null; d: number | null }>): void {
	const parts = out.split('\0');
	for (let i = 0; i < parts.length; i++) {
		const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(parts[i]);
		if (!m) {
			continue;
		}
		let file = m[3];
		if (file === '') {
			file = parts[i + 2] ?? '';
			i += 2;
		}
		const add = m[1] === '-' ? null : Number(m[1]);
		const del = m[2] === '-' ? null : Number(m[2]);
		const prev = into.get(file);
		into.set(file, { a: add === null || (prev && prev.a === null) ? null : (prev?.a ?? 0) + add, d: del === null || (prev && prev.d === null) ? null : (prev?.d ?? 0) + del });
	}
}

/** Reads the repository state. Never throws for "not a repository" or "git missing"; those are results. */
export async function status(cwd: string, fileCap = FILE_CAP): Promise<RepoStatus> {
	const empty: RepoStatus = { isRepo: false, ahead: 0, behind: 0, merging: false, files: [], moreFiles: 0, moreFilesApprox: false, stagedTotal: 0, unpushed: [], canUndoCommit: false, stashes: 0, stashList: [], prefix: '' };
	let root: string | undefined;
	try {
		root = await repoRoot(cwd);
	} catch (err) {
		if (err instanceof GitError) {
			const fix = /^\s*(git config --global --add safe\.directory .+)$/m.exec(err.message)?.[1];
			return { ...empty, problem: { text: err.message.split(/\n\s*(?:To add an exception|\n)/)[0].trim(), fix } };
		}
		return { ...empty, gitMissing: true };
	}
	if (!root) {
		return empty;
	}
	const [stRun, unstagedNum, stagedNum, progress, stashRaw] = await Promise.all([
		run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], root),
		run(['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv'], root),
		run(['diff', '--cached', '--numstat', '-z', '--no-ext-diff', '--no-textconv'], root),
		readProgress(root),
		run(['stash', 'list', '--format=%gd%x00%gs%x00%cr%x00%H'], root),
	]);
	// A status that ran past the buffer still has a usable beginning; only a real failure is an error.
	if (stRun.code !== 0 && !stRun.overflow) {
		throw new GitError(`${stRun.stderr}${stRun.stdout}`.trim() || 'git status failed', 'failed');
	}
	let st = stRun.stdout;
	if (stRun.overflow) {
		// Drop the record the cut went through.
		st = st.slice(0, st.lastIndexOf('\0') + 1);
	}
	const unstagedCounts = new Map<string, { a: number | null; d: number | null }>();
	const stagedCounts = new Map<string, { a: number | null; d: number | null }>();
	parseNumstat(unstagedNum.stdout, unstagedCounts);
	parseNumstat(stagedNum.stdout, stagedCounts);
	/** Adds two optional counts; unknown (binary) stays unknown. */
	const plus = (x: number | null | undefined, y: number | null | undefined): number | null => (x === null || y === null ? null : (x ?? 0) + (y ?? 0));

	let branch: string | undefined;
	let detached = false;
	let upstream: string | undefined;
	let ahead = 0;
	let behind = 0;
	let counted = false;
	const files: RepoFile[] = [];
	const records = st.split('\0');
	for (let i = 0; i < records.length; i++) {
		const rec = records[i];
		if (!rec) {
			continue;
		}
		if (rec.startsWith('# branch.head ')) {
			const head = rec.slice('# branch.head '.length);
			detached = head === '(detached)';
			branch = detached ? undefined : head;
		} else if (rec.startsWith('# branch.upstream ')) {
			upstream = rec.slice('# branch.upstream '.length);
		} else if (rec.startsWith('# branch.ab ')) {
			const m = /\+(\d+) -(\d+)/.exec(rec);
			counted = true;
			ahead = m ? Number(m[1]) : 0;
			behind = m ? Number(m[2]) : 0;
		} else if (rec.startsWith('1 ') || rec.startsWith('2 ')) {
			const renamed = rec[0] === '2';
			const fields = rec.split(' ');
			const xy = fields[1];
			const file = fields.slice(renamed ? 9 : 8).join(' ');
			const from = renamed ? records[++i] : undefined;
			const index = xy[0];
			const work = xy[1];
			const cs = stagedCounts.get(file);
			const cu = unstagedCounts.get(file);
			const code = index !== '.' ? index : work;
			files.push({
				path: file,
				from,
				status: code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'R' ? 'R' : 'M',
				staged: index !== '.',
				unstaged: work !== '.',
				untracked: false,
				conflict: false,
				added: cs || cu ? plus(cs?.a, cu?.a) : null,
				removed: cs || cu ? plus(cs?.d, cu?.d) : null,
				stagedAdded: cs ? cs.a : null,
				stagedRemoved: cs ? cs.d : null,
				unstagedAdded: cu ? cu.a : null,
				unstagedRemoved: cu ? cu.d : null,
				...(fields[2]?.startsWith('S') ? { submodule: fields[2][1] === 'C' || index !== '.' ? 'moved' as const : 'inside' as const } : {}),
			});
		} else if (rec.startsWith('u ')) {
			const file = rec.split(' ').slice(10).join(' ');
			files.push({ path: file, status: 'C', staged: false, unstaged: true, untracked: false, conflict: true, added: null, removed: null, stagedAdded: null, stagedRemoved: null, unstagedAdded: null, unstagedRemoved: null });
		} else if (rec.startsWith('? ')) {
			files.push({ path: rec.slice(2), status: 'A', staged: false, unstaged: true, untracked: true, conflict: false, added: null, removed: null, stagedAdded: null, stagedRemoved: null, unstagedAdded: null, unstagedRemoved: null, ...(rec.endsWith('/') ? { submodule: 'inside' as const } : {}) });
		}
	}

	// An upstream without counts is a branch the remote no longer has.
	const gone = !!upstream && !counted;
	const [unpushed, publish] = await Promise.all([listUnpushed(root, gone ? undefined : upstream), publishing(root, branch, upstream, gone)]);
	const merging = progress.operation === 'merge';
	// Only a commit with exactly one parent: taking back a merge would turn the other branch's work into
	// the user's own staged changes, and the first commit has nothing to go back to.
	const canUndoCommit = unpushed.length > 0 && !progress.operation && (await parentCount(root)) === 1;
	let prefix = '';
	try {
		prefix = placeInside(root, cwd);
	} catch {
		prefix = '';
	}
	const stashList: StashEntry[] = stashRaw.stdout.split('\n').filter(Boolean).map(line => {
		const [ref, subject, when, sha] = line.split('\0');
		return { ref, sha: sha ?? '', message: (subject ?? '').replace(/^(On [^:]*|WIP on [^:]*): /, ''), when: when ?? '' };
	});
	// Conflicts first, then staged, then the rest, so the cap never hides what a commit needs.
	const rank = (f: RepoFile): number => (f.conflict ? 0 : f.staged ? 1 : f.untracked ? 3 : 2);
	const stagedTotal = files.filter(f => f.staged).length;
	const shown = files.length > fileCap ? files.map((f, i) => ({ f, i })).sort((x, y) => rank(x.f) - rank(y.f) || x.i - y.i).map(x => x.f).slice(0, fileCap) : files;
	return { isRepo: true, root, branch, detached, upstream, ahead, behind, merging, operation: progress.operation, ...publish, fetchedAt: progress.fetchedAt, suggestedMessage: merging ? progress.message : undefined, files: shown, moreFiles: files.length - shown.length + (stRun.overflow ? 1 : 0), moreFilesApprox: stRun.overflow, stagedTotal, unpushed, canUndoCommit, stashes: stashList.length, stashList, prefix: prefix.startsWith('..') ? '' : prefix };
}

/** What git is in the middle of, the message it prepared, and when it last fetched, read from its own files. */
async function readProgress(root: string): Promise<{ operation?: RepoOperation; message?: string; fetchedAt?: number }> {
	const names = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'FETCH_HEAD', 'MERGE_MSG'];
	const r = await run(['rev-parse', ...names.flatMap(name => ['--git-path', name])], root);
	if (r.code !== 0) {
		return {};
	}
	const [mergeHead, rebaseMerge, rebaseApply, cherryPick, revert, fetchHead, mergeMsg] = r.stdout.split('\n').map(line => path.resolve(root, line.trim()));
	const operation: RepoOperation | undefined = fs.existsSync(rebaseMerge) || fs.existsSync(rebaseApply) ? 'rebase'
		: fs.existsSync(mergeHead) ? 'merge'
			: fs.existsSync(cherryPick) ? 'cherry-pick'
				: fs.existsSync(revert) ? 'revert' : undefined;
	let message: string | undefined;
	let fetchedAt: number | undefined;
	try {
		if (operation === 'merge') {
			message = fs.readFileSync(mergeMsg, 'utf8').split(/\r?\n/).filter(line => !line.startsWith('#')).join('\n').trim();
		}
	} catch {
		message = undefined;
	}
	try {
		fetchedAt = fs.statSync(fetchHead).mtimeMs;
	} catch {
		fetchedAt = undefined;
	}
	return { operation, message, fetchedAt };
}

/** How many parents the newest commit has; 0 for the first one or an empty repository. */
async function parentCount(root: string): Promise<number> {
	const r = await run(['rev-list', '--parents', '--max-count=1', 'HEAD'], root);
	return r.code === 0 ? r.stdout.trim().split(' ').length - 1 : 0;
}

/** Whether the branch is really published under its own name, and where publishing would send it. */
async function publishing(root: string, branch: string | undefined, upstream: string | undefined, gone: boolean): Promise<{ tracksOther?: boolean; pushTarget?: string }> {
	if (!branch) {
		return {};
	}
	let remote = '';
	let tracksOther = false;
	if (upstream) {
		const r = await run(['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`], root);
		const [name = '', ref = ''] = r.stdout.trim().split('\0');
		remote = name === '.' ? '' : name;
		tracksOther = gone || (r.code === 0 && ref !== `refs/heads/${branch}`) || name === '.';
		if (!tracksOther) {
			return {};
		}
	}
	if (!remote) {
		const remotes = (await run(['remote'], root)).stdout.split('\n').filter(Boolean);
		remote = remotes.includes('origin') ? 'origin' : remotes[0] ?? '';
	}
	return { tracksOther, pushTarget: remote ? `${remote}/${branch}` : undefined };
}

async function listUnpushed(root: string, upstream: string | undefined): Promise<RepoCommit[]> {
	const range = upstream ? [`${upstream}..HEAD`] : ['HEAD', '--not', '--remotes'];
	const r = await run(['log', ...range, `--max-count=${UNPUSHED_CAP}`, '--format=%h%x00%s'], root);
	if (r.code !== 0) {
		return [];
	}
	return r.stdout.split('\n').filter(Boolean).map(line => {
		const [hash, subject] = line.split('\0');
		return { hash, subject: subject ?? '' };
	});
}

/** Parses a unified diff into rows; everything before the first hunk header is dropped. */
export function parseUnifiedDiff(text: string): FileDiff {
	if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch/m.test(text)) {
		return { rows: [], binary: true, truncated: false };
	}
	let truncated = false;
	if (text.length > TEXT_CAP) {
		text = text.slice(0, TEXT_CAP);
		truncated = true;
	}
	const rows: DiffRow[] = [];
	let o = 0;
	let n = 0;
	let inHunk = false;
	let hunk = 0;
	for (const line of text.split('\n')) {
		const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (h) {
			o = Number(h[1]);
			n = Number(h[2]);
			inHunk = true;
			rows.push({ k: 'h', t: line, i: hunk++ });
		} else if (!inHunk || line.startsWith('\\')) {
			continue;
		} else if (line.startsWith('+')) {
			rows.push({ k: 'a', n: n++, t: line.slice(1) });
		} else if (line.startsWith('-')) {
			rows.push({ k: 'd', o: o++, t: line.slice(1) });
		} else if (line.startsWith(' ')) {
			rows.push({ k: 'c', o: o++, n: n++, t: line.slice(1) });
		}
	}
	return { rows, binary: false, truncated, hunkable: false };
}

/** True when `abs` is a symbolic link, which the viewer refuses (it could point outside the project). */
function isSymlink(abs: string): boolean {
	try {
		return fs.lstatSync(abs).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * The diff of one file: `staged` (index vs HEAD), `unstaged` (working tree vs index), `untracked`
 * (whole file as added) or `conflict` (the file with git's markers, each side marked). `from` is a
 * staged rename's old name: without it the whole file would show as added.
 */
export async function diff(cwd: string, rel: string, area: 'staged' | 'unstaged' | 'untracked' | 'conflict', from?: string): Promise<FileDiff> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('This folder is not a git repository.', 'failed');
	}
	const file = safeRelPath(rel);
	if (area === 'conflict') {
		return conflictView(root, file);
	}
	const old = area === 'staged' && from ? safeRelPath(from) : undefined;
	const common = ['--no-color', '--no-ext-diff', '--no-textconv', '-U3'];
	let r: RunResult;
	if (area === 'untracked') {
		const abs = path.join(root, file);
		if (isSymlink(abs)) {
			return { rows: [], binary: false, truncated: false };
		}
		// A folder on the way that is a link or junction out of the project must not make a file elsewhere readable.
		if (!await staysInside(await fs.promises.realpath(root), abs)) {
			throw new GitError('This file is outside the project.', 'path');
		}
		// `--no-index` exits 1 when the files differ, which is the normal case here.
		r = await run(['diff', '--no-index', ...common, '--', process.platform === 'win32' ? 'NUL' : '/dev/null', file], root, undefined, undefined, { maxBuffer: DIFF_BUFFER });
	} else {
		r = await run(['diff', ...(area === 'staged' ? ['--cached'] : []), ...common, ...(old ? ['-M'] : []), '--', ...(old ? [old] : []), file], root, undefined, undefined, { maxBuffer: DIFF_BUFFER });
	}
	if (!r.overflow && r.code !== 0 && !(area === 'untracked' && r.code === 1)) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || 'git diff failed', 'failed');
	}
	const parsed = parseUnifiedDiff(r.stdout);
	const truncated = parsed.truncated || r.overflow;
	return { ...parsed, truncated, hunkable: area !== 'untracked' && !old && !parsed.binary && !truncated && parsed.rows.length > 0, ...(old && !parsed.rows.length ? { note: `Renamed from ${old}, with no other change.` } : {}) };
}

/** Which sides of a conflict still have the file: `ours` is the version being merged into, `theirs` the one coming in. */
async function conflictSides(root: string, file: string): Promise<{ ours: boolean; theirs: boolean; any: boolean }> {
	const out = await ok(['ls-files', '-u', '-z', '--', file], root);
	const stages = out.split('\0').filter(Boolean).map(line => line.split('\t')[0].split(' ')[2]);
	return { ours: stages.includes('2'), theirs: stages.includes('3'), any: stages.length > 0 };
}

/** A conflicted file as it is on disk, with the marker lines and each side told apart. */
async function conflictView(root: string, file: string): Promise<FileDiff> {
	const sides = await conflictSides(root, file);
	const oneSided = sides.ours !== sides.theirs
		? sides.ours ? 'The incoming side deleted this file; the current side changed it.' : sides.theirs ? 'The current side deleted this file; the incoming side changed it.' : 'Both sides removed or renamed this file.'
		: undefined;
	if (!fs.existsSync(path.join(root, file))) {
		return { rows: [], binary: false, truncated: false, note: oneSided ?? 'This file is not on disk.' };
	}
	const { text, binary, truncated } = await fileText(root, file);
	if (binary) {
		return { rows: [], binary: true, truncated: false, note: oneSided };
	}
	const rows: DiffRow[] = [];
	let side: 'c' | 'o' | 't' = 'c';
	let markers = false;
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') {
		lines.pop();
	}
	lines.forEach((line, i) => {
		const n = i + 1;
		if (/^(<{7}|\|{7}|>{7})( |\r?$)/.test(line) || (side !== 'c' && /^={7}\r?$/.test(line))) {
			side = line[0] === '<' ? 'o' : line[0] === '=' ? 't' : 'c';
			markers = true;
			rows.push({ k: 'm', n, t: line });
		} else {
			rows.push({ k: side, n, t: line });
		}
	});
	return { rows, binary: false, truncated, note: oneSided ?? (markers ? undefined : 'No conflict markers are left in this file. Mark it resolved when it looks right.') };
}

/** Whether git's conflict markers are still in a file. */
async function hasMarkers(abs: string): Promise<boolean> {
	try {
		const text = await fs.promises.readFile(abs, 'latin1');
		return /^<{7}( |\r?$)/m.test(text) && /^>{7}( |\r?$)/m.test(text);
	} catch {
		return false;
	}
}

/**
 * Settles one conflicted file: `mark` accepts it as it is on disk (refused while conflict markers
 * are still in it, unless `force`), `ours` and `theirs` replace it with that side's version, or
 * remove it when that side had deleted it. The UI asks before the last two.
 */
export async function resolveConflict(cwd: string, rel: string, how: 'mark' | 'ours' | 'theirs', force = false): Promise<void> {
	const root = await requireRoot(cwd);
	const file = safeRelPath(rel);
	const sides = await conflictSides(root, file);
	if (!sides.any) {
		throw new GitError('That file has no conflict any more.', 'nothing');
	}
	if (how === 'mark') {
		if (!force && await hasMarkers(path.join(root, file))) {
			throw new GitError('Conflict markers (<<<<<<<) are still in this file.', 'markers');
		}
		await ok(['add', '-A', '--', file], root);
	} else if (sides[how]) {
		await ok(['checkout', `--${how}`, '--', file], root);
		await ok(['add', '-A', '--', file], root);
	} else {
		await ok(['rm', '-q', '-f', '--', file], root);
	}
}

/** Splits a one-file diff into its header and its hunks, each kept as raw text so it can be re-applied. */
function splitHunks(text: string): { header: string; hunks: string[] } {
	const lines = text.split('\n');
	const first = lines.findIndex(l => l.startsWith('@@ '));
	if (first < 0) {
		return { header: '', hunks: [] };
	}
	const header = lines.slice(0, first).join('\n') + '\n';
	const hunks: string[] = [];
	let cur: string[] = [];
	for (const line of lines.slice(first)) {
		if (line.startsWith('@@ ') && cur.length) {
			hunks.push(cur.join('\n') + '\n');
			cur = [];
		}
		cur.push(line);
	}
	while (cur.length && cur[cur.length - 1] === '') {
		cur.pop();
	}
	hunks.push(cur.join('\n') + '\n');
	return { header, hunks };
}

/**
 * Stages one hunk of a file (`area` unstaged), or takes one hunk back out of the index (`area`
 * staged). The patch is rebuilt here from git's own diff, never taken from the caller, and the
 * hunk header the user saw must still match, so a file that changed since is refused.
 */
export async function stageHunk(cwd: string, rel: string, area: 'staged' | 'unstaged', index: number, expectHeader: string): Promise<void> {
	const root = await requireRoot(cwd);
	const file = safeRelPath(rel);
	const r = await run(['diff', ...(area === 'staged' ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '-U3', '--', file], root, undefined, undefined, { encoding: 'latin1' });
	const { header, hunks } = splitHunks(r.stdout);
	const hunk = Number.isInteger(index) ? hunks[index] : undefined;
	// The patch is kept byte for byte (`latin1`), because a file in another encoding would otherwise be
	// staged with its letters replaced. Only the header is decoded, to compare it with what was on screen.
	if (!hunk || Buffer.from(hunk.split('\n')[0], 'latin1').toString('utf8') !== expectHeader) {
		throw new GitError('That file changed since you opened it. Pick the hunk again.', 'nothing');
	}
	const a = await run(['apply', '--cached', '--recount', ...(area === 'staged' ? ['--reverse'] : []), '-'], root, header + hunk, undefined, { encoding: 'latin1' });
	if (a.code !== 0) {
		throw new GitError(`${a.stderr}${a.stdout}`.trim() || 'git apply failed', 'failed');
	}
}

/**
 * Throws away the working-tree changes of the given files: a tracked file goes back to what is
 * staged (or committed), an untracked file is deleted. This is the one destructive call here;
 * the UI asks first.
 */
export async function discard(cwd: string, paths: string[]): Promise<void> {
	const root = await requireRoot(cwd);
	const st = await status(root, Infinity);
	const known = new Map(st.files.map(f => [f.path, f]));
	const fresh: string[] = [];
	const tracked: string[] = [];
	for (const p of paths.map(safeRelPath)) {
		const f = known.get(p);
		if (!f || f.conflict || f.submodule) {
			continue;
		}
		if (f.untracked) {
			fresh.push(p);
		} else if (f.unstaged) {
			tracked.push(p);
		}
	}
	// One failure (a file another program holds open) must not keep the rest from being discarded.
	let failure: unknown;
	for (const args of [...batches(tracked).map(group => ['restore', '--worktree', '--', ...group]), ...batches(fresh).map(group => ['clean', '-f', '-q', '--', ...group])]) {
		try {
			await ok(args, root);
		} catch (err) {
			failure ??= err;
		}
	}
	if (failure) {
		throw failure;
	}
}

/** Stormcoder's own folders: project memory and the journal live there, so a stash must never carry them off. */
const STASH_EXCLUDE = [':(exclude).stormcoder', ':(exclude).openvs'];

/**
 * Puts every change, untracked files included, on the stash and leaves a clean tree. The
 * stash is named with the branch and the time so the list says which is which; Stormcoder's
 * own `.stormcoder/` folder is left where it is.
 */
export async function stash(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	const label = `${st.branch ?? 'detached'}, ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
	const out = await ok(['stash', 'push', '--include-untracked', '-m', label, '--', '.', ...STASH_EXCLUDE], root, undefined, undefined, { glob: true });
	if (/No local changes to save/i.test(out)) {
		throw new GitError('Nothing to stash.', 'nothing');
	}
}

/** Only a real stash reference gets near git. */
function safeStashRef(ref: unknown): string {
	if (typeof ref !== 'string' || !/^stash@\{\d{1,4}\}$/.test(ref)) {
		throw new GitError('That is not a stash.', 'path');
	}
	return ref;
}

/**
 * A stash action's target: `stash@{n}`, or `stash@{n}#<sha>` as the Changes view sends it. With a
 * sha the ref is resolved again first and must still be that stash commit, because positions
 * shift when another stash is dropped or pushed and a drop cannot be undone.
 */
async function checkedStashRef(root: string, target: unknown): Promise<string> {
	if (typeof target !== 'string') {
		throw new GitError('That is not a stash.', 'path');
	}
	const [rawRef, sha] = target.split('#');
	const ref = safeStashRef(rawRef);
	if (sha !== undefined) {
		const now = await run(['rev-parse', '-q', '--verify', ref], root);
		if (!/^[0-9a-f]{7,64}$/i.test(sha) || now.code !== 0 || now.stdout.trim() !== sha) {
			throw new GitError('The stash list changed, reopen it.', 'nothing');
		}
	}
	return ref;
}

/** Splits a multi-file diff and parses each file's hunks. */
export function parseMultiDiff(text: string): StashDiff {
	let truncated = false;
	if (text.length > TEXT_CAP) {
		text = text.slice(0, TEXT_CAP);
		truncated = true;
	}
	const files: StashDiff['files'] = [];
	for (const chunk of text.split(/^(?=diff --git )/m)) {
		const m = /^diff --git (?:"a\/(?:[^"\\]|\\.)*"|a\/.+?) (?:"b\/((?:[^"\\]|\\.)*)"|b\/(.+))$/m.exec(chunk);
		if (!m) {
			continue;
		}
		const parsed = parseUnifiedDiff(chunk);
		// A name with a quote, a tab or a backslash in it is quoted whatever `core.quotePath` says.
		files.push({ path: m[2] ?? m[1].replace(/\\(["\\])/g, '$1').replace(/\\t/g, '\t').replace(/\\n/g, '\n'), rows: parsed.rows, binary: parsed.binary });
	}
	return { files, truncated };
}

/** What a stash holds, file by file (untracked files included where git can show them). */
export async function stashShow(cwd: string, ref: string): Promise<StashDiff> {
	const root = await requireRoot(cwd);
	const name = await checkedStashRef(root, ref);
	const args = ['--no-color', '--no-ext-diff', '--no-textconv'];
	let r = await run(['stash', 'show', '-p', '--include-untracked', ...args, name], root);
	if (r.code !== 0) {
		// Older git has no --include-untracked for show: the tracked part is still worth seeing.
		r = await run(['stash', 'show', '-p', ...args, name], root);
	}
	if (r.code !== 0) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || 'git stash show failed', 'failed');
	}
	return parseMultiDiff(r.stdout);
}

/** Restores a stash. `pop` drops it afterwards; `apply` keeps it. git keeps it either way if the restore conflicts. */
export async function stashRestore(cwd: string, ref: string, drop: boolean): Promise<void> {
	const root = await requireRoot(cwd);
	const r = await run(['stash', drop ? 'pop' : 'apply', await checkedStashRef(root, ref)], root);
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim();
		throw new GitError(`${output || 'git stash failed'}\n\nThe stash was kept. Resolve the conflicts, then drop it when you are done.`, 'conflict');
	}
}

/** Deletes a stash for good. The UI asks first. */
export async function stashDrop(cwd: string, ref: string): Promise<void> {
	const root = await requireRoot(cwd);
	await ok(['stash', 'drop', await checkedStashRef(root, ref)], root);
}

/**
 * The site behind a remote's host name: `ssh.github.com` (ssh over port 443) and the aliases people
 * give a second account in their ssh config (`github-work`, `github.com-work`) are the site itself.
 */
function knownHost(host: string): string {
	const name = host.toLowerCase();
	for (const [site, word] of [['github.com', 'github'], ['gitlab.com', 'gitlab'], ['bitbucket.org', 'bitbucket']]) {
		if (name === `ssh.${site}` || name === `altssh.${site}` || name.startsWith(`${site}-`) || (!name.includes('.') && new RegExp(`^${word}([-_]|$)`).test(name))) {
			return site;
		}
	}
	return name;
}

/** The page that opens a pull request (or merge request) for the current branch on its host. */
export async function pullRequestUrl(cwd: string): Promise<string> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.branch) {
		throw new GitError('Check out a branch first.', 'detached');
	}
	const remote = (st.tracksOther ? st.pushTarget : st.upstream)?.split('/')[0] ?? 'origin';
	const r = await run(['remote', 'get-url', remote], root);
	const m = r.code === 0 ? /^(?:https?:\/\/(?:[^@/]+@)?|git@|ssh:\/\/(?:[^@/]+@)?)([^/:]+)(?::\d+(?=\/))?[/:](.+?)(?:\.git)?\/?$/.exec(r.stdout.trim()) : null;
	if (!m) {
		throw new GitError('This repository has no remote to open a pull request on.', 'no-remote');
	}
	const [, rawHost, repoPath] = m;
	const host = knownHost(rawHost);
	const branch = encodeURIComponent(st.branch);
	if (host === 'github.com') {
		return `https://github.com/${repoPath}/compare/${branch}?expand=1`;
	}
	if (host === 'gitlab.com') {
		return `https://gitlab.com/${repoPath}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${branch}`;
	}
	if (host === 'bitbucket.org') {
		return `https://bitbucket.org/${repoPath}/pull-requests/new?source=${branch}`;
	}
	throw new GitError(`Opening a pull request is supported for GitHub, GitLab and Bitbucket, not ${host}.`, 'no-remote');
}

/** The current text of a file in the project, for the Files tab. Refuses links, folders and anything outside the repository. */
export async function fileText(cwd: string, rel: string): Promise<FileText> {
	const root = (await readableRoot(cwd)) ?? path.resolve(cwd);
	const file = safeRelPath(rel);
	const abs = path.join(root, file);
	if (isSymlink(abs)) {
		throw new GitError('Links are not opened here.', 'path');
	}
	let real: string;
	try {
		real = fs.realpathSync(abs);
	} catch {
		throw new GitError('This file is not on disk any more.', 'path');
	}
	if (!real.startsWith(fs.realpathSync(root) + path.sep)) {
		throw new GitError('Paths must be inside the project.', 'path');
	}
	const stat = fs.statSync(real);
	if (!stat.isFile()) {
		throw new GitError('That is not a file.', 'path');
	}
	const fd = fs.openSync(real, 'r');
	try {
		const buf = Buffer.alloc(Math.min(stat.size, TEXT_CAP));
		fs.readSync(fd, buf, 0, buf.length, 0);
		if (buf.includes(0)) {
			return { text: '', binary: true, truncated: false };
		}
		return { text: buf.toString('utf8'), binary: false, truncated: stat.size > TEXT_CAP };
	} finally {
		fs.closeSync(fd);
	}
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', '.stormcoder']);

/** Every file in the project (tracked and untracked, minus ignored ones), relative paths, capped. */
export async function listFiles(cwd: string): Promise<{ files: string[]; truncated: boolean }> {
	const root = await readableRoot(cwd);
	let files: string[];
	if (root) {
		const out = await ok(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root);
		files = [...new Set(out.split('\0').filter(Boolean))].sort();
	} else {
		files = [];
		const walk = (dir: string, prefix: string): void => {
			if (files.length > TREE_CAP) {
				return;
			}
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				// An unreadable folder is left out; it must not fail the listing of the rest.
				return;
			}
			for (const e of entries) {
				if (e.isDirectory() && !SKIP_DIRS.has(e.name)) {
					walk(path.join(dir, e.name), `${prefix}${e.name}/`);
				} else if (e.isFile()) {
					files.push(`${prefix}${e.name}`);
				}
			}
		};
		walk(cwd, '');
		files.sort();
	}
	return { files: files.slice(0, TREE_CAP), truncated: files.length > TREE_CAP };
}

/** Where `cwd` is below the repository root, with `/`. Resolved by the system: git names the root in full, while `cwd` may hold a link or a Windows short name. */
function placeInside(root: string, cwd: string): string {
	return path.relative(fs.realpathSync.native(root), fs.realpathSync.native(cwd)).split(path.sep).join('/');
}

/**
 * The project's files for `@` mentions, relative to `cwd` (not to the repository root, which can be a
 * folder above it), and which of them git sees changed.
 */
export async function mentionFiles(cwd: string): Promise<{ files: string[]; changed: string[] }> {
	const { files } = await listFiles(cwd);
	const root = (await readableRoot(cwd)) ?? path.resolve(cwd);
	const prefix = fs.existsSync(cwd) ? placeInside(root, cwd) : '';
	const within = (list: readonly string[]): string[] => (prefix ? list.filter(f => f.startsWith(prefix + '/')).map(f => f.slice(prefix.length + 1)) : [...list]);
	let changed: string[] = [];
	try {
		changed = within((await status(cwd)).files.map(f => f.path));
	} catch {
		changed = [];
	}
	return { files: within(files), changed };
}

/** Stages the given paths (including deletions). */
export async function stage(cwd: string, paths: string[]): Promise<void> {
	const root = await requireRoot(cwd);
	// An empty list must mean "nothing", never "everything": `git add -A --` alone stages the whole tree.
	if (!paths.length) { return; }
	for (const group of batches(paths.map(safeRelPath))) {
		const args = ['add', '-A', '--'];
		const r = await run([...args, ...group], root);
		if (r.code === 0) {
			continue;
		}
		const output = `${r.stderr}${r.stdout}`.trim();
		if (!/did not match any files/i.test(output)) {
			throw new GitError(output || 'git add failed', 'failed');
		}
		// git stages nothing at all when one path is gone (a temporary file, while an agent runs):
		// leave out what is not there any more and stage the rest.
		const now = new Set((await status(root, Infinity)).files.map(f => f.path));
		const left = group.filter(p => now.has(p));
		if (left.length) {
			await ok([...args, ...left], root);
		}
	}
}

/** Takes the given paths out of the index; the working tree is untouched. */
export async function unstage(cwd: string, paths: string[]): Promise<void> {
	const root = await requireRoot(cwd);
	// Likewise: a bare `git reset` unstages everything.
	if (!paths.length) { return; }
	for (const group of batches(paths.map(safeRelPath))) {
		await ok(['reset', '-q', '--', ...group], root);
	}
}

async function requireRoot(cwd: string): Promise<string> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('This folder is not a git repository.', 'failed');
	}
	return root;
}

/** The commit, push or pull in flight, so the view's Cancel can stop it. */
let longAbort: AbortController | undefined;

/** Stops the commit, push or pull that is running, if any, with the hooks it started. */
export function cancelNetwork(): void {
	longAbort?.abort();
}

/** Runs a git command with no time limit, stoppable through {@link cancelNetwork}. */
async function cancellableRun(args: string[], root: string, opts: Pick<LongOptions, 'input' | 'env'> = {}): Promise<RunResult> {
	const controller = new AbortController();
	longAbort = controller;
	try {
		const r = await runLong(args, root, { ...opts, signal: controller.signal });
		if (controller.signal.aborted && r.code !== 0) {
			throw new GitError('Cancelled.', 'nothing');
		}
		return r;
	} finally {
		if (longAbort === controller) {
			longAbort = undefined;
		}
	}
}

/** Classifies a failed commit or push from git's own words. */
function classify(output: string, fallback: GitError['kind']): GitError['kind'] {
	if (/tell me who you are|empty ident name|unable to auto-detect email/i.test(output)) {
		return 'identity';
	}
	// `failed to push some refs` follows every failed push, so it says nothing about the reason.
	if (/\[remote rejected\]/i.test(output)) {
		return 'refused';
	}
	if (/non-fast-forward|fetch first|\[rejected\][^\n]*\(stale info\)/i.test(output)) {
		return 'rejected';
	}
	return fallback;
}

/** Whether a failure is git's own and not a hook's, although the repository has hooks: signing, or a lock another git holds. */
function notAHook(output: string): boolean {
	return /failed to sign the data|gpg failed to sign|signing failed|index\.lock': File exists/i.test(output);
}

/** Git's words about a lock file, with what to do about it. */
function explainLock(root: string, output: string): string {
	const file = /'([^'\n]*\.lock)': File exists/.exec(output)?.[1];
	if (!file) {
		return output;
	}
	let age = '';
	try {
		const minutes = Math.floor((Date.now() - fs.statSync(path.resolve(root, file)).mtimeMs) / 60_000);
		age = minutes >= 1 ? ` It is ${minutes} minute${minutes === 1 ? '' : 's'} old.` : '';
	} catch {
		return 'Another git command was using this repository. Try again.';
	}
	return `Another git command is using this repository, or one was stopped halfway.\nWait for it to finish and try again.${age} If no git command is running, delete this file: ${file}`;
}

/** Hooks that can veto or follow a commit or merge, and the ones that can stop a push. */
const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-rewrite', 'pre-auto-gc'];
const PUSH_HOOKS = ['pre-push', 'reference-transaction'];

/** True when the repository has one of these hooks. A hook's output is its own words, so the failure is recognised by the hook existing, not by the text. */
async function hasHook(root: string, names: readonly string[]): Promise<boolean> {
	const r = await run(['rev-parse', '--git-path', 'hooks'], root);
	if (r.code !== 0) {
		return false;
	}
	const dir = path.resolve(root, r.stdout.trim());
	return names.some(name => fs.existsSync(path.join(dir, name)) || fs.existsSync(path.join(dir, name + '.exe')) || fs.existsSync(path.join(dir, name + '.cmd')));
}

/** Commits what is staged with `message`. Hooks run; they are never skipped. */
export async function commit(cwd: string, message: string): Promise<{ hash: string }> {
	const root = await requireRoot(cwd);
	const text = message.trim();
	if (!text) {
		throw new GitError('Write a commit message first.', 'nothing');
	}
	const st = await status(root);
	if (st.files.some(f => f.conflict)) {
		throw new GitError('Resolve the conflicts before committing.', 'conflict');
	}
	// A merge whose conflicts were all settled for the current side has nothing staged and still needs its commit.
	if (!st.stagedTotal && !st.merging) {
		throw new GitError('Nothing is staged.', 'nothing');
	}
	const r = await cancellableRun(['commit', '-F', '-'], root, { input: text + '\n' });
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim();
		const kind = classify(output, 'failed');
		throw new GitError(explainLock(root, output) || 'git commit failed', kind === 'failed' && !notAHook(output) && await hasHook(root, COMMIT_HOOKS) ? 'hook' : kind);
	}
	return { hash: (await ok(['rev-parse', '--short', 'HEAD'], root)).trim() };
}

/**
 * Pushes the current branch with a plain `git push`, or with `publish` creates its upstream on
 * `origin` (or the only remote). Has no way to force.
 */
export async function push(cwd: string, publish: boolean): Promise<{ target: string }> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.branch) {
		throw new GitError('Check out a branch before pushing.', 'detached');
	}
	let args: string[];
	let target: string;
	if (st.upstream && !st.tracksOther) {
		args = ['push'];
		target = st.upstream;
	} else if (publish) {
		if (!st.pushTarget) {
			throw new GitError('This repository has no remote to push to.', 'no-remote');
		}
		target = st.pushTarget;
		args = ['push', '--set-upstream', target.slice(0, -st.branch.length - 1), st.branch];
	} else {
		throw new GitError('This branch is not on a remote yet. Publish it first.', 'no-remote');
	}
	const r = await cancellableRun(args, root);
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim();
		const kind = classify(output, 'failed');
		if (kind === 'rejected') {
			// A refused push does not say how far behind the branch is; asking the remote does. Best effort.
			await fetchUpstream(root, true).catch(() => undefined);
		}
		if (kind === 'refused') {
			const said = output.split('\n').filter(line => /^remote:/.test(line)).map(line => line.replace(/^remote:\s?/, '').trimEnd()).filter(line => line.trim());
			const why = /\[remote rejected\][^\n]*\(([^)\n]*)\)/.exec(output)?.[1];
			throw new GitError([...(why ? [`The server refused the push: ${why}`] : ['The server refused the push']), ...said].join('\n'), kind);
		}
		throw new GitError(output || 'git push failed', kind === 'failed' && !/could not read (username|password)|authentication failed|permission denied|could not resolve host|unable to access|could not read from remote/i.test(output) && await hasHook(root, PUSH_HOOKS) ? 'hook' : kind);
	}
	return { target };
}

/**
 * Asks the branch's remote for news without touching any file or branch of the user's. In the
 * `background` nothing may open a window or wait for an answer, so a remote that wants a sign-in
 * simply fails.
 */
export async function fetchUpstream(cwd: string, background: boolean): Promise<void> {
	const root = await requireRoot(cwd);
	const env: NodeJS.ProcessEnv = {};
	const quiet: string[] = [];
	if (background) {
		env.GCM_INTERACTIVE = 'never';
		env.SSH_ASKPASS_REQUIRE = 'never';
		env.SSH_ASKPASS = '';
		quiet.push('-c', 'core.askPass=');
		if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH && (await run(['config', '--get', 'core.sshCommand'], root)).code !== 0) {
			env.GIT_SSH_COMMAND = 'ssh -oBatchMode=yes';
		}
	}
	const r = background ? await runLong([...quiet, 'fetch', '--quiet'], root, { env, timeoutMs: FETCH_TIMEOUT_MS }) : await cancellableRun(['fetch'], root);
	if (r.code !== 0) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || 'git fetch failed', 'failed');
	}
}

/**
 * Brings in the upstream's commits. By default only when that is a fast-forward; when both sides
 * have commits it fails with `diverged` and the user picks `merge` or `rebase`. A conflict leaves
 * the merge or rebase in progress, to be resolved or abandoned.
 */
export async function pull(cwd: string, how: 'ff' | 'merge' | 'rebase' = 'ff'): Promise<void> {
	const root = await requireRoot(cwd);
	const args = how === 'merge' ? ['pull', '--no-rebase', '--ff', '--no-edit'] : how === 'rebase' ? ['pull', '--rebase'] : ['pull', '--ff-only'];
	const r = await cancellableRun(args, root, { env: { GIT_EDITOR: 'true' } });
	if (r.code === 0) {
		return;
	}
	const output = `${r.stderr}${r.stdout}`.trim();
	if (how === 'ff' && /not possible to fast-forward|diverging branches|divergent branches/i.test(output)) {
		throw new GitError('Your branch and the remote both have new commits.', 'diverged');
	}
	if ((await status(root)).files.some(f => f.conflict)) {
		throw new GitError(`The ${how === 'rebase' ? 'rebase' : 'merge'} stopped on conflicts. Resolve them below, or abort to go back to where you were.`, 'conflict');
	}
	throw new GitError(explainLock(root, output) || 'git pull failed', 'failed');
}

/**
 * Takes back the newest commit, keeping its changes staged, and returns its message. Only for a
 * commit that is not pushed yet, has one parent, and is not part of a rebase or merge in progress.
 */
export async function undoCommit(cwd: string): Promise<{ message: string }> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.canUndoCommit) {
		throw new GitError(st.operation ? `Finish or abort the ${st.operation} first.` : 'The newest commit is already pushed, is a merge, or is the first one, so it cannot be undone here.', 'nothing');
	}
	const message = (await ok(['log', '-1', '--format=%B'], root)).trim();
	await ok(['reset', '--soft', 'HEAD~1'], root);
	return { message };
}

/** Carries on with a rebase, cherry-pick or revert once its conflicts are resolved. A merge is finished by committing it. */
export async function continueOperation(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.operation || st.operation === 'merge') {
		throw new GitError('There is nothing to continue.', 'nothing');
	}
	if (st.files.some(f => f.conflict)) {
		throw new GitError('Resolve the conflicts first.', 'conflict');
	}
	// The prepared message is kept as it is: an editor would open where nobody can see it.
	const r = await cancellableRun([st.operation, '--continue'], root, { env: { GIT_EDITOR: 'true' } });
	if (r.code !== 0) {
		if ((await status(root)).files.some(f => f.conflict)) {
			throw new GitError(`The ${st.operation} stopped on the next conflict.`, 'conflict');
		}
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || `git ${st.operation} --continue failed`, 'failed');
	}
}

/** Abandons the merge, rebase, cherry-pick or revert in progress and goes back to where it started. The UI asks first. */
export async function abortOperation(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	const { operation } = await status(root);
	if (!operation) {
		throw new GitError('There is nothing to abort.', 'nothing');
	}
	await ok([operation, '--abort'], root);
}

/**
 * The staged diff for a model prompt: `--stat` first, then each file's own diff cut to
 * `perFileChars`, with a file `mayShow` refuses replaced by a one-line marker so its contents
 * never leave this process. Bounded in files and in output, so a huge diff cannot fail the call.
 */
export async function stagedDiffForPrompt(cwd: string, mayShow: (path: string) => boolean, perFileChars = 3000, maxFiles = 60): Promise<string> {
	const root = await requireRoot(cwd);
	const names = (await run(['diff', '--cached', '--name-only', '-z', '--no-renames'], root)).stdout.split('\0').filter(Boolean);
	if (!names.length) {
		return '';
	}
	const stat = await run(['diff', '--cached', '--stat=120', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'], root, undefined, undefined, { maxBuffer: 1024 * 1024 });
	const parts: string[] = [stat.stdout.trim() ? stat.stdout.trim() + '\n' : ''];
	for (const rel of names.slice(0, maxFiles)) {
		if (!mayShow(rel)) {
			parts.push(`[protected file changed: ${rel}]\n`);
			continue;
		}
		const r = await run(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U2', '--', rel], root, undefined, undefined, { maxBuffer: 1024 * 1024 });
		const text = r.stdout;
		parts.push(text.length > perFileChars ? `${text.slice(0, perFileChars)}\n… [${rel}: diff cut, ${text.length} characters]\n` : text);
	}
	if (names.length > maxFiles) {
		parts.push(`… and ${names.length - maxFiles} more file(s)\n`);
	}
	return parts.join('\n');
}

/** The staged diff as text, for drafting a commit message. */
export async function stagedDiff(cwd: string): Promise<string> {
	const root = await requireRoot(cwd);
	return ok(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv'], root);
}

/** Limits for {@link workingTreeSections} and {@link renderSections}. */
export interface WorkingTreeDiffLimits {
	/** Longest result, in characters; the rest is replaced by a marker. Also the longest single file. */
	readonly maxChars: number;
	/** Most new (untracked) files included. */
	readonly maxNewFiles: number;
	/** Longest new file included whole, in bytes. */
	readonly maxNewFileBytes: number;
	/** Deadline for each git command, in ms; the process is killed when it passes. Defaults to git's usual one. */
	readonly timeoutMs?: number;
}

const DEFAULT_DIFF_LIMITS: WorkingTreeDiffLimits = { maxChars: 60_000, maxNewFiles: 20, maxNewFileBytes: 20_000 };

/** One file's part of a working-tree diff. `key` identifies the file; `text` is what changed in it. */
export interface DiffSection {
	readonly key: string;
	readonly text: string;
}

/**
 * Everything the working tree changed since the last commit, one section per file: staged and
 * unstaged edits, plus the new files git does not yet track (shown as all-added). Read-only: the
 * index is not touched. Each section is bounded, so a generated file cannot flood a model request.
 */
export async function workingTreeSections(cwd: string, limits: WorkingTreeDiffLimits = DEFAULT_DIFF_LIMITS): Promise<DiffSection[]> {
	const root = await requireRoot(cwd);
	const flags = ['--no-color', '--no-ext-diff', '--no-textconv'];
	let tracked: string;
	try {
		tracked = await ok(['diff', 'HEAD', ...flags], root, undefined, limits.timeoutMs);
	} catch {
		// A repository with no commit yet has no HEAD: staged and unstaged changes are separate then.
		tracked = (await ok(['diff', '--cached', ...flags], root, undefined, limits.timeoutMs)) + (await ok(['diff', ...flags], root, undefined, limits.timeoutMs));
	}
	const cap = (text: string): string => (text.length > limits.maxChars ? `${text.slice(0, limits.maxChars)}\n… [file diff truncated, ${text.length} characters]\n` : text);
	// Only after a real newline. `^` with the m flag also matches after a lone carriage return
	// or a Unicode line separator, which a file's own text can contain: a line of content must
	// never be able to open a section under a header of its choosing.
	const sections: DiffSection[] = tracked.split(/(?<=\n)(?=diff --git )/)
		.filter(chunk => chunk.startsWith('diff --git '))
		.map(chunk => ({ key: chunk.slice(0, chunk.indexOf('\n') >= 0 ? chunk.indexOf('\n') : undefined), text: cap(chunk) }));
	const fresh = (await ok(['ls-files', '--others', '--exclude-standard', '-z'], root, undefined, limits.timeoutMs)).split('\0').filter(Boolean);
	for (const rel of fresh.slice(0, limits.maxNewFiles)) {
		const file = path.join(root, rel);
		const outside = path.relative(root, file);
		if (outside === '..' || outside.startsWith(`..${path.sep}`) || path.isAbsolute(outside)) {
			continue;
		}
		const key = `new file ${rel}`;
		try {
			// lstat, not stat: a link in the project must not make a file elsewhere part of the diff.
			const stat = await fs.promises.lstat(file);
			if (stat.isSymbolicLink()) {
				sections.push({ key, text: `new symbolic link ${rel} (not followed)\n` });
				continue;
			}
			if (!stat.isFile() || stat.size > limits.maxNewFileBytes) {
				sections.push({ key, text: `new file ${rel} (${stat.size} bytes, not shown)\n` });
				continue;
			}
			const text = await fs.promises.readFile(file, 'utf8');
			if (text.includes('\u0000')) {
				sections.push({ key, text: `new binary file ${rel} (not shown)\n` });
				continue;
			}
			sections.push({ key, text: `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${text.split('\n').map(line => `+${line}`).join('\n')}\n` });
		} catch {
			// vanished or unreadable between listing and reading: nothing to review
		}
	}
	if (fresh.length > limits.maxNewFiles) {
		sections.push({ key: 'more new files', text: `… and ${fresh.length - limits.maxNewFiles} more new file(s)\n` });
	}
	return sections;
}

/** The sections of `after` that are new or different from the same file's section in `before`. */
export function changedSections(before: readonly DiffSection[], after: readonly DiffSection[]): DiffSection[] {
	const earlier = new Map(before.map(section => [section.key, section.text]));
	return after.filter(section => earlier.get(section.key) !== section.text);
}

/** Joins sections into one text, cut at `maxChars` with a marker saying so. */
export function renderSections(sections: readonly DiffSection[], maxChars = DEFAULT_DIFF_LIMITS.maxChars): string {
	const all = sections.map(section => section.text).join('\n');
	return all.length > maxChars ? `${all.slice(0, maxChars)}\n… [diff truncated, ${all.length} characters in total]\n` : all;
}

/** The whole working-tree change as text. See {@link workingTreeSections}. */
export async function workingTreeDiff(cwd: string, limits: WorkingTreeDiffLimits = DEFAULT_DIFF_LIMITS): Promise<string> {
	return renderSections(await workingTreeSections(cwd, limits), limits.maxChars);
}

// ---- Per-chat worktrees --------------------------------------------------------------------

/** A chat's own checkout of the repository: where it is, and the branch it is on. */
export interface Worktree {
	/** The folder to work in: the opened folder's place inside the checkout, which is the checkout itself unless a subfolder is open. */
	readonly path: string;
	readonly branch: string;
	/** What git said although the worktree was created (a `post-checkout` hook that failed). */
	readonly note?: string;
}

/**
 * The branch a chat's worktree is created on: `stormcoder/<words from the title>-<id>`. Only
 * lowercase letters, digits and dashes survive from the title, so the name is always a valid
 * ref whatever the user typed; the id keeps two chats with the same title apart.
 */
export function worktreeBranchName(title: string, id: string): string {
	const slug = (text: string, max: number) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
	const words = slug(title, 32) || 'chat';
	const tail = slug(id, 8) || 'x';
	return `stormcoder/${words}-${tail}`;
}

/**
 * Creates a worktree of the repository containing `cwd` at `dir`, on a new branch `branch`
 * cut from the current `HEAD`. `dir` must not exist yet. Throws a {@link GitError} when
 * `cwd` is not in a repository, the repository has no commit to branch from, or the branch
 * already exists. When `cwd` is a subfolder of the repository, the returned path is that same
 * subfolder of the worktree, so the chat sees the project it was started from and nothing above it.
 */
export async function addWorktree(cwd: string, dir: string, branch: string): Promise<Worktree> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('A worktree needs a git repository. This folder is not one.', 'failed');
	}
	if ((await run(['rev-parse', '--verify', '--quiet', 'HEAD'], root)).code !== 0) {
		throw new GitError('A worktree needs at least one commit to start from.', 'nothing');
	}
	if ((await run(['check-ref-format', '--branch', branch], root)).code !== 0) {
		throw new GitError(`Not a valid branch name: ${branch}`, 'failed');
	}
	if (fs.existsSync(dir)) {
		throw new GitError('The worktree folder already exists.', 'path');
	}
	fs.mkdirSync(path.dirname(dir), { recursive: true });
	const prefix = (await ok(['rev-parse', '--show-prefix'], cwd)).replace(/\r?\n$/, '').replace(/\/$/, '');
	// The app's data folder is already a long path on Windows; a deep repository inside it can pass the old limit.
	const r = await run(['-c', 'core.longpaths=true', 'worktree', 'add', '-b', branch, dir, 'HEAD'], root);
	let note: string | undefined;
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim() || 'git worktree failed';
		// A failing `post-checkout` hook is reported after the checkout is complete: the worktree is there and usable.
		const head = fs.existsSync(dir) ? await run(['symbolic-ref', '--short', 'HEAD'], dir) : undefined;
		const complete = head?.code === 0 && head.stdout.trim() === branch && (await run(['diff', '--quiet', 'HEAD'], dir)).code === 0;
		if (!complete) {
			if (fs.existsSync(dir)) {
				await run(['worktree', 'remove', dir], root);
			}
			await run(['worktree', 'prune'], root);
			throw new GitError(output, 'failed');
		}
		note = output;
	}
	const folder = path.join(path.resolve(dir), ...prefix.split('/').filter(Boolean));
	// The opened subfolder may hold nothing git tracks, and then is not in the checkout.
	fs.mkdirSync(folder, { recursive: true });
	return { path: folder, branch, ...(note ? { note } : {}) };
}

/**
 * Whether removing a worktree would lose something: changed, staged or untracked files, or
 * commits made on a detached `HEAD` that no branch, tag or remote holds.
 */
export async function worktreeDirty(dir: string): Promise<boolean> {
	if ((await ok(['status', '--porcelain', '--untracked-files=normal'], dir)).trim().length > 0) {
		return true;
	}
	if ((await run(['symbolic-ref', '-q', 'HEAD'], dir)).code === 0) {
		return false;
	}
	return (await ok(['rev-list', '--max-count=1', 'HEAD', '--not', '--branches', '--tags', '--remotes'], dir)).trim().length > 0;
}

/** The checkout `dir` belongs to, when it is one of this repository's linked worktrees; `dir` may be a subfolder, or one that is gone. */
async function linkedWorktree(root: string, dir: string): Promise<string | undefined> {
	let at = path.resolve(dir);
	while (!fs.existsSync(at) && path.dirname(at) !== at) {
		at = path.dirname(at);
	}
	const real = (p: string): string => {
		try {
			return fs.realpathSync.native(p);
		} catch {
			return path.resolve(p);
		}
	};
	const top = await readableRoot(at);
	const list = (await ok(['worktree', 'list', '--porcelain'], root)).split(/\r?\n/).filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length));
	// The first entry is the repository's own folder, which is never removed.
	return top && list.slice(1).some(p => real(p) === real(top)) ? top : undefined;
}

/**
 * Removes a worktree's folder and keeps its branch. Never forced: git refuses when the
 * worktree has uncommitted changes, and that refusal is passed on. A folder that is already
 * gone is only pruned from git's records.
 */
export async function removeWorktree(cwd: string, dir: string): Promise<void> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('A worktree needs a git repository. This folder is not one.', 'failed');
	}
	const checkout = await linkedWorktree(root, dir);
	if (checkout) {
		await ok(['worktree', 'remove', checkout], root);
	}
	await run(['worktree', 'prune'], root);
}

/** What merging a worktree chat's branch into the project would do. */
export interface WorktreeMerge {
	/** The chat's branch, and the branch the project folder is on. */
	readonly branch: string;
	readonly into: string;
	readonly commits: RepoCommit[];
	/** The chat's folder has changes that are not committed, so they would not be part of the merge. */
	readonly dirty: boolean;
}

/** Reads what {@link mergeWorktree} would merge. `project` and `dir` must be checkouts of the same repository. */
export async function worktreeMergeInfo(project: string, dir: string): Promise<WorktreeMerge> {
	const [root, checkout] = [await requireRoot(project), await requireRoot(dir)];
	const common = async (at: string): Promise<string> => fs.realpathSync(path.resolve(at, (await ok(['rev-parse', '--git-common-dir'], at)).trim()));
	if (await common(root) !== await common(checkout)) {
		throw new GitError('This chat does not work in a worktree of the open project.', 'path');
	}
	const [into, from] = [await status(root), await status(checkout)];
	if (!from.branch) {
		throw new GitError('This chat\'s folder is not on a branch, so there is nothing to merge by name.', 'detached');
	}
	if (!into.branch) {
		throw new GitError('The project folder is not on a branch. Check one out first.', 'detached');
	}
	if (into.operation || into.files.some(f => f.conflict)) {
		throw new GitError(`The project folder is in the middle of a ${into.operation ?? 'merge'}. Finish or abort it first.`, 'conflict');
	}
	const log = await ok(['log', `refs/heads/${into.branch}..refs/heads/${from.branch}`, '--max-count=200', '--format=%h%x00%s'], root);
	const commits = log.split('\n').filter(Boolean).map(line => { const [hash, subject] = line.split('\0'); return { hash, subject: subject ?? '' }; });
	return { branch: from.branch, into: into.branch, commits, dirty: from.files.length > 0 };
}

/**
 * Merges a worktree chat's branch into the branch the project folder is on. Only committed work is
 * merged, and hooks run. On a conflict the merge is taken back at once, so the project is exactly as
 * it was; git itself refuses to start when the user's uncommitted changes are in the way.
 * `expectInto` is the branch the user was asked about: another one checked out since is refused.
 */
export async function mergeWorktree(project: string, dir: string, expectInto?: string): Promise<{ into: string; commits: number }> {
	const info = await worktreeMergeInfo(project, dir);
	if (expectInto !== undefined && info.into !== expectInto) {
		throw new GitError(`The project folder is on ${info.into} now, not ${expectInto}. Nothing was merged.`, 'moved');
	}
	if (info.dirty) {
		throw new GitError('Commit this chat\'s changes first. Only commits can be merged.', 'nothing');
	}
	if (!info.commits.length) {
		throw new GitError(`${info.into} already has everything from ${info.branch}.`, 'nothing');
	}
	const root = await requireRoot(project);
	const r = await runLong(['-c', 'merge.autoStash=false', 'merge', '--ff', '--no-edit', info.branch], root, { env: { GIT_EDITOR: 'true' } });
	if (r.code === 0) {
		return { into: info.into, commits: info.commits.length };
	}
	const output = `${r.stderr}${r.stdout}`.trim();
	const after = await status(root);
	const conflicts = after.files.filter(f => f.conflict).map(f => f.path);
	if (after.merging) {
		const undone = await run(['merge', '--abort'], root);
		if (undone.code !== 0) {
			throw new GitError(`The merge stopped and could not be taken back. The project folder is still in the middle of it.\n${undone.stderr.trim()}`, 'conflict');
		}
	}
	if (conflicts.length) {
		throw new GitError(`The merge was taken back, because ${conflicts.length === 1 ? 'a file conflicts' : `${conflicts.length} files conflict`} with ${info.into}. Your project is as it was.\n${conflicts.slice(0, 5).join('\n')}${conflicts.length > 5 ? `\nand ${conflicts.length - 5} more` : ''}\nAsk the agent in this chat to merge ${info.into} into its branch and resolve them, commit, then try again.`, 'conflict');
	}
	throw new GitError(explainLock(root, output) || 'git merge failed', 'failed');
}

// ---- The working tree's changes, one file at a time ------------------------------------------

/**
 * The paths the working tree changed since the last commit, exactly as git stores them: taken
 * from NUL-separated output, so no quoting, escaping or `a/… b/…` header has to be parsed.
 * A rename is listed as the old path and the new one. `untracked` are the files git does not
 * track yet.
 */
export async function changedPaths(cwd: string, timeoutMs?: number): Promise<{ tracked: string[]; untracked: string[]; hasHead: boolean }> {
	const root = await requireRoot(cwd);
	const list = async (args: string[]): Promise<string[]> => (await ok(args, root, undefined, timeoutMs)).split('\0').filter(Boolean);
	let tracked: string[];
	let hasHead = true;
	try {
		tracked = await list(['diff', 'HEAD', '--name-only', '-z', '--no-renames']);
	} catch {
		hasHead = false;
		tracked = [...await list(['diff', '--cached', '--name-only', '-z', '--no-renames']), ...await list(['diff', '--name-only', '-z', '--no-renames'])];
	}
	return { tracked: [...new Set(tracked)], untracked: await list(['ls-files', '--others', '--exclude-standard', '-z']), hasHead };
}

/**
 * Whether `file` is really inside `realRoot` once every link and junction on the way to it is
 * resolved. The last part of the path is not resolved (a link there is reported, not followed),
 * and a folder that no longer exists (a deleted file's) counts as inside: nothing is read there.
 */
async function staysInside(realRoot: string, file: string): Promise<boolean> {
	let dir: string;
	try {
		dir = await fs.promises.realpath(path.dirname(file));
	} catch {
		return true;
	}
	const rel = path.relative(realRoot, dir);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** One changed file: its path, and its diff, or `undefined` when the caller chose not to read it. */
export interface FileChange {
	readonly path: string;
	readonly text: string | undefined;
}

/** Limits for {@link changedFileDiffs}. */
export interface FileChangeLimits {
	/** Most files returned; the rest are counted in `more`. */
	readonly maxFiles: number;
	/** Longest diff of one file, in characters; the rest is replaced by a marker. */
	readonly maxChars: number;
	/** Deadline for each git command, in ms. */
	readonly timeoutMs?: number;
}

/**
 * What the working tree changed since the last commit, one entry per file, for a caller that
 * must decide file by file what may be shown (the phone's Changes view). Each file's diff is
 * asked of git on its own, by its exact path, so which file a piece of text belongs to is
 * never worked out from the text: nothing a file contains can make its lines appear under
 * another file's name. A rename is two entries, the old path deleted and the new one added.
 *
 * `mayShow` is asked before a file is read at all; for a path it refuses, `text` is
 * `undefined` and the file's contents never enter this process's output.
 */
export async function changedFileDiffs(cwd: string, limits: FileChangeLimits, mayShow: (path: string) => boolean): Promise<{ files: FileChange[]; more: number }> {
	const root = await requireRoot(cwd);
	const { tracked, untracked, hasHead } = await changedPaths(root, limits.timeoutMs);
	const all = [...tracked.map(p => ({ p, isNew: false })), ...untracked.filter(p => !tracked.includes(p)).map(p => ({ p, isNew: true }))];
	const cap = (text: string): string => (text.length > limits.maxChars ? `${text.slice(0, limits.maxChars)}\n… [cut short, ${text.length} characters]\n` : text);
	const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
	const realRoot = await fs.promises.realpath(root);
	const files: FileChange[] = [];
	for (const { p, isNew } of all.slice(0, limits.maxFiles)) {
		if (!mayShow(p)) {
			files.push({ path: p, text: undefined });
			continue;
		}
		try {
			// A path that would leave the repository is never read, whatever git listed.
			safeRelPath(p);
			const file = path.join(root, p);
			// A folder on the way that is a link or a junction to somewhere else (git on Windows
			// walks through junctions) must not make a file outside the project part of the reply.
			if (!await staysInside(realRoot, file)) {
				files.push({ path: p, text: 'This file is outside the project (not shown).\n' });
				continue;
			}
			if (!isNew) {
				// `--literal-pathspecs`: the path is a name, never a pattern.
				const one = (args: string[]) => ok(['--literal-pathspecs', 'diff', ...args, ...flags, '--', p], root, undefined, limits.timeoutMs);
				files.push({ path: p, text: cap(hasHead ? await one(['HEAD']) : (await one(['--cached'])) + (await one([]))) });
				continue;
			}
			// lstat, not stat: a link in the project must not make a file elsewhere part of the diff.
			const stat = await fs.promises.lstat(file);
			if (stat.isSymbolicLink()) {
				files.push({ path: p, text: 'New symbolic link (not followed).\n' });
			} else if (!stat.isFile() || stat.size > limits.maxChars) {
				files.push({ path: p, text: `New file, ${stat.size} bytes (not shown).\n` });
			} else {
				const text = await fs.promises.readFile(file, 'utf8');
				files.push({ path: p, text: text.includes('\u0000') ? 'New binary file (not shown).\n' : `New file\n${text.split('\n').map(line => `+${line}`).join('\n')}\n` });
			}
		} catch {
			files.push({ path: p, text: 'This file could not be read.\n' });
		}
	}
	return { files, more: Math.max(0, all.length - limits.maxFiles) };
}
