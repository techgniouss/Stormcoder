/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ToolCall } from './types';

/**
 * Marker key for arguments that could not be parsed at all. The tool layer recognizes it
 * and reports the raw text back to the model, which is recoverable; the previous `_raw`
 * key was not — every tool simply saw its required arguments missing and answered with a
 * message ("an empty path was supplied") that never mentioned the real problem.
 */
export const MALFORMED_ARGS = '__malformedArgs';

/** The only tool-call id shape Mistral's API accepts; anything else fails the request. */
const SHORT_TOOL_CALL_ID = /^[a-zA-Z0-9]{9}$/;

/**
 * Models whose backend validates tool-call ids against {@link SHORT_TOOL_CALL_ID}.
 *
 * Matched on the *model*, not the provider, because the Mistral family is served from four
 * places here — Mistral's own API, `mistralai/*` on OpenRouter, `mistralai/*` on NVIDIA, and
 * `@cf/mistralai/*` on Cloudflare — and a `custom` endpoint can be pointed at any of them.
 * The vendor prefix means the token is preceded by `/` as often as it starts the id.
 */
const SHORT_ID_MODEL = /(^|[/:._-])(mistral|mixtral|ministral|magistral|devstral|codestral|pixtral)/i;

/** Alphabet for {@link shortToolCallId}: exactly the characters the constraint permits. */
const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** FNV-1a over `text`, seeded so two passes can produce independent halves of an id. */
function hash32(text: string, seed: number): number {
	let hash = seed >>> 0;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/** Renders `count` digits of `value` in {@link ID_ALPHABET}. */
function encodeId(value: number, count: number): string {
	let out = '';
	let n = value >>> 0;
	for (let i = 0; i < count; i++) {
		out += ID_ALPHABET[n % ID_ALPHABET.length];
		n = Math.floor(n / ID_ALPHABET.length);
	}
	return out;
}

/** Whether `model`'s backend will reject a tool-call id that isn't nine alphanumerics. */
export function needsShortToolCallIds(model: string): boolean {
	return SHORT_ID_MODEL.test(model);
}

/**
 * Maps an arbitrary tool-call id onto the `^[a-zA-Z0-9]{9}$` form Mistral requires,
 * deterministically — the same input always yields the same output, which is what lets the
 * assistant turn's `tool_calls[].id` and the matching `tool` turn's `tool_call_id` still
 * refer to each other after the rewrite.
 *
 * Ids that already fit pass through untouched, so a backend-issued id survives verbatim.
 * Three kinds don't fit: `parseTextToolCalls` labels a call recovered from prose
 * `text_call_0`; the streaming accumulator falls back to `call_<index>` when a backend
 * omits the id; and switching providers mid-conversation carries another vendor's ids
 * (`toolu_01…`) into the history. Each fails the whole request with HTTP 400 — the first
 * two on the *second* step of any run that needed the recovery path.
 *
 * Rewriting is safe even where it isn't needed: Chat Completions is stateless, so a backend
 * has no record of the ids it issued to validate against — only self-consistency within the
 * one request matters, and that is preserved by construction.
 *
 * Two independently seeded hashes, because one 32-bit value cannot fill nine base-62
 * digits: 62^6 already exceeds 2^32, so the last three characters would be constant.
 */
export function shortToolCallId(id: string): string {
	if (SHORT_TOOL_CALL_ID.test(id)) {
		return id;
	}
	return encodeId(hash32(id, 0x811c9dc5), 5) + encodeId(hash32(id, 0x9e3779b9), 4);
}

/** {@link shortToolCallId} where `model` needs it, the identity everywhere else. */
export function normalizeToolCallId(id: string, model: string): string {
	return needsShortToolCallIds(model) ? shortToolCallId(id) : id;
}

/**
 * Parses the `arguments` string of a tool call, repairing the malformations non-frontier
 * models routinely emit.
 *
 * Frontier models return clean JSON, so this is a no-op for them. Smaller models — the
 * ones behind NVIDIA NIM, DashScope, Ollama and most gateways — do not: they wrap the JSON
 * in a code fence, use Python literals, leave a trailing comma, or double-encode the whole
 * object as a JSON string. Every one of those used to become an un-actionable tool error
 * and a wasted step, which is the bulk of why a run with a weak model goes nowhere.
 */
export function parseToolArgs(raw: string | undefined, truncated = false): Record<string, unknown> {
	const text = (raw ?? '').trim();
	if (!text) {
		return {};
	}
	const direct = tryParse(text);
	if (direct) {
		return direct;
	}
	for (const candidate of repairs(text, truncated)) {
		const parsed = tryParse(candidate);
		if (parsed) {
			return parsed;
		}
	}
	return { [MALFORMED_ARGS]: text };
}

/** Parses to a plain object, unwrapping one level of double-encoding. */
function tryParse(text: string): Record<string, unknown> | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	// Some gateways JSON-encode the arguments string a second time, so the first parse
	// yields the original string rather than the object.
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Successively more aggressive rewrites of `text`, each a candidate for re-parsing. */
function* repairs(text: string, truncated: boolean): Generator<string> {
	const unfenced = stripFence(text);
	if (unfenced !== text) {
		yield unfenced;
	}
	const body = firstObject(unfenced) ?? unfenced;
	if (body !== unfenced) {
		yield body;
	}
	// A Python dict (`{'path': 'a.ts'}`), then raw control characters inside strings — a
	// `write_file` whose content carries literal line breaks, the commonest malformation of all
	// from weak models, which JSON.parse refuses outright. Each is yielded on its own too, so
	// an input that needed only that fix parses before a later rewrite can touch it.
	const quoted = pythonQuotes(body);
	if (quoted !== body) {
		yield quoted;
	}
	const escaped = escapeControlChars(quoted);
	if (escaped !== quoted) {
		yield escaped;
	}
	// Backslashes the model did not double: a Windows path (`C:\Users\me`) written straight into
	// the JSON is the commonest source, and `\U` is not an escape, so the call fails to parse.
	const slashes = fixInvalidEscapes(escaped);
	if (slashes !== escaped) {
		yield slashes;
	}
	const keyed = quoteBareKeys(slashes);
	if (keyed !== slashes) {
		yield keyed;
	}
	// Both rewrites touch only what is outside the strings: `None` or `, ]` inside a `content`
	// argument is somebody's Python, and rewriting it would change the file being written.
	const trimmed = outsideStrings(keyed, text => text.replace(/,\s*([}\]])/g, '$1'));
	if (trimmed !== keyed) {
		yield trimmed;
	}
	const commas = outsideStrings(trimmed, text => text
		.replace(/\bTrue\b/g, 'true')
		.replace(/\bFalse\b/g, 'false')
		.replace(/\b(?:None|NaN|undefined)\b/g, 'null'));
	if (commas !== trimmed) {
		yield commas;
	}
	// Never complete arguments of a step the backend cut off at the token limit: the missing
	// tail is lost, and a call that parses is a call that runs on partial data (a `write_file`
	// with half its content). It is reported as malformed instead.
	const closed = truncated ? commas : closeOpenBrackets(commas);
	if (closed !== commas) {
		yield closed;
	}
}

