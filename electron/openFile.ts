/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { app, shell } from 'electron';
import { EDITOR_SCHEMES, editorUrl, textEditorCommand } from '../host/editorLink';

/**
 * Opens a file in the user's code editor at a line, or shows it in the file manager.
 *
 * Never `shell.openPath`: on Windows that runs a `.js`, `.py`, `.bat` or `.ps1` instead of
 * showing it, and the file may be one the agent has just written. An editor that registered its
 * own link scheme gets the file and the line; without one, the system's plain text editor does.
 */
export async function openLocalFile(file: string, how: { line?: number; reveal?: boolean }): Promise<boolean> {
	if (how.reveal) {
		shell.showItemInFolder(file);
		return true;
	}
	for (const scheme of EDITOR_SCHEMES) {
		if (app.getApplicationNameForProtocol(`${scheme}://`)) {
			await shell.openExternal(editorUrl(scheme, file, how.line));
			return true;
		}
	}
	const command = textEditorCommand(process.platform, file);
	if (!command) {
		shell.showItemInFolder(file);
		return true;
	}
	return new Promise(resolve => {
		const child = execFile(command.program, command.args, { windowsHide: false }, () => undefined);
		child.once('spawn', () => resolve(true));
		child.once('error', () => { shell.showItemInFolder(file); resolve(true); });
		child.unref();
	});
}
