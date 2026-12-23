// The chat core end to end: the real controller, host layer and engine against a mock model
// server, driven by the messages the chat window sends. What is checked is what a user would
// notice: nothing of a run is lost on Stop, a tab switch, a crash or a restart; an edit replaces
// the message that was meant; a chat goes on with its own model, folder and history.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-core-'));
const entry = path.join(tmp, 'entry.ts');
// In out/ rather than the temp folder, so the packages left out of the bundle are found.
const bundle = path.join(root, 'out', `chat-core-${process.pid}.cjs`);
fs.writeFileSync(entry, `export { Controller } from ${JSON.stringify(path.join(root, 'host/controller.ts'))};
export * as engine from ${JSON.stringify(path.join(root, 'src/extension.ts'))};
`);
await esbuild.build({
	entryPoints: [entry], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node20', logLevel: 'error',
	alias: { vscode: path.join(root, 'host/vscode.ts') }, external: ['electron', 'sql.js', 'ws', 'electron-updater'],
	define: { __ANTIGRAVITY_CLIENT_SECRET__: '""' }, nodePaths: [path.join(root, 'node_modules')],
});
const { Controller, engine } = createRequire(import.meta.url)(bundle);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A mock model. `reply(request, n)` answers with text, `{ tool }`, `{ status }` for an HTTP error, or `{ stream, hold }` for text that then hangs. */
async function mock(reply) {
	const seen = [];
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => { body += c; });
		req.on('end', async () => {
			if (req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'mock-model' }, { id: 'gpt-oss-120b' }, { id: 'gpt-4o' }] }));
				return;
			}
			const request = JSON.parse(body || '{}');
			seen.push(request);
			const out = await reply(request, seen.length);
			if (out.status) {
				res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: out.message ?? 'refused' } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const send = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`);
			const text = typeof out === 'string' ? out : out.stream ?? out.text ?? '';
			if (text) { send({ role: 'assistant', content: text }); }
			if (out.hold) { return; }
			if (out.tool) {
				send({ tool_calls: [{ index: 0, id: `call_${seen.length}`, type: 'function', function: { name: out.tool.name, arguments: JSON.stringify(out.tool.args) } }] });
			}
			send({}, out.tool ? 'tool_calls' : 'stop');
			res.end('data: [DONE]\n\n');
		});
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	return { port: server.address().port, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The text of every non-system message of a request, joined. */
const saidTo = request => request.messages.filter(m => m.role !== 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n---\n');

let lastApp;
/** Starts the app on a fresh (or, with `dirs`, an earlier) data folder and project. */
async function start({ port, files = {}, dirs, git = false, settings = {}, prepare } = {}) {
	const work = dirs ?? fs.mkdtempSync(path.join(tmp, 'w-'));
	const project = path.join(work, 'project');
	const data = path.join(work, 'data');
	if (!dirs) {
		fs.mkdirSync(project, { recursive: true });
		fs.mkdirSync(data, { recursive: true });
		for (const [name, text] of Object.entries(files)) { fs.writeFileSync(path.join(project, name), text); }
		fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
			'stormcoder.defaultProvider': 'custom', 'stormcoder.custom.baseUrl': `http://127.0.0.1:${port}/v1`, 'stormcoder.custom.model': 'gpt-oss-120b',
			'stormcoder.guardrails.approval': 'yolo', ...settings,
		}));
		if (git) {
			const run = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
			run('init', '-q'); run('config', 'user.email', 'a@b.c'); run('config', 'user.name', 't'); run('add', '-A'); run('commit', '-qm', 'one');
		}
	}
	const messages = [];
	const waiting = [];
	const requests = [];
	const controller = new Controller({
		appRoot: root, userDataDir: data, uriScheme: 's', appVersion: 't', platform: process.platform, secureStorage: false,
		codec: { encrypt: s => Buffer.from(s), decrypt: b => String(b) },
		send: (channel, payload) => {
			if (channel === 'ui:request') { requests.push(payload); return; }
			if (channel !== 'view:message') { return; }
			const m = JSON.parse(JSON.stringify(payload.message));
			messages.push(m);
			for (const w of waiting.filter(x => x.test(m))) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
		},
		openExternal: async () => true, readClipboard: async () => '', writeClipboard: async () => undefined, pickFolder: async () => undefined,
		pickFiles: async () => undefined, confirmTrust: async () => 'trust', showFatal: (t, d) => { throw new Error(`${t}: ${d}`); },
	}, engine, h => h);
	await controller.handleCall('ready', []);
	if (prepare) {
		await prepare({ data, project, controller });
	}
	await controller.openFolder(project);
	let sincePost = 0;
	const post = m => { sincePost = messages.length; return controller.handleCall('sendToView', ['chat', m]); };
	/** The next message that passes `test`. */
	const next = (test, what = String(test)) => {
		const got = new Promise((resolve, reject) => {
			waiting.push({ test, resolve });
			setTimeout(() => reject(new Error(`nothing came for: ${what}`)), 10_000).unref();
		});
		got.catch(() => undefined); // reported by whoever awaits it
		return got;
	};
	/** The first message that passes `test` since something was last sent. */
	const wait = test => {
		const come = messages.slice(sincePost).find(test);
		return come ? Promise.resolve(come) : next(test);
	};
	const first = next(m => m.type === 'commands');
	post({ type: 'ready' });
	await first;
	const last = type => messages.filter(m => m.type === type).at(-1);
	let runs = 0;
	return lastApp = {
		controller, post, wait, next, messages, requests, project, data, work, last,
		id: () => last('sessions').activeSessionId,
		/** Sends a message and waits for its run to end. */
		ask: async (text, more = {}) => {
			const runId = more.runId ?? `run${++runs}-${Math.random().toString(36).slice(2)}`;
			const sessionId = more.sessionId ?? last('sessions').activeSessionId;
			const done = next(m => m.type === 'done' && m.runId === runId, `the end of "${text}"`);
			post({ type: 'send', sessionId, runId, turnId: `turn-${runId}`, mode: 'ask', provider: 'custom', model: 'gpt-oss-120b', text, ...more });
			await done;
			return { runId, turnId: `turn-${runId}` };
		},
		/** The chat's transcript as the window would get it now. */
		transcript: async sessionId => {
			const got = next(m => m.type === 'transcript' && m.sessionId === sessionId);
			post({ type: 'sync', sessionId });
			return (await got).messages;
		},
		chatFiles: () => path.join(data, 'storage', fs.readdirSync(path.join(data, 'storage')).find(n => fs.existsSync(path.join(data, 'storage', n, 'chats'))), 'chats'),
		saved: id => JSON.parse(fs.readFileSync(path.join(data, 'storage', fs.readdirSync(path.join(data, 'storage')).find(n => fs.existsSync(path.join(data, 'storage', n, 'chats'))), 'chats', `chat-${id}.json`), 'utf8')),
	};
}
const spoken = list => list.filter(m => !m.kind).map(m => `${m.role}: ${m.content}`);

