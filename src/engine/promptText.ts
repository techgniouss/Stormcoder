/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The harness replaces `@path` in a prompt with that file's contents by itself, before the model runs:
 * no `PreToolUse` hook sees the read and no card shows it. A Stormcoder prompt holds more than what the
 * user typed (attached files, a reviewer's findings, a phone's message), so a line in someone's README
 * could name a private key and have it sent to the provider. Stormcoder attaches what the user mentions
 * itself, with its own checks, so the harness must never do it.
 *
 * A mention is taken apart with a zero-width character after the `@`. {@link restoreMentions} takes it
 * out again of whatever the model writes, so copied text stays usable.
 */

/** WORD JOINER: invisible, and never part of a path. */
const JOINER = '\u2060';

/** An `@` that can start a mention: not one inside an e-mail address, a package path or a word. */
const MENTION = /(?<![\w.+\-@/\\])@(?=(?:"([^"\n]*)"|'([^'\n]*)'|(\S+)))/g;

/** Forms that reach out of the project or at hidden files, or name an MCP resource, and that no code writes after an `@`. */
const REACHING = /^(?:[~.\\]|[A-Za-z]:[\\/]|[$%]\S*[\\/]|[\w-]+:[^:\s])|(?:^|[\\/])\.\.(?:[\\/]|$)/;

/** The most places one token is cut at when looking for a file in it. */
const MAX_CUTS = 24;

/** The paths a mention token may stand for: the whole of it, and it without what follows (`a.ts),` or `a.ts#L3`). */
function readings(token: string): string[] {
	const out = [token];
	for (const match of token.matchAll(/[^\w/\\-]/g)) {
		if (match.index > 0) {
			out.push(token.slice(0, match.index));
		}
		if (out.length > MAX_CUTS) {
			break;
		}
	}
	return out;
}

/** Takes apart every `@path` in `text` that the harness could expand. Decorators and package names are left as they are. */
export function neutralizeMentions(text: string, cwd: string, exists: (file: string) => boolean = fs.existsSync): string {
	const known = new Map<string, boolean>();
	const names = (token: string): boolean => {
		let hit = known.get(token);
		if (hit === undefined) {
			hit = REACHING.test(token) || readings(token).some(reading => {
				try {
					return exists(path.resolve(cwd, reading));
				} catch {
					return true; // cannot be looked at: treat it as something to keep away from
				}
			});
			known.set(token, hit);
		}
		return hit;
	};
	return text.replace(MENTION, (at: string, double?: string, single?: string, bare?: string) => {
		const token = (double ?? single ?? bare ?? '').trim();
		return token && names(token) ? `${at}${JOINER}` : at;
	});
}

/** Undoes {@link neutralizeMentions} in a tool call's arguments. Returns the same object when nothing was marked. */
export function restoreMentions(input: Record<string, unknown>): Record<string, unknown> {
	const marked = `@${JOINER}`;
	const text = JSON.stringify(input) ?? '';
	return text.includes(marked) ? JSON.parse(text.split(marked).join('@')) as Record<string, unknown> : input;
}

/**
 * Private keys and logins in the user's home folder, refused to the harness's own reader as well. The
 * tool bridge already keeps every tool call inside the project; this covers anything the harness reads
 * without asking.
 */
export function homeSecretRules(home: string = os.homedir(), cwd = ''): string[] {
	const folders = ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.config/gcloud', '.docker'];
	return folders.filter(folder => {
		const rel = path.relative(path.join(home, folder), cwd || home);
		return rel.startsWith('..') || path.isAbsolute(rel); // never the folder the project itself is in
	}).map(folder => `Read(~/${folder}/**)`);
}
