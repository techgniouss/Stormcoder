/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CANCEL_REASON, McpCallResult, McpToolDef, abortError, listAllTools, readCallResult } from './client';

/**
 * Handshake and `tools/list` budget — the same reasoning as the stdio client's: a server
 * that cannot introduce itself promptly is broken, and this is paid at startup. Slightly
 * longer than stdio's because this one crosses a network.
 */
const REQUEST_TIMEOUT_MS = 30_000;

/** `tools/call` budget. A remote tool call is real work (a search, a query, a build). */
const CALL_TIMEOUT_MS = 120_000;

const PROTOCOL_VERSION = '2025-06-18';
/** The version the legacy HTTP+SSE servers were written against. */
const LEGACY_PROTOCOL_VERSION = '2024-11-05';

/** Per-server configuration for a remote (HTTP) MCP server. */
export interface McpHttpConfig {
	readonly url: string;
	/** Extra request headers — an `Authorization: Bearer …` for a hosted server, usually. */
	readonly headers?: Record<string, string>;
	/** Overrides the handshake / `tools/call` budgets (milliseconds); for tests. */
	readonly requestTimeoutMs?: number;
}

/** Most redirects followed for one request. */
const MAX_REDIRECTS = 5;
/** The only request headers that survive a redirect to another origin; everything else may be a credential. */
const CROSS_ORIGIN_HEADERS = new Set(['content-type', 'accept']);

/**
 * `fetch` that follows redirects itself. The platform's own redirect handling drops
 * `Authorization` when the origin changes but forwards every other header, so a configured
 * `x-api-key` would be sent to wherever a server (or anything in its path) redirected to.
 * Here a hop to another origin keeps only {@link CROSS_ORIGIN_HEADERS}.
 */
async function fetchFollowing(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }): Promise<Response> {
	let current = url;
	let { method, headers, body } = init;
	for (let hop = 0; ; hop++) {
		const response = await fetch(current, { method, headers, body, signal: init.signal, redirect: 'manual' });
		const location = response.headers.get('location');
		if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
			return response;
		}
		response.body?.cancel().catch(() => { /* not needed */ });
		if (hop >= MAX_REDIRECTS) {
			throw new Error(`MCP server redirected more than ${MAX_REDIRECTS} times.`);
		}
		const next = new URL(location, current);
		if (next.origin !== new URL(current).origin) {
			headers = Object.fromEntries(Object.entries(headers).filter(([name]) => CROSS_ORIGIN_HEADERS.has(name.toLowerCase())));
		}
		if (response.status !== 307 && response.status !== 308 && method === 'POST') {
			method = 'GET';
			body = undefined;
			headers = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type'));
		}
		current = next.toString();
	}
}

/** A non-2xx reply, carrying its status so the caller can react to a 404 specifically. */
class HttpStatusError extends Error {
	constructor(readonly status: number, statusText: string) {
		super(`MCP server returned HTTP ${status} ${statusText}.`.trim());
	}
}

/**
 * Which wire a server turned out to speak. Decided once during {@link McpHttpClient.start}
 * and never revisited: the two differ in where a *response* arrives, so guessing per
 * request would strand replies.
 */
type Transport = 'streamable' | 'legacy-sse';

/** One in-flight JSON-RPC request. */
interface Pending {
	resolve: (value: any) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * A Model Context Protocol client over HTTP, covering both transports in the wild:
 *
 *   * **Streamable HTTP** (the current spec): every request is a POST, and the reply comes
 *     back either as `application/json` or as a short `text/event-stream` on that same
 *     response.
 *   * **HTTP+SSE** (the 2024-11-05 transport, still what a lot of deployed servers speak):
 *     a long-lived GET carries every reply, and requests are POSTed to a second URL the
 *     server names in its opening `endpoint` event.
 *
 * Both are needed. Hosted MCP servers — the ones that need no local install, and therefore
 * the ones that make "connect a tool" a URL rather than a toolchain — are split across the
 * two, and before this the extension had no HTTP transport at all: a server configured with
 * a `url` was skipped with a note, so none of that ecosystem was reachable.
 *
 * Dependency-free, and deliberately parallel in shape to {@link McpStdioClient} so
 * {@link McpManager} can hold either behind one interface.
 */
export class McpHttpClient {
	private readonly pending = new Map<number, Pending>();
	private nextId = 1;
	private closed = false;
	private transport: Transport = 'streamable';
	/** Server-assigned session id (`Mcp-Session-Id`), echoed on every later request. */
	private sessionId?: string;
	/** Where requests are POSTed. The configured URL, until a legacy server names another. */
	private postUrl: string;
	/** Aborts the long-lived GET stream of the legacy transport on dispose. */
	private readonly streamAbort = new AbortController();
	/** Resolves once the legacy transport has learned its POST endpoint. */
	private endpointReady?: Promise<void>;
	/** The version the server agreed to in `initialize`; echoed in `mcp-protocol-version`. */
	private protocolVersion = PROTOCOL_VERSION;
	/** The initialize params, kept to re-handshake when the server forgets our session. */
	private initParams?: Record<string, unknown>;
	/** A re-initialize in progress, shared by concurrent requests that hit the same 404. */
	private reinitializing?: Promise<void>;

