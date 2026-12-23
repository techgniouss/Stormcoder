/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The model picker lists what `OpenAICompatibleProvider.listModels` returns. A `/models`
// endpoint lists every model the account can reach — OpenAI's is mostly whisper, tts, dall-e,
// embeddings and moderation models, sorted in among the chat ones — so without filtering the
// picker read as a random list, and a pick from it failed on the first request. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-model-catalog.mjs
//
// Driven against a real local HTTP server, like test-fetch-url.mjs: the catalog is whatever
// comes back off the wire, and a stubbed fetch would only assert our own assumptions back.
import assert from 'node:assert/strict';
import http from 'node:http';

const { KimiProvider } = await import(new URL('../out/providers/kimi.js', import.meta.url));

/** Serves `ids` as an OpenAI-style `/models` catalog; resolves the base URL. */
async function serveCatalog(ids) {
	const server = http.createServer((req, res) => {
		if (req.url !== '/v1/models') {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ object: 'list', data: ids.map(id => ({ id, object: 'model' })) }));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function listed(ids) {
	const { server, baseUrl } = await serveCatalog(ids);
	try {
		const entries = await new KimiProvider().listModels('key', baseUrl, new AbortController().signal);
		return entries.map(e => e.id);
	} finally {
		server.close();
	}
}

// Chat models survive, sorted; speech, image, embedding, moderation, realtime and legacy
// completion models do not.
assert.deepEqual(await listed([
	'whisper-1', 'gpt-4o', 'tts-1-hd', 'gpt-4o-mini-tts', 'text-embedding-3-small', 'dall-e-3',
	'omni-moderation-latest', 'gpt-4o-realtime-preview', 'davinci-002', 'gpt-image-1',
	'gpt-3.5-turbo-instruct', 'gpt-4o-audio-preview', 'o3-mini', 'nomic-embed-text',
	'llama-3.3-70b-instruct', 'qwen3-coder-plus', 'deepseek-r1',
]), ['deepseek-r1', 'gpt-4o', 'llama-3.3-70b-instruct', 'o3-mini', 'qwen3-coder-plus']);

// A catalog the filter doesn't recognize as chat at all is shown whole — an unfamiliar list
// beats an empty picker.
assert.deepEqual(await listed(['text-embedding-v3', 'whisper-large']), ['text-embedding-v3', 'whisper-large']);

// ---- ModelCatalog: the races that made the pickers show a different list each refresh ---------

const { ModelCatalog } = await import(new URL('../out/providers/modelCatalog.js', import.meta.url));

/** A lister whose replies the test releases by hand, in any order. */
function manualLister() {
	const pending = [];
	const lister = () => new Promise(resolve => pending.push(resolve));
	return { lister, pending, calls: () => pending.length };
}

// Concurrent loads share one fetch, and the result is cached.
{
	const m = manualLister();
	const catalog = new ModelCatalog(m.lister);
	const a = catalog.load('p', false);
	const b = catalog.load('p', false);
	assert.equal(m.calls(), 1, 'a burst of config refreshes makes one request, not one each');
	m.pending[0]([{ id: 'model-1' }]);
	assert.deepEqual([await a, await b], [[{ id: 'model-1' }], [{ id: 'model-1' }]]);
	await catalog.load('p', false);
	assert.equal(m.calls(), 1, 'served from cache afterwards');
	catalog.load('p', true);
	assert.equal(m.calls(), 2, 'an explicit refresh fetches again');
}

// A fetch started under an old key can't overwrite the catalog after the key changed.
{
	const m = manualLister();
	const catalog = new ModelCatalog(m.lister);
	const stale = catalog.load('p', false);
	catalog.invalidate('p');
	const fresh = catalog.load('p', false);
	assert.equal(m.calls(), 2, 'the invalidated fetch is not reused');
	m.pending[1]([{ id: 'new-account-model' }]);
	await fresh;
	m.pending[0]([{ id: 'old-account-model' }]);
	await stale;
	assert.deepEqual(catalog.get('p'), [{ id: 'new-account-model' }], 'the late reply from the old key is discarded');
}

// ---- What a catalog says about its models, and what is chosen from it ----------------------

// Context length, reply cap, images, tools and effort come from the listing, not from the name.
{
	const { modelEntryFrom } = await import(new URL('../out/providers/openaiCompatible.js', import.meta.url));
	const { entrySupportsVision, entrySupportsTools } = await import(new URL('../out/providers/types.js', import.meta.url));
	const { OpenRouterProvider } = await import(new URL('../out/providers/openrouter.js', import.meta.url));
	const real = globalThis.fetch;
	globalThis.fetch = async () => new Response(JSON.stringify({ data: [{
		id: 'vendor/new-one', context_length: 500_000, architecture: { input_modalities: ['text', 'image'] },
		top_provider: { max_completion_tokens: 65_536 }, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0', completion: '0' },
	}] }));
	const [entry] = await new OpenRouterProvider().listModels('k', 'https://openrouter.ai/api/v1', new AbortController().signal);
	globalThis.fetch = real;
	assert.deepEqual([entry.contextLength, entry.maxOutput, entry.visionCapable, entry.toolCapable, entry.free], [500_000, 65_536, true, true, true]);
	assert.deepEqual(modelEntryFrom({ id: 'g', context_window: 131_072, max_completion_tokens: 8_192 }), { id: 'g', contextLength: 131_072, maxOutput: 8_192 });
	assert.equal(modelEntryFrom({ id: 'g', active: false }), undefined);
	assert.deepEqual([modelEntryFrom({ id: 'm', max_model_len: 32_768 }).contextLength, modelEntryFrom({ id: 'k', supports_image_in: true }).visionCapable], [32_768, true]);
	const info = { id: 'x', label: 'X', suggestedModels: [], requiresApiKey: true, supportsTools: true, visionModelPatterns: ['never'] };
	assert.equal(entrySupportsVision(info, [entry], 'vendor/new-one'), true, 'the catalog wins over the name rule');
	assert.equal(entrySupportsTools(info, [{ id: 'm', toolCapable: false }], 'm'), false);
}

// A catalog is fetched again after twelve hours, and kept when that fails.
{
	let now = 0;
	let calls = 0;
	let fail = false;
	const catalog = new ModelCatalog(async () => { calls++; if (fail) { throw new Error('offline'); } return [{ id: `model-${calls}` }]; }, () => now);
	await catalog.load('p', false);
	now = 11 * 3_600_000;
	assert.deepEqual([(await catalog.load('p', false))[0].id, catalog.isStale('p')], ['model-1', false]);
	now = 13 * 3_600_000;
	assert.equal(catalog.isStale('p'), true);
	assert.equal((await catalog.load('p', false))[0].id, 'model-2');
	now = 30 * 3_600_000;
	fail = true;
	assert.equal((await catalog.load('p', false))[0].id, 'model-2');
	await assert.rejects(catalog.load('p', true), /offline/);
}

// The starting model follows the live list; a chosen model that is gone is named with what to use.
{
	const { pickDefaultModel, missingModel, isListed } = await import(new URL('../out/providers/defaultModel.js', import.meta.url));
	const ids = (...list) => list.map(id => ({ id }));
	const info = (id, extra = {}) => ({ id, label: id, suggestedModels: [], requiresApiKey: true, supportsTools: true, toolModelPatterns: [], ...extra });
	const openai = ids('gpt-8.1-sol', 'gpt-8-sol', 'gpt-8.1-luna', 'gpt-9-sol-preview', 'gpt-6.2-sol');
	assert.equal(pickDefaultModel(info('openai'), openai, 'gpt-6.2-sol'), 'gpt-8.1-sol', 'the newest of the everyday line, and no preview');
	assert.equal(pickDefaultModel(info('openai'), undefined, 'gpt-6.2-sol'), 'gpt-6.2-sol', 'the fixed name until a list is there');
	assert.equal(pickDefaultModel(info('anthropic'), ids('claude-opus-7', 'claude-sonnet-6-1', 'claude-sonnet-5-6', 'claude-haiku-6'), 'claude-sonnet-5-6'), 'claude-sonnet-6-1');
	assert.equal(pickDefaultModel(info('gemini'), ids('models/gemini-5-flash', 'models/gemini-3.8-flash', 'models/gemini-5-argon'), 'gemini-3.8-flash'), 'models/gemini-5-flash');
	assert.equal(pickDefaultModel(info('zai', { partialCatalog: true }), ids('glm-5'), 'glm-4.7-flash'), 'glm-4.7-flash', 'a list known to be incomplete proves nothing');
	assert.equal(pickDefaultModel(info('openrouter'), [{ id: 'a/big-coder' }, { id: 'b/small-coder:free', free: true }], 'gone:free'), 'b/small-coder:free', 'a default never starts a bill');
	assert.equal(missingModel(info('openai'), openai, 'gpt-8-sol'), undefined);
	assert.deepEqual(missingModel(info('openai'), openai, 'gpt-5-sol'), { model: 'gpt-5-sol', replacement: 'gpt-8.1-sol' });
	assert.equal(missingModel(info('anthropic'), ids('claude-haiku-6', 'claude-opus-7'), 'claude-haiku-4-5').replacement, 'claude-haiku-6');
	assert.deepEqual([isListed('claude-haiku-4-5', ids('claude-haiku-4-5-20251001')), isListed('llama3', ids('llama3:latest')), isListed('gpt-4', ids('gpt-4o'))], [true, true, false]);
	assert.equal(missingModel(info('openai'), [], 'x'), undefined);
}

// The nearest model, by price class and then by version, where the wanted one cannot be had.
{
	const { closestModel } = await import(new URL('../out/providers/modelCost.js', import.meta.url));
	assert.equal(closestModel('gpt-5.4', ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.3-astra']), 'gpt-6.2-sol');
	assert.equal(closestModel('gpt-4o-mini', ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.3-astra']), 'gpt-6-luna');
	assert.equal(closestModel('x', []), undefined);
}

console.log('test-model-catalog: all assertions passed');
