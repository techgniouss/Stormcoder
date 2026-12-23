/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { withoutImages } from './persistence';
import { HistoryEntry, SessionDeps, SessionState } from './types';

/**
 * How many archived conversations are kept. Each is a file of its own and only their list is in
 * memory, so this can cover months of use. Pinned ones do not count towards it.
 */
export const HISTORY_LIMIT = 500;

/** The newest first, with everything pinned kept and the oldest of the rest dropped past {@link HISTORY_LIMIT}. */
function trimmed(history: readonly HistoryEntry[]): HistoryEntry[] {
	let room = HISTORY_LIMIT;
	return history.filter(h => h.pinned || room-- > 0);
}

/**
 * Archives `session` into `history`, returning the updated list (newest first). `history` is
 * left untouched (and returned as-is) when the session has nothing worth keeping — every
 * message in it is a UI notice (`kind` set), never something the user actually said or the
 * model actually answered — mirroring the skip guard at the top of `archiveSession` in
 * `media/main.js:762`.
 *
 * Image attachments are stripped from the archived copy: archived conversations are never
 * re-sent to a model, so the base64 payloads would only bloat persisted state — `persistence.ts`
 * additionally gives archived history a zero image budget for the same reason, but this
 * function does the actual stripping (into a `[image not kept in history]`
 * marker) so the shape is right even before persistence ever sees it.
 *
 * A session already present in `history` (re-archiving the same id) is replaced, not
 * duplicated, and the result is trimmed to {@link HISTORY_LIMIT}.
 */
export function archiveSession(
	history: readonly HistoryEntry[],
	session: SessionState,
	deps: SessionDeps,
): HistoryEntry[] {
	if (!session.messages.some(m => !m.kind)) {
		return history as HistoryEntry[];
	}
	const firstUserMessage = session.messages.find(m => m.role === 'user' && !m.kind);
	const title = session.title || (firstUserMessage?.content || 'Untitled chat').slice(0, 28);
	// Without these a reopened chat carried on somewhere else: a worktree chat in the project
	// folder, a compacted one with its whole history sent again, any one on another model.
	const carried: Partial<HistoryEntry> = {
		...(session.compactSummary ? { compactSummary: session.compactSummary, compactedUpTo: session.compactedUpTo } : {}),
		...(session.provider ? { provider: session.provider } : {}),
		...(session.model ? { model: session.model } : {}),
		...(session.worktree ? { worktree: session.worktree } : {}),
	};
	const entry: HistoryEntry = {
		id: session.id,
		title,
		messages: session.messages.map(m => m.images?.length
			? { ...withoutImages(m), content: `[image not kept in history]\n${m.content}` }
			: m),
		savedAt: deps.now(),
		...carried,
	};
	return trimmed([entry, ...history.filter(h => h.id !== session.id)]);
}

/**
 * Merges `incoming` (typically the extension host's persisted archive) into `current`
 * (typically what a client already has in memory), keeping the newest copy of each
 * conversation id and trimming to {@link HISTORY_LIMIT}. Mirrors `mergeHistory` at
 * `media/main.js:786`.
 */
export function mergeHistory(
	current: readonly HistoryEntry[],
	incoming: readonly HistoryEntry[],
): HistoryEntry[] {
	const byId = new Map<string, HistoryEntry>();
	for (const h of [...incoming, ...current]) {
		// A damaged saved entry (no id, or a transcript that is not a list) is dropped rather than breaking every later save.
		if (!h || !h.id || (h.messages !== undefined && !Array.isArray(h.messages))) {
			continue;
		}
		const prev = byId.get(h.id);
		if (!prev || (h.savedAt || 0) > (prev.savedAt || 0)) {
			byId.set(h.id, h);
		}
	}
	return trimmed([...byId.values()].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0)));
}
