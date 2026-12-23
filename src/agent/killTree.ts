/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawnSync } from 'child_process';
import { randomBytes } from 'crypto';

/** The variable that marks every process a Git Bash command starts, so all of them can be found again. */
const MARK = 'STORMCODER_COMMAND';

/** Looks for marked processes at most this often: one that was just being started shows up in the next look. */
const MAX_SCANS = 4;
const SCAN_TIMEOUT_MS = 5_000;

/** Prints the Windows process id of every Git Bash process whose environment holds one of the marks given. */
const SCAN = 'for p in /proc/[0-9]*; do e=(); mapfile -d "" -t e 2>/dev/null <"$p/environ" || continue; '
	+ `for v in "\${e[@]}"; do case "$v" in ${MARK}=*) for m in "$@"; do if [ "$v" = "$m" ]; then read -r w <"$p/winpid" && echo "$w"; fi; done; break;; esac; done; done 2>/dev/null; exit 0`;

/** What is known of a command started through {@link startMarked}, to find what it left behind. */
interface Started {
	readonly bash?: string;
	readonly mark?: string;
	readonly startedAt: number;
	exitedAt?: number;
}

const started = new WeakMap<ChildProcess, Started>();

/**
 * Starts a command with `start`, which gets the environment to use, so that {@link killTree} can
 * end all of it later.
 *
 * Git Bash on Windows needs help with that. When one of its programs replaces itself (`exec`, and
 * so every `npm`, which is a shell script), a new Windows process is made and the old one ends, and
 * Windows then no longer knows which command it came from: `taskkill /T` stopped the shell and left
 * the dev server running. The marker is inherited all the way down and does not get lost.
 */
export function startMarked(shell: string | undefined, start: (env: NodeJS.ProcessEnv | undefined) => ChildProcess): ChildProcess {
	const startedAt = Date.now();
	const inBash = process.platform === 'win32' && !!shell && /(^|[\\/])(ba)?sh(\.exe)?$/i.test(shell);
	const id = inBash ? randomBytes(8).toString('hex') : undefined;
	const child = start(id ? { ...process.env, [MARK]: id } : undefined);
	const known: Started = { startedAt, ...(id ? { bash: shell, mark: `${MARK}=${id}` } : {}) };
	started.set(child, known);
	child.once('exit', () => { known.exitedAt = Date.now(); });
	return child;
}

/**
 * Ends a command and every process it started. `child.kill()` ends only the shell the command
 * runs in: its children (npm, then node, then the test runner) survive it, and on Windows
 * nothing reaps them. `taskkill /T` takes the tree there, together with the marked processes of a
 * Git Bash command and what an ended PowerShell or cmd left behind; elsewhere the command runs as
 * the leader of its own process group, which a negative pid signals as a whole.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
	if (child.pid === undefined) {
		return;
	}
	if (process.platform !== 'win32') {
		killGroup(child, signal);
		return;
	}
	const known = started.get(child);
	if (stillRuns(child)) {
		execFile('taskkill', killArgs([String(child.pid)]), { windowsHide: true }, err => {
			if (err && stillRuns(child)) {
				child.kill();
			}
		});
	} else if (known && !known.mark) {
		execFile(powerShell(), orphanArgs(child.pid, known), { windowsHide: true, timeout: SCAN_TIMEOUT_MS }, (_err, stdout) => {
			const pids = pidsIn(String(stdout));
			if (pids.length) {
				execFile('taskkill', killArgs(pids), { windowsHide: true }, () => undefined);
			}
		});
	}
	const { bash, mark } = known ?? {};
	const scan = (round: number): void => {
		if (!bash || !mark) {
			return;
		}
		if (round >= MAX_SCANS) {
			endHelpers(bash, known!.startedAt);
			return;
		}
		execFile(bash, scanArgs([mark]), { windowsHide: true, timeout: SCAN_TIMEOUT_MS }, (_err, stdout) => {
			const pids = pidsIn(String(stdout));
			if (pids.length) {
				execFile('taskkill', killArgs(pids), { windowsHide: true }, () => scan(round + 1));
			} else {
				endHelpers(bash, known!.startedAt);
			}
		});
	};
	scan(0);
}

/**
 * {@link killTree} for a process that is about to exit itself and cannot wait for anything to
 * start. All commands at once, so quitting does not pay for each of them in turn.
 */
