/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** What a run says a request of it consisted of, in estimated tokens. */
export interface RequestParts {
	/** The whole system prompt, rules and memory included. */
	readonly system: number;
	readonly tools: number;
	readonly chat: number;
}

/** What fills a chat's context, for the meter beside the message box and for `/context`. In tokens, corrected by what the provider counted. */
export interface ContextUsage {
	readonly used: number;
	/** Where older turns are summarized: the point that matters to the user, below the model's own window. */
	readonly limit: number;
	/** What the model holds. */
	readonly window: number;
	readonly model: string;
	readonly parts: {
		readonly instructions: number;
		/** Project rules, memory and skills. */
		readonly rules: number;
		readonly tools: number;
		readonly chat: number;
	};
}

/** {@link ContextUsage} of one request. `rules` is the estimated share of rules, memory and skills in the system prompt; `ratio` real tokens per estimated one. */
export function contextUsage(parts: RequestParts, rules: number, ratio: number, model: string, limit: number, window: number): ContextUsage {
	const real = (n: number): number => Math.round(n * ratio);
	const guidance = Math.min(rules, parts.system);
	const split = { instructions: real(parts.system - guidance), rules: real(guidance), tools: real(parts.tools), chat: real(parts.chat) };
	return { used: split.instructions + split.rules + split.tools + split.chat, limit: Math.round(limit), window, model, parts: split };
}

/** 950, 4.2k, 128k, 1.05M. */
export function shortTokens(n: number): string {
	const digits = (v: number): string => String(Number(v < 10 ? v.toFixed(1) : v.toFixed(0)));
	return n < 1_000 ? String(Math.round(n)) : n < 999_500 ? `${digits(n / 1_000)}k` : `${Number((n / 1_000_000).toFixed(2))}M`;
}

/** The answer to `/context`. */
export function describeContextUsage(u: ContextUsage): string {
	const line = (label: string, n: number): string => `- ${label}: ${shortTokens(n)}`;
	return [
		`**Context**: about ${shortTokens(u.used)} of ${shortTokens(u.limit)} tokens (${Math.min(100, Math.round(u.used / Math.max(1, u.limit) * 100))}%) with ${u.model}`,
		line('Instructions', u.parts.instructions),
		line('Rules, memory and skills', u.parts.rules),
		line('Tools', u.parts.tools),
		line('Chat', u.parts.chat),
		'',
		`At ${shortTokens(u.limit)}, older turns are summarized to make room (the model itself holds ${shortTokens(u.window)}). \`/compact\` does it now.`,
	].join('\n');
}
