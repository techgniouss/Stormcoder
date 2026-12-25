/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	AgentRequest, AgentStep, ApiFetchOptions, ChatMessage, ChatProvider, ChatRequest, COMPLETION_FETCH_OPTS,
	FimRequest, FinishReason, ModelEntry, ProviderInfo, ReasoningEffort, ReasoningReplay, RetryInfo, STREAM_FETCH_OPTS, StreamChatResult, ToolCall,
	apiFetch, httpError, isFailedFinish, mayBeCutShort, modelSupportsFim, normalizeFinishReason, readSSE, retryNotice, streamError,
} from './types';
import { clampEffort } from './effort';
import { normalizeToolCallId, parseToolArgs } from './toolCalls';
import { RateLimitSnapshot, RateLimitTracker } from './rateLimits';
import { CLOSE_MARK, OPEN_MARK } from '../persona/thinking';
import { reportUsage, TokenUsage, usageFromOpenAI } from '../usage/usageLog';

/**
 * How an assistant turn that carries both narration and tool calls is put on the wire.
 * `inline` is the OpenAI shape; `split` emits the narration as its own assistant turn
 * immediately before the tool-call turn; `drop` discards it (last resort — see
 * {@link OpenAICompatibleProvider.postChat}).
 */
type NarrationMode = 'inline' | 'split' | 'drop';

/**
 * A 400 complaining about the *shape* of the message list rather than its contents — the
 * signature of a backend that will not take two consecutive assistant turns.
 *
 * Deliberately loose. A false positive costs one extra request that fails the same way and
 * surfaces the same error, because the retry only removes narration; a false negative would
 * leave the session permanently unable to make a request the backend would have accepted.
 */
const MESSAGE_SHAPE_REJECTION =
	/assistant|consecutive|alternat|message.*(order|sequence|role)|role.*(order|sequence)/i;

/**
 * Model ids a `/models` endpoint lists that cannot answer a chat request: embeddings, speech,
 * image and video generation, moderation, rerankers, realtime-only and legacy-completions
 * models. OpenAI's own catalog is mostly these (whisper, tts, dall-e, text-embedding,
 * omni-moderation, davinci-002…), sorted alphabetically in among the chat models, so the
 * picker read as a random list and a pick from it failed on the first request. DashScope,
 * Copilot and local servers (an Ollama `nomic-embed-text`) have the same problem. Providers
 * with sharper knowledge of their own catalog still filter on top of this.
 */
const NON_CHAT_MODEL = /(embed|whisper|dall-e|gpt-image|moderation|transcribe|realtime|gpt-live|rerank|-tts|tts-|\btts\b|audio|speech|sora|davinci|babbage|turbo-instruct|computer-use|wanx|cosyvoice|paraformer|sambert)/i;

/** Models that take only their default sampling; see `OpenAICompatibleProvider.requestExtras`. */
const DEFAULT_SAMPLING_ONLY = /(^|\/)(o[1-9]|gpt-(?:[5-9]|\d\d))|kimi-k2\.[5-9]|kimi-k(?:[3-9]|\d\d)|kimi-k2-thinking|gpt-oss|gemini-(?:[3-9]|\d\d)/i;

/**
 * Models that must get their own `reasoning_content` back with the turn it belongs to: Kimi K2.5
 * and later, DeepSeek's V4 generation and later, GLM-5.4 and later. The first two answer HTTP 400
 * without it; for GLM it is what its preserved thinking works from. By generation, so a new
 * release is covered. Others are not sent theirs: it would only be billed again, or refused.
 */
const REPLAYS_REASONING = /kimi-k2\.[5-9]|kimi-k2-thinking|kimi-k(?:[3-9]|\d\d)|deepseek-(?:flash|pro|v(?:[4-9]|\d\d))|glm-(?:5\.[4-9]|[6-9]|\d\d)/i;

/** How a backend takes reasoning back; see {@link OpenAICompatibleProvider.reasoningForm}. */
export type ReasoningForm = 'reasoning_content' | 'reasoning_details' | 'thinking_chunks';

/** What a request to one model is reduced to after the backend refused part of it. */
interface WireLimits {
	/** `pad` also marks turns whose reasoning is not known; `off` sends none back. */
	reasoning?: 'pad' | 'off';
	effort?: false;
	usage?: false;
}

/** A refusal that asks for reasoning rather than objecting to it. */
const REASONING_MISSING = /missing|must be (?:passed|provided|included)|required|pass(?:ed)? back/i;

/**
 * Whether `model` must be sent with its own default sampling (no `temperature`/`top_p`):
 * the vendor fixes it (Kimi K2.5+ rejects anything else), rejects overrides (OpenAI's
 * reasoning models), or documents degradation below it (Gemini 3's looping, gpt-oss).
 */
