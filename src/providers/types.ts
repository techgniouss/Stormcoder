/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RateLimitSnapshot } from './rateLimits';
import { stripThinking } from '../persona/thinking';
import { ProviderError, headerRetryAfterMs, httpError, networkError } from './errors';

export { ProviderError, httpError, isTransientProviderError, redactSecrets, retryAfterMsOf, streamError } from './errors';
export type { ProviderErrorKind } from './errors';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** A single tool/function call requested by the model. */
export interface ToolCall {
	readonly id: string;
	readonly name: string;
	readonly args: Record<string, unknown>;
	/**
	 * Opaque provider-specific continuation token that must be echoed back verbatim
	 * alongside this call when it is replayed into history on a later step — e.g.
	 * Gemini 3's `thoughtSignature`, required on every `functionCall` part or the API
	 * 400s ("Function call is missing a thought_signature"). Undefined for providers
	 * that don't need one; never interpreted, only round-tripped.
	 */
	readonly signature?: string;
}

/** A single image attached to a user message, already downscaled/re-encoded client-side. */
export interface ChatImage {
	readonly mimeType: string;
	/** Base64-encoded image data, without the `data:...;base64,` prefix. */
	readonly data: string;
	/**
	 * What this image costs the model, when that is known better than its encoded size says.
	 * Providers bill an image by its pixels, not its bytes; the size-based estimate is for user
	 * attachments, which arrive already shrunk.
	 */
	readonly estimatedTokens?: number;
}

/**
 * A message in a conversation. `images` is only present on user turns with an
 * attachment; `toolCalls` is only present on assistant turns that invoke tools;
 * `toolCallId` is only present on `tool` result turns.
 */
export interface ChatMessage {
	readonly role: ChatRole;
	readonly content: string;
	readonly images?: ChatImage[];
	readonly toolCalls?: ToolCall[];
	readonly toolCallId?: string;
	/**
	 * The provider's own reasoning blocks for this assistant turn, kept verbatim so they can
	 * be replayed to the provider that produced them (Anthropic requires the thinking behind
	 * a tool call to come back with it). Opaque to everything else, and never shown: the
	 * readable reasoning reaches the transcript through `onToken`, not through this field.
	 */
	readonly thinkingBlocks?: ThinkingBlock[];
	/** The same, for the providers that hand reasoning back in another form. See {@link ReasoningReplay}. */
	readonly reasoning?: ReasoningReplay;
	/** This tool result reports a failed or refused call. Never sent; it says that nothing earlier was replaced by it. */
	readonly failed?: boolean;
	/** The end of this tool result that stays when the rest is shortened: rules of the folder it came from. */
	readonly keepTail?: string;
}

/**
 * Reasoning a provider wants back with the turn it produced, kept verbatim. Opaque to everything
 * but the provider named here, and only replayed to the model that wrote it.
 */
export interface ReasoningReplay {
	readonly provider: string;
	readonly model: string;
	/** Plain reasoning text (`reasoning_content`: Kimi, DeepSeek, GLM; Mistral's thinking chunks). */
	readonly text?: string;
	/** OpenRouter's `reasoning_details`, in the order they arrived. */
	readonly details?: Record<string, unknown>[];
	/** Encrypted reasoning items of the OpenAI Responses API. */
	readonly items?: Record<string, unknown>[];
}

/** How hard a model is asked to think. Leaving it out means the model's own default. */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A provider reasoning block as it must be replayed: signed thinking, or redacted thinking. */
export type ThinkingBlock =
	| { readonly type: 'thinking'; readonly thinking: string; readonly signature: string }
	| { readonly type: 'redacted_thinking'; readonly data: string };

/** A model id plus optional capability/pricing metadata from the provider's catalog. */
export interface ModelEntry {
	readonly id: string;
	/** True when the provider serves this model at no cost (free tier / `:free` variant). */
	readonly free?: boolean;
	/**
	 * Authoritative tool-calling capability reported by the provider's catalog. When
	 * present it overrides the heuristic `toolModelPatterns` matching; when absent the
	 * patterns decide.
	 */
	readonly toolCapable?: boolean;
	/**
	 * Total context window in tokens as reported by the provider's catalog. Authoritative
	 * when present: guessing it from the model name underestimates every model the name
	 * table doesn't know, which makes compaction fire constantly and degrade long runs.
	 */
	readonly contextLength?: number;
	/** Whether the catalog says the model reads images; the name patterns decide when it does not say. */
	readonly visionCapable?: boolean;
	/** The most output tokens one reply may ask for, when the catalog states it. */
	readonly maxOutput?: number;
	/** The reasoning efforts the catalog lists for this model; an empty list means none. */
	readonly effort?: ReasoningEffort[];
	/** When the model was added (epoch seconds), when the catalog says. */
	readonly created?: number;
}

