// Folded tool cards (media/toolGroups.js): which kind each tool is, and the one line a folded
// run of them shows. Also pins how main.js uses it: failed and running cards are never folded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = f => fs.readFileSync(new URL(`../media/${f}`, import.meta.url), 'utf8');
const ctx = {};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('toolGroups.js'), ctx);
const G = ctx.StormToolGroups;

assert.equal(G.MIN_GROUP, 3);

assert.equal(G.category('run_command'), 'command');
assert.equal(G.category('write_file'), 'edit');
assert.equal(G.category('edit_file'), 'edit');
assert.equal(G.category('read_file'), 'read');
assert.equal(G.category('list_dir'), 'read');
assert.equal(G.category('search_files'), 'search');
assert.equal(G.category('glob_files'), 'search');
assert.equal(G.category('mcp__server__thing'), 'other');
assert.equal(G.category(''), 'other');

assert.equal(G.summarize(['read_file', 'read_file', 'read_file', 'read_file']), 'Read 4 files');
assert.equal(G.summarize(['read_file']), 'Read 1 file');
assert.equal(G.summarize(['run_command', 'read_file', 'run_command']), 'Ran 2 commands, read 1 file');
// Commands and edits outrank reads and searches, whatever order they happened in.
assert.equal(G.summarize(['read_file', 'search_files', 'edit_file', 'run_command']), 'Ran 1 command, edited 1 file and 2 more');
assert.equal(G.summarize(['search_files', 'glob_files']), 'Ran 2 searches');
assert.equal(G.summarize(['mcp__a__b', 'read_file', 'mcp__a__c']), 'Read 1 file, made 2 other calls');
assert.equal(G.summarize(['mcp__a__b']), 'Made 1 other call');
assert.equal(G.summarize([]), 'No calls');
// A name that collides with Object.prototype must not be read off it.
assert.equal(G.summarize(['constructor', 'toString', '__proto__']), 'Made 3 other calls');

// Every tool the agent has is shown in words, not as a raw call, with an icon of its own.
{
	const names = src => [...fs.readFileSync(new URL(src, import.meta.url), 'utf8').matchAll(/^\t*name: '([a-z_]+)',$/gm)].map(m => m[1]);
	const tools = [...names('../src/agent/tools.ts'), ...names('../src/persona/todos.ts')];
	assert.ok(tools.length > 15);
	for (const name of tools) {
		assert.ok(!/[(_]/.test(G.label(name, {})), `${name} has a label: ${G.label(name, {})}`);
		assert.notEqual(G.icon(name), 'plug', `${name} has an icon`);
	}
}
assert.equal(G.label('read_file', { path: 'src/a.ts' }), 'Read src/a.ts');
assert.equal(G.activity('run_command', { command: 'npm  test' }), 'Running npm test');
assert.equal(G.label('Edit', { file_path: 'src/a.ts' }), 'Edit src/a.ts');
assert.equal(G.target('read_file', { path: 'src/a.ts', offset: 40 }).line, 40);
assert.equal(G.label('mcp__github__create_issue', {}), 'github: create issue');
assert.equal(G.icon('mcp__github__create_issue'), 'plug');

// Nothing found is not one thing found, and a tool's own bracketed note is not a result.
assert.equal(G.result('search_files', 'No matches for "foo".', false), 'no matches');
assert.equal(G.result('glob_files', 'No files match "*.x".', false), 'no files');
assert.equal(G.result('search_files', 'a.ts:1: x', false), '1 match');
assert.equal(G.result('search_files', 'a.ts:1: x\nb.ts:2: y\n[stopped at 2 matches]', false), '2 matches');
assert.equal(G.result('list_dir', 'Contents of .\na\nb', false), '2 entries');
assert.equal(G.result('run_command', '\nboom\nstack', true), 'boom');
assert.equal(G.result('run_command', 'TAP version 13\n# boom\n\n[exit code 1]', true), 'exit code 1');
assert.equal(G.result('run_command', '', false), '');

assert.equal(G.workSummary(18, 134_000, 0), 'Worked for 2m 14s, 18 steps');
assert.equal(G.workSummary(1, undefined, 1), 'Worked, 1 step, 1 failed');
assert.equal(G.elapsed(3_780_000), '1h 3m');

// main.js: tolerates a missing toolGroups.js, and never folds a running or failed card.
const main = read('main.js');
assert.ok(main.includes("typeof StormToolGroups === 'undefined'"), 'main.js must tolerate a missing toolGroups.js');
const foldable = /function isFoldableTool\(el\) \{([\s\S]*?)\n\t\}/.exec(main);
assert.ok(foldable, 'main.js has isFoldableTool');
assert.ok(foldable[1].includes("'running'") && foldable[1].includes("'tool-error'"), 'running and failed cards are excluded');
assert.ok(foldable[1].includes('.tool.running, .tool.tool-error'), 'and so is a card with a running or failed call nested in it');

// The stylesheet styles the group, and uses no hard-coded colour for it.
const css = read('main.css');
const rule = /\.tool-group\s*\{([^}]*)\}/.exec(css);
assert.ok(rule, '.tool-group is styled');
assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(rule[1].replace(/var\([^)]*\)/g, '')), '.tool-group takes its colours from variables');

console.log('test-tool-groups: all assertions passed');
