/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/providers/toolCalls.ts and the tool-name/argument
// normalization in src/agent/tools.ts. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-tool-calls.mjs
//
// These two layers are what make a non-frontier model usable: everything here is a
// malformation observed from real gateways (NVIDIA NIM, DashScope, Ollama, OpenRouter's
// smaller models) that previously became a dead tool call and a wasted step.
import assert from 'node:assert/strict';
import Module from 'node:module';

// tools.ts imports `vscode` at module load; nothing here calls into it.
const vscodeStub = {
	workspace: { workspaceFolders: [], getConfiguration: () => ({ get: () => undefined }), isTrusted: true },
	window: {},
	Uri: { file: p => ({ fsPath: p }), joinPath: (_b, ...p) => ({ fsPath: p.join('/') }) },
};
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.apply(this, [request, ...rest]);
};

const { MALFORMED_ARGS, extractTextToolCalls, parseToolArgs } = await import('../out/providers/toolCalls.js');
const { normalizeToolCall } = await import('../out/agent/tools.js');

const KNOWN = new Set(['read_file', 'list_dir', 'search_files', 'glob_files', 'write_file', 'edit_file', 'run_command']);

// 1. Argument repair. Each input is a shape a real gateway emitted; all must reach the
//    same object rather than an un-actionable error.
{
	const cases = [
		['{"path":"src/a.ts"}', { path: 'src/a.ts' }],
		['', {}],
		['```json\n{"path":"src/a.ts"}\n```', { path: 'src/a.ts' }],                     // fenced
		['{"path":"src/a.ts",}', { path: 'src/a.ts' }],                                  // trailing comma
		['{"path":"C:\\Users\\me\\a.ts"}', { path: 'C:\\Users\\me\\a.ts' }],         // undoubled Windows path backslashes
		['{path: "a.ts", content: "x, y: z"}', { path: 'a.ts', content: 'x, y: z' }],     // bare keys; a key-looking string is untouched
		['{"path":"src/a.ts", "replaceAll": True}', { path: 'src/a.ts', replaceAll: true }], // Python literals
		['{"path":"src/a.ts", "limit": None}', { path: 'src/a.ts', limit: null }],
		['"{\\"path\\":\\"src/a.ts\\"}"', { path: 'src/a.ts' }],                          // double-encoded
		['Here you go: {"path":"src/a.ts"} — done', { path: 'src/a.ts' }],                // narrated
		['{"path":"src/a.ts", "content":"x', { path: 'src/a.ts', content: 'x' }],         // cut off mid-string
		['{"path":"src/a.ts", "edits":[{"oldText":"a","newText":"b"}', { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] }],
		// Raw line breaks/tabs inside a string — a write_file whose content was not escaped.
		['{"path":"a.py","content":"def f():\n\treturn 1\n"}', { path: 'a.py', content: 'def f():\n\treturn 1\n' }],
		// A Python dict: single quotes, with an apostrophe inside a double-quoted value left alone.
		["{'path': 'src/a.ts', 'recursive': True, 'note': \"don't\"}", { path: 'src/a.ts', recursive: true, note: "don't" }],
		["{'content': 'it\\'s \"quoted\"'}", { content: 'it\'s "quoted"' }],
	];
	assert.deepStrictEqual(cases.map(([raw]) => parseToolArgs(raw)), cases.map(([, want]) => want));
}

// 2. Genuinely unreadable arguments are reported as such, not silently emptied — the tool
//    layer keys off this marker to quote the text back to the model.
{
	const parsed = parseToolArgs('path = src/a.ts');
	assert.deepStrictEqual(parsed, { [MALFORMED_ARGS]: 'path = src/a.ts' });
}

// 3. Tool calls written into prose are recovered, and the wrapper text is removed from
//    what the user sees. Without this the step reads as "prose, no tool call" and the run
//    ends having done nothing.
{
	const cases = [
		'Let me look.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "src/a.ts"}}\n</tool_call>',
		'Let me look.\n<function=read_file>{"path": "src/a.ts"}</function>',
		'Let me look.\n```json\n{"name": "read_file", "arguments": {"path": "src/a.ts"}}\n```',
		'Let me look.\n{"name": "read_file", "parameters": {"path": "src/a.ts"}}',
		'Let me look.\n<tool_call>\n{"name": "read_file", "arguments": "{\\"path\\": \\"src/a.ts\\"}"}\n</tool_call>',
	];
	assert.deepStrictEqual(
		cases.map(c => extractTextToolCalls(c, KNOWN)).map(r => ({ names: r.calls.map(c => c.name), args: r.calls.map(c => c.args), text: r.text })),
		cases.map(() => ({ names: ['read_file'], args: [{ path: 'src/a.ts' }], text: 'Let me look.' })));
}

// 4. Two calls in one message are both recovered, in order, and neither is double-counted
//    by the overlapping bare-JSON pattern.
{
	const content = '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>\n'
		+ '<tool_call>{"name":"list_dir","arguments":{"path":"src"}}</tool_call>';
	const { calls, text } = extractTextToolCalls(content, KNOWN);
	assert.deepStrictEqual({ names: calls.map(c => c.name), ids: new Set(calls.map(c => c.id)).size, text }, { names: ['read_file', 'list_dir'], ids: 2, text: '' });
}

// 5. Prose that merely contains JSON is left alone. The ambiguous forms only count when
//    the name is a tool that exists this run, or a real answer about JSON would be eaten.
{
	const cases = [
		'The config looks like {"name": "my-package", "version": "1.0.0"}.',
		'Here is the shape: {"name": "not_a_real_tool", "arguments": {"x": 1}}',
		'No braces here at all.',
	];
	assert.deepStrictEqual(
		cases.map(c => extractTextToolCalls(c, KNOWN)),
		cases.map(c => ({ calls: [], text: c })));
}

