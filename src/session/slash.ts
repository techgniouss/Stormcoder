/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChatMode } from './types';

/** One command, as the menu shows it. */
export interface SlashCommand {
	readonly cmd: string;
	readonly desc: string;
	/** It starts a run: always, or when a message follows it. Such a command typed during a run has to wait for that run. */
	readonly run?: 'always' | 'text';
}

/**
 * The slash-command catalog the composer's autocomplete menu filters and shows, ported
 * verbatim from `SLASH_COMMANDS` at `media/main.js`.
 */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
	{ cmd: 'ask', desc: 'Switch to Ask mode (optionally with a message)', run: 'text' },
	{ cmd: 'plan', desc: 'Switch to Plan mode', run: 'text' },
	{ cmd: 'agent', desc: 'Switch to Agent mode', run: 'text' },
	{ cmd: 'effort', desc: 'How hard the model thinks in this chat: auto, low, medium, high, xhigh or max' },
	{ cmd: 'auto', desc: 'Use Auto — role-routed plan → implement → review', run: 'text' },
	{ cmd: 'explain', desc: 'Explain a file or pasted code, for example /explain @src/app.ts', run: 'always' },
	{ cmd: 'fix', desc: 'Find and fix bugs in a file or pasted code', run: 'always' },
	{ cmd: 'doc', desc: 'Write doc comments for a file or pasted code', run: 'always' },
	{ cmd: 'optimize', desc: 'Make a file or pasted code clearer and faster', run: 'always' },
	{ cmd: 'tests', desc: 'Write tests for a file or pasted code', run: 'always' },
	{ cmd: 'enhance', desc: 'Rewrite your draft into a sharper prompt' },
	{ cmd: 'skills', desc: 'List available skills' },
	{ cmd: 'skill', desc: 'Activate a skill — "off" clears all, "new" creates one' },
	{ cmd: 'mcp', desc: 'MCP server status — "add" registers, "reconnect" retries' },
	{ cmd: 'history', desc: 'Reopen a previous conversation' },
	{ cmd: 'undo', desc: 'Restore the files the last run in this tab changed' },
	{ cmd: 'init', desc: 'Have the agent write an AGENTS.md describing this project', run: 'always' },
	{ cmd: 'review', desc: 'Review the uncommitted changes (read-only)', run: 'always' },
	{ cmd: 'context', desc: 'What fills the model\'s context in this chat, and how much is left' },
	{ cmd: 'compact', desc: 'Summarize older turns to free context, optionally saying what to keep' },
	{ cmd: 'compare', desc: 'Send one prompt to several models, each in its own worktree chat' },
	{ cmd: 'memory', desc: 'Show project memory — "add <text>" saves a note, "on"/"off" switches it' },
	{ cmd: 'clear', desc: 'Clear this chat tab (saved to History)' },
	{ cmd: 'help', desc: 'Show all slash commands' },
];

/**
 * What each code command asks for, ahead of the code: an `@file`, or text pasted after the
 * command. They used to act on the editor's selection, and this app has no editor to select in,
 * so none of them could ever do anything.
 */
const CODE_PROMPTS: Readonly<Record<string, string>> = {
	explain: 'Explain what this code does, concisely: its purpose, how it works, and anything surprising in it.',
	fix: 'Find the bugs in this code and fix them in the project. Then say briefly what was wrong.',
	doc: 'Add clear doc comments to this code in the project, in the style it already uses. Change nothing else.',
	optimize: 'Make this code clearer and faster in the project without changing what it does. Then say briefly what you changed.',
	tests: 'Write unit tests for this code, with the project\'s own test framework and layout, and run them.',
};

/** The five commands of {@link CODE_PROMPTS}. */
export const SLASH_INLINE: readonly string[] = Object.keys(CODE_PROMPTS);

/**
 * Whether sending this line starts a run (as a line that is no command at all does). Typed while
 * a run is going, such a line has to wait: starting it would end the run under the user.
 */
