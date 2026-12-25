/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Undo's second life on disk: src/agent/undoStore.ts with real files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';

const uri = p => ({ scheme: 'file', fsPath: p, toString: () => `file://${p}` });
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? { workspace: {}, Uri: { file: uri } } : load.apply(this, [request, ...rest]);
};
const { RunCheckpoint } = await import('../out/agent/checkpoint.js');
const { UndoStore } = await import('../out/agent/undoStore.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-undostore-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
const disk = {
	readFile: async u => new Uint8Array(fs.readFileSync(u.fsPath)),
	writeFile: async (u, c) => fs.writeFileSync(u.fsPath, c),
	delete: async u => fs.rmSync(u.fsPath),
};
const at = rel => path.join(project, rel);
/** A run that wrote `after` over `before` in one file. */
const run = (rel, before, after, extra = {}) => {
	fs.writeFileSync(at(rel), extra.afterBytes ?? after);
	const checkpoint = new RunCheckpoint();
	checkpoint.record({ uri: uri(at(rel)), path: rel, before, after, ...extra });
	return checkpoint;
};
const none = () => false;
const texts = dir => fs.existsSync(path.join(dir, 'blobs')) ? fs.readdirSync(path.join(dir, 'blobs')) : [];

// Written by one process, read by the next: exact bytes, for a file in another encoding too.
{
	const dir = path.join(tmp, 'one');
	const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);
	const store = new UndoStore(dir, 'P');
	const first = run('a.txt', 'A0\r\n', 'A1');
	first.record({ uri: uri(at('n.txt')), path: 'n.txt', before: undefined, after: 'N' });
	fs.writeFileSync(at('n.txt'), 'N');
	store.save('chat', [
		{ runId: 'r1', at: Date.now(), checkpoint: first },
		{ runId: 'r2', at: Date.now(), checkpoint: run('l.txt', latin.toString('utf8'), 'new', { beforeBytes: latin }) },
	], none);
	assert.equal(new UndoStore(dir, 'another project').load('chat').length, 0, 'chats of two projects are never mixed up');
	const back = new UndoStore(dir, 'P').load('chat');
	assert.deepEqual(back.map(r => [r.runId, r.checkpoint.describe()]), [['r1', ['a.txt', 'n.txt (new)']], ['r2', ['l.txt']]]);
	await back[0].checkpoint.restore(disk);
	await back[1].checkpoint.restore(disk);
	assert.equal(fs.readFileSync(at('a.txt'), 'utf8'), 'A0\r\n');
	assert.ok(!fs.existsSync(at('n.txt')));
	assert.ok(fs.readFileSync(at('l.txt')).equals(latin));
	if (process.platform !== 'win32') {
		assert.equal(fs.statSync(path.join(dir, 'blobs')).mode & 0o077, 0, 'only the user can read what is kept');
	}

	// What was changed after the restart is still not written over.
	const kept = new UndoStore(dir, 'P').load('chat')[0].checkpoint;
	fs.writeFileSync(at('a.txt'), 'A1 and mine');
	assert.deepEqual((await kept.restore(disk)).skipped, ['a.txt', 'n.txt']);
}

// Private files are not copied, by name, and a saved list is written again without its bytes.
{
	const dir = path.join(tmp, 'two');
	const store = new UndoStore(dir, 'P');
	const checkpoint = run('.env', 'SECRET=abc', 'x');
	checkpoint.record({ uri: uri(at('b.txt')), path: 'b.txt', before: 'B0', after: 'B1' });
	checkpoint.record({ uri: uri(at('made.pem')), path: 'made.pem', before: undefined, after: 'k' });
	const isPrivate = rel => /\.env$|\.pem$/.test(rel);
	store.save('chat', [{ runId: 'r', at: Date.now(), checkpoint }], isPrivate);
	assert.ok(!texts(dir).some(name => fs.readFileSync(path.join(dir, 'blobs', name), 'utf8').includes('SECRET')));
	const [back] = store.load('chat');
	assert.deepEqual(back.checkpoint.describe(), ['b.txt']);
	store.save('chat', [back], isPrivate);
	assert.deepEqual(store.load('chat')[0].checkpoint.describe(), ['b.txt']);
	store.save('chat', [], isPrivate);
	assert.deepEqual(fs.readdirSync(dir), ['blobs'], 'a chat with nothing to undo has no list');
}

// A text that is gone or damaged is a failure that says so, never wrong contents.
{
	const dir = path.join(tmp, 'three');
	const store = new UndoStore(dir, 'P');
	store.save('chat', [{ runId: 'r', at: Date.now(), checkpoint: run('c.txt', 'C0', 'C1') }], none);
	fs.writeFileSync(path.join(dir, 'blobs', texts(dir)[0]), 'rotten');
	const report = await store.load('chat')[0].checkpoint.restore(disk);
	assert.match(report.failed[0], /c\.txt \(the saved copy of its earlier text is gone\)/);
	assert.equal(fs.readFileSync(at('c.txt'), 'utf8'), 'C1');
	const list = fs.readdirSync(dir).find(n => n.endsWith('.json'));
	fs.writeFileSync(path.join(dir, list), JSON.stringify({ v: 1, runs: [null, { runId: 'r', at: 1, files: [{ file: 'relative', path: 'x' }, { file: at('q'), path: 'q', before: '../../etc/passwd' }] }] }));
	assert.deepEqual(store.load('chat'), [], 'a list that makes no sense is not acted on');
}

// Limits: too old goes, then the oldest until the rest fits; a text two runs share is kept once.
{
	const dir = path.join(tmp, 'four');
	const store = new UndoStore(dir, 'P', () => undefined, { maxBytes: 2_500, graceMs: 0 });
	const now = Date.now();
	const day = 24 * 3_600_000;
	const big = c => c.repeat(1_000);
	store.save('old', [{ runId: 'ancient', at: now - 40 * day, checkpoint: run('o.txt', big('o'), '1') }], none);
	store.save('chat', [
		{ runId: 'r1', at: now - 3 * day, checkpoint: run('1.txt', big('1'), '1') },
		{ runId: 'r2', at: now - 2 * day, checkpoint: run('2.txt', big('2'), '1') },
		{ runId: 'r3', at: now - day, checkpoint: run('3.txt', big('3'), '1') },
	], none);
	store.save('other', [{ runId: 'same', at: now, checkpoint: run('4.txt', big('3'), '1') }], none);
	store.prune(now + 1_000);
	assert.deepEqual([store.load('old').length, store.load('chat').map(r => r.runId), store.load('other').length], [0, ['r2', 'r3'], 1]);
	assert.equal(texts(dir).length, 2);
	store.remove('chat');
	store.prune(now + 1_000);
	assert.equal(texts(dir).length, 1, 'the texts of a deleted chat go too');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-undo-store: all assertions passed');
