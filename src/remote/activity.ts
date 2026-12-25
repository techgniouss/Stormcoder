/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What the latest run of each chat did, for a phone that was not looking: the tool calls, the
 * errors and the changed files. The session store keeps only the words of a conversation, so a
 * phone that locked for a minute used to come back to a chat with its commands, its error message
 * and its Undo button gone. {@link RunActivityLog} is fed the messages already on their way to the
 * phones (after redaction) and is sent back with the transcript that catches one up.
 *
 * `vscode`-free, bounded in every direction, and in memory only.
 */

/** The most entries kept for one run; the oldest go first. */
const MAX_ENTRIES = 150;
/** The most chats remembered; the one that ran longest ago goes first. */
const MAX_CHATS = 20;
const MAX_ARG_CHARS = 300;
const MAX_RESULT_CHARS = 1500;
const MAX_ERROR_CHARS = 2000;
/** The most one snapshot may weigh, in characters of JSON. Results are dropped first, then entries. */
const MAX_SNAPSHOT_CHARS = 64 * 1024;

/** One thing a run did. `at` is how many transcript entries came before it, so it can be put back in its place. */
export interface ActivityEntry {
	readonly at: number;
	readonly kind: 'tool' | 'error';
	readonly id?: string;
	readonly name?: string;
	readonly args?: Record<string, unknown>;
	status?: 'running' | 'done' | 'error' | 'stopped';
	result?: string;
	readonly text?: string;
}

/** What a phone is sent about one chat's latest run. */
export interface RunActivity {
	runId: string;
	running: boolean;
	entries: ActivityEntry[];
	/** The run whose file changes can be undone, and the files. */
	undo?: { runId: string; files: string[] };
}

type Message = Record<string, unknown> & { type: string };

/** Shortens every string in a tool call's arguments; nested values are summarised, not walked. */
function shortArgs(args: unknown): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (typeof args === 'object' && args !== null) {
		for (const [key, value] of Object.entries(args).slice(0, 12)) {
			const text = typeof value === 'string' ? value : typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
			out[key] = typeof text === 'string' && text.length > MAX_ARG_CHARS ? `${text.slice(0, MAX_ARG_CHARS)}…` : text;
		}
	}
	return out;
}

/** Collects {@link RunActivity} per chat from the messages sent to the phones. */
export class RunActivityLog {
	private readonly chats = new Map<string, RunActivity>();

	/**
	 * Takes one outbound message. `count` answers how many transcript entries the chat has now.
	 * Written with `if`s, not a `switch`: `scripts/test-remote-policy.mjs` reads every `case` in
	 * this folder as a message the host accepts.
	 */
	observe(message: Message, count: (sessionId: string) => number): void {
		const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
		if (!sessionId) {
			return;
		}
		const runId = typeof message.runId === 'string' ? message.runId : '';
		const current = this.chats.get(sessionId);
		if (message.type === 'runStart') {
			this.chats.delete(sessionId);
			this.chats.set(sessionId, { runId, running: true, entries: [], undo: current?.undo });
			while (this.chats.size > MAX_CHATS) {
				this.chats.delete(this.chats.keys().next().value as string);
			}
			return;
		}
		if (message.type === 'checkpoint') {
			const files = Array.isArray(message.files) ? message.files.map(String) : [];
			const undoRun = String(message.checkpointRunId ?? '');
			const chat = current ?? this.blank(sessionId);
			if (files.length) {
				chat.undo = { runId: undoRun, files };
			} else if (chat.undo?.runId === undoRun) {
				chat.undo = undefined;
			}
			return;
		}
		// A straggler from a run that was superseded says nothing about the current one.
		if (!current || (runId && current.runId && runId !== current.runId)) {
			return;
		}
		if (message.type === 'toolStart') {
			this.push(current, {
				at: count(sessionId), kind: 'tool', id: String(message.id ?? message.name ?? ''), name: String(message.name ?? 'tool'),
				args: shortArgs(message.args), status: 'running',
			});
		} else if (message.type === 'toolEnd') {
			const id = String(message.id ?? message.name ?? '');
			const entry = [...current.entries].reverse().find(e => e.kind === 'tool' && e.id === id && e.status === 'running');
			if (entry) {
				entry.status = message.isError ? 'error' : 'done';
				const result = typeof message.result === 'string' ? message.result : String(message.result ?? '');
				entry.result = result.length > MAX_RESULT_CHARS ? `${result.slice(0, MAX_RESULT_CHARS)}\n…` : result;
			}
		} else if (message.type === 'error') {
			this.push(current, { at: count(sessionId), kind: 'error', text: String(message.message ?? '').slice(0, MAX_ERROR_CHARS) });
		} else if (message.type === 'done') {
			current.running = false;
			for (const entry of current.entries) {
				if (entry.status === 'running') {
					entry.status = 'stopped';
				}
			}
		}
	}

	/** The latest run of `sessionId`, as a copy small enough to send, or `undefined` if none was seen. */
	snapshot(sessionId: string): RunActivity | undefined {
		const chat = this.chats.get(sessionId);
		if (!chat) {
			return undefined;
		}
		const copy: RunActivity = JSON.parse(JSON.stringify(chat));
		let size = JSON.stringify(copy).length;
		for (const entry of copy.entries) {
			if (size <= MAX_SNAPSHOT_CHARS) {
				break;
			}
			size -= entry.result?.length ?? 0;
			delete entry.result;
		}
		while (copy.entries.length && JSON.stringify(copy).length > MAX_SNAPSHOT_CHARS) {
			copy.entries.splice(0, Math.ceil(copy.entries.length / 4));
		}
		return copy;
	}

	private blank(sessionId: string): RunActivity {
		const chat: RunActivity = { runId: '', running: false, entries: [] };
		this.chats.set(sessionId, chat);
		return chat;
	}

	private push(chat: RunActivity, entry: ActivityEntry): void {
		chat.entries.push(entry);
		if (chat.entries.length > MAX_ENTRIES) {
			chat.entries.splice(0, chat.entries.length - MAX_ENTRIES);
		}
	}
}
