/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FileWrite } from '../agent/checkpoint';
import { Guardrails, autoApproves, autoApprovesWrites, checkCommand, checkPath } from '../agent/guardrails';
import { StepWatch, runHooks } from '../agent/hooks';
import { commandCaution, currentBranch } from '../agent/commandCaution';
import { previewText, renderDiff } from '../agent/diffStat';
import { privateFilesUnder, privateRead } from '../agent/protectedReads';
import { ApprovalRequest, AskOption, MAX_ASK_OPTIONS, ToolApprover, privateReadRequest, runsWithoutCard, commandSignature, isPrivateHost, linkEscape, normalizeToolCall } from '../agent/tools';
import { ToolCall } from '../providers/types';
import { ANTHROPIC_ONLY_TOOLS, UpstreamKind } from './capabilities';

/**
 * The enforcement point between the Claude Code harness and the machine.
 *
 * The harness runs its own tools, so Stormcoder cannot wrap them the way it wraps its own. Instead
 * every call passes through here first (from a `PreToolUse` hook) and is mapped to the equivalent
 * Stormcoder tool, so the same hard guardrails, protected paths, workspace confinement, trust rule
 * and approval policy (with the remote approval floor already applied to `guardrails`) decide it.
 *
 * Anything the bridge does not recognise is denied: an allow-list, not a deny-list, because the
 * harness gains tools with every release.
 */

/** The bridge's answer for one tool call. */
export type ToolVerdict =
	| { readonly behavior: 'allow'; /** A replacement for the tool's input (a clamped timeout, say). */ readonly updatedInput?: Record<string, unknown> }
	| { readonly behavior: 'deny'; readonly message: string };

/** Facts about one call that are not in its input. */
export interface CallMeta {
	/** The call was made from inside a sub-agent (the harness reports an `agent_id`). */
	readonly fromSubagent?: boolean;
}

/** What the bridge needs to know about the run it is guarding. */
export interface BridgeContext {
	/** The run's resolved guardrails (approval policy and remote floor already applied). */
	readonly guardrails: Guardrails;
	/** Asks the user. Its `recordWrite` feeds Undo. */
	readonly approver: ToolApprover;
	/** The workspace folder (a file-system path), if one is open. */
	readonly root: string | undefined;
	/** Whether the folder is trusted: untrusted folders are read-only. */
	readonly trusted: boolean;
	/** Ask and Plan runs may read but never write or run commands. */
	readonly readOnly: boolean;
	/** Which kind of model serves the run; hosted-tool support depends on it. */
	readonly upstream: UpstreamKind;
	/** Cancels a running user hook when the run is stopped. */
	readonly signal?: AbortSignal;
	/** Where a hook's warning goes (a note in the chat). */
	readonly note?: (text: string) => void;
	/** Per-run counters, so limits such as the sub-agent cap hold across the run's many calls. */
	readonly state?: { subagents: number };
}

/** Tools that touch nothing outside the harness's own bookkeeping. */
const HARNESS_ONLY_TOOLS = new Set([
	'TodoWrite', 'ExitPlanMode', 'EnterPlanMode', 'ToolSearch', 'WaitForMcpServers', 'Skill',
	'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
]);

/** The harness's Bash timeout when a call names none (milliseconds). */
const DEFAULT_BASH_TIMEOUT_MS = 120_000;

/** Read tools that take a path. */
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

/** Tools that change files. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** A string argument, or ''. */
function str(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** The path a file tool names, whichever of the harness's argument names it used. */
function pathOf(input: Record<string, unknown>): string {
	return str(input.file_path) || str(input.notebook_path) || str(input.path);
}

/**
 * Turns a path the harness supplied (absolute, or relative to the workspace) into a
 * workspace-relative one, or an error when it points outside the folder.
 */
export function relativeToRoot(root: string, raw: string): { readonly ok: true; readonly rel: string } | { readonly ok: false; readonly error: string } {
	const resolved = path.resolve(root, raw);
	const rel = path.relative(root, resolved);
	// `..cache` is a folder name; only `..` itself, or `..` followed by a separator, leaves the folder.
	if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		return { ok: false, error: `Path "${raw}" is outside the workspace folder and was blocked.` };
	}
	return { ok: true, rel: (rel || '.').split(path.sep).join('/') };
}

