// Launches the real Electron app (main process, preload, stormcoder-asset protocol) and checks the
// shell and both frames come up and talk to the engine. Then what only the real app has: the
// network through the system's proxy, folders opened from outside, the question before a run is
// ended, and the window coming back where it was. Needs a display (xvfb-run on Linux CI).
import { _electron as electron } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(import.meta.dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-electron-'));
// Voice input on, so the one permission the app can grant is exercised below.
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ 'stormcoder.voice.provider': 'custom' }));
// MJ_PACKAGED=release/linux-unpacked/stormcoder tests the installed layout (asar) instead of the source tree.
const packaged = process.env.MJ_PACKAGED ? path.resolve(process.env.MJ_PACKAGED) : undefined;
const electronBin = packaged ?? (await import('node:module')).createRequire(import.meta.url)('electron');
const argsFor = (dir, ...extra) => [...(packaged ? [] : [root]), '--no-sandbox', '--disable-gpu', '--use-fake-device-for-media-stream', `--user-data-dir=${dir}`, ...extra];
/** Starts the app and waits for its window; what the main process prints is passed on. */
async function start(dir, ...extra) {
	const app = await electron.launch({ executablePath: electronBin, args: argsFor(dir, ...extra) });
	const proc = app.process();
	proc.stdout.on('data', d => process.stdout.write(`[main] ${d}`));
	proc.stderr.on('data', d => process.stderr.write(`[main] ${d}`));
	return { app, proc, page: await app.firstWindow() };
}
const { app, page } = await start(data);
let failed = false;
try {
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.waitForSelector('#rail');
	const chat = page.frameLocator('#view-chat');
	await chat.locator('#input').waitFor({ timeout: 20000 });
	assert.equal(await page.title(), 'Stormcoder');

	// The bridge reached the engine: the provider list rendered from host data.
	await page.click('[data-view=settings]');
	const settings = page.frameLocator('#view-settings');
	await settings.locator('.area.active[data-area=providers] .provider-card, .area.active[data-area=providers] #providerList > *').first().waitFor({ timeout: 15000 });

	// A prompt from the engine reaches the shell and answers back (palette input round trip).
	await page.keyboard.press('Control+k');
	await page.locator('#palette:not(.hidden)').waitFor();
	await page.keyboard.press('Escape');

	// Ctrl+W closes a chat, not the app: from the page, and from the native menu that Windows and
	// Linux would otherwise give a Close item bound to it.
	await page.click('[data-view=chat]');
	const tabs = () => chat.locator('.chat-tab').count();
	const tabsBecome = async n => { for (let i = 0; i < 50 && await tabs() !== n; i++) { await page.waitForTimeout(100); } assert.equal(await tabs(), n); };
	await chat.locator('.tab-add').click();
	await tabsBecome(2);
	await chat.locator('#input').focus();
	await page.keyboard.press('Control+w');
	await tabsBecome(1);
	const menu = await app.evaluate(({ Menu }) => {
		const all = items => items.flatMap(i => [{ label: i.label, role: i.role, accelerator: i.accelerator ? String(i.accelerator) : '' }, ...(i.submenu ? all(i.submenu.items) : [])]);
		return all(Menu.getApplicationMenu().items);
	});
	if (process.platform !== 'darwin') { assert.ok(!menu.some(i => i.role === 'close'), 'no menu item closes the window from the keyboard'); }
	assert.deepEqual(menu.filter(i => /\+W$/i.test(i.accelerator) && !/Shift/.test(i.accelerator)).map(i => i.label), ['Close Chat']);
	await chat.locator('.tab-add').click();
	await tabsBecome(2);
	await app.evaluate(({ Menu }) => { Menu.getApplicationMenu().items.find(i => i.label === 'File').submenu.items.find(i => i.label === 'Close Chat').click(); });
	await tabsBecome(1);
	assert.equal(app.windows().length, 1, 'the window is still open');

	// Permissions, in the real app. A synthetic microphone is present (the launch flag), but
	// nothing answers the permission question for us: the app's own handler does. Only the chat
	// view may have the microphone, audio only; the camera, the settings view and the shell
	// page are refused.
	const ask = (target, constraints) => target.evaluate(async (_el, c) => {
		try {
			const stream = await navigator.mediaDevices.getUserMedia(c);
			for (const t of stream.getTracks()) { t.stop(); }
			return 'granted';
		} catch (e) { return e.name; }
	}, constraints);
	await page.click('[data-view=chat]');
	assert.equal(await ask(chat.locator('body'), { audio: true }), 'granted', 'the chat view gets the microphone while voice input is on');
	assert.equal(await ask(chat.locator('body'), { audio: true, video: true }), 'NotAllowedError', 'never the camera');
	assert.equal(await ask(chat.locator('body'), { video: true }), 'NotAllowedError');
	assert.equal(await ask(settings.locator('body'), { audio: true }), 'NotAllowedError', 'the settings view gets nothing');
	assert.equal(await ask(page.locator('body'), { audio: true }), 'NotAllowedError', 'nor does the shell page');
	assert.equal(await chat.locator('#micButton:not(.hidden)').count(), 1, 'the microphone button is shown');

	// The sealed page route exists in the real protocol handler and answers with its policy,
	// also for an id it does not know.
	const pageRoute = await app.evaluate(async ({ net }) => {
		const r = await net.fetch('stormcoder-asset://app/page/0000000000000000');
		return [r.status, r.headers.get('content-security-policy')];
	});
	assert.equal(pageRoute[0], 404);
	assert.match(pageRoute[1] ?? '', /^sandbox; default-src 'none'/);
	// Desktop notifications are available to the main process (they need no page permission).
	assert.equal(typeof await app.evaluate(({ Notification }) => Notification.isSupported()), 'boolean');

	// Deep link: the OS hands the app a stormcoder:// URL; it must not crash the main process.
	await app.evaluate(({ app: a }) => a.emit('open-url', { preventDefault() { } }, 'stormcoder://openvs.openvs-chat/auth-callback?state=none'));
	assert.deepEqual(errors, [], 'no uncaught page errors');
	await page.screenshot({ path: path.join(os.tmpdir(), 'electron-smoke.png') });
	console.log('electron-smoke: ok');
} catch (err) {
	failed = true;
	console.error('electron-smoke: FAILED\n', err);
	await page.screenshot({ path: path.join(os.tmpdir(), 'electron-fail.png') }).catch(() => undefined);
} finally {
	await app.close();
	fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Waits for `check` to return something truthy, and returns it. */
async function until(check, what, ms = 15_000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) { return value; }
		if (Date.now() > deadline) { throw new Error(`timed out: ${what}`); }
		await new Promise(r => setTimeout(r, 50));
	}
}

