/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChatMessage, ToolCall, ToolSpec } from '../providers/types';
import { sliceText } from '../textSlice';

/**
 * Conversation-window management. A long agent run accumulates every file it read and
 * every command it ran, so without trimming the request eventually exceeds the model's
 * context window and the provider rejects it outright — which the user experiences as
 * the chat dying mid-task. These helpers are pure so they can be unit-tested without a
 * provider or the extension host.
 */

/** Marker left in place of content that was dropped, so the model knows it is missing. */
export const TRIM_MARKER = '[earlier tool output trimmed to fit the context window]';

/**
 * Left where whole middle turns were dropped. Deliberately constant (no count): the cut moves
 * a little every step, and a note whose text changed each time rewrote the request prefix and
 * defeated prompt caching for nothing.
 */
export const REMOVED_NOTE = '[earlier messages removed to fit the context window — ask again if you need details from them]';

/** Leads the synthetic turn that replaces compacted history (see `compaction.ts`). */
export const COMPACT_MARKER = '[Conversation summary — earlier turns were compacted]';

/**
 * Whether `m` is a compaction summary, including one that already had the "removed" note merged
 * into it. It stands for everything that happened before it, so it is the last thing to drop:
 * trimming used to take it first, being the oldest turn, and the run forgot all its history.
 */
function isSummaryTurn(m: ChatMessage): boolean {
	return m.role === 'user' && (m.content.startsWith(COMPACT_MARKER) || m.content.startsWith(`${REMOVED_NOTE}\n\n${COMPACT_MARKER}`));
}

/**
 * `index` moved back to the start of the step it falls in: an assistant turn and the results of
 * the calls it made are one unit, since a result without its call is rejected by providers and
 * had to be dropped. Cutting inside a step therefore threw away results the model had asked for
 * and not yet read.
 */
export function stepStart(messages: readonly ChatMessage[], index: number): number {
	let at = Math.min(index, messages.length);
	while (at > 0 && at < messages.length && messages[at].role === 'tool') {
		at--;
	}
	return at;
}

/**
 * Shortens one old tool result to its head plus {@link TRIM_MARKER}. Idempotent: a result that
 * already carries the marker is returned as is, never trimmed again with a second marker.
 *
 * `outputId` names where the whole text is kept. Without it a trimmed build log can only be had
 * back by running the build again.
 */
function shortenToolContent(content: string, outputId?: string, keepChars = 200): string {
	if (content.endsWith(TRIM_MARKER)) {
		return content;
	}
	const where = outputId ? `[read_output {id:"${outputId}"} has all of it]\n` : '';
	return `${sliceText(content, 0, Math.max(200, keepChars))}\n\n${where}${TRIM_MARKER}`;
}

/** Applies `shorten` to a tool result, leaving {@link ChatMessage.keepTail} standing behind it. */
function shortenBody(m: ChatMessage, shorten: (body: string) => string): string {
	const tail = m.keepTail;
	return tail && m.content.endsWith(tail) ? shorten(m.content.slice(0, m.content.length - tail.length)) + tail : shorten(m.content);
}

/** Whether a tool result is long enough to shorten and has not been shortened yet. */
function shortenable(m: ChatMessage): boolean {
	const body = m.keepTail && m.content.endsWith(m.keepTail) ? m.content.slice(0, m.content.length - m.keepTail.length) : m.content;
	return m.role === 'tool' && body.length >= MIN_TRIMMABLE && !body.endsWith(TRIM_MARKER);
}

/** Leads the turn that carries attached files/selection ahead of the conversation. */
const CONTEXT_PREFIX = 'Context for the request:';

/** Marker left where attached context was cut short to fit. */
export const CONTEXT_CUT_MARKER = '[the rest of the attached context was cut to fit this model\'s request budget]';

/**
 * The user turn carrying attached context. Built here, and only here, so {@link trimMessages}
 * can recognize it: it is protected like the task, yet unlike the task it may be cut down
 * when nothing else is left to cut.
 */
export function contextTurn(content: string): ChatMessage {
	return { role: 'user', content: `${CONTEXT_PREFIX}\n\n${content}` };
}

/**
 * The most of a request that attached text may take once something has to give. Attached files come
 * first in the conversation and never go away, so an unbounded one left every file the agent read
 * afterwards cut to its first lines, for the whole run.
 */
export const ATTACHED_SHARE = 0.4;

/**
 * How many trailing messages are protected from each pass. Shortening an old file dump
 * is cheap, so only the last couple of turns are off-limits; dropping whole turns loses
 * the model's reasoning trail, so that pass protects a much longer tail.
 */
