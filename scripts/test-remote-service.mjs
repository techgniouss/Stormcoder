/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The remote-control service as a whole: the real RemoteService, local relay, tunnel runner and
// encryption, with a stand-in for the editor and for cloudflared, and a paired phone played by
// Node's own WebSocket. Covers what Settings is told, what a phone is told about its messages, and
// when the connection is and is not taken down.
//   node scripts/build-tests.mjs && node scripts/test-remote-service.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, fn, timeout = 6000) {
	const end = Date.now() + timeout;
	for (;;) {
		const value = await fn();
		if (value) { return value; }
		if (Date.now() > end) { throw new Error(`timed out waiting for ${what}`); }
		await sleep(15);
	}
}

// ---- The editor -------------------------------------------------------------------------------
const settings = {};
const listeners = new Set();
const said = [];
const say = kind => async text => { said.push(`${kind}: ${text}`); return undefined; };
const set = (key, value) => {
	settings[`stormcoder.remote.${key}`] = value;
	for (const l of [...listeners]) { l({ affectsConfiguration: k => `stormcoder.remote.${key}` === k }); }
};
const folder = [{ uri: { toString: () => 'file:///project', fsPath: '/project' } }];
const vscode = {
	workspace: {
		getConfiguration: section => ({ get: (key, fallback) => settings[`${section}.${key}`] ?? fallback }),
		onDidChangeConfiguration: l => { listeners.add(l); return { dispose: () => listeners.delete(l) }; },
		workspaceFolders: folder, projectFolders: folder,
	},
	window: { showWarningMessage: say('warn'), showErrorMessage: say('error'), showInformationMessage: say('info') },
	commands: { executeCommand: async () => undefined },
	ProgressLocation: { Notification: 1 },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
const require = createRequire(import.meta.url);
const { RemoteService } = require('../out/remote/remoteService.js');
const { Tunnel } = require('../out/remote/local/tunnel.js');
const { SessionStore } = require('../out/session/store.js');
const phoneCrypto = await import('../openvs-relay/pwa/e2e.js');

// ---- cloudflared ------------------------------------------------------------------------------
const tunnels = [];
/** 'up', 'fail', or 'hang': what the next tunnel does. */
let tunnelPlan = 'up';
Tunnel.start = (options, onExit) => {
	const tunnel = { options, pid: undefined, stopped: false, stop() { this.stopped = true; }, die: () => onExit(1, 'ERR gone') };
	tunnels.push(tunnel);
	return {
		tunnel,
		url: tunnelPlan === 'up' ? Promise.resolve(`https://${options.hostname}`)
			: tunnelPlan === 'fail' ? Promise.reject(new Error('cloudflared said: ERR failed to dial to edge with quic: timeout'))
				: new Promise(() => { }),
	};
};

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'stormcoder-service-'));
const memento = () => { const m = new Map(); return { get: (k, d) => m.has(k) ? m.get(k) : d, update: async (k, v) => void m.set(k, structuredClone(v)) }; };
const secretStore = () => { const m = new Map([['stormcoder.remote.tunnelToken', 't'.repeat(30)]]); return { get: async k => m.get(k), store: async (k, v) => void m.set(k, v), delete: async k => void m.delete(k) }; };
const context = () => ({ secrets: secretStore(), workspaceState: memento(), globalState: memento(), globalStorageUri: { fsPath: fs.mkdtempSync(path.join(storage, 's-')) }, extensionPath: path.resolve(import.meta.dirname, '..') });

/** As much of ChatViewProvider as the service uses. */
function makeView() {
	const store = new SessionStore();
	const view = {
		store, status: [], dispatched: [], prompts: [], paused: new Set(), sink: undefined,
		get last() { return this.status.at(-1); },
		setLocalActivityHandler(h) { this.activity = h; },
		attachRemoteSink(sink) { this.sink = sink; },
		detachRemoteSink() { this.sink = undefined; },
		setPairingHandler(h) { this.pair = h; },
		setDevicesHandler(h) { this.devices = h; },
		setRemoteStatus(enabled, connected, idle, detail) { this.status.push({ enabled, connected, ...(idle ? { idle } : {}), ...detail }); },
		postToSink(_id, message) { this.sink?.post(message); },
		getSessionStore: () => store,
		pendingPromptIds() { return this.prompts; },
		isQueuePaused(id) { return this.paused.has(id); },
		dispatchRemoteMessage(message) {
			this.dispatched.push(message);
			if (message.type === 'sync') {
				const id = store.getActiveId();
				this.sink.post({ type: 'transcript', sessionId: id, ...store.windowedMessages(id) });
			}
		},
	};
	return view;
}

