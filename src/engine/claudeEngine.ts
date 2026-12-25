/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { RunResult, StopReason } from '../agent/agentRunner';
import type { Guardrails } from '../agent/guardrails';
import type { ToolApprover } from '../agent/tools';
import type { TodoItem, TodoStatus } from '../persona/todos';
import { CLOSE_MARK, OPEN_MARK, durationNote } from '../persona/thinking';
import { allowlistedEnv, toolchainEnv } from '../providers/childEnv';
import { ChatImage, ToolCall, isAbortError } from '../providers/types';
import { ANTHROPIC_ONLY_TOOLS, UpstreamKind, compactionEnv, upstreamKind } from './capabilities';
import type { AnthropicGateway, GatewayUsage } from './gateway';
import { SessionRoute, engineModelEnv } from './modelMap';
import { homeSecretRules, neutralizeMentions, restoreMentions } from './promptText';
import { TESTED_SDK_SERIES, isTestedSdk } from './sdkVersion';
import { FileTracker, decideToolUse, postHooks, protectedTarget, relativeToRoot, toStormcoderCall } from './toolBridge';

/**
 * Drives the Claude Code harness (the Claude Agent SDK) for one chat turn, and translates what it
 * does into the callbacks Stormcoder's chat UI already understands.
 *
 * The SDK is reached through {@link SdkModule}, a structural subset of its API, so Stormcoder neither
 * bundles nor compiles against it (its licence is not ours to redistribute) and tests can inject a
 * scripted fake in place of the real process.
 */

// --- the SDK, as far as we use it ---------------------------------------------------------------

/** One message of the SDK's stream. Only the fields read here are named; the rest is ignored. */
export interface SdkMessage {
	readonly type: string;
	readonly subtype?: string;
	readonly [key: string]: unknown;
}

/** The running query. */
export interface SdkQuery extends AsyncIterable<SdkMessage> {
	interrupt(): Promise<unknown>;
	/** Each MCP server's current state (optional: older harnesses lack it). */
	mcpServerStatus?(): Promise<readonly { name: string; status: string }[]>;
	close(): void;
}

/** The slice of the SDK module used here. */
export interface SdkModule {
	query(params: { prompt: string | AsyncIterable<unknown>; options?: Record<string, unknown> }): SdkQuery;
}

/** Where to look for the SDK on disk. */
export interface SdkLocation {
	/** `stormcoder.engine.claudeCode.sdkPath`: the package folder, or a folder holding `node_modules`. */
	readonly sdkPath?: string;
	/** The app's user-data folder; an installer puts the SDK under `engines/claude`. */
	readonly userDataDir?: string;
	/** The app's own folder, used when the owner chooses to bundle the SDK. */
	readonly appRoot?: string;
}

export { TESTED_SDK_SERIES };

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

/** Folders that may hold the SDK package, most specific first. */
export function sdkCandidates(location: SdkLocation): string[] {
	const out: string[] = [];
	const configured = location.sdkPath?.trim();
	if (configured) {
		out.push(configured, path.join(configured, 'node_modules', SDK_PACKAGE), path.join(configured, SDK_PACKAGE));
	}
	if (location.userDataDir) {
		out.push(path.join(location.userDataDir, 'engines', 'claude', 'node_modules', SDK_PACKAGE));
	}
	if (location.appRoot) {
		out.push(path.join(location.appRoot, 'node_modules', SDK_PACKAGE));
	}
	return out;
}

/** An SDK found on disk. */
export interface FoundSdk {
	readonly dir: string;
	readonly entry: string;
	readonly version: string;
	/** `untested` when the version is outside {@link TESTED_SDK_SERIES} or newer than the release checked: it may work, but nobody looked. */
	readonly compat: 'ok' | 'untested';
}

/** Finds the SDK package in the candidate folders. */
export function findSdk(location: SdkLocation, readText: (file: string) => string | undefined = file => {
	try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}): FoundSdk | undefined {
	for (const dir of sdkCandidates(location)) {
		const text = readText(path.join(dir, 'package.json'));
		if (!text) {
			continue;
		}
		try {
			const pkg = JSON.parse(text) as { name?: string; version?: string; main?: string; exports?: Record<string, { default?: string } | string> };
			if (pkg.name !== SDK_PACKAGE) {
				continue;
			}
			const root = pkg.exports?.['.'];
			const relative = (typeof root === 'string' ? root : root?.default) ?? pkg.main ?? 'sdk.mjs';
			const version = pkg.version ?? '0.0.0';
			return { dir, entry: path.join(dir, relative), version, compat: isTestedSdk(version) ? 'ok' : 'untested' };
		} catch {
			continue;
		}
	}
	return undefined;
}

/** The message shown when the SDK is not installed. */
export function sdkMissingMessage(location: SdkLocation): string {
	const where = location.userDataDir ? path.join(location.userDataDir, 'engines', 'claude') : 'a folder of your choice';
	return `The Claude Code engine needs the Claude Agent SDK, which is not installed. Install it with:\n`
		+ `  npm install --prefix "${where}" ${SDK_PACKAGE}\n`
		+ `or set "stormcoder.engine.claudeCode.sdkPath" to the folder that holds it. Until then, set "stormcoder.engine" back to "builtin".`;
}

