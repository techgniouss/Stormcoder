/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ContextUsage } from '../agent/contextUsage';
import type { ReasoningEffort } from '../providers/types';

/**
 * Shared types for the host-side session store (`src/session/`).
 *
 * Nothing here imports `vscode`. This is Phase 1a of "remote control": the host is meant to
 * own live chat sessions instead of the webview, and these types describe that ownership
 * independently of both the extension host API and the webview's DOM-bound `main.js`. A later
 * phase wires `SessionStore` into `chatViewProvider.ts`; until then these types (and the
 * modules built on them) are exercised only by `scripts/test-session-store.mjs`.
 */

/**
 * The chat modes a session can run in. Mirrors `ChatMode` in `chatViewProvider.ts` exactly —
 * 'ask' (read-only Q&A), 'plan' (plan the requirement, no changes), 'agent' (full tool loop),
 * and 'edit', which survives only as the internal mode behind the inline Fix/Doc/Optimize/Edit
 * code actions and is never user-selectable from the mode picker.
 */
export type ChatMode = 'ask' | 'plan' | 'edit' | 'agent';

/** A single image attached to a transcript entry, already downscaled/re-encoded client-side. */
export interface TranscriptImage {
	readonly mimeType: string;
	/** Base64-encoded image data, without the `data:...;base64,` prefix. */
	readonly data: string;
}

/**
 * One phase of an Auto-mode run (plan / implementation / review), attached to a `kind: 'auto'`
 * transcript entry so the transcript can show which model actually answered each phase.
 * Mirrors the `AutoPhase` typedef near the top of `media/main.js`.
 */
export interface TranscriptPhase {
	readonly role: string;
	readonly label?: string;
	readonly provider?: string;
	readonly model?: string;
	readonly source?: string;
}

/** A single tool/function call requested by the model, as recorded in a transcript entry. */
export interface TranscriptToolCall {
	readonly id: string;
	readonly name: string;
	readonly args: Record<string, unknown>;
}

/** Text the user attached to a turn (a pasted log, a file, the files named with `@`). */
export interface TranscriptAttachment {
	readonly label: string;
	/** Absent in what is sent to a client, which only shows that something was attached. */
	readonly content?: string;
}

/** One file a run changed, as its row in the chat shows it. */
export interface ChangedFile {
	readonly path: string;
	readonly created?: boolean;
	readonly added?: number;
	readonly removed?: number;
}

/**
 * Something that happened during a run and is shown in the transcript without being part of the
 * conversation: a tool call (with a bounded copy of its result), an Auto phase starting, or how
 * an approval or question was settled. Carried by entries of `kind: 'event'`.
 */
export type TranscriptEvent =
	| {
		readonly type: 'tool';
		readonly id: string;
		readonly name: string;
		readonly args?: Record<string, unknown>;
		readonly parentCallId?: string;
		result?: string;
		isError?: boolean;
		running?: boolean;
		stopped?: boolean;
		/** What a file write changed, for its row in the chat: the (bounded) diff and the exact line counts. */
		diff?: string;
		added?: number;
		removed?: number;
	}
	/** A run ended; `ms` is how long it took. */
	| { readonly type: 'run'; readonly ms?: number }
	/** The files a run changed, and whether that was undone since. */
	| { readonly type: 'changes'; readonly runId: string; readonly files: readonly ChangedFile[]; undone?: boolean }
	| { readonly type: 'phase'; readonly label?: string; readonly provider?: string; readonly model?: string; readonly source?: string }
	| { readonly type: 'prompt'; readonly id: string; readonly summary: string; readonly subject: string; readonly detail: string };

/**
 * One turn in a session's conversation. Mirrors the webview's `Msg` typedef (see the JSDoc
 * near the top of `media/main.js`) plus the tool-call fields `ChatMessage` carries in
 * `src/providers/types.ts` — `toolCalls` on an assistant turn that invoked tools, `toolCallId`
 * on the matching tool-result turn — so one entry shape can hold both what the webview renders
 * today and the tool round-trips a later phase needs the host to keep.
 *
 * `kind` is set only on UI notices ('info' / 'error') and Auto-mode run summaries ('auto');
 * entries with a `kind` are never sent to a model — see {@link SessionStore.sendableMessages}.
 */
