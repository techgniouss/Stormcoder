/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for run_command in src/agent/tools.ts, against the real OS. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-run-command.mjs
//
// The other suites stop at the guardrail rejections; this one actually spawns processes,
// because the bug it guards is in the plumbing rather than the policy: `exec` buffers the
// whole output and kills the child when the buffer overflows, so a verbose-but-successful
// build came back as "killed, exit status unknown" and the agent re-ran it forever.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { removeWorkspace } from './remove-workspace.mjs';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'stormcoder-cmd-'));
const settings = { 'agent.commandTimeoutMs': 60_000, 'guardrails.approval': 'yolo' };
const vscodeStub = {
	workspace: {
		workspaceFolders: [{ uri: { fsPath: workspace }, name: 'repo' }],
		getConfiguration: () => ({ get: key => settings[key] }),
		isTrusted: true,
	},
	window: {},
	Uri: {
		file: p => ({ fsPath: p }),
		joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }),
	},
};
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.apply(this, [request, ...rest]);
};

const { executeTool } = await import('../out/agent/tools.js');

// Never consulted: this suite runs under `yolo`, so commands run unprompted (the shipped default asks).
let approvals = 0;
const approver = {
	confirm: async () => { approvals++; return { approved: true }; },
	ask: async () => '',
};
const run = (args) => executeTool({ id: '1', name: 'run_command', args }, approver);

// A script rather than an inline `node -e`: quoting differs between Git Bash, PowerShell
// and cmd.exe, and this test must not depend on which one the machine resolves to.
const noisy = path.join(workspace, 'noisy.js');
fs.writeFileSync(noisy, [
	"const line = 'x'.repeat(1000) + '\\n';",
	'for (let i = 0; i < 25000; i++) { process.stdout.write(line); }',
	"process.stdout.write('FINAL-LINE\\n');",
].join('\n'));

// 1. 25MB of output — well past the old 16MB buffer — is no longer fatal. The command runs
//    to completion, its real exit code is reported, and what the model sees is bounded.
{
	const res = await run({ command: `node noisy.js` });
	assert.strictEqual(res.isError, false, res.result.slice(0, 300));
	assert.match(res.result, /chars of output omitted/);
	assert.match(res.result, /FINAL-LINE/, 'the tail is kept, so a failing build\'s summary survives');
	assert.ok(res.result.length < 40_000, `output stays bounded, got ${res.result.length}`);
	assert.doesNotMatch(res.result, /was killed/);
}

// 2. A genuine failure is still reported as one, with its exit code.
{
	const failing = path.join(workspace, 'fail.js');
	fs.writeFileSync(failing, "console.error('boom'); process.exit(3);");
	const res = await run({ command: 'node fail.js' });
	assert.strictEqual(res.isError, true);
	assert.match(res.result, /boom/);
	assert.match(res.result, /\[exit code 3\]/);
}

// 3. A command that exits cleanly and quietly reports success with its output intact.
{
	const res = await run({ command: 'node --version' });
	assert.deepStrictEqual(
		{ isError: res.isError, version: /^v\d+\./.test(res.result.trim()) }, { isError: false, version: true }, res.result);
}

// 4. The timeout still kills, and says so — that is the one case where the exit status is
//    genuinely unknown and the model must not read it as a failing build.
{
	const slow = path.join(workspace, 'slow.js');
	fs.writeFileSync(slow, 'setTimeout(() => {}, 60000);');
	settings['agent.commandTimeoutMs'] = 700;
	const res = await run({ command: 'node slow.js' });
	settings['agent.commandTimeoutMs'] = 60_000;
	assert.strictEqual(res.isError, true);
	assert.match(res.result, /killed after the 1s timeout/);
	assert.match(res.result, /did NOT fail on its own/);
}

// 5. Nothing above prompted: under `yolo` the agent is not waiting on a card for every command.
assert.strictEqual(approvals, 0);

