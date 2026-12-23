/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import type { ChatImage } from '../providers/types';

const PROTOCOL_VERSION = '2024-11-05';

/**
 * Handshake and `tools/list` budget. Most published servers are started with `npx -y` or `uvx`,
 * which download the package the first time, so this has to outlast a download on a slow line.
 * Nothing waits for it: servers start side by side in the background (see `McpManager.prepare`).
 */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * `tools/call` budget. Far longer than the handshake because a tool call is real work —
 * a build, a browser navigation, a database query — and the handshake's 20s cut those off
 * mid-flight, reported them to the model as a failure, and left the server still running
 * the abandoned call.
 */
export const CALL_TIMEOUT_MS = 120_000;

/** The longest one call may run however often its server reports progress. */
export const MAX_CALL_MS = 30 * 60_000;

/** What a caller may say about one `tools/call`. */
export interface McpCallOptions {
	/** Aborting tells the server to stop working on the call, not only the client to stop waiting. */
	readonly signal?: AbortSignal;
}

/** A tool's answer. `images` are pictures a vision model can be shown; `text` says that they exist. */
export interface McpCallResult {
	readonly text: string;
	readonly isError: boolean;
	readonly images?: ChatImage[];
}

/** What a connection tells its owner unasked. */
export interface McpClientEvents {
	/** The server's tool list changed; ask for it again. */
	onToolsChanged?(): void;
	/** The connection ended although nobody closed it. */
	onClosed?(): void;
}

/** How much of a server's stderr is retained to explain a failure. */
const MAX_STDERR_CHARS = 4_000;

/**
 * The longest single stdout line kept while waiting for its newline. A server that never
 * sends one (or a runaway log line) would otherwise grow the buffer without bound; an
 * oversized line is dropped whole, through to its newline.
 */
const MAX_LINE_CHARS = 16 * 1024 * 1024;

/** How long a server gets to exit after SIGTERM before it is killed outright. */
const KILL_GRACE_MS = 2_000;

/** Most `tools/list` pages followed; a server cycling its cursor must not loop forever. */
const MAX_TOOL_PAGES = 50;

/**
 * Follows `nextCursor` pagination on `tools/list` so a server with more tools than one page
 * holds does not silently lose the rest. Shared so both transports page identically.
 */
export async function listAllTools(page: (params: Record<string, unknown>) => Promise<any>): Promise<McpToolDef[]> {
	const tools: McpToolDef[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let i = 0; i < MAX_TOOL_PAGES; i++) {
		const result = await page(cursor === undefined ? {} : { cursor });
		if (Array.isArray(result?.tools)) {
			tools.push(...result.tools);
		}
		const next = result?.nextCursor;
		if (typeof next !== 'string' || !next || seen.has(next)) {
			break;
		}
		seen.add(next);
		cursor = next;
	}
	return tools;
}

/** A tool advertised by an MCP server (`tools/list`). */
export interface McpToolDef {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: Record<string, unknown>;
	/**
	 * The server's own behavioral hints. Only `readOnlyHint` is read: it is what lets the
	 * agent loop tell an MCP tool that inspects something from one that changes the
	 * workspace, and therefore whether a run still owes the user a verification step.
	 * Advisory by spec, so absence means "assume it can write".
	 */
	readonly annotations?: { readonly readOnlyHint?: boolean };
}

/** Picture types every vision provider accepts, by the bytes they start with. */
const VIEWABLE: ReadonlyArray<{ type: string; magic: RegExp }> = [
	{ type: 'image/png', magic: /^\x89PNG\r\n\x1a\n/ },
	{ type: 'image/jpeg', magic: /^\xff\xd8\xff/ },
	{ type: 'image/gif', magic: /^GIF8[79]a/ },
	{ type: 'image/webp', magic: /^RIFF[^]{4}WEBP/ },
];
/** Largest picture passed on, the same as for an image file the agent reads. */
const MAX_IMAGE_BYTES = 4 * 1_048_576;
/** Most pixels along one side; providers refuse the whole request above this. */
const MAX_IMAGE_SIDE = 8_000;
/** Estimated tokens one picture costs: providers bill by its size on screen, not by its bytes. */
const IMAGE_TOKENS = 1_600;

