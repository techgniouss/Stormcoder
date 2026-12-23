/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The git steps that go wrong in daily use (src/git/repo.ts): conflicts, refused pushes, diverged
// branches, other encodings, the user's own git settings, many files, slow hooks.
//   node scripts/build-tests.mjs && node scripts/test-git-flow.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const g = await import(new URL('../out/git/repo.js', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-flow-')));
// The settings of whoever runs this must not decide the outcome.
process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Test\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const attempt = (cwd, ...args) => { try { sh(cwd, ...args); } catch { /* a conflict is expected */ } };
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const rejects = (p, kind, pattern) => assert.rejects(p, e => { assert.ok(e instanceof g.GitError, String(e)); assert.equal(e.kind, kind, e.message); if (pattern) { assert.match(e.message, pattern); } return true; });
const posix = process.platform !== 'win32';
let n = 0;
function repo(files = { 'a.txt': 'base\n' }) {
	const dir = path.join(tmp, `r${++n}`);
	fs.mkdirSync(dir);
	sh(dir, 'init', '-q');
	for (const [f, t] of Object.entries(files)) { write(dir, f, t); }
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-q', '-m', 'first');
	return dir;
}
/** A repository with a bare remote, and a second clone that can push to it. */
function remoteTrio() {
	const dir = repo();
	const bare = path.join(tmp, `bare${n}.git`);
	sh(tmp, 'init', '-q', '--bare', bare);
	sh(dir, 'remote', 'add', 'origin', bare);
	sh(dir, 'push', '-q', '-u', 'origin', 'main');
	const other = path.join(tmp, `other${n}`);
	sh(tmp, 'clone', '-q', bare, other);
	return { dir, bare, other };
}
const commitIn = (dir, file, text, msg = file) => { write(dir, file, text); sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', msg); };

// --- conflicts can be finished ---------------------------------------------------------------
{
	const dir = repo({ 'a.txt': 'base\n', 'b.txt': 'base\n', 'c.txt': 'base\n', 'd.txt': 'base\n' });
	sh(dir, 'checkout', '-q', '-b', 'side');
	for (const f of ['a', 'b', 'c']) { write(dir, `${f}.txt`, `side ${f}\n`); }
	sh(dir, 'rm', '-q', 'd.txt');
	sh(dir, 'commit', '-qam', 'side');
	sh(dir, 'checkout', '-q', 'main');
	for (const f of ['a', 'b', 'c', 'd']) { write(dir, `${f}.txt`, `main ${f}\n`); }
	sh(dir, 'commit', '-qam', 'main');
	attempt(dir, 'merge', 'side');
	let st = await g.status(dir);
	assert.equal(st.operation, 'merge');
	assert.equal(st.files.filter(f => f.conflict).length, 4);
	assert.match(st.suggestedMessage, /Merge branch 'side'/, 'git\'s own message is offered');
	assert.doesNotMatch(st.suggestedMessage, /^#/m);
	const view = await g.diff(dir, 'a.txt', 'conflict');
	assert.deepEqual(view.rows.map(r => r.k), ['m', 'o', 'm', 't', 'm'], 'the file is shown with each side told apart');
	assert.match((await g.diff(dir, 'd.txt', 'conflict')).note, /incoming side deleted/);
	await rejects(g.resolveConflict(dir, 'a.txt', 'mark'), 'markers');
	write(dir, 'a.txt', 'both\n');
	await g.resolveConflict(dir, 'a.txt', 'mark');
	await g.resolveConflict(dir, 'b.txt', 'ours');
	await g.resolveConflict(dir, 'c.txt', 'theirs');
	await rejects(g.commit(dir, 'too early'), 'conflict');
	await g.resolveConflict(dir, 'd.txt', 'theirs');
	assert.deepEqual([read(dir, 'a.txt'), read(dir, 'b.txt'), read(dir, 'c.txt'), fs.existsSync(path.join(dir, 'd.txt'))], ['both\n', 'main b\n', 'side c\n', false]);
	await rejects(g.resolveConflict(dir, 'a.txt', 'ours'), 'nothing');
	st = await g.status(dir);
	assert.equal(st.files.some(f => f.conflict), false);
	assert.equal(st.canUndoCommit, false, 'nothing to undo in the middle of a merge');
	await g.commit(dir, 'merged');
	st = await g.status(dir);
	assert.equal(st.merging, false);
	assert.equal(st.canUndoCommit, false, 'a merge commit is not offered for undo');
	await rejects(g.undoCommit(dir), 'nothing', /is a merge/);
}
{
	// Settled entirely for the current side: nothing is staged, and the merge still needs its commit.
	const dir = repo();
	sh(dir, 'checkout', '-q', '-b', 'side');
	commitIn(dir, 'a.txt', 'side\n');
	sh(dir, 'checkout', '-q', 'main');
	commitIn(dir, 'a.txt', 'main\n');
	attempt(dir, 'merge', 'side');
	await g.resolveConflict(dir, 'a.txt', 'ours');
	assert.equal((await g.status(dir)).stagedTotal, 0);
	await g.commit(dir, 'keep ours');
	assert.equal((await g.status(dir)).merging, false);
}
{
	// A stash that conflicts leaves no merge to abort; the file can still be settled.
	const dir = repo();
	write(dir, 'a.txt', 'stashed\n');
	await g.stash(dir);
	commitIn(dir, 'a.txt', 'committed\n');
	await rejects(g.stashRestore(dir, 'stash@{0}', true), 'conflict');
	assert.equal((await g.status(dir)).operation, undefined);
	await g.resolveConflict(dir, 'a.txt', 'theirs');
	assert.equal(read(dir, 'a.txt'), 'stashed\n');
	await g.commit(dir, 'take the stash');
}
{
	// A rebase that stops: recognised, not undoable, continued or abandoned.
	const dir = repo();
	sh(dir, 'checkout', '-q', '-b', 'side');
	commitIn(dir, 'a.txt', 'side\n', 'side work');
	sh(dir, 'checkout', '-q', 'main');
	commitIn(dir, 'a.txt', 'main\n');
	sh(dir, 'checkout', '-q', 'side');
	attempt(dir, 'rebase', 'main');
	let st = await g.status(dir);
	assert.equal(st.operation, 'rebase');
	assert.equal(st.canUndoCommit, false);
	await rejects(g.undoCommit(dir), 'nothing', /rebase/);
	await rejects(g.continueOperation(dir), 'conflict');
	await g.abortOperation(dir);
	assert.equal(read(dir, 'a.txt'), 'side\n', 'abort goes back');
	attempt(dir, 'rebase', 'main');
	await g.resolveConflict(dir, 'a.txt', 'theirs');
	await g.continueOperation(dir);
	st = await g.status(dir);
	assert.equal(st.operation, undefined);
	assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), 'side work', 'the message is kept, no editor opens');
	await rejects(g.abortOperation(dir), 'nothing');
}

