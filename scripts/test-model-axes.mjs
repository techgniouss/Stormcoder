/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test asserting that every model a provider *suggests* is actually usable.
// Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-model-axes.mjs
//
// A suggested model is what the picker offers before any catalog has been fetched, so it is
// the first thing most people ever run. Three independent things decide whether it works,
// and each is a regex table maintained by hand in a different file:
//
//   * `toolModelPatterns` gates Agent mode. A miss doesn't error — the mode is quietly
//     unavailable for that model, which reads as "Agent mode is broken", not "wrong model".
//   * `visionModelPatterns` gates image attachments, same silent-failure shape.
//   * `contextWindow.ts` sizes the conversation budget. A miss lands on the default,
//     and on a 128k+ model that makes compaction fire from the first few file reads onward,
//     summarizing away working state the run still needs.
//
// Nothing else checks that the three tables agree with the model lists they describe, and
// they are edited independently every time a provider is added or a vendor renames a model.
import assert from 'node:assert/strict';
import Module from 'node:module';

// Several providers reach `vscode` transitively (openai → chatgptBackend → oauth), which
// doesn't exist outside the extension host. Nothing here calls into it — the module only has
// to resolve for the import to succeed.
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? {} : load.call(this, request, ...rest);
};

const { modelSupportsTools, modelSupportsVision } = await import(new URL('../out/providers/types.js', import.meta.url));
const { DEFAULT_WINDOW, contextWindowFor } = await import(new URL('../out/agent/contextWindow.js', import.meta.url));

/** Every provider module, in registry order. */
const PROVIDER_FILES = [
	'nvidia', 'openai', 'anthropic', 'gemini', 'antigravity', 'openrouter',
	'groq', 'mistral', 'cloudflare', 'kimi', 'qwen', 'custom',
];

/**
 * Providers whose suggested models legitimately land on the default context window: the
 * `custom` provider's default is an Ollama tag standing in for "whatever you run locally",
 * which genuinely has no knowable window.
 */
const WINDOW_EXEMPT = new Set(['custom']);

/**
 * Providers that currently serve no vision model, so none of their suggestions can accept
 * an image. Listing them here rather than relaxing the check keeps the claim reviewable:
 *
 *   * `antigravity` declares a never-matching sentinel pattern (`^\x00$`) on purpose.
 *   * `groq` keeps the Llama 4 family names, which Groq's catalog no longer lists. Blocking
 *     images is the correct behaviour for every model it does serve, and the patterns cost
 *     nothing if Scout returns — an empty pattern list would instead mean "assume every
 *     model takes images" and hand the user an opaque 400.
 */
const NO_VISION_MODELS = new Set(['antigravity', 'groq']);

/** Instantiates each provider and reads its declared `info`. */
async function providers() {
	const out = [];
	for (const file of PROVIDER_FILES) {
		const mod = await import(new URL(`../out/providers/${file}.js`, import.meta.url));
		let info;
		for (const exported of Object.values(mod)) {
			if (typeof exported !== 'function' || !exported.prototype) {
				continue;
			}
			try {
				const candidate = new exported().info;
				if (candidate?.id) {
					info = candidate;
					break;
				}
			} catch {
				// Not a zero-arg provider constructor.
			}
		}
		assert.ok(info, `${file}.js exports no provider with an \`info\``);
		out.push(info);
	}
	return out;
}

const infos = await providers();

// 1. Every suggested model must be able to drive Agent mode. Suggesting one that can't is
// how a provider ends up looking half-broken: the model answers in Ask and the Agent toggle
// is simply missing, with nothing on screen connecting the two.
{
	const cannot = [];
	for (const info of infos) {
		for (const model of info.suggestedModels) {
			if (info.supportsTools && !modelSupportsTools(info, model)) {
				cannot.push(`${info.id}: ${model}`);
			}
		}
	}
	assert.deepStrictEqual(cannot, [], 'suggested models that cannot run Agent mode');
}

// 2. No suggested model may fall through to the default window. Every provider here
// ships large-context models, so landing on the default means the pattern table simply
// doesn't know the id — and the run pays for it in premature compaction, silently.
{
	const defaulted = [];
	for (const info of infos) {
		if (WINDOW_EXEMPT.has(info.id)) {
			continue;
		}
		for (const model of info.suggestedModels) {
			if (contextWindowFor(model) === DEFAULT_WINDOW) {
				defaulted.push(`${info.id}: ${model}`);
			}
		}
	}
	assert.deepStrictEqual(defaulted, [], 'suggested models landing on the default context window');
}

// 3. A provider that declares vision patterns at all must have at least one suggested model
// that satisfies them — otherwise image attachments are unreachable from the picker, and the
// only way to find a vision model is to already know its name.
{
	const unreachable = [];
	for (const info of infos) {
		if (!info.visionModelPatterns.length || NO_VISION_MODELS.has(info.id)) {
			continue; // permissive by design, or a documented no-vision backend
		}
		if (!info.suggestedModels.some(model => modelSupportsVision(info, model))) {
			unreachable.push(info.id);
		}
	}
	assert.deepStrictEqual(unreachable, [], 'providers whose suggested models are all vision-incapable');
}

