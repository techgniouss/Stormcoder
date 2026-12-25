/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import { estimateTokens } from '../agent/context';
import { CLOSE_MARK, OPEN_MARK } from '../persona/thinking';
import { MALFORMED_ARGS } from '../providers/toolCalls';
import { AgentStep, ChatImage, ChatMessage, FinishReason, ToolCall, ToolSpec } from '../providers/types';
import { FAST_ALIAS, MAIN_ALIAS } from './modelMap';

/**
 * Anthropic Messages API wire shapes, and the pure functions that translate them to and from
 * Stormcoder's provider types. Only the translated path of the gateway uses the translators; the
 * pass-through path forwards bytes and reads at most `model` and `stream` (see `gateway.ts`).
 *
 * The request types are deliberately loose (`[key: string]: unknown`): Anthropic adds fields and
 * block types regularly, and an unknown one must be ignored, never rejected.
 */

/** A content block of any type. Known types are narrowed below; unknown ones pass through as data. */
export interface AnthropicBlock {
	readonly type: string;
	readonly [key: string]: unknown;
}

/**
 * One message in a request. Current harnesses also put `system` entries between the turns: the
 * environment, the agent types, reminders.
 */
export interface AnthropicMessage {
	readonly role: 'user' | 'assistant' | 'system';
	readonly content: string | readonly AnthropicBlock[];
}

/** One tool definition. Hosted server tools have a `type` such as `web_search_20250305` and no schema. */
export interface AnthropicTool {
	readonly name: string;
	readonly description?: string;
	readonly input_schema?: Record<string, unknown>;
	readonly type?: string;
	readonly [key: string]: unknown;
}

/** The subset of a Messages request the gateway reads. */
export interface AnthropicRequest {
	readonly model: string;
	readonly max_tokens?: number;
	readonly system?: string | readonly AnthropicBlock[];
	readonly messages: readonly AnthropicMessage[];
	readonly tools?: readonly AnthropicTool[];
	readonly tool_choice?: { readonly type: string; readonly name?: string };
	readonly stream?: boolean;
	readonly [key: string]: unknown;
}

/** What {@link toInternal} produced, and what it had to leave out. */
export interface InternalRequest {
	readonly messages: ChatMessage[];
	readonly tools: ToolSpec[];
	/** Human-readable notes about content that could not be carried over (hosted tools, URL images, ...). */
	readonly dropped: string[];
	/** Maps tool names to ones every provider accepts and back (see {@link ToolNames}). */
	readonly names: ToolNames;
}

/**
 * Tool names every provider API accepts: `^[a-zA-Z0-9_-]{1,64}$`. The harness names an MCP tool
 * `mcp__<server>__<tool>`, which is easily longer than 64 characters or carries a dot, and one
 * refused name fails the whole request, not just that tool. A name that does not fit is replaced by a
 * stable shortened one (a hash keeps two long names apart) and mapped back before the harness sees
 * the model's call. Names that already fit are never touched.
 */
export class ToolNames {
	private readonly toWire = new Map<string, string>();
	private readonly toOriginal = new Map<string, string>();

	/** The name to send a provider for `name`. */
	wire(name: string): string {
		const known = this.toWire.get(name);
		if (known !== undefined) {
			return known;
		}
		let wire = name;
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
			const digest = createHash('sha256').update(name).digest('hex').slice(0, 8);
			const clean = name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64 - 9) || 'tool';
			wire = `${clean}_${digest}`;
		}
		this.toWire.set(name, wire);
		this.toOriginal.set(wire, name);
		return wire;
	}

	/** The harness's name for a name the model used, which is the same one when nothing was renamed. */
	original(wire: string): string {
		return this.toOriginal.get(wire) ?? wire;
	}
}

