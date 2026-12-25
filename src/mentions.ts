/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { sliceText } from './textSlice';

/**
 * `@file` mentions: finding project files by a few typed characters, and reading the chosen ones
 * into a message's attached context. See docs/AT-MENTIONS.md. This module has no dependency on the
 * editor API, so the ranking and every refusal can be tested on their own.
 */

/** Most files one message may mention. */
export const MAX_MENTIONS = 8;
/** Largest file attached whole. Bigger ones are named and left for the agent to read in part. */
export const MENTION_FILE_MAX_BYTES = 300_000;
/** Most bytes all of one message's mentions may add. */
export const MENTION_TOTAL_MAX_BYTES = 600_000;
/** Results shown in the list. */
export const MENTION_RESULTS = 8;

/** The attached-context shape the chat already uses for a pasted block or the active file. */
export interface MentionContext {
	readonly label: string;
	readonly content: string;
}

/**
 * Names that are never mentioned whatever `protectedPaths` says: credentials the default guardrail list
 * (which is about what the agent may write) does not name. A keystroke must not paste them into a prompt.
 */
export const ALWAYS_SENSITIVE: readonly string[] = [
	'.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
	'.ssh', '.git', '.npmrc', '.pypirc', '.netrc', '.secrets', 'credentials', 'credentials.*', '*.credentials', 'secrets.json', 'secrets.*.json',
	'service-account*.json', '*-service-account.json',
];

/** Turns a protected-path glob (`*.pem`, `.env.*`, `id_rsa`) into a test for one path segment. */
function segmentTest(glob: string): RegExp {
	const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
	return new RegExp(`^${body}$`, 'i');
}

/**
 * Whether a project-relative path holds what must never be pasted into a prompt by a keystroke:
 * the same names the agent may not write (`.env`, keys, `.ssh`, `.git`, and the user's own list).
 */
export function isSensitive(rel: string, protectedPaths: readonly string[]): boolean {
	return sensitiveTest(protectedPaths)(rel);
}

/** {@link isSensitive} for many paths: the patterns are compiled once. */
export function sensitiveTest(protectedPaths: readonly string[]): (rel: string) => boolean {
	const tests = [...ALWAYS_SENSITIVE, ...protectedPaths].map(glob => segmentTest(glob.replace(/\/+$/, '')));
	return rel => {
		// Windows reads `.env::$DATA`, `.env.` and `.env ` as `.env`, so segments are compared without those suffixes.
		const segments = rel.replace(/\\/g, '/').split('/').filter(Boolean).map(segment => {
			const colon = segment.indexOf(':');
			return (colon > 0 ? segment.slice(0, colon) : segment).replace(/[. ]+$/, '') || segment;
		});
		return tests.some(test => segments.some(segment => test.test(segment)));
	};
}

/** The caller's list with sensitive paths removed. */
export function mentionable(files: readonly string[], protectedPaths: readonly string[]): string[] {
	const sensitive = sensitiveTest(protectedPaths);
	return files.filter(file => !sensitive(file));
}

/**
 * Ranks `files` for what has been typed after the `@`. The file name outranks the folders in front
 * of it, a prefix beats a substring beats letters in order with gaps, and a shorter path beats a
 * longer one. With nothing typed, `preferred` (the files git sees changed) come first.
 */
export function rankFiles(files: readonly string[], query: string, limit = MENTION_RESULTS, preferred: ReadonlySet<string> = new Set()): string[] {
	const q = query.toLowerCase().replace(/\\/g, '/');
	if (!q) {
		const first = files.filter(f => preferred.has(f));
		const rest = files.filter(f => !preferred.has(f));
		return [...first, ...rest].slice(0, limit);
	}
	const scored: Array<{ file: string; score: number }> = [];
	for (const file of files) {
		const lower = file.toLowerCase();
		const base = lower.slice(lower.lastIndexOf('/') + 1);
		let score = -1;
		if (base === q) { score = 1000; }
		else if (base.startsWith(q)) { score = 800; }
		else if (base.includes(q)) { score = 600; }
		else if (lower.includes(q)) { score = 400; }
		else if (inOrder(base, q)) { score = 250; }
		else if (inOrder(lower, q)) { score = 100; }
		if (score < 0) { continue; }
		if (preferred.has(file)) { score += 30; }
		// Shorter paths first, and a match nearer the start of the name.
		score -= Math.min(90, file.length / 3) + Math.min(20, Math.max(0, base.indexOf(q)));
		scored.push({ file, score });
	}
	scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
	return scored.slice(0, limit).map(s => s.file);
}

/** Whether the letters of `needle` appear in `haystack` in order (not necessarily together). */
function inOrder(haystack: string, needle: string): boolean {
	let at = 0;
	for (const ch of haystack) {
		if (ch === needle[at]) { at++; }
		if (at === needle.length) { return true; }
	}
	return false;
}

/**
 * The text before the caret as a mention being typed: `@` at the start or after whitespace, then
 * non-space characters. `undefined` when the caret is not in one (an address like `a@b.c` is not).
 */
export function mentionAtCaret(textBeforeCaret: string): { query: string; start: number } | undefined {
	const match = /(^|\s)@([^\s@]*)$/.exec(textBeforeCaret);
	if (!match) { return undefined; }
	return { query: match[2], start: textBeforeCaret.length - match[2].length - 1 };
}

/**
 * Attached text cut to at most `maxChars`, between two lines, telling the model where each file goes
 * on so it can read the rest itself. `note` tells the user; absent when nothing was cut.
 */
