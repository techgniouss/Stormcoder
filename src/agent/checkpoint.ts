/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstatSync, promises as fsp, readFileSync, realpathSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { lineStat } from './diffStat';
import { fingerprint, linkFingerprint } from './workspaceSnapshot';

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
	/** The topmost folder that had to be made for a new file, so Undo can take it away again once it is empty. */
	readonly createdFolder?: string;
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
	/**
	 * Of the restored ones, those someone else changed while the run was still working on them. They
	 * went back to that person's version, which may hold what the run had written before it.
	 */
	readonly shared?: string[];
}

/** One changed file as it is kept on disk, so Undo survives a restart (see `undoStore.ts`). */
export interface StoredFile {
	readonly file: string;
	readonly path: string;
	/** Fingerprint of the bytes before the run, under which they are stored; absent when the run created the file. */
	readonly before?: string;
	/** Fingerprint of what the run left; absent when it deleted the file. */
	readonly after?: string;
	readonly byCommand?: boolean;
	readonly shared?: boolean;
	readonly mode?: number;
	readonly createdFolder?: string;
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
 * stack, and by default nothing asks first. Without this, git was the only way back from a run
 * that went wrong.
 *
 * Files a `run_command` changed (a formatter, a code generator, `rm`) are recorded too, when the
 * folder could be watched around it (see `CommandTracker`). They are known less surely: whatever
 * changed while the command ran is put down to it, an edit the user made meanwhile included. So
 * restoring one moves the version it replaces to the trash instead of overwriting it.
 */
export class RunCheckpoint {
	private readonly files = new Map<string, FileState>();

	/**
	 * Records a write. The first "before" is the one kept, and every later write moves the "after",
	 * unless the file was no longer what the run had left: then the user or another chat saved it in
	 * between, and their version is the one Undo must bring back. Going past it to the text from
	 * before the run would throw their work away without a word.
	 */
	record(write: FileWrite): void {
		const uri = behindLink(write.uri);
		const key = keyOf(uri);
		const earlier = this.files.get(key);
		const before = write.before === undefined ? undefined : write.beforeBytes ?? new TextEncoder().encode(write.before);
		const was = before && fingerprint(before);
		const ours = earlier !== undefined && was === earlier.after;
		const shared = earlier !== undefined && (!ours || earlier.shared);
		this.files.set(key, {
			uri,
			path: write.path,
			before: ours ? earlier.before : was,
			bytes: ours ? earlier.bytes : before,
			after: fingerprint(write.afterBytes ?? new TextEncoder().encode(write.after)),
			byCommand: earlier?.byCommand ?? false,
			shared,
			mode: earlier?.mode,
			createdFolder: earlier ? earlier.createdFolder : write.createdFolder,
			beforeText: ours ? earlier.beforeText ?? textOf(earlier.bytes) : write.before,
			afterText: write.after,
		});
	}

	/** Records what a command did to a file. Which "before" is kept follows {@link record}. */
	recordCommand(write: CommandWrite): void {
		const key = keyOf(write.uri);
		const earlier = this.files.get(key);
		const was = write.before && fingerprint(write.before);
		const ours = earlier !== undefined && was === earlier.after;
		const before = ours ? earlier.before : was;
		if (before === undefined && write.after === undefined) {
			// Created by this run and deleted by it again: nothing is left to undo.
			this.files.delete(key);
			return;
		}
		this.files.set(key, {
			uri: write.uri, path: write.path, before, bytes: ours ? earlier.bytes : write.before, after: write.after, byCommand: true,
			shared: earlier !== undefined && (!ours || earlier.shared), mode: ours ? earlier.mode ?? write.mode : write.mode, createdFolder: earlier?.createdFolder,
		});
	}

	/**
	 * The recorded files that are still exactly what the run left. Asked just before a step that may
	 * change them without saying so (a formatting hook, a command in a folder that cannot be
	 * watched); hand the answer to {@link absorb} when the step is over.
	 */
	async untouched(fs: CheckpointFs = vscode.workspace.fs): Promise<ReadonlySet<string>> {
		const mine = await Promise.all([...this.files].map(async ([key, file]) => await stateOf(fs, file.uri) === file.after ? key : undefined));
		return new Set(mine.filter((key): key is string => key !== undefined));
	}

