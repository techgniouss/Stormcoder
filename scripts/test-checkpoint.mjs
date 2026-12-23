/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/agent/checkpoint.ts, what `/undo` restores a run's files with.
// Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-checkpoint.mjs
import assert from 'node:assert/strict';
import Module from 'node:module';

// The module only needs `vscode` for its default filesystem; every test passes its own.
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? { workspace: {} } : load.call(this, request, ...rest);
};
const { RunCheckpoint, describeRestore } = await import(new URL('../out/agent/checkpoint.js', import.meta.url));

/** An in-memory filesystem with the three calls a restore makes; `trashed` records deletes. */
function memoryFs(initial) {
	const files = new Map(Object.entries(initial));
	const trashed = [];
	return {
		files, trashed,
		async readFile(uri) {
			if (!files.has(uri.path)) { throw new Error('ENOENT'); }
			return new TextEncoder().encode(files.get(uri.path));
		},
		async writeFile(uri, bytes) { files.set(uri.path, new TextDecoder().decode(bytes)); },
		async delete(uri, options) { trashed.push({ path: uri.path, useTrash: options?.useTrash }); files.delete(uri.path); },
	};
}
const uri = path => ({ path, toString: () => `file://${path}` });

{
	const cp = new RunCheckpoint();
	assert.strictEqual(cp.isEmpty, true);
	// a.ts edited twice (the first "before" must win), b.ts created, c.ts edited then changed
	// again by the user after the run, d.ts edited.
	cp.record({ uri: uri('a.ts'), path: 'a.ts', before: 'A0', after: 'A1' });
	cp.record({ uri: uri('a.ts'), path: 'a.ts', before: 'A1', after: 'A2' });
	cp.record({ uri: uri('b.ts'), path: 'b.ts', before: undefined, after: 'B1' });
	cp.record({ uri: uri('c.ts'), path: 'c.ts', before: 'C0', after: 'C1' });
	cp.record({ uri: uri('d.ts'), path: 'd.ts', before: 'D0', after: 'D1' });
	assert.deepStrictEqual(cp.describe(), ['a.ts', 'b.ts (new)', 'c.ts', 'd.ts']);

	// What the "Changed files" list shows: the run's net effect per file, not each write's.
	assert.deepStrictEqual(cp.stats().slice(0, 2), [
		{ path: 'a.ts', created: false, added: 1, removed: 1 },
		{ path: 'b.ts', created: true, added: 1, removed: 0 },
	]);

	const fs = memoryFs({ 'a.ts': 'A2', 'b.ts': 'B1', 'c.ts': 'C1 plus the user\'s own edit', 'd.ts': 'D1' });
	fs.writeFile = (orig => async (u, b) => { if (u.path === 'd.ts') { throw new Error('read-only'); } return orig(u, b); })(fs.writeFile);
	const report = await cp.restore(fs);
	assert.deepStrictEqual(report, {
		restored: ['a.ts'],
		removed: ['b.ts'],
		skipped: ['c.ts'],
		failed: ['d.ts (read-only)'],
	});
	assert.deepStrictEqual([...fs.files.entries()], [['a.ts', 'A0'], ['c.ts', 'C1 plus the user\'s own edit'], ['d.ts', 'D1']],
		'restored to the pre-run text; the user\'s later edit is kept');
	assert.deepStrictEqual(fs.trashed, [{ path: 'b.ts', useTrash: true }], 'created files go to the trash, not oblivion');
	assert.strictEqual(describeRestore(report),
		'Undo: restored a.ts; moved the new file(s) b.ts to the trash; left c.ts alone because they changed after the run; could not restore d.ts (read-only).');
}

// A file deleted since the run is "changed since" too — recreating it would undo the user.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('gone.ts'), path: 'gone.ts', before: 'G0', after: 'G1' });
	const report = await cp.restore(memoryFs({}));
	assert.deepStrictEqual(report.skipped, ['gone.ts']);
	assert.strictEqual(describeRestore({ restored: [], removed: [], skipped: [], failed: [] }), 'Undo: nothing to restore.');
}

// A file with a BOM (as edit_file records it) is not "changed since" just because the restore
// read decoded the BOM away; it is restored with its original text.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('bom.ps1'), path: 'bom.ps1', before: '﻿old', after: '﻿new' });
	const fs = memoryFs({ 'bom.ps1': '﻿new' });
	const report = await cp.restore(fs);
	assert.deepStrictEqual(report.skipped, []);
	assert.deepStrictEqual(report.restored, ['bom.ps1']);
}