	constructor(private readonly config: McpHttpConfig) {
		this.postUrl = config.url;
	}

	/** Connects, negotiating the transport, and completes the MCP initialize handshake. */
	async start(): Promise<void> {
		const init = {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: 'openvs-chat', version: '1.0.0' },
		};
		this.initParams = init;
		try {
			await this.initialize(init);
		} catch (err) {
			// A server that only speaks the legacy transport answers a POST with 405 (or
			// 404 when the POST path is a different one entirely). That is not a failure to
			// report — it is the other transport announcing itself, so try it before giving up.
			if (!isLegacySignal(err)) {
				throw err;
			}
			this.transport = 'legacy-sse';
			await this.openLegacyStream();
			this.initParams = { ...init, protocolVersion: LEGACY_PROTOCOL_VERSION };
			await this.initialize(this.initParams);
		}
		this.notify('notifications/initialized', {});
	}

	/** Sends `initialize` and records the protocol version the server settled on. */
	private async initialize(params: Record<string, unknown>): Promise<void> {
		const result = await this.request('initialize', params);
		if (typeof result?.protocolVersion === 'string' && result.protocolVersion) {
			this.protocolVersion = result.protocolVersion;
		}
	}

	async listTools(): Promise<McpToolDef[]> {
		return listAllTools(params => this.request('tools/list', params));
	}

