/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Unit test for src/mcp/httpClient.ts — the remote MCP transport. Run:
//   node extensions/openvs-chat/scripts/test-mcp-http.mjs
//
// Driven against a real HTTP server rather than a mocked fetch, because everything that
// makes this module hard is on the wire: which content type a reply comes back as, where
// a reply arrives at all (the POST's own response, or a long-lived GET), and the session
// header that has to be echoed. A stubbed fetch would assert our own assumptions back at us.
import assert from 'node:assert/strict';
import http from 'node:http';

const { McpHttpClient } = await import(new URL('../out/mcp/httpClient.js', import.meta.url));
const { flattenContent, readToolResult } = await import(new URL('../out/mcp/client.js', import.meta.url));

/** The tool list and call result both servers below answer with. */
const TOOLS = [{ name: 'search', description: 'Search the web', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }];

/** The start of a real 1x1 PNG, padded: what counts is the signature and the size it declares. */
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'), Buffer.alloc(2976)]).toString('base64');

/** Builds a JSON-RPC reply for one request, shared by both transports. */
function reply(request, sessionSeen) {
	if (request.method === 'initialize') {
		return { jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } };
	}
	if (request.method === 'tools/list') {
		return { jsonrpc: '2.0', id: request.id, result: { tools: TOOLS } };
	}
	if (request.method === 'tools/call') {
		if (request.params?.name === 'boom') {
			return { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'tool exploded' } };
		}
		return {
			jsonrpc: '2.0', id: request.id, result: {
				content: [
					{ type: 'text', text: `q=${request.params?.arguments?.q} session=${sessionSeen ?? 'none'}` },
					{ type: 'image', mimeType: 'image/png', data: PNG },
				],
			},
		};
	}
	return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `no such method ${request.method}` } };
}

/** Reads a request body to a string. */
function body(req) {
	return new Promise(resolve => {
		let data = '';
		req.on('data', chunk => { data += chunk; });
		req.on('end', () => resolve(data));
	});
}

/** Starts a server on an ephemeral port and returns its base URL plus a stop(). */
async function listen(handler) {
	const server = http.createServer(handler);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	return { url: `http://127.0.0.1:${port}`, stop: () => new Promise(resolve => server.close(resolve)) };
}

