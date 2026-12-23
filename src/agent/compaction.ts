/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChatMessage } from '../providers/types';
import { COMPACT_MARKER, dropOrphanToolResults, estimateMessagesTokens, estimateTokens, stepStart, trimMessages } from './context';

export { COMPACT_MARKER };

/**
 * Conversation auto-compaction. Trimming (context.ts) is a lossy emergency valve —
 * it blanks old tool output and drops turns once the budget is already blown.
 * Compaction runs *before* that point: when the conversation crosses a share of the
 * model's context window, the old middle turns are replaced by a model-written
 * summary, preserving the task state in far fewer tokens.
 */

/**
 * Share of the model's context window at which compaction kicks in on a backend that does
 * NOT cache prompt prefixes (NVIDIA's gateway, most local/self-hosted endpoints).
 *
 * Deliberately well under the window rather than just inside it. An agent step re-sends
 * the entire conversation, so with no caching the per-step cost is the conversation's
 * current size and the run's total cost is quadratic in its length. Letting the history
 * grow to 70% of a 128k window meant every step past that point paid ~85k tokens of
 * prefill before the model emitted a character. Compacting earlier trades a handful of
 * extra summarizer calls for a prompt that stays roughly half the size for the rest of
 * the run, which is the better bargain by a wide margin.
 */
export const COMPACT_TRIGGER = 0.45;

/**
 * The same share on a backend that DOES cache prompt prefixes (see
 * `ProviderInfo.cachesPrompts`).
 *
 * There the bargain inverts. A long prompt is served from cache — cheap and quick to first
 * token — while compaction costs a summarizer call *and* rewrites the middle of the
 * conversation, which invalidates the cached prefix and makes the next step pay full
 * price for everything. So compaction stays where it was: a measure for staying inside
 * the window, not a cost control.
 */
export const CACHED_COMPACT_TRIGGER = 0.7;

/**
 * Share of the trim budget compaction must stay under. Trimming is the lossy fallback,
 * so compaction has to get there first; this leaves a margin for the token estimate
 * being approximate.
 */
const TRIM_HEADROOM = 0.9;

/** Recent turns always kept verbatim — they carry the working state. */
const KEEP_RECENT_TURNS = 6;

/** Below this many compactable turns, a summary would cost more than it saves. */
const MIN_COMPACTABLE = 4;

/**
 * Response budget for the summary itself. Exported because callers must deduct it from what
 * they allow the summarizer to *send*: a backend charges the reservation and the prompt
 * against the same per-request allowance, so budgeting only the prompt overshoots by exactly
 * this much.
 */
export const SUMMARY_MAX_TOKENS = 1_500;

/** Reply room for the second try at a summary: most of it is there for models that think out loud first. */
const RETRY_MAX_TOKENS = 8_000;

/** {@link RETRY_MAX_TOKENS}, less where the whole request is small: the room comes off what the summarizer may read. */
function retryRoom(maxInputTokens: number | undefined): number {
	return maxInputTokens ? Math.min(RETRY_MAX_TOKENS, Math.max(SUMMARY_MAX_TOKENS * 2, Math.floor(maxInputTokens / 4))) : RETRY_MAX_TOKENS;
}

/** Appended to a summary the reply limit cut off, so its missing end is not read as "nothing else". */
const CUT_SUMMARY_NOTE = '[this summary was cut off by the output limit; check the files for anything it does not mention]';

const SUMMARY_PROMPT =
	'Summarize the conversation above for your own future reference; older turns will be ' +
	'replaced by this summary. Structure it as:\n' +
	'## Goal\n## Decisions & findings\n## Files read or changed (exact paths)\n' +
	'## Verification state (commands run, results)\n## Pending work\n' +
	'If the conversation begins with an earlier summary, carry over everything in it that still ' +
	'matters: it is the only record of those turns. ' +
	'Be specific, keep exact paths and identifiers, stay under 400 words. Output only the summary.';

/** What a summarizer call returned: its text, and whether the reply limit cut it off. */
export interface SummaryReply {
	readonly text: string;
	readonly truncated: boolean;
	/** The caller could not give the reply more room than it had, so asking again would end the same way. */
	readonly atLimit?: boolean;
}

/** What {@link compactMessages} made of a conversation. */
export interface Compacted {
	readonly messages: ChatMessage[];
	/** The turn that holds the new summary. An earlier one may still stand in the head. */
	readonly summary: ChatMessage;
	readonly before: number;
	readonly after: number;
	/** How many turns the summary stands for. */
	readonly replaced: number;
}

/**
 * The estimated-token count at which compaction should run.
 *
 * Normally `trigger` ({@link COMPACT_TRIGGER}, or {@link CACHED_COMPACT_TRIGGER} on a
 * caching backend) of the model's window. But the conversation is also subject to
 * `trimBudget` — the lossy trim that blanks old tool output — and on a small window that
 * budget can bite first: it reserves the whole response allowance up front, so for a
 * tight window (or a user-pinned `maxContextTokens`) the share can land *above* it.
 * Trimming would then degrade the conversation before compaction ever got a chance to
 * summarize it. Clamping to the budget's headroom keeps compaction first for every model,
 * which is the entire point of having it.
 */
