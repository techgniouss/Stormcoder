/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import {
	AgentRequest, AgentStep, ApiFetchOptions, ChatMessage, ChatRequest, FinishReason, STREAM_FETCH_OPTS,
	ReasoningEffort, ReasoningReplay, ToolCall, apiFetch, httpError, readSSE, retryNotice, streamError,
} from './types';
import type { CredentialKind } from './errors';
import { parseToolArgs } from './toolCalls';
import { CLOSE_MARK, OPEN_MARK } from '../persona/thinking';
import { reportUsage, TokenUsage } from '../usage/usageLog';

/**
 * The OpenAI Responses API, shared by its two doors: a ChatGPT sign-in (the Codex backend,
 * `chatgptBackend.ts`) and an API key (`api.openai.com/v1/responses`, `openai.ts`). GPT-6 and
 * later only call tools through this API.
 */

/** Where a request goes and as whom. */
export interface ResponsesTarget {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly label: string;
	readonly credential: CredentialKind;
	/** Whether the address takes `max_output_tokens`. The ChatGPT backend refuses it. */
	readonly limitsOutput: boolean;
	/** Extra transport hooks, such as rate-limit tracking. */
	readonly fetchOpts?: ApiFetchOptions;
}

type ResponseItem = Record<string, unknown>;

/**
 * Maps internal messages to Responses API input items. System messages are handled
 * separately (they become the request's `instructions`). Encrypted reasoning goes back ahead of
 * the text and calls it led to, and only to the model that wrote it.
 */
export function toInputItems(messages: ChatMessage[], model?: string): ResponseItem[] {
	const items: ResponseItem[] = [];
	for (const m of messages) {
		if (m.role === 'system') {
			continue;
		}
		if (m.role === 'tool') {
			items.push({ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content });
			continue;
		}
		if (m.role === 'assistant') {
			if (m.reasoning?.provider === 'openai' && m.reasoning.model === model && (m.content || m.toolCalls?.length)) {
				items.push(...m.reasoning.items ?? []);
			}
			if (m.content) {
				items.push(textMessage('assistant', m.content));
			}
			for (const tc of m.toolCalls ?? []) {
				items.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) });
			}
			continue;
		}
		if (m.images?.length) {
			const content: ResponseItem[] = m.images.map(img => ({
				type: 'input_image',
				image_url: `data:${img.mimeType};base64,${img.data}`,
			}));
			if (m.content) {
				content.push({ type: 'input_text', text: m.content });
			}
			items.push({ type: 'message', role: 'user', content });
			continue;
		}
		if (m.content) {
			items.push(textMessage('user', m.content));
		}
	}
	return items;
}

function textMessage(role: 'user' | 'assistant', text: string): ResponseItem {
	return {
		type: 'message',
		role,
		content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
	};
}

function systemText(messages: ChatMessage[]): string {
	return messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
		|| 'You are a helpful coding assistant.';
}

/**
 * A key that is the same for every request of one conversation and different between chats, so
 * the service sends them to the machine holding their cached prefix. A hash, so it says nothing
 * about the project.
 */
function cacheKey(messages: ChatMessage[]): string {
	const first = messages.find(m => m.role === 'user')?.content ?? '';
	return createHash('sha256').update(systemText(messages)).update('\0').update(first).digest('hex').slice(0, 32);
}

