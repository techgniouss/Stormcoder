/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Per-model context-window resolution. The old fixed 120k budget overshot small
 * models (guaranteeing a wasted 400 round-trip before the halving fallback kicked
 * in) and undersold big ones. Patterns are matched in order — first hit wins —
 * against the raw model id, so gateway prefixes like `deepseek-ai/` still match.
 */

import { ModelEntry } from '../providers/types';

/**
 * For models no catalog and no pattern knows. Every model released in the last two years holds at
 * least this much; 32k, the old value, made a run summarize itself after a few file reads.
 */
export const DEFAULT_WINDOW = 64_000;

/** Floor below which shrinking the budget would starve the conversation entirely. */
const MIN_BUDGET = 8_000;

/** Share of the window offered to the conversation; the rest absorbs estimate error. */
const WINDOW_SHARE = 0.8;

const WINDOWS: Array<[RegExp, number]> = [
	[/claude/i, 200_000],
	// The Claude Code CLI's own names for its models.
	[/^(?:sonnet|opus|haiku|fable)\b/i, 200_000],
	// What GPT-5 takes as input (its 400k includes the reply). GPT-6 and later hold 1.05M, but a
	// prompt over 272k is billed at twice the rate, so the same figure serves as their ceiling.
	[/gpt-(?:[5-9]|\d\d)/i, 272_000],
	[/gpt-4\.1/i, 1_000_000],
	[/gpt-oss/i, 128_000],
	[/(?:^|[/:])o[134](-mini|-pro)?\b/i, 200_000],
	[/gpt-4o|gpt-4-turbo/i, 128_000],
	[/deepseek-r1|deepseek-reasoner/i, 64_000],
	[/deepseek/i, 128_000],
	[/kimi-k\d|moonshot.*256k/i, 256_000],
	[/kimi|moonshot/i, 128_000],
	[/qwen/i, 128_000],
	[/llama-?3\.[123]|llama-?4/i, 128_000],
	[/llama/i, 8_000],
	[/gemini/i, 1_000_000],
	[/grok/i, 128_000],
	// GLM-5.2 is documented at 1M, but gateways routinely serve the family with a smaller
	// window than the model card claims, and overshooting costs a 400 and a halving retry on
	// every request until it settles. 200k is GLM-5.1's window — comfortably large, safely
	// under 5.2's — and a fetched catalog raises it to the truth where the host reports one.
	[/glm-5/i, 200_000],
	[/glm-4|glm-z/i, 128_000],
	[/minimax/i, 192_000],
	[/command-a|command-r/i, 128_000],
	[/nemotron/i, 128_000],
	// Gemma 4: 256k. Gemma 3 is 128k except the 1B and the 3n (on-device) checkpoints at 32k;
	// only Gemma 2 is the 8k the family used to be known for.
	[/gemma-?4/i, 256_000],
	[/gemma-?3n|gemma-?3-1b/i, 32_000],
	[/gemma-?3/i, 128_000],
	[/gemma-?2/i, 8_000],
	[/phi-?[34]/i, 128_000],
	[/mistral-large|mistral-medium|mistral-small|mixtral-8x22b|ministral|magistral|devstral|codestral/i, 128_000],
	[/mistral|mixtral/i, 32_000],
	// Groq's agentic systems; the underlying Llama checkpoints are matched above, but the
	// `groq/compound` ids carry no model family in the name to match on.
	[/compound/i, 128_000],
	[/muse-spark|granite|mimo|step-?\d|ernie/i, 128_000],
	[/hunyuan|\bhy\d|seed-oss|nova-(?:lite|pro|premier|2)/i, 256_000],
];

/**
 * The model's total context window in tokens (input + output).
 *
 * `entries` is the provider's fetched model catalog, when it has been loaded. A window
 * the catalog reports is authoritative and always wins: the name patterns below cannot
 * know every model a gateway serves, and falling back to {@link DEFAULT_WINDOW} for a
 * large-window model makes compaction fire from the first few file reads onward, which
 * summarizes away working state the run still needs.
 *
 * `override` is the user's own figure (`stormcoder.agent.maxContextTokens`). It stands in for the
 * window as a whole, so compaction waits for it too, not just the trim budget.
 */
