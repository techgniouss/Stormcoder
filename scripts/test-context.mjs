/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/agent/context.ts. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-context.mjs
import assert from 'node:assert/strict';

const m = await import(new URL('../out/agent/context.js', import.meta.url));

const { contextTurn, estimateMessagesTokens, isContextLengthError, parseTokenLimit, pruneToolOutput, trimMessages } = m;

const big = n => 'x'.repeat(n);

// estimateTokens: ~4 chars per token.
assert.strictEqual(m.estimateTokens(''), 0);
assert.strictEqual(m.estimateTokens('abcd'), 1);
assert.strictEqual(m.estimateTokens(big(4000)), 1000);

// A conversation that already fits is returned untouched (same array identity).
{
	const msgs = [
		{ role: 'system', content: 'sys' },
		{ role: 'user', content: 'do the thing' },
	];
	assert.strictEqual(m.trimMessages(msgs, 10_000), msgs, 'no copy when nothing to trim');
	assert.strictEqual(m.trimMessages(msgs, 0), msgs, 'budget 0 disables trimming');
}

// Oversized old tool output is shortened; the system prompt, first request and recent
// turns survive intact.
{
	const msgs = [
		{ role: 'system', content: 'SYSTEM PROMPT' },
		{ role: 'user', content: 'ORIGINAL REQUEST' },
		{ role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read_file', args: {} }] },
		{ role: 'tool', content: `HEAD-OF-FILE ${big(40_000)}`, toolCallId: '1' },
		{ role: 'assistant', content: 'thinking about it' },
		{ role: 'tool', content: big(40_000), toolCallId: '2' },
		{ role: 'assistant', content: 'nearly there' },
		{ role: 'user', content: 'RECENT TURN' },
	];
	const out = m.trimMessages(msgs, 2_000);
	assert.ok(m.estimateMessagesTokens(out) <= 2_000, 'result fits the budget');
	assert.strictEqual(out[0].content, 'SYSTEM PROMPT', 'system prompt preserved');
	assert.ok(out.some(x => x.content === 'ORIGINAL REQUEST'), 'original request preserved');
	assert.ok(out.some(x => x.content === 'RECENT TURN'), 'most recent turn preserved');
	assert.ok(out.some(x => x.content.includes(m.TRIM_MARKER)), 'trimming is announced to the model');
	const head = out.find(x => x.content.startsWith('HEAD-OF-FILE'));
	assert.ok(head, 'the head of a trimmed tool result is kept so it stays identifiable');
	assert.notStrictEqual(out, msgs, 'the input array is not mutated in place');
	assert.strictEqual(msgs[3].content.length, 40_000 + 13, 'original messages untouched');
}

// When shortening tool results is not enough, whole middle turns are dropped with a note.
{
	const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'first' }];
	for (let i = 0; i < 60; i++) {
		msgs.push({ role: 'assistant', content: `narration ${i} ${big(2_000)}` });
	}
	msgs.push({ role: 'user', content: 'LAST' });
	const out = m.trimMessages(msgs, 3_000);
	assert.ok(m.estimateMessagesTokens(out) <= 3_000, 'fits after dropping middle turns');
	assert.ok(out.some(x => /earlier messages removed/.test(x.content)), 'removal is announced');
	assert.strictEqual(out.filter(x => x.content.includes('earlier messages removed')).length, 1, 'one stable note');
	assert.strictEqual(out.at(-1).content, 'LAST', 'tail preserved');
}

// The removal note merges into a following user turn instead of standing beside it.
{
	const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'first' }];
	for (let i = 0; i < 60; i++) { msgs.push({ role: 'assistant', content: 'n' + i + big(2_000) }); }
	msgs.push({ role: 'user', content: 'LAST' });
	for (let i = 0; i < 6; i++) { msgs.push({ role: 'assistant', content: 'tail' + i }); }
	msgs.push({ role: 'user', content: 'ULTIMATE' });
	const out = m.trimMessages(msgs, 3_000);
	assert.ok(out.every((x, i) => i < 3 || !(x.role === 'user' && out[i - 1].role === 'user')), 'no stacked user turns past the task');
}

