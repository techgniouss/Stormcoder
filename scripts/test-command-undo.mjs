/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Undo for what a shell command changed: src/agent/workspaceSnapshot.ts against real git and
// real folders, then RunCheckpoint putting the files back byte for byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';

const vscodeStub = { workspace: {}, Uri: { file: p => uri(p) } };
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.apply(this, [request, ...rest]);
};
const { CommandTracker } = await import('../out/agent/workspaceSnapshot.js');
const { RunCheckpoint } = await import('../out/agent/checkpoint.js');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stormcoder-undo-')));
const store = path.join(tmp, 'store');
const trash = [];
const uri = p => ({ scheme: 'file', fsPath: p, toString: () => `file://${p}` });
const diskFs = {
	readFile: async u => new Uint8Array(fs.readFileSync(u.fsPath)),
	writeFile: async (u, c) => { fs.mkdirSync(path.dirname(u.fsPath), { recursive: true }); fs.writeFileSync(u.fsPath, c); },
	delete: async (u, o) => { assert.ok(o?.useTrash, 'nothing is deleted for good'); trash.push([path.basename(u.fsPath), fs.readFileSync(u.fsPath)]); fs.rmSync(u.fsPath); },
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (root, rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
const read = (root, rel) => fs.readFileSync(path.join(root, rel));
/** Every file under .git with its bytes, to prove the project's own repository is never written. */
const repoState = root => {
	const out = {};
	(function walk(dir) {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) { walk(p); } else { out[path.relative(root, p)] = fs.readFileSync(p).toString('base64'); }
		}
	}(path.join(root, '.git')));
	return out;
};
const isSecret = rel => /(^|\/)\.env$/.test(rel);
const tracker = new CommandTracker(store, () => isSecret);
/** Runs `change` as if it were a command and returns what the tracker saw, by path. */
const around = async (root, change, owner = 'chat-1') => {
	const watch = await tracker.start(root, owner);
	assert.ok(watch, 'the folder can be tracked');
	await change();
	const found = await tracker.finish(watch);
	return { ...found, byPath: Object.fromEntries(found.changes.map(c => [c.path, c])) };
};
const undo = async (root, ...results) => {
	const cp = new RunCheckpoint();
	for (const r of results) {
		for (const c of r.changes) { cp.recordCommand({ uri: uri(path.join(root, c.path)), path: c.path, before: c.before, after: c.after, mode: c.mode }); }
	}
	const described = cp.describe();
	return { report: await cp.restore(diskFs), described };
};

