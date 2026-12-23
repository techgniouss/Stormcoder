/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { HookSpec, loadHooks } from './hooks';
import { SandboxMode, parseSandboxMode } from './sandbox';
import { SimpleCommand, fromDir, gitSubcommandAt, simpleCommands, splitCommand, trimClosing } from './commandText';

/**
 * When the agent stops for permission, laxest last:
 * - `always` — every write and every command is confirmed.
 * - `auto-edits` — file edits inside the workspace go through; commands are confirmed.
 * - `yolo` — next to nothing is confirmed; the hard guardrails below still apply. They confine the
 *   file tools to the workspace, not commands: those can reach the whole computer unless the sandbox is on.
 *
 * Read-only tools have never prompted under any policy, which is what retired the former
 * fourth rung `auto-readonly`: it was indistinguishable from `always` in behaviour while
 * its label implied that `always` prompted for reads.
 */
export type ApprovalPolicy = 'always' | 'auto-edits' | 'yolo';

/**
 * The shipped policy, used for an unset or unrecognized setting.
 *
 * `auto-edits`: file edits inside the workspace flow, while commands (which can do anything a
 * deny-list of regular expressions did not think of) are confirmed once and can then be
 * allowed for the run. `yolo` is one setting away for anyone who wants no cards at all.
 * Nothing here is unguarded: the deny-list, the protected paths,
 * workspace-root confinement and the untrusted-workspace block are all enforced in code
 * regardless of policy, and the agent still has `ask_user` for decisions that are genuinely
 * the user's. Tighten it with `stormcoder.guardrails.approval`.
 */
export const DEFAULT_APPROVAL: ApprovalPolicy = 'auto-edits';

/** Every policy the setting and the webview picker accept, strictest first. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['always', 'auto-edits', 'yolo'];

/**
 * Where a run was initiated from — the desktop webview sitting next to the machine's owner,
 * or a remote client (a paired phone, today the only "not webview" sink; see
 * `chatViewProvider.ts`'s classification at the send call sites). This is a run-level
 * property, decided once at send time, not re-derived per approval check: re-evaluating it
 * per tool call would let a mid-run settings change retroactively loosen a run that is
 * already in flight.
 */
export type RunOrigin = 'local' | 'remote';

/**
 * Strictness rank for {@link ApprovalPolicy}, lowest index strictest. `always` prompts for
 * everything; `yolo` prompts for nothing. Kept as an explicit array (looked up by
 * `indexOf`) rather than compared as strings, since neither the enum's declaration order
 * nor alphabetical order happens to match strictness.
 */
const APPROVAL_STRICTNESS: readonly ApprovalPolicy[] = ['always', 'auto-edits', 'yolo'];

/**
 * Resolves the approval policy a run actually executes under: for a `local` (webview)
 * origin this is always exactly `configured` — the desktop user's own setting, unchanged,
 * because a local run must never regress. For a `remote` origin, the stricter of
 * `configured` and `floor` wins, so a remotely-initiated run can never end up looser than
 * `stormcoder.remote.approvalFloor` even when the desktop's own `guardrails.approval` is
 * `yolo` — see this file's header on why `yolo` is defensible only when the person who can
 * see and veto every action is the one who triggered it.
 */
export function applyApprovalFloor(configured: ApprovalPolicy, origin: RunOrigin, floor: ApprovalPolicy): ApprovalPolicy {
	if (origin === 'local') {
		return configured;
	}
	return APPROVAL_STRICTNESS.indexOf(configured) <= APPROVAL_STRICTNESS.indexOf(floor) ? configured : floor;
}

/**
 * The approval policy of a run that is going on, read again for every call.
 *
 * Turning it stricter counts at once: someone who switches to Always Ask because a run does
 * something alarming means this run. Turning it looser counts only when the user at the desktop
 * does it in the picker, so nothing else that changes the setting can loosen a run in flight, and a
 * run from a phone never gets past its floor.
 */
export class LiveApproval {
	private policy: ApprovalPolicy;
	private count = 0;

	constructor(configured: ApprovalPolicy, private readonly origin: RunOrigin, private readonly floor: ApprovalPolicy) {
		this.policy = applyApprovalFloor(configured, origin, floor);
	}

	get current(): ApprovalPolicy {
		return this.policy;
	}

	/** How often it was tightened. What the user allowed "for this run" before that no longer counts. */
	get tightened(): number {
		return this.count;
	}

	change(configured: ApprovalPolicy, byDesktopUser: boolean): void {
		const next = applyApprovalFloor(configured, this.origin, this.floor);
		const stricter = APPROVAL_STRICTNESS.indexOf(next) < APPROVAL_STRICTNESS.indexOf(this.policy);
		if (stricter) {
			this.count++;
		}
		if (stricter || byDesktopUser) {
			this.policy = next;
		}
	}
}

/**
 * Reads a stored policy. A value written by an older build (`auto-readonly`) resolves to
 * the rung that matches how it actually behaved, rather than falling through to the
 * default and quietly *loosening* a setting the user chose to tighten.
 */
export function parseApprovalPolicy(raw: string | undefined): ApprovalPolicy {
	const value = (raw ?? '').trim();
	if ((APPROVAL_POLICIES as readonly string[]).includes(value)) {
		return value as ApprovalPolicy;
	}
	return value === 'auto-readonly' ? 'always' : DEFAULT_APPROVAL;
}