export function takesDefaultSamplingOnly(model: string): boolean {
	return DEFAULT_SAMPLING_ONLY.test(model);
}

/** Drops {@link NON_CHAT_MODEL} ids — unless that would empty the list, since an unfamiliar catalog shown whole beats an empty picker. */
function chatModelsOnly(entries: ModelEntry[]): ModelEntry[] {
	const chat = entries.filter(e => !NON_CHAT_MODEL.test(e.id));
	return chat.length ? chat : entries;
}

/**
 * Base implementation for any backend that speaks the OpenAI Chat Completions API
 * (OpenAI itself, NVIDIA's `integrate.api.nvidia.com`, local gateways, etc.).
 * Subclasses only need to supply `info`.
 */
export abstract class OpenAICompatibleProvider implements ChatProvider {
	abstract readonly info: ProviderInfo;

	/**
	 * Whether to ask a streamed reply to end with its token counts (`stream_options.
	 * include_usage`), which is what feeds the Usage view. A backend that refuses the field is
	 * asked again without it, and not asked for it again this session (see {@link postChat}).
	 */
	protected streamsUsage(): boolean {
		return true;
	}

	/** Extra request body fields (e.g. sampling defaults). Overridable by subclasses. */
	protected extraBody(): Record<string, unknown> {
		return {};
	}

	/**
	 * {@link extraBody} for one request, minus any sampling override the model does not take.
	 *
	 * Several families fix their sampling or require the default, whatever gateway serves
	 * them: Kimi K2.5 and later reject any `temperature` outright (HTTP 400, "only 1 is
	 * allowed") — which made every request to the Kimi provider's own suggested models fail —
	 * OpenAI's reasoning models reject non-default sampling, and Gemini 3 and gpt-oss are
	 * documented to degrade, looping included, below their default temperature. A provider's
	 * sampling default is a preference; this is the model's own constraint, so it wins.
	 */
	private requestExtras(model: string): Record<string, unknown> {
		const extra = { ...this.extraBody() };
		if (takesDefaultSamplingOnly(model)) {
			delete extra.temperature;
			delete extra.top_p;
			delete extra.top_k;
		}
		return extra;
	}

	/** Extra request headers (e.g. OpenRouter's app attribution). Overridable by subclasses. */
	protected extraHeaders(): Record<string, string> {
		return {};
	}

	/**
	 * Whether `model` needs EXPLICIT `cache_control` breakpoints to have its prompt prefix
	 * cached. False for backends that cache automatically (OpenAI) and for those that don't
	 * cache at all; true only where the gateway forwards breakpoints to an upstream that
	 * requires them — Anthropic and Gemini models behind OpenRouter, notably.
	 */
	protected wantsCacheBreakpoints(_model: string): boolean {
		return false;
	}

	/**
	 * Whether the backend accepts an assistant history turn that carries BOTH `content`
	 * and `tool_calls`. OpenAI does; some gateways (notably NVIDIA) reject the combination
	 * with HTTP 400 ("Assistant message must have either content or tool_calls, but not
	 * both"). Those override this to false, and the narration is split into its own
	 * assistant turn ahead of the tool calls rather than thrown away — see
	 * {@link NarrationMode}.
	 */
	protected allowsContentWithToolCalls(): boolean {
		return true;
	}

	/**
	 * Rewrites a tool-call id on its way to the wire, applied to the assistant turn's
	 * `tool_calls[].id` and the matching `tool` turn's `tool_call_id` from one place so the
	 * two can never disagree.
	 *
	 * Keyed off the *model* by default rather than the provider, because the constraint that
	 * forces this — Mistral's `^[a-zA-Z0-9]{9}$` — follows the Mistral family across every
	 * gateway that serves it (OpenRouter, NVIDIA, Cloudflare, a `custom` endpoint), not just
	 * Mistral's own API. See {@link normalizeToolCallId}.
	 */
	protected toolCallId(id: string, model: string): string {
		return normalizeToolCallId(id, model);
	}

	/**
	 * Set once a backend has rejected the split narration turn, so the rest of the session
	 * drops narration instead of re-failing every request. Per-instance because providers
	 * are long-lived singletons in the registry — one probe per session, not per call.
	 */
	private narrationSplitRejected = false;

	/** How an assistant turn carrying both narration and tool calls is serialized. */
	private narrationMode(): NarrationMode {
		if (this.allowsContentWithToolCalls()) {
			return 'inline';
		}
		return this.narrationSplitRejected ? 'drop' : 'split';
	}

	/** What each model behind each address turned out not to take, learned from its refusals. */
	private readonly limits = new Map<string, WireLimits>();

	/**
	 * How this backend wants a turn's reasoning back, or undefined when it does not. By default
	 * the model decides (see {@link REPLAYS_REASONING}), whichever gateway serves it.
	 */
	protected reasoningForm(model: string): ReasoningForm | undefined {
		return REPLAYS_REASONING.test(model) ? 'reasoning_content' : undefined;
	}