export function startsRun(text: string): boolean {
	const parsed = parseSlash(text);
	const run = parsed && (parsed.cmd === 'edit' ? 'text' : SLASH_COMMANDS.find(c => c.cmd === parsed.cmd));
	if (!parsed || !run) {
		return true;
	}
	const starts = typeof run === 'string' ? run : run.run;
	return starts === 'always' || (starts === 'text' && !!parsed.rest);
}

/**
 * Splits a composer line into its leading slash command and the rest, ported verbatim from
 * the regex `handleSlash` used at `media/main.js`. Exported on its own — useful independently
 * of {@link runSlash} and exercised directly by `scripts/test-slash.mjs`.
 */
export function parseSlash(text: string): { cmd: string; rest: string } | undefined {
	// The command word must end at whitespace or the end of the line: `/ask-me` is a message,
	// not `/ask` with "-me" as its text.
	const m = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text);
	if (!m) {
		return undefined;
	}
	return { cmd: m[1].toLowerCase(), rest: (m[2] ?? '').trim() };
}

/** The result of {@link runSlash} — what the caller (`chatViewProvider.ts`) should do next. */
export interface SlashResult {
	/** True if `text` was a recognized slash command (host already acted on it or replied). */
	readonly handled: boolean;
	/**
	 * Present only for `/ask`, `/plan`, `/agent`, `/auto`, `/edit` when `rest` was non-empty
	 * — the caller sends this as a normal message after acting on the mode/provider change.
	 */
	readonly sendRest?: string;
	/** With `sendRest`: the mode to run it in, this once. The chat stays in the mode it is in. */
	readonly once?: ChatMode;
	/** With `sendRest`: attach the uncommitted changes, which a read-only run cannot ask git for itself. */
	readonly withChanges?: boolean;
	/**
	 * True if `text` was recognized but refused because {@link runSlash}'s `remote` argument was
	 * set — the command's *effect* is not in this instance itself (no `slashInline`,
	 * `createSkill`, `mcpAdd`, `mcpReconnect` or `openMcpSettings` call happened). The caller
	 * should tell the requesting sink so, not fall through to `sendRest`/the "unrecognized —
	 * forward as a normal message" path — see {@link runSlash}'s own doc on why this exists.
	 */
	readonly denied?: boolean;
}

/**
 * The skill catalog + active-id shape `postSkills()` sends over the wire (`{type: 'skills',
 * skills, active}`) — {@link SlashEffects.listSkills} hands back exactly this data so `/skills`'
 * host-generated listing can never drift from what the `skills` message itself reports.
 */
export interface SlashSkillsSnapshot {
	readonly skills: readonly { id: string; name: string; description: string }[];
	readonly active: readonly string[];
}

/**
 * The host operations {@link runSlash} needs to actually act on a recognized command. Declared
 * here rather than importing `chatViewProvider.ts` directly so `src/session/` stays free of
 * `vscode` — the caller (`chatViewProvider.ts`) implements this by closing over one session id
 * and one origin sink, then wiring each method to the *same* private handler its own dispatcher
 * case already uses (`setMode` → `SessionStore.setSessionConfig`, `clearSession` →
 * `SessionStore.clearSession`, `slashInline` → `runInline`, …) — one source of truth, not a
 * second copy of logic the dispatcher already has.
 */