/** Loads the SDK module. `importer` is injectable so tests need no real package. */
export async function loadClaudeSdk(
	location: SdkLocation,
	importer: (url: string) => Promise<unknown> = url => import(url),
	find: (location: SdkLocation) => FoundSdk | undefined = findSdk,
): Promise<{ sdk: SdkModule; found: FoundSdk }> {
	const found = find(location);
	if (!found) {
		throw new Error(sdkMissingMessage(location));
	}
	const mod = await importer(pathToFileURL(found.entry).href) as Partial<SdkModule>;
	if (typeof mod.query !== 'function') {
		throw new Error(`${found.entry} does not export query(); it is not a supported Claude Agent SDK.`);
	}
	return { sdk: mod as SdkModule, found };
}

// --- one turn ------------------------------------------------------------------------------------

/** Everything one engine turn needs. */
export interface EngineTurn {
	/** The Stormcoder chat id. */
	readonly sessionId: string;
	/** The user's message. */
	readonly prompt: string;
	readonly images?: readonly ChatImage[];
	/** The workspace folder. */
	readonly cwd: string;
	readonly route: SessionRoute;
	/** `ask` and `plan` are read-only; only `agent` may change things. */
	readonly mode: 'ask' | 'plan' | 'agent';
	/** The run's resolved guardrails (remote approval floor already applied). */
	readonly guardrails: Guardrails;
	readonly approver: ToolApprover;
	readonly trusted: boolean;
	readonly signal: AbortSignal;
	/** The engine's own session id from an earlier turn of this chat. */
	readonly resumeId?: string;
	/** A one-time summary for a chat that was started under the other engine. */
	readonly transcriptSeed?: string;
	/** Stormcoder's memory block, appended to the harness prompt. Off by default: it costs tokens every turn. */
	readonly appendPrompt?: string;
	readonly maxTurns?: number;
	/** Wall-clock ceiling for the turn in ms; 0 or absent for none. The built-in agent has the same limit. */
	readonly maxRunMs?: number;
	/** How long the harness may take to send its first message before it is judged not to have started (default 60 seconds). */
	readonly startTimeoutMs?: number;
	/** The main model's context window, so the harness compacts at the right size. */
	readonly contextWindow: number;
	readonly loadProjectSettings: boolean;
	readonly auth: 'gateway' | 'own-login';
	readonly cliPath?: string;
	/** Where the harness keeps its own session files and settings. Stormcoder's own folder, so chats never mix with the user's Claude Code history in `~/.claude`. */
	readonly configDir?: string;
	/** MCP servers for the harness to connect to itself (already vetted); absent for none. */
	readonly mcpServers?: Record<string, unknown>;
	/** How long after the turn starts to ask the harness how its MCP servers fared (default 8 seconds; tests shorten it). */
	readonly mcpStatusDelayMs?: number;
	/** A local plugin folder holding Stormcoder's skills as `SKILL.md` files, for the harness to load natively. */
	readonly skillsPlugin?: string;
	/**
	 * Takes what the user typed since the last call, for the model to read at its next step. Whatever is
	 * never taken stays with the caller, who sends it as an ordinary follow-up.
	 */
	readonly steering?: () => string[];
	/** A short chat title; given to the harness so it does not spend a model call inventing one. */
	readonly title?: string;
}

/** What the chat UI is told as the harness works. Mirrors `AgentCallbacks`. */
export interface EngineCallbacks {
	onStepStart(): void;
	onToken(delta: string): void;
	onStepEnd(content: string): void;
	onToolStart(call: ToolCall, parentCallId?: string): void;
	onToolEnd(call: ToolCall, result: string, isError: boolean, parentCallId?: string): void;
	onNote(text: string): void;
	onTodos?(items: TodoItem[]): void;
	/** The harness's report of each MCP server's connection state, sent once when it starts. */
	onMcpStatus?(servers: readonly { name: string; status: string }[]): void;
	/**
	 * The harness's own session id, as soon as it is known: a turn that is stopped, or an app that is closed
	 * mid-turn, can then still be continued.
	 */
	onSession?(id: string): void;
	/** Diagnostics for the log, not the chat. */
	onLog?(text: string): void;
	/** Real token usage for one request, from the gateway. */
	onUsage?(usage: GatewayUsage): void;
}

/** A finished turn. */
export interface EngineResult extends RunResult {
	/** Whether the harness produced anything at all. False with an `error` means it never started. */
	readonly started: boolean;
	readonly sessionId?: string;
	/** The harness's own running cost estimate for this chat, USD. */
	readonly costUsd?: number;
}

/** When to ask the harness how its MCP servers fared (ms after the turn starts). */
const MCP_STATUS_DELAY_MS = 8_000;

/** How long the harness may take to send its first message before it is judged not to have started. */
const START_TIMEOUT_MS = 60_000;

/**
 * Switches off the harness's own background features that make extra model calls or reach
 * Anthropic for reasons other than the user's request. Each one would otherwise be spend, or
 * traffic, the user never asked for.
 */
const QUIET_ENV: Record<string, string> = {
	DISABLE_TELEMETRY: '1',
	DISABLE_AUTOUPDATER: '1',
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
	CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
	// A command or sub-agent moved to the background keeps the turn open after the answer, and the chat has
	// nowhere to show it. Without background tasks a timeout ends the command and a sub-agent's card holds its report.
	CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
	// The newer harness replaced the to-do tool with a set of task tools; this brings the one the chat's checklist reads back.
	CLAUDE_CODE_ENABLE_TASKS: '0',
};