export function compactionThreshold(contextWindow: number, trimBudget?: number, trigger = COMPACT_TRIGGER): number {
	const byWindow = contextWindow * trigger;
	return trimBudget && trimBudget > 0 ? Math.min(byWindow, trimBudget * TRIM_HEADROOM) : byWindow;
}

/**
 * True when `messages` have grown past the point where compaction should run. Pass
 * `trimBudget` (the ceiling handed to {@link trimMessages}) wherever it is known, so the
 * threshold accounts for it — see {@link compactionThreshold}.
 */
export function shouldCompact(
	messages: ChatMessage[],
	contextWindow: number,
	trimBudget?: number,
	trigger?: number,
	/** Tokens the request carries beyond the messages — the tool schemas. See `estimateToolsTokens`. */
	extraTokens = 0,
): boolean {
	return contextWindow > 0
		&& estimateMessagesTokens(messages) + extraTokens > compactionThreshold(contextWindow, trimBudget, trigger);
}

/**
 * Whether there is currently enough middle to be worth summarizing. Distinct from a
 * compaction *failure*: this is transient — a run that has not yet accumulated enough
 * turns will qualify a few steps later — so callers must not treat it as terminal.
 *
 * Judged on size as well as on the number of turns: turns that together are no longer than the
 * summary may be cannot get shorter by summarizing, and asking anyway cost a model call on every
 * step, each one ending in a summary that had to be thrown away. `pin` stays, so it is not counted.
 */
export function canCompact(messages: ChatMessage[], keepHead?: number, pin?: ChatMessage): boolean {
	return hasTurnsToCompact(messages, keepHead)
		&& estimateMessagesTokens(messages.slice(headEnd(messages, keepHead), compactableEnd(messages)).filter(m => m !== pin)) > SUMMARY_MAX_TOKENS;
}

/** The count alone, for someone who asked to compact: a short chat may still come out shorter. */
export function hasTurnsToCompact(messages: ChatMessage[], keepHead?: number): boolean {
	const start = headEnd(messages, keepHead);
	return start >= 0 && compactableEnd(messages) - start >= MIN_COMPACTABLE;
}

/** Index just past the turns that are never summarized; -1 when there is no turn to protect. */
function headEnd(messages: ChatMessage[], keepHead?: number): number {
	return keepHead === undefined ? firstTurnEnd(messages) : Math.min(Math.max(keepHead, 0), messages.length);
}

/**
 * Index just past the last turn that may be summarized. Never inside a step: with a flat count, a
 * step that read eight files left its last six results on the "recent" side and the call that
 * asked for them on the other, so all eight were lost and the model read them again.
 */
function compactableEnd(messages: ChatMessage[]): number {
	return stepStart(messages, messages.length - KEEP_RECENT_TURNS);
}

/**
 * Rewrites tool calls and tool results as plain prose turns.
 *
 * The summarizer is a normal chat completion with no `tools` declared, and the slice it
 * summarizes is cut at a fixed offset from the tail — so it routinely ends mid tool
 * sequence. Sent as-is that is an invalid request: OpenAI rejects an assistant
 * `tool_calls` with no answering `tool` messages, and Anthropic rejects `tool_use` /
 * `tool_result` blocks whenever `tools` is undefined, which is always here. Both 400s
 * were swallowed by the caller's catch, so compaction silently degraded to the lossy
 * trim it exists to replace. Flattening keeps the same information as text.
 */
function flattenToolTurns(messages: ChatMessage[]): ChatMessage[] {
	return messages.map(m => {
		if (m.role === 'tool') {
			return { role: 'user' as const, content: `[tool result] ${m.content}` };
		}
		if (m.toolCalls?.length) {
			const calls = m.toolCalls.map(c => `[tool call: ${c.name}(${safeArgs(c.args)})]`).join('\n');
			return { role: 'assistant' as const, content: m.content ? `${m.content}\n${calls}` : calls };
		}
		return m;
	});
}

/** Tokens {@link flattenToolTurns} may add to one turn. */
const FLATTEN_COST = 8;

/** Compact, non-throwing rendering of tool arguments for the summarizer transcript. */
function safeArgs(args: Record<string, unknown>): string {
	try {
		const s = JSON.stringify(args) ?? '';
		return s.length > 200 ? `${s.slice(0, 200)}…` : s;
	} catch {
		return '';
	}
}

/**
 * Index just past the first user turn, or -1 when there is none. Only a safe default
 * when the first user turn really is the task — see {@link compactMessages}'s `keepHead`.
 */
