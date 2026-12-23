/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/providers/chatgptBackend.ts, the ChatGPT-subscription route
// the OpenAI provider takes for a ChatGPT sign-in token. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-chatgpt-backend.mjs
import assert from 'node:assert/strict';
import Module from 'node:module';

// oauth.ts (for the JWT helpers) imports the host API; none of it is reached here.
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? {} : load.call(this, request, ...rest);
};
const { OpenAIProvider, usesResponsesApi } = await import(new URL('../out/providers/openai.js', import.meta.url));
const { setUsageSink } = await import(new URL('../out/usage/usageLog.js', import.meta.url));
const { resetResponsesMemory } = await import(new URL('../out/providers/responses.js', import.meta.url));
const { chatgptAgentStep, chatgptStreamChat } = await import(new URL('../out/providers/chatgptBackend.js', import.meta.url));
const { OPEN_MARK, CLOSE_MARK } = await import(new URL('../out/persona/thinking.js', import.meta.url));

const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } })}.sig`;
/** A second account: model lists are kept per account. */
const TOKEN_B = `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-b' } })}.sig`;

/** An SSE response made of the given Responses API events. */
function sse(events) {
	const body = new ReadableStream({
		start(controller) {
			for (const event of events) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
			}
			controller.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function stubFetch(responses) {
	const bodies = [];
	globalThis.fetch = async (_url, init) => {
		bodies.push(JSON.parse(init.body));
		return responses[Math.min(bodies.length - 1, responses.length - 1)]();
	};
	return bodies;
}

const request = extra => ({
	messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }],
	model: 'gpt-5.4',
	apiKey: TOKEN,
	baseUrl: '',
	maxTokens: 1000,
	signal: new AbortController().signal,
	onToken: () => { },
	onNotice: () => { },
	...extra,
});

// 1. The reasoning summary is asked for and streams between the thinking marks, apart from the answer.
{
	const bodies = stubFetch([() => sse([
		{ type: 'response.reasoning_summary_text.delta', delta: 'Considering.' },
		{ type: 'response.output_text.delta', delta: 'Done.' },
		{ type: 'response.completed' },
	])]);
	let streamed = '';
	await chatgptStreamChat('ChatGPT', request({ onToken: t => { streamed += t; } }));
	assert.deepStrictEqual(bodies[0].reasoning, { summary: 'auto' });
	assert.strictEqual(streamed, `${OPEN_MARK}Considering.${CLOSE_MARK}Done.`);
}

// 2. If the backend ever refuses the reasoning field, the request is retried without it.
{
	const bodies = stubFetch([
		() => new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning.summary' } }), { status: 400 }),
		() => sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }]),
	]);
	const step = await chatgptAgentStep('ChatGPT', { ...request(), tools: [] });
	assert.strictEqual(step.content, 'ok');
	assert.deepStrictEqual([bodies.length, 'reasoning' in bodies[1]], [2, false]);
	resetResponsesMemory();
}

// 3. While the account's list cannot be read the user's pick is sent as it is: the backend decides,
// not a guess about which models exist. (It used to be swapped for the smallest model.)
{
	const bodies = stubFetch([() => sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }])]);
	globalThis.fetch = (inner => async (url, init) => String(url).includes('/codex/models') ? new Response('nope', { status: 503 }) : inner(url, init))(globalThis.fetch);
	const notices = [];
	await chatgptStreamChat('ChatGPT', request({ model: 'gpt-9.1-nova', onNotice: t => notices.push(t) }));
	assert.strictEqual(bodies[0].model, 'gpt-9.1-nova');
	assert.deepStrictEqual(notices, []);
}

