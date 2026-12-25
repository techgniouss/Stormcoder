/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { privateToRead } from './protectedReads';
import { ReadOnlyScope, inProject, leaves } from './readOnlyScope';

/**
 * The git part of `readOnlyCommands.ts`: which `git` commands only look, start nothing the project
 * brought along, and show the text of no private file. What a commit holds cannot be told without
 * git itself, so a command that prints changes passes only for files it names, or as plain
 * `git diff` in a repository whose index names no private file.
 */

/** Options that only read, for the subcommands that show changes. */
const GIT_OUTPUT = 'p|u|U\\d+|w|b|M|C|R|s|z|-patch|-no-patch|-stat|-shortstat|-numstat|-name-only|-name-status|-summary|-color=never|-no-color|-minimal|-patience|-histogram|-word-diff|-ignore-all-space|-ignore-space-change|-ignore-blank-lines|-diff-filter=\\w+|-unified=\\d+|-no-ext-diff|-no-textconv|-no-renames|-relative|-check';
/** Those for the ones that go through commits. */
const GIT_HISTORY = '\\d+|n\\d+|i|S.+|G.+|-oneline|-graph|-all|-branches|-tags|-remotes|-decorate|-no-decorate|-reverse|-follow|-merges|-no-merges|-first-parent|-abbrev-commit|-max-count=\\d+|-skip=\\d+|-(since|after|until|before|author|committer|grep|format|pretty|date)=.*|-date-order|-topo-order';
/** Options whose next word is their value, and what that may be. */
const NUMBER: readonly [RegExp, RegExp] = [/^-n$/, /^\d+$/];
const SEARCHED: readonly [RegExp, RegExp] = [/^-[SG]$/, /^[^-]/];

interface GitRule {
	/** Options that are complete as they stand. */
	readonly options: RegExp;
	readonly values?: readonly (readonly [RegExp, RegExp])[];
	/** Whether it takes words at all: revisions and paths. */
	readonly words: boolean;
}

/** Git subcommands that only read, with every option each may be given. */
const GIT: Readonly<Record<string, GitRule>> = {
	status: { options: /^-(s|b|sb|u|uno|uall|unormal|-short|-branch|-porcelain(=v[12])?|-untracked-files(=\w+)?|-ignored|-long|-no-renames)$/, words: true },
	diff: { options: new RegExp(`^-(${GIT_OUTPUT}|-cached|-staged|-merge-base)$`), words: true },
	log: { options: new RegExp(`^-(${GIT_OUTPUT}|${GIT_HISTORY})$`), values: [NUMBER, SEARCHED], words: true },
	show: { options: new RegExp(`^-(${GIT_OUTPUT}|${GIT_HISTORY})$`), values: [NUMBER, SEARCHED], words: true },
	branch: { options: /^-(a|r|v|vv|av|avv|-all|-remotes|-list|-show-current|-verbose|-no-color)$/, words: false },
	remote: { options: /^-v$/, words: false },
	'rev-parse': { options: /^--(abbrev-ref|short|show-toplevel|show-prefix|is-inside-work-tree|git-dir|verify)$/, words: true },
	'ls-files': { options: /^-(m|o|c|d|-modified|-others|-cached|-deleted|-exclude-standard)$/, words: true },
	blame: { options: /^-(w|e|s|L.+)$/, values: [[/^-L$/, /^[\d,+]+$/]], words: true },
};

/** Options that make `log`, `show` and `diff` print lines of files. */
const PRINTS_LINES = /^-(p|u|U\d+|-patch|-unified=\d+|-word-diff|-check)$/;
/** Options that make `show` and `diff` print names and counts in place of lines. */
const PRINTS_NAMES = /^-(s|-no-patch|-stat|-shortstat|-numstat|-name-only|-name-status|-summary)$/;

/** Settings of a repository that make reading it start a program or fetch from somewhere, or that name more settings. */
const GIT_CONFIG_RUNS = /\b(fsmonitor|external|textconv|command|sshcommand|clean|smudge|process|driver|program|include|includeif|promisor|partialclone\w*|worktreeconfig|hookspath)\b/i;

/** Variables that aim git at another repository, or have it run something. */
const GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_EXTERNAL_DIFF'];

/** Submodules in submodules that are followed, and an index larger than this is not read. */
const MAX_DEPTH = 4;
const MAX_INDEX_BYTES = 64 * 1_048_576;

