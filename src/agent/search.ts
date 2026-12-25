/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Worker } from 'worker_threads';
import { isAbortError } from '../providers/types';
import { WorkspacePath, describeWorkspaceUri } from './guardrails';
import { outsideMessage, resolveModelPath } from './modelPath';
import type { ToolResult } from './tools';

/** Default and hard caps on how many paths one {@link globFiles} call returns. */
const GLOB_DEFAULT_LIMIT = 200;
const GLOB_MAX_LIMIT = 1_000;

/** Lines one search returns. */
const MAX_MATCHES = 200;
/** Matches asked of ripgrep when only the names of the files are wanted. */
const MAX_FILE_LIST_MATCHES = 5_000;
/** Characters of a line that are shown. */
const LINE_CHARS = 200;
/** Files looked at together, and how much of them may be in memory at a time. */
const BATCH_FILES = 64;
const BATCH_BYTES = 32 * 1_048_576;

/** What bounds a scan. Time and bytes, not a number of files: a cap on files hid most of a large repository. */
export interface SearchLimits {
	readonly timeMs: number;
	readonly totalBytes: number;
	/** A file over this is not searched, and the result names it. */
	readonly fileBytes: number;
	/** How long a regular expression may work on one file. */
	readonly regexFileMs: number;
}

const DEFAULT_LIMITS: SearchLimits = { timeMs: 10_000, totalBytes: 1_024 * 1_048_576, fileBytes: 8 * 1_048_576, regexFileMs: 2_000 };

/**
 * Directories never worth searching, excluded explicitly.
 *
 * `findFiles(include, undefined, …)` applies only `files.exclude`, whose defaults cover `.git` and
 * little else, so on any JavaScript project the sweep went into `node_modules`. The user's own
 * excludes still apply on top of this. A glob that names one of these gets to see it.
 */
const EXCLUDED_DIRS = [
	'node_modules', 'bower_components', '.git', '.hg', '.svn', 'out', 'dist', 'build', 'target', 'vendor', 'coverage', '.next', '.nuxt',
	'.venv', 'venv', 'env', 'virtualenv', 'site-packages', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.gradle',
	'.idea', '.cache', '.turbo', '.angular', '.svelte-kit', '.parcel-cache', '.dart_tool', 'Pods', 'DerivedData', 'obj', '.terraform',
	'.serverless', '.eggs', '*.egg-info',
];

/** What is left out without being named; said when a search came back with no files at all. */
const NOT_SEARCHED = 'Dependency and build folders (node_modules, dist, build, …) and git-ignored files are left out unless "path" or the glob names the folder.';

/** Presentation options for `search_files` beyond the pattern itself. */
export interface SearchOptions {
	readonly caseSensitive: boolean;
	readonly context: number;
	readonly filesOnly: boolean;
	/** Files (by project-relative path) whose lines may not be shown. */
	readonly withheld?: (rel: string) => boolean;
}

/**
 * Whether the lines of a file may not be shown because a link leads to a private one: the file
 * itself, or a folder on the way to it. Asked only of files that have something to show.
 */
function withheldByLink(withheld: SearchOptions['withheld']): (found: WorkspacePath) => boolean {
	const folders = new Map<string, string>();
	const real = (folder: string): string => {
		if (!folders.has(folder)) {
			folders.set(folder, fs.realpathSync.native(folder));
		}
		return folders.get(folder)!;
	};
	return found => {
		if (!withheld || found.uri.scheme !== 'file') {
			return false;
		}
		try {
			const file = found.uri.fsPath;
			const at = fs.lstatSync(file).isSymbolicLink() ? fs.realpathSync.native(file) : path.join(real(path.dirname(file)), path.basename(file));
			return withheld(path.relative(real(found.root.fsPath), at).split(path.sep).join('/'));
		} catch {
			return true; // it was there a moment ago, and where it leads is not known
		}
	};
}

/** Names the private files a search left out, so their absence is not read as "no match there". */
function withheldNote(left: ReadonlySet<string>): string[] {
	return left.size ? [`private files are not searched: ${[...left].slice(0, 10).join(', ')}${left.size > 10 ? ` and ${left.size - 10} more` : ''} — read_file asks the user for one`] : [];
}

