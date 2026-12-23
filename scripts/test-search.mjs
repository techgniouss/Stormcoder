/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// search_files and glob_files through the real tool layer on the real host: globs written the way
// models write them, the `path` argument, what bounds a scan, and a regular expression that would
// never come back. Everything runs without ripgrep, and the searches again with it when it exists.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-search-')));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(root, 'host/vscode.ts'))};\nexport { configureHost } from ${JSON.stringify(path.join(root, 'host/env.ts'))};\n`);
await esbuild.build({ entryPoints: [entry], outfile: path.join(tmp, 'host.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const require = createRequire(import.meta.url);
const vs = require(path.join(tmp, 'host.cjs'));

const ws = path.join(tmp, 'ws');
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true }); fs.writeFileSync(path.join(ws, rel), text); };
write('top.ts', 'NEEDLE top\n');
write('src/a.ts', 'one\ntwo NEEDLE\nthree\nfour\nfive NEEDLE\nsix\n');
write('src/deep/b.tsx', 'NEEDLE b\n');
write('src/app/[id]/page.tsx', 'NEEDLE route\n');
write('src/app/i/page.tsx', 'NEEDLE class\n');
write('build/tool.mjs', 'NEEDLE build\n');
write('lib/other.js', 'nothing here\n');

vs.configureHost({
	appRoot: root, userDataDir: path.join(tmp, 'data'), workspaceFolder: ws, workspaceTrusted: true, uriScheme: 't', appVersion: 't',
	request: async () => undefined, notify: () => { }, postToView: () => { }, setViewHtml: () => { }, openExternal: async () => true,
	readClipboard: async () => '', writeClipboard: async () => { }, encrypt: s => Buffer.from(s), decrypt: b => String(b),
});
vs.createContext();
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vs : load.apply(this, [request, ...rest]); };

const tools = require('../out/agent/tools.js');
const search = require('../out/agent/search.js');
const approver = { confirm: async () => ({ approved: true }), ask: async () => '' };
const run = async (name, args, signal) => tools.executeTool({ id: '1', name, args }, approver, undefined, undefined, signal);
const filesIn = result => [...new Set(result.split('\n').filter(l => /^\S+:\d+[:-]/.test(l)).map(l => l.split(':')[0]))].sort();
const fullPath = process.env.PATH;
const withRipgrep = !!vs.workspace.findTextInFiles;
const plain = { caseSensitive: false, context: 0, filesOnly: false };

const DEFAULT = { protectedPaths: ['.git', '.env', '.ssh'], deniedCommands: [], allowedCommands: [] };

