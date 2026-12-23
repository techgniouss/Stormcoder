/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/agent/contextWindow.ts. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-context-window.mjs
import assert from 'node:assert/strict';

const m = await import(new URL('../out/agent/contextWindow.js', import.meta.url));

// Known families resolve to their real windows.
assert.strictEqual(m.contextWindowFor('claude-fable-5'), 200_000);
assert.strictEqual(m.contextWindowFor('claude-sonnet-4-5-20250929'), 200_000);
assert.strictEqual(m.contextWindowFor('gpt-4o-mini'), 128_000);
// What GPT-5 takes as input: at its full 400k, compaction waited until past the point of refusal.
assert.strictEqual(m.contextWindowFor('gpt-5'), 272_000);
// By generation, so a model that does not exist yet is not taken for a tiny one.
for (const id of ['gpt-6.2-sol', 'openai/gpt-7-nova', 'gpt-11']) {
	assert.strictEqual(m.contextWindowFor(id), 272_000, id);
}
for (const id of ['sonnet', 'opus', 'haiku']) {
	assert.strictEqual(m.contextWindowFor(id), 200_000, `the Claude Code CLI's "${id}"`);
}
// A pinned maxContextTokens is the window for compaction too, not only the trim budget.
assert.strictEqual(m.contextWindowFor('my-256k-model', undefined, 200_000), 200_000);

// Reply room: models that think get more than the 8k default, by rule; the catalog's cap holds;
// and only an ordinary reply's worth comes off the conversation.
assert.deepStrictEqual(
	[['anthropic', 'claude-opus-5-6'], ['anthropic', 'claude-saga-8'], ['anthropic', 'claude-haiku-4-5'], ['anthropic', 'claude-3-5-haiku-latest'], ['openai', 'gpt-9-nova'], ['openai', 'gpt-4o'], ['groq', 'openai/gpt-oss-120b']].map(([p, id]) => m.outputFloorFor(p, id)),
	[64_000, 64_000, 16_384, 0, 32_000, 0, 0]);
assert.strictEqual(m.outputFloorFor('anthropic', 'claude-x-9', [{ id: 'claude-x-9', maxOutput: 20_000 }]), 20_000);
assert.strictEqual(m.replyHeadroom(64_000, 64_000), 16_384);
assert.strictEqual(m.replyHeadroom(100_000, 64_000), 100_000, 'a larger figure of the user\'s own is taken at its word');
assert.deepStrictEqual(m.requestBudgets({ model: 'claude-opus-5-6', maxOutputTokens: 64_000, headroom: 16_384 }), { maxTokens: 64_000, contextBudget: 160_000 - 16_384 });
assert.strictEqual(m.contextWindowFor('deepseek-ai/DeepSeek-R1'), 64_000);
assert.strictEqual(m.contextWindowFor('moonshot-v1-128k'), 128_000);
assert.strictEqual(m.contextWindowFor('qwen-max'), 128_000);
assert.strictEqual(m.contextWindowFor('meta/llama-3.1-70b-instruct'), 128_000);

// Unknown models get the conservative default.
assert.strictEqual(m.contextWindowFor('totally-unknown-model'), 64_000);
assert.strictEqual(m.contextWindowFor(''), 64_000);

// Budget: 80% of window minus response headroom, floored at the minimum.
assert.strictEqual(m.contextBudgetFor('claude-fable-5', 8_192), Math.floor(200_000 * 0.8) - 8_192);
assert.strictEqual(m.contextBudgetFor('totally-unknown-model', 8_192), Math.floor(64_000 * 0.8) - 8_192);
// A user override wins outright.
assert.strictEqual(m.contextBudgetFor('claude-fable-5', 8_192, 50_000), 50_000);
// Headroom can never push the budget below the floor.
assert.strictEqual(m.contextBudgetFor('totally-unknown-model', 60_000), 8_000);

