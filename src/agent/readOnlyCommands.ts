/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { privateToRead } from './protectedReads';

/**
 * Commands that only look at the project, which the Default policy runs without a card.
 *
 * The rule is the opposite of a deny-list: a command passes only when every character, program and
 * option of it is one listed here, and every path it names stays in the project and is not
 * protected. Whatever is not understood asks, as before. Left out on purpose, though they look
 * harmless: options that write or start a program (`git diff --output`, `--ext-diff`, `--textconv`,
 * `rg --pre`, `sort -o`, `find -exec`, `-delete`, `-fprint`, `tree -o`, `uniq in out`), options that
 * read a list of files from a file, `awk`, `sed` other than `-n 10,20p`, `xargs`, and version
 * commands that may run what a project names (`yarn`, `pnpm`, `cargo`, `go`).
 */

/** The kind of shell a command line is written for. Each reads quotes and special characters differently. */
export type ShellKind = 'posix' | 'cmd' | 'powershell';

/** Where a command would run, and what it may look at. */
export interface ReadOnlyScope {
	/** The folder it runs in. */
	readonly cwd: string;
	/** The project's folders. */
	readonly roots: readonly string[];
	readonly protectedPaths: readonly string[];
	readonly shell: ShellKind;
}

/** The kind of `shell` (as {@link resolveAgentShell} found it), or undefined for one whose rules are not known here. */
export function shellKind(shell: string | undefined, platform: NodeJS.Platform = process.platform): ShellKind | undefined {
	if (!shell) {
		return platform === 'win32' ? 'cmd' : 'posix';
	}
	const name = shell.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
	return ['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(name) ? 'posix' : name === 'cmd' ? 'cmd' : name === 'pwsh' || name === 'powershell' ? 'powershell' : undefined;
}

/** Folders a recursive search may look through for protected files before it gives up and asks. */
const MAX_WALK = 20_000;

interface Word {
	readonly text: string;
	readonly quoted: boolean;
}

interface Part {
	/** How it is joined to the part before it. */
	readonly joined: '' | '&&' | '||' | ';' | '|';
	readonly words: Word[];
}

/** What may stand outside quotes. Everything else (globs, variables, redirections, brackets) means "ask". */
const PLAIN = /[A-Za-z0-9_./:=+~-]/;

/** Splits a line into its parts and words, or undefined at the first thing whose meaning is not certain. */
function parse(line: string, shell: ShellKind): Part[] | undefined {
	const parts: Part[] = [];
	let words: Word[] = [];
	let joined: Part['joined'] = '';
	let word = '';
	let inWord = false;
	let quoted = false;
	const endWord = () => {
		if (inWord) {
			words.push({ text: word, quoted });
		}
		word = '';
		inWord = quoted = false;
	};
	const endPart = (next: Part['joined']): boolean => {
		endWord();
		if (!words.length) {
			return false;
		}
		parts.push({ joined, words });
		words = [];
		joined = next;
		return true;
	};
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === ' ' || c === '\t') {
			endWord();
		} else if (c === '"' || (c === '\'' && shell !== 'cmd')) {
			const end = line.indexOf(c, i + 1);
			const text = end < 0 ? '' : line.slice(i + 1, end);
			// Control characters, and the curly quotes PowerShell takes for real ones, never.
			if (end < 0 || /[\u0000-\u001f\u007f\u2018-\u201f]/.test(text)) {
				return undefined;
			}
			// Inside double quotes a shell still expands; a backslash before the closing quote may not close it.
			if (c === '"' && (/[$`!]|\\$/.test(text) || (shell === 'cmd' && text.includes('%')))) {
				return undefined;
			}
			// Windows PowerShell passes a quote inside an argument on unescaped, which can split it in two.
			if (c === '\'' && shell === 'powershell' && text.includes('"')) {
				return undefined;
			}
			// Glued to other text (`"x".env`), Windows shells may see two words where this sees one.
			if (shell !== 'posix' && ((inWord && !/^[-/]/.test(word)) || !/^([ \t|&;]|$)/.test(line.slice(end + 1, end + 2)))) {
				return undefined;
			}
			word += text;
			inWord = quoted = true;
			i = end;
		} else if (c === '&' && line[i + 1] === '&') {
			if (!endPart('&&')) { return undefined; }
			i++;
		} else if (c === '|') {
			const or = line[i + 1] === '|';
			if (!endPart(or ? '||' : '|')) { return undefined; }
			i += or ? 1 : 0;
		} else if (c === ';' && shell !== 'cmd') {
			if (!endPart(';')) { return undefined; }
		} else if (c === '=' && shell === 'cmd' && !word.startsWith('-')) {
			return undefined; // separates words there
		} else if (PLAIN.test(c) || (c === '\\' && shell !== 'posix') || (c === '%' && shell === 'posix') || (c === ',' && shell === 'posix')) {
			word += c;
			inWord = true;
		} else {
			return undefined;
		}
	}
	if (inWord || words.length) {
		return endPart('') ? parts : undefined;
	}
	return (joined as Part['joined']) === ';' ? parts : undefined; // `ls;` is complete, `ls &&` is not
}

/** How one program may be used. */
interface Rule {
	/** Shells in which the name means this program. */
	readonly in?: readonly ShellKind[];
	/** Options that may be given, each compared as a whole. */
	readonly options: RegExp;
	/** What the words that are not options are: files it reads, names it only prints, or nothing at all. */
	readonly words: 'files' | 'text' | 'none';
	/** The first word is a pattern, not a file, unless one of these options gave it. */
	readonly patternUnless?: RegExp;
	/** Options whose next word is a value, not a file. */
	readonly takesValue?: RegExp;
	/** Reads whole folders: with this option, or always. */
	readonly recursive?: RegExp | true;
	/** Whether a recursive read passes hidden files by. */
	readonly skipsHidden?: boolean;
	/** Only names are read, so a file pattern is harmless. */
	readonly namesOnly?: boolean;
	/** Given a folder it would show the files in it. */
	readonly noFolders?: boolean;
	/** May stand on the right of a pipe. */
	readonly filter?: boolean;
}

const POSIX = ['posix'] as const;
const PS = ['powershell'] as const;
const NONE = /^(?!)/;

const GET_CHILD_ITEM: Rule = { in: PS, options: /^-(Recurse|Force|Name|File|Directory|Hidden|Path|LiteralPath|Filter|Include|Exclude|Depth)$/i, words: 'files', takesValue: /^-(Filter|Include|Exclude|Depth)$/i, namesOnly: true };
const GET_CONTENT: Rule = { in: PS, options: /^-(Path|LiteralPath|TotalCount|Head|First|Tail|Last|Raw|Encoding)$/i, words: 'files', takesValue: /^-(TotalCount|Head|First|Tail|Last|Encoding)$/i };
const PS_FILTER: Rule = { in: PS, options: /^-(First|Last|Skip|Unique|Property|Descending|Line|Word|Character|AutoSize|Wrap)$/i, words: 'text', filter: true };

const RULES: Readonly<Record<string, Rule>> = {
	pwd: { options: NONE, words: 'none' },
	'get-location': { in: PS, options: NONE, words: 'none' },
	echo: { options: /^-n$/, words: 'text' },
	ls: { in: POSIX, options: /^(-[A-Za-z0-9]+|--(all|almost-all|color=never|recursive|human-readable|group-directories-first|classify))$/, words: 'files', namesOnly: true, filter: false },
	dir: { in: ['cmd'], options: /^\/(a|b|s|o|n|w|q|l|p|-p|a:?-?[dhsra]+|o:?-?[nesdg]+)$/i, words: 'files', namesOnly: true },
	cat: { in: POSIX, options: /^(-[AbeEnstTuv]+|--(number|show-all))$/, words: 'files', filter: true },
	type: { in: ['cmd'], options: NONE, words: 'files' },
	head: { in: POSIX, options: /^(-\d+|-[ncqv]\d*|--(lines|bytes)=\d+)$/, words: 'files', takesValue: /^-[nc]$/, filter: true },
	tail: { in: POSIX, options: /^(-\d+|-[ncqv]\d*|--(lines|bytes)=\d+)$/, words: 'files', takesValue: /^-[nc]$/, filter: true },
	wc: { in: POSIX, options: /^-[lwcmL]+$/, words: 'files', filter: true },
	nl: { in: POSIX, options: /^-b?a$/, words: 'files', filter: true },
	sort: { in: POSIX, options: /^-[bdfghinMrRVu]+$|^-[kt].{0,10}$/, words: 'files', takesValue: /^-[kt]$/, filter: true },
	uniq: { in: POSIX, options: /^-[cdiu]+$/, words: 'none', filter: true },
	cut: { in: POSIX, options: /^-[dfcb].{0,20}$|^-s$/, words: 'files', takesValue: /^-[dfcb]$/, filter: true },
	tr: { in: POSIX, options: /^-[dsc]+$/, words: 'text', filter: true },
	sed: { in: POSIX, options: /^-n$/, words: 'files', filter: true },
	basename: { in: POSIX, options: NONE, words: 'text' },
	dirname: { in: POSIX, options: NONE, words: 'text' },
	which: { in: POSIX, options: /^-a$/, words: 'text' },
	stat: { in: POSIX, options: NONE, words: 'files', namesOnly: true },
	file: { in: POSIX, options: /^-b$/, words: 'files' },
	du: { in: POSIX, options: /^-[ashckmd]+\d*$/, words: 'files', takesValue: /^-d$/, namesOnly: true },
	tree: { in: POSIX, options: /^(-[adfiFDhs]+|-[LI])$/, words: 'files', takesValue: /^-[LI]$/, namesOnly: true },
	diff: { in: POSIX, options: /^(-[uqwbBi]+|-U\d+)$/, words: 'files', noFolders: true },
	find: {
		in: POSIX, words: 'files', namesOnly: true,
		options: /^-(name|iname|path|ipath|not|o|or|a|and|type|maxdepth|mindepth|mtime|mmin|size|empty|print|prune)$/,
		takesValue: /^-(name|iname|path|ipath|type|maxdepth|mindepth|mtime|mmin|size)$/,
	},
	grep: {
		options: /^(-[ivwxclLnohHsqarEFGPI]*[ABCme]?\d*|--(ignore-case|line-number|recursive|count|files-with-matches|fixed-strings|extended-regexp|word-regexp|no-heading|color=never|(include|exclude|exclude-dir)=.+))$/,
		words: 'files', patternUnless: /^-[A-Za-z]*e/, takesValue: /^-[A-Za-z]*[ABCme]$/, recursive: /^(-[A-Za-z]*r|--recursive)/, filter: true,
	},
	rg: {
		options: /^(-[ivwxclnNoHIFSsPU]*[eABCmgtT]?\d*|--(files|files-with-matches|count|ignore-case|line-number|no-heading|heading|fixed-strings|smart-case|word-regexp|multiline|color=never|no-messages|sort=path|max-count=\d+|context=\d+|glob=.+|type=\w+))$/,
		words: 'files', patternUnless: /^(-[A-Za-z]*e|--files$)/, takesValue: /^-[A-Za-z]*[ABCmegtT]$/, recursive: true, skipsHidden: true, filter: true,
	},
	findstr: { in: ['cmd', 'powershell'], options: /^\/([inrlvmxbe]|c:.+)$/i, words: 'files', patternUnless: /^\/c:/i, filter: true },
	'get-childitem': GET_CHILD_ITEM, gci: GET_CHILD_ITEM,
	'get-content': GET_CONTENT, gc: GET_CONTENT,
	'select-object': PS_FILTER, select: PS_FILTER, 'measure-object': PS_FILTER, measure: PS_FILTER, 'sort-object': PS_FILTER, 'format-table': PS_FILTER, ft: PS_FILTER, 'format-list': PS_FILTER, fl: PS_FILTER, 'out-string': PS_FILTER,
	'test-path': { in: PS, options: /^-(Path|LiteralPath)$/i, words: 'files', namesOnly: true },
};

/** Names that mean a different command in PowerShell, where they are aliases. */
const POWERSHELL_ALIAS: Readonly<Record<string, string>> = { ls: 'get-childitem', dir: 'get-childitem', cat: 'get-content', type: 'get-content', pwd: 'get-location', sort: 'sort-object' };

/** Programs whose version may be asked for: only ones that answer it without looking at what the project says to run. */
const VERSION_OF = /^(node|npm|git|python|python3|py|deno|bun|java|gcc|clang|make|cmake|docker|rg)$/;
const VERSION_WORD = /^(-v|-V|--version|-version)$/;

/** Git subcommands that only read, with every option each may be given. */
const GIT_OUTPUT = 'p|u|U\\d+|w|b|M|C|R|s|z|-patch|-no-patch|-stat|-shortstat|-numstat|-name-only|-name-status|-summary|-color=never|-no-color|-minimal|-patience|-histogram|-word-diff|-ignore-all-space|-ignore-space-change|-ignore-blank-lines|-diff-filter=\\w+|-unified=\\d+|-no-ext-diff|-no-textconv|-no-renames|-relative|-check';
const GIT_HISTORY = '\\d+|n\\d*|i|S.*|G.*|-oneline|-graph|-all|-branches|-tags|-remotes|-decorate|-no-decorate|-reverse|-follow|-merges|-no-merges|-first-parent|-abbrev-commit|-max-count=\\d+|-skip=\\d+|-(since|after|until|before|author|committer|grep|format|pretty|date)=.*|-date-order|-topo-order';
const GIT: Readonly<Record<string, { readonly options: RegExp; readonly words: boolean }>> = {
	status: { options: /^-(s|b|sb|u|uno|uall|unormal|-short|-branch|-porcelain(=v[12])?|-untracked-files(=\w+)?|-ignored|-long|-no-renames)$/, words: true },
	diff: { options: new RegExp(`^-(${GIT_OUTPUT}|-cached|-staged|-merge-base)$`), words: true },
	log: { options: new RegExp(`^-(${GIT_OUTPUT}|${GIT_HISTORY})$`), words: true },
	show: { options: new RegExp(`^-(${GIT_OUTPUT}|${GIT_HISTORY})$`), words: true },
	branch: { options: /^-(a|r|v|vv|av|avv|-all|-remotes|-list|-show-current|-verbose|-no-color)$/, words: false },
	remote: { options: /^-v$/, words: false },
	'rev-parse': { options: /^--(abbrev-ref|short|show-toplevel|show-prefix|is-inside-work-tree|git-dir|verify)$/, words: true },
	'ls-files': { options: /^-(m|o|s|c|d|-modified|-others|-cached|-deleted|-exclude-standard)$/, words: true },
	blame: { options: /^-(w|e|s|L.*)$/, words: true },
};

/** Settings of a repository that make reading it start a program or fetch from somewhere, or that name more settings. */
const GIT_CONFIG_RUNS = /\b(fsmonitor|external|textconv|command|sshcommand|clean|smudge|process|driver|program|include|includeif|promisor|partialclone\w*|worktreeconfig|hookspath)\b/i;

/** Whether `command` only reads the project, so that it may run without asking. Never throws; any doubt is a no. */
export async function isReadOnlyCommand(command: string, scope: ReadOnlyScope): Promise<boolean> {
	try {
		if (command.length > 4_000 || !scope.roots.length || (scope.shell === 'posix' && process.env.CDPATH) || pathLeadsHere(scope)) {
			return false;
		}
		const parts = parse(command.trim(), scope.shell);
		if (!parts?.length) {
			return false;
		}
		let { cwd } = scope;
		for (const [i, part] of parts.entries()) {
			const [first, ...args] = part.words;
			const name = scope.shell === 'posix' ? first.text : first.text.toLowerCase();
			if (first.quoted) {
				return false;
			}
			if (name === 'cd') {
				// Only a plain step into a folder that is there, joined so that a failure stops the rest.
				const to = args.length === 1 && !args[0].text.startsWith('-') ? inProject(args[0].text, cwd, scope) : undefined;
				if (!to || part.joined === '|' || part.joined === '||' || (parts[i + 1] && parts[i + 1].joined !== '&&') || !fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()) {
					return false;
				}
				cwd = to;
				continue;
			}
			if (await shadowed(name, cwd) || !await allowed(name, args, part.joined === '|', cwd, scope)) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/** A file in the folder that Windows would start instead of the program of that name. */
async function shadowed(name: string, cwd: string): Promise<boolean> {
	return (await fs.promises.readdir(cwd)).some(entry => entry.toLowerCase().replace(/\.(exe|com|cmd|bat|ps1|vbs|js)$/, '') === name.toLowerCase() && !fs.statSync(path.join(cwd, entry), { throwIfNoEntry: false })?.isDirectory());
}

async function allowed(name: string, args: readonly Word[], piped: boolean, cwd: string, scope: ReadOnlyScope): Promise<boolean> {
	if (VERSION_OF.test(name) && args.length === 1 && VERSION_WORD.test(args[0].text)) {
		return !piped;
	}
	if (name === 'git') {
		return !piped && gitReads(args.map(a => a.text), cwd, scope);
	}
	const known = scope.shell === 'powershell' ? POWERSHELL_ALIAS[name] ?? name : name;
	const rule = Object.prototype.hasOwnProperty.call(RULES, known) ? RULES[known] : undefined;
	if (!rule || (rule.in && !rule.in.includes(scope.shell)) || (piped && !rule.filter)) {
		return false;
	}
	const files: string[] = [];
	const options: string[] = [];
	const globs: string[] = [];
	let previous = '';
	const isOption = (word: string) => (word.startsWith('-') && word !== '-') || ((scope.shell === 'cmd' || known === 'findstr') && word.startsWith('/'));
	for (const { text, quoted } of args) {
		if (isOption(text)) {
			// PowerShell treats a quoted `-x` as text and a program does not: not worth telling apart.
			if ((quoted && !/^(-[A-Za-z]+|--?[\w-]+=.*|\/c:.*)/.test(text)) || !rule.options.test(text)) {
				return false;
			}
			options.push(text);
			const glob = /^(?:--(?:include|exclude|exclude-dir|glob)=|-g)(.+)$/.exec(text)?.[1];
			if (glob && !text.startsWith('--exclude')) {
				globs.push(glob);
			}
		} else if (rule.takesValue?.test(previous)) {
			if (/g$/.test(previous) && known === 'rg') {
				globs.push(text);
			}
		} else {
			files.push(text);
		}
		previous = text;
	}
	if (rule.words === 'none') {
		return !files.length;
	}
	if (rule.words === 'text') {
		return true;
	}
	if (known === 'sed' && !(options.length === 1 && /^\d+(,(\d+|\$))?p$/.test(files.shift() ?? ''))) {
		return false;
	}
	if (rule.patternUnless && !options.some(o => rule.patternUnless!.test(o))) {
		if (!files.length) {
			return false;
		}
		files.shift();
	}
	if (!rule.namesOnly && files.some(f => /[*?[\]`]/.test(f))) {
		return false; // which files that is, only the program knows
	}
	const targets: string[] = [];
	for (const file of files) {
		const at = file === '-' ? cwd : inProject(file, cwd, scope);
		if (!at) {
			return false;
		}
		if (rule.noFolders && fs.statSync(at, { throwIfNoEntry: false })?.isDirectory()) {
			return false;
		}
		targets.push(at);
	}
	const recursive = rule.recursive === true || (rule.recursive instanceof RegExp && options.some(o => (rule.recursive as RegExp).test(o)));
	if (!recursive || (known === 'rg' && piped && !files.length)) {
		return true;
	}
	// A search through folders shows whatever matches in them, protected files included.
	const wanted = globs.filter(g => !g.startsWith('!'));
	if (wanted.some(g => !/^(\*\*\/)?\*\.[A-Za-z0-9]+$/.test(g))) {
		return false;
	}
	const endings = wanted.map(g => g.slice(g.lastIndexOf('.')).toLowerCase());
	const excluded = new Set(options.flatMap(o => /^--exclude(?:-dir)?=([\w.-]+)$/.exec(o)?.[1] ?? []));
	return !await holdsProtected(targets.length ? targets : [cwd], cwd, scope, rel => {
		const base = path.basename(rel);
		return !excluded.has(base) && (endings.length ? endings.some(e => base.toLowerCase().endsWith(e)) : !(rule.skipsHidden && base.startsWith('.')));
	}, dir => !excluded.has(dir) && !(rule.skipsHidden && (dir.startsWith('.') || dir === 'node_modules')));
}

/** `git <subcommand>` with only options that read, in a repository whose own settings start nothing. */
function gitReads(args: string[], cwd: string, scope: ReadOnlyScope): boolean {
	while (args[0] === '--no-pager' || args[0] === '--no-optional-locks') {
		args = args.slice(1);
	}
	const [name, ...rest] = args;
	if (name === 'stash' && rest.length === 1 && rest[0] === 'list') {
		return repositoryIsPlain(cwd);
	}
	const rule = Object.prototype.hasOwnProperty.call(GIT, name ?? '') ? GIT[name] : undefined;
	if (!rule) {
		return false;
	}
	for (const [i, arg] of rest.entries()) {
		if (arg === '--') {
			continue;
		}
		if (arg.startsWith('-')) {
			if (!rule.options.test(arg)) {
				return false;
			}
			continue;
		}
		if (/^-(n|S|G|L)$/.test(rest[i - 1] ?? '')) {
			continue; // its value
		}
		// `rev:path` shows a file as it was, a protected one too. Patterns and `:(…)` can name anything.
		const file = arg.includes(':') ? arg.slice(arg.indexOf(':') + 1) : arg;
		if (!rule.words || /^:|[*?[\]\\]/.test(arg) || (file && !inProject(file, cwd, scope))) {
			return false;
		}
	}
	return repositoryIsPlain(cwd);
}

/**
 * Whether reading the repository around `cwd` starts nothing. Git runs programs its settings name
 * even for `git status`, and a copied project folder brings its own `.git/config` along.
 */
function repositoryIsPlain(cwd: string): boolean {
	const has = (file: string) => fs.existsSync(file);
	for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
		const dot = path.join(at, '.git');
		const info = fs.statSync(dot, { throwIfNoEntry: false });
		if (info) {
			let gitDir = dot;
			if (!info.isDirectory()) {
				gitDir = path.resolve(at, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1].trim() ?? '');
				const common = path.join(gitDir, 'commondir');
				gitDir = has(common) ? path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim()) : gitDir;
			}
			// This one hook runs when `git status` or `git diff` refreshes the index.
			return configIsPlain(path.join(gitDir, 'config')) && !has(path.join(gitDir, 'hooks', 'post-index-change')) && modulesArePlain(path.join(gitDir, 'modules'), 0);
		}
		// A folder laid out like a bare repository is taken for one, with the settings lying in it.
		if (has(path.join(at, 'HEAD')) && has(path.join(at, 'objects')) && has(path.join(at, 'refs'))) {
			return false;
		}
		if (path.dirname(at) === at) {
			return true;
		}
	}
}

