// Per-chat git worktrees (src/git/repo.ts): the branch name, creating one from HEAD, telling
// whether it has uncommitted work, and removing it without ever forcing.
//   node scripts/build-tests.mjs && node scripts/test-worktree.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const g = await import(new URL('../out/git/repo.js', import.meta.url));
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-wt-')));
const rejects = (p, pattern) => assert.rejects(p, e => e instanceof g.GitError && pattern.test(e.message));

// Branch names: always a valid ref, whatever the title holds.
assert.equal(g.worktreeBranchName('Fix the login bug!', 'ab12cd34ef'), 'stormcoder/fix-the-login-bug-ab12cd34');
assert.equal(g.worktreeBranchName('', 'id7'), 'stormcoder/chat-id7');
assert.equal(g.worktreeBranchName('../../etc ~^:?*[ \\ ..lock', 'ID_9'), 'stormcoder/etc-lock-id-9');
assert.equal(g.worktreeBranchName('日本語だけ', ''), 'stormcoder/chat-x');
assert.equal(g.worktreeBranchName('a'.repeat(80) + ' tail', 'z'), `stormcoder/${'a'.repeat(32)}-z`);
assert.equal(g.worktreeBranchName('thirty-one characters long title- more', 'q'), 'stormcoder/thirty-one-characters-long-title-q', 'no trailing dash after the cut');

// Not a repository, and a repository with no commit yet.
const plain = path.join(tmp, 'plain');
fs.mkdirSync(plain);
await rejects(g.addWorktree(plain, path.join(tmp, 'wt-plain'), 'stormcoder/x-1'), /not one/);
const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
sh(repo, 'init', '-q', '-b', 'main');
sh(repo, 'config', 'user.name', 'Test');
sh(repo, 'config', 'user.email', 'test@example.com');
await rejects(g.addWorktree(repo, path.join(tmp, 'wt-empty'), 'stormcoder/x-1'), /at least one commit/);
assert.equal(fs.existsSync(path.join(tmp, 'wt-empty')), false);

fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
sh(repo, 'add', '-A');
sh(repo, 'commit', '-q', '-m', 'first');
fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted in the project\n');

// A worktree is cut from HEAD on its own branch; the project's uncommitted work is not in it.
const dir = path.join(tmp, 'worktrees', 'key', 'chat1');
const wt = await g.addWorktree(path.join(repo), dir, 'stormcoder/first-chat1');
assert.deepEqual(wt, { path: dir, branch: 'stormcoder/first-chat1' });
assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\n');
assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'stormcoder/first-chat1');
assert.equal(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main', 'the project stays on its branch');
assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'uncommitted in the project\n', 'and keeps its uncommitted work');

// The same folder or the same branch twice is refused; so is a name git would not accept.
await rejects(g.addWorktree(repo, dir, 'stormcoder/other-1'), /already exists/);
await rejects(g.addWorktree(repo, path.join(tmp, 'worktrees', 'key', 'chat2'), 'stormcoder/first-chat1'), /already exists|already used|exists/i);
await rejects(g.addWorktree(repo, path.join(tmp, 'worktrees', 'key', 'chat3'), 'bad..name'), /valid branch name/);
assert.equal(fs.existsSync(path.join(tmp, 'worktrees', 'key', 'chat3')), false);

// Dirty: untracked, changed and staged files all count; ignored files do not.
assert.equal(await g.worktreeDirty(dir), false);
fs.mkdirSync(path.join(dir, 'ignored'));
fs.writeFileSync(path.join(dir, 'ignored', 'x'), 'x');
assert.equal(await g.worktreeDirty(dir), false, 'an ignored file is not work to lose');
fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
assert.equal(await g.worktreeDirty(dir), true);

// Removing a worktree with uncommitted work is refused, and nothing is deleted.
await rejects(g.removeWorktree(repo, dir), /./);
assert.equal(fs.existsSync(path.join(dir, 'new.txt')), true);

// Committed work lives on the branch; the folder can then go and the branch stays.
sh(dir, 'add', '-A');
sh(dir, 'commit', '-q', '-m', 'work in the chat');
fs.rmSync(path.join(dir, 'ignored'), { recursive: true });
assert.equal(await g.worktreeDirty(dir), false);
await g.removeWorktree(repo, dir);
assert.equal(fs.existsSync(dir), false);
assert.match(sh(repo, 'branch', '--list', 'stormcoder/first-chat1'), /stormcoder\/first-chat1/);
assert.match(sh(repo, 'log', '-1', '--format=%s', 'stormcoder/first-chat1'), /work in the chat/);
assert.doesNotMatch(sh(repo, 'worktree', 'list'), /chat1/);

// A folder that is already gone is only pruned.
const gone = path.join(tmp, 'worktrees', 'key', 'chat4');
await g.addWorktree(repo, gone, 'stormcoder/gone-4');
fs.rmSync(gone, { recursive: true, force: true });
await g.removeWorktree(repo, gone);
assert.doesNotMatch(sh(repo, 'worktree', 'list'), /chat4/);

