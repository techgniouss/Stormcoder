/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { privateToRead } from './protectedReads';
import { gitReads } from './readOnlyGit';
import { ReadOnlyScope, ShellKind, inProject, leaves } from './readOnlyScope';

export type { ReadOnlyScope, ShellKind } from './readOnlyScope';

/**
 * Commands that only look at the project, which the Default policy runs without a card.
 *
 * The rule is the opposite of a deny-list: a command passes only when every character, program and
 * option of it is one listed here, and every path it names stays in the project and is not
 * protected. Whatever is not understood asks, as before. Left out on purpose, though they look
 * harmless: options that write or start a program (`rg --pre`, `sort -o`, `find -exec`, `-delete`, `-fprint`, `tree -o`, `uniq in out`), options that
 * read a list of files from a file, `awk`, `sed` other than `-n 10,20p`, `xargs`, and version
 * commands that may run what a project names (`yarn`, `pnpm`, `cargo`, `go`). For every option it is
 * known whether the next word belongs to it, so a word is never taken for a value when it is a file.
 */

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

/** Options whose next word is their value, and what that value may be. One that starts with `-` never passes. */
type Values = readonly (readonly [option: RegExp, value: RegExp])[];

/** How one program may be used. */
interface Rule {
	/** Shells in which the name means this program. */
	readonly in?: readonly ShellKind[];
	/** Options that are complete as they stand, each compared as a whole. */
	readonly options: RegExp;
	/** Options that take the next word. */
	readonly values?: Values;
	/** Options whose next word is a file it reads. */
	readonly fileAfter?: RegExp;
	/** What the words that are not options are: files it reads, names it only prints, or nothing at all. */
	readonly words: 'files' | 'text' | 'none';
	/** The first word is a pattern, not a file, unless one of these options gave it. */
	readonly patternUnless?: RegExp;
	/** It finds its options after the files too, in every version of it. */
	readonly optionsAnywhere?: boolean;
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
const NUMBER = /^\d+$/;
/** A value that may be anything but an option. */
const TEXT = /^[^-]/;
const ONE_CHARACTER = /^[^-]$/;

const GET_CHILD_ITEM: Rule = { in: PS, options: /^-(Recurse|Force|Name|File|Directory|Hidden)$/i, values: [[/^-(Filter|Include|Exclude)$/i, TEXT], [/^-Depth$/i, NUMBER]], fileAfter: /^-(Path|LiteralPath)$/i, words: 'files', optionsAnywhere: true, namesOnly: true };
const GET_CONTENT: Rule = { in: PS, options: /^-Raw$/i, values: [[/^-(TotalCount|Head|First|Tail|Last)$/i, NUMBER], [/^-Encoding$/i, /^[A-Za-z0-9]+$/]], fileAfter: /^-(Path|LiteralPath)$/i, words: 'files', optionsAnywhere: true };
const PS_FILTER: Rule = { in: PS, options: /^-(First|Last|Skip|Unique|Property|Descending|Line|Word|Character|AutoSize|Wrap)$/i, words: 'text', filter: true };
const LINES: Pick<Rule, 'options' | 'values'> = { options: /^(-\d+|-[qv]|-[nc]\d+|--(lines|bytes)=\d+)$/, values: [[/^-[nc]$/, /^\+?\d+$/]] };

const RULES: Readonly<Record<string, Rule>> = {
	pwd: { options: NONE, words: 'none' },
	'get-location': { in: PS, options: NONE, words: 'none' },
	echo: { options: /^-([neE]+$|-)/, words: 'text' },
	ls: { in: POSIX, options: /^(-[1aAbBcCdfFgGhiklmnNopqQrRsStuUvxX]+|--(all|almost-all|color=never|recursive|human-readable|group-directories-first|classify))$/, words: 'files', namesOnly: true, filter: false },
	dir: { in: ['cmd'], options: /^\/(a|b|s|o|n|w|q|l|p|-p|a:?-?[dhsra]+|o:?-?[nesdg]+)$/i, words: 'files', namesOnly: true },
	cat: { in: POSIX, options: /^(-[AbeEnstTuv]+|--(number|show-all))$/, words: 'files', filter: true },
	type: { in: ['cmd'], options: NONE, words: 'files' },
	head: { in: POSIX, ...LINES, words: 'files', filter: true },
	tail: { in: POSIX, ...LINES, words: 'files', filter: true },
	wc: { in: POSIX, options: /^-[lwcmL]+$/, words: 'files', filter: true },
	nl: { in: POSIX, options: /^-ba$/, words: 'files', filter: true },
	sort: { in: POSIX, options: /^-[bdfghinMrRVu]+$|^-[bdfghinMrRVu]*k\d[\d.,bdfghinMrRV]*$|^-t[^-]$/, values: [[/^-[bdfghinMrRVu]*k$/, /^\d[\d.,bdfghinMrRV]*$/], [/^-t$/, ONE_CHARACTER]], words: 'files', filter: true },
	uniq: { in: POSIX, options: /^-[cdiu]+$/, words: 'none', filter: true },
	cut: { in: POSIX, options: /^-s$|^-[fcb][\d,-]+$|^-d[^-]$/, values: [[/^-[fcb]$/, /^\d[\d,-]*$/], [/^-d$/, ONE_CHARACTER]], words: 'files', filter: true },
	tr: { in: POSIX, options: /^-[dsc]+$/, words: 'text', filter: true },
	sed: { in: POSIX, options: /^-n$/, words: 'files', filter: true },
	basename: { in: POSIX, options: NONE, words: 'text' },
	dirname: { in: POSIX, options: NONE, words: 'text' },
	which: { in: POSIX, options: /^-a$/, words: 'text' },
	stat: { in: POSIX, options: NONE, words: 'files', namesOnly: true },
	file: { in: POSIX, options: /^-b$/, words: 'files' },
	du: { in: POSIX, options: /^-[ashckm]+$|^-[ashckm]*d\d+$/, values: [[/^-[ashckm]*d$/, NUMBER]], words: 'files', namesOnly: true },
	tree: { in: POSIX, options: /^-[adfiFDhs]+$/, values: [[/^-L$/, NUMBER], [/^-I$/, TEXT]], words: 'files', optionsAnywhere: true, namesOnly: true },
	diff: { in: POSIX, options: /^(-[uqwbBi]+|-U\d+)$/, words: 'files', noFolders: true },
	find: {
		in: POSIX, words: 'files', namesOnly: true, optionsAnywhere: true,
		options: /^-(not|o|or|a|and|empty|print|prune)$/,
		values: [[/^-(name|iname|path|ipath)$/, TEXT], [/^-type$/, /^[bcdpfls]$/], [/^-(maxdepth|mindepth)$/, NUMBER], [/^-(mtime|mmin)$/, /^[+-]?\d+$/], [/^-size$/, /^[+-]?\d+[bcwkMG]?$/]],
	},
	grep: {
		options: /^(-[ivwxclLnohHsqarEFGPI]+|-[ivwxclLnohHsqarEFGPI]*[ABCm]?\d+|--(ignore-case|line-number|recursive|count|files-with-matches|fixed-strings|extended-regexp|word-regexp|no-heading|color=never|(include|exclude|exclude-dir)=.+))$/,
		values: [[/^-[ivwxclLnohHsqarEFGPI]*[ABCm]$/, NUMBER], [/^-[ivwxclLnohHsqarEFGPI]*e$/, TEXT]],
		words: 'files', patternUnless: /^-[A-Za-z]*e$/, optionsAnywhere: true, recursive: /^(-[A-Za-z]*r|--recursive)/, filter: true,
	},
	rg: {
		options: /^(-[ivwxclnNoHIFSsPU]+|-[ivwxclnNoHIFSsPU]*[ABCm]\d+|-[tT][a-z]+|--(files|files-with-matches|count|ignore-case|line-number|no-heading|heading|fixed-strings|smart-case|word-regexp|multiline|color=never|no-messages|sort=path|max-count=\d+|context=\d+|glob=.+|type=\w+))$/,
		values: [[/^-[ivwxclnNoHIFSsPU]*[ABCm]$/, NUMBER], [/^-[ivwxclnNoHIFSsPU]*[eg]$/, TEXT], [/^-[ivwxclnNoHIFSsPU]*[tT]$/, /^[a-z]+$/]],
		words: 'files', patternUnless: /^(-[ivwxclnNoHIFSsPU]*e|--files)$/, optionsAnywhere: true, recursive: true, skipsHidden: true, filter: true,
	},
	findstr: { in: ['cmd', 'powershell'], options: /^\/([inrlvmxbe]|c:.+)$/i, words: 'files', patternUnless: /^\/c:/i, optionsAnywhere: true, noFolders: true, filter: true },
	'get-childitem': GET_CHILD_ITEM, gci: GET_CHILD_ITEM,
	'get-content': GET_CONTENT, gc: GET_CONTENT,
	'select-object': PS_FILTER, select: PS_FILTER, 'measure-object': PS_FILTER, measure: PS_FILTER, 'sort-object': PS_FILTER, 'format-table': PS_FILTER, ft: PS_FILTER, 'format-list': PS_FILTER, fl: PS_FILTER, 'out-string': PS_FILTER,
	'test-path': { in: PS, options: NONE, fileAfter: /^-(Path|LiteralPath)$/i, words: 'files', namesOnly: true },
};

/** File types of `rg` and what their files end in. A type shows hidden files too, so any other one asks. */
const RG_TYPES: Readonly<Record<string, readonly string[]>> = {
	js: ['.js', '.jsx', '.cjs', '.mjs', '.vue'], ts: ['.ts', '.tsx', '.cts', '.mts'], py: ['.py', '.pyi'], css: ['.css', '.scss'], html: ['.html', '.htm', '.ejs'],
	md: ['.md', '.mdx', '.markdown', '.mdown', '.mdwn', '.mkd', '.mkdn'], json: ['.json', '.sarif', 'composer.lock'], go: ['.go'], rust: ['.rs'],
};

/** Names that mean a different command in PowerShell, where they are aliases. */
const POWERSHELL_ALIAS: Readonly<Record<string, string>> = { ls: 'get-childitem', dir: 'get-childitem', cat: 'get-content', type: 'get-content', pwd: 'get-location', sort: 'sort-object' };

/** Programs whose version may be asked for: only ones that answer it without looking at what the project says to run. */
const VERSION_OF = /^(node|npm|git|python|python3|py|deno|bun|java|gcc|clang|make|cmake|docker|rg)$/;
const VERSION_WORD = /^(-v|-V|--version|-version)$/;

/** Whether `command` only reads the project, so that it may run without asking. Never throws; any doubt is a no. */
export async function isReadOnlyCommand(command: string, scope: ReadOnlyScope): Promise<boolean> {
	try {
		if (command.length > 4_000 || !scope.roots.length || (scope.shell === 'posix' && (process.env.CDPATH || process.env.POSIXLY_CORRECT !== undefined)) || pathLeadsHere(scope)) {
			return false;
		}
		const parts = parse(command.trim(), scope.shell);
		if (!parts?.length) {
			return false;
		}
		// A `cd` that fails, or is passed over, leaves the shell where it was. So every part after one must need it done.
		const firstMove = parts.findIndex(part => part.words[0].text.toLowerCase() === 'cd');
		if (firstMove >= 0 && parts.slice(firstMove + 1).some(part => part.joined === ';' || part.joined === '||')) {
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
				// Only a plain step into a folder that is there, by no link: what `..` means after one depends on who is asked.
				const to = args.length === 1 && !args[0].text.startsWith('-') ? inProject(args[0].text, cwd, scope) : undefined;
				if (!to || part.joined === '|' || part.joined === '||' || (parts[i + 1] && parts[i + 1].joined !== '&&') || !fs.statSync(to, { throwIfNoEntry: false })?.isDirectory()
					|| path.relative(fs.realpathSync.native(cwd), fs.realpathSync.native(to)) !== path.relative(cwd, to)) {
					return false;
				}
				cwd = to;
				continue;
			}
			if (await shadowed(name, cwd, scope.shell) || !await allowed(name, args, part.joined === '|', cwd, scope)) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/** A file in the folder that Windows would start instead of the program of that name. cmd starts any kind it is told to (`PATHEXT`), so there every ending counts. */
async function shadowed(name: string, cwd: string, shell: ShellKind): Promise<boolean> {
	const ending = shell === 'posix' ? /\.(exe|com|cmd|bat|ps1|vbs|vbe|js|jse|wsf|wsh|msc)$/ : /(?<=.)\.[^.]*$/;
	return (await fs.promises.readdir(cwd)).some(entry => [entry.toLowerCase(), entry.toLowerCase().replace(ending, '')].includes(name.toLowerCase()) && !fs.statSync(path.join(cwd, entry), { throwIfNoEntry: false })?.isDirectory());
}

async function allowed(name: string, args: readonly Word[], piped: boolean, cwd: string, scope: ReadOnlyScope): Promise<boolean> {
	if (VERSION_OF.test(name) && args.length === 1 && VERSION_WORD.test(args[0].text)) {
		return !piped;
	}
	if (name === 'git') {
		return !piped && args.every(a => a.text) && gitReads(args.map(a => a.text), cwd, scope);
	}
	const known = scope.shell === 'powershell' ? POWERSHELL_ALIAS[name] ?? name : name;
	const rule = Object.prototype.hasOwnProperty.call(RULES, known) ? RULES[known] : undefined;
	if (!rule || (rule.in && !rule.in.includes(scope.shell)) || (piped && !rule.filter)) {
		return false;
	}
	if (known === 'rg' && process.env.RIPGREP_CONFIG_PATH) {
		return false; // more options, from a file
	}
	const files: string[] = [];
	const options: string[] = [];
	const globs: string[] = [];
	const types: string[] = [];
	const isOption = (word: string) => (word.startsWith('-') && word !== '-') || ((scope.shell === 'cmd' || known === 'findstr') && word.startsWith('/'));
	for (let i = 0; i < args.length; i++) {
		const { text, quoted } = args[i];
		if (!text && scope.shell !== 'posix') {
			return false; // Windows PowerShell leaves an empty word out, and the next one takes its place
		}
		if (!isOption(text)) {
			files.push(text);
			continue;
		}
		if (quoted && rule.in === PS) {
			return false; // a quoted `-x` is text to a cmdlet
		}
		options.push(text);
		const isFile = rule.fileAfter?.test(text);
		const value = isFile ? TEXT : rule.values?.find(([option]) => option.test(text))?.[1];
		if (!value) {
			if (!rule.options.test(text)) {
				return false;
			}
			const [, kind, given] = /^--(include|glob|type)=(.+)$/.exec(text) ?? /^-(t)([a-z]+)$/.exec(text) ?? [];
			if (kind) {
				(kind.startsWith('t') ? types : globs).push(given);
			}
			continue;
		}
		// Its value is the next word, whatever that looks like. Some systems stop looking for options at the first file.
		const next = args[++i]?.text ?? '';
		if (!value.test(next) || (files.length && !rule.optionsAnywhere)) {
			return false;
		}
		if (isFile) {
			files.push(next);
		} else if (known === 'rg' && /[gt]$/.test(text)) {
			(text.endsWith('t') ? types : globs).push(next);
		}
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
	const recursive = rule.recursive === true || (rule.recursive instanceof RegExp && options.some(o => (rule.recursive as RegExp).test(o)));
	const targets: string[] = [];
	for (const file of files) {
		const at = file === '-' ? cwd : inProject(file, cwd, scope);
		if (!at) {
			return false;
		}
		if (scope.shell === 'cmd' && rule.in && file.includes('/')) {
			return false; // starts an option there, in the middle of a word too
		}
		if ((rule.noFolders || (known === 'grep' && !recursive)) && file !== '-' && fs.statSync(at, { throwIfNoEntry: false })?.isDirectory()) {
			return false;
		}
		targets.push(at);
	}
	if (!recursive || (known === 'rg' && piped && !files.length)) {
		return true;
	}
	// A search through folders shows whatever matches in them, protected files included.
	const wanted = globs.filter(g => !g.startsWith('!'));
	if (wanted.some(g => !/^(\*\*\/)?\*\.[A-Za-z0-9]+$/.test(g)) || types.some(t => !Object.prototype.hasOwnProperty.call(RG_TYPES, t))) {
		return false;
	}
	const named = (option: string) => new Set(options.flatMap(o => o.startsWith(`${option}=`) && /^[\w.-]+$/.test(o.slice(option.length + 1)) ? [o.slice(option.length + 1)] : []));
	const [noFiles, noFolders] = [named('--exclude'), named('--exclude-dir')];
	if (wanted.length && options.some(o => o.startsWith('--exclude='))) {
		return false; // the later one wins, or not, by version
	}
	const endings = [...wanted.map(g => g.slice(g.lastIndexOf('.')).toLowerCase()), ...types.flatMap(t => RG_TYPES[t])];
	return !await holdsProtected(targets.length ? targets : [cwd], scope, {
		// A pattern or a type that names a hidden file shows it.
		file: (name, isHidden) => !noFiles.has(name) && (endings.length ? endings.some(e => name.toLowerCase().endsWith(e)) : !isHidden),
		folder: (name, isHidden) => !noFolders.has(name) && (!isHidden || endings.some(e => name.toLowerCase().endsWith(e))),
		skipsHidden: rule.skipsHidden === true,
	});
}

/** Whether a program of the project could stand in for a real one: a search path entry that is relative or inside it. */
function pathLeadsHere(scope: ReadOnlyScope): boolean {
	return (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).some(entry => entry === '' ? process.platform !== 'win32'
		: !path.isAbsolute(entry.replace(/^"|"$/g, '')) || scope.roots.some(root => !leaves(path.relative(root, entry))));
}

/** What a search looks at, asked by name. `isHidden`: it passes such names by unless told otherwise. */
interface Search {
	file(name: string, isHidden: boolean): boolean;
	folder(name: string, isHidden: boolean): boolean;
	/** It is `rg`: hidden files and what ignore files name are passed by. */
	readonly skipsHidden: boolean;
}

/** Whether a search through `targets` could show a protected file. Too many files counts as yes. */
async function holdsProtected(targets: readonly string[], scope: ReadOnlyScope, search: Search): Promise<boolean> {
	const isProtected = privateToRead(scope.protectedPaths);
	const roots = scope.roots.map(r => fs.realpathSync.native(r));
	let seen = 0;
	for (const target of targets) {
		if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
			continue;
		}
		const start = fs.realpathSync.native(target);
		const root = roots.find(r => !leaves(path.relative(r, start))) ?? start;
		const above = search.skipsHidden ? ignoreRulesAbove(start) : { rules: NO_RULES, inRepository: false };
		const queue = [{ dir: start, rules: above.rules }];
		for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
			const { dir } = next;
			const entries = await fs.promises.readdir(dir, { withFileTypes: true });
			const rules = search.skipsHidden ? ignoreRules(dir, entries.map(e => e.name), next.rules) : NO_RULES;
			const isHidden = (name: string): boolean => search.skipsHidden && name.startsWith('.') && !rules.shown.some(end => name.toLowerCase().endsWith(end));
			for (const entry of entries) {
				if (++seen > MAX_WALK) {
					return true;
				}
				const full = path.join(dir, entry.name);
				const rel = path.relative(root, full);
				if (entry.isDirectory()) {
					if (search.folder(entry.name, isHidden(entry.name)) && !(entry.name === 'node_modules' && above.inRepository && (rules.noModules || rules.noModulesHere))) {
						if (isProtected(rel)) {
							return true;
						}
						queue.push({ dir: full, rules });
					}
				} else if (isProtected(rel) && search.file(entry.name, isHidden(entry.name))) {
					return true;
				}
			}
		}
	}
	return false;
}

/** What the ignore files `rg` reads change about what it passes by. */
interface IgnoreRules {
	/** Endings of hidden names that a `!` line brings back; an empty one stands for all. */
	readonly shown: readonly string[];
	/** `node_modules` is ignored here and in every folder below. */
	readonly noModules: boolean;
	/** The same for this folder's own only (`/node_modules`). */
	readonly noModulesHere: boolean;
}

const NO_RULES: IgnoreRules = { shown: [], noModules: false, noModulesHere: false };
const IGNORE_FILES = ['.gitignore', '.ignore', '.rgignore'];

/** `above` with what the ignore files of `dir` add. */
function ignoreRules(dir: string, names: readonly string[], above: IgnoreRules): IgnoreRules {
	const lines = IGNORE_FILES.filter(name => names.includes(name)).flatMap(name => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'));
	// A repository of its own does not go by the rules around it.
	return withLines(lines, { ...above, noModules: above.noModules && !names.includes('.git') });
}

function withLines(lines: readonly string[], above: IgnoreRules): IgnoreRules {
	const ignores = (pattern: RegExp): boolean => lines.some(line => pattern.test(line.trimEnd()));
	// What the names end in that a `!` line may bring back; '' for one that is not that simple.
	const back = lines.map(line => line.trim()).filter(line => line.startsWith('!')).map(line => {
		const last = line.slice(1).replace(/\/+$/, '').replace(/^.*\//, '').toLowerCase();
		return /^\*?[^*?[\]\\]+$/.test(last) ? last.replace(/^\*/, '') : '';
	});
	const keeps = back.some(end => 'node_modules'.endsWith(end));
	return {
		shown: back.length ? [...above.shown, ...back] : above.shown,
		noModules: !keeps && (above.noModules || ignores(/^(\*\*\/)?node_modules\/?$/)),
		noModulesHere: !keeps && ignores(/^\/node_modules\/?$/),
	};
}

/** The rules from outside `start` that count in it: the folders above, the repository's own list and the user's. */
function ignoreRulesAbove(start: string): { readonly rules: IgnoreRules; readonly inRepository: boolean } {
	let rules = withLines([...userIgnoreLines()], NO_RULES);
	const folders: string[] = [];
	for (let at = path.dirname(start); folders[folders.length - 1] !== at; at = path.dirname(at)) {
		folders.push(at);
	}
	for (const dir of [start, ...folders]) {
		const own = path.join(dir, '.git', 'info', 'exclude');
		rules = fs.existsSync(own) ? withLines(fs.readFileSync(own, 'utf8').split('\n'), rules) : rules;
	}
	const inRepository = [start, ...folders].some(dir => fs.existsSync(path.join(dir, '.git')));
	return { inRepository, rules: folders.reverse().reduce((above, dir) => ignoreRules(dir, [...IGNORE_FILES, '.git'].filter(name => fs.existsSync(path.join(dir, name))), above), rules) };
}

/** The lines of the user's own ignore file for every repository. */
function userIgnoreLines(): string[] {
	const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	const read = (file: string): string => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
	const named = [path.join(os.homedir(), '.gitconfig'), path.join(config, 'git', 'config')]
		.flatMap(file => [...read(file).matchAll(/^\s*excludesfile\s*=\s*"?([^"\r\n]+?)"?\s*$/gim)].map(m => m[1].replace(/^~(?=[\\/])/, os.homedir())));
	return [path.join(config, 'git', 'ignore'), ...named].flatMap(file => read(file).split('\n')).filter(line => line.trim().startsWith('!'));
}
