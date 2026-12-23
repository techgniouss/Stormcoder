/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawn, spawnSync } from 'child_process';
import { randomBytes } from 'crypto';

/** The variable that marks every process a Git Bash command starts, so all of them can be found again. */
const MARK = 'STORMCODER_COMMAND';

/** Looks for marked processes at most this often: one that was just being started shows up in the next look. */
const MAX_SCANS = 4;
const SCAN_TIMEOUT_MS = 5_000;

/** Prints the Windows process id of every Git Bash process whose environment holds `$1`. */
const SCAN = 'for p in /proc/[0-9]*; do e=(); mapfile -d "" -t e 2>/dev/null <"$p/environ" || continue; '
	+ 'for v in "${e[@]}"; do if [ "$v" = "$1" ]; then read -r w <"$p/winpid" && echo "$w"; break; fi; done; done 2>/dev/null; exit 0';

/** How the commands started through Git Bash can be found again. */
const marked = new WeakMap<ChildProcess, { readonly bash: string; readonly mark: string }>();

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
	if (process.platform !== 'win32' || !shell || !/(^|[\\/])(ba)?sh(\.exe)?$/i.test(shell)) {
		return start(undefined);
	}
	const id = randomBytes(8).toString('hex');
	const child = start({ ...process.env, [MARK]: id });
	marked.set(child, { bash: shell, mark: `${MARK}=${id}` });
	return child;
}

/**
 * Ends a command and every process it started. `child.kill()` ends only the shell the command
 * runs in: its children (npm, then node, then the test runner) survive it, and on Windows
 * nothing reaps them. `taskkill /T` takes the tree there, together with the marked processes of a
 * Git Bash command; elsewhere the command runs as the leader of its own process group, which a
 * negative pid signals as a whole.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
	if (child.pid === undefined) {
		return;
	}
	if (process.platform !== 'win32') {
		try {
			process.kill(-child.pid, signal);
		} catch {
			child.kill(signal);
		}
		return;
	}
	if (stillRuns(child)) {
		spawn('taskkill', killArgs([String(child.pid)]), { windowsHide: true }).on('error', () => child.kill());
	}
	const found = marked.get(child);
	const scan = (round: number): void => {
		if (!found || round >= MAX_SCANS) {
			return;
		}
		execFile(found.bash, scanArgs(found.mark), { windowsHide: true, timeout: SCAN_TIMEOUT_MS }, (_err, stdout) => {
			const pids = pidsIn(String(stdout));
			if (pids.length) {
				execFile('taskkill', killArgs(pids), { windowsHide: true }, () => scan(round + 1));
			}
		});
	};
	scan(0);
}

/** {@link killTree} for a process that is about to exit itself and cannot wait for anything to start. */
export function killTreeNow(child: ChildProcess): void {
	if (process.platform !== 'win32' || child.pid === undefined) {
		killTree(child, 'SIGKILL');
		return;
	}
	const options = { windowsHide: true, timeout: SCAN_TIMEOUT_MS };
	if (stillRuns(child)) {
		spawnSync('taskkill', killArgs([String(child.pid)]), options);
	}
	const found = marked.get(child);
	for (let round = 0; found && round < MAX_SCANS; round++) {
		const pids = pidsIn(String(spawnSync(found.bash, scanArgs(found.mark), options).stdout ?? ''));
		if (!pids.length) {
			return;
		}
		spawnSync('taskkill', killArgs(pids), options);
	}
}

/** Once a process has ended its id can belong to a stranger, so it must not be killed by it. */
function stillRuns(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function killArgs(pids: readonly string[]): string[] {
	return [...pids.flatMap(pid => ['/pid', pid]), '/T', '/F'];
}

function scanArgs(mark: string): string[] {
	return ['--noprofile', '--norc', '-c', SCAN, 'scan', mark];
}

function pidsIn(text: string): string[] {
	return text.split(/\s+/).filter(word => /^\d+$/.test(word));
}