const cases = [];
const test = (name, run) => cases.push({ name, run });

test('Undo still works after a restart, brings back the user\'s own edit, and the model is told', async () => {
	const model = await mock((r, n) => n === 1 ? { tool: { name: 'write_file', args: { path: 'src/deep/new.ts', content: 'made by the run' } } }
		: n === 2 ? { tool: { name: 'edit_file', args: { path: 'a.txt', oldText: 'one', newText: 'ONE' } } } : 'done');
	const app = await start({ port: model.port, files: { 'a.txt': 'one\r\ntwo\r\n' } });
	const chat = app.id();
	const { runId } = await app.ask('change things', { mode: 'agent' });
	assert.equal(fs.readFileSync(path.join(app.project, 'a.txt'), 'utf8'), 'ONE\r\ntwo\r\n');
	const disk = path.join(app.data, 'storage', 'undo-runs');
	await app.controller.shutdown();
	const again = await start({ port: model.port, dirs: app.work });
	const listed = again.last('sessions').sessions.find(s => s.id === chat);
	assert.deepEqual(listed.undo, { runId, files: ['src/deep/new.ts (new)', 'a.txt'] }, 'the restored chat offers Undo');
	assert.ok(fs.readdirSync(disk).length, 'from the app\'s own folder');
	again.post({ type: 'undoRun', sessionId: chat, runId });
	await again.wait(m => m.type === 'checkpoint');
	assert.equal(fs.readFileSync(path.join(app.project, 'a.txt'), 'utf8'), 'one\r\ntwo\r\n');
	assert.ok(!fs.existsSync(path.join(app.project, 'src')), 'the folders made for a new file go with it');
	const shown = await again.transcript(chat);
	assert.equal(shown.find(m => m.event?.type === 'changes').event.undone, true);
	assert.deepEqual(fs.readdirSync(disk).filter(n => n.endsWith('.json')), [], 'nothing is left to undo');
	await again.ask('try a different way', { mode: 'agent' });
	assert.match(saidTo(model.seen.at(-1)), /the user pressed Undo[^]*back to their earlier text: a\.txt[^]*removed: src\/deep\/new\.ts[^]*try a different way/);
	model.close();
});

test('cards: looking is free, a saved command is remembered for the project alone, a private file is asked about once', async () => {
	const steps = [];
	const model = await mock(() => steps.shift() ?? 'done');
	const run = command => ({ tool: { name: 'run_command', args: { command } } });
	const read = path => ({ tool: { name: 'read_file', args: { path } } });
	const app = await start({ port: model.port, files: { 'a.txt': 'one\n', '.env': 'TOKEN=hunter2\n' }, settings: { 'stormcoder.guardrails.approval': 'auto-edits' } });
	/** Sends a message whose run makes `calls`, answers each card in turn, and returns the cards. */
	const go = async (calls, answers = [], more = {}) => {
		steps.push(...calls);
		const from = app.messages.length;
		const cards = [];
		const answer = setInterval(() => {
			for (const m of app.messages.slice(from).filter(x => x.type === 'approvalRequest' && !cards.includes(x))) {
				cards.push(m);
				app.post({ type: 'promptResponse', promptId: m.id, response: answers.shift() ?? { approved: false } });
			}
		}, 20);
		try {
			await app.ask('go', { mode: 'agent', ...more });
		} finally {
			clearInterval(answer);
		}
		return { cards, results: app.messages.slice(from).filter(m => m.type === 'toolEnd').map(m => m.result) };
	};

	const looked = await go([run('git --version && ls'), run('cat a.txt | head -1')]);
	assert.deepEqual([looked.cards.length, looked.results.length], [0, 2]);
	assert.match(looked.results[1], /one/);

	const first = await go([run('echo hi > b.txt')], [{ approved: true, project: true }]);
	assert.equal(first.cards[0].saveable, true);
	assert.equal((await go([run('echo hi > b.txt')])).cards.length, 0, 'the next message does not ask again');
	assert.equal((await go([run('echo ho > b.txt')])).cards.length, 1, 'another command does');
	const careful = await go([run('rm b.txt')], [{ approved: true, project: true }]);
	assert.deepEqual([careful.cards[0].saveable, /Take care: it deletes files/.test(careful.cards[0].detail)], [undefined, true]);
	app.post({ type: 'savedCommands' });
	assert.deepEqual((await app.wait(m => m.type === 'savedCommands')).commands, [{ command: 'echo hi > b.txt', dir: '' }], 'and one with a caution is never saved, whatever the answer says');
	const project = fs.readdirSync(app.project, { recursive: true }).map(String);
	assert.ok(!project.some(f => /storm|openvs/i.test(f)), 'nothing of it is in the project');
	app.post({ type: 'setApproval', approval: 'always' });
	await sleep(50);
	const strict = await go([run('echo hi > b.txt'), run('ls')]);
	assert.deepEqual([strict.cards.length, strict.cards[0].saveable], [2, undefined], 'Always Ask means every command');
	app.post({ type: 'setApproval', approval: 'auto-edits' });
	await sleep(50);
	app.post({ type: 'savedCommands', forget: { command: 'echo hi > b.txt', dir: '' } });
	assert.deepEqual((await app.wait(m => m.type === 'savedCommands')).commands, []);
	assert.equal((await go([run('echo hi > b.txt')])).cards.length, 1, 'taken off the list, it is asked about again');

	// Private files: in an Ask chat too, once per chat.
	const denied = await go([read('.env')], [], { mode: 'ask' });
	assert.match(denied.cards[0].title, /read \.env/);
	assert.ok(!denied.results.join().includes('hunter2'));
	const search = await go([{ tool: { name: 'search_files', args: { query: 'hunter2' } } }]);
	assert.ok(!search.results.join().includes('TOKEN') && search.cards.length === 0, 'a search does not show its lines');
	const allowed = await go([read('.env'), read('./.env')], [{ approved: true }], { mode: 'ask' });
	assert.equal(allowed.cards.length, 1);
	assert.match(allowed.results[1], /hunter2|already/);
	assert.match((await go([{ tool: { name: 'search_files', args: { query: 'hunter2' } } }])).results[0], /TOKEN=hunter2/);
	app.post({ type: 'createSession', activate: true, mode: 'agent' });
	await sleep(50);
	assert.equal((await go([read('.env')])).cards.length, 1, 'another chat asks for itself');
	model.close();
});

