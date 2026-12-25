// Launches Chromium for the browser tests: Playwright's own install when present, then an
// installed Chrome or Edge, otherwise a
// chromium under PLAYWRIGHT_BROWSERS_PATH or /opt/pw-browsers (as in sandboxed environments), and
// last the project's own Electron (needs a display: xvfb-run on Linux). MJ_BROWSER=electron picks
// Electron first.
import { _electron as electron, chromium } from 'playwright-core';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

function findInstalled() {
	for (const base of [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers'].filter(Boolean)) {
		if (!fs.existsSync(base)) { continue; }
		for (const dir of fs.readdirSync(base).filter(d => d.startsWith('chromium-'))) {
			for (const sub of ['chrome-linux', 'chrome-linux64']) {
				const exe = path.join(base, dir, sub, 'chrome');
				if (fs.existsSync(exe)) { return exe; }
			}
		}
	}
	return undefined;
}

/**
 * The subset of Playwright's Browser the tests use, backed by bare Electron windows. Touch and
 * mobile emulation are not available there; CI runs the same tests in a real Chromium.
 */
async function launchElectron() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-electron-'));
	const app = await electron.launch({
		executablePath: createRequire(import.meta.url)('electron'),
		args: [path.join(import.meta.dirname, 'electron-browser.cjs'), '--no-sandbox', '--disable-gpu', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--user-data-dir=${profile}`],
	});
	while (!await app.evaluate(() => globalThis.testReady === true)) { await new Promise(r => setTimeout(r, 50)); }
	const newPage = async ({ viewport = { width: 1280, height: 800 } } = {}) => {
		const opened = app.waitForEvent('window');
		await app.evaluate((_electron, [w, h]) => globalThis.openTestWindow(w, h), [viewport.width, viewport.height]);
		const page = await opened;
		await page.waitForLoadState();
		return page;
	};
	const context = { pages: () => app.windows(), newPage };
	return {
		newPage,
		newContext: async options => {
			// `isMobile`/`hasTouch` are not emulated: the page gets the phone's size and a mouse.
			return { ...context, newPage: () => newPage(options), close: async () => { /* the windows close with the app */ } };
		},
		contexts: () => [context],
		close: async () => { await app.close(); fs.rmSync(profile, { recursive: true, force: true }); },
	};
}

export async function launchChromium() {
	if (process.env.MJ_BROWSER === 'electron') { return launchElectron(); }
	// A synthetic microphone that is granted without a prompt, for the voice input test.
	const args = ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
	try {
		return await chromium.launch({ args });
	} catch {
		// A developer machine without Playwright's download usually has Chrome or Edge installed.
		for (const channel of ['chrome', 'msedge']) {
			try {
				return await chromium.launch({ channel, args });
			} catch {
				// not installed; try the next one
			}
		}
		const executablePath = findInstalled();
		if (!executablePath) {
			try {
				return await launchElectron();
			} catch (err) {
				throw new Error('No Chromium found, and Electron did not start. Run: npx playwright-core install chromium', { cause: err });
			}
		}
		return chromium.launch({ executablePath, args });
	}
}