// Stop reaches a running command: the call ends as a cancellation at once, and the process
// tree is killed, rather than the run waiting out the command timeout (60s here).
{
	const controller = new AbortController();
	const started = Date.now();
	setTimeout(() => controller.abort(), 300);
	await assert.rejects(
		executeTool({ id: 's1', name: 'run_command', args: { command: 'node -e "setTimeout(() => {}, 60000)"' } }, approver, undefined, undefined, controller.signal),
		err => err?.name === 'AbortError',
		'Stop ends the call as a cancellation, not a failed command',
	);
	assert.ok(Date.now() - started < 10_000, `ended promptly (${Date.now() - started}ms), not at the timeout`);
	// Already stopped before it starts: nothing is spawned at all.
	await assert.rejects(
		executeTool({ id: 's2', name: 'run_command', args: { command: 'node -e "0"' } }, approver, undefined, undefined, controller.signal),
		err => err?.name === 'AbortError',
	);
}

// --- Within an agent run (an owner, and somewhere to keep output) ---
const { OutputStore } = await import('../out/agent/outputStore.js');
const { SeenFiles, stopBackgroundCommands, stopCommands, stopOwnerCommands, takeFinishedCommands } = await import('../out/agent/tools.js');
const limits = { owner: 'chat-1', outputs: new OutputStore() };
const inRun = (name, args, l = limits, a = approver, signal) => executeTool({ id: '1', name, args }, a, undefined, l, signal);

// What was left out of a long result can be read, by page or by search, without running it again.
{
	fs.writeFileSync(path.join(workspace, 'log.js'), "for (let i = 1; i <= 4000; i++) { console.log(i === 2000 ? 'ERROR in middle.ts' : 'line ' + i); }");
	const res = await inRun('run_command', { command: 'node log.js' });
	const id = /read_output \{id:"(out\d+)"\}/.exec(res.result)?.[1];
	assert.ok(id, res.result.slice(3_900, 4_300));
	assert.strictEqual(res.outputId, id);
	assert.doesNotMatch(res.result, /ERROR in middle/);
	const found = await inRun('read_output', { id, query: 'error' });
	assert.match(found.result, /1 matching line/);
	assert.match(found.result, /1998: line 1998\n1999: line 1999\n2000: ERROR in middle\.ts\n2001: line 2001/);
	const page = await inRun('read_output', { id, offset: 1_000, limit: 3 });
	assert.match(page.result, /lines 1000-1002 of \d+\. Continue with offset 1003/);
	assert.strictEqual((await inRun('read_output', { id: 'out99' })).isError, true);
	assert.match((await inRun('read_output', { id, query: 'nowhere' })).result, /no line contains/);
}

// A command that reads its input ends instead of waiting for someone to type.
if (process.platform !== 'win32') {
	const started = Date.now();
	const res = await inRun('run_command', { command: 'cat; echo done' });
	assert.strictEqual(res.result.trim(), 'done');
	assert.ok(Date.now() - started < 5_000);
}

// A server left running with "&" does not hold the call until the timeout, and the exit code is real.
if (process.platform !== 'win32') {
	const started = Date.now();
	const res = await inRun('run_command', { command: 'sleep 47 & echo started' });
	assert.ok(Date.now() - started < 10_000, `${Date.now() - started}ms`);
	assert.strictEqual(res.isError, false);
	assert.match(res.result, /^started/);
	assert.match(res.result, /background:true/);
	const bad = await inRun('run_command', { command: 'sleep 47 & exit 4' });
	assert.match(bad.result, /exit code 4/);
}

