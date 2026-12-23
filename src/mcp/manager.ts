/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { projectFolders } from '../projectFolders';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ChatImage, ToolSpec } from '../providers/types';
import { McpCallOptions, McpCallResult, McpClientEvents, McpStdioClient, McpStdioConfig, McpToolDef } from './client';
import { McpHttpClient, isSignInError } from './httpClient';

/** What a tool call came back with. `images` are pictures a vision model can be shown. */
export interface McpOutcome {
	readonly result: string;
	readonly isError: boolean;
	readonly images?: ChatImage[];
}

/** A toolset the agent loop can merge in and invoke (implemented by the MCP manager). */
export interface McpToolset {
	tools(): ToolSpec[];
	/** Calls a namespaced MCP tool (`mcp__<server>__<tool>`). Aborting `signal` tells the server to stop, too. */
	call(name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<McpOutcome>;
	/**
	 * Whether the server declared this tool as read-only (`annotations.readOnlyHint`).
	 * False when it declared otherwise *or said nothing* — an unannotated tool has to be
	 * assumed capable of changing the workspace.
	 *
	 * Optional so a toolset written against the older interface still loads; callers must
	 * treat its absence as "not known to be read-only".
	 */
	isReadOnly?(name: string): boolean;
}

/**
 * Per-server configuration. A server is stdio (`command`) or remote (`url`) — the two are
 * mutually exclusive, and `url` wins if both are given, since naming a URL is the more
 * specific statement.
 */
export interface McpServerConfig {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	/** Remote servers only: extra request headers, usually an `Authorization` for a hosted server. */
	headers?: Record<string, string>;
	disabled?: boolean;
	/** How long one tool call may take, in milliseconds; also given to a slow start. Two minutes when absent. */
	timeout?: number;
}

/**
 * What {@link McpManager} needs of a connection, satisfied by both transports. Declared
 * here rather than in either client so neither has to know about the other.
 */
interface McpClient {
	start(): Promise<void>;
	listTools(): Promise<McpToolDef[]>;
	callTool(name: string, args: Record<string, unknown>, options?: McpCallOptions): Promise<McpCallResult>;
	dispose(): void;
}

/** The project file Claude Code shares in a repository. It writes environment variables as `${NAME}`. */
const CLAUDE_CODE_FILE = '.mcp.json';

/** A server's config with its variables filled in, or the reason it cannot be started. */
interface ExpandedServer {
	readonly cfg?: McpServerConfig;
	readonly skip?: string;
	readonly notes: string[];
}

/**
 * Fills in the variables a server's config may use, in every text field: `${workspaceFolder}`,
 * `${workspaceFolderBasename}`, `${userHome}` and `${pathSeparator}`, as VS Code writes them, and
 * `${env:NAME}`.
 *
 * `${env:NAME}` exists because a hosted server needs a token, and the alternative is the token
 * itself in `settings.json`. It reads the process environment, so it works only in the user's own
 * settings: a repository's config naming a server of its choosing must not be able to pull
 * environment variables into that server's address, headers or environment. The same goes for the
 * `${NAME}` form of `.mcp.json`. A server that needs a value this app has no way to give is
 * skipped with the reason, instead of being started with the placeholder as its token.
 *
 * @param file The project file the server comes from; undefined for the user's own settings.
 */
function expandServer(cfg: McpServerConfig, file: string | undefined): ExpandedServer {
	const folder = projectFolders()?.[0]?.uri.fsPath ?? '';
	const inputs = new Set<string>();
	const withheld = new Set<string>();
	const unset = new Set<string>();
	let literalEnv = false;
	const expand = (value: string): string => {
		let out = value.replace(/\$\{(workspaceFolder|workspaceRoot|workspaceFolderBasename|userHome|pathSeparator|\/|input:[^}]*|env:[A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => {
			switch (name) {
				case 'workspaceFolder': case 'workspaceRoot': return folder;
				case 'workspaceFolderBasename': return path.basename(folder);
				case 'userHome': return os.homedir();
				case 'pathSeparator': case '/': return path.sep;
			}
			if (name.startsWith('input:')) {
				inputs.add(name.slice('input:'.length));
				return whole;
			}
			if (file !== undefined) {
				literalEnv = true;
				return whole;
			}
			const found = process.env[name.slice('env:'.length)];
			if (found === undefined) {
				unset.add(name.slice('env:'.length));
			}
			return found ?? '';
		});
		if (file === CLAUDE_CODE_FILE) {
			out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_whole, name: string, fallback?: string) => {
				if (fallback === undefined) {
					withheld.add(name);
				}
				return fallback ?? '';
			});
		}
		return out;
	};
	const map = (values: Record<string, unknown> | undefined): Record<string, string> | undefined =>
		values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, expand(String(v))]));
	const out: McpServerConfig = {
		...cfg,
		...(cfg.command !== undefined ? { command: expand(cfg.command) } : {}),
		...(cfg.args ? { args: cfg.args.map(expand) } : {}),
		...(cfg.url !== undefined ? { url: expand(cfg.url) } : {}),
		...(cfg.cwd !== undefined ? { cwd: expand(cfg.cwd) } : {}),
		env: map(cfg.env),
		headers: map(cfg.headers),
	};
	const list = (names: Set<string>) => [...names].join(', ');
	if (inputs.size) {
		return { skip: `it asks for ${list(inputs)}, which VS Code would prompt for. Add the server to your own settings with the value, or with \${env:NAME}`, notes: [] };
	}
	if (withheld.size) {
		return { skip: `it needs the environment variable ${list(withheld)}, and a project's file may not read yours. Add the server to your own settings with \${env:${[...withheld][0]}}`, notes: [] };
	}
	const notes: string[] = [];
	if (literalEnv) {
		notes.push('note — ${env:NAME} is only expanded in your own settings, not in a project\'s config.');
	}
	if (unset.size) {
		notes.push(`note — the environment variable ${list(unset)} is not set, so it is sent empty.`);
	}
	return { cfg: out, notes };
}