// Re-trimming old tool output is idempotent: a result already carrying the marker is left alone.
{
	const once = m.trimMessages([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', args: {} }] }, { role: 'tool', content: big(40_000), toolCallId: 'a' }, ...Array.from({ length: 12 }, (_, i) => ({ role: 'assistant', content: 'n' + i }))], 2_000);
	const twice = m.trimMessages(once, 2_000);
	const tool = twice.find(x => x.role === 'tool');
	assert.ok(!tool || tool.content.split(m.TRIM_MARKER).length === 2, 'never two markers');
}

// Trimming never leaves an orphaned tool result (a `tool` message whose assistant
// tool_call was dropped) — providers reject the whole request when that happens.
{
	const msgs = [
		{ role: 'system', content: 'sys' },
		{ role: 'user', content: 'goal' },
	];
	// Many assistant(tool_call)+tool pairs, each pair heavy enough to force pass-2 drops.
	for (let i = 0; i < 40; i++) {
		msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'read_file', args: {} }] });
		msgs.push({ role: 'tool', content: big(3_000), toolCallId: `c${i}` });
	}
	msgs.push({ role: 'user', content: 'LAST' });
	const out = m.trimMessages(msgs, 4_000);
	assert.ok(m.estimateMessagesTokens(out) <= 4_000, 'fits the budget');
	const callIds = new Set();
	for (const x of out) {
		for (const c of x.toolCalls ?? []) { callIds.add(c.id); }
		if (x.role === 'tool') {
			assert.ok(callIds.has(x.toolCallId), `tool result ${x.toolCallId} has its assistant call`);
		}
	}
}

// Pictures count toward the budget, at what a provider charges: by encoded length one pasted
// screenshot was larger than most windows, and everything else was trimmed to make room for it.
{
	const msgs = [
		{ role: 'system', content: 'sys' },
		{ role: 'user', content: 'first', images: [{ mimeType: 'image/png', data: big(200_000) }] },
		{ role: 'assistant', content: 'ok' },
		{ role: 'tool', content: big(20_000), toolCallId: 'x' },
		{ role: 'user', content: 'LAST' },
	];
	const text = msgs.map(({ images, ...rest }) => rest);
	assert.strictEqual(m.estimateMessagesTokens(msgs) - m.estimateMessagesTokens(text), 1_600);
	assert.strictEqual(m.trimMessages(msgs, 8_000), msgs, 'nothing is trimmed over one screenshot');
}

// A trimmed command says where its whole output is; a trimmed read, which can be made again, does not.
{
	const kept = [];
	const msgs = [
		{ role: 'system', content: 'S' }, { role: 'user', content: 'go' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'run_command', args: { command: 'build' } }, { id: 'b', name: 'read_file', args: { path: 'x' } }] },
		{ role: 'tool', toolCallId: 'a', content: big(20_000) }, { role: 'tool', toolCallId: 'b', content: big(20_000) },
		{ role: 'assistant', content: 'one' }, { role: 'user', content: 'two' }, { role: 'assistant', content: 'three' },
	];
	const out = m.trimMessages(msgs, 1_000, undefined, (call, text) => { kept.push(text.length); return call.name === 'run_command' ? 'out7' : undefined; });
	assert.match(out[3].content, /read_output \{id:"out7"\} has all of it/);
	assert.ok(out[3].content.endsWith(m.TRIM_MARKER) && out[4].content.endsWith(m.TRIM_MARKER));
	assert.doesNotMatch(out[4].content, /read_output/);
	assert.deepStrictEqual(kept, [20_000, 20_000], 'the whole text is what is kept');
	assert.strictEqual(m.trimMessages(out, 1_000, undefined, () => { throw new Error('asked again'); }), out, 'and only once');
}

