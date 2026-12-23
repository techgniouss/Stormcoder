/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fsp, readFileSync } from 'fs';
import * as vscode from 'vscode';
import { lineStat } from './diffStat';
import { fingerprint } from './workspaceSnapshot';

/** One successful `write_file`/`edit_file`: the file, and its text either side of the write. */
export interface FileWrite {
	readonly uri: vscode.Uri;
	/** Workspace-relative path, as the tool reported it to the model. */
	readonly path: string;
	/** Text before the write; undefined when the write created the file. */
	readonly before: string | undefined;
	/** Text the write left behind. */
	readonly after: string;
	/**
	 * The exact bytes either side of the write, given when the text above cannot stand for them (a UTF-16 or
	 * Windows-1252 file). Only the Claude Code engine changes such files; Stormcoder's own tools refuse them.
	 */
	readonly beforeBytes?: Uint8Array;
	readonly afterBytes?: Uint8Array;
}

/** One file a shell command changed: what it held before, and a fingerprint of what the command left. */
export interface CommandWrite {
	readonly uri: vscode.Uri;
	readonly path: string;
	/** Bytes before the command; undefined when the command created the file. */
	readonly before: Uint8Array | undefined;
	/** Fingerprint of the bytes the command left; undefined when it deleted the file. */
	readonly after: string | undefined;
	/** Permission bits before the command, where the system has them. */
	readonly mode?: number;
}

/** What {@link RunCheckpoint.restore} did, per file. */
export interface RestoreReport {
	/** Put back to their text from before the run. */
	readonly restored: string[];
	/** Created by the run, now moved to the trash. */
	readonly removed: string[];
	/** Changed again after the run's last write to them, so left alone. */
	readonly skipped: string[];
	/** Could not be restored; each entry names the reason. */
	readonly failed: string[];
}

/** The slice of `vscode.workspace.fs` a restore uses. Injectable so it is testable without a host. */
export interface CheckpointFs {
	readFile(uri: vscode.Uri): Thenable<Uint8Array>;
	writeFile(uri: vscode.Uri, content: Uint8Array): Thenable<void>;
	delete(uri: vscode.Uri, options?: { recursive?: boolean; useTrash?: boolean }): Thenable<void>;
}

/**
 * The files one run changed with its file tools, and what each held before the run touched it —
 * the "undo this run" that Copilot's Keep/Undo and Claude Code's rewind give their users.
 *
 * Writes go straight to disk (`workspace.fs.writeFile`), so they never enter the editor's undo
 * stack, and under the default `yolo` approval policy nothing asks first. Without this, git was
 * the only way back from a run that went wrong.
 *
 * Files a `run_command` changed (a formatter, a code generator, `rm`) are recorded too, when the
 * folder could be watched around it (see `CommandTracker`). They are known less surely: whatever
 * changed while the command ran is put down to it, an edit the user made meanwhile included. So
 * restoring one moves the version it replaces to the trash instead of overwriting it.
 */
export class RunCheckpoint {
	private readonly files = new Map<string, {
		uri: vscode.Uri;
		path: string;
		before: Uint8Array | undefined;
		after: string | undefined;
		/** A command changed it, so the version being replaced is kept in the trash. */
		byCommand: boolean;
		mode?: number;
		/** The text either side, for counting changed lines; absent where only bytes are known. */
		beforeText?: string;
		afterText?: string;
	}>();

	/** Records a write. The first write to a file fixes its "before"; every later one moves its "after". */
	record(write: FileWrite): void {
		const key = write.uri.toString();
		const earlier = this.files.get(key);
		this.files.set(key, {
			uri: write.uri,
			path: write.path,
			before: earlier ? earlier.before : write.before === undefined ? undefined : write.beforeBytes ?? new TextEncoder().encode(write.before),
			after: fingerprint(write.afterBytes ?? new TextEncoder().encode(write.after)),
			byCommand: earlier?.byCommand ?? false,
			mode: earlier?.mode,
			beforeText: earlier ? earlier.beforeText ?? textOf(earlier.before) : write.before,
			afterText: write.after,
		});
	}

