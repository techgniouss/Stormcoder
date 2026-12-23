/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// What keeps a long agent run on track, end to end through AgentRunner in a real folder: newer
// work is not overwritten, a repeated success is pointed out, a background command reports back,
// and a compaction keeps the request and the checklist.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';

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
	const provider = {
		info: { id: 'fake', label: 'Fake', supportsTools: true, toolModelPatterns: [], visionModelPatterns: opts.blind ? [/vision/] : [], cachesPrompts: opts.caches ?? false },
		async listModels() { return []; },
		async streamChat(req) { req.onToken('SUMMARY OF THE OLD TURNS'); return { truncated: false }; },
		async runAgentStep(req) {
			requests.push(req.messages.map(m => ({ ...m })));
			const next = steps.shift() ?? says('Done.');
			return typeof next === 'function' ? next() : next;
		},
	};
	const runner = new AgentRunner(provider, { confirm: async () => ({ approved: true }), ask: async () => '', owner: 'chat', ...approver }, 60, opts);
	const outcome = await runner.run(opts.seed ?? [{ role: 'system', content: 'S' }, { role: 'user', content: 'do it' }],
		{ model: 'm', apiKey: 'k', baseUrl: '', maxTokens: 1_000, signal: new AbortController().signal },
		{ onStepStart() { }, onToken() { }, onStepEnd() { }, onToolStart() { }, onToolEnd: (c, result, isError) => results.push({ name: c.name, result, isError }), onNote: t => notes.push(t) });
	return { outcome, results, requests, notes };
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
	assert.match(summary.content, /## Your checklist \(current\)\n- \[in_progress\] read the pages\n- \[pending\] write the index/);
}

// 6. Screenshots from an MCP server reach the model, only the newest stay in the conversation, and
//    a model that cannot see them is told so.
{
	const signals = [];
	const mcp = {
		tools: () => [{ name: 'mcp__web__shot', description: 'screenshot', parameters: { type: 'object', properties: {} } }],
		isReadOnly: () => true,
		call: async (_name, args, signal) => { signals.push(signal); return { result: `shot ${args.n}`, isError: false, images: [{ mimeType: 'image/png', data: `P${args.n}`, estimatedTokens: 1_600 }] }; },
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
}

// 7. Nothing the runs started is still there. On Windows a process keeps its working folder locked,
//    so a leftover one shows up as a folder that cannot be removed; name it instead of guessing.
{
	const started = Date.now();
	for (;;) {
		try {
			fs.rmSync(root, { recursive: true, force: true });
			break;
		} catch (err) {
			if (Date.now() - started < 8_000) { await new Promise(r => setTimeout(r, 200)); continue; }
			const list = process.platform === 'win32'
				? spawnSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Where-Object { $_.Name -match "node|bash|sh.exe|cmd|npm|git" } | ForEach-Object { "$($_.ProcessId) parent $($_.ParentProcessId) $($_.CreationDate.ToString("HH:mm:ss.fff")) $($_.Name) $($_.CommandLine)" }'], { encoding: 'utf8' }).stdout
				: '';
			throw new Error(`${err.message}\nThis is ${process.pid}, now ${new Date().toISOString()}. Still running:\n${list}`);
		}
	}
}
console.log('test-long-runs: all assertions passed');