/** JSON-schema description of a tool the model may call (Agent mode). */
export interface ToolSpec {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

/** One fill-in-the-middle completion request. */
export interface FimRequest {
	/** Text immediately before the cursor. */
	readonly prefix: string;
	/** Text immediately after the cursor. */
	readonly suffix: string;
	readonly model: string;
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly maxTokens: number;
	/** Stop sequences; the caller sets these from the requested completion shape. */
	readonly stop: string[];
	readonly signal: AbortSignal;
}

export interface ChatRequest {
	readonly messages: ChatMessage[];
	readonly model: string;
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly maxTokens: number;
	readonly signal: AbortSignal;
	/** Called with each streamed text fragment. */
	readonly onToken: (delta: string) => void;
	/**
	 * Out-of-band transport status (auto-retry, slow start). Kept off {@link onToken} so
	 * it renders as a UI notice instead of being spliced into the model's own answer.
	 */
	readonly onNotice?: (text: string) => void;
	/**
	 * True when this request is an inline completion, not a chat/Agent turn. Providers that
	 * also implement {@link ChatProvider.completeFim} use this to apply the same tight
	 * transport budget ({@link COMPLETION_FETCH_OPTS}) and never-pace rate-limit recording
	 * ({@link RateLimitTracker.noteOnlyOpts}) on this path too — without it, the chat-fallback
	 * branch of a completion request silently inherits the full chat timeout/retry/pace
	 * behavior, which is exactly what the completions non-interference contract forbids.
	 */
	readonly isCompletion?: boolean;
	/** How hard to think; omitted, the model's own default applies. */
	readonly effort?: ReasoningEffort;
}

/** An agent step: ask the model what to do next (text and/or tool calls). */
export interface AgentRequest {
	readonly messages: ChatMessage[];
	readonly tools: ToolSpec[];
	readonly model: string;
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly maxTokens: number;
	readonly signal: AbortSignal;
	/** Called with streamed narration text as the step is produced (optional). */
	readonly onToken?: (delta: string) => void;
	/** Out-of-band transport status (auto-retry, slow start). See {@link ChatRequest.onNotice}. */
	readonly onNotice?: (text: string) => void;
	/** How hard to think; omitted, the model's own default applies. */
	readonly effort?: ReasoningEffort;
}

/**
 * Why the model stopped producing a response, normalized across backends. `stop` is a
 * natural finish, `length` a max-token cutoff, `tool_calls` a hand-off to tools, and
 * `filtered` / `refused` a provider-side block — the last two must be surfaced rather
 * than mistaken for a completed answer.
 */
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'filtered' | 'refused';

/** The model's response to a single agent step. */
export interface AgentStep {
	readonly content: string;
	readonly toolCalls: ToolCall[];
	/**
	 * True when the step was cut off by the max-token limit before the model finished. Tool
	 * calls of a truncated step are never repaired into runnable ones: unparseable arguments
	 * arrive as `MALFORMED_ARGS` (providers/toolCalls.ts), and the runner must not execute calls from such a step.
	 */
	readonly truncated?: boolean;
	/** Normalized stop reason reported by the backend, when it reported one. */
	readonly finishReason?: FinishReason;
	/** The step's reasoning blocks, for replay with its tool calls. See {@link ChatMessage.thinkingBlocks}. */
	readonly thinkingBlocks?: ThinkingBlock[];
	/** Reasoning to replay in another provider's form. See {@link ReasoningReplay}. */
	readonly reasoning?: ReasoningReplay;
	/**
	 * True when the prose held a text tool-call wrapper (`<tool_call>`, `<function_call>`)
	 * that matched but could not be parsed, so no call was recovered from it.
	 */
	readonly unparsedToolCall?: boolean;
}

/** The outcome of a completed {@link ChatProvider.streamChat} call. */
export interface StreamChatResult {
	/**
	 * True when the response was cut off by the max-token limit (`finish_reason:
	 * "length"` / `stop_reason: "max_tokens"`) rather than finishing naturally.
	 */
	readonly truncated: boolean;
	/** Normalized stop reason reported by the backend, when it reported one. */
	readonly finishReason?: FinishReason;
}

/** Raw stop reasons this app knows the meaning of; see {@link normalizeFinishReason}. */
const FINISH_REASONS: Record<string, FinishReason> = {
	length: 'length', max_tokens: 'length', max_output_tokens: 'length', model_context_window_exceeded: 'length', model_length: 'length',
	tool_calls: 'tool_calls', tool_use: 'tool_calls', function_call: 'tool_calls',
	content_filter: 'filtered', sensitive: 'filtered', safety: 'filtered', prohibited_content: 'filtered', recitation: 'filtered',
	refusal: 'refused',
	stop: 'stop', end_turn: 'stop', stop_sequence: 'stop', eos: 'stop', completed: 'stop',
};

/** The {@link FinishReason} of a raw stop reason, or undefined for one this app does not know. */
function knownFinishReason(raw: string): FinishReason | undefined {
	const key = raw.toLowerCase();
	return FINISH_REASONS[key] ?? (key.startsWith('content_filter') ? 'filtered' : undefined);
}

/** Maps a raw backend stop reason onto the normalized {@link FinishReason} set. */
export function normalizeFinishReason(raw: string | undefined | null): FinishReason | undefined {
	return raw ? knownFinishReason(raw) ?? 'stop' : undefined;
}

/**
 * Whether a reply that ended with `raw` may have been cut short. True for the output limit, and
 * for any reason this app does not know: tool arguments from such a reply are never completed by
 * guesswork, because a call that parses is a call that runs, on half its content.
 */
export function mayBeCutShort(raw: string | undefined | null): boolean {
	const known = raw ? knownFinishReason(raw) : undefined;
	return !!raw && (known === undefined || known === 'length');
}

/** Whether `raw` reports a failure on the provider's side rather than a finished reply (Z.AI, OpenRouter). */
export function isFailedFinish(raw: string | undefined | null): boolean {
	return /^(error|network_error)$/i.test(raw ?? '');
}

export interface ProviderInfo {
	readonly id: string;
	readonly label: string;
	/** Suggested model identifiers shown in the picker. The user can type any model. */
	readonly suggestedModels: string[];
	/** Where the user can obtain an API key. */
	readonly apiKeyUrl: string;
	/** Whether an API key is strictly required to call the provider. */
	readonly requiresApiKey: boolean;
	/** Whether the provider can do tool calling at all (Agent mode). */
	readonly supportsTools: boolean;
	/**
	 * Case-insensitive regex sources; a model is considered tool-capable (and thus
	 * usable in Agent mode) if its id matches any pattern. An empty list means every
	 * model from this provider supports tools.
	 */
	readonly toolModelPatterns: string[];
	/**
	 * Case-insensitive regex sources; a model is considered vision-capable (and thus
	 * able to receive image attachments) if its id matches any pattern. An empty list
	 * means every model from this provider is assumed to support image input — used for
	 * providers that proxy arbitrary/OSS backends (NVIDIA, generic OpenAI-compatible)
	 * where we can't enumerate vision-capable models in advance.
	 */
	readonly visionModelPatterns: string[];
	/**
	 * True when the backend continues a trailing assistant turn in place (Anthropic's
	 * prefill). Lets {@link streamChatWithContinuation} resume a cut-off response
	 * seamlessly instead of asking for a continuation in a new user turn. A provider whose
	 * models differ implements {@link ChatProvider.supportsPrefill}, which takes precedence.
	 */
	readonly supportsAssistantPrefill?: boolean;
	/**
	 * True when the backend serves a repeated prompt prefix from cache — Anthropic's
	 * explicit `cache_control` breakpoints, OpenAI's automatic prefix caching, or a
	 * gateway that provides one of those.
	 *
	 * This changes what a long conversation *costs*, which is why the agent loop asks:
	 * every step re-sends the whole conversation, so without caching the per-step cost is
	 * the conversation's current size and the run's total cost is quadratic in its length.
	 * With caching the same prompt is a fraction of the price and far quicker to first
	 * token, and compaction — which rewrites the middle and so invalidates the cached
	 * prefix — becomes something to do later rather than sooner. See `COMPACT_TRIGGER`.
	 */
	readonly cachesPrompts?: boolean;
	/**
	 * Case-insensitive regex sources marking which models this provider can serve through a
	 * fill-in-the-middle endpoint. Absent or empty means none — see {@link modelSupportsFim}
	 * for why this default is the opposite of {@link ProviderInfo.toolModelPatterns}.
	 */
	readonly fimModelPatterns?: string[];
	/**
	 * True when the live catalog leaves out models the provider still serves (Z.AI's free ones),
	 * so a model missing from it is not reported as gone.
	 */
	readonly partialCatalog?: boolean;
}

/**
 * Whether a specific model can be used in Agent mode. Kept as a small pure helper
 * so the same rule can be mirrored in the webview (see `modelSupportsTools` in main.js).
 */
export function modelSupportsTools(info: ProviderInfo, model: string): boolean {
	if (!info.supportsTools) {
		return false;
	}
	if (!info.toolModelPatterns.length) {
		return true;
	}
	return info.toolModelPatterns.some(pattern => {
		try {
			return new RegExp(pattern, 'i').test(model);
		} catch {
			return false;
		}
	});
}

/**
 * Whether a specific model can be used in Agent mode, preferring the provider
 * catalog's own capability report (when the model list has been fetched) over the
 * heuristic patterns. Mirrored in the webview (see `modelSupportsTools` in main.js).
 */
export function entrySupportsTools(info: ProviderInfo, entries: ModelEntry[] | undefined, model: string): boolean {
	const entry = entries?.find(e => e.id === model);
	if (entry && typeof entry.toolCapable === 'boolean') {
		return info.supportsTools && entry.toolCapable;
	}
	return modelSupportsTools(info, model);
}

/**
 * Whether a specific model can accept image attachments. Kept as a small pure helper
 * so the same rule can be mirrored in the webview (see `modelSupportsVision` in main.js).
 */
export function modelSupportsVision(info: ProviderInfo, model: string): boolean {
	if (!info.visionModelPatterns.length) {
		return true;
	}
	return info.visionModelPatterns.some(pattern => {
		try {
			return new RegExp(pattern, 'i').test(model);
		} catch {
			return false;
		}
	});
}

/** Whether a specific model accepts images, preferring the catalog's own report. Mirrored in the webview. */
export function entrySupportsVision(info: ProviderInfo, entries: ModelEntry[] | undefined, model: string): boolean {
	return entries?.find(e => e.id === model)?.visionCapable ?? modelSupportsVision(info, model);
}

/**
 * How many automatic continuation rounds {@link streamChatWithContinuation} will run
 * after a max-token cutoff before giving up. Each round gets a full `maxTokens` budget,
 * so even a very large file comfortably completes within this cap.
 */
const MAX_CONTINUATION_ROUNDS = 8;

/**
 * Injected as a user turn to resume a response that hit the max-token limit, for
 * backends without assistant prefill. Worded to prevent the two classic continuation
 * artifacts: re-sending earlier content and re-opening a fresh code fence.
 */
/**
 * What counts as a loop. A single line has to repeat {@link REPEAT_RUN_LIMIT} times; a
 * cycle of several lines only {@link REPEAT_CYCLE_LIMIT}, since a model that keeps
 * re-emitting the same *paragraph* has clearly lost the thread. Cycles shorter than
 * {@link REPEAT_MIN_LINE_CHARS} in total are ignored: a run of `}` or `---` or `| --- |`
 * is ordinary formatting, a run of the same sentence is not.
 */
const REPEAT_RUN_LIMIT = 8;
const REPEAT_CYCLE_LIMIT = 4;
const REPEAT_MAX_PERIOD = 4;
const REPEAT_MIN_LINE_CHARS = 12;
/** How much of the tail to inspect, and how many new characters to let by between scans. */
const REPEAT_TAIL_CHARS = 4000;
const REPEAT_SCAN_INTERVAL = 400;

/**
 * Whether `text` ends in the same line — or the same short cycle of lines — repeated over
 * and over.
 *
 * A model that loses the plot mid-answer often emits one line (or one bullet pair) until
 * its output budget runs out, and that cutoff reaches us as a max-token stop, identical to
 * a genuinely long answer being clipped. Continuation then makes it worse, handing the
 * loop another full budget up to {@link MAX_CONTINUATION_ROUNDS} times over.
 */
export function endsInRepeatLoop(text: string): boolean {
	const tail = text.length > REPEAT_TAIL_CHARS ? text.slice(-REPEAT_TAIL_CHARS) : text;
	const lines: string[] = [];
	for (const raw of tail.split('\n')) {
		const line = raw.trim();
		if (line) {
			lines.push(line);
		}
	}
	// The last line is excluded rather than counted: mid-stream it is a half-written copy
	// of the one above it, which would never compare equal.
	const end = lines.length - 1;
	for (let period = 1; period <= REPEAT_MAX_PERIOD; period++) {
		const need = period === 1 ? REPEAT_RUN_LIMIT : REPEAT_CYCLE_LIMIT;
		if (end < period * need) {
			continue;
		}
		const cycle = lines.slice(end - period, end);
		// Measured per line, not summed: two `| --- |` rules add up to a "long" cycle while
		// still being nothing but table formatting.
		if (!cycle.some(line => line.length >= REPEAT_MIN_LINE_CHARS)) {
			continue;
		}
		let reps = 0;
		for (let start = end - period; start >= 0; start -= period) {
			let same = true;
			for (let i = 0; i < period && same; i++) {
				same = lines[start + i] === cycle[i];
			}
			if (!same) {
				break;
			}
			reps++;
		}
		if (reps >= need) {
			return true;
		}
	}
	return false;
}

/**
 * The last {@link REPEAT_TAIL_CHARS} of `earlier` followed by `latest`, without building
 * the whole response to look at its end — the scan runs every few hundred characters, so
 * concatenating a growing answer each time is quadratic in exactly the long responses this
 * guard exists for.
 */
function repeatScanTail(earlier: string, latest: string): string {
	if (latest.length >= REPEAT_TAIL_CHARS) {
		return latest;
	}
	return earlier.slice(-(REPEAT_TAIL_CHARS - latest.length)) + latest;
}

/** Shown when a run is cut short by {@link endsInRepeatLoop} rather than by the model. */
const REPEAT_LOOP_NOTICE =
	'The model started repeating itself, so the response was stopped there instead of ' +
	'being continued. Send the message again, or switch to a stronger model.';

export const CONTINUE_PROMPT =
	'Your previous message was cut off mid-response by the output token limit. ' +
	'Continue EXACTLY where it stopped: output only the continuation, without repeating ' +
	'any earlier content and without any preamble or apology. If it stopped inside a ' +
	'fenced code block, continue the code directly — do not open a new fence.';

/**
 * Streams a chat completion and, whenever the provider reports a max-token cutoff,
 * transparently requests a continuation and keeps streaming — so long responses (big
 * code blocks, whole files) arrive as one seamless message instead of stopping midway.
 * Uses assistant prefill when the backend supports it (Anthropic), otherwise replays
 * the partial answer as an assistant turn followed by {@link CONTINUE_PROMPT}.
 * Returns the full accumulated text and whether it is still truncated after the
 * round budget was exhausted.
 */
export async function streamChatWithContinuation(
	provider: ChatProvider,
	request: ChatRequest,
): Promise<{ text: string; truncated: boolean }> {
	let full = '';
	let messages = request.messages;
	for (let round = 0; ; round++) {
		let chunk = '';
		// Aborting the provider is the only way to stop a loop while it is still burning
		// tokens. It gets its own controller so ours stays distinguishable from the user's
		// Stop — theirs must still propagate as an abort, ours must not.
		const guard = new AbortController();
		const relayAbort = () => guard.abort();
		request.signal.addEventListener('abort', relayAbort, { once: true });
		if (request.signal.aborted) {
			guard.abort();
		}
		let looping = false;
		let sinceScan = 0;
		let result: StreamChatResult | undefined;
		try {
			result = (await provider.streamChat({
				...request,
				messages,
				signal: guard.signal,
				onToken: delta => {
					chunk += delta;
					request.onToken(delta);
					// Scanning the tail on every token would be O(n²) over a long answer.
					sinceScan += delta.length;
					if (looping || sinceScan < REPEAT_SCAN_INTERVAL) {
						return;
					}
					sinceScan = 0;
					if (endsInRepeatLoop(repeatScanTail(full, chunk))) {
						looping = true;
						guard.abort();
					}
				},
			})) || undefined;
		} catch (err) {
			// Our own abort ends the response where it stands; anything else is a real
			// failure (including the user's Stop) and still belongs to the caller.
			if (!looping || request.signal.aborted || !isAbortError(err)) {
				throw err;
			}
		} finally {
			request.signal.removeEventListener('abort', relayAbort);
		}
		full += chunk;
		// A declined request is not a transient empty reply: said as what it is, or the user
		// is told to retry something that will be declined the same way.
		if ((result?.finishReason === 'refused' || result?.finishReason === 'filtered') && !stripThinking(chunk).trim()) {
			throw new Error(result.finishReason === 'refused'
				? `${provider.info.label} declined this request. Rephrase it, or switch models.`
				: `${provider.info.label}'s content filter blocked this reply. Rephrase the request, or switch models.`);
		}
		if (looping) {
			request.onNotice?.(REPEAT_LOOP_NOTICE);
			return { text: full, truncated: false };
		}
		const truncated = !!result?.truncated;
		// A chunk with no real text means the model made no progress; bail rather than loop.
		// Whitespace counts as no progress: continuing on it would also build a prefill turn
		// that is empty after the trailing-whitespace strip below, which Anthropic rejects.
		if (!truncated || !chunk.trim() || !full.trim() || round >= MAX_CONTINUATION_ROUNDS) {
			return { text: full, truncated };
		}
		// The mid-stream scan can miss a loop that only became one on the last few lines, or
		// that arrived in a single chunk from a non-streaming backend. Cut off *and* ending
		// in a repeat means the loop ate the budget — continuing just buys it another.
		if (endsInRepeatLoop(full)) {
			request.onNotice?.(REPEAT_LOOP_NOTICE);
			return { text: full, truncated: false };
		}
		// The streamed reasoning is not part of the answer being continued: sent back as the
		// assistant's own words, the model would read its chain of thought as text it wrote.
		const answer = stripThinking(full);
		if (!answer.trim()) {
			return { text: full, truncated };
		}
		const prefill = provider.supportsPrefill ? provider.supportsPrefill(request.model) : !!provider.info.supportsAssistantPrefill;
		if (prefill) {
			// A trailing assistant turn is continued in place. Trailing whitespace must be
			// stripped — Anthropic rejects prefill content that ends with it (HTTP 400).
			messages = [...request.messages, { role: 'assistant', content: answer.replace(/\s+$/, '') }];
		} else {
			messages = [
				...request.messages,
				{ role: 'assistant', content: answer },
				{ role: 'user', content: CONTINUE_PROMPT },
			];
		}
	}
}

/**
 * A chat provider knows how to stream a completion from a specific backend.
 * Implementations must be self-contained and only use the global `fetch` —
 * with one deliberate, narrow exception: a local-CLI passthrough provider (`claudeCodeCli.ts`)
 * spawns the user's already-installed CLI as a subprocess instead, because the backend it
 * reuses is a program on the user's own PATH, not an HTTP endpoint. It stays a plain
 * text-in/text-out `streamChat` like every other provider here — the exception is the
 * transport, not the contract.
 */
export interface ChatProvider {
	readonly info: ProviderInfo;
	/**
	 * Whether `model` continues a trailing assistant turn in place. Overrides
	 * {@link ProviderInfo.supportsAssistantPrefill} for a provider whose models differ:
	 * Claude 4.6 and newer reject prefill outright (HTTP 400), as does any request with
	 * extended thinking on, so one provider-wide flag broke every continuation there.
	 */
	supportsPrefill?(model: string): boolean;
	/**
	 * Stream a chat completion. Resolves when the stream completes, rejects on error
	 * (including abort, which throws a DOMException named 'AbortError'). Providers
	 * that can detect a max-token cutoff resolve with a {@link StreamChatResult};
	 * resolving with nothing means "assume the response finished naturally".
	 */
	streamChat(request: ChatRequest): Promise<StreamChatResult | void>;
	/** List the models available for the given key (id + metadata), for the model dropdown. */
	listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]>;
	/**
	 * Proves the credential works and returns the models it can use. Only defined where
	 * {@link listModels} would not prove it: it falls back to a built-in list, or the list is public.
	 */
	testConnection?(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]>;
	/** Whether earlier reasoning goes back to `model` with every step, and so takes room in its window. */
	replaysReasoning?(model: string): boolean;