test('switching to Always Ask holds for the run that is going on', async () => {
	let go;
	const held = new Promise(r => { go = r; });
	const model = await mock(async (_r, n) => {
		if (n === 1) { return { tool: { name: 'run_command', args: { command: 'echo 1 > one.txt' } } }; }
		if (n === 2) { await held; return { tool: { name: 'run_command', args: { command: 'echo 2 > two.txt' } } }; }
		return 'done';
	});
	const app = await start({ port: model.port });
	const run = app.ask('go', { mode: 'agent' });
	await app.wait(m => m.type === 'toolEnd');
	app.post({ type: 'setApproval', approval: 'always' });
	await sleep(50);
	const card = app.next(m => m.type === 'approvalRequest');
	go();
	app.post({ type: 'promptResponse', promptId: (await card).id, response: { approved: false } });
	await run;
	assert.deepEqual([fs.existsSync(path.join(app.project, 'one.txt')), fs.existsSync(path.join(app.project, 'two.txt'))], [true, false]);
	model.close();
});

test('Undo takes back what a formatting hook did after the edit', async () => {
	const model = await mock((_r, n) => n === 1 ? { tool: { name: 'edit_file', args: { path: 'a.txt', oldText: 'one', newText: 'ONE' } } } : 'done');
	const hook = `node -e "const f=require('fs');f.writeFileSync('a.txt',f.readFileSync('a.txt','utf8')+'formatted')"`;
	const app = await start({ port: model.port, files: { 'a.txt': 'one\n' }, settings: { 'stormcoder.hooks': [{ event: 'PostToolUse', matcher: 'edit_file', command: hook }] } });
	const { runId } = await app.ask('go', { mode: 'agent' });
	assert.equal(fs.readFileSync(path.join(app.project, 'a.txt'), 'utf8'), 'ONE\nformatted');
	app.post({ type: 'undoRun', sessionId: app.id(), runId });
	await app.wait(m => m.type === 'checkpoint');
	assert.equal(fs.readFileSync(path.join(app.project, 'a.txt'), 'utf8'), 'one\n');
	model.close();
});

test('the run id is the window\'s, through every push made during the run', async () => {
	let go;
	const held = new Promise(r => { go = r; });
	const model = await mock(async (_r, n) => { if (n === 1) { await held; } return 'fine'; });
	const app = await start({ port: model.port });
	const chat = app.id();
	const run = app.ask('hello there', { runId: 'WINDOW-RUN' });
	await app.wait(m => m.type === 'runStart');
	app.post({ type: 'createSession', activate: true, mode: 'ask' });
	const listed = await app.wait(m => m.type === 'sessions' && m.sessions.length === 2);
	const entry = listed.sessions.find(s => s.id === chat);
	assert.deepEqual([entry.runId, entry.streaming], ['WINDOW-RUN', true], 'a tab opened mid-run does not rename the run');
	go();
	await run;
	model.close();
});

test('steps, tool calls, errors and corrections are in the transcript, and Stop loses nothing', async () => {
	const model = await mock((_r, n) => n <= 3
		? { text: n === 1 ? 'Looking first.' : '', tool: { name: 'write_file', args: { path: `f${n}.txt`, content: `hello ${n}` } } }
		: n === 4 ? { stream: 'Half of an ans', hold: true } : 'ok');
	const app = await start({ port: model.port });
	const chat = app.id();
	const done = app.next(m => m.type === 'done' && m.runId === 'R1');
	app.post({ type: 'send', sessionId: chat, runId: 'R1', turnId: 'turn-one', mode: 'agent', provider: 'custom', model: 'gpt-oss-120b', text: 'create three files named f1 f2 f3' });
	await app.wait(m => m.type === 'toolStart');
	app.post({ type: 'steer', sessionId: chat, runId: 'R1', turnId: 'turn-steer', text: 'IMPORTANT: use postgres not sqlite' });
	await app.wait(m => m.type === 'token' && m.delta.includes('Half'));

	// Switching away and back while the reply streams shows all of it.
	const now = await app.transcript(chat);
	assert.equal(app.last('transcript').pending, 'Half of an ans', 'what has streamed so far comes with the transcript');
	assert.equal(now.filter(m => m.event?.type === 'tool' && m.event.result).length, 3, 'the tool calls are in it, with their results');
	// ...and most of it is on disk already, marked as a run that is going.
	await sleep(2300);
	const mid = app.saved(chat);
	assert.equal(mid.running.runId, 'R1');
	assert.match(mid.running.notes, /wrote f1\.txt[\s\S]*wrote f3\.txt/);
	assert.equal(mid.running.partial, 'Half of an ans');

	app.post({ type: 'stop', sessionId: chat });
	await done;
	const after = await app.transcript(chat);
	assert.deepEqual(after.filter(m => !m.kind).map(m => [m.role, m.content, m.steering, m.interrupted]), [
		['user', 'create three files named f1 f2 f3', undefined, undefined],
		['assistant', 'Looking first.', undefined, undefined],
		['user', 'IMPORTANT: use postgres not sqlite', true, undefined],
		['assistant', 'Half of an ans', undefined, 'stopped'],
	]);
	assert.deepEqual([after[0].id, after.find(m => m.steering).id], ['turn-one', 'turn-steer'], 'both sides mean the same turn by an id');
	assert.equal(app.saved(chat).running, undefined);

	await app.ask('continue where you left off please', { mode: 'agent' });
	const next = saidTo(model.seen.at(-1));
	for (const known of [/postgres/, /Wrote \d+ characters to f1\.txt/, /Half of an ans/, /stopped this reply/]) { assert.match(next, known); }
	model.close();
});