/** Names that must reach the local gateway directly, whatever proxy the machine uses. */
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

/** A `NO_PROXY` list with the loopback names added to the user's own entries. */
function withLoopback(list: string | undefined): string {
	const entries = (list ?? '').split(/[,\s]+/).filter(Boolean);
	return [...entries, ...LOOPBACK.filter(name => !entries.includes(name))].join(',');
}

/**
 * The environment for the harness process: an allow-list of the parent's, then the gateway and
 * model variables. The SDK replaces its child's environment entirely with this, so nothing else
 * (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) can leak through to the harness or the commands it runs.
 */
export function buildEngineEnv(
	parent: NodeJS.ProcessEnv,
	turn: Pick<EngineTurn, 'route' | 'auth' | 'contextWindow'> & { configDir?: string },
	gateway: { baseUrl: string; token: string } | undefined,
): Record<string, string> {
	const env = { ...toolchainEnv(parent), ...allowlistedEnv(parent), ...QUIET_ENV };
	if (turn.auth === 'gateway' && gateway) {
		const direct = withLoopback(env.NO_PROXY ?? env.no_proxy);
		Object.assign(env, { NO_PROXY: direct, no_proxy: direct }, turn.configDir ? { CLAUDE_CONFIG_DIR: turn.configDir } : {}, {
			ANTHROPIC_BASE_URL: gateway.baseUrl,
			ANTHROPIC_AUTH_TOKEN: gateway.token,
			...engineModelEnv(turn.route),
			...compactionEnv(turn.route.main, turn.contextWindow),
		});
	}
	return env;
}

/** The harness tools offered to a run. Fewer tools mean a shorter prompt on every request. */
export function engineTools(upstream: UpstreamKind, withMcp = false, readOnly = false): string[] {
	// Only names from the SDK's published built-in list: a name it does not know could fail the whole start.
	const reading = ['Read', 'Glob', 'Grep', 'WebFetch', 'TodoWrite', 'Agent', 'AskUserQuestion', 'Skill'];
	// A chat that may not change anything is not shown the tools for it: the model would only try them and be refused.
	const tools = readOnly ? reading : [...reading, 'Edit', 'Write', 'NotebookEdit', 'Bash'];
	// With MCP servers: ToolSearch lets the model load tools the harness defers, and WaitForMcpServers lets it
	// wait for a server that is still connecting (the harness does not block on them at start).
	const all = withMcp ? [...tools, 'ToolSearch', 'WaitForMcpServers'] : tools;
	return upstream === 'anthropic' ? [...all, ...ANTHROPIC_ONLY_TOOLS] : all;
}

/**
 * What a read-only message tells the model about itself, or undefined for one that may change things.
 * It travels with the message, not in the system prompt: the harness records that prompt once per chat
 * and the user may switch mode between messages.
 */
export function modeNote(turn: Pick<EngineTurn, 'mode' | 'trusted'>): string | undefined {
	const limits = 'you can read and search the project, but not change files or run commands, and the tools for that are not offered.';
	if (turn.mode === 'plan') {
		return `The user sent this message in Plan mode: for this reply ${limits} Look into what the task needs, then give the plan as your reply: `
			+ 'the approach, the files to change and how, and how to check the result. Do not write the plan to a file. The user starts the work in Agent mode.';
	}
	if (turn.mode === 'ask') {
		return `The user sent this message in Ask mode: for this reply ${limits} Answer the question; when it is about a change, describe the change instead of attempting it. `
			+ 'If they want it made, they can switch to Agent mode.';
	}
	return turn.trusted ? undefined : `The user has not trusted this folder: for this reply ${limits} Say so if the task needs more than that.`;
}

/** The structural hook types we hand the SDK. */
interface PreToolInput { readonly tool_name: string; readonly tool_input?: unknown; readonly tool_use_id?: string; readonly agent_id?: string }
interface PostToolInput { readonly tool_name?: string; readonly tool_input?: unknown; readonly tool_response?: unknown; readonly tool_use_id?: string; readonly error?: unknown; readonly agent_id?: string }

/**
 * The harness's own OS sandbox for its shell, from `stormcoder.agent.sandbox`: the same promise the
 * built-in loop makes (writes confined to the workspace; with `workspace-offline`, no network),
 * enforced by the harness because Stormcoder does not run its commands. Fails closed: if the sandbox
 * cannot start the harness stops, rather than running commands unprotected. Nothing when the setting
 * is off.
 */
export function sandboxSettings(g: Pick<Guardrails, 'sandbox' | 'sandboxWritablePaths'>): Record<string, unknown> | undefined {
	if (!g.sandbox || g.sandbox === 'off') {
		return undefined;
	}
	return {
		enabled: true,
		failIfUnavailable: true,
		allowUnsandboxedCommands: false,
		autoAllowBashIfSandboxed: false,
		...(g.sandbox === 'workspace-offline' ? { network: { allowedDomains: [], strictAllowlist: true } } : {}),
		...(g.sandboxWritablePaths?.length ? { filesystem: { allowWrite: [...g.sandboxWritablePaths] } } : {}),
	};
}

