/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One parsed `.gitignore` line. */
interface IgnoreRule {
	readonly re: RegExp;
	readonly negate: boolean;
	readonly dirOnly: boolean;
}

/**
 * The rules of one `.gitignore`, applied to paths relative to the folder holding it.
 * Covers what real files use: comments, negation, trailing-slash directory rules, anchored
 * and unanchored patterns, `*`, `?`, `**` and character classes.
 */
export class GitIgnore {
	private readonly rules: IgnoreRule[];

	constructor(text: string) {
		this.rules = [];
		// A byte order mark (Notepad, PowerShell) would otherwise become part of the first rule.
		for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
			const line = raw.replace(/(?<!\\)\s+$/, '');
			if (!line || line.startsWith('#')) {
				continue;
			}
			const negate = line.startsWith('!');
			let pattern = negate ? line.slice(1) : line;
			const dirOnly = pattern.endsWith('/');
			pattern = pattern.replace(/\/+$/, '');
			if (!pattern) {
				continue;
			}
			const anchored = pattern.includes('/');
			pattern = pattern.replace(/^\//, '');
			this.rules.push({ re: ruleToRegExp(pattern, anchored), negate, dirOnly });
		}
	}

	/** Whether any rule matches; the last matching rule wins, as in git. `undefined` when none does. */
	ignores(relativePath: string, isDir: boolean): boolean | undefined {
		let result: boolean | undefined;
		for (const rule of this.rules) {
			if (rule.dirOnly && !isDir) {
				continue;
			}
			if (rule.re.test(relativePath)) {
				result = !rule.negate;
			}
		}
		return result;
	}
}

function ruleToRegExp(pattern: string, anchored: boolean): RegExp {
	let re = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === '*') {
			if (pattern[i + 1] === '*') {
				i++;
				if (pattern[i + 1] === '/') {
					i++;
					re += '(?:.*/)?';
				} else {
					re += '.*';
				}
			} else {
				re += '[^/]*';
			}
		} else if (c === '?') {
			re += '[^/]';
		} else if (c === '[') {
			const close = pattern.indexOf(']', i + 2);
			if (close < 0) {
				re += '\\[';
			} else {
				const body = pattern.slice(i + 1, close);
				re += `[${body.startsWith('!') ? '^' + body.slice(1) : body}]`;
				i = close;
			}
		} else if (c === '\\' && i + 1 < pattern.length) {
			re += pattern[++i].replace(/[.+^${}()|[\]\\*?]/g, '\\$&');
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	// An unanchored pattern may match at any depth.
	return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`);
}

/** The rules of an ignore file that lies outside the folder being walked. */
interface OuterRules {
	readonly rules: GitIgnore;
	/** Where the walked folder sits below the file's own folder: `packages/app/`, or empty for the same folder. */
	readonly prefix: string;
}

/** Parses an ignore file; `undefined` when it is missing or unreadable. */
function readIgnoreFile(file: string): GitIgnore | undefined {
	try {
		return new GitIgnore(fs.readFileSync(file, 'utf8'));
	} catch {
		return undefined;
	}
}

/** The shared git directory of the repository rooted at `root` (a worktree's `.git` is a file pointing at it). */
function commonGitDir(root: string): string {
	const dotGit = path.join(root, '.git');
	try {
		const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
		if (pointer) {
			const gitDir = path.resolve(root, pointer);
			return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
		}
	} catch {
		// `.git` is a directory (the usual case), or there is nothing more to follow.
	}
	return dotGit;
}

/**
 * The ignore rules that apply to `folder` from outside it: the `.gitignore` files between it
 * and the root of its git repository, the repository's `info/exclude` and the user's global
 * ignore file. Opening one package of a monorepo otherwise loses the rules that live at the
 * top. Nearest first, which is the order git gives them precedence.
 *
 * A folder that is itself ignored by the repository around it (a scratch copy under `build/`)
 * gets none of them: the user opened it on purpose, and those rules would hide all of it.
 */
export class OuterIgnores {
	private readonly outer: OuterRules[] = [];

	constructor(folder: string) {
		const start = path.resolve(folder);
		const above: OuterRules[] = [];
		let prefix = '';
		let root: string | undefined;
		for (let dir = start; ;) {
			if (dir !== start) {
				const rules = readIgnoreFile(path.join(dir, '.gitignore'));
				if (rules) {
					above.push({ rules, prefix });
				}
			}
			if (fs.existsSync(path.join(dir, '.git'))) {
				root = dir;
				break;
			}
			const parent = path.dirname(dir);
			if (parent === dir) {
				break;
			}
			prefix = `${path.basename(dir)}/${prefix}`;
			dir = parent;
		}
		if (root === undefined) {
			// Not in a repository: a stray `.gitignore` in some parent folder means nothing.
			return;
		}
		const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
		for (const file of [path.join(commonGitDir(root), 'info', 'exclude'), path.join(config, 'git', 'ignore')]) {
			const rules = readIgnoreFile(file);
			if (rules) {
				above.push({ rules, prefix });
			}
		}
		for (const o of above) {
			const segments = o.prefix.split('/').filter(Boolean);
			if (segments.some((_s, n) => o.rules.ignores(segments.slice(0, n + 1).join('/'), true) === true)) {
				return;
			}
		}
		this.outer = above;
	}

	/** Whether these rules ignore a path relative to the walked folder. */
	ignores(relativePath: string, isDir: boolean): boolean {
		for (const { rules, prefix } of this.outer) {
			const verdict = rules.ignores(prefix + relativePath, isDir);
			if (verdict !== undefined) {
				return verdict;
			}
		}
		return false;
	}
}
