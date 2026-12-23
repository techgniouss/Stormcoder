/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// What keeps a long agent run on track, end to end through AgentRunner in a real folder: newer
// work is not overwritten, a repeated success is pointed out, a background command reports back,
// and a compaction keeps the request and the checklist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { removeWorkspace } from './remove-workspace.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stormcoder-long-')));
const settings = { 'guardrails.approval': 'yolo', 'agent.commandTimeoutMs': 60_000 };
const file = p => ({ scheme: 'file', fsPath: p, toString: () => `file://${p}` });
const vscodeStub = {
	workspace: {
		workspaceFolders: [{ uri: file(root), name: 'repo' }],
		getConfiguration: () => ({ get: key => settings[key] }),
		isTrusted: true,
		fs: {
			readFile: async u => new Uint8Array(await fs.promises.readFile(u.fsPath)),
			writeFile: async (u, c) => { await fs.promises.mkdir(path.dirname(u.fsPath), { recursive: true }); await fs.promises.writeFile(u.fsPath, c); },
			stat: async u => ({ size: (await fs.promises.stat(u.fsPath)).size, type: 1 }),
		},
	},
	window: {},
	Uri: { file, joinPath: (base, ...parts) => file(path.join(base.fsPath, ...parts)) },
};
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.apply(this, [request, ...rest]);
};
const { AgentRunner } = await import('../out/agent/agentRunner.js');
const { stopBackgroundCommands } = await import('../out/agent/tools.js');
const { WorkLog } = await import('../out/agent/workLog.js');

const put = (rel, text) => fs.writeFileSync(path.join(root, rel), text);
const get = rel => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
const call = (name, args) => ({ id: `c${++n}`, name, args });
/** A step that makes these calls; a function runs first, standing for whatever happens meanwhile. */
const does = (...calls) => ({ content: '', toolCalls: calls });
const says = content => ({ content, toolCalls: [] });

/** Plays `steps` through a runner and returns the tool results and every request sent. */
async function play(steps, opts = {}, approver = {}) {
	const results = [];
	const requests = [];
	const notes = [];
	let summaries = 0;
	const provider = {
		info: { id: 'fake', label: 'Fake', supportsTools: true, toolModelPatterns: [], visionModelPatterns: opts.blind ? [/vision/] : [], cachesPrompts: opts.caches ?? false },
		async listModels() { return []; },
		async streamChat(req) { summaries++; req.onToken('SUMMARY OF THE OLD TURNS'); return { truncated: false }; },
		async runAgentStep(req) {
			requests.push(req.messages.map(m => ({ ...m })));
			opts.onStep?.(req);
			if (opts.stream) { req.onToken('half an answer'); }
			const next = steps.shift() ?? says('Done.');
			return typeof next === 'function' ? next() : next;
		},
	};
	const runner = new AgentRunner(provider, { confirm: async () => ({ approved: true }), ask: async () => '', owner: 'chat', ...approver }, 60, opts);
	const outcome = await runner.run(opts.seed ?? [{ role: 'system', content: 'S' }, { role: 'user', content: 'do it' }],
		{ model: 'm', apiKey: 'k', baseUrl: '', maxTokens: 1_000, signal: new AbortController().signal },
		{ onStepStart() { }, onToken() { }, onStepEnd() { }, onToolStart() { }, onToolEnd: (c, result, isError) => results.push({ name: c.name, result, isError }), onNote: t => notes.push(t) });
	return { outcome, results, requests, notes, summaries };
}

// 1. The user edits a file the agent has read. The agent's full rewrite is refused until it has
//    seen the newer version, and the re-read is allowed rather than answered "nothing changed".
{
	put('notes.md', 'one\n');
	const { results } = await play([
		does(call('read_file', { path: 'notes.md' })),
		() => { put('notes.md', 'one\nthe user added this\n'); return does(call('read_file', { path: 'notes.md' })); },
		() => { put('notes.md', 'one\nthe user added this\nand this\n'); return does(call('write_file', { path: 'notes.md', content: 'agent version\n' })); },
		does(call('read_file', { path: 'notes.md' })),
		does(call('write_file', { path: 'notes.md', content: 'agent version\nthe user added this\nand this\n' })),
		does(call('write_file', { path: 'notes.md', content: 'agent version 2\nthe user added this\nand this\n' })),
	]);
	assert.match(results[1].result, /the user added this/, 'the second read goes to disk');
	assert.strictEqual(results[2].isError, true);
	assert.match(results[2].result, /changed since you last read it/);
	assert.deepStrictEqual(results.slice(3).map(r => r.isError), [false, false, false], 'its own writes are not "changed since"');
	assert.strictEqual(get('notes.md'), 'agent version 2\nthe user added this\nand this\n');
}