/**
 * Whether a glob names somewhere outside the workspace: absolute, home-relative, or containing a `..`
 * step anywhere (also inside braces, as in `{../x,y}`). A `Glob` or `Grep` is judged by its pattern as
 * well as its `path`, because either can reach out.
 */
export function patternEscapes(pattern: string): boolean {
	// Absolute, home-relative or drive-lettered, at the start or at the start of any alternative: `{/etc/*,x}`,
	// `!/etc/x`, `@(~/a|b)`. And a `..` step anywhere, including inside braces.
	return /(^|[{,!(|@])\s*([\\/~]|[A-Za-z]:)/.test(pattern) || /(^|[\\/{,(|])\.\.([\\/},)|]|$)/.test(pattern);
}

function deny(message: string): ToolVerdict {
	return { behavior: 'deny', message };
}

/** The user's refusal, with their reason when they gave one. */
function refused(action: string, feedback?: string): ToolVerdict {
	return deny(`The user declined this ${action}.${feedback ? ` They said: ${feedback}` : ''}`);
}

/** Asks and returns a verdict. */
async function ask(approver: ToolApprover, request: ApprovalRequest, action: string): Promise<ToolVerdict> {
	const { approved, feedback } = await approver.confirm(request);
	return approved ? { behavior: 'allow' } : refused(action, feedback);
}

/** Why a command may not write the file the harness says it would, or undefined when it may. Files outside the project are the command check's business. */
export function protectedTarget(file: string, ctx: BridgeContext): string | undefined {
	const rel = ctx.root ? relativeToRoot(ctx.root, file) : undefined;
	if (!ctx.root || !rel?.ok) {
		return undefined;
	}
	const check = checkPath(vscode.Uri.file(ctx.root), rel.rel, true, ctx.guardrails);
	return check.ok ? undefined : check.reason ?? 'Path blocked.';
}

/**
 * Decides one tool call.
 *
 * `toolName` and `input` are exactly what the harness is about to run. Never throws: an internal
 * failure is a denial, so a bug here can only block work, never skip a check.
 */
export async function decideToolUse(toolName: string, input: Record<string, unknown>, ctx: BridgeContext, meta: CallMeta = {}): Promise<ToolVerdict> {
	try {
		// The user's own PreToolUse hooks come first, as in the built-in loop: one that objects ends the
		// call before anything is asked or run.
		const vetoed = await preHooks(toolName, input, ctx);
		if (vetoed) {
			return deny(vetoed);
		}
		return await decide(toolName, input, ctx, meta);
	} catch (err) {
		return deny(`Stormcoder could not check "${toolName}" (${err instanceof Error ? err.message : String(err)}), so it was blocked.`);
	}
}

/** The run's own step watch, bound to its approver. */
function watchOf(ctx: BridgeContext): StepWatch | undefined {
	return ctx.approver.watchStep ? () => ctx.approver.watchStep!() : undefined;
}

/** Runs `stormcoder.hooks` PreToolUse for a call; a string means a hook vetoed it. */
async function preHooks(toolName: string, input: Record<string, unknown>, ctx: BridgeContext): Promise<string | undefined> {
	const hooks = ctx.guardrails.hooks;
	if (!hooks?.length || !ctx.root) {
		return undefined;
	}
	const call = toStormcoderCall('hook', toolName, input);
	const out = await runHooks(hooks, 'PreToolUse', { tool: call.name, args: call.args }, ctx.root, ctx.signal, watchOf(ctx));
	out.warnings.forEach(w => ctx.note?.(w));
	return out.feedback === undefined ? undefined : `Blocked by a PreToolUse hook — do not retry unchanged. ${out.feedback}`;
}

/**
 * Runs `stormcoder.hooks` PostToolUse after a call; whatever feedback they give is for the model.
 * Never throws: a broken hook must not break the run.
 */
export async function postHooks(toolName: string, input: Record<string, unknown>, response: unknown, isError: boolean, ctx: BridgeContext): Promise<string | undefined> {
	try {
		const hooks = ctx.guardrails.hooks;
		if (!hooks?.length || !ctx.root) {
			return undefined;
		}
		const call = toStormcoderCall('hook', toolName, input);
		const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
		const out = await runHooks(hooks, 'PostToolUse', { tool: call.name, args: call.args, result: text.slice(0, 4_000), isError }, ctx.root, ctx.signal, watchOf(ctx));
		out.warnings.forEach(w => ctx.note?.(w));
		return out.feedback === undefined ? undefined : `[PostToolUse hook]\n${out.feedback}`;
	} catch {
		return undefined;
	}
}

async function decide(toolName: string, input: Record<string, unknown>, ctx: BridgeContext, meta: CallMeta): Promise<ToolVerdict> {
	const g = ctx.guardrails;
	if (toolName === 'ExitPlanMode' && ctx.readOnly) {
		// In a read-only chat the plan is the reply itself; "exiting" plan mode would invite writes.
		return deny('Write your plan as your final reply instead. The user starts the work in Agent mode.');
	}
	if (toolName === 'Agent' || toolName === 'Task') {
		if (meta.fromSubagent && g.maxSubagentDepth <= 1) {
			return deny('Sub-agents may not start further sub-agents here (stormcoder.agent.maxSubagentDepth). Do the work yourself or report back.');
		}
		const state = ctx.state;
		if (state && state.subagents >= g.maxSubagents) {
			return deny(`This run has already started ${g.maxSubagents} sub-agents, the limit (stormcoder.agent.maxSubagents). Continue without starting more.`);
		}
		if (state) {
			state.subagents++;
		}
		// In the background its card would end at once with a note meant for the model, and its report would never show.
		return input.run_in_background === true ? { behavior: 'allow', updatedInput: { ...input, run_in_background: false } } : { behavior: 'allow' };
	}
	if (toolName === 'AskUserQuestion') {
		return meta.fromSubagent ? deny('Only the main conversation can ask the user. Report the question back instead.') : askUser(input, ctx.approver);
	}
	if (HARNESS_ONLY_TOOLS.has(toolName)) {
		return { behavior: 'allow' };
	}

	if (toolName === 'WebSearch') {
		return ANTHROPIC_ONLY_TOOLS.includes(toolName) && ctx.upstream !== 'anthropic'
			? deny('Web search only works with Claude models on the Anthropic API. Use WebFetch on a known page, or pick a Claude model.')
			: { behavior: 'allow' };
	}

	if (toolName === 'WebFetch') {
		let url: URL;
		try {
			url = new URL(str(input.url));
		} catch {
			return deny('WebFetch needs a valid URL.');
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return deny(`WebFetch only fetches http and https addresses, not ${url.protocol}`);
		}
		const privateHost = isPrivateHost(url.hostname);
		if (!privateHost && autoApproves(g)) {
			return { behavior: 'allow' };
		}
		return ask(ctx.approver, {
			kind: 'command',
			signature: privateHost ? `fetch_url_private:${url.host}` : `fetch_url:${url.host}`,
			title: privateHost ? 'Fetch a local or private-network URL?' : 'Fetch a URL?',
			detail: privateHost
				? `${url.host} is a loopback, link-local or private-network address (it may expose local services or cloud metadata).`
				: `The agent wants to read ${url.host} over the network.`,
			preview: url.toString(),
			previewLanguage: 'text',
		}, 'fetch');
	}

	if (toolName.startsWith('mcp__')) {
		return decideMcp(toolName, input, ctx);
	}

	if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName) && toolName !== 'Bash') {
		return deny(`The tool "${toolName}" is not available in Stormcoder's Claude Code engine.`);
	}

	const root = ctx.root;
	if (!root) {
		return deny('No workspace folder is open; file and command tools are unavailable.');
	}
	const rootUri = vscode.Uri.file(root);

	if (READ_TOOLS.has(toolName)) {
		for (const field of toolName === 'Glob' ? ['pattern'] : toolName === 'Grep' ? ['glob'] : []) {
			const pattern = str(input[field]);
			if (pattern && patternEscapes(pattern)) {
				return deny(`The pattern "${pattern}" reaches outside the workspace folder and was blocked.`);
			}
		}
		// Glob and Grep default to the working directory, which is the workspace.
		const rel = relativeToRoot(root, pathOf(input) || '.');
		if (!rel.ok) {
			return deny(rel.error);
		}
		const check = checkPath(rootUri, rel.rel, false, g);
		return check.ok ? decidePrivateRead(toolName, input, rel.rel, root, ctx) : deny(check.reason ?? 'Path blocked.');
	}

	// Everything left changes something.
	if (!ctx.trusted) {
		return deny(`This workspace is not trusted, so the agent can't ${toolName === 'Bash' ? 'run commands' : 'write files'}. Trust the folder, then retry.`);
	}
	if (ctx.readOnly) {
		return deny(`This chat is read-only (Ask or Plan), so ${toolName === 'Bash' ? 'commands' : 'file changes'} are not allowed. Switch to Agent mode to make changes.`);
	}

	if (toolName === 'Bash') {
		const command = str(input.command);
		if (!command.trim()) {
			return deny('An empty command was supplied.');
		}
		if (input.run_in_background === true) {
			return deny('Background commands are not available in this engine yet. Run the command in the foreground.');
		}
		if (input.dangerouslyDisableSandbox === true && g.sandbox && g.sandbox !== 'off') {
			return deny('Running outside the sandbox is not allowed: stormcoder.agent.sandbox is on.');
		}
		const guard = checkCommand(command, g);
		if (!guard.ok) {
			return deny(guard.reason ?? 'Command blocked.');
		}
		// The harness's own timeout may be longer than the one the user set for commands.
		const requested = typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : DEFAULT_BASH_TIMEOUT_MS;
		const updatedInput = requested > g.commandTimeoutMs ? { ...input, timeout: g.commandTimeoutMs } : undefined;
		const caution = commandCaution(command, g, { branch: () => currentBranch(root) });
		// The harness runs commands through a POSIX shell on every system.
		if (!caution?.always && (autoApproves(g) || (!caution && await runsWithoutCard(command, g, root, [root], 'posix')))) {
			return { behavior: 'allow', updatedInput };
		}
		const answer = await ask(ctx.approver, {
			kind: 'command',
			signature: `${commandSignature(command)}@${root}`,
			title: 'Run a command?',
			detail: `${caution ? `Take care: ${caution.text.charAt(0).toLowerCase()}${caution.text.slice(1)}\n` : ''}In ${root} (timeout ${Math.round(Math.min(requested, g.commandTimeoutMs) / 1000)}s).`,
			preview: command,
			previewLanguage: 'shell',
			...(caution ? {} : { saveable: { command: command.trim(), dir: '' } }),
		}, 'command');
		return answer.behavior === 'allow' ? { behavior: 'allow', updatedInput } : answer;
	}

	// Write, Edit, MultiEdit, NotebookEdit.
	const raw = pathOf(input);
	if (!raw) {
		return deny('An empty path was supplied.');
	}
	const rel = relativeToRoot(root, raw);
	if (!rel.ok) {
		return deny(rel.error);
	}
	const check = checkPath(rootUri, rel.rel, true, g);
	if (!check.ok) {
		return deny(check.reason ?? 'Path blocked.');
	}
	// The name is fine; where it leads may not be (a link to `.env`, or to a folder outside the project).
	const escape = await linkEscape({ uri: vscode.Uri.file(path.resolve(root, rel.rel)), root: rootUri, relative: rel.rel, display: rel.rel }, g);
	if (escape) {
		return deny(escape);
	}
	if (autoApprovesWrites(g)) {
		return { behavior: 'allow' };
	}
	const existing = await readBytes(path.resolve(root, rel.rel));
	return ask(ctx.approver, {
		kind: 'write',
		signature: `write_file:${rel.rel}`,
		title: existing === undefined ? `Create ${rel.rel}?` : `Change ${rel.rel}?`,
		detail: describeWrite(toolName, input),
		preview: previewWrite(toolName, input),
		previewLanguage: toolName === 'Write' ? '' : 'diff',
	}, 'change');
}

