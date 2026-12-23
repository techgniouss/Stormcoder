/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Ranking for the command palette and the settings search (shell/fuzzy.js).
import assert from 'node:assert/strict';
await import('../shell/fuzzy.js');
const { rank, score } = globalThis.StormFuzzy;

const entries = [
	{ id: 'scratch', label: 'New Scratch Chat', description: 'A chat in an empty folder of its own' },
	{ id: 'worktree', label: 'New Chat in a Worktree' },
	{ id: 'new', label: 'New Chat' },
	{ id: 'settings', label: 'Go to Settings' },
	{ id: 'memory', label: 'Settings: Memory' },
	{ id: 'perm', label: 'Settings: Agent permissions', keywords: 'approval full auto' },
	{ id: 'zoomin', label: 'Zoom In' },
	{ id: 'zoomout', label: 'Zoom Out' },
	{ id: 'logs', label: 'Open Logs Folder' },
	{ id: 'close', label: 'Close Chat' },
	{ id: 'quit', label: 'Quit Stormcoder' },
	{ id: 'skill', label: '$(add) New Skill…' },
];
const top = (q, recent) => rank(entries, q, recent).map(i => entries[i].id);

// The exact name wins over longer names that contain the same words.
assert.equal(top('new chat')[0], 'new');
assert.equal(top('New Chat')[0], 'new');
assert.deepEqual(new Set(top('new chat')), new Set(['new', 'worktree', 'scratch']));
assert.equal(top('new skill')[0], 'skill', 'icon markers and the trailing dots do not count');
// Everything the audit found missing is reachable by its plain name.
for (const [q, id] of [['stngs', 'settings'], ['zoom', 'zoomin'], ['logs', 'logs'], ['memory', 'memory'], ['permissions', 'perm'], ['approval', 'perm'], ['close chat', 'close'], ['quit', 'quit']]) {
	assert.equal(top(q)[0], id, q);
}
// Tiers: exact, prefix, word start, substring, other text, scattered letters.
const tiers = ['chat', 'chat room', 'new chat', 'xchat', 'other', 'c h a t'].map(label => score({ label, keywords: label === 'other' ? 'chat' : '' }, 'chat'));
for (let i = 1; i < tiers.length; i++) { assert.ok(tiers[i] < tiers[i - 1], `tier ${i}: ${tiers.join(' ')}`); }
// Recent use orders entries of the same kind and never lifts a worse kind of match.
assert.equal(top('zoom', ['zoomout'])[0], 'zoomout');
assert.equal(top('new chat', ['scratch', 'worktree'])[0], 'new');
// A page that holds a setting comes after the command that does the thing, but still beats a worse match.
const engine = [{ label: 'Settings: Agent engine', weight: -50 }, { label: 'Choose Agent Engine (Built-in or Claude Code)' }, { label: 'Other', keywords: 'agent engine' }];
assert.deepEqual(rank(engine, 'agent engine'), [1, 0, 2]);
// Scattered letters are used only when nothing else matched.
assert.deepEqual(rank([{ label: 'mcp' }, { label: 'my cool project' }], 'mcp'), [0]);
assert.deepEqual(rank([{ label: 'my cool project' }], 'mcp'), [0]);
assert.deepEqual(rank([{ label: 'monthly electricity comparison report' }], 'mcp'), [], 'letters spread too thin do not match');
assert.deepEqual(top('zzz'), []);
// No query leaves the order alone.
assert.deepEqual(rank(entries, '  '), entries.map((_e, i) => i));
console.log('palette ranking: all assertions passed');
