/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { posix } from 'path';

/**
 * Taking a shell command line apart, for the checks in `guardrails.ts` and `commandCaution.ts`.
 * It is text matching, not a shell: it errs towards seeing more commands than there are.
 */

/** Words that only run the next command, so the verb is the word after them. */
const COMMAND_WRAPPERS = new Set([
	'sudo', 'env', 'command', 'nohup', 'time', 'nice', 'exec', 'builtin', 'stdbuf', 'ionice', 'setsid', 'timeout', 'xargs',
	// `bash -c "…"` and `cmd /c …`: with the quotes gone, what follows the flag is the command.
	'bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd', 'winpty',
	// Shell grammar in front of a command.
	'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!',
]);

/** One simple command of a line: its program, lower case and without a folder or `.exe`, and its words. */
export interface SimpleCommand {
	readonly verb: string;
	readonly args: readonly string[];
	/** Every word, the ones before the verb included. */
	readonly words: readonly string[];
	/** The folder it runs in, relative to the project, as far as `cd` steps before it tell. */
	readonly dir: string;
}

/** `token` seen from `dir`: joined to it unless it is absolute. */
export function fromDir(dir: string, token: string): string {
	const slashed = token.replace(/\\/g, '/');
	return !dir || /^([a-z]:)?\//i.test(slashed) || slashed.startsWith('~') ? slashed : posix.join(dir, slashed);
}

/**
 * The simple commands in `text`, whose quotes were removed by the caller. Follows `cd` from one to
 * the next, starting in `dir`.
 */
export function simpleCommands(text: string, dir = ''): SimpleCommand[] {
	const out: SimpleCommand[] = [];
	const outer: string[] = [];
	for (const segment of text.split(/&&|\|\||[;&|\n]/)) {
		const opened = /^[\s({]*/.exec(segment)?.[0].split('(').length ?? 1;
		for (let i = 1; i < opened; i++) {
			outer.push(dir);
		}
		const words = segment.trim().replace(/^[\s({]+/, '').split(/\s+/).filter(Boolean);
		if (!words.length) {
			continue;
		}
		let at = 0;
		for (; at < words.length; at++) {
			const word = words[at].toLowerCase();
			const program = programName(word);
			if (program === 'powershell' || program === 'pwsh') {
				// Its options take values (`-ExecutionPolicy Bypass`), so the command is looked for by its flag.
				const flag = words.findIndex((w, i) => i > at && /^[-/]c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(w));
				if (flag < 0) {
					break;
				}
				at = flag;
				continue;
			}
			if (!/^[a-z_][a-z0-9_]*=/.test(word) && !COMMAND_WRAPPERS.has(program) && !(word.length > 1 && word.startsWith('-')) && !/^\/[a-z]$/.test(word) && !/^\d+[smhd]?$/.test(word)) {
				break;
			}
		}
		const verb = programName((words[at] ?? '').toLowerCase()).replace(/^[({]+/, '');
		const args = words.slice(at + 1);
		out.push({ verb, args, words, dir });
		if (['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'].includes(verb)) {
			const to = args.map(trimClosing).find(a => a && !a.startsWith('-') && !/^\/d$/i.test(a));
			dir = to === undefined ? '~' : fromDir(dir, to);
			if (dir.length > 4_000) {
				dir = '~'; // no such folder: the command fails there
			}
		}
		// `(cd x && …)` leaves the folder as it was once it closes.
		for (let i = (/[)\s}]*$/.exec(segment)?.[0].split(')').length ?? 1) - 1; i > 0 && outer.length; i--) {
			dir = outer.pop() ?? dir;
		}
	}
	return out;
}

/** Where the subcommand stands in the words after `git`, past the options that come before it; -1 when there is none. */
export function gitSubcommandAt(args: readonly string[]): number {
	return args.findIndex((a, i) => !a.startsWith('-') && !/^(-c|-C|--git-dir|--work-tree|--namespace|--config-env)$/.test(args[i - 1] ?? ''));
}

/** A word without the brackets that close a group after it. */
export function trimClosing(word: string): string {
	return word.replace(/[)}\]]+$/, '');
}

function programName(word: string): string {
	return word.replace(/^.*[\\/](?=.)/, '').replace(/\.(exe|cmd|bat)$/, '');
}

/**
 * The parts of a command line that each run something, for checking every one of them. Separators
 * inside double quotes do not count, unless the line also holds something that may move where the
 * quotes end (a single quote, a backslash or caret before a quote): then every one counts.
 * Undefined when a part of it cannot be seen at all (`$(…)`, backticks, process substitution).
 */
export function splitCommand(command: string): string[] | undefined {
	if (/`|\$\(|[<>]\(/.test(command)) {
		return undefined;
	}
	// `2>&1` and `&>file` are not separators.
	const text = command.replace(/\d*>&\d/g, ' ').replace(/&>>?/g, '>');
	const plain = /['^]|\\"/.test(text) || (text.match(/"/g)?.length ?? 0) % 2 !== 0;
	const parts: string[] = [];
	let part = '';
	let quoted = false;
	for (const c of text) {
		if (c === '"' && !plain) {
			quoted = !quoted;
		}
		if (/[;&|\n\r]/.test(c) && !quoted) {
			parts.push(part);
			part = '';
		} else {
			part += c;
		}
	}
	return [...parts, part].map(p => p.trim()).filter(Boolean);
}