/**
 * Checks one image block. A picture a provider would reject must not get into the conversation: it
 * would fail that request and every later one. The type is read from the bytes, not from what the
 * server says it is.
 */
function readImage(block: Record<string, any>): { image?: ChatImage; note: string } {
	const data: string = typeof block.data === 'string' ? block.data.replace(/\s+/g, '') : '';
	const bytes = Math.floor(data.length * 0.75);
	const label = `image returned${block.mimeType ? ` as ${block.mimeType}` : ''}${bytes ? `, ~${Math.round(bytes / 1024)}KB` : ''}`;
	const refuse = (why: string) => ({ note: `(${label} — not shown: ${why})` });
	if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
		return refuse('it holds no readable picture');
	}
	if (bytes > MAX_IMAGE_BYTES) {
		return refuse(`larger than ${MAX_IMAGE_BYTES / 1_048_576} MB; ask for a smaller one`);
	}
	const head = Buffer.from(data.slice(0, 64), 'base64');
	const kind = VIEWABLE.find(v => v.magic.test(head.toString('latin1')));
	if (!kind) {
		return refuse('not a PNG, JPEG, GIF or WebP picture');
	}
	if (kind.type === 'image/png' && head.length >= 24) {
		const [width, height] = [head.readUInt32BE(16), head.readUInt32BE(20)];
		if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
			return refuse(`${width}x${height} pixels, over the limit of ${MAX_IMAGE_SIDE} on a side; ask for part of it`);
		}
	}
	return { image: { mimeType: kind.type, data, estimatedTokens: IMAGE_TOKENS }, note: `(${label})` };
}

/**
 * Reads a `tools/call` result: its text, with every other kind of block described, and the
 * pictures in it. Lives here so both transports summarize a result identically.
 *
 * Binary data is never put into the text. A server that returns a screenshot sends base64 in
 * `data`, and serializing the block whole put megabytes of it into the conversation, which is
 * re-sent on every later step.
 */
export function readToolResult(result: any): McpCallResult {
	const blocks: Array<Record<string, any>> = Array.isArray(result?.content) ? result.content : [];
	const images: ChatImage[] = [];
	let text = blocks.map(block => {
		if (block?.type === 'text' && typeof block.text === 'string') {
			return block.text;
		}
		if (block?.type === 'image') {
			const { image, note } = readImage(block);
			if (image) {
				images.push(image);
			}
			return note;
		}
		if (block?.type === 'audio') {
			const bytes = typeof block.data === 'string' ? Math.round(block.data.length * 0.75) : 0;
			return `(audio returned${block.mimeType ? ` as ${block.mimeType}` : ''}${bytes ? `, ~${Math.round(bytes / 1024)}KB` : ''} — it cannot be played here)`;
		}
		if (block?.type === 'resource' || block?.type === 'resource_link') {
			const resource = block.resource ?? block;
			if (typeof resource?.text === 'string') {
				return resource.text;
			}
			return `(resource ${resource?.uri ?? 'without a uri'}`
				+ `${resource?.mimeType ? ` (${resource.mimeType})` : ''} — binary content not shown)`;
		}
		return JSON.stringify(block);
	}).join('\n').trim();
	// A tool with an output schema may answer in structured form alone.
	if (!text && result?.structuredContent !== undefined && result.structuredContent !== null) {
		text = JSON.stringify(result.structuredContent);
	}
	return { text: text || '(no output)', isError: result?.isError === true, ...(images.length ? { images } : {}) };
}

/** The text of a result's content blocks alone. See {@link readToolResult}. */
export function flattenContent(content: unknown): string {
	return readToolResult({ content }).text;
}

/**
 * The reply to a request the server sent, so it is never left waiting: `ping` is required to be
 * answered, and everything else (sampling, roots, elicitation) is a capability this client did not
 * declare, so it is declined rather than ignored. Undefined for a notification.
 */