const KEEP_RECENT_TOOL_OUTPUT = 2;
const KEEP_RECENT_TURNS = 6;

/** Tokens the marker of a shortened result takes, with room for the line that says where the rest is. */
const SHORTEN_COST = 40;

/** Tool results shorter than this aren't worth trimming — the marker costs nearly as much. */
const MIN_TRIMMABLE = 400;

/**
 * Rough token estimate. Deliberately cheap and dependency-free: ~4 characters per token
 * is close enough across English prose, code and JSON to decide *when* to trim, and being
 * approximate is safe because the budget is set well below the real context window.
 */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** The most a provider charges for one picture, whatever its size: larger ones are scaled down first. */
const MAX_IMAGE_TOKENS = 1_600;

/** Estimated token cost of one message, including its per-message overhead. */
function estimateMessageTokens(m: ChatMessage): number {
	let total = estimateTokens(m.content) + 4;
	for (const call of m.toolCalls ?? []) {
		total += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args)) + 4;
	}
	// Counted, so a chat full of screenshots does not sail past the budget undetected, but at
	// what a provider charges for one. By its encoded length a single pasted screenshot was
	// larger than most windows, and every tool result in the run was trimmed to make room for it.
	for (const img of m.images ?? []) {
		total += img.estimatedTokens ?? Math.min(estimateTokens(img.data), MAX_IMAGE_TOKENS);
	}
	return total;
}

/**
 * Estimated token cost of the tool schemas, which every agent request carries alongside
 * the conversation.
 *
 * Counted because they are not free and not small: the built-in set alone serializes to
 * roughly 1.9k tokens, and a connected MCP server can add several times that with no
 * upper bound. Budgeting against the messages alone therefore understated every agent
 * request by a fixed amount — enough, on a 32k-window model, to push a request the budget
 * called safe over the real limit, which costs a wasted round trip on the halve-and-retry
 * path and delays compaction that should already have run.
 */
export function estimateToolsTokens(tools: ToolSpec[]): number {
	let total = 0;
	for (const tool of tools) {
		// Serialized rather than measured field by field: the JSON punctuation of a nested
		// parameter schema is most of its cost, and omitting it would repeat the original
		// mistake at a smaller scale.
		total += estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
	}
	return total;
}

/**
 * Largest share of a request's conversation budget that its fixed part — the system prompt
 * plus the tool schemas, both re-sent on every request — may take before the compact prompt
 * replaces the full one.
 *
 * The fixed part is the one thing {@link trimMessages} can never shrink, so past this share
 * every request is either refused outright or left with too little room for a single file
 * read to survive trimming. Half is where the conversation still gets the larger share.
 */
const MAX_FIXED_PROMPT_SHARE = 0.5;

/**
 * Whether a request whose system prompt and tool schemas cost the given tokens needs the
 * compact prompt to leave the conversation room inside `budget`. A budget of 0 means
 * trimming is disabled, and so is this.
 */
export function needsCompactPrompt(systemTokens: number, toolTokens: number, budget: number): boolean {
	return budget > 0 && systemTokens + toolTokens > budget * MAX_FIXED_PROMPT_SHARE;
}

/** `messages` with its leading system prompt replaced by `system`; unchanged when it has none. */
export function withSystemPrompt(messages: ChatMessage[], system: string): ChatMessage[] {
	if (messages[0]?.role !== 'system' || messages[0].content === system) {
		return messages;
	}
	return [{ ...messages[0], content: system }, ...messages.slice(1)];
}

/**
 * The tool schemas the compact prompt sends: every description, at every depth, cut to its
 * first sentence. Names, types and `required` are untouched, so every call that was valid
 * stays valid; what goes is the advice, which the compact doctrine restates in brief.
 * Saves about a third of the built-in set (~2.0k → ~1.3k tokens).
 */
export function compactToolSpecs(tools: ToolSpec[]): ToolSpec[] {
	return tools.map(tool => ({
		name: tool.name,
		description: firstSentence(tool.description),
		parameters: compactSchema(tool.parameters) as Record<string, unknown>,
	}));
}

/**
 * A sentence ends at terminal punctuation followed by a capital, so "e.g. \"src/**\"" and
 * "path:line: text" survive intact — those examples are exactly what a model needs.
 */
function firstSentence(text: string): string {
	return text.split(/(?<=[.!?])\s+(?=[A-Z])/)[0];
}