test('a run stopped before it said a word leaves its record on itself, not on the run before', async () => {
	const model = await mock((_r, n) => n === 1 ? 'First answer.' : n === 2 ? { tool: { name: 'write_file', args: { path: 'silent.txt', content: 'x' } } } : n === 3 ? { stream: '', hold: true } : 'ok');
	const app = await start({ port: model.port });
	const chat = app.id();
	await app.ask('what is this project about');
	const done = app.next(m => m.type === 'done' && m.runId === 'S2');
	app.post({ type: 'send', sessionId: chat, runId: 'S2', mode: 'agent', provider: 'custom', model: 'gpt-oss-120b', text: 'write the silent file now' });
	await app.wait(m => m.type === 'toolEnd');
	await sleep(50);
	app.post({ type: 'stop', sessionId: chat });
	await done;
	await app.ask('go on with the task then', { mode: 'agent' });
	const said = model.seen.at(-1).messages.filter(m => m.role !== 'system').map(m => String(m.content));
	assert.ok(!/silent\.txt/.test(said.find(t => t.startsWith('First answer.'))), 'the earlier run keeps its own record');
	assert.match(said.join('\n'), /Wrote \d+ characters to silent\.txt[^\n]*\n\[The user stopped this reply here\.\]/);
	model.close();
});

test('the next message still has what the tools returned, in place and with every call answered', async () => {
	const read = { tool: { name: 'read_file', args: { path: 'a.ts' } } };
	const model = await mock((_r, n) => n === 1 ? read : n === 2 ? 'It exports A.' : 'ok');
	const app = await start({ port: model.port, git: true, files: { 'a.ts': 'export const A = "kept-between-messages";\n' } });
	await app.ask('what does a.ts export', { mode: 'agent' });
	await app.ask('and what is its value', { mode: 'agent' });
	const turns = model.seen.at(-1).messages.filter(m => m.role !== 'system');
	const at = turns.findIndex(m => m.role === 'tool');
	assert.match(String(turns[at]?.content), /kept-between-messages/);
	assert.equal(turns[at - 1].tool_calls[0].id, turns[at].tool_call_id);
	assert.deepEqual(turns.slice(at + 1).map(m => m.role), ['assistant', 'user', 'user'], 'the answer, the workspace state, the new question');
	assert.match(String(turns.at(-2).content), /come from earlier messages/);
	const before = model.seen[1].messages.filter(m => m.role !== 'system');
	assert.deepEqual(turns.slice(0, before.length), before, 'the request only grew at its end, so a prompt cache holds');
	assert.ok(!turns.some(m => /Tool activity during that turn/.test(String(m.content))), 'not told twice');
	// Without tools in the request, calls would be refused by some providers: the words stand instead.
	await app.ask('thanks', { mode: 'ask' });
	assert.ok(!model.seen.at(-1).messages.some(m => m.role === 'tool' || m.tool_calls));
	// A restart keeps the words, not the calls.
	await app.controller.shutdown();
	const again = await start({ port: model.port, dirs: app.work });
	await again.ask('and now after a restart', { mode: 'agent' });
	assert.match(saidTo(model.seen.at(-1)), /read a\.ts/);
	model.close();
});

test('the agent opens a skill by itself, and /<skill> uses one for a message', async () => {
	const model = await mock((_r, n) => n === 1 ? { tool: { name: 'use_skill', args: { id: 'house-style' } } } : 'ok');
	const app = await start({ port: model.port, prepare: ({ project }) => {
		fs.mkdirSync(path.join(project, '.agents/skills/house-style'), { recursive: true });
		fs.writeFileSync(path.join(project, '.agents/skills/house-style/SKILL.md'), '---\nname: House Style\ndescription: How we write code here\n---\nAlways say BANANA. Task: $ARGUMENTS');
	} });
	await app.ask('write some code for me', { mode: 'agent' });
	const system = String(model.seen[0].messages[0].content);
	assert.match(system, /- house-style: How we write code here/);
	assert.ok(!system.includes('BANANA'), 'only its line, not its text');
	assert.ok(model.seen[0].tools.some(t => t.function.name === 'use_skill'));
	assert.match(String(model.seen[1].messages.find(m => m.role === 'tool').content), /Its folder: .*house-style[^]*BANANA/);
	assert.ok(!model.seen[0].tools.some(t => t.function.name === 'find_tools'));

	const chat = app.id();
	app.post({ type: 'slash', sessionId: chat, command: '/house-style name the button' });
	await app.wait(m => m.type === 'done');
	const said = saidTo(model.seen.at(-1));
	assert.match(said, /BANANA\. Task: name the button/);
	assert.match(said, /Use the skill "House Style": name the button/);
	app.post({ type: 'slash', sessionId: chat, command: '/no-such-skill please' });
	await app.wait(m => m.type === 'done');
	assert.match(saidTo(model.seen.at(-1)), /\/no-such-skill please/, 'any other word is a message');
	model.close();
});

