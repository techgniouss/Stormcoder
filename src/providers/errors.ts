/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Failures from a model provider, as data instead of prose. Everything that decides what to do
 * next (retry, wait, use another key, offer another model) reads the fields; the message is
 * only what the user sees. Free of host imports, and of `types.ts`, which re-exports it.
 */

/** What went wrong, in the terms a person can act on. */
export type ProviderErrorKind =
	/** The key or sign-in was refused. */
	| 'auth'
	/** The credential works, but not for this model or feature. */
	| 'forbidden'
	/** The account has no credit, or its spending limit is reached. */
	| 'billing'
	/** A plan window or a daily/monthly allowance is used up: minutes to days, not seconds. */
	| 'plan-limit'
	/** Too many requests or tokens for the moment. */
	| 'rate-limit'
	/** The model id is unknown or retired. */
	| 'model-missing'
	/** The request is larger than the model or allowance takes. */
	| 'too-large'
	/** The provider fell over. */
	| 'server'
	/** The provider could not be reached. */
	| 'network'
	/** Anything else the provider refused. */
	| 'request';

/** The machine-readable half of a {@link ProviderError}. */
export interface ProviderErrorFields {
	readonly kind: ProviderErrorKind;
	/** HTTP status, when the failure was an HTTP response. */
	readonly status?: number;
	/** The provider's own error code or type (`insufficient_quota`, `overloaded_error`). */
	readonly code?: string;
	/** How long the provider said to wait, in ms. */
	readonly retryAfterMs?: number;
	/** Whether the identical request has a real chance later without anyone changing anything. */
	readonly transient: boolean;
	readonly cause?: unknown;
}

/** An error raised by a provider call, carrying what the retry and fallback logic needs. */
export class ProviderError extends Error {
	readonly kind: ProviderErrorKind;
	readonly status?: number;
	readonly code?: string;
	readonly retryAfterMs?: number;
	readonly transient: boolean;
	override readonly cause?: unknown;

	constructor(message: string, fields: ProviderErrorFields) {
		super(message);
		this.name = 'ProviderError';
		this.kind = fields.kind;
		this.status = fields.status;
		this.code = fields.code;
		this.retryAfterMs = fields.retryAfterMs;
		this.transient = fields.transient;
		this.cause = fields.cause;
	}
}

/** The longest wait a run or a request sits out on its own; beyond it, the user is told when to come back. */
export const MAX_WORTHWHILE_WAIT_MS = 120_000;

/**
 * How long a failure says to wait, in ms: the typed field, or the "try again in ~Ns" wording this
 * module writes, for the callers that only kept the message. Undefined when it names no wait.
 */
export function retryAfterMsOf(failure: unknown): number | undefined {
	if (failure instanceof ProviderError && failure.retryAfterMs !== undefined) {
		return failure.retryAfterMs;
	}
	const seconds = /try again in ~?(\d+)s/i.exec(failure instanceof Error ? failure.message : String(failure ?? ''))?.[1];
	return seconds === undefined ? undefined : Number(seconds) * 1000;
}

/**
 * Masks credential-shaped tokens (API keys, bearer tokens, JWTs) in text that is about to be
 * shown to the user or logged, because some backends echo the rejected key in their error body.
 */
export function redactSecrets(text: string): string {
	return text
		.replace(/\b(sk|rk|gsk|xai|nvapi|ghp|gho|ghu|ghs|pk)[-_][A-Za-z0-9_-]{16,}/g, '$1-****')
		.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, 'github_pat_****')
		.replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza****')
		.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer ****')
		.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, 'eyJ****');
}

/**
 * A wait as a person reads it: seconds while it is short, a clock time once it is not ("resets
 * at 15:42"), with the day when that is not today.
 */
