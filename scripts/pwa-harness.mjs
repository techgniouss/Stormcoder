/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Runs the real phone app (openvs-relay/pwa/app.js) without a browser: a small DOM stand-in, the
// desktop's real encryption (HostE2E) and its real record of received messages behind a scripted
// WebSocket, which can go dead without saying so, refuse to open, or lose the desktop. Used by
// test-pwa-app.mjs. Layout, touch and the real network are test/remote-e2e.mjs's job.
import { HostE2E } from '../out/remote/e2e.js';
import { ReceivedMessages } from '../out/remote/received.js';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Polls until `fn` is truthy. */
export async function until(what, fn, timeout = 4000) {
	const end = Date.now() + timeout;
	for (;;) {
		const value = fn();
		if (value) { return value; }
		if (Date.now() > end) { throw new Error(`timed out waiting for ${what}`); }
		await sleep(10);
	}
}

/** One element: as much of the DOM as the phone app uses. */
class Node_ {
	constructor(tag) {
		this.tagName = String(tag).toUpperCase();
		this.childNodes = [];
		this.attributes = {};
		this.listeners = {};
		this.parentNode = null;
		this.style = {};
		this.dataset = {};
		this.hidden = false;
		this.value = '';
		this.own = '';
		this.scrollHeight = 0;
		this.scrollTop = 0;
		this.clientHeight = 0;
		const names = new Set();
		this.classList = {
			add: (...n) => n.forEach(x => names.add(x)),
			remove: (...n) => n.forEach(x => names.delete(x)),
			contains: n => names.has(n),
			toggle: (n, force) => { const on = force === undefined ? !names.has(n) : !!force; if (on) { names.add(n); } else { names.delete(n); } return on; },
			names,
		};
	}
	get children() { return this.childNodes.filter(n => n.tagName !== '#TEXT'); }
	get firstChild() { return this.childNodes[0] || null; }
	get lastChild() { return this.childNodes.at(-1) || null; }
	get options() { return this.all(n => n.tagName === 'OPTION'); }
	set className(v) { this.classList.names.clear(); String(v).split(/\s+/).filter(Boolean).forEach(x => this.classList.names.add(x)); }
	get className() { return [...this.classList.names].join(' '); }
	set textContent(v) { this.childNodes = []; this.own = String(v); }
	get textContent() { return this.own + this.childNodes.map(c => c.textContent).join(''); }
	remove() { this.parentNode?.removeChild(this); }
	removeChild(n) { const i = this.childNodes.indexOf(n); if (i >= 0) { this.childNodes.splice(i, 1); } n.parentNode = null; return n; }
	appendChild(n) { n.remove(); this.childNodes.push(n); n.parentNode = this; return n; }
	insertBefore(n, ref) { n.remove(); const i = this.childNodes.indexOf(ref); this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n); n.parentNode = this; return n; }
	append(...nodes) { nodes.forEach(x => this.appendChild(typeof x === 'string' ? text(x) : x)); }
	prepend(...nodes) { nodes.reverse().forEach(x => this.insertBefore(x, this.childNodes[0])); }
	replaceChildren(...nodes) { this.childNodes.forEach(c => { c.parentNode = null; }); this.childNodes = []; this.own = ''; this.append(...nodes); }
	setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'value') { this.value = String(v); } }
	getAttribute(k) { return this.attributes[k] ?? null; }
	addEventListener(t, h) { (this.listeners[t] ||= []).push(h); }
	dispatchEvent(e) { (this.listeners[e.type] || []).forEach(h => h(e)); }
	fire(t, e = {}) { (this.listeners[t] || []).forEach(h => h({ preventDefault() {}, stopPropagation() {}, target: this, ...e })); }
	all(match, out = []) { for (const c of this.childNodes) { if (match(c)) { out.push(c); } c.all(match, out); } return out; }
	/** Only what the app asks for: a tag or a class, with or without `:scope >`. */
	querySelectorAll(sel) {
		const s = sel.replace(':scope > ', '');
		return this.all(s.startsWith('.') ? n => n.classList.contains(s.slice(1)) : n => n.tagName === s.toUpperCase());
	}
	querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
	focus() { globalThis.document.activeElement = this; }
	scrollIntoView() {}
	setSelectionRange() {}
}
const text = t => Object.assign(new Node_('#text'), { own: String(t) });