	/** Extra fields of one replayed tool call, such as Gemini's thought signature. `index` is its place in the turn. */
	protected toolCallExtra(_call: ToolCall, _index: number, _model: string): Record<string, unknown> {
		return {};
	}

	/** The efforts `model` takes; none unless a subclass knows them. See {@link ChatProvider.effortLevels}. */
	effortLevels(_model: string, _entry?: ModelEntry): ReasoningEffort[] {
		return [];
	}

	/** The body fields that ask for `effort`. */
	protected effortBody(effort: ReasoningEffort): Record<string, unknown> {
		return { reasoning_effort: effort };
	}

	replaysReasoning(model: string): boolean {
		const learned = [...this.limits].filter(([key]) => key.endsWith(`\n${model}`)).map(([, limits]) => limits.reasoning);
		return !learned.includes('off') && (this.reasoningForm(model) !== undefined || learned.includes('pad'));
	}

	/**
	 * Sends one chat request, and sends it again without the part the backend refused.
	 *
	 * Every optional part (a split narration turn, replayed reasoning, an effort, the usage
	 * request) is worth having, and whether a given gateway takes it can only be learned from the
	 * gateway. So a 400 that names one drops that one, for this model and address, for the rest of
	 * the session. Splitting narration is the better history by a wide margin, for example:
	 * without it the model re-derives its plan every step and re-reads files it already read.
	 */
	private async postChat(request: ChatRequest | AgentRequest, opts: ApiFetchOptions, tools?: AgentRequest['tools']): Promise<Response> {
		const url = this.url(request.baseUrl, '/chat/completions');
		const headers = { ...this.authHeaders(request.apiKey), 'Accept': 'text/event-stream' };
		const key = `${request.baseUrl}\n${request.model}`;
		const limits = this.limits.get(key) ?? {};
		this.limits.set(key, limits);
		const wanted = clampEffort(this.effortLevels(request.model), request.effort);
		for (let attempt = 0; ; attempt++) {
			const narration = this.narrationMode();
			const form = this.reasoningForm(request.model) ?? (limits.reasoning === 'pad' ? 'reasoning_content' : undefined);
			const effort = limits.effort === false ? undefined : wanted;
			const usage = limits.usage !== false && this.streamsUsage();
			const messages = serializeMessages(request.messages, {
				narration, provider: this.info.id, model: request.model,
				reasoning: limits.reasoning === 'off' ? undefined : form,
				padReasoning: limits.reasoning === 'pad',
				toolCallId: id => this.toolCallId(id, request.model),
				toolCallExtra: (call, index) => this.toolCallExtra(call, index, request.model),
			}, this.wantsCacheBreakpoints(request.model));
			const response = await apiFetch(url, {
				method: 'POST', headers, body: JSON.stringify({
					model: request.model,
					messages,
					[this.tokenLimitField(request.model)]: request.maxTokens,
					...(tools ? {
						tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
						tool_choice: 'auto',
					} : {}),
					stream: true,
					...(usage ? { stream_options: { include_usage: true } } : {}),
					...(effort ? this.effortBody(effort) : {}),
					...this.requestExtras(request.model),
				}),
			}, request.signal, opts);
			if (response.ok || attempt >= 4 || (response.status !== 400 && response.status !== 422)) {
				return response;
			}
			// Cloned, not consumed: a 400 about anything else has to reach the caller with its
			// body intact so `httpError` can quote what the backend actually said.
			const text = await response.clone().text().catch(() => '');
			if (/reasoning[_ ]content/i.test(text) && REASONING_MISSING.test(text) && limits.reasoning === undefined) {
				limits.reasoning = 'pad';
			} else if (/reasoning[_ ](?:content|details)|think_?chunk/i.test(text) && form && limits.reasoning !== 'off') {
				limits.reasoning = 'off';
			} else if (effort && /effort|reasoning|thinking/i.test(text)) {
				limits.effort = false;
				request.onNotice?.(`${request.model} does not take a reasoning effort here, so its own default is used.`);
			} else if (usage && /stream_options|include_usage/i.test(text)) {
				limits.usage = false;
			} else if (narration === 'split' && response.status === 400 && MESSAGE_SHAPE_REJECTION.test(text)) {
				this.narrationSplitRejected = true;
			} else {
				return response;
			}
			// The refused response is abandoned here, and an unread body holds its socket open.
			await response.body?.cancel().catch(() => { /* already closed */ });
		}
	}

	protected url(baseUrl: string, path: string): string {
		return `${baseUrl.replace(/\/+$/, '')}${path}`;
	}