export function describeWait(ms: number, now = new Date()): string {
	if (ms <= MAX_WORTHWHILE_WAIT_MS) {
		return `try again in ~${Math.max(1, Math.ceil(ms / 1000))}s`;
	}
	const at = new Date(now.getTime() + ms);
	const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const day = at.toDateString() === now.toDateString() ? '' : ` on ${at.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}`;
	return `it resets at ${time}${day}`;
}

/** The parts of a provider's error body this app uses, whatever shape it arrived in. */
interface ErrorBody {
	readonly detail: string;
	readonly code?: string;
	readonly resetMs?: number;
}

/** A finite number from a JSON value or a numeric string. */
function numeric(value: unknown): number | undefined {
	const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
	return Number.isFinite(n) ? n : undefined;
}

/** One readable line from a validation error list (`detail: [{loc, msg}]`), or undefined. */
function validationText(detail: unknown): string | undefined {
	if (!Array.isArray(detail)) {
		return undefined;
	}
	const lines = detail.map(d => {
		const item = d as { msg?: unknown; message?: unknown; loc?: unknown } | null;
		const msg = item?.msg ?? item?.message;
		return typeof msg === 'string' ? (Array.isArray(item?.loc) ? `${item.loc.join('.')}: ${msg}` : msg) : undefined;
	}).filter((line): line is string => !!line);
	return lines.length ? lines.join('; ') : undefined;
}

/** Reads an error body: OpenAI, Anthropic, Google (also its `[{error}]` form), FastAPI, or plain text. */
export function parseErrorBody(text: string, now = Date.now()): ErrorBody {
	let json: any;
	try {
		json = JSON.parse(text);
	} catch {
		// A proxy or a gateway answers with a web page; its markup tells the user nothing.
		const page = /^\s*<(?:!doctype|html|head|body)/i.test(text);
		return { detail: page ? (/<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1].trim() ?? '') : text };
	}
	if (Array.isArray(json)) {
		json = json[0];
	}
	const error = json?.error;
	const nested = error && typeof error === 'object' ? error : undefined;
	const text1 = [nested?.message, typeof error === 'string' ? error : undefined, json?.message,
		validationText(json?.detail), typeof json?.detail === 'string' ? json.detail : json?.detail?.message]
		.find(v => typeof v === 'string' && v.trim());
	// OpenRouter puts the upstream's own words in `metadata.raw`; the outer text is only "Provider returned error".
	const raw = nested?.metadata?.raw;
	const named = [nested?.code, nested?.type, json?.code].find(v => typeof v === 'string' && v);
	const detail = text1 && typeof raw === 'string' && raw.length < 300 && /provider returned error/i.test(text1) ? `${text1}: ${raw}` : text1 ?? named ?? text;
	// Google spells its symbolic code `status`; a purely numeric `code` only repeats the HTTP status.
	const code = [nested?.code, nested?.type, nested?.status, json?.code, json?.type, json?.detail?.code]
		.find(v => typeof v === 'string' && v && !/^\d+$/.test(v) && v !== 'error');
	const at = numeric(nested?.resets_at ?? json?.resets_at);
	const inSeconds = numeric(nested?.resets_in_seconds ?? json?.resets_in_seconds)
		?? retryDelaySeconds(nested?.details);
	const resetMs = at !== undefined ? Math.max(0, at * 1000 - now) : inSeconds !== undefined ? Math.max(0, inSeconds * 1000) : undefined;
	return { detail: String(detail), code, resetMs };
}

/** Google states its wait as `RetryInfo.retryDelay: "37s"` among the error details. */
function retryDelaySeconds(details: unknown): number | undefined {
	for (const d of Array.isArray(details) ? details : []) {
		const delay = (d as { retryDelay?: unknown } | null)?.retryDelay;
		if (typeof delay === 'string') {
			return numeric(delay.replace(/s$/, ''));
		}
	}
	return undefined;
}

