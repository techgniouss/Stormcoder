/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { chatgptAccountId, chatgptSessionId, decodeJwtClaims } from '../oauth';
import {
	AgentRequest, AgentStep, ChatMessage, ChatRequest, FinishReason, STREAM_FETCH_OPTS,
	StreamChatResult, ToolCall, apiFetch, describeHttpError, readSSE, retryNotice,
} from './types';
import { parseToolArgs } from './toolCalls';
import { cheapestModel } from './modelCost';
import { CLOSE_MARK, OPEN_MARK } from '../persona/thinking';

/**
 * Transport for ChatGPT subscription sign-ins (no API key): talks to the ChatGPT
 * Codex backend, which speaks the OpenAI Responses API and accepts the OAuth access
 * token from the web sign-in flow. Used by {@link OpenAIProvider} whenever the
 * stored credential is an OAuth token (a JWT) rather than an `sk-` API key.
 */

const CHATGPT_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';

/**
 * Last-resort fallback for the models the ChatGPT-account Codex backend accepts; the live list from
 * {@link fetchChatGptModels} replaces it, and a refusal is retried on the cheapest remaining model.
 * Models the ChatGPT-account Codex backend actually accepts. This is NOT the OpenAI
 * Platform API's model set — `gpt-5`, `gpt-4o`, every o-series id, and most `-codex`
 * suffixed names return HTTP 400 "not supported when using Codex with a ChatGPT
 * account" on this backend (entitlement-gated, not a naming issue). There is no
 * discovery endpoint for this list; it can only be found by testing candidate names
 * live. Curated 2026-08-04 from a live sweep of 36 candidates against a real
 * ChatGPT-account cred — exactly these 3 passed. Ordered fastest-first (also the
 * dropdown default). Re-sweep and update when OpenAI rotates model names.
 */
export const CHATGPT_MODELS = ['gpt-5.4-mini', 'gpt-5.4', 'gpt-5.5'];

const CHATGPT_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 8000;

/** What this process has learned about one ChatGPT account's models. Accounts differ, so nothing here is shared between them. */
interface AccountModels {
	/** Every slug the backend reported, hidden ones included: an explicit pick of one of those may still work. */
	allowed: Set<string>;
	/** The slugs it lists for picking. Empty until discovery succeeds. */
	listed: string[];
	/** Models the backend refused for this account during this session. */
	rejected: Set<string>;
	/** Picks already announced, so the same swap is said once per session rather than on every request. */
	announced: Set<string>;
	/** When discovery last ran (success or not), so a failing endpoint is not retried on every request. */
	at: number;
}
const accounts = new Map<string, AccountModels>();

/** A stable key for the signed-in account: its id when the token carries one, else the token's tail. */
function accountKey(token: string): string {
	try { return accountId(token); } catch { return token.slice(-24); }
}

function accountModels(token: string): AccountModels {
	const key = accountKey(token);
	let entry = accounts.get(key);
	if (!entry) {
		entry = { allowed: new Set(), listed: [], rejected: new Set(), announced: new Set(), at: 0 };
		accounts.set(key, entry);
	}
	return entry;
}

/** The caller's signal plus a deadline, so a stalled models endpoint can never hold a request or a model list open. */
function withDeadline(signal: AbortSignal | undefined): AbortSignal {
	const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
	if (!signal) { return deadline; }
	const joined = new AbortController();
	const abort = () => joined.abort();
	for (const s of [signal, deadline]) {
		if (s.aborted) { abort(); } else { s.addEventListener('abort', abort, { once: true }); }
	}
	return joined.signal;
}

/**
 * Asks the ChatGPT backend which models this account can use, so new releases appear without an
 * app update. Falls back to the curated {@link CHATGPT_MODELS} when the endpoint is unreachable or
 * answers in a shape this code does not know.
 */
export async function fetchChatGptModels(accessToken: string, signal?: AbortSignal): Promise<string[]> {
	const state = accountModels(accessToken);
	state.at = Date.now();
	try {
		const res = await fetch(`${CHATGPT_MODELS_URL}?client_version=1.0.0`, {
			headers: { ...headers(accessToken), 'Accept': 'application/json' },
			signal: withDeadline(signal),
		});
		if (!res.ok) { return CHATGPT_MODELS; }
		const json: any = await res.json();
		const list: any[] = Array.isArray(json?.models) ? json.models : [];
		const all = list.filter(m => m && typeof m.slug === 'string' && m.slug);
		const listed = all.filter(m => m.visibility !== 'hide' && m.visibility !== 'none').map(m => String(m.slug));
		if (!listed.length) { return CHATGPT_MODELS; }
		state.allowed = new Set(all.map(m => String(m.slug)));
		state.listed = [...new Set(listed)];
		return state.listed;
	} catch {
		return CHATGPT_MODELS;
	}
}