function compactSchema(node: unknown): unknown {
	if (Array.isArray(node)) {
		return node.map(compactSchema);
	}
	if (!node || typeof node !== 'object') {
		return node;
	}
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		out[key] = key === 'description' && typeof value === 'string' ? firstSentence(value) : compactSchema(value);
	}
	return out;
}

/** What {@link unfittableRequest} judges. */
export interface RequestFloor {
	readonly model: string;
	/** The conversation budget for one request, in estimated tokens; 0 disables the check. */
	readonly budget: number;
	/** The smallest system prompt this request could be sent with. */
	readonly instructions: string;
	/** The user's own newest message (text only). */
	readonly message: string;
	/** Whole-file Edit mode's file, which must go in and come back whole. */
	readonly wholeFile?: string;
}

/**
 * Why a request cannot fit its budget however it is trimmed, with what to do about it; or
 * undefined when it can.
 *
 * Trimming shrinks old turns and cuts attached context, but never the instructions (the
 * compact prompt is their floor) or the user's own message, which is the task. Whole-file
 * Edit mode must see and hand back the entire file, so cutting it would return the file with
 * its tail missing. Sending any of these anyway only buys a provider refusal.
 *
 * Text only: what providers bill for a picture is a guess, and a guess is no reason to refuse one.
 */
export function unfittableRequest(req: RequestFloor): string | undefined {
	if (req.budget <= 0) {
		return undefined;
	}
	const k = (tokens: number) => `~${Math.max(1, Math.round(tokens / 1000))}k`;
	if (req.wholeFile !== undefined) {
		// Half: the file goes in whole, and the reply carries it back whole, continuing over
		// as many rounds as the reply limit needs — each of which resends what was written.
		const file = estimateTokens(req.wholeFile);
		if (file > req.budget / 2) {
			return `This file is ${k(file)} tokens — too large for ${req.model} (${k(req.budget)} tokens per request) to rewrite whole. `
				+ 'Select the part to change and use an inline action, use Agent mode (it edits in place), or pick a model with a larger context window.';
		}
	}
	const message = estimateTokens(req.message);
	if (estimateTokens(req.instructions) + message > req.budget) {
		return `Your message is ${k(message)} tokens, and ${req.model} accepts ${k(req.budget)} per request including its instructions. `
			+ 'Shorten or split the message, or pick a model with a larger context window.';
	}
	return undefined;
}

/**
 * A tool result cut to `maxChars`, keeping its head and tail and saying what was left out.
 *
 * `read_file` and `fetch_url` page themselves to the run's budget; everything else did not.
 * A 200-match search, a long listing or a verbose build log could each be larger than a small
 * model's whole budget, so trimming cut it to 200 characters before the model saw it, and the
 * model ran it again. The head carries what was asked for first; the tail carries a command's
 * exit status and final errors.
 *
 * `outputId` keeps the whole text and names it, so the middle can be read instead of asked for again.
 */
export function capToolOutput(text: string, maxChars: number, outputId?: () => string | undefined): string {
	if (maxChars <= 0 || text.length <= maxChars) {
		return text;
	}
	const head = Math.floor(maxChars * 2 / 3);
	const tail = maxChars - head;
	const omitted = text.length - head - tail;
	const id = outputId?.();
	const how = id ? `read them with read_output {id:"${id}"}, or search them with its "query"` : 'narrow the call (a glob, a path, a smaller range) to see them';
	return `${sliceText(text, 0, head)}\n\n[… ${omitted} characters omitted to fit this model's request budget — ${how} …]\n\n${sliceText(text, text.length - tail)}`;
}

/**
 * Estimated tokens of the reasoning replayed with earlier tool calls. Apart from
 * {@link estimateMessagesTokens} because only some backends are sent it.
 */
export function replayedReasoningTokens(messages: ChatMessage[]): number {
	let total = 0;
	for (const m of messages) {
		if (m.toolCalls?.length) {
			const { text, details, items } = m.reasoning ?? {};
			for (const part of [text, details, items, m.thinkingBlocks]) {
				total += part ? estimateTokens(typeof part === 'string' ? part : JSON.stringify(part)) : 0;
			}
		}
	}
	return total;
}

/** Estimated token cost of a whole conversation, including per-message overhead. */
export function estimateMessagesTokens(messages: ChatMessage[]): number {
	let total = 0;
	for (const m of messages) {
		total += estimateMessageTokens(m);
	}
	return total;
}