/**
 * Rewrites single-quoted strings as double-quoted ones, leaving double-quoted strings (and the
 * apostrophes inside them) untouched. Only ever tried on text that already failed to parse.
 */
function pythonQuotes(text: string): string {
	if (!text.includes('\'')) {
		return text;
	}
	let out = '';
	let quote: string | undefined;
	let escaped = false;
	for (const ch of text) {
		if (!quote) {
			if (ch === '"' || ch === '\'') {
				quote = ch;
				out += '"';
			} else {
				out += ch;
			}
		} else if (escaped) {
			escaped = false;
			// `\'` means nothing in JSON; inside a single-quoted string it is just the quote.
			out += quote === '\'' && ch === '\'' ? '\'' : `\\${ch}`;
		} else if (ch === '\\') {
			escaped = true;
		} else if (ch === quote) {
			quote = undefined;
			out += '"';
		} else {
			out += quote === '\'' && ch === '"' ? '\\"' : ch;
		}
	}
	return out;
}

/** Escapes raw control characters (line breaks, tabs, …) found inside double-quoted strings. */
function escapeControlChars(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (const ch of text) {
		if (!inString) {
			inString = ch === '"';
			out += ch;
		} else if (escaped) {
			escaped = false;
			out += ch;
		} else if (ch === '\\') {
			escaped = true;
			out += ch;
		} else if (ch === '"') {
			inString = false;
			out += ch;
		} else if (ch < ' ') {
			out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
		} else {
			out += ch;
		}
	}
	return out;
}

