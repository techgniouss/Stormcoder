/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * A Node implementation of the slice of the `vscode` API the chat code uses.
 *
 * The chat engine (providers, the agent loop, MCP, sessions, remote control) was written as an
 * editor extension. Rather than fork 12k lines that call this API, the desktop app answers the
 * same calls itself: settings live in a JSON file, secrets are encrypted at rest, dialogs and
 * pickers become toasts and palettes in the shell, and a "webview" is an iframe the shell
 * hosts. Editor-only features (inline completions, code actions, the active text editor) are
 * deliberately absent — there is no editor here — and the code that used them degrades to
 * "nothing is open" rather than failing.
 */

import { AsyncLocalStorage } from 'async_hooks';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { GitIgnore, OuterIgnores } from './gitignore';
import * as path from 'path';
import { host, quarantineFile, readJsonFileChecked, ViewId, writeJsonFile } from './env';
import { findRipgrep, ripgrep } from './ripgrep';
import CONFIG_DEFAULTS from './config-defaults.json';

// ---------------------------------------------------------------------------------------------
// Events, disposables, cancellation
// ---------------------------------------------------------------------------------------------

export interface IDisposable { dispose(): unknown }
export type Event<T> = (listener: (e: T) => unknown, thisArgs?: unknown, disposables?: IDisposable[]) => Disposable;

export class Disposable implements IDisposable {
	constructor(private callOnDispose?: () => unknown) { }
	static from(...items: IDisposable[]): Disposable {
		return new Disposable(() => items.forEach(i => i.dispose()));
	}
	dispose(): void {
		const fn = this.callOnDispose;
		this.callOnDispose = undefined;
		fn?.();
	}
}

export class EventEmitter<T> {
	private listeners = new Set<(e: T) => unknown>();
	readonly event: Event<T> = (listener, thisArgs, disposables) => {
		const bound = thisArgs ? listener.bind(thisArgs) : listener;
		this.listeners.add(bound);
		const d = new Disposable(() => this.listeners.delete(bound));
		disposables?.push(d);
		return d;
	};
	fire(data: T): void {
		for (const l of [...this.listeners]) {
			try {
				l(data);
			} catch (err) {
				console.error('[host] event listener failed:', err);
			}
		}
	}
	dispose(): void { this.listeners.clear(); }
}

export interface CancellationToken {
	readonly isCancellationRequested: boolean;
	readonly onCancellationRequested: Event<void>;
}

export class CancellationTokenSource {
	private readonly emitter = new EventEmitter<void>();
	private readonly state = { cancelled: false };
	readonly token: CancellationToken;
	constructor() {
		const state = this.state;
		const emitter = this.emitter;
		this.token = {
			get isCancellationRequested() { return state.cancelled; },
			// As in VS Code, a listener added after cancellation still hears about it (on the next tick).
			onCancellationRequested: (listener, thisArgs, disposables) => {
				if (!state.cancelled) {
					return emitter.event(listener, thisArgs, disposables);
				}
				const timer = setTimeout(() => {
					try { (thisArgs ? listener.bind(thisArgs) : listener)(undefined); } catch (err) { console.error('[host] event listener failed:', err); }
				}, 0);
				const d = new Disposable(() => clearTimeout(timer));
				disposables?.push(d);
				return d;
			},
		};
	}
	cancel(): void {
		if (!this.state.cancelled) {
			this.state.cancelled = true;
			this.emitter.fire();
		}
	}
	dispose(): void { this.emitter.dispose(); }
}

// ---------------------------------------------------------------------------------------------
// Uri
// ---------------------------------------------------------------------------------------------

export class Uri {
	private constructor(
		readonly scheme: string,
		readonly authority: string,
		readonly path: string,
		readonly query: string,
		readonly fragment: string,
		/** The exact text a parsed URI came from; kept because decoding the query is lossy (`%26` vs `&`). */
		private readonly original?: string,
	) { }

	static file(p: string): Uri {
		let normalized = p.replace(/\\/g, '/');
		if (!normalized.startsWith('/')) {
			normalized = '/' + normalized;
		}
		return new Uri('file', '', normalized, '', '');
	}

	static parse(value: string): Uri {
		const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(value);
		if (!m) {
			return new Uri('file', '', value, '', '');
		}
		const decode = (s: string | undefined) => {
			try {
				return decodeURIComponent(s ?? '');
			} catch {
				return s ?? '';
			}
		};
		return new Uri(m[1].toLowerCase(), m[2] ?? '', decode(m[3]), decode(m[4]), decode(m[5]), value);
	}

	static joinPath(base: Uri, ...segments: string[]): Uri {
		const joined = path.posix.join(base.path || '/', ...segments.map(s => s.replace(/\\/g, '/')));
		return base.with({ path: joined });
	}

	static from(c: { scheme: string; authority?: string; path?: string; query?: string; fragment?: string }): Uri {
		return new Uri(c.scheme, c.authority ?? '', c.path ?? '', c.query ?? '', c.fragment ?? '');
	}

