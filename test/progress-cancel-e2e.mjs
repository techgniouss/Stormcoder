// The shell's progress strip: a cancellable task (a browser sign-in) shows a Cancel button that
// asks the host to cancel exactly that task, and the button goes away when the task ends.
// Progress events are injected over the page's own WebSocket, and the calls it sends are recorded.
import assert from 'node:assert/strict';
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';

const mock = await startMock(() => 'ok');
const host = await startHost({ mockPort: mock.port });
const browser = await launchChromium();

try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.addInitScript(() => {
		const NativeSend = WebSocket.prototype.send;
		window.__sent = [];
		window.__failCancel = false;
		WebSocket.prototype.send = function (data) {
			window.__socket = this;
			let msg;
			try { msg = JSON.parse(data); window.__sent.push(msg); } catch (e) { /* not JSON */ }
			if (window.__failCancel && msg && msg.call === 'command' && msg.args[0] === 'app.cancelProgress') {
				const socket = this;
				setTimeout(() => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ reply: msg.id, error: 'host unavailable' }) })), 0);
				return undefined;
			}
			return NativeSend.call(this, data);
		};
		window.__emit = ev => window.__socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ channel: 'ui:event', payload: ev }) }));
	});
	await page.goto(host.url);
	await page.locator('#markBtn').waitFor();
	const cancel = page.locator('#progressCancel');
	const emit = ev => page.evaluate(e => window.__emit(e), { kind: 'progress', ...ev });

	assert.equal(await cancel.isHidden(), true, 'no Cancel without a task');

	// A task that cannot be cancelled shows its label but no button.
	await emit({ id: 901, title: 'Indexing', done: false, cancellable: false });
	await page.locator('#progressLabel').filter({ hasText: 'Indexing' }).waitFor();
	assert.equal(await cancel.isHidden(), true, 'a non-cancellable task has no Cancel');
	await emit({ id: 901, title: 'Indexing', done: true, cancellable: false });

	// A sign-in wait offers Cancel; clicking it cancels that task and hides the button.
	await emit({ id: 902, title: 'Waiting for Google Antigravity sign-in in the browser…', done: false, cancellable: true });
	await cancel.waitFor({ state: 'visible' });
	assert.equal(await cancel.getAttribute('aria-label'), 'Cancel the running task');
	await cancel.focus();
	await page.keyboard.press('Enter');
	await cancel.waitFor({ state: 'hidden' });
	const calls = await page.evaluate(() => window.__sent.filter(m => m.call === 'command' && m.args[0] === 'app.cancelProgress'));
	assert.equal(calls.length, 1, 'Cancel asks the host once');
	assert.equal(calls[0].args[1], 902, 'Cancel targets the task on screen');

	// The host ends the task; a later task gets its own button.
	await emit({ id: 902, title: 'Waiting for Google Antigravity sign-in in the browser…', done: true, cancellable: true });
	await page.locator('#progressLabel').waitFor({ state: 'hidden' });
	await emit({ id: 903, title: 'Signing in', done: false, cancellable: true });
	await cancel.waitFor({ state: 'visible' });
	await emit({ id: 903, title: 'Signing in', done: true, cancellable: true });
	await cancel.waitFor({ state: 'hidden' });

	// With two tasks running, Cancel follows the one on screen (the latest).
	const cancelCalls = () => page.evaluate(() => window.__sent.filter(m => m.call === 'command' && m.args[0] === 'app.cancelProgress').map(m => m.args[1]));
	await emit({ id: 910, title: 'Signing in', done: false, cancellable: true });
	await emit({ id: 911, title: 'Indexing', done: false, cancellable: false });
	await page.locator('#progressLabel').filter({ hasText: 'Indexing' }).waitFor();
	assert.equal(await cancel.isHidden(), true, 'a non-cancellable latest task hides Cancel');
	await emit({ id: 911, title: 'Indexing', done: true, cancellable: false });
	await cancel.waitFor({ state: 'visible' });
	await cancel.click();
	await cancel.waitFor({ state: 'hidden' });
	assert.deepEqual((await cancelCalls()).slice(1), [910], 'Cancel targets the remaining task');
	await emit({ id: 910, title: 'Signing in', done: true, cancellable: true });
	await cancel.waitFor({ state: 'hidden' });

	// If the host rejects the cancel and the task keeps running, Cancel comes back for a retry.
	await emit({ id: 920, title: 'Signing in', done: false, cancellable: true });
	await cancel.waitFor({ state: 'visible' });
	await page.evaluate(() => { window.__failCancel = true; });
	await cancel.click();
	await cancel.waitFor({ state: 'visible' });
	await page.evaluate(() => { window.__failCancel = false; });
	await cancel.click();
	await cancel.waitFor({ state: 'hidden' });
	assert.deepEqual((await cancelCalls()).slice(2), [920, 920], 'a rejected cancel can be retried');
	await emit({ id: 920, title: 'Signing in', done: true, cancellable: true });

	assert.deepEqual(errors, []);
	console.log('progress-cancel-e2e: Cancel shows for cancellable tasks only, targets the visible task, survives a failed cancel and clears on done');
} finally {
	await browser.close();
	host.stop();
	mock.close();
}
