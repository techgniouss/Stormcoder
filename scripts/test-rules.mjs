/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Unit test for src/rules.ts: ruleFiles entries are confined to the workspace folder.
import assert from 'node:assert/strict';
import Module from 'node:module';

const read = [];
const warnings = [];
const vscodeStub = {
	Uri: { joinPath: (base, ...parts) => ({ path: [base.path, ...parts].join('/') }) },
	window: { showWarningMessage: async m => { warnings.push(m); } },
	workspace: {
		workspaceFolders: [{ name: 'repo', uri: { path: '/repo' } }],
		getConfiguration: () => ({ get: k => (k === 'ruleFiles' ? ['AGENTS.md', 'sub/../ok.md', '../secret.md', 'a/../../x.md', '/etc/passwd', 'C:\\x.md'] : undefined) }),
		fs: { async readFile(uri) { read.push(uri.path); return new TextEncoder().encode('rule'); } },
	},
};
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { RulesProvider, rulesLimit } = await import(new URL('../out/rules.js', import.meta.url));
const rules = new RulesProvider();
await rules.getRules();
await rules.getRules();
assert.deepStrictEqual(read, ['/repo/AGENTS.md', '/repo/sub/../ok.md', '/repo/AGENTS.md', '/repo/sub/../ok.md']);
assert.equal(warnings.length, 4, 'each escaping entry is reported once');
assert.match(warnings[0], /inside the workspace folder/);
// The same text in two files is sent once; a file that only points at the other is left out; what does
// not fit is cut between lines and named, once.
{
	let files = { 'AGENTS.md': 'use tabs\r\nuse pnpm', 'CLAUDE.md': 'use tabs\nuse pnpm\n', 'x.md': '# Claude\n@AGENTS.md' };
	vscodeStub.workspace.getConfiguration = () => ({ get: k => (k === 'ruleFiles' ? ['AGENTS.md', 'CLAUDE.md', 'x.md'] : undefined) });
	vscodeStub.workspace.fs.readFile = async uri => {
		const text = files[uri.path.slice('/repo/'.length)];
		if (text === undefined) { throw new Error('ENOENT'); }
		return typeof text === 'string' ? new TextEncoder().encode(text) : text;
	};
	warnings.length = 0;
	assert.equal(await rules.getRules(), '# Rules from AGENTS.md\nuse tabs\r\nuse pnpm');
	files = { 'AGENTS.md': Array.from({ length: 3_000 }, (_, i) => `rule ${i}`).join('\n'), 'CLAUDE.md': 'never edit generated/' };
	const cut = await rules.getRules(12_000);
	assert.ok(cut.length < 12_200 && /rule \d+\n\n…\[AGENTS\.md was cut here/.test(cut), cut.slice(-200));
	await rules.getRules(12_000);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /AGENTS\.md \(the first \d+ of 3001 lines are used\), CLAUDE\.md \(not used at all\)/);
	assert.ok((await rules.getRules()).includes('never edit generated/'), 'both fit where the model has room');
	files = { 'AGENTS.md': new Uint8Array([0xff, 0xfe, ...Buffer.from('use tabs', 'utf16le')]) };
	assert.match(await rules.getRules(), /use tabs/);
	assert.equal(rulesLimit(17_400), 12_000);
	assert.equal(rulesLimit(160_000), 32_000);
}
console.log('test-rules: all assertions passed');