// Only some providers are sent earlier reasoning, so it is counted apart, and as it is sent.
assert.strictEqual(m.replayedReasoningTokens([
	{ role: 'assistant', content: 'x', reasoning: { provider: 'kimi', model: 'k', text: big(400) }, toolCalls: [{ id: 'a', name: 'n', args: {} }] },
	{ role: 'assistant', content: 'x', thinkingBlocks: [{ type: 'thinking', thinking: big(4_000), signature: 's' }], toolCalls: [{ id: 'b', name: 'n', args: {} }] },
	{ role: 'assistant', content: 'x', reasoning: { provider: 'kimi', model: 'k', text: big(400) } },
]) - 1_100 < 40, true);

// A cut never leaves half an emoji behind: some providers refuse the whole request over one.
{
	const { sliceText } = await import('../out/textSlice.js');
	assert.deepStrictEqual([sliceText('a😀b', 0, 2), sliceText('a😀b', 2), sliceText('a😀b', -2), sliceText('a😀b', 0, 3), sliceText('ab', 0, 9)], ['a', 'b', 'b', 'a😀', 'ab']);
	assert.ok(m.capToolOutput('😀'.repeat(900), 601).isWellFormed());
}

// isContextLengthError recognizes how each backend words the rejection.
const GROQ_413 = 'Groq (free tier): request failed (HTTP 413). Request too large for model `qwen/qwen3.6-27b` in organization `org_01k` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 13155, please reduce your message size and try again.';
for (const msg of [
	'This model\'s maximum context length is 128000 tokens',
	'Error code: 400 - context_length_exceeded',
	'input exceeds the context window',
	'Request too large: too many tokens',
	'prompt tokens exceed the limit',
	GROQ_413,
]) {
	assert.ok(m.isContextLengthError(msg), `should detect: ${msg}`);
}
for (const msg of [
	'authentication failed (HTTP 401)',
	'rate limited (HTTP 429)',
	'The provider did not start responding within 150s',
	// A 429 for the *same* TPM ceiling must stay a wait-and-retry: shrinking the
	// conversation doesn't refill a per-minute quota, and the transport already backs off.
	'Groq (free tier): rate limited (HTTP 429). Rate limit reached for model `qwen/qwen3.6-27b` on tokens per minute (TPM): Limit 8000, Used 7900, Requested 900. Please try again in 6s.',
]) {
	assert.ok(!m.isContextLengthError(msg), `should not detect: ${msg}`);
}

// parseTokenLimit pulls the ceiling out of the rejection, so the retry lands under it in
// one hop instead of halving a 120k budget down toward 8k over several dead requests.
assert.strictEqual(m.parseTokenLimit(GROQ_413), 8000);
assert.strictEqual(m.parseTokenLimit('This model\'s maximum context length is 128000 tokens, however you requested 130000'), 128000);
assert.strictEqual(m.parseTokenLimit('exceeded the limit of 32,000 tokens'), 32000);
// No number, or one too small to be a token budget, leaves the caller to halve blindly.
assert.strictEqual(m.parseTokenLimit('input exceeds the context window'), undefined);
assert.strictEqual(m.parseTokenLimit('Rate limit reached, retry limit 3 exceeded'), undefined);

// trimMessages must actually FIT the budget it was given, including when the only thing
// left over it is tool output the function normally protects. One fresh read is 24k
// characters — on a small budget that single result exceeds the whole allowance, and
// returning it anyway produced a request the caller sent and the provider refused. The
// protection has to yield to the budget, not the other way round.
{
	const msgs = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'REQ' }];
	for (let i = 0; i < 20; i++) {
		msgs.push({ role: 'assistant', content: `step ${i}`, toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: `f${i}.ts` } }] });
		msgs.push({ role: 'tool', content: 'x'.repeat(24_000), toolCallId: `c${i}` });
	}
	for (const budget of [6_000, 2_000, 1_000]) {
		const out = m.trimMessages(msgs, budget);
		assert.ok(m.estimateMessagesTokens(out) <= budget,
			`a ${budget}-token budget is met, not merely approached (got ${m.estimateMessagesTokens(out)})`);
	}
	// Still a usable conversation: the task and the newest result's head both survive.
	const out = m.trimMessages(msgs, 2_000);
	assert.deepStrictEqual(out.slice(0, 2), msgs.slice(0, 2), 'the task itself is never trimmed away');
	assert.ok(out.at(-1).content.startsWith('x'.repeat(200)), 'the newest result keeps its identifying head');
}

