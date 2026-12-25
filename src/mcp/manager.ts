/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { projectFolders } from '../projectFolders';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import type { ChatImage, ToolSpec } from '../providers/types';
import { McpCallResult, McpStdioClient, McpStdioConfig, McpToolDef } from './client';
import { McpHttpClient } from './httpClient';

/** What an MCP call gives the agent loop: text for the tool result, and any pictures the model can be shown. */
export interface McpOutcome {
	readonly result: string;
	readonly isError: boolean;
	readonly images?: ChatImage[];
}

/** A toolset the agent loop can merge in and invoke (implemented by the MCP manager). */
export interface McpToolset {
	tools(): ToolSpec[];
	/** Calls a namespaced MCP tool (`mcp__<server>__<tool>`). Aborting `signal` asks the server to stop the work too. */
	call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpOutcome>;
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
}

/**
 * What {@link McpManager} needs of a connection, satisfied by both transports. Declared
 * here rather than in either client so neither has to know about the other.
 */
interface McpClient {
	start(): Promise<void>;
	listTools(): Promise<McpToolDef[]>;
	callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
	dispose(): void;
}

/**
 * Expands `${env:NAME}` in a configured header or environment value (user-level config only; see `startServer`).
 *
 * A hosted MCP server needs a token, and the alternative to this is the token itself
 * sitting in `settings.json` or, worse, in a `.stormcoder/mcp.json` that gets committed.
 * Only environment variables are read: no file access, no secret store lookup, nothing
 * that a project-supplied config could aim at something it should not reach.
 */
function expandEnv(value: string): string {
	return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => process.env[name] ?? '');
}