/** Options for {@link toInternal}. */
export interface ToInternalOptions {
	/** Whether the target model accepts images. When false an image is dropped and noted. */
	readonly allowImages: boolean;
	/**
	 * The model that really serves the request. The harness tells the model which one it is by the alias
	 * it was given; with this set, that sentence names the real one instead.
	 */
	readonly model?: string;
	/** The continuation token a call carried when the provider made it, which the harness's wire cannot hold. */
	readonly signatureOf?: (callId: string) => string | undefined;
}

/** What one image is counted as. The harness has already shrunk it; providers bill pixels, not encoded bytes. */
const IMAGE_TOKENS = 1_600;

/** The harness's own bookkeeping line for Anthropic's billing. It changes with every chat's first message. */
const BILLING_HEADER = 'x-anthropic-billing-header:';

/** A tool the harness lists only to keep an Anthropic-side feature switched on; its own text says never to call it. */
const PLACEHOLDER_TOOL = 'DeferredToolPlaceholder';

/**
 * Folds the harness's `system` entries into the user turn next to them, as `<system-reminder>` text
 * placed ahead of the user's own words. A translated model otherwise reads them as something the user
 * said last (the request is no longer last), and some backends refuse a late system message. The same
 * entry arrives as blocks in one request and as a string in the next, so both forms give the same
 * result: a changed prefix would cost the provider's prompt cache.
 */
function foldSystemMessages(messages: readonly AnthropicMessage[]): AnthropicMessage[] {
	const out: { role: 'user' | 'assistant'; content: string | readonly AnthropicBlock[]; reminders: number }[] = [];
	let held: AnthropicBlock[] = [];
	for (const message of messages) {
		if (message.role !== 'system') {
			const blocks = held.length ? [...held, ...blocksOf(message.content)] : message.content;
			if (held.length && message.role === 'assistant') {
				out.push({ role: 'user', content: held, reminders: held.length });
				out.push({ role: message.role, content: message.content, reminders: 0 });
			} else {
				out.push({ role: message.role, content: blocks, reminders: held.length });
			}
			held = [];
			continue;
		}
		const text = textOf(message.content).trim();
		if (!text) {
			continue;
		}
		const reminder: AnthropicBlock = { type: 'text', text: text.startsWith('<system-reminder>') ? text : `<system-reminder>\n${text}\n</system-reminder>` };
		const previous = out.at(-1);
		if (previous?.role !== 'user') {
			held.push(reminder);
			continue;
		}
		const content = [...blocksOf(previous.content)];
		// After the tool results (they answer the turn before) and any earlier reminder, ahead of the user's text.
		const results = content.filter(b => b.type === 'tool_result');
		const rest = content.filter(b => b.type !== 'tool_result');
		rest.splice(previous.reminders, 0, reminder);
		previous.content = [...results, ...rest];
		previous.reminders++;
	}
	if (held.length) {
		out.push({ role: 'user', content: held, reminders: held.length });
	}
	return out;
}

/** A message's content as blocks, whichever form it came in. */
function blocksOf(content: string | readonly AnthropicBlock[]): readonly AnthropicBlock[] {
	return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/** The harness's sentence telling the model which model it is, up to the alias it was given. */
const ALIAS_SENTENCE = new RegExp(`(powered by the model (?:named )?)(?:${MAIN_ALIAS}|${FAST_ALIAS})(?![\\w-])`, 'g');

/**
 * A request without the reasoning blocks that carry no signature, or the same request when it has none. A
 * chat that began on a translated model holds that model's reasoning in this form (see
 * {@link MessageStream.thinking}); after a switch to Claude, Anthropic's API would refuse the whole
 * conversation for it. Claude's own blocks are always signed and are never touched.
 */
export function withoutUnsignedThinking(request: AnthropicRequest): AnthropicRequest {
	const unsigned = (block: AnthropicBlock): boolean => block?.type === 'thinking' && !block.signature;
	if (!request.messages.some(m => Array.isArray(m?.content) && (m.content as AnthropicBlock[]).some(unsigned))) {
		return request;
	}
	const messages = request.messages.flatMap((m): AnthropicMessage[] => {
		if (!Array.isArray(m?.content)) {
			return [m];
		}
		const content = (m.content as AnthropicBlock[]).filter(block => !unsigned(block));
		return content.length ? [{ ...m, content }] : [];
	});
	return { ...request, messages };
}

/** Text of a block list: the `text` blocks joined, everything else ignored. */
function textOf(content: string | readonly AnthropicBlock[] | undefined): string {
	if (content === undefined) {
		return '';
	}
	if (typeof content === 'string') {
		return content;
	}
	return content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string).join('\n');
}

