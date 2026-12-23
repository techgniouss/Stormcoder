/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// What the agent loop makes of a model's reply, with the real tools on the real host: other
// products' tool names, apply_patch, a reply cut off in its last call, when a finished run is asked
// to go on, what a sub-agent is told, and a checklist carried over to "continue".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-loop-')));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(root, 'host/vscode.ts'))};\nexport { configureHost } from ${JSON.stringify(path.join(root, 'host/env.ts'))};\n`);
await esbuild.build({ entryPoints: [entry], outfile: path.join(tmp, 'host.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const require = createRequire(import.meta.url);
const vs = require(path.join(tmp, 'host.cjs'));

const ws = path.join(tmp, 'ws');
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true }); fs.writeFileSync(path.join(ws, rel), text); };
const read = rel => fs.existsSync(path.join(ws, rel)) ? fs.readFileSync(path.join(ws, rel), 'utf8') : undefined;
write('package.json', JSON.stringify({ scripts: { build: 'node -e 0' } }));
write('AGENTS.md', 'Use pnpm, never npm.');
write('a.ts', 'export const a = 1;\n');
vs.configureHost({
	appRoot: root, userDataDir: path.join(tmp, 'data'), workspaceFolder: ws, workspaceTrusted: true, uriScheme: 't', appVersion: 't',
	request: async () => undefined, notify: () => { }, postToView: () => { }, setViewHtml: () => { }, openExternal: async () => true,
	readClipboard: async () => '', writeClipboard: async () => { }, encrypt: s => Buffer.from(s), decrypt: b => String(b),
});
vs.createContext();
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vs : load.apply(this, [request, ...rest]); };

const { AgentRunner } = require('../out/agent/agentRunner.js');
const { loadGuardrails } = require('../out/agent/guardrails.js');
const { todosToResume } = require('../out/persona/todos.js');
const { WorkLog } = require('../out/agent/workLog.js');
const guardrails = { ...loadGuardrails(), approval: 'yolo' };
const approver = { confirm: async () => ({ approved: true }), ask: async () => '' };

/** Runs `steps` (replies, or functions of the request) and returns everything the run did. */
async function drive(steps, opts = {}, request = 'go') {
	const queue = [...steps];
	const requests = [];
	const provider = {
		info: { id: 'f', label: 'F', supportsTools: true, toolModelPatterns: [], visionModelPatterns: [] },
		async listModels() { return []; },
		async runAgentStep(req) {
			requests.push(structuredClone(req.messages));
			const next = queue.shift() ?? { content: 'Done.', toolCalls: [] };
			return typeof next === 'function' ? next(req) : next;
		},
	};
	const ends = [];
	const callbacks = { onStepStart() { }, onToken() { }, onStepEnd() { }, onToolStart() { }, onToolEnd: (call, result, isError) => ends.push({ name: call.name, args: call.args, result, isError }), onNote() { } };
	const outcome = await new AgentRunner(provider, approver, 20, { guardrails, ...opts })
		.run([{ role: 'system', content: 's' }, { role: 'user', content: request }], { model: 'm', apiKey: 'k', baseUrl: 'u', maxTokens: 100, signal: new AbortController().signal }, callbacks);
	return { outcome, requests, ends };
}
let n = 0;
const call = (name, args) => ({ id: `c${n++}`, name, args });
const step = (...toolCalls) => ({ content: '', toolCalls });
const say = content => ({ content, toolCalls: [] });

// 1. Another product's tool name runs our tool, is recorded under its name, and is no way around a
//    read-only run.
{
	const { ends, requests } = await drive([step(call('bash', { command: 'echo hello' }), call('Read', { file_path: 'a.ts' })), say('Finished.')]);
	assert.deepStrictEqual(ends.map(e => [e.name, e.isError]), [['run_command', false], ['read_file', false]]);
	assert.match(ends[0].result, /hello/);
	assert.deepStrictEqual(requests[1].find(m => m.role === 'assistant').toolCalls.map(c => c.name), ['run_command', 'read_file']);

	const before = read('a.ts');
	const locked = await drive([step(call('bash', { command: 'echo no > made.txt' }), call('str_replace', { path: 'a.ts', old_str: '1', new_str: '2' }), call('apply_patch', { input: '*** Begin Patch\n*** Add File: made.txt\n+x\n*** End Patch' }))], { readOnly: true });
	assert.ok(locked.ends.every(e => e.isError && /not available in this run \(read-only mode\)/.test(e.result)), JSON.stringify(locked.ends));
	assert.strictEqual(read('a.ts'), before);
	assert.strictEqual(read('made.txt'), undefined);

	const written = await drive([say('```json\n{"name": "bash", "arguments": {"command": "echo from-text"}}\n```'), say('Finished.')]);
	assert.match(written.ends[0]?.result ?? '', /from-text/, 'the same names count in a call written as text');
}