/** `git <subcommand>` with only options that read, in a repository whose own settings start nothing. May throw; that is a no. */
export function gitReads(args: string[], cwd: string, scope: ReadOnlyScope): boolean {
	if (GIT_ENV.some(name => process.env[name])) {
		return false;
	}
	while (args[0] === '--no-pager' || args[0] === '--no-optional-locks') {
		args = args.slice(1);
	}
	const [name, ...rest] = args;
	const repository = findRepository(cwd);
	if (repository === 'odd') {
		return false;
	}
	if (name === 'stash') {
		return rest.length === 1 && rest[0] === 'list' && (!repository || repositoryIsPlain(repository, false));
	}
	const rule = Object.prototype.hasOwnProperty.call(GIT, name ?? '') ? GIT[name] : undefined;
	if (!rule) {
		return false;
	}
	const options: string[] = [];
	const words: string[] = [];
	let paths = Infinity;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === '--') {
			paths = Math.min(paths, words.length);
			continue;
		}
		if (paths !== Infinity && arg.startsWith('-')) {
			return false; // a file name there, and no option any more
		}
		const value = rule.values?.find(([option]) => option.test(arg))?.[1];
		if (value) {
			// Its value is the next word, whatever that looks like.
			if (!value.test(rest[++i] ?? '')) {
				return false;
			}
			continue;
		}
		if (arg.startsWith('-')) {
			if (!rule.options.test(arg)) {
				return false;
			}
			options.push(arg);
			continue;
		}
		// `rev:path` shows a file as it was, a protected one too. Patterns and `:(…)` can name anything.
		const colon = arg.indexOf(':');
		const file = arg.slice(colon + 1);
		if (!rule.words || /^:|[*?[\]\\]/.test(arg) || (file && !inProject(file, cwd, scope))) {
			return false;
		}
		// That path is counted from the top of the repository, not from here.
		if (colon >= 0 && file && !fs.existsSync(path.join(cwd, '.git'))) {
			return false;
		}
		words.push(arg);
	}
	if (!repository) {
		return !words.length; // git only says so, except that `diff` then compares any two files or folders
	}
	if (name === 'remote' && /https?:\/\/[^/\s]*@/i.test(fs.readFileSync(path.join(repository.common, 'config'), 'utf8'))) {
		return false; // an address with a password or token in it
	}
	return (!/^(log|show|diff)$/.test(name) || showsNothingPrivate(name, options, words, paths, repository, cwd, scope)) && repositoryIsPlain(repository, name === 'status' || name === 'diff');
}

/** Whether what `log`, `show` or `diff` prints can hold no line of a private file. The words from `paths` on stand behind a `--`. */
function showsNothingPrivate(name: string, options: readonly string[], words: readonly string[], paths: number, repository: Repository, cwd: string, scope: ReadOnlyScope): boolean {
	// A bare number may be a file's own, and `show` prints that file whatever the options say.
	if (name === 'show' && words.some(w => /^[0-9a-f]{4,64}$/i.test(w))) {
		return false;
	}
	if (name === 'show' && words.length && words.every(w => w.includes(':'))) {
		return true; // files by name, and each was checked
	}
	if (!options.some(o => PRINTS_LINES.test(o)) && (name === 'log' || options.some(o => PRINTS_NAMES.test(o)))) {
		return true;
	}
	// Changes of files it names, and of no folder. Followed through a rename, a file may have had a private name before.
	const kinds = words.map((w, i) => {
		const info = fs.lstatSync(path.resolve(cwd, w), { throwIfNoEntry: false });
		return info ? info.isFile() ? 'file' : 'other' : i < paths ? 'revision' : 'other';
	});
	if (kinds.includes('file') && !kinds.includes('other') && !options.includes('--follow')) {
		return true;
	}
	// The folder against the index: only what the index names is shown.
	if (name !== 'diff' || kinds.includes('revision') || options.some(o => /^--(cached|staged|merge-base)$/.test(o))) {
		return false;
	}
	const isProtected = privateToRead(scope.protectedPaths);
	const root = scope.roots.map(r => fs.realpathSync.native(r)).find(r => !leaves(path.relative(r, repository.top)));
	return root !== undefined && worksHere(repository)
		&& readIndex(path.join(repository.dir, 'index')).every(e => !e.repository && !isProtected(path.relative(root, path.join(repository.top, e.path))));
}

interface Repository {
	/** The folder its files are in. */
	readonly top: string;
	/** Its own folder, with the index. */
	readonly dir: string;
	/** The one it shares with its other worktrees, with the settings. */
	readonly common: string;
}

/** The repository git would use in `cwd`. `odd`: a folder laid out like a bare one, which git takes with the settings lying in it. */
function findRepository(cwd: string): Repository | 'odd' | undefined {
	for (let at = fs.realpathSync.native(cwd); ; at = path.dirname(at)) {
		const found = repositoryIn(at);
		if (found) {
			return found;
		}
		if (['HEAD', 'objects', 'refs'].every(name => fs.existsSync(path.join(at, name)))) {
			return 'odd';
		}
		if (path.dirname(at) === at) {
			return undefined;
		}
	}
}

/** The repository whose files are in `top`, if that is one. */
function repositoryIn(top: string): Repository | undefined {
	const dot = path.join(top, '.git');
	const info = fs.statSync(dot, { throwIfNoEntry: false });
	if (!info) {
		return undefined;
	}
	const dir = info.isDirectory() ? dot : path.resolve(top, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1].trim() ?? '');
	const shared = path.join(dir, 'commondir');
	return { top, dir, common: fs.existsSync(shared) ? path.resolve(dir, fs.readFileSync(shared, 'utf8').trim()) : dir };
}

