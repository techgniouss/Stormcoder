/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// How src/mcp/manager.ts starts servers for a run (side by side, without making it wait), what it
// says about the ones that fail, how it keeps their tools current, and the variables a config may use.
//   node scripts/build-tests.mjs && node scripts/test-mcp-start.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';

const files = {};
let settingsServers = {};
const vscodeStub = {
	workspace: {
		isTrusted: true,
		workspaceFolders: [{ uri: { fsPath: os.tmpdir(), path: '/repo' } }],
		getConfiguration: () => ({ get: key => (key === 'mcp.servers' ? settingsServers : undefined) }),
		fs: { async readFile(uri) { if (!(uri.path in files)) { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } return new TextEncoder().encode(files[uri.path]); } },
	},
	Uri: { joinPath: (base, ...parts) => ({ path: [base.path, ...parts].join('/') }) },
	window: {},
};
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest); };
const { McpManager } = await import(new URL('../out/mcp/manager.js', import.meta.url));
const { shouldDefer, toolDirectory, findTools } = await import(new URL('../out/mcp/deferred.js', import.meta.url));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-start-'));
const script = path.join(dir, 'server.cjs');
// Answers after DELAY ms; fails to start while the file FAIL exists; `grow` adds a tool and says so.
fs.writeFileSync(script, `
const fs = require('fs');
if (process.env.FAIL && fs.existsSync(process.env.FAIL)) { console.error('no such database'); process.exit(4); }
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const tools = [{ name: 'one' }, { name: 'args', description: JSON.stringify([process.argv.slice(2), process.env.T, process.cwd()]) }];
require('readline').createInterface({ input: process.stdin }).on('line', line => {
	const m = JSON.parse(line);
	if (m.method === 'initialize') { setTimeout(() => send({ id: m.id, result: { capabilities: { tools: { listChanged: true } } } }), Number(process.env.DELAY || 0)); }
	if (m.method === 'tools/list') { send({ id: m.id, result: { tools } }); }
	if (m.method === 'tools/call') {
		if (m.params.name === 'one') { tools.shift(); tools.push({ name: 'two' }); send({ method: 'notifications/tools/list_changed' }); }
		send({ id: m.id, result: { content: [{ type: 'text', text: 'ran ' + m.params.name }] } });
	}
});
`);
const server = (env = {}, args = []) => ({ command: process.execPath, args: [script, ...args], env });
const until = async (test, ms = 5000) => { for (const end = Date.now() + ms; !test() && Date.now() < end;) { await new Promise(r => setTimeout(r, 20)); } assert.ok(test(), String(test)); };
const names = m => m.tools().map(t => t.name);

// Three slow servers start side by side; a run waits for its limit, not for them, and their tools
// come after the ones it already had.
{
	settingsServers = { slow1: server({ DELAY: 900 }), quick: server(), slow2: server({ DELAY: 900 }), slow3: server({ DELAY: 900 }) };
	const m = new McpManager();
	let changes = 0;
	m.onDidChange(() => { changes++; });
	const began = Date.now();
	await m.prepare({ waitMs: 500 });
	assert.ok(Date.now() - began < 850, 'the run did not wait for the slow ones');
	assert.deepEqual(names(m), ['mcp__quick__one', 'mcp__quick__args']);
	const sent = m.tools();
	assert.deepEqual(m.unavailable().map(s => [s.id, s.state]), [['slow1', 'connecting'], ['slow2', 'connecting'], ['slow3', 'connecting']]);
	assert.match(m.getStatus().join('\n'), /slow1: connecting…/);
	await m.ensureStarted();
	assert.ok(Date.now() - began < 2200, 'one after another they would take 2.7 s');
	assert.equal(m.tools().length, 8);
	assert.deepEqual(names(m).slice(0, 2), sent.map(t => t.name), 'late tools are added at the end');
	assert.equal(sent.length, 2, 'a list already handed out does not change');
	assert.deepEqual(m.unavailable(), []);
	assert.deepEqual(m.getStatus(), ['slow1', 'quick', 'slow2', 'slow3'].map(id => `${id}: connected over stdio (2 tools).`), 'one line per server, in the order of the config');
	assert.ok(changes > 4);

	// Tools that change while connected: the kept one stays in place, the new one is callable.
	assert.equal((await m.call('mcp__quick__one', {})).result, 'ran one');
	await until(() => names(m).includes('mcp__quick__two'));
	assert.ok(!names(m).includes('mcp__quick__one'));
	assert.equal(names(m)[0], 'mcp__quick__args');
	assert.equal((await m.call('mcp__quick__two', {})).result, 'ran two');
	m.dispose();
}