// pruneToolOutput drops output the model no longer needs sent, at any budget. The three
// rules are asserted together on one transcript so their interaction is what's pinned, not
// three separate happy paths.
{
	const opts = { readTools: ['read_file', 'list_files', 'search_files'], wholeFileWriteTool: 'write_file', keepRecentTurns: 2 };
	const call = (id, name, args) => ({ role: 'assistant', content: '', toolCalls: [{ id, name, args }] });
	const dump = (id, tag) => ({ role: 'tool', toolCallId: id, content: `${tag} ${'x'.repeat(1_000)}` });
	const before = [
		{ role: 'system', content: 'sys' },
		{ role: 'user', content: 'go' },
		// Read of a.ts, then the identical read again later — the first is dominated.
		call('c1', 'read_file', { path: 'a.ts' }), dump('c1', 'A-FIRST'),
		// Read of b.ts, later replaced wholesale — the read is dead.
		call('c2', 'read_file', { path: 'b.ts' }), dump('c2', 'B-READ'),
		// Read of c.ts, later only *edited* — a targeted edit leaves the dump mostly right,
		// so eliding it would force a re-read that costs more than it saves.
		call('c3', 'read_file', { path: 'c.ts' }), dump('c3', 'C-READ'),
		call('c4', 'write_file', { path: 'b.ts', content: 'new' }), dump('c4', 'WROTE-B'),
		call('c5', 'edit_file', { path: 'c.ts' }), dump('c5', 'EDITED-C'),
		call('c6', 'read_file', { path: 'a.ts' }), dump('c6', 'A-SECOND'),
		call('c7', 'read_file', { path: 'd.ts' }), dump('c7', 'D-RECENT'),
	];
	const after = m.pruneToolOutput(before, opts);
	const body = id => after.find(x => x.toolCallId === id).content;
	assert.deepStrictEqual(
		[
			body('c1').includes(m.SUPERSEDED_MARKER),
			body('c2').includes(m.SUPERSEDED_MARKER),
			body('c3').includes(m.SUPERSEDED_MARKER),
			body('c6') === before.find(x => x.toolCallId === 'c6').content,
			body('c7') === before.find(x => x.toolCallId === 'c7').content,
		],
		[true, true, false, true, true],
		'duplicate read and whole-file-overwritten read are elided; edit_file does not elide; recent output is verbatim',
	);
	// The head survives, so the model can tell what it is being offered a re-read of.
	assert.ok(body('c1').startsWith('A-FIRST'), 'an elided result keeps its identifying head');
	// Old output goes regardless of what replaced it, which is where the bulk actually is.
	assert.ok(body('c3').includes(m.DECAY_MARKER), 'output older than the kept turns is elided by age');
	// Nothing is dropped, only shortened: dropping turns is trimMessages' job and needs the
	// orphan handling this pass deliberately does not do.
	assert.strictEqual(after.length, before.length, 'pruning never removes a message');
	// Unchanged input must come back as the same array, so the common case allocates nothing.
	assert.strictEqual(m.pruneToolOutput(after, opts), after, 'a second pass is a no-op');
}

// elidedToolCallIds reports what the model can no longer read, however it was lost.
{
	const before = [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', args: {} }, { id: 'b', name: 'read_file', args: {} }] },
		{ role: 'tool', toolCallId: 'a', content: 'kept' },
		{ role: 'tool', toolCallId: 'b', content: 'original' },
		{ role: 'tool', toolCallId: 'c', content: 'dropped entirely' },
	];
	const after = [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', args: {} }, { id: 'b', name: 'read_file', args: {} }] },
		{ role: 'tool', toolCallId: 'a', content: 'kept' },
		{ role: 'tool', toolCallId: 'b', content: 'shortened…' },
	];
	assert.deepStrictEqual(m.elidedToolCallIds(before, after), ['b', 'c'],
		'shortened and dropped both count; untouched does not');
}

