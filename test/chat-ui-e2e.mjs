// The chat view in a real browser: what an agent run looks like while it runs and after, what
// the keyboard does, and that nothing the user needs is covered, lost or answered by accident.
//   npm run build && node test/chat-ui-e2e.mjs            (SHOTS=<dir> also saves pictures)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';

const SOURCE = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
const PLAN = 'Here is the plan.\n\n1. Read the client.\n2. Cap the delay.\n3. Run the tests.\n';
const ANSWER = 'Capped the delay in `src/client.ts:3`, see also [the notes](docs/notes.md) and `src/missing.ts:9`, not `../outside.txt:1` or `src/link.txt:1`.\n\nSecond paragraph.\n\n```js\nconst a = 1;\n```\n\nLast line.';
const edit = { name: 'edit_file', args: { path: 'src/client.ts', oldText: 'export const v2 = 2;', newText: 'export const v2 = 3;\nexport const cap = 30;' } };
const wait = ms => new Promise(r => setTimeout(r, ms));
let refusals = 0;
let hold = false;

const mock = await startMock(async req => {
	const last = String(req.messages.filter(m => m.role === 'user').at(-1)?.content);
	const n = req.messages.length - 1 - req.messages.findLastIndex(m => m.role === 'user');
	const tools = req.messages.slice(req.messages.findLastIndex(m => m.role === 'user')).filter(m => m.role === 'tool').length;
	if (last.includes('short project memory')) { return '[]'; }
	if (last.includes('refuse me') && refusals++ === 0) { return { status: 400, error: 'no such model here' }; }
	if (last.includes('refuse me')) { return 'Second try worked.'; }
	if (last.includes('hold on')) { hold = true; while (hold) { await wait(50); } return 'Let go.'; }
	if (last.includes('make a plan')) { return PLAN; }
	if (last.includes('Go ahead and build this plan')) { return 'Built as planned.'; }
	if (last.includes('ask first') && n >= 0 && !tools) { return { tool: { name: 'run_command', args: { command: 'node -e "console.log(1)"' } } }; }
	if (last.includes('ask first')) { return 'Asked and answered.'; }
	if (last.includes('cap the delay') && req.tools?.length) {
		return [
			{ text: 'Reading first.', tool: { name: 'read_file', args: { path: 'src/client.ts' } } },
			{ tool: { name: 'search_files', args: { query: 'nothing-like-this' } } },
			{ text: 'Now the change.', tool: edit },
			{ tool: { name: 'run_command', args: { command: 'node -e "process.exit(3)"' } } },
		][tools] ?? ANSWER;
	}
	return 'Fine.\n\nReally.';
}, { chunkDelay: 5 });

