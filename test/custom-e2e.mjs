// The Custom (local / self-hosted) card as a person uses it: type a bare server address, test the
// connection, pick up the server's models, chat with no API key, and see a clear message when the
// server goes away. A stand-in Ollama serves /v1 only.
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchChromium } from './browser.mjs';
import { startHost } from './harness.mjs';

const urls = [];
const auth = [];
const server = http.createServer((req, res) => {
	urls.push(`${req.method} ${req.url}`);
	auth.push(req.headers.authorization);
	if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'llama3.2:3b' }, { id: 'qwen2.5-coder:7b' }] })); return; }
	if (req.url === '/v1/chat/completions' && req.method === 'POST') {
		req.resume();
		req.on('end', () => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from the local model.' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
		});
		return;
	}
	res.writeHead(404).end('404 page not found');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const host = await startHost({ mockPort: port, settings: { 'stormcoder.custom.baseUrl': '', 'stormcoder.custom.model': 'llama3.2:3b' } });
const browser = await launchChromium();
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.goto(host.url);
	await page.click('[data-view=settings]');
	const settings = page.frameLocator('#view-settings');
	const card = settings.locator('.provider-card').filter({ hasText: 'Custom (Local' });
	await card.waitFor();
	// A provider that is not set up is one row; it opens to its card.
	assert.equal(await card.locator('.base-url-input').isVisible(), false);
	await card.locator('.provider-head').click();
	// The address is a visible field, there is no browser sign-in, and the key says it is optional.
	await card.locator('.base-url-input').waitFor({ state: 'visible' });
	assert.equal(await card.locator('.sign-in').count(), 0);
	assert.match(await card.innerText(), /API key \(optional\)/);
	assert.match(await card.innerText(), /Ollama/);
	// With no address, Test connection says what to do.
	await card.locator('.test-key').click();
	await card.locator('.test-result.bad').filter({ hasText: /no server address is set/ }).waitFor({ timeout: 10_000 });
	// A bare address (no /v1) is accepted; the connection test reaches the right path.
	await card.locator('.base-url-input').fill(`http://127.0.0.1:${port}`);
	await card.locator('.save-base-url').click();
	await settings.locator('.provider-card').filter({ hasText: 'Custom (Local' }).locator('.base-url-input').waitFor();
	await card.locator('.test-key').click();
	await card.locator('.test-result.ok').filter({ hasText: 'Connected — 2 models' }).waitFor({ timeout: 10_000 });
	assert.ok(urls.includes('GET /v1/models'), urls.join(', '));
	assert.ok(auth.every(a => a === undefined), 'no key was sent');
	// Chat works with no key, on the model the server listed.
	await page.click('[data-view=chat]');
	const chat = page.frameLocator('#view-chat');
	await chat.locator('#input').fill('Say hello.');
	await chat.locator('#input').press('Enter');
	await chat.getByText('Hello from the local model.').waitFor({ timeout: 20_000 });
	assert.ok(urls.includes('POST /v1/chat/completions'));
	// The server going away is explained, not "fetch failed".
	server.close();
	server.closeAllConnections();
	await chat.locator('#input').fill('Still there?');
	await chat.locator('#input').press('Enter');
	await chat.getByText(/could not reach http:\/\/127\.0\.0\.1:\d+\/v1/).first().waitFor({ timeout: 20_000 });
	assert.deepEqual(errors, []);
	console.log('custom-e2e: address, test connection, keyless chat and unreachable-server message passed');
} catch (error) {
	console.error({ urls, host: host.log() });
	throw error;
} finally {
	await browser.close();
	host.stop();
	server.close();
}