// The incremental token accounting inside trimMessages must agree exactly with a full
// recount. Both passes track a running total instead of re-measuring the whole transcript
// per iteration (that was quadratic, on a function called before every agent step), so a
// drift in the delta arithmetic would silently trim too much or too little.
{
	/** A transcript with bulky tool output in the middle, the shape trimming targets. */
	const build = n => {
		const out = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'the original request' },
		];
		for (let i = 0; i < n; i++) {
			out.push({ role: 'assistant', content: `step ${i}`, toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: `f${i}.ts` } }] });
			out.push({ role: 'tool', toolCallId: `c${i}`, content: `file ${i} contents `.repeat(120) });
		}
		out.push({ role: 'assistant', content: 'summary' });
		return out;
	};

	const untrimmed = m.estimateMessagesTokens(build(12));
	// The floor is what remains when everything trimmable is gone: the protected head and
	// recent tail. It must be a real reduction, or every assertion below passes vacuously.
	const floor = m.estimateMessagesTokens(m.trimMessages(build(12), 1));
	assert.ok(floor < untrimmed / 2, `trimming must actually shrink the transcript (${untrimmed} → ${floor})`);

	for (const budget of [500, 2_000, 5_000, 20_000, 200_000]) {
		const trimmed = m.trimMessages(build(12), budget);
		const actual = m.estimateMessagesTokens(trimmed);
		// Either it fits, or it is already down to the floor — a budget below the protected
		// head and tail cannot be met, and that is by design.
		assert.ok(actual <= budget || actual <= floor,
			`budget ${budget}: trimmed to ~${actual} tokens, which is neither under budget nor at the floor (~${floor})`);
		// …and a budget the transcript genuinely exceeds must produce a real cut.
		if (budget < untrimmed && budget > floor) {
			assert.ok(actual < untrimmed, `budget ${budget}: nothing was trimmed at all`);
		}
		// The task itself is never trimmed away, whatever the budget.
		assert.ok(trimmed.some(x => x.content === 'the original request'),
			`budget ${budget}: the original request survived`);
		// No tool result may outlive the assistant turn that called it.
		const ids = new Set();
		for (const msg of trimmed) {
			for (const call of msg.toolCalls ?? []) { ids.add(call.id); }
			if (msg.role === 'tool' && msg.toolCallId) {
				assert.ok(ids.has(msg.toolCallId), `budget ${budget}: orphaned tool result ${msg.toolCallId}`);
			}
		}
	}

	// A conversation already under budget is returned untouched — the common case stays free.
	const small = build(1);
	assert.strictEqual(m.trimMessages(small, 1_000_000), small, 'a fitting conversation is not copied');
}

// The tool schemas ride along with every agent request, so they have to be charged against
// the same budget. Counting only the messages understated every request by a fixed amount.
{
	const tools = [
		{
			name: 'read_file',
			description: 'Read a file from the workspace.',
			parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative path.' } }, required: ['path'] },
		},
		{ name: 'noop', description: '', parameters: { type: 'object', properties: {} } },
	];
	assert.strictEqual(m.estimateToolsTokens([]), 0, 'no tools cost nothing');
	// The nested parameter schema is most of the cost, so a tool with one is worth several
	// times one without — the reason this is measured on the serialized form.
	const [described, bare] = tools.map(t => m.estimateToolsTokens([t]));
	assert.ok(described > bare * 2, 'a real parameter schema dominates the estimate');
	assert.strictEqual(m.estimateToolsTokens(tools), described + bare, 'tools sum');
}