	/**
	 * The reasoning efforts `model` accepts, weakest first. Absent or empty means the choice is
	 * not offered; `entry` is the catalog's record of the model, when one is loaded.
	 */
	effortLevels?(model: string, entry?: ModelEntry): ReasoningEffort[];
	/** Run one agent step with tools. Only meaningful when `info.supportsTools` is true. */
	runAgentStep?(request: AgentRequest): Promise<AgentStep>;
	/**
	 * The last thing this backend said about its token allowance for `model`, read off
	 * response headers. Optional: a backend that reports nothing simply has no opinion, and
	 * callers fall back to learning a ceiling from the rejection when one arrives.
	 */
	rateLimit?(model: string): RateLimitSnapshot | undefined;
	/**
	 * Complete the text between `prefix` and `suffix` using a real fill-in-the-middle
	 * endpoint. Only defined by providers that have one; callers fall back to a chat prompt.
	 * Returns the insertion text alone — no prefix, no suffix, no fences.
	 */
	completeFim?(request: FimRequest): Promise<string>;
}

/**
 * Default inter-chunk idle timeout for streaming responses. A stream that stops
 * producing bytes for this long is treated as dead: without it a stalled provider
 * leaves the UI "typing" forever, because {@link apiFetch}'s timeout only covers
 * response *headers*.
 */
