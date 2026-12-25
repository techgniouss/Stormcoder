/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawnSync } from 'child_process';
import { randomBytes } from 'crypto';

/** The variable that marks every process a Git Bash command starts, so all of them can be found again. */
const MARK = 'STORMCODER_COMMAND';

/** How often what is left of a stopped command is looked for, and how many looks in a row must find nothing. */
const MAX_LOOKS = 10;
const QUIET_LOOKS = 2;
const LOOK_TIMEOUT_MS = 15_000;
/** What a look prints at its end. One that did not get there says nothing about what is left. */
const LOOKED = 'looked';
/** Longest an app that is quitting is held up by the commands it ends. */
const QUIT_TIMEOUT_MS = 8_000;

/** Prints the Windows process id of every Git Bash process whose environment holds one of the marks given. */
const SCAN = 'for p in /proc/[0-9]*; do e=(); mapfile -d "" -t e 2>/dev/null <"$p/environ" || continue; '
	+ `for v in "\${e[@]}"; do case "$v" in ${MARK}=*) for m in "$@"; do if [ "$v" = "$m" ]; then read -r w <"$p/winpid" && echo "$w"; fi; done; break;; esac; done; done 2>/dev/null; echo ${LOOKED}`;

/** What is known of a command started through {@link startMarked}, to find what it left behind. */
interface Started {
	readonly bash?: string;
	readonly mark?: string;
	readonly startedAt: number;
	exitedAt?: number;
	/** Its end is being seen to right now. */
	ending?: Ending;
}

const started = new WeakMap<ChildProcess, Started>();

/** Commands being ended, with what was found of them so far. */
export interface Ending {
	readonly children: readonly ChildProcess[];
	readonly bash?: string;
	readonly marks: readonly string[];
	/** Nothing made before this belongs to them. */
	readonly since: number;
	/**
	 * Process ids that were theirs, with the time in which a child of that id is theirs too. Windows
	 * goes on naming an ended process as the parent of whatever it started, and gives its id to a
	 * stranger sooner or later, so no id counts for longer than it is known to have been theirs.
	 */
	readonly gone: Map<string, { readonly from: number; readonly until: number }>;
}

/** Ends that are still being seen to; quitting has to finish them. */
const unfinished = new Set<Ending>();

/** A program to run and wait for. */
export interface Step { readonly file: string; readonly args: readonly string[] }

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
 * nothing reaps them, so there {@link endingSteps} goes after them. Elsewhere the command runs as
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
	if (known?.ending) {
		return; // it goes on until nothing is left
	}
	const ending = endingOf([child]);
	if (known) {
		known.ending = ending;
	}
	unfinished.add(ending);
	void endInBackground(ending).finally(() => {
		unfinished.delete(ending);
		if (known) {
			known.ending = undefined;
		}
	});
}

async function endInBackground(ending: Ending): Promise<void> {
	const steps = endingSteps(ending, QUIET_LOOKS);
	for (let next = steps.next(); !next.done;) {
		next = steps.next(await Promise.all(next.value.map(run)));
	}
}

/** What a program printed; '' when it cannot be started. */
function run(step: Step): Promise<string> {
	return new Promise(resolve => {
		try {
			execFile(step.file, step.args, { windowsHide: true, timeout: LOOK_TIMEOUT_MS, env: plainEnv() }, (_err, stdout) => resolve(String(stdout ?? '')));
		} catch {
			resolve(''); // a program the system's policy forbids throws instead of reporting back
		}
	});
}

/** The environment without the module folders of a newer PowerShell, from which Windows' own cannot load its commands. */
function plainEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'));
}

/**
 * {@link killTree} for a process that is about to exit itself and cannot wait for anything to
 * start. All commands at once, so quitting does not pay for each of them in turn, and with them
 * the ones whose end is still being seen to.
 */
export function killTreesNow(children: readonly ChildProcess[]): void {
	const running = children.filter(c => c.pid !== undefined);
	if (process.platform !== 'win32') {
		running.forEach(c => killGroup(c, 'SIGKILL'));
		return;
	}
	const before = [...unfinished];
	if (!running.length && !before.length) {
		return;
	}
	const now = endingOf([...new Set([...running, ...before.flatMap(e => e.children)])]);
	for (const e of before) {
		e.gone.forEach((time, pid) => now.gone.set(pid, time));
	}
	const deadline = Date.now() + QUIT_TIMEOUT_MS;
	const steps = endingSteps(now, 1);
	for (let next = steps.next(); !next.done && Date.now() < deadline;) {
		next = steps.next(next.value.map(step => {
			const left = deadline - Date.now();
			// A look never takes all of it: what it finds has to be ended too.
			const timeout = step.file === 'taskkill' ? left : Math.min(left, Math.max(500, Math.floor(left / 2)));
			return left > 0 ? String(spawnSync(step.file, step.args, { windowsHide: true, timeout, env: plainEnv() }).stdout ?? '') : '';
		}));
	}
}

