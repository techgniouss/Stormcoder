/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for how OpenAI-compatible providers put an assistant turn carrying
// BOTH narration and tool calls on the wire. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-provider-messages.mjs
//
// This is the seam NVIDIA forced open: its gateway rejects `content` and `tool_calls` on
// one assistant message, and the old answer was to drop the narration. That left the model
// a transcript of its own tool calls with no record of why it made any of them, so every
// step re-derived the plan and re-read the same files. The split-turn form keeps it.
import assert from 'node:assert/strict';

const { NvidiaProvider } = await import(new URL('../out/providers/nvidia.js', import.meta.url));
const { KimiProvider } = await import(new URL('../out/providers/kimi.js', import.meta.url));
const { OpenRouterProvider } = await import(new URL('../out/providers/openrouter.js', import.meta.url));
const { MistralProvider } = await import(new URL('../out/providers/mistral.js', import.meta.url));

/** One SSE response that is enough for readSSE to see a terminal event and finish. */
function completion(text = 'ok') {
	const body = new ReadableStream({
		start(controller) {
			const event = JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] });
			controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
			controller.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/**
 * Installs a fetch stub that answers with `responses` in order (the last one repeating),
 * recording the parsed body of every request.
 */
function stubFetch(responses) {
	const bodies = [];
	globalThis.fetch = async (_url, init) => {
		bodies.push(JSON.parse(init.body));
		return responses[Math.min(bodies.length - 1, responses.length - 1)]();
	};
	return bodies;
}

/** A conversation whose assistant turn carries narration AND a tool call. */
const conversation = [
	{ role: 'user', content: 'fix the parser' },
	{ role: 'assistant', content: 'Reading the parser first.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'p.ts' } }] },
	{ role: 'tool', content: 'file contents', toolCallId: 'c1' },
];

const request = provider => ({
	messages: conversation,
	tools: [{ name: 'read_file', description: 'r', parameters: { type: 'object', properties: {} } }],
	model: 'm',
	apiKey: 'k',
	baseUrl: 'https://example.invalid/v1',
	maxTokens: 100,
	signal: new AbortController().signal,
	onToken: () => { },
	onNotice: () => { },
	provider,
});

/** The wire messages of the n-th recorded request. */
const sent = (bodies, n) => bodies[n].messages.map(m => ({
	role: m.role,
	content: m.content,
	tools: (m.tool_calls ?? []).map(t => t.function.name),
}));

// 1. A backend that takes the OpenAI shape keeps narration and tool calls on one turn.
{
	const bodies = stubFetch([() => completion()]);
	await new KimiProvider().runAgentStep(request());
	assert.deepStrictEqual(sent(bodies, 0), [
		{ role: 'user', content: 'fix the parser', tools: [] },
		{ role: 'assistant', content: 'Reading the parser first.', tools: ['read_file'] },
		{ role: 'tool', content: 'file contents', tools: [] },
	], 'inline form is unchanged');
}

// 2. NVIDIA rejects that combination, so the narration becomes its own assistant turn
// immediately before the tool-call turn — kept, not discarded.
{
	const bodies = stubFetch([() => completion()]);
	await new NvidiaProvider().runAgentStep(request());
	assert.deepStrictEqual(sent(bodies, 0), [
		{ role: 'user', content: 'fix the parser', tools: [] },
		{ role: 'assistant', content: 'Reading the parser first.', tools: [] },
		{ role: 'assistant', content: null, tools: ['read_file'] },
		{ role: 'tool', content: 'file contents', tools: [] },
	], 'narration is split into its own turn, not dropped');
}

// 3. Whether a gateway accepts two consecutive assistant turns can only be learned from the
// gateway. A 400 that complains about message shape demotes the session to dropping the
// narration and retries, rather than failing the step.
{
	const rejection = () => new Response(
		JSON.stringify({ error: { message: 'consecutive assistant messages are not supported' } }),
		{ status: 400 });
	const bodies = stubFetch([rejection, () => completion()]);
	const provider = new NvidiaProvider();
	await provider.runAgentStep(request());
	assert.strictEqual(bodies.length, 2, 'the rejected split form is retried');
	assert.deepStrictEqual(sent(bodies, 1), [
		{ role: 'user', content: 'fix the parser', tools: [] },
		{ role: 'assistant', content: null, tools: ['read_file'] },
		{ role: 'tool', content: 'file contents', tools: [] },
	], 'the retry drops the narration');

	// The demotion sticks for the session: re-probing on every call would pay for the same
	// rejection over and over.
	const later = stubFetch([() => completion()]);
	await provider.runAgentStep(request());
	assert.strictEqual(later.length, 1, 'no second probe');
	assert.deepStrictEqual(sent(later, 0).map(m => m.role), ['user', 'assistant', 'tool'],
		'later calls go straight to the drop form');
}

// 4. A 400 about anything else is a real failure: it must surface with the backend's own
// wording rather than being retried into a different, equally broken request.
{
	const bodies = stubFetch([() => new Response(
		JSON.stringify({ error: { message: 'model "m" does not exist' } }), { status: 400 })]);
	let threw;
	try {
		await new NvidiaProvider().runAgentStep(request());
	} catch (err) {
		threw = err;
	}
	assert.match(threw?.message ?? '', /does not exist/, 'the real error reaches the caller');
	assert.strictEqual(bodies.length, 1, 'an unrelated 400 is not retried');
}

// 5. An assistant turn with tool calls but no narration has nothing to split out — an empty
// assistant turn is rejected outright by several backends.
{
	const bodies = stubFetch([() => completion()]);
	await new NvidiaProvider().runAgentStep({
		...request(),
		messages: [
			{ role: 'user', content: 'go' },
			{ role: 'assistant', content: '   ', toolCalls: [{ id: 'c1', name: 'read_file', args: {} }] },
			{ role: 'tool', content: 'x', toolCallId: 'c1' },
		],
	});
	assert.deepStrictEqual(sent(bodies, 0).map(m => m.role), ['user', 'assistant', 'tool'],
		'whitespace-only narration produces no extra turn');
}

// 6. Anthropic and Gemini behind OpenRouter cache only what they are told to cache, so the
// system turn and the moving tail get explicit breakpoints. Without them an agent run
// re-reads the whole conversation at full price on every step.
{
	const withSystem = [{ role: 'system', content: 'you are thor' }, ...conversation];
	const bodies = stubFetch([() => completion()]);
	await new OpenRouterProvider().runAgentStep({ ...request(), model: 'anthropic/claude-sonnet-4.5', messages: withSystem });
	const sentMessages = bodies[0].messages;
	assert.deepStrictEqual(sentMessages[0].content,
		[{ type: 'text', text: 'you are thor', cache_control: { type: 'ephemeral' } }],
		'the system turn is a breakpoint');
	// The last turn carrying plain text is the tool result; the breakpoint moves there so
	// the next step's cache covers everything this step sent.
	assert.deepStrictEqual(sentMessages.at(-1).content,
		[{ type: 'text', text: 'file contents', cache_control: { type: 'ephemeral' } }],
		'the tail is a breakpoint too');
	assert.strictEqual(
		sentMessages.filter(m => Array.isArray(m.content) && m.content.some(p => p.cache_control)).length, 2,
		'exactly two breakpoints — the upstream allows four, and each one costs a cache write');
}

// 6b. Every other OpenRouter upstream caches a repeated prefix on its own, so the plain
// string form is left alone rather than converted for nothing.
{
	const withSystem = [{ role: 'system', content: 'you are thor' }, ...conversation];
	const bodies = stubFetch([() => completion()]);
	await new OpenRouterProvider().runAgentStep({ ...request(), model: 'openai/gpt-4o-mini', messages: withSystem });
	assert.strictEqual(bodies[0].messages[0].content, 'you are thor', 'no breakpoints where they buy nothing');
}

// 6c. A backend that caches nothing never gets them either.
{
	const withSystem = [{ role: 'system', content: 'you are thor' }, ...conversation];
	const bodies = stubFetch([() => completion()]);
	await new NvidiaProvider().runAgentStep({ ...request(), messages: withSystem });
	assert.strictEqual(bodies[0].messages[0].content, 'you are thor', 'NVIDIA gets the plain form');
}

// 7. Whether a long conversation is expensive is a property of the backend, and the agent
// loop reads it from here to decide how eagerly to compact.
{
	assert.deepStrictEqual(
		[
			new OpenRouterProvider().info.cachesPrompts === true,
			new NvidiaProvider().info.cachesPrompts === true,
			new KimiProvider().info.cachesPrompts === true,
		],
		[true, false, false],
		'caching is declared per provider, and defaults to off',
	);
}

// 8. Mistral validates every tool-call id against ^[a-zA-Z0-9]{9}$ and rejects the whole
// request otherwise. Our own ids don't always fit — a tool call recovered from prose is
// labelled `text_call_0`, the streaming accumulator falls back to `call_<index>`, and
// switching provider mid-conversation carries another vendor's ids into the history — so
// they are rewritten on the wire. The rewrite has to be deterministic, or the assistant
// turn and its tool result would stop referring to the same call.
const mixedIds = [
	{ role: 'user', content: 'go' },
	{ role: 'assistant', content: 'reading', toolCalls: [{ id: 'text_call_0', name: 'read_file', args: {} }] },
	{ role: 'tool', content: 'x', toolCallId: 'text_call_0' },
	{ role: 'assistant', content: '', toolCalls: [{ id: 'toolu_01VpEm654Hvf', name: 'read_file', args: {} }] },
	{ role: 'tool', content: 'y', toolCallId: 'toolu_01VpEm654Hvf' },
	{ role: 'assistant', content: '', toolCalls: [{ id: 'AbCdEf123', name: 'read_file', args: {} }] },
	{ role: 'tool', content: 'z', toolCallId: 'AbCdEf123' },
];

/** Every tool-call id in the n-th recorded request, in wire order. */
const sentIds = (bodies, n) => bodies[n].messages.flatMap(
	m => m.tool_calls?.map(t => t.id) ?? (m.tool_call_id ? [m.tool_call_id] : []));

{
	const bodies = stubFetch([() => completion()]);
	await new MistralProvider().runAgentStep({ ...request(), messages: mixedIds });
	const ids = sentIds(bodies, 0);
	assert.deepStrictEqual(
		[
			ids.every(id => /^[a-zA-Z0-9]{9}$/.test(id)),
			ids[0] === ids[1],
			ids[2] === ids[3],
			ids[4], ids[5],
			new Set(ids).size,
		],
		[true, true, true, 'AbCdEf123', 'AbCdEf123', 3],
		'ids are rewritten to Mistral\'s form, each call still matches its own result, ' +
		'an already-valid id is passed through, and three distinct calls stay distinct',
	);
}

// 8b. The constraint follows the *model*, not the provider: the same Mistral weights are
// served by OpenRouter, NVIDIA and Cloudflare under a `mistralai/` prefix, and a run there
// used to die at HTTP 400 on the first step that recovered a tool call from prose.
{
	const bodies = stubFetch([() => completion()]);
	await new OpenRouterProvider().runAgentStep({
		...request(), model: 'mistralai/mistral-small-3.2-24b-instruct', messages: mixedIds,
	});
	assert.ok(sentIds(bodies, 0).every(id => /^[a-zA-Z0-9]{9}$/.test(id)),
		'a Mistral model behind a gateway gets the same treatment');
}

// 8c. …and nowhere else. Rewriting ids a backend issued, for a backend that never asked for
// it, would be a gratuitous change to a request that was already valid.
{
	const bodies = stubFetch([() => completion()]);
	await new OpenRouterProvider().runAgentStep({ ...request(), model: 'openai/gpt-4o-mini', messages: mixedIds });
	assert.deepStrictEqual(sentIds(bodies, 0),
		['text_call_0', 'text_call_0', 'toolu_01VpEm654Hvf', 'toolu_01VpEm654Hvf', 'AbCdEf123', 'AbCdEf123'],
		'every other model gets its ids verbatim');
}

// 9. Whether a repeated prefix is cheap is read from the provider, and Groq caches
// automatically — cached tokens there are half price AND exempt from the rate limits the
// free tier actually runs out of, so compacting early would be paid for twice.
{
	const { GroqProvider } = await import(new URL('../out/providers/groq.js', import.meta.url));
	const { CloudflareProvider } = await import(new URL('../out/providers/cloudflare.js', import.meta.url));
	assert.deepStrictEqual(
		[
			new GroqProvider().info.cachesPrompts === true,
			new MistralProvider().info.cachesPrompts === true,
			new CloudflareProvider().info.cachesPrompts === true,
		],
		[true, false, false],
		'only the backends that actually cache declare it',
	);
}

// 10. A turn that is nothing but chain-of-thought still reaches the agent loop as content.
// There is no standard field for it — DeepSeek-style backends send `reasoning_content`,
// Groq and OpenRouter send `reasoning`, and some gateways wrap it in an object. Reading one
// spelling made a thinking turn (gpt-oss, Nemotron, GLM produce them routinely) arrive
// EMPTY, so the loop nudged, got another, and after four gave up mid-task on a model that
// was working correctly.
{
	const thinkingOnly = field => () => {
		const body = new ReadableStream({
			start(controller) {
				const event = JSON.stringify({ choices: [{ delta: { [field]: 'weighing the options' }, finish_reason: 'stop' }] });
				controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
				controller.close();
			},
		});
		return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
	};
	const nested = () => {
		const body = new ReadableStream({
			start(controller) {
				const event = JSON.stringify({ choices: [{ delta: { reasoning: { content: 'weighing the options' } }, finish_reason: 'stop' }] });
				controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
				controller.close();
			},
		});
		return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
	};
	const steps = [];
	for (const respond of [thinkingOnly('reasoning_content'), thinkingOnly('reasoning'), nested]) {
		stubFetch([respond]);
		steps.push(await new OpenRouterProvider().runAgentStep({ ...request(), model: 'openai/gpt-oss-120b' }));
	}
	assert.deepStrictEqual(
		steps.map(s => s.content),
		['weighing the options', 'weighing the options', 'weighing the options'],
		'every spelling of a reasoning delta survives as the step\'s content',
	);
}

// 11. A backend that reports a failure *inside* an HTTP 200 stream must surface it. NVIDIA
// NIM and other vLLM-based gateways do exactly that, and every such event was skipped here
// because it matches no `choices` shape — so the request finished with no content, and the
// agent loop reported "the model returned an empty reply" four times and gave up while the
// provider's actual reason sat unread in the stream. Anthropic has always raised these.
{
	const errorStream = payload => () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`));
				controller.close();
			},
		});
		return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
	};
	const failures = [];
	for (const payload of [
		{ error: { message: 'Internal server error' } },
		{ object: 'error', message: 'model is loading' },
		{ error: 'plain string form' },
	]) {
		stubFetch([errorStream(payload)]);
		await new NvidiaProvider().runAgentStep(request()).then(
			step => failures.push(`resolved with ${JSON.stringify(step.content)}`),
			err => failures.push(err.message));
	}
	assert.deepStrictEqual(
		failures,
		[
			'NVIDIA (free models): Internal server error',
			'NVIDIA (free models): model is loading',
			'NVIDIA (free models): plain string form',
		],
		'an in-band stream error is raised with what the provider said, not swallowed into an empty reply',
	);
	// The plain chat path (Ask, Plan, Edit, Auto's text phases) too. It used to check for the
	// error inside the same catch that skips malformed chunks, so it swallowed every one.
	const plain = [];
	for (const payload of [{ error: { message: 'Internal server error' } }, { object: 'error', message: 'model is loading' }]) {
		stubFetch([errorStream(payload)]);
		let text = '';
		await new NvidiaProvider().streamChat({ ...request(), onToken: t => { text += t; } }).then(
			() => plain.push(`resolved with ${JSON.stringify(text)}`),
			err => plain.push(err.message));
	}
	assert.deepStrictEqual(plain, ['NVIDIA (free models): Internal server error', 'NVIDIA (free models): model is loading']);
}

// 12. Sampling overrides are dropped for models that take only their default. Kimi K2.5+
// rejects any temperature with HTTP 400 — every request to the Kimi provider's own suggested
// models failed — and Gemini 3 / gpt-oss / OpenAI reasoning models degrade or refuse off it.
{
	const { GeminiProvider } = await import(new URL('../out/providers/gemini.js', import.meta.url));
	const sampled = async (Provider, model) => {
		const bodies = stubFetch([() => completion()]);
		await new Provider().streamChat({ ...request(), model });
		return [bodies[0].temperature, bodies[0].top_p];
	};
	assert.deepStrictEqual(
		[
			await sampled(KimiProvider, 'kimi-k2.6'), await sampled(KimiProvider, 'moonshot-v1-8k'),
			await sampled(NvidiaProvider, 'openai/gpt-oss-20b'), await sampled(NvidiaProvider, 'moonshotai/kimi-k2.6'),
			await sampled(NvidiaProvider, 'meta/llama-3.3-70b-instruct'),
			await sampled(GeminiProvider, 'gemini-3.5-flash'), await sampled(GeminiProvider, 'gemini-2.5-flash'),
		],
		[
			[undefined, undefined], [0.3, undefined],
			[undefined, undefined], [undefined, undefined],
			[0.2, 0.7],
			[undefined, undefined], [0.3, undefined],
		],
	);
}

// Parallel tool calls are keyed by `index` in the stream, but Gemini's compatibility endpoint and
// some proxies send every call as index 0, told apart only by id. Merged by index, the second
// call's name overwrote the first and the arguments concatenated into unparseable JSON.
{
	const sse = chunks => () => new Response(new ReadableStream({
		start(controller) {
			for (const c of chunks) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(c)}\n\n`));
			}
			controller.close();
		},
	}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
	const call = (index, id, name, args) => ({ choices: [{ delta: { tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] } }] });
	const stop = { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
	const run = async chunks => {
		stubFetch([sse(chunks)]);
		const step = await new NvidiaProvider().runAgentStep(request());
		return step.toolCalls.map(c => [c.id, c.name, c.args]);
	};
	assert.deepEqual(
		await run([call(0, 'a', 'read_file', '{"path":"a.ts"}'), call(0, 'b', 'list_dir', '{"path":"."}'), stop]),
		[['a', 'read_file', { path: 'a.ts' }], ['b', 'list_dir', { path: '.' }]],
		'calls sharing index 0 but carrying distinct ids stay separate',
	);
	assert.deepEqual(
		await run([call(0, 'a', 'read_file', '{"path":'), call(0, undefined, undefined, '"a.ts"}'), call(1, 'b', 'list_dir', '{}'), stop]),
		[['a', 'read_file', { path: 'a.ts' }], ['b', 'list_dir', {}]],
		'ordinary fragments (id only on the first) still merge by index',
	);
}