/** Hard, code-enforced limits on what the agent's tools may do (vs. soft "rules"). */
export interface Guardrails {
	readonly approval: ApprovalPolicy;
	readonly deniedCommands: RegExp[];
	readonly allowedCommands: RegExp[];
	readonly protectedPaths: string[];
	/** Extra write-protected path patterns (matched against the whole relative path), added for some runs, e.g. ones started from a paired phone. */
	readonly protectedRegex?: readonly RegExp[];
	readonly commandTimeoutMs: number;
	readonly maxSubagents: number;
	readonly maxSubagentDepth: number;
	readonly parallelResearch: boolean;
	/**
	 * Maximum `send_agent_message` calls a single top-level run may make. Purely a bound on
	 * a runaway back-and-forth between two tabs — each side's own cap is enough to stop that,
	 * so unlike `maxSubagents` this is never shared across a tree of runs (the tool is never
	 * even offered below depth 0 — see `AgentOptions.a2a`'s doc). Small by default: a real
	 * "debate this" or "review that" exchange is a handful of messages, not a conversation.
	 */
	readonly maxAgentMessages: number;
	/**
	 * Whether consecutive read-only tool calls in one step run concurrently. The four read
	 * tools take no approval and change nothing, so the only thing serializing them bought
	 * was latency — a model that batched four reads (as the agent doctrine tells it to)
	 * waited for all four round trips end to end. Kept as a setting so a workspace on a
	 * pathologically slow filesystem can turn it off.
	 */
	readonly parallelReads: boolean;
	/** Shell `run_command` executes through; empty means the platform default. */
	readonly shell: string;
	/**
	 * Under `auto-edits`, run commands that only look at the project without a card (see
	 * `readOnlyCommands.ts`). Set for runs started at the desktop; a phone's runs ask about every command.
	 */
	readonly readOnlyCommands?: boolean;
	/** `stormcoder.hooks`: commands run before and after tool calls. Absent means none. */
	readonly hooks?: readonly HookSpec[];
	/** `stormcoder.agent.sandbox`: run commands inside an OS sandbox. Absent means off. */
	readonly sandbox?: SandboxMode;
	/** `stormcoder.agent.sandboxWritablePaths`: extra folders a sandboxed command may write. */
	readonly sandboxWritablePaths?: readonly string[];
}

/**
 * Fallbacks for the two hard guardrail lists, equal to the manifest defaults
 * (`test-guardrail-defaults` pins that). They exist so that a host which cannot supply the
 * contribution — and so returns `undefined` — fails closed: an empty list here would silently
 * switch the denied-command and protected-path checks off.
 */
export const DEFAULT_DENIED_COMMANDS: readonly string[] = [
	'rm\\s+-[a-z]*r[a-z]*f|rm\\s+-[a-z]*f[a-z]*r',
	':\\(\\)\\s*\\{\\s*:\\s*\\|\\s*:',
	'\\bmkfs\\b',
	'\\bdd\\s+if=',
	'\\bsudo\\b',
	'git\\s+push\\s+.*(--force|-f)\\b',
	'\\b(curl|wget)\\b[^|]*\\|\\s*(sudo\\s+)?(ba)?sh',
	'>\\s*/dev/sd[a-z]',
	'\\b(shutdown|reboot|halt|poweroff)\\b',
	'chmod\\s+-R\\s+777\\s+/',
	'\\b(rmdir|rd)\\s+(/[a-z]\\s+)*/s\\b',
	'\\bRemove-Item\\b[^|;]*-Recurse[^|;]*-Force|\\bRemove-Item\\b[^|;]*-Force[^|;]*-Recurse',
	'\\bformat\\s+[a-z]:',
	'\\bdel\\s+(/[a-z]\\s+)*/s\\b',
	'rm\\s+-[a-z]*r[a-z]*\\s+(\\S+\\s+)*-[a-z]*f|rm\\s+-[a-z]*f[a-z]*\\s+(\\S+\\s+)*-[a-z]*r|rm\\s+.*--(recursive|force)\\b.*--(force|recursive)\\b',
	'rm\\s+(\\S+\\s+)*(-[a-z]*r[a-z]*|--recursive)\\s+(\\S+\\s+)*(-[a-z]*f[a-z]*|--force)\\b|rm\\s+(\\S+\\s+)*(-[a-z]*f[a-z]*|--force)\\s+(\\S+\\s+)*(-[a-z]*r[a-z]*|--recursive)\\b',
	'\\bgit\\b[^;&|\\n]*\\bpush\\b[^;&|\\n]*(\\s--(force|delete|mirror)\\b|\\s-[a-z]*[fd][a-z]*\\b|\\s\\+\\S|\\s:[^\\s:])',
	'(^|[\\s;&|(])(su|doas|pkexec)\\s+(\\S+\\s+)*?-c\\b|\\b(doas|pkexec)\\b',
	'\\bfind\\b[^;&|\\n]*(\\s-delete\\b|-exec(dir)?\\s+rm\\b)',
	'<\\(\\s*(curl|wget)\\b|\\b(eval|source|(ba|z|da)?sh\\s+-c)\\s+["\\\']?\\$\\(\\s*(curl|wget)\\b',
	'\\bgit\\b[^;&|\\n]*\\breset\\b[^;&|\\n]*--hard\\b',
	'\\bgit\\b[^;&|\\n]*\\bclean\\b[^;&|\\n]*\\s-[a-z]*f',
	'\\bgit\\b[^;&|\\n]*\\b(checkout|restore)\\b[^;&|\\n]*(\\s--\\s+\\.|\\s\\.\\s*($|[;&|]))',
	'\\bgit\\b[^;&|\\n]*\\bstash\\b[^;&|\\n]*\\b(drop|clear)\\b',
	'\\b(python[0-9.]*|node|nodejs|perl|ruby|php|deno|bun)\\b[^&|\\n]*(rmtree|rmSync|rmdirSync|rm_rf|remove_tree|unlinkSync|shutil\\.rm|rm\\s+-[a-z]*r)',
	'\\b(npm|yarn|pnpm|cargo|twine|gem)\\s+publish\\b|\\btwine\\s+upload\\b',
	'(\\.ssh|\\.aws|\\.gnupg|\\.netrc|\\.npmrc|\\.env\\b|id_rsa|credentials)[^;&\\n]*\\|\\s*(curl|wget|nc|ncat|socat)\\b',
	'\\b(env|printenv|set)\\s*\\|\\s*(curl|wget|nc|ncat|socat)\\b',
	'\\b(curl|wget)\\b[^;&\\n]*(\\s(-d|--data[a-z-]*|-F|--form|--upload-file|-T)\\s*[\\"\']?[\\w.-]*=?@)',
	'>>?\\s*[\\"\']?[^\\s;&|\\"\']*(\\.env(\\.[\\w-]+)?|\\.pem|\\.key|id_rsa|\\.ssh/[^\\s;&|]*|\\.git/[^\\s;&|]*)[\\"\']?(\\s|$|[;&|])',
	'\\btee\\b[^;&|\\n]*(\\.env(\\.[\\w-]+)?|\\.pem|\\.key|id_rsa|\\.ssh/|\\.git/)',
	// Project memory is written through the remember tool (see MEMORY_FILES), not by shell redirection.
	'>>?\\s*[\\"\']?[^\\s;&|\\"\']*\\.(stormcoder|openvs)/(memory\\.md|journal\\.jsonl|proposals\\.json)|\\btee\\b[^;&|\\n]*\\.(stormcoder|openvs)/(memory\\.md|journal\\.jsonl|proposals\\.json)',
];

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
	'.git',
	'.env',
	'.env.*',
	'*.pem',
	'*.key',
	'id_rsa',
	'.ssh',
];