	protected authHeaders(apiKey: string): Record<string, string> {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		// Keyless local endpoints (Ollama, LM Studio, …) don't want an Authorization
		// header at all; providers that require a key are gated before reaching here.
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		return { ...headers, ...this.extraHeaders() };
	}

	/**
	 * Fetch options for a streaming POST, augmented with an `onRetry` hook that reports a
	 * short, transient notice (rate limit / slow start) so an auto-retry doesn't look like
	 * a silent hang. 429 gets its own patient budget inside {@link apiFetch}.
	 */
	private streamFetchOpts(model: string, apiKey: string, onNotice?: (text: string) => void): ApiFetchOptions {
		return {
			...STREAM_FETCH_OPTS,
			onRetry: (info: RetryInfo) => onNotice?.(retryNotice(this.info.label, info)),
			...this.rateLimits.fetchOpts(model, apiKey),
		};
	}

	/**
	 * Fetch options for a `streamChat` request, branching on {@link ChatRequest.isCompletion}.
	 *
	 * A completion request must apply the same tight budget {@link completeFim} already uses
	 * — {@link COMPLETION_FETCH_OPTS} plus never-pace rate-limit recording — rather than
	 * inheriting the normal chat transport's 150s timeout, extra retry and `pace` hook (which
	 * can sleep up to 30s waiting out a rate-limit window). Without this branch the
	 * chat-fallback path taken by every provider without a real FIM endpoint would silently
	 * violate the completions non-interference contract one layer below where
	 * `test-completion-isolation.mjs`'s scan of `src/completions/` can see it.
	 */
	private effectiveFetchOpts(request: ChatRequest): ApiFetchOptions {
		return request.isCompletion
			? { ...COMPLETION_FETCH_OPTS, ...this.rateLimits.noteOnlyOpts(request.model) }
			: this.streamFetchOpts(request.model, request.apiKey, request.onNotice);
	}

	/**
	 * What this backend has said about its own token allowances, per model.
	 *
	 * Held on the provider because providers are long-lived singletons in the registry, so
	 * one run's reading is available to the next — the allowance belongs to the account and
	 * the model, not to a conversation.
	 */
	protected readonly rateLimits = new RateLimitTracker();

	rateLimit(model: string): RateLimitSnapshot | undefined {
		return this.rateLimits.get(model);
	}

	/**
	 * Which field caps the reply for this model. OpenAI's reasoning models (o-series,
	 * gpt-5 and later) reject the legacy `max_tokens` outright with HTTP 400.
	 */
	protected tokenLimitField(model: string): string {
		return /^(o[1-9]|gpt-(?:[5-9]|\d\d))/i.test(model) ? 'max_completion_tokens' : 'max_tokens';
	}

	/**
	 * Where this backend serves fill-in-the-middle. The OpenAI-compatible default is the
	 * legacy `/completions` endpoint, which takes a `suffix` alongside `prompt` — that is
	 * what Ollama, LM Studio and vLLM all expose, so the local runners come free with this.
	 */
	protected fimUrl(baseUrl: string): string {
		return this.url(baseUrl, '/completions');
	}

	/** The request body for {@link fimUrl}. Non-streaming: a 96-token reply is one chunk. */
	protected fimBody(request: FimRequest): string {
		return JSON.stringify({
			model: request.model,
			prompt: request.prefix,
			suffix: request.suffix,
			max_tokens: request.maxTokens,
			// Near-greedy. A completion is a prediction of what the user was about to type,
			// not a creative act; sampling variance here reads to the user as flakiness.
			temperature: 0.1,
			stream: false,
			stop: request.stop,
		});
	}

	/**
	 * Complete between prefix and suffix using this backend's FIM endpoint.
	 *
	 * Uses {@link COMPLETION_FETCH_OPTS} rather than the streaming options, and
	 * `noteOnlyOpts` rather than `fetchOpts` — a completion records what the headers say but
	 * never sleeps waiting for a window, because by the time the window refills the cursor
	 * has moved. See the non-interference contract in the design spec.
	 */
	async completeFim(request: FimRequest): Promise<string> {
		if (!modelSupportsFim(this.info, request.model)) {
			throw new Error(`${this.info.label} has no FIM endpoint for ${request.model}`);
		}
		const response = await apiFetch(
			this.fimUrl(request.baseUrl),
			{ method: 'POST', headers: this.authHeaders(request.apiKey), body: this.fimBody(request) },
			request.signal,
			{ ...COMPLETION_FETCH_OPTS, ...this.rateLimits.noteOnlyOpts(request.model) },
		);
		if (!response.ok) {
			throw await httpError(this.info.label, response);
		}
		const json = await response.json() as { choices?: { text?: string; message?: { content?: string } }[] };
		const choice = json.choices?.[0];
		return choice?.text ?? choice?.message?.content ?? '';
	}