/** A base64 image block as a {@link ChatImage}, or undefined for a URL source or malformed block. */
function imageOf(block: AnthropicBlock): ChatImage | undefined {
	const source = block.source as { type?: string; media_type?: string; data?: string } | undefined;
	if (source?.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
		return { mimeType: source.media_type, data: source.data, estimatedTokens: IMAGE_TOKENS };
	}
	return undefined;
}

/**
 * Translates a Messages request into Stormcoder's provider types.
 *
 * Deterministic and order-preserving: the same request always yields the same messages in the same
 * order, which is what lets a provider with automatic prompt caching keep hitting its cache across
 * the harness's many near-identical requests.
 */
export function toInternal(request: AnthropicRequest, options: ToInternalOptions): InternalRequest {
	const dropped: string[] = [];
	const messages: ChatMessage[] = [];
	const names = new ToolNames();
	/** Names the model that really answers in the harness's own sentence about it. */
	const named = (text: string): string => (options.model ? text.replace(ALIAS_SENTENCE, `$1${options.model}`) : text);
	const system = named(textOf(typeof request.system === 'string' || !request.system
		? request.system
		// Left in, it would make the first bytes of every chat's prompt different, and no provider's cache would match.
		: request.system.filter(b => !(typeof b.text === 'string' && b.text.startsWith(BILLING_HEADER)))));
	if (system) {
		messages.push({ role: 'system', content: system });
	}
	for (const message of foldSystemMessages(request.messages)) {
		if (typeof message.content === 'string') {
			messages.push({ role: message.role, content: message.content });
			continue;
		}
		const images: ChatImage[] = [];
		const toolCalls: ToolCall[] = [];
		const toolResults: ChatMessage[] = [];
		const text: string[] = [];
		for (const block of message.content) {
			switch (block.type) {
				case 'text':
					if (typeof block.text === 'string') { text.push(block.text.startsWith('<system-reminder>') ? named(block.text) : block.text); }
					break;
				case 'image': {
					const image = imageOf(block);
					if (!image) {
						dropped.push('an image given by URL (only inline images are supported)');
					} else if (!options.allowImages) {
						dropped.push('an image (the selected model does not accept images)');
					} else {
						images.push(image);
					}
					break;
				}
				case 'tool_use': {
					const signature = options.signatureOf?.(String(block.id));
					toolCalls.push({
						id: String(block.id),
						...(signature ? { signature } : {}),
						name: names.wire(String(block.name)),
						args: (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>,
					});
					break;
				}
				case 'tool_result': {
					const inner = Array.isArray(block.content) ? block.content as AnthropicBlock[] : undefined;
					const resultImages: ChatImage[] = [];
					for (const part of (inner ?? []).filter(b => b.type === 'image')) {
						const image = imageOf(part);
						if (!image) {
							dropped.push('an image given by URL (only inline images are supported)');
						} else if (!options.allowImages) {
							dropped.push('an image (the selected model does not accept images)');
						} else {
							resultImages.push(image);
						}
					}
					// Anything else in a result (a PDF arrives as a `document`) cannot be carried over. The model is told,
					// or it would answer as if it had read what it never received.
					const lost = [...new Set((inner ?? []).filter(b => b.type !== 'text' && b.type !== 'image').map(b => b.type))];
					lost.forEach(type => dropped.push(`a "${type}" in a tool result`));
					const body = [
						typeof block.content === 'string' ? block.content : textOf(inner),
						...lost.map(type => `[This model cannot be shown this ${type}, so its content is missing here. Extract its text with a command, or say that you could not read it.]`),
					].filter(Boolean).join('\n');
					toolResults.push({
						role: 'tool',
						toolCallId: String(block.tool_use_id),
						content: block.is_error === true ? `Error: ${body}` : body,
						...(resultImages.length ? { images: resultImages } : {}),
					});
					break;
				}
				case 'thinking':
				case 'redacted_thinking':
					// Reasoning the translated upstream never produced: nothing to replay.
					break;
				default:
					dropped.push(`a "${block.type}" block`);
			}
		}
		if (message.role === 'assistant') {
			if (text.length || toolCalls.length) {
				messages.push({ role: 'assistant', content: text.join('\n'), ...(toolCalls.length ? { toolCalls } : {}) });
			}
			continue;
		}
		// Tool results must directly follow the assistant turn that called them, ahead of any new text.
		messages.push(...toolResults);
		if (text.length || images.length) {
			messages.push({ role: 'user', content: text.join('\n'), ...(images.length ? { images } : {}) });
		}
	}

	const tools: ToolSpec[] = [];
	for (const tool of request.tools ?? []) {
		if (tool.name === PLACEHOLDER_TOOL) {
			continue;
		}
		if (!tool.input_schema) {
			dropped.push(`the hosted tool "${tool.name}"`);
			continue;
		}
		tools.push({ name: names.wire(tool.name), description: tool.description ?? '', parameters: tool.input_schema });
	}
	return { messages, tools, dropped, names };
}

/** The Anthropic `stop_reason` for a provider's normalized finish reason. */
export function stopReasonFor(finish: FinishReason | undefined, hasToolCalls: boolean): 'end_turn' | 'max_tokens' | 'tool_use' | 'refusal' {
	if (hasToolCalls) {
		return 'tool_use';
	}
	switch (finish) {
		case 'length': return 'max_tokens';
		case 'tool_calls': return 'tool_use';
		case 'filtered':
		case 'refused': return 'refusal';
		default: return 'end_turn';
	}
}

/** Token counts reported to the engine, and whether they are estimates. */
export interface WireUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly estimated: boolean;
}