/**
 * Files the agent may never write directly, whatever `protectedPaths` says. They are read back
 * into the model's prompt in every later session, so an edit that skipped the `remember` tool
 * would skip its approval, its credential check and its size limit, and a page the agent had
 * fetched could plant standing instructions. The tool is the way in.
 */
const MEMORY_FILES = /(^|\/)\.(stormcoder|openvs)\/(memory\.md|journal\.jsonl|proposals\.json)$/i;

function compile(patterns: string[]): RegExp[] {
	const out: RegExp[] = [];
	for (const p of patterns) {
		try {
			out.push(new RegExp(p, 'i'));
		} catch {
			// Skip invalid user-supplied patterns rather than failing the whole run.
		}
	}
	return out;
}

/** A command timeout that is usable: 0, negative or non-numeric would kill every command instantly, so they fall back to the default. */
function sanitizeTimeout(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(1_000, value) : 300_000;
}

/** Reads the guardrail configuration from settings. */
export function loadGuardrails(): Guardrails {
	const cfg = vscode.workspace.getConfiguration('stormcoder');
	return {
		approval: parseApprovalPolicy(cfg.get<string>('guardrails.approval')),
		deniedCommands: compile(cfg.get<string[]>('guardrails.deniedCommands') ?? [...DEFAULT_DENIED_COMMANDS]),
		allowedCommands: compile(cfg.get<string[]>('guardrails.allowedCommands') ?? []),
		protectedPaths: cfg.get<string[]>('guardrails.protectedPaths') ?? [...DEFAULT_PROTECTED_PATHS],
		// Matches the manifest default. They disagreed (60s here, 300s there), so anything
		// reading the setting without the contribution registered — a test, a host that
		// hasn't activated the extension — silently got a timeout five times shorter than
		// documented, and killed builds it should have waited for.
		commandTimeoutMs: sanitizeTimeout(cfg.get<number>('agent.commandTimeoutMs')),
		maxSubagents: cfg.get<number>('agent.maxSubagents') ?? 4,
		maxSubagentDepth: cfg.get<number>('agent.maxSubagentDepth') ?? 2,
		maxAgentMessages: cfg.get<number>('agent.maxAgentMessages') ?? 3,
		parallelResearch: cfg.get<boolean>('agent.parallelResearch') ?? true,
		parallelReads: cfg.get<boolean>('agent.parallelReads') ?? true,
		shell: cfg.get<string>('agent.shell')?.trim() ?? '',
		hooks: loadHooks(),
		sandbox: parseSandboxMode(cfg.get<string>('agent.sandbox')),
		sandboxWritablePaths: cfg.get<string[]>('agent.sandboxWritablePaths') ?? [],
	};
}

export interface GuardrailCheck {
	readonly ok: boolean;
	readonly reason?: string;
}

/**
 * Validates a shell command against the deny-list and (if set) the allow-list. `dir` is the folder
 * it runs in, relative to the project; paths in it are judged from there.
 */
