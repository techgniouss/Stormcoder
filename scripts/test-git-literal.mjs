/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Pathspec literalness, diff errors, stash identity, status caps, and the bounded commit-message diff.
//   node scripts/build-tests.mjs && node scripts/test-git-literal.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const g = await import(new URL('../out/git/repo.js', import.meta.url));
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-gitlit-'));
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const rejects = async (p, kind) => { await assert.rejects(p, e => e instanceof g.GitError && (!kind || e.kind === kind), `expected GitError ${kind ?? ''}`); };

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
sh(repo, 'init', '-q', '-b', 'main');
sh(repo, 'config', 'user.name', 'Test');
sh(repo, 'config', 'user.email', 'test@example.com');
sh(repo, 'config', 'core.autocrlf', 'false');
write(repo, 'base.txt', 'base\n');
sh(repo, 'add', '-A');
sh(repo, 'commit', '-q', '-m', 'init');

// A bracketed name is a name, never a pattern that also matches app/i/page.tsx.
write(repo, 'app/[id]/page.tsx', 'one\n');
write(repo, 'app/i/page.tsx', 'other\n');
write(repo, 'a.log', 'log a\n');
write(repo, 'b.log', 'log b\n');
await g.stage(repo, ['app/[id]/page.tsx']);
let s = await g.status(repo);
assert.deepEqual(s.files.filter(f => f.staged).map(f => f.path), ['app/[id]/page.tsx'], 'only the bracketed file is staged');
await g.unstage(repo, ['app/[id]/page.tsx']);
assert.equal((await g.status(repo)).stagedTotal, 0);

// Discarding "*.log" must not delete the other logs (it names no file).
await g.discard(repo, ['*.log']);
assert.ok(fs.existsSync(path.join(repo, 'a.log')) && fs.existsSync(path.join(repo, 'b.log')), 'a glob must not delete other files');
assert.ok(fs.existsSync(path.join(repo, 'app/i/page.tsx')));

// The diff of a bracketed file is its own.
const d = await g.diff(repo, 'app/[id]/page.tsx', 'untracked');
assert.ok(d.rows.some(r => r.k === 'a' && r.t === 'one'));
assert.equal((await g.diff(repo, 'base.txt', 'staged')).rows.length, 0);

// Failures are errors, not an empty diff.
await assert.rejects(g.diff(path.join(tmp, 'nowhere'), 'x', 'staged'));

// Stash identity: positions shift, so an action with a stale sha is refused.
sh(repo, 'add', '-A');
sh(repo, 'commit', '-q', '-m', 'files');
write(repo, 'base.txt', 'one\n');
await g.stash(repo);
write(repo, 'base.txt', 'two\n');
await g.stash(repo);
let list = (await g.status(repo)).stashList;
assert.equal(list.length, 2);
assert.match(list[0].sha, /^[0-9a-f]{40}$/);
const older = list[1];
const token = `${older.ref}#${older.sha}`;
write(repo, 'base.txt', 'three\n');
await g.stash(repo); // shifts every position
await rejects(g.stashDrop(repo, token), 'nothing');
assert.equal((await g.status(repo)).stashes, 3, 'nothing was dropped');
list = (await g.status(repo)).stashList;
await g.stashDrop(repo, `${list[2].ref}#${list[2].sha}`);
assert.equal((await g.status(repo)).stashes, 2);

// Per-area counts stay apart.
write(repo, 'count.txt', 'a\nb\n');
sh(repo, 'add', 'count.txt');
sh(repo, 'commit', '-q', '-m', 'count');
write(repo, 'count.txt', 'a\nb\nc\n');
sh(repo, 'add', 'count.txt');
write(repo, 'count.txt', 'a\nb\nc\nd\ne\n');
s = await g.status(repo);
const cf = s.files.find(f => f.path === 'count.txt');
assert.equal(cf.stagedAdded, 1);
assert.equal(cf.unstagedAdded, 2);
assert.equal(cf.added, 3);

// The file cap keeps staged files and counts the rest.
const big = path.join(tmp, 'big');
fs.mkdirSync(big);
sh(big, 'init', '-q', '-b', 'main');
sh(big, 'config', 'user.name', 'T');
sh(big, 'config', 'user.email', 't@example.com');
for (let i = 0; i < 30; i++) { write(big, `u/${i}.txt`, 'x\n'); }
write(big, 'staged.txt', 's\n');
sh(big, 'add', 'staged.txt');
const capped = await g.status(big, 10);
assert.equal(capped.files.length, 10);
assert.equal(capped.moreFiles, 21);
assert.ok(capped.files.some(f => f.path === 'staged.txt'), 'staged files survive the cap');
assert.equal(capped.stagedTotal, 1);

// The prompt diff replaces protected files and cuts long ones.
write(big, 'vault.key', 'TOPSECRETVALUE\n');
write(big, 'long.txt', 'y'.repeat(20000) + '\n');
sh(big, 'add', 'vault.key', 'long.txt');
const text = await g.stagedDiffForPrompt(big, rel => !rel.endsWith('.key'), 500);
assert.ok(!text.includes('TOPSECRETVALUE'), 'protected contents never reach the prompt');
assert.ok(text.includes('[protected file changed: vault.key]'));
assert.ok(text.includes('diff cut'));
assert.ok(text.length < 3000);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-git-literal: all assertions passed');