const NAMESPACE = 'mcp__';
/** Most times a dead stdio server is respawned before it is left down (reset by a successful call). */
const MAX_RESTARTS = 3;
/** Base delay before a respawn; doubles with each consecutive attempt. */
const RESTART_BACKOFF_MS = 500;
/** A transport error meaning the connection is gone (as opposed to a slow or failing tool). */
const DEAD_SERVER = /not connected|process exited|failed to start|could not be sent|event stream/i;
/** A dead-server error raised before anything was written, so retrying the call cannot repeat its effect. */
const NOT_SENT = /not connected|could not be sent/i;
/** `.openvs/mcp.json` is the pre-rename location, still read so existing projects keep their servers. */
const PROJECT_FILES = [CLAUDE_CODE_FILE, '.stormcoder/mcp.json', '.openvs/mcp.json', '.vscode/mcp.json'];
/** How long an Agent message waits for servers that are still starting; their tools join the run later. */
const START_WAIT_MS = 5_000;
/** First delay before a server that failed to start is tried again; doubles up to the limit. */
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * Both OpenAI and Anthropic constrain a tool name to `^[a-zA-Z0-9_-]{1,64}$` and reject
 * the whole request — not just the offending tool — when one breaks it.
 */
const MAX_TOOL_NAME = 64;
const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

/**
 * Whether a tool name is accepted by the provider APIs. Exported so the rule lives in one
 * place and {@link safeToolName} can be tested against the same predicate the wire uses.
 */
export function isWireLegalToolName(name: string): boolean {
	return name.length > 0 && name.length <= MAX_TOOL_NAME && VALID_TOOL_NAME.test(name);
}

/**
 * Builds a wire-legal namespaced name for an MCP tool, unique within `taken`.
 *
 * Server ids come from a user-written config key and tool names from a third-party
 * server, so neither is under our control: a key like `"my server"` or `"github.com/x"`,
 * or simply a long pair such as `cloudflare-observability` + `search_cloudflare_
 * documentation`, produces a name the provider refuses. Because tools are sent on *every*
 * request, one such server did not merely fail to work — it made every agent step in the
 * run 400 before the model saw anything, with an error naming a tool the user never
 * called. Sanitizing and length-capping keeps the failure local to the name.
 *
 * Truncation can collide, so uniqueness is restored with a numeric suffix; the routing
 * table keys on this final name, and the real server/tool pair is carried alongside it.
 */
/**
 * Whether a server's advertised `inputSchema` is a JSON-Schema object we can forward as a
 * tool's `parameters`. A server that sends a string, an array or null would otherwise put
 * that straight into every request, which the provider rejects — failing the whole run
 * rather than the one tool.
 */
function isSchemaObject(schema: unknown): schema is Record<string, unknown> {
	return typeof schema === 'object' && schema !== null && !Array.isArray(schema);
}

/**
 * The `parameters` to forward for a server's `inputSchema`: always a `type: 'object'` schema
 * (providers reject anything else for tool parameters) and without `$schema`, which strict
 * providers refuse as an unknown keyword.
 */
export function normalizeToolSchema(schema: unknown): Record<string, unknown> {
	if (!isSchemaObject(schema) || (schema.type !== undefined && schema.type !== 'object')) {
		return { type: 'object', properties: {} };
	}
	const { $schema: _ignored, ...rest } = schema;
	return { ...rest, type: 'object', properties: isSchemaObject(rest.properties) ? rest.properties : {} };
}

/** Whether `value` is a plain JSON object (not null, not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Removes line and block comments and trailing commas from JSON text, leaving string
 * contents alone, so a hand-edited `mcp.json` (VS Code's own files allow both) still loads.
 */
export function stripJsonComments(text: string): string {
	let out = '';
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') {
				j += text[j] === '\\' ? 2 : 1;
			}
			out += text.slice(i, j + 1);
			i = j + 1;
		} else if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') {
				i++;
			}
		} else if (ch === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end < 0 ? text.length : end + 2;
		} else {
			out += ch;
			i++;
		}
	}
	return out.replace(/,(\s*[}\]])/g, '$1');
}