/**
 * Doubles a backslash inside a string when what follows is not a JSON escape (`\U` in
 * `C:\Users`, `\d` in a regex), so the character survives as written instead of failing the
 * parse. Valid escapes are left alone — `\t` in `C:\temp` is ambiguous, and reading it as the
 * tab the JSON says is the only answer that does not corrupt real escapes.
 */
function fixInvalidEscapes(text: string): string {
	let out = '';
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (!inString) {
			inString = ch === '"';
			out += ch;
		} else if (ch === '"') {
			inString = false;
			out += ch;
		} else if (ch === '\\') {
			const next = text[i + 1];
			const valid = next !== undefined && ('"\\/bfnrt'.includes(next) || (next === 'u' && /^[0-9a-fA-F]{4}/.test(text.slice(i + 2, i + 6))));
			out += valid ? ch + next : '\\\\';
			if (valid) {
				i++;
			}
		} else {
			out += ch;
		}
	}
	return out;
}

/** Applies `rewrite` to the stretches of `text` that lie outside double-quoted strings, and to nothing else. */
function outsideStrings(text: string, rewrite: (outside: string) => string): string {
	// An unterminated string runs to the end, so its content is left alone too.
	return text.split(/("(?:[^"\\]|\\[\s\S])*(?:"|$))/).map((part, i) => i % 2 ? part : rewrite(part)).join('');
}

/** Quotes object keys written bare (`{path: "a.ts"}`), the JavaScript habit; strings are untouched. */
function quoteBareKeys(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		out += ch;
		if (ch === '"') {
			inString = true;
		} else if (ch === '{' || ch === ',') {
			const key = /(\s*)([A-Za-z_$][\w$-]*)(\s*:)/y;
			key.lastIndex = i + 1;
			const match = key.exec(text);
			if (match) {
				out += `${match[1]}"${match[2]}"${match[3]}`;
				i = key.lastIndex - 1;
			}
		}
	}
	return out;
}

/** Removes a surrounding ``` fence, with or without a language tag. */
function stripFence(text: string): string {
	const match = /^```[a-zA-Z0-9+#._-]*\s*\n?([\s\S]*?)\n?```$/.exec(text.trim());
	return match ? match[1].trim() : text;
}

/**
 * The first balanced `{…}` in `text`, so a model that narrated around its JSON
 * ("Here are the arguments: {…}") still gets the object read. Quoted braces are ignored.
 */
function firstObject(text: string): string | undefined {
	const start = text.indexOf('{');
	if (start === -1) {
		return undefined;
	}
	const end = objectEnd(text, start);
	return end === -1 ? undefined : text.slice(start, end);
}

/**
 * Index just past the `}` closing the object that starts at `start`, or -1 if it is never
 * closed. Quoted and escaped braces are skipped, so a nested object — or a brace inside a
 * string argument, which `edit_file` calls are full of — does not end the scan early.
 */
function objectEnd(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === '\\') {
			escaped = true;
		} else if (ch === '"') {
			inString = !inString;
		} else if (!inString && ch === '{') {
			depth++;
		} else if (!inString && ch === '}' && --depth === 0) {
			return i + 1;
		}
	}
	return -1;
}

/**
 * Closes brackets and a trailing string left open by a reply that was cut off mid-object.
 * A truncated `edit_file` call is still worth recovering: the arguments before the cut are
 * intact, and the tool's own error ("oldText not found") is far more useful to the model
 * than being told its arguments were unreadable.
 */
