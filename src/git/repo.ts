/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The git operations behind the Changes view. It shells out to the `git` command line (there is
 * no editor Git extension here) and imports nothing from `vscode`, so it is tested directly.
 *
 * What it will never do, whatever the caller asks: force-push, delete a branch or remote, or skip
 * hooks (`--no-verify`). Discarding a file's working-tree changes is possible only through
 * {@link discard}, which the UI reaches only after the user confirms. Paths are checked before
 * they reach git.
 */

/** How long one git command may run before it is killed. Push and pull talk to the network. */
const TIMEOUT_MS = 120_000;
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
		/** `rejected`: remote has newer commits. `identity`: no user.name/email. `hook`: a hook refused. `no-remote`/`detached`/`conflict`/`nothing`: preconditions. */
		readonly kind: 'rejected' | 'identity' | 'hook' | 'no-remote' | 'detached' | 'conflict' | 'nothing' | 'path' | 'failed',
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
	/** Repository root; every path below is relative to it. */
	readonly root?: string;
	readonly branch?: string;
	readonly detached?: boolean;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly merging: boolean;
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

/** One line of a parsed unified diff. */
export interface DiffRow {
	/** `h`unk header, `c`ontext, `a`dded, `d`eleted. */
	readonly k: 'h' | 'c' | 'a' | 'd';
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
	/** Stops the command (a cancelled push or pull). */
	readonly signal?: AbortSignal;
}

/** Runs git and resolves with its output and exit code; rejects only when git cannot be started. */
function run(args: string[], cwd: string, input?: string, timeout = TIMEOUT_MS, opts: RunOptions = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		// `core.fsmonitor` in a repository's own config names a program git runs on status and
		// diff. A repository is content someone else may have written, so it is switched off for
		// every call made here, read-only ones included.
		// `--literal-pathspecs`: a file name such as `app/[id]/page.tsx` or `*.log` is a name, never a
		// pattern that would match (and stage or delete) other files. Only the stash call, which
		// uses `:(exclude)` magic on purpose, turns it off.
		const child = execFile('git', [...(opts.glob ? [] : ['--literal-pathspecs']), '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...args], {
			cwd,
			maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
			windowsHide: true,
			timeout,
			// No prompts: a credential question would hang a window the user cannot see.
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
			signal: opts.signal,
		}, (err, stdout, stderr) => {
			if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
				reject(err);
				return;
			}
			const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
			const overflow = !!err && (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
			resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code, overflow });
		});
		if (input !== undefined) {
			child.stdin?.end(input);
		}
	});
}

/** Runs git and returns stdout; throws a {@link GitError} carrying git's own words when it fails. */
async function ok(args: string[], cwd: string, input?: string, timeout?: number, opts?: RunOptions): Promise<string> {
	const r = await run(args, cwd, input, timeout, opts);
	if (r.code !== 0) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || `git ${args[0]} failed`, 'failed');
	}
	return r.stdout;
}