// The user saved the file between two of the run's edits: their version is what comes back, never
// the text from before the run, which would drop their line without a word.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('a.ts'), path: 'a.ts', before: '1\n2\n3', after: 'ONE\n2\n3' });
	cp.record({ uri: uri('a.ts'), path: 'a.ts', before: 'ONE\n2\n3\nmine', after: 'ONE\nTWO\n3\nmine' });
	cp.record({ uri: uri('a.ts'), path: 'a.ts', before: 'ONE\nTWO\n3\nmine', after: 'ONE\nTWO\nTHREE\nmine' });
	const fs = memoryFs({ 'a.ts': 'ONE\nTWO\nTHREE\nmine' });
	const report = await cp.restore(fs);
	assert.strictEqual(fs.files.get('a.ts'), 'ONE\n2\n3\nmine', 'the user\'s line is still there');
	assert.deepStrictEqual([report.restored, report.shared], [['a.ts'], ['a.ts']]);
	assert.deepStrictEqual(fs.trashed, [{ path: 'a.ts', useTrash: true }], 'and the replaced version can be had back');
	assert.match(describeRestore(report), /kept the changes you or another chat made to a\.ts during the run/);
}

// Two chats in one folder: A edits, B edits, A edits. Undo in A keeps B's edit; Undo in B then works too.
{
	const a = new RunCheckpoint();
	const b = new RunCheckpoint();
	a.record({ uri: uri('s.ts'), path: 's.ts', before: '0', after: 'A1' });
	b.record({ uri: uri('s.ts'), path: 's.ts', before: 'A1', after: 'A1 B' });
	a.record({ uri: uri('s.ts'), path: 's.ts', before: 'A1 B', after: 'A2 B' });
	const fs = memoryFs({ 's.ts': 'A2 B' });
	await a.restore(fs);
	assert.strictEqual(fs.files.get('s.ts'), 'A1 B');
	await b.restore(fs);
	assert.strictEqual(fs.files.get('s.ts'), 'A1');
}

// A file the user deleted and the run made again was not there: Undo takes the new one away.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('x.ts'), path: 'x.ts', before: 'old', after: 'new' });
	cp.record({ uri: uri('x.ts'), path: 'x.ts', before: undefined, after: 'again' });
	const fs = memoryFs({ 'x.ts': 'again' });
	assert.deepStrictEqual((await cp.restore(fs)).removed, ['x.ts']);
}

// A formatter ran after the edit (a hook, or a command in a folder that cannot be watched): what it
// did belongs to the run. What the user did before it does not.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('f.ts'), path: 'f.ts', before: 'F0', after: 'F1' });
	cp.record({ uri: uri('u.ts'), path: 'u.ts', before: 'U0', after: 'U1' });
	cp.record({ uri: uri('o.ts'), path: 'o.ts', before: 'O0', after: 'O1' });
	cp.record({ uri: uri('n.ts'), path: 'n.ts', before: undefined, after: 'N1' });
	const fs = memoryFs({ 'f.ts': 'F1', 'u.ts': 'U1 and the user', 'o.ts': 'O1', 'n.ts': 'N1' });
	const before = await cp.untouched(fs);
	fs.files.set('f.ts', 'F1;');
	fs.files.set('u.ts', 'U1 and the user;');
	fs.files.set('o.ts', 'another chat');
	fs.files.delete('n.ts');
	assert.strictEqual(await cp.absorb(before, u => u.path === 'o.ts', fs), true);
	const report = await cp.restore(fs);
	assert.deepStrictEqual([report.restored, report.skipped], [['f.ts'], ['u.ts', 'o.ts']]);
	assert.deepStrictEqual([fs.files.get('f.ts'), fs.files.get('u.ts'), fs.files.get('o.ts')], ['F0', 'U1 and the user;', 'another chat']);
}

// A file another program holds open is not "changed since": it says so, and a second try works.
{
	const cp = new RunCheckpoint();
	cp.record({ uri: uri('l.ts'), path: 'l.ts', before: 'L0', after: 'L1' });
	const fs = memoryFs({ 'l.ts': 'L1' });
	const read = fs.readFile;
	fs.readFile = async () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
	const report = await cp.restore(fs);
	assert.deepStrictEqual([report.skipped, report.failed], [[], ['l.ts (EBUSY: resource busy or locked)']]);
	fs.readFile = read;
	assert.deepStrictEqual((await cp.restore(fs)).restored, ['l.ts']);
}

console.log('test-checkpoint: all assertions passed');