/** Estimated usage for a translated step: providers rarely report it through `runAgentStep`. */
export function estimateUsage(request: InternalRequest, step: Pick<AgentStep, 'content' | 'toolCalls'>): WireUsage {
	let input = 0;
	for (const m of request.messages) {
		input += estimateTokens(m.content) + 4;
		for (const image of m.images ?? []) {
			input += image.estimatedTokens ?? IMAGE_TOKENS;
		}
		for (const call of m.toolCalls ?? []) {
			input += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args));
		}
	}
	for (const tool of request.tools) {
		input += estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(JSON.stringify(tool.parameters));
	}
	let output = estimateTokens(step.content);
	for (const call of step.toolCalls) {
		output += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args));
	}
	return { inputTokens: input, outputTokens: output, estimated: true };
}

/** Estimated input tokens of a raw Messages request, for `count_tokens` and the window check. */
export function estimateRequestTokens(request: AnthropicRequest): number {
	const internal = toInternal(request, { allowImages: true });
	return estimateUsage(internal, { content: '', toolCalls: [] }).inputTokens;
}

/** The raw text of a call's arguments when they could not be parsed, else undefined. */
export function malformedArguments(call: ToolCall): string | undefined {
	const raw = call.args[MALFORMED_ARGS];
	return raw === undefined ? undefined : String(raw);
}

/**
 * A tool call as an Anthropic `tool_use` block. The block of a whole message must hold an object, so
 * unparseable arguments become an empty one there; a stream carries their text (see {@link MessageStream.toolUse}).
 */