// The compact-prompt fallback: when the fixed part of a request (system prompt + tool
// schemas) takes more than half the budget, the compact prompt is used instead.
{
	assert.strictEqual(m.needsCompactPrompt(1_000, 2_000, 20_000), false, 'a roomy budget keeps the full prompt');
	assert.strictEqual(m.needsCompactPrompt(3_000, 2_000, 5_400), true, 'Groq 8k: 5k fixed of a 5.4k budget');
	assert.strictEqual(m.needsCompactPrompt(100_000, 0, 0), false, 'budget 0 means trimming is off, and so is this');

	const msgs = [{ role: 'system', content: 'FULL' }, { role: 'user', content: 'go' }];
	const swapped = m.withSystemPrompt(msgs, 'SHORT');
	assert.deepStrictEqual(swapped.map(x => x.content), ['SHORT', 'go']);
	assert.strictEqual(msgs[0].content, 'FULL', 'the caller\'s array is never rewritten');
	const noSystem = [{ role: 'user', content: 'go' }];
	assert.strictEqual(m.withSystemPrompt(noSystem, 'SHORT'), noSystem, 'nothing to replace, nothing changes');

	const [compact] = m.compactToolSpecs([{
		name: 'grep',
		description: 'Search files. Returns matching lines. Use sparingly.',
		parameters: {
			type: 'object',
			properties: {
				glob: { type: 'string', description: 'Glob, e.g. "src/**/*.ts". Defaults to all files.' },
				// A parameter literally named "description" is a schema, not prose.
				description: { type: 'string', description: 'A label. Optional.' },
			},
			required: ['glob'],
		},
	}]);
	assert.deepStrictEqual(compact, {
		name: 'grep',
		description: 'Search files.',
		parameters: {
			type: 'object',
			properties: {
				glob: { type: 'string', description: 'Glob, e.g. "src/**/*.ts".' },
				description: { type: 'string', description: 'A label.' },
			},
			required: ['glob'],
		},
	}, 'first sentence only, examples after "e.g." kept, structure untouched');
}

// Attached context is the last resort of trimming: cut from the end once nothing else is
// left, while the system prompt and the user's own words stay whole.
{
	const msgs = [
		{ role: 'system', content: 'SYS' },
		m.contextTurn('FILE HEAD ' + 'x'.repeat(40_000)),
		{ role: 'user', content: 'explain this file' },
	];
	const out = m.trimMessages(msgs, 2_000);
	assert.ok(m.estimateMessagesTokens(out) <= 2_000, `fits: ${m.estimateMessagesTokens(out)}`);
	assert.strictEqual(out[0].content, 'SYS');
	assert.strictEqual(out[2].content, 'explain this file', 'the request is untouched');
	assert.ok(out[1].content.startsWith('Context for the request:\n\nFILE HEAD'), 'the context keeps its beginning');
	assert.ok(out[1].content.endsWith(m.CONTEXT_CUT_MARKER), 'and says it was cut');
	// A plain user turn of the same size is never cut — it is the task.
	const task = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'y'.repeat(40_000) }];
	assert.strictEqual(m.trimMessages(task, 2_000)[1].content.length, 40_000);
}

// The preflight: refuse up front, with a fix, what trimming can never make fit.
{
	const base = { model: 'tiny', budget: 5_400, instructions: 'x'.repeat(4_000) };
	assert.strictEqual(m.unfittableRequest({ ...base, message: 'hello' }), undefined);
	assert.match(m.unfittableRequest({ ...base, message: 'y'.repeat(40_000) }) ?? '', /Your message is ~10k tokens, and tiny accepts ~5k/);
	assert.match(m.unfittableRequest({ ...base, message: 'fix it', wholeFile: 'z'.repeat(20_000) }) ?? '', /too large for tiny .* to rewrite whole/);
	assert.strictEqual(m.unfittableRequest({ ...base, message: 'fix it', wholeFile: 'z'.repeat(8_000) }), undefined, 'a file within half the budget is fine');
	assert.strictEqual(m.unfittableRequest({ ...base, budget: 0, message: 'y'.repeat(400_000) }), undefined, 'budget 0 disables it');
}

// capToolOutput keeps a result's head and tail and names what it dropped.
{
	assert.strictEqual(m.capToolOutput('short', 100), 'short');
	assert.strictEqual(m.capToolOutput('x'.repeat(1_000), 0), 'x'.repeat(1_000), '0 means no cap');
	const out = m.capToolOutput('HEAD' + 'm'.repeat(10_000) + 'TAIL exit code 1', 900);
	assert.ok(out.startsWith('HEAD') && out.endsWith('TAIL exit code 1'), 'head and tail (a command\'s exit status) survive');
	assert.match(out, /9\d{3} characters omitted/);
	assert.ok(out.length < 1_100);
}