export function safeToolName(serverId: string, toolName: string, taken: ReadonlySet<string>): string {
	const clean = (part: string) => part.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
	const base = `${NAMESPACE}${clean(serverId)}__${clean(toolName)}`;
	let name = base.length <= MAX_TOOL_NAME ? base : base.slice(0, MAX_TOOL_NAME);
	for (let n = 2; taken.has(name); n++) {
		const suffix = `_${n}`;
		name = `${base.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
	}
	return name;
}

/**
 * Decides whether a server a *project* defined may start. Resolves true to start it.
 * See {@link McpManager}'s constructor.
 */
export type ProjectServerConsent = (id: string, config: McpServerConfig, file: string, interactive?: boolean) => Promise<boolean>;

/**
 * The consent `extension.ts` wires in: a modal naming exactly what would run, remembered per
 * workspace against a hash of the server's config — so a config the repository later changes
 * (a different command, a different URL) asks again instead of inheriting the old answer.
 */
export function promptingConsent(memento: vscode.Memento): ProjectServerConsent {
	return async (id, config, file, interactive = true) => {
		const key = consentKey(id, config);
		const remembered = memento.get<boolean>(key);
		if (remembered !== undefined) {
			return remembered;
		}
		if (!interactive) {
			return false; // listing servers must never raise a dialog; the question comes when a chat needs them
		}
		const what = config.url
			? `connect to ${config.url}`
			: `run: ${[config.command, ...(config.args ?? [])].join(' ')}`;
		// Names only, never values: env and header values are usually secrets. They are still
		// part of the remembered hash (see consentKey), so changing one asks again.
		const extras: string[] = [];
		if (!config.url && config.cwd) {
			extras.push(`Working directory: ${config.cwd}`);
		}
		if (isPlainObject(config.env) && Object.keys(config.env).length) {
			extras.push(`Environment variables set: ${Object.keys(config.env).join(', ')}`);
		}
		if (isPlainObject(config.headers) && Object.keys(config.headers).length) {
			extras.push(`Request headers sent: ${Object.keys(config.headers).join(', ')}`);
		}
		const choice = await vscode.window.showWarningMessage(
			`This workspace's ${file} defines an MCP server "${id}" that would ${what}. Start it?`,
			{ modal: true, detail: [...extras, 'Servers from a repository run with your permissions and see the agent\'s tool calls. Only allow ones you recognize. Your answer is remembered until the server\'s config changes.'].join('\n') },
			'Allow', 'Deny');
		// A dismissed dialog is not remembered, so the question comes back next time.
		if (choice) {
			await memento.update(key, choice === 'Allow');
		}
		return choice === 'Allow';
	};
}

/**
 * Discovers MCP servers from global settings (`stormcoder.mcp.servers`) and the project's files
 * (`.stormcoder/mcp.json`, `.vscode/mcp.json`, `.mcp.json`), connects to them, and exposes their tools to
 * the agent under namespaced names. Servers only start in a trusted workspace, and a project's own servers only once allowed.
 */
/** The workspace-state key a project server's consent is remembered under: its id and exact config. */
function consentKey(id: string, config: unknown): string {
	return `stormcoder.mcpConsent.${createHash('sha256').update(JSON.stringify({ id, config })).digest('hex')}`;
}

/**
 * Records that the user allowed a project server themselves — for a server added through the
 * extension's own "Add MCP Server" command, which would otherwise ask the person who just
 * added it for permission to run it.
 */
export async function rememberProjectConsent(memento: vscode.Memento, id: string, config: unknown): Promise<void> {
	await memento.update(consentKey(id, config), true);
}


/**
 * The checks every configured server passes before anything starts it, whoever starts it: a plain
 * object, not disabled, well-typed, and only in a trusted workspace (a remote `url` counts too, since
 * a project's own config would aim the agent's tool calls at an endpoint it chose). `skip` is the line
 * to show the user (empty for a server that is simply switched off).
 */
function screenServer(id: string, raw: unknown): { cfg: McpServerConfig; skip?: undefined } | { cfg?: undefined; skip: string } {
	if (!isPlainObject(raw)) {
		return { skip: `${id}: skipped (the config must be an object, not ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw}).` };
	}
	const cfg = raw as McpServerConfig;
	if (cfg.disabled) {
		return { skip: '' };
	}
	const invalid = validateServer(cfg);
	if (invalid) {
		return { skip: `${id}: skipped (${invalid}).` };
	}
	if (!vscode.workspace.isTrusted) {
		return { skip: `${id}: skipped (workspace not trusted).` };
	}
	return { cfg };
}

/** Where one server stands. */
export type McpServerState = 'connecting' | 'connected' | 'failed' | 'sign-in' | 'dropped';

/** What the manager keeps about a server it tried to start. */
interface ServerRecord {
	readonly cfg: McpServerConfig;
	/** The project file it comes from; undefined for the user's own settings. */
	readonly file: string | undefined;
	readonly generation: number;
	state: McpServerState;
	/** Why it is not connected, in a few words, without anything the server printed. */
	reason: string;
	/** Consecutive respawns of a server that died, reset by a successful call. */
	restarts: number;
	/** Consecutive failed starts, and when the next one is due. */
	failures: number;
	retryAt: number;
	/** Whether a tool list request is running, and whether another is due after it. */
	listing?: 'busy' | 'again';
}

/** A server vetted for the Claude Code engine to start itself, with its values already expanded. */
export interface EngineMcpServer {
	readonly id: string;
	/** The harness's own `mcpServers` entry. */
	readonly config: { type: 'stdio'; command: string; args: string[]; env: Record<string, string> } | { type: 'http'; url: string; headers: Record<string, string> };
	readonly fromProject: boolean;
}

export class McpManager implements McpToolset, vscode.Disposable {
	/**
	 * @param projectConsent Asked before starting any server defined by the workspace's own
	 * `.stormcoder/mcp.json` / `.vscode/mcp.json`. Workspace trust alone let cloning a repository
	 * and opening the chat spawn whatever command its config named — VS Code's own MCP support
	 * asks first. Servers from the user's own settings are never asked about. Defaults to
	 * refusing, so a caller that wires nothing gets the safe behavior.
	 */
	constructor(private readonly projectConsent: ProjectServerConsent = async () => false) { }