// 4. A refusal of the chosen model sets it aside and takes the closest one, not the smallest.
{
	const refusal = () => new Response(JSON.stringify({ detail: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account." }), { status: 400 });
	const bodies = [];
	globalThis.fetch = async (url, init) => {
		if (String(url).includes('/codex/models')) { return new Response('nope', { status: 503 }); }
		bodies.push(JSON.parse(init.body));
		return bodies.length === 1 ? refusal() : sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }]);
	};
	const notices = [];
	await chatgptStreamChat('ChatGPT', request({ model: 'gpt-5.4', onNotice: t => notices.push(t) }));
	assert.deepStrictEqual(bodies.map(b => b.model), ['gpt-5.4', 'gpt-6.2-sol']);
	assert.match(notices.join(' '), /refused for this ChatGPT account; trying gpt-6\.2-sol/);
}

// 5. The account's own list decides, per account: a pick it lacks is replaced by the closest model
// it does offer, said out loud; a hidden one and a listed one are both left alone.
{
	const seen = [];
	globalThis.fetch = async (url, init) => {
		if (String(url).includes('/codex/models')) {
			return new Response(JSON.stringify({ models: [
				{ slug: 'gpt-7-sol', visibility: 'list', context_window: 300000, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
				{ slug: 'gpt-7-luna', visibility: 'list' }, { slug: 'gpt-6-sol', visibility: 'list' }, { slug: 'quiet-1', visibility: 'hide' },
			] }), { status: 200 });
		}
		seen.push(JSON.parse(init.body));
		return sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }]);
	};
	const notices = [];
	await chatgptStreamChat('ChatGPT', request({ apiKey: TOKEN_B, model: 'gpt-4o', onNotice: t => notices.push(t) }));
	await chatgptStreamChat('ChatGPT', request({ apiKey: TOKEN_B, model: 'gpt-4o-mini' }));
	await chatgptStreamChat('ChatGPT', request({ apiKey: TOKEN_B, model: 'quiet-1' }));
	await chatgptStreamChat('ChatGPT', request({ apiKey: TOKEN_B, model: 'gpt-7-sol', effort: 'xhigh' }));
	assert.deepStrictEqual(seen.map(b => b.model), ['gpt-7-sol', 'gpt-7-luna', 'quiet-1', 'gpt-7-sol']);
	assert.strictEqual(seen[3].reasoning.effort, 'high', 'the levels the account lists for the model win over the rule');
	assert.match(notices.join(' '), /gpt-4o isn't available with this ChatGPT sign-in, so gpt-7-sol answered/);
	const models = await new OpenAIProvider().listModels(TOKEN_B, '', new AbortController().signal);
	assert.deepStrictEqual(models[0], { id: 'gpt-7-sol', contextLength: 300000, effort: ['low', 'high'] });
}

// 6. Testing the sign-in does not pass on the built-in list.
{
	globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'expired' }), { status: 401 });
	const provider = new OpenAIProvider();
	assert.ok((await provider.listModels(TOKEN, '', new AbortController().signal)).length, 'the picker may fall back');
	await assert.rejects(provider.testConnection(TOKEN, '', new AbortController().signal), /Sign in again/);
}

// ---- API keys: the same code against api.openai.com ----