function firstTurnEnd(messages: ChatMessage[]): number {
	const firstUser = messages.findIndex(m => m.role === 'user');
	return firstUser === -1 ? -1 : firstUser + 1;
}

/**
 * Replaces the compactable middle of `messages` (everything between the head and the
 * last {@link KEEP_RECENT_TURNS}) with one summary turn produced by `summarize`.
 * Returns undefined when there is too little to compact or the summarizer
 * fails/returns nothing — callers then fall back to plain trimming.
 *
 * `keepHead` is how many leading messages to preserve verbatim. Pass it whenever the
 * caller knows the layout: an assembled request is `[system, attached context?, the
 * request, …]`, and the default — preserve through the first user turn — would then
 * protect the bulky context blob while summarizing away the request itself. Omit it
 * only for a bare conversation whose first user turn genuinely is the task.
 *
 * `maxInputTokens` bounds what the summarizer is *sent*. Without it this function asked the
 * model to read the entire conversation up to the tail, at full size — making the summarizer
 * call the largest single request a run ever made, larger than any agent step, since those
 * are trimmed to the context budget and this was not. On a backend with a tight per-request
 * allowance it therefore failed every time, twice in a row, and compaction switched itself
 * off for the rest of the run — on exactly the providers whose cost it exists to control.
 * Trimming happens *before* the tool turns are flattened, so the pass can still recognize
 * bulky tool output and blank it, keeping the narration a summary is actually made of.
 *
 * `pin` is the request the run is working on. In a chat with earlier turns it is not in the
 * head, so it is kept verbatim instead of being summarized away. It goes before the summary,
 * which covers what came after it too: placed last, it read as newer than a later "stop, do it
 * the other way" that the summary had already taken in.
 *
 * A summary cut off by the reply limit is asked for once more with more room, since what
 * goes missing is its end: the verification state and the pending work.
 */
export async function compactMessages(
	messages: ChatMessage[],
	summarize: (messages: ChatMessage[], maxTokens: number) => Promise<string | SummaryReply>,
	keepHead?: number,
	maxInputTokens?: number,
	pin?: ChatMessage,
): Promise<Compacted | undefined> {
	const start = headEnd(messages, keepHead);
	if (start < 0) {
		return undefined;
	}
	const end = compactableEnd(messages);
	if (end - start < MIN_COMPACTABLE) {
		return undefined;
	}
	const slice = messages.slice(0, end);
	const bounded = maxInputTokens && maxInputTokens > 0;
	// Two stages, because they can do different things. The first runs while tool turns are
	// still tool turns, so it can recognize a bulky file dump and blank it while leaving the
	// narration a summary is actually made of. The second runs on the finished payload,
	// because flattening ADDS characters — a `[tool result] ` prefix per turn — and a bound
	// measured before that is not the bound the request is judged by. Usually a no-op; on a
	// transcript of many small tool turns it was a 300-token overshoot, which is exactly the
	// margin a tight per-request allowance does not have.
	const payload = [
		...flattenToolTurns(bounded ? trimMessages(slice, Math.max(1, maxInputTokens - FLATTEN_COST * slice.length - estimateTokens(SUMMARY_PROMPT) - 4)) : slice),
		{ role: 'user' as const, content: SUMMARY_PROMPT },
	];
	const ask = async (reply: number): Promise<SummaryReply> => {
		const room = bounded ? Math.max(1, maxInputTokens - (reply - SUMMARY_MAX_TOKENS)) : 0;
		const out = await summarize(bounded ? trimMessages(payload, room) : payload, reply);
		return typeof out === 'string' ? { text: out.trim(), truncated: false } : { ...out, text: out.text.trim() };
	};
	let summary: string;
	try {
		let got = await ask(SUMMARY_MAX_TOKENS);
		if (got.truncated && !got.atLimit) {
			const again = await ask(retryRoom(bounded ? maxInputTokens : undefined)).catch(() => undefined);
			got = again?.text ? again : got;
		}
		summary = got.text && got.truncated ? `${got.text}\n\n${CUT_SUMMARY_NOTE}` : got.text;
	} catch {
		return undefined;
	}
	if (!summary) {
		return undefined;
	}
	const summaryTurn: ChatMessage = { role: 'user', content: `${COMPACT_MARKER}\n\n${summary}` };
	const compacted = dropOrphanToolResults([
		...messages.slice(0, start),
		...(pin && messages.slice(start, end).includes(pin) ? [pin] : []),
		summaryTurn,
		...messages.slice(end),
	]);
	const before = estimateMessagesTokens(messages);
	const after = estimateMessagesTokens(compacted);
	// A summary larger than what it replaces is a model that ignored the instruction; keeping the
	// real turns is both cheaper and more accurate.
	if (after >= before) {
		return undefined;
	}
	return {
		messages: compacted,
		summary: summaryTurn,
		before,
		after,
		replaced: end - start,
	};
}