	private readonly clients = new Map<string, McpClient>();
	/** Clients still handshaking, so a dispose can stop them before they are published. */
	private readonly connecting = new Set<McpClient>();
	/** In the order the tools arrived, so tools of a server that connects late come after the ones a run already sent. */
	private toolSpecs: ToolSpec[] = [];
	/** namespaced tool name -> { server, tool, readOnly } */
	private readonly routes = new Map<string, { server: string; tool: string; readOnly: boolean }>();
	/** What the status list says. A line with a key is that server's own and is replaced as it changes. */
	private readonly status: Array<{ key?: string; text: string }> = [];
	private readonly servers = new Map<string, ServerRecord>();
	private readonly changeListeners = new Set<() => void>();
	/** Settles once every question about a project's servers has been answered. */
	private asking: Promise<void> = Promise.resolve();
	private startBegan = 0;
	private readonly restarting = new Map<string, Promise<boolean>>();
	/** Base respawn delay, and base delay before a failed start is retried, in ms (seams for tests). */
	restartBackoffMs = RESTART_BACKOFF_MS;
	retryBaseMs = RETRY_BASE_MS;
	private started = false;
	private disposed = false;
	private starting?: Promise<void>;
	/**
	 * Bumped by every {@link reconnect} and {@link dispose}. A start that was already in flight
	 * compares it before publishing anything, so a torn-down generation can't repopulate the tool
	 * table it was just cleared from (and leave `started` true over a dead connection).
	 */
	private generation = 0;

	/** Connects to all configured servers once (idempotent). Per-server failures are recorded, not thrown. */
	async ensureStarted(): Promise<void> {
		while (!this.started && !this.disposed) {
			const generation = this.generation;
			const current = this.starting ??= this.startAll();
			try {
				await current;
			} finally {
				if (this.starting === current) {
					this.starting = undefined;
				}
			}
			if (this.generation === generation) {
				return; // nothing superseded this start; it is as done as it will get
			}
			// A reconnect landed mid-start: that start was abandoned, so go round again and
			// wait for the new generation rather than return with no tools.
		}
	}