export function killTreesNow(children: readonly ChildProcess[]): void {
	const running = children.filter(c => c.pid !== undefined);
	if (process.platform !== 'win32') {
		running.forEach(c => killGroup(c, 'SIGKILL'));
		return;
	}
	const options = { windowsHide: true, timeout: SCAN_TIMEOUT_MS };
	const roots = running.filter(stillRuns).map(c => String(c.pid));
	const orphans = running.flatMap(c => {
		const known = started.get(c);
		return stillRuns(c) || !known || known.mark ? [] : pidsIn(String(spawnSync(powerShell(), orphanArgs(c.pid!, known), options).stdout ?? ''));
	});
	if (roots.length || orphans.length) {
		spawnSync('taskkill', killArgs([...roots, ...orphans]), options);
	}
	const bash = running.map(c => started.get(c)?.bash).find(b => b !== undefined);
	const marks = running.map(c => started.get(c)?.mark).filter((m): m is string => m !== undefined);
	for (let round = 0; bash && round < MAX_SCANS; round++) {
		const pids = pidsIn(String(spawnSync(bash, scanArgs(marks), options).stdout ?? ''));
		if (!pids.length) {
			return;
		}
		spawnSync('taskkill', killArgs(pids), options);
	}
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		process.kill(-child.pid!, signal);
	} catch {
		child.kill(signal);
	}
}

/**
 * Git Bash makes each program's hidden console with a small helper that waits for that program. One
 * whose program was stopped in that very moment waits for ever, and keeps the project folder in use.
 * Only helpers of this Git, made since the command started, whose program is gone.
 */
function endHelpers(bash: string, since: number): void {
	execFile(powerShell(), helperArgs(bash, since), { windowsHide: true, timeout: SCAN_TIMEOUT_MS }, (_err, stdout) => {
		const pids = pidsIn(String(stdout));
		if (pids.length) {
			execFile('taskkill', killArgs(pids), { windowsHide: true }, () => undefined);
		}
	});
}

function helperArgs(bash: string, since: number): string[] {
	const git = bash.replace(/\//g, '\\').replace(/(\\usr)?\\bin\\[^\\]+$/i, '\\').replace(/'/g, "''");
	return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
		`Get-CimInstance Win32_Process -Filter "Name='cygwin-console-helper.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${git}', 'OrdinalIgnoreCase') -and ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -ge ${since - 5} -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) } | ForEach-Object { $_.ProcessId }`];
}

/** Once a process has ended its id can belong to a stranger, so it must not be killed by it. */
function stillRuns(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function killArgs(pids: readonly string[]): string[] {
	return [...pids.flatMap(pid => ['/pid', pid]), '/T', '/F'];
}

function scanArgs(marks: readonly string[]): string[] {
	return ['--noprofile', '--norc', '-c', SCAN, 'scan', ...marks];
}

function powerShell(): string {
	return `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/**
 * Finds what an ended shell left running: Windows still names it as their parent. Only processes
 * made while that shell lived, since its id may have gone to another program afterwards.
 */
function orphanArgs(pid: number, known: Started): string[] {
	return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
		`Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Where-Object { $t = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); $t -ge ${known.startedAt - 5} -and $t -le ${known.exitedAt ?? Date.now()} } | ForEach-Object { $_.ProcessId }`];
}

function pidsIn(text: string): string[] {
	return text.split(/\s+/).filter(word => /^\d+$/.test(word));
}
