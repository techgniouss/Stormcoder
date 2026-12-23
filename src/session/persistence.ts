/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isEffort } from '../providers/effort';
import { boundEvents } from './events';
import { modelText, newTurnId } from './store';
import { ChatMode, HistoryEntry, SessionDeps, SessionMemento, SessionState, SessionWorktree, TranscriptEntry } from './types';

/** Workspace-state key all chats used to be saved under together; read once to move them to files of their own (see `chatFiles.ts`). */
export const PERSISTENCE_KEY = 'stormcoder.sessions';

/**
 * Total base64 image data kept in one chat's file, newest message first: attachments
 * live in `messages` as base64, and the file is written again on every save, so a few
 * multi-megabyte screenshots would turn each save into a large synchronous write. Recent
 * images are the ones still worth restoring; older ones are replaced by a marker so the
 * transcript still shows one was there. Only what gets persisted is affected — a live
 * session's own `messages` are never touched by this budget.
 */
export const MAX_PERSISTED_IMAGE_BYTES = 2 * 1024 * 1024;

/** Remaining image-byte allowance for {@link messagesForState}. */
export interface PersistedImageBudget {
	left: number;
}

/**
 * Copies `messages` for persistence, keeping image data only while `budget` allows it.
 * Spends the budget newest-message-first, since the tail of a conversation is what a reload
 * most needs intact.
 */
export function messagesForState(
	messages: readonly TranscriptEntry[],
	budget: PersistedImageBudget,
): TranscriptEntry[] {
	const out: TranscriptEntry[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!Array.isArray(m.images) || !m.images.length) {
			out.push(m);
			continue;
		}
		const bytes = m.images.reduce((sum, img) => sum + (img?.data?.length ?? 0), 0);
		if (bytes <= budget.left) {
			budget.left -= bytes;
			out.push(m);
		} else {
			const count = m.images.length;
			const note = `\n\n_[${count} image${count === 1 ? '' : 's'} not kept after reload]_`;
			out.push({ ...withoutImages(m), content: (m.content || '') + note });
		}
	}
	return out.reverse();
}

/**
 * `entry` minus its image data, every other field intact. Entries used to be rebuilt from a
 * hand-picked field list, so each field added to {@link TranscriptEntry} since (`fromEditor`,
 * `fromAgentSession`, …) was silently dropped wherever an image was.
 */
export function withoutImages(entry: TranscriptEntry): TranscriptEntry {
	const { images: _images, ...rest } = entry;
	return rest;
}

/** A run that was going when its chat was saved. Still there on the next start, it means the run never ended. */
export interface StoredRun {
	readonly runId: string;
	readonly startedAt?: number;
	/** What had been streamed of the reply in progress. */
	readonly partial?: string;
	/** What the run had read, changed and run by then. */
	readonly notes?: string;
}

/** One chat as saved: a {@link SessionState} minus its live-run fields. */
export interface PersistedSession {
	readonly id: string;
	readonly title: string;
	readonly messages: TranscriptEntry[];
	readonly queue: string[];
	readonly compactSummary?: string;
	readonly compactedUpTo?: number;
	readonly mode: ChatMode;
	readonly provider?: string;
	readonly model?: string;
	readonly effort?: string;
	readonly worktree?: SessionWorktree;
	readonly running?: StoredRun;
}

/** The payload builds up to 1.4.6 kept every chat in, under {@link PERSISTENCE_KEY}. */
export interface PersistedState {
	readonly sessions: PersistedSession[];
	readonly activeSessionId: string;
	readonly history: HistoryEntry[];
}

/** What to save of an open chat. */
export function persistedSession(s: SessionState): PersistedSession {
	return {
		id: s.id,
		title: s.title,
		messages: messagesForState(boundEvents(s.messages), { left: MAX_PERSISTED_IMAGE_BYTES }),
		queue: s.queue,
		compactSummary: s.compactSummary,
		compactedUpTo: s.compactedUpTo,
		mode: s.mode,
		provider: s.provider,
		model: s.model,
		effort: s.effort,
		worktree: s.worktree,
		...(s.streaming ? {
			running: { runId: s.runId ?? '', startedAt: s.runStartedAt, ...(s.pending ? { partial: s.pending } : {}), ...(s.runNotes ? { notes: s.runNotes } : {}) },
		} : {}),
	};
}