function closeOpenBrackets(text: string): string {
	const stack: string[] = [];
	let inString = false;
	let escaped = false;
	for (const ch of text) {
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === '\\') {
			escaped = true;
		} else if (ch === '"') {
			inString = !inString;
		} else if (!inString && (ch === '{' || ch === '[')) {
			stack.push(ch);
		} else if (!inString && (ch === '}' || ch === ']')) {
			stack.pop();
		}
	}
	if (!inString && !stack.length) {
		return text;
	}
	// A dangling `"key":` or `,` would still not parse once the braces are closed.
	let body = text;
	if (inString) {
		body += '"';
	}
	body = body.replace(/[,:]\s*$/, '');
	return body + stack.reverse().map(open => open === '{' ? '}' : ']').join('');
}

/** One tool call recovered from assistant prose, and where it sat in the text. */
interface TextCall {
	readonly call: ToolCall;
	readonly start: number;
	readonly end: number;
}

/**
 * Wrapper syntaxes models emit when they mean to call a tool but the request never became
 * a real `tool_calls` entry: Hermes/Qwen/GLM `<tool_call>` and the generic `<function_call>`
 * forms. A match here is unambiguous, so the tool name is accepted even if it is not one of
 * ours — the tool layer's "there is no tool called X, here are the ones you have" is a better
 * answer than silently ignoring it.
 */
const WRAPPERS: RegExp[] = [
	/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g,
	/<function_call>\s*([\s\S]*?)\s*<\/function_call>/g,
	/<\|tool_call\|>\s*([\s\S]*?)\s*(?:<\|\/tool_call\|>|$)/g,
];

/**
 * Forms that carry the tool's name outside the arguments: Llama 3.1 and Qwen3-Coder
 * `<function=name>`, the `<invoke name="…">` form, and Kimi's
 * `<|tool_call_begin|>functions.name:0<|tool_call_argument_begin|>{…}<|tool_call_end|>`.
 */
