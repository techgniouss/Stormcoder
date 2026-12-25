/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The file tools where a model's text and the file on disk do not quite agree: line endings, tabs
// against spaces, the last line, paths from outside the project, other products' argument names and
// OpenAI's apply_patch format. In-memory workspace, POSIX or Windows shaped.
import assert from 'node:assert/strict';
import Module from 'node:module';

let root = '/repo';
let settings = {};
const files = new Map();
const uri = fsPath => ({ fsPath, path: fsPath, scheme: 'memory', toString: () => fsPath });
const joinPath = (base, ...parts) => {
	const segments = [];
	for (const seg of `${base.fsPath}/${parts.join('/')}`.replace(/\\/g, '/').split('/')) {
		if (seg === '..') { segments.pop(); } else if (seg && seg !== '.') { segments.push(seg); }
	}
	return uri(/^[A-Z]:/i.test(root) ? segments.join('\\') : `/${segments.join('/')}`);
};
const missing = u => Object.assign(new Error(`ENOENT: ${u.fsPath}`), { code: 'FileNotFound' });
const vscodeStub = {
	workspace: {
		get workspaceFolders() { return [{ uri: uri(root), name: 'repo', index: 0 }]; },
		isTrusted: true,
		getConfiguration: () => ({ get: key => settings[key] }),
		fs: {
			async readFile(u) { if (!files.has(u.fsPath)) { throw missing(u); } return new TextEncoder().encode(files.get(u.fsPath)); },
			async writeFile(u, bytes) { files.set(u.fsPath, new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)); },
			async stat(u) {
				if (files.has(u.fsPath)) { return { type: 1, size: files.get(u.fsPath).length }; }
				if ([...files.keys()].some(f => f.startsWith(`${u.fsPath}/`) || f.startsWith(`${u.fsPath}\\`))) { return { type: 2, size: 0 }; }
				throw missing(u);
			},
		},
	},
	window: {}, FileType: { File: 1, Directory: 2 }, Uri: { file: uri, joinPath },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest); };
const { executeTool, normalizeToolCall } = await import(new URL('../out/agent/tools.js', import.meta.url));
const { expandPatch } = await import(new URL('../out/agent/applyPatch.js', import.meta.url));

let asked = [];
const writes = [];
let answer = { approved: true };
const approver = { confirm: async r => { asked.push(r); return answer; }, ask: async () => '', recordWrite: w => writes.push(w) };
const reset = entries => { files.clear(); asked = []; writes.length = 0; Object.entries(entries).forEach(([k, v]) => files.set(k, v)); };
const run = (name, args) => executeTool({ id: '1', name, args }, approver);
/** Runs a patch the way the loop does: translated first, then one call after the other. */
const patch = async text => {
	const results = [];
	for (const call of expandPatch({ id: 'p', name: 'apply_patch', args: { input: text } })) { results.push(await executeTool(call, approver)); }
	return results;
};

settings = { 'guardrails.approval': 'yolo' };

// 1. The same edit does the same thing in an LF and a CRLF file.
for (const eol of ['\n', '\r\n']) {
	const f = lines => lines.join('\n').replace(/\n/g, eol);
	reset({ '/repo/a.ts': f(['export function a() {', '  if (x) {', '    go();', '  }', '}', '']) });
	const midLine = await run('edit_file', { path: 'a.ts', oldText: 'function a() {\n  if (x) {', newText: 'function b() {\n  if (y) {' });
	assert.strictEqual(midLine.isError, false, midLine.result);
	assert.strictEqual(files.get('/repo/a.ts'), f(['export function b() {', '  if (y) {', '    go();', '  }', '}', '']));

	reset({ '/repo/a.ts': f(['if (a) {', '  x();', '}', '  if (a) {', '    x();', '  }', '']) });
	const byIndent = await run('edit_file', { path: 'a.ts', oldText: '  if (a) {\n    x();\n  }', newText: '  if (b) {\n    x();\n  }' });
	assert.strictEqual(byIndent.isError, false, byIndent.result);
	assert.strictEqual(files.get('/repo/a.ts'), f(['if (a) {', '  x();', '}', '  if (b) {', '    x();', '  }', '']), 'indentation makes it unique');

	assert.doesNotMatch((await run('read_file', { path: 'a.ts' })).result, /\r/, 'no carriage returns are sent to the model');
}