/**
 * The options for one `query()` call.
 *
 * Every setting that has a risky or costly default is stated explicitly: `settingSources` (omitted
 * loads user, project and local settings), `permissionMode` (omitted may pick a classifier that makes
 * its own model calls), and the background features (prompt suggestions, auto-memory, progress
 * summaries, title generation).
 */
export function buildQueryOptions(
	turn: EngineTurn,
	deps: { env: Record<string, string>; abort: AbortController; tracker: FileTracker; stderr: (data: string) => void; note?: (text: string) => void },
): Record<string, unknown> {
	const upstream = upstreamKind(turn.route.main);
	const readOnly = turn.mode !== 'agent' || !turn.trusted;
	const ctx = {
		guardrails: turn.guardrails, approver: turn.approver, root: turn.cwd,
		trusted: turn.trusted, readOnly, upstream,
		signal: deps.abort.signal, note: deps.note, state: { subagents: 0 },
	};
	const asObject = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});
	/** The calls the bridge allowed, with the input it allowed. See `canUseTool` below. */
	const approved = new Map<string, Record<string, unknown>>();
	const preToolUse = async (input: PreToolInput, toolUseId?: string): Promise<Record<string, unknown>> => {
		const given = asObject(input.tool_input);
		const toolInput = restoreMentions(given);
		const verdict = await decideToolUse(input.tool_name, toolInput, ctx, { fromSubagent: !!input.agent_id });
		if (verdict.behavior === 'deny') {
			return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.message } };
		}
		const id = toolUseId ?? input.tool_use_id ?? '';
		await deps.tracker.before(id, input.tool_name, toolInput);
		const updatedInput = verdict.updatedInput ?? (toolInput === given ? undefined : toolInput);
		approved.set(id, updatedInput ?? toolInput);
		return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', ...(updatedInput ? { updatedInput } : {}) } };
	};
	/**
	 * The harness has a few checks of its own that a hook's "allow" does not settle (writing to `.vscode`, for
	 * one) and asks its host about them. The bridge has decided by then, so what it allowed is allowed here,
	 * and anything it has not seen is refused: it stays the only place a decision is made. One thing the harness
	 * can tell better: which file a command would write. A protected one stays refused.
	 */
	const canUseTool = async (toolName: string, input: Record<string, unknown>, extra?: { toolUseID?: string; blockedPath?: string; decisionReason?: string }): Promise<Record<string, unknown>> => {
		const settled = approved.get(extra?.toolUseID ?? '');
		const target = extra?.blockedPath ?? /requested permissions to (?:edit|write to) (.+?)(?: which is|, but )/.exec(extra?.decisionReason ?? '')?.[1];
		const refusal = settled && toolName === 'Bash' && target ? protectedTarget(target, ctx) : undefined;
		if (refusal) {
			return { behavior: 'deny', message: refusal };
		}
		return settled
			? { behavior: 'allow', updatedInput: settled }
			: { behavior: 'deny', message: `Stormcoder did not approve this ${toolName} call.` };
	};
	const afterToolUse = (event: 'PostToolUse' | 'PostToolUseFailure') => async (input: PostToolInput, toolUseId?: string): Promise<Record<string, unknown>> => {
		await deps.tracker.after(toolUseId ?? input.tool_use_id ?? '');
		const feedback = await postHooks(input.tool_name ?? '', asObject(input.tool_input), event === 'PostToolUse' ? input.tool_response : input.error, event === 'PostToolUseFailure', ctx);
		// What the user typed meanwhile goes to the main conversation with the next result. A sub-agent would keep it to itself.
		const typed = input.agent_id ? [] : turn.steering?.() ?? [];
		const context = [feedback, ...typed.map(text => `The user sent this message while you were working. It is from the user, and it comes before what you were doing:\n${text}`)].filter(Boolean).join('\n\n');
		return context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : {};
	};
	const postToolUse = afterToolUse('PostToolUse');
	const failedToolUse = afterToolUse('PostToolUseFailure');

	const options: Record<string, unknown> = {
		cwd: turn.cwd,
		env: deps.env,
		abortController: deps.abort,
		// Stated, never defaulted: see the function comment.
		// Not the harness's `plan` for a Plan chat: that has the model write its plan to a file, which the bridge refuses.
		permissionMode: 'default',
		canUseTool,
		settingSources: turn.trusted && turn.loadProjectSettings ? ['project'] : [],
		// Only the servers Stormcoder vetted and passed below; never ones the harness would discover itself.
		strictMcpConfig: true,
		...(turn.mcpServers && Object.keys(turn.mcpServers).length ? { mcpServers: turn.mcpServers } : {}),
		// Stormcoder's skills, as a plugin the harness loads like any other. `skills: 'all'` states what the
		// harness would do anyway, so a later default change cannot hide them.
		...(turn.skillsPlugin ? { plugins: [{ type: 'local', path: turn.skillsPlugin, skipMcpDiscovery: true }], skills: 'all' } : {}),
		tools: engineTools(upstream, !!(turn.mcpServers && Object.keys(turn.mcpServers).length), readOnly),
		disallowedTools: upstream === 'anthropic' ? [] : [...ANTHROPIC_ONLY_TOOLS],
		includePartialMessages: true,
		promptSuggestions: false,
		agentProgressSummaries: false,
		systemPrompt: { type: 'preset', preset: 'claude_code', snapshot: true, ...(turn.appendPrompt ? { append: turn.appendPrompt } : {}) },
		settings: {
			...(sandboxSettings(turn.guardrails) ? { sandbox: sandboxSettings(turn.guardrails) } : {}),
			autoMemoryEnabled: false,
			autoDreamEnabled: false,
			promptSuggestionEnabled: false,
			// The harness deletes old conversations; a chat in Stormcoder's list would then no longer continue.
			cleanupPeriodDays: 3650,
			// Has Claude send its reasoning as readable text, for the chat's folded thinking block. Says nothing about whether it thinks.
			showThinkingSummaries: true,
			permissions: { deny: homeSecretRules(undefined, turn.cwd) },
			// The harness signs commits "Co-Authored-By: Claude" and says it was generated by Claude
			// Code; that is untrue when another model wrote the change.
			...(upstream === 'anthropic' ? {} : { includeCoAuthoredBy: false, attribution: false }),
		},
		hooks: {
			// Fail closed: a hook that crashes must block the tool, not wave it through.
			PreToolUse: [{ hooks: [preToolUse], timeout: 3600, onFailure: 'block' }],
			PostToolUse: [{ hooks: [postToolUse] }],
			PostToolUseFailure: [{ hooks: [failedToolUse] }],
		},
		stderr: deps.stderr,
	};
	// Extended thinking is a Claude feature; a translated model has none.
	if (upstream !== 'anthropic') {
		options.thinking = { type: 'disabled' };
	}
	if (turn.resumeId) {
		options.resume = turn.resumeId;
	} else if (turn.title) {
		options.title = turn.title;
	}
	if (turn.maxTurns && turn.maxTurns > 0) {
		options.maxTurns = turn.maxTurns;
	}
	if (turn.cliPath) {
		options.pathToClaudeCodeExecutable = turn.cliPath;
	}
	return options;
}