export function serverRequestReply(message: { id?: unknown; method: string }): Record<string, unknown> | undefined {
	if (typeof message.id !== 'number' && typeof message.id !== 'string') {
		return undefined;
	}
	return message.method === 'ping'
		? { jsonrpc: '2.0', id: message.id, result: {} }
		: { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
}

/** One JSON-RPC request waiting for its answer, with a deadline that progress can move. */
export class PendingRequest {
	private timer?: ReturnType<typeof setTimeout>;
	private readonly began = Date.now();
	private readonly onAbort = () => this.expire('cancelled');

	/**
	 * @param expired Called once when the deadline passes or the caller gives up, before the request
	 * is rejected: the place to tell the server.
	 */
	constructor(
		private readonly method: string,
		private readonly timeoutMs: number,
		private readonly signal: AbortSignal | undefined,
		private readonly expired: (reason: string) => void,
		private readonly resolve: (value: any) => void,
		private readonly reject: (err: Error) => void,
	) {
		this.arm();
		signal?.addEventListener('abort', this.onAbort, { once: true });
	}

	private arm(): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.expire('timeout'), Math.min(this.timeoutMs, Math.max(0, this.began + Math.max(MAX_CALL_MS, this.timeoutMs) - Date.now())));
	}

	private expire(why: 'timeout' | 'cancelled'): void {
		this.finish();
		this.expired(why === 'timeout' ? 'The client stopped waiting.' : 'The user stopped the run.');
		this.reject(why === 'timeout'
			? new Error(`MCP request "${this.method}" timed out after ${Math.round((Date.now() - this.began) / 1000)}s.`)
			: new DOMException('Aborted', 'AbortError'));
	}

	private finish(): void {
		clearTimeout(this.timer);
		this.signal?.removeEventListener('abort', this.onAbort);
	}

	/** The server says it is still working. */
	progress(): void {
		this.arm();
	}

	/** Settles with the server's reply. */
	answer(message: { result?: unknown; error?: { message?: string } }): void {
		this.finish();
		if (message.error) {
			this.reject(new Error(message.error.message ?? 'MCP error'));
		} else {
			this.resolve(message.result);
		}
	}

	fail(err: Error): void {
		this.finish();
		this.reject(err);
	}
}

/** How to launch an MCP server process. */
export interface SpawnPlan {
	readonly file: string;
	readonly args: string[];
	readonly shell: boolean;
}

/**
 * Quotes one token for cmd.exe, which `npx` and every other `.cmd` shim is run through. Backslashes
 * directly before a quote are doubled: `"C:\My Files\"` would otherwise escape its own closing quote
 * and swallow the arguments after it.
 */
