/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { closestModel, compareVersionsDesc, costTier } from './modelCost';
import { ModelEntry, ProviderInfo, entrySupportsTools } from './types';

/**
 * Which model to use when the user never picked one, and which to offer when the one they picked
 * is gone. Both answers come from the provider's live catalog, so they follow new releases
 * without an app update; the fixed names in the settings only cover the time before it loads.
 */

/**
 * Per provider, the model lines to start on, best first; the newest version of the first line
 * that exists wins. Everyday lines, not the dearest ones: a default spends money nobody was
 * asked about.
 */
const LINES: Record<string, RegExp[]> = {
	openai: [/^gpt-[\d.]+-sol$/, /^gpt-[\d.]+-terra$/, /^gpt-(?:[5-9]|\d\d)(?:\.\d+)?$/],
	anthropic: [/^claude-sonnet-\d/, /^claude-haiku-\d/],
	gemini: [/^gemini-[\d.]+-flash$/, /^gemini-flash-latest$/],
	kimi: [/^kimi-k[\d.]+-flash$/, /^kimi-k[\d.]+(?:-pro)?$/],
	groq: [/^openai\/gpt-oss-120b$/, /^qwen\/qwen[\d.]+-/],
};

/** Lines to fall back on where the fixed default is a specific model a host may stop serving. */
const LATER_LINES: RegExp[] = [/coder|codestral|devstral/i, /gpt-oss-120b/i, /nemotron.*super/i, /glm-\d/i, /deepseek/i, /kimi-k/i, /qwen/i, /llama-3\.3|llama-4/i, /mistral-(?:medium|large)/i];

/** Variants nobody should be started on unasked: previews, dated snapshots, and special-purpose builds. */
const NOT_A_DEFAULT = /preview|\bexp\b|experimental|beta|search|image|audio|-tts|live|guard|cyber|vision-exp|thinking|highspeed|\d{4}-\d{2}-\d{2}/i;

/** Providers whose model setting names something other than a catalog entry, or whose catalog is built in. */
const FIXED = new Set(['claude-code-cli', 'codex-cli', 'antigravity', 'web_gemini', 'kiro']);

/** The id without the resource prefix some catalogs add (`models/gemini-…`). */
function bare(id: string): string {
	return id.replace(/^models\//, '');
}

/**
 * Whether the catalog still offers `model`, allowing for the ways one name is written: a dated
 * snapshot of it (`claude-haiku-4-5-20251001`), Ollama's `:latest` tag, a `-latest` alias.
 */
export function isListed(model: string, entries: readonly ModelEntry[]): boolean {
	const wanted = bare(model);
	return /[-:]latest$/.test(wanted) || entries.some(e => {
		const id = bare(e.id);
		return id === wanted || id === `${wanted}:latest` || (id.startsWith(`${wanted}-`) && /^-\d{6,8}$|^-\d{4}-\d{2}-\d{2}$/.test(id.slice(wanted.length)));
	});
}

/** The models of a catalog that may be chosen on the user's behalf: able to run Agent mode, and not special builds. */
function candidates(info: ProviderInfo, entries: readonly ModelEntry[]): ModelEntry[] {
	const able = entries.filter(e => entrySupportsTools(info, entries as ModelEntry[], e.id));
	const plain = able.filter(e => !NOT_A_DEFAULT.test(e.id));
	return plain.length ? plain : able.length ? able : [...entries];
}

/** The newest model among `ids`; a clean name before a dated one of the same version. */
function newest(ids: string[]): string | undefined {
	return [...ids].sort((a, b) => compareVersionsDesc(bare(a), bare(b)) || a.length - b.length)[0];
}

/**
 * The model to use for a provider the user never picked one for. `fallback` is the fixed name
 * from the settings, kept when the catalog is not loaded or cannot say better.
 */
export function pickDefaultModel(info: ProviderInfo, entries: readonly ModelEntry[] | undefined, fallback: string): string {
	if (!entries?.length || info.partialCatalog || !fallback || FIXED.has(info.id)) {
		return fallback;
	}
	const pool = candidates(info, entries);
	const inLine = (line: RegExp) => newest(pool.filter(e => line.test(bare(e.id))).map(e => e.id));
	for (const line of LINES[info.id] ?? []) {
		const id = inLine(line);
		if (id) { return id; }
	}
	if (isListed(fallback, entries)) {
		return fallback;
	}
	const suggested = info.suggestedModels.find(id => pool.some(e => e.id === id));
	if (suggested) {
		return suggested;
	}
	// A gateway's free models stay free: a default never starts a bill.
	const free = pool.filter(e => e.free);
	const within = free.length ? free : pool;
	for (const line of LATER_LINES) {
		const id = newest(within.filter(e => line.test(e.id)).map(e => e.id));
		if (id) { return id; }
	}
	return [...within].sort((a, b) => costTier(a.id) - costTier(b.id))[0]?.id ?? fallback;
}

/** A model id with its version, date and vendor prefix taken out: `claude-sonnet-4-5` is `claude-sonnet`. */
function familyOf(id: string): string {
	return bare(id).replace(/^.*\//, '').replace(/:.*$/, '').toLowerCase().split('-').map(part => part.replace(/[\d.]+$/, '')).filter(Boolean).join('-');
}

/** Everything the UI needs to say that a chosen model is gone. */
export interface MissingModel {
	readonly model: string;
	/** What to switch to; absent when the catalog holds nothing suitable. */
	readonly replacement?: string;
}

/**
 * Whether the user's `model` has left the catalog, and what to offer instead: the newest of the
 * same family, else the nearest in price class. Undefined while it is still served, or when the
 * catalog cannot tell.
 */
export function missingModel(info: ProviderInfo, entries: readonly ModelEntry[] | undefined, model: string): MissingModel | undefined {
	if (!model || !entries?.length || info.partialCatalog || FIXED.has(info.id) || isListed(model, entries)) {
		return undefined;
	}
	return { model, replacement: replacementFor(info, entries, model) };
}

/** The model to offer in place of `model`, which the provider refused or no longer lists. */
export function replacementFor(info: ProviderInfo, entries: readonly ModelEntry[] | undefined, model: string): string | undefined {
	const list = entries?.length ? entries : info.suggestedModels.map(id => ({ id }));
	const gone = list.find(e => e.id === model) as ModelEntry | undefined;
	let pool = candidates(info, list.filter(e => e.id !== model));
	// Someone on a free model is not offered a paid one while a free one is left.
	if ((gone?.free || /:free$/.test(model)) && pool.some(e => e.free)) {
		pool = pool.filter(e => e.free);
	}
	const vendor = /^(.*\/)/.exec(model)?.[1];
	const own = vendor ? pool.filter(e => e.id.startsWith(vendor)) : pool;
	const family = familyOf(model);
	return newest(own.filter(e => familyOf(e.id) === family).map(e => e.id))
		?? closestModel(model, (own.length ? own : pool).map(e => e.id));
}