/** The prompt: a string, or a one-message stream when the user attached images. No `@path` in it is left for the harness to expand. */
export function buildPrompt(turn: Pick<EngineTurn, 'prompt' | 'images' | 'transcriptSeed'> & Partial<Pick<EngineTurn, 'cwd' | 'mode' | 'trusted'>>): string | AsyncIterable<unknown> {
	const note = modeNote({ mode: turn.mode ?? 'agent', trusted: turn.trusted !== false });
	const request = turn.transcriptSeed
		? `Summary of our earlier conversation (it happened before this session started):\n${turn.transcriptSeed}\n\nMy request now:\n${turn.prompt}`
		: turn.prompt;
	const text = `${note ? `<system-reminder>\n${note}\n</system-reminder>\n\n` : ''}${neutralizeMentions(request, turn.cwd ?? process.cwd())}`;
	if (!turn.images?.length) {
		return text;
	}
	const message = {
		type: 'user',
		parent_tool_use_id: null,
		message: {
			role: 'user',
			content: [
				...turn.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mimeType, data: i.data } })),
				{ type: 'text', text },
			],
		},
	};
	return (async function* () { yield message; })();
}

// --- message mapping -----------------------------------------------------------------------------

type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };

/** Text of a tool result's content. */
function resultText(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return (content as Block[]).map(b => (b.type === 'text' ? b.text ?? '' : b.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed'];

/** The checklist a `TodoWrite` call carries. */
export function todosOf(input: unknown): TodoItem[] {
	const list = (input as { todos?: unknown } | undefined)?.todos;
	if (!Array.isArray(list)) {
		return [];
	}
	return list.flatMap((entry): TodoItem[] => {
		const item = entry as { content?: unknown; status?: unknown };
		const status = TODO_STATUSES.find(s => s === item.status);
		return typeof item.content === 'string' && status ? [{ content: item.content, status }] : [];
	});
}

/**
 * Turns the SDK's message stream into UI callbacks. One instance per turn.
 *
 * With partial messages on, a model reply arrives as `stream_event`s (text, as it is written)
 * followed by complete `assistant` messages (one per block). Text is shown from the stream events;
 * tool calls are announced from the assistant messages. A sub-agent's messages carry
 * `parent_tool_use_id`, and its tool calls nest under the call that started it.
 */
export class MessageMapper {
	private stepOpen = false;
	private stepText = '';
	private readonly calls = new Map<string, ToolCall>();
	sessionId: string | undefined;
	costUsd: number | undefined;
	result: EngineResult | undefined;
	/** How many messages the harness has sent. */
	seen = 0;
	/** When the open reasoning block began; 0 when there is none. */
	private thinkingSince = 0;
	/** Text of a reply whose connection broke, kept until its retry arrives and replaces it. */
	private abandoned: string | undefined;
	/** Whether the current run of failed model requests has been reported. */
	private retryNoted = false;

	/**
	 * @param cwd The project folder, so file cards name files the way the rest of the chat does.
	 * @param requestedTools What the harness was asked to offer; a tool it no longer has is logged.
	 */
	constructor(private readonly cb: EngineCallbacks, private readonly cwd?: string, private readonly requestedTools: readonly string[] = []) { }

	/** Handles one message. */
	handle(message: SdkMessage): void {
		this.seen++;
		switch (message.type) {
			case 'system': return this.system(message);
			case 'stream_event': return this.streamEvent(message);
			case 'assistant': return this.assistant(message);
			case 'user': return this.user(message);
			case 'result': return this.finish(message);
			default: return undefined;
		}
	}

	/** Closes a step left open by a stream that ended early. */
	flush(): void {
		if (this.abandoned !== undefined) {
			this.stepText = this.abandoned; // no retry came: what arrived is all there is
			this.abandoned = undefined;
		}
		this.closeStep();
	}

	/** Adds to the open step, opening one first when needed. */
	private write(text: string): void {
		if (!this.stepOpen) {
			this.stepOpen = true;
			this.cb.onStepStart();
		}
		this.stepText += text;
		this.cb.onToken(text);
	}

	/** Ends an open reasoning block with how long it took, the way the built-in agent marks one. */
	private closeThinking(): void {
		if (this.thinkingSince) {
			const took = durationNote(Date.now() - this.thinkingSince);
			this.thinkingSince = 0;
			this.write(took);
			this.write(CLOSE_MARK);
		}
	}

	private closeStep(): void {
		this.closeThinking();
		if (this.stepOpen) {
			this.stepOpen = false;
			this.cb.onStepEnd(this.stepText);
			this.stepText = '';
		}
	}

	private system(message: SdkMessage): void {
		if (message.subtype === 'init' && typeof message.session_id === 'string') {
			this.sessionId = message.session_id;
			this.cb.onSession?.(message.session_id);
			const offered = Array.isArray(message.tools) ? (message.tools as unknown[]).map(name => (name === 'Task' ? 'Agent' : String(name))) : undefined;
			const missing = offered ? this.requestedTools.filter(name => !offered.includes(name)) : [];
			if (missing.length) {
				this.cb.onLog?.(`the harness does not offer: ${missing.join(', ')}`);
			}
			const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers as { name?: unknown; status?: unknown }[] : [];
			if (servers.length) {
				this.cb.onMcpStatus?.(servers.filter(s => typeof s?.name === 'string').map(s => ({ name: String(s.name), status: String(s.status ?? 'unknown') })));
			}
		} else if (message.subtype === 'compact_boundary') {
			this.cb.onNote('Earlier context was compacted to make room.');
		} else if (message.subtype === 'api_retry') {
			// One line for the first failure and one when it goes on, not one per attempt.
			const attempt = Number(message.attempt);
			if (this.retryNoted && attempt !== 5) {
				return;
			}
			this.retryNoted = true;
			const status = message.error_status ? ` (HTTP ${String(message.error_status)})` : '';
			this.cb.onNote(`The model request failed${status}; retrying (attempt ${String(message.attempt)} of ${String(message.max_retries)}).`);
		}
	}

	private streamEvent(message: SdkMessage): void {
		if (message.parent_tool_use_id) {
			return; // a sub-agent's text stays inside its tool card
		}
		const event = message.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } } | undefined;
		if (event?.type === 'message_start') {
			this.retryNoted = false;
			if (this.abandoned !== undefined) {
				// The retry of a reply that broke off: it goes on in the same bubble, and its text replaces the partial one.
				this.abandoned = undefined;
				this.stepText = '';
				return;
			}
			this.closeStep();
			this.stepOpen = true;
			this.stepText = '';
			this.cb.onStepStart();
		} else if (event?.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && event.delta.thinking) {
			if (!this.thinkingSince) {
				this.thinkingSince = Date.now();
				this.write(OPEN_MARK);
			}
			this.write(event.delta.thinking);
		} else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
			this.closeThinking();
			this.write(event.delta.text);
		} else if (event?.type === 'message_stop') {
			if (message.abandoned_blocks && this.stepOpen) {
				this.thinkingSince = 0;
				this.abandoned = this.stepText;
			} else {
				this.closeStep();
			}
		}
	}

	private assistant(message: SdkMessage): void {
		const parent = typeof message.parent_tool_use_id === 'string' ? message.parent_tool_use_id : undefined;
		const reply = message.message as { content?: Block[]; model?: string } | undefined;
		if (reply?.model === '<synthetic>' && (message.error || message.isApiErrorMessage)) {
			return; // the harness reporting a failed request in the form of a reply; the result says it too
		}
		const blocks = reply?.content ?? [];
		if (!parent && (!this.stepOpen || this.abandoned !== undefined)) {
			// Partial messages were not delivered for this reply: show its text whole.
			const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text as string).join('');
			if (text) {
				this.abandoned = undefined;
				this.stepText = '';
				this.write(text);
				this.closeStep();
			}
		}
		for (const block of blocks) {
			if (block.type !== 'tool_use' || !block.id || !block.name) {
				continue;
			}
			const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
			this.closeThinking();
			const call = this.withShortPath(toStormcoderCall(block.id, block.name, input));
			this.calls.set(block.id, call);
			if (block.name === 'TodoWrite' && !parent) {
				this.cb.onTodos?.(todosOf(input));
			}
			this.cb.onToolStart(call, parent);
		}
	}

	/** The harness names files by their full path; the chat, like the built-in agent, by their place in the project. */
	private withShortPath(call: ToolCall): ToolCall {
		const file = call.args.path;
		if (!this.cwd || typeof file !== 'string' || !path.isAbsolute(file)) {
			return call;
		}
		const short = relativeToRoot(this.cwd, file);
		return short.ok ? { ...call, args: { ...call.args, path: short.rel } } : call;
	}

	private user(message: SdkMessage): void {
		const parent = typeof message.parent_tool_use_id === 'string' ? message.parent_tool_use_id : undefined;
		const content = (message.message as { content?: unknown } | undefined)?.content;
		if (!Array.isArray(content)) {
			return;
		}
		for (const block of content as Block[]) {
			if (block.type !== 'tool_result' || !block.tool_use_id) {
				continue;
			}
			const call = this.calls.get(block.tool_use_id) ?? { id: block.tool_use_id, name: 'tool', args: {} };
			this.cb.onToolEnd(call, resultText(block.content), block.is_error === true, parent);
		}
	}

	private finish(message: SdkMessage): void {
		this.closeStep();
		if (typeof message.session_id === 'string') {
			this.sessionId = message.session_id;
		}
		if (typeof message.total_cost_usd === 'number') {
			this.costUsd = message.total_cost_usd;
		}
		const errors = Array.isArray(message.errors) ? (message.errors as unknown[]).map(String).join('; ') : '';
		const text = typeof message.result === 'string' ? message.result : '';
		if (message.startup_failure_reason === 'resume_target_not_found' || /No conversation found with session ID/i.test(errors || text)) {
			// The saved conversation is gone (cleaned up, or the project folder moved). The report carries the dead id,
			// which must not be remembered again; the caller starts the chat's engine conversation afresh.
			this.sessionId = undefined;
			this.result = { reason: 'error', detail: errors || text || 'The saved engine conversation no longer exists.', started: false };
			return;
		}
		let reason: StopReason = 'done';
		let detail: string | undefined;
		if (message.subtype === 'success' && message.is_error !== true) {
			reason = 'done';
		} else if (message.subtype === 'error_max_turns' || message.subtype === 'error_max_budget_usd') {
			reason = 'limit';
			detail = message.subtype === 'error_max_turns' ? 'The engine reached its turn limit before finishing.' : 'The engine reached its spending limit before finishing.';
		} else {
			reason = 'error';
			detail = errors || text || 'The Claude Code engine stopped with an error.';
		}
		this.result = { reason, detail, started: true, sessionId: this.sessionId, costUsd: this.costUsd, ...(reason === 'error' ? { failure: new Error(detail) } : {}) };
	}
}