const DEFAULT_STREAM_IDLE_MS = 120_000;

let streamIdleMs = DEFAULT_STREAM_IDLE_MS;

/**
 * Overrides the inter-chunk idle timeout used by {@link readSSE}. Providers stay
 * self-contained (fetch only), so the workspace setting is pushed in from the host.
 */
export function setStreamIdleTimeout(ms: number): void {
	streamIdleMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_STREAM_IDLE_MS;
}

/** Options controlling {@link readSSE}'s stall detection and end-of-stream validation. */
export interface ReadSSEOptions {
	/** Abort if no bytes arrive for this many ms. Defaults to the configured idle timeout. */
	readonly idleMs?: number;
	/** Provider label used in stall / truncated-stream error messages. */
	readonly label?: string;
	/**
	 * Called once the body ends, to report whether the provider's own terminal event
	 * (`[DONE]`, `message_stop`, a `finish_reason`, …) was ever seen. Returning false
	 * means the connection dropped mid-response, which {@link readSSE} turns into an
	 * error instead of letting it masquerade as a complete answer.
	 */
	readonly sawTerminal?: () => boolean;
}

/** Reads one chunk, rejecting if the stream stalls for longer than `idleMs`. */
async function readChunk(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	idleMs: number,
	label: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
	if (idleMs <= 0) {
		return reader.read();
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stalled = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			// Reject before cancelling: `cancel()` settles the in-flight `read()` synchronously,
			// and whichever promise settles first wins the race — cancelling first would make
			// the stall look like a clean end of stream.
			reject(new Error(`${label}: the response stalled — no data for ${Math.round(idleMs / 1000)}s. The connection was dropped; send "continue" to resume.`));
			void reader.cancel().catch(() => { /* already closed */ });
		}, idleMs);
	});
	try {
		return await Promise.race([reader.read(), stalled]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Reads a `text/event-stream` (SSE) HTTP response body line by line and invokes
 * `onEvent` with each `data:` payload (excluding the trailing `[DONE]` sentinel).
 * Rejects when the stream stalls, is aborted, or ends without the provider's terminal
 * event — a silent mid-response disconnect must never look like a finished answer.
 */
export async function readSSE(
	response: Response,
	onEvent: (data: string) => void,
	signal: AbortSignal,
	opts?: ReadSSEOptions,
): Promise<void> {
	if (!response.body) {
		throw new Error('Response had no body to stream.');
	}
	const label = opts?.label ?? 'The provider';
	const idleMs = opts?.idleMs ?? streamIdleMs;
	const type = response.headers?.get('content-type') ?? '';
	if (/text\/html/i.test(type)) {
		await response.body.cancel().catch(() => { /* already closed */ });
		throw new ProviderError(`${label}: this address returned a web page, not an API reply. Check the server address, or sign in to the network you are on.`, { kind: 'request', transient: false });
	}
	if (/application\/json/i.test(type)) {
		return readWholeReply(response, onEvent, signal, label, opts);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let sawDone = false;
	/** Emits every complete `data:` line held in `buffer`. */
	const drain = (): void => {
		let newlineIndex: number;
		while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			emit(line);
		}
	};
	const emit = (line: string): void => {
		if (!line.startsWith('data:')) {
			return;
		}
		const data = line.slice('data:'.length).trim();
		if (data === '[DONE]') {
			sawDone = true;
			return;
		}
		if (data.length === 0) {
			return;
		}
		onEvent(data);
	};
	// Stop reaches the stream itself. `apiFetch` stops linking the caller's signal once the
	// headers arrive, so without this a Stop during a mid-stream pause (a model reasoning for a
	// minute) waited for the next chunk — and the provider went on generating, and billing,
	// into a connection nobody was reading. Cancelling ends the pending read at once.
	const onAbort = () => { void reader.cancel().catch(() => { /* already closed */ }); };
	signal.addEventListener('abort', onAbort, { once: true });
	let finished = false;
	try {
		while (true) {
			if (signal.aborted) {
				throw new DOMException('Aborted', 'AbortError');
			}
			const { done, value } = await readChunk(reader, idleMs, label);
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			drain();
			// Nothing follows the sentinel. A server that keeps the connection open after it used
			// to turn a finished answer into a two-minute wait and a "stalled" error.
			if (sawDone) {
				break;
			}
		}
		// Stop cancelled the read, so what is left is a partial line nobody wants: delivering it
		// would stream tokens into the transcript after the user pressed Stop.
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		// A final event can arrive without its trailing newline; it carries the
		// `finish_reason`, so dropping it would lose the truncation signal.
		buffer += decoder.decode();
		drain();
		const tail = buffer.trim();
		if (tail) {
			emit(tail);
		}
		finished = !sawDone;
	} finally {
		signal.removeEventListener('abort', onAbort);
		// Leaving early — a stream error event, a stall, a caller that threw — closes the
		// connection too, rather than leaving the provider to finish a reply no one will read.
		if (!finished) {
			await reader.cancel().catch(() => { /* already closed */ });
		}
		reader.releaseLock();
	}
	if (signal.aborted) {
		throw new DOMException('Aborted', 'AbortError');
	}
	const terminal = opts?.sawTerminal ? opts.sawTerminal() || sawDone : true;
	if (!terminal) {
		throw new Error(`${label}: the response ended before it was complete — the connection was dropped mid-stream. Send "continue" to resume.`);
	}
}

/** Reads a reply that arrived whole although a stream was asked for, as one event. */
async function readWholeReply(response: Response, onEvent: (data: string) => void, signal: AbortSignal, label: string, opts?: ReadSSEOptions): Promise<void> {
	const onAbort = () => { void response.body?.cancel().catch(() => { /* locked or closed */ }); };
	signal.addEventListener('abort', onAbort, { once: true });
	try {
		const text = await response.text();
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		if (/^\s*(?:data|event|id|:)/.test(text)) {
			// Really an event stream, sent under the wrong label by a gateway.
			for (const line of text.split('\n')) {
				const data = /^data:(.*)$/.exec(line.trim())?.[1].trim();
				if (data && data !== '[DONE]') {
					onEvent(data);
				}
			}
		} else if (text.trim()) {
			onEvent(text);
		}
	} finally {
		signal.removeEventListener('abort', onAbort);
	}
	if (opts?.sawTerminal && !opts.sawTerminal()) {
		throw new ProviderError(`${label}: the server answered without streaming, in a form this app cannot read. Check that the address is an OpenAI-compatible API.`, { kind: 'request', transient: false });
	}
}

/** Why an {@link apiFetch} attempt is being retried, passed to {@link ApiFetchOptions.onRetry}. */
export interface RetryInfo {
	/** Zero-based index of the retry about to happen (0 = first retry). */
	readonly attempt: number;
	/** How long the client will wait before the retry, in ms. */
	readonly delayMs: number;
	readonly reason: 'rate-limit' | 'server' | 'network' | 'timeout' | 'pacing';
	/** HTTP status that triggered the retry, when the failure was an HTTP response. */
	readonly status?: number;
}

/** Options controlling {@link apiFetch}'s timeout and retry behaviour. */
export interface ApiFetchOptions {
	/** Abort if no response headers arrive within this many ms (default 60s). */
	readonly timeoutMs?: number;
	/** Number of automatic retries on timeout / network error / 5xx (default 2). */
	readonly retries?: number;
	/**
	 * Overrides the default rate-limit retry budget ({@link RATE_LIMIT_RETRIES}) that
	 * {@link apiFetch} otherwise applies to HTTP 429 regardless of {@link retries}. For
	 * callers — like completions — that must not wait out a 429 at all.
	 */
	readonly rateLimitRetries?: number;
	/**
	 * Called just before each automatic retry so callers can surface "retrying in Ns…"
	 * feedback to the user. Never called for a caller-initiated abort.
	 */
	readonly onRetry?: (info: RetryInfo) => void;
	/**
	 * Called with every response received, retried ones included. Providers use it to read
	 * the rate-limit headers a backend states its own allowances in — see
	 * {@link RateLimitTracker}. Must not consume the body.
	 */
	readonly onResponse?: (response: Response) => void;
	/**
	 * How long to wait before sending, given the request's estimated size in tokens.
	 * Returning 0 sends immediately. Lets a caller sit out a token window it knows the
	 * request cannot fit, instead of spending a request to be told so.
	 */
	readonly pace?: (estimatedTokens: number) => number;
}

/**
 * Fetch options shared by every streaming chat POST: a long first-byte window (free tiers
 * queue requests server-side and can take over a minute to start on a cold model) and a
 * single retry, since retrying a queued request just re-enters the same queue.
 */
export const STREAM_FETCH_OPTS = { timeoutMs: 150_000, retries: 1 } as const;

/**
 * Fetch options for an inline-completion POST. Deliberately unlike {@link STREAM_FETCH_OPTS}:
 * a completion whose answer arrives after the cursor moved is worthless, so the first-byte
 * window is short and there is no retry — a retried completion is stale by definition, and
 * on backends that meter failed requests (Groq) the retry also costs budget for nothing.
 */
export const COMPLETION_FETCH_OPTS = { timeoutMs: 2500, retries: 0, rateLimitRetries: 0 } as const;

/**
 * Whether `model` can be served by a real fill-in-the-middle endpoint on this provider.
 *
 * Note the inverted default relative to {@link modelSupportsTools}: an empty or absent
 * pattern list means *no* FIM, not "all models". A provider that has not been taught about
 * a FIM endpoint must never be assumed to have one, because the failure is a 404 on the
 * user's typing path rather than a degraded answer.
 */
export function modelSupportsFim(info: Pick<ProviderInfo, 'fimModelPatterns'>, model: string): boolean {
	return (info.fimModelPatterns ?? []).some(pattern => new RegExp(pattern, 'i').test(model));
}

/** Wording for the "retrying in Ns…" notice shown while {@link apiFetch} backs off. */
export function retryNotice(label: string, info: RetryInfo): string {
	const secs = Math.max(1, Math.ceil(info.delayMs / 1000));
	// Pacing happens BEFORE a request, not after a failure, so it must not say "retrying" —
	// nothing has gone wrong, and telling the user otherwise would misreport a healthy run.
	if (info.reason === 'pacing') {
		return `${label}'s token allowance refills in ${secs}s — waiting rather than spending a request to be refused…`;
	}
	const why = info.reason === 'rate-limit' ? `Rate limited by ${label}`
		: info.reason === 'timeout' ? `${label} is slow to start`
			: `Transient ${label} error`;
	return `${why} — retrying in ${secs}s…`;
}

/** Links a caller's AbortSignal to a child controller, returning an unlink function. */
function linkAbort(caller: AbortSignal, child: AbortController): () => void {
	if (caller.aborted) {
		child.abort();
		return () => { /* nothing to unlink */ };
	}
	const onAbort = () => child.abort();
	caller.addEventListener('abort', onAbort);
	return () => caller.removeEventListener('abort', onAbort);
}

/** Floor for a server-stated wait, so `Retry-After: 0` still backs off briefly. */
const MIN_RETRY_AFTER_MS = 500;

function backoffMs(attempt: number, response?: Response): number {
	const stated = response && headerRetryAfterMs(response.headers);
	if (stated !== undefined) {
		// Free tiers legitimately ask for 20-60s when a model is saturated; `apiFetch` returns
		// anything longer to the caller. `Retry-After: 0` must not turn into a hot retry loop.
		return Math.max(stated, MIN_RETRY_AFTER_MS);
	}
	return Math.min(500 * 2 ** attempt, 8_000);
}

/** The longest stated wait the transport sits out itself; past it the caller decides, and can say so. */
const MAX_TRANSPORT_WAIT_MS = 60_000;

/**
 * Whether waiting here cannot help: the response names a wait beyond {@link MAX_TRANSPORT_WAIT_MS},
 * or a 429 without one says the account's credit or plan window is used up.
 */
async function pointlessToRetry(response: Response): Promise<boolean> {
	const stated = headerRetryAfterMs(response.headers);
	if (stated !== undefined) {
		return stated > MAX_TRANSPORT_WAIT_MS;
	}
	if (response.status !== 429) {
		return false;
	}
	const text = await response.clone().text().catch(() => '');
	return /insufficient_quota|usage_limit_reached|credit balance/i.test(text);
}

/**
 * How many times HTTP 429 (rate limited / free-tier quota) is retried, independent of the
 * general {@link ApiFetchOptions.retries} budget: a rate limit clears on its own if we wait,
 * so it's worth being more patient about than a network error or a queued-request timeout.
 */
const RATE_LIMIT_RETRIES = 4;

/** 4xx statuses that mean "retry the identical request" rather than "the request is wrong". */
const RETRYABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 409, 425]);

