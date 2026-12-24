// End-to-end: a chat started in its own git worktree. The real engine and UI in Chromium,
// against a mock model. What matters: the agent's writes land in the worktree and not in the
// project folder, an ordinary chat still works in the project, the Changes view follows the
// chat, and closing a worktree chat never throws work away.
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const mock = await startMock(req => {
	// Of this message: the calls of earlier ones are in the request too.
	const alreadyWrote = req.messages.slice(req.messages.findLastIndex(m => m.role === 'user')).some(m => m.role === 'tool');
	if (req.tools?.some(t => t.function?.name === 'write_file') && !alreadyWrote) {
		const goal = String(req.messages.filter(m => m.role === 'user').at(-1)?.content);
		const name = /create (\S+)/.exec(goal)?.[1] ?? 'out.txt';
		return { text: 'Creating the file.', tool: { name: 'write_file', args: { path: name, content: `written by the agent: ${name}\n` } } };
	}
	return alreadyWrote ? 'Done: file written.' : 'Hello from the mock model.';
});
const host = await startHost({ mockPort: mock.port });
const project = host.project;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
git(project, 'init', '-q', '-b', 'main');
// Whatever the computer's own git setting says: the files are compared byte for byte.
git(project, 'config', 'core.autocrlf', 'false');
git(project, 'config', 'user.name', 'Test');
git(project, 'config', 'user.email', 'test@example.com');
fs.writeFileSync(path.join(project, 'README.md'), 'project\n');
fs.writeFileSync(path.join(project, '.gitignore'), '.stormcoder/\n');
git(project, 'add', '-A');
git(project, 'commit', '-q', '-m', 'first');

/** Removes a folder. On Windows one that a program is just looking into (git, a virus scanner) goes a moment later. */
const remove = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });

// A repository whose project is a subfolder, for the last part.
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-sub-'));
fs.mkdirSync(path.join(repo, 'app'));
fs.writeFileSync(path.join(repo, 'app', 'main.txt'), 'main\n');
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'core.autocrlf', 'false');
git(repo, 'add', '-A');
git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'first');

/** Every worktree folder the app has created for this project. */
function worktreeDirs() {
	const root = path.join(host.data, 'worktrees');
	if (!fs.existsSync(root)) { return []; }
	return fs.readdirSync(root).flatMap(key => fs.readdirSync(path.join(root, key)).map(id => path.join(root, key, id)));
}