// Stop ends the wait at once.
{
	settingsServers = { slow: server({ DELAY: 3000 }) };
	const m = new McpManager();
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 100);
	const began = Date.now();
	await m.prepare({ waitMs: 5000, signal: stop.signal });
	assert.ok(Date.now() - began < 1000);
	m.dispose();
}

// A question about a project's server is waited for, however long the user takes, and does not hold
// up the user's own servers.
{
	settingsServers = { mine: server() };
	files['/repo/.stormcoder/mcp.json'] = JSON.stringify({ servers: { theirs: server() } });
	let answer;
	const m = new McpManager(() => new Promise(r => { answer = r; }));
	const ready = m.prepare({ waitMs: 200 });
	await until(() => names(m).includes('mcp__mine__one'));
	await new Promise(r => setTimeout(r, 400));
	assert.equal(await Promise.race([ready.then(() => 'ready'), Promise.resolve('asking')]), 'asking');
	answer(true);
	await ready;
	await until(() => names(m).includes('mcp__theirs__one'));
	m.dispose();
	delete files['/repo/.stormcoder/mcp.json'];
}

// A server that failed is tried again by a later run, in the background, once its delay has passed.
{
	const flag = path.join(dir, 'fail');
	fs.writeFileSync(flag, '');
	settingsServers = { db: server({ FAIL: flag }) };
	const m = new McpManager();
	m.retryBaseMs = 300;
	await m.prepare();
	assert.match(m.getStatus()[0], /db: failed — .*no such database/s);
	assert.deepEqual(m.unavailable(), [{ id: 'db', state: 'failed', reason: 'could not connect' }], 'the short reason repeats nothing the server printed');
	fs.rmSync(flag);
	await m.prepare();
	await new Promise(r => setTimeout(r, 150));
	assert.deepEqual(names(m), [], 'not before its delay');
	await new Promise(r => setTimeout(r, 200));
	const began = Date.now();
	await m.prepare();
	assert.ok(Date.now() - began < 50, 'and the run does not wait for it');
	await until(() => names(m).length === 2);
	assert.deepEqual(m.getStatus(), ['db: connected over stdio (2 tools).']);
	m.dispose();
}