/** The wait a response's headers state, in ms: `retry-after-ms`, the more precise, or `Retry-After` in seconds or as a date. */
export function headerRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
	const precise = numeric(headers.get('retry-after-ms') ?? undefined);
	if (precise !== undefined && precise >= 0) {
		return precise;
	}
	const value = headers.get('retry-after');
	if (value) {
		const seconds = Number(value);
		if (Number.isFinite(seconds)) {
			return Math.max(0, seconds * 1000);
		}
		const date = Date.parse(value);
		if (Number.isFinite(date)) {
			return Math.max(0, date - now);
		}
	}
	// A Claude plan names the end of its used-up window here (epoch seconds) even without Retry-After.
	const reset = headers.get('anthropic-ratelimit-unified-status') === 'rejected' ? numeric(headers.get('anthropic-ratelimit-unified-reset') ?? undefined) : undefined;
	return reset === undefined ? undefined : Math.max(0, reset * 1000 - now);
}

/** Wording that means money: no credit left, or a spending limit reached. */
const BILLING = /insufficient_quota|insufficient[ _](?:credits?|balance|funds)|out of credits|credit balance|payment[ _]required|billing|exceeded your current quota|no resource package|recharge|top up/i;
/** Wording that means an allowance measured in hours or days is used up. */
const PLAN_LIMIT = /usage_limit_reached|usage limit|per[ -]?day|daily|weekly|monthly|\brpd\b|\btpd\b|free-models-per-day|limit will reset|5-hour/i;
/** Wording (or codes) that mean the model id is not one the provider serves. */
const MODEL_MISSING = /model_not_found|model_not_exist|model_decommissioned|(?:model|models\/)\S*.{0,80}(?:does not exist|not found|not exist|no longer (?:available|supported)|has been (?:deprecated|retired|decommissioned)|is not a valid model)|no endpoints found|unknown model|invalid model|not a valid model/i;

/** Sorts an HTTP failure into a {@link ProviderErrorKind}. */
export function classifyHttp(status: number, detail: string, code: string | undefined, retryAfterMs: number | undefined): ProviderErrorKind {
	const text = `${code ?? ''} ${detail}`;
	// Google words every quota refusal "check your plan and billing details", a per-minute one
	// included, so its own code is not taken for an empty account.
	if (status === 402 || ((status === 400 || status === 403 || status === 429) && BILLING.test(text) && code !== 'RESOURCE_EXHAUSTED')) {
		return 'billing';
	}
	if (status === 429) {
		return PLAN_LIMIT.test(text) || (retryAfterMs ?? 0) > MAX_WORTHWHILE_WAIT_MS ? 'plan-limit' : 'rate-limit';
	}
	if (status === 401 || /api key not valid|api_key_invalid|invalid[ _]api[ _]key|incorrect api key/i.test(text)) {
		return 'auth';
	}
	if (status === 413) {
		return 'too-large';
	}
	if ((status === 400 || status === 404 || status === 410) && MODEL_MISSING.test(text)) {
		return 'model-missing';
	}
	if (status === 403) {
		return 'forbidden';
	}
	return status >= 500 || status === 408 || status === 409 || status === 425 ? 'server' : 'request';
}

/** How the refused request was signed, which decides what "fix your credential" means. */
export type CredentialKind = 'key' | 'oauth';