// A command that outlives the timeout carries on in the background; the run is told when it ends.
{
	fs.writeFileSync(path.join(workspace, 'build.js'), "console.log('compiling'); setTimeout(() => { console.log('BUILD OK'); }, 3000);");
	settings['agent.commandTimeoutMs'] = 1_000;
	const res = await inRun('run_command', { command: 'node build.js' });
	assert.strictEqual(res.isError, false);
	assert.match(res.result, /still running after 1s/);
	assert.match(res.result, /do not treat it as passed/);
	assert.match(res.result, /compiling/);
	const id = res.backgroundId;
	assert.deepStrictEqual(takeFinishedCommands('chat-1'), [], 'nothing to say yet');
	assert.strictEqual((await inRun('command_output', { id }, { owner: 'chat-2' })).isError, true, 'another chat cannot see or stop it');
	await new Promise(r => setTimeout(r, 3_000));
	const [notice, ...rest] = takeFinishedCommands('chat-1');
	assert.deepStrictEqual(rest, []);
	assert.match(notice.text, /not a message from the user/);
	assert.match(notice.text, /exited with code 0/);
	assert.match(notice.text, /BUILD OK/);
	assert.deepStrictEqual(notice.finished, { id, command: 'node build.js', ok: true });
	assert.deepStrictEqual(takeFinishedCommands('chat-1'), [], 'said once');

	// Waiting for a moved command waits for its end, not for its next line; reading its end is the notice.
	const again = await inRun('run_command', { command: 'node build.js' });
	const waited = await inRun('command_output', { id: again.backgroundId, waitMs: 20_000 });
	assert.match(waited.result, /exited with code 0/);
	assert.strictEqual(waited.finished.ok, true);
	assert.deepStrictEqual(takeFinishedCommands('chat-1'), []);

	// Stop ends the wait at once, and what is left over is killed with the run.
	const third = await inRun('run_command', { command: 'node build.js' });
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	await assert.rejects(inRun('command_output', { id: third.backgroundId, waitMs: 20_000 }, limits, approver, controller.signal), err => err?.name === 'AbortError');
	stopCommands([third.backgroundId]);
	await new Promise(r => setTimeout(r, 500));
	assert.match((await inRun('command_output', { id: third.backgroundId })).result, /killed by|exited with code 1/);
	settings['agent.commandTimeoutMs'] = 60_000;
}

// Stopping a command ends everything it started, however early: a package script is a shell in a
// shell in a shell, and one still being started when Stop came used to be missed on Windows.
{
	fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { beat: 'node beat.js' } }));
	fs.writeFileSync(path.join(workspace, 'beat.js'), "const fs = require('fs'); const end = Date.now() + 30000; setInterval(() => { fs.appendFileSync(process.argv[2], '.'); if (Date.now() > end) { process.exit(); } }, 100);");
	const size = file => fs.existsSync(file) ? fs.statSync(file).size : 0;
	const survivors = [];
	await Promise.all([0, 60, 150, 300, 500, 900, 2_500].map(async after => {
		const file = path.join(workspace, `beat-${after}`);
		const { backgroundId: id } = await inRun('run_command', { command: `npm run beat -- beat-${after}`, background: true });
		await new Promise(r => setTimeout(r, after));
		await inRun('command_output', { id, stop: true });
		await new Promise(r => setTimeout(r, 3_000));
		const then = size(file);
		await new Promise(r => setTimeout(r, 1_000));
		if (size(file) !== then) { survivors.push(after); }
	}));
	assert.deepStrictEqual(survivors, [], 'still running after being stopped this many ms in');
}

// The same, many times over: npm hands over to cmd and that to node about half a second in, and what
// was started in the moment its parent was ended belonged to nobody. Seen as 2 of 24 stops on a real PC.
if (process.platform === 'win32') {
	const mark = `stopped-${process.pid}`;
	const stopAll = async (delays, owner) => Promise.all(delays.map(async (after, i) => {
		const { backgroundId: id } = await inRun('run_command', { command: `npm run beat -- ${mark}-${owner}-${i}`, background: true }, { ...limits, owner });
		await new Promise(r => setTimeout(r, after));
		await inRun('command_output', { id, stop: true }, { ...limits, owner });
	}));
	for (let round = 0; round < 10; round++) {
		await stopAll(Array.from({ length: 6 }, (_, i) => 250 + round * 20 + i * 200), `stop-${round}`);
	}
	await new Promise(r => setTimeout(r, 8_000));
	const left = spawnSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*${mark}*' -or ($_.Name -eq 'cygwin-console-helper.exe' -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue))) } | ForEach-Object { "$($_.ProcessId) parent $($_.ParentProcessId) $($_.Name) $($_.CommandLine)" }`], { encoding: 'utf8' }).stdout.trim();
	assert.strictEqual(left, '', 'still running 8 s after Stop');
}

