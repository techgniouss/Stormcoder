/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CALL_TIMEOUT_MS, McpCallOptions, McpCallResult, McpClientEvents, McpToolDef, PendingRequest, listAllTools, readToolResult, serverRequestReply } from './client';

/**
 * Handshake and `tools/list` budget — the same reasoning as the stdio client's: a server
 * that cannot introduce itself promptly is broken, and this is paid at startup. Slightly
 * longer than stdio's because this one crosses a network.
 */
const REQUEST_TIMEOUT_MS = 30_000;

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
	/** How long one tool call may take without progress, in ms (`timeout` in the server's config). */
	readonly callTimeoutMs?: number;
}

/** How long a response stream may stay open after the reply it was opened for has arrived. */
const LINGER_MS = 5_000;
/** Most times a dropped notification stream is opened again, with a doubling delay from this base. */
const MAX_LISTEN_RETRIES = 5;
const LISTEN_RETRY_MS = 2_000;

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

/** Whether a failed connection is the server asking who the user is. */
export function isSignInError(err: unknown): boolean {
	return err instanceof HttpStatusError && err.status === 401;
}

/**
 * Which wire a server turned out to speak. Decided once during {@link McpHttpClient.start}
 * and never revisited: the two differ in where a *response* arrives, so guessing per
 * request would strand replies.
 */