function endingOf(children: readonly ChildProcess[]): Ending {
	const known = children.map(c => started.get(c));
	return {
		children,
		bash: known.find(k => k?.bash)?.bash,
		marks: known.flatMap(k => k?.mark ?? []),
		since: Math.min(...known.map(k => k?.startedAt ?? Date.now())),
		// A shell that still runs is added once it has been ended.
		gone: new Map(children.flatMap((c, i) => {
			const k = known[i];
			return k?.exitedAt === undefined ? [] : [[String(c.pid), { from: k.startedAt, until: k.exitedAt }] as const];
		})),
	};
}

/**
 * The programs that end a command on Windows, step by step; each step gets what the one before it
 * printed. `taskkill /T` takes what belongs to the shell at that moment. It misses two things, so
 * what is left is looked for until {@link QUIET_LOOKS} looks in a row find nothing:
 *  - what a Git Bash program became when it replaced itself, found by its mark;
 *  - what a process was starting while it was being ended. npm starts cmd, and that starts node, and a
 *    Stop in between left the newest one running. Windows still names the ended process as its parent.
 */
export function* endingSteps(ending: Ending, quietLooks: number): Generator<readonly Step[], void, readonly string[]> {
	const kill = (pids: readonly string[]): Step => ({ file: 'taskkill', args: [...pids.flatMap(pid => ['/pid', pid]), '/T', '/F'] });
	/**
	 * Taskkill names each process it ended and its parent. The parent can be this app, which is
	 * nobody's leftover. What such a process started before this taskkill, that one saw itself.
	 */
	const note = (pids: readonly string[], printed: string, from: number): void => {
		const until = Date.now();
		// Found again: the taskkill before did not end it, so it was still theirs until now.
		for (const pid of pids) {
			ending.gone.set(pid, { from: ending.gone.get(pid)?.from ?? from, until });
		}
		for (const pid of printed.match(/\d+/g) ?? []) {
			if (pid !== String(process.pid) && !ending.gone.has(pid)) {
				ending.gone.set(pid, { from, until });
			}
		}
	};
	const roots = ending.children.filter(stillRuns);
	if (roots.length) {
		const from = Date.now();
		const printed = (yield [kill(roots.map(c => String(c.pid)))])[0] ?? '';
		// Taskkill was refused or is missing: the shell itself can still be ended from here.
		roots.filter(stillRuns).forEach(c => c.kill());
		for (const c of roots) {
			ending.gone.set(String(c.pid), { from: started.get(c)?.startedAt ?? from, until: started.get(c)?.exitedAt ?? Date.now() });
		}
		note([], printed, from);
	}
	for (let look = 0, quiet = 0; look < MAX_LOOKS && quiet < quietLooks; look++) {
		const printed = yield [
			...(ending.bash && ending.marks.length ? [{ file: ending.bash, args: ['--noprofile', '--norc', '-c', SCAN, 'scan', ...ending.marks] }] : []),
			{ file: powerShell(), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', leftoverScript(ending)] },
		];
		const pids = [...new Set(printed.flatMap(text => text.split(/\s+/).filter(word => /^\d+$/.test(word))))].filter(pid => pid !== String(process.pid));
		if (pids.length) {
			quiet = 0;
			const from = Date.now();
			note(pids, (yield [kill(pids)])[0] ?? '', from);
		} else if (printed.every(text => text.includes(LOOKED))) {
			quiet++;
		}
	}
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		process.kill(-child.pid!, signal);
	} catch {
		child.kill(signal);
	}
}

/** Once a process has ended its id can belong to a stranger, so it must not be killed by it. */
function stillRuns(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function powerShell(): string {
	return `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/**
 * Prints the ids of what the processes in `gone` left running: made by one of them, in its time.
 * Also the helpers with which Git Bash makes a program's hidden console. One whose program was
 * stopped in that very moment waits for it for ever, with the project folder in use. Windows can
 * put `\\?\` before a helper's path.
 */
function leftoverScript(ending: Ending): string {
	const git = ending.bash?.replace(/\//g, '\\').replace(/(\\usr)?\\bin\\[^\\]+$/i, '\\').replace(/'/g, "''");
	return `$gone = @{${[...ending.gone].map(([pid, { from, until }]) => `'${pid}'=@(${from - 5},${until})`).join(';')}}; $made = @{}; `
		+ '$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,ExecutablePath -ErrorAction Stop | Where-Object { $_.CreationDate } | ForEach-Object { '
		+ '$t = ($_.CreationDate.ToUniversalTime().Ticks - 621355968000000000) / 10000; $made[[string]$_.ProcessId] = $t; '
		+ '@{ id = [string]$_.ProcessId; parent = [string]$_.ParentProcessId; made = $t; name = $_.Name; path = [string]$_.ExecutablePath } }); '
		+ `foreach ($p in $all) { if ($p.made -lt ${ending.since - 5}) { continue }; `
		// A parent that is younger than its child is a stranger with a used id.
		+ '$orphan = -not $made.ContainsKey($p.parent) -or $made[$p.parent] -gt $p.made; '
		+ '$time = $gone[$p.parent]; if ($orphan -and $time -and $p.made -ge $time[0] -and $p.made -le $time[1]) { $p.id }'
		+ (git ? ` elseif ($orphan -and $p.name -eq 'cygwin-console-helper.exe' -and ($p.path -replace '^\\\\\\\\\\?\\\\', '').StartsWith('${git}', 'OrdinalIgnoreCase')) { $p.id }` : '')
		+ ` }; '${LOOKED}'`;
}
