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
const { SeenFiles, stopBackgroundCommands, stopCommands, takeFinishedCommands } = await import('../out/agent/tools.js');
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
stopBackgroundCommands();
assert.ok(SeenFiles);

await removeWorkspace(workspace);
console.log('test-run-command: all assertions passed');
