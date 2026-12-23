/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fsp } from 'fs';
import * as path from 'path';
import { sensitiveTest } from '../mentions';

/** Files made to be shared, though their names look like the private ones. */
const TEMPLATE = /(^|[\\/])\.env\.(example|sample|template|dist|defaults)$/i;

/** Whether a project-relative path holds what the model should not see without the user's yes: `.env`, keys, `.ssh`, `.git`, and the user's own list. */
export function privateToRead(protectedPaths: readonly string[]): (rel: string) => boolean {
	const sensitive = sensitiveTest(protectedPaths);
	return rel => sensitive(rel) && !(TEMPLATE.test(rel) && !sensitive(path.posix.dirname(rel.replace(/\\/g, '/'))));
}

/**
 * The private file a read of `rel` in `root` would show, by its name or because a link leads to
 * one; undefined when there is nothing to ask about.
 */
export async function privateRead(root: string, rel: string, protectedPaths: readonly string[]): Promise<string | undefined> {
	const isPrivate = privateToRead(protectedPaths);
	const plain = path.posix.normalize(rel.replace(/\\/g, '/')); // one file, one question, however it is spelled
	if (isPrivate(plain)) {
		return plain;
	}
	try {
		const real = path.relative(await fsp.realpath(root), await fsp.realpath(path.join(root, rel)));
		return isPrivate(real) ? real.split(path.sep).join('/') : undefined;
	} catch {
		return undefined; // not there: nothing is shown
	}
}

/** What an approval to read one private file is remembered under. */
export const privateReadSignature = (rel: string): string => `read_private:${rel.toLowerCase()}`;

/** Folders not looked into for private files: `.git` is no project file, the rest is other people's code. */
const SKIPPED = new Set(['.git', 'node_modules', '.venv', 'venv']);
const MAX_LOOKED_AT = 5_000;

/** The private files in `dir`, as paths from `root`. Outer folders first, at most five, and only so many files are looked at. */
export async function privateFilesUnder(root: string, dir: string, protectedPaths: readonly string[]): Promise<string[]> {
	const isPrivate = privateToRead(protectedPaths);
	const found: string[] = [];
	let looked = 0;
	for (const queue = [dir]; queue.length && looked < MAX_LOOKED_AT && found.length < 5;) {
		const at = queue.shift()!;
		for (const entry of await fsp.readdir(at, { withFileTypes: true }).catch(() => [])) {
			looked++;
			const rel = path.relative(root, path.join(at, entry.name)).split(path.sep).join('/');
			if (entry.isDirectory()) {
				if (!SKIPPED.has(entry.name)) {
					queue.push(path.join(at, entry.name));
				}
			} else if (isPrivate(rel) && found.length < 5) {
				found.push(rel);
			}
		}
	}
	return found;
}