/**
 * Puts the harness's questions to the user, one card each, and hands the answers back in the call's own
 * input, which is where the harness looks for them.
 */
async function askUser(input: Record<string, unknown>, approver: ToolApprover): Promise<ToolVerdict> {
	const questions = (Array.isArray(input.questions) ? input.questions : []) as Record<string, unknown>[];
	const answers: Record<string, string> = {};
	for (const entry of questions) {
		const question = str(entry?.question).trim();
		const offered = (Array.isArray(entry?.options) ? entry.options as Record<string, unknown>[] : [])
			.map((option): AskOption => ({ label: str(option?.label).trim(), description: str(option?.description).trim() || undefined }))
			.filter(option => option.label);
		if (!question) {
			continue;
		}
		const surplus = offered.slice(MAX_ASK_OPTIONS).map(option => option.label);
		const answer = (await approver.ask({
			question,
			options: offered.slice(0, MAX_ASK_OPTIONS),
			multiSelect: entry.multiSelect === true,
			detail: surplus.length ? `Also offered, type to choose: ${surplus.join(' · ')}` : undefined,
		})).trim();
		if (!answer) {
			return deny('The user dismissed the question without answering. Proceed with the most reasonable option and say which you chose.');
		}
		answers[str(entry.question)] = answer;
	}
	return Object.keys(answers).length ? { behavior: 'allow', updatedInput: { ...input, answers } } : deny('The call holds no question.');
}