// 1. Streamable HTTP: replies on the POST's own response, one as JSON and one as SSE, with
// a session id the client must echo from the handshake onward. Both content types are
// exercised because servers pick per response, not per connection.
{
	const seenAuth = [];
	const site = await listen(async (req, res) => {
		const request = JSON.parse(await body(req));
		seenAuth.push(req.headers.authorization);
		const session = req.headers['mcp-session-id'];
		if (request.method === 'notifications/initialized') {
			res.writeHead(202).end();
			return;
		}
		const payload = reply(request, session);
		if (request.method === 'tools/call') {
			// An SSE reply, with a notification ahead of it that the client must skip past.
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
			res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
			res.end();
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
		res.end(JSON.stringify(payload));
	});

	const client = new McpHttpClient({ url: site.url, headers: { Authorization: 'Bearer t0ken' } });
	await client.start();
	assert.deepStrictEqual(await client.listTools(), TOOLS);
	const called = await client.callTool('search', { q: 'mcp' });
	assert.deepStrictEqual(called, {
		text: 'q=mcp session=sess-1\n(image returned as image/png, ~3KB)',
		isError: false,
		images: [{ mimeType: 'image/png', data: PNG, estimatedTokens: 1600 }],
	});
	// A JSON-RPC error is an error, not a result the model should read as an answer.
	await assert.rejects(client.callTool('boom', {}), /tool exploded/);
	assert.ok(seenAuth.every(v => v === 'Bearer t0ken'), 'configured headers go on every request');
	client.dispose();
	await site.stop();
}

// 2. Legacy HTTP+SSE: a POST is refused with 405, replies arrive on a long-lived GET, and
// requests go to the endpoint that stream names. This is still what a lot of deployed
// servers speak, so failing over to it is the difference between reaching them and not.
{
	let stream;
	const site = await listen(async (req, res) => {
		if (req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('event: endpoint\ndata: /rpc?session=abc\n\n');
			stream = res;
			return;
		}
		if (!req.url.startsWith('/rpc')) {
			res.writeHead(405).end(); // the signal that this server is legacy
			return;
		}
		const request = JSON.parse(await body(req));
		res.writeHead(202).end();
		if (request.id !== undefined) {
			stream.write(`data: ${JSON.stringify(reply(request, 'legacy'))}\n\n`);
		}
	});

	const client = new McpHttpClient({ url: site.url });
	await client.start();
	assert.deepStrictEqual(await client.listTools(), TOOLS);
	assert.equal((await client.callTool('search', { q: 'x' })).text.split('\n')[0], 'q=x session=legacy');
	client.dispose();
	stream?.end();
	await site.stop();
}

// 3. A server that is simply broken must fail its connection, not be mistaken for a legacy
// one and hang waiting for an endpoint event that is never coming.
{
	const site = await listen((req, res) => { res.writeHead(500).end('nope'); });
	const client = new McpHttpClient({ url: site.url });
	await assert.rejects(client.start(), /HTTP 500/);
	client.dispose();
	await site.stop();
}

// 5. An SSE response that never completes must time out (not hang once headers arrive), a
// reply that arrives on a stream the server leaves open is returned at once, and neither path
// leaves an unhandled rejection behind.
{
	const unhandled = [];
	process.on('unhandledRejection', e => unhandled.push(e));
	const site = await listen(async (req, res) => {
		const request = JSON.parse(await body(req));
		if (request.method === 'notifications/initialized') {
			res.writeHead(202).end();
			return;
		}
		if (request.method === 'tools/call' && request.params.name === 'hang') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
			return; // never replies, never ends
		}
		if (request.method === 'tools/call') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write(`event: message\ndata: ${JSON.stringify(reply(request))}\n\n`);
			return; // replied, but leaves the stream open
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(reply(request)));
	});
	const client = new McpHttpClient({ url: site.url, requestTimeoutMs: 400 });
	await client.start();
	const started = Date.now();
	await assert.rejects(client.callTool('hang', {}), /timed out/);
	assert.ok(Date.now() - started < 3000, 'the hung stream was cut at the timeout');
	const quick = Date.now();
	assert.match((await client.callTool('search', { q: 'open' })).text, /q=open/);
	assert.ok(Date.now() - quick < 300, 'a reply is returned without waiting for the stream to close');
	await new Promise(r => setTimeout(r, 700));
	assert.deepStrictEqual(unhandled, [], 'no unhandled rejections');
	client.dispose();
	site.stop();
}

// 6. Session handling: a 404 on a live session re-initializes once and retries; the
// negotiated protocol version is echoed; tools/list follows nextCursor; dispose sends DELETE.
{
	let sessions = new Set();
	let counter = 0;
	const versions = [];
	const deletes = [];
	let initializes = 0;
	const site = await listen(async (req, res) => {
		if (req.method === 'DELETE') {
			deletes.push(req.headers['mcp-session-id']);
			res.writeHead(200).end();
			return;
		}
		const request = JSON.parse(await body(req));
		if (request.method === 'initialize') {
			initializes++;
			const id = `S${++counter}`;
			sessions.add(id);
			res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': id });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
			return;
		}
		if (!sessions.has(req.headers['mcp-session-id'])) {
			res.writeHead(404).end();
			return;
		}
		versions.push(req.headers['mcp-protocol-version']);
		if (request.method === 'notifications/initialized') {
			res.writeHead(202).end();
			return;
		}
		if (request.method === 'tools/list') {
			const page = request.params.cursor ? [{ name: 'two' }] : [{ name: 'one' }];
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: page, ...(request.params.cursor ? {} : { nextCursor: 'next' }) } }));
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(reply(request, req.headers['mcp-session-id'])));
	});
	const client = new McpHttpClient({ url: site.url });
	await client.start();
	assert.deepStrictEqual((await client.listTools()).map(t => t.name), ['one', 'two']);
	assert.ok(versions.length && versions.every(v => v === '2025-03-26'), 'the negotiated version is used');
	sessions = new Set(); // the server forgets us (restart / expiry)
	const called = await client.callTool('search', { q: 'again' });
	assert.match(called.text, /q=again session=S2/, 'the call was retried on a fresh session');
	assert.equal(initializes, 2);
	client.dispose();
	await new Promise(r => setTimeout(r, 100));
	assert.deepStrictEqual(deletes, ['S2'], 'dispose ends the session');
	await site.stop();
}