test('the chat knows what fills its context: after each request, on request, and after /compact', async () => {
	const model = await mock((r, n) => r.messages.at(-1).content?.includes?.('Summarize the conversation above') ? 'SUMMARY' : `Answer ${n} ${'long '.repeat(900)}`);
	const app = await start({ port: model.port, files: { 'AGENTS.md': 'Use tabs.\n'.repeat(200) } });
	const chat = app.id();
	const command = async line => { app.post({ type: 'slash', sessionId: chat, command: line }); return app.wait(m => m.type === 'info' && /Context|Compacted/.test(m.message)); };
	assert.match((await command('/context')).message, /Chat: 0\n/, 'before the first message too');
	for (let i = 0; i < 6; i++) { await app.ask(`question number ${i} about it`); }
	const { usage } = app.last('contextUsage');
	assert.ok(usage.parts.rules > 400 && usage.parts.tools > 500 && usage.parts.chat > 5_000 && usage.used < usage.limit, JSON.stringify(usage));
	assert.match((await command('/context')).message, /Rules, memory and skills: \d+/);
	assert.match((await command('/compact')).message, /Compacted/);
	assert.ok(app.last('contextUsage').usage.parts.chat < usage.parts.chat, 'the meter follows');
	app.post({ type: 'createSession', activate: false });
	const listed = await app.wait(m => m.type === 'sessions');
	assert.equal(listed.sessions.find(s => s.id === chat).contextUsage.model, 'gpt-oss-120b', 'and is in every list of chats, so a reload has it');
	model.close();
});

test('an error stays in the chat, and a restart after a crash offers to continue', async () => {
	const model = await mock((_r, n) => n === 1 ? { status: 401, message: 'bad key' } : n === 2 ? { text: 'Working on it.', tool: { name: 'write_file', args: { path: 'a.txt', content: 'a' } } } : n === 3 ? { stream: 'Now the', hold: true } : 'ok');
	const app = await start({ port: model.port });
	const chat = app.id();
	await app.ask('first question here');
	const failed = (await app.transcript(chat)).find(m => m.kind === 'error');
	assert.match(failed.content, /bad key|401/, 'the error is there after a tab switch');

	app.post({ type: 'send', sessionId: chat, runId: 'C1', mode: 'agent', provider: 'custom', model: 'gpt-oss-120b', text: 'write a.txt with content a' });
	await app.wait(m => m.type === 'token' && m.delta.includes('Now the'));
	await sleep(2300);
	// Put back after the quit below, so what the next start finds is what a crash would have left.
	const file = path.join(app.chatFiles(), `chat-${chat}.json`);
	const atCrash = fs.readFileSync(file);
	await app.controller.shutdown();
	await sleep(100);
	assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).running, 'a quit in the middle of a run leaves it marked as well');
	fs.writeFileSync(file, atCrash);
	const again = await start({ port: model.port, dirs: app.work });
	assert.equal(again.id(), chat);
	const back = await again.transcript(chat);
	const notice = back.at(-1);
	assert.deepEqual([notice.kind, notice.action], ['info', 'continue']);
	assert.match(notice.content, /interrupted/);
	assert.ok(back.some(m => m.interrupted === 'closed' && m.content === 'Now the'), 'with what was being said');
	assert.ok(back.some(m => m.kind === 'error'), 'and the earlier error');
	assert.ok(!back.some(m => m.event?.running), 'no card is left spinning');
	const listed = again.last('sessions').sessions.find(s => s.id === chat);
	assert.equal(listed.streaming, false);
	await again.ask('Continue where you left off.', { mode: 'agent' });
	assert.match(saidTo(model.seen.at(-1)), /wrote a\.txt/, 'the model knows what the interrupted run did');
	// Said once: the next start has nothing to report.
	await again.controller.shutdown();
	const third = await start({ port: model.port, dirs: app.work });
	assert.deepEqual((await third.transcript(chat)).filter(m => m.action === 'continue').map(m => m.content), [notice.content]);
	model.close();
});

test('an edit replaces the turn that was meant, keeps the old version, and is refused before anything is cut', async () => {
	const model = await mock(r => r.tools?.some(t => t.function.name === 'write_file') && !r.messages.some(m => m.role === 'tool')
		? { tool: { name: 'write_file', args: { path: 'x.txt', content: 'x' } } } : `answer to: ${String(r.messages.at(-1).content).slice(0, 30)}`);
	const app = await start({ port: model.port });
	const chat = app.id();
	const turns = [];
	for (const text of ['first task now', 'second task now', 'third task now', 'fourth task now']) { turns.push((await app.ask(text, { mode: 'agent' })).turnId); }
	const full = spoken(await app.transcript(chat));

	// No key for the picked provider: refused, nothing cut, the text comes back.
	app.post({ type: 'send', sessionId: chat, runId: 'E1', turnId: 'turn-e1', editTurnId: turns[1], mode: 'agent', provider: 'anthropic', model: 'claude-sonnet-4', text: 'second, reworded' });
	const back = await app.wait(m => m.type === 'turnRejected');
	assert.deepEqual([back.turnId, back.text, back.restore], ['turn-e1', 'second, reworded', true]);
	assert.deepEqual(spoken(await app.transcript(chat)), full, 'a refused edit changes nothing');
	assert.equal(app.last('history').history.length, 0);
	// A turn the chat does not have.
	app.post({ type: 'send', sessionId: chat, runId: 'E2', turnId: 'turn-e2', editTurnId: 'nope', mode: 'agent', provider: 'custom', text: 'x' });
	await app.wait(m => m.type === 'turnRejected' && m.turnId === 'turn-e2');

	await app.ask('third, reworded', { mode: 'agent', editTurnId: turns[2] });
	const after = spoken(await app.transcript(chat));
	assert.deepEqual(after.filter(l => l.startsWith('user')), ['user: first task now', 'user: second task now', 'user: third, reworded']);
	const kept = app.last('history').history;
	assert.deepEqual(kept.map(h => h.title), ['first task now (before edit)']);
	assert.ok(!('messages' in kept[0]) && kept[0].count > 0, 'History is pushed as a list, without the conversations');
	app.post({ type: 'restoreSession', historyId: kept[0].id, mode: 'agent' });
	const opened = await app.wait(m => m.type === 'transcript' && m.sessionId === kept[0].id);
	assert.deepEqual(spoken(opened.messages), full, 'the version before the edit is whole');
	model.close();
});