export interface TranscriptEntry {
	/**
	 * Names this entry for as long as the chat exists. Editing, retrying and taking back a turn
	 * all go by this id: a position means something different to each side, since either may
	 * hold entries the other has not seen yet. The store gives one to every entry.
	 */
	readonly id?: string;
	/** The run that wrote this entry (its user turn, replies, notices and tool calls). */
	readonly runId?: string;
	readonly role: 'user' | 'assistant' | 'tool';
	content: string;
	readonly images?: TranscriptImage[];
	readonly attachments?: TranscriptAttachment[];
	readonly kind?: 'info' | 'error' | 'auto' | 'event';
	/** What happened, on an entry of `kind: 'event'`. */
	readonly event?: TranscriptEvent;
	/** A user turn typed into a run that was already going. The model sees it like any other. */
	readonly steering?: boolean;
	/** Why this reply ends where it does: the user stopped it, it failed, or the app closed. */
	readonly interrupted?: 'stopped' | 'error' | 'closed';
	/** On a notice: offer to carry on with the run that ended there. */
	readonly action?: 'continue';
	/** On an error about a model the provider no longer has: the one to switch to. */
	readonly switchModel?: { readonly provider: string; readonly model: string };
	readonly phases?: TranscriptPhase[];
	readonly toolCalls?: TranscriptToolCall[];
	readonly toolCallId?: string;
	/**
	 * Set on a `role: 'user'` turn delivered by another chat tab's agent via
	 * `send_agent_message` (see `agentRunner.ts`'s `AgentA2A`), so the webview can render it
	 * distinctly (`media/main.js`'s `renderAll`, mirroring the `.steering` class pattern).
	 * Deliberately NOT a `kind` — the whole point of agent-to-agent delivery is that the
	 * receiving model actually sees the message on its next turn, and a `kind` would exclude
	 * it from {@link SessionStore.sendableMessages} same as an 'info'/'error' notice.
	 */
	readonly fromAgentSession?: { readonly id: string; readonly title: string };
	/**
	 * Set on a user turn an editor action wrote (Explain/Fix/… on a selection): its content
	 * embeds the desktop's selected code, which is kept off remote devices — `remoteSink.ts`'s
	 * `redactForRemote` replaces it, live and in every transcript sent to a phone.
	 */
	readonly fromEditor?: boolean;
	/**
	 * A compact digest of the tool calls the run made, attached to the run's last assistant
	 * turn. Never rendered: it exists so the next send still knows which files were read or
	 * changed and which commands ran, instead of only the prose the model narrated.
	 */
	workNotes?: string;
	/**
	 * Set on the notice a `show_page` call leaves in the transcript: which stored page to
	 * show there. The entry has `kind: 'info'`, so the page is never sent to a model.
	 */
	readonly page?: { readonly id: string; readonly title: string };
}

/** A task-checklist item the agent loop tracks for a run, rendered as the session's todo panel. */
export interface SessionTodo {
	readonly content: string;
	readonly status: 'pending' | 'in_progress' | 'completed';
}

/**
 * A slice of one session's transcript, as returned by {@link SessionStore.windowedMessages} and
 * {@link SessionStore.pageMessages} and shipped verbatim (plus `type`/`sessionId`) as a
 * `transcript` wire message — see the "remote control" plan's "Catch-up" section. `from` is the
 * slice's starting index into the *full* transcript (not 0, unless the slice starts at the
 * beginning); `total` is always the full session's message count, regardless of how much of it
 * `messages` holds, so a client can render "showing last N of total". `truncated` means "there
 * is more transcript before `from`" — for a tail window that's older history; for a backward
 * page it's "still older messages before this page".
 */
export interface TranscriptWindow {
	readonly messages: TranscriptEntry[];
	readonly from: number;
	readonly truncated: boolean;
	readonly total: number;
}

/**
 * One chat tab's full live state, including its transcript. Mirrors `Session` at
 * `media/main.js:38`, with three fields the webview currently holds globally moved onto the
 * session instead — `mode`, `provider` and `model` are per-tab in this target design, since
 * independently-running tabs having to share one selected provider is exactly the kind of
 * webview-side global state this refactor exists to retire.
 */