// 1a. A small edit goes into the newer version, but does not count as having seen it: a full rewrite
//     from memory is still refused, in this message and in the chat's next one.
{
	put('plan.md', 'title\nbody\n');
	const { results } = await play([
		does(call('read_file', { path: 'plan.md' })),
		() => { put('plan.md', 'title\nbody\nUSER LINE\n'); return does(call('edit_file', { path: 'plan.md', oldText: 'title', newText: 'Title' })); },
		does(call('write_file', { path: 'plan.md', content: 'Title\nbody v2\n' })),
	]);
	assert.deepStrictEqual(results.map(r => r.isError), [false, false, true]);
	assert.strictEqual(get('plan.md'), 'Title\nbody\nUSER LINE\n');

	await play([does(call('write_file', { path: 'later.md', content: 'v1\n' }))]);
	put('later.md', 'v1\nmine\n');
	const next = await play([does(call('write_file', { path: 'later.md', content: 'v2\n' }))]);
	assert.strictEqual(next.results[0].isError, true, 'the chat remembers across messages');
	const other = await play([does(call('write_file', { path: 'later.md', content: 'v2\n' }))], {}, { owner: 'another chat' });
	assert.strictEqual(other.results[0].isError, false);

	// A notebook edited by the user while the approval card is open is left as they made it.
	const nb = text => `${JSON.stringify({ cells: [{ cell_type: 'code', metadata: {}, source: [text], outputs: [], execution_count: null }], nbformat: 4, nbformat_minor: 4 }, null, 1)}\n`;
	put('n.ipynb', nb('a = 1'));
	settings['guardrails.approval'] = 'always';
	const card = await play([does(call('edit_notebook', { path: 'n.ipynb', cell: 0, source: 'a = 2' }))], {}, { confirm: async () => { put('n.ipynb', nb('a = 1 # mine')); return { approved: true }; } });
	settings['guardrails.approval'] = 'yolo';
	assert.strictEqual(card.results[0].isError, true);
	assert.match(get('n.ipynb'), /# mine/);
}

// 1b. The host's folder watch wraps each command that may change files, through the runner.
{
	const seen = [];
	await play([
		does(call('run_command', { command: 'node -e "1"' })), does(call('run_command', { command: 'git status' })),
		does(call('run_command', { command: 'node -e "2"', background: true })), says('Done.'),
	], {}, { watchCommand: async uri => { seen.push(uri.fsPath); return async () => { seen.push('over'); return undefined; }; }, commandUnwatched: () => seen.push('background') });
	assert.deepStrictEqual(seen, [root, 'over', 'background']);
	stopBackgroundCommands();
}

// 2. The user edits the file while the approval card is open: what was approved no longer applies.
{
	settings['guardrails.approval'] = 'always';
	put('card.txt', 'before\n');
	const edits = { confirm: async () => { put('card.txt', 'before\nuser\n'); return { approved: true }; } };
	const { results } = await play([
		does(call('edit_file', { path: 'card.txt', oldText: 'before', newText: 'after' })),
	], {}, edits);
	assert.match(results[0].result, /changed while the edit was waiting for approval/);
	assert.strictEqual(get('card.txt'), 'before\nuser\n');
	settings['guardrails.approval'] = 'yolo';
}

// 3. The same command succeeding over and over is pointed out at 3, 5 and 8, and never refused.
{
	const same = Array.from({ length: 8 }, () => does(call('run_command', { command: 'node -p 1' })));
	const { results } = await play(same);
	assert.deepStrictEqual(results.map(r => /in a row/.test(r.result)), [false, false, true, false, true, false, false, true]);
	assert.ok(results.every(r => !r.isError));
	// Anything else in between starts the count again.
	const mixed = await play([1, 2, 'x', 1, 2].map(k => does(call('run_command', { command: k === 'x' ? 'node -p 2' : 'node -p 1' }))));
	assert.ok(mixed.results.every(r => !/in a row/.test(r.result)));
}

// 4. A slow test run moves to the background: that is not a passed check. When it ends the agent is
//    told, once, and then it counts, so the agent is not asked to run the tests again.
{
	put('package.json', JSON.stringify({ scripts: { test: 'node slow.js' } }));
	put('slow.js', "setTimeout(() => console.log('12 passing'), 2500);");
	settings['agent.commandTimeoutMs'] = 1_000;
	const wait = ms => new Promise(r => setTimeout(r, ms));
	const { requests, results, outcome } = await play([
		does(call('write_file', { path: 'code.js', content: '1' })),
		does(call('run_command', { command: 'npm test' })),
		async () => { await wait(4_500); return does(call('list_dir', { path: '.' })); },
		says('All tests pass.'),
	]);
	assert.match(results[1].result, /moved to the background/);
	const told = requests.at(-1).filter(m => m.role === 'user' && /Automatic notice/.test(m.content));
	assert.strictEqual(told.length, 1);
	assert.match(told[0].content, /12 passing/);
	assert.strictEqual(outcome.reason, 'done');
	assert.ok(!requests.flat().some(m => /never ran a command to check them/.test(m.content)), 'the finished run counts as the check');

	// Ending the turn while it still runs is not a check, and what the run left behind is stopped.
	const early = await play([
		does(call('write_file', { path: 'code.js', content: '2' })),
		does(call('run_command', { command: 'npm test' })),
		says('All tests pass.'),
	]);
	assert.ok(early.requests.at(-1).some(m => /never ran a command to check them/.test(m.content)), 'the agent is asked to check');

	// Files changed through an MCP tool after the tests started: those tests checked something older.
	const mcp = { tools: () => [{ name: 'mcp__fs__write', description: 'w', parameters: { type: 'object', properties: {} } }], isReadOnly: () => false, call: async () => ({ result: 'written', isError: false }) };
	const older = await play([
		does(call('write_file', { path: 'code.js', content: '3' })),
		does(call('run_command', { command: 'npm test' })),
		does(call('mcp__fs__write', {})),
		async () => { await wait(4_500); return does(call('list_dir', { path: '.' })); },
		says('All tests pass.'),
	], { mcp });
	assert.ok(older.requests.at(-1).some(m => /never ran a command to check them/.test(m.content)), 'an older check does not count');

	// The journal does not record a check that only moved to the background as passed.
	const log = new WorkLog();
	log.record({ id: '1', name: 'write_file', args: { path: 'code.js', content: '3' } }, 'Wrote', false);
	log.record({ id: '2', name: 'run_command', args: { command: 'npm test' } }, results[1].result, false);
	assert.strictEqual(log.verified(), false);
	settings['agent.commandTimeoutMs'] = 60_000;
	stopBackgroundCommands();
}

// 5. A follow-up request in a chat with history survives a compaction word for word, with the open
//    checklist under the summary.
{
	fs.mkdirSync(path.join(root, 'pages'), { recursive: true });
	for (let i = 0; i < 14; i++) { put(`pages/${i}.txt`, `page ${i} ${'x'.repeat(9_000)}`); }
	const { requests, notes } = await play([
		does(call('update_todos', { todos: [{ content: 'read the pages', status: 'in_progress' }, { content: 'write the index', status: 'pending' }] })),
		...Array.from({ length: 14 }, (_, i) => does(call('read_file', { path: `pages/${i}.txt` }))),
		says('Done.'),
	], {
		caches: true, contextWindow: 32_000, maxContextTokens: 24_000, keepHead: 2,
		seed: [{ role: 'system', content: 'S' }, { role: 'user', content: 'an earlier question' }, { role: 'assistant', content: 'an earlier answer' }, { role: 'user', content: 'INDEX THE PAGES, and never touch page 3' }],
	});
	assert.ok(notes.some(t => /Compacted the conversation/.test(t)), 'the run did compact');
	const last = requests.at(-1);
	assert.ok(last.some(m => m.content === 'INDEX THE PAGES, and never touch page 3'), 'the request is still there');
	const summary = last.find(m => m.content.includes('SUMMARY OF THE OLD TURNS'));
	assert.strictEqual(last.filter(m => /## Your checklist \(current\)/.test(m.content)).length, 1);
	assert.match(summary.content, /## Your checklist \(current\)\n- \[in_progress\] read the pages\n- \[pending\] write the index/);
}

// 6. Screenshots from an MCP server reach the model, only the newest stay in the conversation, and
//    a model that cannot see them is told so.
{
	const signals = [];
	const mcp = {
		tools: () => [{ name: 'mcp__web__shot', description: 'screenshot', parameters: { type: 'object', properties: {} } }],
		isReadOnly: () => true,
		call: async (_name, args, { signal }) => { signals.push(signal); return { result: `shot ${args.n}`, isError: false, images: [{ mimeType: 'image/png', data: `P${args.n}`, estimatedTokens: 1_600 }] }; },
	};
	const shots = () => [...Array.from({ length: 9 }, (_, i) => does(call('mcp__web__shot', { n: i + 1 }))), says('Done.')];
	const seen = await play(shots(), { mcp });
	const pictures = seen.requests.map(r => r.flatMap(m => (m.images ?? []).map(i => i.data)));
	assert.deepStrictEqual(pictures[1], ['P1'], 'the picture is in the very next request');
	assert.ok(pictures.every(p => p.length <= 4), `never more than four at once: ${JSON.stringify(pictures)}`);
	assert.ok(pictures.at(-1).includes('P9'), 'the ninth is shown too: these do not run out');
	assert.ok(seen.requests.at(-1).some(m => /An older MCP picture was here/.test(m.content)));
	assert.ok(signals.every(s => s instanceof AbortSignal), 'Stop reaches the server');

	const blind = await play(shots().slice(-2), { mcp, blind: true });
	assert.ok(blind.requests.every(r => r.every(m => !m.images)), 'no picture goes to a text-only model');
	assert.match(blind.results[0].result, /cannot view images/);

	// A model that turns out not to take pictures: the run drops them and goes on.
	const refused = await play([
		shots()[0],
		() => { throw new Error('Fake request failed (HTTP 400): image input is not supported'); },
		shots()[1], says('Done.'),
	], { mcp });
	assert.strictEqual(refused.outcome.reason, 'done', JSON.stringify(refused.outcome));
	assert.ok(refused.requests.slice(2).every(r => r.every(m => !m.images)), 'and no more are sent');
	assert.ok(refused.notes.some(t => /did not accept the pictures/.test(t)));

	// A local server says it as a 500. A refusal that names something else costs these pictures only.
	const local = await play([shots()[0], () => { throw new Error('Fake: request failed (HTTP 500). image input is not supported - hint: you may need to provide the mmproj'); }, says('Done.')], { mcp });
	assert.strictEqual(local.outcome.reason, 'done', JSON.stringify(local.outcome));
	assert.ok(local.requests[2].every(m => !m.images));
	const other = await play([shots()[0], () => { throw new Error('Fake: request failed (HTTP 400). invalid request'); }, shots()[1], says('Done.')], { mcp });
	assert.strictEqual(other.outcome.reason, 'done', JSON.stringify(other.outcome));
	assert.deepStrictEqual(other.requests.at(-1).flatMap(m => (m.images ?? []).map(i => i.data)), ['P2'], 'the next picture is still shown');

	// Too large to send: the pictures go before the conversation does.
	const large = await play([shots()[0], () => { throw new Error('Fake: request too large (HTTP 413) — it exceeded the per-request allowance.'); }, says('Done.')], { mcp });
	assert.strictEqual(large.outcome.reason, 'done', JSON.stringify(large.outcome));
	assert.ok(!large.notes.some(t => /budget cut/.test(t)) && large.requests[2].every(m => !m.images));

	// Many at once: the last ones are sent, and the model is told there were more.
	const many = await play([does(...Array.from({ length: 9 }, (_, i) => call('mcp__web__shot', { n: i + 1 }))), says('Done.')], { mcp });
	const turn = many.requests[1].find(m => m.images);
	assert.deepStrictEqual(turn.images.map(i => i.data), ['P4', 'P5', 'P6', 'P7', 'P8', 'P9']);
	assert.match(turn.content, /The last 6 of 9/);
}

// 6a. A key that runs out in the middle of an answer is replaced like one refused at the start.
{
	const keys = [];
	const used = await play([() => { throw new Error('Fake: rate limited (HTTP 429)'); }, says('Done.')], { onKeyFailure: () => 'k2', onStep: r => keys.push(r.apiKey), stream: true });
	assert.strictEqual(used.outcome.reason, 'done');
	assert.deepStrictEqual(keys, ['k', 'k2']);
}

// 6b. A file that changed after the model was told to stop re-reading it can be read again.
{
	put('watch.txt', 'one\n');
	const again = () => does(call('read_file', { path: 'watch.txt' }));
	const { results } = await play([again(), again(), again(), again(), again(), () => { put('watch.txt', 'one\ntwo\n'); return again(); }, says('Done.')]);
	assert.match(results.at(-1).result, /two/, JSON.stringify(results.map(r => r.result.slice(0, 60))));
}

// 6c. A summary that would not be shorter is not asked for, so it never counts as a failing summarizer.
{
	fs.mkdirSync(path.join(root, 'small'));
	for (let i = 0; i < 8; i++) { put(`small/${i}.txt`, `s${i}`); }
	const { notes, summaries } = await play([
		...Array.from({ length: 8 }, (_, i) => does(call('read_file', { path: `small/${i}.txt` }))), says('Done.'),
	], { caches: true, contextWindow: 32_000, maxContextTokens: 24_000, keepHead: 2, seed: [{ role: 'system', content: 'S' }, { role: 'user', content: 'x'.repeat(95_000) }] });
	assert.strictEqual(summaries, 0, notes.join('\n'));
}

// 6d. Compacting a chat a second time: the store gets the new summary, and the request no longer
//     carries the old one.
{
	const { ChatViewProvider } = await import('../out/chatViewProvider.js');
	const { COMPACT_MARKER } = await import('../out/agent/compaction.js');
	const applied = [];
	const host = {
		registry: { getApiKey: async () => 'k', noteApiKeySuccess() { }, cooldowns: { clear() { } } },
		configuredContextTokens: () => 24_000, windowFor: () => 32_000,
		sessionStore: { compactionBasis: () => undefined, compactedBefore: () => undefined, applyCompaction: (_id, summary, replaced) => applied.push({ summary, replaced }) },
	};
	const provider = { info: { id: 'fake', label: 'Fake' }, async streamChat(req) { req.onToken('NEW SUMMARY'); return { truncated: false }; } };
	const old = { role: 'user', content: `${COMPACT_MARKER}\n\nOLD SUMMARY` };
	const turns = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `${i} ${'x'.repeat(4_000)}` }));
	const posts = [];
	const sent = await ChatViewProvider.prototype.compactHistory.call(host, provider, [{ role: 'system', content: 'S' }, old, ...turns], 2,
		{ model: 'm', apiKey: 'k', baseUrl: '', maxTokens: 1_000, signal: new AbortController().signal }, p => posts.push(p), 'chat');
	assert.strictEqual(applied.length, 1);
	assert.match(applied[0].summary, /NEW SUMMARY/);
	assert.strictEqual(posts.find(p => p.type === 'compacted').summary, applied[0].summary);
	assert.ok(!sent.includes(old), 'the old summary is not sent as well');
	assert.match(sent[1].content, /NEW SUMMARY/, 'the new one stands where it did, in the protected head');
	assert.strictEqual(sent.at(-1), turns.at(-1));
}

// 6e. Searching kept output: the match itself always shows, also inside one very long line.
{
	const { OutputStore } = await import('../out/agent/outputStore.js');
	const store = new OutputStore();
	const wide = 'w'.repeat(1_900);
	const id = store.save([wide, wide, `${'a'.repeat(1_500)}NEEDLE${'b'.repeat(400)}`, wide].join('\n'));
	assert.match(store.read(id, { query: 'needle', maxChars: 600 }).result, /3: .*NEEDLE/);
	const cut = store.save(`${'a'.repeat(1_997)}NEEDLE${'😀'.repeat(3_000)}`);
	assert.match(store.read(cut, { query: 'needle' }).result, /1 matching line/);
	assert.match(store.read(cut, { query: 'needle', maxChars: 600 }).result, /aNEE/);
	assert.ok([1, 2, 3, 4].every(offset => store.read(cut, { offset, limit: 1 }).result.isWellFormed()));
	assert.match(store.read(id, { offset: 1, limit: 1, maxChars: 600 }).result, /1300 more characters/);
	// Dropped to save memory since: kept again rather than named by an id that leads nowhere.
	const first = store.forCall('c1', 'the text');
	for (let i = 0; i < 7; i++) { store.save('z'.repeat(4_000_000)); }
	assert.strictEqual(store.read(first, {}).isError, true);
	assert.strictEqual(store.read(store.forCall('c1', 'the text'), {}).isError, false);
}

// 7. Nothing the runs started is still there.
await removeWorkspace(root);
console.log('test-long-runs: all assertions passed');