/** Token counts of a finished response; `input_tokens` includes the cached ones. */
export function usageFromResponse(response: unknown): TokenUsage | undefined {
	const u = (response as { usage?: Record<string, unknown> | null } | undefined)?.usage;
	if (!u || typeof u !== 'object') {
		return undefined;
	}
	const count = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
	const input = count(u.input_tokens);
	const cacheRead = Math.min(input, count((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens));
	return { input: input - cacheRead, output: count(u.output_tokens), cacheRead, cacheWrite: 0 };
}

/** The parts of a request that can be dropped when a model or backend refuses them, in the words it refuses them with. */
type Optional = 'summary' | 'effort' | 'replay' | 'include' | 'cacheKey' | 'reasoning';
const REFUSALS: [Optional, RegExp][] = [
	['summary', /reasoning\.summary|summar(?:y|ies)/i],
	['effort', /effort/i],
	['replay', /encrypted|reasoning item|item of type .?reasoning/i],
	['include', /include/i],
	['cacheKey', /prompt_cache_key/i],
	['reasoning', /reasoning/i],
];

/** What each model at each address has refused, for the rest of the session. */
const refused = new Map<string, Set<Optional>>();

/** Forgets what was refused; for tests. */
export function resetResponsesMemory(): void {
	refused.clear();
}

/** Posts a request, and posts it again without the optional part a 400 names. */
async function post(target: ResponsesTarget, request: ChatRequest | AgentRequest, model: string, effort: ReasoningEffort | undefined, tools: AgentRequest['tools'] | undefined): Promise<Response> {
	const key = `${target.url}\n${model}`;
	const without = refused.get(key) ?? new Set<Optional>();
	refused.set(key, without);
	const replays = request.messages.some(m => m.reasoning?.items?.length && m.reasoning.model === model);
	for (let attempt = 0; ; attempt++) {
		const summary = !without.has('summary') && !without.has('reasoning');
		const level = without.has('effort') || without.has('reasoning') ? undefined : effort;
		const messages = without.has('replay') ? request.messages.map(m => m.reasoning ? { ...m, reasoning: undefined } : m) : request.messages;
		const body = {
			model,
			instructions: systemText(request.messages),
			input: toInputItems(messages, model),
			...(summary || level ? { reasoning: { ...(level ? { effort: level } : {}), ...(summary ? { summary: 'auto' } : {}) } } : {}),
			...(tools ? {
				tools: tools.map(t => ({ type: 'function', name: t.name, description: t.description, strict: false, parameters: t.parameters })),
				tool_choice: 'auto',
				// The agent loop executes a step's calls as a group, and the model is told to batch
				// independent reads; one call per response would make four reads four round trips.
				parallel_tool_calls: true,
			} : {}),
			...(target.limitsOutput ? { max_output_tokens: request.maxTokens } : {}),
			...(without.has('cacheKey') ? {} : { prompt_cache_key: cacheKey(request.messages) }),
			// Nothing is stored on the server, so the reasoning has to travel with the conversation,
			// encrypted. Newer models send it unasked; naming it is still accepted.
			store: false,
			...(without.has('include') ? {} : { include: ['reasoning.encrypted_content'] }),
			stream: true,
		};
		const response = await apiFetch(target.url, { method: 'POST', headers: target.headers, body: JSON.stringify(body) }, request.signal, {
			...STREAM_FETCH_OPTS,
			onRetry: info => request.onNotice?.(retryNotice(target.label, info)),
			...target.fetchOpts,
		});
		if (response.ok || response.status !== 400 || attempt >= 5) {
			return response;
		}
		const text = await response.clone().text().catch(() => '');
		const sent = (part: Optional): boolean => !without.has(part) && (part === 'summary' ? summary : part === 'effort' ? !!level : part === 'replay' ? replays : part === 'reasoning' ? summary || !!level : true);
		const part = REFUSALS.find(([name, pattern]) => pattern.test(text) && sent(name))?.[0];
		if (!part) {
			return response;
		}
		without.add(part);
		if (part === 'effort') {
			request.onNotice?.(`${model} does not take this reasoning effort, so its own default is used.`);
		}
		await response.body?.cancel().catch(() => { /* already closed */ });
	}
}

/**
 * Runs one request and reads its stream. The reasoning summary streams between the transcript's
 * thinking marks, as every other provider's reasoning does; it is never part of `content`.
 */
export async function runResponses(
	target: ResponsesTarget, request: ChatRequest | AgentRequest, model: string, effort?: ReasoningEffort, tools?: AgentRequest['tools'],
): Promise<AgentStep> {
	const { signal, onToken } = request;
	const response = await post(target, request, model, effort, tools);
	if (!response.ok) {
		throw await httpError(target.label, response, target.credential);
	}
	let content = '';
	let finishReason: FinishReason | undefined;
	let usage: TokenUsage | undefined;
	const calls: { id: string; name: string; args: string; complete: boolean }[] = [];
	const items: ResponseItem[] = [];
	let reasoningOpen = false;
	const closeReasoning = () => {
		if (reasoningOpen) {
			onToken?.(CLOSE_MARK);
			reasoningOpen = false;
		}
	};
	try {
		await readSSE(response, data => {
			let event: any;
			try {
				event = JSON.parse(data);
			} catch {
				return;
			}
			switch (event?.type) {
				case 'response.reasoning_summary_text.delta':
					if (typeof event.delta === 'string' && event.delta) {
						if (!reasoningOpen) {
							onToken?.(OPEN_MARK);
							reasoningOpen = true;
						}
						onToken?.(event.delta);
					}
					break;
				case 'response.reasoning_summary_part.done':
					// A summary comes in parts, each a paragraph of its own.
					if (reasoningOpen) {
						onToken?.('\n\n');
					}
					break;
				case 'response.output_text.delta':
				case 'response.refusal.delta':
					if (typeof event.delta === 'string') {
						closeReasoning();
						content += event.delta;
						onToken?.(event.delta);
					}
					break;
				case 'response.output_item.done': {
					const item = event.item;
					if (item?.type === 'function_call' && typeof item.name === 'string') {
						calls.push({ id: item.call_id ?? item.id ?? '', name: item.name, args: typeof item.arguments === 'string' ? item.arguments : '', complete: item.status !== 'incomplete' });
					} else if (item?.type === 'reasoning' && typeof item.encrypted_content === 'string') {
						// Without its id: the server kept nothing under it, and would look it up.
						items.push({ type: 'reasoning', summary: Array.isArray(item.summary) ? item.summary : [], encrypted_content: item.encrypted_content });
					}
					break;
				}
				case 'response.completed':
					usage = usageFromResponse(event.response) ?? usage;
					finishReason = calls.length ? 'tool_calls' : 'stop';
					break;
				case 'response.incomplete':
					usage = usageFromResponse(event.response) ?? usage;
					// Any other incomplete reason (content filter, …) is a real stop the user
					// must hear about, not a quietly-shortened answer.
					finishReason = event?.response?.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'filtered';
					break;
				case 'response.failed':
				case 'error': {
					usage = usageFromResponse(event.response) ?? usage;
					const error = event?.response?.error ?? event?.error ?? event;
					const resets = Number(error?.resets_in_seconds);
					throw streamError(target.label, error?.message ?? 'the provider reported an error mid-stream.',
						error?.code ?? (error?.type !== 'error' ? error?.type : undefined), Number.isFinite(resets) && resets > 0 ? resets * 1000 : undefined);
				}
			}
		}, signal, { label: target.label, sawTerminal: () => finishReason !== undefined });
	} finally {
		closeReasoning();
		reportUsage('openai', model, usage);
	}
	const truncated = finishReason === 'length';
	const toolCalls: ToolCall[] = calls.map(c => ({ id: c.id, name: c.name, args: parseToolArgs(c.args, truncated || !c.complete) }));
	const reasoning: ReasoningReplay | undefined = items.length ? { provider: 'openai', model, items } : undefined;
	return { content, toolCalls, truncated, finishReason, ...(reasoning ? { reasoning } : {}) };
}
