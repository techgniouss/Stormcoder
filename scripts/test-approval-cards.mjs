/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// What the tools ask, when, and what the card says: src/agent/tools.ts against a real folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { removeWorkspace } from './remove-workspace.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cards-')));
const root = path.join(tmp, 'project');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
const uri = p => ({ scheme: 'file', fsPath: p, path: p, toString: () => `file://${p}` });
const settings = { 'agent.commandTimeoutMs': 60_000 };
const stub = {
	workspace: {
		workspaceFolders: [{ uri: uri(root), name: 'project', index: 0 }], isTrusted: true,
		getConfiguration: () => ({ get: key => settings[key] }),
		findFiles: async () => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => uri(path.join(e.parentPath ?? e.path, e.name))),
		fs: {
			readFile: async u => new Uint8Array(fs.readFileSync(u.fsPath)),
			writeFile: async (u, b) => { fs.mkdirSync(path.dirname(u.fsPath), { recursive: true }); fs.writeFileSync(u.fsPath, b); },
			stat: async u => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1 }),
		},
	},
	window: {}, FileType: { Directory: 2, File: 1 },
	Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? stub : load.apply(this, [request, ...rest]); };
const { executeTool, stopBackgroundCommands } = await import('../out/agent/tools.js');
const { loadGuardrails } = await import('../out/agent/guardrails.js');

/** Runs one call under `policy` and returns its cards and its result. */
const call = async (name, args, { policy = 'auto-edits', approve = false, more = {}, allowed = new Set(), limits } = {}) => {
	const cards = [];
	const writes = [];
	const approver = {
		confirm: async request => { cards.push(request); return { approved: approve }; }, ask: async () => '',
		allowedBefore: signature => allowed.has(signature), recordWrite: w => writes.push(w),
	};
	const { result, isError } = await executeTool({ id: '1', name, args }, approver, { ...loadGuardrails(), approval: policy, ...more }, limits);
	return { cards, result, isError, writes };
};
const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