/** True when the stored OpenAI credential is a ChatGPT OAuth access token. */
export function isChatGptToken(apiKey: string): boolean {
	return apiKey.startsWith('eyJ') && apiKey.split('.').length === 3;
}

/**
 * The reference implementation this mirrors (`providers/codex.py`) decodes this
 * claim from the sign-in's `id_token`, not the `access_token` — the access token
 * isn't guaranteed to carry it. Try the access token first (cheap, no cross-module
 * call) and fall back to the id-token-derived value `oauth.ts` cached at sign-in /
 * refresh time, matching the reference exactly.
 */
function accountId(accessToken: string): string {
	const claims = decodeJwtClaims(accessToken);
	const auth = claims?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
	const id = auth?.['chatgpt_account_id'];
	if (typeof id === 'string' && id) {
		return id;
	}
	const cached = chatgptAccountId(accessToken);
	if (cached) {
		return cached;
	}
	throw new Error('ChatGPT sign-in token is missing the account id. Please sign in again.');
}

function headers(accessToken: string): Record<string, string> {
	return {
		'Content-Type': 'application/json',
		'Accept': 'text/event-stream',
		'Authorization': `Bearer ${accessToken}`,
		'chatgpt-account-id': accountId(accessToken),
		'OpenAI-Beta': 'responses=experimental',
		'originator': 'codex_cli_rs',
		'session_id': chatgptSessionId,
	};
}

/** True for the backend's "this model is not served to a ChatGPT account" refusal. */
function isModelRefusal(err: unknown): boolean {
	return /not supported when using Codex|model_not_found|unsupported model/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * The model to request. The caller's pick is kept whenever the account is known to serve it, or when
 * nothing is known yet. Otherwise the cheapest model the account really offers is chosen, said out
 * loud, since the reply would otherwise be credited to a model that never ran. The offer comes from
 * the backend's own list; the curated fallback applies only when that list cannot be read.
 */
async function resolveModel(token: string, model: string, signal: AbortSignal | undefined, onNotice?: (text: string) => void): Promise<string> {
	const state = accountModels(token);
	if (!state.listed.length && Date.now() - state.at > DISCOVERY_TTL_MS) {
		await fetchChatGptModels(token, signal);
	}
	const offered = state.listed.length ? state.listed : CHATGPT_MODELS;
	const usable = state.listed.length ? state.allowed.has(model) : CHATGPT_MODELS.includes(model);
	if (usable && !state.rejected.has(model)) {
		return model;
	}
	const pick = cheapestModel(offered, state.rejected) ?? cheapestModel(CHATGPT_MODELS, state.rejected) ?? CHATGPT_MODELS[0];
	const said = `${model}>${pick}`;
	if (!state.announced.has(said)) {
		state.announced.add(said);
		onNotice?.(`${model} isn't available with a ChatGPT sign-in, so ${pick} (the cheapest it offers) answered instead.`);
	}
	return pick;
}

/**
 * Runs `attempt` with a usable model. If the backend still refuses the model (its list can lag its
 * entitlements), that model is set aside for this account and the next-cheapest is tried, a few
 * times at most.
 */
async function withModel<T>(token: string, wanted: string, signal: AbortSignal | undefined, onNotice: ((text: string) => void) | undefined, attempt: (model: string) => Promise<T>): Promise<T> {
	const state = accountModels(token);
	let model = await resolveModel(token, wanted, signal, onNotice);
	for (let tries = 0; ; tries++) {
		try {
			return await attempt(model);
		} catch (err) {
			if (!isModelRefusal(err) || tries >= 3) { throw err; }
			state.rejected.add(model);
			// Learn what is really on offer now, then take the cheapest left.
			await fetchChatGptModels(token, signal);
			const next = cheapestModel(state.listed.length ? state.listed : CHATGPT_MODELS, state.rejected);
			if (!next) { throw err; }
			onNotice?.(`${model} was refused for this ChatGPT account; trying ${next}.`);
			model = next;
		}
	}
}

/** Asks for the reasoning summary Codex streams, so a long think is visible rather than a silent pause. */
const REASONING = { summary: 'auto' };

type ResponseItem = Record<string, unknown>;

/**
 * Maps internal messages to Responses API input items. System messages are handled
 * separately (they become the request's `instructions`).
 */
function toInputItems(messages: ChatMessage[]): ResponseItem[] {
	const items: ResponseItem[] = [];
	for (const m of messages) {
		if (m.role === 'system') {
			continue;
		}
		if (m.role === 'tool') {
			items.push({ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content });
			continue;
		}
		if (m.role === 'assistant' && m.toolCalls?.length) {
			if (m.content) {
				items.push(textMessage('assistant', m.content));
			}
			for (const tc of m.toolCalls) {
				items.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) });
			}
			continue;
		}
		if (m.role === 'user' && m.images?.length) {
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
			items.push(textMessage(m.role === 'assistant' ? 'assistant' : 'user', m.content));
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

interface StreamResult {
	content: string;
	toolCalls: ToolCall[];
	/** True when the response stopped because it hit the model's output-token ceiling. */
	truncated: boolean;
	/** Normalized stop reason, when the backend reported a terminal event. */
	finishReason?: FinishReason;
}

async function streamResponses(
	label: string,
	accessToken: string,
	body: Record<string, unknown>,
	signal: AbortSignal,
	onToken?: (delta: string) => void,
	onNotice?: (text: string) => void,
): Promise<StreamResult> {
	const post = (payload: Record<string, unknown>) => apiFetch(CHATGPT_RESPONSES_URL, {
		method: 'POST',
		headers: headers(accessToken),
		body: JSON.stringify(payload),
	}, signal, {
		...STREAM_FETCH_OPTS,
		onRetry: info => onNotice?.(retryNotice(label, info)),
	});
	let response = await post(body);
	// The reasoning summary is what Codex itself asks for, but this backend is undocumented:
	// if it ever refuses the field, the request is worth more than the summary.
	if (!response.ok && response.status === 400 && body.reasoning !== undefined) {
		const text = await response.clone().text().catch(() => '');
		if (/reasoning/i.test(text)) {
			await response.body?.cancel().catch(() => { /* already closed */ });
			const withoutReasoning = { ...body };
			delete withoutReasoning.reasoning;
			response = await post(withoutReasoning);
		}
	}
	if (!response.ok) {
		throw new Error(await describeHttpError(label, response));
	}

	let content = '';
	let truncated = false;
	let finishReason: FinishReason | undefined;
	const toolCalls: ToolCall[] = [];
	// The reasoning summary streams between the transcript's thinking marks, as every other
	// provider's reasoning does; it is never part of `content`.
	let reasoningOpen = false;
	const closeReasoning = () => {
		if (reasoningOpen) {
			onToken?.(CLOSE_MARK);
			reasoningOpen = false;
		}
	};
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
			case 'response.output_text.delta':
				if (typeof event.delta === 'string') {
					closeReasoning();
					content += event.delta;
					onToken?.(event.delta);
				}
				break;
			case 'response.output_item.done': {
				const item = event.item;
				if (item?.type === 'function_call' && typeof item.name === 'string') {
					toolCalls.push({ id: item.call_id ?? item.id ?? '', name: item.name, args: parseToolArgs(item.arguments) });
				}
				break;
			}
			case 'response.completed':
				finishReason = toolCalls.length ? 'tool_calls' : 'stop';
				break;
			case 'response.incomplete': {
				const reason = event?.response?.incomplete_details?.reason;
				truncated = reason === 'max_output_tokens';
				// Any other incomplete reason (content filter, …) is a real stop the user
				// must hear about, not a quietly-shortened answer.
				finishReason = truncated ? 'length' : 'filtered';
				break;
			}
			case 'response.failed':
			case 'error': {
				const error = event?.response?.error ?? event?.error ?? event;
				throw new Error(`${label}: ${error?.code ?? error?.type ?? ''} ${error?.message ?? 'stream error'}`);
			}
		}
	}, signal, { label, sawTerminal: () => finishReason !== undefined });
	closeReasoning();
	return { content, toolCalls, truncated, finishReason };
}