// 2. Overwriting a CRLF file with the LF text a model writes keeps the file's line endings.
{
	reset({ '/repo/w.txt': 'one\r\ntwo\r\nthree\r\n', '/repo/u.txt': 'one\ntwo\n' });
	assert.match((await run('write_file', { path: 'w.txt', content: 'one\n2\nthree\n' })).result, /keeping its CRLF/);
	assert.strictEqual(files.get('/repo/w.txt'), 'one\r\n2\r\nthree\r\n');
	await run('write_file', { path: 'u.txt', content: 'one\n2\n' });
	assert.strictEqual(files.get('/repo/u.txt'), 'one\n2\n');
}

// 3. Spaces written for a file indented with tabs, and the reverse, become the file's own; what cannot be
//    worked out is refused with the real lines instead of written as a mixture Python rejects.
{
	reset({ '/repo/t.py': 'def f():\n\tif a:\n\t\tgo()\n\treturn 1\n' });
	const tabs = await run('edit_file', { path: 't.py', oldText: '    if a:\n        go()', newText: '    if a:\n        go()\n        for x in y:\n            stop()' });
	assert.strictEqual(tabs.isError, false, tabs.result);
	assert.strictEqual(files.get('/repo/t.py'), 'def f():\n\tif a:\n\t\tgo()\n\t\tfor x in y:\n\t\t\tstop()\n\treturn 1\n');
	assert.match(tabs.result, /The result:\n {5}2→\tif a:\n {5}3→\t\tgo\(\)/, 'the outcome is shown');

	reset({ '/repo/s.py': 'def f():\n  if a:\n    go()\n' });
	await run('edit_file', { path: 's.py', oldText: '\tif a:\n\t\tgo()', newText: '\tif b:\n\t\tgo()\n\t\tstop()' });
	assert.strictEqual(files.get('/repo/s.py'), 'def f():\n  if b:\n    go()\n    stop()\n');

	// The block sits one level deeper in the file than the model wrote it.
	reset({ '/repo/d.py': 'class A:\n\tdef f():\n\t\tif a:\n\t\t\tgo()\n' });
	await run('edit_file', { path: 'd.py', oldText: '    if a:\n        go()', newText: '    if b:\n        go()' });
	assert.strictEqual(files.get('/repo/d.py'), 'class A:\n\tdef f():\n\t\tif b:\n\t\t\tgo()\n');

	const odd = 'def f():\n\tif a:\n\t\t\tgo()\n\t\tdone()\n';
	reset({ '/repo/o.py': odd });
	const refused = await run('edit_file', { path: 'o.py', oldText: '    if a:\n        go()\n        done()', newText: '    if a:\n        stop()' });
	assert.strictEqual(refused.isError, true);
	assert.match(refused.result, /2→\tif a:\n {5}3→\t\t\tgo\(\)/);
	assert.strictEqual(files.get('/repo/o.py'), odd, 'nothing was written');
}

// 4. The last line of a file without a final line break can be edited by a text that has one.
{
	reset({ '/repo/e.txt': 'one\ntwo' });
	const got = await run('edit_file', { path: 'e.txt', oldText: 'two\n', newText: 'three\n' });
	assert.strictEqual(got.isError, false, got.result);
	assert.strictEqual(files.get('/repo/e.txt'), 'one\nthree');
}