// --- the engine ----------------------------------------------------------------------------------

/** The part of the gateway an engine uses. */
export type GatewayLike = Pick<AnthropicGateway, 'baseUrl' | 'registerSession'>;

/** What an engine needs from the app. */
export interface ClaudeEngineDeps {
	/** The running gateway, or undefined when it has not been started. Read per turn, so it may start lazily. */
	readonly gateway: () => GatewayLike | undefined;
	/** Loads the SDK (injectable). */
	readonly load: () => Promise<SdkModule>;
	/** The parent environment to filter. Defaults to `process.env`. */
	readonly env?: NodeJS.ProcessEnv;
}

/**
 * The time limit of a turn, which stands still while the user is being asked something: an approval card
 * left open over lunch is not the model working. Overlapping questions count once.
 */
class WorkClock {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private since = 0;
	private waiting = 0;

	/** @param left Milliseconds of work allowed; 0 for no limit. */
	constructor(private left: number, private readonly expire: () => void) {
		this.start();
	}

	private start(): void {
		if (this.left > 0) {
			this.since = Date.now();
			this.timer = setTimeout(this.expire, this.left);
		}
	}

	/** Stops the clock for good. */
	stop(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.left = 0;
	}

	/** Runs `wait` with the clock standing still. */
	async pausedFor<T>(wait: () => Promise<T>): Promise<T> {
		if (this.waiting++ === 0 && this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
			this.left = Math.max(1, this.left - (Date.now() - this.since));
		}
		try {
			return await wait();
		} finally {
			if (--this.waiting === 0) {
				this.start();
			}
		}
	}
}