// A 429 rate-limit body mentions tokens and "exceed" but must stay a wait-and-retry.
{
	for (const msg of [
		'Rate limit reached for gpt-4o: you exceed the rate limit of 30000 tokens per minute',
		'429 Too Many Requests: you have exceeded your token quota',
		'Rate limit exceeded: tokens per minute (TPM) limit',
	]) {
		assert.ok(!m.isContextLengthError(msg), `rate limit is not an overflow: ${msg}`);
	}
	assert.ok(m.isContextLengthError('This model\'s maximum context length is 8192 tokens, however you requested 9000 tokens'));
	assert.ok(m.isContextLengthError('prompt tokens exceed the limit of the model'));
}

// Trimming never removes the step the model has not answered yet: its results are shortened instead.
{
	const calls = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, name: 'read_file', args: { path: `f${i}` } }));
	const msgs = [
		{ role: 'system', content: 'S' }, { role: 'user', content: 'REQ' },
		{ role: 'assistant', content: 'old '.repeat(500) },
		{ role: 'assistant', content: '', toolCalls: calls },
		...calls.map(c => ({ role: 'tool', content: `${c.id} ${big(4_000)}`, toolCallId: c.id })),
	];
	const out = m.trimMessages(msgs, 1_500);
	assert.strictEqual(out.filter(x => x.role === 'tool').length, 8);
	assert.ok(out.some(x => x.toolCalls?.length === 8));
}

// The compaction summary and the request in hand outlive every other old turn.
{
	const request = { role: 'user', content: 'the current request' };
	const msgs = [
		{ role: 'system', content: 'S' }, { role: 'user', content: 'first' },
		{ role: 'user', content: `${m.COMPACT_MARKER}\n\nwhat happened before` },
		{ role: 'assistant', content: `old ${big(3_000)}` },
		request,
		...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `${i} ${big(1_000)}` })),
	];
	const out = m.trimMessages(msgs, 2_200, request);
	assert.ok(out.length < msgs.length, 'something was dropped');
	assert.ok(out.some(x => x.content.includes('what happened before')));
	assert.ok(out.some(x => x.content.endsWith('the current request')));
	assert.ok(!out.some(x => x.content.startsWith('old ')));
	assert.strictEqual(out.filter(x => x.content.includes('[earlier messages removed')).length, 1, 'one note, wherever the gaps are');
}

// Old output that is not a read keeps its end and names where the rest is; the model's own
// checklist and the user's answers never fade.
{
	const step = (id, name, content) => [{ role: 'assistant', content: '', toolCalls: [{ id, name, args: { n: id } }] }, { role: 'tool', content, toolCallId: id }];
	const msgs = [
		{ role: 'user', content: 'go' },
		...step('cmd', 'run_command', `npm test ${big(3_000)} 3 failing: login.spec.ts`),
		...step('todo', 'update_todos', `Checklist ${big(1_000)} last item`),
		...step('read', 'read_file', `file ${big(3_000)}`),
		...Array.from({ length: 7 }, (_, i) => ({ role: 'assistant', content: `later ${i}` })),
	];
	const kept = [];
	const out = m.pruneToolOutput(msgs, { readTools: ['read_file'], wholeFileWriteTool: 'write_file', keepTools: ['update_todos'], keepOutput: (id, text) => { kept.push([id, text.length]); return 'out7'; } });
	const of = id => out.find(x => x.toolCallId === id).content;
	assert.match(of('cmd'), /^npm test/);
	assert.match(of('cmd'), /read_output \{id:"out7"\}/);
	assert.ok(of('cmd').endsWith('3 failing: login.spec.ts'), 'the end is where a failing run says why');
	assert.ok(of('cmd').length < 1_200);
	assert.deepStrictEqual(kept.map(k => k[0]), ['cmd']);
	assert.ok(of('todo').endsWith('last item'));
	assert.ok(of('read').endsWith(m.DECAY_MARKER), 'a read is still simply made again');
}