export interface SlashEffects {
	/** Sets the session's mode — the same effect `case 'setMode':` has. */
	setMode(mode: ChatMode): void;
	/**
	 * Selects the Auto (role-routed) provider for the session — the same effect `/auto`'s
	 * webview-side handling had (`selectedProvider = AUTO_PROVIDER`), just recorded on the
	 * session the host owns instead of a webview global.
	 */
	setAutoProvider(): void;
	/** Clears the session (archiving it to History) — the same effect `case 'clearSession':` has. */
	clearSession(): void;
	/** Activates a skill by id (empty id deactivates all) — the same effect `case 'setSkill':` has. */
	setSkill(id: string): void;
	/** Scaffolds a new workspace skill — the same effect `case 'createSkill':` has. */
	createSkill(): void;
	/** Registers a new MCP server — the same effect `case 'mcpAdd':` has. */
	mcpAdd(): void;
	/** Retries every configured MCP server — the same effect `case 'mcpReconnect':` has. */
	mcpReconnect(): void;
	/** Opens the detached Settings window, scrolled to the MCP section — bare `/mcp`'s effect. */
	openMcpSettings(): void;
	/** Summarizes this tab's older turns now instead of waiting for the context to fill (`/compact`); `focus` says what to keep. */
	compact(focus: string): void;
	/** `/compare <prompt>`: asks which models, then runs the prompt in one worktree chat per model. */
	compare(prompt: string): void;
	/** Handles `/memory` and its arguments (list, add, on, off) — the host answers the requesting sink. */
	memory(args: string): void;
	/** Shows or sets this chat's reasoning effort (`/effort high`), and answers the requesting sink. */
	effort(args: string): void;
	/** Answers with what fills this chat's context (`/context`). */
	context(): void;
	/** Restores the files this tab's latest run changed (`/undo`). */
	undoRun(): void;
	/** Renders help/skills-list text back to whichever sink asked, via `bus.postTo`. */
	reply(text: string): void;
	/** The current skill catalog + active ids, for `/skills`' listing. */
	listSkills(): SlashSkillsSnapshot;
}

/**
 * The static help text `/help` replies with, ported verbatim from `showHelp()` at
 * `media/main.js` — now host-generated so every client sees the identical text instead of
 * each one rendering its own copy.
 */
export const SLASH_HELP_TEXT = [
	'**Slash commands**',
	'`/ask` `/plan` `/agent` — switch mode (optionally with a message)',
	'`/auto` — use Auto (role-routed plan → implement → review)',
	'`/effort` — how hard the model thinks in this chat (`/effort auto|low|medium|high|xhigh|max`)',
	'`/explain` `/fix` `/doc` `/optimize` `/tests` — act on a file (`/tests @src/app.ts`) or on code pasted after the command',
	'`/enhance` — rewrite your draft into a sharper prompt',
	'`/skills` — list skills   ·   `/<skill id> your request` — use one for that message   ·   `/skill <id>` — keep it on (stackable; `/skill off` clears all, `/skill new` creates)',
	'`/mcp` — MCP server status   ·   `/mcp add` — register a server   ·   `/mcp reconnect`',
	'`/history` — reopen a previous conversation (also the 🕘 button; closed tabs are saved there)',
	'`/undo` — restore the files the last run in this tab changed',
	'`/init` — have the agent write an `AGENTS.md` for this project   ·   `/review` — review the uncommitted changes   ·   `/context` — what fills the model\'s context   ·   `/compact [what to keep]` — summarize older turns now',
	'`/memory` — what the project remembers   ·   `/memory add [user] <text>` — save a note (`user` = every project)   ·   `/memory on|off`',
	'`/clear` — clear this chat tab (saved to History)   ·   `/help` — show this help',
	'',
	'**While a run is streaming**: keep typing! In Agent mode, Enter **steers** the live run; otherwise your message is **queued** and sent when the run finishes. The **+** tab button opens parallel chats.',
].join('\n');

/** Renders `/skills`' listing, ported verbatim from `showSkills()` at `media/main.js`. */
export function buildSkillsText(snapshot: SlashSkillsSnapshot): string {
	const lines = ['**Skills** — `/<id> your request` uses one for that message; `/skill <id>` keeps it on for every message (`/skill off` clears all). The agent opens your own skills by itself when one fits.'];
	for (const s of snapshot.skills) {
		const mark = snapshot.active.includes(s.id) ? ' ✓ active' : '';
		lines.push(`\`${s.id}\` — ${s.name}${s.description ? ': ' + s.description : ''}${mark}`);
	}
	return lines.join('\n');
}

