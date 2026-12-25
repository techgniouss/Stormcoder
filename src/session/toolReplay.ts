/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { REMOVED_NOTE, dropOrphanToolResults, estimateMessagesTokens, trimMessages } from '../agent/context';
import { stripThinking } from '../persona/thinking';
import { ChatMessage } from '../providers/types';

/**
 * What the agent did in earlier messages of a chat, as the model saw it: its calls and their
 * results, not just the words between them. Without it a follow-up began nearly blind ("now do the
 * same in the other handler") and read the same files again.
 *
 * Kept apart from the transcript on purpose. The transcript is what people read, holds clipped
 * results and goes to paired phones; this holds the text itself, stays in this process, is bounded,
 * and is only ever an addition: when a run is not in here (after a restart, an edit, a compaction)
 * the transcript's own words and work notes stand for it, as they always did.
 */

/** Chats remembered at once; the one used longest ago goes first. */
const MAX_CHATS = 20;
/** The most all remembered runs of a chat may take of a request, where the provider caches what it was sent before. */
const CACHED_LIMIT = { tokens: 80_000, share: 0.35 };
/** The same where every token is paid for again on every step: the last run only, and not much of it. */
const UNCACHED_LIMIT = { tokens: 16_000, share: 0.15 };
/** Of either limit, what one run may take, so the next one does not push out all before it. */
const RUN_SHARE = 0.6;

/** How the section of tool notes begins in an assistant turn of the transcript. */
const WORK_NOTES = '[Tool activity during that turn]\n';
const WORKSPACE_STATE = '# Current workspace state';
const CONTEXT_TURN = 'Context for the request:';
const PICTURES_GONE = '(The pictures were shown at that point; read the file again to see one.)';
const ENDED = '[This reply ended here.]';
const UNDONE = '[Afterwards the user undid the file changes made during this reply: those files are as they were before it.]';
const STOPPED = '[The user stopped this reply here.]';

/** What a run was made with and how much of it may be kept. */
export interface ReplayTarget {
	readonly provider: string;
	readonly model: string;
	/** The conversation budget of one request, in estimated tokens; 0 when there is none. */
	readonly budget: number;
	/** Whether the provider serves an unchanged beginning of a request from its cache. */
	readonly cached: boolean;
}

interface RunRecord {
	readonly runId: string;
	/** Its number among all runs, for ids that stay the same however many runs before it are let go. */
	readonly number: number;
	readonly provider: string;
	readonly model: string;
	/** The workspace state sent just ahead of the request, so what follows it is still the text the provider has cached. */
	readonly lead?: ChatMessage;
	readonly turns: readonly ChatMessage[];
	/** The run did not come to an answer: the transcript says how it ended. */
	readonly cut: boolean;
	readonly stopped: boolean;
	/** The user took back the files it changed. */
	undone?: boolean;
	readonly tokens: number;
}

/** How many tokens a chat's remembered runs may take for `target`. */
function limitFor(target: ReplayTarget): number {
	const { tokens, share } = target.cached ? CACHED_LIMIT : UNCACHED_LIMIT;
	return target.budget > 0 ? Math.min(tokens, Math.floor(target.budget * share)) : tokens;
}

/** The workspace state turn right before the last request of `messages`, unless a file was attached: those move, and take the cached text with them. */
function leadOf(messages: readonly ChatMessage[]): ChatMessage | undefined {
	const at = messages.map(m => m.role).lastIndexOf('user');
	const before = messages[at - 1];
	return before?.role === 'user' && before.content.startsWith(WORKSPACE_STATE) && !messages.slice(0, at).some(m => m.content.startsWith(CONTEXT_TURN)) ? before : undefined;
}

/**
 * `turns` as a request that providers accept: every call has its result and every result its call.
 * A run that was stopped or failed can end on calls that never came back.
 */