/**
 * Whether reading a repository starts nothing. Git runs programs its settings name even for
 * `git status`, and a copied project folder brings its own `.git/config` along. `inside`: git
 * looks into its submodules as well.
 */
function repositoryIsPlain(repository: Repository, inside: boolean, depth = 0): boolean {
	// This one hook runs when `git status` or `git diff` refreshes the index.
	if (depth > MAX_DEPTH || !configIsPlain(path.join(repository.common, 'config')) || fs.existsSync(path.join(repository.common, 'hooks', 'post-index-change')) || !modulesArePlain(path.join(repository.common, 'modules'), 0)) {
		return false;
	}
	return !inside || readIndex(path.join(repository.dir, 'index')).filter(e => e.repository).every(e => {
		// One that came with its own `.git` folder keeps its settings there, not in `modules`.
		const module = repositoryIn(path.join(repository.top, e.path));
		return !module || repositoryIsPlain(module, true, depth + 1);
	});
}

/** Whether its settings leave the files where they are: `core.worktree` can point anywhere. */
function worksHere(repository: Repository): boolean {
	const named = /^[^#;\n]*\bworktree\s*=\s*(.*)$/im.exec(fs.readFileSync(path.join(repository.common, 'config'), 'utf8'))?.[1].trim();
	return named === undefined || path.relative(repository.top, fs.realpathSync.native(path.resolve(repository.common, named))) === '';
}

/** Whether a git settings file names nothing that runs. Only the names count: an address or a value may hold any word. */
function configIsPlain(file: string): boolean {
	return !fs.readFileSync(file, 'utf8').split('\n').some(line => GIT_CONFIG_RUNS.test(line.replace(/"(\\.|[^"\\])*"/g, '').replace(/=.*$/s, '')));
}

/** The same for the submodules whose settings are kept in the project's own `.git`. */
function modulesArePlain(dir: string, depth: number): boolean {
	if (depth > MAX_DEPTH || !fs.existsSync(dir)) {
		return depth <= MAX_DEPTH;
	}
	return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).every(e => {
		const at = path.join(dir, e.name);
		return fs.existsSync(path.join(at, 'config')) ? configIsPlain(path.join(at, 'config')) && modulesArePlain(path.join(at, 'modules'), depth + 1) : modulesArePlain(at, depth + 1);
	});
}

interface IndexEntry {
	readonly path: string;
	/** It stands for a repository of its own (a submodule). */
	readonly repository: boolean;
}

/**
 * The files a git index names (gitformat-index, versions 2 to 4). Throws for anything it does not
 * know for sure, a split or sparse index among them, since those leave names out.
 */
export function readIndex(file: string): IndexEntry[] {
	const info = fs.statSync(file, { throwIfNoEntry: false });
	if (!info) {
		return []; // nothing was ever added
	}
	if (info.size > MAX_INDEX_BYTES) {
		throw new Error('the index is too large to read here');
	}
	const data = fs.readFileSync(file);
	const version = data.readUInt32BE(4);
	if (data.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4) {
		throw new Error('unknown index');
	}
	const entries: IndexEntry[] = [];
	const count = data.readUInt32BE(8);
	const hash = hashLength(data);
	let at = 12;
	let name = Buffer.alloc(0);
	for (let n = 0; n < count; n++) {
		const start = at;
		const type = data.readUInt32BE(at + 24) >>> 12;
		const extended = version > 2 && (data.readUInt16BE(at + 40 + hash) & 0x4000) !== 0;
		at += 42 + hash + (extended ? 2 : 0);
		if (version === 4) {
			// Only what differs from the name before it, behind how much of that one to drop.
			let byte = data[at++];
			let drop = byte & 0x7f;
			while (byte & 0x80) {
				byte = data[at++];
				drop = ((drop + 1) << 7) | (byte & 0x7f);
			}
			const end = data.indexOf(0, at);
			name = Buffer.concat([name.subarray(0, name.length - drop), data.subarray(at, end)]);
			at = end + 1;
		} else {
			const end = data.indexOf(0, at);
			name = data.subarray(at, end);
			at = start + ((end - start + 8) & ~7);
		}
		if (!name.length || ![0o10, 0o12, 0o16].includes(type)) {
			throw new Error('unknown entry');
		}
		entries.push({ path: name.toString('utf8'), repository: type === 0o16 });
	}
	while (at < data.length - hash) {
		const extension = data.toString('latin1', at, at + 4);
		if (!/^[A-Z]/.test(extension)) {
			throw new Error('an index in parts');
		}
		at += 8 + data.readUInt32BE(at + 4);
	}
	if (at !== data.length - hash) {
		throw new Error('unknown index');
	}
	return entries;
}

/** Bytes of one object name in this index. The repository's settings say `sha256`; the last bytes of the file prove either. */
function hashLength(data: Buffer): number {
	const matches = (kind: string, length: number): boolean => createHash(kind).update(data.subarray(0, data.length - length)).digest().equals(data.subarray(data.length - length));
	if (matches('sha1', 20)) {
		return 20;
	}
	if (matches('sha256', 32)) {
		return 32;
	}
	throw new Error('damaged index');
}