test('a retry keeps the images and attachments; an attachment stays with its turn alone', async () => {
	const model = await mock((_r, n) => n === 1 ? { status: 400, message: 'no' } : 'seen');
	const app = await start({ port: model.port, files: { 'spec.md': 'THE SPEC SAYS 42' } });
	const chat = app.id();
	const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
	const { turnId } = await app.ask('what is in this picture', { model: 'gpt-4o', images: [image], context: { label: 'log.txt', content: 'LOG LINE 7' } });
	const shown = (await app.transcript(chat)).find(m => m.id === turnId);
	assert.deepEqual(shown.attachments, [{ label: 'log.txt' }], 'the window gets the label, not the text');
	await app.ask('what is in this picture', { model: 'gpt-4o', images: [image], editTurnId: turnId, keepAttachments: true });
	const retried = JSON.stringify(model.seen.at(-1).messages);
	assert.match(retried, /iVBORw0KGgo=/);
	assert.match(retried, /LOG LINE 7/);

	app.post({ type: 'setBaseUrl', provider: 'groq', text: `http://127.0.0.1:${model.port}/v1` });
	app.post({ type: 'saveKey', provider: 'groq', key: 'k' });
	for (let i = 0; i < 100 && !app.last('config')?.providers?.find(p => p.id === 'groq' && p.hasApiKey); i++) { await sleep(20); }
	const blind = { provider: 'groq', model: 'llama-3.3-70b-versatile' };
	await app.ask('summarise @spec.md for me', { mentions: ['spec.md'], ...blind });
	const withFile = saidTo(model.seen.at(-1));
	assert.match(withFile, /THE SPEC SAYS 42/);
	assert.doesNotMatch(withFile, /iVBORw0KGgo=/, 'a model that cannot see images is not sent the old one');
	assert.match(withFile, /cannot view images/);
	await app.ask('now explain its second line', blind);
	assert.match(saidTo(model.seen.at(-1)), /THE SPEC SAYS 42/, 'the next question still has the file');
	model.close();
});

test('Stop and Close work from the first moment of a send', async () => {
	const model = await mock(() => ({ tool: { name: 'write_file', args: { path: 'oops.txt', content: 'x' } } }));
	const app = await start({ port: model.port, files: { 'big.txt': 'x'.repeat(200_000) } });
	const chat = app.id();
	const done = app.next(m => m.type === 'done' && m.runId === 'Q1');
	app.post({ type: 'send', sessionId: chat, runId: 'Q1', mode: 'agent', provider: 'custom', model: 'gpt-oss-120b', text: 'do it with @big.txt', mentions: ['big.txt'] });
	app.post({ type: 'stop', sessionId: chat });
	await done;
	app.post({ type: 'send', sessionId: chat, runId: 'Q2', mode: 'agent', provider: 'custom', model: 'gpt-oss-120b', text: 'do it with @big.txt', mentions: ['big.txt'] });
	app.post({ type: 'closeSession', sessionId: chat });
	await sleep(400);
	assert.equal(model.seen.length, 0, 'neither run reached the model');
	assert.ok(!fs.existsSync(path.join(app.project, 'oops.txt')));
	assert.ok(!app.last('sessions').sessions.some(s => s.id === chat), 'and the closed chat stays closed');
	model.close();
});

test('slash commands: a path is a message, one that starts a run waits, /review cannot write', async () => {
	let go;
	const held = new Promise(r => { go = r; });
	const model = await mock(async (_r, n) => { if (n === 1) { await held; } return 'reviewed'; });
	const app = await start({ port: model.port, files: { 'a.txt': 'one\n' }, git: true });
	const chat = app.id();
	const first = app.ask('a long question for you', { runId: 'L1' });
	await app.wait(m => m.type === 'runStart');
	app.post({ type: 'slash', sessionId: chat, command: '/review' });
	const queued = await app.wait(m => m.type === 'sessions' && m.sessions[0].queue.length === 1);
	assert.deepEqual(queued.sessions[0].queue, ['/review'], 'it waits for the run instead of ending it');
	go();
	await first;
	assert.equal(app.messages.filter(m => m.type === 'done').length, 1);

	app.post({ type: 'slash', sessionId: chat, command: '/review' });
	assert.match((await app.wait(m => m.type === 'info')).message, /no uncommitted changes/);
	fs.writeFileSync(path.join(app.project, 'a.txt'), 'one\ntwo is new\n');
	app.post({ type: 'setMode', sessionId: chat, mode: 'plan' });
	const done = app.next(m => m.type === 'done');
	app.post({ type: 'slash', sessionId: chat, command: '/review' });
	await done;
	const request = model.seen.at(-1);
	assert.match(saidTo(request), /two is new/, 'the diff is attached');
	const offered = (request.tools ?? []).map(t => t.function.name);
	assert.ok(offered.includes('read_file') && !offered.some(n => /write|edit|run_command/.test(n)), `only reading tools: ${offered}`);
	assert.equal(app.last('sessions').sessions[0].mode, 'plan', 'and the chat stays in its mode');

	const explained = app.next(m => m.type === 'done');
	app.post({ type: 'slash', sessionId: chat, command: '/explain @a.txt', mentions: ['a.txt'] });
	await explained;
	assert.match(saidTo(model.seen.at(-1)), /Explain what this code does[\s\S]*@a\.txt/);
	assert.match(saidTo(model.seen.at(-1)), /two is new/);
	model.close();
});