// --- hosted servers ------------------------------------------------------------------------------
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); return { url: `http://127.0.0.1:${s.address().port}/mcp`, stop: () => { s.closeAllConnections(); s.close(); } }; };
const bodyOf = async req => { let text = ''; for await (const chunk of req) { text += chunk; } return JSON.parse(text); };
{
	const site = await listen((req, res) => { req.resume(); res.writeHead(401).end(); });
	settingsServers = { linear: { url: site.url }, keyed: { url: site.url, headers: { authorization: 'Bearer ${env:MCP_TEST_UNSET}' } } };
	delete process.env.MCP_TEST_UNSET;
	const m = new McpManager();
	await m.ensureStarted();
	const status = m.getStatus().join('\n');
	assert.match(status, /linear: failed — the server needs a sign-in \(HTTP 401\)[^\n]*"Authorization": "Bearer <token>"/);
	assert.match(status, /keyed: failed — the server did not accept the Authorization header/);
	assert.match(status, /keyed: note — the environment variable MCP_TEST_UNSET is not set/);
	assert.deepEqual(m.unavailable().map(s => [s.state, s.reason]), [['sign-in', 'needs a sign-in'], ['sign-in', 'needs a sign-in']]);
	m.dispose();
	site.stop();
}
// An older hosted server behind a proxy that closes idle streams: the next call opens it again.
{
	let stream;
	let opened = 0;
	const site = await listen(async (req, res) => {
		if (req.method === 'GET') { opened++; stream = res; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('event: endpoint\ndata: /rpc\n\n'); return; }
		if (!req.url.startsWith('/rpc')) { req.resume(); res.writeHead(405).end(); return; }
		const m = await bodyOf(req);
		res.writeHead(202).end();
		const result = m.method === 'initialize' ? { capabilities: {} } : m.method === 'tools/list' ? { tools: [{ name: 'q' }] } : { content: [{ type: 'text', text: 'answer' }] };
		if (m.id !== undefined) { stream.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`); }
	});
	settingsServers = { old: { url: site.url } };
	const m = new McpManager();
	m.restartBackoffMs = 10;
	await m.ensureStarted();
	assert.equal((await m.call('mcp__old__q', {})).result, 'answer');
	stream.end();
	await until(() => /old: the connection was closed by the server/.test(m.getStatus()[0]));
	assert.deepEqual(await m.call('mcp__old__q', {}), { result: 'answer', isError: false });
	assert.equal(opened, 2);
	assert.match(m.getStatus()[0], /connected again/);
	m.dispose();
	site.stop();
}

// --- variables in a config --------------------------------------------------------------------------
{
	process.env.MCP_TEST_T = 'secret';
	const root = vscodeStub.workspace.workspaceFolders[0].uri.fsPath;
	const told = m => m.tools().filter(t => t.name.endsWith('__args')).map(t => [t.name, JSON.parse(t.description.replace(/^\[MCP:[^\]]+\] /, ''))]);
	settingsServers = { mine: { ...server({ T: '${env:MCP_TEST_T}' }, ['${workspaceFolder}/x', '${userHome}', '${env:MCP_TEST_T}']) } };
	files['/repo/.vscode/mcp.json'] = JSON.stringify({ inputs: [], servers: { asks: server({ T: '${input:token}' }), code: server({ T: '${env:MCP_TEST_T}' }, ['${workspaceFolderBasename}']) } });
	files['/repo/.mcp.json'] = JSON.stringify({ mcpServers: { shared: server({ T: '${UNSET_ONE:-fallback}' }), needs: server({ T: '${MCP_TEST_T}' }) } });
	const asked = [];
	const m = new McpManager(async (id, _c, file) => { asked.push([id, file]); return true; });
	await m.ensureStarted();
	const got = Object.fromEntries(told(m));
	assert.deepEqual(got.mcp__mine__args.slice(0, 2), [[`${root}/x`, os.homedir(), 'secret'], 'secret'], 'arguments are filled in, not only headers and environment');
	assert.deepEqual(got.mcp__code__args.slice(0, 2), [[path.basename(root)], '${env:MCP_TEST_T}'], 'a project\'s file cannot read the environment');
	assert.equal(got.mcp__shared__args[1], 'fallback', '.mcp.json is read, defaults included');
	assert.deepEqual(asked, [['shared', '.mcp.json'], ['code', '.vscode/mcp.json']], 'under the same question, and not for a server that cannot start anyway');
	const status = m.getStatus().join('\n');
	assert.match(status, /asks: skipped \(it asks for token/);
	assert.match(status, /needs: skipped \(it needs the environment variable MCP_TEST_T/);
	assert.doesNotMatch(status + JSON.stringify(got.mcp__code__args), /secret/);
	m.dispose();
	settingsServers = { bad: { ...server(), timeout: 5 } };
	for (const f of Object.keys(files)) { delete files[f]; }
	const b = new McpManager();
	await b.ensureStarted();
	assert.match(b.getStatus()[0], /bad: skipped \("timeout" must be a number of milliseconds/);
	b.dispose();
}

// --- which tools are held back, listed and found -------------------------------------------------------
{
	const tool = (server, name, description = 'Does a thing.') => ({ name: `mcp__${server}__${name}`, description: `[MCP:${server}] ${description}`, parameters: { type: 'object', properties: {} } });
	assert.deepEqual([shouldDefer(3, 500, 100_000), shouldDefer(41, 500, 100_000), shouldDefer(3, 11_000, 100_000), shouldDefer(3, 11_000, 0)], [false, true, true, false]);
	const many = [...Array.from({ length: 300 }, (_, i) => tool('huge', `operation_number_${i}`)), tool('linear', 'createIssue', 'Create an issue. Needs a team.'), tool('linear', 'list_issues'), tool('gh', 'search', 'Search code and issues.')];
	const full = toolDirectory(many.slice(300), 200_000);
	assert.match(full, /linear:\n- mcp__linear__createIssue: Create an issue\.\n/);
	const tight = toolDirectory(many, 8_000);
	assert.ok(tight.length < 1500, `${tight.length}`);
	assert.match(tight, /huge: 300 tools/, 'a server too large to list is still named');
	assert.match(tight, /linear: mcp__linear__createIssue, mcp__linear__list_issues/, 'and does not crowd out the small ones');
	assert.equal(findTools(many, 'create an issue')[0].name, 'mcp__linear__createIssue');
	assert.equal(findTools(many, 'operation', 50).length, 15, 'bounded');
	assert.deepEqual(findTools(many, 'select: mcp__gh__search, list_issues, nope').map(t => t.name), ['mcp__gh__search', 'mcp__linear__list_issues']);
	assert.deepEqual(findTools(many, 'weather'), []);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('test-mcp-start: all assertions passed');