function answered(turns: readonly ChatMessage[]): ChatMessage[] {
	const out: ChatMessage[] = [];
	for (let i = 0; i < turns.length; i++) {
		const m = turns[i];
		if (m.role !== 'assistant' || !m.toolCalls?.length) {
			out.push(m);
			continue;
		}
		const back = new Set<string>();
		for (let j = i + 1; turns[j]?.role === 'tool'; j++) {
			back.add(turns[j].toolCallId ?? '');
		}
		const calls = m.toolCalls.filter(c => back.has(c.id));
		if (calls.length === m.toolCalls.length) {
			out.push(m);
		} else if (calls.length || m.content.trim()) {
			// Signed reasoning belongs to the turn as it was written, calls included.
			const { thinkingBlocks: _blocks, reasoning: _reasoning, toolCalls: _calls, ...rest } = m;
			out.push(calls.length ? { ...rest, toolCalls: calls } : rest);
		}
	}
	return dropOrphanToolResults(out);
}

/** `turns` without the reasoning only their own model may be sent. */
function withoutReasoning(turns: readonly ChatMessage[]): ChatMessage[] {
	return turns.map(m => {
		if (!m.thinkingBlocks && !m.reasoning) {
			return m;
		}
		const { thinkingBlocks: _blocks, reasoning: _reasoning, ...rest } = m;
		return rest;
	});
}

/** `turns` for a model that did not make them: without its reasoning, and without the signatures on its calls. Providers have a stand-in for a missing one, and refuse a wrong one. */
function forAnotherModel(turns: readonly ChatMessage[]): ChatMessage[] {
	return withoutReasoning(turns).map(m => m.toolCalls?.some(c => c.signature !== undefined)
		? { ...m, toolCalls: m.toolCalls.map(({ signature: _signature, ...call }) => call) }
		: m);
}

/**
 * `turns` with call ids any provider takes: nine letters and digits, the strictest rule among them.
 * Numbered through the chat, so two runs cannot share one.
 */
function withPlainIds(turns: readonly ChatMessage[], run: number): ChatMessage[] {
	const ids = new Map<string, string>();
	const plain = (id: string): string => {
		if (!ids.has(id)) {
			ids.set(id, `r${String(run % 1000).padStart(3, '0')}c${String(ids.size % 10_000).padStart(4, '0')}`);
		}
		return ids.get(id)!;
	};
	return turns.map(m => ({
		...m,
		...(m.toolCalls ? { toolCalls: m.toolCalls.map(c => ({ ...c, id: plain(c.id) })) } : {}),
		...(m.toolCallId !== undefined ? { toolCallId: plain(m.toolCallId) } : {}),
	}));
}

/** The runs remembered for each chat. */
export class ToolReplay {
	private readonly chats = new Map<string, RunRecord[]>();
	private recorded = 0;

	/**
	 * Remembers a finished run. `sent` is the conversation it was started with (its last user turn is
	 * the request), `turns` what it added. A run without tool calls says nothing the transcript does not.
	 */
	record(sessionId: string, runId: string, sent: readonly ChatMessage[], turns: readonly ChatMessage[], target: ReplayTarget, stopped = false): void {
		const whole = answered(turns);
		if (!whole.some(m => m.toolCalls?.length)) {
			return;
		}
		const pictures = whole.some(m => m.images?.length);
		let kept: ChatMessage[] = whole.map(m => {
			const { images, ...rest } = m;
			// The model's own reasoning in the text is only worth sending again where it is part of a cached beginning.
			const content = target.cached || m.role !== 'assistant' ? m.content : stripThinking(m.content);
			return { ...rest, content: images?.length ? `${content}\n${PICTURES_GONE}` : content };
		}).filter(m => m.content.trim() || m.toolCalls?.length);
		const limit = Math.floor(limitFor(target) * RUN_SHARE);
		const trimmed = estimateMessagesTokens(kept) > limit;
		if (trimmed) {
			// The request stands in for the task, which trimming never drops.
			const request: ChatMessage = { role: 'user', content: '-' };
			kept = answered(trimMessages([request, ...kept], limit, request).filter(m => m !== request && m.content !== REMOVED_NOTE));
		}
		if (trimmed || pictures) {
			kept = withoutReasoning(kept);
		}
		const tokens = estimateMessagesTokens(kept);
		// Long arguments (a file written whole) cannot be shortened: such a run is told in words instead.
		if (!kept.some(m => m.toolCalls?.length) || tokens > limit * 1.25) {
			return;
		}
		const runs = (this.chats.get(sessionId) ?? []).filter(r => r.runId !== runId);
		runs.push({ runId, number: ++this.recorded, provider: target.provider, model: target.model, lead: leadOf(sent), stopped, turns: kept, cut: kept[kept.length - 1].role !== 'assistant' || !!kept[kept.length - 1].toolCalls?.length, tokens });
		this.chats.delete(sessionId);
		this.chats.set(sessionId, runs);
		for (const old of [...this.chats.keys()].slice(0, Math.max(0, this.chats.size - MAX_CHATS))) {
			this.chats.delete(old);
		}
	}