// The wording and the stated limit of providers whose refusals used to end the run.
for (const [text, limit] of [
	['prompt is too long: 208310 tokens > 200000 maximum', 200_000],
	['input length and `max_tokens` exceed context limit: 190000 + 16384 > 200000, decrease input length', 200_000],
	["This model's maximum prompt length is 131072 but the request contains 180000 tokens.", 131_072],
	['Please reduce the length of the messages or completion.', undefined],
	['request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it', 8_192],
	['Prompt exceeds max length', undefined],
	['Range of input length should be [1, 129024]', 129_024],
	['The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 1_048_576],
]) {
	assert.equal(isContextLengthError(text), true, text);
	assert.equal(parseTokenLimit(text), limit, text);
}

// A big attachment gives way to what the agent reads, in one cut that stays the same from step to step.
{
	const file = 'f'.repeat(600_000);
	const convo = n => [
		{ role: 'system', content: 'S' }, contextTurn(file), { role: 'user', content: 'the request' },
		...Array.from({ length: n }, (_, i) => [
			{ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: `${i}` } }] },
			{ role: 'tool', content: String(i).repeat(20_000), toolCallId: `c${i}` },
		]).flat(),
	];
	const one = trimMessages(convo(1), 100_000, undefined);
	assert.ok(one.at(-1).content.length === 20_000, 'the newest read is whole');
	assert.ok(one.some(x => x.content === 'the request'));
	assert.equal(trimMessages(convo(3), 100_000)[1].content, one[1].content, 'the same cut on a later step');
	assert.ok(estimateMessagesTokens(trimMessages(convo(20), 60_000)) <= 60_000);
}

// Old attachments of a chat give way too, once the caller has said which turn is the request.
{
	const pin = { role: 'user', content: 'now this' };
	const msgs = [
		{ role: 'system', content: 'S' }, { role: 'user', content: `first\n\n${'a'.repeat(400_000)}` }, { role: 'assistant', content: 'ok' }, pin,
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read_file', args: { path: 'x' } }] }, { role: 'tool', content: 'r'.repeat(24_000), toolCallId: 'c' },
	];
	const out = trimMessages(msgs, 60_000, pin);
	assert.equal(out.at(-1).content.length, 24_000);
	assert.ok(out.includes(pin) && out[1].content.startsWith('first'));
}

// The newest result is cut by what is missing, not blanked for the sake of a few tokens.
{
	const msgs = [
		{ role: 'system', content: 'S' }, { role: 'user', content: 'go' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read_file', args: { path: 'x' } }] }, { role: 'tool', content: 'r'.repeat(24_000), toolCallId: 'c' },
	];
	const budget = estimateMessagesTokens(msgs) - 30;
	const out = trimMessages(msgs, budget);
	assert.ok(out.at(-1).content.length > 23_000, String(out.at(-1).content.length));
	assert.ok(estimateMessagesTokens(out) <= budget);
}

// Only a call that succeeded replaces what came before it.
{
	const read = (id, content, extra) => [{ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', args: { path: 'a.ts' } }] }, { role: 'tool', content, toolCallId: id, ...extra }];
	const options = { readTools: ['read_file'], wholeFileWriteTool: 'write_file' };
	const good = 'code '.repeat(200);
	const denied = [{ role: 'assistant', content: '', toolCalls: [{ id: 'w', name: 'write_file', args: { path: 'a.ts', content: 'x' } }] }, { role: 'tool', content: 'The user denied', toolCallId: 'w', failed: true }];
	assert.equal(pruneToolOutput([...read('1', good), ...read('2', 'already read, see above', { failed: true })], options)[1].content, good);
	assert.equal(pruneToolOutput([...read('1', good), ...denied], options)[1].content, good);
	assert.notEqual(pruneToolOutput([...read('1', good), ...read('2', good)], options)[1].content, good);
	// A folder's rules stay when the result they came with is shortened.
	const rules = '\n\n[Instructions for src/]\nuse tabs';
	const kept = pruneToolOutput([...read('1', good + rules, { keepTail: rules }), ...read('2', good)], options)[1].content;
	assert.ok(kept.endsWith(rules) && kept.length < 400, kept);
}

console.log('test-context: all assertions passed');