/**
 * Stands in for a company's proxy, and for everything behind it: no name here exists in DNS, so
 * a request that arrives at all came through the proxy the app was told to use.
 */
async function startProxy() {
	const log = [];
	const closed = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', c => chunks.push(c));
		req.on('end', () => {
			const url = new URL(req.url, 'http://direct');
			const body = Buffer.concat(chunks);
			log.push({ url: url.href, method: req.method, headers: req.headers, body: body.toString() });
			res.on('close', () => { if (!res.writableFinished) { closed.push(url.pathname); } });
			const sse = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'max-age=600', 'set-cookie': ['a=1', 'b=2'] });
			switch (url.pathname) {
				case '/stream': {
					sse();
					let n = 0;
					const timer = setInterval(() => { if (n < 4) { res.write(`data: ${n++}\n\n`); } else { clearInterval(timer); res.end(); } }, 150);
					return;
				}
				case '/hang': sse(); res.write('data: first\n\n'); return;
				case '/cut': res.writeHead(200, { 'content-length': '1000' }); res.write('part'); setTimeout(() => res.destroy(), 100); return;
				case '/drop': req.socket.destroy(); return;
				case '/away': res.writeHead(307, { location: 'http://other.test/echo' }).end(); return;
				case '/empty': res.writeHead(204).end(); return;
				case '/echo': res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=600' }).end(JSON.stringify({ headers: req.headers, method: req.method, bytes: body.length })); return;
				case '/v1/models': res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'mock-model' }] })); return;
				case '/v1/chat/completions':
					// A run that never ends by itself.
					sse();
					res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'working on it' }, finish_reason: null }] })}\n\n`);
					return;
				default: res.writeHead(404).end();
			}
		});
	});
	await new Promise(done => server.listen(0, '127.0.0.1', done));
	return { log, closed, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** What the engine's `fetch` does in the app: proxied, streaming, abortable, with the caller's headers. */
async function checkNetwork(app, proxy) {
	const results = await app.evaluate(async (_electron, direct) => {
		const read = async res => { let text = ''; for await (const chunk of res.body) { text += new TextDecoder().decode(chunk); } return text; };
		const outcome = async promise => { try { return { value: await promise }; } catch (e) { return { name: e.name, message: e.message, code: e.cause?.code }; } };
		const out = {};
		const started = Date.now();
		const stream = await fetch('http://provider.test/stream');
		const at = [];
		let text = '';
		for await (const chunk of stream.body) { at.push(Date.now() - started); text += new TextDecoder().decode(chunk); }
		out.stream = { at, text, cookies: stream.headers.getSetCookie(), url: stream.url };

		const headers = { authorization: 'Bearer k', 'x-api-key': 'secret', cookie: 'session=mine', 'user-agent': 'Test/1', 'content-type': 'application/json' };
		out.post = await (await fetch('http://provider.test/echo', { method: 'POST', headers, body: JSON.stringify({ text: 'ы'.repeat(300_000) }) })).json();
		out.plain = await (await fetch('http://provider.test/echo')).json();
		await (await fetch('http://provider.test/echo')).json();
		const form = new FormData();
		form.append('file', new Blob([new Uint8Array(5000)]), 'a.webm');
		out.form = await (await fetch(new URL('http://provider.test/echo'), { method: 'POST', body: form })).json();
		out.empty = (await fetch('http://provider.test/empty')).status;

		const stop = new AbortController();
		const hanging = await fetch('http://provider.test/hang', { signal: stop.signal });
		const reader = hanging.body.getReader();
		await reader.read();
		setTimeout(() => stop.abort(), 50);
		out.aborted = await outcome(reader.read());
		out.abortedBefore = await outcome(fetch('http://provider.test/echo', { signal: AbortSignal.abort() }));
		out.timedOut = await outcome(fetch('http://provider.test/hang', { signal: AbortSignal.timeout(200) }).then(read));
		out.cancelled = await outcome(fetch('http://provider.test/hang').then(r => r.body.cancel()));

		out.cut = await outcome(fetch('http://provider.test/cut').then(read));
		out.drop = await outcome(fetch('http://provider.test/drop'));
		out.bad = await outcome(fetch('not a url'));
		const manual = await fetch('http://provider.test/away', { redirect: 'manual', headers });
		out.manual = [manual.status, manual.headers.get('location')];
		const followed = await fetch('http://provider.test/away', { method: 'POST', headers, body: '{}' });
		out.followed = { ...await followed.json(), url: followed.url, redirected: followed.redirected };
		out.refusedRedirect = await outcome(fetch('http://provider.test/away', { redirect: 'error' }));
		out.local = await (await fetch(`http://127.0.0.1:${direct}/echo`)).json();
		out.localRefused = await outcome(fetch('http://127.0.0.1:47821/'));
		return out;
	}, proxy.port);

	assert.equal(results.stream.text, 'data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\n');
	assert.ok(results.stream.at.length >= 3 && results.stream.at.at(-1) - results.stream.at[0] >= 250, `chunks arrive as they are sent, not at the end: ${results.stream.at}`);
	assert.deepEqual(results.stream.cookies, ['a=1', 'b=2']);
	assert.equal(results.stream.url, 'http://provider.test/stream');
	const sent = results.post.headers;
	assert.deepEqual([sent.authorization, sent['x-api-key'], sent.cookie, sent['user-agent'], sent['content-type']], ['Bearer k', 'secret', 'session=mine', 'Test/1', 'application/json']);
	assert.equal(results.post.bytes, 600_011);
	assert.equal(results.plain.headers.cookie, undefined, 'cookies a server set are not kept');
	assert.equal(results.plain.headers['user-agent'], 'node');
	assert.equal(proxy.log.filter(l => l.url === 'http://provider.test/echo' && l.method === 'GET').length, 2, 'nothing is answered from a cache');
	assert.match(results.form.headers['content-type'], /^multipart\/form-data; boundary=/);
	assert.ok(results.form.bytes > 5000);
	assert.equal(results.empty, 204);
	assert.equal(results.aborted.name, 'AbortError');
	assert.equal(results.abortedBefore.name, 'AbortError');
	assert.equal(results.timedOut.name, 'TimeoutError');
	assert.equal(results.cancelled.name, undefined);
	await until(() => proxy.closed.filter(p => p === '/hang').length === 3, 'every abandoned request is really ended');
	assert.deepEqual([results.cut.name, results.cut.message], ['TypeError', 'terminated'], 'a reply that breaks off is an error, not a short reply');
	assert.deepEqual([results.drop.name, results.drop.message, results.drop.code], ['TypeError', 'fetch failed', 'ECONNRESET']);
	assert.equal(results.bad.name, 'TypeError');
	assert.deepEqual(results.manual, [307, 'http://other.test/echo']);
	assert.deepEqual([results.followed.url, results.followed.redirected, results.followed.method, results.followed.bytes], ['http://other.test/echo', true, 'POST', 2]);
	assert.deepEqual([results.followed.headers.authorization, results.followed.headers.cookie], [undefined, undefined], 'credentials stay with the site they were for');
	assert.equal(results.refusedRedirect.name, 'TypeError');
	assert.ok(proxy.log.some(l => l.url === 'http://direct/echo') && results.local.method === 'GET', 'a server on this machine is reached without the proxy');
	assert.equal(results.localRefused.code, 'ECONNREFUSED');
}

