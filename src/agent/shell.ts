/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, lstatSync } from 'fs';
import { win32 } from 'path';

/** A resolved shell for `run_command`, and how to describe it to the model. */
export interface ResolvedShell {
	/** Passed to `spawn`'s `shell` option; undefined means the platform default. */
	readonly path: string | undefined;
	/** One line for the environment snapshot, telling the model which syntax to write. */
	readonly description: string;
}

/**
 * Candidate Git-for-Windows Bash locations, in the order the installers use them.
 * `bin/bash.exe` rather than `usr/bin/bash.exe`: the former sets up the MSYS PATH, so
 * `ls`, `grep`, `sed` and friends resolve — which is the entire point of choosing it.
 */
function gitBashCandidates(): string[] {
	const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
	const paths: string[] = [];
	for (const root of roots) {
		if (root) {
			paths.push(`${root}\\Git\\bin\\bash.exe`);
			paths.push(`${root}\\Programs\\Git\\bin\\bash.exe`);
		}
	}
	// A Git installed somewhere else still puts `git.exe` on PATH, in `cmd` or `bin` beside `bin\\bash.exe`.
	// Never a bare `bash.exe` from PATH: the one in System32 starts WSL, a different machine.
	for (const dir of pathFolders()) {
		if (/[\\/](cmd|bin|mingw64[\\/]bin)[\\/]?$/i.test(dir) && existsSync(win32.join(dir, 'git.exe'))) {
			paths.push(win32.join(dir.replace(/[\\/](cmd|bin|mingw64[\\/]bin)[\\/]?$/i, ''), 'bin', 'bash.exe'));
		}
	}
	return paths;
}

function pathFolders(): string[] {
	return (process.env.PATH ?? process.env.Path ?? '').split(win32.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

/** Where PowerShell 7 lives: its own folder, or PATH (a Store install is an alias `existsSync` cannot see). */
function modernPowerShell(): string | undefined {
	const roots = [process.env.ProgramW6432, process.env.ProgramFiles].filter((d): d is string => !!d);
	const candidates = [...roots.map(d => win32.join(d, 'PowerShell', '7', 'pwsh.exe')), ...pathFolders().map(d => win32.join(d, 'pwsh.exe'))];
	return candidates.find(file => {
		try {
			lstatSync(file);
			return true;
		} catch {
			return false;
		}
	});
}

/** Which PowerShell `path` is, or undefined for any other shell. */
function powerShellKind(path: string | undefined): 'pwsh' | 'powershell' | undefined {
	const name = /(?:^|[\\/])(pwsh|powershell)(?:\.exe)?$/i.exec(path ?? '')?.[1]?.toLowerCase();
	return name === 'pwsh' || name === 'powershell' ? name : undefined;
}

/**
 * Makes PowerShell print UTF-8 instead of the console's old code page, so accented letters and
 * box drawing in a build log arrive readable. Guarded: a process without a console refuses.
 */
const POWERSHELL_UTF8 = 'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch { }\n';
/**
 * `-Command` turns every failure into exit code 1. This passes on the code the program really
 * returned. On its own line, so a command that ends in a comment does not swallow it. Windows
 * PowerShell 5.1 also calls a program that wrote to a redirected stderr (`2>&1`) a failure when it
 * exited with 0; the kind of its last error tells that case apart.
 */
const POWERSHELL_EXIT = '\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; '
	+ 'if ($LASTEXITCODE -eq 0 -and $Error.Count -and "$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*") { exit 0 }; exit 1 }';

/**
 * The exact program and arguments for a command that must not go through Node's own `shell`
 * option, or undefined when that option is right. Only PowerShell needs it: Node starts it with
 * the user's profile loaded, which is slow, can print or prompt, and can redefine commands. The
 * arguments follow DeepSeek Harness's PowerShell runner.
 */
export function shellLaunch(shell: string | undefined, command: string): { readonly file: string; readonly args: string[] } | undefined {
	return shell && powerShellKind(shell)
		? { file: shell, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${POWERSHELL_UTF8}${command}${POWERSHELL_EXIT}`] }
		: undefined;
}

let cached: ResolvedShell | undefined;

/**
 * The shell `run_command` executes through.
 *
 * On Windows the platform default is `cmd.exe`, and that was a standing tax on every run:
 * models write POSIX (`ls`, `grep`, `cat x | head`, `2>/dev/null`, `$(…)`) by overwhelming
 * default, cmd.exe rejects all of it, and the model spends steps rediscovering that instead
 * of doing the task. Git Bash ships with the Git that VS Code already requires, so preferring
 * it when present makes the commands models actually emit simply work. PowerShell (7, then the 5.1
 * every Windows has) is the fallback — still far more capable than cmd.exe — and cmd.exe is only reached when neither
 * exists.
 *
 * An explicit `stormcoder.agent.shell` always wins and is never probed.
 */
export function resolveAgentShell(configured: string): ResolvedShell {
	const explicit = configured.trim();
	if (explicit) {
		return { path: explicit, description: `${explicit} (set by stormcoder.agent.shell)` };
	}
	if (process.platform !== 'win32') {
		return { path: undefined, description: '/bin/sh (POSIX)' };
	}
	if (!cached) {
		cached = probeWindowsShell();
	}
	return cached;
}

/** Resets the memoized Windows probe. Test seam; also lets a settings change re-probe. */
export function resetShellCache(): void {
	cached = undefined;
}

function probeWindowsShell(): ResolvedShell {
	for (const candidate of gitBashCandidates()) {
		if (existsSync(candidate)) {
			return {
				path: candidate,
				description: 'Git Bash on Windows — write POSIX shell syntax (ls, grep, cat, pipes, 2>&1). '
					+ 'Paths use forward slashes; a Windows drive path like C:/repo/src works as-is.',
			};
		}
	}
	const pwsh = modernPowerShell();
	if (pwsh) {
		return {
			path: pwsh,
			description: 'PowerShell 7 — write PowerShell syntax. `&&` and `||` work. No `head`/`tail`/`grep` — '
				+ 'use `Select-Object -First N`, `-Last N`, `Select-String`.',
		};
	}
	const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
	if (existsSync(powershell)) {
		return {
			path: powershell,
			description: 'Windows PowerShell — write PowerShell syntax. `&&` and `||` do NOT work: '
				+ 'use `;` to chain, or `if ($?) { … }` to chain on success. No `head`/`tail`/`grep` — '
				+ 'use `Select-Object -First N`, `-Last N`, `Select-String`.',
		};
	}
	return { path: undefined, description: 'cmd.exe (Windows) — use Windows command syntax, not POSIX' };
}