/** The repository root containing `cwd`, or undefined when it is not inside one. */
async function repoRoot(cwd: string): Promise<string | undefined> {
	const r = await run(['rev-parse', '--show-toplevel'], cwd);
	return r.code === 0 ? path.resolve(r.stdout.trim()) : undefined;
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
	} catch {
		return { ...empty, gitMissing: true };
	}
	if (!root) {
		return empty;
	}
	const [stRun, unstagedNum, stagedNum, merge, stashRaw] = await Promise.all([
		run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], root),
		run(['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv'], root),
		run(['diff', '--cached', '--numstat', '-z', '--no-ext-diff', '--no-textconv'], root),
		run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root),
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
			});
		} else if (rec.startsWith('u ')) {
			const file = rec.split(' ').slice(10).join(' ');
			files.push({ path: file, status: 'C', staged: false, unstaged: true, untracked: false, conflict: true, added: null, removed: null, stagedAdded: null, stagedRemoved: null, unstagedAdded: null, unstagedRemoved: null });
		} else if (rec.startsWith('? ')) {
			files.push({ path: rec.slice(2), status: 'A', staged: false, unstaged: true, untracked: true, conflict: false, added: null, removed: null, stagedAdded: null, stagedRemoved: null, unstagedAdded: null, unstagedRemoved: null });
		}
	}

	const unpushed = await listUnpushed(root, upstream);
	const canUndoCommit = unpushed.length > 0 && (await run(['rev-parse', '-q', '--verify', 'HEAD~1'], root)).code === 0 && merge.code !== 0;
	let prefix = '';
	try {
		prefix = path.relative(fs.realpathSync(root), fs.realpathSync(cwd)).split(path.sep).join('/');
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
	return { isRepo: true, root, branch, detached, upstream, ahead, behind, merging: merge.code === 0, files: shown, moreFiles: files.length - shown.length + (stRun.overflow ? 1 : 0), moreFilesApprox: stRun.overflow, stagedTotal, unpushed, canUndoCommit, stashes: stashList.length, stashList, prefix: prefix.startsWith('..') ? '' : prefix };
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

/** The diff of one file: `staged` (index vs HEAD), `unstaged` (working tree vs index) or `untracked` (whole file as added). */
export async function diff(cwd: string, rel: string, area: 'staged' | 'unstaged' | 'untracked'): Promise<FileDiff> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('This folder is not a git repository.', 'failed');
	}
	const file = safeRelPath(rel);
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
		r = await run(['diff', ...(area === 'staged' ? ['--cached'] : []), ...common, '--', file], root, undefined, undefined, { maxBuffer: DIFF_BUFFER });
	}
	if (!r.overflow && r.code !== 0 && !(area === 'untracked' && r.code === 1)) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || 'git diff failed', 'failed');
	}
	const parsed = parseUnifiedDiff(r.stdout);
	const truncated = parsed.truncated || r.overflow;
	return { ...parsed, truncated, hunkable: area !== 'untracked' && !parsed.binary && !truncated && parsed.rows.length > 0 };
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
	const r = await run(['diff', ...(area === 'staged' ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '-U3', '--', file], root);
	const { header, hunks } = splitHunks(r.stdout);
	const hunk = Number.isInteger(index) ? hunks[index] : undefined;
	if (!hunk || hunk.split('\n')[0] !== expectHeader) {
		throw new GitError('That file changed since you opened it. Pick the hunk again.', 'nothing');
	}
	const a = await run(['apply', '--cached', '--recount', ...(area === 'staged' ? ['--reverse'] : []), '-'], root, header + hunk);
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
	for (const p of paths.map(safeRelPath)) {
		const f = known.get(p);
		if (!f || f.conflict) {
			continue;
		}
		if (f.untracked) {
			await ok(['clean', '-f', '-q', '--', p], root);
		} else if (f.unstaged) {
			await ok(['restore', '--worktree', '--', p], root);
		}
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
		const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
		if (!m) {
			continue;
		}
		const parsed = parseUnifiedDiff(chunk);
		files.push({ path: m[2], rows: parsed.rows, binary: parsed.binary });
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

/** The page that opens a pull request (or merge request) for the current branch on its host. */
export async function pullRequestUrl(cwd: string): Promise<string> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.branch) {
		throw new GitError('Check out a branch first.', 'detached');
	}
	const remote = st.upstream ? st.upstream.split('/')[0] : 'origin';
	const r = await run(['remote', 'get-url', remote], root);
	const m = r.code === 0 ? /^(?:https?:\/\/(?:[^@/]+@)?|git@|ssh:\/\/git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(r.stdout.trim()) : null;
	if (!m) {
		throw new GitError('This repository has no remote to open a pull request on.', 'no-remote');
	}
	const [, host, repoPath] = m;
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
	const root = (await repoRoot(cwd)) ?? path.resolve(cwd);
	const file = safeRelPath(rel);
	const abs = path.join(root, file);
	if (isSymlink(abs)) {
		throw new GitError('Links are not opened here.', 'path');
	}
	const real = fs.realpathSync(abs);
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
	let root: string | undefined;
	try {
		root = await repoRoot(cwd);
	} catch {
		root = undefined;
	}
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

/**
 * The project's files for `@` mentions, relative to `cwd` (not to the repository root, which can be a
 * folder above it), and which of them git sees changed.
 */
export async function mentionFiles(cwd: string): Promise<{ files: string[]; changed: string[] }> {
	const { files } = await listFiles(cwd);
	const root = (await repoRoot(cwd)) ?? path.resolve(cwd);
	const prefix = path.relative(root, path.resolve(cwd)).replace(/\\/g, '/');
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
	await ok(['add', '-A', '--', ...paths.map(safeRelPath)], root);
}

/** Takes the given paths out of the index; the working tree is untouched. */
export async function unstage(cwd: string, paths: string[]): Promise<void> {
	const root = await requireRoot(cwd);
	// Likewise: a bare `git reset` unstages everything.
	if (!paths.length) { return; }
	await ok(['reset', '-q', '--', ...paths.map(safeRelPath)], root);
}

async function requireRoot(cwd: string): Promise<string> {
	const root = await repoRoot(cwd);
	if (!root) {
		throw new GitError('This folder is not a git repository.', 'failed');
	}
	return root;
}

/** The push or pull in flight, so the view's Cancel can stop it. */
let netAbort: AbortController | undefined;

/** Stops the push or pull that is running, if any. */
export function cancelNetwork(): void {
	netAbort?.abort();
}

/** Runs a git command that talks to the remote, stoppable through {@link cancelNetwork}. */
async function networkRun(args: string[], root: string): Promise<RunResult> {
	const controller = new AbortController();
	netAbort = controller;
	try {
		const r = await run(args, root, undefined, undefined, { signal: controller.signal });
		if (controller.signal.aborted) {
			throw new GitError('Cancelled.', 'nothing');
		}
		return r;
	} finally {
		if (netAbort === controller) {
			netAbort = undefined;
		}
	}
}

/** Classifies a failed commit or push from git's own words. */
function classify(output: string, fallback: GitError['kind']): GitError['kind'] {
	if (/tell me who you are|empty ident name|unable to auto-detect email/i.test(output)) {
		return 'identity';
	}
	if (/\[rejected\]|non-fast-forward|fetch first|failed to push some refs/i.test(output)) {
		return 'rejected';
	}
	return fallback;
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
	if (st.merging && st.files.some(f => f.conflict)) {
		throw new GitError('Resolve the conflicts before committing.', 'conflict');
	}
	if (!st.stagedTotal) {
		throw new GitError('Nothing is staged.', 'nothing');
	}
	const r = await run(['commit', '-F', '-'], root, text + '\n');
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim();
		const kind = classify(output, 'failed');
		throw new GitError(output || 'git commit failed', kind === 'failed' && await hasHook(root, COMMIT_HOOKS) ? 'hook' : kind);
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
	if (st.upstream) {
		args = ['push'];
		target = st.upstream;
	} else if (publish) {
		const remotes = (await ok(['remote'], root)).split('\n').filter(Boolean);
		const remote = remotes.includes('origin') ? 'origin' : remotes[0];
		if (!remote) {
			throw new GitError('This repository has no remote to push to.', 'no-remote');
		}
		args = ['push', '--set-upstream', remote, st.branch];
		target = `${remote}/${st.branch}`;
	} else {
		throw new GitError('This branch is not on a remote yet. Publish it first.', 'no-remote');
	}
	const r = await networkRun(args, root);
	if (r.code !== 0) {
		const output = `${r.stderr}${r.stdout}`.trim();
		const kind = classify(output, 'failed');
		throw new GitError(output || 'git push failed', kind === 'failed' && await hasHook(root, PUSH_HOOKS) ? 'hook' : kind);
	}
	return { target };
}

/** Brings in the upstream's commits, only when that is a fast-forward (no merge commit, no rebase). */
export async function pull(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	const r = await networkRun(['pull', '--ff-only'], root);
	if (r.code !== 0) {
		throw new GitError(`${r.stderr}${r.stdout}`.trim() || 'git pull failed', 'failed');
	}
}

/** Takes back the newest commit, keeping its changes staged. Only for a commit that is not pushed yet. */
export async function undoCommit(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	const st = await status(root);
	if (!st.canUndoCommit) {
		throw new GitError('The newest commit is already pushed or is the first one, so it cannot be undone here.', 'nothing');
	}
	await ok(['reset', '--soft', 'HEAD~1'], root);
}

/** Abandons a merge in progress. */
export async function abortMerge(cwd: string): Promise<void> {
	const root = await requireRoot(cwd);
	await ok(['merge', '--abort'], root);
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
	const fresh = (await ok(['ls-files', '--others', '--exclude-standard'], root, undefined, limits.timeoutMs)).split('\n').filter(Boolean);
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
	readonly path: string;
	readonly branch: string;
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
 * already exists.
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
	await ok(['worktree', 'add', '-b', branch, dir, 'HEAD'], root);
	return { path: path.resolve(dir), branch };
}

/** Whether a worktree has anything uncommitted: changed, staged or untracked files. */
export async function worktreeDirty(dir: string): Promise<boolean> {
	return (await ok(['status', '--porcelain', '--untracked-files=normal'], dir)).trim().length > 0;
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
	if (fs.existsSync(dir)) {
		await ok(['worktree', 'remove', dir], root);
	}
	await run(['worktree', 'prune'], root);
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