/** Puts the page's globals in place. `href` is the address the app is opened at. */
function installPage(href, storage, native) {
	const ids = {};
	const doc = Object.assign(new Node_('document'), {
		getElementById: id => ids[id] ||= Object.assign(new Node_(id === 'composer' ? 'textarea' : 'div'), {
			id, hidden: ['infoPanel', 'historyPanel', 'slashMenu', 'standby', 'linkNote', 'linkNoteBtn', 'queueChips', 'contextChip'].includes(id),
		}),
		createElement: t => new Node_(t),
		createElementNS: (_ns, t) => new Node_(t),
		createTextNode: text,
		body: new Node_('body'),
		visibilityState: 'visible',
		activeElement: null,
	});
	const win = new Node_('window');
	const url = new URL(href);
	/** Web Locks with `steal`, shared by every page of one browser. */
	const locks = { request: (name, _options, _run) => new Promise((_ok, fail) => { storage.locks.get(name)?.(new Error('stolen')); storage.locks.set(name, fail); }) };
	Object.assign(globalThis, {
		HTMLElement: Node_, document: doc, window: globalThis, innerHeight: 800,
		addEventListener: (t, h) => win.addEventListener(t, h),
		matchMedia: () => ({ matches: false }),
		requestAnimationFrame: f => setTimeout(f, 0),
		location: { origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash, reload() { storage.reloads = (storage.reloads || 0) + 1; } },
		history: { replaceState() {} },
		localStorage: { getItem: k => storage.local.get(k) ?? null, setItem: (k, v) => void storage.local.set(k, String(v)), removeItem: k => void storage.local.delete(k) },
		StormcoderNative: native,
	});
	Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130', language: 'en', locks }, configurable: true });
	return { ids, doc, win };
}

let copies = 0;

/**
 * Opens the phone app, paired with a scripted desktop.
 * @param {{ origin?: string, native?: object, old?: boolean }} [options] `old`: a desktop from before
 *   messages were confirmed
 */