/** One line to report: a match, or a line near one. */
interface FoundLine {
	readonly line: number;
	readonly text: string;
	readonly hit: boolean;
}

/** A model's glob as something the editor can match, or why it cannot be. */
type ResolvedGlob =
	| { readonly ok: true; readonly include: vscode.GlobPattern; readonly exclude: string }
	| { readonly ok: false; readonly error: string };

/** A segment with a wildcard. `[` is not one here: `app/[id]/page.tsx` is an ordinary path. */
const WILDCARD = /[*?{]/;

function excludeGlob(allowed: readonly string[] = []): string {
	return `**/{${EXCLUDED_DIRS.filter(d => !allowed.includes(d)).join(',')}}/**`;
}

/** `text` with every bracket group matching both as a character class and as the literal name (`[id]`). */
function bracketsBothWays(text: string): string {
	return text.includes('{') || !text.includes('[') ? text
		: text.split('/').map(seg => seg.includes('[') ? `{${seg.replace(/\[/g, '[[]')},${seg}}` : seg).join('/');
}

async function typeOf(uri: vscode.Uri): Promise<vscode.FileType | undefined> {
	try {
		return (await vscode.workspace.fs.stat(uri)).type;
	} catch {
		return undefined;
	}
}

/**
 * Turns a model-supplied glob into one the editor can match.
 *
 * Models write globs the way ripgrep and other agents take them: `*.ts` for any depth, a bare
 * folder, `./src/**`, backslashes, an absolute path, `app/[id]/*.tsx`. Matched as written they
 * silently hit nothing, and the answer "no matches" reads as "not used anywhere". The leading
 * folders that exist become the place to look, which also honours a `folderName/…` prefix when
 * several folders are open.
 */
async function resolveGlob(raw: string, base?: WorkspacePath): Promise<ResolvedGlob> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	const only = folders.length === 1 ? folders[0].uri : undefined;
	/** The pattern as seen from `dir`, or from every folder when there is no `dir`. */
	const from = (dir: vscode.Uri | undefined, pattern: string, named: readonly string[] = []): ResolvedGlob => ({
		ok: true, include: dir && dir.fsPath !== only?.fsPath ? new vscode.RelativePattern(dir, pattern) : pattern, exclude: excludeGlob(named),
	});
	if (base && await typeOf(base.uri) === vscode.FileType.File) {
		// `path` named a single file, so a glob beside it has nothing left to narrow.
		const name = base.relative.split('/').pop() ?? '';
		return from(vscode.Uri.joinPath(base.uri, '..'), name.replace(/[[*?{]/g, '[$&]'), base.relative.split('/'));
	}
	let text = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	if (text.split('/').includes('..')) {
		return { ok: false, error: `The glob "${raw}" leaves the workspace. Use one relative to the workspace root.` };
	}
	let dir = base?.uri ?? only;
	if (text.includes(',') && !text.includes('{')) {
		// A comma list (`*.ts,*.tsx`), the other common way to write alternatives.
		const parts = text.split(',').map(part => part.trim().replace(/^(\.?\/)+/, '')).filter(Boolean);
		return from(dir, `{${parts.map(part => part.includes('/') ? part : `**/${part}`).join(',')}}`, parts.flatMap(part => part.split('/')));
	}
	if (/^([a-zA-Z]:)?\//.test(text) || (!base && folders.length > 1 && folders.some(f => f.name === text.split('/')[0]))) {
		const target = await resolveModelPath(text);
		if (!target) {
			return { ok: false, error: outsideMessage(raw) };
		}
		dir = target.root;
		text = target.relative;
	} else if (base && text.startsWith(`${base.relative}/`)) {
		text = text.slice(base.relative.length + 1);
	}
	const segments = text.split('/').filter(seg => seg && seg !== '.');
	let used = 0;
	while (dir && used < segments.length && !WILDCARD.test(segments[used])) {
		const child: vscode.Uri = vscode.Uri.joinPath(dir, segments[used]);
		if (await typeOf(child) !== vscode.FileType.Directory) {
			break;
		}
		dir = child;
		used++;
	}
	const rest = segments.slice(used);
	if (!rest.length) {
		return from(dir, '**/*');
	}
	const pattern = bracketsBothWays(rest.join('/'));
	if (used > 0 || rest.length > 1 || /^(\{|\*\*)/.test(pattern)) {
		return from(dir, pattern, rest);
	}
	// A lone name matches at any depth, as it does for ripgrep; without a wildcard it may be a folder.
	return from(dir, WILDCARD.test(rest[0]) || pattern !== rest[0] ? `**/${pattern}` : `{**/${pattern},**/${pattern}/**}`, rest);
}

/** Files matching `include`, one at a time where the host can walk lazily. */
async function* walk(include: vscode.GlobPattern, exclude: string, max: number): AsyncGenerator<vscode.Uri, void, undefined> {
	if (typeof vscode.workspace.findFilesLazily === 'function') {
		yield* vscode.workspace.findFilesLazily(include, exclude);
	} else {
		yield* await vscode.workspace.findFiles(include, exclude, max);
	}
}

function throwIfStopped(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw new DOMException('Aborted', 'AbortError');
	}
}

/**
 * Finds files by path pattern. Without it a model that knows a file's *name* has to walk the
 * tree with `list_dir` one directory at a time, which is a frequent way for a run to stall.
 */
export async function globFiles(pattern: string, limit?: number, base?: WorkspacePath, signal?: AbortSignal): Promise<ToolResult> {
	if (!pattern.trim()) {
		return { result: 'glob_files requires a non-empty "pattern".', isError: true };
	}
	const glob = await resolveGlob(pattern, base);
	if (!glob.ok) {
		return { result: glob.error, isError: true };
	}
	const cap = Math.min(limit && limit > 0 ? Math.floor(limit) : GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT);
	const deadline = Date.now() + DEFAULT_LIMITS.timeMs;
	const paths: string[] = [];
	let timedOut = false;
	// One over the cap, so a truncated listing can be reported as truncated.
	for await (const uri of walk(glob.include, glob.exclude, cap + 1)) {
		throwIfStopped(signal);
		// Rendered in the form read_file accepts, folder-prefixed when several folders are open.
		// Anything outside every folder is dropped; the model could not open it anyway. Protected
		// paths are deliberately not filtered: they are a write blocklist.
		const shown = describeWorkspaceUri(uri)?.display;
		if (shown !== undefined) {
			paths.push(shown);
		}
		timedOut = Date.now() > deadline;
		if (paths.length > cap || timedOut) {
			break;
		}
	}
	if (!paths.length) {
		return { result: `No files match "${pattern}"${base && base.relative !== '.' ? ` in ${base.display}` : ''}. ${NOT_SEARCHED}`, isError: false };
	}
	const more = paths.length > cap ? `\n[more than ${cap} matches — narrow the pattern]` : timedOut ? '\n[stopped after 10 seconds — narrow the pattern to see the rest]' : '';
	return { result: paths.slice(0, cap).join('\n') + more, isError: false };
}

/**
 * Searches workspace files for text or a regular expression, returning `path:line: text`.
 *
 * Goes through the user's own ripgrep where the host offers it (`findTextInFiles`), and through
 * {@link scan} otherwise.
 */
export async function searchFiles(query: string, isRegex: boolean, glob: string, opts: SearchOptions, base?: WorkspacePath, signal?: AbortSignal, limits = DEFAULT_LIMITS): Promise<ToolResult> {
	if (!query) {
		return { result: 'search_files requires a non-empty "query".', isError: true };
	}
	if (isRegex) {
		// Validated up front either way: ripgrep would reject it too, but with a message
		// about its own syntax rather than one the model can act on.
		try {
			new RegExp(query);
		} catch (err) {
			return { result: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`, isError: true };
		}
	}
	const where = await resolveGlob(glob || '**/*', base);
	if (!where.ok) {
		return { result: where.error, isError: true };
	}
	const oneFile = base !== undefined && await typeOf(base.uri) === vscode.FileType.File;
	const found = (oneFile ? undefined : await viaRipgrep(query, isRegex, where, opts, signal, limits))
		?? await scan(query, isRegex, where, opts, signal, limits);
	const place = [glob && `in ${glob}`, base && base.relative !== '.' && `under ${base.display}`].filter(Boolean).join(' ');
	const notes = found.notes.map(n => `\n[${n}]`).join('');
	if (found.lines.length) {
		return { result: found.lines.join('\n') + notes, isError: false };
	}
	if (place && !found.searched && !(await vscode.workspace.findFiles(where.include, where.exclude, 1)).length) {
		return { result: `There are no files to search ${place}, so this says nothing about "${query}". ${NOT_SEARCHED}`, isError: false };
	}
	const literal = !isRegex && /\||\.\*|\\[bdsw(.]/.test(query) ? '\n[It was searched as plain text. For a regular expression pass isRegex:true.]' : '';
	return { result: `No matches for "${query}"${place ? ` ${place}` : ''}.${literal}${notes}`, isError: false };
}

/** What one search engine found: lines ready to show, notes on what is missing, and whether it read any file. */
interface Found {
	readonly lines: string[];
	readonly notes: string[];
	readonly searched: boolean;
}

/** Collects the lines to show, file by file, in the form `read_file` paths take. */
class Report {
	readonly lines: string[] = [];
	private file = '';
	private last = 0;

	constructor(private readonly opts: SearchOptions) { }

	full(): boolean {
		return this.lines.length >= MAX_MATCHES;
	}

	add(file: string, found: FoundLine): void {
		const sameFile = file === this.file;
		if (this.full() || (sameFile && (this.opts.filesOnly || found.line <= this.last))) {
			return;
		}
		if (this.opts.filesOnly) {
			this.lines.push(file);
		} else if (!this.opts.context) {
			this.lines.push(`${file}:${found.line}: ${found.text.trim().slice(0, LINE_CHARS)}`);
		} else {
			// Context lines take a dash after the line number and the match a colon, as grep does.
			if (sameFile && found.line > this.last + 1) {
				this.lines.push('--');
			}
			this.lines.push(`${file}:${found.line}${found.hit ? ':' : '-'} ${found.text.trimEnd().slice(0, LINE_CHARS)}`);
		}
		this.file = file;
		this.last = found.line;
	}
}

/** Searches with the user's ripgrep. Undefined when there is none, or it cannot run this query. */
async function viaRipgrep(query: string, isRegex: boolean, where: { include: vscode.GlobPattern; exclude: string }, opts: SearchOptions, signal: AbortSignal | undefined, limits: SearchLimits): Promise<Found | undefined> {
	if (typeof vscode.workspace.findTextInFiles !== 'function') {
		return undefined;
	}
	const report = new Report(opts);
	const left = new Set<string>();
	const linked = withheldByLink(opts.withheld);
	const checked = new Map<string, boolean>();
	let limitHit = false;
	try {
		const done = await vscode.workspace.findTextInFiles(
			{ pattern: query, isRegExp: isRegex, isCaseSensitive: opts.caseSensitive },
			{
				include: where.include, exclude: where.exclude, maxResults: opts.filesOnly ? MAX_FILE_LIST_MATCHES : MAX_MATCHES,
				...(opts.context ? { beforeContext: opts.context, afterContext: opts.context } : {}),
				timeoutMs: limits.timeMs, signal,
			},
			result => {
				// A hit outside every workspace folder is dropped rather than offered: the model could
				// not open it, so naming it only costs a wasted step.
				const found = describeWorkspaceUri(result.uri);
				if (!found) {
					return;
				}
				const file = found.display;
				if (!checked.has(file)) {
					checked.set(file, opts.withheld?.(found.relative) || linked(found));
				}
				if (checked.get(file)) {
					left.add(file);
					return;
				}
				const match = result as vscode.TextSearchMatch;
				if (match.preview === undefined) {
					const near = result as vscode.TextSearchContext;
					report.add(file, { line: near.lineNumber, text: near.text, hit: false });
					return;
				}
				const first = Array.isArray(match.ranges) ? match.ranges[0] : match.ranges;
				report.add(file, { line: (first?.start.line ?? 0) + 1, text: aroundMatch(match.preview.text, first?.start.character ?? 0), hit: true });
			},
		);
		limitHit = done?.limitHit === true;
	} catch (err) {
		if (isAbortError(err)) {
			throw err;
		}
		// A search-engine failure is not fatal: the scan still works.
		return undefined;
	}
	return {
		lines: report.lines, searched: false,
		notes: [
			...report.full() ? [`stopped at ${MAX_MATCHES} matches`] : limitHit ? ['the search was stopped before it had seen every file — narrow it with "path" or "glob"'] : [],
			...withheldNote(left),
		],
	};
}

/** `line`, or for a very long one (a minified bundle) the part around the match. */
function aroundMatch(line: string, at: number): string {
	return line.length > LINE_CHARS && at > LINE_CHARS - 40 ? `…${line.slice(Math.max(0, at - 60), at + LINE_CHARS - 61)}` : line;
}

/** One file's worth of matching, as sent to {@link RegexWorker}. */
interface MatchJob {
	readonly bytes: Uint8Array;
	readonly source: string;
	readonly flags: string;
	readonly context: number;
	readonly filesOnly: boolean;
	readonly max: number;
	readonly lineChars: number;
}

/**
 * The matching lines of one file, with the lines around them. Also run inside a worker from its
 * own source text (see {@link RegexWorker}), so it must not refer to anything outside itself.
 */
function matchFile(job: MatchJob): FoundLine[] {
	const re = new RegExp(job.source, job.flags);
	// CRLF files split on the line ending, or a `foo$` pattern could never match their lines.
	const lines = new TextDecoder().decode(job.bytes).split(/\r?\n/);
	// The empty element after a final newline is not a line of the file.
	const count = lines.length - (lines[lines.length - 1] === '' && lines.length > 1 ? 1 : 0);
	const found: FoundLine[] = [];
	let shown = 0;
	const plain = (upTo: number, hit: number) => {
		for (let k = Math.max(shown, hit - job.context); k < upTo; k++) {
			found.push({ line: k + 1, text: lines[k].slice(0, job.lineChars), hit: false });
			shown = k + 1;
		}
	};
	let last = -1;
	for (let i = 0; i < count && found.length < job.max; i++) {
		const m = re.exec(lines[i]);
		if (!m) {
			continue;
		}
		if (last >= 0) {
			plain(Math.min(i, last + job.context + 1), last);
		}
		plain(i, i);
		const text = lines[i];
		found.push({ line: i + 1, text: text.length > job.lineChars && m.index > job.lineChars - 40 ? '…' + text.slice(Math.max(0, m.index - 60), m.index + job.lineChars - 61) : text.slice(0, job.lineChars + 200), hit: true });
		shown = i + 1;
		last = i;
		if (job.filesOnly) {
			return found;
		}
	}
	if (last >= 0) {
		plain(Math.min(count, last + job.context + 1), last);
	}
	return found;
}

/**
 * Runs {@link matchFile} on another thread, so an expression that backtracks without end cannot
 * freeze the app: it runs in Electron's main process, where it would hold up the window, Stop and
 * every other chat. The worker is started from source text rather than a file, so nothing extra
 * has to be bundled or unpacked.
 */
class RegexWorker {
	private worker: Worker | undefined;

	/** The matches, or undefined when `ms` ran out. */
	match(job: MatchJob, ms: number, signal?: AbortSignal): Promise<FoundLine[] | undefined> {
		const worker = this.worker ??= new Worker(
			`const matchFile = ${matchFile.toString()};\nconst { parentPort } = require('worker_threads');\nparentPort.on('message', job => parentPort.postMessage(matchFile(job)));`,
			{ eval: true },
		);
		return new Promise((resolve, reject) => {
			const settle = (run: () => void) => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', onAbort);
				worker.removeAllListeners();
				run();
			};
			const onAbort = () => settle(() => { this.dispose(); reject(new DOMException('Aborted', 'AbortError')); });
			const timer = setTimeout(() => settle(() => { this.dispose(); resolve(undefined); }), ms);
			signal?.addEventListener('abort', onAbort, { once: true });
			worker.once('message', (found: FoundLine[]) => settle(() => resolve(found)));
			worker.once('error', err => settle(() => { this.dispose(); reject(err); }));
			worker.postMessage(job);
		});
	}

	dispose(): void {
		void this.worker?.terminate();
		this.worker = undefined;
	}
}

/**
 * The search without ripgrep: walk the files and match them here. It says what it did not get
 * to, because a partial sweep that reads as a whole one is how a model concludes that something
 * "isn't used anywhere".
 */
async function scan(query: string, isRegex: boolean, where: { include: vscode.GlobPattern; exclude: string }, opts: SearchOptions, signal: AbortSignal | undefined, limits: SearchLimits): Promise<Found> {
	const report = new Report(opts);
	const deadline = Date.now() + limits.timeMs;
	const worker = isRegex ? new RegexWorker() : undefined;
	const job = {
		source: isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags: opts.caseSensitive ? '' : 'i',
		context: opts.filesOnly ? 0 : opts.context, filesOnly: opts.filesOnly, max: MAX_MATCHES + 1, lineChars: LINE_CHARS,
	};
	const large: string[] = [];
	const left = new Set<string>();
	const linked = withheldByLink(opts.withheld);
	const slow: string[] = [];
	let searched = 0;
	let bytesRead = 0;
	let cut = false;

	const size = async (uri: vscode.Uri): Promise<number> => {
		try {
			return (await vscode.workspace.fs.stat(uri)).size ?? 0;
		} catch {
			return 0;
		}
	};
	const searchBatch = async (batch: Array<{ uri: vscode.Uri; at: WorkspacePath }>): Promise<void> => {
		const sizes = await Promise.all(batch.map(f => size(f.uri)));
		for (let from = 0; from < batch.length && !report.full() && !cut;) {
			let to = from;
			let total = 0;
			while (to < batch.length && (to === from || total + sizes[to] <= BATCH_BYTES)) {
				total += sizes[to] > limits.fileBytes ? 0 : sizes[to];
				to++;
			}
			const read = await Promise.all(batch.slice(from, to).map(async (f, k) => {
				if (sizes[from + k] > limits.fileBytes) {
					large.push(f.at.display);
					return undefined;
				}
				try {
					return await vscode.workspace.fs.readFile(f.uri);
				} catch {
					return undefined;
				}
			}));
			for (let k = 0; k < read.length && !report.full(); k++) {
				const bytes = read[k];
				const { at } = batch[from + k];
				const file = at.display;
				throwIfStopped(signal);
				if (Date.now() > deadline || bytesRead > limits.totalBytes) {
					cut = true;
					break;
				}
				if (!bytes) {
					continue;
				}
				searched++;
				bytesRead += bytes.byteLength;
				if (bytes.subarray(0, 1024).includes(0)) {
					continue; // binary
				}
				const found = worker
					? await worker.match({ ...job, bytes }, Math.min(limits.regexFileMs, Math.max(1, deadline - Date.now())), signal)
					: matchFile({ ...job, bytes });
				if (!found) {
					slow.push(file);
				}
				if (found?.length && linked(at)) {
					left.add(file);
					continue;
				}
				found?.forEach(line => report.add(file, line));
			}
			from = to;
		}
	};

	try {
		let batch: Array<{ uri: vscode.Uri; at: WorkspacePath }> = [];
		// The cap only matters to a host that cannot walk lazily.
		for await (const uri of walk(where.include, where.exclude, 20_000)) {
			throwIfStopped(signal);
			if (Date.now() > deadline) {
				cut = true;
				break;
			}
			const at = describeWorkspaceUri(uri);
			if (at && opts.withheld?.(at.relative)) {
				left.add(at.display);
				continue;
			}
			if (at && batch.push({ uri, at }) >= BATCH_FILES) {
				await searchBatch(batch);
				batch = [];
				if (report.full() || cut) {
					break;
				}
			}
		}
		if (!report.full() && !cut) {
			await searchBatch(batch);
		}
	} finally {
		worker?.dispose();
	}

	const names = (list: string[]) => list.slice(0, 3).join(', ') + (list.length > 3 ? `, and ${list.length - 3} more` : '');
	const notes: string[] = [];
	if (report.full()) {
		notes.push(`stopped at ${MAX_MATCHES} matches`);
	}
	if (cut) {
		notes.push(`only the first ${searched} files were searched before the time ran out — narrow the search with "path" or "glob" to cover the rest`);
	}
	if (large.length) {
		notes.push(`not searched, too large (over ${Math.round(limits.fileBytes / 1_048_576)} MB): ${names(large)}`);
	}
	if (slow.length) {
		notes.push(`the expression took too long on ${names(slow)}, so ${slow.length > 1 ? 'they were' : 'it was'} skipped — use a simpler one`);
	}
	notes.push(...withheldNote(left));
	return { lines: report.lines, notes, searched: searched > 0 || large.length + left.size > 0 };
}