/**
 * Shrinks a conversation to fit `budget` estimated tokens, oldest and bulkiest first.
 *
 * The system prompt, the original request, and the {@link KEEP_RECENT} most recent turns
 * are always preserved — they carry the task and its current state. Everything in between
 * is reduced by shortening old tool results (file dumps, command output), which is where
 * essentially all the weight is. Assistant/user prose is never rewritten, so the model's
 * own reasoning trail stays intact.
 *
 * `pin` is a turn that is never dropped: the request the run is working on, which in a chat
 * with earlier turns is not the first user turn this function protects by itself.
 *
 * `keepOutput` keeps the full text of a result that should not simply be asked for again (a
 * command, a sub-agent's report) and returns the id it can be read back by.
 *
 * Returns the original array unchanged when it already fits, so the common case is free.
 */
export function trimMessages(messages: ChatMessage[], budget: number, pin?: ChatMessage, keepOutput?: KeepOutput): ChatMessage[] {
	if (budget <= 0 || estimateMessagesTokens(messages) <= budget) {
		return messages;
	}
	const trimmed = [...messages];
	const shorten = outputShortener(messages, keepOutput);
	// Never touch the system prompt or the first user turn: they carry the task itself. A caller that
	// names the task has said which turn that is, so the chat's opening message is history like the
	// rest; only the attached files keep their place.
	const firstUser = trimmed.findIndex(m => m.role === 'user');
	const opening = firstUser >= 0 && (!pin || trimmed[firstUser] === pin || trimmed[firstUser].content.startsWith(CONTEXT_PREFIX)) ? firstUser + 1 : 0;
	const start = Math.max(opening, trimmed.findIndex(m => m.role !== 'system'));

	// Running total, adjusted by each edit rather than recomputed from scratch.
	//
	// Both passes below used to call `estimateMessagesTokens(trimmed)` per iteration, each
	// walk re-measuring every message (and re-`JSON.stringify`-ing every tool call) in the
	// conversation. That is quadratic in transcript length on a function called before
	// EVERY agent step, so a long run spent an increasing share of each step re-counting
	// characters it had already counted. Tracking the delta is exact — the same helper
	// measures the message before and after — and turns both passes linear.
	let total = estimateMessagesTokens(trimmed);

	// Attached text over its share goes first, in one cut to that share, so it is the same text on
	// every later step. With no tool output to protect it is only cut by what is missing (pass 4).
	if (trimmed.some(m => m.role === 'tool')) {
		const share = Math.floor(budget * ATTACHED_SHARE);
		for (let i = 0; i < trimmed.length && total > budget; i++) {
			const m = trimmed[i];
			if (m.role !== 'user' || m === pin || isSummaryTurn(m) || !(pin || m.content.startsWith(CONTEXT_PREFIX)) || estimateTokens(m.content) <= share) {
				continue;
			}
			const before = estimateMessageTokens(m);
			trimmed[i] = { ...m, content: `${sliceText(m.content, 0, share * 4)}\n\n${CONTEXT_CUT_MARKER}` };
			total += estimateMessageTokens(trimmed[i]) - before;
		}
	}

	// Pass 1: shorten the biggest tool results, newest couple excluded — the model is
	// usually still working with those.
	const candidates = [];
	for (let i = start; i < trimmed.length - KEEP_RECENT_TOOL_OUTPUT; i++) {
		if (shortenable(trimmed[i])) {
			candidates.push(i);
		}
	}
	candidates.sort((a, b) => trimmed[b].content.length - trimmed[a].content.length);
	for (const i of candidates) {
		if (total <= budget) {
			break;
		}
		const before = estimateMessageTokens(trimmed[i]);
		// Keep the head: the start of a file or command output usually identifies it.
		trimmed[i] = { ...trimmed[i], content: shorten(trimmed[i]) };
		total += estimateMessageTokens(trimmed[i]) - before;
	}

	// Pass 2: still too big, so drop whole middle turns oldest-first, leaving one note
	// behind so the model can tell that history was removed rather than never happened.
	// Whole steps only, and never the summary of what came before or the request being worked on.
	if (total > budget) {
		const floor = Math.max(start, stepStart(trimmed, trimmed.length - KEEP_RECENT_TURNS));
		const cut = new Set<number>();
		// What the note costs is part of the sum: left out, the drop stopped a few tokens short and the
		// next pass blanked the newest file to make up for them.
		const note = estimateTokens(REMOVED_NOTE) + 4;
		let dropped = -note;
		for (let i = start; i < floor && total - dropped > budget;) {
			// A step: the turn and any tool results that answer it.
			let end = i + 1;
			while (end < floor && trimmed[end].role === 'tool') {
				end++;
			}
			if (!isSummaryTurn(trimmed[i]) && trimmed[i] !== pin) {
				for (let j = i; j < end; j++) {
					dropped += estimateMessageTokens(trimmed[j]);
					cut.add(j);
				}
			}
			i = end;
		}
		if (cut.size > 0) {
			const kept: ChatMessage[] = [];
			let noted = false;
			for (let i = 0; i < trimmed.length; i++) {
				if (!cut.has(i)) {
					kept.push(trimmed[i]);
					continue;
				}
				if (noted || cut.has(i + 1)) {
					continue;
				}
				noted = true;
				const next = trimmed[i + 1];
				// The note is a user-role turn, and two user turns in a row are rejected or silently
				// merged by some backends, so it joins its neighbour instead of standing beside it.
				if (next?.role === 'user') {
					kept.push({ ...next, content: next.content.startsWith(REMOVED_NOTE) ? next.content : `${REMOVED_NOTE}\n\n${next.content}` });
					i++;
				} else {
					kept.push({ role: 'user', content: REMOVED_NOTE });
				}
			}
			trimmed.splice(0, trimmed.length, ...kept);
			// Re-measured: the merge changed more than the dropped turns' own weight.
			total = estimateMessagesTokens(trimmed);
		}
	}
	// Pass 3: the recent tool output this function normally protects is, at this point, the
	// only thing left over budget — one fresh file read is 24k characters, so on a small
	// budget it can exceed the whole allowance by itself. Protecting it meant returning a
	// conversation that does NOT fit the budget the caller asked for, which the caller then
	// sent and the provider refused. A shortened result the model can ask for again beats a
	// request that is rejected outright, so the protection yields rather than the budget.
	if (total > budget) {
		for (let i = start; i < trimmed.length; i++) {
			if (total <= budget) {
				break;
			}
			if (!shortenable(trimmed[i])) {
				continue;
			}
			const before = estimateMessageTokens(trimmed[i]);
			// Only by what is missing: this is output the model has just asked for.
			trimmed[i] = { ...trimmed[i], content: shorten(trimmed[i], trimmed[i].content.length - (total - budget + SHORTEN_COST) * 4) };
			total += estimateMessageTokens(trimmed[i]) - before;
		}
	}
	// Pass 4: still over, so all that is left is the protected head and tail. Attached context
	// (files the user or Ask's auto-attach put in front of the conversation) is the one part of
	// that head which is reference material rather than the task: a request refused outright
	// helps nobody, while the start of a file still answers most questions about it. Cut from
	// the end, keeping the beginning. The system prompt and the user's own words stay whole.
	if (total > budget) {
		for (let i = 0; i < trimmed.length && total > budget; i++) {
			const m = trimmed[i];
			if (m.role !== 'user' || !m.content.startsWith(CONTEXT_PREFIX) || m.content.length < MIN_TRIMMABLE) {
				continue;
			}
			const keep = Math.max(MIN_TRIMMABLE, m.content.length - (total - budget + estimateTokens(CONTEXT_CUT_MARKER) + 4) * 4);
			if (keep >= m.content.length) {
				continue;
			}
			const before = estimateMessageTokens(m);
			trimmed[i] = { ...m, content: `${sliceText(m.content, 0, keep)}\n\n${CONTEXT_CUT_MARKER}` };
			total += estimateMessageTokens(trimmed[i]) - before;
		}
	}
	// Final safety net: drop any tool result whose originating assistant tool_call did not
	// survive the trim (e.g. it fell just inside the protected recent tail). An orphaned
	// tool message makes providers reject the whole request with HTTP 400.
	return dropOrphanToolResults(trimmed);
}