export async function openPhone({ origin = 'https://relay.example', native, old = false } = {}) {
	const keys = new Map();
	const e2e = new HostE2E(
		{ get: async k => keys.get(k), store: async (k, v) => void keys.set(k, v), delete: async k => void keys.delete(k) },
		{ get: k => keys.get(k), update: async (k, v) => void keys.set(k, v) });
	const received = new ReceivedMessages({ get: k => keys.get(k), update: (k, v) => void keys.set(k, v) });
	const pairing = await e2e.completePairing(e2e.beginPairing());
	const storage = { local: new Map(), locks: new Map() };
	const page = installPage(native ? 'http://localhost/' : `${origin}/p/ROOM#${pairing.secret}`, storage, native);
	/** What the desktop acted on, in order, without the envelope fields. */
	const got = [];
	const claims = [];
	const state = {
		online: true,      // the desktop is connected to the relay
		dead: false,       // the socket looks open and carries nothing, either way
		refuse: false,     // new connections fail
		mute: false,       // the desktop gets messages but its answers are lost
		sockets: [], ws: undefined, prompts: [], pings: 0,
		/** What the desktop answers a catch-up with: its chats, their messages and what their last run did. */
		sessions: [], transcripts: {}, activity: {},
	};
	let chain = Promise.resolve();
	const reply = async message => { if (!state.online || state.dead || state.mute) { return; } for (const p of await e2e.sealForAll(message)) { state.ws.frame({ v: 1, t: 'm', seq: 1, p }); } };
	/** The part of RemoteService a phone talks to. */
	const take = async p => {
		const opened = await e2e.openFrom(p);
		if (!opened) { return; }
		const { cid, unacked, protocol, ...message } = opened.message;
		if (!old && (message.type === 'ready' || message.type === 'sync')) {
			await reply({ type: 'remoteState', protocol: 2, prompts: state.prompts, ...received.answer('d', unacked) });
		}
		if (!old && cid) {
			const earlier = received.find('d', cid);
			const applied = earlier ? earlier.applied : message.type !== 'promptResponse' || state.prompts.includes(message.promptId);
			if (!earlier) { received.add('d', cid, applied); }
			await reply({ type: 'ack', id: cid, applied });
			if (earlier) { return; }
		}
		got.push({ ...message, ...(protocol ? { protocol } : {}) });
		if (message.type === 'promptResponse') { state.prompts = state.prompts.filter(id => id !== message.promptId); }
		if (message.type === 'ready' || message.type === 'sync') {
			if (message.type === 'ready') { await reply({ type: 'config', providers: [{ id: 'openai', label: 'OpenAI', model: 'gpt', suggestedModels: ['gpt'], supportsTools: true }], selectedProvider: 'openai' }); }
			if (state.sessions.length) {
				await reply({ type: 'sessions', sessions: state.sessions, activeSessionId: state.sessions[0].id });
				const id = message.sessionId || state.sessions[0].id;
				const messages = state.transcripts[id] || [];
				await reply({ type: 'transcript', sessionId: id, messages, from: 0, total: messages.length, activity: state.activity[id] });
			}
		}
	};
	class Socket {
		static OPEN = 1;
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			this.listeners = {};
			state.sockets.push(this);
			state.ws = this;
			setTimeout(() => {
				if (state.hang) { return; }
				if (state.refuse) { this.readyState = 3; this.emit('close', { code: 1006 }); return; }
				state.dead = false;
				this.readyState = 1;
				this.emit('open', {});
			}, 3);
		}
		addEventListener(t, h) { (this.listeners[t] ||= []).push(h); }
		emit(t, e) { (this.listeners[t] || []).forEach(h => h(e)); }
		frame(envelope) { this.emit('message', { data: JSON.stringify(envelope) }); }
		control(p) { this.frame({ v: 1, t: 'c', seq: 0, p }); }
		send(raw) {
			if (state.dead) { return; }
			const f = JSON.parse(raw);
			if (f.t === 'c') {
				if (f.p.c === 'hello') { this.control({ c: 'welcome', lastSeq: 0, hostOnline: state.online }); }
				if (f.p.c === 'ping') { state.pings++; this.control({ c: 'pong' }); }
				return;
			}
			if (state.online) { chain = chain.then(() => take(f.p)); }
		}
		close(code = 1000) {
			this.readyState = 2;
			if (state.dead) { return; } // the closing handshake never completes on a dead link
			this.readyState = 3;
			this.emit('close', { code });
		}
	}
	globalThis.WebSocket = Socket;
	let device = '';
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options.body);
		claims.push(String(url));
		device = `dev-${Math.random()}`;
		await e2e.acceptDevice(device, body.name, body.pub, body.mac);
		return { ok: true, json: async () => ({ deviceId: device, token: 'tok' }) };
	};
	const load = () => import(`../openvs-relay/pwa/app.js?copy=${++copies}`);
	await load();
	if (native) {
		native.next = `${origin}/p/ROOM#${pairing.secret}`;
		page.ids.scanBtn.fire('click');
	}
	await until('the app to connect', () => state.ws?.readyState === 1);
	await sleep(10);
	state.ws.frame({ v: 1, t: 'm', seq: 1, p: e2e.handshakeFor(device) });
	await until('the app to ask for its chats', () => got.some(m => m.type === 'ready'));
	/** The desktop says something of its own accord. */
	const host = async message => { await reply(message); await sleep(15); };
	return {
		...page, got, claims, state, host, storage, load,
		sent: type => got.filter(m => m.type === type),
		messages: () => page.ids.messages.textContent,
		chips: () => page.ids.queueChips.textContent,
		status: () => page.ids.status.textContent,
		cards: name => page.ids.messages.querySelectorAll(`.${name}`),
		type(value) { page.ids.composer.value = value; page.ids.sendBtn.fire('click'); },
		/** The desktop closes its app, or opens it again. */
		desktop(online) { state.online = online; state.ws.control({ c: 'hostStatus', online }); },
		/** The connection breaks in a way the phone is told about. */
		drop() { state.ws.readyState = 3; state.ws.emit('close', { code: 1006 }); },
		/** The phone is unlocked, or the app is brought to the front. */
		wake() { page.doc.dispatchEvent({ type: 'visibilitychange' }); },
	};
}

/** One chat as the desktop lists it. */
export const chat = (over = {}) => ({ id: 's1', title: 'Chat', streaming: false, queue: [], todos: [], mode: 'agent', steerable: true, ...over });
