/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { FileOps, readJson, writeFileAtomic } from './jsonFile';
import { PersistedSession, persistedSession, restoredCompaction, restoredMessages, restoredSession, restoredWorktree } from './persistence';
import { HistoryEntry, SessionState } from './types';

/**
 * Where chats are kept: one file per chat (open or closed) in the project's storage folder, plus
 * `index.json` with the order of the tabs and the list History shows.
 *
 * Everything used to be one file that was written again, whole, on every send and tab switch, so
 * it could not be saved while a run was going. Now a save writes only the chats that changed.
 * Each chat's file says by itself whether it is open or closed, so the index is only a shortcut:
 * a lost or damaged one is built again from the chats.
 */

const INDEX = 'index.json';
const VERSION = 1;
/** The copy {@link ChatFiles.keepOldState} makes. */
const OLD_STATE = 'chats-before-upgrade.json';

/** One chat's file. */
interface StoredChat extends PersistedSession {
	readonly v: number;
	/** Set on a closed chat (one that is in History). */
	readonly closedAt?: number;
	readonly pinned?: boolean;
}

/** What the index keeps of a closed chat. */
interface IndexedChat {
	readonly id: string;
	readonly title: string;
	readonly savedAt: number;
	readonly count?: number;
	readonly pinned?: boolean;
	readonly pages?: string[];
}

interface Index {
	readonly v: number;
	readonly active: string;
	readonly open: { readonly id: string; readonly title: string }[];
	readonly history: IndexedChat[];
}

/** What {@link ChatFiles.load} found. */
export interface LoadedChats {
	readonly sessions: SessionState[];
	readonly activeSessionId: string;
	readonly history: HistoryEntry[];
}

/** The chats to save, as the store holds them. */
export interface ChatsToSave {
	readonly sessions: readonly SessionState[];
	readonly activeSessionId: string;
	readonly history: readonly HistoryEntry[];
}

/** A file name for a chat id. An id can come from a client, so anything but the shape we mint is hashed. */
function fileNameOf(id: string): string {
	return `chat-${/^[a-z0-9_-]{1,64}$/.test(id) ? id : crypto.createHash('sha1').update(id).digest('hex')}.json`;
}

const digest = (text: string): string => crypto.createHash('sha1').update(text).digest('hex');

/** The turns a person would count in a conversation. */
function countTurns(h: { messages?: readonly { kind?: string; content: string }[] }): number {
	return (h.messages ?? []).filter(m => !m.kind && m.content).length;
}

function pagesOf(h: { messages?: readonly { page?: { id: string } }[] }): string[] {
	return (h.messages ?? []).flatMap(m => m.page?.id ? [m.page.id] : []);
}

export class ChatFiles {
	/** What each file holds, as last read or written, so an unchanged chat is not written again. */
	private readonly written = new Map<string, string>();
	/** Chats known to have a file. */
	private readonly known = new Set<string>();
	/** Chats whose file exists but could not be opened: never written over and never removed. */
	private readonly locked = new Set<string>();

	constructor(private readonly dir: string, private readonly log: (line: string) => void, private readonly ops: FileOps = fs) { }

	/** Reads the index and the open chats. Closed ones come as list entries only; see {@link readClosed}. */
	load(): LoadedChats {
		const files = this.list();
		const index = this.readIndex();
		const sessions: SessionState[] = [];
		const history: HistoryEntry[] = [];
		const seen = new Set<string>();
		const addFile = (file: string, id: string | undefined, title: string): void => {
			const read = readJson(path.join(this.dir, file), this.ops);
			seen.add(file);
			if (read.status === 'ok' && this.isChat(read.value)) {
				const chat = read.value;
				this.known.add(chat.id);
				if (chat.closedAt === undefined) {
					sessions.push(restoredSession(chat));
				} else {
					history.push(listed(chat));
				}
				return;
			}
			if (read.status === 'unreadable' && id) {
				// Another program holds it. It is still listed, so it can be opened once it is free.
				this.log(`${file} could not be opened (${read.error}); its chat is in History until it can be.`);
				this.locked.add(id);
				this.known.add(id);
				history.push({ id, title: title || 'Untitled chat', savedAt: Date.now() });
			} else if (read.status === 'ok' || read.status === 'corrupt') {
				this.log(`${file} does not hold a chat; it is kept as ${file}.corrupt.`);
				this.setAside(file);
			}
		};
		for (const { id, title } of index?.open ?? []) {
			const file = fileNameOf(id);
			if (files.has(file) && !seen.has(file)) {
				addFile(file, id, title);
			}
		}
		for (const h of index?.history ?? []) {
			const file = fileNameOf(h.id);
			if (files.has(file) && !seen.has(file)) {
				seen.add(file);
				this.known.add(h.id);
				history.push({ ...h });
			}
		}
		// Chats the index does not know: saved just before a crash, or the index was lost.
		for (const file of files) {
			if (!seen.has(file)) {
				addFile(file, undefined, '');
			}
		}
		return { sessions, activeSessionId: index?.active ?? '', history };
	}