// --- What some models need back with their own tool calls ---
/** A streamed reply made of these deltas. */
const streamed = (deltas, finish = 'tool_calls') => () => new Response(
	[...deltas.map(delta => ({ choices: [{ delta }] })), { choices: [{ delta: {}, finish_reason: finish }] }].map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
	{ status: 200, headers: { 'Content-Type': 'text/event-stream' } });
/** The conversation after `step`, as the agent loop records it. */
const after = step => [
	{ role: 'user', content: 'go' },
	{ role: 'assistant', content: step.content, toolCalls: step.toolCalls, reasoning: step.reasoning },
	...step.toolCalls.map(c => ({ role: 'tool', content: 'ok', toolCallId: c.id })),
];
const toolDelta = (index, id, extra = {}) => ({ tool_calls: [{ index, id, function: { name: 'read_file', arguments: '{"path":"a"}' }, ...extra }] });

// Gemini 3 signs the first call of a step and refuses the next step without the signature.
{
	const { GeminiProvider } = await import('../out/providers/gemini.js');
	const bodies = stubFetch([
		streamed([toolDelta(0, 'a', { extra_content: { google: { thought_signature: 'SIG' } } }), toolDelta(1, 'b')]),
		streamed([{ content: 'done' }], 'stop'),
	]);
	const gemini = new GeminiProvider();
	const step = await gemini.runAgentStep({ ...request(), model: 'gemini-3.5-flash' });
	assert.deepStrictEqual(step.toolCalls.map(c => c.signature), ['SIG', undefined]);
	await gemini.runAgentStep({ ...request(), model: 'gemini-3.5-flash', messages: after(step) });
	const sentCalls = bodies[1].messages.find(m => m.tool_calls).tool_calls;
	assert.deepStrictEqual(sentCalls.map(c => c.extra_content?.google.thought_signature), ['SIG', 'skip_thought_signature_validator']);
	// Another backend never sees the field, even with a signature in the history.
	const other = stubFetch([streamed([{ content: 'done' }], 'stop')]);
	await new KimiProvider().runAgentStep({ ...request(), messages: after(step) });
	assert.ok(!JSON.stringify(other[0]).includes('extra_content'));
}