export async function chatgptStreamChat(label: string, request: ChatRequest): Promise<StreamChatResult> {
	const { truncated, finishReason } = await withModel(request.apiKey, request.model, request.signal, request.onNotice, model => streamResponses(label, request.apiKey, {
		model,
		instructions: systemText(request.messages),
		input: toInputItems(request.messages),
		reasoning: REASONING,
		store: false,
		stream: true,
	}, request.signal, request.onToken, request.onNotice));
	return { truncated, finishReason };
}

export async function chatgptAgentStep(label: string, request: AgentRequest): Promise<AgentStep> {
	return withModel(request.apiKey, request.model, request.signal, request.onNotice, model => streamResponses(label, request.apiKey, {
		model,
		instructions: systemText(request.messages),
		input: toInputItems(request.messages),
		reasoning: REASONING,
		tools: request.tools.map(t => ({
			type: 'function',
			name: t.name,
			description: t.description,
			strict: false,
			parameters: t.parameters,
		})),
		tool_choice: 'auto',
		// The agent loop has always executed a step's tool calls as a group, and its own
		// doctrine tells the model to batch independent reads. Forcing one call per response
		// made that instruction impossible to follow on this backend alone: four reads meant
		// four full round trips instead of one. Multiple `function_call` items are collected
		// by `streamResponses` above, so nothing downstream cares how many arrive.
		parallel_tool_calls: true,
		store: false,
		stream: true,
	}, request.signal, request.onToken, request.onNotice));
}
