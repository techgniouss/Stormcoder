/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Guards for the remote-control hardening that lives in code too entangled with the editor to
// construct here (chatViewProvider.ts), checked as source invariants, plus the cloud relay's
// own suite (openvs-relay/scripts/test-room-relay.mjs, which the root runner would otherwise
// never reach). Run:
//   node scripts/test-remote-hardening.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const provider = fs.readFileSync(new URL('../src/chatViewProvider.ts', import.meta.url), 'utf8');

// A remote setQueue can only keep or reorder entries already queued: the desktop drains the
// queue under the local origin, which has no approval floor.
assert.match(provider, /case 'setQueue':[\s\S]{0,900}origin !== WEBVIEW_SINK_ID[\s\S]{0,600}remaining\.indexOf\(entry\)/);

// A remote steer is only accepted into a run a remote client started.
assert.match(provider, /origin !== WEBVIEW_SINK_ID && this\.runOriginLocal\.get\(message\.sessionId\)\?\.local !== false/);
assert.match(provider, /this\.runOriginLocal\.set\(sessionId, \{ runId, local: origin === WEBVIEW_SINK_ID \}\)/);

// Undo: the checkpoint is not spliced before the restore, and survives a throw or leftovers.
const undo = provider.slice(provider.indexOf('private async restoreLastRun'), provider.indexOf('/** Builds the per-run channel'));
assert.ok(!/list\.splice\(index/.test(undo), 'undo must not remove the entry before restoring');
assert.match(undo, /try \{\s*report = await entry\.checkpoint\.restore\(\)/);
assert.match(undo, /remaining\.length === 0/);

// A failed save is logged and reported once per streak, never an unhandled rejection.
const persist = provider.slice(provider.indexOf('private persistSessionState'), provider.indexOf('private saveFailing'));
assert.match(persist, /catch \(err\) \{/);
assert.match(persist, /if \(!this\.saveFailing\)/);

// A chat opened, cleared or restored on the desktop is broadcast whole. A phone gets its end only, a
// page of older messages stays joined to what the phone shows, and nothing is sent that is so large
// that the relay would close the desktop's connection over it.
{
	const { RemoteSink } = await import('../out/remote/remoteSink.js');
	const { RunActivityLog } = await import('../out/remote/activity.js');
	const sent = [];
	const log = new RunActivityLog();
	const sink = new RemoteSink('r', { onRtt() {}, send() {}, sendControl() {}, dispose() {} },
		{ sealForAll: async m => { sent.push(m); return []; } }, { log, count: () => 200 });
	const long = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ${'x'.repeat(20_000)}` }));
	log.observe({ type: 'runStart', sessionId: 's', runId: 'r1' }, () => 200);
	sink.post({ type: 'transcript', sessionId: 's', messages: long, from: 0, truncated: false, total: 200 });
	sink.post({ type: 'transcript', sessionId: 's', messages: long.slice(0, 100), from: 20, truncated: true, total: 220 });
	sink.post({ type: 'transcript', sessionId: 's', messages: long.slice(0, 2), from: 0, truncated: false, total: 2 });
	sink.post({ type: 'mcp', status: Array.from({ length: 40 }, () => 'y'.repeat(100_000)) });
	await new Promise(r => setTimeout(r, 20));
	assert.equal(sent.length, 3, 'the oversized one is dropped');
	const [tail, page, small] = sent;
	assert.equal(tail.messages.at(-1).content, long[199].content);
	assert.equal(tail.from + tail.messages.length, 200);
	assert.ok(tail.messages.length <= 3 && tail.truncated === true, 'only the end, and it says there is more');
	assert.equal(tail.activity.runId, 'r1');
	assert.equal(page.from + page.messages.length, 120, 'the end of the page is where it was');
	assert.ok(JSON.stringify(page).length < 1_300_000);
	assert.equal(page.activity, undefined, 'the last run belongs to the end of the chat');
	assert.deepEqual([small.messages.length, small.from, small.truncated], [2, 0, false]);
}

// What a run did is kept within bounds, and belongs to the run that did it.
{
	const { RunActivityLog } = await import('../out/remote/activity.js');
	const log = new RunActivityLog();
	const see = (m, at = 1) => log.observe({ sessionId: 's', ...m }, () => at);
	assert.equal(log.snapshot('s'), undefined);
	see({ type: 'runStart', runId: 'r1' });
	see({ type: 'checkpoint', runId: 'r1', checkpointRunId: 'r1', files: ['a'] });
	see({ type: 'runStart', runId: 'r2' });
	see({ type: 'toolStart', runId: 'r1', id: 'old', name: 'x' });
	for (let i = 0; i < 400; i++) {
		see({ type: 'toolStart', runId: 'r2', id: `t${i}`, name: 'read_file', args: { path: 'p'.repeat(5_000), nested: { deep: 'q'.repeat(5_000) } } }, i);
		see({ type: 'toolEnd', runId: 'r2', id: `t${i}`, result: 'z'.repeat(50_000) });
	}
	see({ type: 'toolStart', runId: 'r2', id: 'last', name: 'run_command' }, 400);
	see({ type: 'done', runId: 'r1' });
	assert.equal(log.snapshot('s').running, true, 'the end of an earlier run is not the end of this one');
	see({ type: 'done', runId: 'r2' });
	const seen = log.snapshot('s');
	assert.ok(JSON.stringify(seen).length <= 64 * 1024);
	assert.deepEqual([seen.runId, seen.running, seen.undo.runId], ['r2', false, 'r1'], 'an earlier run can still be undone');
	assert.deepEqual([seen.entries.at(-1).id, seen.entries.at(-1).status], ['last', 'stopped']);
	assert.ok(!seen.entries.some(e => e.id === 'old'));
	see({ type: 'checkpoint', checkpointRunId: 'r1', files: [] });
	assert.equal(log.snapshot('s').undo, undefined);
	for (let i = 0; i < 60; i++) { log.observe({ type: 'runStart', sessionId: `c${i}`, runId: 'r' }, () => 0); }
	assert.equal(log.snapshot('s'), undefined, 'only the chats that ran last are kept');
	assert.ok(log.snapshot('c59'));
}

// The cloud relay's suite.
const relay = spawnSync(process.execPath, [fileURLToPath(new URL('../openvs-relay/scripts/test-room-relay.mjs', import.meta.url))], { encoding: 'utf8' });
if (fs.existsSync(new URL('../openvs-relay/scripts/test-room-relay.mjs', import.meta.url))) {
	assert.equal(relay.status, 0, `${relay.stdout}${relay.stderr}`);
}

console.log('test-remote-hardening: all assertions passed');
