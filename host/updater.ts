/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Where an update stands, as the shell shows it:
 * - `idle`: nothing to report; `checking`: asking GitHub; `uptodate`: asked, nothing newer.
 * - `downloading`: a newer release was found and is being fetched in the background.
 * - `ready`: downloaded; installing restarts the app. It also installs when the app next quits.
 * - `available`: a newer release exists and is not on this machine ready to go; `why` says what
 *   stands in the way. The release page is offered, and for a failed download another try.
 * - `error`: the last check failed. Only a manual check is reported to the person.
 */
export type UpdateStatus = 'idle' | 'checking' | 'uptodate' | 'downloading' | 'ready' | 'available' | 'error';

/**
 * Why a release is only `available`: this install cannot update itself (a .deb, a dev run),
 * its download failed, or it could not be installed (a signature the OS refuses, a folder
 * that cannot be written).
 */
export type UpdateObstacle = 'unsupported' | 'download' | 'install';

export interface UpdateState {
	status: UpdateStatus;
	/** Set with `available`. */
	why?: UpdateObstacle;
	/** The running version. */
	current: string;
	/** The newer version, once known. */
	version?: string;
	/** Download progress, 0 to 100. */
	percent?: number;
	/** Where the release notes live on GitHub. */
	releaseUrl?: string;
	error?: string;
	/** Whether the check in progress or just finished was asked for by the person (so the shell tells them the result). */
	manual: boolean;
	/** Bumps on every change, so a repeated "up to date" answer still reaches the shell. */
	seq: number;
	checkedAt?: number;
}

/** The slice of `electron-updater`'s `autoUpdater` this service uses, so tests can stand one in. */
export interface UpdaterBackend {
	autoDownload: boolean;
	autoInstallOnAppQuit: boolean;
	on(event: 'update-available' | 'update-not-available' | 'update-downloaded' | 'download-progress' | 'error', listener: (...args: any[]) => void): unknown;
	checkForUpdates(): Promise<unknown>;
	quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdaterOptions {
	/** Creates the backend on first use (loading `electron-updater` is deferred until it is needed). */
	backend(): Promise<UpdaterBackend>;
	/** The running version. */
	version: string;
	/** Only an installed build can update itself; a dev run still reports "can't check" honestly. */
	canSelfUpdate: boolean;
	/** `owner/name` of the GitHub repository whose releases are the source of updates. */
	repo: string;
	/** Runs before the app quits to install, so the engine shuts down cleanly first. */
	beforeInstall?(): Promise<void>;
	/** Runs when the installer did not start after all, so the engine `beforeInstall` stopped can start again. */
	installFailed?(): void | Promise<void>;
	/** How long the app may still be running after the installer was asked to start; past it the install counts as failed. */
	installTimeoutMs?: number;
	/** Fetches the latest release when the install cannot update itself; defaults to the GitHub API. */
	latestRelease?(repo: string): Promise<{ version: string; url: string } | undefined>;
	log?(level: 'info' | 'warn' | 'error', message: string): void;
	/** Background checks: first after `initialDelayMs`, then every `intervalMs`. Zero turns them off. */
	initialDelayMs?: number;
	intervalMs?: number;
	/** The first wait after a check or download that failed; it triples each time, up to `intervalMs`. */
	retryMs?: number;
}

/** Compares dotted versions ("1.10.0" > "1.9.2"); a pre-release suffix sorts below its release. */
export function compareVersions(a: string, b: string): number {
	const parse = (v: string) => {
		const [core, pre] = v.trim().replace(/^v/i, '').replace(/\+.*$/, '').split(/-(.+)/);
		return { nums: core.split('.').map(n => parseInt(n, 10) || 0), pre: pre ?? '' };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d) { return d < 0 ? -1 : 1; }
	}
	if (x.pre === y.pre) { return 0; }
	if (!x.pre) { return 1; }
	if (!y.pre) { return -1; }
	return comparePrerelease(x.pre, y.pre);
}

/**
 * Semver precedence of two pre-release strings: dot-separated identifiers compare left to right,
 * numeric ones numerically (rc.10 > rc.9) and below alphanumeric ones, and a longer list wins a tie.
 */
function comparePrerelease(a: string, b: string): number {
	const x = a.split('.');
	const y = b.split('.');
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if (x[i] === undefined) { return -1; }
		if (y[i] === undefined) { return 1; }
		const xn = /^[0-9]+$/.test(x[i]);
		const yn = /^[0-9]+$/.test(y[i]);
		if (xn && yn) {
			const d = Number(x[i]) - Number(y[i]);
			if (d) { return d < 0 ? -1 : 1; }
		} else if (xn !== yn) {
			return xn ? -1 : 1;
		} else if (x[i] !== y[i]) {
			return x[i] < y[i] ? -1 : 1;
		}
	}
	return 0;
}