// A window reported by the provider's catalog is authoritative and beats the name
// patterns — including for models the table has never heard of, which otherwise get the
// 64k default and compact themselves to death a few file reads into a run.
{
	const catalog = [
		{ id: 'vendor/brand-new-model', contextLength: 262_144 },
		{ id: 'anthropic/claude-sonnet-5', contextLength: 1_000_000 },
		{ id: 'vendor/no-window-reported' },
	];
	assert.strictEqual(m.contextWindowFor('vendor/brand-new-model', catalog), 262_144,
		'the catalog wins over the 64k default');
	assert.strictEqual(m.contextWindowFor('anthropic/claude-sonnet-5', catalog), 1_000_000,
		'the catalog wins over a name-pattern match too');
	assert.strictEqual(m.contextWindowFor('vendor/no-window-reported', catalog), 64_000,
		'a catalog entry without a window falls back to the patterns');
	assert.strictEqual(m.contextWindowFor('not-in-catalog', catalog), 64_000,
		'a model missing from the catalog falls back to the patterns');
	assert.strictEqual(m.contextBudgetFor('vendor/brand-new-model', 8_192, 0, catalog),
		Math.floor(262_144 * 0.8) - 8_192, 'the budget follows the catalog window');
}

// Models added to the pattern table so they stop landing on the 64k default.
assert.strictEqual(m.contextWindowFor('x-ai/grok-4'), 128_000);
assert.strictEqual(m.contextWindowFor('z-ai/glm-4.6'), 128_000);
assert.strictEqual(m.contextWindowFor('minimax/minimax-m2'), 192_000);
assert.strictEqual(m.contextWindowFor('openai/gpt-oss-120b'), 128_000);
assert.strictEqual(m.contextWindowFor('mistralai/devstral-medium'), 128_000);
// Mistral's own API offers `-latest` aliases, so the family patterns can't be keyed to a
// version number; `groq/compound` carries no model family in its id at all.
assert.strictEqual(m.contextWindowFor('mistral-medium-latest'), 128_000);
assert.strictEqual(m.contextWindowFor('mistral-small-latest'), 128_000);
assert.strictEqual(m.contextWindowFor('@cf/mistralai/mistral-small-3.1-24b-instruct'), 128_000);
assert.strictEqual(m.contextWindowFor('groq/compound'), 128_000);
// Still 32k: the older open-weights checkpoints genuinely have a small window, and widening
// the family patterns above must not sweep them up.
// budgetsForCeiling is the ONE place a stated per-request allowance is split between the
// reply reservation and the conversation. Both the agent loop and the plain streaming path
// call it; they previously carried three near-identical formulas, one using the raw limit
// where another used the discounted one — the kind of drift that reads as "works in Agent
// mode, fails in Ask".
{
	// Groq free tier, the case this exists for: the default 8192 reservation alone exceeds
	// the whole allowance, so the reply must come down before trimming can achieve anything.
	const groq = m.budgetsForCeiling(8_000, 8_192);
	assert.deepStrictEqual(groq, { reply: 1_800, conversation: 5_400 });
	assert.ok(groq.reply + groq.conversation <= 8_000, 'the two halves fit the allowance together');

	// Never asks for more reply than the user configured, however roomy the allowance.
	assert.strictEqual(m.budgetsForCeiling(300_000, 4_096).reply, 4_096);
	// And never collapses the reply to nothing on a tiny one.
	assert.strictEqual(m.budgetsForCeiling(1_000, 8_192).reply, 512);
	// Floors hold rather than going negative when the reservation eats the allowance.
	const tiny = m.budgetsForCeiling(1_000, 8_192);
	assert.ok(tiny.conversation >= 1_000 && tiny.reply >= 512, `floors hold: ${JSON.stringify(tiny)}`);
}

assert.strictEqual(m.contextWindowFor('open-mistral-7b'), 32_000);
// Two families whose newest release broke the pattern that matched the previous ones, both
// caught by test-model-axes.mjs landing them on the 64k default.
assert.strictEqual(m.contextWindowFor('z-ai/glm-5.2'), 200_000);
assert.strictEqual(m.contextWindowFor('z-ai/glm-4.6'), 128_000, 'GLM-5 must not shadow GLM-4');
assert.strictEqual(m.contextWindowFor('@cf/google/gemma-4-26b-a4b-it'), 256_000);
assert.strictEqual(m.contextWindowFor('google/gemma-3-12b-it'), 128_000, 'Gemma 4 must not shadow Gemma 3');
assert.strictEqual(m.contextWindowFor('google/gemma-3n-e4b-it'), 32_000);
assert.strictEqual(m.contextWindowFor('google/gemma-3-1b-it'), 32_000);
assert.strictEqual(m.contextWindowFor('google/gemma-2-9b-it'), 8_000);