type Transport = 'streamable' | 'legacy-sse';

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
	private readonly pending = new Map<number, PendingRequest>();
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
	/** The server said it will announce changes to its tool list. */
	private announcesTools = false;
	/** The initialize params, kept to re-handshake when the server forgets our session. */
	private initParams?: Record<string, unknown>;
	/** A re-initialize in progress, shared by concurrent requests that hit the same 404. */
	private reinitializing?: Promise<void>;

	constructor(private readonly config: McpHttpConfig, private readonly events: McpClientEvents = {}) {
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
		if (this.transport === 'streamable' && this.announcesTools) {
			void this.listen();
		}
	}

	/** Sends `initialize` and records the protocol version the server settled on. */
	private async initialize(params: Record<string, unknown>): Promise<void> {
		const result = await this.request('initialize', params);
		if (typeof result?.protocolVersion === 'string' && result.protocolVersion) {
			this.protocolVersion = result.protocolVersion;
		}
		this.announcesTools = result?.capabilities?.tools?.listChanged === true;
	}

	/**
	 * Keeps a stream open for what the server says unasked, which over streamable HTTP has no other
	 * way in. Opened only for a server that announced it will say when its tools change; one that
	 * offers no such stream answers 405 and is left alone.
	 */
	private async listen(): Promise<void> {
		for (let attempt = 0; attempt <= MAX_LISTEN_RETRIES && !this.closed; attempt++) {
			if (attempt) {
				await new Promise<void>(resolve => { setTimeout(resolve, LISTEN_RETRY_MS * 2 ** (attempt - 1)).unref(); });
				if (this.closed) {
					return;
				}
			}
			try {
				const response = await fetchFollowing(this.postUrl, { method: 'GET', headers: this.headers('text/event-stream'), signal: this.streamAbort.signal });
				if (!response.ok || !response.body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
					response.body?.cancel().catch(() => { /* not needed */ });
					return;
				}
				await this.readEvents(response, this.streamAbort.signal);
			} catch {
				// Dropped or refused: tried again a few times, and tools still work without it.
			}
		}
	}

	async listTools(): Promise<McpToolDef[]> {
		return listAllTools(params => this.request('tools/list', params));
	}

	/** Calls a tool and returns its answer. Aborting `signal`, or running out of time, tells the server to stop. */
	async callTool(name: string, args: Record<string, unknown>, options: McpCallOptions = {}): Promise<McpCallResult> {
		return readToolResult(await this.request('tools/call', { name, arguments: args }, this.config.requestTimeoutMs ?? this.config.callTimeoutMs ?? CALL_TIMEOUT_MS, options.signal));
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

	private async request(method: string, params: Record<string, unknown>, timeoutMs = this.config.requestTimeoutMs ?? Math.max(REQUEST_TIMEOUT_MS, this.config.callTimeoutMs ?? 0), signal?: AbortSignal): Promise<any> {
		if (this.closed) {
			return Promise.reject(new Error('MCP client is not connected.'));
		}
		if (this.endpointReady) {
			await this.endpointReady;
		}
		if (signal?.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		const id = this.nextId++;
		// The token lets a server that reports progress keep a long call alive.
		const sent = method === 'tools/call' ? { ...params, _meta: { progressToken: id } } : params;
		const body = JSON.stringify({ jsonrpc: '2.0', id, method, params: sent });
		const exchange = new AbortController();
		const settled = new Promise<any>((resolve, reject) => {
			this.pending.set(id, new PendingRequest(method, timeoutMs, signal, reason => {
				this.pending.delete(id);
				// `initialize` may not be cancelled; every other request the server should stop working on.
				if (method !== 'initialize') {
					this.notify('notifications/cancelled', { requestId: id, reason });
				}
				exchange.abort();
			}, resolve, reject));
		});

		// The POST is fired without awaiting its body here in the legacy case: there the
		// reply arrives on the GET stream, and the POST itself only answers 202.
		// Not awaited: a failure rejects this request's own pending entry, and `settled` is
		// returned straight away so its rejection (error or timeout) always has a handler. A
		// reply delivered on an SSE response must not wait for that response to close either.
		void this.postWithRecovery(body, exchange.signal, method).catch((err: unknown) => {
			const entry = this.pending.get(id);
			if (entry) {
				this.pending.delete(id);
				entry.fail(err instanceof Error ? err : new Error(String(err)));
			}
		});
		// A server may leave the response stream open after its reply; it is not kept for long.
		const close = () => { setTimeout(() => exchange.abort(), LINGER_MS).unref(); };
		settled.then(close, close);
		return settled;
	}

	/**
	 * Posts a request; if the server answers 404 on a session we hold (it restarted or expired
	 * the session), starts a fresh session once and retries. Initialize and the legacy
	 * transport have no session to recover, so their 404s are reported as they are.
	 */
	private async postWithRecovery(body: string, signal: AbortSignal, method: string): Promise<void> {
		// A re-handshake in progress is about to replace the session id: posting now would go out
		// without one (or with the dead one), so wait for it. Initialize itself IS that handshake.
		if (method !== 'initialize' && this.reinitializing) {
			await this.reinitializing;
		}
		const used = this.sessionId;
		try {
			await this.post(body, signal);
		} catch (err) {
			if (!(err instanceof HttpStatusError) || err.status !== 404 || !this.sessionId
				|| method === 'initialize' || this.transport !== 'streamable' || !this.initParams || this.closed) {
				throw err;
			}
			if (this.sessionId !== used) {
				// A concurrent request already renewed the session while this one was in flight.
				await this.reinitializing;
				await this.post(body, signal);
				return;
			}
			this.reinitializing ??= (async () => {
				this.sessionId = undefined;
				await this.initialize(this.initParams!);
				this.notify('notifications/initialized', {});
			})().finally(() => { this.reinitializing = undefined; });
			await this.reinitializing;
			await this.post(body, signal);
		}
	}

	/**
	 * Sends one JSON-RPC payload. On the streamable transport the reply comes back on this
	 * very response — as JSON, or as a brief SSE stream when the server wants to interleave
	 * notifications — and is dispatched from here.
	 */
	private async post(body: string, signal: AbortSignal): Promise<void> {
		// The signal covers the whole exchange, body included: an SSE response whose stream
		// never completes would otherwise hang forever once its headers had arrived. A dispose must
		// cut a request short too, rather than leave it running to its timeout.
		await this.exchange(body, AbortSignal.any([signal, this.streamAbort.signal]));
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
			() => this.dropped('The MCP server closed its event stream.'),
			(err: unknown) => this.dropped(`The MCP server's event stream failed: ${err instanceof Error ? err.message : String(err)}`));
		const ready = this.endpointReady;
		// Clear the gate before awaiting it: `request` awaits `endpointReady` on the way in,
		// and the initialize below is itself a request.
		this.endpointReady = undefined;
		await withTimeout(ready, this.config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, 'The MCP server never named its POST endpoint.');
	}

	/** The legacy transport's one stream ended: nothing can be answered any more, and the owner is told so it can reconnect. */
	private dropped(reason: string): void {
		const wasClosed = this.closed;
		this.closed = true;
		this.failAll(reason);
		if (!wasClosed) {
			this.events.onClosed?.();
		}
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
			if (typeof entry?.method === 'string') {
				// Notifications, and server-initiated requests — which carry an id of the
				// SERVER's own numbering and so must never be matched against our pending ones.
				if (entry.method === 'notifications/progress') {
					this.pending.get(entry.params?.progressToken)?.progress();
				} else if (entry.method === 'notifications/tools/list_changed') {
					this.events.onToolsChanged?.();
				}
				const answer = serverRequestReply(entry);
				if (answer) {
					this.send(answer);
				}
				continue;
			}
			const waiting = typeof entry?.id === 'number' ? this.pending.get(entry.id) : undefined;
			if (waiting) {
				this.pending.delete(entry.id);
				waiting.answer(entry);
			}
		}
	}

	private notify(method: string, params: unknown): void {
		this.send({ jsonrpc: '2.0', method, params });
	}

	/** Posts one message nobody waits on: a notification, or the reply to a request of the server's. */
	private send(message: Record<string, unknown>): void {
		if (this.closed) {
			return;
		}
		// Its failure is not something any caller is waiting on — but it must not become an
		// unhandled rejection either.
		void this.post(JSON.stringify(message), AbortSignal.timeout(REQUEST_TIMEOUT_MS))
			.catch(() => { /* the next real request will report the connection's state */ });
	}

	private failAll(reason: string): void {
		for (const entry of this.pending.values()) {
			entry.fail(new Error(reason));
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