/** Shown in a chat whose run was still going when the app went away. */
export const INTERRUPTED_NOTICE = 'This run was interrupted: Stormcoder closed before it finished. What it did up to then is kept, including changes to files.';

/** The transcript entries in `messages`, each with an id (chats saved by older builds have none). Read back as data: anything that is not an entry is skipped. */
export function restoredMessages(messages: unknown): TranscriptEntry[] {
	return (Array.isArray(messages) ? messages as unknown[] : [])
		.filter((m): m is TranscriptEntry => !!m && typeof m === 'object' && typeof (m as { content?: unknown }).content === 'string')
		.map(m => {
			// Damaged pictures would fail every later save, of all chats.
			const pictures = m.images === undefined || (Array.isArray(m.images) && m.images.every(i => typeof i?.data === 'string'));
			const entry = pictures ? m : { ...withoutImages(m), ...(Array.isArray(m.images) ? { images: m.images.filter(i => typeof i?.data === 'string') } : {}) };
			return typeof entry.id === 'string' && entry.id ? entry : { ...entry, id: newTurnId() };
		});
}

/** A saved chat's summary and how many of its turns that stands for: never more than there are, or the next message would be taken for summarized too. */
export function restoredCompaction(s: { readonly compactSummary?: string; readonly compactedUpTo?: number }, messages: readonly TranscriptEntry[]): { compactSummary?: string; compactedUpTo?: number } {
	const upTo = Number.isInteger(s.compactedUpTo) && s.compactedUpTo! > 0 ? s.compactedUpTo! : 0;
	return {
		compactSummary: typeof s.compactSummary === 'string' ? s.compactSummary : undefined,
		compactedUpTo: upTo ? Math.min(upTo, messages.filter(m => modelText(m) !== undefined).length) : s.compactedUpTo === 0 ? 0 : undefined,
	};
}

/**
 * The open chat a saved one describes. A run cannot survive the app closing, so it comes back idle
 * with its transcript, queue and compaction state intact. If a run was going, what it had said and
 * done is put in the transcript, with a notice that offers to continue.
 */
export function restoredSession(s: PersistedSession): SessionState {
	const messages = restoredMessages(s.messages);
	const run = s.running && typeof s.running === 'object' ? s.running : undefined;
	if (run) {
		const runId = typeof run.runId === 'string' ? run.runId : '';
		const partial = typeof run.partial === 'string' ? run.partial.trim() : '';
		const notes = typeof run.notes === 'string' ? run.notes : '';
		for (const { event } of messages) {
			if (event?.type === 'tool' && event.running) {
				event.running = undefined;
				event.stopped = true;
			}
		}
		if (partial) {
			messages.push({ id: newTurnId(), runId, role: 'assistant', content: partial, interrupted: 'closed' });
		}
		if (notes) {
			const last = messages.slice().reverse().find(m => m.role === 'assistant' && !m.kind && m.runId === runId);
			if (last) {
				last.workNotes = notes;
			} else {
				messages.push({ id: newTurnId(), runId, role: 'assistant', content: '', workNotes: notes });
			}
		}
		messages.push({ id: newTurnId(), runId, role: 'assistant', content: INTERRUPTED_NOTICE, kind: 'info', action: 'continue' });
	}
	return {
		id: s.id,
		title: typeof s.title === 'string' ? s.title : '',
		messages,
		queue: Array.isArray(s.queue) ? s.queue.filter(q => typeof q === 'string') : [],
		...restoredCompaction(s, messages),
		mode: s.mode,
		provider: s.provider,
		model: s.model,
		effort: isEffort(s.effort) ? s.effort : undefined,
		worktree: restoredWorktree(s.worktree),
		streaming: false,
		pending: null,
		todos: [],
	};
}

/** Saved state is read back as data: a damaged entry must not become a folder to work in. */
export function restoredWorktree(worktree: SessionWorktree | undefined): SessionWorktree | undefined {
	return worktree && typeof worktree.path === 'string' && typeof worktree.branch === 'string' && worktree.path && worktree.branch
		? { path: worktree.path, branch: worktree.branch }
		: undefined;
}