/** Drops a file or folder of the disk on the window, as a hand would. */
async function drop(page, x, y, file) {
	const cdp = await page.context().newCDPSession(page);
	const data = { items: [], files: [file], dragOperationsMask: 1 };
	for (const type of ['dragEnter', 'dragOver', 'drop']) { await cdp.send('Input.dispatchDragEvent', { type, x, y, data }); }
	await cdp.detach();
}

if (!failed) {
	const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-electron-2-')));
	const dir = path.join(work, 'data');
	const [one, two, three, four] = ['one', 'two', 'three', 'four'].map(n => { const d = path.join(work, n); fs.mkdirSync(d); return d; });
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, 'app-state.json'), JSON.stringify({ recent: [], trusted: [one, two, three] }));
	fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ 'stormcoder.defaultProvider': 'custom', 'stormcoder.custom.baseUrl': 'http://provider.test/v1', 'stormcoder.custom.model': 'mock-model' }));
	const proxy = await startProxy();
	const openFolder = () => JSON.parse(fs.readFileSync(path.join(dir, 'app-state.json'), 'utf8')).folder;
	let running;
	try {
		// A folder on the command line is the project from the start.
		running = await start(dir, `--proxy-server=127.0.0.1:${proxy.port}`, one);
		const { app, page, proc } = running;
		const chat = page.frameLocator('#view-chat');
		await chat.locator('#input').waitFor({ timeout: 20_000 });
		assert.equal(openFolder(), one);
		await checkNetwork(app, proxy);

		// Native questions are answered here instead of by a hand on a dialog.
		await app.evaluate(({ dialog }) => {
			globalThis.asked = [];
			globalThis.answer = 1;
			dialog.showMessageBox = async (...args) => { const o = args.at(-1); globalThis.asked.push(o.message); return { response: globalThis.answer, checkboxChecked: false }; };
		});
		const asked = () => app.evaluate(() => globalThis.asked.splice(0));

		// Folders dropped on the shell and on the chat.
		await drop(page, 20, 400, two);
		await until(() => openFolder() === two, 'a folder dropped on the shell opens');
		await chat.locator('#input').waitFor();
		const box = await chat.locator('#input').boundingBox();
		await drop(page, box.x + 20, box.y + 10, three);
		await until(() => openFolder() === three, 'a folder dropped on the chat opens');
		await chat.locator('#input').waitFor();
		assert.deepEqual(await asked(), []);
		assert.equal(await chat.locator('.drop-target').count(), 0);

		// Starting the app again with a folder hands it to the running one, trust question included.
		const second = spawn(electronBin, argsFor(dir, four), { stdio: 'ignore' });
		assert.equal(await new Promise(done => second.once('exit', done)), 0);
		await until(async () => (await asked()).some(m => /trust the authors of four/.test(m)), 'an unknown folder is asked about');
		await until(() => openFolder() === four, 'answer 1 opens it read-only');
		// The native menu lists the projects opened since.
		const recents = await app.evaluate(({ Menu }) => {
			const all = items => items.flatMap(i => [i.label, ...(i.submenu ? all(i.submenu.items) : [])]);
			return all(Menu.getApplicationMenu().items);
		});
		assert.ok(recents.some(l => l.includes(two)) && recents.some(l => l.includes(three)), 'the native menu is up to date');

		// A run in progress: the computer stays awake, and closing the window asks first.
		await chat.locator('#input').waitFor();
		await chat.locator('#input').fill('do something long');
		await chat.locator('#input').press('Enter');
		await chat.getByText('working on it').first().waitFor({ timeout: 15_000 });
		assert.ok(proxy.log.some(l => l.url === 'http://provider.test/v1/chat/completions'), 'the model is reached through the proxy');
		const awake = () => app.evaluate(({ powerSaveBlocker }) => Array.from({ length: 20 }, (_, i) => i).some(i => powerSaveBlocker.isStarted(i)));
		await until(awake, 'the computer is kept awake');
		await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setBounds({ x: 40, y: 30, width: 900, height: 700 }); });
		await asked();
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
		await until(async () => (await app.evaluate(() => globalThis.asked.length)) > 0, 'closing asks');
		assert.deepEqual(await asked(), ['A chat is still running. Stop it and quit?']);
		assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true, 'and keeping it running keeps the window');
		assert.equal(await awake(), true);
		// Quitting asks the same, once, and then goes.
		const exited = new Promise(done => proc.once('exit', done));
		await app.evaluate(({ app: a }) => { globalThis.answer = 0; setTimeout(() => a.quit(), 50); });
		await Promise.race([exited, new Promise((_r, reject) => setTimeout(() => reject(new Error('the app did not quit')), 15_000))]);
		running = undefined;

		// The next start: same project, same window.
		running = await start(dir, `--proxy-server=127.0.0.1:${proxy.port}`);
		await running.page.frameLocator('#view-chat').locator('#input').waitFor({ timeout: 20_000 });
		assert.equal(openFolder(), four);
		const size = await running.app.evaluate(({ BrowserWindow }) => { const b = BrowserWindow.getAllWindows()[0].getBounds(); return [b.width, b.height]; });
		assert.deepEqual(size, [900, 700]);
		await running.app.close();
		running = undefined;

		// At 150% scaling the system rounds sizes up; the window must not grow a little at every start.
		const scaled = path.join(work, 'scaled');
		const seenSizes = [];
		for (let i = 0; i < 4; i++) {
			running = await start(scaled, '--force-device-scale-factor=1.5');
			await running.page.waitForSelector('#rail');
			if (!i) { await running.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setBounds({ x: 41, y: 31, width: 901, height: 701 }); }); }
			await new Promise(r => setTimeout(r, 800));
			seenSizes.push(await running.app.evaluate(({ BrowserWindow }) => { const b = BrowserWindow.getAllWindows()[0].getNormalBounds(); return `${b.width}x${b.height}`; }));
			await running.app.close();
			running = undefined;
		}
		assert.deepEqual(seenSizes.slice(2), [seenSizes[1], seenSizes[1]], `the same size at every start: ${seenSizes.join(', ')}`);
		console.log('electron-smoke: proxy, folders from outside, quitting and window state ok');
	} catch (err) {
		failed = true;
		console.error('electron-smoke: FAILED\n', err);
		await running?.page.screenshot({ path: path.join(os.tmpdir(), 'electron-fail.png') }).catch(() => undefined);
	} finally {
		await running?.app.close().catch(() => undefined);
		proxy.close();
		fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}
process.exit(failed ? 1 : 0);