for (const engine of withRipgrep ? ['scan', 'ripgrep'] : ['scan']) {
	process.env.PATH = engine === 'scan' ? '/nonexistent' : fullPath;
	assert.strictEqual(!!vs.workspace.findTextInFiles, engine === 'ripgrep');

	// 0. Private files behind a link, of a folder or their own: what counts is where it leads.
	write('kept/.ssh/config', 'Host hunter2\n');
	write('kept/open/notes.md', 'hunter2 in the open\n');
	write('.env', 'TOKEN=hunter2\n');
	let links = true;
	try {
		fs.symlinkSync(path.join(ws, 'kept', '.ssh'), path.join(ws, 'conf'), 'junction');
		fs.symlinkSync(path.join(ws, 'kept', 'open'), path.join(ws, 'open'), 'junction');
		fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'notes.txt'));
	} catch { links = false; }
	if (links) {
		const strict = { ...DEFAULT, approval: 'auto-edits' };
		const find = async (args, allowed) => (await tools.executeTool({ id: '1', name: 'search_files', args: { query: 'hunter2', ...args } }, { ...approver, allowedBefore: s => s === allowed }, strict)).result;
		for (const args of [{ path: 'conf' }, { path: 'conf', isRegex: true }, { path: 'conf', context: 1 }, { path: 'conf/config' }, { glob: 'conf/**' }, { path: 'notes.txt' }, { glob: '*.txt' }, { path: 'conf', filesOnly: true }]) {
			assert.ok(!/Host hunter2|TOKEN/.test(await find(args)), `${engine} ${JSON.stringify(args)}`);
		}
		assert.match(await find({ path: 'conf' }), /private files are not searched: conf\/config/);
		assert.match(await find({ path: 'open' }), /open\/notes\.md:1: hunter2 in the open/);
		assert.match(await find({ path: 'conf' }, 'read_private:kept/.ssh/config'), /Host hunter2/);
	}
	for (const name of ['conf', 'open', 'notes.txt', '.env', 'kept']) { fs.rmSync(path.join(ws, name), { recursive: true, force: true }); }

	// 1. Globs the way ripgrep and other agents take them.
	const all = ['src/a.ts', 'src/app/[id]/page.tsx', 'src/app/i/page.tsx', 'src/deep/b.tsx'];
	for (const [glob, want] of [
		['*.ts', ['src/a.ts', 'top.ts']],
		['src', all], ['src/', all], ['./src/**', all], ['src\\**\\*.ts', ['src/a.ts']], [`${ws}/src/**`, all], ['/src/**', all],
		['*.ts,*.tsx', [...all, 'top.ts']],
		['src/app/[id]/*.tsx', ['src/app/[id]/page.tsx']],
		['**/[id]/*.tsx', ['src/app/[id]/page.tsx', 'src/app/i/page.tsx']],
		['build/**', ['build/tool.mjs']],
		['deep', ['src/deep/b.tsx']],
	]) {
		const got = await run('search_files', { query: 'NEEDLE', glob });
		assert.deepStrictEqual(filesIn(got.result), want, `${engine}: ${glob}: ${got.result}`);
		const listed = await run('glob_files', { pattern: glob });
		assert.ok(want.every(f => listed.result.split('\n').includes(f)), `glob_files ${glob}: ${listed.result}`);
	}

	// 2. `path` is a folder or a single file, alone or with a glob.
	assert.deepStrictEqual(filesIn((await run('search_files', { query: 'NEEDLE', path: 'src/deep' })).result), ['src/deep/b.tsx']);
	assert.deepStrictEqual(filesIn((await run('search_files', { query: 'NEEDLE', path: 'src', glob: '*.ts' })).result), ['src/a.ts']);
	assert.deepStrictEqual(filesIn((await run('search_files', { query: 'NEEDLE', path: 'src/app/[id]/page.tsx' })).result), ['src/app/[id]/page.tsx']);
	assert.deepStrictEqual(filesIn((await run('search_files', { query: 'NEEDLE', path: path.join(ws, 'src'), glob: 'src/deep/**' })).result), ['src/deep/b.tsx']);
	assert.match((await run('search_files', { query: 'NEEDLE', path: 'nowhere' })).result, /There is no file or folder "nowhere"/);
	assert.match((await run('glob_files', { path: 'src', pattern: '*.tsx' })).result, /src\/deep\/b\.tsx/);

	// 3. "No such files" is not the same as "not used anywhere", and nothing leaves the workspace.
	assert.match((await run('search_files', { query: 'NEEDLE', glob: '*.py' })).result, /There are no files to search in \*\.py/);
	assert.match((await run('search_files', { query: 'absent', glob: '*.ts' })).result, /^No matches for "absent" in \*\.ts\./);
	for (const glob of ['../**', '/etc/**', '../../etc/passwd']) {
		const got = await run('search_files', { query: 'root', glob });
		assert.strictEqual(got.isError, true, glob);
		assert.doesNotMatch(got.result, /root:/);
	}
	assert.strictEqual((await run('search_files', { query: 'root', path: '../' })).isError, true);

	// 4. Context, with matches marked as such; names only; the same for both engines.
	assert.strictEqual((await run('search_files', { query: 'NEEDLE', path: 'src/a.ts', context: 1 })).result,
		'src/a.ts:1- one\nsrc/a.ts:2: two NEEDLE\nsrc/a.ts:3- three\nsrc/a.ts:4- four\nsrc/a.ts:5: five NEEDLE\nsrc/a.ts:6- six');
	assert.strictEqual((await run('search_files', { query: 'f(ive|our)', isRegex: true, glob: 'src/*.ts', context: 0 })).result, 'src/a.ts:4: four\nsrc/a.ts:5: five NEEDLE');
	assert.deepStrictEqual((await run('search_files', { query: 'NEEDLE', filesOnly: true, glob: 'src/**' })).result.split('\n').sort(), all);
	assert.match((await run('search_files', { query: 'one|two' })).result, /pass isRegex:true/, 'a regular expression sent as text is pointed out');
}