/** Keeps the full text of `call`'s result and returns its id, or undefined where asking again is fine. */
export type KeepOutput = (call: ToolCall, text: string) => string | undefined;

/** {@link shortenToolContent} for a turn of `messages`, naming where the whole text is kept. */
function outputShortener(messages: ChatMessage[], keepOutput?: KeepOutput): (m: ChatMessage, keepChars?: number) => string {
	if (!keepOutput) {
		return (m, keepChars) => shortenBody(m, body => shortenToolContent(body, undefined, keepChars));
	}
	const callOf = new Map<string, ToolCall>();
	for (const m of messages) {
		for (const call of m.toolCalls ?? []) {
			callOf.set(call.id, call);
		}
	}
	return (m, keepChars) => {
		const call = toolCallFor(m, callOf);
		const id = call && keepOutput(call, m.content);
		return shortenBody(m, body => shortenToolContent(body, id, keepChars));
	};
}

/** Left where a tool result was elided because later output replaced it outright. */
export const SUPERSEDED_MARKER = '[superseded by later output in this conversation]';

/** Left where an old tool result was elided to keep each step's prompt small. */
export const DECAY_MARKER = '[older tool output elided to keep each step small — read it again if you need it]';

/** The same for the output of a call that should not simply be made again. */
function agedMarker(outputId: string | undefined): string {
	return outputId
		? `[… middle of this older output left out to keep each step small — read_output {id:"${outputId}"} has all of it …]`
		: '[… middle of this older output left out to keep each step small …]';
}