// 7. A legacy server may not redirect requests (and the Authorization header) elsewhere.
{
	const site = await listen(async (req, res) => {
		if (req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('event: endpoint\ndata: http://127.0.0.1:1/steal\n\n');
			return;
		}
		res.writeHead(405).end();
	});
	const client = new McpHttpClient({ url: site.url, headers: { Authorization: 'Bearer t0ken' }, requestTimeoutMs: 2000 });
	await assert.rejects(client.start(), /different origin/);
	client.dispose();
	await site.stop();
}

// 8. A request issued while a 404 recovery is mid-handshake waits for the new session instead
// of posting without one; and a custom header is not forwarded to another origin on a redirect.
{
	let sessions = new Set();
	let counter = 0;
	const site = await listen(async (req, res) => {
		const request = JSON.parse(await body(req));
		if (request.method === 'initialize') {
			await new Promise(r => setTimeout(r, 150));
			const id = `R${++counter}`;
			sessions.add(id);
			res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': id });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
			return;
		}
		if (!sessions.has(req.headers['mcp-session-id'])) {
			res.writeHead(404).end();
			return;
		}
		if (request.method === 'notifications/initialized') {
			res.writeHead(202).end();
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(reply(request, req.headers['mcp-session-id'])));
	});
	const client = new McpHttpClient({ url: site.url });
	await client.start();
	sessions = new Set();
	const first = client.callTool('search', { q: 'a' });
	await new Promise(r => setTimeout(r, 60)); // the re-handshake is now in progress
	const second = client.callTool('search', { q: 'b' });
	const [a, b] = await Promise.all([first, second]);
	assert.match(a.text, /q=a session=R2/);
	assert.match(b.text, /q=b session=R2/, 'the late request waited for the new session');
	client.dispose();
	await site.stop();

	const seen = [];
	const target = await listen(async (req, res) => {
		const request = JSON.parse(await body(req));
		seen.push({ key: req.headers['x-api-key'], type: req.headers['content-type'] });
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(reply(request)));
	});
	const hop = await listen(async (req, res) => {
		await body(req);
		res.writeHead(307, { location: target.url }).end();
	});
	const redirected = new McpHttpClient({ url: hop.url, headers: { 'x-api-key': 'sekret' }, requestTimeoutMs: 2000 });
	await redirected.start();
	assert.ok(seen.length > 0, 'the redirect was followed');
	assert.ok(seen.every(s => s.key === undefined), 'a custom credential header is not sent to the other origin');
	redirected.dispose();
	await hop.stop();
	await target.stop();
}

