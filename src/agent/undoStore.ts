/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { readJson, writeFileAtomic } from '../session/jsonFile';
import { RunCheckpoint, StoredFile } from './checkpoint';
import { fingerprint } from './workspaceSnapshot';

/** How long, and how much, is kept. Older runs go first. */
const MAX_AGE_MS = 30 * 24 * 3_600_000;
const MAX_BYTES = 200 * 1_048_576;
/** New text written after which the limits are applied again. */
const PRUNE_EVERY_BYTES = 20 * 1_048_576;
/** A stored text no list names yet may be one that is just being written. */
const GRACE_MS = 10 * 60_000;

/** One run whose changes can be taken back. */
export interface StoredRun {
	readonly runId: string;
	/** When it last changed something. */
	readonly at: number;
	readonly checkpoint: RunCheckpoint;
}

/** A chat's list as written: which runs, which files, and under which fingerprint their earlier bytes are. */
interface ChatFile {
	readonly v: 1;
	readonly runs: { readonly runId: string; readonly at: number; readonly files: StoredFile[] }[];
}

/**
 * What Undo needs, on disk, so that it still works after a restart, an update or a look at another
 * project: the bytes of each file from before a run, named by their fingerprint in `blobs/`, and one
 * small list per chat.
 *
 * Private files (`.env`, keys) are never copied here. A failure to write is logged and costs only
 * this second life: the running app still has everything in memory.
 */
export class UndoStore {
	private readonly blobs: string;
	private written = 0;

	/**
	 * @param dir The app's own folder for this.
	 * @param project Tells the chats of different projects apart.
	 */
	constructor(
		private readonly dir: string,
		private readonly project: string,
		private readonly log: (line: string) => void = () => undefined,
		private readonly limits: { readonly maxAgeMs?: number; readonly maxBytes?: number; readonly graceMs?: number } = {},
	) {
		this.blobs = path.join(dir, 'blobs');
	}

	/** The runs of a chat that can still be undone, oldest first. */
	load(chatId: string): StoredRun[] {
		return this.read(this.fileOf(chatId)).map(run => ({ runId: run.runId, at: run.at, checkpoint: RunCheckpoint.from(run.files, hash => this.blob(hash)) }));
	}

	/** Writes a chat's list, and the bytes it names that are not there yet. */
	save(chatId: string, runs: readonly StoredRun[], isPrivate: (rel: string) => boolean): void {
		try {
			const listed = runs.map(run => ({
				runId: run.runId, at: run.at,
				files: run.checkpoint.stored((rel, hash, bytes) => !isPrivate(rel) && this.keep(hash, bytes)).filter(f => !isPrivate(f.path)),
			})).filter(run => run.files.length);
			if (!listed.length) {
				this.remove(chatId);
				return;
			}
			writeFileAtomic(this.fileOf(chatId), JSON.stringify({ v: 1, runs: listed } satisfies ChatFile));
			if (this.written > PRUNE_EVERY_BYTES) {
				this.prune();
			}
		} catch (err) {
			this.log(`could not keep what Undo needs: ${String(err)}`);
		}
	}

	/** Forgets a chat. Its texts go with the next {@link prune}. */
	remove(chatId: string): void {
		try {
			fs.rmSync(this.fileOf(chatId), { force: true });
		} catch (err) {
			this.log(`could not remove an undo list: ${String(err)}`);
		}
	}

	/** Drops runs past the age and size limits, oldest first, and every stored text no run needs any more. */
	prune(now = Date.now()): void {
		this.written = 0;
		try {
			const oldest = now - (this.limits.maxAgeMs ?? MAX_AGE_MS);
			const lists = new Map<string, ChatFile['runs']>();
			for (const name of names(this.dir).filter(n => /^[0-9a-f]{40}\.json$/.test(n))) {
				lists.set(name, this.read(path.join(this.dir, name)));
			}
			const sizes = new Map<string, number>();
			const recent = new Set<string>();
			for (const name of names(this.blobs)) {
				const info = fs.statSync(path.join(this.blobs, name), { throwIfNoEntry: false });
				if (info) {
					sizes.set(name, info.size);
					if (info.mtimeMs > now - (this.limits.graceMs ?? GRACE_MS)) {
						recent.add(name);
					}
				}
			}
			// Newest first: a run is kept while everything kept so far still fits.
			const needed = new Set<string>();
			let total = 0;
			const dropped = new Set<string>();
			const all = [...lists].flatMap(([name, runs]) => runs.map(run => ({ name, run }))).sort((a, b) => b.run.at - a.run.at);
			for (const { name, run } of all) {
				const more = [...new Set(run.files.flatMap(f => f.before && !needed.has(f.before) ? [f.before] : []))];
				const size = more.reduce((sum, hash) => sum + (sizes.get(hash) ?? 0), 0);
				if (run.at < oldest || total + size > (this.limits.maxBytes ?? MAX_BYTES)) {
					dropped.add(`${name}\n${run.runId}`);
					continue;
				}
				total += size;
				more.forEach(hash => needed.add(hash));
			}
			for (const [name, runs] of lists) {
				const left = runs.filter(run => !dropped.has(`${name}\n${run.runId}`));
				if (!left.length) {
					fs.rmSync(path.join(this.dir, name), { force: true });
				} else if (left.length < runs.length) {
					writeFileAtomic(path.join(this.dir, name), JSON.stringify({ v: 1, runs: left } satisfies ChatFile));
				}
			}
			for (const name of sizes.keys()) {
				if (!needed.has(name) && !recent.has(name)) {
					fs.rmSync(path.join(this.blobs, name), { force: true });
				}
			}
		} catch (err) {
			this.log(`could not tidy the undo store: ${String(err)}`);
		}
	}

	/** Stores bytes under their fingerprint. False when they are neither given nor already there. */
	private keep(hash: string, bytes: Uint8Array | undefined): boolean {
		const file = path.join(this.blobs, hash);
		if (fs.existsSync(file)) {
			if (bytes) {
				fs.utimesSync(file, new Date(), new Date()); // in use again: not one to tidy away
			}
			return true;
		}
		if (!bytes) {
			return false;
		}
		fs.mkdirSync(this.blobs, { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, bytes, { mode: 0o600 });
		fs.renameSync(tmp, file);
		this.written += bytes.byteLength;
		return true;
	}

	/** Stored bytes, or undefined when they are gone or no longer what was stored. */
	private blob(hash: string): Uint8Array | undefined {
		try {
			const bytes = new Uint8Array(fs.readFileSync(path.join(this.blobs, hash)));
			return fingerprint(bytes) === hash ? bytes : undefined;
		} catch {
			return undefined;
		}
	}

	private fileOf(chatId: string): string {
		return path.join(this.dir, `${createHash('sha1').update(`${this.project}\n${chatId}`).digest('hex')}.json`);
	}

	/** A list as read back: anything that does not have the right shape is left out. */
	private read(file: string): ChatFile['runs'] {
		const found = readJson(file, fs, 200);
		const runs = found.status === 'ok' ? (found.value as Partial<ChatFile> | null)?.runs : undefined;
		const hash = (value: unknown): boolean => value === undefined || (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
		return (Array.isArray(runs) ? runs : [])
			.filter(run => run && typeof run.runId === 'string' && typeof run.at === 'number' && Array.isArray(run.files))
			.map(run => ({ ...run, files: run.files.filter(f => f && typeof f.file === 'string' && path.isAbsolute(f.file) && typeof f.path === 'string' && hash(f.before) && hash(f.after)) }))
			.filter(run => run.files.length);
	}
}

function names(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}
