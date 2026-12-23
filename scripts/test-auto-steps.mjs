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

const { extractSteps, recordChangeStart, recordChangeEnd, isSimpleRequest, isQuestionOnly, looksEnglish, reviewVerdictIsIssues } = await import(new URL('../out/auto/orchestrator.js', import.meta.url));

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
// Whatever is attached and whatever was said before, a question is answered, not planned.
{
	const after = { previousAssistant: '1. do a\n2. do b\n' + 'x'.repeat(700), historyLength: 9 };
	for (const ask of ['what does parseToken() do?', 'Explain @src/auth.ts', 'why is this button misaligned?', 'thanks, looks good', 'Thank you!', 'Was macht diese Funktion?', 'これは何をしますか？', 'why does this fail?\nError: x\n  at y\nany idea?']) {
		assert.equal(isSimpleRequest(ask, { ...after, hasContext: true, hasImages: true }), true, ask);
		assert.equal(isQuestionOnly(ask), true, ask);
	}
	for (const work of ['When I click Save nothing happens', 'Where the logo is, put our new icon', 'explain this function and fix it', 'why does the build fail? fix it', "why don't you rename it?", 'thanks, now add tests', 'what to do:\n- rename a\n- rename b']) {
		assert.equal(isQuestionOnly(work), false, work);
	}
	assert.equal(isSimpleRequest('rename the foo button label to Save', after), true, 'a small change of its own is not an answer to a plan');
	assert.equal(isSimpleRequest('sounds good, go ahead with the plan please', after), false);
}
// Triage is language-robust without a model call: English keyword lists prove nothing for other
// languages, so non-English text plans (never "simple") and multi-part signals are language-free.
for (const foreign of [
	'Crea una aplicación de inicio de sesión', // Spanish
	'Cambia el nombre del botón a Guardar', // Spanish, small but not English
	'Erstelle eine Datenbank für die Benutzer', // German
	'Benenne die Schaltfläche in Speichern um', // German
	'लॉगिन पेज बनाओ', // Hindi
	'बटन का नाम बदलकर सेव करो', // Hindi
	'创建一个登录页面', // Chinese
	'把按钮重命名为保存', // Chinese
	'ログインページを作成して', // Japanese
	'Создай страницу входа', // Russian
	'أنشئ صفحة تسجيل الدخول', // Arabic
]) {
	assert.equal(isSimpleRequest(foreign), false, foreign);
}
assert.equal(looksEnglish('rename the foo button label to Save'), true);
assert.equal(looksEnglish('把按钮重命名为保存'), false);
assert.equal(looksEnglish('Cambia el nombre del botón'), false);
// Language-independent signals: several sentences, code fences, or several paths plan even in English.
assert.equal(isSimpleRequest('rename the button. then fix the label'), false);
assert.equal(isSimpleRequest('rename it to Save。再改标签'), false);
assert.equal(isSimpleRequest('fix this: ```js\nx\n```'), false);
assert.equal(isSimpleRequest('rename src/a/foo.ts to src/b/bar.ts'), false);
assert.equal(isSimpleRequest('rename foo.ts to bar'), true);
// Verdict parsing tolerates case and markup, and only reads the last lines.
assert.equal(reviewVerdictIsIssues('x\n**Verdict: Issues**'), true);
assert.equal(reviewVerdictIsIssues('x\nVERDICT - PASS'), false);
assert.equal(reviewVerdictIsIssues('VERDICT: ISSUES\na\nb\nc\nd'), false);
// Decomposition needs at least four steps.
assert.equal(extractSteps('1. a\n2. b\n3. c').length, 3);

console.log('test-auto-steps: all assertions passed');