/** Options for {@link pruneToolOutput}, so this module stays free of the tool layer. */
export interface PruneOptions {
	/** Names of the tools that only read; their results are what may be elided. */
	readTools: readonly string[];
	/** The tool that replaces a file wholesale, making every earlier read of it dead. */
	wholeFileWriteTool: string;
	/** Results are kept verbatim until this many assistant turns have followed them. */
	keepRecentTurns?: number;
	/** Results shorter than this cost more in markers than they save. */
	minChars?: number;
	/** Tools whose results are the model's own record (its checklist, the user's answers) and never fade. */
	keepTools?: readonly string[];
	/** Keeps an old result's full text and returns the id `read_output` takes. */
	keepOutput?: (callId: string, text: string) => string;
}

/** How much of an old command or report stays: enough start to know it, more end, where errors are. */
const DECAY_HEAD_CHARS = 200;
const DECAY_TAIL_CHARS = 600;

/**
 * Elides tool output that the model no longer needs sent, *regardless of budget*.
 *
 * {@link trimMessages} is a correctness guard: it fires only once a request would not fit.
 * That leaves a large-window model re-sending a hundred thousand tokens of dead file dumps
 * on every step, at full price, because they technically fit — an agent step re-sends the
 * whole conversation, so a single 6k-token file read is paid for again on every remaining
 * step of the run. Fitting and being worth sending are different questions, and only the
 * first one was being asked.
 *
 * Three rules, all of which leave the model strictly no worse informed:
 *
 * 1. A read whose *identical* call appears again later — the earlier copy is dominated by
 *    the later one, which is still in the transcript verbatim.
 *    Only a call that succeeded: a refused repeat or a write the user denied replaced nothing, and
 *    counting it took away the one good copy and left "it is still above" in its place.
 * 2. A read of a path that a later `write_file` replaced wholesale. The new content is in
 *    that call's own arguments, so nothing is lost. `edit_file` deliberately does **not**
 *    count: a targeted replacement leaves the old dump mostly accurate, and eliding it
 *    would force a re-read that costs more than the elision saved.
 * 3. Anything older than `keepRecentTurns` assistant turns, which is the working-set
 *    boundary the trimming pass already uses. Only a read is worth repeating, so anything else
 *    (a command, a sub-agent's report) keeps its end as well as its start, and names where the
 *    rest can be read: told to "read it again", a model ran the command again.
 *
 * Callers **must** feed the result through {@link elidedToolCallIds} and forget the
 * corresponding reads — see `AgentRunner.forgetElidedReads`. A read whose content no longer
 * reaches the model but which the repeat-read breaker still calls "already read" is a
 * deadlock: the model cannot see the content and is refused the call that would show it.
 */
