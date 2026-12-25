/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, Menu, MenuItemConstructorOptions, shell } from 'electron';
import * as path from 'path';

export interface MenuActions {
	openFolder(): void;
	closeFolder(): void;
	command(id: string): void;
	navigate(view: string): void;
	palette(): void;
	getWindow(): BrowserWindow | undefined;
	recent(): string[];
	openRecent(folder: string): void;
	checkForUpdates(): void;
	openLogs(): void;
	appName: string;
}

/** The native menu: file/project actions, standard edit and view roles, and navigation. */
export function buildMenu(a: MenuActions): Menu {
	const isMac = process.platform === 'darwin';
	const recent = a.recent();
	const template: MenuItemConstructorOptions[] = [
		...(isMac ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
		{
			label: 'File',
			submenu: [
				{ label: 'New Chat', accelerator: 'CmdOrCtrl+N', click: () => a.navigate('newChat') },
				// The app has chat tabs, so this closes one of them, never the window with everything in it.
				{ label: 'Close Chat', accelerator: 'CmdOrCtrl+W', click: () => a.navigate('closeChat') },
				{ type: 'separator' },
				{ label: 'Open Project Folder…', accelerator: 'CmdOrCtrl+O', click: a.openFolder },
				{
					label: 'Open Recent',
					enabled: recent.length > 0,
					submenu: recent.map(f => ({ label: `${path.basename(f)}  —  ${f}`, click: () => a.openRecent(f) })),
				},
				{ label: 'Close Project Folder', click: a.closeFolder },
				{ type: 'separator' },
				{ label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => a.navigate('settings') },
				{ type: 'separator' },
				isMac ? { role: 'close', label: 'Close Window', accelerator: 'Shift+Cmd+W' } : { role: 'quit' },
			],
		},
		{ role: 'editMenu' },
		{
			label: 'View',
			submenu: [
				{ label: 'Command Palette…', accelerator: 'CmdOrCtrl+K', click: a.palette },
				{ type: 'separator' },
				{ label: 'Chat', accelerator: 'CmdOrCtrl+1', click: () => a.navigate('chat') },
				{ label: 'History', accelerator: 'CmdOrCtrl+2', click: () => a.navigate('history') },
				{ label: 'Skills', accelerator: 'CmdOrCtrl+3', click: () => a.navigate('skills') },
				{ label: 'MCP Servers', accelerator: 'CmdOrCtrl+4', click: () => a.navigate('mcp') },
				{ label: 'Changes', accelerator: 'CmdOrCtrl+5', click: () => a.navigate('changes') },
				{ type: 'separator' },
				{ label: 'Next Chat', accelerator: 'Ctrl+Tab', click: () => a.navigate('nextChat') },
				{ label: 'Previous Chat', accelerator: 'Ctrl+Shift+Tab', click: () => a.navigate('prevChat') },
				{ type: 'separator' },
				// Through the app's own commands, so the header strip of the window follows the zoom.
				{ label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => a.command('app.zoomReset') },
				{ label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => a.command('app.zoomIn') },
				{ label: 'Zoom In', accelerator: 'CmdOrCtrl+=', visible: false, click: () => a.command('app.zoomIn') },
				{ label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => a.command('app.zoomOut') },
				{ type: 'separator' },
				{ role: 'togglefullscreen' },
				{ role: 'toggleDevTools' },
			],
		},
		// Written out instead of `role: 'windowMenu'`: on Windows and Linux that role adds a Close item bound
		// to Ctrl+W, which quit the app (and every running chat) when a tab was meant.
		{
			label: 'Window',
			submenu: [
				{ role: 'minimize' }, { role: 'zoom' },
				...(isMac ? [{ type: 'separator' }, { role: 'front' }] as MenuItemConstructorOptions[] : []),
			],
		},
		{
			role: 'help',
			submenu: [
				{ label: 'Check for Updates…', click: a.checkForUpdates },
				{ label: 'Open Logs Folder', click: a.openLogs },
				{ label: `${a.appName} on GitHub`, click: () => void shell.openExternal('https://github.com/techgniouss/Stormcoder') },
			],
		},
	];
	return Menu.buildFromTemplate(template);
}