	get fsPath(): string {
		let p = this.path;
		if (this.authority && this.scheme === 'file') {
			p = `//${this.authority}${p}`;
		}
		if (process.platform === 'win32') {
			if (/^\/[a-zA-Z]:/.test(p)) {
				p = p.slice(1);
			}
			return p.replace(/\//g, '\\');
		}
		return p;
	}

	with(change: { scheme?: string; authority?: string; path?: string; query?: string; fragment?: string }): Uri {
		return new Uri(
			change.scheme ?? this.scheme,
			change.authority ?? this.authority,
			change.path ?? this.path,
			change.query ?? this.query,
			change.fragment ?? this.fragment,
		);
	}

	toString(skipEncoding = false): string {
		const enc = (s: string) => skipEncoding ? s : encodeURI(s).replace(/[?#]/g, c => encodeURIComponent(c));
		let out = `${this.scheme}:`;
		if (this.authority || this.scheme === 'file') {
			out += `//${this.authority}`;
		}
		out += enc(this.path);
		if (this.query) {
			out += `?${skipEncoding ? this.query : encodeURIComponent(this.query).replace(/%3D/g, '=').replace(/%26/g, '&')}`;
		}
		if (this.fragment) {
			out += `#${skipEncoding ? this.fragment : encodeURIComponent(this.fragment)}`;
		}
		return out;
	}

	/**
	 * The string to hand to the OS to open this URI. A parsed URI returns the text it was parsed
	 * from untouched (an OAuth `redirect_uri=...%26...` must not be re-emitted decoded); one that
	 * was built or changed is encoded properly.
	 */
	toExternalString(): string {
		return this.original ?? this.toString();
	}

	toJSON(): unknown {
		return { scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment };
	}
}

// ---------------------------------------------------------------------------------------------
// Text primitives
// ---------------------------------------------------------------------------------------------

export class Position {
	constructor(readonly line: number, readonly character: number) { }
	isEqual(o: Position): boolean { return this.line === o.line && this.character === o.character; }
	isBefore(o: Position): boolean { return this.line < o.line || (this.line === o.line && this.character < o.character); }
}

export class Range {
	readonly start: Position;
	readonly end: Position;
	constructor(startLine: number | Position, startCharacter: number | Position, endLine?: number, endCharacter?: number) {
		let start: Position;
		let end: Position;
		if (typeof startLine === 'number' && typeof startCharacter === 'number') {
			start = new Position(startLine, startCharacter);
			end = new Position(endLine ?? startLine, endCharacter ?? startCharacter);
		} else {
			start = startLine as Position;
			end = startCharacter as Position;
		}
		// As in VS Code, a range given backwards is normalised so `start` is never after `end`
		// (a reversed range would otherwise slice to an empty string in `getText`).
		if (end.isBefore(start)) {
			[start, end] = [end, start];
		}
		this.start = start;
		this.end = end;
	}
	get isEmpty(): boolean { return this.start.isEqual(this.end); }
}

export class Selection extends Range {
	get anchor(): Position { return this.start; }
	get active(): Position { return this.end; }
}

export class TabInputText { constructor(readonly uri: Uri) { } }

export enum EndOfLine { LF = 1, CRLF = 2 }

export interface TextLine { text: string; lineNumber: number; range: Range }

/** A file read into memory. Positions are computed on demand from the text. */
export class TextDocument {
	version = 1;
	readonly languageId: string;
	constructor(readonly uri: Uri, private text: string) {
		this.languageId = languageForPath(uri.fsPath);
	}
	get fileName(): string { return this.uri.fsPath; }
	get lineCount(): number { return this.text.split('\n').length; }
	get eol(): EndOfLine { return this.text.includes('\r\n') ? EndOfLine.CRLF : EndOfLine.LF; }
	getText(range?: Range): string {
		if (!range) {
			return this.text;
		}
		return this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
	}
	lineAt(line: number): TextLine {
		const lines = this.text.split('\n');
		const t = (lines[line] ?? '').replace(/\r$/, '');
		return { text: t, lineNumber: line, range: new Range(line, 0, line, t.length) };
	}
	offsetAt(p: Position): number {
		const lines = this.text.split('\n');
		let off = 0;
		for (let i = 0; i < p.line && i < lines.length; i++) {
			off += lines[i].length + 1;
		}
		const lineLen = (lines[Math.min(p.line, lines.length - 1)] ?? '').length;
		return Math.min(off + Math.min(p.character, lineLen), this.text.length);
	}
	positionAt(offset: number): Position {
		const clamped = Math.max(0, Math.min(offset, this.text.length));
		const before = this.text.slice(0, clamped).split('\n');
		return new Position(before.length - 1, before[before.length - 1].length);
	}
	save(): Promise<boolean> { return Promise.resolve(true); }
}

const LANGUAGES: Record<string, string> = {
	ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', jsx: 'javascriptreact', mjs: 'javascript', cjs: 'javascript',
	json: 'json', md: 'markdown', py: 'python', rs: 'rust', go: 'go', java: 'java', cs: 'csharp', cpp: 'cpp', c: 'c', h: 'c',
	rb: 'ruby', php: 'php', sh: 'shellscript', yml: 'yaml', yaml: 'yaml', html: 'html', css: 'css', scss: 'scss', sql: 'sql',
	kt: 'kotlin', swift: 'swift', toml: 'toml', xml: 'xml',
};

function languageForPath(file: string): string {
	return LANGUAGES[path.extname(file).slice(1).toLowerCase()] ?? 'plaintext';
}

export class WorkspaceEdit {
	readonly ops: Array<{ uri: Uri; range: Range; text: string }> = [];
	replace(uri: Uri, range: Range, text: string): void { this.ops.push({ uri, range, text }); }
	insert(uri: Uri, position: Position, text: string): void { this.ops.push({ uri, range: new Range(position, position), text }); }
}

// ---------------------------------------------------------------------------------------------
// Enums and small value types
// ---------------------------------------------------------------------------------------------

export enum ConfigurationTarget { Global = 1, Workspace = 2, WorkspaceFolder = 3 }
export enum FileType { Unknown = 0, File = 1, Directory = 2, SymbolicLink = 64 }
export enum ProgressLocation { Notification = 15, Window = 10, SourceControl = 1 }
export enum ViewColumn { Active = -1, Beside = -2, One = 1, Two = 2 }
export enum StatusBarAlignment { Left = 1, Right = 2 }

export class RelativePattern {
	readonly baseUri: Uri;
	constructor(base: WorkspaceFolder | Uri | string, readonly pattern: string) {
		this.baseUri = typeof base === 'string' ? Uri.file(base) : 'uri' in base ? base.uri : base;
	}
}
export type GlobPattern = string | RelativePattern;

export interface WorkspaceFolder { readonly uri: Uri; readonly name: string; readonly index: number }

export class FileSystemError extends Error {
	constructor(message: string, readonly code = 'Unknown') { super(message); this.name = 'FileSystemError'; }
	static FileNotFound(m?: string): FileSystemError { return new FileSystemError(m ?? 'File not found', 'FileNotFound'); }
}

// ---------------------------------------------------------------------------------------------
// Persistent state
// ---------------------------------------------------------------------------------------------

export interface Memento {
	keys(): readonly string[];
	get<T>(key: string): T | undefined;
	get<T>(key: string, defaultValue: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function logHost(line: string): void {
	try {
		console.error('[host]', line);
		host().notify({ kind: 'log', channel: 'Stormcoder', line: line + '\n' });
	} catch {
		// logging must never break the caller
	}
}

/**
 * Reads a JSON object file. A missing file is `{}`; an unparseable one is moved aside to
 * `*.corrupt-<timestamp>` (so it can be recovered by hand) and logged, instead of being
 * silently replaced by `{}` and overwritten on the next write. A file that exists but cannot
 * be opened (another program holds it) comes back as `undefined`: it may be perfectly good,
 * so the caller must not write over it.
 */
function readObjectFile<V>(file: string, waitMs?: number): Record<string, V> | undefined {
	const read = readJsonFileChecked<unknown>(file, {}, waitMs);
	if (!read.error && isPlainObject(read.value)) {
		return read.value as Record<string, V>;
	}
	if (read.unreadable) {
		logHost(`${file} could not be opened (${read.error}); it is left alone and will be tried again.`);
		return undefined;
	}
	const moved = quarantineFile(file);
	logHost(`${file} could not be read (${read.error ?? 'not a JSON object'}); ${moved ? `moved to ${moved}` : 'left in place'} and starting empty.`);
	return {};
}

/** Prefix every setting and stored key had before the product was renamed. */
const LEGACY_SETTINGS_PREFIX = 'openvsChat.';

/**
 * Moves entries stored under the pre-rename `openvsChat.` prefix to `stormcoder.` and saves the
 * file. The prefix names API keys, sign-in sessions, chat history, remote-control secrets and
 * consent decisions, so without this an existing install would lose all of them at the rename.
 * A key already present under the new name wins. Values are moved as stored (secrets stay
 * encrypted), so nothing needs decrypting.
 */
function migrateLegacyKeys<V>(data: Record<string, V>, file: string): Record<string, V> {
	const legacy = Object.keys(data).filter(k => k.startsWith(LEGACY_SETTINGS_PREFIX));
	if (!legacy.length) {
		return data;
	}
	const migrated: Record<string, V> = {};
	for (const [key, value] of Object.entries(data)) {
		if (!key.startsWith(LEGACY_SETTINGS_PREFIX)) {
			migrated[key] = value;
		}
	}
	for (const key of legacy) {
		const next = 'stormcoder.' + key.slice(LEGACY_SETTINGS_PREFIX.length);
		if (!(next in migrated)) {
			migrated[next] = data[key];
		}
	}
	try {
		writeJsonFile(file, migrated);
	} catch (err) {
		logHost(`could not save migrated keys in ${file}: ${err instanceof Error ? err.message : String(err)}`);
	}
	return migrated;
}

/** How often a file that could not be opened is tried again while something asks for its contents. */
const REOPEN_INTERVAL_MS = 1_000;

/**
 * The contents of one JSON object file, written through on every change. When the file could not
 * be opened, changes are kept in memory only and the file is never written over; once it can be
 * read, they are applied on top of what it holds and saved.
 */
class ObjectFile<V> {
	private data: Record<string, V> = {};
	/** Keys changed while the file could not be opened (`undefined` = removed). Set only while that is so. */
	private unsaved: Map<string, V | undefined> | undefined;
	private lastTry = 0;
	private told = false;

	constructor(private readonly file: string) {
		this.load();
	}

	/** Reads the file again (a new engine starting on it), keeping changes that never reached the disk. */
	load(waitMs?: number): void {
		const read = readObjectFile<V>(this.file, waitMs);
		this.lastTry = Date.now();
		if (!read) {
			this.unsaved ??= new Map();
			return;
		}
		this.data = migrateLegacyKeys(read, this.file);
		const waiting = this.unsaved;
		this.unsaved = undefined;
		if (waiting?.size) {
			for (const [key, value] of waiting) {
				this.put(key, value);
			}
			writeJsonFile(this.file, this.data);
		}
	}

	keys(): string[] {
		this.reopen();
		return Object.keys(this.data);
	}

	get(key: string): V | undefined {
		this.reopen();
		return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : undefined;
	}

	/** Sets (or, with `undefined`, removes) a key and saves. */
	set(key: string, value: V | undefined): void {
		this.reopen();
		this.put(key, value);
		if (!this.unsaved) {
			writeJsonFile(this.file, this.data);
			return;
		}
		this.unsaved.set(key, value);
		if (!this.told) {
			this.told = true;
			void window.showErrorMessage(`Stormcoder cannot open ${path.basename(this.file)}: another program is using it. Changes are kept until it can be saved. Close the app only after that program has let go of the file.`);
		}
	}

	private put(key: string, value: V | undefined): void {
		if (value === undefined) {
			delete this.data[key];
		} else {
			this.data[key] = value;
		}
	}

	/** Tries a file that could not be opened again, at most once a second and without waiting. */
	private reopen(): void {
		if (this.unsaved && Date.now() - this.lastTry >= REOPEN_INTERVAL_MS) {
			this.load(0);
		}
	}
}

/**
 * One instance per file for the life of the app. A folder switch builds a new engine while
 * something the old one started (a sign-in waiting on the browser) may still finish: with a
 * copy each, the old one's save dropped every key stored since, and the new one never saw it.
 */
const mementos = new Map<string, FileMemento>();
const secretStores = new Map<string, SecretStorage>();

/** A JSON-file-backed key/value store, written through on every update. */
class FileMemento implements Memento {
	private readonly store: ObjectFile<unknown>;
	constructor(file: string) {
		this.store = new ObjectFile(file);
	}
	/** The store for `file`, read from disk again. */
	static open(file: string): FileMemento {
		const existing = mementos.get(file);
		if (existing) {
			existing.store.load();
			return existing;
		}
		const created = new FileMemento(file);
		mementos.set(file, created);
		return created;
	}
	keys(): readonly string[] { return this.store.keys(); }
	get<T>(key: string, defaultValue?: T): T | undefined {
		const value = this.store.get(key);
		return value === undefined ? defaultValue : value as T;
	}
	async update(key: string, value: unknown): Promise<void> {
		this.store.set(key, value);
	}
}

export interface SecretStorageChangeEvent { key: string }

/** Secrets encrypted with the embedder's `encrypt`/`decrypt` (the OS keychain in the app). */
export class SecretStorage {
	private readonly emitter = new EventEmitter<SecretStorageChangeEvent>();
	readonly onDidChange = this.emitter.event;
	private readonly saved: ObjectFile<string>;
	constructor(file: string) {
		this.saved = new ObjectFile(file);
	}
	/** The store for `file`, read from disk again. */
	static open(file: string): SecretStorage {
		const existing = secretStores.get(file);
		if (existing) {
			existing.saved.load();
			return existing;
		}
		const created = new SecretStorage(file);
		secretStores.set(file, created);
		return created;
	}
	async get(key: string): Promise<string | undefined> {
		const raw = this.saved.get(key);
		if (raw === undefined) {
			return undefined;
		}
		try {
			return await host().decrypt(Buffer.from(raw, 'base64'));
		} catch (err) {
			// The stored value is left untouched (the key may be restored); only report that it is unreadable.
			logHost(`The stored secret "${key}" could not be decrypted: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
	}
	async store(key: string, value: string): Promise<void> {
		this.saved.set(key, (await host().encrypt(value)).toString('base64'));
		this.emitter.fire({ key });
	}
	async delete(key: string): Promise<void> {
		this.saved.set(key, undefined);
		this.emitter.fire({ key });
	}
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export interface ConfigurationChangeEvent { affectsConfiguration(section: string): boolean }

export interface WorkspaceConfiguration {
	get<T>(section: string): T | undefined;
	get<T>(section: string, defaultValue: T): T;
	has(section: string): boolean;
	inspect<T>(section: string): { key: string; defaultValue?: T; globalValue?: T } | undefined;
	update(section: string, value: unknown, target?: ConfigurationTarget | boolean): Thenable<void>;
}

const configEmitter = new EventEmitter<ConfigurationChangeEvent>();
let settingsFile = '';
let settings: Record<string, unknown> = {};
/** Why settings.json could not be parsed; while set, writes are refused so the file is never clobbered. */
let settingsError: string | undefined;
/** Set while settings.json could not be read and there is nothing in memory to fall back on. */
let settingsUnknown = false;
/** Identifies the version of settings.json that `settings` came from; empty when it must be read again. */
let settingsStamp = '';

/**
 * Moves settings saved under the pre-rename `openvsChat.` namespace to `stormcoder.` and
 * saves the file, so an existing install keeps its provider choices, guardrails and MCP
 * servers. A key already present under the new name wins: the user set it after the rename.
 */
function migrateLegacySettings(loaded: Record<string, unknown>, file: string): Record<string, unknown> {
	const legacy = Object.keys(loaded).filter(k => k.startsWith(LEGACY_SETTINGS_PREFIX));
	if (!legacy.length) {
		return loaded;
	}
	const migrated: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(loaded)) {
		if (!key.startsWith(LEGACY_SETTINGS_PREFIX)) {
			migrated[key] = value;
		}
	}
	for (const key of legacy) {
		const next = 'stormcoder.' + key.slice(LEGACY_SETTINGS_PREFIX.length);
		if (!(next in migrated)) {
			migrated[next] = loaded[key];
		}
	}
	try {
		writeJsonFile(file, migrated);
	} catch (err) {
		logHost(`could not save migrated settings: ${err instanceof Error ? err.message : String(err)}`);
	}
	return migrated;
}

/** What tells one version of settings.json from another. */
function stampOf(file: string): string {
	try {
		const stat = fs.statSync(file);
		return stat.size ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : 'missing';
	} catch {
		return 'missing';
	}
}

/** How often settings.json is checked for a change made outside the app. */
const SETTINGS_POLL_MS = 1000;
let watchedSettings: string | undefined;
const onSettingsFileChange = () => syncSettings();

/** Notices edits made to settings.json in another program. One `stat` a second, and no handle held on the folder. */
function watchSettings(file: string): void {
	if (watchedSettings === file) {
		return;
	}
	if (watchedSettings) {
		fs.unwatchFile(watchedSettings, onSettingsFileChange);
	}
	watchedSettings = file;
	fs.watchFile(file, { persistent: false, interval: SETTINGS_POLL_MS }, onSettingsFileChange);
}

/**
 * Loads settings.json again if it is not the version in memory. A file that is missing or
 * empty is an editor halfway through saving it (or a user who deleted it): the settings in
 * memory, guardrails included, stay in force.
 */
function syncSettings(): void {
	const stamp = settingsFile ? stampOf(settingsFile) : 'missing';
	if (stamp !== 'missing' && stamp !== settingsStamp) {
		reloadSettings();
	}
}

function loadSettings(): void {
	const file = path.join(host().userDataDir, 'settings.json');
	if (file !== settingsFile) {
		settings = {};
		settingsUnknown = true;
	}
	settingsFile = file;
	watchSettings(file);
	const stamp = stampOf(file);
	const read = readJsonFileChecked<unknown>(file, {});
	if (!read.error && isPlainObject(read.value)) {
		settings = migrateLegacySettings(read.value, file);
		settingsStamp = settings === read.value ? stamp : stampOf(file);
		settingsError = undefined;
		settingsUnknown = false;
		return;
	}
	settingsStamp = stamp;
	if (read.error && /\b(EBUSY|EACCES|EPERM|EMFILE|ENFILE|EIO|EAGAIN)\b/.test(read.error)) {
		// The file itself may be fine and held by another program (a virus scanner), in which
		// case nothing about it will change when it is let go: look again shortly.
		settingsStamp = '';
		setTimeout(syncSettings, 2000).unref();
	}
	// Keep the settings already in memory (guardrails included) rather than reverting to defaults.
	const first = settingsError === undefined;
	settingsError = read.error ?? 'not a JSON object';
	if (first) {
		logHost(`settings.json is not valid (${settingsError}); keeping the previous settings and refusing to overwrite it until it is fixed.`);
		host().request({
			kind: 'message', level: 'error', modal: false, actions: [], detail: settingsError,
			text: settingsUnknown
				? 'settings.json could not be read. Until it is fixed the agent asks before every edit and command, and settings cannot be changed.'
				: 'settings.json could not be read, so changes to settings are disabled until it is fixed.',
		}).catch(() => undefined);
	}
}

/** Reads the user's settings file again (called when it was edited, in the app or outside it). */
export function reloadSettings(): void {
	const before = settings;
	const wasUnknown = settingsUnknown;
	loadSettings();
	const keys = new Set([...Object.keys(before), ...Object.keys(settings)]);
	const changed = [...keys].filter(k => JSON.stringify(before[k]) !== JSON.stringify(settings[k]));
	if (wasUnknown !== settingsUnknown) {
		changed.push(APPROVAL_KEY);
	}
	if (changed.length) {
		configEmitter.fire({ affectsConfiguration: s => changed.some(k => k === s || k.startsWith(s + '.') || s.startsWith(k + '.')) });
	}
}

const APPROVAL_KEY = 'stormcoder.guardrails.approval';

/** Every setting key the app declares, with its default. */
export function settingDefaults(): Readonly<Record<string, unknown>> {
	return (CONFIG_DEFAULTS as { defaults: Record<string, unknown> }).defaults;
}

function lookup(fullKey: string): unknown {
	if (settingsUnknown && settingsError !== undefined && fullKey === APPROVAL_KEY) {
		// The file may well ask for the strictest policy; the looser default must not stand in for it.
		return 'always';
	}
	if (fullKey in settings) {
		return settings[fullKey];
	}
	const defaults = settingDefaults();
	return fullKey in defaults ? defaults[fullKey] : undefined;
}

function makeConfiguration(section: string): WorkspaceConfiguration {
	const full = (key: string) => section ? `${section}.${key}` : key;
	return {
		get<T>(key: string, defaultValue?: T): T | undefined {
			const v = lookup(full(key));
			if (v === undefined || v === null) {
				return defaultValue;
			}
			// Callers get their own copy, as in VS Code: mutating an array or object read from a
			// setting must not change the stored settings (or the shared defaults) behind its back.
			return (typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v) as T | undefined;
		},
		has: key => full(key) in settings || full(key) in settingDefaults(),
		inspect: <T>(key: string) => ({ key: full(key), defaultValue: settingDefaults()[full(key)] as T | undefined, globalValue: settings[full(key)] as T | undefined }),
		async update(key: string, value: unknown): Promise<void> {
			// Merge into what is on disk now, not into what was read at startup: the user may have edited the file since.
			syncSettings();
			if (settingsError !== undefined) {
				throw new Error(`settings.json is not valid JSON (${settingsError}); fix it before changing settings.`);
			}
			const k = full(key);
			const had = k in settings;
			const previous = settings[k];
			if (value === undefined) {
				delete settings[k];
			} else {
				settings[k] = value;
			}
			try {
				writeJsonFile(settingsFile, settings);
				settingsStamp = stampOf(settingsFile);
			} catch (err) {
				// Memory must not say what the disk does not: put the old value back before reporting.
				if (had) {
					settings[k] = previous;
				} else {
					delete settings[k];
				}
				throw err;
			}
			configEmitter.fire({ affectsConfiguration: s => k === s || k.startsWith(s + '.') });
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

function toPath(uri: Uri): string { return uri.fsPath; }

function mapFsError(err: unknown): never {
	const e = err as NodeJS.ErrnoException;
	if (e?.code === 'ENOENT') {
		throw FileSystemError.FileNotFound(e.message);
	}
	throw err;
}

const fileSystem = {
	async stat(uri: Uri): Promise<{ type: FileType; size: number; mtime: number; ctime: number }> {
		try {
			const s = await fs.promises.lstat(toPath(uri));
			const real = s.isSymbolicLink() ? await fs.promises.stat(toPath(uri)).catch(() => s) : s;
			const type = (real.isDirectory() ? FileType.Directory : real.isFile() ? FileType.File : FileType.Unknown)
				| (s.isSymbolicLink() ? FileType.SymbolicLink : 0);
			return { type, size: real.size, mtime: real.mtimeMs, ctime: real.ctimeMs };
		} catch (err) { return mapFsError(err); }
	},
	async readDirectory(uri: Uri): Promise<[string, FileType][]> {
		try {
			const entries = await fs.promises.readdir(toPath(uri), { withFileTypes: true });
			return await Promise.all(entries.map(async e => {
				if (!e.isSymbolicLink()) {
					return [e.name, e.isDirectory() ? FileType.Directory : e.isFile() ? FileType.File : FileType.Unknown] as [string, FileType];
				}
				// A link reports what it points at, flagged as a link; a dangling one is just a link.
				const target = await fs.promises.stat(path.join(toPath(uri), e.name)).catch(() => undefined);
				const kind = target?.isDirectory() ? FileType.Directory : target?.isFile() ? FileType.File : FileType.Unknown;
				return [e.name, kind | FileType.SymbolicLink] as [string, FileType];
			}));
		} catch (err) { return mapFsError(err); }
	},
	async readFile(uri: Uri): Promise<Uint8Array> {
		try { return new Uint8Array(await fs.promises.readFile(toPath(uri))); } catch (err) { return mapFsError(err); }
	},
	async writeFile(uri: Uri, content: Uint8Array): Promise<void> {
		await fs.promises.mkdir(path.dirname(toPath(uri)), { recursive: true });
		await fs.promises.writeFile(toPath(uri), content);
	},
	async createDirectory(uri: Uri): Promise<void> { await fs.promises.mkdir(toPath(uri), { recursive: true }); },
	async delete(uri: Uri, options?: { recursive?: boolean; useTrash?: boolean }): Promise<void> {
		try {
			const trash = host().trash;
			if (options?.useTrash && trash) {
				await fs.promises.lstat(toPath(uri));
				await trash(toPath(uri));
				return;
			}
			// Without a trash hook the delete is permanent.
			await fs.promises.rm(toPath(uri), { recursive: options?.recursive ?? false, force: false });
		} catch (err) { mapFsError(err); }
	},
	async rename(from: Uri, to: Uri, options?: { overwrite?: boolean }): Promise<void> {
		if (!options?.overwrite && fs.existsSync(toPath(to))) {
			throw new FileSystemError('Target exists', 'FileExists');
		}
		try { await fs.promises.rename(toPath(from), toPath(to)); } catch (err) { mapFsError(err); }
	},
	async copy(from: Uri, to: Uri, options?: { overwrite?: boolean }): Promise<void> {
		try { await fs.promises.cp(toPath(from), toPath(to), { recursive: true, force: options?.overwrite ?? false }); } catch (err) { mapFsError(err); }
	},
};

/** Converts a VS Code-style glob (`**`, `*`, `?`, `[abc]`, `{a,b}`) into an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
	let re = '';
	let depth = 0;
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*') {
			if (glob[i + 1] === '*') {
				i++;
				if (glob[i + 1] === '/') {
					i++;
					re += '(?:.*/)?';
				} else {
					re += '.*';
				}
			} else {
				re += '[^/]*';
			}
		} else if (c === '?') {
			re += '[^/]';
		} else if (c === '[') {
			const close = glob.indexOf(']', i + 2);
			if (close < 0) {
				re += '\\[';
			} else {
				let body = glob.slice(i + 1, close);
				const negate = body[0] === '!' || body[0] === '^';
				if (negate) {
					body = body.slice(1);
				}
				re += `[${negate ? '^' : ''}${body.replace(/[\\^]/g, '\\$&')}]`;
				i = close;
			}
		} else if (c === '{') {
			depth++;
			re += '(?:';
		} else if (c === '}' && depth > 0) {
			depth--;
			re += ')';
		} else if (c === ',' && depth > 0) {
			re += '|';
		} else if (/[.+^$()|[\]\\{}]/.test(c)) {
			re += '\\' + c;
		} else {
			re += c;
		}
	}
	return new RegExp(`^${re}$`);
}

/** The folders a glob applies to: its own base, or every open folder. */
function globRoots(include: GlobPattern): Array<{ dir: string }> {
	return include instanceof RelativePattern ? [{ dir: include.baseUri.fsPath }] : workspaceFolderList().map(f => ({ dir: f.uri.fsPath }));
}

/**
 * Yields matching files one at a time as the walk reaches them, shallow folders first. There
 * is no cap: the caller stops when it has enough, or has spent enough time, and nothing more
 * is read from the disk after that. The rules are those of {@link findFiles}.
 */
async function* walkFiles(roots: Array<{ dir: string }>, include: GlobPattern, exclude?: GlobPattern | null): AsyncGenerator<Uri, void, undefined> {
	const includeRe = globToRegExp(typeof include === 'string' ? include : include.pattern);
	const excludeRe = exclude ? globToRegExp(typeof exclude === 'string' ? exclude : exclude.pattern) : undefined;
	const pruneDirs = /(^|\/)(node_modules|\.git)$/;
	for (const root of roots) {
		// Breadth first, so a capped result holds the shallow files (the project's own source)
		// rather than whatever the deepest-last directory happened to contain.
		const queue = [''];
		// `.gitignore` files met on the way down, keyed by the directory holding each.
		const ignores = new Map<string, GitIgnore>();
		const outer = new OuterIgnores(root.dir);
		const ignored = (childRel: string, isDir: boolean): boolean => {
			let dir = childRel;
			// The nearest `.gitignore` that has an opinion decides, as git does.
			for (;;) {
				const cut = dir.lastIndexOf('/');
				dir = cut < 0 ? '' : dir.slice(0, cut);
				const verdict = ignores.get(dir)?.ignores(dir ? childRel.slice(dir.length + 1) : childRel, isDir);
				if (verdict !== undefined) {
					return verdict;
				}
				if (!dir) {
					return outer.ignores(childRel, isDir);
				}
			}
		};
		// An index rather than `shift()`, which moves every remaining entry each time.
		for (let next = 0; next < queue.length; next++) {
			const rel = queue[next];
			let entries: fs.Dirent[];
			try {
				entries = await fs.promises.readdir(path.join(root.dir, rel), { withFileTypes: true });
			} catch {
				continue;
			}
			if (entries.some(e => e.name === '.gitignore')) {
				try {
					ignores.set(rel, new GitIgnore(await fs.promises.readFile(path.join(root.dir, rel, '.gitignore'), 'utf8')));
				} catch {
					// Unreadable: treated as absent.
				}
			}
			for (const e of entries) {
				const childRel = rel ? `${rel}/${e.name}` : e.name;
				let isDir = e.isDirectory();
				let isFile = e.isFile();
				if (e.isSymbolicLink()) {
					// A linked file is a result; a linked folder is not entered, which keeps link cycles from looping.
					const target = await fs.promises.stat(path.join(root.dir, childRel)).catch(() => undefined);
					isDir = false;
					isFile = target?.isFile() === true;
				}
				if (isDir) {
					if (!pruneDirs.test(childRel) && !(excludeRe && excludeRe.test(`${childRel}/x`)) && !ignored(childRel, true)) {
						queue.push(childRel);
					}
				} else if (isFile && includeRe.test(childRel) && !(excludeRe && excludeRe.test(childRel)) && !ignored(childRel, false)) {
					yield Uri.file(path.join(root.dir, childRel));
				}
			}
		}
	}
}

async function findFiles(include: GlobPattern, exclude?: GlobPattern | null, maxResults?: number): Promise<Uri[]> {
	const limit = maxResults ?? 10_000;
	const results: Uri[] = [];
	if (limit <= 0) {
		return results;
	}
	for await (const uri of walkFiles(globRoots(include), include, exclude)) {
		results.push(uri);
		if (results.length >= limit) {
			break;
		}
	}
	return results;
}

export interface TextSearchQuery { pattern: string; isRegExp?: boolean; isCaseSensitive?: boolean }
export interface TextSearchOptions {
	include?: GlobPattern;
	exclude?: GlobPattern | null;
	maxResults?: number;
	/** Lines wanted around each match; they arrive as {@link TextSearchContext} results. */
	beforeContext?: number;
	afterContext?: number;
	/** Gives up after this long (not part of the editor API). */
	timeoutMs?: number;
	/** Stops the search (not part of the editor API). */
	signal?: AbortSignal;
}

/**
 * Text search through the user's own ripgrep, in the shape of the editor's proposed API.
 * Only offered when `rg` is on the PATH (see `workspace.findTextInFiles` below), and it
 * throws when ripgrep cannot run a query, so callers keep their scan as the fallback.
 */
async function findTextInFiles(query: TextSearchQuery, options: TextSearchOptions, callback: (result: TextSearchMatch | TextSearchContext) => void): Promise<{ limitHit: boolean }> {
	const rg = findRipgrep(host().workspaceFolder);
	if (!rg) {
		throw new Error('ripgrep is not installed.');
	}
	const include = options.include;
	const includeRe = include === undefined ? undefined : globToRegExp(typeof include === 'string' ? include : include.pattern);
	const exclude = options.exclude ? (typeof options.exclude === 'string' ? options.exclude : options.exclude.pattern) : undefined;
	let left = options.maxResults ?? 10_000;
	let limitHit = false;
	for (const root of globRoots(include ?? '**')) {
		if (left <= 0) {
			limitHit = true;
			break;
		}
		const found = await ripgrep(rg, {
			root: root.dir, pattern: query.pattern, isRegExp: query.isRegExp === true, caseSensitive: query.isCaseSensitive === true,
			// Filtered here, not with `--glob`: a glob given to ripgrep also brings ignored files back in.
			accept: file => !includeRe || includeRe.test(file),
			exclude, maxResults: left, before: options.beforeContext, after: options.afterContext, timeoutMs: options.timeoutMs, signal: options.signal,
		});
		limitHit ||= found.limitHit;
		for (const l of found.lines) {
			const uri = Uri.file(path.join(root.dir, l.file));
			if (!l.matches.length) {
				callback({ uri, text: l.text, lineNumber: l.line });
				continue;
			}
			left--;
			callback({
				uri,
				ranges: l.matches.map(([from, to]) => new Range(l.line - 1, from, l.line - 1, to)),
				preview: { text: l.text, matches: l.matches.map(([from, to]) => new Range(0, from, 0, to)) },
			});
		}
	}
	return { limitHit };
}

// ---------------------------------------------------------------------------------------------
// workspace
// ---------------------------------------------------------------------------------------------

/** Whether `file` is `root` or below it. A sibling named `..foo` is inside; `../foo` is not. */
function isInside(root: string, file: string): boolean {
	const rel = path.relative(root, file);
	return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/**
 * The folder one chat's run works in instead of the open project: that chat's git worktree.
 * Held per async call chain, so parallel runs each see their own folder and everything
 * outside a run sees the project.
 */
const folderScope = new AsyncLocalStorage<string>();

/** Where the app keeps per-chat git worktrees. Nothing else may stand in for the project. */
export function worktreesRoot(): string {
	return path.join(host().userDataDir, 'worktrees');
}

function folderList(dir: string | undefined): WorkspaceFolder[] {
	return dir ? [{ uri: Uri.file(dir), name: path.basename(dir), index: 0 }] : [];
}

function workspaceFolderList(): WorkspaceFolder[] {
	return folderList(folderScope.getStore() ?? host().workspaceFolder);
}

const noopEvent: Event<never> = () => new Disposable();

export const workspace = {
	get workspaceFolders(): WorkspaceFolder[] | undefined {
		const list = workspaceFolderList();
		return list.length ? list : undefined;
	},
	/**
	 * The open project, whatever run is in flight. For what lives only in the project folder
	 * and is not checked in, so is absent from a worktree: memory, `.stormcoder/` rules,
	 * skills, MCP configuration.
	 */
	get projectFolders(): WorkspaceFolder[] | undefined {
		const list = folderList(host().workspaceFolder);
		return list.length ? list : undefined;
	},
	/**
	 * Runs `task` with `folder` as the workspace: `workspaceFolders`, `findFiles`,
	 * `asRelativePath` and so every path check, command directory and sandbox root built on
	 * them see that folder and nothing else, for `task` and everything it awaits. The agent
	 * stays confined to exactly one folder; this only chooses which.
	 *
	 * `folder` must be a directory inside {@link worktreesRoot}, and a project must be open:
	 * the scope exists for per-chat worktrees and cannot be pointed anywhere else.
	 */
	runInFolder<T>(folder: string, task: () => T): T {
		const resolved = path.resolve(folder);
		const root = path.resolve(worktreesRoot());
		if (!host().workspaceFolder || resolved === root || !isInside(root, resolved)) {
			throw new Error('A run can only be scoped to a worktree the app created.');
		}
		return folderScope.run(resolved, task);
	},
	/**
	 * Runs `task` with the open project as the workspace, whatever scope the caller is in.
	 * For work that belongs to a chat without a worktree but is started from inside another
	 * chat's run (one agent messaging another): it must not inherit that run's folder.
	 */
	runInProject<T>(task: () => T): T {
		return folderScope.exit(task);
	},
	get name(): string | undefined { return workspaceFolderList()[0]?.name; },
	get isTrusted(): boolean { return host().workspaceTrusted; },
	get workspaceFile(): Uri | undefined { return undefined; },
	get textDocuments(): TextDocument[] { return []; },
	fs: fileSystem,
	getConfiguration: (section?: string): WorkspaceConfiguration => makeConfiguration(section ?? ''),
	onDidChangeConfiguration: configEmitter.event as Event<ConfigurationChangeEvent>,
	onDidSaveTextDocument: noopEvent as Event<TextDocument>,
	onDidChangeWorkspaceFolders: noopEvent as Event<unknown>,
	getWorkspaceFolder(uri: Uri): WorkspaceFolder | undefined {
		return workspaceFolderList().find(f => isInside(f.uri.fsPath, uri.fsPath));
	},
	asRelativePath(pathOrUri: string | Uri, includeWorkspaceFolder?: boolean): string {
		const fsPath = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
		const folder = workspaceFolderList().find(f => isInside(f.uri.fsPath, fsPath));
		if (!folder) {
			return fsPath;
		}
		const rel = path.relative(folder.uri.fsPath, fsPath).replace(/\\/g, '/');
		return includeWorkspaceFolder ? `${folder.name}/${rel}` : rel;
	},
	findFiles,
	/**
	 * As {@link findFiles}, one file at a time and without a cap. Not part of the editor API:
	 * for a scan that stops at a number of matches or a time limit, which a cap on the number
	 * of files cannot express.
	 */
	findFilesLazily: (include: GlobPattern, exclude?: GlobPattern | null): AsyncIterable<Uri> => walkFiles(globRoots(include), include, exclude),
	async openTextDocument(arg: Uri | string): Promise<TextDocument> {
		const uri = typeof arg === 'string' ? Uri.file(arg) : arg;
		let text = '';
		try {
			text = await fs.promises.readFile(uri.fsPath, 'utf8');
		} catch (err) {
			mapFsError(err);
		}
		return new TextDocument(uri, text);
	},
	async applyEdit(edit: WorkspaceEdit): Promise<boolean> {
		try {
			const byFile = new Map<string, WorkspaceEdit['ops']>();
			for (const op of edit.ops) {
				byFile.set(op.uri.fsPath, [...(byFile.get(op.uri.fsPath) ?? []), op]);
			}
			for (const [file, ops] of byFile) {
				const doc = new TextDocument(Uri.file(file), await fs.promises.readFile(file, 'utf8').catch(() => ''));
				let text = doc.getText();
				// Later ranges first, so earlier offsets stay valid.
				// Equal starts (several inserts at one position) apply last-first so they land in call order.
				const ordered = ops
					.map((o, index) => ({ start: doc.offsetAt(o.range.start), end: doc.offsetAt(o.range.end), text: o.text, index }))
					.sort((a, b) => b.start - a.start || b.index - a.index);
				for (const o of ordered) {
					text = text.slice(0, o.start) + o.text + text.slice(o.end);
				}
				await fs.promises.writeFile(file, text, 'utf8');
			}
			return true;
		} catch {
			return false;
		}
	},
	// Present only while `rg` is on the PATH: tools.ts feature-detects it and otherwise falls
	// back to its own sweep.
	get findTextInFiles(): typeof findTextInFiles | undefined { return findRipgrep(host().workspaceFolder) ? findTextInFiles : undefined; },
} as {
	workspaceFolders: WorkspaceFolder[] | undefined;
	projectFolders: WorkspaceFolder[] | undefined;
	runInFolder<T>(folder: string, task: () => T): T;
	runInProject<T>(task: () => T): T;
	name: string | undefined;
	isTrusted: boolean;
	workspaceFile: Uri | undefined;
	textDocuments: TextDocument[];
	fs: typeof fileSystem;
	getConfiguration(section?: string): WorkspaceConfiguration;
	onDidChangeConfiguration: Event<ConfigurationChangeEvent>;
	onDidSaveTextDocument: Event<TextDocument>;
	onDidChangeWorkspaceFolders: Event<unknown>;
	getWorkspaceFolder(uri: Uri): WorkspaceFolder | undefined;
	asRelativePath(pathOrUri: string | Uri, includeWorkspaceFolder?: boolean): string;
	findFiles(include: GlobPattern, exclude?: GlobPattern | null, maxResults?: number): Thenable<Uri[]>;
	openTextDocument(arg: Uri | string): Thenable<TextDocument>;
	applyEdit(edit: WorkspaceEdit): Thenable<boolean>;
	findFilesLazily(include: GlobPattern, exclude?: GlobPattern | null): AsyncIterable<Uri>;
	readonly findTextInFiles?: (query: TextSearchQuery, options: TextSearchOptions, callback: (result: TextSearchMatch | TextSearchContext) => void) => Thenable<{ limitHit: boolean }>;
};

export interface TextSearchMatch {
	uri: Uri;
	ranges: Range | Range[];
	preview: { text: string; matches: Range | Range[] };
}

/** An unmatched line reported around a {@link TextSearchMatch}. `lineNumber` is 1-based. */
export interface TextSearchContext {
	uri: Uri;
	text: string;
	lineNumber: number;
}

// ---------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------

const commandTable = new Map<string, (...args: never[]) => unknown>();

export const commands = {
	registerCommand(id: string, callback: (...args: never[]) => unknown): Disposable {
		commandTable.set(id, callback);
		return new Disposable(() => commandTable.delete(id));
	},
	async executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T | undefined> {
		if (id === 'stormcoder.view.focus') {
			host().notify({ kind: 'focus', view: 'chat' });
			return undefined;
		}
		const fn = commandTable.get(id);
		if (!fn) {
			// Editor commands (inline suggestions, setContext, …) have nothing to run here.
			return undefined;
		}
		return await (fn as (...a: unknown[]) => unknown)(...args) as T;
	},
	getCommands: async (): Promise<string[]> => [...commandTable.keys()],
};

/** Runs a registered command by id; used by the shell's menu and palette. */
export function runCommand(id: string, ...args: unknown[]): Promise<unknown> {
	return commands.executeCommand(id, ...args);
}

/** The ids of all registered commands. */
export function registeredCommands(): string[] {
	return [...commandTable.keys()];
}

// ---------------------------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------------------------

export interface MessageOptions { modal?: boolean; detail?: string }
export interface QuickPickItem { label: string; description?: string; detail?: string; picked?: boolean }
export interface InputBoxOptions { title?: string; prompt?: string; placeHolder?: string; value?: string; password?: boolean; ignoreFocusOut?: boolean; validateInput?(v: string): string | undefined | null | Thenable<string | undefined | null> }
export interface QuickPickOptions { title?: string; placeHolder?: string; canPickMany?: boolean; ignoreFocusOut?: boolean; matchOnDescription?: boolean; matchOnDetail?: boolean }
export interface OpenDialogOptions { title?: string; canSelectFiles?: boolean; canSelectFolders?: boolean; canSelectMany?: boolean; defaultUri?: Uri; openLabel?: string; filters?: Record<string, string[]> }

function show(level: 'info' | 'warn' | 'error') {
	return async (text: string, ...rest: Array<MessageOptions | string | { title: string }>): Promise<string | undefined> => {
		const options = rest.find((r): r is MessageOptions => typeof r === 'object' && !('title' in r)) as MessageOptions | undefined;
		const actions = rest.filter((r): r is string => typeof r === 'string');
		const answer = await host().request({ kind: 'message', level, text, detail: options?.detail, modal: options?.modal === true, actions });
		return typeof answer === 'string' ? answer : undefined;
	};
}

type QuickPickFn = {
	<T extends QuickPickItem | string>(items: readonly T[] | Thenable<readonly T[]>, options: QuickPickOptions & { canPickMany: true }): Promise<T[] | undefined>;
	<T extends QuickPickItem | string>(items: readonly T[] | Thenable<readonly T[]>, options?: QuickPickOptions): Promise<T | undefined>;
};

async function showQuickPick<T extends QuickPickItem | string>(items: readonly T[] | Thenable<readonly T[]>, options?: QuickPickOptions): Promise<T | T[] | undefined> {
	const list = await items;
	const entries = list.map(i => typeof i === 'string' ? { label: i } : { label: i.label, description: i.description, detail: i.detail, picked: i.picked });
	const answer = await host().request({ kind: 'pick', title: options?.title, placeholder: options?.placeHolder, many: options?.canPickMany === true, items: entries, sticky: options?.ignoreFocusOut === true });
	if (answer === undefined || answer === null) {
		return undefined;
	}
	if (options?.canPickMany) {
		return (answer as number[]).map(i => list[i]);
	}
	return list[answer as number];
}

let progressIds = 0;
/** Running `withProgress` tasks that offered a Cancel button, by progress id. */
const cancellableProgress = new Map<number, CancellationTokenSource>();

/** Cancels the `withProgress` task with this id (the shell's Cancel button); unknown ids are ignored. */
export function cancelProgress(id: number): void {
	cancellableProgress.get(id)?.cancel();
}

export interface OutputChannel {
	readonly name: string;
	append(value: string): void;
	appendLine(value: string): void;
	show(preserveFocus?: boolean): void;
	hide(): void;
	clear(): void;
	dispose(): void;
}

export interface StatusBarItem {
	text: string;
	tooltip: string | undefined;
	command: string | undefined;
	show(): void;
	hide(): void;
	dispose(): void;
}

export interface UriHandler { handleUri(uri: Uri): unknown }
const uriHandlers: UriHandler[] = [];

/** Delivers an OS-routed `stormcoder://` link to the registered handler (OAuth callbacks). */
export function deliverUri(uri: string): void {
	for (const h of [...uriHandlers]) {
		try {
			h.handleUri(Uri.parse(uri));
		} catch (err) {
			console.error('[host] uri handler failed:', err);
		}
	}
}

/** The stub the chat code gets for the editor surface it expects; there is no editor here. */
export interface TextEditor {
	document: TextDocument;
	selection: Selection;
	edit(cb: (b: { insert(p: Position, t: string): void }) => void): Thenable<boolean>;
}

/** An output log is started afresh past this size, keeping one earlier generation. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export const window = {
	showInformationMessage: show('info'),
	showWarningMessage: show('warn'),
	showErrorMessage: show('error'),
	async showInputBox(options?: InputBoxOptions): Promise<string | undefined> {
		let value = options?.value;
		for (;;) {
			const v = await host().request({ kind: 'input', title: options?.title, prompt: options?.prompt, placeholder: options?.placeHolder, value, password: options?.password, sticky: options?.ignoreFocusOut === true });
			if (typeof v !== 'string') {
				return undefined;
			}
			const problem = options?.validateInput ? await options.validateInput(v) : undefined;
			if (!problem) {
				return v;
			}
			// Ask again with what was typed, so the user fixes it instead of retyping it.
			value = v;
			host().request({ kind: 'message', level: 'warn', text: problem, modal: false, actions: [] }).catch(() => undefined);
		}
	},
	showQuickPick: showQuickPick as QuickPickFn,
	async showOpenDialog(options?: OpenDialogOptions): Promise<Uri[] | undefined> {
		const answer = await host().request({
			kind: 'openDialog', title: options?.title, folders: options?.canSelectFolders === true,
			files: options?.canSelectFiles !== false, many: options?.canSelectMany === true, defaultPath: options?.defaultUri?.fsPath,
		});
		return Array.isArray(answer) && answer.length ? (answer as string[]).map(p => Uri.file(p)) : undefined;
	},
	async showTextDocument(arg: TextDocument | Uri): Promise<undefined> {
		const uri = arg instanceof Uri ? arg : arg.uri;
		await host().request({ kind: 'edit', path: uri.fsPath });
		return undefined;
	},
	async withProgress<R>(options: { location: ProgressLocation; title?: string; cancellable?: boolean }, task: (progress: { report(v: { message?: string; increment?: number }): void }, token: CancellationToken) => Thenable<R>): Promise<R> {
		const id = ++progressIds;
		const cts = new CancellationTokenSource();
		const cancellable = options.cancellable === true;
		if (cancellable) {
			cancellableProgress.set(id, cts);
		}
		host().notify({ kind: 'progress', id, title: options.title, done: false, cancellable });
		try {
			return await task({ report: v => host().notify({ kind: 'progress', id, title: options.title, message: v.message, done: false, cancellable }) }, cts.token);
		} finally {
			cancellableProgress.delete(id);
			host().notify({ kind: 'progress', id, title: options.title, done: true, cancellable });
			cts.dispose();
		}
	},
	createOutputChannel(name: string): OutputChannel {
		const file = path.join(host().userDataDir, 'logs', `${name.replace(/[^\w.-]+/g, '_')}.log`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// The log is append-only; keep one previous generation so it cannot grow without bound.
		let size = 0;
		const rotate = () => {
			try {
				size = fs.statSync(file).size;
				if (size > MAX_LOG_BYTES) {
					fs.renameSync(file, `${file}.1`);
					size = 0;
				}
			} catch {
				// no log yet, or it cannot be rotated; appending still works
				size = 0;
			}
		};
		rotate();
		// One write at a time, so lines keep their order and a rotation never races an append.
		let queue: Promise<void> = Promise.resolve();
		const write = (line: string) => {
			queue = queue.then(async () => {
				size += Buffer.byteLength(line);
				if (size > MAX_LOG_BYTES) {
					rotate();
				}
				await fs.promises.appendFile(file, line).catch(() => undefined);
			});
			host().notify({ kind: 'log', channel: name, line });
		};
		return {
			name,
			append: v => write(v),
			appendLine: v => write(v + '\n'),
			show: () => { void host().request({ kind: 'edit', path: file }); },
			hide: () => undefined,
			clear: () => { queue = queue.then(() => fs.promises.writeFile(file, '').catch(() => undefined)); },
			dispose: () => undefined,
		};
	},
	createStatusBarItem(_alignment?: StatusBarAlignment, _priority?: number): StatusBarItem {
		const id = `status-${++progressIds}`;
		let shown = false;
		const state = { text: '', tooltip: undefined as string | undefined, command: undefined as string | undefined };
		const push = (visible: boolean) => host().notify({ kind: 'status', id, text: state.text, tooltip: state.tooltip, visible });
		// Changes made after show() reach the shell too, as they do in an editor.
		const update = () => { if (shown) { push(true); } };
		return {
			get text() { return state.text; },
			set text(v: string) { state.text = v; update(); },
			get tooltip() { return state.tooltip; },
			set tooltip(v: string | undefined) { state.tooltip = v; update(); },
			get command() { return state.command; },
			set command(v: string | undefined) { state.command = v; update(); },
			show: () => { shown = true; push(true); },
			hide: () => { shown = false; push(false); },
			dispose: () => { shown = false; push(false); },
		};
	},
	registerUriHandler(handler: UriHandler): Disposable {
		uriHandlers.push(handler);
		return new Disposable(() => { const i = uriHandlers.indexOf(handler); if (i >= 0) { uriHandlers.splice(i, 1); } });
	},
	registerWebviewViewProvider(_viewType: string, provider: WebviewViewProvider, _options?: unknown): Disposable {
		const view = createView('chat');
		provider.resolveWebviewView(view as unknown as WebviewView, {}, new CancellationTokenSource().token);
		return new Disposable(() => view.fireDispose());
	},
	createWebviewPanel(_type: string, _title: string, _column: ViewColumn, _options?: unknown): WebviewPanel {
		const panel = createView('settings');
		host().notify({ kind: 'focus', view: 'settings' });
		return panel as unknown as WebviewPanel;
	},
	activeTextEditor: undefined as TextEditor | undefined,
	visibleTextEditors: [] as TextEditor[],
	tabGroups: { all: [] as Array<{ tabs: Array<{ input: unknown; isActive: boolean }> }> },
};

// ---------------------------------------------------------------------------------------------
// Webviews
// ---------------------------------------------------------------------------------------------

export interface Webview {
	options: { enableScripts?: boolean; localResourceRoots?: Uri[] };
	html: string;
	readonly cspSource: string;
	postMessage(message: unknown): Thenable<boolean>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	onDidReceiveMessage: Event<any>;
	asWebviewUri(uri: Uri): Uri;
}
export interface WebviewView {
	readonly webview: Webview;
	readonly visible: boolean;
	onDidDispose: Event<void>;
	onDidChangeVisibility: Event<void>;
	show(preserveFocus?: boolean): void;
}
export interface WebviewPanel extends WebviewView {
	reveal(column?: ViewColumn, preserveFocus?: boolean): void;
	dispose(): void;
}
export interface WebviewViewProvider {
	resolveWebviewView(view: WebviewView, context: unknown, token: CancellationToken): Thenable<void> | void;
}

/** The origin the shell serves bundled assets from; webview HTML references files below it. */
export const ASSET_ORIGIN = 'stormcoder-asset://app';

const liveViews = new Map<ViewId, ReturnType<typeof createView>>();

function createView(id: ViewId) {
	const messages = new EventEmitter<unknown>();
	const disposed = new EventEmitter<void>();
	const visible = new EventEmitter<void>();
	const webview: Webview = {
		options: {},
		cspSource: ASSET_ORIGIN,
		onDidReceiveMessage: messages.event,
		asWebviewUri: uri => {
			// Files under the app root become asset URLs; anything else is passed through.
			if (!isInside(host().appRoot, uri.fsPath)) {
				return uri;
			}
			const rel = path.relative(host().appRoot, uri.fsPath).replace(/\\/g, '/');
			return Uri.parse(`${ASSET_ORIGIN}/${rel}`);
		},
		postMessage: async message => { host().postToView(id, message); return true; },
		get html() { return html; },
		set html(value: string) { html = value; host().setViewHtml(id, value); },
	};
	let html = '';
	const view = {
		webview,
		visible: true,
		onDidDispose: disposed.event,
		onDidChangeVisibility: visible.event,
		show: () => host().notify({ kind: 'focus', view: id }),
		reveal: () => host().notify({ kind: 'focus', view: id }),
		dispose: () => view.fireDispose(),
		// Once only, and never unregisters a newer view that has since taken this id over
		// (a stale subscription disposed after a folder switch would otherwise silence it).
		fireDispose: () => {
			if (isDisposed) {
				return;
			}
			isDisposed = true;
			if (liveViews.get(id) === view) {
				liveViews.delete(id);
			}
			disposed.fire();
		},
		receive: (message: unknown) => messages.fire(message),
	};
	let isDisposed = false;
	liveViews.set(id, view);
	return view;
}

/** Routes a message from a shell iframe to the webview object the chat code holds. */
export function deliverToView(id: ViewId, message: unknown): void {
	liveViews.get(id)?.receive(message);
}

// ---------------------------------------------------------------------------------------------
// env, extensions, languages
// ---------------------------------------------------------------------------------------------

export const env = {
	get uriScheme(): string { return host().uriScheme; },
	appName: 'Stormcoder',
	language: 'en',
	get machineId(): string { return crypto.createHash('sha256').update(os.hostname() + os.userInfo().username).digest('hex'); },
	openExternal: (uri: Uri | string): Thenable<boolean> => host().openExternal(typeof uri === 'string' ? uri : uri.toExternalString()),
	/**
	 * Opens a file of the user's in their code editor (at a line), or shows it in the file
	 * manager. False when the embedder cannot. Not part of the real API: the caller checks the path.
	 */
	openFile: async (uri: Uri, how: { line?: number; reveal?: boolean } = {}): Promise<boolean> => {
		const open = host().openFile;
		return uri.scheme === 'file' && open ? open(uri.fsPath, how) : false;
	},
	asExternalUri: async (uri: Uri): Promise<Uri> => uri,
	clipboard: {
		readText: (): Thenable<string> => host().readClipboard(),
		writeText: (text: string): Thenable<void> => host().writeClipboard(text),
	},
};

export const extensions = {
	getExtension<T = unknown>(_id: string): { isActive: boolean; activate(): Thenable<T>; exports: T } | undefined { return undefined; },
};

// ---------------------------------------------------------------------------------------------
// Extension context
// ---------------------------------------------------------------------------------------------

export interface ExtensionContext {
	readonly subscriptions: IDisposable[];
	readonly extensionPath: string;
	readonly extensionUri: Uri;
	readonly globalState: Memento;
	readonly workspaceState: Memento;
	readonly secrets: SecretStorage;
	readonly globalStorageUri: Uri;
	readonly storageUri: Uri | undefined;
}

/** Builds the context the chat code receives at activation. */
export function createContext(): ExtensionContext {
	const env = host();
	loadSettings();
	const wsKey = env.workspaceFolder
		? crypto.createHash('sha1').update(path.resolve(env.workspaceFolder).toLowerCase()).digest('hex').slice(0, 16)
		: 'no-folder';
	const stateDir = path.join(env.userDataDir, 'state');
	return {
		subscriptions: [],
		extensionPath: env.appRoot,
		extensionUri: Uri.file(env.appRoot),
		globalState: FileMemento.open(path.join(stateDir, 'global.json')),
		workspaceState: FileMemento.open(path.join(stateDir, `workspace-${wsKey}.json`)),
		secrets: SecretStorage.open(path.join(env.userDataDir, 'secrets.json')),
		globalStorageUri: Uri.file(path.join(env.userDataDir, 'storage')),
		storageUri: env.workspaceFolder ? Uri.file(path.join(env.userDataDir, 'storage', wsKey)) : undefined,
	};
}

/** Clears every registration so the extension can be activated afresh (folder switch). */
export function resetHost(): void {
	commandTable.clear();
	uriHandlers.length = 0;
	for (const v of [...liveViews.values()]) {
		v.fireDispose();
	}
}

// Editor-only surfaces are exported as inert values so a stray reference compiles and no-ops.
export const languages = {
	registerInlineCompletionItemProvider: (): Disposable => new Disposable(),
	registerCodeActionsProvider: (): Disposable => new Disposable(),
};