const browser = await launchChromium();
let failed = false;
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.goto(host.url);
	const chat = page.frameLocator('#view-chat');
	await chat.locator('#input').waitFor();
	await chat.locator('.chat-tab').first().waitFor();
	const runAgent = async (goal) => {
		await chat.locator('.seg-btn[data-value=agent]').click();
		await chat.locator('#input').fill(goal);
		await chat.locator('#input').press('Enter');
		await chat.locator('#messages > .message.assistant', { hasText: 'Done: file written.' }).last().waitFor({ timeout: 20000 });
		await chat.locator('#sendButton:not(.hidden)').waitFor({ timeout: 15000 });
	};

	// 1. A new chat in a worktree: a second tab, marked, with a folder and a branch of its own.
	await chat.locator('body').evaluate(() => { window.dispatchEvent(new CustomEvent('stormcoder-new-worktree-chat')); });
	await chat.locator('.chat-tab.active .tab-wt').waitFor({ timeout: 15000 });
	assert.equal(await chat.locator('.chat-tab').count(), 2);
	const dirs = worktreeDirs();
	assert.equal(dirs.length, 1, 'one worktree folder was created');
	const worktree = dirs[0];
	assert.match(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), /^stormcoder\/chat-/);
	assert.equal(git(project, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main', 'the project stays on its own branch');
	await chat.getByText('works in its own git worktree').waitFor();

	// 2. The agent writes into the worktree. The project folder is untouched.
	await runAgent('create inside.txt');
	assert.equal(fs.readFileSync(path.join(worktree, 'inside.txt'), 'utf8'), 'written by the agent: inside.txt\n');
	assert.equal(fs.existsSync(path.join(project, 'inside.txt')), false, 'nothing was written to the project folder');
	assert.equal(git(project, 'status', '--porcelain').trim(), '', 'and the project has no changes');

	// 3. The Changes view follows the active chat: it lists the worktree's file.
	await page.click('[data-view=changes]');
	const changes = page.locator('#view-changes');
	await changes.locator('.ch-row', { hasText: 'inside.txt' }).waitFor({ timeout: 15000 });
	await page.click('[data-view=chat]');

	// 4. Undo restores inside the worktree too.
	await chat.locator('.undo-bar button', { hasText: 'Undo' }).click();
	for (let i = 0; i < 50 && fs.existsSync(path.join(worktree, 'inside.txt')); i++) { await new Promise(r => setTimeout(r, 100)); }
	assert.equal(fs.existsSync(path.join(worktree, 'inside.txt')), false, 'undo removed the file the run created, in the worktree');
	await runAgent('create kept.txt');
	assert.equal(fs.existsSync(path.join(worktree, 'kept.txt')), true);

	// 4b. A run started by a slash command is confined to the worktree as well.
	await chat.locator('#input').fill('/agent create slash.txt');
	await chat.locator('#input').press('Enter');
	for (let i = 0; i < 200 && !fs.existsSync(path.join(worktree, 'slash.txt')) && !fs.existsSync(path.join(project, 'slash.txt')); i++) { await new Promise(r => setTimeout(r, 100)); }
	assert.equal(fs.existsSync(path.join(project, 'slash.txt')), false, 'a slash-started run does not write to the project folder');
	assert.equal(fs.existsSync(path.join(worktree, 'slash.txt')), true);
	await chat.locator('#sendButton:not(.hidden)').waitFor({ timeout: 15000 });
	fs.rmSync(path.join(worktree, 'slash.txt'));

	// 5. The ordinary chat still works in the project folder, while the other tab has a worktree.
	await chat.locator('.chat-tab').first().click();
	await chat.locator('.chat-tab.active:not(:has(.tab-wt))').waitFor();
	await runAgent('create outside.txt');
	assert.equal(fs.readFileSync(path.join(project, 'outside.txt'), 'utf8'), 'written by the agent: outside.txt\n');
	assert.equal(fs.existsSync(path.join(worktree, 'outside.txt')), false);

	// 5b. The Changes view docked beside the chat: a Discard asked for one chat's folder is dropped
	// when another chat comes to the front, and neither folder loses anything.
	await page.click('[data-view=changes]');
	await changes.getByRole('button', { name: 'Dock beside chat' }).click();
	await chat.locator('.chat-tab:has(.tab-wt)').click();
	const kept = changes.locator('.ch-row', { hasText: 'kept.txt' });
	await kept.waitFor({ timeout: 10000 });
	await kept.click();
	await changes.locator('.ch-pane-head').getByRole('button', { name: 'Discard' }).click();
	await changes.locator('.ch-confirm').waitFor();
	await chat.locator('.chat-tab').first().click();
	await changes.locator('.ch-confirm').waitFor({ state: 'detached', timeout: 10000 });
	await changes.locator('.ch-row', { hasText: 'outside.txt' }).waitFor({ timeout: 10000 });
	assert.equal(await kept.count(), 0, 'the list is the project\'s now');
	assert.ok(fs.existsSync(path.join(worktree, 'kept.txt')) && fs.existsSync(path.join(project, 'outside.txt')));
	// The same click a moment too early (the view still shows the old folder) is refused by the host.
	const refused = await page.evaluate(folder => window.stormcoder.command('git.discard', { folder }, ['outside.txt', 'kept.txt']), worktree);
	assert.deepEqual([refused.ok, refused.kind], [false, 'moved']);
	assert.ok(fs.existsSync(path.join(worktree, 'kept.txt')) && fs.existsSync(path.join(project, 'outside.txt')));
	// A comment on a line goes into the message box, with the file and line, and is not sent.
	await changes.locator('.ch-row', { hasText: 'outside.txt' }).click();
	await changes.locator('.ch-ln', { hasText: 'written by the agent' }).locator('i').last().click();
	await changes.getByRole('textbox', { name: 'Comment on outside.txt line 1' }).fill('Say who wrote it');
	await changes.getByRole('button', { name: 'Add comment' }).click();
	await changes.locator('.ch-comment', { hasText: 'Say who wrote it' }).waitFor();
	await changes.getByRole('button', { name: 'Add to message' }).click();
	await page.waitForFunction(() => /outside\.txt:1: Say who wrote it/.test(document.querySelector('#view-chat').contentDocument.querySelector('#input').value), undefined, { timeout: 5000 });
	assert.equal(await changes.locator('.ch-comment').count(), 0);
	await chat.locator('#input').fill('');
	// "This run" hides what the run did not touch.
	fs.writeFileSync(path.join(project, 'by-hand.txt'), 'x\n');
	await page.evaluate(() => window.StormChanges.refresh());
	await changes.locator('.ch-row', { hasText: 'by-hand.txt' }).waitFor({ timeout: 10000 });
	await changes.getByRole('button', { name: 'This run' }).click();
	assert.equal(await changes.locator('.ch-row', { hasText: 'by-hand.txt' }).count(), 0);
	assert.equal(await changes.locator('.ch-row', { hasText: 'outside.txt' }).count(), 1);
	fs.rmSync(path.join(project, 'by-hand.txt'));

	// 5c. A worktree chat's commits are merged into the project from the view, after a question.
	await chat.locator('body').evaluate(() => { window.dispatchEvent(new CustomEvent('stormcoder-new-worktree-chat')); });
	await chat.locator('.chat-tab:has(.tab-wt)').nth(1).waitFor({ timeout: 15000 });
	const merging = worktreeDirs().find(d => d !== worktree);
	fs.writeFileSync(path.join(merging, 'merged.txt'), 'from the chat\n');
	await page.evaluate(() => window.StormChanges.refresh());
	await changes.locator('.ch-row', { hasText: 'merged.txt' }).waitFor({ timeout: 10000 });
	await changes.getByRole('button', { name: 'Merge into project' }).click();
	await changes.getByText('Commit this chat\'s changes first').waitFor({ timeout: 10000 });
	git(merging, 'add', '-A');
	git(merging, 'commit', '-q', '-m', 'work to merge');
	await page.evaluate(() => window.StormChanges.refresh());
	await changes.getByText('Working tree clean').waitFor({ timeout: 10000 });
	await changes.getByRole('button', { name: 'Merge into project' }).click();
	await changes.locator('.ch-confirm', { hasText: 'work to merge' }).waitFor({ timeout: 10000 });
	assert.equal(fs.existsSync(path.join(project, 'merged.txt')), false, 'nothing is merged before the answer');
	await changes.locator('.ch-confirm').getByRole('button', { name: 'Merge', exact: true }).click();
	await changes.getByText('Merged 1 commit into main').waitFor({ timeout: 15000 });
	assert.equal(fs.readFileSync(path.join(project, 'merged.txt'), 'utf8'), 'from the chat\n');
	await chat.locator('.chat-tab.active .tab-close').click();
	for (let i = 0; i < 80 && fs.existsSync(merging); i++) { await new Promise(r => setTimeout(r, 100)); }
	await chat.locator('.chat-tab').first().click();
	// 5d. A conflict can be finished in the view: one side is taken after a question, then committed.
	await changes.locator('.ch-row', { hasText: 'outside.txt' }).waitFor({ timeout: 10000 });
	git(project, 'checkout', '-q', '-b', 'side');
	fs.writeFileSync(path.join(project, 'README.md'), 'side\n');
	git(project, 'commit', '-q', '-am', 'side');
	git(project, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(project, 'README.md'), 'main\n');
	git(project, 'commit', '-q', '-am', 'main');
	try { git(project, 'merge', 'side'); } catch { /* the conflict is the point */ }
	await page.evaluate(() => window.StormChanges.refresh());
	await changes.locator('.ch-row', { hasText: 'README.md' }).click();
	await changes.locator('.ch-t', { hasText: 'side' }).waitFor({ timeout: 10000 });
	await changes.getByRole('button', { name: 'Mark resolved' }).click();
	await changes.getByText('Conflict markers are still in this file').waitFor({ timeout: 10000 });
	await changes.getByRole('button', { name: 'Cancel' }).click();
	await changes.getByRole('button', { name: 'Use incoming' }).click();
	assert.match(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), /<<<<<<</, 'nothing changes before the answer');
	await changes.locator('.ch-confirm').getByRole('button', { name: 'Use incoming' }).click();
	await changes.getByText('Commit to finish the merge.').waitFor({ timeout: 10000 });
	assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'side\n');
	await changes.getByRole('button', { name: /^Commit/ }).click();
	await changes.getByText('Committed', { exact: false }).waitFor({ timeout: 15000 });
	assert.equal(git(project, 'log', '-1', '--format=%s').trim(), "Merge branch 'side'", 'with the message git prepared');
	await changes.getByRole('button', { name: 'Undock' }).click();
	await page.click('[data-view=chat]');

	// 6. Closing the worktree chat while it has uncommitted work asks first; cancelling keeps
	// the chat, and confirming keeps the folder.
	const wtTab = chat.locator('.chat-tab:has(.tab-wt)');
	await wtTab.locator('.tab-close').click();
	const dialog = page.locator('#dialog:not(.hidden), .dialog:not(.hidden)').first();
	await page.getByText('uncommitted changes').waitFor({ timeout: 10000 });
	await page.keyboard.press('Escape');
	await new Promise(r => setTimeout(r, 300));
	assert.equal(await wtTab.count(), 1, 'cancelling leaves the chat open');
	await wtTab.locator('.tab-close').click();
	await page.getByRole('button', { name: 'Close and Keep the Folder' }).click();
	await chat.locator('.chat-tab:has(.tab-wt)').waitFor({ state: 'detached', timeout: 10000 });
	assert.equal(fs.existsSync(path.join(worktree, 'kept.txt')), true, 'uncommitted work is still on disk');
	void dialog;

	// 7. A worktree with nothing uncommitted is removed on close; its branch stays.
	await chat.locator('body').evaluate(() => { window.dispatchEvent(new CustomEvent('stormcoder-new-worktree-chat')); });
	await chat.locator('.chat-tab.active .tab-wt').waitFor({ timeout: 15000 });
	const second = worktreeDirs().find(d => d !== worktree);
	assert.ok(second, 'a second worktree was created');
	const branch = git(second, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
	await chat.locator('.chat-tab.active .tab-close').click();
	for (let i = 0; i < 80 && fs.existsSync(second); i++) { await new Promise(r => setTimeout(r, 100)); }
	assert.equal(fs.existsSync(second), false, 'a clean worktree folder is removed');
	assert.match(git(project, 'branch', '--list', branch), new RegExp(branch.replace('/', '\\/')), 'its branch is kept');

	// 8. /compare: one prompt to two models. Each gets a worktree chat of its own, titled with
	// the model, and each agent writes into its own worktree and not the project.
	const before = new Set(worktreeDirs());
	await chat.locator('.chat-tab').first().click();
	await chat.locator('.seg-btn[data-value=agent]').click();
	await chat.locator('#input').fill('/compare create cmp.txt');
	await chat.locator('#input').press('Enter');
	await page.locator('#palette:not(.hidden) #paletteList li').first().waitFor({ timeout: 10000 });
	for (const model of ['mock-model', 'glm-4.6']) {
		await page.locator('#paletteList li', { hasText: model }).first().click();
	}
	await page.locator('#paletteInput').press('Enter');
	await chat.locator('.chat-tab:has(.tab-wt)').nth(1).waitFor({ timeout: 20000 });
	assert.deepEqual((await chat.locator('.chat-tab:has(.tab-wt) .tab-title').allInnerTexts()).map(t => t.trim()).sort(), ['glm-4.6', 'mock-model']);
	const fresh = () => worktreeDirs().filter(d => !before.has(d));
	for (let i = 0; i < 200 && fresh().filter(d => fs.existsSync(path.join(d, 'cmp.txt'))).length < 2; i++) { await new Promise(r => setTimeout(r, 100)); }
	assert.equal(fresh().length, 2, 'two worktrees were created');
	for (const dir of fresh()) {
		assert.equal(fs.readFileSync(path.join(dir, 'cmp.txt'), 'utf8'), 'written by the agent: cmp.txt\n');
	}
	assert.equal(fs.existsSync(path.join(project, 'cmp.txt')), false, 'neither run wrote to the project folder');
	const models = mock.seen.filter(r => String(r.messages?.at(-1)?.content).includes('create cmp.txt') || r.messages?.some(m => String(m.content).includes('create cmp.txt'))).map(r => r.model);
	assert.ok(models.includes('mock-model') && models.includes('glm-4.6'), 'each chat asked its own model');
	// The asking chat itself ran nothing.
	await chat.getByText('each in its own worktree chat').waitFor();

	// 9. A project opened as a subfolder of its repository. A worktree chat closed with work in it and
	// reopened from History goes on in the same subfolder of its worktree, also when git took the
	// empty subfolder away; when the whole folder is gone it says so on opening and on sending.
	const app = path.join(repo, 'app');
	const sub = await startHost({ mockPort: mock.port, env: { MJ_FOLDER: app } });
	try {
		const p2 = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		await p2.goto(sub.url);
		const c2 = p2.frameLocator('#view-chat');
		await c2.locator('.chat-tab').first().waitFor();
		const run2 = async goal => {
			await c2.locator('.seg-btn[data-value=agent]').click();
			await c2.locator('#input').fill(goal);
			await c2.locator('#input').press('Enter');
		};
		const file = name => path.join(checkout, 'app', name);
		const appears = async name => { for (let i = 0; i < 150 && !fs.existsSync(file(name)); i++) { await new Promise(r => setTimeout(r, 100)); } assert.ok(fs.existsSync(file(name)), name + ' is in the worktree\'s subfolder'); await c2.locator('#sendButton:not(.hidden)').waitFor({ timeout: 15000 }); };
		const reopen = async () => {
			await c2.locator('.chat-tab:has(.tab-wt) .tab-close').click();
			const keep = p2.getByRole('button', { name: 'Close and Keep the Folder' });
			if (fs.existsSync(checkout)) { await keep.click({ timeout: 10000 }); }
			await c2.locator('.chat-tab:has(.tab-wt)').waitFor({ state: 'detached', timeout: 10000 });
			await p2.click('.rail-btn[data-view=history]');
			await c2.locator('#historyPanel .history-info').first().click();
			await c2.locator('.chat-tab.active .tab-wt').waitFor({ timeout: 10000 });
		};
		await c2.locator('body').evaluate(() => { window.dispatchEvent(new CustomEvent('stormcoder-new-worktree-chat')); });
		await c2.locator('.chat-tab.active .tab-wt').waitFor({ timeout: 15000 });
		const home = path.join(sub.data, 'worktrees');
		const key = fs.readdirSync(home)[0];
		const checkout = path.join(home, key, fs.readdirSync(path.join(home, key))[0]);
		await run2('create one.txt');
		await appears('one.txt');
		await reopen();
		await run2('create two.txt');
		await appears('two.txt');
		remove(path.join(checkout, 'app'));
		await run2('create three.txt');
		await appears('three.txt');
		assert.deepEqual(fs.readdirSync(app).filter(n => n.endsWith('.txt')), ['main.txt'], 'nothing was written in the project');
		remove(checkout);
		await reopen();
		await c2.getByText(/worktree folder is gone\. What was committed there is on branch stormcoder\//).first().waitFor({ timeout: 10000 });
		await run2('create four.txt');
		await c2.locator('.message.error', { hasText: 'worktree folder is gone' }).waitFor({ timeout: 10000 });
		assert.equal(await c2.locator('#input').inputValue(), 'create four.txt', 'what was typed is given back');
		assert.equal(fs.existsSync(path.join(app, 'four.txt')), false);
	} finally {
		await sub.stop();
		remove(repo);
	}

	assert.deepEqual(errors, [], 'no uncaught page errors');
	console.log('worktree-e2e: ok');
} catch (err) {
	failed = true;
	console.error('worktree-e2e: FAILED\n', err);
	try { await (await browser.contexts()[0].pages())[0].screenshot({ path: path.join(os.tmpdir(), 'worktree-e2e-fail.png') }); console.error('screenshot: ' + path.join(os.tmpdir(), 'worktree-e2e-fail.png')); } catch { /* best effort */ }
	console.error(host.log().slice(-3000));
} finally {
	await browser.close();
	host.stop();
	mock.close();
}
process.exit(failed ? 1 : 0);
