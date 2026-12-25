// Shared plumbing for the browser tests and the design showcase: a mock OpenAI-compatible
// model server, and the dev host pointed at it with a throwaway project and data directory.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

/** Starts a mock model. `reply(request)` returns text, or `{ reasoning?, text?, tool?: { name, args } }`. */
export async function startMock(reply, { chunkDelay = 0 } = {}) {
	const seen = [];
	/** Every GET's path, so a test can assert that something did not phone home. */
	const gets = [];
	/** Every speech-to-text upload: its model, whether it carried a file, and its key header. */
	const heard = [];
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c);
		req.on('end', async () => {
			if (req.method === 'GET') {
				gets.push(req.url ?? '');
				res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: ['mock-model', 'qwen3-coder-480b', 'llama-3.3-70b-instruct', 'deepseek-r1-distill', 'mistral-large-2', 'gpt-oss-120b', 'gemma-3-27b-it', 'kimi-k2-instruct', 'glm-4.6', 'phi-4-reasoning', 'command-r-plus', 'nemotron-70b', 'yi-lightning'].map(id => ({ id })) }));
				return;
			}
			if (String(req.url).endsWith('/audio/transcriptions')) {
				// Speech-to-text: a multipart upload, answered with fixed text. Recorded so a test
				// can see that a recording (and which model) was actually sent.
				heard.push({ model: /name="model"\r\n\r\n([^\r]+)/.exec(body)?.[1], hasFile: /name="file"; filename="speech\.\w+"/.test(body), authorization: req.headers.authorization });
				res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'hello from the mock transcriber' }));
				return;
			}
			const json = JSON.parse(body || '{}');
			seen.push(json);
			const out = await reply(json);
			const send = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`);
			// `{ status: 400, error: '…' }` is a provider that refuses the request.
			if (out && out.status) {
				res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: out.error || 'refused' } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			if (typeof out === 'string') {
				// Streamed in small pieces so the UI's incremental rendering is exercised.
				for (let i = 0; i < out.length; i += 24) {
					send({ role: 'assistant', content: out.slice(i, i + 24) });
					if (chunkDelay) { await new Promise(r => setTimeout(r, chunkDelay)); }
				}
				send({}, 'stop');
			} else {
				if (out.reasoning) { send({ role: 'assistant', reasoning_content: out.reasoning }); }
				if (out.text) { send({ role: 'assistant', content: out.text }); }
				if (!out.tool) { send({}, 'stop'); res.end('data: [DONE]\n\n'); return; }
				send({ tool_calls: [{ index: 0, id: 'call_' + seen.length, type: 'function', function: { name: out.tool.name, arguments: JSON.stringify(out.tool.args) } }] });
				send({}, 'tool_calls');
			}
			res.write('data: [DONE]\n\n');
			res.end();
		});
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	return { port: server.address().port, seen, gets, heard, close: () => server.close() };
}

/** Starts the dev host on a temp project and data dir, configured to use the mock model. */
export async function startHost({ mockPort, settings = {}, files = {}, env = {} } = {}) {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
	const project = path.join(work, 'project');
	const data = path.join(work, 'data');
	fs.mkdirSync(project, { recursive: true });
	fs.mkdirSync(data, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
		fs.writeFileSync(path.join(project, name), content);
	}
	fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
		'stormcoder.defaultProvider': 'custom',
		'stormcoder.custom.baseUrl': `http://127.0.0.1:${mockPort}/v1`,
		'stormcoder.custom.model': 'mock-model',
		'stormcoder.guardrails.approval': 'yolo',
		...settings,
	}));
	let host;
	let log = '';
	/** Spawns the dev host on the (possibly already used) data and project folders and resolves its address. */
	const launch = async () => {
		host = spawn(process.execPath, [path.join(root, 'dist/dev-host.js')], {
			env: { ...process.env, MJ_USER_DATA: data, MJ_FOLDER: project, MJ_PORT: '0', ...env },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		host.stderr.on('data', d => { log += d; });
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error('dev host did not start\n' + log)), 15000);
			host.stdout.on('data', d => { const m = /(?:MJOLNIR|STORMCODER)_DEV (\S+)/.exec(String(d)); if (m) { clearTimeout(t); resolve(m[1]); } });
		});
	};
	const url = await launch();
	/** Stops the app and starts it again on the same data and project, with `patch` merged into the settings: what a user's restart does. */
	const restart = async patch => {
		await new Promise(r => { host.once('exit', r); host.kill(); });
		const file = path.join(data, 'settings.json');
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch }));
		return launch();
	};
	/** Stops the app. It saves its chats on the way out, so the folder is cleared once it is gone, not under it. */
	const stop = () => new Promise(done => {
		const clear = () => { try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temp folder left behind fails no test */ } done(); };
		if (host.exitCode !== null || host.signalCode !== null) { clear(); return; }
		host.once('exit', clear);
		host.kill();
	});
	return { url, project, data, restart, log: () => log, stop };
}