	/** A closed chat with its messages, or `undefined` while its file cannot be read. */
	readClosed(id: string): HistoryEntry | undefined {
		const read = readJson(path.join(this.dir, fileNameOf(id)), this.ops, 200);
		if (read.status !== 'ok' || !this.isChat(read.value)) {
			return undefined;
		}
		this.locked.delete(id);
		const chat = read.value;
		// One that was open when it could not be read is finished like any open chat.
		const messages = chat.running ? restoredSession(chat).messages : restoredMessages(chat.messages);
		return {
			...listed(chat), messages,
			...restoredCompaction(chat, messages),
			provider: chat.provider, model: chat.model, worktree: restoredWorktree(chat.worktree),
		};
	}

	/**
	 * Saves what changed: `only` that chat, or everything. A closed chat still carrying its
	 * messages is written and then lets go of them. Every chat is tried; if any could not be
	 * written the index is left as it was and the first problem is thrown.
	 */
	save(chats: ChatsToSave, only?: string): void {
		let failure: unknown;
		const attempt = (id: string, chat: () => StoredChat): boolean => {
			if (this.locked.has(id)) {
				return false;
			}
			try {
				this.write(fileNameOf(id), JSON.stringify(chat()));
				this.known.add(id);
				return true;
			} catch (err) {
				failure ??= err;
				return false;
			}
		};
		if (only !== undefined && this.known.has(only)) {
			const session = chats.sessions.find(s => s.id === only);
			if (session) {
				attempt(only, () => ({ v: VERSION, ...persistedSession(session) }));
			}
		} else {
			for (const session of chats.sessions) {
				attempt(session.id, () => ({ v: VERSION, ...persistedSession(session) }));
			}
			for (const h of chats.history) {
				const messages = h.messages;
				if (messages && attempt(h.id, () => ({
					v: VERSION, id: h.id, title: h.title, closedAt: h.savedAt, pinned: h.pinned, messages, queue: [], mode: 'ask',
					compactSummary: h.compactSummary, compactedUpTo: h.compactedUpTo, provider: h.provider, model: h.model, worktree: h.worktree,
				}))) {
					h.count = countTurns(h);
					h.pages = pagesOf(h);
					h.messages = undefined;
				}
			}
			if (failure === undefined) {
				try {
					this.write(INDEX, JSON.stringify(indexOf(chats)));
					this.removeGone(chats);
				} catch (err) {
					failure = err;
				}
			}
		}
		if (failure !== undefined) {
			throw failure;
		}
	}

	/** Repeats a rename or a pin in the chat's own file, so it survives losing the index. Best effort. */
	updateClosed(id: string, change: { title?: string; pinned?: boolean }): void {
		const file = fileNameOf(id);
		const read = readJson(path.join(this.dir, file), this.ops, 200);
		if (read.status === 'ok' && this.isChat(read.value)) {
			try {
				this.write(file, JSON.stringify({ ...read.value, ...change }));
			} catch (err) {
				this.log(`could not update ${file}: ${String(err)}`);
			}
		}
	}

	/** Keeps what an older build had saved, untouched, beside the chat files it was moved into. */
	keepOldState(state: unknown): void {
		const file = path.join(this.dir, OLD_STATE);
		if (!fs.existsSync(file)) {
			writeFileAtomic(file, JSON.stringify(state), this.ops);
		}
	}

