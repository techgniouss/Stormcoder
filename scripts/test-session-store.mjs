/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for the host-side session store in src/session/. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-session-store.mjs
//
// src/session/ imports nothing from `vscode` (that is the whole point of Phase 1a — the host
// is meant to own live chat sessions independently of the extension API), so unlike
// test-tools.mjs this needs no Module._load stub: the compiled modules are imported directly,
// and a plain in-memory object stands in for vscode.Memento.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from '../out/session/store.js';
import { HISTORY_LIMIT, archiveSession, mergeHistory } from '../out/session/history.js';
import {
	MAX_PERSISTED_IMAGE_BYTES,
	adoptLegacyState,
	loadState,
	messagesForState,
	persistedSession,
	restoredSession,
} from '../out/session/persistence.js';
import { ChatFiles } from '../out/session/chatFiles.js';
import { boundEvents, clipArgs, clipResult } from '../out/session/events.js';

/** Entries without the ids the store gives them (random, and only ever compared with each other). */
const bare = messages => messages.map(({ id, ...rest }) => { assert.ok(id, 'every stored entry has an id'); return rest; });

/** A chat folder that is removed at the end. */
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-chats-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
let folders = 0;
const newFolder = () => path.join(folder, String(folders++));
const chatsOf = store => ({ sessions: store.getSessions(), activeSessionId: store.getActiveId(), history: store.getHistory() });

/** A deterministic {@link SessionDeps}: ids count up from 'id0', the clock only moves when told. */
function makeDeps() {
	let time = 1_000_000;
	let counter = 0;
	return {
		now: () => time,
		newId: () => `id${counter++}`,
		tick: (ms = 1) => { time += ms; },
	};
}

/** An in-memory object satisfying the real `SessionMemento` interface. */
function makeMemento() {
	const data = new Map();
	return {
		get: (key, defaultValue) => (data.has(key) ? data.get(key) : defaultValue),
		update: (key, value) => { data.set(key, value); return Promise.resolve(); },
	};
}

/** A same-size-ish base64 payload, without pulling in a real image. */
function fakeImage(bytes) {
	return { mimeType: 'image/png', data: 'x'.repeat(bytes) };
}

// 1. Chat tab lifecycle: create, switch, close (archiving into history), clear (fresh id in
// place), restore (reopening an archived conversation as a live tab).
{
	const deps = makeDeps();
	const store = new SessionStore(deps);
	const first = store.getActive();
	assert.deepStrictEqual(first, {
		id: 'id0', title: '', messages: [], streaming: false, pending: null, queue: [], todos: [], mode: 'ask',
	}, 'a fresh store starts with exactly one live, empty, active session');

	const second = store.createSession(true, 'agent');
	assert.deepStrictEqual(
		{ sessionIds: store.getSessions().map(s => s.id), activeId: store.getActiveId(), second },
		{
			sessionIds: ['id0', 'id1'],
			activeId: 'id1',
			second: { id: 'id1', title: '', messages: [], streaming: false, pending: null, queue: [], todos: [], mode: 'agent' },
		},
	);

	assert.deepStrictEqual(store.switchSession(first.id), { activeChanged: true });
	assert.strictEqual(store.getActiveId(), first.id);
	// A no-op switch, whether the target is already active or unknown, reports no change.
	assert.deepStrictEqual(store.switchSession(first.id), { activeChanged: false });
	assert.deepStrictEqual(store.switchSession('does-not-exist'), { activeChanged: false });

	store.appendMessage(second.id, { role: 'user', content: 'hello world' });
	// Closing a background tab (not the active one) archives it and leaves the active tab alone.
	const closeResult = store.closeSession(second.id);
	assert.deepStrictEqual(
		{
			closeResult,
			sessionIds: store.getSessions().map(s => s.id),
			history: store.getHistory().map(h => ({ ...h, messages: bare(h.messages) })),
		},
		{
			closeResult: { abortSessionId: undefined, activeChanged: false },
			sessionIds: ['id0'],
			history: [{ id: 'id1', title: 'hello world', messages: [{ role: 'user', content: 'hello world' }], savedAt: 1_000_000 }],
		},
	);

	// clearSession mints a fresh id in place rather than replacing the session object.
	const clearResult = store.clearSession(first.id);
	assert.deepStrictEqual(clearResult, { abortSessionId: undefined, newId: 'id2' });
	assert.deepStrictEqual(store.getActive(), {
		id: 'id2', title: '', messages: [], streaming: false, pending: null, queue: [], todos: [],
		compactSummary: undefined, compactedUpTo: 0, mode: 'ask',
	}, 'the cleared session keeps its place but gets a fresh id and empty transcript');
	assert.strictEqual(store.getHistory().length, 1, 'clearing a session with no messages archives nothing new');

	// restoreSession reopens the archived conversation as a live tab and activates it.
	const restored = store.restoreSession('id1', 'plan');
	assert.deepStrictEqual(
		{ restored: { ...restored, messages: bare(restored.messages) }, historyIds: store.getHistory().map(h => h.id), activeId: store.getActiveId() },
		{
			restored: { id: 'id1', title: 'hello world', messages: [{ role: 'user', content: 'hello world' }], streaming: false, pending: null, queue: [], todos: [], mode: 'plan' },
			historyIds: [],
			activeId: 'id1',
		},
	);
	assert.strictEqual(store.restoreSession('not-in-history'), undefined);
}