export interface SessionState {
	/**
	 * Mutable, not `readonly`: {@link SessionStore.clearSession} mints a fresh id in place
	 * (matching `clearChat`'s `s.id = newSessionId()` at `media/main.js:2043`) rather than
	 * replacing the session object, so a caller's existing reference stays valid.
	 */
	id: string;
	title: string;
	messages: TranscriptEntry[];
	streaming: boolean;
	pending: string | null;
	queue: string[];
	todos?: SessionTodo[];
	runId?: string;
	runMode?: ChatMode;
	steerable?: boolean;
	/** When the current run started. */
	runStartedAt?: number;
	/** What the current run has read, changed and run so far, kept for a run that never gets to its end. */
	runNotes?: string;
	compactSummary?: string;
	compactedUpTo?: number;
	mode: ChatMode;
	provider?: string;
	model?: string;
	/** How hard this chat's model is asked to think; absent is the model's own default. */
	effort?: ReasoningEffort;
	/**
	 * This chat's own git worktree, when it was started in one: the agent's tools are confined
	 * to `path` instead of the project folder for every run of this chat. Absent for an
	 * ordinary chat. `path` is a local detail and is never sent to a remote client.
	 */
	worktree?: SessionWorktree;
	/**
	 * Images assembled from a remote client's chunked `attachImage` upload (Phase 6c),
	 * awaiting the session's next `send`. The host, not any one client, owns this queue — the
	 * point of the Phase 2 ownership flip was moving state like this off the client, and a
	 * remote client has no local "composer draft" of its own to hold it in the way the
	 * desktop webview's `pendingImages` array does. `SessionStore.appendMessage`'s caller
	 * merges this into the appended turn's own `images` and clears it; never sent to a model
	 * or a remote sink on its own, so both `toSessionSummary` functions (`chatViewProvider.ts`
	 * and `snapshot.ts`) deliberately leave it out of the field list they build a
	 * {@link SessionSummary} from, even though the type itself does not forbid it.
	 */
	pendingImages?: TranscriptImage[];
}

/** Where a worktree chat works: the folder, and the branch checked out in it. */
export interface SessionWorktree {
	readonly path: string;
	readonly branch: string;
}

/**
 * A {@link SessionState} without its transcript. This is what a later phase sends over the
 * wire to a remote client (or renders in a tab strip) — typing it separately means a
 * transcript can never be included in that payload by accident.
 */
export type SessionSummary = Omit<SessionState, 'messages'> & {
	/**
	 * Id of the first turn that is not folded into the compaction summary: turns before it can no
	 * longer be edited. Absent when nothing was compacted, empty when everything was.
	 */
	compactedBefore?: string;
	/** What fills its context, as of its last request; absent until it made one. */
	contextUsage?: ContextUsage;
	/** The files the chat's last run changed, while that can still be undone. */
	undo?: { readonly runId: string; readonly files: string[] };
};

/**
 * One archived conversation, newest first. Mirrors the shape `archiveSession` builds at
 * `media/main.js:762` — image attachments are stripped (see `history.ts`) since archived
 * messages are never re-sent to a model, so keeping their base64 payloads around would only
 * bloat persisted state.
 */
export interface HistoryEntry {
	readonly id: string;
	title: string;
	/**
	 * The conversation. Absent once it is stored in its own file: hundreds of chats are kept, and
	 * only the list has to be in memory. {@link SessionStore.restoreSession} loads it again.
	 */
	messages?: TranscriptEntry[];
	readonly savedAt: number;
	/** How many turns it holds, for the list. */
	count?: number;
	/** Kept at the top of the list and never dropped to make room. */
	pinned?: boolean;
	/** Stored pages it shows, so they are not cleaned up. */
	pages?: string[];
	// What the chat needs to carry on exactly as it was when it is reopened.
	readonly compactSummary?: string;
	readonly compactedUpTo?: number;
	readonly provider?: string;
	readonly model?: string;
	readonly worktree?: SessionWorktree;
}

/**
 * Minimal subset of `vscode.Memento` that persistence needs. Declared locally rather than
 * imported so `src/session/` stays importable without `vscode` — `vscode.Memento` (e.g.
 * `context.workspaceState`) structurally satisfies this already, and a test passes a plain
 * in-memory object instead.
 */
export interface SessionMemento {
	get<T>(key: string, defaultValue: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

/**
 * Minimal `PromiseLike` surface, declared locally for the same reason as {@link SessionMemento}
 * — `vscode.Thenable` has this exact shape, so a real `vscode.Memento.update` return value (and
 * a plain `Promise<void>`) both satisfy it without importing `vscode`.
 */
export interface Thenable<T> {
	then<TResult1 = T, TResult2 = never>(
		onfulfilled?: (value: T) => TResult1 | Thenable<TResult1>,
		onrejected?: (reason: unknown) => TResult2 | Thenable<TResult2>
	): Thenable<TResult1 | TResult2>;
}

/**
 * Determinism seams injected into {@link SessionStore} and the free functions in `history.ts`.
 * Both default to the real implementations (`Date.now`, and the id scheme `main.js:75` uses:
 * `'s' + base36 time + random`); tests inject a fake clock and a counter so assertions on ids
 * and timestamps are exact instead of "close enough".
 */
export interface SessionDeps {
	now(): number;
	newId(): string;
}