	/** Notes that a run's file changes were taken back, or its calls would go on saying that the files are written. */
	undone(sessionId: string, runId: string): void {
		const run = this.chats.get(sessionId)?.find(r => r.runId === runId);
		if (run) {
			run.undone = true;
		}
	}

	/** Forgets a chat's runs. */
	forget(sessionId: string): void {
		this.chats.delete(sessionId);
	}

	/**
	 * `history` with the remembered runs in place of the words that stood for them. `runIds` names the
	 * run each entry belongs to. `room` is what the caller can spare, in estimated tokens.
	 *
	 * Runs are let go oldest first, for good and well below the limit, not one by one as each message
	 * needs a little more: the conversation then only grows at its end from message to message, which
	 * is what a prompt cache needs.
	 */
	weave(sessionId: string, history: readonly ChatMessage[], runIds: readonly (string | undefined)[], target: ReplayTarget, room: number): ChatMessage[] {
		let runs = this.chats.get(sessionId) ?? [];
		if (!runs.length || runIds.length !== history.length) {
			return [...history];
		}
		// A run whose request is gone (edited away, or folded into a summary) has nothing to stand behind.
		const startOf = (run: RunRecord): number => {
			const at = runIds.indexOf(run.runId);
			return at >= 0 && history[at].role === 'user' && at < history.length - 1 ? at : -1;
		};
		runs = runs.filter(run => startOf(run) >= 0);
		if (!target.cached) {
			runs = runs.slice(-1);
		}
		const limit = Math.min(limitFor(target), room);
		const total = (): number => runs.reduce((n, run) => n + run.tokens, 0);
		if (total() > limit) {
			while (runs.length && total() > (runs.length > 1 ? limit / 2 : limit)) {
				runs = runs.slice(1);
			}
		}
		this.chats.set(sessionId, runs);
		const out: ChatMessage[] = [];
		let at = 0;
		for (const run of runs) {
			const start = startOf(run);
			const end = runIds.lastIndexOf(run.runId);
			if (start < at) {
				continue;
			}
			out.push(...history.slice(at, start), ...(run.lead ? [run.lead] : []), history[start], ...turnsFor(run, target));
			const said = new Set(run.turns.filter(m => m.role === 'user').map(m => m.content));
			if (run.cut) {
				out.push({ role: 'assistant', content: endingOf(run, history.slice(start + 1, end + 1)) });
			}
			const closing = out[out.length - 1];
			if (run.undone && closing.role === 'assistant') {
				out[out.length - 1] = { ...closing, content: `${closing.content}\n\n${UNDONE}` };
			}
			// Something another chat's agent put in meanwhile belongs to no run; the run may have been told it.
			out.push(...history.slice(start + 1, end + 1).filter((m, i) => runIds[start + 1 + i] !== run.runId && !said.has(m.content)));
			at = end + 1;
		}
		out.push(...history.slice(at));
		return out;
	}
}

/** A run's turns as `target` can take them: another model gets no signed reasoning or calls, another provider no ids of the first one's making. */
function turnsFor(run: RunRecord, target: ReplayTarget): readonly ChatMessage[] {
	if (run.provider !== target.provider) {
		return withPlainIds(forAnotherModel(run.turns), run.number);
	}
	return run.model !== target.model ? forAnotherModel(run.turns) : run.turns;
}

/** How a run that never came to an answer ended, in the transcript's words, less what its own turns already say. */
function endingOf(run: RunRecord, entries: readonly ChatMessage[]): string {
	const last = [...entries].reverse().find(m => m.role === 'assistant')?.content ?? '';
	const at = last.indexOf(WORK_NOTES);
	const words = (at < 0 ? last : last.slice(0, at)).trim();
	const said = [...run.turns].reverse().find(m => m.role === 'assistant' && m.content.trim());
	const known = said ? stripThinking(said.content).trim() : '';
	return (known && words.startsWith(known) ? words.slice(known.length) : words).trim() || (run.stopped ? STOPPED : ENDED);
}
