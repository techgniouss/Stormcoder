/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Removes a test's folder, which also proves that nothing the test started is still in it: on
// Windows a process keeps its working folder locked. When that happens the culprits are named.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

/** Removes `dir`, waiting up to `ms` for processes that are on their way out. */
export async function removeWorkspace(dir, ms = 10_000) {
	const started = Date.now();
	let list;
	for (;;) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			if (list) { console.log(`(the folder was free after ${Date.now() - started} ms; what still ran before that:\n${list})`); }
			return;
		} catch (err) {
			if (process.platform === 'win32' && !list && Date.now() - started > 1_000) {
				list = spawnSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ge 1000 -and $_.Name -match "node|sh|cmd|npm|git|taskkill|conhost" } | ForEach-Object { "$($_.ProcessId) parent $($_.ParentProcessId) $($_.CreationDate.ToString("HH:mm:ss.fff")) $($_.Name) $($_.CommandLine)" }`], { encoding: 'utf8' }).stdout;
			}
			if (Date.now() - started > ms) {
				throw new Error(`${err.message}\nThis is ${process.pid}, now ${new Date().toISOString()}. Still running:\n${list ?? ''}`);
			}
			await new Promise(r => setTimeout(r, 100));
		}
	}
}
