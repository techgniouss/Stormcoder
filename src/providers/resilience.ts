/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ProviderError, ProviderErrorKind, retryAfterMsOf } from './errors';
import type { ProviderRegistry } from './registry';

/** The failures a *different* credential has a real chance of surviving. */
const KEY_KINDS: ReadonlySet<ProviderErrorKind> = new Set(['auth', 'forbidden', 'billing', 'plan-limit', 'rate-limit']);

/** The same, read off the wording, for the failures that reach a caller as text. */
const KEY_FAILURE = /\bhttp (401|402|403|429)\b|\b(?:usage_limit_reached|rate_limit_exceeded|insufficient_quota|resource_exhausted)\b|credit balance is too low|exceeded your current quota/i;

/** Whether a failure is about the credential (refused, out of credit, limited), so another stored
 * one might work. Exported so `agent/agentRunner.ts` can apply the same rule to a mid-step
 * failure — see {@link AgentOptions.onKeyFailure}. */
export function isKeyFailure(failure: unknown): boolean {
	if (failure instanceof ProviderError && KEY_KINDS.has(failure.kind)) {
		return true;
	}
	return KEY_FAILURE.test(failure instanceof Error ? failure.message : String(failure ?? ''));
}

/**
 * Resolves `providerId`'s current API key, calls `fn` with it, and on a 401/403/429 rotates
 * to the next stored key (if one exists) and tries each available credential at most once.
 * Every outcome — success, a failure that got a fresh key, or a failure with none left —
 * also records or clears a quota cooldown for the (providerId, model) pair via
 * {@link ProviderRegistry.cooldowns}, so Auto-mode routing and repeated sends both benefit
 * from the same signal without each call site tracking it separately.
 *
 * Precondition: `fn` must not have produced any user-visible output (streamed tokens, partial
 * UI state) before it can throw the failure this reacts to. This holds for every current
 * `ChatProvider` because each implementation checks `response.ok` and throws before it starts
 * reading the SSE stream (see `OpenAICompatibleProvider.streamChat`, `AnthropicProvider`,
 * `AntigravityProvider`) — a 401/403/429 is a rejected request, never a stream that started
 * and then failed mid-token. A future provider that streams before validating the response
 * would break this assumption and must not be wrapped here.
 */
export async function withProviderResilience<T>(
	registry: ProviderRegistry,
	providerId: string,
	model: string,
	fn: (apiKey: string) => Promise<T>,
	canRetry: () => boolean = () => true,
	signal?: AbortSignal,
): Promise<T> {
	const attempted = new Set<string>();
	// Snapshot the pool: additions during a run must not make retries unbounded.
	const accounts = typeof registry.getAccounts === 'function' ? Math.max(1, (await registry.getAccounts(providerId)).length) : 50;
	const limit = accounts * 2;
	let failure: unknown;
	// One wait, for a pool whose every key is merely rate limited: the shortest Retry-After any of
	// them named is the soonest one can work again, so sitting it out beats failing the request.
	// A single key has none to take turns with, and the transport already waited for it.
	let waited = accounts < 2;
	let shortestWaitMs = Infinity;
	const sitOut = async (): Promise<boolean> => {
		if (waited || !canRetry() || !Number.isFinite(shortestWaitMs) || signal?.aborted) {
			return false;
		}
		waited = true;
		attempted.clear();
		await new Promise<void>(resolve => {
			const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
			const timer = setTimeout(done, shortestWaitMs);
			signal?.addEventListener('abort', done, { once: true });
		});
		return !signal?.aborted;
	};
	for (let attempt = 0; attempt < limit; attempt++) {
		const apiKey = (await registry.getApiKey(providerId, model)) ?? '';
		if (attempted.has(apiKey)) {
			if (!await sitOut()) { throw failure; }
			attempt--;
			continue;
		}
		attempted.add(apiKey);
		try {
			const result = await fn(apiKey);
			registry.noteApiKeySuccess(providerId);
			registry.cooldowns.clear(providerId, model);
			return result;
		} catch (err) {
			if (!isKeyFailure(err)) { throw err; }
			failure = err;
			shortestWaitMs = Math.min(shortestWaitMs, shortRetryWaitMs(err));
			registry.cooldowns.markCooldown(providerId, model, err);
			const rotated = await registry.rotateApiKey(providerId, apiKey, err, model);
			if (!canRetry() || attempt + 1 >= limit) { throw err; }
			if (!rotated && !await sitOut()) { throw err; }
		}
	}
	throw failure;
}

/** The longest wait worth sitting out for a pool whose keys are all rate limited. */
const MAX_POOL_WAIT_MS = 30_000;

/**
 * How long a failure says to wait, when that is short enough to be worth waiting: a plain
 * 429 naming "try again in ~Ns". A daily/monthly exhaustion or an unstated wait is Infinity,
 * so those still fail at once instead of stalling the run.
 */
export function shortRetryWaitMs(failure: unknown): number {
	const stated = retryAfterMsOf(failure);
	const long = failure instanceof ProviderError
		? failure.kind !== 'rate-limit' && failure.kind !== 'forbidden'
		: /per day|daily|monthly|weekly|insufficient_quota|credit balance|usage_limit_reached/i.test(failure instanceof Error ? failure.message : String(failure));
	if (stated === undefined || long) {
		return Infinity;
	}
	const ms = Math.max(500, stated);
	return ms <= MAX_POOL_WAIT_MS ? ms : Infinity;
}
