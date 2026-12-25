/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { READ_RETRY_MS, readJson, writeFileAtomic } from '../src/session/jsonFile';

/** The ids of the two webviews the chat code talks to. */
export type ViewId = 'chat' | 'settings';

/** One choice in a quick pick. */
export interface PickEntry {
	label: string;
	description?: string;
	detail?: string;
	picked?: boolean;
}

/** A request the host makes of the desktop shell (toast, prompt, picker, progress, file dialog). */
export type UiRequest =
	| { kind: 'message'; level: 'info' | 'warn' | 'error'; text: string; detail?: string; modal: boolean; actions: string[] }
	| { kind: 'input'; title?: string; prompt?: string; placeholder?: string; value?: string; password?: boolean; sticky?: boolean }
	| { kind: 'pick'; title?: string; placeholder?: string; many: boolean; items: PickEntry[]; sticky?: boolean }
	| { kind: 'openDialog'; title?: string; folders: boolean; files: boolean; many: boolean; defaultPath?: string }
	| { kind: 'edit'; path: string };

/** A fire-and-forget notification to the shell. */
export type UiEvent =
	| { kind: 'progress'; id: number; title?: string; message?: string; done: boolean; cancellable?: boolean }
	| { kind: 'status'; id: string; text: string; tooltip?: string; visible: boolean }
	| { kind: 'log'; channel: string; line: string }
	| { kind: 'focus'; view: ViewId }
	| { kind: 'workspace'; folder: string | undefined };

/**
 * Everything the compatibility layer needs from the process that embeds it. The Electron
 * main process supplies the real implementations; tests supply in-memory ones, which is why
 * `host/` never imports `electron`.
 */
export interface HostEnvironment {
	/** Root holding `media/`, `skills/`, `relay-pwa/` and the bundled `.env` reader's directory. */
	appRoot: string;
	/** Per-user data directory (settings, state, logs, secrets). */
	userDataDir: string;
	/** The open project folder, if any. */
	workspaceFolder: string | undefined;
	/** Whether the user has marked the open folder as trusted. */
	workspaceTrusted: boolean;
	/** The URI scheme the OS routes back to this app (OAuth callbacks). */
	uriScheme: string;
	appVersion: string;
	/** Shows UI and resolves with the user's answer (`undefined` = dismissed). */
	request(req: UiRequest): Promise<unknown>;
	notify(event: UiEvent): void;
	/** Sends a message to a webview. */
	postToView(view: ViewId, message: unknown): void;
	/** Stores the HTML a webview should load. */
	setViewHtml(view: ViewId, html: string): void;
	openExternal(url: string): Promise<boolean>;
	/** Opens a file in the user's code editor at a line, or (`reveal`) shows it in the file manager. */
	openFile?(file: string, how: { line?: number; reveal?: boolean }): Promise<boolean>;
	readClipboard(): Promise<string>;
	writeClipboard(text: string): Promise<void>;
	/** Moves a file or folder to the OS trash. Optional: without it, `useTrash` deletes are permanent. */
	trash?(file: string): Promise<void>;
	/** Encrypts/decrypts secrets at rest. */
	encrypt(plain: string): Buffer | Promise<Buffer>;
	decrypt(data: Buffer): string | Promise<string>;
	/**
	 * How the engine reaches the network. When given it replaces the global `fetch`, so every
	 * provider, sign-in and MCP call goes through it. The app supplies Chromium's network
	 * stack, which knows the system proxy and the operating system's certificates; Node's own
	 * `fetch` knows neither.
	 */
	fetch?: typeof globalThis.fetch;
}

let current: HostEnvironment | undefined;

/** Installs the environment. Must be called before the shim is first used. */
export function configureHost(env: HostEnvironment): void {
	current = env;
	if (env.fetch) {
		globalThis.fetch = env.fetch;
	}
}

/** The installed environment. */
export function host(): HostEnvironment {
	if (!current) {
		throw new Error('The host environment has not been configured.');
	}
	return current;
}

/** Writes JSON so a crash never leaves half a file, waiting out a file another program holds open (see `writeFileAtomic`). */
export function writeJsonFile(file: string, value: unknown): void {
	writeFileAtomic(file, JSON.stringify(value, null, '\t'));
}

/** The outcome of reading a JSON file: the value, plus why it could not be used (if so). */
export interface JsonReadResult<T> {
	value: T;
	/** Set when the file exists but is unreadable or not valid JSON; `value` is then the fallback. */
	error?: string;
	/** Set with `error` when the file could not be opened at all: it may be fine, so it must not be replaced. */
	unreadable?: boolean;
}

/** `text` without a leading UTF-8 byte order mark. */
export function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/** Reads JSON, telling a missing file (fine, `fallback`) apart from a corrupt one (`error` set). `waitMs` is how long a file held by another program is waited for. */
export function readJsonFileChecked<T>(file: string, fallback: T, waitMs = READ_RETRY_MS): JsonReadResult<T> {
	const read = readJson(file, fs, waitMs);
	if (read.status === 'ok') {
		return { value: read.value as T };
	}
	return read.status === 'missing' ? { value: fallback } : { value: fallback, error: read.error, ...(read.status === 'unreadable' ? { unreadable: true } : {}) };
}

/** Renames an unparseable file to `<file>.corrupt-<timestamp>` so it is kept for recovery; returns the new path. */
export function quarantineFile(file: string): string | undefined {
	const target = `${file}.corrupt-${Date.now()}`;
	try {
		fs.renameSync(file, target);
		return target;
	} catch {
		return undefined;
	}
}

/** Reads JSON, returning `fallback` for a missing or corrupt file. */
export function readJsonFile<T>(file: string, fallback: T): T {
	return readJsonFileChecked(file, fallback).value;
}