// --- undo gives the message back ---------------------------------------------------------------
{
	const dir = repo();
	commitIn(dir, 'b.txt', 'b\n', 'Subject\n\nBody line');
	assert.deepEqual(await g.undoCommit(dir), { message: 'Subject\n\nBody line' });
}

// --- why a push failed ------------------------------------------------------------------------
if (posix) {
	const { dir, bare, other } = remoteTrio();
	const hook = (at, text) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); };
	commitIn(dir, 'x.txt', 'x\n');
	hook(path.join(bare, 'hooks', 'pre-receive'), 'echo "error: GH013: Repository rule violations found" >&2\necho "Push cannot contain secrets" >&2\nexit 1');
	await rejects(g.push(dir, false), 'refused', /server refused the push[^]*GH013[^]*cannot contain secrets/i);
	fs.rmSync(path.join(bare, 'hooks', 'pre-receive'));
	hook(path.join(dir, '.git', 'hooks', 'pre-push'), 'echo "tests failed: 3" >&2\nexit 1');
	await rejects(g.push(dir, false), 'hook', /tests failed: 3/);
	fs.rmSync(path.join(dir, '.git', 'hooks', 'pre-push'));

	// Someone else pushed first: rejected, and the view then knows how far behind it is.
	commitIn(other, 'theirs.txt', 't\n');
	sh(other, 'push', '-q');
	assert.equal((await g.status(dir)).behind, 0);
	await rejects(g.push(dir, false), 'rejected');
	let st = await g.status(dir);
	assert.deepEqual([st.ahead, st.behind], [1, 1], 'the remote was asked after the rejection');
	assert.ok(st.fetchedAt > Date.now() - 60_000);
	await rejects(g.pull(dir), 'diverged');
	await g.pull(dir, 'merge');
	assert.ok(fs.existsSync(path.join(dir, 'theirs.txt')));
	await g.push(dir, false);

	// The same, rebased; and a conflict that is left to be resolved.
	sh(other, 'pull', '-q');
	commitIn(other, 'theirs2.txt', 't\n');
	sh(other, 'push', '-q');
	commitIn(dir, 'y.txt', 'y\n');
	await g.fetchUpstream(dir, true);
	st = await g.status(dir);
	assert.deepEqual([st.ahead, st.behind], [1, 1], 'a background fetch updates the counts and touches nothing else');
	assert.equal(fs.existsSync(path.join(dir, 'theirs2.txt')), false);
	await g.pull(dir, 'rebase');
	assert.equal(sh(dir, 'rev-list', '--merges', '--count', 'origin/main..HEAD').trim(), '0');
	await g.push(dir, false);
	sh(other, 'pull', '-q');
	commitIn(other, 'a.txt', 'theirs\n');
	sh(other, 'push', '-q');
	commitIn(dir, 'a.txt', 'ours\n');
	await rejects(g.pull(dir, 'merge'), 'conflict', /stopped on conflicts/);
	assert.equal((await g.status(dir)).operation, 'merge');
	await g.abortOperation(dir);
}

