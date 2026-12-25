// A person's update, on the installed app: chats, a key and settings made in the old version are
// all there in the new one. Usage: node test/update-from.mjs <old exe> <new exe> [folder with latest.yml and the installer]
// With the folder (Windows), the old app finds, downloads and installs the update by itself when it closes.
import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [oldExe, newExe, feedDir] = process.argv.slice(2).map(p => path.resolve(p));
const want = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
const auth = [], served = [];
const server = http.createServer((req, res) => {
	if (req.url.startsWith('/feed/') && feedDir) {
		// electron-builder writes the installer with spaces and names it with dashes in the feed, as GitHub does.
		const name = path.basename(decodeURIComponent(req.url.split('?')[0]));
		const file = path.join(feedDir, fs.readdirSync(feedDir).find(f => f.replace(/ /g, '-') === name) ?? name);
		served.push(path.basename(file));
		if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
		const size = fs.statSync(file).size;
		res.writeHead(200, { 'content-length': size });
		fs.createReadStream(file).pipe(res);
		return;
	}
	if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"mock-model"}]}'); return; }
	let body = '';
	req.on('data', d => { body += d; });
	req.on('end', () => {
		auth.push(req.headers.authorization);
		let said = '';
		try { const m = JSON.parse(body).messages.filter(x => x.role === 'user').at(-1).content; said = typeof m === 'string' ? m : m.map(x => x.text ?? '').join(' '); } catch { /* not a chat */ }
		const word = /\b(apple|banana|cherry)\b/.exec(said)?.[1] ?? 'plain';
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `Answer about ${word}.` }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
	});
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
const project = path.join(work, 'project');
fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'README.md'), '# demo\n');
// On Windows the app's real data folder is used, as for a person; elsewhere a temporary one.
const data = process.platform === 'win32' ? path.join(process.env.APPDATA, 'Stormcoder') : path.join(work, 'data');
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
	'stormcoder.defaultProvider': 'custom', 'stormcoder.custom.baseUrl': `${base}/v1`, 'stormcoder.custom.model': 'mock-model',
	'stormcoder.guardrails.approval': 'auto-edits', 'stormcoder.agent.maxIterations': 37,
}));
fs.writeFileSync(path.join(data, 'app-state.json'), JSON.stringify({ folder: project, recent: [project], trusted: [project] }));
if (feedDir) { fs.writeFileSync(path.join(path.dirname(oldExe), 'resources', 'app-update.yml'), `provider: generic\nurl: ${base}/feed/\nupdaterCacheDirName: stormcoder-updater\n`); }

const start = async exe => {
	const app = await electron.launch({ executablePath: exe, args: ['--no-sandbox', '--disable-gpu', ...(process.platform === 'win32' ? [] : [`--user-data-dir=${data}`])] });
	const page = await app.firstWindow();
	const errors = [];
	page.on('pageerror', e => errors.push(e.message));
	await page.waitForSelector('#rail');
	const chat = page.frameLocator('#view-chat');
	await chat.locator('#input').waitFor({ timeout: 30_000 });
	return { app, page, chat, errors, version: await app.evaluate(({ app: a }) => a.getVersion()) };
};
const ask = async (chat, word) => {
	await chat.locator('#input').fill(`Tell me about ${word}`);
	await chat.locator('#input').press('Enter');
	await chat.getByText(`Answer about ${word}.`).last().waitFor({ timeout: 30_000 });
};
let failed = false;
try {
	const old = await start(oldExe);
	console.log('old version', old.version);
	assert.notEqual(old.version, want);
	await old.page.locator('#projectName', { hasText: 'project' }).waitFor({ timeout: 15_000 });
	await old.page.waitForTimeout(1500);
	await old.page.click('[data-view=settings]');
	const card = old.page.frameLocator('#view-settings').locator('.provider-card').filter({ hasText: 'Custom (Local' });
	await card.locator('.key-input').fill('sk-kept-over-the-update');
	await card.locator('.save-key').click();
	await old.page.waitForTimeout(1500);
	await old.page.click('[data-view=chat]');
	await ask(old.chat, 'apple');
	await old.chat.locator('.tab-add').click();
	await ask(old.chat, 'banana');
	assert.equal(auth.at(-1), 'Bearer sk-kept-over-the-update', 'the old version uses the key');
	await old.page.waitForTimeout(1500);
	if (feedDir) {
		await old.page.locator('#updatePill').filter({ hasText: 'Restart to update' }).waitFor({ timeout: 180_000 });
		console.log('downloaded', served.join(', '));
	}
	await old.app.close();
	if (feedDir) {
		const versionOf = () => { try { return execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${newExe}').VersionInfo.ProductVersion`]).toString().trim(); } catch { return ''; } };
		const installers = () => execFileSync('tasklist').toString().split('\n').filter(l => /Stormcoder|installer|Un_/i.test(l)).map(l => l.trim());
		const until = Date.now() + 180_000;
		while (Date.now() < until && !(versionOf().startsWith(want) && !installers().length)) { await new Promise(r => setTimeout(r, 2000)); }
		console.log('installed', versionOf(), installers());
		assert.ok(versionOf().startsWith(want), 'the update installed itself when the app closed');
	}

	for (const round of ['first', 'second']) {
		const now = await start(newExe);
		console.log(round, 'start of', now.version);
		assert.equal(now.version, want);
		await now.page.locator('#projectName', { hasText: 'project' }).waitFor({ timeout: 15_000 });
		// Both chats are open as before, with what was said in them.
		await now.chat.locator('.chat-tab').nth(1).waitFor({ timeout: 15_000 });
		assert.equal(await now.chat.locator('.chat-tab').count(), 2, 'both chats are open');
		for (const [i, word] of ['apple', 'banana'].entries()) {
			await now.chat.locator('.chat-tab').nth(i).click();
			await now.chat.getByText(`Tell me about ${word}`).first().waitFor({ timeout: 15_000 });
			await now.chat.getByText(`Answer about ${word}.`).first().waitFor({ timeout: 15_000 });
		}
		// The key still opens, and an old chat goes on.
		await ask(now.chat, 'cherry');
		assert.equal(auth.at(-1), 'Bearer sk-kept-over-the-update', 'the key came along');
		const kept = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
		assert.equal(kept['stormcoder.agent.maxIterations'], 37);
		assert.equal(kept['stormcoder.guardrails.approval'], 'auto-edits');
		assert.deepEqual(now.errors, []);
		await now.page.waitForTimeout(1500);
		if (round === 'second') { await now.page.screenshot({ path: path.join(os.tmpdir(), 'update-after.png') }); }
		await now.app.close();
	}
	console.log(`update-from: ${old.version} to ${want} keeps chats, key, settings and project`);
} catch (e) {
	failed = true;
	console.error(e);
	try { console.error(fs.readFileSync(path.join(data, 'logs', 'main.log'), 'utf8').slice(-3000)); } catch { /* no log */ }
} finally {
	server.close(); server.closeAllConnections();
	process.exit(failed ? 1 : 0);
}