// 2. apply_patch: one call, one result per file, each with an id of its own.
{
	const { ends, requests } = await drive([step(call('apply_patch', { input: '*** Begin Patch\n*** Update File: a.ts\n@@\n-export const a = 1;\n+export const a = 2;\n*** Add File: p/new.md\n+hi\n*** End Patch' })), say('Finished.')]);
	assert.deepStrictEqual(ends.map(e => [e.name, e.isError]), [['edit_file', false], ['write_file', false]]);
	assert.strictEqual(read('a.ts'), 'export const a = 2;\n');
	assert.strictEqual(read('p/new.md'), 'hi\n');
	const ids = requests[1].find(m => m.role === 'assistant').toolCalls.map(c => c.id);
	assert.deepStrictEqual(requests[1].filter(m => m.role === 'tool').map(m => m.toolCallId), ids);
	assert.strictEqual(new Set(ids).size, 2);
}

// 3. Cut off in the third call: the first two run, the third is refused and its arguments are not kept.
{
	const big = 'x'.repeat(2_000);
	const { ends, requests } = await drive([{ ...step(call('write_file', { path: 'one.md', content: '1' }), call('write_file', { path: 'two.md', content: '2' }), call('write_file', { path: 'three.md', content: big })), truncated: true }, say('Finished.')]);
	assert.deepStrictEqual(ends.map(e => e.isError), [false, false, true]);
	assert.deepStrictEqual([read('one.md'), read('two.md'), read('three.md')], ['1', '2', undefined]);
	assert.match(ends[2].result, /The other calls of that reply did run/);
	assert.ok(!JSON.stringify(requests[1]).includes(big));
	assert.strictEqual(requests[1].filter(m => m.role === 'tool').length, 3);
	// Work that gets done keeps the run alive; nothing but cut calls still ends it after four.
	const cutEach = i => ({ ...step(call('write_file', { path: `ok${i}.md`, content: 'x' }), call('write_file', { path: 'big.md', content: big })), truncated: true });
	assert.strictEqual((await drive([0, 1, 2, 3, 4, 5].map(cutEach))).outcome.reason, 'done');
	assert.strictEqual(read('ok5.md'), 'x');
}

// 4. A finished answer is not asked whether it is finished; an announced action still is.
for (const [closing, requests] of [
	['The bug was a missing await. Let me know if you want anything else.', 1],
	['Fixed. I can run the tests if you want.', 1],
	['Start with `npm run dev` and open the page.', 1],
	['Now I have fixed it.', 1],
	['It works now. If you like, I\'ll add a test for it.', 1],
	['The key is missing. Would you like me to add one?', 1],
	['I will explain: the cache was stale. That made the page old. It is fixed.', 1],
	['Let me look at the config.', 2],
	['I found it. Now I\'ll update the config.', 2],
	['I\'ll change the handler as follows:\n```ts\nfoo();\n```', 2],
	['I am going to do these:\n1. read the file\n2. fix the import\n3. run the build', 2],
]) {
	const run = await drive([say(closing), say('Done.')]);
	assert.strictEqual(run.requests.length, requests, closing);
}

// 5. A change to prose or a picture asks for no build; a change to code does.
{
	assert.strictEqual((await drive([step(call('write_file', { path: 'README.md', content: '# Hi\n' })), say('Updated the readme.')])).requests.length, 2);
	const code = await drive([step(call('write_file', { path: 'b.ts', content: 'x\n' })), say('Updated the code.')]);
	assert.match(code.requests[2].at(-1).content, /npm run build/);
	// Writing the notes after a green build does not undo it.
	assert.strictEqual((await drive([step(call('write_file', { path: 'b.ts', content: 'y\n' }), call('run_command', { command: 'npm run build' }), call('write_file', { path: 'NOTES.md', content: 'n' })), say('Finished.')])).requests.length, 2);
}