	/**
	 * Records what a command did to a file. As with {@link record}, the first "before" is the one
	 * kept, unless the file was no longer what the run had left: someone else worked on it in
	 * between, and their version is the one that must come back.
	 */
	recordCommand(write: CommandWrite): void {
		const key = write.uri.toString();
		const earlier = this.files.get(key);
		const ours = earlier && (write.before && fingerprint(write.before)) === earlier.after;
		const before = ours ? earlier.before : write.before;
		if (before === undefined && write.after === undefined) {
			// Created by this run and deleted by it again: nothing is left to undo.
			this.files.delete(key);
			return;
		}
		this.files.set(key, { uri: write.uri, path: write.path, before, after: write.after, byCommand: true, mode: ours ? earlier.mode ?? write.mode : write.mode });
	}

	/** Whether the run changed any file through its file tools. */
	get isEmpty(): boolean {
		return this.files.size === 0;
	}

	/** Every changed file's path, with "(new)" on the ones the run created. */
	describe(): string[] {
		return [...this.files.values()].map(f => f.before === undefined ? `${f.path} (new)` : f.after === undefined ? `${f.path} (deleted)` : f.path);
	}

	/**
	 * Each changed file with the lines the run added and removed in all, for the "Changed files" list.
	 * What a command left is known by its fingerprint alone, so those files are read here, as they are now.
	 */
	stats(): { path: string; created: boolean; added: number; removed: number }[] {
		return [...this.files.values()].map(f => {
			const before = f.beforeText ?? textOf(f.before);
			const after = f.after === undefined ? '' : f.afterText ?? readText(f.uri);
			return { path: f.path, created: f.before === undefined, ...(before === undefined || after === undefined ? { added: 0, removed: 0 } : lineStat(before, after)) };
		});
	}

	/**
	 * Puts every file back as it was before the run.
	 *
	 * A file whose current text is no longer what the run last wrote was changed again since —
	 * by the user, or by a later run — and is left alone: restoring it would silently throw that
	 * work away, which is the one thing an undo must never do. Files the run created go to the
	 * trash rather than being deleted, so even this step is recoverable.
	 */
	async restore(fs: CheckpointFs = vscode.workspace.fs): Promise<RestoreReport> {
		const report = { restored: [] as string[], removed: [] as string[], skipped: [] as string[], failed: [] as string[] };
		for (const [key, file] of [...this.files]) {
			let current: string | undefined;
			try {
				current = fingerprint(await fs.readFile(file.uri));
			} catch {
				current = undefined;
			}
			if (current !== file.after) {
				report.skipped.push(file.path);
				continue;
			}
			try {
				if (file.before === undefined) {
					await fs.delete(file.uri, { useTrash: true });
					report.removed.push(file.path);
				} else {
					// Only its permissions changed: there is nothing to rewrite.
					if (file.after !== fingerprint(file.before)) {
						if (file.byCommand && file.after !== undefined) {
							await fs.delete(file.uri, { useTrash: true });
							// Should the write fail (a full disk), trying again has to find the file gone, not "changed".
							file.after = undefined;
						}
						await fs.writeFile(file.uri, file.before);
					}
					if (file.mode !== undefined && file.uri.scheme === 'file') {
						await fsp.chmod(file.uri.fsPath, file.mode).catch(() => undefined);
					}
					report.restored.push(file.path);
				}
				// Done with: a second try, after another file failed, must not take this one for changed since.
				this.files.delete(key);
			} catch (err) {
				report.failed.push(`${file.path} (${err instanceof Error ? err.message : String(err)})`);
			}
		}
		return report;
	}
}

/** The text of a file's bytes ('' for no file); undefined for one that is not text. */
function textOf(bytes: Uint8Array | undefined): string | undefined {
	return bytes === undefined ? '' : bytes.includes(0) ? undefined : new TextDecoder().decode(bytes);
}

/** A file's text now, or undefined when it cannot be read or is not text. */
function readText(uri: vscode.Uri): string | undefined {
	try {
		return uri.scheme === 'file' ? textOf(readFileSync(uri.fsPath)) : undefined;
	} catch {
		return undefined;
	}
}

/** The one-line summary of a {@link RestoreReport} shown to the user. */
export function describeRestore(report: RestoreReport): string {
	const parts: string[] = [];
	if (report.restored.length) {
		parts.push(`restored ${report.restored.join(', ')}`);
	}
	if (report.removed.length) {
		parts.push(`moved the new file(s) ${report.removed.join(', ')} to the trash`);
	}
	if (report.skipped.length) {
		parts.push(`left ${report.skipped.join(', ')} alone because they changed after the run`);
	}
	if (report.failed.length) {
		parts.push(`could not restore ${report.failed.join(', ')}`);
	}
	return parts.length ? `Undo: ${parts.join('; ')}.` : 'Undo: nothing to restore.';
}