/** The task `/init` hands the agent. */
export const INIT_PROMPT = 'Analyze this repository and write an AGENTS.md at its root for future coding agents. '
	+ 'Explore first (manifest files, directory layout, a few representative source files, existing README and CI config), then write a concise file covering: '
	+ 'what the project is, the exact commands to build, test, lint and run it (verify each one exists), the directory layout, code style and conventions you actually observed, '
	+ 'and any gotchas. Do not invent anything you did not see. If an AGENTS.md or CLAUDE.md already exists, improve it instead of replacing it.';

/** The task `/review` hands the agent. */
export const REVIEW_PROMPT = 'Review my uncommitted changes. The full `git diff` is attached; read the changed files where it lacks context, '
	+ 'then report concrete problems: correctness bugs, missed edge cases, broken callers, missing tests, security issues. Cite `path:line`. '
	+ 'Do not edit any files. If everything looks right, say so briefly.';

/**
 * Host-side port of `handleSlash` at `media/main.js`. Dispatches a recognized command through
 * `effects` and reports what the caller should do next.
 *
 * `/history` and `/enhance` are deliberately **not** recognized here — both stay client-side
 * per the "remote control" plan's "Slash commands" section: `/history` opens a UI panel that
 * has no host-side meaning (each client — the webview's panel, or whatever a future PWA has —
 * renders its own from the `history` push it already receives), and `/enhance` already routes
 * its *result* through the host (`enhancePrompt` → `handleEnhancePrompt`, origin-routed back to
 * the sender) without needing its *dispatch* to move — the composer text it fills is a
 * client-owned UI concern, not session state. A client-side `handleSlash` is expected to
 * intercept both before ever posting a `slash` message, exactly as it does today; if one
 * reaches here anyway (a client that does not special-case them), `runSlash` reports
 * `handled: false` and the caller's own "unknown — treat as a normal message" fallback applies,
 * same as it would for a typo like `/foo`.
 *
 * `remote` (default `false`, i.e. the trusted desktop webview) is the same local/remote
 * distinction `chatViewProvider.ts`'s `guardrailsForRun` applies to a run's approval floor,
 * threaded down here for the same reason: `slash`, unlike every other webview→host message
 * type, is *one* `REMOTE_ALLOWED` type whose dispatch fans out into several different effects —
 * `isRemoteAllowed` only ever sees `'slash'` itself, never which command it carries, so nothing
 * upstream of this function re-checks a specific command against `src/remote/policy.ts`'s
 * `REMOTE_DENIED`. Two of those effects are exactly the things that list exists to keep a
 * remote client away from:
 *  - `createSkill` (`/skill new`/`/skill create`) scaffolds a new workspace file.
 *  - `mcpAdd`/`mcpReconnect`/`openMcpSettings` (any `/mcp` form) reach local MCP server
 *    configuration — `mcpAdd` in particular can register a server whose command the extension
 *    will later spawn as a local process.
 * When `remote` is true, each of those branches below reports `{ handled: true, denied:
 * true }` and calls no effect at all, instead of its ordinary behavior — deny-by-default for the
 * *reachable-through-`slash`* surface, matching how `REMOTE_DENIED` already treats each of these
 * as a standalone message type.
 *
 * `attached` says whether text or a file is attached to the message, which is code enough for a
 * code command typed on its own.
 */
