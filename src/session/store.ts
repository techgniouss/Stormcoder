/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { stripThinking } from '../persona/thinking';
import { clipArgs, clipResult } from './events';
import { archiveSession, mergeHistory as mergeHistoryList } from './history';
import { ChatMode, HistoryEntry, SessionDeps, SessionState, SessionTodo, SessionWorktree, TranscriptEntry, TranscriptEvent, TranscriptImage, TranscriptWindow } from './types';

/** {@link SessionStore.windowedMessages}'s default tail length when a caller passes no options. */
export const DEFAULT_TAIL_TURNS = 30;
/** {@link SessionStore.windowedMessages}'s default tail size, in UTF-8 bytes of `content`. */
export const DEFAULT_TAIL_BYTES = 48 * 1024;
/** {@link SessionStore.pageMessages}'s default page size when `count` is absent or invalid. */
export const DEFAULT_PAGE_COUNT = 30;

/** The real, non-deterministic {@link SessionDeps} — used unless a test injects its own. */
const REAL_DEPS: SessionDeps = {
	now: () => Date.now(),
	// Mirrors the session id scheme at `media/main.js:75`: 's' + base36 time + random tail.
	newId: () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
};

/** Mints an entry id. Not from {@link SessionDeps}: nothing is ever decided by its value, only by it being the same one. */
export function newTurnId(): string {
	return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** What the model is told about a reply that ends early, so "continue" has something to continue. */
const INTERRUPTED_NOTE: Record<NonNullable<TranscriptEntry['interrupted']>, string> = {
	stopped: '[The user stopped this reply here.]',
	error: '[This reply was cut off here by an error.]',
	closed: '[This reply was cut off here: the app was closed.]',
};

/** One entry as the model gets it: its text, or undefined when the model never sees it (a notice, a tool card, a step with no words). */
export function modelText(m: TranscriptEntry): string | undefined {
	if (m.kind) {
		return undefined;
	}
	if (m.role !== 'assistant') {
		return m.content;
	}
	const parts = [stripThinking(m.content)];
	if (parts[0] && m.interrupted) {
		parts.push(INTERRUPTED_NOTE[m.interrupted]);
	}
	if (m.workNotes) {
		parts.push(`[Tool activity during that turn]\n${m.workNotes}`);
	}
	const text = parts.filter(Boolean).join('\n\n');
	return text || m.images?.length || m.toolCalls?.length ? text : undefined;
}

/** The conversation prefix a compaction was made from; see {@link SessionStore.applyCompaction}. */
export interface CompactionBasis {
	readonly summary: string | undefined;
	readonly upTo: number;
	readonly ids: readonly (string | undefined)[];
}

/** Result of {@link SessionStore.switchSession}. */
export interface SwitchResult {
	readonly activeChanged: boolean;
}

/** Result of {@link SessionStore.closeSession}. */
export interface CloseResult {
	/**
	 * Set when the closed session had a live run in progress. The store has no messaging
	 * channel of its own (see the class doc), so it reports the need to abort rather than
	 * acting on it — the caller owns that session's `AbortController`.
	 */
	readonly abortSessionId?: string;
	/** Whether the active session changed as a result of closing this one. */
	readonly activeChanged: boolean;
	/** Set when closing emptied the session list and a fresh session was created in its place. */
	readonly createdSessionId?: string;
}

/** Result of {@link SessionStore.clearSession}. */
export interface ClearResult {
	/** Set when the cleared session had a live run in progress; see {@link CloseResult.abortSessionId}. */
	readonly abortSessionId?: string;
	/** The session's id after clearing — a fresh id is minted in place. */
	readonly newId: string;
}

/** Ingredients to seed a fresh {@link SessionStore} via {@link SessionStore.hydrate}. */
export interface SessionStoreSnapshot {
	readonly sessions: SessionState[];
	readonly activeSessionId: string;
	readonly history?: readonly HistoryEntry[];
}

/**
 * Host-side owner of live chat sessions: chat tabs, their transcripts, run state, and the
 * archived-conversation history they close into. This is Phase 1a of "remote control" — the
 * end goal is that the extension host, not the webview, owns this state, so it can be driven
 * by more than one client (the desktop webview today, a remote device later). This class has
 * no wiring to either yet: nothing constructs it outside `scripts/test-session-store.mjs`.
 *
 * Ported from the equivalent logic in `media/main.js` (see each method's doc for its source
 * line), adapted in three ways the webview's version didn't need:
 *
 *  - `mode`/`provider`/`model` move from webview-global variables onto each {@link SessionState}
 *    — independently-running tabs sharing one selected provider is exactly the kind of
 *    webview-side global state this refactor exists to retire.
 *  - The store never posts a message and never touches the DOM. Per CLAUDE.md, control flow
 *    should not be driven by events — so where the webview would `vscode.postMessage(...)` or
 *    re-render mid-mutation, a method here returns a small result describing the effect (e.g.
 *    {@link CloseResult}) and leaves deciding what to do about it to the caller.
 *  - Determinism (session ids, run ids, archive timestamps) is injected via {@link SessionDeps}
 *    rather than read from `Date.now()`/`Math.random()` directly, so tests can assert on exact
 *    values instead of "some string" / "some recent number".
 */
export class SessionStore {
	private sessions: SessionState[];
	private activeSessionId: string;
	private history: HistoryEntry[] = [];

	constructor(private readonly deps: SessionDeps = REAL_DEPS) {
		// A store always has at least one session once constructed — every reader (starting
		// with `getActive`) is entitled to assume that, exactly as `cur()` does in the webview.
		const initial = this.buildSession('ask');
		this.sessions = [initial];
		this.activeSessionId = initial.id;
	}

	/** Builds a bare new session object; does not add it to `this.sessions`. */
	private buildSession(mode: ChatMode, title = ''): SessionState {
		return {
			id: this.deps.newId(),
			title,
			messages: [],
			streaming: false,
			pending: null,
			queue: [],
			todos: [],
			mode,
		};
	}

	// ---- Reads -------------------------------------------------------------------

	/** All chat tabs, in tab-strip order. */
	getSessions(): readonly SessionState[] {
		return this.sessions;
	}

	getSession(id: string): SessionState | undefined {
		return this.sessions.find(s => s.id === id);
	}

	getActiveId(): string {
		return this.activeSessionId;
	}

	/** The active session. Always defined — see the class doc's invariant. */
	getActive(): SessionState {
		return this.getSession(this.activeSessionId) ?? this.sessions[0];
	}

	/** Archived conversations, newest first. */
	getHistory(): readonly HistoryEntry[] {
		return this.history;
	}

	// ---- Chat tabs -----------------------------------------------------------------
	// Ported from the "Chat tabs" section of media/main.js (from line 717).

	/**
	 * Opens a new chat tab. Ported from `createSession` at `media/main.js:721`, with one
	 * addition: `mode` seeds the new session's per-tab mode, since the webview version had a
	 * single global `mode` to fall back to and this store does not.
	 */
	createSession(activate = true, mode: ChatMode = 'ask'): SessionState {
		const session = this.buildSession(mode);
		// Like the model, the effort someone works with carries over to the next chat they open.
		const effort = this.getSession(this.activeSessionId)?.effort;
		if (effort) {
			session.effort = effort;
		}
		this.sessions.push(session);
		if (activate) {
			this.activeSessionId = session.id;
		}
		return session;
	}

	/** Ported from `switchSession` at `media/main.js:735`: a no-op if already active or unknown. */
	switchSession(id: string): SwitchResult {
		if (id === this.activeSessionId || !this.sessions.some(s => s.id === id)) {
			return { activeChanged: false };
		}
		this.activeSessionId = id;
		return { activeChanged: true };
	}

	/**
	 * Closes a chat tab. Ported from `closeSession` at `media/main.js:812`: archive first,
	 * splice, and if that emptied the list, open a fresh session so the invariant that a
	 * store always has an active session keeps holding. Where the webview posts `stop` for a
	 * tab that was streaming, this returns {@link CloseResult.abortSessionId} instead — the
	 * store doesn't know how to abort a run, only that this session's caller must.
	 */
	closeSession(id: string): CloseResult {
		const index = this.sessions.findIndex(s => s.id === id);
		if (index === -1) {
			return { activeChanged: false };
		}
		const session = this.sessions[index];
		const abortSessionId = session.streaming ? session.id : undefined;
		this.history = archiveSession(this.history, session, this.deps);
		this.sessions.splice(index, 1);
		if (!this.sessions.length) {
			const created = this.createSession(true);
			return { abortSessionId, activeChanged: true, createdSessionId: created.id };
		}
		if (this.activeSessionId !== id) {
			return { abortSessionId, activeChanged: false };
		}
		this.activeSessionId = this.sessions[Math.min(index, this.sessions.length - 1)].id;
		return { abortSessionId, activeChanged: true };
	}

	/**
	 * Clears a chat tab's conversation in place. Ported from `clearChat` at
	 * `media/main.js:2034`: archive, then mint a new id in place — a fresh id (not a fresh
	 * session object) so the archived copy just made stays its own history entry instead of
	 * being overwritten the next time this same tab is archived.
	 */
	clearSession(id: string): ClearResult | undefined {
		const session = this.getSession(id);
		if (!session) {
			return undefined;
		}
		const abortSessionId = session.streaming ? session.id : undefined;
		this.history = archiveSession(this.history, session, this.deps);
		// The new conversation may work in the same worktree; the archived one keeps its own record of it.
		const newId = this.deps.newId();
		if (this.activeSessionId === session.id) {
			this.activeSessionId = newId;
		}
		session.id = newId;
		session.messages = [];
		session.title = '';
		session.pending = null;
		session.streaming = false;
		session.todos = [];
		session.compactSummary = undefined;
		session.compactedUpTo = 0;
		if (session.runNotes !== undefined) { session.runNotes = undefined; }
		return { abortSessionId, newId };
	}

	/**
	 * Reopens a saved conversation from history as a live tab. Ported from `restoreChat` at
	 * `media/main.js:799`. `mode` seeds the reopened session's per-tab mode — see
	 * {@link createSession}.
	 */
	restoreSession(historyId: string, mode: ChatMode = 'ask'): SessionState | undefined {
		const index = this.history.findIndex(h => h.id === historyId);
		if (index === -1) {
			return undefined;
		}
		const listed = this.history[index];
		const entry = listed.messages ? listed : this.loadHistory?.(historyId);
		if (!entry?.messages) {
			return undefined; // its file cannot be read right now: it stays in the list
		}
		this.history.splice(index, 1);
		const session: SessionState = {
			id: entry.id,
			title: listed.title,
			messages: entry.messages,
			streaming: false,
			pending: null,
			queue: [],
			todos: [],
			mode,
			...(entry.compactSummary ? { compactSummary: entry.compactSummary, compactedUpTo: entry.compactedUpTo } : {}),
			...(entry.provider ? { provider: entry.provider } : {}),
			...(entry.model ? { model: entry.model } : {}),
			...(entry.worktree ? { worktree: entry.worktree } : {}),
		};
		this.sessions.push(session);
		this.activeSessionId = session.id;
		return session;
	}

	// ---- History ---------------------------------------------------------------

	/** Reads an archived conversation whose messages are not in memory; see {@link HistoryEntry.messages}. */
	private loadHistory: ((id: string) => HistoryEntry | undefined) | undefined;

	/** Says where the messages of archived conversations are read from. */
	setHistoryLoader(load: (id: string) => HistoryEntry | undefined): void {
		this.loadHistory = load;
	}

	/** Renames an archived conversation or pins it to the top. Returns whether it exists. */
	updateHistory(historyId: string, change: { title?: string; pinned?: boolean }): boolean {
		const entry = this.history.find(h => h.id === historyId);
		if (!entry) {
			return false;
		}
		if (change.title !== undefined) {
			entry.title = change.title;
		}
		if (change.pinned !== undefined) {
			entry.pinned = change.pinned || undefined;
		}
		return true;
	}

	/**
	 * Saves a copy of a chat as it is now to History, under an id of its own, and leaves the chat
	 * alone. Taken before "Edit and resend" cuts it back, so the version being replaced is kept.
	 */
	archiveCopy(sessionId: string, suffix: string): void {
		const session = this.getSession(sessionId);
		if (session) {
			const title = session.title || 'Untitled chat';
			this.history = archiveSession(this.history, { ...session, id: this.deps.newId(), title: title.endsWith(suffix) ? title : title + suffix, messages: session.messages.slice() }, this.deps);
		}
	}

	/** Merges an incoming archive (typically the host's persisted copy) into this store's. */
	mergeHistory(incoming: readonly HistoryEntry[]): void {
		this.history = mergeHistoryList(this.history, incoming);
	}

	/**
	 * Removes one archived conversation. Returns whether it existed. The History panel's delete
	 * used to send its whole list back instead, which this store could only *merge* — a union —
	 * so the entry survived here and was written back to disk by the next archive save.
	 */
	deleteHistory(historyId: string): boolean {
		const before = this.history.length;
		this.history = this.history.filter(h => h.id !== historyId);
		return this.history.length !== before;
	}

	// ---- Shadow mode (Phase 1b) --------------------------------------------------
	// The methods below exist for `chatViewProvider.ts`'s shadow-mode wiring: the host builds
	// its own copy of session state from traffic it already sees, while the webview stays
	// authoritative. Every one of them is a plain mutation with no decision attached — the
	// store itself never reads any of this back to influence what gets sent to a model.

	/**
	 * Creates (or finds) a session keyed by a caller-supplied id, rather than one this store
	 * mints itself. {@link createSession} always calls `deps.newId()` because a live tab is
	 * something this store owns end to end; a shadow copy is the opposite of that — it exists
	 * to mirror an id the webview already minted, not to choose its own. Does not touch
	 * `activeSessionId`: the shadow copy has no visible "active tab" of its own.
	 */
	seedSession(id: string, mode: ChatMode): SessionState {
		const existing = this.getSession(id);
		if (existing) {
			return existing;
		}
		const session: SessionState = { ...this.buildSession(mode), id };
		this.sessions.push(session);
		return session;
	}

	/**
	 * Replaces a session's transcript wholesale. Used after a divergence check (or a seed) to
	 * resync the host's copy to what the webview just sent — the webview stays authoritative
	 * through Phase 1b, so this measures drift per turn instead of letting it accumulate.
	 */
	replaceMessages(sessionId: string, messages: TranscriptEntry[]): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.messages = messages;
		}
	}

	/**
	 * Records the mode/provider/model a send chose for its session. The real webview does not
	 * carry these per session yet at all — see the `mode`/`provider`/`model` fields' doc on
	 * {@link SessionState}, which are still webview-global today — so this is this store's own
	 * best-effort snapshot of what a later phase's per-tab fields would hold, taken from what
	 * `chatViewProvider.ts` actually used for this send. Deliberately separate from
	 * {@link beginRun}: that method's contract is ported from the webview's real `sendText` and
	 * should not gain fields the webview itself does not set.
	 */
	setSessionConfig(sessionId: string, mode: ChatMode, provider: string | undefined, model: string | undefined): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.mode = mode;
			session.provider = provider;
			session.model = model;
		}
	}

	/** Sets how hard a chat's model is asked to think; returns whether that changed anything. */
	setEffort(sessionId: string, effort: SessionState['effort']): boolean {
		const session = this.getSession(sessionId);
		if (!session || session.effort === effort) {
			return false;
		}
		session.effort = effort;
		return true;
	}

	// ---- Sending / compaction ----------------------------------------------------

	/**
	 * The entries the model sees, in order. Everything that counts turns (what a compaction
	 * replaced, which turns can still be edited, what is sent) counts exactly these: a step that
	 * was only reasoning used to be counted by one and dropped by the other, so a compacted chat
	 * was summarised again on every send.
	 */
	private sendable(session: SessionState): TranscriptEntry[] {
		return session.messages.filter(m => !m.kind && modelText(m) !== undefined);
	}

	/**
	 * The messages actually sent as conversation history: the compacted summary (if any)
	 * followed by the un-compacted tail, as plain role/content/images. What was attached to an
	 * earlier turn is part of that turn. The newest user turn's attachments are left out: the send
	 * that delivers it places them itself, where they can be cut to fit.
	 */
	sendableMessages(sessionId: string): TranscriptEntry[] {
		const session = this.getSession(sessionId);
		if (!session) {
			return [];
		}
		const tail = this.sendable(session).slice(session.compactedUpTo || 0);
		const out = tail.map((m, i): TranscriptEntry => {
			const attached = i === tail.length - 1 ? [] : (m.attachments ?? []).filter(a => a.content);
			const text = modelText(m) ?? '';
			return {
				role: m.role,
				content: attached.length ? `${text}\n\n${attached.map(a => `[Attached: ${a.label}]\n${a.content}`).join('\n\n')}` : text,
				...(m.images?.length ? { images: m.images } : {}),
				...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
				...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
				...(m.fromAgentSession ? { fromAgentSession: m.fromAgentSession } : {}),
			};
		});
		return session.compactSummary ? [{ role: 'user', content: session.compactSummary }, ...out] : out;
	}

	/** The run each entry of {@link sendableMessages} belongs to, in the same order; none for a summary and for turns no run made. */
	sendableRunIds(sessionId: string): (string | undefined)[] {
		const session = this.getSession(sessionId);
		if (!session) {
			return [];
		}
		const tail = this.sendable(session).slice(session.compactedUpTo || 0).map(m => m.runId);
		return session.compactSummary ? [undefined, ...tail] : tail;
	}

	/** What {@link sendableMessages} returns now, by id: taken before a compaction starts, checked when it is applied. */
	compactionBasis(sessionId: string): CompactionBasis | undefined {
		const session = this.getSession(sessionId);
		return session && { summary: session.compactSummary, upTo: session.compactedUpTo || 0, ids: this.sendable(session).map(m => m.id) };
	}

	/**
	 * Records the result of a compaction round and returns whether it was applied.
	 *
	 * `replaced` counts messages from the start of the payload {@link sendableMessages} last
	 * returned — the previous summary turn (when one existed) followed by the un-compacted
	 * tail. That payload's first user-role message is always index 0 of the underlying
	 * transcript: either the old summary turn, or (on the very first compaction) the
	 * transcript's own first turn, which every session opens with. The host keeps that one
	 * leading message verbatim ahead of its new summary, so the untouched prefix is 1 message
	 * when there was no prior summary and 0 when there was (the old summary turn is itself
	 * what this response supersedes). Advancing `compactedUpTo` by `replaced` plus that prefix
	 * lines the next tail up with exactly the "recent turns" window the host just kept —
	 * otherwise one boundary message would be resent raw every round, re-growing on top of
	 * what the summary already covers.
	 *
	 * With `basis`, a summary of turns that are no longer there (the chat was edited or compacted
	 * by someone else while the model wrote it) is refused: applying it would hide newer turns.
	 */
	applyCompaction(sessionId: string, summary: string | undefined, replaced: number, basis?: CompactionBasis): boolean {
		const session = this.getSession(sessionId);
		if (!session) {
			return false;
		}
		const upTo = session.compactedUpTo || 0;
		const real = this.sendable(session);
		const next = Math.min(real.length, upTo + Math.max(0, replaced || 0) + (session.compactSummary ? 0 : 1));
		if (basis && (basis.upTo !== upTo || basis.summary !== session.compactSummary
			|| real.slice(0, next).some((m, i) => m.id !== basis.ids[i]))) {
			return false;
		}
		session.compactedUpTo = next;
		session.compactSummary = summary ? summary : session.compactSummary;
		return true;
	}

	/** See {@link SessionSummary.compactedBefore}. */
	compactedBefore(sessionId: string): string | undefined {
		const session = this.getSession(sessionId);
		return session?.compactedUpTo ? this.sendable(session)[session.compactedUpTo]?.id ?? '' : undefined;
	}

	/**
	 * Whether the prompt `turnId` names can be sent again in a different wording:
	 *
	 *  - `busy`: a run is in flight, and its turns are still being appended.
	 *  - `not-a-prompt`: it is not a prompt the user typed and that started a run (an assistant
	 *    turn, a notice, a correction typed mid-run, a message another chat's agent delivered,
	 *    an editor action's turn), or this chat has no such turn.
	 *  - `compacted`: the prompt is already folded into the compaction summary, which would
	 *    go on describing turns that no longer exist.
	 */
	editProblem(sessionId: string, turnId: string): 'ok' | 'missing' | 'busy' | 'not-a-prompt' | 'compacted' {
		const session = this.getSession(sessionId);
		if (!session) {
			return 'missing';
		}
		if (session.streaming) {
			return 'busy';
		}
		const entry = turnId ? session.messages.find(m => m.id === turnId) : undefined;
		if (!entry || entry.role !== 'user' || entry.kind || entry.steering || entry.fromAgentSession || entry.fromEditor) {
			return 'not-a-prompt';
		}
		return this.sendable(session).indexOf(entry) < (session.compactedUpTo || 0) ? 'compacted' : 'ok';
	}

	/**
	 * Cuts a session's transcript back to just before the prompt `turnId`, so that prompt can be
	 * sent again. Changes nothing unless {@link editProblem} says the cut is safe. Files are not
	 * touched: undoing what a run changed stays the Undo bar's job.
	 */
	truncateForEdit(sessionId: string, turnId: string): 'ok' | 'missing' | 'busy' | 'not-a-prompt' | 'compacted' {
		const problem = this.editProblem(sessionId, turnId);
		const session = this.getSession(sessionId);
		if (problem !== 'ok' || !session) {
			return problem;
		}
		session.messages = session.messages.slice(0, session.messages.findIndex(m => m.id === turnId));
		session.pending = null;
		session.todos = [];
		return 'ok';
	}

	// ---- Transcript, queue, todos, run state ---------------------------------------

	/**
	 * The tail of a session's transcript a client is caught up with — on `ready`/`sync`/tab
	 * switch — without shipping the whole thing. Per the "remote control" plan's "Catch-up"
	 * section: takes messages from the end, accumulating until either `tailTurns` messages have
	 * been collected or `tailBytes` (summed UTF-8 byte length of each entry's `content`, mirroring
	 * the byte-measuring approach `remoteSink.ts`'s `truncateUtf8` uses for the same reason — this
	 * module stays `vscode`-free and does not import from `remote/`) would be exceeded by
	 * including one more entry — whichever binds first. The most recent entry is always included
	 * even alone over `tailBytes`, the same floor `agent/context.ts`'s `trimMessages` applies to a
	 * single oversized tool result, rather than a caller ever seeing an empty window on a
	 * non-empty session. Pass `Infinity` for either bound to request the whole transcript through
	 * this same path — `restoreSession`'s caller (a whole archived conversation reopened as a
	 * live tab, where windowing would contradict the point of restoring it) uses exactly that
	 * instead of a second, unwindowed code path.
	 */
	windowedMessages(sessionId: string, options?: { tailTurns?: number; tailBytes?: number; events?: boolean }): TranscriptWindow {
		const shown = this.shownMessages(sessionId, options?.events === true);
		const total = shown.length;
		const tailTurns = options?.tailTurns ?? DEFAULT_TAIL_TURNS;
		const tailBytes = options?.tailBytes ?? DEFAULT_TAIL_BYTES;
		const messages: TranscriptEntry[] = [];
		let bytes = 0;
		for (let i = total - 1; i >= 0; i--) {
			if (messages.length >= tailTurns) {
				break;
			}
			const entryBytes = Buffer.byteLength(shown[i].content, 'utf8');
			if (messages.length > 0 && bytes + entryBytes > tailBytes) {
				break;
			}
			messages.push(shown[i]);
			bytes += entryBytes;
		}
		messages.reverse();
		const from = total - messages.length;
		return { messages, from, truncated: from > 0, total };
	}

	/**
	 * A transcript as a client gets it. Tool calls and other events only with `events`: the desktop
	 * window rebuilds its cards from them, while a phone gets each one live and pages through the
	 * conversation alone. Attached text stays here (the client shows its label), and so do the
	 * notes kept for the model, with the wordless entry that may carry them.
	 */
	private shownMessages(sessionId: string, events: boolean): TranscriptEntry[] {
		const silent = (m: TranscriptEntry): boolean => m.role === 'assistant' && !m.kind && !m.content && !m.images?.length;
		return (this.getSession(sessionId)?.messages ?? []).filter(m => (events || m.kind !== 'event') && !silent(m)).map(m => {
			if (!m.attachments && m.workNotes === undefined) {
				return m;
			}
			const { workNotes: _notes, attachments, ...rest } = m;
			return attachments ? { ...rest, attachments: attachments.map(a => ({ label: a.label })) } : rest;
		});
	}

	/**
	 * One backward page of a session's transcript, for `fetchTranscript`'s scroll-up paging —
	 * the counterpart to {@link windowedMessages}'s forward tail. `before` is an index into the
	 * *full* transcript: the point to page backward from, so the reply holds messages strictly
	 * before it. `count` defaults to {@link DEFAULT_PAGE_COUNT} when absent or not a positive
	 * number. `before <= 0` or an unknown `sessionId` returns an empty page (`truncated: false`)
	 * rather than throwing, so a client that has paged all the way back gets a clean "nothing
	 * more" signal instead of an error to handle specially.
	 */
	pageMessages(sessionId: string, options: { before: number; count?: number }): TranscriptWindow {
		const shown = this.shownMessages(sessionId, false);
		const total = shown.length;
		if (!this.getSession(sessionId) || options.before <= 0) {
			return { messages: [], from: Math.max(0, options.before), truncated: false, total };
		}
		const count = options.count && options.count > 0 ? options.count : DEFAULT_PAGE_COUNT;
		const end = Math.min(options.before, total);
		const start = Math.max(0, end - count);
		return { messages: shown.slice(start, end), from: start, truncated: start > 0, total };
	}

	/**
	 * Appends one turn to a session's transcript. When it is the first non-notice user
	 * message in a still-untitled session, this also derives the tab title from it — the
	 * same "first message becomes the title" step `sendText` performs inline at
	 * `media/main.js:1959-1961` (truncated to 27 characters plus an ellipsis; that differs
	 * from the plain 28-character slice `archiveSession`'s own title *fallback* uses for a
	 * session that never got titled this way).
	 */
	appendMessage(sessionId: string, entry: TranscriptEntry): TranscriptEntry | undefined {
		const session = this.getSession(sessionId);
		if (!session) {
			return undefined;
		}
		// An id a client chose for its own echo is kept, unless something here already has it.
		const taken = !!entry.id && session.messages.some(m => m.id === entry.id);
		const stored: TranscriptEntry = { ...entry, id: entry.id && !taken ? entry.id : newTurnId() };
		session.messages.push(stored);
		if (!session.title && entry.role === 'user' && !entry.kind && entry.content) {
			session.title = entry.content.length > 28 ? entry.content.slice(0, 27) + '…' : entry.content;
		}
		return stored;
	}

	/** Takes back a user turn that was shown but never delivered. Returns whether it was there. */
	removeTurn(sessionId: string, turnId: string): boolean {
		const session = this.getSession(sessionId);
		const at = session && turnId ? session.messages.findIndex(m => m.id === turnId && m.role === 'user') : -1;
		if (!session || at < 0) {
			return false;
		}
		session.messages.splice(at, 1);
		return true;
	}

	/** Adds a display-only record of something the current run did. */
	appendEvent(sessionId: string, runId: string | undefined, event: TranscriptEvent): void {
		const kept: TranscriptEvent = event.type === 'tool' ? { ...event, args: clipArgs(event.args) } : event;
		this.appendMessage(sessionId, { role: 'tool', content: '', kind: 'event', ...(runId ? { runId } : {}), event: kept });
	}

	/** Completes the record of a tool call with its (bounded) result. */
	finishTool(sessionId: string, callId: string, result: string, isError: boolean, change?: { diff: string; added: number; removed: number }): void {
		const messages = this.getSession(sessionId)?.messages ?? [];
		for (let i = messages.length - 1; i >= 0; i--) {
			const event = messages[i].event;
			if (event?.type === 'tool' && event.id === callId) {
				event.running = undefined;
				event.result = clipResult(result);
				event.isError = isError || undefined;
				if (change) {
					event.diff = clipResult(change.diff);
					event.added = change.added;
					event.removed = change.removed;
				}
				return;
			}
		}
	}

	/** Marks a run's file changes as undone, for the card that lists them. */
	markUndone(sessionId: string, runId: string): void {
		for (const { event } of this.getSession(sessionId)?.messages ?? []) {
			if (event?.type === 'changes' && event.runId === runId) {
				event.undone = true;
			}
		}
	}

	/**
	 * Tells the model, with the chat's next message, about something the user did after its last
	 * answer (pressed Undo). Kept with that answer, so it is saved with the chat.
	 */
	noteForModel(sessionId: string, text: string): void {
		const session = this.getSession(sessionId);
		if (!session) {
			return;
		}
		const last = session.messages.findLast(m => !m.kind);
		if (last?.role === 'assistant') {
			last.workNotes = last.workNotes ? `${last.workNotes}\n${text}` : text;
		} else {
			session.messages.push({ id: newTurnId(), role: 'assistant', content: '', workNotes: text });
		}
	}

	/** Adds streamed text to the reply in progress. */
	appendPending(sessionId: string, delta: string): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.pending = (session.pending ?? '') + delta;
		}
	}

	/** Forgets the reply in progress: its final text has been recorded, or a new one is starting. */
	clearPending(sessionId: string): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.pending = null;
		}
	}

	/** Records what had been said of a reply that will not be finished, so neither side loses it. */
	keepPending(sessionId: string, runId: string | undefined, interrupted: NonNullable<TranscriptEntry['interrupted']>): void {
		const session = this.getSession(sessionId);
		const text = session?.pending?.trim();
		if (session) {
			session.pending = null;
		}
		if (text) {
			this.appendMessage(sessionId, { role: 'assistant', content: text, interrupted, ...(runId ? { runId } : {}) });
		}
	}

	/**
	 * Attaches a run's tool-activity digest to that run's last reply, so the next send carries what
	 * it read, changed and executed. A run that ended without a word (many models call tools
	 * silently, and then the user presses Stop) gets an entry of its own for it, placed where the
	 * run was: on another run's reply it would replace that run's record.
	 */
	attachWorkNotes(sessionId: string, notes: string, runId?: string): void {
		const session = this.getSession(sessionId);
		if (!session || !notes.trim()) {
			return;
		}
		const mine = (m: TranscriptEntry): boolean => !runId || m.runId === runId;
		const entry = session.messages.slice().reverse().find(m => m.role === 'assistant' && !m.kind && mine(m));
		if (entry) {
			entry.workNotes = notes;
			return;
		}
		if (runId) {
			let at = session.messages.length;
			while (at > 0 && session.messages[at - 1].runId !== runId) { at--; }
			session.messages.splice(at || session.messages.length, 0, { id: newTurnId(), runId, role: 'assistant', content: '', workNotes: notes });
		}
	}

	/**
	 * Appends assembled images from a remote `attachImage` upload (Phase 6c) to a session's
	 * pending-images queue, awaiting the next `send`. A no-op for an unknown session id,
	 * matching {@link setTodos}/{@link setQueue}'s existing pattern — a remote client that
	 * uploads before its session exists on the host has nowhere for these to land, and
	 * silently dropping is preferable to throwing out of a chunk-reassembly callback.
	 */
	addPendingImages(sessionId: string, images: TranscriptImage[]): void {
		const session = this.getSession(sessionId);
		if (!session) {
			return;
		}
		session.pendingImages = [...(session.pendingImages ?? []), ...images];
	}

	/**
	 * Returns and clears a session's pending images. `handleSend` calls this once per send and
	 * merges the result into the new turn's own `images` — see {@link SessionState.pendingImages}'s
	 * doc for why the host holds this rather than any one client.
	 */
	takePendingImages(sessionId: string): TranscriptImage[] | undefined {
		const session = this.getSession(sessionId);
		const images = session?.pendingImages;
		if (session) {
			session.pendingImages = undefined;
		}
		return images;
	}

	/** Queues a follow-up message, sent once the session's current run finishes. */
	enqueue(sessionId: string, text: string): void {
		this.getSession(sessionId)?.queue.push(text);
	}

	/** Pops the next queued follow-up, or `undefined` if the queue is empty. */
	dequeue(sessionId: string): string | undefined {
		return this.getSession(sessionId)?.queue.shift();
	}

	/**
	 * Replaces a session's queued follow-ups wholesale, unlike {@link enqueue}/{@link dequeue}'s
	 * incremental push/shift. Used by a client (e.g. a remote client re-ordering or clearing its
	 * own queue) that wants to set the whole list in one message rather than a sequence of them.
	 */
	setQueue(sessionId: string, queue: string[]): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.queue = queue;
		}
	}

	/** Records (or, with `undefined`, forgets) the git worktree a chat works in. */
	setWorktree(sessionId: string, worktree: SessionWorktree | undefined): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.worktree = worktree;
		}
	}

	/** Replaces a session's task checklist (see `media/main.js`'s `todos` message handler). */
	setTodos(sessionId: string, todos: SessionTodo[]): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.todos = todos;
		}
	}

	/**
	 * Marks a session's run as started: remembers which mode started it (mid-run input later
	 * needs this to know whether to steer or queue), resets `steerable` to true (assumed
	 * steerable until the caller learns otherwise for a turn answered without an agent loop),
	 * and records which run it is, so stragglers from a superseded run can be told apart from the
	 * current one. `runId` is the id the client that started the run stamps its messages with:
	 * every `sessions` push hands this value back to it, and an id of our own there made the
	 * client drop the rest of the run as somebody else's.
	 */
	beginRun(sessionId: string, mode: ChatMode, runId: string = this.deps.newId()): string | undefined {
		const session = this.getSession(sessionId);
		if (!session) {
			return undefined;
		}
		session.runMode = mode;
		session.steerable = true;
		session.streaming = true;
		session.runId = runId;
		session.runStartedAt = this.deps.now();
		session.runNotes = undefined;
		session.pending = null;
		return session.runId;
	}

	/**
	 * Marks a session's run as finished: keeps what was said of a reply that was cut short and
	 * closes tool calls that never reported back. With `runId`, a no-op when a newer run has
	 * taken the chat over. Draining the queue is the caller's job (see {@link dequeue}), since
	 * resuming with the next queued message means starting a new run, which is a decision the
	 * store does not make on its own.
	 */
	endRun(sessionId: string, runId?: string, how: NonNullable<TranscriptEntry['interrupted']> = 'stopped'): void {
		const session = this.getSession(sessionId);
		if (!session || (runId && session.runId && session.runId !== runId)) {
			return;
		}
		this.keepPending(sessionId, session.runId, how);
		for (const { event } of session.messages) {
			if (event?.type === 'tool' && event.running) {
				event.running = undefined;
				event.stopped = true;
			}
		}
		session.streaming = false;
		session.runStartedAt = undefined;
		session.runNotes = undefined;
	}

	/** Mirrors `s.steerable = !!msg.steerable;` at `media/main.js:2651`. */
	setSteerable(sessionId: string, steerable: boolean): void {
		const session = this.getSession(sessionId);
		if (session) {
			session.steerable = steerable;
		}
	}

	// ---- Bulk state (persistence) -------------------------------------------------

	/**
	 * Replaces this store's sessions/history/active id wholesale. Used to seed a store from
	 * data recovered by `persistence.ts` (a loaded `PersistedState`, or `adoptLegacyState`'s
	 * output). Nothing calls this yet in Phase 1a — a later phase wires it to the extension's
	 * own persisted state at construction time.
	 */
	hydrate(snapshot: SessionStoreSnapshot): void {
		this.sessions = snapshot.sessions.length ? snapshot.sessions : [this.buildSession('ask')];
		this.activeSessionId = this.sessions.some(s => s.id === snapshot.activeSessionId)
			? snapshot.activeSessionId
			: this.sessions[0].id;
		if (snapshot.history) {
			this.history = [...snapshot.history];
		}
	}
}