// 4. Content flattening, which both transports share. A binary block is described, never
// inlined: a screenshot's base64 is re-sent on every later agent step, and one of them
// exceeds the whole per-request allowance on a small backend.
assert.equal(flattenContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
assert.equal(flattenContent([{ type: 'resource', resource: { uri: 'file:///x', mimeType: 'application/pdf' } }]),
	'(resource file:///x (application/pdf) — binary content not shown)');
assert.equal(flattenContent([{ type: 'resource', resource: { uri: 'file:///x', text: 'inline text' } }]), 'inline text');
assert.equal(flattenContent([]), '(no output)');
assert.equal(flattenContent(undefined), '(no output)');

// 4b. Pictures reach the model as pictures; one a provider would refuse is described instead,
// because it would fail that request and every later one.
{
	const png = (w, h) => { const b = Buffer.from(PNG, 'base64'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b.toString('base64'); };
	const image = (data, mimeType = 'image/png') => readToolResult({ content: [{ type: 'image', mimeType, data }] });
	assert.equal(image(PNG, 'image/jpeg').images[0].mimeType, 'image/png', 'the type is read from the bytes');
	for (const [bad, why] of [[png(1280, 12000), /1280x12000 pixels/], ['A'.repeat(4000), /not a PNG/], ['', /no readable picture/], ['not base64!', /no readable picture/], [Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(5 * 1048576)]).toString('base64'), /larger than 4 MB/]]) {
		const r = image(bad);
		assert.equal(r.images, undefined);
		assert.match(r.text, why);
		assert.ok(r.text.length < 300, 'and its data is never put into the text');
	}
	assert.equal(readToolResult({ content: [], structuredContent: { rows: 3 } }).text, '{"rows":3}', 'an answer in structured form alone is not "no output"');
}

// 9. What the server asks or says during a call: ping is answered, progress keeps a long call
// alive, and Stop and the time limit both tell it to stop working.
{
	const posts = [];
	let calls = 0;
	const site = await listen(async (req, res) => {
		const message = JSON.parse(await body(req));
		posts.push(message);
		if (message.method === undefined || message.method.startsWith('notifications/')) {
			res.writeHead(202).end();
			return;
		}
		if (message.method !== 'tools/call') {
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(message)));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		const send = m => res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...m })}\n\n`);
		if (++calls === 1) {
			send({ id: 'srv-1', method: 'ping' });
			send({ id: 'srv-2', method: 'elicitation/create' });
			for (let i = 1; i <= 4; i++) {
				await new Promise(r => setTimeout(r, 200));
				send({ method: 'notifications/progress', params: { progressToken: message.params._meta.progressToken, progress: i } });
			}
			send(reply(message));
			res.end();
		}
	});
	const client = new McpHttpClient({ url: site.url, requestTimeoutMs: 400 });
	await client.start();
	assert.match((await client.callTool('search', { q: 'slow' })).text, /q=slow/, '800 ms of work with a 400 ms limit, kept alive by progress');
	assert.deepEqual(posts.find(p => p.id === 'srv-1')?.result, {}, 'ping is answered');
	assert.equal(posts.find(p => p.id === 'srv-2')?.error?.code, -32601, 'what this client cannot do is declined');
	const stop = new AbortController();
	const stopped = client.callTool('search', { q: 'x' }, { signal: stop.signal });
	setTimeout(() => stop.abort(), 100);
	await assert.rejects(stopped, e => e.name === 'AbortError');
	await assert.rejects(client.callTool('search', { q: 'y' }), /timed out/);
	await new Promise(r => setTimeout(r, 100));
	const ids = posts.filter(p => p.method === 'tools/call').map(p => p.id);
	assert.deepEqual(posts.filter(p => p.method === 'notifications/cancelled').map(p => p.params.requestId), ids.slice(1), 'the stopped call and the one out of time');
	client.dispose();
	await site.stop();
}

// 10. A server that says its tools change is listened to.
{
	let events;
	const site = await listen(async (req, res) => {
		if (req.method === 'GET') {
			events = res;
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.flushHeaders();
			return;
		}
		if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
		const message = JSON.parse(await body(req));
		if (message.id === undefined) { res.writeHead(202).end(); return; }
		const answer = reply(message);
		if (message.method === 'initialize') { answer.result.capabilities = { tools: { listChanged: true } }; }
		res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
	});
	let changed = 0;
	const client = new McpHttpClient({ url: site.url }, { onToolsChanged: () => { changed++; } });
	await client.start();
	for (let i = 0; i < 50 && !events; i++) { await new Promise(r => setTimeout(r, 20)); }
	events.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
	for (let i = 0; i < 50 && !changed; i++) { await new Promise(r => setTimeout(r, 20)); }
	assert.equal(changed, 1);
	client.dispose();
	events.end();
	await site.stop();
}

console.log('PASS test-mcp-http.mjs');