test('each chat keeps its own model; History keeps what a chat needs to go on', async () => {
	const model = await mock(() => 'ok');
	const app = await start({ port: model.port, files: { 'a.txt': 'project copy' }, git: true });
	const plain = app.id();
	app.post({ type: 'setSessionModel', sessionId: plain, provider: 'custom', model: 'mock-model' });
	app.post({ type: 'createSession', activate: true, mode: 'agent', worktree: true });
	const listed = await app.wait(m => m.type === 'sessions' && m.sessions.some(s => s.worktree));
	assert.equal(listed.sessions.find(s => s.id === plain).model, 'mock-model');
	const chat = listed.sessions.find(s => s.worktree);
	fs.writeFileSync(path.join(chat.worktree.path, 'a.txt'), 'worktree copy');
	fs.writeFileSync(path.join(chat.worktree.path, 'only-here.txt'), 'new in the worktree');
	await app.ask('look at @a.txt please', { sessionId: chat.id, mentions: ['a.txt'] });
	assert.match(saidTo(model.seen.at(-1)), /worktree copy/, 'a mention in a worktree chat is the worktree\'s file');
	app.post({ type: 'mentionSearch', sessionId: chat.id, mentionQuery: 'only-here', mentionRequest: 1 });
	assert.deepEqual((await app.wait(m => m.type === 'mentionResults')).items, ['only-here.txt']);

	// The close asks first: the worktree has uncommitted work.
	app.post({ type: 'closeSession', sessionId: chat.id });
	for (let i = 0; i < 50 && !app.requests.some(r => /uncommitted/.test(JSON.stringify(r))); i++) { await sleep(20); }
	const ask = app.requests.find(r => /uncommitted/.test(JSON.stringify(r)));
	const closed = app.next(m => m.type === 'history' && m.history.length === 1);
	await app.controller.handleCall('respond', [ask.id, 'Close and Keep the Folder']);
	const [entry] = (await closed).history;
	app.post({ type: 'restoreSession', historyId: entry.id, mode: 'agent' });
	const reopened = (await app.wait(m => m.type === 'sessions' && m.sessions.some(s => s.id === chat.id))).sessions.find(s => s.id === chat.id);
	assert.deepEqual([reopened.worktree.path, reopened.provider, reopened.model], [chat.worktree.path, 'custom', 'gpt-oss-120b']);
	model.close();
});

test('Auto: Ask reads the project, and /compact works, keeps what it was told to and can be stopped', async () => {
	const model = await mock(r => {
		const last = String(r.messages.at(-1).content);
		return /keep this in particular/.test(last) ? 'SUMMARY: api decisions' : /summar/i.test(last) && r.messages.length > 8 ? { stream: 'SUM', hold: true } : 'ok then';
	});
	const app = await start({ port: model.port, settings: { 'stormcoder.auto.planModel': 'custom:gpt-oss-120b' } });
	const chat = app.id();
	for (let i = 0; i < 8; i++) { await app.ask(`question number ${i} about the code${' and its details'.repeat(150)}`, { provider: '__auto__', model: '' }); }
	assert.ok((model.seen.at(-1).tools ?? []).some(t => t.function.name === 'read_file'), 'an Auto question can look at the files');
	await app.transcript(chat);
	assert.equal(app.last('sessions').sessions[0].provider, '__auto__');

	const done = app.next(m => m.type === 'done');
	app.post({ type: 'slash', sessionId: chat, command: '/compact the API decisions' });
	await done;
	const asked = model.seen.at(-1).messages.at(-1).content;
	assert.match(asked, /in particular, in full detail: the API decisions/);
	assert.ok(app.messages.some(m => m.type === 'compacted' && /SUMMARY/.test(m.summary)));
	await app.ask('and one more question then', { provider: '__auto__', model: '' });
	const said = saidTo(model.seen.at(-1));
	assert.match(said, /SUMMARY: api decisions[\s\S]*and one more question then/);
	assert.doesNotMatch(said, /question number 1 /);

	for (let i = 0; i < 4; i++) { await app.ask(`later question number ${i} on this`, { provider: '__auto__', model: '' }); }
	const stopped = app.next(m => m.type === 'done');
	app.post({ type: 'slash', sessionId: chat, command: '/compact' });
	await app.wait(m => m.type === 'runStart');
	for (let i = 0; i < 100 && !/summar/i.test(String(model.seen.at(-1).messages.at(-1).content)); i++) { await sleep(20); }
	app.post({ type: 'stop', sessionId: chat });
	await stopped;
	assert.match(app.last('info').message, /stopped\. Nothing was changed/);
	model.close();
});

