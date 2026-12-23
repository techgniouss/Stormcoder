/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The phone app over a link that fails the ways a phone's link does: nothing a person sends may
// vanish while the screen says it was sent, nothing may run twice, and Stop has to mean stop.
//   node scripts/build-tests.mjs && node scripts/test-pwa-app.mjs [name of one test]
//
// The app keeps its state in module scope and the page in globals, so each scenario runs in a
// process of its own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chat, openPhone, sleep, until } from './pwa-harness.mjs';

const hello = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }];
/** A phone showing one idle chat. */
async function idlePhone(options) {
	const p = await openPhone(options);
	p.state.sessions = [chat()];
	p.state.transcripts = { s1: hello };
	await p.host({ type: 'sessions', sessions: p.state.sessions, activeSessionId: 's1' });
	await p.host({ type: 'transcript', sessionId: 's1', messages: hello, from: 0, total: 2 });
	return p;
}

const tests = {
	async 'an ordinary message is sent once, confirmed, and leaves the outbox'() {
		const p = await idlePhone();
		p.type('fix the login bug');
		assert.equal(p.ids.composer.value, '');
		assert.equal(p.cards('msg-delivery').length, 1, 'marked as on its way until confirmed');
		await until('the confirmation', () => !p.cards('msg-delivery').length);
		assert.deepEqual(p.sent('send').map(m => [m.text, m.cid]), [['fix the login bug', undefined]]);
		assert.match(p.messages(), /fix the login bug/);
		assert.equal(p.storage.local.get('openvsRelay.outbox.ROOM'), '{}');
		assert.equal(p.sent('ready')[0].protocol, 2, 'the phone says which version it speaks');
	},
	async 'a message to a closed desktop waits and goes out when it is back'() {
		const p = await idlePhone();
		p.desktop(false);
		assert.match(p.status(), /closed on your computer/);
		p.type('please fix it');
		assert.match(p.chips(), /Waiting to send: please fix it/);
		assert.doesNotMatch(p.messages(), /please fix it/, 'not shown as sent');
		p.desktop(true);
		await until('the message', () => p.sent('send').length === 1);
		await until('the chip to go', () => p.ids.queueChips.hidden);
		assert.match(p.messages(), /please fix it/);
	},
	async 'a message sent into a dead connection is found out in seconds and delivered once'() {
		const p = await idlePhone();
		p.state.dead = true;
		p.wake();
		p.type('deploy it');
		await until('the app to dial again', () => p.state.sockets.length === 2, 5000);
		await until('the message', () => p.sent('send').length === 1);
		await until('the confirmation', () => !p.cards('msg-delivery').length && p.ids.queueChips.hidden);
		assert.equal(p.messages().split('deploy it').length, 2, 'shown once');
		await sleep(2600);
		assert.equal(p.sent('send').length, 1);
	},
	async 'a message whose confirmation was lost is not sent or shown twice'() {
		const p = await idlePhone();
		p.state.mute = true;
		p.type('run the migration');
		await until('the desktop to have it', () => p.sent('send').length === 1);
		p.state.sessions = [chat({ streaming: true, runId: 'r1', runMode: 'agent' })];
		p.state.transcripts = { s1: [...hello, { role: 'user', content: 'run the migration' }] };
		p.drop();
		assert.match(p.messages(), /Not confirmed yet/);
		p.state.mute = false;
		await until('the confirmation', () => p.state.sockets.length === 2 && !p.cards('msg-delivery').length);
		await sleep(2800);
		assert.equal(p.sent('send').length, 1);
		assert.equal(p.messages().split('run the migration').length, 2);
		assert.equal(p.chips(), '');
	},
	async 'a page that went away mid-send asks about the message instead of repeating it'() {
		const p = await idlePhone();
		p.state.mute = true;
		p.type('drop the table');
		await until('the desktop to have it', () => p.sent('send').length === 1);
		assert.match(p.storage.local.get('openvsRelay.outbox.ROOM'), /"sent":true/, 'kept until confirmed');
	},
	async 'a phone waiting between tries dials at once when it is unlocked or back online'() {
		const p = await idlePhone();
		p.state.refuse = true;
		p.drop();
		await until('a few refused tries', () => p.state.sockets.length >= 3, 8000);
		await sleep(20);
		p.state.refuse = false;
		const before = p.state.sockets.length;
		p.win.fire('online');
		assert.equal(p.state.sockets.length, before + 1);
	},
	async 'an approval is only "Allowed" once the desktop confirms it'() {
		const p = await idlePhone();
		p.state.prompts = ['p1', 'p2', 'p3'];
		for (const id of p.state.prompts) { await p.host({ type: 'approvalRequest', id, sessionId: 's1', title: `Run ${id}?`, preview: 'npm publish' }); }
		const card = id => p.ids.messages.all(n => n.getAttribute('data-prompt-id') === id)[0];
		const tap = (id, name) => card(id).querySelector(`.prompt-${name}`).fire('click');
		tap('p1', 'allow');
		assert.match(card('p1').textContent, /Sending: Allowed/);
		await until('the answer to be confirmed', () => card('p1').textContent === 'Allowed');
		// Link down: the card stays open and says why.
		p.state.refuse = true;
		p.drop();
		tap('p2', 'allow');
		assert.match(card('p2').textContent, /Not connected, so nothing was sent/);
		assert.ok(card('p2').querySelector('.prompt-allow'), 'and can be answered again');
		// Settled on the desktop meanwhile: it is retired, not offered.
		p.state.prompts = ['p3'];
		p.state.refuse = false;
		p.win.fire('online');
		await until('the stale card to go', () => !card('p2') || /No longer waiting/.test(card('p2').textContent));
		// Someone else answers at the same moment: the truth is what the desktop says.
		p.state.prompts = [];
		tap('p3', 'allow');
		await until('the answer', () => /Already answered on another device/.test(card('p3').textContent));
		assert.equal(p.sent('promptResponse').length, 2);
	},
	async 'Stop with something queued sends nothing until Resume'() {
		const p = await idlePhone();
		await p.host({ type: 'sessions', sessions: [chat({ streaming: true, runId: 'r1', runMode: 'ask', queue: ['delete the old module'] })], activeSessionId: 's1' });
		p.type('and tidy up');
		assert.match(p.chips(), /Queued: and tidy up/);
		p.ids.stopBtn.fire('click');
		await until('Stop', () => p.sent('stop').length === 1);
		await p.host({ type: 'sessions', sessions: [chat({ streaming: true, runId: 'r1', runMode: 'ask', queue: ['delete the old module'], queuePaused: true })], activeSessionId: 's1' });
		await p.host({ type: 'done', sessionId: 's1', runId: 'r1' });
		await sleep(2800);
		assert.equal(p.sent('send').length, 0);
		assert.match(p.chips(), /Paused after Stop, 2 waiting/);
		p.ids.queueChips.querySelector('.queue-resume').fire('click');
		await until('the queue to go on', () => p.sent('send').length === 1);
		assert.deepEqual([p.sent('send')[0].text, p.sent('send')[0].fromQueue], ['delete the old module', undefined], 'as something the user asked for');
	},
	async 'a follow-up queued on the phone goes out after a run it did not see end'() {
		const p = await idlePhone();
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r1', mode: 'ask' });
		p.type('then update the changelog');
		assert.match(p.chips(), /Queued: then update the changelog/);
		assert.match(p.storage.local.get('openvsRelay.outbox.ROOM'), /update the changelog/, 'it survives the page being closed');
		await sleep(50);
		assert.equal(p.sent('send').length, 0);
		p.drop();
		await until('the follow-up', () => p.sent('send').length === 1);
		assert.equal(p.sent('send')[0].text, 'then update the changelog');
	},
	async 'the desktop drains its own queue; the phone steps in only if it does not'() {
		const p = await idlePhone();
		const queued = over => p.host({ type: 'sessions', sessions: [chat({ queue: ['next'], ...over })], activeSessionId: 's1' });
		await queued({ streaming: true, runId: 'r1', runMode: 'agent' });
		await p.host({ type: 'done', sessionId: 's1', runId: 'r1' });
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r2', mode: 'agent' });
		await sleep(1700);
		assert.equal(p.sent('send').length, 0, 'the desktop sent it');
		await queued({ streaming: true, runId: 'r2', runMode: 'agent' });
		await p.host({ type: 'done', sessionId: 's1', runId: 'r2' });
		await until('the phone to send it', () => p.sent('send').length === 1);
		assert.deepEqual([p.sent('send')[0].text, p.sent('send')[0].fromQueue], ['next', true]);
	},
	async 'two quick messages do not end each other\'s run'() {
		const p = await idlePhone();
		p.type('first');
		p.type('second');
		await sleep(100);
		assert.deepEqual(p.sent('send').map(m => m.text), ['first']);
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r1', mode: 'agent' });
		await p.host({ type: 'done', sessionId: 's1', runId: 'r1' });
		await until('the second', () => p.sent('send').length === 2);
	},
	async 'a correction the run does not take becomes a follow-up, and only on the phone that sent it'() {
		const p = await idlePhone();
		await p.host({ type: 'sessions', sessions: [chat({ streaming: true, runId: 'r1', runMode: 'agent' })], activeSessionId: 's1' });
		assert.match(p.ids.composer.placeholder, /Steer/);
		await p.host({ type: 'steerRejected', sessionId: 's1', text: 'from another phone' });
		assert.doesNotMatch(p.chips(), /another phone/);
		p.type('use tabs');
		await until('the correction', () => p.sent('steer').length === 1);
		await until('its confirmation', () => !p.cards('msg-delivery').length);
		await p.host({ type: 'steerRejected', sessionId: 's1', text: 'use tabs' });
		assert.match(p.chips(), /Queued: use tabs/);
		assert.doesNotMatch(p.messages(), /use tabs/);
		assert.match(p.ids.composer.placeholder, /Queue a follow-up/);
	},
	async 'coming back shows what the run did, its error, Undo, and a summary'() {
		const p = await idlePhone();
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r1', mode: 'agent' });
		p.drop();
		p.state.sessions = [chat()];
		p.state.transcripts = { s1: [...hello, { role: 'user', content: 'go' }, { role: 'assistant', content: 'Building.' }, { role: 'assistant', content: 'Done.' }] };
		p.state.activity = { s1: { runId: 'r1', running: false, undo: { runId: 'r1', files: ['a.ts', 'b.ts'] }, entries: [
			{ at: 4, kind: 'tool', id: 't1', name: 'run_command', args: { command: 'npm run build' }, status: 'done', result: 'built' },
			{ at: 5, kind: 'error', text: 'Provider quota exceeded' },
		] } };
		await until('the catch-up', () => /Provider quota exceeded/.test(p.messages()));
		const shown = p.messages();
		assert.ok(shown.indexOf('Building.') < shown.indexOf('npm run build') && shown.indexOf('npm run build') < shown.indexOf('Done.'), 'the command is where it ran');
		assert.equal(p.cards('undo-bar').length, 1);
		assert.match(shown, /While you were away: 2 files changed, 1 command run, 1 error\./);
		// Unlocking later changes nothing on screen.
		const syncs = p.sent('sync').length;
		p.wake();
		await until('the sync', () => p.sent('sync').length > syncs);
		await sleep(60);
		assert.equal(p.cards('undo-bar').length, 1);
		assert.equal(p.messages(), shown);
	},
	async 'a tool still running at the catch-up finishes in its row'() {
		const p = await idlePhone();
		p.state.sessions = [chat({ streaming: true, runId: 'r1', runMode: 'agent' })];
		p.state.activity = { s1: { runId: 'r1', running: true, entries: [{ at: 2, kind: 'tool', id: 't1', name: 'run_command', args: { command: 'npm test' }, status: 'running' }] } };
		p.wake();
		await until('the row', () => p.cards('tool-running').length === 1);
		await p.host({ type: 'toolEnd', sessionId: 's1', id: 't1', name: 'run_command', result: '12 passing' });
		assert.equal(p.cards('tool-running').length, 0);
		assert.match(p.messages(), /12 passing/);
	},
	async 'an answer that failed and is made again is there once'() {
		const p = await idlePhone();
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r1', mode: 'agent' });
		await p.host({ type: 'token', sessionId: 's1', runId: 'r1', delta: 'The parser reads.' });
		await p.host({ type: 'agentStepEnd', sessionId: 's1', runId: 'r1', content: '' });
		await p.host({ type: 'agentStepStart', sessionId: 's1', runId: 'r1' });
		await p.host({ type: 'token', sessionId: 's1', runId: 'r1', delta: 'The parser reads each token.' });
		await p.host({ type: 'agentStepEnd', sessionId: 's1', runId: 'r1', content: 'The parser reads each token.' });
		assert.equal(p.messages().split('The parser reads').length - 1, 1, p.messages());
	},
	async 'a page of older messages never replaces the newest ones'() {
		const p = await idlePhone();
		const page = (from, words, total) => ({ type: 'transcript', sessionId: 's1', from, total, messages: words.map(content => ({ role: 'user', content })) });
		await p.host(page(2, ['NEW-1', 'NEW-2'], 4));
		p.ids.messages.querySelector('.load-earlier').fire('click');
		await p.host({ type: 'sessions', sessions: [chat()], activeSessionId: 's1' });
		await p.host(page(0, ['OLD-1', 'OLD-2'], 4));
		assert.match(p.messages(), /OLD-1.*OLD-2.*NEW-1.*NEW-2/);
		await p.host(page(0, ['OLD-1'], 4)); // asked for by another phone
		assert.match(p.messages(), /NEW-2/);
	},
	async 'an upload is shown, and not announced again once it went out'() {
		const p = await idlePhone();
		globalThis.FileReader = class { readAsDataURL() { this.result = 'x'; setTimeout(() => this.onload(), 0); } };
		globalThis.Image = class { set src(_v) { this.naturalWidth = this.naturalHeight = 10; setTimeout(() => this.onload(), 0); } };
		const create = p.doc.createElement;
		p.doc.createElement = tag => Object.assign(create(tag), tag === 'canvas' ? { getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,/9j/4AAQ' } : {});
		const attach = async () => { p.ids.attachImageInput.files = [{}]; p.ids.attachImageInput.fire('change'); await until('the upload', () => /Uploading image/.test(p.ids.contextChip.textContent)); };
		await attach();
		p.type('look at this');
		await until('the message', () => p.sent('send').length === 1);
		await p.host({ type: 'attachOk', uploadId: p.sent('attachImage')[0].uploadId });
		assert.equal(p.ids.contextChip.hidden, true);
		assert.match(p.messages(), /1 image attached/);
		// The link breaks before the next one is confirmed: said, not forgotten.
		await attach();
		p.drop();
		assert.match(p.messages(), /not attached: the upload did not finish/);
		assert.equal(p.ids.contextChip.hidden, true);
	},
	async 'an old desktop still works, and the phone says it is old'() {
		const p = await idlePhone({ old: true });
		p.type('hello there');
		await until('the note', () => /older than this app/.test(p.messages()), 4000);
		assert.equal(p.sent('send').length, 1);
		assert.equal(p.cards('msg-delivery').length, 0, 'nothing is left waiting for a confirmation that never comes');
		p.type('again');
		await p.host({ type: 'runStart', sessionId: 's1', runId: 'r1', mode: 'agent' });
		await p.host({ type: 'done', sessionId: 's1', runId: 'r1' });
		await until('the next message', () => p.sent('send').length === 2);
	},
	async 'a second copy of the app takes over and the first one says so'() {
		const p = await idlePhone();
		const { standby, status } = p.ids;
		assert.equal(standby.hidden, true);
		navigator.locks.request('stormcoder-remote:ROOM', { steal: true }, () => new Promise(() => {})).catch(() => {});
		await until('the first copy to stand down', () => !standby.hidden);
		assert.match(status.textContent, /Open in another tab/);
		const before = p.state.sockets.length;
		p.wake();
		await sleep(1500);
		assert.equal(p.state.sockets.length, before, 'it does not connect again by itself');
		p.ids.standbyBtn.fire('click');
		assert.equal(p.storage.reloads, 1);
	},
	async 'an address that no longer answers is explained; the Android app can take the new one'() {
		const native = { platform: 'android', next: '', scanQr: async () => native.next };
		const p = await openPhone({ origin: 'https://old-name.trycloudflare.com', native });
		p.state.refuse = true;
		p.drop();
		await until('the explanation', () => !p.ids.linkNote.hidden, 15000);
		assert.match(p.ids.linkNoteText.textContent, /the address changed.*Pair a device/);
		assert.equal(p.ids.linkNoteBtn.hidden, false);
		native.next = 'https://new-name.trycloudflare.com/p/ROOM#ABCDEFGHJKMNPQRSTVWXYZ0123';
		p.state.refuse = false;
		p.ids.linkNoteBtn.fire('click');
		await until('a connection to the new address', () => p.state.ws.url.startsWith('wss://new-name.trycloudflare.com/') && p.state.ws.readyState === 1);
		assert.equal(p.claims.length, 1, 'without pairing again');
		assert.match(p.storage.local.get('openvsRelay.device.ROOM'), /new-name/);
		await until('the chats', () => p.sent('ready').length === 2);
	},
	async 'Back and Escape close what is open, and unpairing asks first'() {
		const native = { platform: 'android', next: '', scanQr: async () => native.next };
		const p = await openPhone({ native });
		const back = () => { const detail = { handled: false }; p.win.fire('stormcoder:back', { detail }); return detail.handled; };
		assert.equal(back(), false);
		p.ids.usageBtn.fire('click');
		assert.equal(p.ids.app.inert, true, 'what is behind the panel cannot be reached');
		assert.equal(back(), true, 'Back closes Usage instead of leaving the app');
		assert.equal(p.ids.infoPanel.hidden, true);
		assert.equal(p.ids.app.inert, false);
		p.ids.historyBtn.fire('click');
		p.ids.unpairBtn.fire('click');
		assert.ok(p.storage.local.has('openvsRelay.device.ROOM'), 'one tap does not unpair');
		assert.equal(back(), true);
		assert.equal(p.ids.historyPanel.hidden, false, 'only the question closed');
		p.ids.unpairBtn.fire('click');
		p.doc.body.querySelector('.sheet-confirm').fire('click');
		await until('the pairing to be gone', () => !p.storage.local.has('openvsRelay.device.ROOM'));
		assert.equal(p.ids.pairScreen.hidden, false);
	},
};

const only = process.argv[2];
if (only) {
	await tests[only]();
	process.exit(0);
}
const failures = [];
for (const name of Object.keys(tests)) {
	const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name], { encoding: 'utf8', timeout: 60_000 });
	if (run.status !== 0) { failures.push(`${name}\n${run.stdout}${run.stderr}`); }
}
assert.deepEqual(failures, []);
console.log(`test-pwa-app: all ${Object.keys(tests).length} scenarios passed`);