process.env.PATH = '/nonexistent';

// 5. No cap on the number of files: a symbol behind thousands of others is found.
{
	for (let i = 0; i < 2_500; i++) { write(`many/f${String(i).padStart(4, '0')}.txt`, 'x\n'); }
	write('many/sub/last.txt', 'FAR_AWAY\n');
	assert.match((await run('search_files', { query: 'FAR_AWAY' })).result, /^many\/sub\/last\.txt:1: FAR_AWAY$/);
}

// 6. A large file is searched; one that is too large is named, never skipped in silence.
{
	write('big.log', `${'line\n'.repeat(500_000)}TAIL_MARK\n`);
	assert.match((await run('search_files', { query: 'TAIL_MARK' })).result, /^big\.log:500001: TAIL_MARK$/);
	const limits = { timeMs: 10_000, totalBytes: 1e9, fileBytes: 1_048_576, regexFileMs: 500 };
	const skipped = await search.searchFiles('TAIL_MARK', false, '', plain, undefined, undefined, limits);
	assert.match(skipped.result, /No matches for "TAIL_MARK"[\s\S]*not searched, too large \(over 1 MB\): big\.log/);
	const late = await search.searchFiles('TAIL_MARK', false, '', plain, undefined, undefined, { ...limits, timeMs: -1 });
	assert.match(late.result, /only the first 0 files were searched/, 'running out of time is said');
}

// 7. A regular expression that backtracks without end costs its time limit, not the app: the event
//    loop keeps turning, the other files are still searched, and Stop is honoured at once.
{
	write('evil/a.txt', `${'a'.repeat(40)}!\n`);
	write('evil/b.txt', 'aaa\n');
	let turns = 0;
	const ticking = setInterval(() => turns++, 10);
	const limits = { timeMs: 10_000, totalBytes: 1e9, fileBytes: 1_048_576, regexFileMs: 400 };
	const began = Date.now();
	const got = await search.searchFiles('^(a+)+$', true, 'evil/*', plain, undefined, undefined, limits);
	assert.ok(Date.now() - began < 3_000, 'it gives up');
	assert.ok(turns > 10, `the event loop kept running (${turns} turns)`);
	assert.match(got.result, /evil\/b\.txt:1: aaa/);
	assert.match(got.result, /took too long on evil\/a\.txt/);
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 100);
	const stopped = Date.now();
	await assert.rejects(run('search_files', { query: '^(a+)+$', isRegex: true, glob: 'evil/*' }, stop.signal), { name: 'AbortError' });
	assert.ok(Date.now() - stopped < 1_000, 'Stop does not wait for the expression');
	clearInterval(ticking);
}

// 8. A match far into a very long line shows the match, not the start of the line.
{
	write('min.js', `${'a;'.repeat(2_000)}FOUND_IT${'b;'.repeat(2_000)}\n`);
	const got = (await run('search_files', { query: 'FOUND_IT' })).result;
	assert.match(got, /^min\.js:1: ….*FOUND_IT/);
	assert.ok(got.length < 260, 'and stays short');
}

process.env.PATH = fullPath;
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`test-search: all assertions passed${withRipgrep ? '' : ' (ripgrep not installed, its half was skipped)'}`);