const host = await startHost({ mockPort: mock.port, files: { 'src/client.ts': SOURCE, 'docs/notes.md': '# notes\n' }, settings: { 'stormcoder.guardrails.approval': 'auto-edits' } });
// A path that leaves the project, by name or through a link, must never become something to open.
fs.writeFileSync(path.join(host.project, '..', 'outside.txt'), 'private\n');
let linked = true;
try { fs.symlinkSync(path.join(host.project, '..', 'outside.txt'), path.join(host.project, 'src/link.txt')); } catch { linked = false; }
for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-qm', 'x']]) { execFileSync('git', args, { cwd: host.project }); }
const browser = await launchChromium();
let failed = false;
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.goto(host.url);
	const chat = page.frameLocator('#view-chat');
	const input = chat.locator('#input');
	await chat.locator('.chat-tab').first().waitFor();
	const shots = process.env.SHOTS;
	const shot = async name => {
		if (!shots) { return; }
		fs.mkdirSync(shots, { recursive: true });
		for (const theme of ['dark', 'light']) {
			await page.evaluate(t => /** @type {any} */ (window).__setTheme?.(t), theme);
			await page.waitForTimeout(400);
			await page.screenshot({ path: path.join(shots, `${theme}-${name}.png`) });
		}
		await page.evaluate(() => /** @type {any} */ (window).__setTheme?.('dark'));
	};
	const idle = () => chat.locator('#sendButton:not(.hidden)').waitFor({ timeout: 20000 });
	const say = async text => { await input.fill(text); await input.press('Enter'); };
	const focused = () => input.evaluate(() => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName);
	/** What the page posts to the host from here on. */
	const posted = () => page.evaluate(() => /** @type {any} */ (window).__posted);
	/** The messages of one type, once there is at least one. */
	const sent = async type => {
		for (let i = 0; i < 100; i++) {
			const found = (await posted()).filter(m => m.type === type);
			if (found.length) { return found; }
			await wait(50);
		}
		return [];
	};
	await page.evaluate(() => {
		/** @type {any} */ (window).__posted = [];
		window.addEventListener('message', e => { if (e.data?.mj === 'toHost') { /** @type {any} */ (window).__posted.push(e.data.message); } });
	});

	// 1. An approval card arrives while the user is typing: the keyboard stays where it is, and
	// what was being typed does not answer it.
	await chat.locator('.seg-btn[data-value=agent]').click();
	await say('cap the delay');
	await input.pressSequentially('do not ', { delay: 5 });
	const allow = chat.locator('.prompt-btn[data-act=allow]');
	await allow.waitFor({ timeout: 20000 });
	assert.equal(await focused(), 'input', 'focus stays in the box');
	await input.pressSequentially('run that ', { delay: 5 });
	assert.equal(await chat.locator('.prompt-open').count(), 1, 'typing did not answer the card');
	assert.match(await chat.locator('.working-now').innerText(), /Waiting for your answer/);
	assert.ok(await chat.locator('.chat-tab.waiting').count(), 'the tab says it needs the user');
	assert.match(await allow.evaluate(el => getComputedStyle(el).fontFamily), /Public Sans/, 'buttons use the app font');

	// 2. A long draft never covers the card's buttons.
	await input.fill(Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n'));
	await page.waitForTimeout(200);
	const covered = () => chat.locator('.prompt-feedback').evaluate(el => {
		const r = el.getBoundingClientRect();
		return document.elementFromPoint(r.left + 20, r.top + r.height / 2) !== el;
	});
	assert.equal(await covered(), false, 'the whole card is above the composer');
	await shot('approval-long-draft');
	// With text in the box, Ctrl+Enter is not an answer; with an empty one it allows.
	await input.fill('');
	await input.press('Control+Enter');
	await chat.locator('.prompt-answered').waitFor({ state: 'attached', timeout: 10000 });
	assert.equal((await sent('promptResponse'))[0].response.approved, true);

	// 3. The finished run: one line for the work, the failure in view, the answer, the files.
	await idle();
	const fold = chat.locator('.work-fold');
	await fold.waitFor();
	assert.match(await fold.locator('.work-summary').innerText(), /^Worked.*4 steps, 1 failed$/);
	assert.equal(await chat.locator('#messages > .tool').count(), 1, 'only the failed call stays outside');
	assert.match(await chat.locator('#messages > .tool.tool-error').innerText(), /Run node.*exit code 3/s);
	assert.equal(await chat.locator('#messages > .message.assistant:visible').count(), 1, 'the answer stands alone');
	assert.ok(!/estimated input tokens|This run changed/.test(await chat.locator('#messages').innerText()), 'the ledger lines are not shown on their own');
	assert.match((await chat.locator('.changes-card').innerText()).replace(/\s+/g, ' '), /Changed 1 file \+2 -1 Undo Review changes src\/ ?client\.ts \+2 -1/);
	await shot('finished');
	await fold.locator('summary').first().click();
	assert.match(await fold.innerText(), /Reading first\.[\s\S]*Search[\s\S]*no matches[\s\S]*Edit src\/client\.ts[\s\S]*\+2[\s\S]*-1/);
	const editRow = fold.locator('.tool-edit');
	await editRow.locator('.tool-head').click({ position: { x: 300, y: 12 } });
	assert.deepEqual((await editRow.locator('.diff-add').allInnerTexts()).map(s => s.trim()), ['+export const v2 = 3;', '+export const cap = 30;']);
	assert.notEqual(await editRow.locator('.diff-add').first().evaluate(el => getComputedStyle(el).backgroundColor), await editRow.locator('.diff-del').first().evaluate(el => getComputedStyle(el).backgroundColor));
	await shot('fold-open');

	// 4. File names in the answer are links when the file exists. One the run changed opens in
	// Changes; another goes to the editor; one that is not there stays text.
	const answer = chat.locator('#messages > .message.assistant .body').last();
	await answer.locator('.file-link').nth(1).waitFor();
	assert.deepEqual(await answer.locator('.file-link').allInnerTexts(), ['src/client.ts:3', 'the notes']);
	await answer.locator('.file-link').nth(1).click();
	const opened = await sent('openFile');
	assert.deepEqual(opened.map(m => [m.path, m.where]), [['docs/notes.md', 'editor']]);
	await answer.locator('.file-link').first().click({ button: 'right' });
	assert.match(await chat.locator('.sc-menu').innerText(), /Show changes[\s\S]*Open in editor at line 3[\s\S]*Show in folder/);
	assert.equal(await answer.locator('code', { hasText: linked ? 'src/link.txt:1' : 'src/missing.ts:9' }).getAttribute('class'), null, 'a link out of the project is not offered');
	await shot('file-menu');
	await page.keyboard.press('Escape');
	await answer.locator('.file-link').first().click();
	await page.locator('#view-changes .ch-row', { hasText: 'client.ts' }).waitFor({ timeout: 10000 });
	await page.click('[data-view=chat]');

	// 5. The same run after a reload: the fold, the counts and the files are still there.
	await page.reload();
	await chat.locator('.work-fold').waitFor({ timeout: 15000 });
	assert.match(await chat.locator('.changes-card').innerText(), /Changed 1 file/);
	assert.equal(await chat.locator('#messages .enter').count(), 0, 'nothing plays its entrance again');
	await page.evaluate(() => {
		/** @type {any} */ (window).__posted = [];
		window.addEventListener('message', e => { if (e.data?.mj === 'toHost') { /** @type {any} */ (window).__posted.push(e.data.message); } });
	});

	// 6. A failed run offers Retry as soon as it is over, and Retry sends the prompt again.
	await chat.locator('.tab-add').click();
	await chat.locator('#messages.is-empty').waitFor();
	await chat.locator('.seg-btn[data-value=ask]').click();
	await say('refuse me');
	await chat.locator('.notice-retry').waitFor({ timeout: 20000 });
	await shot('failed');
	await chat.locator('.notice-retry').click();
	await chat.getByText('Second try worked.').waitFor({ timeout: 20000 });
	await idle();

	// 7. Up brings back the prompts of this chat, Down goes forward, and a changed one is a draft.
	await say('second question');
	await chat.getByText('Really.').waitFor({ timeout: 15000 });
	await idle();
	await input.press('ArrowUp');
	assert.equal(await input.inputValue(), 'second question');
	await input.press('ArrowUp');
	assert.equal(await input.inputValue(), 'refuse me');
	await input.press('ArrowUp');
	assert.equal(await input.inputValue(), 'refuse me', 'the oldest stays');
	await input.press('ArrowDown');
	await input.press('ArrowDown');
	assert.equal(await input.inputValue(), '', 'and back to an empty box');
	await input.fill('my draft');
	await input.press('ArrowUp');
	assert.equal(await input.inputValue(), 'my draft', 'a draft is never replaced');

	// 8. The user's own text is shown as typed.
	await say('def __init__(self):\n    # top\n    return *args');
	await idle();
	assert.equal(await chat.locator('#messages .message.user .body').last().innerText(), 'def __init__(self):\n    # top\n    return *args');

	// 9. Esc stops a run, but first closes what is open.
	await say('hold on');
	await chat.locator('.working').waitFor();
	await input.fill('/');
	await chat.locator('#slashMenu:not(.hidden)').waitFor();
	await input.press('Escape');
	assert.ok(!(await posted()).some(m => m.type === 'stop'), 'Esc closed the menu only');
	await input.fill('');
	await shot('working');
	await input.press('Escape');
	await idle();
	hold = false;
	assert.equal((await posted()).filter(m => m.type === 'stop').length, 1);

	// 10. A background chat that finishes says so on its tab until it is looked at.
	await say('hold on');
	await chat.locator('.working').waitFor();
	await chat.locator('.chat-tab').first().click();
	await chat.locator('.chat-tab.busy').waitFor();
	while (!hold) { await wait(20); }
	hold = false;
	await chat.locator('.chat-tab.unread').waitFor({ timeout: 10000 });
	await chat.locator('.chat-tab.unread').click();
	await chat.locator('.chat-tab.active:not(.unread)').waitFor();
	assert.equal(await chat.locator('.chat-tab.unread').count(), 0);

	// 11. A finished plan offers the next step.
	await chat.locator('.tab-add').click();
	await chat.locator('#messages.is-empty').waitFor();
	await chat.locator('.seg-btn[data-value=plan]').click();
	await say('make a plan');
	await chat.locator('.plan-bar').waitFor({ timeout: 15000 });
	await shot('plan');
	await chat.locator('.plan-build').click();
	await chat.getByText('Built as planned.').waitFor({ timeout: 15000 });
	assert.equal((await posted()).filter(m => m.type === 'send').at(-1).mode, 'agent');
	assert.equal(await chat.locator('.seg-btn.on').innerText(), 'Agent');
	await idle();
	assert.equal(await chat.locator('.plan-bar').count(), 0);

	// 12. Esc denies the card on screen instead of stopping the run.
	await say('ask first');
	await chat.locator('.prompt-btn[data-act=deny]:not([disabled])').waitFor({ timeout: 15000 });
	await input.press('Escape');
	await chat.getByText('Asked and answered.').waitFor({ timeout: 15000 });
	await idle();
	assert.equal((await posted()).filter(m => m.type === 'promptResponse').at(-1).response.approved, false);

	// 13. In a narrow window every picker can still be read.
	await page.setViewportSize({ width: 640, height: 700 });
	await page.waitForTimeout(300);
	for (const id of ['approvalSelectButton', 'providerSelectButton', 'modelSelectButton']) {
		const label = chat.locator(`#${id} .picker-label`);
		assert.ok(await label.evaluate(el => el.clientWidth >= Math.min(el.scrollWidth, 60)), `${id} is not cut to a letter`);
	}
	const box = await chat.locator('#messages').evaluate(el => ({ wide: el.scrollWidth, own: el.clientWidth }));
	assert.ok(box.wide <= box.own, 'the transcript does not scroll sideways');
	await shot('narrow');

	assert.deepEqual(errors, []);
	console.log('chat-ui-e2e: ok');
} catch (e) {
	failed = true;
	console.error(e);
} finally {
	hold = false;
	await browser.close();
	host.stop();
	mock.close();
	process.exit(failed ? 1 : 0);
}