/**
 * Whether `message` is the first-byte timeout {@link apiFetch} raises. The transport has
 * already retried it by then, so the agent loop treats it as "this model is queued or dead"
 * and fails fast instead of re-asking the same queue for minutes.
 */
export function isFirstByteTimeout(message: string): boolean {
	return /did not start responding within/i.test(message);
}

/**
 * A pooled credential's 429 goes straight to account fallback; single-key setups retain
 * their existing backoff budget.
 */
const POOLED_KEY_RATE_LIMIT_RETRIES = 0;

/** Current pools, replaced on each registry lookup so removed keys lose pool membership. */
const pooledKeys = new Map<string, Set<string>>();

/** Multi-account requests surface quota errors immediately to the account fallback layer. */
export function notePooledKeys(keys: readonly string[], poolId = 'legacy'): void {
	const unique = new Set(keys.filter(Boolean));
	if (unique.size > 1) { pooledKeys.set(poolId, unique); }
	else { pooledKeys.delete(poolId); }
}

/** Connects an exchanged wire token (Copilot, Grok, Kiro) to its stored credential pool. */
export function notePooledCredentialAlias(stored: string, wireToken: string): void {
	for (const keys of pooledKeys.values()) {
		if (keys.has(stored)) { keys.add(wireToken); }
	}
}