// 6. Tool and argument synonyms from other agent products are accepted. Small models reach
//    for these by reflex; refusing them costs a step and they usually repeat themselves.
{
	const cases = [
		[{ id: '1', name: 'bash', args: { cmd: 'npm test' } }, { name: 'run_command', args: { command: 'npm test' } }],
		[{ id: '1', name: 'str_replace_editor', args: { file_path: 'a.ts', old_str: 'x', new_str: 'y' } },
		{ name: 'edit_file', args: { path: 'a.ts', oldText: 'x', newText: 'y' } }],
		[{ id: '1', name: 'view', args: { file_path: 'a.ts' } }, { name: 'read_file', args: { path: 'a.ts' } }],
		[{ id: '1', name: 'grep', args: { pattern: 'foo', include: '*.ts' } }, { name: 'search_files', args: { query: 'foo', glob: '*.ts' } }],
		[{ id: '1', name: 'create_file', args: { file_path: 'a.ts', file_text: 'x' } }, { name: 'write_file', args: { path: 'a.ts', content: 'x' } }],
		[{ id: '1', name: 'READ_FILE', args: { path: 'a.ts' } }, { name: 'read_file', args: { path: 'a.ts' } }],
		// A correctly-spelled tool and argument is passed through untouched.
		[{ id: '1', name: 'read_file', args: { path: 'a.ts', limit: 20 } }, { name: 'read_file', args: { path: 'a.ts', limit: 20 } }],
	];
	assert.deepStrictEqual(
		cases.map(([input]) => { const c = normalizeToolCall(input); return { name: c.name, args: c.args }; }),
		cases.map(([, want]) => want));
}

// 6b. An everyday word that is also a tool's other name is a call only when it comes with arguments.
{
	const known = new Set(['glob', 'read_file']);
	assert.deepStrictEqual(extractTextToolCalls('```json\n{"name": "glob", "version": "1.0.0"}\n```', known).calls, []);
	assert.strictEqual(extractTextToolCalls('{"name": "glob", "arguments": {"pattern": "*.ts"}}', known).calls.length, 1);
}

// 7. An unrecognized name is left as-is, so executeTool can name the real tools rather
//    than this layer guessing.
{
	assert.strictEqual(normalizeToolCall({ id: '1', name: 'invent_something', args: {} }).name, 'invent_something');
}

{
	// A wrapper that matched but would not parse is reported, not swallowed into the answer.
	const bad = extractTextToolCalls('<tool_call>{not json at all</tool_call>', KNOWN);
	assert.deepStrictEqual(bad.calls, []);
	assert.equal(bad.unparsed, 1);
	assert.equal(extractTextToolCalls('plain prose with { braces }', KNOWN).unparsed, undefined);
}

// The native call forms of current models, when a gateway leaves them in the text. Values are text
// unless the tool's schema says otherwise.
{
	const types = tool => tool === 'read_file' ? { path: 'string', limit: 'integer' } : tool === 'edit_file' ? { path: 'string', edits: 'array', replaceAll: 'boolean' } : { content: 'string' };
	const calls = text => {
		const got = extractTextToolCalls(text, KNOWN, types);
		return [got.calls.map(c => [c.name, c.args]), got.text];
	};
	const want = [[['read_file', { path: 'src/a.ts', limit: 20 }]], 'Reading.'];
	for (const form of [
		'<function_calls>\n<invoke name="read_file">\n<parameter name="path">src/a.ts</parameter>\n<parameter name="limit">20</parameter>\n</invoke>\n</function_calls>',
		'<tool_call>read_file\n<arg_key>path</arg_key>\n<arg_value>src/a.ts</arg_value>\n<arg_key>limit</arg_key>\n<arg_value>20</arg_value>\n</tool_call>',
		'<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/a.ts\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>',
		'<|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>{"path":"src/a.ts","limit":20}<|tool_call_end|><|tool_calls_section_end|>',
		'<tool_call>{"name":"read_file","arguments":{"path":"src/a.ts","limit":20}}</tool_call>',
	]) {
		assert.deepStrictEqual(calls(`Reading.\n${form}`), want, form);
	}
	// Two calls in one block, a typed array and boolean, and digits that are meant as text.
	const [two] = calls('<function_calls><invoke name="edit_file"><parameter name="path">a.ts</parameter><parameter name="edits">[{"oldText":"a","newText":"b"}]</parameter><parameter name="replaceAll">true</parameter></invoke><invoke name="write_file"><parameter name="content">123</parameter></invoke></function_calls>');
	assert.deepStrictEqual(two, [['edit_file', { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }], replaceAll: true }], ['write_file', { content: '123' }]]);
	// A call that never closed was still meant as one; the same tag shown as code was not.
	assert.strictEqual(extractTextToolCalls('Now: <tool_call>{"name":"read_file"', KNOWN).unparsed, 1);
	assert.strictEqual(extractTextToolCalls('Models write `<tool_call>` before JSON { like this }.', KNOWN).unparsed, undefined);
	assert.deepStrictEqual(extractTextToolCalls('<invoke name="build-target">x {}</invoke>', KNOWN).calls, [], 'ordinary XML');
}

// Repairs only touch the JSON around a value, never the value: Python words, commas before a
// bracket and comments inside a string are the file's own text.
{
	const content = 'x = [1, 2, ]\nif True: return None\nurl = "http://a//b" # {a: 1,}';
	const raw = `{"path": "a.py", "content": ${JSON.stringify(content)}, "replaceAll": True,}`;
	assert.deepStrictEqual(parseToolArgs(raw), { path: 'a.py', content, replaceAll: true });
}

console.log('test-tool-calls.mjs: all assertions passed');