// Two edits far apart are both on the card, not the lines between them.
{
	const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`);
	put('big.ts', lines.join('\n'));
	const { cards: [card] } = await call('edit_file', { path: 'big.ts', edits: [{ oldText: 'line 3\n', newText: 'THREE\n' }, { oldText: 'line 491\n', newText: 'steal(token)\n' }] }, { policy: 'always' });
	assert.match(card.preview, /-line 3\n\+THREE\n/);
	assert.match(card.preview, /-line 491\n\+steal\(token\)\n/);
	assert.ok(card.preview.split('\n').length < 20, card.preview);
	const { cards: [made] } = await call('write_file', { path: 'new.ts', content: 'x'.repeat(20_837) }, { policy: 'always' });
	assert.match(made.preview, /… \[837 more character\(s\) are not shown here\]$/);
}

// A background command has no timeout, and its card does not claim one.
{
	const { cards: [card] } = await call('run_command', { command: 'npm run dev', background: true });
	assert.match(card.detail, /runs in the background until it ends or is stopped/);
	assert.ok(!/timeout/.test(card.detail));
	assert.match((await call('run_command', { command: 'npm run build' })).cards[0].detail, /timeout 60s/);
}

// Looking at the project needs no card under Default, in a run from the desktop. Everywhere else it does.
{
	put('README.md', 'hello\n');
	const free = { more: { readOnlyCommands: true } };
	const looked = await call('run_command', { command: 'git --version' }, free);
	assert.deepEqual([looked.cards.length, looked.isError], [0, false], looked.result);
	assert.equal((await call('run_command', { command: 'git --version' })).cards.length, 1, 'a run from a phone');
	assert.equal((await call('run_command', { command: 'git --version' }, { ...free, policy: 'always' })).cards.length, 1, 'Always Ask');
	assert.equal((await call('run_command', { command: 'git --version > x' }, free)).cards.length, 1);
	assert.equal((await call('run_command', { command: 'git --version', cwd: 'src' }, free)).cards.length, 0);
}

// A command that cannot be taken back is asked about in Full Auto too; one with any caution cannot be saved.
{
	fs.mkdirSync(path.join(root, '.git'), { recursive: true });
	put('.git/HEAD', 'ref: refs/heads/main\n');
	const pushed = await call('run_command', { command: 'git push' }, { policy: 'yolo' });
	assert.match(pushed.cards[0].detail, /^Take care: It pushes straight to main\./);
	assert.equal(pushed.cards[0].saveable, undefined);
	put('.git/HEAD', 'ref: refs/heads/feature\n');
	assert.equal((await call('run_command', { command: 'git push --help' }, { policy: 'yolo', more: { shell: process.platform === 'win32' ? '' : '/bin/true' } })).cards.length, 0);
	assert.equal((await call('run_command', { command: 'git checkout -- src' }, { policy: 'yolo' })).cards.length, 1);
	assert.deepEqual((await call('run_command', { command: ' npm test ', cwd: 'src' })).cards[0].saveable, { command: 'npm test', dir: 'src' });
}

// The folder a command runs in counts as a place it writes.
{
	put('.git/hooks/README', '');
	const planted = await call('run_command', { command: 'echo planted > pre-commit', cwd: '.git/hooks' }, { policy: 'yolo' });
	assert.deepEqual([planted.isError, fs.existsSync(path.join(root, '.git/hooks/pre-commit'))], [true, false], planted.result);
	assert.match(planted.result, /protected/);
	assert.equal((await call('run_command', { command: 'cp README ../.git/config', cwd: 'src' }, { policy: 'yolo' })).isError, true);
	fs.mkdirSync(path.join(tmp, 'elsewhere'));
	let linked = true;
	try { fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(root, 'out'), 'junction'); } catch { linked = false; }
	if (linked) {
		const outside = await call('run_command', { command: 'echo x > x', cwd: 'out' }, { policy: 'yolo' });
		assert.match(outside.result, /outside the workspace/);
		assert.deepEqual(fs.readdirSync(path.join(tmp, 'elsewhere')), []);
	}
}

// Private files: asked about under every policy but Full Auto, whatever they are called by.
{
	put('.env', 'TOKEN=hunter2\n');
	put('.env.example', 'TOKEN=\n');
	put('src/a.ts', 'const hunter2 = 1;\n');
	for (const policy of ['always', 'auto-edits']) {
		for (const name of ['.env', './.env', 'src/../.env', path.join(root, '.env')]) {
			const { cards, result, isError } = await call('read_file', { path: name }, { policy });
			assert.equal(cards.length, 1, `${policy}: ${name}`);
			assert.deepEqual([cards[0].kind, cards[0].once, cards[0].signature], ['read', true, 'read_private:.env']);
			assert.ok(isError && !result.includes('hunter2'));
		}
	}
	assert.match((await call('read_file', { path: '.env' }, { approve: true })).result, /hunter2/);
	assert.deepEqual([(await call('read_file', { path: '.env' }, { policy: 'yolo' })).cards.length, (await call('read_file', { path: '.env.example' })).cards.length, (await call('read_file', { path: 'src/a.ts' })).cards.length, (await call('read_file', { path: '.env.missing' })).cards.length], [0, 0, 0, 0]);
	let linked = true;
	try { fs.symlinkSync(path.join(root, '.env'), path.join(root, 'notes.txt')); } catch { linked = false; }
	if (linked) {
		assert.match((await call('read_file', { path: 'notes.txt' })).cards[0].detail, /leads to \.env/);
		fs.rmSync(path.join(root, 'notes.txt'));
	}
	for (const args of [{ query: 'hunter2' }, { query: 'hunter2', context: 2 }, { query: 'hunter2', filesOnly: true }]) {
		const found = await call('search_files', args);
		assert.ok(found.result.includes('src/a.ts') && !found.result.includes('TOKEN'), found.result);
		assert.match(found.result, /private files are not searched: [^\n]*\.env\b/);
	}
	assert.match((await call('search_files', { query: 'hunter2' }, { allowed: new Set(['read_private:.env']) })).result, /TOKEN=hunter2/);
	assert.match((await call('search_files', { query: 'hunter2' }, { policy: 'yolo' })).result, /TOKEN=hunter2/);
}

// A new file says which folders it brought along, for Undo.
{
	const { writes } = await call('write_file', { path: 'deep/er/x.ts', content: 'x' });
	assert.equal(writes[0].createdFolder, path.join(root, 'deep'));
	assert.equal((await call('write_file', { path: 'deep/er/y.ts', content: 'x' })).writes[0].createdFolder, undefined);
}

stopBackgroundCommands();
await removeWorkspace(tmp);
console.log('test-approval-cards: all assertions passed');
