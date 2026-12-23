/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ModelEntry, ReasoningEffort } from './types';

/** Every effort this app offers, weakest first, with the name the user sees. */
export const EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const EFFORT_LABELS: Record<ReasoningEffort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

const LOW_TO_HIGH: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const LOW_HIGH_MAX: readonly ReasoningEffort[] = ['low', 'high', 'max'];

/** Whether `value` is one of {@link EFFORTS}: settings, saved chats and webview messages are untrusted text. */
export function isEffort(value: unknown): value is ReasoningEffort {
	return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value);
}

/**
 * What the user typed after `/effort`: a level, `auto`, or undefined when it is neither.
 * Accepts the label's own words ("extra high") and the usual short forms.
 */
export function parseEffort(text: string): ReasoningEffort | 'auto' | undefined {
	const word = text.trim().toLowerCase().replace(/[\s_-]+/g, '');
	const alias: Record<string, ReasoningEffort | 'auto'> = { auto: 'auto', default: 'auto', med: 'medium', extrahigh: 'xhigh', maximum: 'max', light: 'low' };
	return alias[word] ?? (isEffort(word) ? word : undefined);
}

/**
 * The effort to send for a chat's choice on a model that takes only `levels`: the choice itself,
 * else the strongest level below it, else the weakest. Undefined when there is nothing to send.
 */
export function clampEffort(levels: readonly ReasoningEffort[], wanted: ReasoningEffort | undefined): ReasoningEffort | undefined {
	if (!wanted || !levels.length) {
		return undefined;
	}
	const rank = EFFORTS.indexOf(wanted);
	return [...levels].reverse().find(level => EFFORTS.indexOf(level) <= rank) ?? levels[0];
}

/** Reads a list of effort names from a catalog, dropping the ones this app does not offer (`none`, `minimal`). */
export function effortsFromCatalog(value: unknown): ReasoningEffort[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const names = value.map(v => typeof v === 'string' ? v : (v as { effort?: unknown } | null)?.effort);
	return EFFORTS.filter(level => names.includes(level));
}

/** The major and minor version after `family` in a model id (`gpt-6.2-sol` is [6, 2]), or undefined. */
export function versionAfter(model: string, family: RegExp): [number, number] | undefined {
	const m = new RegExp(`${family.source}(\\d{1,2})(?:[.-](\\d{1,2})(?!\\d))?`, 'i').exec(model);
	return m ? [Number(m[1]), Number(m[2] ?? 0)] : undefined;
}

/**
 * Efforts of OpenAI's reasoning models, by generation so that a new release needs no list here:
 * the o-series and GPT-5/5.1 take low to high, GPT-5.2 to 5.5 add extra high, and everything
 * later also takes max (developers.openai.com/api/docs/guides/reasoning).
 */
export function openAiEfforts(model: string): readonly ReasoningEffort[] {
	if (/(^|\/)o[1-9](?!\d)/i.test(model) || /gpt-oss/i.test(model)) {
		return LOW_TO_HIGH;
	}
	const v = versionAfter(model, /gpt-/);
	if (!v || v[0] < 5) {
		return [];
	}
	return v[0] > 5 || v[1] >= 6 ? EFFORTS : v[1] >= 2 ? ['low', 'medium', 'high', 'xhigh'] : LOW_TO_HIGH;
}

/**
 * Efforts of Claude models: none before Opus 4.5, no `xhigh` on the 4.6 pair, and all five on
 * everything later (platform.claude.com/docs/en/build-with-claude/effort).
 */
export function claudeEfforts(model: string): readonly ReasoningEffort[] {
	const m = model.toLowerCase().replace(/(\d)\.(\d)/g, '$1-$2');
	if (!/claude/.test(m) || /claude-(?:[123]|instant)/.test(m)) {
		return [];
	}
	if (/claude-opus-4-5/.test(m)) {
		return LOW_TO_HIGH;
	}
	if (/claude-(?:opus|sonnet)-4-6/.test(m)) {
		return ['low', 'medium', 'high', 'max'];
	}
	return /claude-(?:opus|sonnet|haiku)-4(?:-[0-5](?!\d)|-\d{8}|$)/.test(m) ? [] : EFFORTS;
}

/** Gemini 2.5 and later take low to high (ai.google.dev/gemini-api/docs/openai). */
export function geminiEfforts(model: string): readonly ReasoningEffort[] {
	return /gemini-(?:[01]\b|1\.|2\.0)|gemma|image|embedding/i.test(model) || !/gemini/i.test(model) ? [] : LOW_TO_HIGH;
}

/**
 * Kimi K3 and later: low, high and max; the K3.2 Flash line all five. K2 models have no effort
 * (platform.kimi.ai/docs/api/models-overview).
 */
export function kimiEfforts(model: string): readonly ReasoningEffort[] {
	const v = versionAfter(model, /kimi-k/);
	return !v || v[0] < 3 ? [] : /flash/i.test(model) ? EFFORTS : LOW_HIGH_MAX;
}

/** GLM-5.2 and later: low, high and max; 5.2 itself treats low as high (docs.z.ai chat completion reference). */
export function glmEfforts(model: string): readonly ReasoningEffort[] {
	const v = versionAfter(model, /glm-/);
	return !v || v[0] < 5 || (v[0] === 5 && v[1] < 2) ? [] : v[0] === 5 && v[1] === 2 ? ['high', 'max'] : LOW_HIGH_MAX;
}

/** Groq's reasoning models (console.groq.com/docs/reasoning). */
export function groqEfforts(model: string): readonly ReasoningEffort[] {
	return /gpt-oss-(?!safeguard)|qwen3\.[89]|qwen-?[4-9]/i.test(model) ? LOW_TO_HIGH : /muse-spark/i.test(model) ? ['low', 'medium', 'high', 'xhigh'] : [];
}

/**
 * Mistral Large 4 and later take low to high. Small 4 and Medium 3.5 only switch thinking on with
 * `high`, so that is the one level offered (docs.mistral.ai/capabilities/reasoning).
 */
export function mistralEfforts(model: string): readonly ReasoningEffort[] {
	if (/mistral-large/i.test(model)) {
		return /mistral-large-(?:2\d{3}|[123](?!\d))/i.test(model) ? [] : LOW_TO_HIGH;
	}
	return /mistral-small-(?:latest|2603|4)|mistral-medium-(?:latest|3-5|3\.5)/i.test(model) ? ['high'] : glmEfforts(model);
}

/** DeepSeek's V4 generation and later: low, high and max (api-docs.deepseek.com/guides/thinking_mode). */
export function deepSeekEfforts(model: string): readonly ReasoningEffort[] {
	return /deepseek-(?:flash|pro|v(?:[4-9]|\d\d))/i.test(model) ? LOW_HIGH_MAX : [];
}

/**
 * The efforts of a model on a gateway that passes `reasoning.effort` through and maps a level the
 * model lacks to the nearest one (openrouter.ai/docs/guides/best-practices/reasoning-tokens).
 */
export function gatewayEfforts(model: string, entry?: ModelEntry): readonly ReasoningEffort[] {
	if (entry?.effort) {
		return entry.effort;
	}
	const own = [openAiEfforts, claudeEfforts, geminiEfforts, kimiEfforts, glmEfforts, deepSeekEfforts].map(f => f(model)).find(levels => levels.length);
	return own ?? [];
}