	async streamChat(request: ChatRequest): Promise<StreamChatResult> {
		const stream = await this.readReply(request, await this.postChat(request, this.effectiveFetchOpts(request)), request.onToken);
		return { truncated: stream.finishReason === 'length', finishReason: stream.finishReason };
	}

	/** Streams a reply into a {@link ReplyStream}, and records the tokens it used even when it was cut off. */
	private async readReply(request: ChatRequest | AgentRequest, response: Response, onToken: (delta: string) => void): Promise<ReplyStream> {
		if (!response.ok) {
			throw await httpError(this.info.label, response);
		}
		const stream = new ReplyStream(this.info.label, onToken);
		try {
			await readSSE(response, data => {
				// Only the parse is guarded: an in-band error must reach the caller, not pass for a
				// malformed chunk and leave an empty reply.
				let json: unknown;
				try {
					json = JSON.parse(data);
				} catch {
					return;
				}
				stream.handle(json);
			}, request.signal, { label: this.info.label, sawTerminal: () => stream.finishReason !== undefined });
		} finally {
			// Closed even on a failure, or the thinking parser holds everything after it open.
			stream.close();
			reportUsage(this.info.id, request.model, stream.usage);
		}
		return stream;
	}

	async listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		const response = await apiFetch(this.url(baseUrl, '/models'), {
			method: 'GET',
			headers: this.authHeaders(apiKey),
		}, signal);
		if (!response.ok) {
			throw await httpError(this.info.label, response);
		}
		const json = await response.json();
		// `{data: [...]}` is the standard; a few gateways answer with the bare list.
		const list: unknown[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
		const entries = list.map(modelEntryFrom).filter((e): e is ModelEntry => !!e);
		return chatModelsOnly(entries.sort((a, b) => a.id.localeCompare(b.id)));
	}

	async runAgentStep(request: AgentRequest): Promise<AgentStep> {
		const response = await this.postChat(request, this.streamFetchOpts(request.model, request.apiKey, request.onNotice), request.tools);
		const stream = await this.readReply(request, response, delta => request.onToken?.(delta));
		const toolCalls = stream.toolCalls();
		const reasoning = stream.replay(this.info.id, request.model);
		return {
			// A reasoning model that produced no answer and no tool calls would otherwise
			// yield an empty step; fall back to its reasoning so the agent loop can react.
			content: stream.content || (toolCalls.length ? '' : stream.reasoning),
			toolCalls,
			truncated: stream.finishReason === 'length',
			finishReason: stream.finishReason,
			...(reasoning ? { reasoning } : {}),
		};
	}
}

/** A positive number from the first of `keys` that `source` states, or undefined. */
function numberOf(source: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const value = source?.[key];
		if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
			return value;
		}
	}
	return undefined;
}

/**
 * One record of a `/models` list, with whatever the vendor says about the model. Each spells it
 * its own way: Groq `context_window` and `max_completion_tokens`, Mistral `max_context_length`
 * and `capabilities`, Moonshot `context_length` and `supports_image_in`, vLLM `max_model_len`.
 * What is not stated stays undefined, and the name patterns decide.
 */
export function modelEntryFrom(raw: unknown): ModelEntry | undefined {
	const m = raw as Record<string, unknown> | null;
	if (!m || typeof m.id !== 'string' || !m.id || m.active === false) {
		return undefined;
	}
	const caps = (m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities) ? m.capabilities : {}) as Record<string, unknown>;
	const supports = (caps.supports && typeof caps.supports === 'object' ? caps.supports : {}) as Record<string, unknown>;
	const limits = (caps.limits && typeof caps.limits === 'object' ? caps.limits : {}) as Record<string, unknown>;
	if (caps.completion_chat === false) {
		return undefined;
	}
	const flag = (...values: unknown[]) => values.find((v): v is boolean => typeof v === 'boolean');
	const entry: { -readonly [K in keyof ModelEntry]: ModelEntry[K] } = { id: m.id };
	const contextLength = numberOf(m, 'context_length', 'context_window', 'max_context_length', 'max_model_len') ?? numberOf(limits, 'max_context_window_tokens');
	const maxOutput = numberOf(m, 'max_completion_tokens', 'max_output_tokens') ?? numberOf(limits, 'max_output_tokens');
	const toolCapable = flag(caps.function_calling, caps.tool_calling, supports.tool_calls);
	const visionCapable = flag(caps.vision, supports.vision, m.supports_image_in);
	const created = numberOf(m, 'created');
	if (contextLength) { entry.contextLength = contextLength; }
	if (maxOutput) { entry.maxOutput = maxOutput; }
	if (toolCapable !== undefined) { entry.toolCapable = toolCapable; }
	if (visionCapable !== undefined) { entry.visionCapable = visionCapable; }
	if (created) { entry.created = created; }
	return entry;
}