const key = extra => request({ apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', ...extra });

// 7. Every generation after GPT-4 goes to /responses by rule, including one that does not exist yet;
// older models and gateways keep Chat Completions.
{
	assert.deepStrictEqual(
		['gpt-6.2-sol', 'gpt-9-nova', 'gpt-12.3', 'o3', 'some-new-name', 'gpt-4o', 'gpt-4.1-mini', 'gpt-3.5-turbo'].map(m => usesResponsesApi(m, 'https://api.openai.com/v1')),
		[true, true, true, true, true, false, false, false]);
	assert.strictEqual(usesResponsesApi('gpt-6.2-sol', 'https://gateway.example/v1'), false);
}

// 8. An agent step keeps the encrypted reasoning, sends it back ahead of its call on the next one,
// and records the tokens. Another model does not get it.
{
	const urls = [];
	const bodies = [];
	const replies = [
		() => sse([
			{ type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' } },
			{ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '{"path":"a"}' } },
			{ type: 'response.completed', response: { usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 9 } } },
		]),
		() => sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }]),
	];
	globalThis.fetch = async (url, init) => { urls.push(String(url)); bodies.push(JSON.parse(init.body)); return replies[Math.min(bodies.length - 1, 1)](); };
	const used = [];
	setUsageSink({ record: (provider, model, usage) => used.push([provider, model, usage]) });
	const provider = new OpenAIProvider();
	const tools = [{ name: 'read_file', description: 'r', parameters: { type: 'object', properties: {} } }];
	const step = await provider.runAgentStep({ ...key({ model: 'gpt-9-nova', effort: 'max' }), tools });
	assert.strictEqual(urls[0], 'https://api.openai.com/v1/responses');
	assert.deepStrictEqual([bodies[0].store, bodies[0].reasoning.effort, bodies[0].max_output_tokens, bodies[0].tools[0].name], [false, 'max', 1000, 'read_file']);
	assert.ok(bodies[0].prompt_cache_key);
	assert.deepStrictEqual(used, [['openai', 'gpt-9-nova', { input: 40, output: 9, cacheRead: 60, cacheWrite: 0 }]]);
	const next = model => ({ ...key({ model }), tools, messages: [...request().messages, { role: 'assistant', content: 'Reading.', toolCalls: step.toolCalls, reasoning: step.reasoning }, { role: 'tool', content: 'file', toolCallId: 'c1' }] });
	await provider.runAgentStep(next('gpt-9-nova'));
	assert.deepStrictEqual(bodies[1].input.map(i => i.type), ['message', 'reasoning', 'message', 'function_call', 'function_call_output']);
	assert.deepStrictEqual(bodies[1].input[1], { type: 'reasoning', summary: [], encrypted_content: 'ENC' }, 'without the id the server never kept');
	assert.strictEqual(bodies[1].prompt_cache_key, bodies[0].prompt_cache_key, 'one conversation, one cache key');
	await provider.runAgentStep(next('gpt-6.2-sol'));
	assert.ok(!bodies[2].input.some(i => i.type === 'reasoning'));
	setUsageSink(undefined);
}

// 9. A 400 drops the one part it names, once, and the rest of the session goes without it.
{
	resetResponsesMemory();
	const bodies = [];
	globalThis.fetch = async (_url, init) => {
		const body = JSON.parse(init.body);
		bodies.push(body);
		if (body.reasoning?.summary) { return new Response(JSON.stringify({ error: { message: 'Your organization must be verified to generate reasoning summaries.', param: 'reasoning.summary' } }), { status: 400 }); }
		if (body.reasoning?.effort === 'max') { return new Response(JSON.stringify({ error: { message: "Unsupported value: 'max' for reasoning.effort" } }), { status: 400 }); }
		return sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed' }]);
	};
	const notices = [];
	const provider = new OpenAIProvider();
	await provider.streamChat(key({ model: 'gpt-6.2-sol', effort: 'max', onNotice: t => notices.push(t) }));
	assert.deepStrictEqual(bodies.map(b => b.reasoning), [{ effort: 'max', summary: 'auto' }, { effort: 'max' }, undefined]);
	assert.match(notices.join(' '), /does not take this reasoning effort/);
	await provider.streamChat(key({ model: 'gpt-6.2-sol', effort: 'max' }));
	assert.strictEqual(bodies.length, 4, 'remembered');
}

// 10. A used-up plan names the time it resets, and is not retried toward.
{
	let calls = 0;
	globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', resets_in_seconds: 14_000 } }), { status: 429 }); };
	await assert.rejects(chatgptStreamChat('ChatGPT', request()), err => err.kind === 'plan-limit' && err.retryAfterMs === 14_000_000 && /it resets at \d/.test(err.message));
	assert.strictEqual(calls, 1);
}

console.log('test-chatgpt-backend: all assertions passed');