export function toolUseBlock(call: ToolCall): { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } {
	return { type: 'tool_use', id: call.id, name: call.name, input: malformedArguments(call) === undefined ? call.args : {} };
}

/** A complete (non-streaming) Messages response for a translated step. */
export function buildMessage(id: string, model: string, step: AgentStep, usage: WireUsage): Record<string, unknown> {
	const content: unknown[] = [];
	if (step.content) {
		content.push({ type: 'text', text: step.content });
	}
	for (const call of step.toolCalls) {
		content.push(toolUseBlock(call));
	}
	return {
		id,
		type: 'message',
		role: 'assistant',
		model,
		content,
		stop_reason: stopReasonFor(step.finishReason, step.toolCalls.length > 0),
		stop_sequence: null,
		usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens },
	};
}

/**
 * Separates the reasoning a provider streams inline from the answer in a token stream.
 *
 * Providers with native reasoning bracket it with {@link OPEN_MARK} and {@link CLOSE_MARK} so
 * Stormcoder's own chat can fold it away, and each provider emits a mark as a token of its own
 * (`onToken(OPEN_MARK)`, reasoning deltas, `onToken(CLOSE_MARK)`). The Claude Code harness has no
 * such convention: sent through as text, the reasoning would show as the model's answer and be replayed
 * in every later request. It goes to the harness as a `thinking` block instead, which the chat folds away. A mark is recognised only as a whole token, never as a substring of one, so a
 * markdown rule (`---`) inside the reasoning cannot end it early. Reasoning that never closes is
 * dropped to the end of the stream. The one thing this cannot tell apart is a reasoning delta that is,
 * by itself and exactly, the closing mark; providers do not produce one.
 */
export class ThinkingFilter {
	private inside = false;

	/** Feeds one streamed delta; returns the part of it that is answer text. */
	push(delta: string): string {
		return this.split(delta).answer;
	}

	/** Feeds one streamed delta; returns which of the two it belongs to. A mark belongs to neither. */
	split(delta: string): { readonly answer: string; readonly reasoning: string } {
		if (!this.inside && delta === OPEN_MARK) {
			this.inside = true;
			return { answer: '', reasoning: '' };
		}
		if (this.inside && delta === CLOSE_MARK) {
			this.inside = false;
			return { answer: '', reasoning: '' };
		}
		return this.inside ? { answer: '', reasoning: delta } : { answer: delta, reasoning: '' };
	}

	/** Whether the stream ended inside reasoning that never closed. */
	get unclosed(): boolean {
		return this.inside;
	}
}

/** One server-sent event, serialized. */
export function sse(event: string, data: Record<string, unknown>): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Builds the SSE frames of one streamed message, in the order the Messages API emits them. Text and
 * reasoning are streamed as the provider produces it; tool calls are emitted when the step completes, because
 * `runAgentStep` returns them whole.
 */
export class MessageStream {
	private index = -1;
	private open: 'text' | 'thinking' | undefined;
	private started = false;
	private emittedText = false;

	constructor(private readonly id: string, private readonly model: string) { }

	/** Whether `start` has produced its frame yet. */
	get hasStarted(): boolean {
		return this.started;
	}

	/** Whether any answer text has been streamed. */
	get hasText(): boolean {
		return this.emittedText;
	}