	/**
	 * Puts down to the run what a step did to the files that were {@link untouched} before it.
	 * Without this, a file a formatter rewrote after the agent's edit would look like the user's own
	 * later work, and Undo would leave it alone. `foreign` names files another chat wrote meanwhile.
	 */
	async absorb(untouched: ReadonlySet<string>, foreign: (uri: vscode.Uri) => boolean = () => false, fs: CheckpointFs = vscode.workspace.fs): Promise<boolean> {
		let changed = false;
		for (const key of untouched) {
			const file = this.files.get(key);
			const now = file && await stateOf(fs, file.uri);
			if (!file || now === UNREADABLE || now === file.after || foreign(file.uri)) {
				continue;
			}
			changed = true;
			if (file.before === undefined && now === undefined) {
				this.files.delete(key);
				continue;
			}
			// Less sure than a tool's own write, so what is replaced goes to the trash.
			file.after = now;
			file.afterText = undefined;
			file.byCommand = true;
		}
		return changed;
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
			const before = f.beforeText ?? (f.before !== undefined && !f.bytes ? undefined : textOf(f.bytes));
			const after = f.after === undefined ? '' : f.afterText ?? readText(f.uri);
			return { path: f.path, created: f.before === undefined, ...(before === undefined || after === undefined ? { added: 0, removed: 0 } : lineStat(before, after)) };
		});
	}

	/**
	 * What to keep on disk of this run. `keep` stores a file's bytes under their fingerprint and says
	 * whether it did; a file whose bytes were not kept (a private one) is left out. Local files only.
	 */
	stored(keep: (path: string, hash: string, bytes: Uint8Array | undefined) => boolean): StoredFile[] {
		return [...this.files.values()]
			.filter(f => f.uri.scheme === 'file' && (f.before === undefined || keep(f.path, f.before, f.bytes)))
			.map(f => ({
				file: f.uri.fsPath, path: f.path,
				...(f.before === undefined ? {} : { before: f.before }), ...(f.after === undefined ? {} : { after: f.after }),
				...(f.byCommand ? { byCommand: true } : {}), ...(f.shared ? { shared: true } : {}),
				...(f.mode === undefined ? {} : { mode: f.mode }), ...(f.createdFolder ? { createdFolder: f.createdFolder } : {}),
			}));
	}

	/** A run's record as {@link stored} described it. The bytes are read by `load`, only when a file is put back. */
	static from(files: readonly StoredFile[], load: (hash: string) => Uint8Array | undefined): RunCheckpoint {
		const checkpoint = new RunCheckpoint();
		for (const f of files) {
			const uri = vscode.Uri.file(f.file);
			checkpoint.files.set(keyOf(uri), {
				uri, path: f.path, before: f.before, after: f.after, byCommand: f.byCommand === true, shared: f.shared === true, mode: f.mode, createdFolder: f.createdFolder,
				load: f.before === undefined ? undefined : () => load(f.before!),
			});
		}
		return checkpoint;
	}

	/**
	 * Puts every file back as it was before the run.
	 *
	 * A file whose current text is no longer what the run last wrote was changed again since —
	 * by the user, or by a later run — and is left alone: restoring it would silently throw that
	 * work away, which is the one thing an undo must never do. Files the run created go to the
	 * trash rather than being deleted, so even this step is recoverable.
	 *
	 * `touched` is told of each file just before and just after it is written or removed, so that a
	 * command another chat has running is not taken for the one that changed it.
	 */
	async restore(fs: CheckpointFs = vscode.workspace.fs, touched: (uri: vscode.Uri) => void = () => undefined): Promise<RestoreReport> {
		const report = { restored: [] as string[], removed: [] as string[], skipped: [] as string[], failed: [] as string[] };
		const shared: string[] = [];
		const order = [...this.files.values()].map(f => f.path);
		// New files first: one may lie in a folder that stands where another file was, or be in the way of a folder.
		for (const [key, file] of [...this.files].sort(([, a], [, b]) => Number(a.before !== undefined) - Number(b.before !== undefined))) {
			try {
				if (file.after === undefined && file.before !== undefined && isFolder(file.uri) && !await clearFolder(file.uri.fsPath)) {
					throw new Error('a folder of that name is there now, with files in it');
				}
				// Only "not there" says something about the file. One another program holds may well be
				// what the run left, and trying again in a moment works.
				if (await readState(fs, file.uri) !== file.after) {
					report.skipped.push(file.path);
					continue;
				}
				touched(file.uri);
				if (file.before === undefined) {
					await fs.delete(file.uri, { useTrash: true });
					await removeEmptyFolders(file.uri, file.createdFolder);
					report.removed.push(file.path);
				} else {
					// Only its permissions changed: there is nothing to rewrite.
					if (file.after !== file.before) {
						const bytes = file.bytes ?? file.load?.();
						if (!bytes) {
							throw new Error('the saved copy of its earlier text is gone');
						}
						if ((file.byCommand || file.shared) && file.after !== undefined) {
							if (isLink(file.uri)) {
								await fsp.unlink(file.uri.fsPath); // only a link the run made: what it leads to is not touched
							} else {
								await fs.delete(file.uri, { useTrash: true });
							}
							// Should the write fail (a full disk), trying again has to find the file gone, not "changed".
							file.after = undefined;
						}
						await fs.writeFile(file.uri, bytes);
					}
					if (file.mode !== undefined && file.uri.scheme === 'file') {
						await fsp.chmod(file.uri.fsPath, file.mode).catch(() => undefined);
					}
					report.restored.push(file.path);
					if (file.shared) {
						shared.push(file.path);
					}
				}
				touched(file.uri);
				// Done with: a second try, after another file failed, must not take this one for changed since.
				this.files.delete(key);
			} catch (err) {
				report.failed.push(`${file.path} (${err instanceof Error ? err.message : String(err)})`);
			}
		}
		report.skipped.sort((a, b) => order.indexOf(a) - order.indexOf(b));
		return shared.length ? { ...report, shared } : report;
	}
}

