// End-to-end, without a browser: the real host and engine over the dev host's own socket, against
// a mock model. A run's shell command edits, creates and deletes files, prints more than fits,
// and outlives its timeout; Undo then puts the project back byte for byte.
// Needs no Chromium, so it also runs on a plain Windows machine.
import { startHost, startMock } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';

/** The command each request asks for, by the word in its goal. */
const COMMANDS = { change: 'node change.cjs', slow: 'node slow.cjs' };
const mock = await startMock(req => {
	const users = req.messages.filter(m => m.role === 'user').map(m => String(m.content));
	const goal = users.findLast(t => /please (change|slow)/.test(t)) ?? '';
	const after = req.messages.slice(req.messages.findLastIndex(m => m.role === 'user' && String(m.content).includes(goal)));
	const results = after.filter(m => m.role === 'tool').map(m => String(m.content));
	const which = /please (\w+)/.exec(goal)?.[1];
	if (!which || !req.tools?.some(t => t.function?.name === 'run_command')) { return 'Nothing to do.'; }
	if (!results.length) { return { text: 'Running it.', tool: { name: 'run_command', args: { command: COMMANDS[which] } } }; }
	const omitted = /read_output \{id:"(\w+)"/.exec(results.at(-1))?.[1];
	if (omitted) { return { text: 'Looking at the rest.', tool: { name: 'read_output', args: { id: omitted, query: 'needle' } } }; }
	const moved = /moved to the background as "(\w+)"/.exec(results.at(-1))?.[1];
	if (moved) { return { text: 'Waiting for it.', tool: { name: 'command_output', args: { id: moved, waitMs: 20_000 } } }; }
	return `Finished: ${which}.`;
});
const files = {
	'kept.txt': 'untouched\n',
	'edited.txt': 'line one\r\nline two\r\n',
	'removed.txt': 'bring me back\n',
	'change.cjs': `const fs = require('fs');
fs.writeFileSync('edited.txt', 'rewritten\\n');
fs.rmSync('removed.txt');
fs.mkdirSync('made'); fs.writeFileSync('made/new.txt', 'new');
for (let i = 0; i < 4000; i++) { console.log(i === 2000 ? 'the needle is here' : 'line ' + i + ' of a long log'); }`,
	'slow.cjs': 'setTimeout(() => { console.log("slow one is done"); }, 5000);',
};
const host = await startHost({ mockPort: mock.port, files, settings: { 'stormcoder.agent.commandTimeoutMs': 3_000 } });
const socket = new WebSocket(`ws://127.0.0.1:${new URL(host.url).port}`);
const seen = [];
let failed = false;
try {
	await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
	socket.on('message', raw => {
		const m = JSON.parse(String(raw));
		if (m.channel === 'view:message' && m.payload.view === 'chat') { seen.push(m.payload.message); }
	});
	const send = message => socket.send(JSON.stringify({ call: 'sendToView', args: ['chat', message] }));
	/** Resolves with the first message from `from` on that `test` accepts. */
	const next = async (what, test, from = 0) => {
		for (let i = 0; i < 600; i++) {
			const hit = seen.slice(from).find(test);
			if (hit) { return hit; }
			await new Promise(r => setTimeout(r, 50));
		}
		throw new Error(`timed out waiting for ${what}. Last: ${JSON.stringify(seen.slice(-6)).slice(0, 3000)}`);
	};
	const read = rel => fs.readFileSync(path.join(host.project, rel), 'utf8');
	socket.send(JSON.stringify({ call: 'ready', args: [] }));
	send({ type: 'ready' });
	const { activeSessionId: sessionId } = await next('the first chat', m => m.type === 'sessions' && m.activeSessionId);
	const run = async (runId, text) => {
		const from = seen.length;
		send({ type: 'send', sessionId, runId, mode: 'agent', provider: 'custom', model: 'mock-model', text });
		await next(`${runId} to finish`, m => m.type === 'done' && m.runId === runId, from);
		return seen.slice(from);
	};

	// 1. The command does what it does, and the part of its output that was cut can be read back.
	const first = await run('run-1', 'please change the files');
	assert.equal(read('edited.txt'), 'rewritten\n');
	assert.equal(fs.existsSync(path.join(host.project, 'removed.txt')), false);
	const results = mock.seen.at(-1).messages.filter(m => m.role === 'tool').map(m => String(m.content));
	assert.match(results[0], /chars of output omitted/);
	assert.match(results[0], /\[files this command changed: .*edited\.txt/);
	assert.match(results[1], /the needle is here/);

	// 2. The notice names every file, and Undo puts each of them back, line endings included.
	const notice = first.find(m => m.type === 'info' && /This run changed 3 file/.test(m.message));
	assert.ok(notice, `a notice for three files: ${JSON.stringify(first.filter(m => m.type === 'info'))}`);
	assert.ok(!/not tracked|cannot|can be undone:/.test(notice.message), notice.message);
	const from = seen.length;
	send({ type: 'undoRun', sessionId, runId: 'run-1' });
	await next('the undo', m => m.type === 'checkpoint' && m.checkpointRunId === 'run-1', from);
	assert.equal(read('edited.txt'), files['edited.txt']);
	assert.equal(read('removed.txt'), files['removed.txt']);
	assert.equal(read('kept.txt'), files['kept.txt']);
	assert.equal(fs.existsSync(path.join(host.project, 'made/new.txt')), false);

	// 3. A command slower than the timeout is waited for in the background instead of being killed.
	await run('run-2', 'please slow down');
	const slow = mock.seen.at(-1).messages.filter(m => m.role === 'tool').map(m => String(m.content));
	assert.ok(slow.some(t => /moved to the background/.test(t)), slow.join('\n---\n'));
	assert.match(slow.at(-1), /exited with code 0[\s\S]*slow one is done/);
	console.log('commands e2e: all assertions passed');
} catch (err) {
	failed = true;
	console.error(err);
	console.error(host.log());
} finally {
	socket.close();
	mock.close();
	host.stop();
}
process.exit(failed ? 1 : 0);