async function freePort() {
	const s = net.createServer().listen(0, '127.0.0.1');
	await new Promise(r => s.once('listening', r));
	const { port } = s.address();
	await new Promise(r => s.close(r));
	return port;
}

/** Pairs a phone with the running service, as the app does, and connects it. */
async function pairPhone(view, port) {
	const { url } = await view.pair();
	const link = new URL(url);
	const room = decodeURIComponent(link.pathname.split('/')[2]);
	const ps = phoneCrypto.b32decode(link.hash.slice(1));
	const claim = await phoneCrypto.makeClaim(ps, 'Test phone');
	const res = await fetch(`http://127.0.0.1:${port}/pair/claim?room=${encodeURIComponent(room)}`, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ code: await phoneCrypto.deriveCode(ps), name: 'Test phone', pub: claim.pub, mac: claim.mac }),
	});
	assert.equal(res.status, 200);
	const { deviceId, token } = await res.json();
	const got = new EventEmitter();
	const messages = [];
	let keys;
	let n = 0;
	const stream = Date.now();
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`);
	await new Promise(r => ws.addEventListener('open', r));
	let chain = Promise.resolve();
	ws.addEventListener('message', event => {
		const f = JSON.parse(event.data);
		if (f.t !== 'm') { return; }
		chain = chain.then(async () => {
			if (f.p.e === 0 && !keys) {
				keys = await phoneCrypto.completeHandshake({ ps, privateKey: claim.privateKey, phonePub: claim.phonePub, deviceId, hk: f.p.hk, hm: f.p.hm });
				got.emit('ready');
			} else if (f.p.e === 1 && keys) {
				messages.push((await phoneCrypto.open(keys.h2c, { deviceId, dir: 'h2c' }, f.p)).message);
			}
		});
	});
	ws.send(JSON.stringify({ v: 1, t: 'c', seq: 1, p: { c: 'hello', role: 'client' } }));
	if (!keys) { await new Promise(r => got.once('ready', r)); }
	return {
		deviceId, messages, ws,
		of: type => messages.filter(m => m.type === type),
		send: async message => ws.send(JSON.stringify({ v: 1, t: 'm', seq: 2, p: await phoneCrypto.seal(keys.c2h, { deviceId, dir: 'c2h', s: stream, n: n++ }, message) })),
	};
}

const port = await freePort();
Object.assign(settings, {
	'stormcoder.remote.enabled': true, 'stormcoder.remote.relayMode': 'local', 'stormcoder.remote.localPort': port,
	'stormcoder.remote.tunnelHostname': 'remote.example.com', 'stormcoder.remote.cloudflaredPath': process.execPath,
});

// ---- Settings is told the truth ------------------------------------------------------------------
{
	tunnelPlan = 'fail';
	const view = makeView();
	const service = new RemoteService(context(), view);
	await until('the tunnel to fail', () => view.last?.tunnel === 'down' && view.last.connected);
	assert.match(view.last.reason, /This network blocks Cloudflare Tunnel/, 'why, in plain words');
	assert.equal(view.last.temporaryAddress, false, 'a named tunnel keeps its address');
	assert.equal(said.length, 1, `one notification, not one per try: ${said}`);
	await assert.rejects(view.pair(), /cannot reach this computer yet.*blocks Cloudflare Tunnel/, 'pairing says the same instead of showing a dead code');
	// It is tried again without anyone asking.
	tunnelPlan = 'up';
	const tries = tunnels.length;
	await until('another try', () => tunnels.length > tries, 5000);
	await until('the tunnel to be up', () => view.last.tunnel === 'up');
	assert.equal(view.last.connected, true);

	// It dies: the old address is not handed out, pairing waits for the next one.
	tunnelPlan = 'up';
	tunnels.at(-1).die();
	assert.equal(view.last.tunnel, 'starting');
	const pairing = view.pair();
	assert.equal(await Promise.race([pairing.then(() => 'answered'), sleep(300).then(() => 'waiting')]), 'waiting');
	assert.match((await pairing).url, /^https:\/\/remote\.example\.com\/p\//);
	assert.equal(tunnels.at(-1).stopped, false);

	// Off means off: the old connection's last words do not switch it back on.
	set('enabled', false);
	await sleep(200);
	assert.deepEqual(view.last, { enabled: false, connected: false });
	assert.equal(service.status(), 'disabled');
	assert.equal(tunnels.at(-1).stopped, true);

	// A changed relay address takes effect at once; one that cannot be dialled is explained.
	said.length = 0;
	set('enabled', true);
	await until('the connection', () => view.last.connected);
	settings['stormcoder.remote.relayMode'] = 'auto';
	set('relayUrl', 'openvs-relay.me.workers.dev');
	await until('the reason', () => /must start with https:\/\//.test(view.last.reason ?? ''));
	assert.equal(tunnels.at(-1).stopped, true, 'the local relay is no longer used');
	assert.equal(view.last.connected, false);
	for (let i = 0; i < 5; i++) { view.activity(); }
	await sleep(50);
	assert.deepEqual(said.filter(s => /https:\/\//.test(s)).length, 1, 'said once, however much the window is used');
	assert.ok(!said.some(s => /VS Code/.test(s)));
	set('relayUrl', '');
	settings['stormcoder.remote.relayMode'] = 'local';
	service.dispose();
	await sleep(100);
}

// ---- A start that cannot work --------------------------------------------------------------------
{
	said.length = 0;
	const blocker = net.createServer().listen(port, '127.0.0.1');
	await new Promise(r => blocker.once('listening', r));
	const view = makeView();
	const service = new RemoteService(context(), view);
	await until('the reason', () => view.last?.reason);
	assert.match(view.last.reason, new RegExp(`Port ${port} on this computer is used by another program.*localPort`));
	assert.equal(view.last.enabled, true, 'the switch still shows what the setting says');
	for (let i = 0; i < 5; i++) { view.activity(); await sleep(20); }
	assert.equal(said.length, 1, said.join('\n'));
	service.dispose();
	await new Promise(r => blocker.close(r));

	said.length = 0;
	vscode.workspace.workspaceFolders = vscode.workspace.projectFolders = undefined;
	const bare = makeView();
	const without = new RemoteService(context(), bare);
	await until('the reason', () => bare.last?.reason);
	for (let i = 0; i < 5; i++) { bare.activity(); }
	await sleep(50);
	assert.match(bare.last.reason, /Open a project folder first/);
	assert.equal(said.length, 1);
	without.dispose();
	vscode.workspace.workspaceFolders = vscode.workspace.projectFolders = folder;
}

// ---- What a phone is told ------------------------------------------------------------------------
{
	const ctx = context();
	const view = makeView();
	const chatId = view.store.getActiveId();
	let service = new RemoteService(ctx, view);
	await until('the connection', () => view.last?.connected && view.last.tunnel === 'up');
	const phone = await pairPhone(view, port);
	const id = 'message-0001';

	// Confirmed once, acted on once.
	await phone.send({ type: 'send', sessionId: chatId, text: 'deploy', cid: id });
	await until('the confirmation', () => phone.of('ack').length === 1);
	assert.deepEqual(phone.of('ack')[0], { type: 'ack', id, applied: true });
	assert.deepEqual(view.dispatched, [{ type: 'send', sessionId: chatId, text: 'deploy' }], 'the id stays between the phone and the service');
	await phone.send({ type: 'send', sessionId: chatId, text: 'deploy', cid: id });
	await until('the second confirmation', () => phone.of('ack').length === 2);
	assert.equal(view.dispatched.length, 1);

	// An answer to a prompt says whether it was the one that counted.
	view.prompts = ['p1'];
	await phone.send({ type: 'promptResponse', promptId: 'p1', response: { approved: true }, cid: 'answer-to-p1' });
	await phone.send({ type: 'promptResponse', promptId: 'p0', response: { approved: true }, cid: 'answer-to-p0' });
	await until('both', () => phone.of('ack').length === 4);
	assert.deepEqual(phone.of('ack').slice(2).map(a => [a.id, a.applied]), [['answer-to-p1', true], ['answer-to-p0', false]]);

	// Catching up: what arrived, what did not, which prompts still wait, and what the run did.
	const run = m => view.sink.post({ sessionId: chatId, runId: 'r1', ...m });
	view.store.appendMessage(chatId, { role: 'user', content: 'deploy' });
	run({ type: 'runStart', mode: 'agent' });
	run({ type: 'toolStart', id: 't1', name: 'run_command', args: { command: 'deploy --token=abcdefgh12345678' } });
	run({ type: 'toolEnd', id: 't1', name: 'run_command', result: 'ok' });
	run({ type: 'error', message: 'Provider quota exceeded' });
	run({ type: 'checkpoint', checkpointRunId: 'r1', files: ['a.ts'] });
	run({ type: 'done' });
	await phone.send({ type: 'sync', sessionId: chatId, protocol: 2, unacked: [id, 'never-arrived-1', '../bad id'] });
	await until('the catch-up', () => phone.of('transcript').length >= 1 && phone.of('remoteState').length === 1);
	assert.deepEqual(phone.of('remoteState')[0], { type: 'remoteState', protocol: 2, prompts: ['p1'], received: [{ id, applied: true }], missing: ['never-arrived-1'] });
	const { activity } = phone.of('transcript').at(-1);
	assert.deepEqual(activity.entries.map(e => [e.at, e.kind, e.name ?? e.text, e.status]), [[1, 'tool', 'run_command', 'done'], [1, 'error', 'Provider quota exceeded', undefined]]);
	assert.deepEqual([activity.running, activity.undo], [false, { runId: 'r1', files: ['a.ts'] }]);
	assert.ok(!JSON.stringify(activity).includes('abcdefgh12345678'), 'the log holds what was sent, which is scrubbed');

	// An older copy of the app is told so, once; this one is not.
	assert.equal(phone.of('info').length, 0);
	await phone.send({ type: 'ready' });
	await phone.send({ type: 'ready' });
	await until('both', () => phone.of('remoteState').length === 3);
	assert.equal(phone.of('info').length, 1);
	assert.match(phone.of('info')[0].message, /older copy of the Stormcoder app.*Reload the page/);

	// The desktop restarts: it still knows which messages it has taken.
	service.dispose();
	await sleep(100);
	const again = makeView();
	service = new RemoteService(ctx, again);
	await until('the connection', () => again.last?.connected && again.last.tunnel === 'up');
	assert.deepEqual(service.received.answer(phone.deviceId, [id, 'never-arrived-1']), { received: [{ id, applied: true }], missing: ['never-arrived-1'] });

	// Idle: a phone in use counts, and so does a run; a forgotten connection still ends, and says so.
	const hours = n => Date.now() - n * 3_600_000;
	service.lastHostActivityAt = hours(13);
	service.lastPhoneActivityAt = hours(1);
	await service.runSweep();
	assert.equal(again.last.connected, true, 'the phone was used an hour ago');
	service.lastPhoneActivityAt = hours(13);
	again.store.beginRun(again.store.getActiveId(), 'agent');
	await service.runSweep();
	assert.equal(again.last.connected, true, 'an agent is working');
	again.store.endRun(again.store.getActiveId());
	await service.runSweep();
	await sleep(200);
	assert.deepEqual(again.last, { enabled: true, connected: false, idle: true }, 'paused, and it stays shown as paused');
	again.activity();
	await until('the connection to come back', () => again.last.connected);
	service.dispose();
}

fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log('test-remote-service: all assertions passed');
process.exit(0);