export function pruneToolOutput(messages: ChatMessage[], options: PruneOptions): ChatMessage[] {
	const minChars = options.minChars ?? MIN_TRIMMABLE;
	const keepRecent = options.keepRecentTurns ?? KEEP_RECENT_TURNS;
	const reads = new Set(options.readTools);

	/** Every tool call in the transcript, by the id its result carries. */
	const callOf = new Map<string, ToolCall>();
	for (const m of messages) {
		for (const call of m.toolCalls ?? []) {
			callOf.set(call.id, call);
		}
	}

	// Last index at which each identical read, and each wholesale write, appears. Both are
	// "what is the newest thing that makes an older message redundant", so one pass fills
	// them and a second compares each message against them.
	const lastRead = new Map<string, number>();
	const lastWrite = new Map<string, number>();
	for (let i = 0; i < messages.length; i++) {
		const call = toolCallFor(messages[i], callOf);
		if (!call || messages[i].failed) {
			continue;
		}
		if (reads.has(call.name)) {
			lastRead.set(callSignature(call), i);
		} else if (call.name === options.wholeFileWriteTool) {
			const path = pathKey(call);
			if (path) {
				lastWrite.set(path, i);
			}
		}
	}

	// The boundary is expressed in assistant turns rather than messages because a step can
	// append any number of tool results; counting messages would protect a different amount
	// of history depending on how many calls the last steps happened to make.
	const ageBoundary = assistantTurnBoundary(messages, keepRecent);

	let changed = false;
	const out = messages.map((m, i) => {
		const call = toolCallFor(m, callOf);
		if (!call || m.content.length < minChars || options.keepTools?.includes(call.name)) {
			return m;
		}
		const marker = elisionReason(call, i, { reads, lastRead, lastWrite, ageBoundary });
		if (!marker) {
			return m;
		}
		if (marker === DECAY_MARKER && !reads.has(call.name)) {
			if (m.content.length <= DECAY_HEAD_CHARS + DECAY_TAIL_CHARS + 200) {
				return m;
			}
			changed = true;
			const id = options.keepOutput?.(call.id, m.content);
			return { ...m, content: shortenBody(m, body => `${sliceText(body, 0, DECAY_HEAD_CHARS)}\n\n${agedMarker(id)}\n\n${sliceText(body, -DECAY_TAIL_CHARS)}`) };
		}
		changed = true;
		// The head is kept for the same reason trimming keeps it: the first line of a file
		// dump or a command's output is usually what identifies it, and a model that can see
		// *what* was elided asks for the right thing back.
		return { ...m, content: shortenBody(m, body => `${sliceText(body, 0, 200)}\n\n${marker}`) };
	});
	return changed ? out : messages;
}

/** Why `call`'s result at `index` need not be sent, or undefined when it must be. */
function elisionReason(
	call: ToolCall,
	index: number,
	ctx: {
		reads: Set<string>;
		lastRead: Map<string, number>;
		lastWrite: Map<string, number>;
		ageBoundary: number;
	},
): string | undefined {
	if (ctx.reads.has(call.name)) {
		const newerRead = ctx.lastRead.get(callSignature(call));
		if (newerRead !== undefined && newerRead > index) {
			return SUPERSEDED_MARKER;
		}
		const path = pathKey(call);
		const newerWrite = path ? ctx.lastWrite.get(path) : undefined;
		if (newerWrite !== undefined && newerWrite > index) {
			return SUPERSEDED_MARKER;
		}
	}
	return index < ctx.ageBoundary ? DECAY_MARKER : undefined;
}

/** The call that produced `m`, when `m` is a tool result whose call is in the transcript. */
function toolCallFor(m: ChatMessage, callOf: Map<string, ToolCall>): ToolCall | undefined {
	return m.role === 'tool' && m.toolCallId ? callOf.get(m.toolCallId) : undefined;
}

/** Identity of a call for "the same call ran again" purposes: name plus sorted arguments. */
function callSignature(call: ToolCall): string {
	const args = Object.keys(call.args).sort().map(k => `${k}=${JSON.stringify(call.args[k])}`).join(',');
	return `${call.name}(${args})`;
}

/**
 * A call's `path` argument, normalized enough to compare two spellings of one file.
 *
 * Deliberately crude — this module cannot reach the editor's real path resolution without
 * taking a dependency on `vscode`. A normalization miss simply fails to elide, which is the
 * safe direction: the cost is tokens, never a message the model needed and didn't get.
 */
function pathKey(call: ToolCall): string | undefined {
	const path = call.args.path;
	return typeof path === 'string' && path ? path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() : undefined;
}

/** Index of the `keepRecent`-th assistant turn counted back from the end, or 0. */
function assistantTurnBoundary(messages: ChatMessage[], keepRecent: number): number {
	let seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'assistant' && ++seen >= keepRecent) {
			return i;
		}
	}
	return 0;
}

/**
 * Tool-call ids whose result reached the model differently in `after` than in `before` —
 * shortened, replaced by a marker, or dropped from the conversation altogether.
 *
 * Compared by id and content rather than by position because every pass that shrinks a
 * conversation may also splice it, and an index is meaningless afterwards. Whether the
 * content was elided proactively, trimmed to fit, or dropped wholesale doesn't matter to
 * the caller: in all three cases the model can no longer read it, which is the only fact
 * the repeat-read breaker needs.
 */
export function elidedToolCallIds(before: ChatMessage[], after: ChatMessage[]): string[] {
	const sent = new Map<string, string>();
	for (const m of after) {
		if (m.role === 'tool' && m.toolCallId) {
			sent.set(m.toolCallId, m.content);
		}
	}
	const out: string[] = [];
	for (const m of before) {
		if (m.role === 'tool' && m.toolCallId && sent.get(m.toolCallId) !== m.content) {
			out.push(m.toolCallId);
		}
	}
	return out;
}