// A provider whose live list knows the models: the effort picker is there only for a model that has
// one, its choice goes out with the message and stays with the chat, /effort does the same, and a
// chosen model the list no longer holds is named with a one-click way out.
{
	const sent = [];
	const vendor = http.createServer((req, res) => {
		if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: ['gpt-9.1-sol', 'gpt-9-luna', 'gpt-4o'].map(id => ({ id })) })); return; }
		let body = '';
		req.on('data', d => { body += d; });
		req.on('end', () => {
			sent.push(JSON.parse(body));
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `Reply ${sent.length}.` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
		});
	});
	await new Promise(r => vendor.listen(0, '127.0.0.1', r));
	const app = await startHost({
		mockPort: vendor.address().port, env: { OPENAI_API_KEY: 'sk-test-only' },
		settings: { 'stormcoder.defaultProvider': 'openai', 'stormcoder.openai.baseUrl': `http://127.0.0.1:${vendor.address().port}/v1`, 'stormcoder.openai.model': 'gpt-5-sol' },
	});
	const chromium = await launchChromium();
	try {
		const page = await chromium.newPage({ viewport: { width: 1280, height: 800 } });
		const errors = [];
		page.on('pageerror', e => errors.push(e.message));
		await page.goto(app.url);
		const chat = page.frameLocator('#view-chat');
		const shots = process.env.SHOTS;
		const shot = async name => {
			if (!shots) { return; }
			for (const theme of ['dark', 'light']) {
				await page.evaluate(t => window.__setTheme?.(t), theme);
				await page.waitForTimeout(400);
				await page.screenshot({ path: `${shots}/${theme}-${name}.png` });
			}
		};
		const say = async text => {
			const before = sent.length;
			await chat.locator('#input').fill(text);
			await chat.locator('#input').press('Enter');
			await chat.getByText(`Reply ${before + 1}.`).waitFor({ timeout: 20_000 });
			return sent.at(-1);
		};
		const gone = chat.locator('#modelGone');
		await gone.waitFor({ timeout: 15_000 });
		assert.match(await gone.innerText(), / is no longer offered\. Switch to gpt-9\.1-sol$/);
		await shot('model-gone');
		await gone.click();
		await gone.waitFor({ state: 'hidden' });
		assert.equal(await chat.locator('#modelSelect').inputValue(), 'gpt-9.1-sol');
		const effort = chat.locator('#effortSelectButton');
		await effort.waitFor();
		assert.match(await effort.innerText(), /Effort: Auto/);
		assert.ok(!('reasoning_effort' in await say('one')), 'Auto sends nothing');
		await effort.click();
		await shot('effort-open');
		await chat.getByText('Extra high', { exact: true }).last().click();
		assert.equal((await say('two')).reasoning_effort, 'xhigh');
		await shot('effort-set');
		await page.setViewportSize({ width: 720, height: 700 });
		await shot('effort-narrow');
		// In a narrow window the row wraps: no picker is squeezed to nothing, no button leaves the box.
		const box = await chat.locator('.composer-bar').boundingBox();
		for (const id of ['#providerSelectButton', '#modelSelectButton', '#effortSelectButton', '#enhanceButton']) {
			const b = await chat.locator(id).boundingBox();
			assert.ok(b.width >= (id === '#enhanceButton' ? 20 : 80) && b.x + b.width <= box.x + box.width + 1, `${id}: ${JSON.stringify(b)}`);
		}
		await chat.locator('.seg-btn[data-value=agent]').click();
		await shot('effort-narrow-agent');
		await page.setViewportSize({ width: 1280, height: 800 });
		await shot('effort-agent');
		await chat.locator('.seg-btn[data-value=ask]').click();
		await page.setViewportSize({ width: 1280, height: 800 });
		await chat.locator('#input').fill('/effort low');
		await chat.locator('#input').press('Enter');
		await chat.getByText(/Low/).first().waitFor();
		assert.match(await effort.innerText(), /Low/);
		assert.equal((await say('three')).reasoning_effort, 'low');
		// A model without the setting hides the picker, and coming back keeps the chat's choice.
		await chat.locator('#modelSelect').selectOption('gpt-4o', { force: true });
		await effort.waitFor({ state: 'hidden' });
		assert.ok(!('reasoning_effort' in await say('four')));
		await chat.locator('#modelSelect').selectOption('gpt-9-luna', { force: true });
		await effort.waitFor();
		assert.match(await effort.innerText(), /Low/);
		assert.deepEqual(errors, []);
		console.log('custom-e2e: effort picker, /effort and the missing-model switch passed');
	} catch (error) {
		console.error({ sent: sent.map(b => [b.model, b.reasoning_effort]), host: app.log() });
		throw error;
	} finally {
		await chromium.close();
		app.stop();
		vendor.close();
	}
}