/**
 * A tool of an MCP server the harness connected. The same rules as the built-in loop's MCP tools:
 * only in a trusted folder and an Agent chat (an unannotated tool may change anything, and the
 * harness does not tell us which are read-only), and each call is asked about unless the approval
 * policy is "yolo". The server list itself was vetted and consented to before the run started.
 */
async function decideMcp(toolName: string, input: Record<string, unknown>, ctx: BridgeContext): Promise<ToolVerdict> {
	if (!ctx.trusted) {
		return deny('This workspace is not trusted, so MCP tools are unavailable. Trust the folder, then retry.');
	}
	if (ctx.readOnly) {
		return deny('This chat is read-only (Ask or Plan), so MCP tools are not allowed. Switch to Agent mode to use them.');
	}
	if (autoApproves(ctx.guardrails)) {
		return { behavior: 'allow' };
	}
	let preview = '';
	try {
		preview = (JSON.stringify(input) ?? '').slice(0, 800);
	} catch {
		preview = '';
	}
	return ask(ctx.approver, {
		kind: 'mcp',
		signature: toolName,
		title: `Run the MCP tool "${toolName}"?`,
		detail: 'Provided by a connected MCP server.',
		preview,
		previewLanguage: 'json',
	}, 'MCP tool call');
}

/**
 * Reading private files (`.env`, keys) asks once per file and chat, as in the built-in loop. A search
 * that shows lines is asked about when there are such files where it looks: what it prints cannot be
 * held back afterwards.
 */
