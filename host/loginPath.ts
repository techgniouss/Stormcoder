/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';

/** `shell` first, then whatever `current` has that it does not. */
export function mergePath(shell: string, current: string | undefined): string {
	const seen = new Set<string>();
	return [...shell.split(path.delimiter), ...(current ?? '').split(path.delimiter)]
		.filter(entry => entry && !seen.has(entry) && !!seen.add(entry))
		.join(path.delimiter);
}

/**
 * Asks the user's login shell for its PATH. An app opened from the Dock or a desktop menu
 * inherits the bare system PATH, without anything `.zprofile`, `.bashrc`, Homebrew or nvm add,
 * so `node`, `npm` and `npx` are "command not found" in the agent's commands and in MCP servers.
 *
 * Resolves with `undefined` when the shell takes longer than `timeoutMs`, fails, or prints
 * nothing usable: the app then keeps the PATH it has.
 */
export function loginShellPath(shell: string, timeoutMs = 5000): Promise<string | undefined> {
	return new Promise(resolve => {
		// Startup files print banners; the marks separate the answer from them.
		const mark = crypto.randomBytes(8).toString('hex');
		const child = spawn(shell, ['-ilc', `printf '%s' ${mark}; printenv PATH; printf '%s' ${mark}`], {
			stdio: ['ignore', 'pipe', 'ignore'],
			// Its own process group: whatever the startup files leave running is stopped with it.
			detached: true,
			// Lets a startup file skip slow or interactive parts, and keeps known ones quiet.
			env: { ...process.env, STORMCODER_RESOLVING_PATH: '1', DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTART: 'false', TERM: process.env.TERM ?? 'dumb' },
		});
		let output = '';
		let settled = false;
		const finish = (value: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			child.stdout.destroy();
			try {
				if (child.pid) { process.kill(-child.pid, 'SIGKILL'); }
			} catch {
				// already gone
			}
			resolve(value);
		};
		const timer = setTimeout(() => finish(undefined), timeoutMs);
		const read = () => {
			const from = output.indexOf(mark);
			const to = output.indexOf(mark, from + mark.length);
			if (from >= 0 && to > from) {
				const value = output.slice(from + mark.length, to).trim();
				finish(value.includes('/') ? value : undefined);
			}
		};
		child.stdout.on('data', (chunk: Buffer) => {
			output = (output + chunk.toString('utf8')).slice(-256 * 1024);
			read();
		});
		child.on('error', () => finish(undefined));
		child.on('close', () => finish(undefined));
	});
}

/** Gives this process, and so everything it starts, the PATH of the user's login shell. */
export async function adoptLoginShellPath(shell: string | undefined, timeoutMs?: number): Promise<boolean> {
	if (process.platform === 'win32' || !shell || !path.isAbsolute(shell)) {
		return false;
	}
	const found = await loginShellPath(shell, timeoutMs);
	if (!found) {
		return false;
	}
	process.env.PATH = mergePath(found, process.env.PATH);
	return true;
}
