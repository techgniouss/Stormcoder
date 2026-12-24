/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MenuItemConstructorOptions, nativeTheme, net, Notification, powerSaveBlocker, protocol, safeStorage, screen, session, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tty from 'tty';
import { pathToFileURL } from 'url';
import { AttentionKind, attentionText } from '../host/attention';
import { Controller } from '../host/controller';
import { MISSING_PAGE, PAGE_HEADERS } from '../host/pages';
import { adoptLoginShellPath } from '../host/loginPath';
import { StopReason, stopQuestion } from '../host/runs';
import { ASSET_ORIGIN } from '../host/vscode';
import { allowsMicrophone } from '../src/voice/transcribe';
import { readJsonFile, writeJsonFile } from '../host/env';
import { createSecretCodec, keychainAvailable } from './secrets';
import { prepareViewHtml } from './viewHtml';
import { folderArgument } from './launchArgs';
import { buildMenu } from './menu';
import { createNetFetch } from './netFetch';
import { captureWindowState, MIN_HEIGHT, MIN_WIDTH, Placement, restoreWindowState, WindowState } from './windowState';
import { openLocalFile } from './openFile';
import { UpdateService, UpdaterBackend } from '../host/updater';
import * as extension from '../src/extension';

/** Set once the app is on its way out, so the quit guard below does not hold up an update restart. */
let closing = false;

/** Keeps the app current from its GitHub releases; see `host/updater.ts`. */
const updates = new UpdateService({
	// electron-updater is CommonJS: depending on the bundler, `autoUpdater` sits on the namespace or on `default`.
	backend: async () => {
		const mod: any = await import('electron-updater');
		const updater = mod.default?.autoUpdater ?? mod.autoUpdater;
		if (!updater) { throw new Error('electron-updater did not expose autoUpdater.'); }
		return updater as UpdaterBackend;
	},
	version: app.getVersion(),
	// Only an installed build can replace itself, and on Linux only an AppImage (a .deb is the package manager's).
	canSelfUpdate: app.isPackaged && (process.platform !== 'linux' || !!process.env.APPIMAGE),
	repo: 'techgniouss/Stormcoder',
	beforeInstall: async () => { closing = true; await shutdownWithin(SHUTDOWN_MS); },
	// The app is staying after all: give the window its engine back.
	installFailed: () => { closing = false; return controller.start(); },
	log: (level, message) => logMain(level, message),
});

const SCHEME = 'stormcoder';
/** Longest the engine may take to wind down before the app leaves anyway. */
const SHUTDOWN_MS = 8000;

/** Runs `controller.shutdown()` but never waits longer than `ms`; a hung shutdown must not keep the app alive. */
async function shutdownWithin(ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			controller.shutdown().catch(err => logMain('error', 'shutdown failed', err instanceof Error ? err : String(err))),
			new Promise<void>(resolve => { timer = setTimeout(() => { logMain('warn', `shutdown did not finish in ${ms} ms`); resolve(); }, ms); }),
		]);
	} finally {
		if (timer) { clearTimeout(timer); }
	}
}

/** Set while the question before leaving is open, so a second click on the close button asks nothing more. */
let leaving = false;
/** The app was started again while this instance was on its way out. */
let startAgain = false;

/**
 * Leaves the app: asks first when chats are still running, then stops the engine and quits.
 * `beforeQuit` runs once it is settled that the app goes.
 */
async function leave(reason: StopReason, beforeQuit?: () => void): Promise<void> {
	if (leaving || closing) {
		return;
	}
	leaving = true;
	try {
		if (controller && !await controller.mayStopRuns(reason)) {
			return;
		}
	} finally {
		leaving = false;
	}
	closing = true;
	// Stopping MCP servers and saving can take a moment; the window need not stand there meanwhile.
	window?.hide();
	if (controller) {
		await shutdownWithin(SHUTDOWN_MS);
	}
	if (beforeQuit) {
		beforeQuit();
	} else if (startAgain) {
		relaunch();
	}
	setTimeout(() => app.exit(0), 3000).unref();
	app.quit();
}

