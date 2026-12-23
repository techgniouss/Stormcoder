/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { contextBridge, ipcRenderer, webUtils } from 'electron';

type Listener<T> = (payload: T) => void;

function subscribe<T>(channel: string, listener: Listener<T>): () => void {
	const wrapped = (_e: unknown, payload: T) => listener(payload);
	ipcRenderer.on(channel, wrapped);
	return () => ipcRenderer.removeListener(channel, wrapped);
}

/**
 * The only door between the shell page and the main process. Everything is a named,
 * fixed-purpose call — the page cannot reach `ipcRenderer` or any channel not listed here.
 */
contextBridge.exposeInMainWorld('stormcoder', {
	ready: () => ipcRenderer.send('renderer:ready'),
	setChrome: (theme: string) => ipcRenderer.send('window:chrome', theme === 'light' ? 'light' : 'dark'),
	sendToView: (view: string, message: unknown) => ipcRenderer.send('view:message', view, message),
	respond: (id: number, value: unknown) => ipcRenderer.send('ui:response', id, value),
	command: (id: string, ...args: unknown[]) => ipcRenderer.invoke('app:command', id, ...args),
	readFile: (file: string) => ipcRenderer.invoke('file:read', file),
	writeFile: (file: string, text: string) => ipcRenderer.invoke('file:write', file, text),
	openDialog: (opts: unknown) => ipcRenderer.invoke('dialog:open', opts),
	onViewMessage: (cb: Listener<{ view: string; message: unknown }>) => subscribe('view:message', cb),
	onViewReload: (cb: Listener<{ view: string }>) => subscribe('view:reload', cb),
	onRequest: (cb: Listener<{ id: number; req: unknown }>) => subscribe('ui:request', cb),
	onEvent: (cb: Listener<unknown>) => subscribe('ui:event', cb),
	onState: (cb: Listener<unknown>) => subscribe('app:state', cb),
	onNavigate: (cb: Listener<{ view: string }>) => subscribe('app:navigate', cb),
	onPalette: (cb: Listener<unknown>) => subscribe('app:palette', cb),
	onUpdate: (cb: Listener<unknown>) => subscribe('app:update', cb),
});

/** Asks the main process to open a dropped folder. The file object, not the page, says where it is on disk. */
function openDropped(file: unknown): void {
	const folder = file instanceof File ? webUtils.getPathForFile(file) : '';
	if (folder) {
		ipcRenderer.send('folder:open', folder);
	}
}

// A folder dropped on the shell itself. (Files are for the chat, which takes them in its own frame.)
window.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); } });
window.addEventListener('drop', e => {
	if (!e.isTrusted || !e.dataTransfer?.types.includes('Files')) {
		return;
	}
	e.preventDefault();
	const items = Array.from(e.dataTransfer.items as ArrayLike<DataTransferItem>);
	openDropped(items.find(item => item.webkitGetAsEntry()?.isDirectory)?.getAsFile());
});
// The same in the chat or settings frame, which hands the folder up (shell/bridge.js). A page a
// model wrote has no origin, so it cannot; and a file object only carries a path if the user dropped it.
window.addEventListener('message', e => {
	const data = e.data as { mj?: unknown; file?: unknown } | null;
	if (e.origin === location.origin && data?.mj === 'folderDrop') {
		openDropped(data.file);
	}
});
