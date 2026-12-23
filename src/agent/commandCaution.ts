/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { SimpleCommand, fromDir, gitSubcommandAt, simpleCommands, trimClosing } from './commandText';
import { Guardrails, protectedTokenMatch } from './guardrails';

/** Something about a command its card says in words, so the user need not find it in the text. */
export interface CommandCaution {
	readonly text: string;
	/** Asked about even in Full Auto: it cannot be taken back, by Undo or by git. */
	readonly always: boolean;
}

const DELETES = new Set(['rm', 'del', 'erase', 'unlink', 'remove-item', 'ri', 'rd', 'rmdir', 'shred', 'truncate']);
const TALKS = new Set(['curl', 'wget', 'irm', 'iwr', 'invoke-restmethod', 'invoke-webrequest', 'ssh', 'scp', 'sftp', 'ftp', 'nc', 'ncat', 'telnet', 'rsync']);
const FETCHES_AND_RUNS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx']);
const COMPUTER = new Set(['setx', 'reg', 'regedit', 'crontab', 'schtasks', 'launchctl', 'systemctl', 'service', 'netsh', 'chown', 'defaults', 'bcdedit', 'takeown', 'icacls']);

/**
 * What the user should know before allowing `command`, or undefined. A command with a caution is
 * never offered "Always allow in this project". `branch` tells which branch a plain push would go to.
 */
export function commandCaution(command: string, g: Guardrails, where: { readonly dir?: string; readonly branch?: () => string | undefined } = {}): CommandCaution | undefined {
	const start = where.dir === '.' ? '' : where.dir ?? '';
	const commands = simpleCommands(command.replace(/["']/g, ''), start);
	const said = (test: (c: SimpleCommand) => string | undefined): string | undefined => commands.map(test).find(Boolean);
	const always = said(c => pushesToMain(c, where.branch)) ?? said(c => discards(c, true));
	if (always) {
		return { text: always, always: true };
	}
	const text = said(c => discards(c, false))
		?? said(c => DELETES.has(c.verb) ? 'It deletes files.' : undefined)
		?? said(c => c.words.map(w => protectedTokenMatch(trimClosing(w), g) ?? (c.dir ? protectedTokenMatch(fromDir(c.dir, trimClosing(w)), g) : undefined)).find(Boolean) ? 'It names a protected file or folder (a key, .env, .git).' : undefined)
		?? said(c => outside(c))
		?? said(c => COMPUTER.has(c.verb) || (c.args.some(a => a === '-g' || a === '--global') && /^(npm|pnpm|yarn|bun|git)$/.test(c.verb)) ? 'It changes this computer, not only the project.' : undefined)
		?? said(c => c.verb === 'git' && c.args[gitSubcommandAt(c.args)] === 'push' ? 'It sends your commits to the server.' : TALKS.has(c.verb) ? 'It connects to another computer.' : undefined)
		?? said(c => FETCHES_AND_RUNS.has(c.verb) || (/^(npm|pnpm|yarn|bun)$/.test(c.verb) && /^(exec|dlx|x)$/.test(c.args[0] ?? '')) ? 'It may download a package and run it.' : undefined)
		?? (/\b(node|nodejs|python[0-9.]*|perl|ruby|php|deno|bun|bash|sh|zsh|pwsh|powershell|cmd)(\.exe)?\b[^;&|\n]*\s(-e|-c|-r|--eval|--print|-p|\/c|-command)\b|\b(eval|iex|invoke-expression)\b/i.test(command) ? 'It runs code written in the command itself.' : undefined)
		?? (/`|\$\(|\$\{?\w|%\w+%/.test(command) ? 'Part of it is only known when it runs.' : undefined);
	return text ? { text, always: false } : undefined;
}

/** A push that names no other branch while the project is on main or master. One that names main is refused outright. */
function pushesToMain(c: SimpleCommand, branch?: () => string | undefined): string | undefined {
	const at = c.verb === 'git' ? gitSubcommandAt(c.args) : -1;
	const rest = c.args.slice(at + 1).map(trimClosing);
	if (c.args[at] !== 'push' || rest.some(a => /^(--dry-run|-n|--tags|--help|-h)$/.test(a))) {
		return undefined;
	}
	const refs = rest.filter((a, i) => a && !a.startsWith('-') && !/^(-o|--push-option|--repo)$/.test(rest[i - 1] ?? '')).slice(1);
	if (refs.length && !refs.some(r => /^\+?(HEAD|@)$/i.test(r))) {
		return undefined;
	}
	const now = branch?.();
	return now && /^(main|master)$/i.test(now) ? `It pushes straight to ${now}.` : undefined;
}

/** Uncommitted work a git command throws away in the places it names. `wide`: only a folder or a pattern, not single files. */
function discards(c: SimpleCommand, wide: boolean): string | undefined {
	const at = c.verb === 'git' ? gitSubcommandAt(c.args) : -1;
	if (c.args[at] !== 'checkout' && c.args[at] !== 'restore') {
		return undefined;
	}
	const rest = c.args.slice(at + 1).map(trimClosing).filter(Boolean);
	if (c.args[at] === 'restore' ? /(^| )(--staged|-S)( |$)/.test(rest.join(' ')) && !/(^| )(--worktree|-W)( |$)/.test(rest.join(' ')) : !rest.includes('--')) {
		return undefined;
	}
	const paths = c.args[at] === 'checkout' ? rest.slice(rest.indexOf('--') + 1) : rest.filter((a, i) => !a.startsWith('-') && !/^(-s|--source)$/.test(rest[i - 1] ?? ''));
	const named = wide ? paths.filter(p => /[*?[]|\/$/.test(p) || !/[^./\\]\.[^./\\]+$|^\.[^./\\]+$/.test(p.replace(/^.*[\\/](?=.)/, ''))) : paths;
	return named.length ? `It throws away uncommitted changes in ${named.slice(0, 3).join(', ')}.` : undefined;
}

/** A place outside the project a command names. */
function outside(c: SimpleCommand): string | undefined {
	const found = c.words.map(w => trimClosing(w.replace(/^\d*>>?/, '').replace(/^--?[\w-]+=/, ''))).find(w => /^~|^([a-z]:)?[\\/]{1,2}[^\\/]|^%\w+%|^\$HOME\b/i.test(w) && !/^\/[a-z]$/i.test(w) && !/^\/dev\/(null|stdin|stdout|stderr)$/.test(w)
		|| /^\.\.(\/|$)/.test(fromDir(c.dir, w).replace(/\/+$/, '')) || fromDir(c.dir, w) === '..');
	return found ? `It names a place outside the project (${found.slice(0, 80)}).` : undefined;
}

/** The branch the repository around `dir` is on, read from its files so nothing has to be started. */
export function currentBranch(dir: string): string | undefined {
	try {
		for (let at = path.resolve(dir); ; at = path.dirname(at)) {
			const dot = path.join(at, '.git');
			const info = fs.statSync(dot, { throwIfNoEntry: false });
			if (info) {
				const gitDir = info.isDirectory() ? dot : path.resolve(at, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1].trim() ?? '');
				return /^ref: refs\/heads\/(.+)$/m.exec(fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8'))?.[1].trim();
			}
			if (path.dirname(at) === at) {
				return undefined;
			}
		}
	} catch {
		return undefined;
	}
}
