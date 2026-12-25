// Main script for test/browser.mjs's Electron fallback: a bare window with no app code, so the
// browser tests can run where Electron is installed (it always is, for this project) and a
// Chromium download is not. Each window gets its own storage, like a fresh browser context.
const { app, BrowserWindow, session } = require('electron');

app.on('window-all-closed', () => { /* the test closes the app */ });
let count = 0;
/** Opens a blank window of the given page size; called by the test through `app.evaluate`. */
globalThis.openTestWindow = async (width, height) => {
	const ses = session.fromPartition(`test-${++count}`);
	ses.setPermissionRequestHandler((_wc, _permission, done) => done(true));
	const win = new BrowserWindow({ width, height, useContentSize: true, show: true, webPreferences: { session: ses, sandbox: true, contextIsolation: true } });
	await win.loadURL('about:blank');
};
app.whenReady().then(() => { globalThis.testReady = true; });
