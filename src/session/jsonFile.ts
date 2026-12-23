/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/**
 * Reading and writing small JSON files on a machine where something else (a virus scanner, the
 * search indexer, a backup or sync tool) may have the file open for a moment. On Windows that
 * makes an open or a rename fail outright, so both are tried again for a short while before
 * giving up. Shared by the host's settings, secrets and state files and by the chat files.
 */

/** The file operations used here, so a test can make one of them fail. */
export interface FileOps {
	readFileSync(file: string, encoding: 'utf8'): string;
	renameSync(from: string, to: string): void;
}

/** Failures that mean "someone else has it open right now", not "this can never work". */
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE']);

/** How long a busy file is waited for, in total, before the operation is given up. */
export const READ_RETRY_MS = 2_000;
export const RENAME_RETRY_MS = 1_000;

/** Blocks this thread for `ms`. These files are read and written synchronously by design (state must be on disk before the caller goes on). */
function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether `err` is a file another process is holding. */
export function isBusy(err: unknown): boolean {
	return BUSY.has((err as NodeJS.ErrnoException | undefined)?.code ?? '');
}

/** Runs `op`, trying again with growing pauses while it fails because the file is busy, for at most `limitMs`. */
export function whileBusy<T>(op: () => T, limitMs: number): T {
	let waited = 0;
	for (let step = 20; ; step = Math.min(step * 2, 250)) {
		try {
			return op();
		} catch (err) {
			if (!isBusy(err) || waited >= limitMs) {
				throw err;
			}
			pause(step);
			waited += step;
		}
	}
}

/**
 * Writes `text` to `file` so that a crash never leaves half a file: temp file, fsync, rename.
 * If the rename keeps being refused, the old contents are copied to `<file>.bak` and the file is
 * written in place, because losing the write altogether is worse.
 */
export function writeFileAtomic(file: string, text: string, ops: FileOps = fs, renameRetryMs = RENAME_RETRY_MS): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeSynced(tmp, text);
		try {
			whileBusy(() => ops.renameSync(tmp, file), renameRetryMs);
		} catch (err) {
			if (!isBusy(err)) {
				throw err;
			}
			fs.copyFileSync(file, `${file}.bak`);
			writeSynced(file, text);
			fs.rmSync(tmp, { force: true });
		}
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// best effort; the original error is the one that matters
		}
		throw err;
	}
}

/** Writes and flushes one file, readable by this user only. */
function writeSynced(file: string, text: string): void {
	const fd = fs.openSync(file, 'w', 0o600);
	try {
		fs.writeFileSync(fd, text);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** What reading a JSON file came to. */
export type JsonRead =
	| { readonly status: 'ok'; readonly value: unknown }
	| { readonly status: 'missing' }
	/** It exists but could not be opened. It may be perfectly good, so it must not be written over. */
	| { readonly status: 'unreadable'; readonly error: string }
	/** It was read but is not JSON. */
	| { readonly status: 'corrupt'; readonly error: string };

/** Reads a JSON file, waiting out a momentary lock and telling the ways it can fail apart. */
export function readJson(file: string, ops: FileOps = fs, retryMs = READ_RETRY_MS): JsonRead {
	let text: string;
	try {
		text = whileBusy(() => ops.readFileSync(file, 'utf8'), retryMs);
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { status: 'missing' } : { status: 'unreadable', error: String(err) };
	}
	try {
		return { status: 'ok', value: JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text) as unknown };
	} catch (err) {
		return { status: 'corrupt', error: err instanceof Error ? err.message : String(err) };
	}
}
