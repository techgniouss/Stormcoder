/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/session/queueDrain.ts, plus the two client halves. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-queue-drain.mjs
//
// The desktop panel and every paired phone drain one shared queue on the same `done`. With a
// phone paired, a queued follow-up was sent twice: the second send aborted the run the first
// had just started and appended the turn again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { QueueDrainGate } from '../out/session/queueDrain.js';

// One drain per finished run; ordinary sends always go through and close the window.
{
	const gate = new QueueDrainGate();
	const trace = [];
	trace.push(gate.admit('s', true));   // no run has finished yet: nothing to drain
	gate.runFinished('s');
	trace.push(gate.admit('s', true));   // the panel drains
	trace.push(gate.admit('s', true));   // the phone drains the same item: refused
	gate.runFinished('s');
	trace.push(gate.admit('s', false));  // the user types instead of the queue draining
	trace.push(gate.admit('s', true));   // a drain racing that send is refused too
	gate.runFinished('other');
	trace.push(gate.admit('s', true));   // another tab's run says nothing about this one
	assert.deepStrictEqual(trace, [false, true, false, true, false, false]);
}

// Both clients mark their drain, and the host consults the gate before touching the session.
{
	const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
	const panel = read('../media/main.js');
	const phone = read('../openvs-relay/pwa/app.js');
	const host = read('../src/chatViewProvider.ts');
	assert.deepStrictEqual([
		/sendText\(next, [^\n]*fromQueue: true/.test(panel),
		/fromQueue: !!\(opts && opts\.fromQueue\)/.test(panel),
		/dispatchSend\(s, next, s\.runMode, true\)/.test(phone),
		/type: 'send'[\s\S]{0,600}fromQueue \? \{ fromQueue: true \}/.test(phone),
		/if \(!this\.queueDrains\.admit\(sessionId, message\.fromQueue === true, origin === WEBVIEW_SINK_ID\)\)/.test(host),
		host.indexOf('this.queueDrains.admit(') < host.indexOf("post({ type: 'runStart'"),
	], [true, true, true, true, true, true]);
}

// The panel's queue is host-owned: every edit must reach the host, or the next `sessions` push
// (opening or switching a tab mid-run) replaces it with the host's copy and the follow-up the
// user typed is silently lost. That is what happened once `saveState` stopped carrying it.
{
	const lines = fs.readFileSync(new URL('../media/main.js', import.meta.url), 'utf8').split(/\r?\n/);
	const edits = lines.flatMap((line, i) => /\bs\.queue\.(push|splice|shift|unshift|pop)\(/.test(line) ? [i] : []);
	const unsynced = edits.filter(i => !lines.slice(i, i + 4).some(l => /persistQueue\(s\)/.test(l)));
	assert.deepStrictEqual([edits.length > 0, unsynced.map(i => `main.js:${i + 1}`)], [true, []]);
}

// A superseded run's trailing `done` must not re-arm the drain while its replacement runs.
{
	const gate = new QueueDrainGate();
	gate.runStarted('s', 'run1');
	gate.runStarted('s', 'run2');        // run1 was superseded
	gate.runFinished('s', 'run1');       // its straggler `done`
	assert.equal(gate.admit('s', true), false);
	gate.runFinished('s', 'run2');
	gate.sessionClosed('s');
	assert.equal(gate.admit('s', true), false, 'closing the tab drops its drain');
}

// Stop holds the queue for every client: a phone answered the desktop's Stop by sending the next
// queued message, because the pause was only ever a flag in the desktop's own window.
{
	const gate = new QueueDrainGate();
	gate.runStarted('s', 'run1');
	gate.pause('s');
	gate.runFinished('s', 'run1');
	assert.deepStrictEqual([gate.isPaused('s'), gate.isPaused('other')], [true, false]);
	assert.equal(gate.admit('s', true), false, 'a drain nobody asked for waits');
	assert.equal(gate.admit('s', true, true), true, 'Resume goes through');
	assert.equal(gate.isPaused('s'), false, 'and ends the pause');
	gate.pause('s');
	assert.equal(gate.admit('s', false), true, 'so does anything else the user sends');
	assert.equal(gate.isPaused('s'), false);
	gate.pause('s');
	gate.resume('s');
	assert.equal(gate.isPaused('s'), false, 'an emptied queue has nothing to hold');

	const host = fs.readFileSync(new URL('../src/chatViewProvider.ts', import.meta.url), 'utf8');
	const stop = host.slice(host.indexOf("case 'stop':"), host.indexOf("case 'createSession':"));
	assert.ok(stop.indexOf('this.pauseQueue(') < stop.indexOf('.abort()'), 'every client hears of the pause before the run ends');
	assert.match(host, /isPaused\(session\.id\) \? \{ queuePaused: true \}/, 'and sees it in the chat list');
	assert.match(fs.readFileSync(new URL('../media/main.js', import.meta.url), 'utf8'), /queuePaused: s\.queuePaused === true/, 'the panel takes it from there');
	// A correction handed back goes to whoever typed it: broadcast, the desktop queued a phone's words
	// as its own and later ran them without the phone's approval floor.
	assert.equal(host.match(/postTo\((?:entry\.origin \?\? WEBVIEW_SINK_ID|origin), \{ type: 'steerRejected'/g)?.length, 3);
	assert.doesNotMatch(host, /post\(\{ type: 'steerRejected'/);
}

console.log('test-queue-drain: all assertions passed');