async function decidePrivateRead(toolName: string, input: Record<string, unknown>, rel: string, root: string, ctx: BridgeContext): Promise<ToolVerdict> {
	if (autoApproves(ctx.guardrails) || toolName === 'Glob' || toolName === 'LS' || (toolName === 'Grep' && input.output_mode !== 'content')) {
		return { behavior: 'allow' };
	}
	const { protectedPaths } = ctx.guardrails;
	const at = path.resolve(root, rel);
	const isFile = await fs.promises.stat(at).then(info => info.isFile(), () => undefined);
	if (isFile === undefined) {
		return { behavior: 'allow' }; // not there: the tool says so itself
	}
	const found = isFile ? [await privateRead(root, rel, protectedPaths)].filter(f => f !== undefined) : toolName === 'Grep' ? await privateFilesUnder(root, at, protectedPaths) : [];
	for (const file of found) {
		const answer = await ask(ctx.approver, privateReadRequest(file, isFile ? rel : file), 'read');
		if (answer.behavior === 'deny') {
			return isFile ? answer : deny(`${answer.message} The search would show lines of ${file}; search a narrower path, or use output_mode "files_with_matches".`);
		}
	}
	return { behavior: 'allow' };
}

/** One line saying what a write will do. */
function describeWrite(toolName: string, input: Record<string, unknown>): string {
	if (toolName === 'Write') {
		return `${str(input.content).split('\n').length} line(s).`;
	}
	if (toolName === 'MultiEdit') {
		const edits = Array.isArray(input.edits) ? input.edits.length : 0;
		return `${edits} edit(s).`;
	}
	return 'Edit.';
}

/** The text the approval card shows for a write: the new content, or the replaced and replacement text. */
function previewWrite(toolName: string, input: Record<string, unknown>): string {
	const clip = previewText;
	if (toolName === 'Write') {
		return clip(str(input.content));
	}
	const edits = toolName === 'MultiEdit' && Array.isArray(input.edits) ? input.edits as Record<string, unknown>[] : [input];
	return edits.map(e => renderDiff(str(e.old_string), str(e.new_string)).replace(/^@@.*\n/, edits.length > 1 ? '@@ edit @@\n' : '')).join('\n');
}