	/** Calls a tool and returns its text and pictures. Aborting `signal` also tells the server to stop working on it. */
	async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
		return readCallResult(await this.request('tools/call', { name, arguments: args }, this.config.requestTimeoutMs ?? CALL_TIMEOUT_MS, signal));
	}

	dispose(): void {
		const wasClosed = this.closed;
		this.closed = true;
		// Best effort: tell a streamable server the session is over so it can free it. Sent
		// before the abort, never awaited, and never allowed to throw.
		if (!wasClosed && this.sessionId && this.transport === 'streamable') {
			try {
				const headers = this.headers('application/json');
				delete headers['content-type'];
				fetch(this.postUrl, { method: 'DELETE', headers, signal: AbortSignal.timeout(3_000) }).catch(() => { /* best effort */ });
			} catch {
				// ignore
			}
		}
		this.streamAbort.abort();
		this.failAll('MCP client disposed.');
	}

	// --- internals --------------------------------------------------------------

	private headers(accept: string): Record<string, string> {
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			accept,
			...(this.config.headers ?? {}),
		};
		if (this.sessionId) {
			headers['mcp-session-id'] = this.sessionId;
		}
		if (this.transport === 'streamable') {
			headers['mcp-protocol-version'] = this.protocolVersion;
		}
		return headers;
	}

	private async request(method: string, params: unknown, timeoutMs = this.config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<any> {
		if (this.closed) {
			return Promise.reject(new Error('MCP client is not connected.'));
		}
		if (this.endpointReady) {
			await this.endpointReady;
		}
		if (signal?.aborted) {
			throw abortError();
		}
		const id = this.nextId++;
		const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
		const settled = new Promise<any>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(id)) {
					reject(new Error(`MCP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
				}
			}, timeoutMs);
			const onAbort = () => {
				if (this.pending.delete(id)) {
					clearTimeout(timer);
					// Closing the connection is not a cancellation to an MCP server; this message is.
					this.notify('notifications/cancelled', { requestId: id, reason: CANCEL_REASON });
					reject(abortError());
				}
			};
			const settle = () => signal?.removeEventListener('abort', onAbort);
			this.pending.set(id, {
				resolve: value => { settle(); resolve(value); },
				reject: err => { settle(); reject(err); },
				timer,
			});
			signal?.addEventListener('abort', onAbort, { once: true });
		});

		// The POST is fired without awaiting its body here in the legacy case: there the
		// reply arrives on the GET stream, and the POST itself only answers 202.
		// Not awaited: a failure rejects this request's own pending entry, and `settled` is
		// returned straight away so its rejection (error or timeout) always has a handler. A
		// reply delivered on an SSE response must not wait for that response to close either.
		void this.postWithRecovery(body, timeoutMs, method, signal).catch((err: unknown) => {
			const entry = this.pending.get(id);
			if (entry) {
				this.pending.delete(id);
				clearTimeout(entry.timer);
				entry.reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
		return settled;
	}

	/**
	 * Posts a request; if the server answers 404 on a session we hold (it restarted or expired
	 * the session), starts a fresh session once and retries. Initialize and the legacy
	 * transport have no session to recover, so their 404s are reported as they are.
	 */
	private async postWithRecovery(body: string, timeoutMs: number, method: string, signal?: AbortSignal): Promise<void> {
		// A re-handshake in progress is about to replace the session id: posting now would go out
		// without one (or with the dead one), so wait for it. Initialize itself IS that handshake.
		if (method !== 'initialize' && this.reinitializing) {
			await this.reinitializing;
		}
		const used = this.sessionId;
		try {
			await this.post(body, timeoutMs, signal);
		} catch (err) {
			if (!(err instanceof HttpStatusError) || err.status !== 404 || !this.sessionId
				|| method === 'initialize' || this.transport !== 'streamable' || !this.initParams || this.closed) {
				throw err;
			}
			if (this.sessionId !== used) {
				// A concurrent request already renewed the session while this one was in flight.
				await this.reinitializing;
				await this.post(body, timeoutMs, signal);
				return;
			}
			this.reinitializing ??= (async () => {
				this.sessionId = undefined;
				await this.initialize(this.initParams!);
				this.notify('notifications/initialized', {});
			})().finally(() => { this.reinitializing = undefined; });
			await this.reinitializing;
			await this.post(body, timeoutMs, signal);
		}
	}

	/**
	 * Sends one JSON-RPC payload. On the streamable transport the reply comes back on this
	 * very response — as JSON, or as a brief SSE stream when the server wants to interleave
	 * notifications — and is dispatched from here.
	 */
	private async post(body: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		const abort = new AbortController();
		let timedOut = false;
		// The timer covers the whole exchange, body included: an SSE response whose stream
		// never completes would otherwise hang forever once its headers had arrived.
		const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
		// A dispose must cut a request short rather than leave it running to its timeout.
		const onDispose = () => abort.abort();
		this.streamAbort.signal.addEventListener('abort', onDispose);
		signal?.addEventListener('abort', onDispose);
		if (signal?.aborted) {
			abort.abort();
		}
		try {
			await this.exchange(body, abort.signal);
		} catch (err) {
			if (timedOut) {
				throw new Error(`MCP request timed out after ${Math.round(timeoutMs / 1000)}s.`);
			}
			throw err;
		} finally {
			clearTimeout(timer);
			this.streamAbort.signal.removeEventListener('abort', onDispose);
			signal?.removeEventListener('abort', onDispose);
		}
	}

	/** One POST and the reading of its response, under `signal`. */
	private async exchange(body: string, signal: AbortSignal): Promise<void> {
		const response = await fetchFollowing(this.postUrl, {
			method: 'POST',
			headers: this.headers('application/json, text/event-stream'),
			body,
			signal,
		});
		const session = response.headers.get('mcp-session-id');
		if (session) {
			this.sessionId = session;
		}
		if (!response.ok) {
			throw new HttpStatusError(response.status, response.statusText);
		}
		if (response.status === 202 || !response.body) {
			return; // Accepted; the reply (if any) arrives on the GET stream.
		}
		const type = response.headers.get('content-type') ?? '';
		if (type.includes('text/event-stream')) {
			// One response stream per request: it ends once the reply this POST was waiting
			// for has arrived, so it is read to completion rather than left open.
			await this.readEvents(response, signal);
			return;
		}
		const text = await response.text();
		if (text.trim()) {
			this.handleMessage(text);
		}
	}

	/**
	 * Opens the legacy transport's long-lived GET stream and waits for the `endpoint` event
	 * that names where requests go. Every later reply arrives on this stream too.
	 */
	private async openLegacyStream(): Promise<void> {
		const response = await fetchFollowing(this.config.url, {
			method: 'GET',
			headers: this.headers('text/event-stream'),
			signal: this.streamAbort.signal,
		});
		if (!response.ok || !response.body) {
			throw new Error(`MCP server returned HTTP ${response.status} opening its event stream.`);
		}
		let resolveEndpoint: () => void;
		let rejectEndpoint: (err: Error) => void;
		this.endpointReady = new Promise<void>((resolve, reject) => {
			resolveEndpoint = resolve;
			rejectEndpoint = reject;
		});
		// Read in the background for the life of the connection. A stream that ends is the
		// server hanging up: every waiting request has to be failed, or each would sit until
		// its own timeout with no explanation.
		void this.readEvents(response, this.streamAbort.signal, (event, data) => {
			if (event !== 'endpoint') {
				return false;
			}
			try {
				const endpoint = new URL(data.trim(), this.config.url);
				// Requests (carrying the configured headers, Authorization included) go to this
				// URL, so a server must not be able to redirect them to another origin.
				if (endpoint.origin !== new URL(this.config.url).origin) {
					rejectEndpoint(new Error(`MCP server named an endpoint on a different origin (${endpoint.origin}); refusing to send requests there.`));
					return true;
				}
				this.postUrl = endpoint.toString();
				resolveEndpoint();
			} catch {
				rejectEndpoint(new Error(`MCP server named an unusable endpoint: ${data.trim()}`));
			}
			return true;
		}).then(
			() => {
				this.closed = true;
				this.failAll('The MCP server closed its event stream.');
			},
			(err: unknown) => {
				this.closed = true;
				this.failAll(`The MCP server\'s event stream failed: ${err instanceof Error ? err.message : String(err)}`);
			});
		const ready = this.endpointReady;
		// Clear the gate before awaiting it: `request` awaits `endpointReady` on the way in,
		// and the initialize below is itself a request.
		this.endpointReady = undefined;
		await withTimeout(ready, this.config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, 'The MCP server never named its POST endpoint.');
	}

	/**
	 * Reads an SSE body, handing each complete event to `onEvent` (which returns true when
	 * it consumed the event) and every unconsumed `data:` payload to the JSON-RPC dispatch.
	 *
	 * Written here rather than reused from `providers/types.readSSE`: that one exists to
	 * decode an LLM token stream — it only surfaces `data:` lines, treats `[DONE]` as the
	 * terminator, and *rejects* a stream that ends without one. MCP has named events
	 * (`endpoint`), no sentinel, and a stream that simply ends is normal.
	 */
	private async readEvents(response: Response, signal: AbortSignal, onEvent?: (event: string, data: string) => boolean): Promise<void> {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const flush = (block: string): void => {
			let event = 'message';
			const data: string[] = [];
			for (const line of block.split('\n')) {
				if (line.startsWith('event:')) {
					event = line.slice(6).trim();
				} else if (line.startsWith('data:')) {
					data.push(line.slice(5).replace(/^ /, ''));
				}
			}
			if (!data.length) {
				return;
			}
			const payload = data.join('\n');
			if (onEvent?.(event, payload)) {
				return;
			}
			this.handleMessage(payload);
		};
		try {
			for (;;) {
				if (signal.aborted) {
					return;
				}
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				// Events are separated by a blank line; \r\n is tolerated because plenty of
				// servers send it.
				let split: number;
				while ((split = buffer.search(/\r?\n\r?\n/)) !== -1) {
					const block = buffer.slice(0, split);
					buffer = buffer.slice(split).replace(/^\r?\n\r?\n/, '');
					flush(block);
				}
			}
			if (buffer.trim()) {
				flush(buffer);
			}
		} finally {
			reader.cancel().catch(() => { /* the stream is already going away */ });
		}
	}

	private handleMessage(line: string): void {
		let message: any;
		try {
			message = JSON.parse(line);
		} catch {
			return; // not JSON-RPC; ignore (keep-alive comments, server logs)
		}
		// A batch is legal on the wire, and a server that answers one request per element
		// would otherwise have every reply dropped.
		for (const entry of Array.isArray(message) ? message : [message]) {
			if (typeof entry?.id !== 'number' || typeof entry?.method === 'string') {
				// Notifications, and server-initiated requests — which carry an id of the
				// SERVER's own numbering and so must never be matched against our pending ones.
				continue;
			}
			const waiting = this.pending.get(entry.id);
			if (!waiting) {
				continue;
			}
			this.pending.delete(entry.id);
			clearTimeout(waiting.timer);
			if (entry.error) {
				waiting.reject(new Error(entry.error.message ?? 'MCP error'));
			} else {
				waiting.resolve(entry.result);
			}
		}
	}

	private notify(method: string, params: unknown): void {
		if (this.closed) {
			return;
		}
		// A notification has no id and no reply, so its failure is not something any caller
		// is waiting on — but it must not become an unhandled rejection either.
		void this.post(JSON.stringify({ jsonrpc: '2.0', method, params }), REQUEST_TIMEOUT_MS)
			.catch(() => { /* the next real request will report the connection's state */ });
	}

	private failAll(reason: string): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
		}
		this.pending.clear();
	}
}

/** Whether a failed POST is a server saying "I speak the older transport", not a real error. */
function isLegacySignal(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /HTTP (404|405|501)\b/.test(message);
}

/** Rejects with `message` if `promise` has not settled within `ms`. */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}