// 2. Closing the only remaining tab does not leave the store with zero sessions — a fresh one
// takes its place, and becomes active.
{
	const store = new SessionStore(makeDeps());
	const onlyId = store.getSessions()[0].id;
	const closeResult = store.closeSession(onlyId);
	assert.deepStrictEqual(closeResult, { abortSessionId: undefined, activeChanged: true, createdSessionId: 'id1' });
	assert.deepStrictEqual(store.getSessions().map(s => s.id), ['id1']);
	assert.strictEqual(store.getActiveId(), 'id1');
}

// 3. Closing a session with a run in progress reports which session needs its run aborted —
// the store has no messaging channel of its own to do that itself.
{
	const store = new SessionStore(makeDeps());
	const session = store.getActive();
	store.beginRun(session.id, 'agent');
	assert.strictEqual(store.getActive().streaming, true);
	const closeResult = store.closeSession(session.id);
	assert.deepStrictEqual(closeResult, { abortSessionId: session.id, activeChanged: true, createdSessionId: 'id2' });
}

// 4. archiveSession skips a session whose transcript is only UI notices, and otherwise
// derives a fallback title from the first non-notice user message, sliced to 28 characters
// with no ellipsis (the session's own `title`, when set, always wins — see scenario 1, where
// `appendMessage`'s title derivation already produced one).
{
	const deps = makeDeps();
	const noticesOnly = {
		id: 'n1', title: '', mode: 'ask', streaming: false, pending: null, queue: [], todos: [],
		messages: [{ role: 'assistant', content: 'a notice', kind: 'info' }],
	};
	assert.deepStrictEqual(archiveSession([], noticesOnly, deps), [], 'a notices-only session archives nothing');

	const untitled = {
		id: 'u1', title: '', mode: 'ask', streaming: false, pending: null, queue: [], todos: [],
		messages: [
			{ role: 'assistant', content: 'a notice', kind: 'info' },
			{ role: 'user', content: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' },
		],
	};
	assert.deepStrictEqual(archiveSession([], untitled, deps), [{
		id: 'u1',
		title: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ01', // first 28 chars, no ellipsis
		messages: untitled.messages,
		savedAt: 1_000_000,
	}]);
}

// 5. mergeHistory keeps the newest copy of each conversation id and trims to HISTORY_LIMIT.
{
	const current = [
		{ id: 'a', title: 'A', messages: [], savedAt: 100 },
		{ id: 'b', title: 'B', messages: [], savedAt: 50 },
	];
	const incoming = [
		{ id: 'a', title: 'A2', messages: [], savedAt: 200 }, // newer copy of 'a' wins
		{ id: 'c', title: 'C', messages: [], savedAt: 10 },
	];
	assert.deepStrictEqual(mergeHistory(current, incoming), [
		{ id: 'a', title: 'A2', messages: [], savedAt: 200 },
		{ id: 'b', title: 'B', messages: [], savedAt: 50 },
		{ id: 'c', title: 'C', messages: [], savedAt: 10 },
	]);

	const many = Array.from({ length: HISTORY_LIMIT + 10 }, (_, i) => ({ id: `h${i}`, title: `H${i}`, messages: [], savedAt: i }));
	const trimmed = mergeHistory([], many);
	assert.strictEqual(trimmed.length, HISTORY_LIMIT);
	assert.deepStrictEqual(trimmed.map(h => h.id), Array.from({ length: HISTORY_LIMIT }, (_, i) => `h${HISTORY_LIMIT + 9 - i}`),
		'the newest (by savedAt) survive the trim, newest first');
	const pinned = mergeHistory([], many.map(h => h.id === 'h0' ? { ...h, pinned: true } : h));
	assert.deepStrictEqual([pinned.length, pinned.at(-1).id], [HISTORY_LIMIT + 1, 'h0'], 'a pinned one is kept however old, and takes no room');
}

// 6/7. sendableMessages filters notices and empty assistant turns, slices at compactedUpTo,
// and prepends the compaction summary — and applyCompaction's arithmetic is exercised in
// both branches: no prior summary (the +1 for the untouched leading turn) and with one
// (the old summary turn is itself what the new response supersedes, so +0).
{
	const store = new SessionStore(makeDeps());
	const s = store.getActive();
	store.appendMessage(s.id, { role: 'user', content: 'first' });
	store.appendMessage(s.id, { role: 'assistant', content: 'reply' });
	store.appendMessage(s.id, { role: 'assistant', content: '', kind: 'info' }); // a UI notice
	store.appendMessage(s.id, { role: 'assistant', content: '' }); // never-streamed placeholder
	store.appendMessage(s.id, { role: 'user', content: 'second' });
	assert.deepStrictEqual(store.sendableMessages(s.id), [
		{ role: 'user', content: 'first' },
		{ role: 'assistant', content: 'reply' },
		{ role: 'user', content: 'second' },
	]);

	// First compaction: no prior summary, so compactedUpTo advances by replaced(2) + 1.
	store.applyCompaction(s.id, 'summary text', 2);
	assert.deepStrictEqual(
		{ compactedUpTo: store.getSession(s.id).compactedUpTo, compactSummary: store.getSession(s.id).compactSummary, sendable: store.sendableMessages(s.id) },
		{ compactedUpTo: 3, compactSummary: 'summary text', sendable: [{ role: 'user', content: 'summary text' }] },
	);

	// Second compaction: a prior summary exists, so compactedUpTo advances by replaced(1) + 0.
	store.appendMessage(s.id, { role: 'assistant', content: 'third reply' });
	store.applyCompaction(s.id, 'summary text 2', 1);
	assert.deepStrictEqual(
		{ compactedUpTo: store.getSession(s.id).compactedUpTo, compactSummary: store.getSession(s.id).compactSummary, sendable: store.sendableMessages(s.id) },
		{ compactedUpTo: 4, compactSummary: 'summary text 2', sendable: [{ role: 'user', content: 'summary text 2' }] },
	);
}

// 8. Persistence round-trip through the chat files: one file per chat, only what changed is
// written, and a closed chat's messages leave memory once they are on disk.
{
	const dir = newFolder();
	const files = new ChatFiles(dir, line => assert.fail(line));
	const store = new SessionStore(makeDeps());
	const s = store.getActive();
	store.appendMessage(s.id, { role: 'user', content: 'hi' });
	store.enqueue(s.id, 'queued follow-up');
	store.applyCompaction(s.id, 'a summary', 0);
	const other = store.createSession(false, 'agent');
	store.appendMessage(other.id, { role: 'user', content: 'other chat', attachments: [{ label: 'log', content: 'text' }] });
	files.save(chatsOf(store));
	const stamp = id => fs.statSync(path.join(dir, `chat-${id}.json`)).mtimeMs;
	const before = stamp(s.id);
	await new Promise(r => setTimeout(r, 20));
	store.appendMessage(other.id, { role: 'assistant', content: 'answer' });
	files.save(chatsOf(store));
	assert.equal(stamp(s.id), before, 'a chat that did not change is not written again');

	const back = new ChatFiles(dir, line => assert.fail(line)).load();
	assert.deepStrictEqual(back.sessions.map(x => [x.id, x.title, x.queue, x.compactSummary, x.compactedUpTo, x.mode]), [
		[s.id, 'hi', ['queued follow-up'], 'a summary', 1, 'ask'], [other.id, 'other chat', [], undefined, undefined, 'agent'],
	]);
	assert.deepStrictEqual(back.sessions[1].messages, store.getSession(other.id).messages);
	assert.equal(back.activeSessionId, s.id);

	// Closing: History holds the list entry; the conversation is read back when it is reopened.
	store.setHistoryLoader(id => files.readClosed(id));
	store.setSessionConfig(other.id, 'agent', 'anthropic', 'claude');
	store.setWorktree(other.id, { path: '/w/t', branch: 'b' });
	store.closeSession(other.id);
	files.save(chatsOf(store));
	assert.deepStrictEqual([store.getHistory()[0].messages, store.getHistory()[0].count], [undefined, 2]);
	const reopened = store.restoreSession(other.id, 'agent');
	assert.deepStrictEqual(reopened.messages.map(m => m.content), ['other chat', 'answer']);
	assert.deepStrictEqual([reopened.worktree, reopened.provider, reopened.model], [{ path: '/w/t', branch: 'b' }, 'anthropic', 'claude'], 'with what it needs to go on as it was');
	files.save(chatsOf(store));
	store.closeSession(other.id);
	files.save(chatsOf(store));
	store.deleteHistory(other.id);
	files.save(chatsOf(store));
	assert.ok(!fs.existsSync(path.join(dir, `chat-${other.id}.json`)), 'deleting a chat deletes its file');
}

// 8b. A chat file another program holds is listed and left alone; a damaged one is set aside; an id
// from a client cannot name a file of its choosing; a failed save leaves the list as it was.
{
	const dir = newFolder();
	const store = new SessionStore(makeDeps());
	const one = store.getActive();
	store.appendMessage(one.id, { role: 'user', content: 'keep me' });
	const odd = store.seedSession('../../evil/ID', 'ask');
	store.appendMessage(odd.id, { role: 'user', content: 'odd id' });
	new ChatFiles(dir, line => assert.fail(line)).save(chatsOf(store));
	assert.equal(fs.readdirSync(dir).length, 3, 'both chats and the index are in the folder');
	const file = path.join(dir, `chat-${one.id}.json`);
	const onDisk = fs.readFileSync(file, 'utf8');
	let locked = true;
	const ops = { renameSync: fs.renameSync, readFileSync: (f, enc) => { if (locked && f === file) { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } return fs.readFileSync(f, enc); } };
	const lines = [];
	const files = new ChatFiles(dir, line => lines.push(line), ops);
	const found = files.load();
	assert.deepStrictEqual([found.sessions.map(s => s.id), found.history.map(h => [h.id, h.title])], [['../../evil/ID'], [[one.id, 'keep me']]]);
	const after = new SessionStore(makeDeps());
	after.setHistoryLoader(id => files.readClosed(id));
	after.hydrate({ sessions: found.sessions, activeSessionId: found.activeSessionId });
	after.mergeHistory(found.history);
	files.save(chatsOf(after));
	assert.equal(fs.readFileSync(file, 'utf8'), onDisk, 'the file that could not be read is untouched');
	assert.equal(after.restoreSession(one.id), undefined, 'and it stays in the list until it can be');
	locked = false;
	assert.deepStrictEqual(after.restoreSession(one.id).messages.map(m => m.content), ['keep me']);

	files.save(chatsOf(after));
	fs.writeFileSync(file, '{ half a fi');
	new ChatFiles(dir, line => lines.push(line)).load();
	assert.ok(fs.existsSync(`${file}.corrupt`));
}

// 8c. A run that was going when the app went away: what it had said and done is in the chat.
{
	const store = new SessionStore(makeDeps());
	const s = store.getActive();
	store.beginRun(s.id, 'agent', 'R');
	store.appendMessage(s.id, { role: 'user', content: 'do it', runId: 'R' });
	store.appendEvent(s.id, 'R', { type: 'tool', id: 'c1', name: 'run_command', args: { command: 'npm test' }, running: true });
	store.appendPending(s.id, 'So f');
	store.appendPending(s.id, 'ar');
	s.runNotes = '- wrote a.txt';
	const saved = JSON.parse(JSON.stringify(persistedSession(s)));
	assert.deepStrictEqual(saved.running, { runId: 'R', startedAt: 1_000_000, partial: 'So far', notes: '- wrote a.txt' });
	const back = restoredSession(saved);
	assert.deepStrictEqual(back.messages.map(m => [m.role, m.kind, m.content, m.interrupted, m.action]).filter(m => m[1] !== 'event'), [
		['user', undefined, 'do it', undefined, undefined],
		['assistant', undefined, 'So far', 'closed', undefined],
		['assistant', 'info', back.messages.at(-1).content, undefined, 'continue'],
	]);
	assert.deepStrictEqual([back.streaming, back.messages[1].event.running, back.messages[1].event.stopped], [false, undefined, true]);
	const again = new SessionStore(makeDeps());
	again.hydrate({ sessions: [back], activeSessionId: back.id });
	assert.match(again.sendableMessages(back.id).at(-1).content, /^So far\n\n\[This reply was cut off[^\n]*\n\n\[Tool activity during that turn\]\n- wrote a\.txt$/);
	assert.equal(persistedSession(back).running, undefined, 'and it is reported once');
}

// 9. The persisted image budget drops an older attachment to a text marker while keeping a
// newer one intact (spent newest-message-first, within one session), and — independent of
// tab-strip order — gives the *active* session first claim on that shared budget so the
// conversation the user is actually looking at keeps its screenshot.
{
	const budget = { left: MAX_PERSISTED_IMAGE_BYTES };
	// Every field but the image data survives the marker — `fromEditor` is what keeps an editor
	// action's selected code off a paired phone, and it used to be dropped here and on archive.
	const from = { id: 's2', title: 'Other' };
	const kept = messagesForState([
		{ role: 'user', content: 'old', images: [fakeImage(1_500_000)], fromEditor: true, fromAgentSession: from },
		{ role: 'user', content: 'new', images: [fakeImage(1_500_000)] },
	], budget);
	assert.deepStrictEqual(kept, [
		{ role: 'user', content: 'old\n\n_[1 image not kept after reload]_', fromEditor: true, fromAgentSession: from },
		{ role: 'user', content: 'new', images: [fakeImage(1_500_000)] },
	]);
	assert.deepStrictEqual(
		archiveSession([], { id: 'a', title: 't', messages: [{ role: 'user', content: 'x', images: [fakeImage(4)], fromEditor: true }] }, makeDeps())[0].messages,
		[{ role: 'user', content: '[image not kept in history]\nx', fromEditor: true }]);
}

// 10. adoptLegacyState imports the webview's pre-refactor `vscode.getState()` payload — both
// the chat-tabs shape and the older pre-tabs single-`messages` shape — and, unlike the
// webview's own migration, keeps the recovered sessions LIVE instead of archiving them.
// A persisted `mode: 'edit'` (the mode 'plan' replaced) migrates to 'plan'.
{
	const deps = makeDeps();
	const tabsPayload = {
		sessions: [{ id: 'leg1', title: 'T', messages: [{ role: 'user', content: 'hi' }], queue: ['q1'] }],
		mode: 'edit',
		selectedProvider: 'openai',
		history: [{ id: 'h1', title: 'H', messages: [], savedAt: 1 }],
	};
	assert.deepStrictEqual(adoptLegacyState(tabsPayload, deps), {
		sessions: [{
			id: 'leg1', title: 'T', messages: [{ role: 'user', content: 'hi' }],
			streaming: false, pending: null, queue: ['q1'], todos: [],
			compactSummary: undefined, compactedUpTo: undefined, mode: 'plan',
		}],
		activeSessionId: 'leg1',
		history: [{ id: 'h1', title: 'H', messages: [], savedAt: 1 }],
		provider: 'openai',
	});

	const singleMessagePayload = { messages: [{ role: 'user', content: 'hey' }], mode: 'ask' };
	const adopted = adoptLegacyState(singleMessagePayload, deps);
	assert.deepStrictEqual(adopted, {
		sessions: [{
			id: adopted.sessions[0].id, title: '', messages: [{ role: 'user', content: 'hey' }],
			streaming: false, pending: null, queue: [], todos: [], mode: 'ask',
		}],
		activeSessionId: adopted.sessions[0].id,
		history: [],
		provider: undefined,
	});

	// No persisted state at all recovers to no sessions — the caller (SessionStore.hydrate)
	// is responsible for the "always at least one session" invariant, not this pure function.
	assert.deepStrictEqual(adoptLegacyState({}, deps), { sessions: [], activeSessionId: '', history: [], provider: undefined });
}

// Editing an earlier prompt: the transcript is cut back to just before that prompt, and only
// when doing so cannot corrupt the session. The prompt is named by its id: by position, a notice
// or a correction that only one side had made this cut somewhere else.
{
	const store = new SessionStore(makeDeps());
	const id = store.getActiveId();
	const say = (role, content, extra) => store.appendMessage(id, { role, content, ...extra }).id;
	const one = say('user', 'one'); const reply = say('assistant', 'reply one');
	const two = say('user', 'two'); say('assistant', 'reply two'); const notice = say('assistant', 'a notice', { kind: 'info' });
	const three = say('user', 'three'); say('assistant', 'reply three');
	const steered = say('user', 'and this', { steering: true });
	store.setTodos(id, [{ content: 'x', status: 'pending' }]);

	assert.strictEqual(store.truncateForEdit('nope', one), 'missing');
	for (const bad of ['', 'tnope', undefined, 0]) {
		assert.strictEqual(store.truncateForEdit(id, bad), 'not-a-prompt', `id ${String(bad)}`);
	}
	assert.strictEqual(store.truncateForEdit(id, reply), 'not-a-prompt', 'an assistant turn');
	assert.strictEqual(store.truncateForEdit(id, notice), 'not-a-prompt', 'a notice');
	assert.strictEqual(store.truncateForEdit(id, steered), 'not-a-prompt', 'a correction typed mid-run');
	assert.strictEqual(store.getSession(id).messages.length, 8, 'a refusal changes nothing');

	// A running chat is never cut.
	store.getSession(id).streaming = true;
	assert.strictEqual(store.truncateForEdit(id, three), 'busy');
	store.getSession(id).streaming = false;

	store.archiveCopy(id, ' (before edit)');
	assert.strictEqual(store.truncateForEdit(id, three), 'ok');
	assert.deepStrictEqual(store.getSession(id).messages.map(m => m.content), ['one', 'reply one', 'two', 'reply two', 'a notice']);
	assert.deepStrictEqual(store.getSession(id).todos, [], 'the cut run\'s checklist goes with it');
	assert.deepStrictEqual(store.getHistory().map(h => [h.title, h.messages.length, h.id !== id]), [['one (before edit)', 8, true]], 'the version before it is kept');

	// Turns already folded into a compaction summary cannot be edited: the summary still
	// describes them. Two real turns are compacted here, so the first prompt is behind the line
	// and the second is not.
	store.applyCompaction(id, 'summary of one', 1);
	assert.strictEqual(store.getSession(id).compactedUpTo, 2);
	assert.strictEqual(store.compactedBefore(id), two);
	assert.strictEqual(store.truncateForEdit(id, one), 'compacted');
	assert.strictEqual(store.truncateForEdit(id, two), 'ok');
	assert.deepStrictEqual(store.getSession(id).messages.map(m => m.content), ['one', 'reply one']);

	// A turn another chat's agent delivered, or an editor action wrote, is not the user's to edit.
	const fromAgent = say('user', 'from an agent', { fromAgentSession: { id: 'x', title: 'X' } });
	const fromEditor = say('user', 'from the editor', { fromEditor: true });
	assert.strictEqual(store.truncateForEdit(id, fromAgent), 'not-a-prompt');
	assert.strictEqual(store.truncateForEdit(id, fromEditor), 'not-a-prompt');
}

// What is counted is what is sent: steps that were only reasoning, and wordless ones, are neither.
// Counted by one and dropped by the other, they left a compacted chat as long as before, so it was
// summarised (and paid for) again on every send.
{
	const store = new SessionStore(makeDeps());
	const id = store.getActiveId();
	const thinking = '🤔 *Thinking…*\n\nhm\n\n---\n\n';
	for (let i = 0; i < 6; i++) {
		store.appendMessage(id, { role: 'user', content: `ask ${i}` });
		for (let k = 0; k < 5; k++) { store.appendMessage(id, { role: 'assistant', content: thinking }); }
		store.appendMessage(id, { role: 'assistant', content: `${thinking}answer ${i}` });
	}
	assert.strictEqual(store.sendableMessages(id).length, 12);
	const basis = store.compactionBasis(id);
	assert.strictEqual(store.applyCompaction(id, 'sum', 5, basis), true);
	assert.deepStrictEqual(store.sendableMessages(id).map(m => m.content), ['sum', 'ask 3', 'answer 3', 'ask 4', 'answer 4', 'ask 5', 'answer 5']);
	// A summary of turns that are gone by now is not applied.
	const stale = store.compactionBasis(id);
	const last = store.getSession(id).messages.findLast(m => m.role === 'user');
	store.truncateForEdit(id, last.id);
	store.appendMessage(id, { role: 'user', content: 'BRAND NEW QUESTION' });
	assert.strictEqual(store.applyCompaction(id, 'sum 2', 6, stale), false);
	assert.strictEqual(store.sendableMessages(id).at(-1).content, 'BRAND NEW QUESTION');
	store.applyCompaction(id, 'sum 3', 500);
	store.appendMessage(id, { role: 'user', content: 'and after that' });
	assert.deepStrictEqual(store.sendableMessages(id).map(m => m.content), ['sum 3', 'and after that'], 'nor can a count reach past the end');
}

// A run's record goes on that run's own entry, also when it never said a word.
{
	const store = new SessionStore(makeDeps());
	const id = store.getActiveId();
	store.appendMessage(id, { role: 'user', content: 'a', runId: 'r1' });
	store.appendMessage(id, { role: 'assistant', content: 'did a', runId: 'r1' });
	store.attachWorkNotes(id, 'notes one', 'r1');
	store.appendMessage(id, { role: 'user', content: 'b', runId: 'r2' });
	store.appendMessage(id, { role: 'user', content: 'c', runId: 'r3' });
	store.attachWorkNotes(id, 'notes two', 'r2');
	assert.deepStrictEqual(store.sendableMessages(id).map(m => m.content), [
		'a', 'did a\n\n[Tool activity during that turn]\nnotes one', 'b', '[Tool activity during that turn]\nnotes two', 'c',
	]);
	assert.deepStrictEqual(store.windowedMessages(id).messages.map(m => m.content), ['a', 'did a', 'b', 'c'], 'and no client draws it');
	assert.ok(!store.windowedMessages(id).messages.some(m => 'workNotes' in m));
}

// What is kept of tool calls is bounded; a phone's view has the conversation alone.
{
	assert.ok(clipResult('x'.repeat(50_000)).length < 6_200);
	assert.strictEqual(clipResult('short'), 'short');
	const args = clipArgs({ path: 'a.ts', content: 'y'.repeat(50_000), edits: [{ old: 'z'.repeat(50_000) }] });
	assert.ok(args.path === 'a.ts' && args.content.length < 6_100 && args.edits[0].old.length < 6_100);
	const store = new SessionStore(makeDeps());
	const id = store.getActiveId();
	store.appendMessage(id, { role: 'user', content: 'go' });
	for (let i = 0; i < 400; i++) {
		store.appendEvent(id, 'r', { type: 'tool', id: `c${i}`, name: 'read_file', args: { path: `f${i}` }, running: true });
		store.finishTool(id, `c${i}`, 'r'.repeat(6_000), false);
	}
	const kept = boundEvents(store.getSession(id).messages);
	assert.ok(JSON.stringify(kept).length < 1_800_000);
	assert.deepStrictEqual([kept.at(-1).event.result.length, kept[1].event.args.path, kept[1].event.result.length < 100], [6_000, 'f0', true], 'the newest keep their output, the oldest their name');
	assert.deepStrictEqual([store.windowedMessages(id).total, store.windowedMessages(id, { events: true, tailTurns: Infinity, tailBytes: Infinity }).total], [1, 401]);
}

// The reasoning effort belongs to a chat: kept across a restart, carried to the next new chat like
// the model is, and dropped when a stored value is not one the app knows.
{
	const store = new SessionStore(makeDeps());
	const first = store.getActiveId() || store.createSession(true, 'agent').id;
	assert.strictEqual(store.setEffort(first, 'high'), true);
	assert.strictEqual(store.setEffort(first, 'high'), false, 'unchanged');
	const second = store.createSession(true, 'agent').id;
	assert.strictEqual(store.getSession(second).effort, 'high');
	for (const id of [first, second]) { store.getSession(id).messages.push({ role: 'user', content: 'hi' }); }
	store.setEffort(second, undefined);
	assert.strictEqual(store.getSession(first).effort, 'high', 'per chat');
	const saved = store.getSessions().map(s => JSON.parse(JSON.stringify(persistedSession(s))));
	const restored = saved.map(restoredSession);
	assert.deepStrictEqual([first, second].map(id => restored.find(s => s.id === id)?.effort), ['high', undefined]);
	const odd = saved.map(s => restoredSession({ ...s, effort: 'turbo' }));
	assert.ok(odd.every(s => s.effort === undefined));
}

console.log('test-session-store: all assertions passed');
