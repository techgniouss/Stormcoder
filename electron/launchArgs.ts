/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/**
 * The project folder named on a command line (`stormcoder .`, or a folder dropped on the
 * app's icon): the first argument after the program that is an existing folder. Switches are
 * skipped, and so is the app's own folder, which is an argument when it runs from source.
 */
export function folderArgument(argv: readonly string[], cwd: string, appPath: string): string | undefined {
	for (const arg of argv.slice(1)) {
		if (!arg || arg.startsWith('-') || /^[a-z][a-z0-9+.-]+:/i.test(arg)) {
			continue;
		}
		// Explorer hands over a drive root as `C:"`: the closing quote was escaped by the backslash.
		const folder = path.resolve(cwd, arg.replace(/"+$/, path.sep));
		if (folder === path.resolve(appPath)) {
			continue;
		}
		try {
			if (fs.statSync(folder).isDirectory()) {
				return folder;
			}
		} catch {
			// not a path
		}
	}
	return undefined;
}