// DeepSeek and Kimi in thinking mode want the reasoning back. Learned from the refusal, then kept.
{
	const refusal = () => new Response(JSON.stringify({ error: { message: 'thinking is enabled but reasoning_content is missing in assistant tool call message at index 1' } }), { status: 400 });
	const kimi = new KimiProvider();
	const bodies = stubFetch([
		streamed([{ reasoning_content: 'look at the file' }, toolDelta(0, 'a')]),
		refusal,
		streamed([{ content: 'done' }], 'stop'),
		streamed([{ content: 'done' }], 'stop'),
	]);
	const step = await kimi.runAgentStep(request());
	assert.strictEqual(step.reasoning, 'look at the file');
	assert.strictEqual(step.content, '', 'the reasoning stays out of the visible turn');
	const next = await kimi.runAgentStep({ ...request(), messages: after(step) });
	assert.strictEqual(next.content, 'done');
	assert.ok(!JSON.stringify(bodies[1]).includes('reasoning_content'), 'not sent until asked for');
	assert.strictEqual(bodies[2].messages.find(m => m.tool_calls).reasoning_content, 'look at the file');
	await kimi.runAgentStep({ ...request(), messages: after(step) });
	assert.strictEqual(bodies.length, 4, 'asked for once per model, not once per step');
	assert.ok(JSON.stringify(bodies[3]).includes('reasoning_content'));
	assert.deepStrictEqual([kimi.replaysReasoning(request().model), kimi.replaysReasoning('another')], [true, false]);

	// Another address with the same model is not sent it, and one that refuses it stops getting it.
	const later = stubFetch([
		streamed([{ content: 'done' }], 'stop'),
		() => new Response(JSON.stringify({ error: { message: 'unknown field reasoning_content' } }), { status: 400 }),
		streamed([{ content: 'done' }], 'stop'), streamed([{ content: 'done' }], 'stop'),
	]);
	await kimi.runAgentStep({ ...request(), baseUrl: 'https://elsewhere/v1', messages: after(step) });
	assert.ok(!JSON.stringify(later[0]).includes('reasoning_content'));
	assert.strictEqual((await kimi.runAgentStep({ ...request(), messages: after(step) })).content, 'done');
	assert.ok(JSON.stringify(later[1]).includes('reasoning_content') && !JSON.stringify(later[2]).includes('reasoning_content'));
	await kimi.runAgentStep({ ...request(), messages: after(step) });
	assert.ok(!JSON.stringify(later[3]).includes('reasoning_content'));
}

