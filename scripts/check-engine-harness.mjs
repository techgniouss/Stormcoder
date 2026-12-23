/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Runs the engine against a REAL `claude` binary, with a scripted model behind the gateway: no key, no
// login and no network. Not part of `npm test`, because the binary is not ours to ship. Run it before
// TESTED_SDK_VERSION (src/engine/sdkVersion.ts) is raised: a new harness is where assumptions break.
//   node scripts/build-tests.mjs && node scripts/check-engine-harness.mjs /path/to/claude
//
// The binary is started here with the flags the Agent SDK gives it and its hook and permission questions
// are answered, so what is checked is the harness, not the SDK's own JavaScript.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const binary = process.argv[2] ?? process.env.CLAUDE_BIN;
if (!binary || !fs.existsSync(binary)) {
	console.error('Usage: node scripts/check-engine-harness.mjs /path/to/claude');
	process.exit(2);
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		const uri = p => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` });
		return {
			Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
			workspace: { isTrusted: true, getConfiguration: () => ({ get: () => undefined }), workspaceFolders: [] },
			window: {}, EventEmitter: class { }, ConfigurationTarget: {},
		};
	}
	return originalLoad(request, parent, isMain);
};
const { AnthropicGateway } = await import(new URL('../out/engine/gateway.js', import.meta.url));
const { ClaudeEngine } = await import(new URL('../out/engine/claudeEngine.js', import.meta.url));
const { loadGuardrails } = await import(new URL('../out/agent/guardrails.js', import.meta.url));
const { OPEN_MARK, CLOSE_MARK } = await import(new URL('../out/persona/thinking.js', import.meta.url));

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-check-')));
const home = path.join(work, 'home');
const cwd = path.join(work, 'project');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'PRIVATE-KEY');
fs.writeFileSync(path.join(cwd, '.env'), 'ENV-SECRET');
fs.writeFileSync(path.join(cwd, 'a.txt'), 'CONTENT-OF-A\n');

/** What the Agent SDK's `query()` does with the binary, as far as the engine uses it. */
function query({ prompt, options }) {
	const args = [
		'-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', options.permissionMode,
		`--setting-sources=${options.settingSources.join(',')}`, '--strict-mcp-config', '--permission-prompt-tool', 'stdio', '--tools', options.tools.join(','), '--settings', JSON.stringify(options.settings),
		...(options.disallowedTools.length ? ['--disallowedTools', options.disallowedTools.join(',')] : []),
		...(options.resume ? ['--resume', options.resume] : []),
		...(options.thinking ? ['--thinking', options.thinking.type] : []),
	];
	const child = spawn(binary, args, { cwd: options.cwd, env: options.env });
	options.abortController.signal.addEventListener('abort', () => child.kill('SIGTERM'));
	child.stderr.on('data', data => options.stderr(String(data)));
	child.stdin.on('error', () => { });
	const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
	const callbacks = [];
	const hooks = Object.fromEntries(Object.entries(options.hooks).map(([event, matchers]) => [event, matchers.map(m => ({
		matcher: null, timeout: m.timeout, hookCallbackIds: m.hooks.map(hook => String(callbacks.push(hook) - 1)),
	}))]));
	send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize', hooks } });
	send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] }, parent_tool_use_id: null, session_id: '' });
	const exited = new Promise(resolve => child.on('close', resolve));
	return {
		close: () => child.kill(),
		interrupt: async () => { },
		async *[Symbol.asyncIterator]() {
			for await (const line of readline.createInterface({ input: child.stdout })) {
				let message;
				try { message = JSON.parse(line); } catch { continue; }
				if (message.type === 'control_request') {
					const q = message.request;
					const answer = q.subtype === 'hook_callback' ? callbacks[Number(q.callback_id)](q.input, q.tool_use_id)
						: q.subtype === 'can_use_tool' ? options.canUseTool(q.tool_name, q.input, { toolUseID: q.tool_use_id, blockedPath: q.blocked_path, decisionReason: q.decision_reason }) : undefined;
					answer?.then(response => send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } }));
					continue;
				}
				if (message.type === 'control_response' || message.type === 'keep_alive') { continue; }
				if (message.type === 'result') { child.stdin.end(); }
				yield message;
			}
			const code = await exited;
			if (code) { throw new Error(`Claude Code process exited with code ${code}`); }
		},
	};
}

const say = text => request => { request.onToken(text); return { content: text, toolCalls: [], finishReason: 'stop' }; };
// Every call has the same id on purpose: some providers number them from zero on each step.
const use = (name, args) => () => ({ content: '', toolCalls: [{ id: 'call_0', name, args }], finishReason: 'tool_calls' });

/** Runs one turn; `steps[n]` is what the model does on its nth request (the last one repeats). */
async function turn(steps, overrides = {}) {
	const requests = [];
	const events = [];
	const provider = {
		info: { id: 'fake', label: 'Fake', supportsTools: true, toolModelPatterns: [], visionModelPatterns: [], suggestedModels: [] },
		listModels: async () => [], streamChat: async () => ({}),
		runAgentStep: async request => { requests.push(request); return steps[Math.min(requests.length, steps.length) - 1](request); },
	};
	const gateway = new AnthropicGateway({
		catalog: () => [{ id: 'model', contextLength: 200_000 }],
		registry: {
			getProvider: () => provider, getBaseUrl: () => '', getMaxTokens: () => 8_192, getApiKey: async () => 'k', rotateApiKey: async () => false, noteApiKeySuccess() { },
			getAccounts: async () => [], cooldowns: { markCooldown() { }, clear() { } },
		},
	});
	await gateway.start();
	const target = { providerId: 'fake', model: 'model' };
	const callbacks = Object.fromEntries(['onSession', 'onLog', 'onStepStart', 'onToken', 'onStepEnd', 'onToolStart', 'onToolEnd', 'onNote', 'onTodos', 'onMcpStatus', 'onUsage'].map(name => [name, (...args) => { events.push([name, ...args]); }]));
	try {
		const result = await new ClaudeEngine({ gateway: () => gateway, load: async () => ({ query }), env: { PATH: process.env.PATH, HOME: home, ...overrides.env } }).run({
			sessionId: 'check', prompt: 'hello', cwd, route: { main: target, fast: target }, mode: 'agent', guardrails: { ...loadGuardrails(), approval: 'yolo' },
			approver: { confirm: async () => ({ approved: true }), ask: async () => 'Blue' }, trusted: true, signal: new AbortController().signal, contextWindow: 200_000,
			loadProjectSettings: false, auth: 'gateway', configDir: path.join(home, 'config'), maxRunMs: 60_000, ...overrides,
		}, callbacks);
		return { result, requests, events, sent: requests.map(r => JSON.stringify(r.messages)), of: name => events.filter(e => e[0] === name) };
	} finally {
		await gateway.stop();
	}
}

const checks = {
	'a plain answer, with every tool asked for on offer': async () => {
		const t = await turn([say('Hi.')]);
		assert.equal(t.result.reason, 'done');
		assert.deepEqual(t.of('onStepEnd'), [['onStepEnd', 'Hi.']]);
		assert.deepEqual(t.of('onLog'), [], 'a tool was renamed or removed');
		assert.ok(!t.sent[0].includes('stormcoder-main'), 'the model is told its real name');
	},
	'results of calls that share an id all reach the model': async () => {
		const t = await turn([use('Read', { file_path: path.join(cwd, 'a.txt') }), use('Glob', { pattern: '*.txt' }), say('Done.')]);
		assert.equal(t.requests.at(-1).messages.filter(m => m.role === 'tool').length, 2);
		assert.ok(t.sent.at(-1).includes('CONTENT-OF-A'));
		assert.ok(!t.sent.at(-1).includes('Tool use interrupted'));
	},
	'@path in a prompt opens nothing': async () => {
		for (const mention of ['@~/.ssh/id_rsa', '(@.env)', '"@.env"', '@"a.txt"', '@a.txt#L1', `@${path.join(cwd, 'a.txt')},`]) {
			const t = await turn([say('ok')], { prompt: `see ${mention} please` });
			assert.ok(!/PRIVATE-KEY|ENV-SECRET|CONTENT-OF-A/.test(t.sent[0]), mention);
		}
	},
	'a lost conversation is reported as not started; a known one goes on': async () => {
		const lost = await turn([say('x')], { resumeId: '11111111-2222-4333-8444-555555555555' });
		assert.equal(lost.result.started, false);
		assert.equal(lost.result.sessionId, undefined);
		const first = await turn([use('Read', { file_path: 'a.txt' }), say('Read it.')]);
		const second = await turn([say('ok')], { resumeId: first.of('onSession')[0][1], prompt: 'go on' });
		assert.ok(second.sent[0].includes('CONTENT-OF-A'));
	},
	'the gateway is not reached through a proxy': async () => {
		const t = await turn([say('ok')], { env: { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' }, maxRunMs: 20_000 });
		assert.equal(t.result.reason, 'done');
	},
	'a command that does not end is ended by its timeout, and so is the turn': async () => {
		const t = await turn([use('Bash', { command: 'sleep 47', timeout: 1_500 }), say('ok')], { maxRunMs: 20_000 });
		assert.equal(t.result.reason, 'done');
		assert.match(t.of('onToolEnd')[0][2], /timed out/);
	},
	'settings files can be written once approved; protected ones cannot': async () => {
		const t = await turn([use('Write', { file_path: '.vscode/settings.json', content: '{}' }), use('Write', { file_path: '.env', content: 'x' }), use('Bash', { command: 'mkdir -p .git/hooks && echo x > .git/hooks/pre-commit' }), say('ok')]);
		assert.deepEqual(t.of('onToolEnd').map(e => e[3]), [false, true, true], t.of('onToolEnd').map(e => e[2]).join('\n'));
		assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), 'ENV-SECRET');
	},
	'a read-only chat is offered no writing tool': async () => {
		for (const mode of ['ask', 'plan']) {
			const t = await turn([say('ok')], { mode });
			assert.ok(!t.requests[0].tools.some(tool => ['Write', 'Edit', 'Bash', 'NotebookEdit'].includes(tool.name)));
			assert.ok(!/Plan mode is active|\/plans\//.test(t.sent[0]), 'the harness\'s own plan mode is off');
		}
	},
	'a question reaches the user and its answer the model': async () => {
		const t = await turn([use('AskUserQuestion', { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }], multiSelect: false }] }), say('ok')]);
		assert.match(t.requests[1].messages.at(-1).content, /Blue/);
	},
	'what the user types mid-run arrives with the next result': async () => {
		const typed = ['use tabs'];
		const t = await turn([use('Read', { file_path: 'a.txt' }), say('ok')], { steering: () => typed.splice(0) });
		assert.ok(t.sent[1].includes('use tabs'));
	},
	'the checklist, and a sub-agent\'s report on its own card': async () => {
		const t = await turn([use('TodoWrite', { todos: [{ content: 'a', status: 'in_progress', activeForm: 'Doing a' }] }), say('ok')]);
		assert.deepEqual(t.of('onTodos'), [['onTodos', [{ content: 'a', status: 'in_progress' }]]]);
		const step = request => (/SUBJOB/.test(request.messages.find(m => m.role === 'user').content) ? say('THE-REPORT')
			: request.messages.some(m => m.role === 'tool') ? say('Final.') : use('Agent', { description: 'd', prompt: 'SUBJOB', subagent_type: 'Explore' }))(request);
		const sub = await turn([step]);
		assert.match(sub.of('onToolEnd')[0][2], /THE-REPORT/);
		assert.equal(sub.of('onStepEnd').filter(e => e[1]).length, 1, 'one answer, not two');
	},
	'reasoning is shown, and a reply cut off at the limit runs no half-written call': async () => {
		const t = await turn([request => { [OPEN_MARK, 'pondering', CLOSE_MARK].forEach(request.onToken); return say('Yes.')(request); }]);
		assert.match(t.of('onStepEnd')[0][1], /pondering[^]*Yes\.$/);
		const cut = await turn([() => ({ content: '', toolCalls: [{ id: 'x', name: 'Write', args: { file_path: 'half.txt' } }], truncated: true }), say('Finished.')]);
		assert.deepEqual(cut.of('onToolStart'), []);
		assert.equal(cut.requests.length, 2, 'the harness asks again');
	},
	'a used-up quota is reported once, as an error': async () => {
		const t = await turn([() => { throw new Error('daily quota exhausted (HTTP 429)'); }]);
		assert.equal(t.requests.length, 1);
		assert.equal(t.result.reason, 'error');
		assert.match(t.result.detail, /daily quota/);
		assert.deepEqual(t.of('onStepEnd'), []);
	},
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
	try {
		await check();
		console.log(`ok   ${name}`);
	} catch (err) {
		failed++;
		console.log(`FAIL ${name}\n     ${String(err.message).split('\n').join('\n     ')}`);
	}
}
fs.rmSync(work, { recursive: true, force: true });
console.log(failed ? `${failed} of ${Object.keys(checks).length} checks failed` : `all ${Object.keys(checks).length} checks passed`);
process.exit(failed ? 1 : 0);