/** Matches complete credentials, never substrings of unrelated header values. */
function usesPooledKey(url: string, init: RequestInit): boolean {
	if (!pooledKeys.size) { return false; }
	const candidates = new Set<string>();
	try {
		new Headers(init.headers).forEach(value => {
			candidates.add(value);
			candidates.add(value.replace(/^(?:Bearer|token)\s+/i, ''));
		});
		new URL(url).searchParams.forEach(value => candidates.add(value));
	} catch { /* A malformed URL/header is handled by fetch, not the pool matcher. */ }
	for (const keys of pooledKeys.values()) {
		for (const key of candidates) { if (keys.has(key)) { return true; } }
	}
	return false;
}

/**
 * Sleeps, but wakes immediately if the caller aborts.
 *
 * A plain timer meant Stop did nothing until the wait elapsed — up to 30s for a rate-limit
 * backoff, and now also for a pacing wait. The user pressed the one button that is supposed
 * to be instant, so the wait has to be interruptible rather than merely checked afterwards.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) {
		return new Promise<void>(resolve => setTimeout(resolve, ms));
	}
	// Checked here, not only by the caller before the call: `abort` fires once, so a signal
	// that aborted between the caller's check and this listener would never notify us and
	// the wait would run to completion — the exact case (a Stop landing mid-backoff) this
	// exists to handle.
	if (signal.aborted) {
		return Promise.resolve();
	}
	return new Promise<void>(resolve => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done, { once: true });
	});
}

/**
 * Rough token size of a request body, for pacing only. The same 4-chars-per-token estimate
 * the context budget uses; a serialized JSON body is mostly the conversation, so it tracks
 * closely enough to decide whether a request can fit what a window has left.
 */