// 5. A page far into a file that is larger than what one read decodes.
{
	reset({ '/repo/big.log': Array.from({ length: 60_000 }, (_, i) => `row ${i + 1} ${'x'.repeat(30)}`).join('\n') });
	const far = await run('read_file', { path: 'big.log', offset: 50_000, limit: 2 });
	assert.match(far.result, /^ 50000→row 50000 x+\n 50001→row 50001 x+\n\n\[file has 60000 lines; showing 50000–50001/);
	assert.match((await run('read_file', { path: 'big.log', offset: 60_000 })).result, /60000→row 60000[\s\S]*End of file reached/);
	assert.match((await run('read_file', { path: 'big.log', offset: 70_000 })).result, /file has 60000 lines; offset 70000 is past the end/);
}

// 6. A path outside the project is an error that names the project, never a copy inside it.
{
	reset({ '/repo/src/a.ts': 'x\n', '/repo/tmp/keep': 'x' });
	for (const p of ['/tmp/scratch.txt', '/home/me/other/a.ts', '~/notes.txt', 'C:/Users/me/a.ts', '/nowhere/a.ts']) {
		for (const [name, args] of [['write_file', { path: p, content: 'x' }], ['read_file', { path: p }], ['edit_file', { path: p, oldText: 'x', newText: 'y' }]]) {
			const got = await run(name, args);
			assert.strictEqual(got.isError, true, `${name} ${p}`);
			assert.match(got.result, /outside the workspace \(\/repo\)/);
		}
	}
	assert.strictEqual(files.size, 2, 'nothing was created');
	assert.strictEqual((await run('read_file', { path: '/repo/src/a.ts' })).isError, false);
	assert.strictEqual((await run('read_file', { path: '/src/a.ts' })).isError, false, 'a stray leading slash before a real folder of the project');
}

// 7. Git Bash, WSL and Cygwin spellings of a Windows path reach the real file.
{
	root = 'C:\\Users\\me\\repo';
	for (const p of ['/c/Users/me/repo/src/a.ts', '/mnt/c/Users/me/repo/src/a.ts', '/cygdrive/c/users/me/repo/src/a.ts', 'c:/Users/me/repo/src/a.ts', 'C:\\Users\\me\\repo\\src\\a.ts']) {
		reset({ 'C:\\Users\\me\\repo\\src\\a.ts': 'old\n' });
		const got = await run('write_file', { path: p, content: 'new\n' });
		assert.strictEqual(got.isError, false, `${p}: ${got.result}`);
		assert.deepStrictEqual([...files], [['C:\\Users\\me\\repo\\src\\a.ts', 'new\n']], p);
	}
	assert.strictEqual((await run('write_file', { path: '/d/other/a.ts', content: 'x' })).isError, true);
	assert.strictEqual((await run('write_file', { path: '/c/Users/me/repo/../secret', content: 'x' })).isError, true, '`..` still cannot leave');
	root = '/repo';
}

// 8. Arguments other products express differently.
{
	const args = (name, a) => { const c = normalizeToolCall({ id: '1', name, args: a }); return { name: c.name, ...c.args }; };
	assert.deepStrictEqual(args('read_file', { path: 'a', start_line: 10, end_line: 20 }), { name: 'read_file', path: 'a', offset: 10, limit: 11 });
	assert.deepStrictEqual(args('read_file', { path: 'a', end_line: 20 }), { name: 'read_file', path: 'a', limit: 20 });
	assert.deepStrictEqual(args('read_file', { path: 'a', offset: 5, limit: 3, end_line: 99 }), { name: 'read_file', path: 'a', offset: 5, limit: 3 });
	assert.deepStrictEqual(args('str_replace_based_edit_tool', { command: 'view', path: 'a', view_range: [3, 4] }), { name: 'read_file', command: 'view', path: 'a', offset: 3, limit: 2 });
	assert.deepStrictEqual(args('grep', { pattern: 'a|b', path: 'src' }), { name: 'search_files', query: 'a|b', path: 'src', isRegex: true });
	assert.deepStrictEqual(args('glob', { path: 'src', pattern: '*.ts' }), { name: 'glob_files', path: 'src', pattern: '*.ts' });
	assert.deepStrictEqual(args('glob_files', { path: 'src/*.ts' }), { name: 'glob_files', pattern: 'src/*.ts' });
}

// 9. apply_patch: each file becomes an ordinary call, so approval, diff, Undo and the guardrails are those
//    of edit_file and write_file.
const begin = '*** Begin Patch\n';
const end = '\n*** End Patch';
{
	settings = { 'guardrails.approval': 'always', 'guardrails.protectedPaths': ['.env'] };
	reset({ '/repo/a.ts': 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n', '/repo/b.ts': 'x\n' });
	const text = `${begin}*** Update File: a.ts\n@@ const\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const bb = 21;\n const c = 3;\n*** Add File: src/new.ts\n+export {};\n+\n*** Update File: b.ts\n@@\n-x\n+y${end}`;
	const calls = expandPatch({ id: 'p', name: 'apply_patch', args: { input: text }, signature: 'sig' });
	assert.deepStrictEqual(calls.map(c => [c.name, c.args.path, c.signature]), [['edit_file', 'a.ts', 'sig'], ['write_file', 'src/new.ts', undefined], ['edit_file', 'b.ts', undefined]]);
	const results = await patch(text);
	assert.ok(results.every(r => !r.isError), JSON.stringify(results));
	assert.strictEqual(files.get('/repo/a.ts'), 'const a = 1;\r\nconst b = 20;\r\nconst bb = 21;\r\nconst c = 3;\r\n');
	assert.strictEqual(files.get('/repo/src/new.ts'), 'export {};\n\n');
	assert.strictEqual(files.get('/repo/b.ts'), 'y\n');
	assert.deepStrictEqual(asked.map(r => r.title), ['Edit a.ts?', 'Create src/new.ts?', 'Edit b.ts?'], 'every file is asked about');
	assert.match(asked[0].preview, /-const b = 2;[\s\S]*\+const b = 20;/);
	assert.deepStrictEqual(writes.map(w => w.path), ['a.ts', 'src/new.ts', 'b.ts'], 'every write can be undone');

	answer = { approved: false };
	reset({ '/repo/b.ts': 'x\n' });
	assert.match((await patch(`${begin}*** Update File: b.ts\n@@\n-x\n+y${end}`))[0].result, /denied/);
	assert.strictEqual(files.get('/repo/b.ts'), 'x\n');
	answer = { approved: true };

	reset({ '/repo/.env': 'K=1\n' });
	for (const section of ['*** Update File: .env\n@@\n-K=1\n+K=2', '*** Add File: .env\n+K=2', '*** Add File: ../out.txt\n+x', '*** Add File: /etc/x\n+x']) {
		const [got] = await patch(begin + section + end);
		assert.strictEqual(got.isError, true, section);
	}
	assert.strictEqual(asked.length, 0, 'the guardrails refuse before anybody is asked');
	assert.deepStrictEqual([...files], [['/repo/.env', 'K=1\n']]);
}
settings = { 'guardrails.approval': 'yolo' };
{
	// Whole lines only: a removed line never matches the start of a longer one.
	reset({ '/repo/l.ts': 'return ab;\nreturn a;\n' });
	const [got] = await patch(`${begin}*** Update File: l.ts\n@@\n-return a\n+return z${end}`);
	assert.strictEqual(got.isError, true);
	assert.strictEqual((await patch(`${begin}*** Update File: l.ts\n@@\n-return a;${end}`))[0].isError, false);
	assert.strictEqual(files.get('/repo/l.ts'), 'return ab;\n', 'a line removed for nothing takes its line break along');

	// What has no ordinary call behind it is refused by file, and the rest still runs.
	reset({ '/repo/a.ts': 'a\n', '/repo/b.ts': 'b\n' });
	const mixed = await patch(`${begin}*** Delete File: a.ts\n*** Update File: b.ts\n@@\n-b\n+c${end}`);
	assert.match(mixed[0].result, /Deleting a\.ts .*run_command/);
	assert.strictEqual(files.get('/repo/b.ts'), 'c\n');
	assert.match((await patch(`${begin}*** Update File: a.ts\n*** Move to: z.ts\n@@\n-a\n+b${end}`))[0].result, /Moving a\.ts/);
	assert.match((await patch(`${begin}*** Update File: a.ts\n@@\n+b${end}`))[0].result, /only adds lines/);
	assert.match((await patch(`${begin}*** Update File: a.ts\n@@\n-a\n+b`))[0].result, /may have been cut off/);
	assert.match((await patch(`${begin}${end}`))[0].result, /names no file/);
	assert.strictEqual(files.get('/repo/a.ts'), 'a\n');
	assert.strictEqual(files.has('/repo/z.ts'), false);

	// The same patch through the shell, in the three ways Codex models write it; ordinary commands and files are left alone.
	const body = `${begin}*** Update File: b.ts\n@@\n-c\n+d${end}`;
	for (const command of [`apply_patch <<'EOF'\n${body}\nEOF`, ['apply_patch', body], ['bash', '-lc', `apply_patch <<EOF\n${body}\nEOF\n`]]) {
		assert.deepStrictEqual(expandPatch({ id: '1', name: 'shell', args: { command } }).map(c => c.name), ['edit_file']);
	}
	for (const call of [{ id: '1', name: 'run_command', args: { command: `echo hi; apply_patch <<EOF\n${body}\nEOF` } }, { id: '1', name: 'write_file', args: { path: 'fix.patch', content: body } }, { id: '1', name: 'bash', args: { command: 'npm test' } }]) {
		assert.deepStrictEqual(expandPatch(call), [call]);
	}
}

console.log('test-file-tools: all assertions passed');