/** What is known of one changed file. */
interface FileState {
	uri: vscode.Uri;
	path: string;
	/** Fingerprint of the bytes to bring back; undefined when the file did not exist. */
	before: string | undefined;
	/** Those bytes, or how to read them when they are only on disk. */
	bytes?: Uint8Array;
	load?: () => Uint8Array | undefined;
	after: string | undefined;
	/** A command changed it, so the version being replaced is kept in the trash. */
	byCommand: boolean;
	/** Someone else changed it between two of the run's writes, and `before` is their version. */
	shared: boolean;
	mode?: number;
	createdFolder?: string;
	/** The text either side, for counting changed lines; absent where only bytes are known. */
	beforeText?: string;
	afterText?: string;
}

/** Stands for a file that exists but could not be read. Equal to no fingerprint. */
const UNREADABLE = 'unreadable';

/** The fingerprint of a file now, of a link by where it leads; undefined when it is not there. Throws when it cannot be read. */
async function readState(fs: CheckpointFs, uri: vscode.Uri): Promise<string | undefined> {
	try {
		const link = uri.scheme === 'file' ? await fsp.readlink(uri.fsPath).catch(() => undefined) : undefined;
		return link === undefined ? fingerprint(await fs.readFile(uri)) : linkFingerprint(link);
	} catch (err) {
		if (isMissing(err)) {
			return undefined;
		}
		throw err;
	}
}

/** {@link readState}, for a file that may well be unreadable. */
function stateOf(fs: CheckpointFs, uri: vscode.Uri): Promise<string | undefined> {
	return readState(fs, uri).catch(() => UNREADABLE);
}

/** What a write to `uri` really changes: the file a link leads to. Kept as it is when that cannot be told. */
export function behindLink(uri: vscode.Uri): vscode.Uri {
	try {
		return isLink(uri) ? vscode.Uri.file(realpathSync.native(uri.fsPath)) : uri;
	} catch {
		return uri;
	}
}

/** `file` by its real folder, so that it is one file whichever linked folder it was reached through. */
export function realFile(file: string): string {
	try {
		return path.join(realpathSync.native(path.dirname(file)), path.basename(file));
	} catch {
		return file;
	}
}

function keyOf(uri: vscode.Uri): string {
	return uri.scheme === 'file' ? realFile(uri.fsPath) : uri.toString();
}

function isLink(uri: vscode.Uri): boolean {
	return uri.scheme === 'file' && lstatSync(uri.fsPath, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

function isFolder(uri: vscode.Uri): boolean {
	return uri.scheme === 'file' && lstatSync(uri.fsPath, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Takes a folder away that holds nothing but folders. False, with every file in place, when it holds more. */
async function clearFolder(dir: string): Promise<boolean> {
	const entries = await fsp.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isDirectory() || !await clearFolder(path.join(dir, entry.name))) {
			return false;
		}
	}
	await fsp.rmdir(dir);
	return true;
}

/** Whether reading failed because there is no such file, as opposed to one that is locked or not ours to read. */
function isMissing(err: unknown): boolean {
	const code = (err as { code?: string } | undefined)?.code ?? '';
	return ['FileNotFound', 'ENOENT', 'ENOTDIR'].includes(code) || (!code && /ENOENT|not found|no such file/i.test(err instanceof Error ? err.message : String(err)));
}

/** Takes away the folders that were made for a file, from the innermost up to `top`, as long as they are empty. */
async function removeEmptyFolders(uri: vscode.Uri, top: string | undefined): Promise<void> {
	if (!top || uri.scheme !== 'file') {
		return;
	}
	try {
		for (let dir = path.dirname(uri.fsPath); dir === top || dir.startsWith(top + path.sep); dir = path.dirname(dir)) {
			await fsp.rmdir(dir);
		}
	} catch {
		// Something else is in it: it stays.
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
	if (report.shared?.length) {
		parts.push(`kept the changes you or another chat made to ${report.shared.join(', ')} during the run (what the run had written there before them is kept too; the replaced version is in the trash)`);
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

/** What the model is told after an Undo, or undefined when nothing was put back. */
export function undoneForModel(report: RestoreReport): string | undefined {
	const list = (files: readonly string[]): string => files.length > 30 ? `${files.slice(0, 30).join(', ')} and ${files.length - 30} more` : files.join(', ');
	const parts = [
		...(report.restored.length ? [`These files are back to their earlier text: ${list(report.restored)}.`] : []),
		...(report.removed.length ? [`These new files were removed: ${list(report.removed)}.`] : []),
	];
	if (!parts.length) {
		return undefined;
	}
	const left = [...report.skipped, ...report.failed];
	return `[After that, the user pressed Undo on the file changes. ${parts.join(' ')}${left.length ? ` Not put back: ${list(left)}.` : ''} Read a file again before you change it.]`;
}