function estimateBodyTokens(body: RequestInit['body']): number {
	return typeof body === 'string' ? Math.ceil(body.length / 4) : 0;
}

/**
 * `fetch` with a connection timeout and automatic retry/backoff. The timeout applies to
 * receiving response *headers* (so it doesn't cut off a long, healthy stream). Transient
 * failures are retried with exponential backoff, honouring a `Retry-After` header when
 * present, and `onRetry` is invoked before each wait. HTTP 429 gets its own, more patient
 * retry budget ({@link RATE_LIMIT_RETRIES}) than network/timeout/5xx failures, since a rate
 * limit reliably clears if we simply wait it out. A caller abort is never retried.
 */
export async function apiFetch(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
	opts?: ApiFetchOptions,
): Promise<Response> {
	const retries = opts?.retries ?? 2;
	const rateLimitRetries = opts?.rateLimitRetries
		?? (usesPooledKey(url, init) ? POOLED_KEY_RATE_LIMIT_RETRIES : Math.max(retries, RATE_LIMIT_RETRIES));
	const timeoutMs = opts?.timeoutMs ?? 60_000;
	let lastError: unknown;
	// Tracked separately so a run of 429s doesn't burn the (often smaller) network budget.
	let networkAttempts = 0;
	let rateLimitAttempts = 0;

	for (; ;) {
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		// Sit out a token window this request is known not to fit, before spending a request
		// to be told so. Estimated from the serialized body because that is the only measure
		// available this far down — the conversation's own token count never reaches here.
		//
		// First attempt only. Every retry path below already waited a delay chosen for the
		// failure it saw — a 429's own `Retry-After`, most precisely — and pacing on top of
		// that would sleep twice for one refill, up to a minute, while the user watches a
		// run that has not stalled do nothing.
		const paceMs = networkAttempts + rateLimitAttempts === 0 ? opts?.pace?.(estimateBodyTokens(init.body)) ?? 0 : 0;
		if (paceMs > 0) {
			opts?.onRetry?.({ attempt: 0, delayMs: paceMs, reason: 'pacing' });
			await sleep(paceMs, signal);
			if (signal.aborted) {
				throw new DOMException('Aborted', 'AbortError');
			}
		}
		const controller = new AbortController();
		const unlink = linkAbort(signal, controller);
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
		try {
			const response = await fetch(url, { ...init, signal: controller.signal });
			clearTimeout(timer);
			unlink();
			// Before any status branching, so a 429's headers — the most informative ones a
			// backend sends — are recorded rather than lost to the retry path.
			opts?.onResponse?.(response);
			if (response.status === 429 && rateLimitAttempts < rateLimitRetries && !await pointlessToRetry(response)) {
				const delayMs = backoffMs(rateLimitAttempts, response);
				opts?.onRetry?.({ attempt: rateLimitAttempts, delayMs, reason: 'rate-limit', status: 429 });
				rateLimitAttempts++;
				await discard(response);
				await sleep(delayMs, signal);
				continue;
			}
			if ((response.status >= 500 || RETRYABLE_CLIENT_STATUSES.has(response.status)) && networkAttempts < retries && !await pointlessToRetry(response)) {
				const delayMs = backoffMs(networkAttempts, response);
				opts?.onRetry?.({ attempt: networkAttempts, delayMs, reason: 'server', status: response.status });
				networkAttempts++;
				await discard(response);
				await sleep(delayMs, signal);
				continue;
			}
			return response;
		} catch (err) {
			clearTimeout(timer);
			unlink();
			if (signal.aborted && !timedOut) {
				throw new DOMException('Aborted', 'AbortError'); // user-initiated abort: do not retry
			}
			// A header the runtime refuses to send fails the same way every time, and its message
			// quotes the header: the whole key would end up in the chat.
			if (!timedOut && /invalid header value|ByteString|Headers\.(?:append|set)/i.test(err instanceof Error ? err.message : '')) {
				throw new ProviderError('The saved API key contains characters that cannot be sent (a line break or an invisible character). Remove it in Settings > Providers and paste it again.', { kind: 'auth', transient: false });
			}
			lastError = timedOut
				? new Error(`The provider did not start responding within ${Math.round(timeoutMs / 1000)}s. Free tiers often queue requests when a model is busy or cold — try again in a moment, pick a different (more popular) model, or switch providers.`)
				: networkError(url, err);
			if (networkAttempts < retries) {
				const delayMs = backoffMs(networkAttempts);
				opts?.onRetry?.({ attempt: networkAttempts, delayMs, reason: timedOut ? 'timeout' : 'network' });
				networkAttempts++;
				await sleep(delayMs, signal);
				continue;
			}
			throw lastError;
		}
	}
}

/**
 * Releases a response that is being retried rather than read. An unread body keeps its
 * connection checked out until garbage collection, so a backend answering a run of 429s or
 * 5xxs used to accumulate open sockets, one per retry.
 */
async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => { /* already closed */ });
}

/**
 * Whether a rejection is a cancellation rather than a failure.
 *
 * Broader than `err instanceof DOMException`: an abort reaches us as a `DOMException`
 * from `fetch`, as a plain `Error` named `AbortError` from some runtimes and polyfills,
 * and as a Node system error carrying `ABORT_ERR`. Getting this wrong is user-visible in
 * the worst way — the agent loop turns an unrecognized rejection into a reported failure,
 * so pressing Stop would pop an error toast blaming the provider.
 */
export function isAbortError(err: unknown): boolean {
	if (err instanceof DOMException && err.name === 'AbortError') {
		return true;
	}
	const candidate = err as { name?: unknown; code?: unknown } | null | undefined;
	return !!candidate && (candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR');
}

/** The message of {@link httpError}, for callers that only show it. */
export async function describeHttpError(provider: string, response: Response): Promise<string> {
	return (await httpError(provider, response)).message;
}