// requestBudgets on a window too small for the configured reply plus a usable conversation.
// Before, an 8k model got an 8k conversation floor AND the full 8192 reservation — a request
// twice its window — and the context-length retry only ever shrank the conversation.
{
	const small = m.requestBudgets({ model: 'llama-2-7b', maxOutputTokens: 8_192 });
	assert.deepStrictEqual(small, { maxTokens: 1_800, contextBudget: 5_400 }, 'split like a stated 8k allowance');
	assert.ok(small.maxTokens + small.contextBudget <= 8_000, 'the request fits the window');
	// A window that fits the configured reply comfortably is sized exactly as before.
	assert.deepStrictEqual(m.requestBudgets({ model: 'claude-fable-5', maxOutputTokens: 8_192 }),
		{ maxTokens: 8_192, contextBudget: Math.floor(200_000 * 0.8) - 8_192 });
	// A stated allowance on a small window is bounded by the smaller of the two.
	assert.deepStrictEqual(m.requestBudgets({ model: 'llama-2-7b', maxOutputTokens: 8_192, stated: 30_000 }), small);
	// A pinned budget is the user's decision, small window or not.
	assert.deepStrictEqual(m.requestBudgets({ model: 'llama-2-7b', maxOutputTokens: 8_192, override: 6_000 }),
		{ maxTokens: 8_192, contextBudget: 6_000 });
	// An unknown model asked for a huge reply no longer overshoots its 64k default window.
	const huge = m.requestBudgets({ model: 'totally-unknown-model', maxOutputTokens: 30_000 });
	assert.ok(huge.maxTokens + huge.contextBudget <= 64_000, `fits the window: ${JSON.stringify(huge)}`);
}

// The o-series pattern is anchored: other model names containing "o1"/"o3" keep the default.
for (const id of ['o1', 'o3-mini', 'openai/o1-pro', 'azure:o4-mini']) {
	assert.strictEqual(m.contextWindowFor(id), 200_000, id);
}
for (const id of ['foo-o3', 'bar/baz-o4-mini', 'pro1']) {
	assert.strictEqual(m.contextWindowFor(id), 64_000, `not an o-series model: ${id}`);
}

// A million-token model is summarized at about 200k, unless the user pinned a figure.
{
	const { compactionWindowFor, summaryThinkingRoom } = await import(new URL('../out/agent/contextWindow.js', import.meta.url));
	assert.equal(Math.round(compactionWindowFor('gemini-3-pro') * 0.7), 199_500);
	assert.equal(compactionWindowFor('x', [{ id: 'x', contextLength: 2_000_000 }]), compactionWindowFor('gemini-3-pro'));
	assert.equal(compactionWindowFor('claude-opus-5'), 200_000);
	assert.equal(compactionWindowFor('gemini-3-pro', undefined, 900_000), 900_000);
	assert.ok(summaryThinkingRoom('anthropic', 'claude-opus-5') > 0);
	assert.equal(summaryThinkingRoom('groq', 'llama-3.3-70b'), 0);
}

// The meter's figures: the prompt split into its parts, in the provider's tokens.
{
	const { contextUsage, describeContextUsage, shortTokens } = await import(new URL('../out/agent/contextUsage.js', import.meta.url));
	const u = contextUsage({ system: 3_000, tools: 2_000, chat: 10_000 }, 1_000, 2, 'claude-x', 140_000, 200_000);
	assert.deepEqual(u, { used: 30_000, limit: 140_000, window: 200_000, model: 'claude-x', parts: { instructions: 4_000, rules: 2_000, tools: 4_000, chat: 20_000 } });
	assert.match(describeContextUsage(u), /about 30k of 140k tokens \(21%\) with claude-x\n- Instructions: 4k\n- Rules, memory and skills: 2k\n- Tools: 4k\n- Chat: 20k/);
	assert.deepEqual([950, 4_240, 9_960, 128_400, 999_600, 1_050_000].map(shortTokens), ['950', '4.2k', '10k', '128k', '1M', '1.05M']);
}

console.log('test-context-window: all assertions passed');