// --- a branch that tracks another one is not published -----------------------------------------
{
	const { dir } = remoteTrio();
	sh(dir, 'switch', '-q', '-c', 'feature', 'origin/main');
	commitIn(dir, 'f.txt', 'f\n');
	let st = await g.status(dir);
	assert.equal(st.upstream, 'origin/main');
	assert.equal(st.tracksOther, true);
	assert.equal(st.pushTarget, 'origin/feature');
	await rejects(g.push(dir, false), 'no-remote');
	assert.deepEqual(await g.push(dir, true), { target: 'origin/feature' });
	st = await g.status(dir);
	assert.deepEqual([st.upstream, st.tracksOther, st.pushTarget], ['origin/feature', undefined, undefined]);
	// The remote branch was deleted after a merge: publishing is offered again, not a push to nowhere.
	sh(dir, 'push', '-q', 'origin', ':feature');
	st = await g.status(dir);
	assert.equal(st.tracksOther, true);
	assert.equal(st.pushTarget, 'origin/feature');
}

// --- bytes and the user's own settings ----------------------------------------------------------
{
	const dir = repo();
	fs.writeFileSync(path.join(dir, 'latin.php'), Buffer.from('caf\xe9\nx\n', 'latin1'));
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-q', '-m', 'latin');
	const wanted = Buffer.from('caf\xe9 \r\nx\nr\xfccktritt  \n', 'latin1');
	fs.writeFileSync(path.join(dir, 'latin.php'), wanted);
	sh(dir, 'config', 'apply.whitespace', 'fix');
	sh(dir, 'config', 'diff.noprefix', 'true');
	const d = await g.diff(dir, 'latin.php', 'unstaged');
	await g.stageHunk(dir, 'latin.php', 'unstaged', 0, d.rows.find(r => r.k === 'h').t);
	assert.deepEqual(execFileSync('git', ['show', ':latin.php'], { cwd: dir }), wanted, 'every byte reaches the index: encoding, CR and trailing spaces');
	sh(dir, 'commit', '-q', '-m', 'l2');
	sh(dir, 'config', 'diff.mnemonicPrefix', 'true');
	write(dir, 'día.txt', 'old\n');
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-q', '-m', 'd');
	write(dir, 'día.txt', 'new\n');
	write(dir, 'нов.txt', 'fresh\n');
	const sections = await g.workingTreeSections(dir);
	assert.ok(sections.some(s => s.key.includes('día.txt')) && sections.some(s => s.key.includes('нов.txt') && /fresh/.test(s.text)), 'the reviewer gets files whose names are not ASCII');
	await g.stash(dir);
	assert.deepEqual((await g.stashShow(dir, 'stash@{0}')).files.map(f => f.path).sort(), ['día.txt', 'нов.txt'].sort());
	assert.deepEqual(g.parseMultiDiff('diff --git "a/q\\"x.txt" "b/q\\"x.txt"\n--- x\n+++ y\n@@ -1 +1 @@\n-a\n+b\n').files.map(f => f.path), ['q"x.txt']);
}

// --- many files, and one that has gone ------------------------------------------------------------
{
	const dir = repo();
	const long = 'a-rather-long-folder-name-as-projects-tend-to-have-them/'.repeat(2);
	const names = Array.from({ length: 3000 }, (_, i) => `${long}file-${i}.txt`);
	for (const f of names) { write(dir, f, 'x\n'); }
	assert.ok(names.join(' ').length > 131_072 * 2, 'more than one command line can carry');
	await g.stage(dir, [...names, 'gone.tmp']);
	assert.equal((await g.status(dir)).stagedTotal, 3000, 'all of them, although one path does not exist');
	await g.unstage(dir, names);
	assert.equal((await g.status(dir)).stagedTotal, 0);
	const began = Date.now();
	await g.discard(dir, names);
	assert.equal((await g.status(dir)).files.length, 0);
	assert.ok(Date.now() - began < 20_000, 'one git process per file would take far longer');
	await assert.rejects(g.stage(dir, ['../x']), g.GitError);
}