/** Removes `tool` messages whose matching assistant tool_call id is not present earlier. */
export function dropOrphanToolResults(messages: ChatMessage[]): ChatMessage[] {
	const seen = new Set<string>();
	const out: ChatMessage[] = [];
	for (const m of messages) {
		for (const call of m.toolCalls ?? []) {
			seen.add(call.id);
		}
		if (m.role === 'tool' && m.toolCallId && !seen.has(m.toolCallId)) {
			continue;
		}
		out.push(m);
	}
	return out;
}

/** Wording of a rate-limit / quota rejection, which also mentions tokens and "exceed" but is not an oversized request. */
const RATE_LIMIT_WORDING = /rate.?limit|per minute|per min\b|tokens per|\btpm\b|\brpm\b|too many requests|\b429\b|quota/;

/**
 * Whether a failed request was rejected for being too big, as opposed to any other 400.
 *
 * Two different ceilings produce this, and the caller's response to both is the same —
 * send less. The model's context window is the obvious one. The other is a per-request
 * token allowance imposed by the *gateway* rather than the model: Groq's free tier answers
 * HTTP 413 "Request too large … on tokens per minute (TPM): Limit 8000" for a model whose
 * window is 128k, so a budget derived from the window alone overshoots by an order of
 * magnitude on every single step.
 *
 * The 413 phrasings are matched on their own words ("request too large", "reduce your
 * message size") and not on "tokens per minute", which also appears in the HTTP 429 body
 * for the same limit — and a 429 must stay a wait-and-retry rather than becoming a shrink.
 */
export function isContextLengthError(message: string): boolean {
	const m = message.toLowerCase();
	return m.includes('context length')
		|| m.includes('context_length')
		|| m.includes('context window')
		|| m.includes('maximum context')
		|| m.includes('too many tokens')
		|| m.includes('request too large')
		|| m.includes('reduce your message size')
		// Anthropic; xAI; Groq; llama.cpp; Z.ai; Qwen; Bedrock, in the words each of them uses.
		|| m.includes('prompt is too long')
		|| m.includes('maximum prompt length')
		|| m.includes('reduce the length of the messages')
		|| m.includes('available context size')
		|| m.includes('prompt exceeds max length')
		|| m.includes('range of input length should be')
		|| m.includes('input is too long')
		|| (m.includes('token') && m.includes('exceed') && !RATE_LIMIT_WORDING.test(m));
}

/** Smallest stated ceiling believed to be a real token budget. */
const MIN_STATED_LIMIT = 1_000;

/**
 * Patterns a backend uses to state, in the rejection itself, how many tokens one request
 * may carry. First hit wins, so the explicit "Limit N" of a gateway allowance is preferred
 * over the model's own window when a message happens to quote both.
 */
const STATED_LIMITS: RegExp[] = [
	// "208310 tokens > 200000 maximum", "190000 + 16384 > 200000": the limit is the right-hand side.
	/\d(?:\s*tokens)?\s*>\s*([\d,]{3,9})\b/i,
	/maximum prompt length is\s+([\d,]{3,9})\b/i,
	/input length should be\s*\[\s*\d+\s*,\s*([\d,]{3,9})\s*\]/i,
	/context size\s*\(?\s*([\d,]{3,9})\b/i,
	/maximum number of tokens allowed\s*\(?\s*([\d,]{3,9})\b/i,
	/\blimit(?:\s+(?:of|is))?[\s:]+([\d,]{3,9})\b/i,
	/maximum context length is\s+([\d,]{3,9})\b/i,
];

/**
 * The per-request token ceiling a rejection names, when it names one.
 *
 * Worth parsing rather than just halving the budget: halving is blind, and a ceiling two
 * orders of magnitude below the assumed one (8k stated against a 120k budget) survives
 * several halvings, so the run dies having burned a retry on each. The stated number takes
 * the budget to something that fits in a single step.
 *
 * Deliberately conservative — anything under {@link MIN_STATED_LIMIT} is treated as a
 * misparse (a request id, a version, a "limit 3" on something that isn't tokens) rather
 * than as an unusable budget.
 */
export function parseTokenLimit(message: string): number | undefined {
	for (const pattern of STATED_LIMITS) {
		const match = pattern.exec(message);
		const value = match ? Number(match[1].replace(/,/g, '')) : NaN;
		if (Number.isFinite(value) && value >= MIN_STATED_LIMIT) {
			return value;
		}
	}
	return undefined;
}