	/** Takes a chat the user deleted out of that copy too, and the copy away once no chat is left in it. */
	forgetOld(id: string): void {
		const file = path.join(this.dir, OLD_STATE);
		const read = readJson(file, this.ops, 200);
		if (read.status === 'missing') {
			return;
		}
		try {
			if (read.status !== 'ok') {
				throw new Error(read.error);
			}
			const state = read.value as { sessions?: { sessions?: unknown; history?: unknown } | null; history?: unknown } | null;
			let found = false;
			let left = 0;
			const without = (list: unknown): unknown => {
				if (!Array.isArray(list)) {
					return list;
				}
				const kept = list.filter(chat => (chat as { id?: unknown } | null)?.id !== id);
				found ||= kept.length < list.length;
				left += kept.length;
				return kept;
			};
			const next = { ...state, sessions: state?.sessions && { ...state.sessions, sessions: without(state.sessions.sessions), history: without(state.sessions.history) }, history: without(state?.history) };
			if (found && left) {
				writeFileAtomic(file, JSON.stringify(next), this.ops);
			} else if (found) {
				fs.rmSync(file, { force: true });
			}
		} catch (err) {
			this.log(`the deleted chat could not be taken out of ${OLD_STATE}: ${String(err)}`);
		}
	}

	private write(file: string, text: string): void {
		const hash = digest(text);
		if (this.written.get(file) === hash) {
			return;
		}
		writeFileAtomic(path.join(this.dir, file), text, this.ops);
		this.written.set(file, hash);
	}

	/** Deletes the files of chats that are neither open nor in History any more. */
	private removeGone(chats: ChatsToSave): void {
		const kept = new Set([...chats.sessions.map(s => s.id), ...chats.history.map(h => h.id)]);
		for (const id of [...this.known]) {
			if (kept.has(id)) {
				continue;
			}
			const file = fileNameOf(id);
			try {
				fs.rmSync(path.join(this.dir, file), { force: true });
				this.known.delete(id);
				this.written.delete(file);
			} catch (err) {
				this.log(`could not remove ${file}: ${String(err)}`); // tried again on the next save
			}
		}
	}

	private readIndex(): Index | undefined {
		const read = readJson(path.join(this.dir, INDEX), this.ops);
		if (read.status === 'missing') {
			return undefined;
		}
		const value = read.status === 'ok' ? read.value as Partial<Index> | null : undefined;
		if (!value || typeof value !== 'object' || !Array.isArray(value.open) || !Array.isArray(value.history)) {
			this.log(`the list of chats could not be read (${read.status === 'ok' ? 'unexpected contents' : read.error}); building it again from the chats.`);
			return undefined;
		}
		const named = <T extends { id: string }>(list: T[]): T[] => list.filter(e => e && typeof e === 'object' && typeof e.id === 'string' && e.id);
		return { v: VERSION, active: typeof value.active === 'string' ? value.active : '', open: named(value.open), history: named(value.history) };
	}

	private list(): Set<string> {
		try {
			return new Set(fs.readdirSync(this.dir).filter(n => /^chat-[a-z0-9_-]+\.json$/.test(n)));
		} catch {
			return new Set(); // no folder yet
		}
	}

	private isChat(value: unknown): value is StoredChat {
		const chat = value as Partial<StoredChat> | null;
		return !!chat && typeof chat === 'object' && typeof chat.id === 'string' && !!chat.id && Array.isArray(chat.messages);
	}

	private setAside(file: string): void {
		try {
			fs.renameSync(path.join(this.dir, file), path.join(this.dir, `${file}.corrupt`));
		} catch (err) {
			this.log(`could not set ${file} aside: ${String(err)}`);
		}
	}
}

function listed(chat: StoredChat): HistoryEntry {
	const pages = pagesOf(chat);
	return {
		id: chat.id, title: chat.title, savedAt: chat.closedAt ?? Date.now(), count: countTurns(chat),
		...(chat.pinned ? { pinned: true } : {}), ...(pages.length ? { pages } : {}),
	};
}

function indexOf(chats: ChatsToSave): Index {
	return {
		v: VERSION,
		active: chats.activeSessionId,
		open: chats.sessions.map(s => ({ id: s.id, title: s.title })),
		history: chats.history.map(h => ({
			id: h.id, title: h.title, savedAt: h.savedAt, count: h.count ?? countTurns(h),
			...(h.pinned ? { pinned: true } : {}), ...(h.pages?.length ? { pages: h.pages } : {}),
		})),
	};
}
