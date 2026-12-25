/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The order in which a stopped command is ended on Windows, played through on any system. The real
// thing, with real processes, is in test-run-command.mjs and says something on Windows only.
import assert from 'node:assert/strict';

const { endingSteps } = await import(new URL('../out/agent/killTree.js', import.meta.url));

const T = 1_000_000;
const ending = over => ({ children: [], marks: [], since: T, gone: new Map([['100', { from: T, until: T + 50 }]]), ...over });
const running = (pid, over) => ({ pid, exitCode: null, signalCode: null, kill() { this.killed = true; }, ...over });
const QUIET = 'looked\r\n';
/** Plays the system: `answers` are what each step's programs print. Returns the programs that were run. */
const play = (e, quiet, answers, onStep = () => { }) => {
	const ran = [];
	const steps = endingSteps(e, quiet);
	for (let next = steps.next(); !next.done; next = steps.next(answers.shift() ?? next.value.map(() => QUIET))) { ran.push(next.value); onStep(ran.length); }
	return ran;
};
/** The ids a look asks about, each with the time in which its children count. */
const asked = step => Object.fromEntries([...step.args.at(-1).matchAll(/'(\d+)'=@\((\d+),(\d+)\)/g)].map(m => [m[1], [Number(m[2]), Number(m[3])]]));

// npm (101) was ended while it was starting cmd: taskkill did not see that one. What it printed says
// who was ended, so the next look can ask for their children, and then for the children's.
{
	const shell = running(100);
	const before = Date.now();
	const e = ending({ children: [shell], gone: new Map(), bash: 'C:\\Program Files\\Git\\bin\\bash.exe', marks: ['M=1'] });
	const ran = play(e, 2, [
		[`SUCCESS: The process with PID 101 (child process of PID 100) has been terminated.\r\nSUCCESS: The process with PID 100 (child process of PID ${process.pid}) has been terminated.\r\n`],
		[QUIET, `102\r\n${QUIET}`],
		['ERFOLGREICH: Der Prozess mit PID 102 (untergeordnetem Prozess von PID 101) wurde beendet.'],
		[QUIET, QUIET],
		[`103\n${QUIET}`, `103\r\n${QUIET}`],
		['SUCCESS: The process with PID 103 (child process of PID 102) has been terminated.'],
	], n => { if (n === 2) { assert.equal(shell.killed, true, 'a shell taskkill could not end is ended from here, before anything is looked for'); } });
	assert.deepEqual(ran[0], [{ file: 'taskkill', args: ['/pid', '100', '/T', '/F'] }]);
	assert.equal(ran[1].length, 2, 'by its mark and by its parent, at the same time');
	const first = asked(ran[1][1]);
	assert.deepEqual(Object.keys(first), ['100', '101'], 'and never this app, which taskkill names as the parent');
	assert.ok(first['101'][0] >= before - 5 && first['101'][1] <= Date.now(), 'an id counts from the taskkill that ended it: it may have been a stranger\'s before');
	assert.deepEqual(ran[2][0].args, ['/pid', '102', '/T', '/F']);
	const later = asked(ran[3][1]);
	assert.deepEqual(Object.keys(later), ['100', '101', '102']);
	assert.deepEqual([later['100'], later['101']], [first['100'], first['101']], 'and no longer than until it ended');
	assert.equal(ran[4].length, 2, 'one look that finds nothing is not enough');
	assert.deepEqual(ran[5][0].args, ['/pid', '103', '/T', '/F'], 'found twice, ended once');
	assert.equal(ran.length, 8, 'two quiet looks, and it is over');
}

// This app is never ended, whatever a look prints.
assert.equal(play(ending(), 1, [[`${process.pid}\n${QUIET}`]]).length, 1);

// A shell that has ended is not ended again: its id may be somebody else's now. What it left is, and
// ending that does not make the shell's id count for longer.
{
	const ran = play(ending({ children: [running(100, { exitCode: 0 })] }), 1, [[`104\n${QUIET}`], ['']]);
	assert.equal(ran.length, 3);
	assert.match(ran[0][0].file, /powershell\.exe$/);
	assert.deepEqual(ran[1][0].args, ['/pid', '104', '/T', '/F']);
	for (const look of [ran[0], ran[2]]) { assert.deepEqual(asked(look[0])['100'], [T - 5, T + 50]); }
}

// A look that timed out, was refused or broke off says nothing: only one that got to its end counts.
assert.equal(play(ending(), 2, [[''], [QUIET], ['Get-CimInstance : error'], [QUIET]]).length, 4);
assert.equal(play(ending({ bash: 'C:\\Git\\bin\\bash.exe', marks: ['M=1'] }), 1, [['', QUIET], [QUIET, ''], [QUIET, QUIET]]).length, 3);

// One that its first taskkill did not end goes on being the command's until the second did.
{
	const ran = play(ending(), 1, [[`106\n${QUIET}`], [''], [`106\n${QUIET}`], ['']], n => { if (n === 3) { const until = Date.now() + 3; while (Date.now() < until) { /* time passes */ } } });
	const [one, two] = [ran[2], ran[4]].map(look => asked(look[0])['106']);
	assert.equal(one[0], two[0]);
	assert.ok(two[1] > one[1], `${one} then ${two}`);
}

// Neither something that keeps coming back nor a program that never works keeps this going for ever.
assert.ok(play(ending(), 2, Array.from({ length: 200 }, () => [`105\n${QUIET}`])).length <= 20);
assert.ok(play(ending(), 2, Array.from({ length: 200 }, () => [''])).length <= 20);

// Git's own folder, whichever of its shells runs the command, and a quote in it.
for (const bash of ['D:\\it\'s\\Git\\bin\\bash.exe', 'D:/it\'s/Git/usr/bin/bash.exe']) {
	const [look] = play(ending({ bash, marks: ['M=1'] }), 1, []);
	assert.ok(look[1].args.at(-1).includes(String.raw`($p.path -replace '^\\\\\?\\', '').StartsWith('D:\it''s\Git\', 'OrdinalIgnoreCase')`), look[1].args.at(-1));
}

// On Windows, the real question to the real system: it can be asked, and gets to its end.
if (process.platform === 'win32') {
	const { spawn, spawnSync } = await import('node:child_process');
	const [look] = play(ending({ bash: 'C:\\Program Files\\Git\\bin\\bash.exe', marks: ['M=1'] }), 1, []);
	const answer = spawnSync(look[1].file, look[1].args, { encoding: 'utf8' });
	assert.match(answer.stdout, /looked\s*$/, answer.stderr);
	// A child that outlived its parent is found by the parent's id, in the parent's time and in no other.
	const from = Date.now();
	const parent = spawn(process.execPath, ['-e', "console.log(require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }).pid); process.exit()"], { stdio: ['ignore', 'pipe', 'ignore'] });
	let child = '';
	parent.stdout.on('data', d => { child += d; });
	await new Promise(r => parent.once('close', r));
	child = child.trim();
	const ask = (start, until) => {
		const [step] = play(ending({ since: start, gone: new Map([[String(parent.pid), { from: start, until }]]) }), 1, []);
		return spawnSync(step[0].file, step[0].args, { encoding: 'utf8' }).stdout.split(/\s+/);
	};
	try {
		assert.ok(ask(from, Date.now()).includes(child), 'found');
		assert.ok(!ask(from - 60_000, from - 30_000).includes(child), 'not one from before or after');
		assert.ok(!ask(Date.now() + 5, Date.now() + 1_000).includes(child));
	} finally {
		process.kill(Number(child));
	}
}

console.log('test-kill-tree: all assertions passed');