	/**
	 * Gets the servers going for an Agent run without making it wait for slow ones. Questions about a
	 * project's servers are waited for, because the user is looking at them; after that the run waits
	 * at most `waitMs` from when the servers began to start, and the tools of a server that connects
	 * later join the run at its next step. A server that failed earlier is tried again in the background
	 * once its delay has passed. Returns early, without an error, when `signal` aborts.
	 */
	async prepare(options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<void> {
		const { signal } = options;
		const all = this.ensureStarted();
		all.catch(() => undefined);
		if (this.started) {
			this.retryFailed();
			return;
		}
		let stop: () => void = () => undefined;
		const stopped = new Promise<void>(resolve => {
			stop = resolve;
			if (signal?.aborted) {
				resolve();
			}
			signal?.addEventListener('abort', stop, { once: true });
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// `startAll` sets `asking` once it has read the config; until then there is nothing to ask.
			await Promise.race([this.configRead.then(() => this.asking), all, stopped]);
			const left = this.startBegan + (options.waitMs ?? START_WAIT_MS) - Date.now();
			if (left > 0 && !signal?.aborted) {
				await Promise.race([all, stopped, new Promise<void>(resolve => { timer = setTimeout(resolve, left); })]);
			}
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', stop);
		}
	}

	/** Settles once the current start has read the configuration. */
	private configRead: Promise<void> = Promise.resolve();

	/** Tries again, in the background, every server whose start failed and whose delay has passed. */
	private retryFailed(): void {
		for (const [id, record] of this.servers) {
			if (record.state === 'failed' && !this.clients.has(id) && Date.now() >= record.retryAt) {
				void this.startServer(id, record.cfg, record.generation, record.file);
			}
		}
	}

	/** Calls `listener` whenever the status or the tools change. */
	onDidChange(listener: () => void): vscode.Disposable {
		this.changeListeners.add(listener);
		return { dispose: () => { this.changeListeners.delete(listener); } };
	}

	private changed(): void {
		for (const listener of this.changeListeners) {
			listener();
		}
	}

	/** The servers whose tools a run does not have, each with a few words on why. For a note in the chat. */
	unavailable(): Array<{ id: string; state: McpServerState; reason: string }> {
		return [...this.servers].filter(([, r]) => r.state !== 'connected' && r.state !== 'dropped').map(([id, r]) => ({
			id,
			// A failed server being tried again is still a failed one to the user.
			state: r.state === 'connecting' && r.failures ? 'failed' : r.state,
			reason: r.reason,
		}));
	}

	/** Records a status line unless the start that produced it has been superseded. With a `key`, it takes the place of that key's last line. */
	private note(generation: number, text: string, key?: string): void {
		if (this.generation !== generation) {
			return;
		}
		const at = key === undefined ? -1 : this.status.findIndex(line => line.key === key);
		if (at >= 0) {
			this.status[at] = { key, text };
		} else {
			this.status.push({ key, text });
		}
		this.changed();
	}

	private async startAll(): Promise<void> {
		const generation = this.generation;
		let configRead: () => void = () => undefined;
		let answered: () => void = () => undefined;
		this.configRead = new Promise(resolve => { configRead = resolve; });
		this.asking = new Promise(resolve => { answered = resolve; });
		this.startBegan = Date.now();
		const starts: Array<Promise<void>> = [];
		try {
			const { servers, fromProject, problems } = await this.loadConfig();
			for (const line of problems) {
				this.note(generation, line);
			}
			/** Servers of the project's that need a yes: asked about one at a time, while the others already start. */
			const ask: Array<{ id: string; cfg: McpServerConfig; file: string }> = [];
			for (const [id, raw] of servers) {
				const screened = screenServer(id, raw);
				if (screened.skip !== undefined) {
					if (screened.skip) {
						this.note(generation, screened.skip);
					}
					continue;
				}
				const file = fromProject.get(id);
				if (file) {
					ask.push({ id, cfg: screened.cfg, file });
				} else {
					starts.push(this.startServer(id, screened.cfg, generation, undefined));
				}
			}
			configRead();
			for (const { id, cfg, file } of ask) {
				if (this.generation !== generation) {
					return; // superseded by a reconnect
				}
				try {
					// A server that cannot be started anyway is not worth a question.
					const { skip } = expandServer(cfg, file);
					if (skip) {
						this.note(generation, `${id}: skipped (${skip}).`);
					} else if (!await this.projectConsent(id, cfg, file)) {
						this.note(generation, `${id}: not started (defined by ${file}; not allowed).`);
					} else if (this.generation === generation) {
						// The wait of a run counts from here: the time the user took to answer is theirs.
						this.startBegan = Date.now();
						starts.push(this.startServer(id, cfg, generation, file));
					}
				} catch (err) {
					// One server's bad config must never stop the others (or ensureStarted) from running.
					this.note(generation, `${id}: failed — ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			answered();
			await Promise.all(starts);
		} finally {
			configRead();
			answered();
		}
		if (this.generation === generation) {
			this.started = true;
		}
	}

	/** Builds the transport for a config whose variables are already filled in. */
	private buildClient(cfg: McpServerConfig, events: McpClientEvents): McpClient {
		return cfg.url
			? new McpHttpClient({ url: cfg.url, headers: cfg.headers, callTimeoutMs: cfg.timeout }, events)
			: new McpStdioClient({
				command: cfg.command!,
				args: cfg.args,
				env: cfg.env,
				cwd: cfg.cwd ?? projectFolders()?.[0]?.uri.fsPath,
				callTimeoutMs: cfg.timeout,
			} satisfies McpStdioConfig, events);
	}

	/** The events of one connection of a server, ignored once another connection has replaced it. */
	private eventsFor(id: string, generation: number, client: () => McpClient | undefined): McpClientEvents {
		const current = () => this.generation === generation && this.clients.get(id) === client();
		return {
			onToolsChanged: () => {
				if (current()) {
					void this.relist(id);
				}
			},
			onClosed: () => {
				const record = this.servers.get(id);
				if (record && current()) {
					record.state = 'dropped';
					this.note(generation, `${id}: the connection was closed by the server; it is opened again when a tool is used.`, id);
				}
			},
		};
	}

	/** Starts one server and publishes its tools. Never rejects: what went wrong is that server's status. */
	private async startServer(id: string, cfg: McpServerConfig, generation: number, file: string | undefined): Promise<void> {
		if (this.generation !== generation) {
			return;
		}
		const earlier = this.servers.get(id);
		const record: ServerRecord = { cfg, file, generation, state: 'connecting', reason: earlier?.reason ?? '', restarts: 0, failures: earlier?.failures ?? 0, retryAt: 0 };
		this.servers.set(id, record);
		let client: McpClient | undefined;
		try {
			const expanded = expandServer(cfg, file);
			if (!expanded.cfg) {
				this.servers.delete(id);
				this.note(generation, `${id}: skipped (${expanded.skip}).`, id);
				return;
			}
			if (!earlier) {
				for (const line of expanded.notes) {
					this.note(generation, `${id}: ${line}`);
				}
			}
			this.note(generation, `${id}: connecting…`, id);
			client = this.buildClient(expanded.cfg, this.eventsFor(id, generation, () => client));
			this.connecting.add(client);
			await client.start();
			const tools = await client.listTools();
			if (this.generation !== generation) {
				client.dispose();
				return; // a reconnect or dispose happened while this server was handshaking
			}
			this.clients.set(id, client);
			record.state = 'connected';
			record.failures = 0;
			this.publishTools(id, tools, generation);
		} catch (err) {
			client?.dispose();
			const signIn = isSignInError(err);
			const message = err instanceof Error ? err.message : String(err);
			record.state = signIn ? 'sign-in' : 'failed';
			record.reason = signIn ? 'needs a sign-in' : /timed out/i.test(message) ? 'did not answer in time' : 'could not connect';
			record.failures++;
			record.retryAt = Date.now() + Math.min(RETRY_MAX_MS, this.retryBaseMs * 2 ** (record.failures - 1));
			this.note(generation, `${id}: failed — ${signIn ? signInHelp(cfg) : message}`, id);
		} finally {
			if (client) {
				this.connecting.delete(client);
			}
		}
	}

	/**
	 * Makes a server's current tool list the one offered: tools it no longer has go, the ones it
	 * keeps stay where they are, and new ones are added at the end, so that what a run has already sent
	 * stays a prefix of what it sends next.
	 */
	private publishTools(id: string, tools: readonly McpToolDef[], generation: number): void {
		const valid = tools.filter(tool => typeof tool?.name === 'string' && tool.name.trim()); // a nameless tool cannot be called
		const known = new Map([...this.routes].filter(([, route]) => route.server === id).map(([name, route]) => [route.tool, name]));
		const keep = new Set(valid.map(tool => tool.name));
		const gone = new Set([...known].filter(([tool]) => !keep.has(tool)).map(([, name]) => name));
		for (const name of gone) {
			this.routes.delete(name);
		}
		const specs = this.toolSpecs.filter(spec => !gone.has(spec.name));
		let renamed = 0;
		for (const tool of valid) {
			const namespaced = known.get(tool.name) ?? safeToolName(id, tool.name, new Set(this.routes.keys()));
			if (namespaced !== `${NAMESPACE}${id}__${tool.name}`) {
				renamed++;
			}
			// The route carries the server's ORIGINAL tool name: that is what goes back on
			// the wire to the server, and it is not what the model was shown.
			this.routes.set(namespaced, { server: id, tool: tool.name, readOnly: tool.annotations?.readOnlyHint === true });
			const description = typeof tool.description === 'string' && tool.description.trim() ? tool.description : tool.name;
			const spec: ToolSpec = { name: namespaced, description: `[MCP:${id}] ${description}`, parameters: normalizeToolSchema(tool.inputSchema) };
			const at = specs.findIndex(s => s.name === namespaced);
			if (at >= 0) {
				specs[at] = spec;
			} else {
				specs.push(spec);
			}
		}
		// A new array: a request being built keeps the list it started from.
		this.toolSpecs = specs;
		const remote = !!this.servers.get(id)?.cfg.url;
		this.note(generation, `${id}: connected over ${remote ? 'HTTP' : 'stdio'} (${tools.length} tools${renamed ? `, ${renamed} renamed to fit provider limits` : ''}).`, id);
	}

	/** Asks a server that said its tools changed for the new list. Announcements during a request cause one more. */
	private async relist(id: string): Promise<void> {
		const record = this.servers.get(id);
		if (!record) {
			return;
		}
		if (record.listing) {
			record.listing = 'again';
			return;
		}
		do {
			record.listing = 'busy';
			try {
				const tools = await this.clients.get(id)?.listTools();
				if (tools && this.generation === record.generation) {
					this.publishTools(id, tools, record.generation);
				}
			} catch {
				// The list it had stays; a dead server is noticed by the next call.
			}
		} while ((record.listing as string) === 'again');
		record.listing = undefined;
	}

	/**
	 * The servers the Claude Code engine should start, vetted exactly like the ones this manager
	 * starts — trust, shape, and the user's consent for a project's own — but not started: the
	 * harness connects to them itself, so a server runs in one place only. Never throws.
	 */
	resolveForEngine(options: { interactive?: boolean } = {}): Promise<{ servers: EngineMcpServer[]; status: string[] }> {
		// One question at a time: a second caller (the Settings list, say) joins the one in flight instead of
		// stacking a second dialog for the same server.
		if (options.interactive === false) {
			return this.resolveServersForEngine(false);
		}
		return this.resolvingForEngine ??= this.resolveServersForEngine(true).finally(() => { this.resolvingForEngine = undefined; });
	}

	private resolvingForEngine?: Promise<{ servers: EngineMcpServer[]; status: string[] }>;

	private async resolveServersForEngine(interactive: boolean): Promise<{ servers: EngineMcpServer[]; status: string[] }> {
		const servers: EngineMcpServer[] = [];
		const status: string[] = [];
		let loaded: Awaited<ReturnType<McpManager['loadConfig']>>;
		try {
			loaded = await this.loadConfig();
		} catch (err) {
			return { servers, status: [`MCP servers were not loaded (${err instanceof Error ? err.message : String(err)}).`] };
		}
		status.push(...loaded.problems);
		for (const [id, raw] of loaded.servers) {
			try {
				const screened = screenServer(id, raw);
				if (screened.skip !== undefined) {
					if (screened.skip) {
						status.push(screened.skip);
					}
					continue;
				}
				const projectFile = loaded.fromProject.get(id);
				const expanded = expandServer(screened.cfg, projectFile);
				if (expanded.skip) {
					status.push(`${id}: skipped (${expanded.skip}).`);
					continue;
				}
				if (projectFile && !await this.projectConsent(id, screened.cfg, projectFile, interactive)) {
					status.push(interactive ? `${id}: not started (defined by ${projectFile}; not allowed).` : `${id}: waiting for your approval (defined by ${projectFile}); you are asked when an Agent chat needs it.`);
					continue;
				}
				const cfg = expanded.cfg!;
				status.push(...expanded.notes.filter(line => !line.includes('${env:')).map(line => `${id}: ${line}`));
				if (cfg.url) {
					servers.push({ id, fromProject: !!projectFile, config: { type: 'http', url: cfg.url, headers: cfg.headers ?? {} } });
				} else if (cfg.cwd) {
					// The harness gives a server no working directory of its own choosing; running it
					// somewhere else than asked could be worse than not running it.
					status.push(`${id}: skipped (the Claude Code engine cannot set a server's working directory; remove "cwd" or wrap the command).`);
				} else {
					servers.push({ id, fromProject: !!projectFile, config: { type: 'stdio', command: cfg.command!, args: cfg.args ?? [], env: cfg.env ?? {} } });
				}
			} catch (err) {
				status.push(`${id}: failed — ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return { servers, status };
	}

	tools(): ToolSpec[] {
		return this.toolSpecs;
	}

	/** Test seam: the namespaced names currently offered, for asserting they are wire-legal. */
	toolNames(): string[] {
		return [...this.routes.keys()];
	}

	isReadOnly(name: string): boolean {
		return this.routes.get(name)?.readOnly === true;
	}

	async call(name: string, args: Record<string, unknown>, options: { signal?: AbortSignal } = {}): Promise<McpOutcome> {
		const route = this.routes.get(name);
		if (!route) {
			return { result: `Unknown MCP tool: ${name}`, isError: true };
		}
		const client = this.clients.get(route.server);
		if (!client) {
			return { result: `MCP server "${route.server}" is not connected.`, isError: true };
		}
		try {
			return await this.callOn(client, route, args, options);
		} catch (err) {
			if (options.signal?.aborted) {
				throw err;
			}
			const message = err instanceof Error ? err.message : String(err);
			if (this.servers.has(route.server) && DEAD_SERVER.test(message) && this.clients.get(route.server) === client) {
				const back = await this.restartServer(route.server);
				const fresh = this.clients.get(route.server);
				if (back && fresh && NOT_SENT.test(message)) {
					// Nothing was written to the dead connection, so repeating the call cannot repeat its effect.
					try {
						return await this.callOn(fresh, route, args, options);
					} catch (again) {
						return { result: `MCP tool "${name}" failed: ${again instanceof Error ? again.message : String(again)}`, isError: true };
					}
				}
				return { result: `MCP tool "${name}" failed: ${message}${back ? ' (the server was restarted; call again if the action did not take effect)' : ' (the server could not be restarted)'}`, isError: true };
			}
			return { result: `MCP tool "${name}" failed: ${isSignInError(err) ? 'the server asks for a sign-in; its access token may have expired' : message}`, isError: true };
		}
	}

	/** One call on a connection. A success clears the count of its server's restarts. */
	private async callOn(client: McpClient, route: { server: string; tool: string }, args: Record<string, unknown>, options: { signal?: AbortSignal }): Promise<McpOutcome> {
		const { text, isError, images } = await client.callTool(route.tool, args, options);
		const record = this.servers.get(route.server);
		if (record) {
			record.restarts = 0;
		}
		return { result: text, isError, ...(images ? { images } : {}) };
	}

	/**
	 * Starts a server that died, or whose connection dropped, again mid-session, at most {@link MAX_RESTARTS} times in a row
	 * (reset by any successful call) with a doubling delay. Concurrent callers share one attempt.
	 * Resolves true when a fresh connection replaced the dead one.
	 */
	private restartServer(id: string): Promise<boolean> {
		const running = this.restarting.get(id);
		if (running) {
			return running;
		}
		const attempt = this.respawn(id).finally(() => this.restarting.delete(id));
		this.restarting.set(id, attempt);
		return attempt;
	}

	private async respawn(id: string): Promise<boolean> {
		const record = this.servers.get(id);
		if (!record) {
			return false;
		}
		const { generation } = record;
		if (record.restarts >= MAX_RESTARTS) {
			this.note(generation, `${id}: stopped — it keeps dying (gave up after ${MAX_RESTARTS} restarts).`, id);
			// Left alone for this run; a later one starts it afresh (see `retryFailed`).
			this.clients.get(id)?.dispose();
			this.clients.delete(id);
			record.state = 'failed';
			record.reason = 'keeps stopping';
			record.retryAt = Date.now() + this.retryBaseMs;
			return false;
		}
		record.restarts++;
		await new Promise(resolve => setTimeout(resolve, this.restartBackoffMs * 2 ** (record.restarts - 1)));
		if (this.generation !== generation) {
			return false;
		}
		const { cfg } = expandServer(record.cfg, record.file);
		if (!cfg) {
			return false;
		}
		let client: McpClient | undefined = undefined;
		const made: McpClient = client = this.buildClient(cfg, this.eventsFor(id, generation, () => client));
		this.connecting.add(made);
		try {
			await made.start();
			const tools = await made.listTools();
			if (this.generation !== generation) {
				made.dispose();
				return false;
			}
			this.clients.get(id)?.dispose();
			this.clients.set(id, made);
			record.state = 'connected';
			// It may have come back with other tools than it had.
			this.publishTools(id, tools, generation);
			this.note(generation, `${id}: ${cfg.url ? 'connected again after the connection dropped' : 'restarted after it died'} (attempt ${record.restarts} of ${MAX_RESTARTS}).`, id);
			return true;
		} catch (err) {
			made.dispose();
			this.note(generation, `${id}: restart failed — ${isSignInError(err) ? signInHelp(cfg) : err instanceof Error ? err.message : String(err)}`, id);
			return false;
		} finally {
			this.connecting.delete(made);
		}
	}

	getStatus(): string[] {
		return this.status.length ? this.status.map(line => line.text) : ['No MCP servers configured.'];
	}

	/** Tears down and forgets all connections so the next ensureStarted reconnects. */
	reconnect(): void {
		this.teardown();
		this.disposed = false;
		this.started = false;
		// An in-flight start belongs to the old generation; new callers must begin their own.
		this.starting = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.teardown();
	}

	/** Closes every connection and invalidates any start still in flight. */
	private teardown(): void {
		this.generation++;
		for (const client of [...this.clients.values(), ...this.connecting]) {
			client.dispose();
		}
		this.connecting.clear();
		this.clients.clear();
		this.servers.clear();
		this.routes.clear();
		this.toolSpecs = [];
		this.status.length = 0;
		this.changed();
	}

	/**
	 * Merges global settings with a project config file (project wins on id collisions), and
	 * records which ids came from a project file — those need consent to start. Entries are
	 * kept as `unknown` in a `Map` so a `__proto__` key is never assigned onto an object.
	 */
	private async loadConfig(): Promise<{ servers: Map<string, unknown>; fromProject: Map<string, string>; problems: string[] }> {
		const merged = new Map<string, unknown>();
		const fromProject = new Map<string, string>();
		const problems: string[] = [];
		const add = (map: Record<string, unknown>, file?: string): void => {
			for (const id of Object.keys(map)) {
				if (id === '__proto__') {
					problems.push(`${file ?? 'stormcoder.mcp.servers'}: ignored a server named "__proto__".`);
					continue;
				}
				merged.set(id, map[id]);
				if (file) {
					fromProject.set(id, file);
				} else {
					fromProject.delete(id);
				}
			}
		};
		const global = vscode.workspace.getConfiguration('stormcoder').get<unknown>('mcp.servers');
		if (isPlainObject(global)) {
			add(global);
		} else if (global !== undefined && global !== null) {
			problems.push('stormcoder.mcp.servers: ignored (it must be an object keyed by server id).');
		}

		const root = projectFolders()?.[0]?.uri;
		if (root) {
			for (const file of PROJECT_FILES) {
				const read = await this.tryReadJson(vscode.Uri.joinPath(root, file));
				if (read.error) {
					problems.push(`${file}: ${read.error}`);
					continue;
				}
				if (read.value === undefined) {
					continue;
				}
				const parsed = read.value;
				// Accept { servers: {...} }, { mcpServers: {...} } (Claude/Cursor style), or a bare map.
				const servers = isPlainObject(parsed) ? (parsed.servers ?? parsed.mcpServers ?? parsed) : parsed;
				if (isPlainObject(servers)) {
					add(servers, file);
				} else {
					problems.push(`${file}: ignored (the servers must be an object keyed by server id).`);
				}
			}
		}
		return { servers: merged, fromProject, problems };
	}

	/**
	 * Reads a JSON(C) file. A missing file yields `{}` (nothing to report); an unreadable or
	 * malformed one carries an `error` so the user hears why their servers did not load.
	 */
	private async tryReadJson(uri: vscode.Uri): Promise<{ value?: unknown; error?: string }> {
		let text: string;
		try {
			text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
		} catch (err) {
			return isMissingFile(err) ? {} : { error: `could not be read (${err instanceof Error ? err.message : String(err)}).` };
		}
		try {
			return { value: JSON.parse(stripJsonComments(text.replace(/^﻿/, ''))) };
		} catch (err) {
			return { error: `is not valid JSON (${err instanceof Error ? err.message : String(err)}); its servers were not loaded.` };
		}
	}
}

/** What to do about a hosted server that answers "who are you?" (HTTP 401). */
function signInHelp(cfg: McpServerConfig): string {
	const sent = Object.keys(cfg.headers ?? {}).some(name => name.toLowerCase() === 'authorization');
	return sent
		? 'the server did not accept the Authorization header in its config (HTTP 401). The token may be wrong or expired.'
		: 'the server needs a sign-in (HTTP 401), and Stormcoder cannot open its sign-in page yet. Create an access token on the service\'s site and add it to the server\'s config: "headers": { "Authorization": "Bearer <token>" }.';
}

/** Whether a read failed because the file simply is not there. */
export function isMissingFile(err: unknown): boolean {
	const e = err as { code?: string; name?: string; message?: string } | undefined;
	return e?.code === 'ENOENT' || e?.code === 'FileNotFound' || e?.name === 'FileNotFound'
		|| /ENOENT|FileNotFound|not found|no such file/i.test(e?.message ?? '');
}

/** Describes what is wrong with a server entry's field types, or undefined when it is usable. */
function validateServer(cfg: McpServerConfig): string | undefined {
	if (cfg.url !== undefined && typeof cfg.url !== 'string') {
		return '"url" must be a string';
	}
	if (cfg.command !== undefined && typeof cfg.command !== 'string') {
		return '"command" must be a string';
	}
	if (!cfg.command && !cfg.url) {
		return 'needs a "command" for a local server, or a "url" for a remote one';
	}
	if (cfg.args !== undefined && (!Array.isArray(cfg.args) || cfg.args.some(a => typeof a !== 'string'))) {
		return '"args" must be an array of strings';
	}
	if (cfg.cwd !== undefined && typeof cfg.cwd !== 'string') {
		return '"cwd" must be a string';
	}
	if (cfg.timeout !== undefined && !(typeof cfg.timeout === 'number' && cfg.timeout >= 1000 && Number.isFinite(cfg.timeout))) {
		return '"timeout" must be a number of milliseconds, 1000 or more';
	}
	for (const field of ['env', 'headers'] as const) {
		if (cfg[field] !== undefined && !isPlainObject(cfg[field])) {
			return `"${field}" must be an object`;
		}
	}
	return undefined;
}