export function runSlash(text: string, effects: SlashEffects, remote = false, attached = false): SlashResult {
	const parsed = parseSlash(text);
	if (!parsed) {
		return { handled: false };
	}
	const { cmd, rest } = parsed;

	if (cmd === 'help') {
		effects.reply(SLASH_HELP_TEXT);
		return { handled: true };
	}
	if (cmd === 'clear') {
		effects.clearSession();
		return { handled: true };
	}
	if (cmd === 'compact') {
		effects.compact(rest);
		return { handled: true };
	}
	if (cmd === 'init') {
		// An ordinary Agent run with a canned task: it can read the repo and write the file,
		// under whatever approval policy is in force.
		return { handled: true, sendRest: INIT_PROMPT, once: 'agent' };
	}
	if (cmd === 'review') {
		// Read-only because it is given no tool that writes, not because the prompt asks it nicely.
		return { handled: true, sendRest: rest ? `${REVIEW_PROMPT}\n\nFocus: ${rest}` : REVIEW_PROMPT, once: 'ask', withChanges: true };
	}
	if (cmd === 'compare') {
		// Creates git worktrees and chats on this machine: desktop only.
		if (remote) {
			return { handled: true, denied: true };
		}
		effects.compare(rest);
		return { handled: true };
	}
	if (cmd === 'memory') {
		// Saving, switching and listing memory is desktop-only, like the Memory settings panel.
		if (remote) {
			return { handled: true, denied: true };
		}
		effects.memory(rest);
		return { handled: true };
	}
	if (cmd === 'context') {
		effects.context();
		return { handled: true };
	}
	if (cmd === 'effort') {
		effects.effort(rest);
		return { handled: true };
	}
	if (cmd === 'undo') {
		// Allowed remotely, unlike the other commands that touch this instance's files: it can
		// only take back what a run in this tab wrote, skips anything changed since, and sends
		// created files to the trash — strictly less power than the run that made the changes.
		effects.undoRun();
		return { handled: true };
	}
	if (cmd === 'ask' || cmd === 'plan' || cmd === 'agent' || cmd === 'edit') {
		// '/edit' is a legacy alias for the mode that Plan replaced.
		effects.setMode(cmd === 'edit' ? 'plan' : cmd);
		return rest ? { handled: true, sendRest: rest } : { handled: true };
	}
	if (cmd === 'auto') {
		effects.setAutoProvider();
		effects.setMode('agent');
		return rest ? { handled: true, sendRest: rest } : { handled: true };
	}
	if (SLASH_INLINE.includes(cmd)) {
		if (!rest && !attached) {
			effects.reply(`Name a file or paste the code after the command, for example \`/${cmd} @src/app.ts\`.`);
			return { handled: true };
		}
		return { handled: true, sendRest: rest ? `${CODE_PROMPTS[cmd]}\n\n${rest}` : CODE_PROMPTS[cmd], once: cmd === 'explain' ? 'ask' : 'agent' };
	}
	if (cmd === 'skills') {
		effects.reply(buildSkillsText(effects.listSkills()));
		return { handled: true };
	}
	if (cmd === 'skill') {
		const word = rest.toLowerCase();
		if (word === 'new' || word === 'create') {
			if (remote) {
				return { handled: true, denied: true };
			}
			effects.createSkill();
			return { handled: true };
		}
		if (word === 'off' || word === 'none') {
			effects.setSkill('');
			return { handled: true };
		}
		// Skill ids are case-sensitive (they come from file and directory names), so the
		// typed id is matched without regard to case but resolved to the real one.
		const known = effects.listSkills().skills.find(s => s.id.toLowerCase() === word);
		effects.setSkill(known ? known.id : rest);
		return { handled: true };
	}
	if (cmd === 'mcp') {
		if (remote) {
			return { handled: true, denied: true };
		}
		const sub = rest.split(/\s+/, 1)[0].toLowerCase();
		if (sub === 'add') {
			effects.mcpAdd();
			return { handled: true };
		}
		if (sub === 'reconnect') {
			effects.reply('Reconnecting MCP servers…');
			effects.mcpReconnect();
			return { handled: true };
		}
		effects.openMcpSettings();
		return { handled: true };
	}
	return { handled: false }; // unknown (or /history, /enhance) — caller treats as a normal message
}