/** A file's contents, or undefined when it does not exist or cannot be read. */
async function readBytes(file: string): Promise<Buffer | undefined> {
	try {
		return await fs.promises.readFile(file);
	} catch {
		return undefined;
	}
}

/** Whether text decoded from these bytes gives them back: false for UTF-16, Windows-1252 and binary files. */
function isUtf8(bytes: Buffer): boolean {
	return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/**
 * The Stormcoder form of a harness tool call, for the transcript and for Undo bookkeeping. Names
 * and arguments are converted by the same normalizer the built-in loop uses.
 */
export function toStormcoderCall(id: string, name: string, input: Record<string, unknown>): ToolCall {
	if (name === 'MultiEdit') {
		const edits = Array.isArray(input.edits) ? input.edits as Record<string, unknown>[] : [];
		return normalizeToolCall({
			id, name: 'edit_file',
			args: { path: pathOf(input), edits: edits.map(e => ({ oldText: str(e.old_string), newText: str(e.new_string), replaceAll: e.replace_all === true })) },
		});
	}
	if (name === 'TodoWrite') {
		return { id, name: 'update_todos', args: input };
	}
	if (name === 'AskUserQuestion') {
		const questions = Array.isArray(input.questions) ? input.questions as Record<string, unknown>[] : [];
		return { id, name: 'ask_user', args: { ...input, question: questions.map(q => str(q?.question)).filter(Boolean).join(' · ') } };
	}
	if (name === 'Agent' || name === 'Task') {
		return { id, name: 'spawn_subagent', args: { ...input, goal: str(input.description) || str(input.prompt) } };
	}
	return normalizeToolCall({ id, name, args: input });
}

/**
 * Records what each file looked like before and after the harness changed it, so Undo works the same
 * in both engines. `before` is called from `PreToolUse` (after approval), `after` from `PostToolUse`.
 * Only the file tools are tracked, exactly like the built-in loop; what a shell command changed is
 * outside what can be captured.
 */
export class FileTracker {
	private readonly pending = new Map<string, { abs: string; rel: string; before: Buffer | undefined }>();
	/** Commands under way; one may reformat a file the run wrote before. See `ToolApprover.watchStep`. */
	private readonly steps = new Map<string, () => Promise<void>>();

	constructor(private readonly root: string | undefined, private readonly approver: ToolApprover) { }

	/** Captures the file's current contents for a write tool call. */
	async before(toolUseId: string, toolName: string, input: Record<string, unknown>): Promise<void> {
		if (toolName === 'Bash') {
			const done = await this.approver.watchStep?.().catch(() => undefined);
			if (done) {
				this.steps.set(toolUseId, done);
			}
			return;
		}
		if (!this.root || !WRITE_TOOLS.has(toolName)) {
			return;
		}
		const rel = relativeToRoot(this.root, pathOf(input));
		if (!rel.ok) {
			return;
		}
		const abs = path.resolve(this.root, rel.rel);
		this.pending.set(toolUseId, { abs, rel: rel.rel, before: await readBytes(abs) });
	}

	/** Records the write once the tool has run. A failed call that changed nothing records nothing. */
	async after(toolUseId: string): Promise<void> {
		const step = this.steps.get(toolUseId);
		if (step) {
			this.steps.delete(toolUseId);
			await step().catch(() => undefined);
			return;
		}
		const entry = this.pending.get(toolUseId);
		this.pending.delete(toolUseId);
		if (!entry) {
			return;
		}
		const after = await readBytes(entry.abs);
		if (after === undefined || (entry.before && after.equals(entry.before))) {
			return;
		}
		const { before } = entry;
		const write: FileWrite = {
			uri: vscode.Uri.file(entry.abs), path: entry.rel, before: before?.toString('utf8'), after: after.toString('utf8'),
			// The harness edits files in any encoding. Where text would lose something, Undo works from the bytes.
			...(before && !isUtf8(before) ? { beforeBytes: before } : {}),
			...(!isUtf8(after) ? { afterBytes: after } : {}),
		};
		this.approver.recordWrite?.(write);
	}

	/** Forgets a call whose tool failed. */
	discard(toolUseId: string): void {
		this.pending.delete(toolUseId);
	}
}
