import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { byCheapest, cheapestModel, costTier } = require('../out/providers/modelCost.js');

assert.deepStrictEqual(byCheapest(['gpt-5.5', 'gpt-5.4-mini', 'gpt-5.4', 'gpt-5-nano']), ['gpt-5-nano', 'gpt-5.4-mini', 'gpt-5.4', 'gpt-5.5']);
assert.strictEqual(cheapestModel(['claude-opus-4', 'claude-haiku-4-5', 'claude-sonnet-4']), 'claude-haiku-4-5');
assert.strictEqual(cheapestModel(['o3-pro', 'gpt-5.4']), 'gpt-5.4', 'a premium model loses to a standard one');
assert.strictEqual(cheapestModel(['a-mini', 'b-mini'], new Set(['a-mini'])), 'b-mini', 'excluded models are skipped');
assert.strictEqual(cheapestModel([], new Set()), undefined);
assert.ok(costTier('gemini-2.5-flash-lite') < costTier('gemini-2.5-flash'));
console.log('test-model-cost: all assertions passed');
