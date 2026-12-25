/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What the desktop has already taken from each paired phone (docs/REMOTE-E2E.md, "Acknowledged
 * messages"). A phone gives every message that must not get lost an id and keeps the message until
 * the desktop confirms that id. The confirmation can itself be lost, so the phone may ask about an
 * id, or send the same one again: this is what lets the desktop answer "I have it" and never act
 * on one message twice, a restart in between included.
 */

/** The most ids remembered per device. A phone holds at most a few dozen unconfirmed at a time. */
const MAX_PER_DEVICE = 200;
/** The most devices remembered; the least recently heard from is dropped first. */
const MAX_DEVICES = 20;
const STATE_KEY = 'stormcoder.remote.received';
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** The slice of `vscode.Memento` this needs, declared here so the file stays `vscode`-free. */
export interface ReceivedStore {
	get<T>(key: string): T | undefined;
	update(key: string, value: unknown): unknown;
}

/** One remembered message: whether it took effect (an approval may arrive after someone else answered). */
interface ReceivedEntry {
	readonly id: string;
	readonly applied: boolean;
}

/** `value` if it is a well-formed message id, else `undefined`. */
export function asMessageId(value: unknown): string | undefined {
	return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
}

/** The ids of the messages already taken from each device, persisted so a restart does not forget them. */
export class ReceivedMessages {
	private readonly devices: Map<string, ReceivedEntry[]>;

	constructor(private readonly store: ReceivedStore) {
		const saved = store.get<Record<string, ReceivedEntry[]>>(STATE_KEY);
		this.devices = new Map(Object.entries(saved && typeof saved === 'object' ? saved : {}).filter(([, list]) => Array.isArray(list)));
	}

	/** Whether `id` was already taken from `deviceId`, and if so whether it took effect. */
	find(deviceId: string, id: string): { applied: boolean } | undefined {
		const entry = this.devices.get(deviceId)?.find(e => e.id === id);
		return entry && { applied: entry.applied };
	}

	/** Records that `id` is being acted on. Called before acting, so a crash part-way never runs it twice. */
	add(deviceId: string, id: string, applied: boolean): void {
		const list = this.devices.get(deviceId) ?? [];
		list.push({ id, applied });
		this.devices.delete(deviceId);
		this.devices.set(deviceId, list.slice(-MAX_PER_DEVICE));
		while (this.devices.size > MAX_DEVICES) {
			this.devices.delete(this.devices.keys().next().value as string);
		}
		void this.store.update(STATE_KEY, Object.fromEntries(this.devices));
	}

	/** Splits the ids a phone asks about into the ones that arrived and the ones that never did. */
	answer(deviceId: string, asked: unknown): { received: { id: string; applied: boolean }[]; missing: string[] } {
		const received: { id: string; applied: boolean }[] = [];
		const missing: string[] = [];
		for (const value of Array.isArray(asked) ? asked.slice(0, MAX_PER_DEVICE) : []) {
			const id = asMessageId(value);
			if (!id) {
				continue;
			}
			const known = this.find(deviceId, id);
			if (known) {
				received.push({ id, applied: known.applied });
			} else {
				missing.push(id);
			}
		}
		return { received, missing };
	}
}
