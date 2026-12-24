/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The order in which a stopped command is ended on Windows, played through on any system. The real
// thing, with real processes, is in test-run-command.mjs and says something on Windows only.
import assert from 'node:assert/strict';

const { endingSteps } = await import(new URL('../out/agent/killTree.js', import.meta.url));

const ending = over => ({ children: [], marks: [], since: 1_000, gone: new Set(['100']), until: 0, ...over });
const running = (pid, over) => ({ pid, exitCode: null, signalCode: null, kill() { this.killed = true; }, ...over });
/** Plays the system: `answers` are what each step's programs print. Returns the programs that were run. */
const play = (e, quiet, answers) => {
	const ran = [];
	const steps = endingSteps(e, quiet);
	for (let next = steps.next(); !next.done; next = steps.next(answers.shift() ?? next.value.map(() => ''))) { ran.push(next.value); }
	return ran;
};
const gonePids = step => [...step.args.at(-1).match(/\$gone = @\{(.*?)\}/)[1].matchAll(/'(\d+)'/g)].map(m => m[1]);

// npm (101) was ended while it was starting cmd: taskkill did not see that one. What it printed says
// who was ended, so the next look can ask for their children, and then for the children's.
{
	const shell = running(100);
	const e = ending({ children: [shell], bash: 'C:\\Program Files\\Git\\bin\\bash.exe', marks: ['M=1'] });
	const ran = play(e, 2, [
		[`SUCCESS: The process with PID 101 (child process of PID 100) has been terminated.\r\nSUCCESS: The process with PID 100 (child process of PID ${process.pid}) has been terminated.\r\n`],
		['', '102\r\n'],
		['ERFOLGREICH: Der Prozess mit PID 102 (untergeordnetem Prozess von PID 101) wurde beendet.'],
		['', ''],
		['103\n', '103\r\n'],
		['SUCCESS: The process with PID 103 (child process of PID 102) has been terminated.'],
	]);
	assert.deepEqual(ran[0], [{ file: 'taskkill', args: ['/pid', '100', '/T', '/F'] }]);
	assert.equal(ran[1].length, 2, 'by its mark and by its parent, at the same time');
	assert.deepEqual(gonePids(ran[1][1]).sort(), ['100', '101'], 'and never this app, which taskkill names as the parent');
	assert.deepEqual(ran[2][0].args, ['/pid', '102', '/T', '/F']);
	assert.deepEqual(gonePids(ran[3][1]).sort(), ['100', '101', '102']);
	assert.deepEqual(ran[4].length, 2, 'one look that finds nothing is not enough');
	assert.deepEqual(ran[5][0].args, ['/pid', '103', '/T', '/F'], 'found twice, ended once');
	assert.equal(ran.length, 8, 'two quiet looks, and it is over');
	assert.ok(e.until > 1_000);
	assert.equal(shell.killed, true, 'a shell taskkill could not end is ended from here');
}

// This app is never ended, whatever a look prints.
{
	const ran = play(ending(), 1, [[`${process.pid}\n`]]);
	assert.equal(ran.length, 1);
}

// A shell that has ended is not ended again: its id may be somebody else's now. What it left is.
{
	const ran = play(ending({ children: [running(100, { exitCode: 0 })], until: 5_000 }), 1, [['104'], ['']]);
	assert.equal(ran.length, 3);
	assert.match(ran[0][0].file, /powershell\.exe$/);
	assert.match(ran[0][0].args.at(-1), /-le 5000\)/, 'only what was made while it lived');
	assert.deepEqual(ran[1][0].args, ['/pid', '104', '/T', '/F']);
}

// Something that keeps coming back does not keep this going for ever.
assert.ok(play(ending(), 2, Array.from({ length: 200 }, () => ['105'])).length <= 20);

// Git's own folder, whichever of its shells runs the command, and a quote in it.
for (const bash of ['D:\\it\'s\\Git\\bin\\bash.exe', 'D:/it\'s/Git/usr/bin/bash.exe']) {
	const [look] = play(ending({ bash, marks: ['M=1'] }), 1, []);
	assert.ok(look[1].args.at(-1).includes(String.raw`($p.path -replace '^\\\\\?\\', '').StartsWith('D:\it''s\Git\', 'OrdinalIgnoreCase')`), look[1].args.at(-1));
}

console.log('test-kill-tree: all assertions passed');
