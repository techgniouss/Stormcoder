/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// How a command is handed to PowerShell. Where a PowerShell is installed (any Windows machine) it
// is run for real: the exit code, the text encoding and a trailing comment are what break there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const { shellLaunch } = await import('../out/agent/shell.js');

assert.equal(shellLaunch(undefined, 'ls'), undefined, 'no shell named: Node starts its default');
assert.equal(shellLaunch('/bin/bash', 'ls'), undefined);
assert.equal(shellLaunch('C:\\Program Files\\Git\\bin\\bash.exe', 'ls'), undefined, 'Git Bash goes through Node as before');
for (const shell of ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'pwsh']) {
	const launch = shellLaunch(shell, 'npm test');
	assert.equal(launch.file, shell);
	assert.deepEqual(launch.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
	assert.ok(launch.args[4].split('\n').includes('npm test'), 'the command stands on a line of its own');
}

let ran = 0;
for (const shell of ['pwsh', 'powershell']) {
	const run = command => { const l = shellLaunch(shell, command); return spawnSync(l.file, l.args, { encoding: 'utf8', timeout: 60_000 }); };
	const hello = run('Write-Output "caf\u00e9 \u2500 ok"');
	if (hello.error) { continue; }
	ran++;
	assert.equal(hello.status, 0, `${shell}: ${hello.stderr}`);
	assert.equal(hello.stdout.trim(), 'caf\u00e9 \u2500 ok', `${shell} prints UTF-8`);
	assert.equal(run('node -e "process.exit(7)"').status, 7, `${shell} passes on the program's own exit code`);
	assert.equal(run('node -e "process.exit(7)" # a comment').status, 7, `${shell}: a comment does not hide it`);
	assert.equal(run('node -e "process.exit(7)"; Write-Output done').status, 0, `${shell}: the last command decides, as in any shell`);
	assert.equal(run('Get-Item ./no-such-file-here').status, 1, `${shell}: a failed cmdlet is a failure`);
	assert.equal(run('exit 3').status, 3);
	assert.equal(run('node -e "console.error(1)" 2>&1').status, 0, `${shell}: writing to stderr is not failing`);
	assert.equal(run('node -e "console.error(1); process.exit(5)" 2>&1').status, 5);
	assert.equal(run('node -e "1"; Get-Item ./no-such-file-here').status, 1, `${shell}: nor does an earlier success hide a later failure`);
}
console.log(`test-shell: all assertions passed (${ran} PowerShell${ran === 1 ? '' : 's'} run for real)`);
