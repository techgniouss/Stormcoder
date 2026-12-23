// What happens to a chat around its runs, in the real window: a follow-up queued while a reply
// streams, a tab switched away from, a draft per chat, an edit after an agent run,
// a restart in the middle of a run, and History's search, rename and pin.
// SHOTS=<folder> also saves pictures of each step, in both themes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';

const shots = process.env.SHOTS;
if (shots) { fs.mkdirSync(shots, { recursive: true }); }
/** Settles the reply that hangs, when the test is done with it. */
let letGo = () => undefined;
const mock = await startMock(async request => {
	const last = String(request.messages.filter(m => m.role === 'user').at(-1)?.content ?? '');
	if (last.includes('short project memory')) { return '[]'; }
	const asked = request.messages.at(-1);
	if (asked.role === 'tool') { return 'Wrote the notes.'; }
	if (last.includes('hang')) { await new Promise(r => { letGo = r; }); return 'late'; }
	if (last.includes('write notes')) { return { text: 'I will write them down.', tool: { name: 'write_file', args: { path: 'notes.txt', content: 'milk\n' } } }; }
	if (last.includes('slow')) { return 'slow reply part. '.repeat(60); }
	return `Answer to: ${last.split('\n').at(-1).slice(0, 60)}`;
}, { chunkDelay: 40 });
const host = await startHost({ mockPort: mock.port, files: { 'README.md': '# demo\n' } });
const browser = await launchChromium();
let page;
try {
	const errors = [];
	const open = async url => {
		page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
		page.on('pageerror', e => errors.push(String(e)));
		await page.goto(url);
		const chat = page.frameLocator('#view-chat');
		await chat.locator('.chat-tab').first().waitFor();
		return chat;
	};
	const shot = async name => {
		if (!shots) { return; }
		for (const theme of ['dark', 'light']) {
			await page.evaluate(t => window.__setTheme?.(t), theme);
			await page.waitForTimeout(400);
			await page.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
		}
	};
	let chat = await open(host.url);
	const input = () => chat.locator('#input');
	const send = async text => { await input().fill(text); await input().press('Enter'); };
	const idle = () => chat.locator('.working').first().waitFor({ state: 'detached', timeout: 30000 });
	const userTurns = () => chat.locator('.message.user .body').allInnerTexts();
	const tab = n => chat.locator('.chat-tab').nth(n);
	/** The host confirms a switch, so the tab is on screen only once it is the active one. */
	const shown = n => chat.locator(`.chat-tab.active:nth-child(${n + 1})`).waitFor();
	const show = async n => { await tab(n).click(); await shown(n); };
	const newChat = async () => {
		const before = await chat.locator('.chat-tab').count();
		await chat.locator('.tab-add').first().click();
		await shown(before);
	};

	// 1. A follow-up queued during a reply, and a tab switch in the middle of it, lose nothing.
	await chat.locator('.seg-btn[data-value=ask]').click();
	await send('a slow question');
	await chat.getByText('slow reply part.').first().waitFor();
	await send('the follow-up');
	await newChat();
	await input().fill('a draft for the second chat');
	await show(0);
	assert.equal(await input().inputValue(), '', 'the other chat\'s draft stays with it');
	await chat.getByText('Answer to: the follow-up').waitFor({ timeout: 30000 });
	await idle();
	assert.deepEqual((await userTurns()).map(t => t.trim()), ['a slow question', 'the follow-up'], 'each message is there once, in order');
	assert.match(await chat.locator('.message.assistant .body').first().innerText(), /(slow reply part\. ?){60}/, 'the reply came through the tab switch whole');
	await show(1);
	assert.equal(await input().inputValue(), 'a draft for the second chat');
	await input().fill('');
	await show(0);

	// 2. After an agent run, editing a message replaces that one, and the old version goes to History.
	await chat.locator('.seg-btn[data-value=agent]').click();
	await send('write notes please');
	await chat.getByText('Wrote the notes.').waitFor({ timeout: 30000 });
	await idle();
	await send('and a last one');
	await chat.getByText('Answer to: and a last one').waitFor({ timeout: 30000 });
	await idle();
	await chat.locator('.message.user').nth(2).click({ button: 'right' });
	await chat.getByText('Edit and resend').click();
	assert.equal(await input().inputValue(), 'write notes please', 'the message that was meant is the one that is edited');
	await shot('edit');
	await send('say hello instead');
	await chat.getByText('Answer to: say hello instead').waitFor({ timeout: 30000 });
	await idle();
	assert.deepEqual((await userTurns()).map(t => t.trim()), ['a slow question', 'the follow-up', 'say hello instead']);

	// 3. History: what was replaced is there; search reads messages, rename and pin stay.
	let history = chat.locator('#historyPanel');
	await page.click('.rail-btn[data-view=history]');
	await history.locator('.history-row').first().waitFor();
	assert.equal(await history.locator('.history-row').count(), 1);
	await history.locator('#historySearch').fill('wrote the notes');
	await history.locator('.history-snippet').first().waitFor();
	assert.match(await history.locator('.history-snippet').first().innerText(), /Wrote the notes/i);
	await shot('history-search');
	await history.locator('#historySearch').fill('nothing says this');
	await history.getByText('No chat matches that.').waitFor();
	await history.locator('#historySearch').fill('');
	await history.locator('.history-row').hover();
	await history.locator('.history-edit').click();
	await history.locator('.history-rename').fill('The first try');
	await shot('history-rename');
	await history.locator('.history-rename').press('Enter');
	await history.locator('.history-pin').click();
	await history.locator('.history-row.pinned').waitFor();
	assert.match(await history.locator('.history-row').innerText(), /The first try\s+Pinned/);
	await shot('history');
	await page.keyboard.press('Escape');
	await history.waitFor({ state: 'hidden' });

	// 4. The app goes away in the middle of a run: everything said is there, and the run can be continued.
	await send('hang here');
	await chat.locator('.working').first().waitFor();
	await page.waitForTimeout(2600);
	await page.close();
	chat = await open(await host.restart({}));
	history = chat.locator('#historyPanel');
	letGo();
	await chat.locator('.notice-continue').waitFor({ timeout: 20000 });
	assert.deepEqual((await userTurns()).map(t => t.trim()), ['a slow question', 'the follow-up', 'say hello instead', 'hang here']);
	await chat.locator('#messages').evaluate(el => { el.scrollTop = el.scrollHeight; });
	await shot('interrupted');
	await page.setViewportSize({ width: 420, height: 720 });
	await shot('interrupted-narrow');
	await page.click('.rail-btn[data-view=history]');
	await history.locator('.history-row').first().waitFor();
	assert.match(await history.locator('.history-row').first().innerText(), /The first try\s+Pinned/, 'the name and the pin survive a restart');
	await shot('history-narrow');
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 1100, height: 760 });
	await chat.locator('.notice-continue').click();
	await chat.getByText('Answer to: Continue where you left off.').waitFor({ timeout: 30000 });
	await idle();
	assert.equal(await chat.locator('.notice-continue').count(), 0, 'the offer goes once it was taken');

	assert.deepEqual(errors, []);
	console.log('chat-e2e: queue, tab switch, drafts, edit, history and a restart mid-run passed');
} catch (e) {
	await page?.screenshot({ path: '/tmp/chat-e2e-failed.png' }).catch(() => undefined);
	throw e;
} finally {
	letGo();
	await browser.close();
	host.stop();
	mock.close();
}