/** Has a fresh instance start as this one goes. */
function relaunch(): void {
	// The new instance starts while this one is still shutting down; without releasing the lock
	// it would find the app already running and quit at once.
	app.releaseSingleInstanceLock();
	// Inside an AppImage the running binary lives in a mount that disappears when this process exits.
	app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) } : undefined);
}

/**
 * An app opened from the Dock or a desktop menu has the bare system PATH; from a terminal it
 * has the user's already.
 */
async function adoptUserPath(): Promise<void> {
	if (process.platform === 'win32' || tty.isatty(0)) {
		return;
	}
	try {
		if (!await adoptLoginShellPath(process.env.SHELL || os.userInfo().shell || undefined)) {
			logMain('warn', 'the login shell gave no PATH; keeping the one the app was started with');
		}
	} catch (err) {
		logMain('warn', 'the login shell could not be asked for its PATH', err instanceof Error ? err : String(err));
	}
}

const ASSET_SCHEME = 'stormcoder-asset';
const APP_NAME = 'Stormcoder';

protocol.registerSchemesAsPrivileged([
	{ scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const appRoot = path.join(app.getAppPath(), 'dist');
const userDataDir = app.getPath('userData');
const windowFile = path.join(userDataDir, 'window.json');

let window: BrowserWindow | undefined;
/** Undefined until start-up has got as far as creating it. */
let controller: Controller;
/** Brings the native menu's list of recent projects up to date. */
let refreshMenu = (): void => undefined;

/** How long the keychain may take before the user is told what the app is waiting for. */
const KEYCHAIN_PATIENCE_MS = 10_000;

/**
 * Whether the OS keychain can be used. A keychain that waits for the user (locked, or asking
 * for permission behind another window) would otherwise look like an app that does not start.
 * Falling back to the file key instead is no answer: the keys saved so far would read as lost.
 */
async function probeKeychain(): Promise<boolean> {
	const done = new AbortController();
	const timer = setTimeout(() => {
		void dialog.showMessageBox({
			type: 'info', title: APP_NAME, message: 'Waiting for the system keychain.',
			detail: 'Stormcoder keeps your sign-ins there. Unlock it, or answer its question, to go on.',
			buttons: ['Keep Waiting', 'Quit'], defaultId: 0, cancelId: 0, noLink: true, signal: done.signal,
		}).then(r => { if (r.response === 1 && !done.signal.aborted) { app.exit(0); } });
	}, KEYCHAIN_PATIENCE_MS);
	try {
		return await keychainAvailable(safeStorage);
	} catch (err) {
		logMain('error', 'the keychain could not be used', err instanceof Error ? err : String(err));
		return false;
	} finally {
		clearTimeout(timer);
		done.abort();
	}
}

/** Appends to `logs/main.log`, trimming it when it grows past 2 MB so it never fills a disk. */
function logMain(level: string, ...parts: unknown[]): void {
	try {
		const file = path.join(userDataDir, 'logs', 'main.log');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		if (fs.existsSync(file) && fs.statSync(file).size > 2_000_000) {
			fs.renameSync(file, file + '.old');
		}
		const text = parts.map(p => p instanceof Error ? (p.stack ?? p.message) : typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
		fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${text}\n`);
	} catch {
		// logging must never take the app down
	}
}

for (const level of ['log', 'warn', 'error'] as const) {
	const original = console[level].bind(console);
	console[level] = (...args: unknown[]) => { original(...args); if (level !== 'log') { logMain(level, ...args); } };
}
process.on('uncaughtException', err => { logMain('fatal', err); });
process.on('unhandledRejection', reason => { logMain('error', 'unhandled rejection', reason instanceof Error ? reason : String(reason)); });

function registerAssetProtocol(): void {
	const allowedTop = new Set(['media', 'shell', 'skills', 'relay-pwa']);
	protocol.handle(ASSET_SCHEME, request => {
		const url = new URL(request.url);
		let rel: string;
		try {
			rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
		} catch {
			return new Response('Bad request', { status: 400 });
		}
		const parts = rel.split('/');
		if (parts[0] === 'view') {
			return new Response(controller.getViewHtml(parts[1]) ?? '<!doctype html><title>Starting</title>', {
				headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
			});
		}
		if (parts[0] === 'page') {
			// A page the agent wrote: served sealed (no origin, no network). See host/pages.ts.
			return controller.getPageHtml(parts[1] ?? '').then(html => new Response(html ?? MISSING_PAGE, { status: html === undefined ? 404 : 200, headers: PAGE_HEADERS }));
		}
		if (!allowedTop.has(parts[0])) {
			return new Response('Not found', { status: 404 });
		}
		const file = path.resolve(appRoot, rel);
		if (!file.startsWith(appRoot + path.sep)) {
			return new Response('Forbidden', { status: 403 });
		}
		return net.fetch(pathToFileURL(file).toString());
	});
}

/** Header colours per theme; the grounds match `--ground` in shell/tokens.css. */
const CHROME = {
	dark: { color: '#111114', symbolColor: '#a4a4ae', height: 48 },
	light: { color: '#f3f3f6', symbolColor: '#55555f', height: 48 },
} as const;

/** Zooms the page and resizes the system's button strip with it, so the buttons stay centred in the header. */
function setZoom(level: number): void {
	if (!window || window.isDestroyed()) {
		return;
	}
	window.webContents.setZoomLevel(Math.max(-3, Math.min(5, level)));
	try { window.setTitleBarOverlay({ height: Math.round(CHROME.dark.height * window.webContents.getZoomFactor()) }); } catch { /* overlay not available */ }
}

/** The theme to open with: the one last shown, else the system's. */
function savedTheme(raw: unknown): 'light' | 'dark' {
	const t = (raw as { theme?: unknown } | undefined)?.theme;
	return t === 'light' || t === 'dark' ? t : nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/** Where the window was opened; see {@link captureWindowState}. */
let placed: Placement | undefined;

/** Remembers where the window is. Also called as it moves, so a crash does not lose it. */
function saveWindowState(): void {
	if (!window || window.isDestroyed()) {
		return;
	}
	try {
		writeJsonFile(windowFile, captureWindowState(window, readJsonFile<WindowState | undefined>(windowFile, undefined), placed));
	} catch (err) {
		logMain('warn', 'the window position could not be saved', err instanceof Error ? err : String(err));
	}
}

let renderCrashes: number[] = [];

/**
 * Shows a desktop notification and flashes the taskbar when a chat needs the user and the
 * window is not in front. The text is fixed per kind (see `attentionText`); clicking it brings
 * the window forward on the chat that raised it. This is the main-process `Notification`, which needs no
 * page permission: the page itself is still refused every permission request.
 */
function showAttention(kind: AttentionKind, sessionId: string | undefined): void {
	if (window && !window.isDestroyed()) {
		if (window.isFocused()) {
			return;
		}
		window.flashFrame(true);
	}
	if (!Notification.isSupported()) {
		return;
	}
	const note = new Notification({ title: APP_NAME, body: attentionText(kind) });
	// Held on to, or it is collected as garbage and no longer hears the click. That can come long
	// after the note left the screen, from the system's list of past ones, so the last few are kept.
	recentNotes.push(note);
	recentNotes.splice(0, recentNotes.length - 20);
	note.on('click', () => {
		showWindow();
		window?.webContents.send('app:navigate', { view: 'chat' });
		controller.openChat(sessionId);
	});
	note.show();
}

const recentNotes: Notification[] = [];

/** Brings the window to the front, making one if it was closed (macOS keeps running without). */
function showWindow(): void {
	if (!window || window.isDestroyed()) {
		// Before the engine exists there is nothing to show; the start-up code opens the window itself.
		if (controller) {
			createWindow();
		}
		return;
	}
	if (window.isMinimized()) {
		window.restore();
	}
	window.show();
	window.focus();
}

let awakeId: number | undefined;

/** Keeps the computer from sleeping, though not its screen from switching off, while chats are running. */
function keepAwake(on: boolean): void {
	if (on && awakeId === undefined) {
		awakeId = powerSaveBlocker.start('prevent-app-suspension');
	} else if (!on && awakeId !== undefined) {
		powerSaveBlocker.stop(awakeId);
		awakeId = undefined;
	}
}

function createWindow(): void {
	const saved = readJsonFile<unknown>(windowFile, undefined);
	const b = restoreWindowState(saved, screen.getAllDisplays().map(d => d.workArea));
	const chrome = CHROME[savedTheme(saved)];
	window = new BrowserWindow({
		width: b.width ?? 1280,
		height: b.height ?? 820,
		x: b.x,
		y: b.y,
		minWidth: MIN_WIDTH,
		minHeight: MIN_HEIGHT,
		backgroundColor: chrome.color,
		title: APP_NAME,
		autoHideMenuBar: true,
		// No native strip: the page's own header is the title bar and the system's window buttons sit
		// on it (colours follow the theme, see 'window:chrome'). macOS keeps its traffic lights.
		titleBarStyle: 'hidden',
		...(process.platform === 'darwin'
			? { trafficLightPosition: { x: 18, y: 16 } }
			: { titleBarOverlay: { ...chrome } }),
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			webSecurity: true,
		},
	});
	placed = { asked: { x: b.x, y: b.y, width: b.width ?? 1280, height: b.height ?? 820 }, got: window.getNormalBounds() };
	if (b.maximized) {
		window.maximize();
	}
	if (b.fullscreen) {
		window.setFullScreen(true);
	}
	// Nothing the page does may navigate the window away or open another one; links go to the browser.
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) {
			void shell.openExternal(url);
		}
		return { action: 'deny' };
	});
	window.webContents.on('will-navigate', e => e.preventDefault());
	// Frames too: the app's own frames never navigate away from its asset origin, and a page
	// the agent wrote must not be able to load an outside address (with whatever it carries in
	// the URL) by sending itself there.
	window.webContents.on('will-frame-navigate', e => {
		if (!e.url.startsWith(`${ASSET_SCHEME}://`)) {
			e.preventDefault();
		}
	});
	window.webContents.on('will-attach-webview', e => e.preventDefault());
	// Right-click in text fields and over selected text gets the usual Cut/Copy/Paste menu. Custom
	// menus (messages, code, tabs) call preventDefault in the page, which suppresses this event.
	window.webContents.on('context-menu', (_e, params) => {
		if (!params.isEditable && !params.selectionText) {
			return;
		}
		const items: MenuItemConstructorOptions[] = params.isEditable
			? [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }]
			: [{ role: 'copy' }, { role: 'selectAll' }];
		Menu.buildFromTemplate(items).popup({ window });
	});
	window.webContents.on('render-process-gone', (_e, details) => {
		logMain('fatal', 'renderer gone', details);
		if (details.reason !== 'clean-exit') {
			// A page that crashes on load would otherwise reload in a tight loop; give up after 3 in a minute.
			const now = Date.now();
			renderCrashes = renderCrashes.filter(t => now - t < 60_000);
			renderCrashes.push(now);
			if (renderCrashes.length <= 3) {
				window?.reload();
			} else {
				renderCrashes = [];
				void dialog.showMessageBox({
					type: 'error', title: APP_NAME, message: 'The window keeps crashing.',
					detail: 'Reload it to try once more. Chats that are running carry on meanwhile. The logs folder (Help menu) has details.',
					buttons: ['Reload', 'Quit'], defaultId: 0, cancelId: 0, noLink: true,
				}).then(r => { if (r.response === 1) { void leave('quit'); } else { window?.reload(); } });
			}
		}
	});
	let saveTimer: NodeJS.Timeout | undefined;
	const saveSoon = () => {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(saveWindowState, 500);
	};
	window.on('resize', saveSoon);
	window.on('move', saveSoon);
	window.on('close', e => {
		clearTimeout(saveTimer);
		saveWindowState();
		// On macOS the app, and every run, goes on without a window. Elsewhere closing it is quitting.
		if (!closing && process.platform !== 'darwin') {
			e.preventDefault();
			void leave('quit');
		}
	});
	// Windows is shutting down or signing out: there is no time to ask, only to stop and save.
	window.on('session-end', () => {
		closing = true;
		saveWindowState();
		controller?.shutdownNow();
	});
	// Stops the taskbar flash a notification started once the user is back.
	window.on('focus', () => window?.flashFrame(false));
	window.on('closed', () => { window = undefined; controller.rendererGone(); });
	// Only the shell page itself: iframe navigations (the chat and settings views) also fire
	// `did-start-loading`, and treating those as a reload would strand every queued message.
	window.webContents.on('did-start-navigation', details => {
		if (details.isMainFrame && !details.isSameDocument) {
			controller.rendererGone();
		}
	});
	void window.loadURL(`${ASSET_SCHEME}://app/shell/index.html`);
}

/** A folder to open that arrived (macOS `open-file`, a second launch) before the engine finished starting. */
let pendingFolder: string | undefined;

/** Opens a folder handed over from outside the app. The trust question comes up as for any other. */
function handleFolder(folder: string): void {
	if (!engineStarted) {
		pendingFolder = folder;
		return;
	}
	showWindow();
	void controller.openFolder(folder);
}

/** Links that arrived (macOS `open-url`, a second launch) before the engine finished starting. */
const pendingLinks: string[] = [];
let engineStarted = false;

function handleDeepLink(url: string): void {
	if (url.startsWith(`${SCHEME}://`)) {
		if (!engineStarted) {
			pendingLinks.push(url);
			return;
		}
		controller.deliverDeepLink(url);
		showWindow();
	}
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	// Started now, so it is usually done by the time the engine needs it.
	const pathReady = adoptUserPath();
	app.on('second-instance', (_e, argv, cwd) => {
		if (closing) {
			startAgain = true;
			return;
		}
		const link = argv.find(a => a.startsWith(`${SCHEME}://`));
		if (link) {
			handleDeepLink(link);
		}
		const folder = folderArgument(argv, cwd, app.getAppPath());
		if (folder) {
			handleFolder(folder);
		}
		showWindow();
	});
	app.on('open-url', (e, url) => { e.preventDefault(); handleDeepLink(url); });
	app.on('open-file', (e, file) => {
		if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
			e.preventDefault();
			handleFolder(file);
		}
	});
	app.setName(APP_NAME);
	if (process.defaultApp && process.argv[1]) {
		app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])]);
	} else {
		app.setAsDefaultProtocolClient(SCHEME);
	}

	void app.whenReady().then(async () => {
		// Windows files notifications under this id; without it they show no app name or do not show at all.
		if (process.platform === 'win32') {
			app.setAppUserModelId('dev.stormcoder.app');
		}
		// Second wall behind the page policy (host/pages.ts): a request made from inside a page
		// the agent wrote, and any frame load that is not the app's own, is cancelled before it
		// leaves the machine. The app's frames only ever load the asset scheme.
		session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
			const from = details.frame?.url ?? '';
			callback({ cancel: details.resourceType === 'subFrame' || from.startsWith(`${ASSET_SCHEME}://app/page/`) });
		});
		// Every permission is refused, with one exception: the microphone, for the chat view only,
		// audio only, and only while voice input is switched on in settings (off by default).
		// `allowsMicrophone` holds the rule; a page the agent wrote and the camera never qualify.
		session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
			const media = details as { requestingUrl?: string; mediaTypes?: string[] };
			callback(allowsMicrophone({ permission, url: media.requestingUrl, mediaTypes: media.mediaTypes, voiceOn: controller.voiceEnabled(), assetOrigin: ASSET_ORIGIN }));
		});
		session.defaultSession.setPermissionCheckHandler((_wc, permission, _origin, details) => {
			const media = details as { requestingUrl?: string; mediaType?: string };
			return allowsMicrophone({ permission, url: media.requestingUrl, mediaTypes: media.mediaType ? [media.mediaType] : [], voiceOn: controller.voiceEnabled(), assetOrigin: ASSET_ORIGIN });
		});
		const useKeychain = await probeKeychain();
		controller = new Controller({
			appRoot,
			userDataDir,
			uriScheme: SCHEME,
			appVersion: app.getVersion(),
			platform: process.platform,
			secureStorage: useKeychain,
			codec: createSecretCodec({ userDataDir, safeStorage, useKeychain, log: (level, ...parts) => logMain(level, ...parts) }),
			send: (channel, payload) => {
				if (channel === 'app:state') { refreshMenu(); }
				if (window && !window.isDestroyed()) { window.webContents.send(channel, payload); }
			},
			// A session of its own: the engine's requests share no cookies or cache with the window.
			fetch: createNetFetch(net, () => session.fromPartition('stormcoder-engine', { cache: false })),
			openExternal: async url => { await shell.openExternal(url); return true; },
			openFile: openLocalFile,
			readClipboard: async () => clipboard.readText(),
			writeClipboard: async text => clipboard.writeText(text),
			trashItem: file => shell.trashItem(file),
			pickFolder: async () => {
				const r = await dialog.showOpenDialog(window as BrowserWindow, { title: 'Open Project Folder', properties: ['openDirectory', 'createDirectory'] });
				return r.canceled ? undefined : r.filePaths[0];
			},
			pickFiles: async o => {
				const properties: Array<'openFile' | 'openDirectory' | 'multiSelections'> = [];
				if (o.files) { properties.push('openFile'); }
				if (o.folders) { properties.push('openDirectory'); }
				if (o.many) { properties.push('multiSelections'); }
				const r = await dialog.showOpenDialog(window as BrowserWindow, { title: o.title, defaultPath: o.defaultPath, properties });
				return r.canceled ? undefined : r.filePaths;
			},
			confirmTrust: async folder => {
				const r = await dialog.showMessageBox(window as BrowserWindow, {
					type: 'question',
					title: 'Trust this folder?',
					message: `Do you trust the authors of ${path.basename(folder)}?`,
					detail: 'In a trusted folder the agent can write files and run commands, and project MCP servers can start. Open it read-only to browse and ask questions without those powers.',
					buttons: ['Trust Folder', 'Open Read-Only', 'Cancel'],
					defaultId: 0,
					cancelId: 2,
				});
				return r.response === 0 ? 'trust' : r.response === 1 ? 'readonly' : 'cancel';
			},
			confirmStop: async (running, reason) => {
				const q = stopQuestion(running, reason);
				const options: Electron.MessageBoxOptions = { type: 'question', title: APP_NAME, message: q.message, detail: q.detail, buttons: [q.confirm, 'Keep Running'], defaultId: 1, cancelId: 1, noLink: true };
				const r = await (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
				return r.response === 0;
			},
			keepAwake,
			showFatal: (title, detail) => dialog.showErrorBox(title, detail),
			attention: showAttention,
			updates,
			appCommand: id => {
				switch (id) {
					case 'app.openLogs': return void shell.openPath(path.join(userDataDir, 'logs'));
					case 'app.openGitHub': return void shell.openExternal('https://github.com/techgniouss/Stormcoder');
					case 'app.zoomIn': return setZoom((window?.webContents.getZoomLevel() ?? 0) + 0.5);
					case 'app.zoomOut': return setZoom((window?.webContents.getZoomLevel() ?? 0) - 0.5);
					case 'app.zoomReset': return setZoom(0);
					case 'app.quit': return app.quit();
					case 'app.relaunch': return leave('restart', relaunch);
					default: return undefined;
				}
			},
		}, extension, prepareViewHtml);

		/** Only the app's own pages may call the main process; a frame showing anything else is ignored. */
		const trusted = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean => (e.senderFrame?.url ?? '').startsWith(`${ASSET_SCHEME}://app/shell/`);
		ipcMain.on('renderer:ready', e => { if (trusted(e)) { controller.rendererIsReady(); } });
		// The window buttons take the page's header colour; only the two theme names are accepted.
		ipcMain.on('window:chrome', (e, theme: unknown) => {
			if (!trusted(e)) { return; }
			if (!window || window.isDestroyed()) { return; }
			const name = theme === 'light' ? 'light' : 'dark';
			try { window.setTitleBarOverlay({ ...CHROME[name], height: Math.round(CHROME[name].height * window.webContents.getZoomFactor()) }); } catch { /* overlay not available */ }
			const prior = readJsonFile<Record<string, unknown> | undefined>(windowFile, undefined);
			if (prior?.theme !== name) { writeJsonFile(windowFile, { ...prior, theme: name }); }
		});
		ipcMain.on('view:message', (e, view, message) => { if (trusted(e)) { void controller.handleCall('sendToView', [view, message]); } });
		// A folder the user dropped on the window (see preload.ts).
		ipcMain.on('folder:open', (e, folder: unknown) => { if (trusted(e) && typeof folder === 'string' && path.isAbsolute(folder)) { handleFolder(folder); } });
		ipcMain.on('ui:response', (e, id, value) => { if (trusted(e)) { void controller.handleCall('respond', [id, value]); } });
		const refuse = (): never => { throw new Error('Not allowed from this frame.'); };
		ipcMain.handle('app:command', (e, id: string, ...args: unknown[]) => trusted(e) ? controller.handleCall('command', [id, ...args]) : refuse());
		ipcMain.handle('file:read', (e, file: string) => trusted(e) ? controller.handleCall('readFile', [file]) : refuse());
		ipcMain.handle('file:write', (e, file: string, text: string) => trusted(e) ? controller.handleCall('writeFile', [file, text]) : refuse());
		ipcMain.handle('dialog:open', (e, opts) => trusted(e) ? controller.handleCall('openDialog', [opts]) : refuse());

		registerAssetProtocol();
		const nav = (view: string) => window?.webContents.send('app:navigate', { view });
		const applyMenu = () => Menu.setApplicationMenu(buildMenu({
			openFolder: () => void controller.openFolder(),
			closeFolder: () => void controller.closeFolder(),
			command: id => void controller.handleCall('command', [id]),
			navigate: nav,
			palette: () => window?.webContents.send('app:palette', {}),
			getWindow: () => window,
			recent: () => controller.recentFolders(),
			openRecent: f => void controller.openFolder(f),
			checkForUpdates: () => void updates.check(true),
			openLogs: () => void shell.openPath(path.join(userDataDir, 'logs')),
			appName: APP_NAME,
		}));
		applyMenu();
		// The native menu is a snapshot, so a new one is made when the list of recent projects changes.
		let shownRecent = JSON.stringify(controller.recentFolders());
		refreshMenu = () => {
			const recent = JSON.stringify(controller.recentFolders());
			if (recent !== shownRecent) {
				shownRecent = recent;
				applyMenu();
			}
		};
		createWindow();
		await pathReady;
		await controller.launch(folderArgument(process.argv, process.cwd(), app.getAppPath()));
		engineStarted = true;
		if (pendingFolder) {
			handleFolder(pendingFolder);
			pendingFolder = undefined;
		}
		for (const queued of pendingLinks.splice(0)) {
			handleDeepLink(queued);
		}
		updates.start();
		const link = process.argv.find(a => a.startsWith(`${SCHEME}://`));
		if (link) {
			handleDeepLink(link);
		}
	}).catch(err => {
		// Without a window this process would hold the single-instance lock unseen, and every later
		// launch would hand over to it and do nothing.
		logMain('fatal', 'start-up failed', err instanceof Error ? err : String(err));
		dialog.showErrorBox('Stormcoder could not start', `${err instanceof Error ? err.message : String(err)}\n\nDetails are in ${path.join(userDataDir, 'logs', 'main.log')}`);
		app.exit(1);
	});

	app.on('window-all-closed', () => {
		if (process.platform !== 'darwin') {
			app.quit();
		}
	});
	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) {
			createWindow();
		}
	});
	app.on('before-quit', e => {
		if (closing) {
			return;
		}
		e.preventDefault();
		void leave('quit');
	});
}