// 4. The patterns are regex sources compiled with `new RegExp(p, 'i')` at match time, where
// a syntax error is swallowed and silently reported as "no match" — so a typo disables the
// capability it was meant to enable, with no error anywhere.
{
	const broken = [];
	for (const info of infos) {
		for (const pattern of [...info.toolModelPatterns, ...info.visionModelPatterns]) {
			try {
				new RegExp(pattern, 'i');
			} catch {
				broken.push(`${info.id}: ${pattern}`);
			}
		}
	}
	assert.deepStrictEqual(broken, [], 'unparseable capability patterns');
}

// 5. A model released after this app was built works on its first day: every rule goes by
// generation or by exclusion, never by a list of today's names.
{
	const { takesDefaultSamplingOnly } = await import(new URL('../out/providers/openaiCompatible.js', import.meta.url));
	const { openAiEfforts, claudeEfforts, kimiEfforts, glmEfforts, clampEffort, parseEffort } = await import(new URL('../out/providers/effort.js', import.meta.url));
	const { scoreForRole } = await import(new URL('../out/auto/router.js', import.meta.url));
	const by = id => infos.find(i => i.id === id);
	for (const model of ['gpt-6', 'gpt-6.2-sol', 'gpt-7-nova', 'gpt-10.1', 'brand-new-name']) {
		assert.ok(modelSupportsTools(by('openai'), model), `${model} runs Agent mode`);
		assert.ok(modelSupportsVision(by('openai'), model), `${model} takes images`);
	}
	assert.ok(modelSupportsTools(by('openrouter'), 'openai/gpt-7-nova') && modelSupportsVision(by('openrouter'), 'openai/gpt-7-nova'));
	assert.deepStrictEqual(['gpt-3.5-turbo-instruct', 'o1-mini', 'o3-deep-research'].map(m => modelSupportsTools(by('openai'), m)), [false, false, false]);
	assert.deepStrictEqual(['gpt-3.5-turbo', 'gpt-4', 'gpt-4-0613', 'gpt-4o', 'gpt-4.1', 'gpt-4-turbo'].map(m => modelSupportsVision(by('openai'), m)), [false, false, false, true, true, true]);
	assert.ok(['claude-opus-7', 'claude-sonnet-10-2'].every(m => modelSupportsTools(by('anthropic'), m)));
	assert.ok(takesDefaultSamplingOnly('gpt-7-nova') && takesDefaultSamplingOnly('gemini-11-flash') && !takesDefaultSamplingOnly('gpt-4o'));
	assert.ok(scoreForRole('code', 'gpt-7-sol', false, 0) >= 3, 'Auto rates it as a coding model');
	assert.deepStrictEqual([openAiEfforts('gpt-7-nova'), openAiEfforts('gpt-5.1'), openAiEfforts('gpt-4o'), openAiEfforts('o3')].map(e => e.length), [5, 3, 0, 3]);
	assert.deepStrictEqual([claudeEfforts('claude-opus-7'), claudeEfforts('claude-opus-4-6'), claudeEfforts('claude-sonnet-4-5-20250929'), claudeEfforts('claude-haiku-5-5')].map(e => e.join()), ['low,medium,high,xhigh,max', 'low,medium,high,max', '', 'low,medium,high,xhigh,max']);
	assert.deepStrictEqual([kimiEfforts('kimi-k4'), kimiEfforts('kimi-k2.6'), glmEfforts('glm-6'), glmEfforts('glm-4.7')].map(e => e.join()), ['low,high,max', '', 'low,high,max', '']);
	assert.deepStrictEqual([clampEffort(['low', 'high', 'max'], 'medium'), clampEffort(['high'], 'low'), clampEffort([], 'high'), clampEffort(['low'], undefined)], ['low', 'high', undefined, undefined]);
	assert.deepStrictEqual(['Extra high', 'xhigh', 'AUTO', 'maximum', 'huge'].map(parseEffort), ['xhigh', 'xhigh', 'auto', 'max', undefined]);
	// Images: Kimi from K2.5 on; plain GLM-5 is text only, its V line and 5.4 are not.
	assert.deepStrictEqual(['kimi-k2.6', 'kimi-k5', 'kimi-k2-thinking', 'moonshot-v1-8k'].map(m => modelSupportsVision(by('kimi'), m)), [true, true, false, false]);
	const zai = new (await import(new URL('../out/providers/zai.js', import.meta.url))).ZaiProvider().info;
	assert.deepStrictEqual(['glm-5', 'glm-5.2', 'glm-4.6v', 'glm-5.4', 'glm-4.7'].map(m => modelSupportsVision(zai, m)), [false, false, true, true, false]);
}

console.log('test-model-axes.mjs: all assertions passed');