// 1. A repository set up the way Git for Windows sets one up: line endings are converted on the
//    way in. What comes back must still be the bytes that were on disk.
{
	const root = path.join(tmp, 'repo');
	fs.mkdirSync(root);
	git(root, 'init', '-q');
	git(root, 'config', 'core.autocrlf', 'true');
	put(root, '.gitattributes', '*.sh text eol=lf\n*.txt text eol=crlf\n*.up filter=upper\n');
	git(root, 'config', 'filter.upper.clean', 'tr a-z A-Z');
	put(root, '.gitignore', 'dist/\n');
	put(root, 'src/crlf.ts', 'one\r\ntwo\r\n');
	put(root, 'src/mixed.txt', 'a\r\nb\nc\r\n');
	put(root, 'src/logo.bin', Buffer.from([0, 255, 13, 10, 10, 0, 128]));
	put(root, 'src/[id] page é.tsx', 'x\n');
	put(root, 'src/gone.ts', 'delete me\r\n');
	put(root, 'src/keep.up', 'lower case\n');
	put(root, 'dist/out.js', 'old build');
	put(root, '.env', 'KEY=1');
	git(root, 'add', '-A');
	git(root, 'commit', '-qm', 'first');
	put(root, 'src/crlf.ts', 'one\r\ntwo\r\nuncommitted\r\n');
	const before = Object.fromEntries(['src/crlf.ts', 'src/mixed.txt', 'src/logo.bin', 'src/[id] page é.tsx', 'src/gone.ts', 'src/keep.up'].map(p => [p, read(root, p)]));
	await tracker.start(root, 'warm').then(w => tracker.finish(w));
	const repoBefore = repoState(root);

	const res = await around(root, () => {
		put(root, 'src/crlf.ts', 'one\ntwo\n');
		put(root, 'src/mixed.txt', 'a\nb\nc\n');
		put(root, 'src/logo.bin', Buffer.from([1, 2, 3]));
		put(root, 'src/[id] page é.tsx', 'y\n');
		put(root, 'src/keep.up', 'changed\n');
		put(root, 'src/new/file.ts', 'made\n');
		put(root, 'dist/out.js', 'new build');
		put(root, '.env', 'KEY=2');
		fs.rmSync(path.join(root, 'src/gone.ts'));
		const later = new Date(Date.now() + 5_000);
		fs.utimesSync(path.join(root, '.gitignore'), later, later);
	});
	assert.deepStrictEqual(Object.keys(res.byPath).sort(), ['src/[id] page é.tsx', 'src/crlf.ts', 'src/gone.ts', 'src/keep.up', 'src/logo.bin', 'src/mixed.txt', 'src/new/file.ts'].sort(),
		'changed, new and deleted files; not ignored ones, not secrets, not a file that was only touched');
	assert.strictEqual(res.byPath['src/new/file.ts'].before, undefined);
	assert.strictEqual(res.byPath['src/gone.ts'].after, undefined);
	assert.deepStrictEqual(repoState(root), repoBefore, 'the project\'s own repository is not written');

	trash.length = 0;
	const { report, described } = await undo(root, res);
	assert.deepStrictEqual(described.filter(d => /\)$/.test(d)).sort(), ['src/gone.ts (deleted)', 'src/new/file.ts (new)']);
	assert.deepStrictEqual({ skipped: report.skipped, failed: report.failed, removed: report.removed }, { skipped: [], failed: [], removed: ['src/new/file.ts'] });
	for (const [p, bytes] of Object.entries(before)) {
		assert.ok(read(root, p).equals(bytes), `${p} came back byte for byte`);
	}
	assert.ok(!fs.existsSync(path.join(root, 'src/new/file.ts')));
	assert.ok(trash.some(([name, bytes]) => name === 'crlf.ts' && bytes.toString() === 'one\ntwo\n'), 'the replaced version is in the trash, in case it held an edit of the user\'s');

	// 2. Changed again after the command: left alone.
	const second = await around(root, () => put(root, 'src/crlf.ts', 'formatted\n'));
	put(root, 'src/crlf.ts', 'the user typed this');
	const again = await undo(root, second);
	assert.deepStrictEqual(again.report.skipped, ['src/crlf.ts']);
	assert.strictEqual(read(root, 'src/crlf.ts').toString(), 'the user typed this');

	// 3. A file tool, then a formatter on the same file: one undo goes all the way back.
	put(root, 'src/crlf.ts', 'start\r\n');
	const cp3 = new RunCheckpoint();
	put(root, 'src/crlf.ts', 'edited\r\n');
	cp3.record({ uri: uri(path.join(root, 'src/crlf.ts')), path: 'src/crlf.ts', before: 'start\r\n', after: 'edited\r\n' });
	const fmt = await around(root, () => put(root, 'src/crlf.ts', 'edited;\n'));
	fmt.changes.forEach(c => cp3.recordCommand({ uri: uri(path.join(root, c.path)), path: c.path, before: c.before, after: c.after }));
	assert.deepStrictEqual((await cp3.restore(diskFs)).restored, ['src/crlf.ts']);
	assert.strictEqual(read(root, 'src/crlf.ts').toString(), 'start\r\n');

	// 4. A command that moves the repository to another commit is git's to undo.
	const commit = await around(root, () => { put(root, 'src/keep.up', 'v2\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'second'); });
	assert.deepStrictEqual(commit.changes, []);
	assert.match(commit.note, /another commit/);

	// 5. Two chats running commands at once: neither can be blamed, so neither is undone.
	const a = await tracker.start(root, 'chat-a');
	const b = await tracker.start(root, 'chat-b');
	put(root, 'src/mixed.txt', 'whose?');
	const fa = await tracker.finish(a);
	assert.deepStrictEqual(fa.changes, []);
	assert.match(fa.note, /another chat/, 'the first to finish says so too');
	put(root, 'src/mixed.txt', 'whose now?');
	const fb = await tracker.finish(b);
	assert.deepStrictEqual(fb.changes, []);
	assert.match(fb.note, /another chat/);
}

// 6. A folder that is not a repository, with files too large to keep.
{
	const root = path.join(tmp, 'plain');
	put(root, 'a.txt', 'A');
	put(root, 'node_modules/x/index.js', 'dep');
	put(root, 'big.dat', Buffer.alloc(3 * 1_048_576, 1));
	const quiet = await around(root, () => { });
	assert.deepStrictEqual([quiet.changes, quiet.untracked, quiet.note], [[], 0, undefined], 'a large file that did not change is not mentioned');
	const res = await around(root, () => { put(root, 'a.txt', 'B'); put(root, 'node_modules/x/index.js', 'dep2'); put(root, 'big.dat', Buffer.alloc(3 * 1_048_576 + 1, 2)); });
	assert.deepStrictEqual(Object.keys(res.byPath), ['a.txt']);
	assert.strictEqual(res.untracked, 1);
	const gone = await around(root, () => fs.rmSync(path.join(root, 'big.dat')));
	assert.deepStrictEqual([gone.changes, gone.untracked], [[], 1], 'a large file that was deleted is owned up to');
	await undo(root, res);
	assert.strictEqual(read(root, 'a.txt').toString(), 'A');
	assert.ok(!fs.existsSync(path.join(root, '.git')), 'no repository is created in the folder');

	// Hundreds of files at once is an install or a branch switch, not something to put back.
	const many = await around(root, () => { for (let i = 0; i < 450; i++) { put(root, `gen/${i}.txt`, String(i)); } });
	assert.deepStrictEqual(many.changes, []);
	assert.match(many.note, /450 files/);
}

// 8. Files that were there all along and only became visible are the user's, not the command's.
{
	const root = path.join(tmp, 'hidden');
	fs.mkdirSync(root);
	git(root, 'init', '-q');
	put(root, '.gitignore', 'data/\ndist/\n');
	put(root, 'data/db.sqlite', 'precious');
	put(root, 'dist/a.js', 'built');
	put(root, '.env', 'KEY=1');
	put(root, 'a.ts', 'code\n');
	put(root, 'vendor/lib/x.c', 'mine');
	git(path.join(root, 'vendor/lib'), 'init', '-q');
	await tracker.start(root, 'warm').then(w => tracker.finish(w));
	await new Promise(r => setTimeout(r, 200));
	const res = await around(root, () => {
		fs.rmSync(path.join(root, '.gitignore'));
		fs.renameSync(path.join(root, 'dist'), path.join(root, 'public'));
		fs.renameSync(path.join(root, '.env'), path.join(root, 'settings.txt'));
		fs.rmSync(path.join(root, 'vendor/lib/.git'), { recursive: true });
		fs.renameSync(path.join(root, 'a.ts'), path.join(root, 'b.ts'));
		put(root, 'fresh.txt', 'new');
	});
	assert.deepStrictEqual(Object.keys(res.byPath).sort(), ['.gitignore', 'a.ts', 'b.ts', 'fresh.txt'], 'a real rename is still the command\'s');
	assert.match(res.note, /ignored or private before/);
	const { report } = await undo(root, res);
	assert.deepStrictEqual(report.removed.sort(), ['b.ts', 'fresh.txt']);
	assert.strictEqual(read(root, 'a.ts').toString(), 'code\n');
	for (const [p, text] of [['data/db.sqlite', 'precious'], ['public/a.js', 'built'], ['settings.txt', 'KEY=1'], ['vendor/lib/x.c', 'mine']]) {
		assert.strictEqual(read(root, p).toString(), text, `${p} is still there`);
	}
	// And what was private is not copied by the next look either.
	const quiet = await around(root, () => put(root, 'settings.txt', 'KEY=2'));
	assert.deepStrictEqual(quiet.changes, []);
	assert.strictEqual(quiet.untracked, 1);
}

// 9. One part of a project open: the ignore rules at its top still count. And never the app's own files.
{
	const top = path.join(tmp, 'mono');
	const root = path.join(top, 'packages/app');
	put(top, '.gitignore', 'dist/\n*.tokens\n');
	put(root, 'dist/o.js', 'built');
	put(root, 'prod.tokens', 'private');
	put(root, 'x.ts', '1');
	put(root, 'appdata/storage/log', 'l');
	git(top, 'init', '-q');
	const own = new CommandTracker(path.join(root, 'appdata/storage/undo'), () => isSecret, path.join(root, 'appdata'));
	const watch = await own.start(root, 'c');
	put(root, 'x.ts', '2'); put(root, 'dist/o.js', 'b2'); put(root, 'appdata/storage/log', 'll');
	fs.rmSync(path.join(root, 'prod.tokens'));
	const found = await own.finish(watch);
	assert.deepStrictEqual(found.changes.map(c => c.path), ['x.ts']);
	own.dispose();
	// Also when the app knows its folder by another name than git does.
	const link = path.join(tmp, 'linked');
	fs.symlinkSync(top, link, 'junction');
	const viaLink = path.join(link, 'packages/app');
	const other = new CommandTracker(path.join(viaLink, 'appdata/storage/undo2'), () => isSecret, path.join(viaLink, 'appdata'));
	const again = await other.start(viaLink, 'c');
	put(root, 'x.ts', '3'); put(root, 'appdata/storage/log', 'lll');
	assert.deepStrictEqual((await other.finish(again)).changes.map(c => c.path), ['x.ts']);
	other.dispose();
}

// 10. A file that cannot be read costs itself, not the folder; permissions come back with the bytes.
if (process.platform !== 'win32') {
	const root = path.join(tmp, 'modes');
	put(root, 'run.sh', '#!/bin/sh\n'); fs.chmodSync(path.join(root, 'run.sh'), 0o755);
	put(root, 'private.txt', 'p'); fs.chmodSync(path.join(root, 'private.txt'), 0o600);
	put(root, 'only-mode.sh', 'm'); fs.chmodSync(path.join(root, 'only-mode.sh'), 0o755);
	put(root, 'locked', 'l'); fs.chmodSync(path.join(root, 'locked'), 0);
	const res = await around(root, () => {
		fs.rmSync(path.join(root, 'run.sh'));
		put(root, 'private.txt', 'q');
		fs.chmodSync(path.join(root, 'only-mode.sh'), 0o644);
	});
	const { report } = await undo(root, res);
	assert.deepStrictEqual(report.failed, []);
	const mode = p => (fs.statSync(path.join(root, p)).mode & 0o777).toString(8);
	assert.deepStrictEqual([mode('run.sh'), mode('private.txt'), mode('only-mode.sh')], ['755', '600', '755']);
	assert.strictEqual(read(root, 'private.txt').toString(), 'p');
}

// 11. The user worked on a file between the agent's write and a command: their version comes back.
{
	const file = path.join(tmp, 'between.txt');
	const cp = new RunCheckpoint();
	cp.record({ uri: uri(file), path: 'between.txt', before: 'A', after: 'B' });
	cp.recordCommand({ uri: uri(file), path: 'between.txt', before: new TextEncoder().encode('B and mine'), after: undefined });
	await cp.restore(diskFs);
	assert.strictEqual(fs.readFileSync(file, 'utf8'), 'B and mine');

	// A write that failed after the old version went to the trash can be tried again.
	fs.writeFileSync(file, 'made by a command');
	const again = new RunCheckpoint();
	again.recordCommand({ uri: uri(file), path: 'between.txt', before: new TextEncoder().encode('old'), after: createHash('sha256').update('made by a command').digest('hex') });
	const full = { ...diskFs, writeFile: async () => { throw new Error('disk full'); } };
	assert.deepStrictEqual((await again.restore(full)).failed.length, 1);
	assert.deepStrictEqual((await again.restore(diskFs)).restored, ['between.txt']);
	assert.strictEqual(fs.readFileSync(file, 'utf8'), 'old');
}

// 12. A name that stood for a file and stands for something else after the command.
{
	const root = path.join(tmp, 'swapped');
	put(root, 'a', 'file\n'); put(root, 'b.txt', 'b\n'); put(root, 'd/x', 'X'); put(root, 'd/y', 'Y');
	const found = await around(root, () => {
		fs.rmSync(path.join(root, 'a')); put(root, 'a/deep/in.txt', 'in\n');
		fs.rmSync(path.join(root, 'd'), { recursive: true }); put(root, 'd', 'flat\n');
	});
	assert.equal(found.untracked, 0);
	const { report } = await undo(root, found);
	assert.deepEqual([report.failed, report.skipped], [[], []]);
	assert.equal(String(read(root, 'a')), 'file\n', 'the file is back where the folder was');
	assert.deepEqual([String(read(root, 'd/x')), String(read(root, 'd/y'))], ['X', 'Y']);

	// With something in that folder that is not the run's, nothing of it is touched and the file is named.
	const again = await around(root, () => { fs.rmSync(path.join(root, 'a')); put(root, 'a/in.txt', 'in\n'); });
	put(root, 'a/mine.txt', 'mine\n');
	const second = await undo(root, again);
	assert.deepEqual(second.report.failed.map(f => f.replace(/ .*/, '')), ['a']);
	assert.equal(String(read(root, 'a/mine.txt')), 'mine\n');
	fs.rmSync(path.join(root, 'a'), { recursive: true });
	put(root, 'a', 'file\n');

	let links = true;
	try { fs.symlinkSync('b.txt', path.join(root, 'probe')); fs.rmSync(path.join(root, 'probe')); } catch { links = false; }
	if (links) {
		const linked = await around(root, () => { fs.rmSync(path.join(root, 'a')); fs.symlinkSync('b.txt', path.join(root, 'a')); });
		assert.deepEqual((await undo(root, linked)).report.restored, ['a']);
		assert.ok(fs.lstatSync(path.join(root, 'a')).isFile(), 'a file again, not the link to another one');
		assert.deepEqual([String(read(root, 'a')), String(read(root, 'b.txt'))], ['file\n', 'b\n']);

		// Edited through a link, then changed under its real name by a command: one file, with one text to go back to.
		fs.symlinkSync('b.txt', path.join(root, 'link.txt'));
		const cp = new RunCheckpoint();
		fs.writeFileSync(path.join(root, 'link.txt'), 'b1\n');
		cp.record({ uri: uri(path.join(root, 'link.txt')), path: 'link.txt', before: 'b\n', after: 'b1\n' });
		const mine = await cp.untouched(diskFs);
		const appended = await around(root, () => fs.appendFileSync(path.join(root, 'link.txt'), 'two'));
		for (const c of appended.changes) { cp.recordCommand({ uri: uri(path.join(root, c.path)), path: c.path, before: c.before, after: c.after, mode: c.mode }); }
		await cp.absorb(mine, undefined, diskFs);
		assert.equal((await cp.restore(diskFs)).restored.length, 1);
		assert.equal(fs.readlinkSync(path.join(root, 'link.txt')), 'b.txt', 'the link is still one');
		assert.equal(String(read(root, 'b.txt')), 'b\n');

		// The user put a link where the run had written a file: it is theirs, and so is what it leads to.
		const own = new RunCheckpoint();
		put(root, 'a', 'run\n');
		own.record({ uri: uri(path.join(root, 'a')), path: 'a', before: 'file\n', after: 'run\n' });
		fs.renameSync(path.join(root, 'a'), path.join(root, 'moved')); fs.symlinkSync('moved', path.join(root, 'a'));
		assert.deepEqual((await own.restore(diskFs)).skipped, ['a']);
		assert.equal(String(read(root, 'moved')), 'run\n');
	}
}

// 13. Moved and edited by one command: it goes, and the first one comes back.
{
	const root = path.join(tmp, 'moved');
	put(root, 'c.txt', 'C'); put(root, '.gitignore', 'old.log\n'); put(root, 'old.log', 'theirs');
	await new Promise(r => setTimeout(r, 120));
	const found = await around(root, () => {
		fs.appendFileSync(path.join(root, 'c.txt'), 'zz');
		fs.mkdirSync(path.join(root, 'd')); fs.renameSync(path.join(root, 'c.txt'), path.join(root, 'd/c.txt'));
		fs.writeFileSync(path.join(root, '.gitignore'), '');
	});
	assert.match(found.note, /ignored or private before \(old\.log\)/, 'what is left alone is named');
	const { report } = await undo(root, found);
	assert.deepEqual(report.removed, ['d/c.txt']);
	assert.equal(String(read(root, 'c.txt')), 'C');
	assert.equal(String(read(root, 'old.log')), 'theirs', 'a file that only became visible stays');
}

// 7. A folder is only watched where git exists, and the store goes when the app does.
{
	const saved = process.env.PATH;
	process.env.PATH = path.join(tmp, 'nowhere');
	const none = new CommandTracker(path.join(tmp, 'store2'));
	assert.strictEqual(await none.start(path.join(tmp, 'plain'), 'x'), undefined);
	process.env.PATH = saved;
	fs.mkdirSync(path.join(store, '999999999'), { recursive: true });
	const next = new CommandTracker(store);
	await next.finish(await next.start(path.join(tmp, 'plain'), 'x'));
	assert.ok(!fs.existsSync(path.join(store, '999999999')), 'what a crashed process left is removed');
	next.dispose();
	assert.deepStrictEqual(fs.readdirSync(store), [], 'nothing is left behind');
}

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
console.log('test-command-undo: all assertions passed');