/** The open chats an old payload (see {@link PersistedState}) describes. */
export function restoredSessions(saved: PersistedState | undefined): SessionState[] {
	// The file is read back as data: a non-array payload or a null / id-less entry must be skipped, not thrown on.
	const entries = Array.isArray(saved?.sessions) ? saved.sessions : [];
	return entries.filter(s => s && typeof s === 'object' && typeof s.id === 'string' && s.id).map(restoredSession);
}

/** Reads the payload older builds saved, or `undefined` when there is none (left). */
export function loadState(memento: SessionMemento): PersistedState | undefined {
	return memento.get<PersistedState | undefined>(PERSISTENCE_KEY, undefined);
}

// ---- Legacy (pre-Phase-1a webview state) migration --------------------------------

/** One session entry in the webview's pre-refactor `vscode.getState()` payload. */
export interface LegacyPersistedSession {
	readonly id?: string;
	readonly title?: string;
	readonly messages?: TranscriptEntry[];
	readonly queue?: string[];
	readonly compactSummary?: string;
	readonly compactedUpTo?: number;
}

/**
 * The webview's own pre-refactor `vscode.getState()` shape (see `media/main.js:184-213`),
 * including the pre-tabs single-`messages` form from before chat tabs existed at all.
 */
export interface LegacyPersistedState {
	readonly sessions?: readonly LegacyPersistedSession[];
	/** Pre-tabs single-conversation shape, present only in state saved before chat tabs existed. */
	readonly messages?: TranscriptEntry[];
	readonly mode?: string;
	readonly selectedProvider?: string;
	readonly history?: readonly HistoryEntry[];
}

/** What {@link adoptLegacyState} recovers from a pre-refactor payload. */
export interface AdoptedLegacyState {
	readonly sessions: SessionState[];
	readonly activeSessionId: string;
	readonly history: HistoryEntry[];
	readonly provider?: string;
}

/**
 * Imports a webview's pre-refactor `vscode.getState()` payload into the shape a
 * {@link SessionStore} can be {@link SessionStore.hydrate}d with. Ported from the restore
 * logic at `media/main.js:184-213`, including both migrations it performs: the pre-tabs
 * single-`messages` payload becomes one session, and a persisted `mode: 'edit'` (the mode
 * 'plan' replaced) becomes `'plan'`.
 *
 * Deliberately **does not** port the webview's own next step (`media/main.js:210-212`),
 * which archives every recovered session instead of restoring it live. That existed only
 * because the webview had nowhere to keep a live run across a reload; the host does. Keeping
 * these sessions live is the actual improvement this refactor buys — restoring a run across a
 * reload instead of it always being one click away in History — so archiving them here would
 * throw that improvement away before it ever ships. Nothing calls this function yet: it is
 * dead code until a later phase wires session ownership into the host.
 */
export function adoptLegacyState(state: LegacyPersistedState, deps: SessionDeps): AdoptedLegacyState {
	const history = Array.isArray(state.history) ? [...state.history] : [];
	const mode: ChatMode = state.mode === 'edit' ? 'plan' : ((state.mode as ChatMode) || 'ask');
	const provider = state.selectedProvider || undefined;

	const sessions: SessionState[] = Array.isArray(state.sessions) && state.sessions.length
		? state.sessions.map(s => ({
			id: s.id || deps.newId(),
			title: s.title || '',
			messages: Array.isArray(s.messages) ? s.messages : [],
			streaming: false,
			pending: null,
			queue: Array.isArray(s.queue) ? s.queue : [],
			todos: [],
			compactSummary: s.compactSummary,
			compactedUpTo: s.compactedUpTo,
			mode,
		}))
		: (Array.isArray(state.messages) && state.messages.length
			? [{
				id: deps.newId(),
				title: '',
				messages: state.messages,
				streaming: false,
				pending: null,
				queue: [],
				todos: [],
				mode,
			}]
			: []);

	return {
		sessions,
		activeSessionId: sessions[0]?.id ?? '',
		history,
		provider,
	};
}