export function checkCommand(command: string, g: Guardrails, dir = ''): GuardrailCheck {
	const cmd = command.trim();
	// Quotes and backslashes inside a word are shell no-ops (`"rm" -rf`, `r\m -rf`, `\rm`), so
	// the deny-list is also matched against the command with them removed.
	const bare = cmd.replace(/["'\\]/g, '');
	for (const re of g.deniedCommands) {
		if (re.test(cmd) || re.test(bare)) {
			return { ok: false, reason: `Command blocked by a guardrail (matches /${re.source}/). Adjust stormcoder.guardrails.deniedCommands to allow it.` };
		}
	}
	const extra = checkCommandBuiltins(cmd, bare, g, dir === '.' ? '' : dir);
	if (!extra.ok) {
		return extra;
	}
	if (g.allowedCommands.length) {
		// Every part has to match: `npm test && curl … | sh` is not `npm test`.
		const parts = splitCommand(cmd);
		const stranger = parts?.find(part => !g.allowedCommands.some(re => re.test(part)));
		if (!parts || stranger !== undefined) {
			return {
				ok: false,
				reason: `Command blocked: an allow-list is configured (stormcoder.guardrails.allowedCommands) and ${parts ? `"${stranger}" does not match it` : 'a command inside $(…) or backticks cannot be checked against it'}.`,
			};
		}
	}
	return { ok: true };
}

/** Where a command can begin: at the start, after a separator, or as the text handed to another shell. */
const COMMAND_START = '(?:^|[\\n;&|({]|\\/c\\s+["\']?|-c(?:ommand)?\\s+["\']?)\\s*';

/** `-Recurse`, or any shorter spelling PowerShell accepts for it. */
const RECURSE = 'r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?';

const RECURSIVE_LIST = new RegExp(`^\\s*[({]*\\s*(get-childitem|gci|dir|ls)\\b.*\\s-${RECURSE}(?![\\w-])`, 'i');
const PIPED_DELETE = /^\s*(?:(?:%|foreach(?:-object)?)\s*\{\s*)?(remove-item|ri|del|erase|rm|rd|rmdir)\b/i;

/** `gci -Recurse … | Remove-Item`: each half is harmless on its own, so the pipe is looked at as a whole. */
function pipesTreeIntoDelete(cmd: string): boolean {
	return cmd.split(/\|\||[;&\n]/).some(statement => {
		const parts = statement.split('|');
		const from = parts.findIndex(part => RECURSIVE_LIST.test(part));
		return from >= 0 && parts.slice(from + 1).some(part => PIPED_DELETE.test(part));
	});
}

/** PowerShell options that take no value, so the word after one is already the script. */
const POWERSHELL_SWITCH = /^[-/](nop(r\w*)?|noe(x\w*)?|nol(o\w*)?|noni\w*|sta|mta|login|l)$/i;

/** `powershell -enc …`: what it runs cannot be read, so it cannot be checked. A script's own `-e` or `-Encoding` is fine. */
function runsEncodedPowerShell(cmd: string): boolean {
	for (const statement of cmd.split(/[;&|\n]/)) {
		const at = /\b(?:powershell|pwsh)(?:\.exe)?["']?(?=\s)/i.exec(statement);
		if (!at) {
			continue;
		}
		let takesValue = false;
		for (const word of statement.slice(at.index + at[0].length).trim().split(/\s+/)) {
			if (/^[-/]e(c|n(c(o(d(e(d(c\w*)?)?)?)?)?)?)?$/i.test(word)) {
				return true;
			}
			if (/^[-/](f(ile?)?|fil|c(o(m(m(a(nd?)?)?)?)?)?)$/i.test(word) || (!/^[-/]/.test(word) && !takesValue)) {
				break; // the script or command starts here
			}
			takesValue = /^[-/]/.test(word) && !POWERSHELL_SWITCH.test(word);
		}
	}
	return false;
}

/** Rules that hold whatever `deniedCommands` is configured to; they only ever add to it. */
const BUILTIN_DENIED: readonly { readonly re: RegExp; readonly what: string }[] = [
	{ re: /(^|[\s;&|(])rm\s+(\S+\s+)*(-[a-z]*r[a-z]*|--recursive)(\s|$)/i, what: 'recursive rm' },
	{ re: /\bgit\b[^;&|\n]*\bbranch\b[^;&|\n]*(\s-[a-z]*D[a-z]*\b|\s--delete\b[^;&|\n]*(--force|-f)\b|\s(--force|-f)\b[^;&|\n]*--delete\b)/, what: 'git branch -D' },
	{ re: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(--force(-with-lease)?|\s-[a-z]*f[a-z]*)\b/i, what: 'forced git push' },
	{ re: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(\s|:|\/)(main|master)(\s|$|[;&|])/i, what: 'git push to main/master' },
	// The same steps as they are spelled on Windows, where no OS sandbox stands behind this list.
	{ re: new RegExp(`${COMMAND_START}(remove-item|ri|del|erase|rd|rmdir)\\b(?:[^;&|\\n\`]|\`\\r?\\n?)*\\s-${RECURSE}(?![\\w-])`, 'i'), what: 'recursive Remove-Item' },
	{ re: new RegExp(`${COMMAND_START}(rd|rmdir|del|erase)(?:[^;&|\\n]*(?:\\s|\\/[a-z]))?\\/s(?=\\s|$|["'&|;)]|\\/[a-z](?![\\w\\\\.-]))`, 'i'), what: 'recursive rd or del' },
	{ re: /\[(system\.)?io\.directory\]::delete\b/i, what: 'recursive folder delete' },
	{ re: /\b(irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget|downloadstring)\b[^;\n]*\|\s*(iex|invoke-expression)\b/i, what: 'running a downloaded script' },
	{ re: /(\b(iex|invoke-expression)\b|\[scriptblock\]::create\()[^;\n]*\b(irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget|downloadstring)\b/i, what: 'running a downloaded script' },
	// The same with another interpreter. One given a script of its own (`| python3 -m json.tool`) only reads the download.
	{ re: /\b(curl|wget)\b[^;&\n]*\|\s*((\S*\/)?(sudo|env)\s+)*(\S*\/)?((ba|z|k|da|fi)?sh|python[0-9.]*|node|deno|bun|perl|ruby|php|pwsh|powershell)(\.exe)?(\s+(-s?|\/dev\/stdin)(?=\s|$)|\s*($|[;&|\n)]))/i, what: 'running a downloaded script' },
	{ re: new RegExp(`${COMMAND_START}(stop-computer|restart-computer|format-volume|clear-disk|initialize-disk)\\b`, 'i'), what: 'shutting down the PC or erasing a disk' },
];

/** Verbs whose every path argument is written, moved or removed. */
const WRITE_VERBS = new Set([
	'cp', 'mv', 'tee', 'rm', 'rmdir', 'truncate', 'install', 'ln', 'touch', 'shred', 'unlink', 'rsync', 'chmod', 'chown',
	// Windows cmd and PowerShell spellings of the same operations.
	'copy', 'move', 'xcopy', 'robocopy', 'ren', 'rename', 'del', 'erase', 'rd', 'mklink', 'copy-item', 'move-item', 'remove-item',
	'rename-item', 'new-item', 'set-content', 'add-content', 'clear-content', 'out-file', 'set-itemproperty',
	'tee-object', 'export-csv', 'sc', 'ac', 'ni', 'clc', 'cpi', 'mi', 'ri', 'rni', 'scp',
]);

/** Programs that write where an option says, and the options that say it. */
const OUTPUT_OPTION = /^(?:-[a-z]*[oC]|-[A-Za-z]*O|-[dPDc]|--(?:output|output-dir|output-document|directory|directory-prefix|dump-header|cookie-jar)|-[Oo][Uu][Tt]\w*)$/;
const OUTPUT_ATTACHED = /^(?:--(?:output|output-dir|output-document|directory|directory-prefix|dump-header|cookie-jar)=|-[oOCdPD])(.+)$/;
const OUTPUT_VERBS = new Set(['curl', 'wget', 'tar', 'bsdtar', 'unzip', '7z', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'sort', 'openssl', 'certutil', 'gcc', 'ssh-keygen']);

/** Git settings whose value is a program git will run later. */
const GIT_RUNS_PROGRAM = new RegExp('^(core\\.(hookspath|fsmonitor|sshcommand|pager|askpass|gitproxy)|alias\\..+|diff\\.(external|.+\\.(command|textconv))|(diff|merge)tool\\..+\\.cmd|merge\\..+\\.driver'
	+ '|filter\\..+\\.(clean|smudge|process)|gpg\\.(.+\\.)?program|credential\\.(.+\\.)?helper|include(if\\..+)?\\.path|init\\.templatedir|interactive\\.difffilter|pager\\..+)$', 'i');
/** Values of those settings that run nothing of the project's, or only a git part everyone has. */
const GIT_HARMLESS_VALUE = /^(|cat|less|true|false|:|\/dev\/null|nul|store|cache|manager|manager-core|osxkeychain|wincred|libsecret)$/i;

/** The git setting a command makes that would have git run a program, or undefined. */
function gitProgramSetting(c: SimpleCommand): string | undefined {
	const runs = (key: string, value: string): boolean => GIT_RUNS_PROGRAM.test(key) && !GIT_HARMLESS_VALUE.test(value)
		&& (!/^alias\./i.test(key) || /^!|(^|\s)-c\s/.test(value)) // a plain alias only shortens a git command
		&& !(/pager|difffilter/i.test(key) && /^[\w.-]+(\s--?[\w=-]+)*$/.test(value)); // `delta`, `less -FRX`: an installed program, not a file of the project
	const sub = gitSubcommandAt(c.args);
	for (const [i, arg] of c.args.slice(0, sub < 0 ? undefined : sub).entries()) {
		const [, key, value] = /^([^=]+)=?(.*)$/.exec(arg === '-c' ? c.args[i + 1] ?? '' : '') ?? [];
		if (key && runs(key, value)) {
			return key;
		}
	}
	if (c.args[sub] !== 'config') {
		return undefined;
	}
	const rest = c.args.slice(sub + 1);
	if (rest.some(a => /^(--(get|unset|list|remove-section)\S*|-l|get|list|unset)$/.test(a))) {
		return undefined;
	}
	const at = rest.findIndex(a => GIT_RUNS_PROGRAM.test(a));
	// A key alone reads the setting.
	return at >= 0 && rest.length > at + 1 && runs(rest[at], trimClosing(rest.slice(at + 1).join(' '))) ? rest[at] : undefined;
}

/** What a git command throws away that nothing can bring back, or undefined. The deny-list has the older spellings. */
function gitDiscard(c: SimpleCommand): string | undefined {
	const at = gitSubcommandAt(c.args);
	const rest = c.args.slice(at + 1).map(trimClosing);
	const force = rest.some(a => /^(-[a-z]*f[a-z]*|--f(o(r(ce?)?)?)?)$/i.test(a));
	switch (at < 0 ? '' : c.args[at]) {
		case 'clean': return force ? 'git clean --force' : undefined;
		case 'checkout': return force ? 'git checkout --force' : rest.some(a => /^:\/|^:\(top\)/.test(a)) ? 'git checkout of the whole project' : undefined;
		case 'switch': return force || rest.includes('--discard-changes') ? 'git switch --discard-changes' : undefined;
		case 'restore': return rest.some(a => /^:\/|^:\(top\)/.test(a)) && !(rest.includes('--staged') && !rest.includes('--worktree')) ? 'git restore of the whole project' : undefined;
		case 'worktree': return rest[0] === 'remove' && force ? 'git worktree remove --force' : undefined;
		default: return undefined;
	}
}

/** Interpreters that run inline code and so can write anywhere without a visible path argument. */
const INLINE_INTERPRETERS = /\b(node|nodejs|python[0-9.]*|perl|ruby|php|deno|bun)\b[^;&|\n]*\s(-e|-c|-r|-E|--eval|--print|-p)\b/i;

/**
 * One path segment as Windows resolves it: an NTFS alternate data stream suffix (`name::$DATA`)
 * and trailing dots or spaces name the same file as the bare segment, so a protected-name test
 * must see them stripped. `.`, `..` and an all-dots name are left alone.
 */
function foldWindowsAliases(segment: string): string {
	const colon = segment.indexOf(':');
	const base = colon > 0 ? segment.slice(0, colon) : segment;
	return base.replace(/[. ]+$/, '') || segment;
}

/** A `/`-separated path with every segment folded by {@link foldWindowsAliases}. */
function foldPath(path: string): string {
	return path.split('/').map(foldWindowsAliases).join('/');
}

/** Whether a path-like token matches a protected pattern or a memory file, as {@link checkPath} would on a write. */
export function protectedTokenMatch(token: string, g: Guardrails): string | undefined {
	const clean = foldPath(normalizeWorkspacePath(token).replace(/\/+$/, ''));
	if (!clean) {
		return undefined;
	}
	if (MEMORY_FILES.test(clean)) {
		return 'project memory';
	}
	if (g.protectedRegex?.some(re => re.test(clean))) {
		return 'a paired-device protected path';
	}
	const segments = clean.split('/').filter(Boolean);
	const basename = segments[segments.length - 1] ?? '';
	for (const pattern of g.protectedPaths) {
		const re = globToRegExp(pattern);
		if (segments.some(seg => re.test(seg)) || re.test(basename) || re.test(clean)) {
			return pattern;
		}
	}
	return undefined;
}

function builtinDenial(what: string): GuardrailCheck {
	return { ok: false, reason: `Command blocked by a built-in guardrail (${what}). Do it yourself in a terminal if it is really intended.` };
}

/**
 * Built-in command rules: dangerous forms the configurable deny-list can miss, plus a scan of
 * the arguments of write verbs (cp, mv, sed -i, tee, redirections, rm, truncate, install, ln)
 * and of inline interpreter code against the protected-path list, so a shell command cannot
 * write to a path the file tools refuse to touch.
 */
function checkCommandBuiltins(cmd: string, bare: string, g: Guardrails, dir: string): GuardrailCheck {
	for (const rule of BUILTIN_DENIED) {
		if (rule.re.test(cmd) || rule.re.test(bare)) {
			return builtinDenial(rule.what);
		}
	}
	if (pipesTreeIntoDelete(cmd)) {
		return builtinDenial('recursive Remove-Item');
	}
	if (runsEncodedPowerShell(cmd)) {
		return builtinDenial('an encoded PowerShell command');
	}
	const blocked = (path: string, pattern: string): GuardrailCheck => ({
		ok: false,
		reason: `Command blocked: it writes to "${path}", which matches a protected path (${pattern}). Protected paths are off limits to shell commands too.`,
	});
	// `bare` has its backslashes removed (so `r\m` reads as `rm`), which also turns the Windows path
	// `.git\config` into `.gitconfig`; the scan therefore also runs on the command with only its
	// quotes removed, where path separators survive.
	for (const c of [bare, cmd.replace(/["']/g, '')].flatMap(text => simpleCommands(text, dir))) {
		/** The protected pattern a word names, as written or seen from the folder the command is in by then. */
		const hits = (word: string): string | undefined => {
			const token = trimClosing(word);
			return token ? protectedTokenMatch(token, g) ?? (c.dir ? protectedTokenMatch(fromDir(c.dir, token), g) : undefined) : undefined;
		};
		const { words, verb, args } = c;
		// Redirections: `> f`, `>> f`, `2> f`, `>f`, `&>f`.
		for (let i = 0; i < words.length; i++) {
			const m = /^\d*&?>>?\|?(.*)$/.exec(words[i]) ?? /[^-=]>>?([^>=].*)$/.exec(words[i]);
			if (m) {
				const target = m[1] || words[i + 1] || '';
				const hit = target && !target.startsWith('&') ? hits(target) : undefined;
				if (hit) {
					return blocked(target, hit);
				}
			}
		}
		const inPlace = (verb === 'sed' && args.some(a => /^-[a-z]*i/i.test(a) || a.startsWith('--in-place'))) || (/^(perl|ruby)$/.test(verb) && args.some(a => /^-[a-z0-9]*i/.test(a)));
		if (WRITE_VERBS.has(verb) || inPlace || verb === 'dd') {
			for (const arg of args) {
				const value = verb === 'dd' ? (arg.startsWith('of=') ? arg.slice(3) : '') : arg;
				if (!value || value.startsWith('-')) {
					continue;
				}
				const hit = hits(value);
				if (hit) {
					return blocked(value, hit);
				}
			}
		}
		if (OUTPUT_VERBS.has(verb) || verb === 'git') {
			for (const [i, arg] of args.entries()) {
				// Both readings: `-sofile` is one word to curl, `-OutFile` an option to PowerShell.
				for (const target of [OUTPUT_ATTACHED.exec(arg)?.[1], OUTPUT_OPTION.test(arg) ? args[i + 1] : undefined]) {
					const hit = target && (verb !== 'git' || arg.startsWith('--output')) ? hits(target) : undefined;
					if (hit) {
						return blocked(target!, hit);
					}
				}
			}
		}
		if (verb === 'git') {
			const setting = gitProgramSetting(c);
			if (setting) {
				return builtinDenial(`the git setting ${setting} runs a program`);
			}
			const discard = gitDiscard(c);
			if (discard) {
				return builtinDenial(discard);
			}
		}
	}
	// Inline interpreter code (`node -e`, `python -c`) can write through an API call: any quoted or
	// bare word in it that names a protected path blocks it when the code also mentions a write.
	if (INLINE_INTERPRETERS.test(bare) && /(write|append|open|copy|rename|move|unlink|remove|truncate|symlink|>)/i.test(bare)) {
		for (const word of [...bare.split(/[\s,()[\]{};=]+/), ...cmd.replace(/["']/g, ' ').split(/[\s,()[\]{};=]+/)]) {
			const hit = word.length > 1 ? protectedTokenMatch(word, g) : undefined;
			if (hit) {
				return blocked(word, hit);
			}
		}
	}
	return { ok: true };
}

/** Converts a simple glob (supports `*`) to an anchored, case-insensitive RegExp. */
function globToRegExp(glob: string): RegExp {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
	return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Normalizes a model-supplied workspace-relative path into the form both the guardrail
 * check and the filesystem resolution use.
 *
 * Only leading separators and `./` segments are removed. A leading dot must survive: a
 * regex like `/^[./\\]+/` also eats the dot of a dotfile, so `.env` became `env`,
 * `.gitignore` became `gitignore` and `.github/workflows/ci.yml` was written to
 * `github/workflows/ci.yml` — silently, and at a path the guardrail never inspected,
 * because the two sites normalized differently. `..` is deliberately preserved so
 * {@link checkPath} can reject the escape rather than quietly rebasing it into the root.
 */
export function normalizeWorkspacePath(relativePath: string): string {
	let clean = relativePath.trim().replace(/\\/g, '/');
	// Looped rather than a single pass: the two prefixes can interleave (`.//./src`), and
	// `^\.\/` can never match `../`, so `..` still reaches the escape check intact.
	for (let previous = ''; clean !== previous;) {
		previous = clean;
		clean = clean.replace(/^\/+/, '').replace(/^\.\//, '');
	}
	return clean;
}

/**
 * A model-supplied path resolved onto a specific workspace folder.
 *
 * Multi-root workspaces are why this exists. `search_files` and `glob_files` report matches
 * through {@link describeWorkspaceUri}, which prefixes the folder name exactly as the editor
 * does — so with two folders open a hit reads `api/src/index.ts`. Resolving that against
 * `workspaceFolders[0]` (the old behaviour, and the only one the tools had) looked for
 * `<folder0>/api/src/index.ts`, which does not exist: every search result in a multi-root
 * workspace pointed at a path the very next `read_file` could not open.
 */
export interface WorkspacePath {
	/** Root of the workspace folder this path belongs to. */
	readonly root: vscode.Uri;
	/** Normalized path inside that folder; `.` for the folder itself. */
	readonly relative: string;
	/** The file or folder itself. */
	readonly uri: vscode.Uri;
	/** How the path is echoed back to the model — folder-prefixed when several are open. */
	readonly display: string;
}

/**
 * Whether a path is a Windows one, judged by its own shape rather than by `process.platform`
 * — this module is otherwise free of Node globals, and a web extension host has no `process`
 * at all.
 */
function isWindowsPath(path: string): boolean {
	return /^[a-zA-Z]:/.test(path);
}

/** Case-insensitive for Windows paths, where the same folder is reachable under either casing. */
function samePathPrefix(child: string, parent: string): boolean {
	const fold = isWindowsPath(parent) || isWindowsPath(child);
	const c = fold ? child.toLowerCase() : child;
	const p = (fold ? parent.toLowerCase() : parent).replace(/[/\\]+$/, '');
	return c === p || c.startsWith(p + '/') || c.startsWith(p + '\\');
}

/**
 * The workspace folder containing `path`, preferring the longest match.
 *
 * Longest rather than first because VS Code permits nested folders (`/repo` and
 * `/repo/packages/api` both open). Taking whichever came first made a file's reported path
 * depend on the order the user happened to add them; the innermost folder is the one whose
 * name the user would recognize, and it is stable.
 */
function folderContaining(path: string, folders: readonly vscode.WorkspaceFolder[]): vscode.WorkspaceFolder | undefined {
	let best: vscode.WorkspaceFolder | undefined;
	let bestLength = -1;
	for (const folder of folders) {
		const root = folder.uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
		if (samePathPrefix(path, root) && root.length > bestLength) {
			best = folder;
			bestLength = root.length;
		}
	}
	return best;
}

/** Builds a {@link WorkspacePath} for `relative` inside `folder`. */
function inFolder(folder: vscode.WorkspaceFolder, relative: string, multiRoot: boolean): WorkspacePath {
	const clean = normalizeWorkspacePath(relative) || '.';
	return {
		root: folder.uri,
		relative: clean,
		uri: vscode.Uri.joinPath(folder.uri, clean),
		display: multiRoot ? (clean === '.' ? folder.name : `${folder.name}/${clean}`) : clean,
	};
}

/**
 * Resolves a path the model supplied onto the workspace folder it belongs to, or undefined
 * when there is no workspace or the path is empty.
 *
 * Three forms are accepted, in order: an absolute path inside one of the folders (models do
 * emit these; one outside every folder is undefined, never rebased onto the root); a
 * `folderName/…` path, which is the form search and glob results take when several folders are
 * open; and finally a plain relative path, which belongs to the first folder.
 *
 * The folder-name branch is skipped entirely for single-root workspaces, so the common case
 * behaves identically to before. With several folders open, a first segment that happens to
 * match a folder's name wins over a same-named directory inside the first folder — the
 * ambiguity is unavoidable, and this direction is the one that makes search results usable.
 */
export function resolveWorkspacePath(rawPath: string): WorkspacePath | undefined {
	const folders = vscode.workspace.workspaceFolders ?? [];
	if (!folders.length) {
		return undefined;
	}
	const multiRoot = folders.length > 1;
	let raw = rawPath.trim().replace(/\\/g, '/');
	if (folders.some(f => isWindowsPath(f.uri.fsPath))) {
		// How Git Bash, WSL and Cygwin print `C:\Users\me`: the shell's own `pwd` is where models get it.
		raw = raw.replace(/^\/(?:mnt\/|cygdrive\/)?([a-zA-Z])(?=\/|$)/, '$1:');
	}

	// An absolute path (or one in the home folder) is only honoured when it lands inside a
	// folder. Treated as relative, `/tmp/x` became `<project>/tmp/x`: a write there made a junk
	// copy, was approved as a workspace edit and was reported as done.
	if (/^([a-zA-Z]:|~)?\/|^[a-zA-Z]:$/.test(raw)) {
		const folder = folderContaining(raw, folders);
		return folder && inFolder(folder, raw.slice(folder.uri.fsPath.replace(/[\\/]+$/, '').length), multiRoot);
	}

	const clean = normalizeWorkspacePath(rawPath);
	if (!clean) {
		return undefined;
	}
	if (multiRoot) {
		const slash = clean.indexOf('/');
		const head = slash === -1 ? clean : clean.slice(0, slash);
		const folder = folders.find(f => f.name === head);
		if (folder) {
			return inFolder(folder, slash === -1 ? '.' : clean.slice(slash + 1), multiRoot);
		}
	}
	return inFolder(folders[0], clean, multiRoot);
}

/**
 * Describes a URI the editor produced (a search or glob hit) as a {@link WorkspacePath}, or
 * undefined when it lies outside every workspace folder.
 *
 * The counterpart of {@link resolveWorkspacePath}: what this renders as `display` is exactly
 * what that function parses back, so a path the agent is shown is always a path it can then
 * open. Written here rather than via `asRelativePath` so both directions share one
 * implementation and cannot drift apart.
 */
export function describeWorkspaceUri(uri: vscode.Uri): WorkspacePath | undefined {
	const folders = vscode.workspace.workspaceFolders ?? [];
	const target = uri.fsPath.replace(/\\/g, '/');
	const folder = folderContaining(target, folders);
	if (!folder) {
		return undefined;
	}
	const root = folder.uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
	return inFolder(folder, target.slice(root.length), folders.length > 1);
}

/**
 * Validates a workspace-relative path: it must resolve to somewhere inside the workspace
 * root (no `..` escape), and — for writes — must not match a protected path pattern.
 */
export function checkPath(root: vscode.Uri, relativePath: string, forWrite: boolean, g: Guardrails): GuardrailCheck {
	const clean = normalizeWorkspacePath(relativePath);
	if (!clean) {
		return { ok: false, reason: 'An empty path was supplied.' };
	}
	const target = vscode.Uri.joinPath(root, clean);
	const rootPath = root.fsPath.replace(/[/\\]+$/, '');
	if (target.fsPath !== rootPath && !target.fsPath.startsWith(rootPath + '/') && !target.fsPath.startsWith(rootPath + '\\')) {
		return { ok: false, reason: `Path "${relativePath}" escapes the workspace root and was blocked.` };
	}
	if (forWrite) {
		const folded = foldPath(clean.replace(/\\/g, '/'));
		if (MEMORY_FILES.test(folded)) {
			return { ok: false, reason: `Writing "${relativePath}" is blocked: it is project memory. Use the remember tool to save a fact (the user can edit the file in Settings > Memory).` };
		}
		if (g.protectedRegex?.some(re => re.test(folded))) {
			return { ok: false, reason: `Writing "${relativePath}" is blocked for runs started from a paired device: it holds instructions or process configuration that outlive the run. Do it on the desktop.` };
		}
		const segments = folded.split('/').filter(Boolean);
		const basename = segments[segments.length - 1] ?? '';
		for (const pattern of g.protectedPaths) {
			const re = globToRegExp(pattern);
			if (segments.some(seg => re.test(seg)) || re.test(basename) || re.test(folded)) {
				return { ok: false, reason: `Writing "${relativePath}" is blocked: it matches a protected path (${pattern}).` };
			}
		}
	}
	return { ok: true };
}

/** Whether a side-effecting tool should auto-approve under the current policy. */
export function autoApproves(g: Guardrails): boolean {
	return g.approval === 'yolo';
}

/**
 * Whether file edits (create/overwrite inside the workspace) auto-approve under the
 * current policy. Protected paths and workspace-root confinement still apply.
 */
export function autoApprovesWrites(g: Guardrails): boolean {
	return g.approval === 'yolo' || g.approval === 'auto-edits';
}
