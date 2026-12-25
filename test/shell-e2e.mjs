// The app around the chat: Settings (saving, drafts, search, keyboard), the command palette,
// dialogs, notices, chat tab shortcuts, the theme and the first-run steps, in the real UI.
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const mock = await startMock(() => 'Hello from the mock model.');
const browser = await launchChromium();
const until = async (check, what) => { for (let i = 0; i < 80; i++) { if (await check()) { return; } await new Promise(r => setTimeout(r, 100)); } assert.fail(`timed out waiting for ${what}`); };
/** Shows a host prompt in the page the way the host does, and gives back what the shell answers. */
const hosts = [];
let failed = false;
let page;
try {
	// ------------------------------------------------------------------ first run
	const fresh = await startHost({ mockPort: mock.port, settings: { 'stormcoder.defaultProvider': undefined, 'stormcoder.custom.baseUrl': '' }, env: { NVIDIA_API_KEY: '', OPENROUTER_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' } });
	hosts.push(fresh);
	const errors = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	await page.emulateMedia({ colorScheme: 'dark' });
	page.on('pageerror', e => errors.push(e.message));
	await page.goto(fresh.url);
	let chat = page.frameLocator('#view-chat');
	let settings = page.frameLocator('#view-settings');
	const savedIn = host => key => { try { return JSON.parse(fs.readFileSync(path.join(host.data, 'settings.json'), 'utf8'))[key]; } catch { return undefined; } };
	await chat.locator('.first-run').waitFor({ timeout: 15000 });
	assert.deepEqual(await chat.locator('.first-run li').evaluateAll(els => els.map(e => e.className)), ['next', 'done', ''], 'a model is what is missing; the folder is open');
	// The theme follows the system until one is chosen, also while the app is open.
	const themeNow = () => page.evaluate(() => document.documentElement.dataset.theme);
	assert.equal(await themeNow(), 'dark');
	await page.emulateMedia({ colorScheme: 'light' });
	await until(async () => await themeNow() === 'light', 'the system theme to be followed');
	await page.emulateMedia({ colorScheme: 'dark' });
	await until(async () => await themeNow() === 'dark', 'the system theme to be followed back');

	// "Connect" leads to the providers: one row each, the most used first, in two columns.
	await chat.locator('.first-run .first-go').click();
	await settings.locator('.area.active[data-area=providers] .provider-head').first().waitFor();
	assert.equal(await settings.locator('.provider-card').first().getAttribute('data-provider'), 'anthropic');
	const boxes = await settings.locator('.provider-card').evaluateAll(els => els.slice(0, 2).map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, h: r.height }; }));
	assert.ok(boxes[0].y === boxes[1].y && boxes[1].x > boxes[0].x, 'the first two rows sit side by side');
	assert.ok(boxes[0].h < 60, 'a provider that is not set up is one compact row');
	assert.equal(await settings.locator('.provider-card .key-input:visible').count(), 0);

	// A key for a provider that is not the built-in default makes that provider the one chats use.
	const router = settings.locator('.provider-card[data-provider=openrouter]');
	await router.locator('.provider-head').click();
	await router.locator('.save-key').click();
	await router.locator('.test-result.bad', { hasText: 'Paste a key first' }).waitFor();
	await router.locator('.key-input').fill('sk-or-test-key');
	await router.locator('.save-key').click();
	await router.locator('.test-result.ok', { hasText: 'Key added' }).waitFor({ timeout: 10000 });
	await until(() => savedIn(fresh)('stormcoder.defaultProvider') === 'openrouter', 'the connected provider to become the default');
	await page.locator('.toast', { hasText: 'is ready' }).getByRole('button', { name: 'Open chat' }).click();
	await until(async () => await page.textContent('#viewTitle') === 'Chat', 'the chat to open');
	assert.equal(await chat.locator('#providerSelect').inputValue(), 'openrouter');
	assert.deepEqual(await chat.locator('.first-run li').evaluateAll(els => els.map(e => e.className)), ['done', 'done', 'next']);
	// A second provider does not take over: the first one works.
	await page.click('[data-view=settings]');
	await settings.locator('.provider-unconfigured > summary').click().catch(() => undefined);
	const groq = settings.locator('.provider-card[data-provider=groq]');
	if (!await groq.locator('.provider-head').isVisible()) { await settings.locator('.provider-unconfigured > summary').click(); }
	await groq.locator('.provider-head').click();
	await groq.locator('.key-input').fill('gsk-test-key');
	await groq.locator('.save-key').click();
	await groq.locator('.provider-accounts').waitFor({ timeout: 10000 });
	assert.equal(savedIn(fresh)('stormcoder.defaultProvider'), 'openrouter');

	// Removing every account asks first, with the keyboard on Cancel.
	await groq.locator('.provider-accounts > summary').click();
	await groq.locator('.clear-key').click();
	const dialog = page.locator('#dialog:not(.hidden)');
	await dialog.waitFor();
	assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
	assert.ok(await dialog.locator('.btn-danger', { hasText: 'Remove all' }).isVisible());
	await page.keyboard.press('Enter');
	await page.locator('#dialog.hidden').waitFor({ state: 'attached' });
	assert.equal(await groq.locator('.provider-accounts').count(), 1, 'Enter on the question kept the key');
	// Shortcuts do nothing behind a question.
	await groq.locator('.clear-key').click();
	await dialog.waitFor();
	await page.keyboard.press('Control+k');
	await page.keyboard.press('Control+1');
	assert.equal(await page.locator('#palette:not(.hidden)').count(), 0);
	assert.equal(await page.textContent('#viewTitle'), 'Settings');
	await dialog.getByRole('button', { name: 'Remove all' }).click();
	await groq.locator('.provider-accounts').waitFor({ state: 'detached', timeout: 10000 });
	await page.close();

	// ------------------------------------------------------------------ settings
	const host = await startHost({ mockPort: mock.port });
	hosts.push(host);
	const saved = savedIn(host);
	page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	page.on('pageerror', e => errors.push(e.message));
	await page.goto(host.url);
	chat = page.frameLocator('#view-chat');
	settings = page.frameLocator('#view-settings');
	await chat.locator('.chat-tab').first().waitFor();
	const area = async id => { await settings.locator(`.area-nav button[data-area=${id}]`).click(); await settings.locator(`.area.active[data-area=${id}]`).waitFor(); };
	await page.click('[data-view=settings]');
	await area('general');
	assert.equal(await settings.locator('.area[data-area=general] button', { hasText: /^Save$/ }).count(), 0, 'nothing here needs a Save button');
	// A number saves on Enter and says so; one that cannot be is refused beside its field.
	await settings.locator('#maxStepsInput').fill('-5');
	await page.keyboard.press('Enter');
	await settings.locator('#maxStepsState.bad', { hasText: 'whole number' }).waitFor();
	assert.notEqual(saved('stormcoder.agent.maxSteps'), -5);
	await settings.locator('#maxStepsInput').fill('77');
	await page.keyboard.press('Enter');
	await settings.locator('#maxStepsState.ok', { hasText: 'Saved' }).waitFor({ timeout: 5000 });
	assert.equal(saved('stormcoder.agent.maxSteps'), 77);
	// Text saves when the field is left, and Esc puts the saved text back.
	await settings.locator('#rulesInput').fill('Prefer named exports.');
	await settings.locator('#maxTokensInput').focus();
	await settings.locator('#rulesState.ok').waitFor({ timeout: 5000 });
	assert.equal(saved('stormcoder.rules'), 'Prefer named exports.');
	await settings.locator('#rulesInput').fill('half a thought');
	await page.keyboard.press('Escape');
	assert.equal(await settings.locator('#rulesInput').inputValue(), 'Prefer named exports.');
	// Something typed stays while anything else is saved, here and on a provider card.
	await settings.locator('#systemPromptInput').fill('A long prompt being written');
	await page.evaluate(() => window.stormcoder.sendToView('settings', { type: 'setMaxSteps', maxSteps: 78 }));
	await until(async () => await settings.locator('#maxStepsInput').inputValue() === '78', 'the other change to show');
	assert.equal(await settings.locator('#systemPromptInput').inputValue(), 'A long prompt being written');
	await page.keyboard.press('Escape');
	await area('providers');
	const custom = settings.locator('.provider-card[data-provider=custom]');
	await custom.locator('.key-input').fill('typed-but-not-added');
	await page.evaluate(() => window.stormcoder.sendToView('settings', { type: 'setMaxSteps', maxSteps: 79 }));
	await until(() => saved('stormcoder.agent.maxSteps') === 79, 'the other save');
	await page.waitForTimeout(400);
	assert.equal(await custom.locator('.key-input').inputValue(), 'typed-but-not-added');
	assert.equal(await custom.locator('.key-input').evaluate(el => el === document.activeElement), true, 'and the keyboard is still in it');
	// Esc on the page does not switch its updates off.
	await settings.locator('.area[data-area=providers] h2').click();
	await page.keyboard.press('Escape');
	await custom.locator('.save-key').click();
	await custom.locator('.provider-accounts', { hasText: '1 saved account' }).waitFor({ timeout: 10000 });

	// Search finds a setting in any area by its name or its description and goes to its control.
	await page.keyboard.press('Control+f');
	await page.keyboard.type('run time');
	await settings.locator('.area-hit', { hasText: 'Max agent run time' }).waitFor();
	await page.keyboard.press('Enter');
	await settings.locator('.area.active[data-area=general]').waitFor();
	assert.equal(await settings.locator('#maxRunMinutesInput').evaluate(el => el === document.activeElement), true);
	assert.equal(await settings.locator('#settingsSearch').inputValue(), '');
	await settings.locator('#settingsSearch').fill('openrouter');
	await page.keyboard.press('Enter');
	await settings.locator('.provider-card[data-provider=openrouter] .key-input').waitFor({ state: 'visible' });
	await settings.locator('#settingsSearch').fill('nothing like this');
	await settings.locator('.area-none').waitFor();
	await page.keyboard.press('Escape');

	// Permissions from the keyboard: arrows move, Space chooses.
	await area('permissions');
	const levels = settings.locator('#approvalList [role=radio]');
	assert.equal(await levels.count(), 3);
	assert.equal(await settings.locator('#approvalList [role=radio][tabindex="0"]').count(), 1);
	await settings.locator('#approvalList [aria-checked=true]').focus();
	await page.keyboard.press('ArrowUp');
	assert.equal(await settings.locator('#approvalList [aria-checked=true] strong').innerText(), 'Full Auto', 'moving alone changes nothing');
	assert.equal(await settings.locator('#approvalList [role=radio]:focus strong').innerText(), 'Always Ask');
	await page.keyboard.press('Space');
	await until(() => saved('stormcoder.guardrails.approval') === 'always', 'the permission to be saved');
	assert.equal(await settings.locator('#approvalList [role=radio]:focus').getAttribute('aria-checked'), 'true', 'and the keyboard stays on it');

	// Auto routing has the app's own searchable menus.
	await area('auto');
	await settings.locator('.role-row').first().locator('button.role-provider').click();
	await settings.locator('.sc-menu.open .sc-menu-search input').waitFor();
	await page.keyboard.press('Escape');

	// Settings returns to the area it was left on; the rail and the title follow what a frame shows.
	await page.click('[data-view=chat]');
	await page.click('[data-view=settings]');
	await settings.locator('.area.active[data-area=auto]').waitFor();
	await area('skills');
	await until(async () => await page.textContent('#viewTitle') === 'Skills', 'the title to follow');
	await area('general');
	await until(async () => await page.locator('[data-view=settings][aria-current=page]').count() === 1, 'the rail to follow');
	// The theme is chosen here too.
	await settings.locator('#themeChoice [data-theme-choice=light]').click();
	await until(async () => await page.evaluate(() => document.documentElement.dataset.theme) === 'light', 'the light theme');
	await settings.locator('#themeChoice [aria-checked=true]', { hasText: 'Light' }).waitFor();
	await settings.locator('#themeChoice [data-theme-choice=system]').click();
	await until(() => page.evaluate(() => localStorage.getItem('sc-theme') === 'system'), 'the choice to be remembered');

	// ------------------------------------------------------------------ chats and shortcuts
	const tabs = chat.locator('.chat-tab');
	const active = () => chat.locator('.chat-tab.active').getAttribute('data-sid');
	// From another view a new chat shows the chat; an empty one is reused instead of stacked up.
	await page.keyboard.press('Control+n');
	await until(async () => await page.textContent('#viewTitle') === 'Chat', 'the chat to show');
	await page.waitForTimeout(300);
	assert.equal(await tabs.count(), 1, 'the empty chat was reused');
	await chat.locator('#input').fill('say hello');
	await page.keyboard.press('Enter');
	await chat.getByText('Hello from the mock model.').waitFor({ timeout: 15000 });
	await page.keyboard.press('Control+n');
	await until(async () => await tabs.count() === 2, 'a second chat');
	const second = await active();
	await page.keyboard.press('Control+Tab');
	await until(async () => await active() !== second, 'the next tab');
	await page.keyboard.press('Control+Shift+Tab');
	await until(async () => await active() === second, 'the previous tab');
	await page.keyboard.press('Control+Tab');
	await until(async () => await active() !== second, 'the first chat');
	await page.keyboard.press('Control+w');
	await until(async () => await tabs.count() === 1, 'the chat to close');
	assert.equal(await active(), second);

	// History: the chat opens from the keyboard, and a deleted one can be brought back.
	await page.click('[data-view=history]');
	const past = chat.locator('.history-info');
	await past.first().waitFor();
	await chat.locator('.history-delete').first().focus();
	await page.keyboard.press('Enter');
	await chat.locator('.history-undo:focus').waitFor();
	await page.keyboard.press('Enter');
	await chat.locator('.history-info:focus').waitFor();
	await page.keyboard.press('Enter');
	await chat.getByText('Hello from the mock model.').waitFor({ timeout: 10000 });
	await until(async () => await page.textContent('#viewTitle') === 'Chat', 'the title to leave History');
	assert.equal(await page.locator('[data-view=chat][aria-current=page]').count(), 1);

	// ------------------------------------------------------------------ palette
	await page.keyboard.press('Control+k');
	await page.locator('#palette:not(.hidden)').waitFor();
	await page.fill('#paletteInput', 'new chat');
	assert.match(await page.locator('#paletteList li[aria-selected=true] .label').innerText(), /^New Chat$/);
	assert.deepEqual(await page.locator('#paletteList li[aria-selected=true] kbd').allInnerTexts(), ['Ctrl', 'N']);
	for (const [q, label] of [['zoom', /^Zoom/], ['logs', /Logs/], ['permissions', /Agent permissions/], ['quit', /^Quit/], ['stngs', /Settings/], ['mem', /Memory/]]) {
		await page.fill('#paletteInput', q);
		assert.match(await page.locator('#paletteList li[aria-selected=true] .label').innerText(), label, q);
	}
	// Tab stays in the palette, and Ctrl+K closes it again.
	await page.keyboard.press('Tab');
	assert.equal(await page.evaluate(() => document.getElementById('palette').contains(document.activeElement)), true);
	await page.keyboard.press('Control+k');
	await page.locator('#palette.hidden').waitFor({ state: 'attached' });
	// It goes to one settings area, and offers what was used last first.
	await page.keyboard.press('Control+k');
	await page.fill('#paletteInput', 'settings: memory');
	await page.keyboard.press('Enter');
	await settings.locator('.area.active[data-area=memory]').waitFor();
	await page.keyboard.press('Control+k');
	assert.equal(await page.locator('#paletteList li.head').first().innerText(), 'Recent');
	assert.equal(await page.locator('#paletteList li[role=option] .label').first().innerText(), 'Settings: Memory');
	await page.keyboard.press('Escape');
	// A chat is found by its title, and choosing it shows it.
	await page.keyboard.press('Control+n');
	await until(async () => await chat.locator('.chat-tab.active', { hasText: 'say hello' }).count() === 0, 'a new chat in front');
	await page.keyboard.press('Control+k');
	await page.fill('#paletteInput', 'say hello');
	await page.keyboard.press('Enter');
	await chat.locator('.chat-tab.active', { hasText: 'say hello' }).waitFor({ timeout: 10000 });

	// A box that waits for a pasted key keeps what is in it when the window is clicked; Esc closes it.
	await page.click('[data-view=settings]');
	await area('providers');
	if (!await settings.locator('.provider-card[data-provider=mistral] .provider-head').isVisible()) { await settings.locator('.provider-unconfigured > summary').click(); }
	await settings.locator('.provider-card[data-provider=mistral] .provider-head').click();
	page.context().on('page', p => { if (p !== page) { void p.close().catch(() => undefined); } });
	await settings.locator('.provider-card[data-provider=mistral] .sign-in').click();
	await page.locator('#paletteTitle', { hasText: 'Sign in' }).waitFor({ timeout: 10000 });
	await page.fill('#paletteInput', 'half-pasted');
	await page.mouse.click(20, 780);
	assert.equal(await page.locator('#palette:not(.hidden)').count(), 1, 'a click beside the box does not cancel the sign-in');
	assert.equal(await page.inputValue('#paletteInput'), 'half-pasted');
	assert.equal(await page.evaluate(() => document.activeElement.id), 'paletteInput');
	await page.keyboard.press('Escape');
	await page.locator('#palette.hidden').waitFor({ state: 'attached' });

	// ------------------------------------------------------------------ notices and menus
	await page.click('[data-view=chat]');
	// A question that arrives while someone types is not answered by their next key.
	await chat.locator('#input').focus();
	const swallowed = page.evaluate(() => new Promise(resolve => {
		const dialog = document.getElementById('dialog');
		new MutationObserver((_m, watch) => {
			if (dialog.classList.contains('hidden')) { return; }
			watch.disconnect();
			queueMicrotask(() => {
				const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
				document.activeElement.dispatchEvent(enter);
				resolve(enter.defaultPrevented);
			});
		}).observe(dialog, { attributes: true, attributeFilter: ['class'] });
		window.stormcoder.sendToView('settings', { type: 'clearKey', provider: 'custom' });
	}));
	assert.equal(await swallowed, true);
	await page.waitForTimeout(600);
	await page.keyboard.press('Enter');
	await page.locator('#dialog.hidden').waitFor({ state: 'attached' });

	// Driven through the update events, the one notice source a page can raise without a host change.
	const send = await chat.locator('#sendButton').boundingBox();
	await page.evaluate(() => { window.__toast({ level: 'error', text: 'Broken', actions: [] }); window.__toast({ level: 'error', text: 'Broken', actions: [] }); for (const n of [1, 2, 3]) { window.__toast({ level: 'info', text: 'Note ' + n, actions: [] }); } });
	await page.waitForTimeout(700);
	assert.equal(await page.locator('.toast:not(.leaving)').count(), 3, 'three notices at most');
	const broken = page.locator('.toast.error');
	assert.equal(await broken.count(), 1, 'a repeat counts up instead of stacking, and an error is not the one dropped');
	assert.equal(await broken.locator('.toast-count').innerText(), '×2');
	assert.equal(await broken.getAttribute('role'), 'alert');
	const lowest = Math.max(...await page.locator('.toast').evaluateAll(els => els.map(e => e.getBoundingClientRect().bottom)));
	assert.ok(lowest < send.y, 'notices stay clear of the message box');

	while (await page.locator('.toast:not(.leaving)').count()) { await page.locator('.toast:not(.leaving) .toast-x').first().click(); }

	// A long menu keeps off its button, and filtering leaves it standing on it.
	await chat.locator('#modelSelectButton').click();
	const menu = chat.locator('.sc-menu.open');
	await menu.waitFor();
	await page.waitForTimeout(400);
	const button = await chat.locator('#modelSelectButton').boundingBox();
	let box = await menu.boundingBox();
	assert.ok(box.height <= 422 && box.y + box.height <= button.y, 'the menu is above the button and not taller than it needs');
	await page.keyboard.type('qwen');
	box = await menu.boundingBox();
	assert.ok(button.y - (box.y + box.height) < 16, 'one result still sits next to the button');
	await page.keyboard.press('Escape');

	// The narrowest window the app allows: nothing in Settings runs off the side.
	await page.setViewportSize({ width: 720, height: 560 });
	await page.click('[data-view=settings]');
	for (const id of ['general', 'providers', 'permissions', 'auto', 'engine', 'memory']) {
		await area(id);
		const wide = await settings.locator('.area.active').evaluate(el => el.scrollWidth - el.clientWidth);
		assert.ok(wide <= 1, `${id} fits a narrow window (${wide}px over)`);
	}

	// Nothing reaches below the window, and a frame has no tooltip of its own floating over the title bar.
	await page.setViewportSize({ width: 1280, height: 800 });
	assert.deepEqual(await page.evaluate(() => [document.body.scrollHeight - innerHeight, document.querySelectorAll('iframe[title], iframe[data-tip]').length]), [0, 0]);
	await page.click('[data-view=chat]');
	await page.locator('#viewTitle').click();
	await page.keyboard.press('?');
	const sheet = await page.locator('#keysBody').innerText();
	assert.match(sheet, /Stop, or deny a question\s*Esc[\s\S]*Allow a question\s*(Ctrl|Cmd)\s*Enter[\s\S]*Earlier prompts\s*↑\s*↓/);
	await page.keyboard.press('Escape');

	assert.deepEqual(errors, [], 'no uncaught page errors');
	console.log('shell-e2e: ok');
} catch (err) {
	failed = true;
	console.error('shell-e2e: FAILED\n', err);
	await page?.screenshot({ path: '/tmp/shell-e2e-fail.png' }).catch(() => undefined);
	for (const h of hosts) { console.error(h.log().slice(0, 2000)); }
} finally {
	await browser.close();
	for (const h of hosts) { h.stop(); }
	mock.close();
}
process.exit(failed ? 1 : 0);
