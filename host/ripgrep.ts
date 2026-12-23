/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** What to search for and where; see {@link ripgrep}. */
export interface RipgrepQuery {
	/** The folder searched, and the only one: links out of it are not followed. */
	root: string;
	pattern: string;
	isRegExp: boolean;
	caseSensitive: boolean;
	/** Only files whose path below `root` passes are reported. */
	accept(relativePath: string): boolean;
	/** A glob of paths to leave out. */
	exclude?: string;
	/** Matches wanted; the search stops once it has them. */
	maxResults: number;
	/** Unmatched lines wanted around each match. */
	before?: number;
	after?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** One reported line. `matches` holds [start, end) columns in UTF-16 units; a context line has none. */
export interface RipgrepLine {
	/** Relative to the root, with `/`. */
	file: string;
	/** 1-based. */
	line: number;
	text: string;
	matches: Array<[number, number]>;
}

const DEFAULT_TIMEOUT_MS = 20_000;
/** A single reported line longer than this (minified bundles) ends the search rather than filling memory. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;

let located: { key: string; file: string | undefined } | undefined;

/**
 * The user's own `rg`, if one is on their PATH. Nothing is bundled or downloaded. Relative
 * PATH entries and entries inside `workspace` are skipped, so opening a project cannot put
 * its own program in the place of ripgrep.
 */
export function findRipgrep(workspace: string | undefined): string | undefined {
	const names = process.platform === 'win32' ? ['rg.exe'] : ['rg'];
	const key = `${process.env.PATH ?? process.env.Path ?? ''}\0${workspace ?? ''}`;
	if (located?.key === key) {
		return located.file;
	}
	let file: string | undefined;
	for (const raw of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
		const dir = raw.replace(/^"(.*)"$/, '$1');
		if (!dir || !path.isAbsolute(dir) || (workspace && isBelow(workspace, dir))) {
			continue;
		}
		for (const name of names) {
			const candidate = path.join(dir, name);
			try {
				if (fs.statSync(candidate).isFile() && !(workspace && isBelow(workspace, fs.realpathSync(candidate)))) {
					if (process.platform !== 'win32') {
						fs.accessSync(candidate, fs.constants.X_OK);
					}
					file = candidate;
				}
			} catch {
				// not here
			}
			if (file) {
				break;
			}
		}
		if (file) {
			break;
		}
	}
	located = { key, file };
	return file;
}

/** Whether `dir` is `root` or below it. */
function isBelow(root: string, dir: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(dir));
	return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** A string field of ripgrep's JSON output: `text`, or base64 `bytes` when the line is not UTF-8. */
function fieldText(value: unknown): string {
	const v = value as { text?: unknown; bytes?: unknown } | undefined;
	return typeof v?.text === 'string' ? v.text : typeof v?.bytes === 'string' ? Buffer.from(v.bytes, 'base64').toString('utf8') : '';
}

/** Converts a byte offset in `text` to a UTF-16 column. */
function columnAt(text: string, bytes: number): number {
	return Buffer.from(text, 'utf8').subarray(0, bytes).toString('utf8').length;
}

/**
 * Searches with ripgrep. Results are ordered by path and line: ripgrep itself reports files in
 * whatever order its threads finish. Rejects when ripgrep cannot run the search (a regular
 * expression it does not support, such as a lookahead; a version too old for these flags; a
 * timeout with nothing found), so the caller can fall back to its own scan.
 */
export function ripgrep(rg: string, q: RipgrepQuery): Promise<{ lines: RipgrepLine[]; limitHit: boolean }> {
	const args = [
		// The user's ripgrep configuration could add flags that change the output.
		'--no-config', '--json', '--crlf',
		// As `findFiles` does: `.gitignore` counts without a repository, and dotfiles (`.github/`) are searched.
		'--no-require-git', '--hidden', '--glob', '!.git',
		q.caseSensitive ? '--case-sensitive' : '--ignore-case',
		...(q.isRegExp ? [] : ['--fixed-strings']),
		...(q.exclude ? ['--glob', `!${q.exclude}`] : []),
		...(q.before ? ['--before-context', String(q.before)] : []),
		...(q.after ? ['--after-context', String(q.after)] : []),
		'--regexp', q.pattern, '--', './',
	];
	return new Promise((resolve, reject) => {
		const child = spawn(rg, args, { cwd: q.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		const lines: RipgrepLine[] = [];
		let found = 0;
		let limitHit = false;
		let timedOut = false;
		let failure: Error | undefined;
		let stderr = '';
		let accepted = false;
		let file = '';
		const stop = () => { child.kill(); };
		const timer = setTimeout(() => { timedOut = true; stop(); }, q.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		const onAbort = () => { failure = new DOMException('Aborted', 'AbortError'); stop(); };
		if (q.signal?.aborted) {
			onAbort();
		}
		q.signal?.addEventListener('abort', onAbort, { once: true });

		const take = (raw: string) => {
			if (limitHit || !raw) {
				return;
			}
			const event = JSON.parse(raw) as { type: string; data: { path?: unknown; lines?: unknown; line_number?: number; submatches?: Array<{ start: number; end: number }> } };
			if (event.type === 'begin') {
				file = fieldText(event.data.path).replace(/\\/g, '/').replace(/^\.\//, '');
				accepted = q.accept(file);
			} else if (accepted && (event.type === 'match' || event.type === 'context')) {
				const isMatch = event.type === 'match';
				if (isMatch && found >= q.maxResults) {
					limitHit = true;
					stop();
					return;
				}
				const text = fieldText(event.data.lines).replace(/\r?\n$/, '');
				found += isMatch ? 1 : 0;
				lines.push({
					file, line: event.data.line_number ?? 1, text,
					matches: isMatch ? (event.data.submatches ?? []).slice(0, 50).map(m => [columnAt(text, m.start), columnAt(text, m.end)]) : [],
				});
			}
		};
		let pending: Buffer[] = [];
		let pendingBytes = 0;
		child.stdout.on('data', (chunk: Buffer) => {
			let from = 0;
			try {
				for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, from)) {
					pending.push(chunk.subarray(from, nl));
					take(Buffer.concat(pending).toString('utf8'));
					pending = [];
					pendingBytes = 0;
					from = nl + 1;
				}
			} catch (err) {
				failure ??= err instanceof Error ? err : new Error(String(err));
				stop();
				return;
			}
			if (from < chunk.length) {
				pending.push(chunk.subarray(from));
				pendingBytes += chunk.length - from;
				if (pendingBytes > MAX_LINE_BYTES) {
					failure ??= new Error('ripgrep reported a line too long to read.');
					stop();
				}
			}
		});
		child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
		const settle = (run: () => void) => {
			clearTimeout(timer);
			q.signal?.removeEventListener('abort', onAbort);
			run();
		};
		child.on('error', err => settle(() => reject(err)));
		child.on('close', code => settle(() => {
			if (failure) {
				reject(failure);
			} else if (!limitHit && (timedOut || (code !== 0 && code !== 1)) && !lines.length) {
				// Code 2 with results only means that some file could not be read.
				reject(new Error(timedOut ? 'ripgrep took too long.' : `ripgrep failed: ${stderr.trim() || `exit code ${code}`}`));
			} else {
				lines.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
				resolve({ lines, limitHit: limitHit || timedOut });
			}
		}));
	});
}