// The wait a provider names in milliseconds is the one passed on.
{
	const { describeHttpError } = await import('../out/providers/types.js');
	const wait = headers => describeHttpError('P', new Response('{}', { status: 429, headers }));
	assert.match(await wait({ 'retry-after-ms': '7000' }), /try again in ~7s/);
	assert.match(await wait({ 'retry-after': '12' }), /try again in ~12s/);
	assert.match(await wait({}), /try again shortly/);
}

// A catalog that reports context windows is believed, within reason.
{
	globalThis.fetch = async () => new Response(JSON.stringify({ data: [
		{ id: 'b-large', context_window: 262_144 }, { id: 'a-small', max_model_len: 4_096 }, { id: 'c-unknown' }, { id: 'd-odd', context_length: 0 }, null, { id: 7 },
	] }), { status: 200 });
	assert.deepStrictEqual(await new KimiProvider().listModels('k', 'https://x/v1', new AbortController().signal), [
		{ id: 'a-small', contextLength: 4_096 }, { id: 'b-large', contextLength: 256_000 }, { id: 'c-unknown' }, { id: 'd-odd' },
	]);
}

// An error reported inside a stream keeps its code, which is what decides whether to try again.
{
	const { isTransientProviderError } = await import('../out/providers/types.js');
	const inBand = error => async () => {
		stubFetch([() => new Response(`data: ${JSON.stringify({ error })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })]);
		return new KimiProvider().runAgentStep(request()).then(() => '', err => err.message);
	};
	const down = await inBand({ code: 502, message: 'Provider returned error' })();
	assert.match(down, /Provider returned error \(HTTP 502\)/);
	assert.strictEqual(isTransientProviderError(down), true);
	const bad = await inBand({ code: 400, message: 'Provider returned error' })();
	assert.strictEqual(isTransientProviderError(bad), false);
	assert.match(await inBand({ code: 'server_error', message: 'odd' })(), /odd \(HTTP 500\)$/);
	assert.match(await inBand({ status: 429, message: 'error 429 from upstream' })(), /\(HTTP 429\)$/, 'a bare number in the text is not enough');
	assert.match(await inBand({ code: 503, message: 'upstream said HTTP 503' })(), /said HTTP 503$/);
	assert.doesNotMatch(await inBand({ code: 'odd', message: 'odd' })(), /HTTP/);
}

console.log('test-provider-messages.mjs: all assertions passed');