/** One tool call as it arrives, piece by piece. */
interface StreamedCall {
	id?: string;
	name?: string;
	args: string;
	signature?: string;
}

/**
 * Accumulates one streamed Chat Completions reply: the answer, the tool calls, and the reasoning,
 * which is also streamed to `onToken` between the transcript's thinking marks. Reasoning models
 * send their chain of thought long before any answer; dropping it made them look dead for minutes.
 */
class ReplyStream {
	content = '';
	reasoning = '';
	finishReason: FinishReason | undefined;
	usage: TokenUsage | undefined;
	private cutShort = false;
	private thinkingOpen = false;
	/** OpenRouter's structured reasoning blocks, joined. */
	private readonly details: Record<string, unknown>[] = [];
	private readonly calls = new Map<number, StreamedCall>();
	/** The slot each wire index currently feeds; see {@link callAt}. */
	private readonly slots = new Map<number, number>();

	constructor(private readonly label: string, private readonly onToken: (delta: string) => void) { }

	/** Feeds one parsed event, or a whole reply from a server that did not stream. */
	handle(json: any): void {
		throwStreamError(this.label, json);
		this.usage = usageFromOpenAI(json) ?? this.usage;
		const choice = json?.choices?.[0];
		const raw = choice?.finish_reason;
		if (raw) {
			if (isFailedFinish(raw)) {
				throw streamError(this.label, 'the provider broke off this reply with an error.', 'network_error');
			}
			this.finishReason = normalizeFinishReason(raw);
			this.cutShort = mayBeCutShort(raw);
		}
		const delta = choice?.delta ?? choice?.message;
		if (!delta) {
			return;
		}
		this.think(reasoningDelta(delta));
		for (const detail of Array.isArray(delta.reasoning_details) ? delta.reasoning_details : []) {
			this.addDetail(detail);
		}
		if (typeof delta.content === 'string') {
			this.say(delta.content);
		} else if (Array.isArray(delta.content)) {
			// Mistral's reasoning models send content as parts: thinking chunks, then text.
			for (const part of delta.content) {
				if (part?.type === 'thinking') {
					this.think(Array.isArray(part.thinking) ? part.thinking.map((t: any) => typeof t?.text === 'string' ? t.text : '').join('') : typeof part.thinking === 'string' ? part.thinking : '');
				} else if (typeof part?.text === 'string') {
					this.say(part.text);
				}
			}
		}
		(delta.tool_calls ?? []).forEach((tc: any, position: number) => {
			const call = this.callAt(typeof tc.index === 'number' ? tc.index : position, tc.id);
			if (tc.id) { call.id = tc.id; }
			if (tc.function?.name) { call.name = tc.function.name; }
			if (typeof tc.function?.arguments === 'string') { call.args += tc.function.arguments; }
			const signature = tc.extra_content?.google?.thought_signature;
			if (typeof signature === 'string' && signature) { call.signature = signature; }
		});
	}

	/**
	 * The call a fragment belongs to. Fragments are keyed by `index`, but several gateways
	 * (Gemini's compatibility endpoint, some proxies) send every parallel call as index 0 and tell
	 * them apart only by id. Merged by index alone, their names overwrite each other and their
	 * arguments concatenate into one unparseable call. A different id on an occupied slot is
	 * therefore a new call, and later fragments of that index without an id follow it there.
	 */
	private callAt(index: number, id: string | undefined): StreamedCall {
		let slot = this.slots.get(index) ?? index;
		const existing = this.calls.get(slot);
		if (id && existing?.id && existing.id !== id) {
			const known = [...this.calls.entries()].find(([, c]) => c.id === id);
			slot = known ? known[0] : Math.max(...this.calls.keys()) + 1;
			this.slots.set(index, slot);
		}
		let call = this.calls.get(slot);
		if (!call) {
			call = { args: '' };
			this.calls.set(slot, call);
		}
		return call;
	}

	/** Joins OpenRouter's reasoning fragments: text of one block continues it, anything else is a new block. */
	private addDetail(detail: unknown): void {
		if (!detail || typeof detail !== 'object') {
			return;
		}
		const next = detail as Record<string, unknown>;
		const last = this.details[this.details.length - 1];
		if (last && last.type === next.type && last.index === next.index && next.type !== 'reasoning.encrypted') {
			for (const [key, value] of Object.entries(next)) {
				last[key] = (key === 'text' || key === 'summary') && typeof value === 'string' && typeof last[key] === 'string' ? last[key] + value : value ?? last[key];
			}
		} else {
			this.details.push({ ...next });
		}
	}

	private think(text: string): void {
		if (!text) {
			return;
		}
		if (!this.thinkingOpen) {
			this.onToken(OPEN_MARK);
			this.thinkingOpen = true;
		}
		this.reasoning += text;
		this.onToken(text);
	}