	/** The `message_start` frame (once). */
	start(inputTokens: number): string {
		if (this.started) {
			return '';
		}
		this.started = true;
		return sse('message_start', {
			type: 'message_start',
			message: {
				id: this.id, type: 'message', role: 'assistant', model: this.model, content: [],
				stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 },
			},
		});
	}

	/** A text fragment, opening a text block first when needed. */
	text(delta: string): string {
		if (!delta) {
			return '';
		}
		this.emittedText = true;
		return this.openBlock('text') + sse('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'text_delta', text: delta } });
	}

	/** A reasoning fragment, opening a thinking block first when needed. */
	thinking(delta: string): string {
		if (!delta) {
			return '';
		}
		return this.openBlock('thinking') + sse('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'thinking_delta', thinking: delta } });
	}

	/** Makes `kind` the open block, closing the other one first. */
	private openBlock(kind: 'text' | 'thinking'): string {
		if (this.open === kind) {
			return '';
		}
		const out = this.closeBlock();
		this.index++;
		this.open = kind;
		return out + sse('content_block_start', {
			type: 'content_block_start', index: this.index,
			content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' },
		});
	}

	/** Closes the open block, if there is one. */
	private closeBlock(): string {
		if (!this.open) {
			return '';
		}
		this.open = undefined;
		return sse('content_block_stop', { type: 'content_block_stop', index: this.index });
	}

	/** A whole tool call as start, one input delta and stop. */
	toolUse(call: ToolCall): string {
		const block = toolUseBlock(call);
		let out = this.closeBlock();
		this.index++;
		out += sse('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
		out += sse('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'input_json_delta', partial_json: malformedArguments(call) ?? JSON.stringify(block.input) } });
		return out + sse('content_block_stop', { type: 'content_block_stop', index: this.index });
	}

	/** Closes the message with its stop reason and final usage. */
	finish(stopReason: string, outputTokens: number): string {
		return this.closeBlock()
			+ sse('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } })
			+ sse('message_stop', { type: 'message_stop' });
	}

	/** A keep-alive frame. */
	static ping(): string {
		return sse('ping', { type: 'ping' });
	}
}

/** The error `type` the Messages API uses for an HTTP status. */
export function errorTypeFor(status: number): string {
	switch (status) {
		case 400: return 'invalid_request_error';
		case 401: return 'authentication_error';
		case 403: return 'permission_error';
		case 404: return 'not_found_error';
		case 413: return 'request_too_large';
		case 429: return 'rate_limit_error';
		case 503:
		case 529: return 'overloaded_error';
		default: return 'api_error';
	}
}

/** An error body in the Messages API's shape. */
export function errorBody(status: number, message: string): Record<string, unknown> {
	return { type: 'error', error: { type: errorTypeFor(status), message } };
}

/** A limit that does not lift within minutes: retrying it only fills the chat with failures. */
const LASTING_LIMIT = /per day|daily|per month|monthly|per week|weekly|insufficient_quota|insufficient (?:balance|credits?|funds)|out of credits?|credit balance|billing|usage_limit_reached/i;

/**
 * What to tell the harness about trying a failed request again, in the headers its retry logic reads.
 * A rejected key or a used-up plan answers the same every time, so it is told not to retry; a provider
 * that said how long to wait is passed on. Nothing otherwise: the harness's own backoff decides.
 */
export function retryAdvice(status: number, message: string): Record<string, string> {
	if (status === 401 || status === 403 || LASTING_LIMIT.test(message)) {
		return { 'x-should-retry': 'false' };
	}
	const wait = /(?:try again|retry)[^0-9]{0,20}~?(\d+(?:\.\d+)?)\s*s/i.exec(message)?.[1];
	return wait !== undefined && (status === 429 || status >= 500) ? { 'retry-after': String(Math.max(1, Math.ceil(Number(wait)))) } : {};
}

/** The HTTP status a provider failure message should be reported as, so the engine's own retry logic behaves. */
export function statusForFailure(message: string): number {
	const http = /\bhttp (\d{3})\b/i.exec(message);
	if (http) {
		const code = Number(http[1]);
		if (code === 401 || code === 403 || code === 404 || code === 413 || code === 429) { return code; }
		if (code >= 500) { return code === 529 ? 529 : 503; }
		if (code >= 400) { return 400; }
	}
	if (/rate.?limit|quota|too many requests/i.test(message)) { return 429; }
	if (/overloaded|unavailable|timed? ?out|econnreset|fetch failed|network/i.test(message)) { return 503; }
	if (/context|too long|too many tokens/i.test(message)) { return 400; }
	return 500;
}
