/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChatMessage, ChatProvider, streamChatWithContinuation } from '../providers/types';
import { estimateMessagesTokens, estimateTokens, isContextLengthError, needsCompactPrompt, parseTokenLimit, trimMessages, withSystemPrompt } from './context';
import { budgetsForCeiling } from './contextWindow';
import { promptTokens, withUsage } from '../usage/usageLog';
import { inEstimate, noteTokens } from './tokenRatio';

export interface BudgetedStreamRequest {
	readonly messages: ChatMessage[];
	readonly model: string;
	readonly apiKey: string;
	readonly baseUrl: string;
	/** Tokens to reserve for the reply, already clamped to any known allowance. */
	readonly maxTokens: number;
	/** Estimated-token ceiling for the conversation; anything above it is trimmed away. */
	readonly contextBudget: number;
	/**
	 * The condensed system prompt to send instead of the leading one when that one leaves the
	 * conversation no room inside the budget — trimming never shrinks a system prompt.
	 */
	readonly compactSystem?: string;
	readonly signal: AbortSignal;
	readonly onToken: (delta: string) => void;
	readonly onNotice: (text: string) => void;
}

/**
 * Streams one reply inside a token budget, retrying once when a backend refuses the request as
 * too large: inside the ceiling it names, or at half the size when it names none.
 *
 * Both halves matter and neither is optional. Without the trim a long conversation grows
 * until the provider rejects it outright; without the retry the very first message of a
 * session on a backend whose allowance has never been seen fails, because there are no
 * response headers to learn from until a response exists.
 *
 * Shared by the plain streaming path and the Auto pipeline's plan/review phases. Those
 * phases used to send the conversation raw with the unclamped configured reservation,
 * which is why an Auto run on a small per-request allowance (Groq's 8k free tier) died in
 * the planner before the implementer ever started.
 */
export async function streamBudgeted(
	provider: ChatProvider,
	request: BudgetedStreamRequest,
): Promise<{ text: string; truncated: boolean; compactPrompt: boolean }> {
	let compactPrompt = false;
	// The budget is in real tokens; trimming counts in estimated ones.
	const budget = inEstimate(provider.info.id, request.model, request.contextBudget);
	const fit = (contextBudget: number): ChatMessage[] => {
		const system = request.messages[0]?.role === 'system' ? request.messages[0].content : '';
		if (request.compactSystem === undefined || !needsCompactPrompt(estimateTokens(system), 0, contextBudget)) {
			return request.messages;
		}
		compactPrompt = true;
		return withSystemPrompt(request.messages, request.compactSystem);
	};
	const send = async (contextBudget: number, maxTokens: number) => {
		const messages = trimMessages(fit(contextBudget), contextBudget);
		// Only the first request is these messages alone; a continuation adds what was written so far.
		let estimated = estimateMessagesTokens(messages);
		const answer = await withUsage(usage => { noteTokens(provider.info.id, request.model, estimated, promptTokens(usage)); estimated = 0; }, () => streamChatWithContinuation(provider, {
			messages,
			model: request.model,
			apiKey: request.apiKey,
			baseUrl: request.baseUrl,
			maxTokens,
			signal: request.signal,
			onToken: request.onToken,
			onNotice: request.onNotice,
		}));
		return { ...answer, compactPrompt };
	};
	try {
		return await send(budget, request.maxTokens);
	} catch (err) {
		if (!(err instanceof Error) || !isContextLengthError(err.message)) {
			throw err;
		}
		const stated = parseTokenLimit(err.message);
		const { reply, conversation } = stated ? budgetsForCeiling(stated, request.maxTokens) : { reply: request.maxTokens, conversation: Infinity };
		// What was sent, by the same estimate the budget is in: at or above it, a budget cuts nothing
		// and the retry would be refused in the same words.
		const size = estimateMessagesTokens(fit(budget));
		const sent = budget > 0 ? Math.min(budget, size) : size;
		if (!stated || conversation >= sent) {
			request.onNotice(`The conversation is too long for ${request.model} — retrying with about half of it.`);
			return send(Math.max(1, Math.floor(sent / 2)), reply);
		}
		request.onNotice(`${provider.info.label} caps a request at ${stated} tokens — retrying within that limit.`);
		return send(conversation, reply);
	}
}