export function contextWindowFor(model: string, entries?: ModelEntry[], override?: number): number {
	if (override && override > 0) {
		return override;
	}
	const reported = entries?.find(e => e.id === model)?.contextLength;
	if (reported && reported > 0) {
		return reported;
	}
	for (const [pattern, window] of WINDOWS) {
		if (pattern.test(model)) {
			return window;
		}
	}
	return DEFAULT_WINDOW;
}

/**
 * Largest window a run is allowed to fill before it is summarized, whatever the model holds. Every
 * step sends the whole conversation again, so on a million-token model one long run grew to 700k
 * tokens a step. 70% of this, where a caching provider compacts, is about 200k: the ceiling the
 * Claude models have always had here.
 */
const COMPACT_WINDOW_CAP = 285_000;

/** The window compaction is timed by: the model's own up to {@link COMPACT_WINDOW_CAP}, or the figure the user pinned. */
export function compactionWindowFor(model: string, entries?: ModelEntry[], override?: number): number {
	const window = contextWindowFor(model, entries, override);
	return override && override > 0 ? window : Math.min(window, COMPACT_WINDOW_CAP);
}

/**
 * Extra reply room for a summary written by a model that thinks first: its thinking comes out of
 * the same allowance, and a summary's own 1,500 tokens were gone before it wrote a word.
 */
export function summaryThinkingRoom(providerId: string, model: string): number {
	return outputFloorFor(providerId, model) > 0 ? 6_000 : 0;
}

/**
 * The estimated-token budget for the conversation sent to `model`: a share of the
 * window minus the response headroom, floored. An explicit user `override`
 * (stormcoder.agent.maxContextTokens > 0) wins outright.
 */
export function contextBudgetFor(model: string, maxOutputTokens: number, override?: number, entries?: ModelEntry[]): number {
	if (override && override > 0) {
		return override;
	}
	return Math.max(MIN_BUDGET, Math.floor(contextWindowFor(model, entries) * WINDOW_SHARE) - maxOutputTokens);
}

/** Reply room for models that think: thinking is charged to the same allowance as the answer. */
const THINKING_OUTPUT = 32_000;
/** Of a large reply allowance, the part the conversation makes room for; see {@link replyHeadroom}. */
const HEADROOM_CAP = 16_384;

/**
 * The reply allowance to use while the setting is at its default, for models that need more than
 * its 8,192 tokens: their thinking counts against it, so a mid-sized file write was cut off and
 * redone in pieces. Only used tokens are billed. 0 leaves the setting as it is; providers that cap
 * output lower, or charge the reservation itself, are not listed.
 */
export function outputFloorFor(providerId: string | undefined, model: string, entries?: ModelEntry[]): number {
	const m = model.toLowerCase();
	let floor = 0;
	if (providerId === 'anthropic' && m.includes('claude')) {
		// Models before 4.6 also reject a request whose prompt and reply allowance exceed the window.
		floor = /claude-(?:[123]|instant)/.test(m) && !/claude-3-7/.test(m) ? 0
			: /claude-3-7|claude-(?:opus|sonnet|haiku)-4(?:-[0-5](?!\d)|-\d{8}|$)/.test(m) ? 16_384 : 64_000;
	} else if ((providerId === 'openai' && !/^(?:ft:)?(?:gpt-[34]|chatgpt)/.test(m))
		|| (providerId === 'gemini' && !/gemini-(?:1|2\.0)/.test(m))
		|| (providerId === 'kimi' && /kimi-k(?:2\.[5-9]|2-thinking|[3-9]|\d\d)/.test(m))
		|| (providerId === 'zai' && /glm-(?:[5-9]|4\.[67])/.test(m))) {
		floor = THINKING_OUTPUT;
	}
	const cap = entries?.find(e => e.id === model)?.maxOutput;
	return cap ? Math.min(floor, cap) : floor;
}

/**
 * How much of a reply allowance to take off the conversation's budget. A large allowance is a
 * ceiling few replies come near, and the models it is raised for hold far more than the budget is
 * drawn from, so only an ordinary reply's worth is set aside.
 */
export function replyHeadroom(maxOutputTokens: number, floor: number): number {
	return floor > 0 && maxOutputTokens <= floor ? Math.min(maxOutputTokens, HEADROOM_CAP) : maxOutputTokens;
}