/** The user-facing sentence for one HTTP failure: what happened, and the one thing to do. */
function httpMessage(provider: string, status: number, kind: ProviderErrorKind, detail: string, waitMs: number | undefined, credential: CredentialKind | undefined): string {
	const said = detail ? ` ${detail}` : '';
	switch (kind) {
		case 'auth':
			// "authentication failed" is matched by the retry rules of callers that only kept the message.
			return `${provider}: authentication failed (HTTP ${status}). ${credential === 'oauth'
				? 'This sign-in is no longer accepted. Sign in again in Settings > Providers.'
				: credential === 'key' ? 'Check that your API key is valid.' : 'Check the API key, or sign in again, in Settings > Providers.'}${said}`;
		case 'forbidden':
			return `${provider}: access denied (HTTP ${status}). This account or key may not use this model or feature. Pick another model, or use an account that includes it.${said}`;
		case 'billing':
			return `${provider}: no credit left on this account, or its spending limit is reached (HTTP ${status}). Add credit with the provider, or use another account.${said}`;
		case 'plan-limit':
			return `${provider}: rate limited (HTTP ${status}). This account's usage limit is used up${waitMs !== undefined ? `; ${describeWait(waitMs)}` : ' for now'}. Wait for the reset, or switch to another account or provider.${said}`;
		case 'rate-limit':
			return `${provider}: rate limited (HTTP ${status}). Requests came too fast for this account's limit. Please ${waitMs !== undefined ? describeWait(waitMs) : 'try again shortly'}, or switch to another model.${said}`;
		case 'model-missing':
			return `${provider}: this model is no longer available, or this account cannot use it (HTTP ${status}). Pick another model.${said}`;
		case 'too-large':
			// The wording matters: `isContextLengthError` keys off "request too large", which is
			// what lets the agent loop adopt the stated ceiling and retry instead of ending the
			// run. A backend that sends an empty 413 body must still say it here.
			return `${provider}: request too large (HTTP 413) — it exceeded the per-request or per-minute token allowance for this model.${said}`;
		case 'server':
			return `${provider}: the provider had a problem (HTTP ${status}).${said}`;
		default:
			return `${provider}: request failed (HTTP ${status}).${said}`;
	}
}

/** Builds the typed error for a failed (non-OK) HTTP response, reading its body. */
export async function httpError(provider: string, response: Response, credential?: CredentialKind): Promise<ProviderError> {
	const text = await response.text().catch(() => '');
	const body = parseErrorBody(text);
	const detail = redactSecrets(body.detail.slice(0, 500)).trim();
	const retryAfterMs = headerRetryAfterMs(response.headers) ?? body.resetMs;
	// The whole body, not just the message: Google names the exhausted window only in its details.
	const kind = classifyHttp(response.status, `${detail} ${text.slice(0, 4000)}`, body.code, retryAfterMs);
	return new ProviderError(httpMessage(provider, response.status, kind, detail, retryAfterMs, credential), {
		kind, status: response.status, code: body.code, retryAfterMs,
		transient: kind === 'server' || kind === 'rate-limit',
	});
}

/** Codes a stream reports for a failure on the provider's side, worth retrying as-is. */
const TRANSIENT_CODE = /api_error|server_error|overloaded|internal|timeout|unavailable|rate_limit(?:_exceeded|_error)?$|too_many_requests|network_error/i;

/**
 * The typed error for a failure reported inside a stream that opened with HTTP 200. The code
 * decides whether it is worth retrying; without one, the wording does.
 */
export function streamError(provider: string, message: string, code?: string, retryAfterMs?: number): ProviderError {
	const text = redactSecrets(message.slice(0, 500));
	const known = classifyHttp(0, text, code, undefined);
	const billing = BILLING.test(`${code ?? ''} ${text}`);
	const limited = /rate_limit|too_many_requests|rate limit/i.test(`${code ?? ''} ${text}`);
	const plan = limited && PLAN_LIMIT.test(`${code ?? ''} ${text}`) || /usage_limit_reached/i.test(code ?? '');
	const kind: ProviderErrorKind = billing ? 'billing' : plan ? 'plan-limit' : limited ? 'rate-limit'
		: MODEL_MISSING.test(`${code ?? ''} ${text}`) ? 'model-missing' : known === 'auth' ? 'auth' : 'request';
	const transient = kind === 'rate-limit' || (kind === 'request' && ((code !== undefined && TRANSIENT_CODE.test(code)) || matchesTransient(text)));
	const named = code && !text.toLowerCase().includes(code.toLowerCase()) ? ` (${code})` : '';
	return new ProviderError(`${provider}: ${text}${named}`, { kind: transient && kind === 'request' ? 'server' : kind, code, retryAfterMs, transient });
}

