/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { chatgptAccountId, chatgptSessionId, decodeJwtClaims } from '../oauth';
import { AgentRequest, AgentStep, ChatRequest, ModelEntry, ProviderError, StreamChatResult, httpError } from './types';
import { clampEffort, effortsFromCatalog, openAiEfforts } from './effort';
import { closestModel } from './modelCost';
import { ResponsesTarget, runResponses } from './responses';

/**
 * Transport for ChatGPT subscription sign-ins (no API key): talks to the ChatGPT
 * Codex backend, which speaks the OpenAI Responses API and accepts the OAuth access
 * token from the web sign-in flow. Used by {@link OpenAIProvider} whenever the
 * stored credential is an OAuth token (a JWT) rather than an `sk-` API key.
 */

const CHATGPT_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';

/**
 * What is offered while the account's own list ({@link fetchChatGptModels}) has not been read.
 * This is NOT the OpenAI API's model set: a ChatGPT sign-in serves only the models Codex lists,
 * and retires them on its own dates (learn.chatgpt.com/docs/models, 2026-12-22). The first is
 * the default.
 */
export const CHATGPT_MODELS = ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'];

const CHATGPT_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 8000;

/** What this process has learned about one ChatGPT account's models. Accounts differ, so nothing here is shared between them. */
interface AccountModels {
	/** Every slug the backend reported, hidden ones included: an explicit pick of one of those may still work. */
	allowed: Set<string>;
	/** The models it lists for picking. Empty until discovery succeeds. */
	listed: ModelEntry[];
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

/** A record of the ChatGPT backend's model list, with what it says about the model. */
function chatGptEntry(m: Record<string, unknown>): ModelEntry {
	const window = typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : undefined;
	const effort = effortsFromCatalog(m.supported_reasoning_levels);
	const inputs = Array.isArray(m.input_modalities) ? m.input_modalities : undefined;
	return {
		id: String(m.slug),
		...(window ? { contextLength: window } : {}),
		...(effort?.length ? { effort } : {}),
		...(inputs ? { visionCapable: inputs.includes('image') } : {}),
	};
}

/**
 * Asks the ChatGPT backend which models this account can use, so new releases appear without an
 * app update. Throws when the list cannot be read, or comes in a shape this code does not know;
 * {@link fetchChatGptModels} is the forgiving form.
 */
export async function readChatGptModels(accessToken: string, signal?: AbortSignal): Promise<ModelEntry[]> {
	const state = accountModels(accessToken);
	state.at = Date.now();
	const res = await fetch(`${CHATGPT_MODELS_URL}?client_version=1.0.0`, {
		headers: { ...headers(accessToken), 'Accept': 'application/json' },
		signal: withDeadline(signal),
	});
	if (!res.ok) { throw await httpError('ChatGPT', res, 'oauth'); }
	const json: any = await res.json();
	const list: any[] = Array.isArray(json?.models) ? json.models : [];
	const all = list.filter(m => m && typeof m.slug === 'string' && m.slug);
	const listed = all.filter(m => m.visibility !== 'hide' && m.visibility !== 'none').map(chatGptEntry);
	if (!listed.length) { throw new Error('ChatGPT: the sign-in works, but no models are listed for this account.'); }
	state.allowed = new Set(all.map(m => String(m.slug)));
	state.listed = listed.filter((m, i) => listed.findIndex(x => x.id === m.id) === i);
	return state.listed;
}

/** {@link readChatGptModels}, or the curated {@link CHATGPT_MODELS} when that fails. */
export async function fetchChatGptModels(accessToken: string, signal?: AbortSignal): Promise<ModelEntry[]> {
	try {
		return await readChatGptModels(accessToken, signal);
	} catch {
		return CHATGPT_MODELS.map(id => ({ id }));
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
	return (err instanceof ProviderError && err.kind === 'model-missing')
		|| /not supported when using Codex|model_not_found|unsupported model/i.test(err instanceof Error ? err.message : String(err));
}

/** The models to choose a stand-in from: the account's own list, or the curated one while that is unknown. */
function offeredTo(state: AccountModels): string[] {
	return state.listed.length ? state.listed.map(m => m.id) : CHATGPT_MODELS;
}

/**
 * The model to request. The caller's pick is kept whenever the account is known to serve it, or
 * when nothing is known: with no list to go by, the backend's own refusal decides, and
 * {@link withModel} recovers from that. Only a pick the account's list lacks is replaced, by the
 * closest model it does offer, said out loud, since the reply would otherwise be credited to a
 * model that never ran.
 */
async function resolveModel(token: string, model: string, signal: AbortSignal | undefined, onNotice?: (text: string) => void): Promise<string> {
	const state = accountModels(token);
	if (!state.listed.length && Date.now() - state.at > DISCOVERY_TTL_MS) {
		await fetchChatGptModels(token, signal);
	}
	if (!state.rejected.has(model) && (!state.listed.length || state.allowed.has(model))) {
		return model;
	}
	const pick = closestModel(model, offeredTo(state), state.rejected) ?? closestModel(model, CHATGPT_MODELS, state.rejected);
	if (!pick) {
		return model;
	}
	const said = `${model}>${pick}`;
	if (!state.announced.has(said)) {
		state.announced.add(said);
		onNotice?.(`${model} isn't available with this ChatGPT sign-in, so ${pick} answered instead. Pick a model from the list to choose yourself.`);
	}
	return pick;
}

/**
 * Runs `attempt` with a usable model. If the backend still refuses the model (its list can lag its
 * entitlements), that model is set aside for this account and the closest one left is tried, a few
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
			// Learn what is really on offer now, then take the closest left.
			await fetchChatGptModels(token, signal);
			const next = closestModel(wanted, offeredTo(state), state.rejected);
			if (!next) { throw err; }
			onNotice?.(`${model} was refused for this ChatGPT account; trying ${next}.`);
			model = next;
		}
	}
}

/** Where a ChatGPT sign-in's requests go. */
function target(label: string, accessToken: string): ResponsesTarget {
	return { url: CHATGPT_RESPONSES_URL, headers: headers(accessToken), label, credential: 'oauth', limitsOutput: false };
}

/** The efforts a model takes on this account: its own list's answer, else the rule for its generation. */
function effortFor(token: string, model: string, wanted: ChatRequest['effort']): ChatRequest['effort'] {
	return clampEffort(accountModels(token).listed.find(m => m.id === model)?.effort ?? openAiEfforts(model), wanted);
}

export async function chatgptStreamChat(label: string, request: ChatRequest): Promise<StreamChatResult> {
	const { truncated, finishReason } = await withModel(request.apiKey, request.model, request.signal, request.onNotice,
		model => runResponses(target(label, request.apiKey), request, model, effortFor(request.apiKey, model, request.effort)));
	return { truncated: !!truncated, finishReason };
}

export async function chatgptAgentStep(label: string, request: AgentRequest): Promise<AgentStep> {
	return withModel(request.apiKey, request.model, request.signal, request.onNotice,
		model => runResponses(target(label, request.apiKey), request, model, effortFor(request.apiKey, model, request.effort), request.tools));
}
