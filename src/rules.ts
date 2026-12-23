/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { projectFolders } from './projectFolders';
import * as vscode from 'vscode';

/** Most characters of rules sent with every request, where the model has room for them. */
const MAX_RULES_CHARS = 32_000;
/** The least they are cut to for a smaller model; below that the compact prompt takes over. */
const MIN_RULES_CHARS = 12_000;
/** The share of a request's budget the rules may take, at four characters a token. */
const RULES_SHARE = 0.15;

/** How many characters of rules fit a model whose requests may hold `budgetTokens`; the most there may be when that is not known. */
export function rulesLimit(budgetTokens?: number): number {
	return budgetTokens && budgetTokens > 0 ? Math.max(MIN_RULES_CHARS, Math.min(MAX_RULES_CHARS, Math.floor(budgetTokens * 4 * RULES_SHARE))) : MAX_RULES_CHARS;
}

/**
 * Assembles the always-on "rules" that steer the assistant: the `stormcoder.rules` setting
 * plus any auto-discovered rule files in the workspace (e.g. `AGENTS.md`,
 * `.github/copilot-instructions.md`, `.cursorrules`). Read fresh on each request so edits
 * take effect immediately. These are soft guidance (prompt-level); hard limits live in
 * `agent/guardrails.ts`.
 */
export class RulesProvider {
	/** Returns the combined rules block, at most `maxChars` long, or '' if none are configured. */
	async getRules(maxChars = MAX_RULES_CHARS): Promise<string> {
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		const parts: { label: string; text: string }[] = [];

		const inline = cfg.get<string>('rules')?.trim();
		if (inline) {
			parts.push({ label: 'your own rules setting', text: inline });
		}

		const fileNames = cfg.get<string[]>('ruleFiles') ?? [];
		// Every workspace folder is probed, not just the first. A multi-root workspace is
		// several projects, and the rules of the second one are exactly as binding as the
		// first's — reading only `workspaceFolders[0]` silently ignored them. The folder is
		// named in the heading when there is more than one, so the model can tell whose
		// rules it is reading. (`detectVerificationCommands` already probes all folders;
		// this brings rule discovery in line with it.)
		// The project's rules, also for a chat working in its own worktree: `.stormcoder/` is
		// not checked in, so a worktree has no copy of it.
		const folders = projectFolders() ?? [];
		for (const folder of folders) {
			// Many projects keep AGENTS.md and CLAUDE.md with the same text, or one that only points at
			// the other: said once, it costs half as much and leaves the room to what is different.
			const seen = new Set<string>();
			for (const name of fileNames) {
				if (!isInsideFolder(name)) {
					this.warnOutside(name);
					continue;
				}
				const text = await this.tryReadFile(folder.uri, name);
				const same = text?.replace(/\r\n/g, '\n');
				if (text && same && !seen.has(same) && !onlyPointsAt(same, fileNames)) {
					seen.add(same);
					const label = folders.length > 1 ? `${folder.name}/${name}` : name;
					parts.push({ label, text: `# Rules from ${label}\n${text}` });
				}
			}
		}

		return this.fit(parts, maxChars);
	}

	/** Joins the rules within `maxChars`, cutting between lines, and says once what had to be left out. */
	private fit(parts: readonly { label: string; text: string }[], maxChars: number): string {
		const kept: string[] = [];
		const cut: string[] = [];
		let left = maxChars;
		for (const { label, text } of parts) {
			if (text.length <= left) {
				kept.push(text);
				left -= text.length;
				continue;
			}
			const upTo = text.lastIndexOf('\n', left);
			const shown = left < 200 ? '' : text.slice(0, upTo > left / 2 ? upTo : left);
			if (shown) {
				kept.push(`${shown}\n\n…[${label} was cut here: it is longer than fits. Read the file for the rest.]`);
				cut.push(`${label} (the first ${shown.split('\n').length} of ${text.split('\n').length} lines are used)`);
			} else {
				cut.push(`${label} (not used at all)`);
			}
			left = 0;
		}
		const note = cut.join(', ');
		if (note && !this.warnedNames.has(note)) {
			this.warnedNames.add(note);
			void vscode.window.showWarningMessage(`The project's rules are longer than the ${Math.round(maxChars / 1000)},000 characters sent with each message: ${note}. Shorten them, or move details into AGENTS.md files in the folders they are about.`);
		}
		return kept.join('\n\n').trim();
	}

	/**
	 * Composes a full system prompt: the base/identity prompt leads, with project rules
	 * appended after it. Used as the foundation every mode builds on.
	 */
	async composeSystem(base: string): Promise<string> {
		return appendRules(base, await this.getRules());
	}

	private readonly warnedNames = new Set<string>();

	/** Says once per name why a `ruleFiles` entry was ignored, instead of silently dropping it. */
	private warnOutside(name: string): void {
		if (!this.warnedNames.has(name)) {
			this.warnedNames.add(name);
			void vscode.window.showWarningMessage(`stormcoder.ruleFiles: "${name}" was ignored; rule files must be inside the workspace folder (no absolute paths or "..").`);
		}
	}

	private async tryReadFile(root: vscode.Uri, name: string): Promise<string | undefined> {
		try {
			const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, name));
			return decodeText(bytes).trim() || undefined;
		} catch {
			return undefined; // file not present — that's fine
		}
	}
}

/** A text file's content; PowerShell 5 writes UTF-16 when a file is made with `>`. */
function decodeText(bytes: Uint8Array): string {
	const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
	return new TextDecoder(utf16).decode(bytes);
}

/** Whether a rules file says nothing but "see that other one" (`@AGENTS.md`), which is read anyway. */
function onlyPointsAt(text: string, fileNames: readonly string[]): boolean {
	const lines = text.split('\n').filter(line => line.trim() && !/^#/.test(line.trim()));
	return lines.length > 0 && lines.every(line => /^@/.test(line.trim()) && fileNames.includes(line.trim().slice(1).replace(/^\.\//, '')));
}

/**
 * Whether a `ruleFiles` entry stays inside the workspace folder it is resolved against.
 * Rules are injected into the system prompt, so an entry like `../../.ssh/id_rsa` must not
 * be able to read outside the project.
 */
export function isInsideFolder(name: unknown): boolean {
	if (typeof name !== 'string' || !name || /^([a-zA-Z]:)?[\\/]/.test(name) || name.includes('\0')) {
		return false;
	}
	let depth = 0;
	for (const part of name.split(/[\\/]+/)) {
		if (part === '..') {
			if (--depth < 0) {
				return false;
			}
		} else if (part && part !== '.') {
			depth++;
		}
	}
	return true;
}

/**
 * Rules cap for the compact system prompt, sent when a model's per-request budget cannot
 * carry the full prompt. Earlier sources win, as with {@link MAX_RULES_CHARS}, so the
 * `stormcoder.ruleFiles` order still decides what survives.
 */
export const COMPACT_RULES_CHARS = 2_000;

/** `base` followed by the rules block (from {@link RulesProvider.getRules}), capped to `maxChars` when given. */
export function appendRules(base: string, rules: string, maxChars?: number): string {
	const text = maxChars === undefined ? rules : capRules(rules, maxChars, '…[rules truncated to fit this model\'s request budget]');
	return text ? `${base}\n\n## Project rules (must follow)\n${text}` : base;
}

function capRules(rules: string, maxChars: number, marker: string): string {
	return rules.length > maxChars ? `${rules.slice(0, maxChars)}\n\n${marker}` : rules;
}
