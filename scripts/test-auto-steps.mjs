// Unit test for the pure helpers in src/auto/orchestrator.ts: plan step extraction and
// which recorded changes reach the reviewer.
import assert from 'node:assert/strict';
import Module from 'node:module';

const vscodeStub = {
	workspace: { getConfiguration: () => ({ get: () => undefined, async update() { } }) },
	ConfigurationTarget: { Global: 1 },
};
const load = Module._load;
Module._load = (request, parent, isMain) => request === 'vscode' ? vscodeStub : load(request, parent, isMain);

const { extractSteps, recordChangeStart, recordChangeEnd, isSimpleRequest, isQuestionOnly, reviewVerdictIsIssues } = await import(new URL('../out/auto/orchestrator.js', import.meta.url));

// Only top-level numbered items; indented sub-items and a Risks list are not steps.
assert.deepStrictEqual(extractSteps([
	'Plan:',
	'1. Add the parser',
	'   1. nested detail',
	'2) Wire it up',
	'',
	'Risks:',
	'1. It might break',
].join('\n')), ['Add the parser', 'Wire it up']);
assert.equal(extractSteps(Array.from({ length: 30 }, (_, i) => `${i + 1}. step ${i + 1}`).join('\n')).length, 12);

// A refused write never reaches the reviewer; a successful one does.
{
	const sink = { narration: [], changes: [], pending: new Map() };
	const bad = { id: 'a', name: 'write_file', args: { path: 'x.ts', content: 'nope' } };
	const good = { id: 'b', name: 'write_file', args: { path: 'y.ts', content: 'yes' } };
	recordChangeStart(sink, bad);
	recordChangeStart(sink, good);
	recordChangeEnd(sink, bad, 'refused', true);
	recordChangeEnd(sink, good, 'ok', false);
	assert.equal(sink.changes.length, 1);
	assert.ok(sink.changes[0].includes('y.ts'));
}

// Triage: a one-liner skips plan and review; long, multi-part or big-work asks do not.
assert.equal(isSimpleRequest('rename the foo button label to Save'), true);
assert.equal(isSimpleRequest('refactor the auth module'), false);
assert.equal(isSimpleRequest('fix a\nand b'), false);
assert.equal(isSimpleRequest('x'.repeat(400)), false);
assert.equal(isSimpleRequest(''), false);

// Triage is an allow-list: big-work verbs, multi-asks, context, images and a plan awaiting a go-ahead all plan.
for (const big of ['build a login page', 'add auth to the app', 'set up a database', 'create a website', 'integrate stripe', 'fix the typo and then update the docs', '1. rename x 2. rename y']) {
	assert.equal(isSimpleRequest(big), false, big);
}
assert.equal(isSimpleRequest('rename the foo button label to Save', { hasContext: true }), false);
assert.equal(isSimpleRequest('rename the foo button label to Save', { hasImages: true }), false);
assert.equal(isSimpleRequest('yes', { previousAssistant: '1. do a\n2. do b\nShall I proceed?' }), false);
assert.equal(isSimpleRequest('do it', { historyLength: 12 }), false);
assert.equal(isSimpleRequest('rename the foo button label to Save', { previousAssistant: 'Done.', historyLength: 2 }), true);
// A question is answered directly, without the must-do-work nudge.
assert.equal(isQuestionOnly('why does the build fail?'), true);
assert.equal(isQuestionOnly('can you fix the build?'), false);
assert.equal(isSimpleRequest('why does the build fail?'), true);
// Verdict parsing tolerates case and markup, and only reads the last lines.
assert.equal(reviewVerdictIsIssues('x\n**Verdict: Issues**'), true);
assert.equal(reviewVerdictIsIssues('x\nVERDICT - PASS'), false);
assert.equal(reviewVerdictIsIssues('VERDICT: ISSUES\na\nb\nc\nd'), false);
// Decomposition needs at least four steps.
assert.equal(extractSteps('1. a\n2. b\n3. c').length, 3);

console.log('test-auto-steps: all assertions passed');