const NAMED_WRAPPERS: RegExp[] = [
	/<function=([a-zA-Z0-9_.-]+)>\s*([\s\S]*?)\s*<\/function>/g,
	/<(?:[a-z]+:)?invoke\s+name=["']([a-zA-Z0-9_.-]+)["']\s*>\s*([\s\S]*?)\s*<\/(?:[a-z]+:)?invoke>/g,
	/<\|tool_call_begin\|>\s*(?:functions\.)?([a-zA-Z0-9_.-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>\s*([\s\S]*?)\s*<\|tool_call_end\|>/g,
];

/** The bare container tags around {@link NAMED_WRAPPERS}; removed with the calls they held. */
const CONTAINER_TAGS = /<\/?(?:[a-z]+:)?(?:tool_calls?|function_calls?)>|<\|tool_calls_section_(?:begin|end)\|>/g;

/** Any opening marker of the wrapper forms, complete or not: proof that a call was meant. */
const CALL_MARKER = /<tool_call>|<function_call>|<\|tool_call(?:_begin)?\|>|<function=[a-zA-Z0-9_.-]+>|<(?:[a-z]+:)?invoke\s+name=/;

/** One argument written as a tag: `<parameter=x>…`, `<parameter name="x">…`, or GLM's key/value pair. */
const TAG_ARGS: RegExp[] = [
	/<parameter=([a-zA-Z0-9_.-]+)>([\s\S]*?)<\/parameter>/g,
	/<(?:[a-z]+:)?parameter\s+name=["']([a-zA-Z0-9_.-]+)["'][^>]*>([\s\S]*?)<\/(?:[a-z]+:)?parameter>/g,
	/<arg_key>\s*([\s\S]*?)\s*<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g,
];

/** The JSON types a tool declares for its arguments, by name. */
export type ArgTypes = Record<string, string | undefined>;

/**
 * Reads arguments written as tags. The values are plain text, so one becomes a number, boolean,
 * array or object only where the tool's schema asks for it: `<parameter name="content">123` is
 * the text "123". Undefined when the body holds no such tag.
 */
function parseTagArgs(body: string, types: ArgTypes = {}): Record<string, unknown> | undefined {
	for (const pattern of TAG_ARGS) {
		const args: Record<string, unknown> = {};
		let any = false;
		pattern.lastIndex = 0;
		for (let m = pattern.exec(body); m; m = pattern.exec(body)) {
			any = true;
			// Models put the value on its own lines; exactly one line break each side is theirs.
			const value = m[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
			args[m[1].trim()] = coerceArg(value, types[m[1].trim()]);
		}
		if (any) {
			return args;
		}
	}
	return undefined;
}

/** A tag's text as the type the schema declares, or as text when it does not fit it. */
function coerceArg(value: string, type: string | undefined): unknown {
	if (!type || type === 'string') {
		return value;
	}
	const text = value.trim();
	if (type === 'boolean') {
		return /^true$/i.test(text) ? true : /^false$/i.test(text) ? false : value;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		const actual = Array.isArray(parsed) ? 'array' : typeof parsed;
		return actual === type || (type === 'integer' && actual === 'number') ? parsed : value;
	} catch {
		return value;
	}
}

/** The name and arguments of a named wrapper's body: tags, JSON, or nothing at all. */
function namedArgs(body: string, types: ArgTypes | undefined): Record<string, unknown> {
	return parseTagArgs(body, types) ?? parseToolArgs(body);
}

/** A fenced `{"name": …, "arguments": …}` block. The fence delimits it, so a regex suffices. */
const FENCED_CALL = /```(?:json|tool_call|tool_code)?\s*\n?(\{[\s\S]*?\})\s*\n?```/g;

/**
 * Start of a bare `{"name": …}` object in the prose. Only the opening is matched here —
 * the extent is found by balanced scan, because a non-greedy regex stops at the first `}`,
 * which for any call with nested arguments is the wrong one and leaves a stray brace
 * behind in the visible text.
 */
const BARE_CALL_START = /\{\s*"(?:name|tool|tool_name|function)"\s*:/g;

/**
 * Recovers tool calls a model wrote into its message text instead of returning through the
 * API's tool-call channel, and returns the text with those blocks removed.
 *
 * This is the difference between "works with any model" and "works with the three models
 * that have solid function calling". A model that emits `<tool_call>{…}</tool_call>` as
 * prose produces a step with text and no tool calls, which the agent loop reads as "it
 * finished and summarized" — so the run ends having done nothing, which is exactly the
 * failure of a run that appears to work and goes nowhere.
 *
 * `known` gates only the ambiguous forms (a bare or fenced JSON object): those also occur
 * in legitimate answers about JSON, so they are accepted only when the name is a tool that
 * really exists this run.
 */
export function extractTextToolCalls(content: string, known: ReadonlySet<string>, schema?: (tool: string) => ArgTypes | undefined): { calls: ToolCall[]; text: string; unparsed?: number } {
	const marked = CALL_MARKER.test(content);
	if (!marked && !content.includes('{')) {
		return { calls: [], text: content };
	}
	const found: TextCall[] = [];
	// Wrappers that matched but whose body would not parse. An unambiguous wrapper is an
	// attempted call, so the caller must be able to tell the model it did not land.
	let unparsed = 0;

	for (const pattern of WRAPPERS) {
		pattern.lastIndex = 0;
		for (let m = pattern.exec(content); m; m = pattern.exec(content)) {
			if (hasNamedCall(m[1])) {
				// The named form inside (Qwen3-Coder) is found on its own below, one per call.
				continue;
			}
			const call = glmCall(m[1], schema) ?? toCall(m[1]);
			if (call) {
				found.push({ call, start: m.index, end: m.index + m[0].length });
			} else {
				unparsed++;
			}
		}
	}
	for (const pattern of NAMED_WRAPPERS) {
		pattern.lastIndex = 0;
		for (let m = pattern.exec(content); m; m = pattern.exec(content)) {
			// `<invoke name=…>` is also ordinary XML in some build files, so it must name a real tool.
			if (/invoke/.test(m[0].slice(0, 40)) && !m[0].startsWith('<function=') && !known.has(m[1])) {
				continue;
			}
			found.push({
				call: { id: '', name: m[1], args: namedArgs(m[2], schema?.(m[1])) },
				start: m.index,
				end: m.index + m[0].length,
			});
		}
	}
	FENCED_CALL.lastIndex = 0;
	for (let m = FENCED_CALL.exec(content); m; m = FENCED_CALL.exec(content)) {
		const call = toCall(m[1]);
		if (call && meansCall(call, m[1], known)) {
			found.push({ call, start: m.index, end: m.index + m[0].length });
		}
	}
	BARE_CALL_START.lastIndex = 0;
	for (let m = BARE_CALL_START.exec(content); m; m = BARE_CALL_START.exec(content)) {
		const end = objectEnd(content, m.index);
		if (end === -1) {
			continue;
		}
		const call = toCall(content.slice(m.index, end));
		if (call && meansCall(call, content.slice(m.index, end), known)) {
			found.push({ call, start: m.index, end });
		}
	}
	if (!found.length) {
		// An opening tag that never closed is an attempted call too, unless it is quoted as code
		// in an answer about the format.
		unparsed ||= CALL_MARKER.test(content.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, '')) ? 1 : 0;
		return unparsed ? { calls: [], text: content, unparsed } : { calls: [], text: content };
	}

	// Overlaps happen when two patterns match the same block (a `<tool_call>` whose body is
	// also a bare JSON call). Earliest-first, then skip anything inside an accepted span.
	found.sort((a, b) => a.start - b.start);
	const kept: TextCall[] = [];
	let consumed = -1;
	for (const entry of found) {
		if (entry.start >= consumed) {
			kept.push(entry);
			consumed = entry.end;
		}
	}

	let text = '';
	let at = 0;
	for (const entry of kept) {
		text += content.slice(at, entry.start);
		at = entry.end;
	}
	text += content.slice(at);
	return {
		calls: kept.map((entry, i) => ({ ...entry.call, id: entry.call.id || `text_call_${i}` })),
		text: (marked ? text.replace(CONTAINER_TAGS, '') : text).trim(),
	};
}

/**
 * Whether a JSON object in an answer is a tool call: it names a tool of this run, and when that name
 * is an everyday word (`find`, `glob`, which are also packages) it carries arguments too.
 */
function meansCall(call: ToolCall, json: string, known: ReadonlySet<string>): boolean {
	return known.has(call.name) && (call.name.includes('_') || /"(?:arguments|parameters|args|input)"\s*:/.test(json));
}

/** Whether a wrapper's body holds one of the {@link NAMED_WRAPPERS} forms. */
function hasNamedCall(body: string): boolean {
	return NAMED_WRAPPERS.some(pattern => { pattern.lastIndex = 0; return pattern.test(body); });
}

/** GLM's body: the bare tool name on the first line, then `<arg_key>`/`<arg_value>` pairs. */
function glmCall(body: string, schema?: (tool: string) => ArgTypes | undefined): ToolCall | undefined {
	const m = /^([a-zA-Z0-9_.-]+)\s*(<arg_key>[\s\S]*)?$/.exec(body.trim());
	if (!m) {
		return undefined;
	}
	const args = m[2] ? parseTagArgs(m[2], schema?.(m[1])) : {};
	return args && { id: '', name: m[1], args };
}

/** Reads a `{name, arguments}` object into a {@link ToolCall}, or undefined if it isn't one. */
function toCall(body: string | undefined): ToolCall | undefined {
	if (!body) {
		return undefined;
	}
	const parsed = parseToolArgs(body);
	if (parsed[MALFORMED_ARGS] !== undefined) {
		return undefined;
	}
	const name = String(parsed.name ?? parsed.tool ?? parsed.tool_name ?? parsed.function ?? '').trim();
	if (!name) {
		return undefined;
	}
	const rawArgs = parsed.arguments ?? parsed.parameters ?? parsed.args ?? parsed.input ?? {};
	const args = typeof rawArgs === 'string'
		? parseToolArgs(rawArgs)
		: (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {});
	return { id: '', name, args };
}