/** Certificate failures: the server answered, but its HTTPS certificate was not accepted. */
const CERTIFICATE = /CERT|SELF_SIGNED|SSL|TLS/i;

/** The network-level code behind a failed `fetch`: undici's `cause.code`, or Chromium's `net::ERR_…`. */
export function networkCode(err: unknown): string {
	const cause = (err as { cause?: { code?: unknown } } | undefined)?.cause;
	return String(cause?.code ?? (err as { code?: unknown } | undefined)?.code ?? /net::(ERR_[A-Z_]+)/.exec(err instanceof Error ? err.message : '')?.[1] ?? '');
}

/**
 * Turns a failed connection into advice: which host, why, and what to check. The runtime's own
 * wording stays in brackets, since "fetch failed" is what older checks look for.
 */
export function networkError(url: string, err: unknown): ProviderError {
	const original = redactSecrets(err instanceof Error ? err.message : String(err));
	const code = networkCode(err);
	let host = 'the provider';
	try { host = new URL(url).host; } catch { /* the message below still reads */ }
	const why = CERTIFICATE.test(code)
		? `${host} answered, but its HTTPS certificate was not accepted (${code}). On a company network, a proxy or security tool may be inspecting traffic.`
		: `Could not reach ${host}${code ? ` (${code})` : ''}. Check your internet connection, VPN or proxy.`;
	return new ProviderError(`${why} (${original})`, {
		kind: 'network', code: code || undefined, transient: !CERTIFICATE.test(code), cause: (err as { cause?: unknown } | undefined)?.cause ?? err,
	});
}

/**
 * Failures that are definitively the caller's fault and will fail identically forever:
 * a bad key, a revoked token, a model the account can't reach. Checked first, because a
 * 403 body routinely contains words ("try again", "temporarily") that the transient
 * patterns below would otherwise match.
 */
const PERMANENT_PATTERNS: RegExp[] = [
	/authentication failed/,
	/\bhttp 40[1234]\b/,
	/invalid api key|incorrect api key|no api key|unauthorized|forbidden/,
	/insufficient_quota|usage_limit_reached/,
	/does not support/,
];

/**
 * Failures that a later identical request has a real chance of surviving: the provider
 * fell over, the gateway queue timed out, the socket dropped mid-stream. For errors that
 * reach a caller as text, or that some other layer raised.
 */
const TRANSIENT_PATTERNS: RegExp[] = [
	/\bhttp 5\d\d\b/,
	/\bhttp (408|409|425|429)\b/,
	/rate limited|rate limit reached|rate_limit_exceeded|too many requests/,
	/response stalled/,
	/ended before it was complete/,
	/did not start responding within/,
	/fetch failed|network error|socket hang up|premature close|terminated|net::err_/,
	/econnreset|econnrefused|etimedout|enotfound|eai_again|epipe/,
	/temporarily unavailable|service unavailable|overloaded|bad gateway|gateway timeout/,
	/api_error|server_error|internal server error|server had an error|provider returned error|model is loading|timeout_error|you can retry your request/,
];

/** Whether the wording alone says "the provider's side, try again". */
function matchesTransient(message: string): boolean {
	const m = message.toLowerCase();
	return !PERMANENT_PATTERNS.some(p => p.test(m)) && TRANSIENT_PATTERNS.some(p => p.test(m));
}

/**
 * Whether a failed provider request is worth retrying as-is.
 *
 * The agent loop uses this to decide between resuming a run and ending it: a dropped
 * stream halfway through a twenty-step task used to destroy the whole run — every tool
 * result it had gathered lives only in that run's message array — while a bad API key
 * retried three times just wastes the user's time. Unrecognized failures are treated as
 * permanent, so a genuinely broken request fails fast and loudly.
 */
export function isTransientProviderError(failure: unknown): boolean {
	if (failure instanceof ProviderError) {
		return failure.transient;
	}
	return matchesTransient(failure instanceof Error ? failure.message : String(failure ?? ''));
}