function quoteForCmd(token: string): string {
	return token === '' || /[\s"&|<>^()%!]/.test(token) ? `"${token.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"` : token;
}

/**
 * Splits a command line a person typed into its command and arguments. Quotes group words, and a
 * backslash is an ordinary character, so a Windows path can be pasted as it is.
 */
export function splitCommandLine(line: string): string[] {
	const out: string[] = [];
	let cur = '';
	let open = '';
	let any = false;
	for (const ch of line) {
		if (open) {
			if (ch === open) { open = ''; } else { cur += ch; }
		} else if (ch === '"' || ch === '\'') {
			open = ch;
			any = true;
		} else if (/\s/.test(ch)) {
			if (cur || any) { out.push(cur); }
			cur = '';
			any = false;
		} else {
			cur += ch;
		}
	}
	if (cur || any) { out.push(cur); }
	return out;
}

/**
 * How to start `command` on `platform`.
 *
 * On Windows `npx`, `uvx`-style launchers and most package-manager tools are `.cmd` shims, and
 * Node cannot spawn those directly (ENOENT, or EINVAL on current Node) — which is how nearly
 * every published MCP server is configured. Anything that is not an `.exe`/`.com` therefore goes
 * through the shell as one quoted command line; elsewhere the arguments are passed untouched.
 */
export function planSpawn(command: string, args: readonly string[], platform: NodeJS.Platform = process.platform): SpawnPlan {
	if (platform !== 'win32' || /\.(exe|com)$/i.test(command)) {
		return { file: command, args: [...args], shell: false };
	}
	return { file: [command, ...args].map(quoteForCmd).join(' '), args: [], shell: true };
}

export interface McpStdioConfig {
	readonly command: string;
	readonly args?: string[];
	readonly env?: Record<string, string>;
	readonly cwd?: string;
	/** How long one tool call may take without progress, in ms (`timeout` in the server's config). */
	readonly callTimeoutMs?: number;
}

/**
 * A minimal Model Context Protocol client over the stdio transport: it speaks
 * newline-delimited JSON-RPC 2.0 to a spawned server process, performs the initialize
 * handshake, and supports `tools/list` and `tools/call`. Dependency-free.
 */
export class McpStdioClient {
	private proc?: ReturnType<typeof spawn>;
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private buffer = '';
	/** True while discarding the rest of an oversized line, up to its newline. */
	private skippingLine = false;
	private closed = false;
	private killTimer?: ReturnType<typeof setTimeout>;
	/** Rolling tail of the server's stderr, used to explain a failure. */
	private stderr = '';

	constructor(private readonly config: McpStdioConfig, private readonly events: McpClientEvents = {}) { }

	/** Spawns the server and completes the MCP initialize handshake. */
	async start(): Promise<void> {
		const plan = planSpawn(this.config.command, this.config.args ?? []);
		this.proc = spawn(plan.file, plan.args, {
			env: { ...process.env, ...(this.config.env ?? {}) },
			cwd: this.config.cwd,
			stdio: ['pipe', 'pipe', 'pipe'],
			shell: plan.shell,
			windowsHide: true,
		});
		// Decode as a stream: a multibyte character split across two reads would otherwise
		// become two replacement characters under a per-chunk toString().
		this.proc.stdout?.setEncoding('utf8');
		this.proc.stderr?.setEncoding('utf8');
		this.proc.stdout?.on('data', (chunk: any) => this.onData(chunk));
		// stderr MUST be drained. It is piped, and a pipe nobody reads fills its OS buffer
		// (~64KB) and then blocks the child's next write forever — so a chatty server did
		// not fail, it silently froze, and every later tool call sat until its timeout. The
		// tail is kept because it is usually the only explanation of why a server died.
		this.proc.stderr?.on('data', (chunk: any) => {
			this.stderr = (this.stderr + String(chunk)).slice(-MAX_STDERR_CHARS);
		});
		// A dead process must be recognized as dead. Without this the client stayed "open"
		// over a corpse: each call wrote to a closed pipe and then waited out the full
		// timeout, turning one crash into minutes of stalled agent steps.
		// Pending calls are failed on 'close', not 'exit': 'exit' can fire while the last
		// stdout chunks (a reply written just before exiting) are still unread. A grandchild
		// holding the pipes open can delay 'close' indefinitely, so 'exit' arms a short fallback.
		let exitCode: number | null = null;
		const fail = () => this.failAll(`MCP server process exited${exitCode === null ? '' : ` (code ${exitCode})`}.${this.stderrTail()}`);
		this.proc.on('exit', (code: number | null) => {
			this.closed = true;
			exitCode = code;
			setTimeout(fail, 1_000).unref();
		});
		this.proc.on('close', (code: number | null) => {
			this.closed = true;
			exitCode = code ?? exitCode;
			fail();
		});
		this.proc.on('error', (err: any) => {
			this.closed = true;
			this.failAll(`MCP server failed to start: ${err?.message ?? err}${this.stderrTail()}`);
		});
		// Writing to a killed child emits 'error' on stdin; unhandled, that is a throw out of
		// an I/O callback, which takes down the extension host rather than one MCP server.
		this.proc.stdin?.on('error', () => { this.closed = true; });

		await this.request('initialize', {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: 'openvs-chat', version: '1.0.0' },
		});
		this.notify('notifications/initialized', {});
	}

	async listTools(): Promise<McpToolDef[]> {
		return listAllTools(params => this.request('tools/list', params));
	}

	/** Calls a tool and returns its answer. Aborting `signal`, or running out of time, tells the server to stop. */
	async callTool(name: string, args: Record<string, unknown>, options: McpCallOptions = {}): Promise<McpCallResult> {
		return readToolResult(await this.request('tools/call', { name, arguments: args }, this.config.callTimeoutMs ?? CALL_TIMEOUT_MS, options.signal));
	}

	dispose(): void {
		this.closed = true;
		try {
			// A server launched through cmd.exe is a grandchild of this process; killing the
			// shell alone would orphan it, and every restart would leak another.
			// Only while it runs: Windows reuses process ids, and /F on someone else's would kill it.
			if (process.platform === 'win32' && this.proc?.pid !== undefined && this.proc.exitCode === null) {
				spawn('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => this.proc?.kill());
			} else if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
				const proc = this.proc;
				proc.kill();
				// A server that ignores SIGTERM must not be left running across restarts.
				this.killTimer = setTimeout(() => {
					if (proc.exitCode === null && proc.signalCode === null) {
						try { proc.kill('SIGKILL'); } catch { /* already gone */ }
					}
				}, KILL_GRACE_MS);
				this.killTimer.unref();
				proc.once('exit', () => clearTimeout(this.killTimer));
			}
		} catch {
			// ignore
		}
		this.failAll('MCP client disposed.');
	}

	// --- internals --------------------------------------------------------------

	private onData(chunk: any): void {
		let text: string = typeof chunk === 'string' ? chunk : chunk.toString();
		if (this.skippingLine) {
			const nl = text.indexOf('\n');
			if (nl < 0) {
				return;
			}
			this.skippingLine = false;
			text = text.slice(nl + 1);
		}
		this.buffer += text;
		let newline: number;
		while ((newline = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line) {
				this.handleMessage(line);
			}
		}
		if (this.buffer.length > MAX_LINE_CHARS) {
			this.buffer = '';
			this.skippingLine = true;
		}
	}

	private handleMessage(line: string): void {
		let message: any;
		try {
			message = JSON.parse(line);
		} catch {
			return; // ignore non-JSON (some servers log to stdout)
		}
		if (typeof message?.method === 'string') {
			// A request or notification FROM the server. It must not reach the response lookup
			// below: server and client number their requests independently, so a server's
			// `roots/list` with id 1 would resolve our own pending request 1 with nothing.
			if (message.method === 'notifications/progress') {
				this.pending.get(message.params?.progressToken)?.progress();
			} else if (message.method === 'notifications/tools/list_changed') {
				this.events.onToolsChanged?.();
			}
			const reply = serverRequestReply(message);
			if (reply) {
				this.write(reply);
			}
			return;
		}
		const entry = typeof message?.id === 'number' ? this.pending.get(message.id) : undefined;
		if (entry) {
			this.pending.delete(message.id);
			entry.answer(message);
		}
	}

	private request(method: string, params: Record<string, unknown>, timeoutMs = Math.max(REQUEST_TIMEOUT_MS, this.config.callTimeoutMs ?? 0), signal?: AbortSignal): Promise<any> {
		if (this.closed || !this.proc?.stdin?.writable) {
			return Promise.reject(new Error(`MCP client is not connected.${this.stderrTail()}`));
		}
		if (signal?.aborted) {
			return Promise.reject(new DOMException('Aborted', 'AbortError'));
		}
		const id = this.nextId++;
		// The token lets a server that reports progress keep a long call alive.
		const sent = method === 'tools/call' ? { ...params, _meta: { progressToken: id } } : params;
		return new Promise((resolve, reject) => {
			this.pending.set(id, new PendingRequest(method, timeoutMs, signal, reason => {
				this.pending.delete(id);
				// `initialize` may not be cancelled; every other request the server should stop working on.
				if (method !== 'initialize') {
					this.notify('notifications/cancelled', { requestId: id, reason });
				}
			}, resolve, reject));
			// The write itself can throw synchronously on a destroyed stream; failing the one
			// request is correct, crashing the host is not.
			try {
				this.proc!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: sent }) + '\n');
			} catch (err) {
				const entry = this.pending.get(id);
				this.pending.delete(id);
				entry?.fail(new Error(`MCP request "${method}" could not be sent: ${err instanceof Error ? err.message : String(err)}`));
			}
		});
	}

	/** The server's recent stderr, formatted for appending to an error message. */
	private stderrTail(): string {
		const tail = this.stderr.trim();
		return tail ? ` Server output:\n${tail}` : '';
	}

	private notify(method: string, params: unknown): void {
		if (!this.closed) {
			this.write({ jsonrpc: '2.0', method, params });
		}
	}

	/** Writes one message nobody waits on. */
	private write(message: Record<string, unknown>): void {
		try {
			this.proc?.stdin?.write(JSON.stringify(message) + '\n');
		} catch {
			// a destroyed pipe: the next request reports the dead server
		}
	}

	private failAll(reason: string): void {
		for (const entry of this.pending.values()) {
			entry.fail(new Error(reason));
		}
		this.pending.clear();
	}
}