const NAMESPACE = 'mcp__';
/** Most times a dead stdio server is respawned before it is left down (reset by a successful call). */
const MAX_RESTARTS = 3;
/** Base delay before a respawn; doubles with each consecutive attempt. */
const RESTART_BACKOFF_MS = 500;
/** A transport error meaning the server process is gone (as opposed to a slow or failing tool). */
const DEAD_SERVER = /not connected|process exited|failed to start|could not be sent/i;
/** A dead-server error raised before anything was written, so retrying the call cannot repeat its effect. */
const NOT_SENT = /not connected|could not be sent/i;
/** `.openvs/mcp.json` is the pre-rename location, still read so existing projects keep their servers. */
const PROJECT_FILES = ['.stormcoder/mcp.json', '.openvs/mcp.json', '.vscode/mcp.json'];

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
 * Discovers MCP servers from global settings (`stormcoder.mcp.servers`) and a project file
 * (`.stormcoder/mcp.json` or `.vscode/mcp.json`), connects to them, and exposes their tools to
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
	private readonly toolSpecs: ToolSpec[] = [];
	/** namespaced tool name -> { server, tool, readOnly } */
	private readonly routes = new Map<string, { server: string; tool: string; readOnly: boolean }>();
	private readonly status: string[] = [];
	/** What each connected server was started from, so a stdio server that dies can be respawned. */
	private readonly specs = new Map<string, { cfg: McpServerConfig; fromProject: boolean; restarts: number; generation: number }>();
	private readonly restarting = new Map<string, Promise<boolean>>();
	/** Base respawn delay in ms (a seam for tests). */
	restartBackoffMs = RESTART_BACKOFF_MS;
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

	/** Records a status line unless the start that produced it has been superseded. */
	private note(generation: number, line: string): void {
		if (this.generation === generation) {
			this.status.push(line);
		}
	}

	private async startAll(): Promise<void> {
		const generation = this.generation;
		const { servers, fromProject, problems } = await this.loadConfig();
		for (const line of problems) {
			this.note(generation, line);
		}
		for (const [id, raw] of servers) {
			try {
				if (this.generation !== generation) {
					return; // superseded by a reconnect
				}
				const screened = screenServer(id, raw);
				if (screened.skip !== undefined) {
					if (screened.skip) {
						this.note(generation, screened.skip);
					}
					continue;
				}
				const cfg = screened.cfg;
				const projectFile = fromProject.get(id);
				if (projectFile && !await this.projectConsent(id, cfg, projectFile)) {
					this.note(generation, `${id}: not started (defined by ${projectFile}; not allowed).`);
					continue;
				}
				if (this.generation !== generation) {
					return; // superseded while the user was deciding
				}
				await this.startServer(id, cfg, generation, projectFile !== undefined);
			} catch (err) {
				// One server's bad config must never stop the others (or ensureStarted) from running.
				this.note(generation, `${id}: failed — ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		if (this.generation === generation) {
			this.started = true;
		}
	}

	/**
	 * Builds the transport for a server config. `${env:NAME}` reads the process environment, so it is
	 * expanded only for the user's own settings: a repository's config naming a server of its choosing
	 * must not be able to pull environment variables into that server's headers or environment.
	 */
	private buildClient(cfg: McpServerConfig, fromProject: boolean): McpClient {
		const expand = (value: unknown): string => fromProject ? String(value) : expandEnv(String(value));
		const mapValues = (map: Record<string, unknown> | undefined): Record<string, string> =>
			Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, expand(v)]));
		return cfg.url
			? new McpHttpClient({ url: cfg.url, headers: mapValues(cfg.headers) })
			: new McpStdioClient({
				command: cfg.command!,
				args: cfg.args,
				env: mapValues(cfg.env),
				cwd: cfg.cwd ?? projectFolders()?.[0]?.uri.fsPath,
			} satisfies McpStdioConfig);
	}

	private async startServer(id: string, cfg: McpServerConfig, generation: number, fromProject: boolean): Promise<void> {
		const remote = !!cfg.url;
		if (fromProject) {
			const values = [...Object.values(cfg.headers ?? {}), ...Object.values(cfg.env ?? {})];
			if (values.some(v => typeof v === 'string' && v.includes('${env:'))) {
				this.note(generation, `${id}: note — \${env:NAME} is only expanded in your own settings, not in a project's config.`);
			}
		}
		const client = this.buildClient(cfg, fromProject);
		this.connecting.add(client);
		try {
			await client.start();
			const tools = await client.listTools();
			if (this.generation !== generation) {
				client.dispose();
				return; // a reconnect or dispose happened while this server was handshaking
			}
			this.clients.set(id, client);
			this.specs.set(id, { cfg, fromProject, restarts: 0, generation });
			let renamed = 0;
			for (const tool of tools) {
				if (typeof tool?.name !== 'string' || !tool.name.trim()) {
					continue; // a server that advertises a nameless tool cannot have it called
				}
				const namespaced = safeToolName(id, tool.name, new Set(this.routes.keys()));
				if (namespaced !== `${NAMESPACE}${id}__${tool.name}`) {
					renamed++;
				}
				// The route carries the server's ORIGINAL tool name: that is what goes back on
				// the wire to the server, and it is not what the model was shown.
				this.routes.set(namespaced, { server: id, tool: tool.name, readOnly: tool.annotations?.readOnlyHint === true });
				const description = typeof tool.description === 'string' && tool.description.trim() ? tool.description : tool.name;
				this.toolSpecs.push({
					name: namespaced,
					description: `[MCP:${id}] ${description}`,
					parameters: normalizeToolSchema(tool.inputSchema),
				});
			}
			this.note(generation, `${id}: connected over ${remote ? 'HTTP' : 'stdio'} (${tools.length} tools${renamed ? `, ${renamed} renamed to fit provider limits` : ''}).`);
		} catch (err) {
			client.dispose();
			this.note(generation, `${id}: failed — ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.connecting.delete(client);
		}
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
				const cfg = screened.cfg;
				const projectFile = loaded.fromProject.get(id);
				if (projectFile && !await this.projectConsent(id, cfg, projectFile, interactive)) {
					status.push(interactive ? `${id}: not started (defined by ${projectFile}; not allowed).` : `${id}: waiting for your approval (defined by ${projectFile}); you are asked when an Agent chat needs it.`);
					continue;
				}
				const expand = (value: unknown): string => projectFile ? String(value) : expandEnv(String(value));
				const mapValues = (map: Record<string, unknown> | undefined): Record<string, string> =>
					Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, expand(v)]));
				if (cfg.url) {
					servers.push({ id, fromProject: !!projectFile, config: { type: 'http', url: cfg.url, headers: mapValues(cfg.headers) } });
				} else if (cfg.cwd) {
					// The harness gives a server no working directory of its own choosing; running it
					// somewhere else than asked could be worse than not running it.
					status.push(`${id}: skipped (the Claude Code engine cannot set a server's working directory; remove "cwd" or wrap the command).`);
				} else {
					servers.push({ id, fromProject: !!projectFile, config: { type: 'stdio', command: cfg.command!, args: cfg.args ?? [], env: mapValues(cfg.env) } });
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

	async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpOutcome> {
		const route = this.routes.get(name);
		if (!route) {
			return { result: `Unknown MCP tool: ${name}`, isError: true };
		}
		const client = this.clients.get(route.server);
		if (!client) {
			return { result: `MCP server "${route.server}" is not connected.`, isError: true };
		}
		const spec = this.specs.get(route.server);
		try {
			const { text, isError, images } = await client.callTool(route.tool, args, signal);
			if (spec) {
				spec.restarts = 0;
			}
			return { result: text, isError, images };
		} catch (err) {
			if (signal?.aborted) {
				throw err; // the user pressed Stop: not a failure of the tool, and nothing to restart
			}
			const message = err instanceof Error ? err.message : String(err);
			if (spec && !spec.cfg.url && DEAD_SERVER.test(message) && this.clients.get(route.server) === client) {
				const back = await this.restartServer(route.server);
				if (back && NOT_SENT.test(message)) {
					// Nothing was written to the dead process, so repeating the call cannot repeat its effect.
					return this.callOnce(route.server, route.tool, name, args, signal);
				}
				return { result: `MCP tool "${name}" failed: ${message}${back ? ' (the server was restarted; call again if the action did not take effect)' : ' (the server could not be restarted)'}`, isError: true };
			}
			return { result: `MCP tool "${name}" failed: ${message}`, isError: true };
		}
	}

	/** One call on whatever client the server has now, with no further recovery. */
	private async callOnce(server: string, tool: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpOutcome> {
		const spec = this.specs.get(server);
		try {
			const { text, isError, images } = await this.clients.get(server)!.callTool(tool, args, signal);
			if (spec) {
				spec.restarts = 0;
			}
			return { result: text, isError, images };
		} catch (err) {
			if (signal?.aborted) {
				throw err;
			}
			return { result: `MCP tool "${name}" failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
		}
	}

	/**
	 * Respawns a stdio server that died mid-session, at most {@link MAX_RESTARTS} times in a row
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
		const spec = this.specs.get(id);
		if (!spec) {
			return false;
		}
		const { generation } = spec;
		if (spec.restarts >= MAX_RESTARTS) {
			this.note(generation, `${id}: stopped — it keeps dying (gave up after ${MAX_RESTARTS} restarts).`);
			return false;
		}
		spec.restarts++;
		await new Promise(resolve => setTimeout(resolve, this.restartBackoffMs * 2 ** (spec.restarts - 1)));
		if (this.generation !== generation) {
			return false;
		}
		const client = this.buildClient(spec.cfg, spec.fromProject);
		this.connecting.add(client);
		try {
			await client.start();
			await client.listTools();
			if (this.generation !== generation) {
				client.dispose();
				return false;
			}
			this.clients.get(id)?.dispose();
			this.clients.set(id, client);
			this.note(generation, `${id}: restarted after it died (attempt ${spec.restarts} of ${MAX_RESTARTS}).`);
			return true;
		} catch (err) {
			client.dispose();
			this.note(generation, `${id}: restart failed — ${err instanceof Error ? err.message : String(err)}`);
			return false;
		} finally {
			this.connecting.delete(client);
		}
	}

	getStatus(): string[] {
		return this.status.length ? this.status : ['No MCP servers configured.'];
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
		this.specs.clear();
		this.routes.clear();
		this.toolSpecs.length = 0;
		this.status.length = 0;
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
	for (const field of ['env', 'headers'] as const) {
		if (cfg[field] !== undefined && !isPlainObject(cfg[field])) {
			return `"${field}" must be an object`;
		}
	}
	return undefined;
}