	private say(text: string): void {
		if (!text) {
			return;
		}
		this.close();
		this.content += text;
		this.onToken(text);
	}

	/** Closes a reasoning section the reply ended inside, or moved on from. */
	close(): void {
		if (this.thinkingOpen) {
			this.onToken(CLOSE_MARK);
			this.thinkingOpen = false;
		}
	}

	/** The finished calls, in order. Arguments of a reply that may have been cut short are never completed by guesswork. */
	toolCalls(): ToolCall[] {
		return [...this.calls.entries()]
			.sort((a, b) => a[0] - b[0])
			.map(([index, c]) => ({
				id: c.id ?? `call_${index}`, name: c.name ?? 'unknown', args: parseToolArgs(c.args, this.cutShort),
				...(c.signature ? { signature: c.signature } : {}),
			}));
	}

	/** This reply's reasoning, to go back with it on later steps. */
	replay(provider: string, model: string): ReasoningReplay | undefined {
		return this.reasoning || this.details.length
			? { provider, model, ...(this.reasoning ? { text: this.reasoning } : {}), ...(this.details.length ? { details: this.details } : {}) }
			: undefined;
	}
}

/**
 * Raises a backend's in-band stream error, which arrives on an HTTP **200**.
 *
 * Several OpenAI-compatible backends (NVIDIA NIM and other vLLM-based gateways in
 * particular) answer a failure by opening the stream normally and then sending the error as
 * an SSE event. Every such event was silently skipped here — it matches no `choices` shape —
 * so the request completed with no content at all, and the agent loop reported "the model
 * returned an empty reply" four times before giving up. The reason the provider gave was
 * sitting in the stream the whole time. The Anthropic client has always raised these; this
 * is the same rule for every other backend.
 */
function throwStreamError(label: string, json: unknown): void {
	if (!json || typeof json !== 'object') {
		return;
	}
	const payload = json as { error?: unknown; object?: unknown; message?: unknown };
	const error = payload.error;
	const message = typeof error === 'string'
		? error
		: typeof (error as { message?: unknown })?.message === 'string'
			? (error as { message: string }).message
			// vLLM-style: `{ object: 'error', message: '...' }` with no nested error object.
			: payload.object === 'error' && typeof payload.message === 'string' ? payload.message : undefined;
	// `"error": null` rides along on every chunk of some gateways; only a real value is an error.
	if ((error !== undefined && error !== null && error !== false && error !== '') || payload.object === 'error') {
		const nested = (error && typeof error === 'object' ? error : payload) as { code?: unknown; type?: unknown };
		const code = [nested.type, nested.code].find((v): v is string => typeof v === 'string' && !!v && v !== 'error')
			// Gateways put the upstream's HTTP status here.
			?? (typeof nested.code === 'number' && nested.code >= 500 ? 'server_error' : nested.code === 429 ? 'rate_limit_exceeded' : undefined);
		throw streamError(label, message || 'the provider reported an error mid-stream.', code);
	}
}

/**
 * The chain-of-thought fragment in one streamed delta, whatever the backend calls it.
 *
 * There is no standard here and the difference is not cosmetic: DeepSeek-style backends
 * send `reasoning_content`, while **Groq and OpenRouter send `reasoning`** — and a
 * reasoning model that spends a whole turn thinking (gpt-oss, Nemotron, GLM) returns no
 * `content` and no tool calls on that turn. Reading only one spelling made those turns
 * arrive as *empty* replies, so the agent loop nudged, got another one, and after four
 * gave up on a run the model was in the middle of doing correctly.
 *
 * Some gateways wrap it in an object rather than sending a bare string, so both shapes
 * are accepted; anything else is ignored rather than stringified into the transcript.
 */
function reasoningDelta(delta: Record<string, unknown> | undefined): string {
	for (const key of ['reasoning_content', 'reasoning']) {
		const value = delta?.[key];
		if (typeof value === 'string' && value) {
			return value;
		}
		if (value && typeof value === 'object') {
			const nested = (value as { content?: unknown; text?: unknown }).content
				?? (value as { text?: unknown }).text;
			if (typeof nested === 'string' && nested) {
				return nested;
			}
		}
	}
	return '';
}

/** How a conversation is put on the wire for one request. */
interface WireOptions {
	readonly narration: NarrationMode;
	readonly provider: string;
	readonly model: string;
	/** The form replayed reasoning takes; undefined sends none. */
	readonly reasoning: ReasoningForm | undefined;
	/** Also mark every assistant turn whose reasoning is not known; see {@link reasoningFields}. */
	readonly padReasoning: boolean;
	readonly toolCallId: (id: string) => string;
	readonly toolCallExtra: (call: ToolCall, index: number) => Record<string, unknown>;
}