/** The optional parts of an approver, still bound to it. */
function boundApprover(approver: ToolApprover): Pick<ToolApprover, 'recordWrite' | 'showPage' | 'watchStep' | 'allowedBefore'> {
	return {
		recordWrite: approver.recordWrite ? write => approver.recordWrite!(write) : undefined,
		showPage: approver.showPage ? page => approver.showPage!(page) : undefined,
		watchStep: approver.watchStep ? () => approver.watchStep!() : undefined,
		allowedBefore: approver.allowedBefore ? signature => approver.allowedBefore!(signature) : undefined,
	};
}

/** Runs chat turns through the Claude Code harness. */
export class ClaudeEngine {
	constructor(private readonly deps: ClaudeEngineDeps) { }

	/** Runs one turn to completion. Throws an AbortError when `turn.signal` aborts. */
	async run(turn: EngineTurn, cb: EngineCallbacks): Promise<EngineResult> {
		const sdk = await this.deps.load();
		const gateway = turn.auth === 'gateway' ? this.deps.gateway() : undefined;
		if (turn.auth === 'gateway' && !gateway) {
			throw new Error('The engine gateway is not running.');
		}
		const gatewaySession = gateway ? gateway.registerSession({
			id: turn.sessionId, route: turn.route, onUsage: u => cb.onUsage?.(u), onNotice: text => cb.onNote(text),
		}) : undefined;
		const abort = new AbortController();
		const onAbort = (): void => { abort.abort(); };
		turn.signal.addEventListener('abort', onAbort, { once: true });
		if (turn.signal.aborted) {
			abort.abort();
		}
		let stderr = '';
		const tracker = new FileTracker(turn.cwd, turn.approver);
		const readOnly = turn.mode !== 'agent' || !turn.trusted;
		const withMcp = !!(turn.mcpServers && Object.keys(turn.mcpServers).length);
		const mapper = new MessageMapper(cb, turn.cwd, engineTools(upstreamKind(turn.route.main), withMcp, readOnly));
		let query: SdkQuery | undefined;
		let timedOut = false;
		const expire = (): void => {
			timedOut = true;
			abort.abort();
			void query?.interrupt().catch(() => undefined);
		};
		const clock = new WorkClock(turn.maxRunMs ?? 0, expire);
		const guarded: EngineTurn = {
			...turn,
			approver: {
				...boundApprover(turn.approver),
				confirm: request => clock.pausedFor(() => turn.approver.confirm(request)),
				ask: question => clock.pausedFor(() => turn.approver.ask(question)),
			},
		};
		let neverStarted = false;
		let statusTimer: ReturnType<typeof setTimeout> | undefined;
		const startTimer = setTimeout(() => {
			if (mapper.seen === 0) {
				neverStarted = true;
				abort.abort();
				void query?.interrupt().catch(() => undefined);
			}
		}, turn.startTimeoutMs ?? START_TIMEOUT_MS);
		let mappingFaults = 0;
		const limitResult = (): EngineResult => ({
			reason: 'limit', started: mapper.seen > 0, sessionId: mapper.sessionId, costUsd: mapper.costUsd,
			detail: `The Claude Code engine was stopped after ${Math.round((turn.maxRunMs ?? 0) / 60_000)} minutes (stormcoder.agent.maxRunMinutes). Send "continue" to carry on.`,
		});
		try {
			const env = buildEngineEnv(this.deps.env ?? process.env, turn, gatewaySession && gateway ? { baseUrl: gateway.baseUrl, token: gatewaySession.token } : undefined);
			const options = buildQueryOptions(guarded, { env, abort, tracker, stderr: data => { stderr = (stderr + data).slice(-2_000); }, note: text => cb.onNote(text) });
			query = sdk.query({ prompt: buildPrompt(turn), options });
			if (turn.mcpServers && Object.keys(turn.mcpServers).length) {
				// The start report usually says "pending"; look again once the servers have had time to connect.
				const running = query;
				statusTimer = setTimeout(() => {
					void running.mcpServerStatus?.().then(list => cb.onMcpStatus?.(list), () => undefined);
				}, turn.mcpStatusDelayMs ?? MCP_STATUS_DELAY_MS);
			}
			for await (const message of query) {
				if (mapper.seen === 0) {
					clearTimeout(startTimer);
				}
				try {
					mapper.handle(message);
				} catch (err) {
					// A message the UI mapping tripped on is skipped; it must not end the whole run. The user is told
					// once, so a glitch is not silent.
					if (mappingFaults++ === 0) {
						cb.onNote(`Part of the engine's output could not be displayed (${err instanceof Error ? err.message : String(err)}). The work itself continues.`);
					}
				}
			}
			mapper.flush();
		} catch (err) {
			mapper.flush();
			if (neverStarted && !turn.signal.aborted) {
				return { reason: 'error', detail: `The Claude Code engine did not start within ${Math.round((turn.startTimeoutMs ?? START_TIMEOUT_MS) / 1000)} seconds.`, started: false };
			}
			if (timedOut && !turn.signal.aborted) {
				return limitResult();
			}
			if (turn.signal.aborted || isAbortError(err)) {
				throw new DOMException('Aborted', 'AbortError');
			}
			if (stderr.trim()) {
				cb.onLog?.(`stderr: ${stderr.trim()}`);
			}
			if (mapper.result) {
				// The harness said how the turn ended before its process did; its exit code adds nothing.
				return mapper.result;
			}
			const detail = `${err instanceof Error ? err.message : String(err)}${stderr.trim() ? `\n${stderr.trim()}` : ''}`;
			return { reason: 'error', detail, started: mapper.seen > 0, failure: err instanceof Error ? err : new Error(detail), sessionId: mapper.sessionId, costUsd: mapper.costUsd };
		} finally {
			clearTimeout(startTimer);
			if (statusTimer) { clearTimeout(statusTimer); }
			clock.stop();
			turn.signal.removeEventListener('abort', onAbort);
			gatewaySession?.dispose();
			try { query?.close(); } catch { /* already closed */ }
		}
		if (turn.signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		if (neverStarted) {
			return { reason: 'error', detail: `The Claude Code engine did not start within ${Math.round((turn.startTimeoutMs ?? START_TIMEOUT_MS) / 1000)} seconds.`, started: false };
		}
		if (timedOut) {
			return limitResult();
		}
		return mapper.result ?? { reason: 'error', detail: 'The Claude Code engine ended without a result.', started: mapper.seen > 0, sessionId: mapper.sessionId, costUsd: mapper.costUsd };
	}
}
