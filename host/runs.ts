/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/** What a message on its way to the chat view says about a run. */
export interface RunSignal {
	kind: 'started' | 'finished';
	/** How long a finished run took, when its start was seen. */
	durationMs?: number;
}

/**
 * Follows runs through the messages the engine sends the chat view, every one of which
 * carries its run's id. It says when something may have changed and how long a run took;
 * how many are going is the engine's own answer (see `Controller.runsInFlight`).
 */
export class RunTracker {
	private readonly started = new Map<string, number>();
	/** Ids that have ended, so a late message of a finished run does not start it again. */
	private readonly ended = new Set<string>();

	constructor(private readonly now: () => number = () => Date.now()) { }

	/** Called for every message, streamed tokens included, so it does almost nothing for most. */
	see(message: unknown): RunSignal | undefined {
		const m = message as { type?: unknown; runId?: unknown } | null | undefined;
		if (typeof m?.runId !== 'string' || !m.runId) {
			return undefined;
		}
		if (m.type === 'done') {
			const from = this.started.get(m.runId);
			this.started.delete(m.runId);
			this.ended.add(m.runId);
			if (this.ended.size > 200) {
				this.ended.delete(this.ended.values().next().value as string);
			}
			return { kind: 'finished', durationMs: from === undefined ? undefined : this.now() - from };
		}
		if (this.started.has(m.runId) || this.ended.has(m.runId)) {
			return undefined;
		}
		this.started.set(m.runId, this.now());
		return { kind: 'started' };
	}

	/** Forgets every run: the engine that had them is gone. */
	clear(): void {
		this.started.clear();
	}
}

/** What is about to end every run, for the question asked first. */
export type StopReason = 'quit' | 'restart' | 'update' | 'openFolder' | 'closeFolder' | 'scratch';

/** The words of that question, and of the button that goes ahead. */
export function stopQuestion(running: number, reason: StopReason): { message: string; detail: string; confirm: string } {
	const then: Record<StopReason, { ask: string; confirm: string }> = {
		quit: { ask: 'and quit', confirm: 'Stop and Quit' },
		restart: { ask: 'and restart Stormcoder', confirm: 'Stop and Restart' },
		update: { ask: 'and restart to update', confirm: 'Stop and Update' },
		openFolder: { ask: 'and open the other project', confirm: 'Stop and Open' },
		closeFolder: { ask: 'and close this project', confirm: 'Stop and Close' },
		scratch: { ask: 'and open a scratch chat', confirm: 'Stop and Continue' },
	};
	const one = running === 1;
	return {
		message: `${one ? 'A chat is' : `${running} chats are`} still running. Stop ${one ? 'it' : 'them'} ${then[reason].ask}?`,
		detail: `What ${one ? 'it has' : 'they have'} changed so far stays. The rest of the work is not done.`,
		confirm: then[reason].confirm,
	};
}