/** Fraction of a stated ceiling actually spent, since our token count is an estimate. */
const STATED_LIMIT_SHARE = 0.9;
/** Share of that left for the model's reply, and the floor under it. */
const STATED_OUTPUT_SHARE = 0.25;
const MIN_OUTPUT_TOKENS = 512;
/** Floor for a conversation budget derived from a stated ceiling. */
const MIN_STATED_CONTEXT_TOKENS = 1_000;

/** How a per-request token ceiling divides between the reply and the conversation. */
export interface CeilingBudgets {
	/** Tokens to reserve for the reply — never above what the user configured. */
	readonly reply: number;
	/** Tokens left for the conversation once that reservation is taken. */
	readonly conversation: number;
}

/**
 * Splits a backend's stated per-request token allowance into the two budgets that are
 * charged against it.
 *
 * Both halves move together, which is why this is one function and not two: the allowance
 * covers the prompt *and* the reserved output, so on Groq's 8k free tier the default 8192
 * reservation exceeds it before a single character of conversation is added, and trimming
 * the conversation alone can never rescue the request.
 *
 * Shared by the agent loop and the plain streaming path. They had drifted into three
 * near-identical formulas — one using the raw limit where another used the discounted one —
 * which is the kind of difference that shows up as "it works in Agent mode but not in Ask".
 */
export function budgetsForCeiling(limit: number, configuredOutput: number): CeilingBudgets {
	const usable = Math.floor(limit * STATED_LIMIT_SHARE);
	const reply = Math.max(MIN_OUTPUT_TOKENS, Math.min(configuredOutput, Math.floor(usable * STATED_OUTPUT_SHARE)));
	return { reply, conversation: Math.max(MIN_STATED_CONTEXT_TOKENS, usable - reply) };
}

/** Everything needed to size one request to a model. */
export interface RequestBudgetInput {
	readonly model: string;
	/** What the user configured for the reply (already adjusted for the mode, if it is). */
	readonly maxOutputTokens: number;
	/** What of that to take off the conversation's budget, when not all of it. See {@link replyHeadroom}. */
	readonly headroom?: number;
	/** `stormcoder.agent.maxContextTokens`, when the user pinned one. */
	readonly override?: number;
	/** The provider's fetched catalog, when loaded. */
	readonly entries?: ModelEntry[];
	/** The backend's stated per-request token allowance, from response headers or a 413. */
	readonly stated?: number;
}

/**
 * The two budgets one request is sized by: how much reply to reserve, and how much
 * conversation may be sent.
 *
 * Every dispatch path needs both, and they must be derived together from the same
 * numbers — a reply reservation taken from the raw allowance while the conversation
 * budget is taken from the discounted one produces a request that fits neither. This is
 * the single place the two are computed, so the agent loop, the plain streaming path and
 * the Auto pipeline's text phases cannot disagree about what fits.
 */
export function requestBudgets(input: RequestBudgetInput): { maxTokens: number; contextBudget: number } {
	const headroom = input.headroom ?? input.maxOutputTokens;
	const windowBudget = contextBudgetFor(input.model, headroom, input.override, input.entries);
	const window = contextWindowFor(input.model, input.entries);
	// A window too small for the configured reply plus a usable conversation is split the way
	// a stated allowance is. Left to `contextBudgetFor`, an 8k-window model got the 8k budget
	// floor *and* the default 8192-token reservation — a request twice its window, refused
	// before a word of the conversation mattered, and never repaired, since the context-length
	// retry shrinks only the conversation. A pinned budget is the user's call and is left alone.
	const tooSmall = !(input.override && input.override > 0) && Math.floor(window * WINDOW_SHARE) - headroom < MIN_BUDGET;
	const ceiling = input.stated && input.stated > 0
		? (tooSmall ? Math.min(input.stated, window) : input.stated)
		: (tooSmall ? window : 0);
	if (!ceiling) {
		return { maxTokens: input.maxOutputTokens, contextBudget: windowBudget };
	}
	const { reply, conversation } = budgetsForCeiling(ceiling, input.maxOutputTokens);
	// The window still binds when it is the smaller of the two: an allowance is per request,
	// not a window, so a roomy allowance must never widen a small model's budget. (When the
	// window itself was split, its floored budget is the looser figure and must not win.)
	return { maxTokens: reply, contextBudget: tooSmall ? conversation : Math.min(conversation, windowBudget) };
}