async function githubLatest(repo: string): Promise<{ version: string; url: string } | undefined> {
	const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
		headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Stormcoder' },
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) { throw new Error(`GitHub answered ${res.status} when asked for the latest release.`); }
	const json: any = await res.json();
	if (typeof json?.tag_name !== 'string') { return undefined; }
	return { version: json.tag_name.replace(/^v/i, ''), url: typeof json.html_url === 'string' ? json.html_url : `https://github.com/${repo}/releases` };
}

/**
 * Keeps the app current from its GitHub releases. A newer release downloads in the background
 * without asking; the shell is told when it is ready and the person chooses when to restart, or it
 * installs on the next quit. They can also check by hand at any time.
 */
export class UpdateService {
	private current: UpdateState;
	private readonly listeners = new Set<(state: UpdateState) => void>();
	private backend: Promise<UpdaterBackend> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private inflight: Promise<void> | undefined;
	/** Failed background checks and downloads in a row. */
	private failures = 0;
	/** Set while looking for a release newer than the one already waiting to be installed. */
	private lookingPastReady = false;
	private installing: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly opts: UpdaterOptions) {
		this.current = { status: 'idle', current: opts.version, manual: false, seq: 0 };
	}

	state(): UpdateState { return this.current; }

	onChange(listener: (state: UpdateState) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	/** Starts the background schedule. Safe to call once at app start. */
	start(): void {
		const { initialDelayMs = 15_000, intervalMs = 6 * 60 * 60_000, retryMs = 5 * 60_000 } = this.opts;
		if (!initialDelayMs) { return; }
		const tick = (): void => {
			void this.check(false).finally(() => {
				if (intervalMs > 0) {
					const failed = this.current.status === 'error' || (this.current.status === 'available' && this.current.why === 'download');
					this.failures = failed ? this.failures + 1 : 0;
					this.timer = setTimeout(tick, failed ? Math.min(intervalMs, retryMs * 3 ** (this.failures - 1)) : intervalMs);
					this.timer.unref?.();
				}
			});
		};
		this.timer = setTimeout(tick, initialDelayMs);
		this.timer.unref?.();
	}

	stop(): void { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; } }

	private set(patch: Partial<UpdateState>): void {
		this.current = { ...this.current, ...patch, seq: this.current.seq + 1 };
		for (const l of [...this.listeners]) { try { l(this.current); } catch { /* a bad listener must not stop the others */ } }
	}

	/**
	 * Looks for a newer release. Does nothing while one is downloading. With one waiting to be
	 * installed, a manual check reports that again, and a background one looks for a release
	 * newer still, leaving the waiting one offered meanwhile.
	 */
	check(manual: boolean): Promise<void> {
		const s = this.current.status;
		if (s === 'downloading' || this.installing || (s === 'ready' && manual)) {
			if (manual) { this.set({ manual: true }); }
			return Promise.resolve();
		}
		if (!manual && s === 'available' && this.current.why === 'install') {
			// It would be downloaded and refused again every time; a person asking may have fixed the cause.
			return Promise.resolve();
		}
		if (this.inflight) {
			if (manual) { this.set({ manual: true }); }
			return this.inflight;
		}
		this.inflight = (s === 'ready' ? this.lookPastReady() : this.run(manual)).finally(() => { this.inflight = undefined; });
		return this.inflight;
	}

	/** Checks while an update is waiting to be installed. Only a newer release changes anything. */
	private async lookPastReady(): Promise<void> {
		this.lookingPastReady = true;
		try {
			await (await this.getBackend()).checkForUpdates();
		} catch (err) {
			this.opts.log?.('warn', `updater: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.lookingPastReady = false;
		}
	}

	private async run(manual: boolean): Promise<void> {
		const prior = this.current;
		await this.look(manual);
		if (!manual && prior.status === 'available' && this.current.status === 'error') {
			// Being offline for one background check does not make a release that was found go away.
			const { seq: _seq, ...known } = prior;
			this.set({ ...known, manual: false });
		}
	}

	private async look(manual: boolean): Promise<void> {
		this.set({ status: 'checking', manual, error: undefined, percent: undefined, version: undefined, why: undefined });
		try {
			if (!this.opts.canSelfUpdate) {
				// Not an installed build (or one that cannot self-update): still say whether a newer release exists.
				await this.checkWithoutUpdater();
				return;
			}
			let backend: UpdaterBackend;
			try {
				backend = await this.getBackend();
			} catch (err) {
				// The updater itself would not load (a broken install, a packaging mistake). Do not leave the
				// person with only an error: still say whether a newer release exists, and link to it.
				this.backend = undefined;
				this.opts.log?.('error', `updater: could not load the updater, checking GitHub instead: ${err instanceof Error ? err.message : String(err)}`);
				await this.checkWithoutUpdater();
				return;
			}
			await backend.checkForUpdates();
			// The outcome arrives through the backend's events; a check that raised none still ends.
			if (this.current.status === 'checking') { this.set({ status: 'uptodate', checkedAt: Date.now() }); }
		} catch (err) {
			this.fail(err);
		}
	}

	private async checkWithoutUpdater(): Promise<void> {
		const latest = await (this.opts.latestRelease ?? githubLatest)(this.opts.repo);
		if (latest && compareVersions(latest.version, this.opts.version) > 0) {
			this.set({ status: 'available', why: 'unsupported', version: latest.version, releaseUrl: latest.url, checkedAt: Date.now() });
		} else {
			this.set({ status: 'uptodate', checkedAt: Date.now() });
		}
	}

	private fail(err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		if (this.installing) {
			this.failInstall(message);
			return;
		}
		// electron-updater reports a failure both as an event and by rejecting the check: handle it once.
		if (this.current.error === message && (this.current.status === 'error' || this.current.status === 'available')) { return; }
		this.opts.log?.('error', `updater: ${message}`);
		if (this.current.status === 'ready') {
			// A failed look for something newer leaves the update that is waiting as it was. Any other
			// error at this point is the OS refusing the downloaded one (an unsigned macOS build).
			if (!this.lookingPastReady) { this.offerRelease('install', message); }
		} else if (this.current.version && (this.current.status === 'downloading' || this.current.status === 'checking')) {
			this.offerRelease('download', message);
		} else {
			this.set({ status: 'error', error: message, checkedAt: Date.now() });
		}
	}

	/** A newer version is known but is not going to be installed in place just now: offer its page. */
	private offerRelease(why: UpdateObstacle, error: string): void {
		this.set({ status: 'available', why, releaseUrl: this.current.releaseUrl ?? `https://github.com/${this.opts.repo}/releases/latest`, error, checkedAt: Date.now() });
	}

	/** The installer did not start: say so, and let the app carry on as it was. */
	private failInstall(message: string): void {
		clearTimeout(this.installing);
		this.installing = undefined;
		this.opts.log?.('error', `updater: the update was not installed: ${message}`);
		void Promise.resolve(this.opts.installFailed?.()).catch(err => this.opts.log?.('error', `updater: ${String(err)}`));
		this.current = { ...this.current, manual: true };
		this.offerRelease('install', message);
	}

	private getBackend(): Promise<UpdaterBackend> {
		this.backend ??= this.opts.backend().then(b => {
			if (!b) { throw new Error('updater backend unavailable'); }
			// Download without asking; install on quit if the person never clicks Restart.
			b.autoDownload = true;
			b.autoInstallOnAppQuit = true;
			/** Whether an event is only about the update that is already waiting to be installed. */
			const aboutReady = (version?: unknown) => this.current.status === 'ready' && (version === undefined || String(version) === this.current.version);
			b.on('update-available', (info: any) => {
				if (aboutReady(info?.version ?? '')) { return; }
				this.set({
					status: 'downloading', version: String(info?.version ?? ''), percent: 0, why: undefined, error: undefined,
					releaseUrl: `https://github.com/${this.opts.repo}/releases/tag/v${String(info?.version ?? '').replace(/^v/i, '')}`,
				});
			});
			b.on('update-not-available', () => { if (!aboutReady()) { this.set({ status: 'uptodate', checkedAt: Date.now() }); } });
			b.on('download-progress', (p: any) => {
				if (aboutReady()) { return; }
				const percent = Math.max(0, Math.min(100, Math.round(Number(p?.percent) || 0)));
				if (percent !== this.current.percent) { this.set({ status: 'downloading', percent }); }
			});
			b.on('update-downloaded', (info: any) => aboutReady(info?.version) || this.set({ status: 'ready', why: undefined, error: undefined, percent: 100, version: String(info?.version ?? this.current.version ?? ''), checkedAt: Date.now() }));
			b.on('error', (err: unknown) => this.fail(err));
			return b;
		});
		return this.backend;
	}

	/** Restarts into the downloaded update. Does nothing unless one is ready. */
	async install(): Promise<void> {
		if (this.current.status !== 'ready' || this.installing) { return; }
		const backend = await this.getBackend();
		await this.opts.beforeInstall?.();
		// The app is gone long before this fires, unless the installer never started.
		this.installing = setTimeout(() => this.failInstall('the installer did not start.'), this.opts.installTimeoutMs ?? 20_000);
		this.installing.unref?.();
		try {
			backend.quitAndInstall(false, true);
		} catch (err) {
			this.fail(err);
		}
	}
}
