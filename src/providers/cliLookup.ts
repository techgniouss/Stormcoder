/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';

/** What `cmd.exe` exits with when it does not know a command: 1, or 9009 from a script. */
const SHELL_NOT_FOUND = new Set([1, 9009]);

/** How long the lookup may take; it only decides which message is shown. */
const LOOKUP_MS = 5_000;

/**
 * Whether a CLI that was started through the Windows shell failed because it is not installed. The shell
 * itself starts fine, so there is no `ENOENT`, only an exit code and a sentence in the user's language;
 * `where` answers the question in every language.
 */
export async function missingBehindShell(binary: string, exitCode: number | null, wroteOutput: boolean): Promise<boolean> {
	if (wroteOutput || exitCode === null || !SHELL_NOT_FOUND.has(exitCode)) {
		return false;
	}
	if (/[\\/]/.test(binary)) {
		return !['', '.cmd', '.exe', '.bat'].some(extension => fs.existsSync(binary + extension));
	}
	return new Promise(resolve => {
		const timer = setTimeout(() => resolve(false), LOOKUP_MS);
		const done = (missing: boolean): void => {
			clearTimeout(timer);
			resolve(missing);
		};
		try {
			const lookup = spawn('where', [binary], { windowsHide: true });
			lookup.on('error', () => done(false));
			lookup.on('close', code => done(code === 1));
		} catch {
			done(false);
		}
	});
}