/** Whether a git settings file names nothing that runs. Only the names count: an address or a value may hold any word. */
function configIsPlain(file: string): boolean {
	return !fs.readFileSync(file, 'utf8').split('\n').some(line => GIT_CONFIG_RUNS.test(line.replace(/"(\\.|[^"\\])*"/g, '').replace(/=.*$/s, '')));
}

/** The same for the submodules, which `git status` looks into as well. */
function modulesArePlain(dir: string, depth: number): boolean {
	if (depth > 4 || !fs.existsSync(dir)) {
		return depth <= 4;
	}
	return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).every(e => {
		const at = path.join(dir, e.name);
		return fs.existsSync(path.join(at, 'config')) ? configIsPlain(path.join(at, 'config')) && modulesArePlain(path.join(at, 'modules'), depth + 1) : modulesArePlain(at, depth + 1);
	});
}

/** Whether a program of the project could stand in for a real one: a search path entry that is relative or inside it. */
function pathLeadsHere(scope: ReadOnlyScope): boolean {
	return (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).some(entry => entry === '' ? process.platform !== 'win32'
		: !path.isAbsolute(entry.replace(/^"|"$/g, '')) || scope.roots.some(root => {
			const rel = path.relative(root, entry);
			return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
		}));
}

/** Where `file` is, when that is in the project and not protected, by its name and by where links take it. */
function inProject(file: string, cwd: string, scope: ReadOnlyScope): string | undefined {
	if (/^~|^[\\/]{2}/.test(file) || /:/.test(file.replace(/^[A-Za-z]:(?=[\\/])/, '')) || /=~/.test(file) || (scope.shell === 'posix' && /^=/.test(file))) {
		return undefined;
	}
	const at = path.resolve(cwd, scope.shell === 'posix' ? file : file.replace(/\\/g, '/'));
	const isProtected = privateToRead(scope.protectedPaths);
	const fine = (target: string, roots: readonly string[]): boolean => roots.some(root => {
		const rel = path.relative(root, target);
		return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && !isProtected(rel);
	});
	if (!fine(at, scope.roots)) {
		return undefined;
	}
	let real: string;
	try {
		real = fs.realpathSync.native(at);
	} catch (err) {
		// Not there: nothing to read. A link that leads nowhere is something else.
		return (err as NodeJS.ErrnoException).code === 'ENOENT' && !fs.lstatSync(at, { throwIfNoEntry: false }) ? at : undefined;
	}
	return fine(real, scope.roots.map(root => fs.realpathSync.native(root))) ? at : undefined;
}

/** Whether a search through `targets` could show a protected file: one of those `shows` says it reads. Too many files counts as yes. */
async function holdsProtected(targets: readonly string[], cwd: string, scope: ReadOnlyScope, shows: (rel: string) => boolean, enters: (dir: string) => boolean): Promise<boolean> {
	const isProtected = privateToRead(scope.protectedPaths);
	const root = scope.roots.find(r => !path.relative(r, cwd).startsWith('..')) ?? cwd;
	let seen = 0;
	const queue = targets.filter(t => fs.statSync(t, { throwIfNoEntry: false })?.isDirectory());
	for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
		for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
			if (++seen > MAX_WALK) {
				return true;
			}
			const full = path.join(dir, entry.name);
			const rel = path.relative(root, full);
			if (entry.isDirectory()) {
				if (enters(entry.name)) {
					if (isProtected(rel)) {
						return true;
					}
					queue.push(full);
				}
			} else if (isProtected(rel) && shows(rel)) {
				return true;
			}
		}
	}
	return false;
}