// --- hooks: slow ones are not killed, Cancel stops them, and they see their own git -----------------
if (posix) {
	const dir = repo({ 'a.js': '1\n' });
	const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	const seen = path.join(tmp, 'seen');
	fs.writeFileSync(hook, `#!/bin/sh\ngit diff --cached --name-only -- '*.js' > '${seen}'\n`, { mode: 0o755 });
	write(dir, 'a.js', '2\n');
	await g.stage(dir, ['a.js']);
	await g.commit(dir, 'js');
	assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'a.js', 'a hook\'s own pathspec pattern still matches');
	const survived = path.join(tmp, 'survived');
	fs.writeFileSync(hook, `#!/bin/sh\necho started > '${seen}.2'\nsleep 3\ntouch '${survived}'\n`, { mode: 0o755 });
	write(dir, 'a.js', '3\n');
	await g.stage(dir, ['a.js']);
	const slow = g.commit(dir, 'slow');
	slow.catch(() => undefined);
	for (let i = 0; i < 100 && !fs.existsSync(`${seen}.2`); i++) { await new Promise(r => setTimeout(r, 50)); }
	g.cancelNetwork();
	await rejects(slow, 'nothing', /^Cancelled\.$/);
	await new Promise(r => setTimeout(r, 3500));
	assert.equal(fs.existsSync(survived), false, 'the hook was stopped with git');
	assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), 'js');
	assert.equal((await g.status(dir)).stagedTotal, 1, 'and the staged work is still staged');
	fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

	// Not every failed commit in a repository with hooks is the hook's doing.
	sh(dir, 'config', 'commit.gpgsign', 'true');
	sh(dir, 'config', 'gpg.program', '/bin/false');
	await rejects(g.commit(dir, 'signed'), 'failed', /sign/);
	sh(dir, 'config', 'commit.gpgsign', 'false');
	fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');
	fs.utimesSync(path.join(dir, '.git', 'index.lock'), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
	await rejects(g.commit(dir, 'locked'), 'failed', /Another git command[^]*10 minutes old[^]*index\.lock/);
	fs.rmSync(path.join(dir, '.git', 'index.lock'));
}

// --- renames, submodules, unsafe repositories, links ----------------------------------------------
{
	const dir = repo({ 'old.txt': Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n' });
	sh(dir, 'mv', 'old.txt', 'new.txt');
	fs.appendFileSync(path.join(dir, 'new.txt'), 'tail\n');
	sh(dir, 'add', '-A');
	const f = (await g.status(dir)).files[0];
	assert.deepEqual([f.path, f.from, f.status], ['new.txt', 'old.txt', 'R']);
	const d = await g.diff(dir, 'new.txt', 'staged', 'old.txt');
	assert.equal(d.rows.filter(r => r.k === 'a').length, 1, 'a rename shows what changed, not the whole file');
	assert.equal(d.hunkable, false);

	const inner = path.join(dir, 'nested');
	fs.mkdirSync(inner);
	sh(inner, 'init', '-q');
	commitIn(inner, 'i.txt', 'i\n');
	const nested = (await g.status(dir)).files.find(x => x.path.startsWith('nested'));
	assert.equal(nested.submodule, 'inside', 'a repository inside this one is marked');
	await g.discard(dir, [nested.path]);
	assert.ok(fs.existsSync(path.join(inner, 'i.txt')));

	for (const [url, page] of [
		['ssh://git@github.com:22/o/r.git', 'https://github.com/o/r/compare/main?expand=1'],
		['ssh://git@ssh.github.com:443/o/r.git', 'https://github.com/o/r/compare/main?expand=1'],
		['git@github-work:o/r.git', 'https://github.com/o/r/compare/main?expand=1'],
		['git@github.com-work:o/r.git', 'https://github.com/o/r/compare/main?expand=1'],
	]) {
		attempt(dir, 'remote', 'remove', 'origin');
		sh(dir, 'remote', 'add', 'origin', url);
		assert.equal(await g.pullRequestUrl(dir), page, url);
	}
	sh(dir, 'remote', 'set-url', 'origin', 'git@github.example.org:o/r.git');
	await rejects(g.pullRequestUrl(dir), 'no-remote');
}
if (posix && process.getuid?.() === 0) {
	const dir = repo();
	fs.chownSync(dir, 12345, 12345);
	fs.chownSync(path.join(dir, '.git'), 12345, 12345);
	const st = await g.status(dir);
	assert.equal(st.isRepo, false);
	assert.match(st.problem.text, /dubious ownership/);
	assert.match(st.problem.fix, /^git config --global --add safe\.directory \S+$/);
	assert.deepEqual((await g.listFiles(dir)).files, ['a.txt'], 'its files can still be read');
	await assert.rejects(g.stage(dir, ['a.txt']), /dubious ownership/);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-git-flow: all assertions passed');