// Everything below plays the part of several chats, each with its own commands.
const alive = file => {
	try {
		const pid = Number(fs.readFileSync(path.join(workspace, file), 'utf8'));
		process.kill(pid, 0);
		// Ended but not yet collected by its new parent, as in a container whose first process never does.
		return !(process.platform === 'linux' && /^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')));
	} catch {
		return false;
	}
};
const until = async (what, test, ms = 8_000) => { for (let i = 0; i < ms / 50; i++) { if (test()) { return; } await new Promise(r => setTimeout(r, 50)); } throw new Error(`timed out: ${what}`); };
const script = (name, body) => fs.writeFileSync(path.join(workspace, name), body);

// Stop pressed while the folder is still being looked at: the command never starts.
{
	const controller = new AbortController();
	let finished = false;
	const slow = { ...approver, watchCommand: () => new Promise(r => setTimeout(() => r(async () => { finished = true; return undefined; }), 600)) };
	script('proof.js', "require('fs').writeFileSync('proof', '1');");
	setTimeout(() => controller.abort(), 100);
	await assert.rejects(inRun('run_command', { command: 'node proof.js' }, limits, slow, controller.signal), err => err?.name === 'AbortError');
	await until('the watch is ended all the same', () => finished);
	await new Promise(r => setTimeout(r, 700));
	assert.strictEqual(fs.existsSync(path.join(workspace, 'proof')), false);
}

// A watcher that takes the end of its input as "quit" keeps running in the background.
{
	script('watch.js', "require('fs').writeFileSync('watch.pid', String(process.pid)); process.stdin.on('end', () => process.exit(0)).resume(); setInterval(() => {}, 1000);");
	const { backgroundId: id } = await inRun('run_command', { command: 'node watch.js', background: true });
	await until('it started', () => fs.existsSync(path.join(workspace, 'watch.pid')));
	await new Promise(r => setTimeout(r, 500));
	assert.match((await inRun('command_output', { id })).result, /still running/);
	await inRun('command_output', { id, stop: true });
	assert.strictEqual(alive('watch.pid'), false, 'and Stop has really ended it by the time it answers');
}

// What a command leaves running stays within reach: named, stopped by id, and counted while it lives.
if (process.platform !== 'win32') {
	script('srv.js', "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);");
	const { backgroundId: id } = await inRun('run_command', { command: 'node srv.js left.pid & echo up', background: true });
	await new Promise(r => setTimeout(r, 3_200));
	assert.match((await inRun('command_output', { id })).result, /exited with code 0; something it started is still running[\s\S]*up/);
	assert.ok(alive('left.pid'));
	await inRun('command_output', { id, stop: true });
	assert.strictEqual(alive('left.pid'), false);

	// Two jobs side by side with nothing waiting for them: their output still arrives.
	const jobs = await inRun('run_command', { command: '(sleep 4; echo lint ok) & (sleep 4; echo test ok) &' });
	assert.match(jobs.result, /still running, now as "bg\d+"/);
	const rest = await inRun('command_output', { id: jobs.leftoverId, waitMs: 20_000 });
	assert.match(rest.result, /lint ok/);
	assert.match(rest.result, /test ok/);

	// One that ignores the polite signal, and one that answers it and then hangs.
	for (const [name, body] of [['deaf', "process.on('SIGTERM', () => {});"], ['chatty', "process.on('SIGTERM', () => console.log('closing'));"]]) {
		script(`${name}.js`, `${body} require('fs').writeFileSync('${name}.pid', String(process.pid)); setInterval(() => {}, 1000);`);
		const { backgroundId } = await inRun('run_command', { command: `node ${name}.js`, background: true });
		await until(`${name} started`, () => fs.existsSync(path.join(workspace, `${name}.pid`)));
		await inRun('command_output', { id: backgroundId, stop: true });
		assert.strictEqual(alive(`${name}.pid`), false, `${name} is gone when Stop says so`);
	}
}

// Closing a chat ends its commands, and one chat's servers never use up another's.
{
	script('idle.js', "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);");
	const a = { ...limits, owner: 'chat-a' };
	for (let i = 0; i < 8; i++) { assert.strictEqual((await inRun('run_command', { command: `node idle.js a${i}.pid`, background: true }, a)).isError, false); }
	assert.match((await inRun('run_command', { command: 'node idle.js a8.pid', background: true }, a)).result, /already running/);
	const other = await inRun('run_command', { command: 'node idle.js b.pid', background: true }, { ...limits, owner: 'chat-b' });
	assert.strictEqual(other.isError, false, 'another chat has room of its own');
	await until('all are up', () => ['b.pid', ...Array.from({ length: 8 }, (_, i) => `a${i}.pid`)].every(f => fs.existsSync(path.join(workspace, f))), 20_000);
	await stopOwnerCommands('chat-a');
	await until('the closed chat has nothing left', () => Array.from({ length: 8 }, (_, i) => `a${i}.pid`).every(f => !alive(f)));
	assert.ok(alive('b.pid'), 'the other chat is untouched');
	await stopOwnerCommands('chat-b');
}

// Output that went by unread in the background can still be looked up.
{
	script('noisy-late.js', "setTimeout(() => { console.log('FIRST FAIL'); for (let i = 0; i < 3000; i++) { console.log('line ' + i + ' of a long log'); } }, 1500);");
	settings['agent.commandTimeoutMs'] = 1_000;
	const { backgroundId } = await inRun('run_command', { command: 'node noisy-late.js' });
	settings['agent.commandTimeoutMs'] = 60_000;
	const out = await inRun('command_output', { id: backgroundId, waitMs: 20_000 });
	const kept = /read_output \{id:"(\w+)"\}/.exec(out.result)?.[1];
	assert.ok(kept, out.result.slice(0, 300));
	assert.match((await inRun('read_output', { id: kept, query: 'FIRST FAIL' })).result, /1: FIRST FAIL/);
}

// The host is asked to watch the folder around commands that may change files, and only those.
{
	const log = [];
	const watching = { ...approver, watchCommand: async root => { log.push(`start ${root.fsPath === workspace}`); return async () => { log.push('end'); return '[files this command changed: a.txt]'; }; } };
	const res = await inRun('run_command', { command: 'node --version' }, limits, watching);
	assert.match(res.result, /\[files this command changed: a\.txt\]$/);
	await inRun('run_command', { command: 'ls' }, limits, watching);
	assert.deepStrictEqual(log, ['start true', 'end']);
	const broken = { ...approver, watchCommand: async () => { throw new Error('no git'); } };
	assert.strictEqual((await inRun('run_command', { command: 'node --version' }, limits, broken)).isError, false, 'a command never fails over it');
}
// The keys this app takes from the environment are its own: commands do not get them unless the user says so.
{
	script('env.js', "console.log(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLOUDFLARE_API_TOKEN', 'MY_API_KEY', 'GIT_PAGER'].map(n => n + '=' + (process.env[n] ?? 'unset')).join(' ')); process.exit(Number(process.argv[2]));");
	const given = { OPENAI_API_KEY: 'sk-1', ANTHROPIC_API_KEY: 'sk-2', CLOUDFLARE_API_TOKEN: 'sk-3', MY_API_KEY: 'mine' };
	Object.assign(process.env, given);
	try {
		const kept = await run({ command: 'node env.js 0' });
		assert.match(kept.result, /OPENAI_API_KEY=unset ANTHROPIC_API_KEY=unset CLOUDFLARE_API_TOKEN=unset MY_API_KEY=mine GIT_PAGER=cat/);
		assert.doesNotMatch(kept.result, /passProviderKeys/, 'nothing is said when nothing went wrong');
		assert.match((await run({ command: 'node env.js 1' })).result, /OPENAI_API_KEY, ANTHROPIC_API_KEY, CLOUDFLARE_API_TOKEN are set on this computer but not passed[\s\S]*passProviderKeys/);
		const id = /as "(bg\d+)"/.exec((await run({ command: 'node env.js 0', background: true })).result)[1];
		assert.match((await executeTool({ id: '1', name: 'command_output', args: { id, waitMs: 5_000 } }, approver)).result, /OPENAI_API_KEY=unset/);
		settings['agent.passProviderKeys'] = true;
		assert.match((await run({ command: 'node env.js 0' })).result, /OPENAI_API_KEY=sk-1/);
	} finally {
		delete settings['agent.passProviderKeys'];
		Object.keys(given).forEach(name => delete process.env[name]);
	}
}

// A check piped through another program: its failure is reported where the shell can, and where it cannot
// the result says that the exit code proves nothing.
{
	const { PIPED_CHECK_PREFIX } = await import('../out/agent/tools.js');
	const { WorkLog } = await import('../out/agent/workLog.js');
	fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node check.js' } }));
	script('check.js', "console.log('3 failing'); process.exit(1);");
	const verified = res => {
		const log = new WorkLog();
		log.record({ id: '1', name: 'run_command', args: { command: 'npm test 2>&1 | tail -5' } }, res.result, res.isError);
		return log.verified();
	};
	const plain = await run({ command: 'npm test 2>&1 | tail -5' });
	assert.ok(plain.isError || plain.result.includes(PIPED_CHECK_PREFIX), plain.result);
	assert.strictEqual(verified(plain), false);
	const bash = ['/bin/bash', '/usr/bin/bash'].find(f => fs.existsSync(f));
	if (bash) {
		settings['agent.shell'] = bash;
		const failed = await run({ command: 'npm test 2>&1 | tail -5' });
		assert.strictEqual(failed.isError, true, failed.result);
		assert.match(failed.result, /3 failing[\s\S]*\[exit code 1\]/);
		script('check.js', "console.log('all passing');");
		const passed = await run({ command: 'npm test 2>&1 | tail -5' });
		assert.strictEqual(passed.isError, false);
		assert.strictEqual(verified(passed), true, passed.result);
		assert.strictEqual((await run({ command: 'grep nothing check.js | head -3' })).isError, false, 'other pipes report as they always did');
		delete settings['agent.shell'];
	}
}

// `["bash", "-lc", "…"]` is one command, not three steps.
assert.match((await run({ command: ['bash', '-lc', 'echo one && echo two'] })).result, /one\r?\ntwo/);
// Quitting ends what still runs, there and then: nothing of it is left to be waited for.
{
	fs.writeFileSync(path.join(workspace, 'quit.js'), "require('fs').writeFileSync('quit.pid', String(process.pid)); setInterval(() => {}, 1000);");
	fs.rmSync(path.join(workspace, 'quit.pid'), { force: true });
	await inRun('run_command', { command: 'node quit.js', background: true }, { ...limits, owner: 'quitting' });
	await until('it runs', () => fs.existsSync(path.join(workspace, 'quit.pid')) && alive('quit.pid'));
	const from = Date.now();
	stopBackgroundCommands();
	assert.ok(Date.now() - from < 10_000, `quitting took ${Date.now() - from} ms`);
	await until('it is gone', () => !alive('quit.pid'), 2_000);
}
assert.ok(SeenFiles);

await removeWorkspace(workspace);
console.log('test-run-command: all assertions passed');