// 6. After the user steers, a search may be repeated: they may have changed the files.
{
	const steering = [[], [], ['I changed it, look again.']];
	const find = () => step(call('search_files', { query: 'FRESH' }));
	const { ends } = await drive([find(), () => { write('fresh.md', 'FRESH\n'); return find(); }, find(), say('Finished.')], { steering: () => steering.shift() ?? [] });
	assert.match(ends[1].result, /already ran/);
	assert.match(ends[2].result, /fresh\.md:1: FRESH/);
}

// 7. A sub-agent is told where it works, and one that writes gets the project's rules.
{
	const prompts = [];
	const look = req => { prompts.push(req.messages[0].content); return say('Finished.'); };
	await drive([step(call('spawn_subagent', { goal: 'write it' })), look, step(call('spawn_subagent', { goal: 'look', readOnly: true })), look, say('Finished.')]);
	for (const prompt of prompts) {
		assert.ok(prompt.includes(`Workspace root: ${ws}`), prompt);
		assert.match(prompt, /Platform: \w+[\s\S]*Shell for run_command: /);
	}
	assert.match(prompts[0], /## Project rules \(must follow\)[\s\S]*Use pnpm, never npm\./);
	assert.doesNotMatch(prompts[1], /pnpm/, 'one that only reads has no use for them');
}

// 8. "continue" takes the open checklist along: the run is held to it, and the next message is told.
{
	const open = [{ content: 'first', status: 'completed' }, { content: 'second', status: 'pending' }];
	const messages = text => [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'x' }, { role: 'user', content: text }];
	for (const text of ['continue', 'Continue.', 'ok, go on with the rest', 'please finish it']) {
		assert.deepStrictEqual(todosToResume(open, messages(text)), open, text);
	}
	for (const text of ['Rename the button', 'why does it continue after an error?', `continue ${'and change something else '.repeat(6)}`]) {
		assert.deepStrictEqual(todosToResume(open, messages(text)), [], text);
	}
	assert.deepStrictEqual(todosToResume([open[0]], messages('continue')), [], 'a finished list is not brought back');
	const resumed = await drive([say('All good.'), step(call('update_todos', { items: open.map(t => ({ ...t, status: 'completed' })) })), say('Finished.')], { todos: open }, 'continue');
	assert.match(resumed.requests[1].at(-1).content, /open items:\n- \[pending\] second/);
	assert.strictEqual(resumed.requests.length, 3);

	const log = new WorkLog();
	log.record({ id: '1', name: 'update_todos', args: { items: open } }, 'ok', false);
	assert.strictEqual(log.render(), '- checklist when the run ended:\n  - [completed] first\n  - [pending] second');
	log.record({ id: '2', name: 'update_todos', args: { items: [open[0]] } }, 'ok', false);
	assert.strictEqual(log.render(), '', 'a finished one is not worth telling');
}

// 9. A hook does not see the app's provider keys either, and `make` is suggested by target only.
{
	const { runHooks } = require('../out/agent/hooks.js');
	const { detectVerificationCommands } = require('../out/agent/tools.js');
	write('hook.js', "console.log('key ' + (process.env.OPENAI_API_KEY ?? 'unset')); process.exit(2);");
	process.env.OPENAI_API_KEY = 'sk-1';
	const out = await runHooks([{ event: 'PreToolUse', command: 'node hook.js' }], 'PreToolUse', { tool: 'x' }, ws);
	delete process.env.OPENAI_API_KEY;
	assert.match(out.feedback, /key unset/);

	const make = async text => { write('Makefile', text); return (await detectVerificationCommands()).map(c => c.command).filter(c => c.startsWith('make')); };
	assert.deepStrictEqual(await make('install:\n\tcp a b\n'), []);
	assert.deepStrictEqual(await make('install:\n\tcp a b\ntest: build\n\tgo test\n'), ['make test']);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-loop-calls: all assertions passed');