export function fitAttachment(content: string, maxChars: number): { content: string; note?: string } {
	if (maxChars <= 0 || content.length <= maxChars) {
		return { content };
	}
	const end = content.lastIndexOf('\n', maxChars);
	const kept = sliceText(content, 0, end > maxChars / 2 ? end : maxChars);
	// The headers `buildMentionContext` writes: which file the cut fell in, and which come after it.
	const files = [...content.matchAll(/(?:^|\n\n)File: (.+)\n(`{3,})\n/g)].map(m => ({ name: m[1], fence: m[2], body: m.index + m[0].length }));
	const open = files.filter(f => f.body <= kept.length).at(-1);
	const later = files.filter(f => f.body > kept.length).map(f => f.name);
	const closed = !open || kept.slice(open.body).includes(`\n${open.fence}\n`);
	const hints = [
		...(open && !closed ? [`${open.name} goes on: read_file {path:"${open.name}", offset:${kept.slice(open.body).split('\n').length + 1}}`] : []),
		...(later.length ? [`not included: ${later.join(', ')}`] : []),
	];
	const share = Math.max(1, Math.round(kept.length / content.length * 100));
	return {
		content: `${kept}\n${open && !closed ? `${open.fence}\n` : ''}\n[The attached text was cut here to leave room for the work.${hints.length ? ` ${hints.join('; ')}.` : ''}]`,
		note: `What you attached is larger than this model can carry along, so the first ${share}% went with your message${later.length ? ` (${later.join(', ')} left out)` : ''}.`,
	};
}

/** What reading one mention gave: the file's text, or why it was not attached. */
export type MentionRead = { ok: true; rel: string; text: string; bytes: number } | { ok: false; rel: string; reason: string };

/**
 * Reads a project file for a mention. Refuses, with a reason, a path that is not inside the project
 * (checked after resolving links), a sensitive or binary file, and one over the size limit.
 */
export async function readMention(root: string, rawRel: string, protectedPaths: readonly string[]): Promise<MentionRead> {
	const rel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
	if (!rel || rel.split('/').includes('..') || path.isAbsolute(rawRel)) {
		return { ok: false, rel: rawRel, reason: 'is not a path inside the project' };
	}
	if (isSensitive(rel, protectedPaths)) {
		return { ok: false, rel, reason: 'is a protected file (keys, .env, .git), so it is never attached' };
	}
	try {
		const full = path.join(root, rel);
		const [realRoot, realFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(full)]);
		// Compared through `path.relative`, not a string prefix: a root that ends in a separator (a drive
		// root) or differs in case on Windows would otherwise reject, or confuse, every file.
		const relative = path.relative(realRoot, realFile);
		const inside = relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
		if (!inside) { return { ok: false, rel, reason: 'resolves to somewhere outside the project' }; }
		// A link inside the project can point at a protected file that is also inside it (a harmless name
		// resolving onto a key file, a folder link onto the ssh folder): the resolved path is checked too.
		const resolvedRel = relative.replace(/\\/g, '/');
		if (isSensitive(resolvedRel, protectedPaths)) {
			return { ok: false, rel, reason: 'resolves to a protected file (keys, credentials, .git), so it is never attached' };
		}
		const stat = await fs.promises.stat(realFile);
		if (!stat.isFile()) { return { ok: false, rel, reason: 'is not a file' }; }
		if (stat.size > MENTION_FILE_MAX_BYTES) {
			return { ok: false, rel, reason: `is ${Math.round(stat.size / 1024)} KB, too large to attach whole; the agent can read the part it needs` };
		}
		const bytes = await fs.promises.readFile(realFile);
		if (bytes.subarray(0, 8000).includes(0)) { return { ok: false, rel, reason: 'looks like a binary file' }; }
		return { ok: true, rel, text: bytes.toString('utf8'), bytes: bytes.byteLength };
	} catch (err) {
		return { ok: false, rel, reason: `could not be read (${err instanceof Error ? err.message : String(err)})` };
	}
}

/**
 * Reads every mentioned file into one attached-context block, after `attached` when something was
 * already attached. Returns the notes to tell the user about anything left out (over the count or
 * size limits, binary, protected, missing).
 */
export async function buildMentionContext(
	root: string,
	rels: readonly string[],
	protectedPaths: readonly string[],
	attached?: MentionContext,
): Promise<{ context: MentionContext | undefined; notes: string[] }> {
	const unique = [...new Set(rels.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim()))];
	const notes: string[] = [];
	const chosen = unique.slice(0, MAX_MENTIONS);
	if (unique.length > chosen.length) {
		notes.push(`Only the first ${MAX_MENTIONS} mentioned files were attached; ${unique.length - chosen.length} more were left out.`);
	}
	const parts: string[] = [];
	const labels: string[] = [];
	let total = 0;
	for (const rel of chosen) {
		const read = await readMention(root, rel, protectedPaths);
		if (!read.ok) {
			notes.push(`@${read.rel} ${read.reason}, so it was not attached.`);
			continue;
		}
		if (total + read.bytes > MENTION_TOTAL_MAX_BYTES) {
			notes.push(`@${read.rel} was not attached: the mentioned files already fill the ${Math.round(MENTION_TOTAL_MAX_BYTES / 1024)} KB limit.`);
			continue;
		}
		total += read.bytes;
		let fence = '```';
		while (read.text.includes(fence)) { fence += '`'; }
		parts.push(`File: ${read.rel}\n${fence}\n${read.text.replace(/\n$/, '')}\n${fence}`);
		labels.push(read.rel);
	}
	if (!parts.length) { return { context: attached, notes }; }
	const label = labels.length === 1 ? labels[0] : `${labels.length} files: ${labels.slice(0, 2).join(', ')}${labels.length > 2 ? '…' : ''}`;
	const mentioned = parts.join('\n\n');
	if (!attached) { return { context: { label, content: mentioned }, notes }; }
	return { context: { label: `${attached.label} + ${label}`, content: `${attached.content}\n\n${mentioned}` }, notes };
}