// A project opened as a subfolder of its repository: the chat works in that same subfolder of the
// worktree, and closing it removes the whole checkout.
{
	const mono = path.join(repo, 'packages', 'app');
	fs.mkdirSync(mono, { recursive: true });
	fs.writeFileSync(path.join(mono, 'index.js'), 'x\n');
	sh(repo, 'add', 'packages');
	sh(repo, 'commit', '-q', '-m', 'package');
	const at = path.join(tmp, 'worktrees', 'key', 'chat5');
	const sub = await g.addWorktree(mono, at, 'stormcoder/sub-5');
	assert.equal(sub.path, path.join(at, 'packages', 'app'), 'the chat gets the folder that was opened, not the repository above it');
	assert.equal(fs.readFileSync(path.join(sub.path, 'index.js'), 'utf8').trim(), 'x');
	assert.equal(await g.worktreeDirty(sub.path), false);
	fs.writeFileSync(path.join(at, 'above.txt'), 'x\n');
	assert.equal(await g.worktreeDirty(sub.path), true, 'work elsewhere in the checkout counts');
	fs.rmSync(path.join(at, 'above.txt'));
	await g.removeWorktree(mono, sub.path);
	assert.equal(fs.existsSync(at), false, 'the whole checkout goes');
	// The opened subfolder itself was deleted in the chat, and that is committed: the checkout is still found.
	const at6 = path.join(tmp, 'worktrees', 'key', 'chat6');
	const six = await g.addWorktree(mono, at6, 'stormcoder/sub-6');
	sh(at6, 'rm', '-rq', 'packages');
	sh(at6, 'commit', '-q', '-m', 'gone');
	await g.removeWorktree(repo, six.path);
	assert.equal(fs.existsSync(at6), false);
	// Never the repository's own folder, or a folder of another repository.
	await g.removeWorktree(repo, repo);
	await g.removeWorktree(repo, plain);
	assert.ok(fs.existsSync(path.join(repo, 'a.txt')) && fs.existsSync(plain));
}

// Commits on a detached HEAD are held by nothing but the folder.
{
	const at = path.join(tmp, 'worktrees', 'key', 'chat7');
	await g.addWorktree(repo, at, 'stormcoder/det-7');
	sh(at, 'checkout', '-q', '--detach');
	assert.equal(await g.worktreeDirty(at), false, 'detached on a commit a branch holds');
	fs.writeFileSync(path.join(at, 'only-here.txt'), 'x\n');
	sh(at, 'add', '-A');
	sh(at, 'commit', '-q', '-m', 'only here');
	assert.equal(await g.worktreeDirty(at), true, 'a commit no branch holds is work to lose');
	sh(at, 'checkout', '-q', '-B', 'stormcoder/det-7');
	await g.removeWorktree(repo, at);
}

// A post-checkout hook that fails is reported by git after the checkout is complete.
if (process.platform !== 'win32') {
	const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, '#!/bin/sh\necho "hook: no node_modules" >&2\nexit 1\n', { mode: 0o755 });
	const at = path.join(tmp, 'worktrees', 'key', 'chat8');
	const made = await g.addWorktree(repo, at, 'stormcoder/hook-8');
	assert.equal(made.path, at);
	assert.match(made.note, /no node_modules/, 'and the chat is told what it said');
	fs.rmSync(hook);
	await g.removeWorktree(repo, at);
}

// Merging a chat's branch back into the project.
{
	sh(repo, 'checkout', '-q', '--', '.');
	const at = path.join(tmp, 'worktrees', 'key', 'chat9');
	const chat = await g.addWorktree(repo, at, 'stormcoder/merge-9');
	await rejects(g.mergeWorktree(repo, at), /already has everything/);
	fs.writeFileSync(path.join(at, 'feature.txt'), 'f\n');
	await rejects(g.mergeWorktree(repo, at), /Commit this chat's changes first/);
	sh(at, 'add', '-A');
	sh(at, 'commit', '-q', '-m', 'feature');
	fs.writeFileSync(path.join(repo, 'mine.txt'), 'uncommitted, unrelated\n');
	const info = await g.worktreeMergeInfo(repo, at);
	assert.deepEqual([info.branch, info.into, info.commits.map(c => c.subject), info.dirty], [chat.branch, 'main', ['feature'], false]);
	await rejects(g.mergeWorktree(repo, at, 'other'), /is on main now, not other/);
	assert.equal(fs.existsSync(path.join(repo, 'feature.txt')), false);
	assert.deepEqual(await g.mergeWorktree(repo, at, 'main'), { into: 'main', commits: 1 });
	assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').trim(), 'f');
	assert.equal(fs.readFileSync(path.join(repo, 'mine.txt'), 'utf8'), 'uncommitted, unrelated\n');

	// A conflict: the project is put back exactly as it was, uncommitted work included.
	fs.writeFileSync(path.join(at, 'a.txt'), 'theirs\n');
	sh(at, 'commit', '-qam', 'theirs');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'ours\n');
	sh(repo, 'commit', '-qam', 'ours');
	const head = sh(repo, 'rev-parse', 'HEAD');
	const before = sh(repo, 'status', '--porcelain');
	await rejects(g.mergeWorktree(repo, at, 'main'), /taken back.*\n.*a\.txt|taken back[^]*a\.txt/);
	assert.equal(sh(repo, 'rev-parse', 'HEAD'), head);
	assert.equal(sh(repo, 'status', '--porcelain'), before);
	assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').trim(), 'ours');
	assert.equal((await g.status(repo)).merging, false);

	// Uncommitted changes in the way: git refuses to start and nothing is touched.
	sh(at, 'reset', '-q', '--hard', 'main');
	fs.writeFileSync(path.join(at, 'a.txt'), 'next\n');
	sh(at, 'commit', '-qam', 'next');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'my unsaved edit\n');
	await rejects(g.mergeWorktree(repo, at, 'main'), /would be overwritten/);
	assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'my unsaved edit\n');
	// Another repository's folder is not mergeable by name.
	const foreign = path.join(tmp, 'foreign');
	sh(tmp, 'clone', '-q', repo, foreign);
	await rejects(g.worktreeMergeInfo(repo, foreign), /not work in a worktree/);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-worktree: all assertions passed');