test('chats of an older version move to files of their own once, and a deleted one stays deleted', async () => {
	const model = await mock(() => 'ok');
	const turn = (role, content) => ({ role, content });
	const app = await start({
		port: model.port,
		prepare: async ({ data, project }) => {
			const { createHash } = await import('node:crypto');
			const key = createHash('sha1').update(path.resolve(project).toLowerCase()).digest('hex').slice(0, 16);
			fs.mkdirSync(path.join(data, 'state'), { recursive: true });
			const closed = [
				{ id: 'sold1', title: 'Old one', savedAt: 5, messages: [turn('user', 'find the zebra'), turn('assistant', 'found')] },
				{ id: 'sold2', title: 'Old two', savedAt: 9, messages: [turn('user', 'two')] },
			];
			fs.writeFileSync(path.join(data, 'state', `workspace-${key}.json`), JSON.stringify({
				'stormcoder.activeSkill': ['x'],
				'stormcoder.sessions': { activeSessionId: 'sopen', history: closed, sessions: [{ id: 'sopen', title: 'Open', mode: 'agent', queue: [], messages: [turn('user', 'hi'), { role: 'assistant', content: '' }, turn('assistant', 'hello')] }] },
				'stormcoder.chatHistory': closed,
			}));
		},
	});
	assert.equal(app.id(), 'sopen');
	assert.deepEqual(spoken(await app.transcript('sopen')), ['user: hi', 'assistant: hello']);
	assert.deepEqual(app.last('history').history.map(h => [h.id, h.count]), [['sold2', 1], ['sold1', 2]]);
	const dir = app.chatFiles();
	assert.deepEqual(fs.readdirSync(dir).sort(), ['chat-sold1.json', 'chat-sold2.json', 'chat-sopen.json', 'chats-before-upgrade.json', 'index.json']);
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'chats-before-upgrade.json'), 'utf8')).sessions.sessions[0].id, 'sopen', 'what was there is kept');
	const stateFile = path.join(app.data, 'state', fs.readdirSync(path.join(app.data, 'state')).find(n => n.startsWith('workspace-')));
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8'))), ['stormcoder.activeSkill'], 'and the state file no longer carries it');

	app.post({ type: 'searchHistory', query: 'zebra' });
	assert.deepEqual((await app.wait(m => m.type === 'historyResults')).results, [{ id: 'sold1', snippet: 'find the zebra' }]);
	app.post({ type: 'renameHistory', historyId: 'sold1', title: '  Zebra  hunt ' });
	app.post({ type: 'pinHistory', historyId: 'sold1', pinned: true });
	app.post({ type: 'deleteHistory', historyId: 'sold2' });
	await app.wait(m => m.type === 'history' && m.history.length === 1);
	const copy = JSON.parse(fs.readFileSync(path.join(dir, 'chats-before-upgrade.json'), 'utf8'));
	assert.deepEqual([copy.sessions.sessions, copy.sessions.history, copy.history].map(l => l.map(c => c.id)), [['sopen'], ['sold1'], ['sold1']], 'a deleted chat leaves the copy too, and nothing else does');
	await app.controller.shutdown();
	// The list is only a shortcut: without it everything is found again from the chats.
	fs.writeFileSync(path.join(dir, 'index.json'), '{broken');
	const again = await start({ port: model.port, dirs: app.work });
	assert.deepEqual(again.last('history').history.map(h => [h.id, h.title, h.pinned, h.count]), [['sold1', 'Zebra hunt', true, 2]]);
	assert.deepEqual(again.last('sessions').sessions.map(s => s.id), ['sopen']);
	model.close();
});

test('a chat with damaged pictures or counts opens, and keeps no other chat from being saved', async () => {
	const model = await mock(() => 'answer');
	const app = await start({ port: model.port });
	const chat = app.id();
	await app.ask('first');
	const dir = app.chatFiles();
	await app.controller.shutdown();
	const file = path.join(dir, `chat-${chat}.json`);
	const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
	saved.messages[0].images = 'broken';
	saved.messages[1].images = [null, { data: 5 }, { mimeType: 'image/png', data: 'AAAA' }];
	saved.compactSummary = 'what was said before';
	saved.compactedUpTo = 99;
	fs.writeFileSync(file, JSON.stringify(saved));

	const again = await start({ port: model.port, dirs: app.work });
	assert.deepEqual(spoken(await again.transcript(chat)), ['user: first', 'assistant: answer']);
	await again.ask('second', { sessionId: chat });
	assert.match(saidTo(model.seen.at(-1)), /what was said before[^]*second/, 'the new message is not taken for one that was summarized');
	again.post({ type: 'createSession', activate: true, mode: 'ask' });
	const other = (await again.wait(m => m.type === 'sessions' && m.activeSessionId !== chat)).activeSessionId;
	await again.ask('in another chat', { sessionId: other });
	await again.controller.shutdown();
	const texts = id => JSON.parse(fs.readFileSync(path.join(dir, `chat-${id}.json`), 'utf8')).messages.filter(m => m.role === 'user').map(m => m.content);
	assert.deepEqual([texts(chat), texts(other)], [['first', 'second'], ['in another chat']]);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).open.map(s => s.id), [chat, other]);
	model.close();
});

test('Undo in one chat is not put down to a command another chat is running', async () => {
	const steps = [];
	const model = await mock(() => steps.shift() ?? 'done');
	const app = await start({ port: model.port, files: { 'a.txt': 'one\n' } });
	const first = app.id();
	app.post({ type: 'createSession', activate: true, mode: 'agent' });
	const second = (await app.wait(m => m.type === 'sessions' && m.activeSessionId !== first)).activeSessionId;
	const text = () => fs.readFileSync(path.join(app.project, 'a.txt'), 'utf8');
	steps.push({ tool: { name: 'edit_file', args: { path: 'a.txt', oldText: 'one', newText: 'ONE' } } });
	const { runId } = await app.ask('edit', { sessionId: first, mode: 'agent' });
	fs.writeFileSync(path.join(app.project, 'wait.cjs'), 'const fs = require("fs"); fs.writeFileSync("c.txt", "x"); const t = setInterval(() => { if (fs.existsSync("go")) { clearInterval(t); } }, 20);');
	steps.push({ tool: { name: 'run_command', args: { command: 'node wait.cjs' } } });
	const running = app.ask('run it', { sessionId: second, mode: 'agent' });
	while (!fs.existsSync(path.join(app.project, 'c.txt'))) { await sleep(20); }
	app.post({ type: 'undoRun', sessionId: first, runId });
	await app.wait(m => m.type === 'checkpoint' && m.sessionId === first);
	assert.equal(text(), 'one\n');
	fs.writeFileSync(path.join(app.project, 'go'), '');
	const other = await running;
	app.post({ type: 'undoRun', sessionId: second, runId: other.runId });
	await app.wait(m => m.type === 'checkpoint' && m.sessionId === second);
	assert.ok(!fs.existsSync(path.join(app.project, 'c.txt')));
	assert.equal(text(), 'one\n', 'the first chat\'s change stays undone');
	model.close();
});

process.on('unhandledRejection', () => undefined); // a run left waiting by a failed test
let failed = 0;
const only = process.argv[2];
for (const { name, run } of cases) {
	if (only && !name.includes(only)) { continue; }
	try {
		await run();
	} catch (err) {
		failed++;
		console.error(`FAILED: ${name}\n${err.stack}`);
		if (process.env.DEBUG_CORE) { console.error(lastApp?.messages.filter(m => m.type !== "config").map(m => JSON.stringify(m).slice(0, 300)).join("\n")); }
	}
}
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(bundle, { force: true });
if (failed) { process.exit(1); }
console.log('test-chat-core: all assertions passed');
process.exit(0);
