/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { privateToRead } from './protectedReads';

/** The kind of shell a command line is written for. Each reads quotes and special characters differently. */
export type ShellKind = 'posix' | 'cmd' | 'powershell';

/** Where a command would run, and what it may look at. */
export interface ReadOnlyScope {
	/** The folder it runs in. */
	readonly cwd: string;
	/** The project's folders. */
	readonly roots: readonly string[];
	readonly protectedPaths: readonly string[];
	readonly shell: ShellKind;
}

/** Whether `rel`, as `path.relative` gave it, leads out of the folder it was measured from. */
export function leaves(rel: string): boolean {
	return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** Where `file` is, when that is in the project and not protected, by its name and by where links take it. */
export function inProject(file: string, cwd: string, scope: ReadOnlyScope): string | undefined {
	if (/^~|^[\\/]{2}/.test(file) || /:/.test(file.replace(/^[A-Za-z]:(?=[\\/])/, '')) || /=~/.test(file) || (scope.shell === 'posix' && /^=/.test(file))) {
		return undefined;
	}
	const named = scope.shell === 'posix' ? file : file.replace(/\\/g, '/');
	if (!stepsBackPlainly(named, cwd)) {
		return undefined;
	}
	const at = path.resolve(cwd, named);
	const isProtected = privateToRead(scope.protectedPaths);
	const fine = (target: string, roots: readonly string[]): boolean => roots.some(root => {
		const rel = path.relative(root, target);
		return !leaves(rel) && !isProtected(rel);
	});
	if (!fine(at, scope.roots)) {
		return undefined;
	}
	let real: string;
	try {
		real = fs.realpathSync.native(at);
	} catch (err) {
		// Not there: nothing to read. A link that leads nowhere is something else.
		return (err as NodeJS.ErrnoException).code === 'ENOENT' && !fs.lstatSync(at, { throwIfNoEntry: false }) ? at : undefined;
	}
	return fine(real, scope.roots.map(root => fs.realpathSync.native(root))) ? at : undefined;
}

/** Whether every `..` in `file` steps out of a real folder. Out of a link, the system goes to the folder above the link's target, not above the link. */
function stepsBackPlainly(file: string, cwd: string): boolean {
	if (!file.split('/').includes('..')) {
		return true;
	}
	const { root } = path.parse(file);
	let at = root ? path.resolve(root) : cwd;
	for (const segment of file.slice(root.length).split('/')) {
		if (segment === '..') {
			if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) {
				return false;
			}
			at = path.dirname(at);
		} else {
			at = path.join(at, segment);
		}
	}
	return true;
}