/** Serializes the conversation into the OpenAI Chat Completions wire format. */
function serializeMessages(messages: ChatMessage[], wire: WireOptions, breakpoints = false): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const m of messages) {
		// `split` puts the narration in its own turn ahead of the tool calls. The model's
		// account of what it was doing is the most valuable thing in an agent transcript —
		// without it every step starts from the tool log alone.
		if (wire.narration === 'split' && m.role === 'assistant' && m.toolCalls?.length && m.content.trim()) {
			out.push({ role: 'assistant', content: m.content });
		}
		out.push(serializeMessage(m, wire));
	}
	return breakpoints ? withCacheBreakpoints(out) : out;
}

/**
 * Marks cache breakpoints, in the OpenAI-shaped form gateways forward to Anthropic/Gemini
 * (`content` becomes an array of parts, the marked part carries `cache_control`).
 *
 * Three, in the same places the native Anthropic client puts them: one fixes the system
 * prompt and tools, which never change during a run; one ends the history before the newest
 * user message, so the next message finds the whole chat in the cache although the turn that
 * describes the project's state has changed; the last moves to the end of the conversation each
 * step, so the cache extends to cover everything the previous step had. Without these an agent
 * run against `anthropic/claude-*` through a gateway re-reads the entire conversation at full
 * price on every step.
 */
function withCacheBreakpoints(messages: Record<string, unknown>[]): Record<string, unknown>[] {
	const mark = (index: number) => {
		const message = messages[index];
		const text = message.content;
		if (typeof text !== 'string' || !text) {
			return false;
		}
		messages[index] = { ...message, content: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] };
		return true;
	};
	/** Marks the last markable turn at or before `from`: many turns carry no plain string content. */
	const markUpTo = (from: number, stop: number) => {
		for (let i = from; i > stop && !mark(i); i--) { /* keep looking */ }
	};
	const system = messages.findIndex(m => m.role === 'system');
	if (system >= 0) {
		mark(system);
	}
	let newest = messages.length - 1;
	while (newest > system && messages[newest].role !== 'user') { newest--; }
	while (newest > system && messages[newest].role === 'user') { newest--; }
	markUpTo(messages.length - 1, Math.max(system, newest));
	markUpTo(newest, system);
	return messages;
}

/**
 * The fields that hand a turn's reasoning back. Only to the model that wrote it: another one
 * would read it as noise or refuse it. A tool-call turn whose reasoning is not known (it came
 * from another model, or was compacted) carries a blank instead, since the models that check
 * refuse the request when the field is absent.
 */
function reasoningFields(m: ChatMessage, wire: WireOptions): Record<string, unknown> {
	const own = m.reasoning?.provider === wire.provider && m.reasoning.model === wire.model ? m.reasoning : undefined;
	switch (wire.reasoning) {
		case 'reasoning_content':
			return own?.text ? { reasoning_content: own.text } : m.toolCalls?.length || wire.padReasoning ? { reasoning_content: ' ' } : {};
		case 'reasoning_details':
			return own?.details ? { reasoning_details: own.details } : own?.text ? { reasoning: own.text } : {};
		default:
			return {};
	}
}

/** Serializes an internal message into the OpenAI Chat Completions wire format. */
function serializeMessage(m: ChatMessage, wire: WireOptions): Record<string, unknown> {
	if (m.role === 'assistant') {
		const text = m.toolCalls?.length ? (wire.narration === 'inline' ? m.content || null : null) : m.content;
		const thought = wire.reasoning === 'thinking_chunks' && m.reasoning?.provider === wire.provider && m.reasoning.model === wire.model ? m.reasoning.text : undefined;
		const content = thought
			? [{ type: 'thinking', thinking: [{ type: 'text', text: thought }] }, ...(text ? [{ type: 'text', text }] : [])]
			: text;
		return {
			role: 'assistant',
			content,
			...reasoningFields(m, wire),
			...(m.toolCalls?.length ? {
				tool_calls: m.toolCalls.map((tc, index) => ({
					id: wire.toolCallId(tc.id),
					type: 'function',
					function: { name: tc.name, arguments: JSON.stringify(tc.args) },
					...wire.toolCallExtra(tc, index),
				})),
			} : {}),
		};
	}
	if (m.role === 'tool') {
		// Left undefined (and so omitted by JSON.stringify) when the turn carries no id, as
		// before — rewriting an absent id into an empty string would be a new, invalid field.
		const id = m.toolCallId === undefined ? undefined : wire.toolCallId(m.toolCallId);
		return { role: 'tool', tool_call_id: id, content: m.content };
	}
	if (m.images?.length) {
		const parts: Record<string, unknown>[] = [];
		if (m.content) {
			parts.push({ type: 'text', text: m.content });
		}
		for (const img of m.images) {
			parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
		}
		return { role: m.role, content: parts };
	}
	return { role: m.role, content: m.content };
}
