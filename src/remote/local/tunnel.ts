/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as dns from 'dns';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Cloudflare Tunnel (`cloudflared`) for local hosting: finds the binary, installs it when it's
 * missing, and runs the tunnel that gives `relayServer.ts` a public HTTPS address a phone can
 * reach. `vscode`-free — process spawning and downloading are injected — so
 * `scripts/test-local-tunnel.mjs` can drive it against a fake `cloudflared`.
 *
 * Two kinds of tunnel:
 *  - **Quick** (the default): `cloudflared tunnel --url …` needs no Cloudflare account and prints
 *    a random `https://<words>.trycloudflare.com` address. That address changes every time the
 *    tunnel restarts — and a phone keeps its pairing per address — so a restart means pairing
 *    again.
 *  - **Named**: a tunnel created in the user's own Cloudflare dashboard, run with its connector
 *    token. Its hostname never changes, so a phone pairs once.
 */

/** Where installers put `cloudflared` when it isn't on PATH (the official MSI / winget, Homebrew). */
function wellKnownPaths(platform: NodeJS.Platform): string[] {
	if (platform === 'win32') {
		return [
			path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
			path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
			path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
		];
	}
	if (platform === 'darwin') {
		return ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'];
	}
	return ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];
}

/** The file name `cloudflared` has on `platform`. */
export function binaryName(platform: NodeJS.Platform = process.platform): string {
	return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

/**
 * Finds a usable `cloudflared`: the configured path, then one this extension installed into its
 * own storage, then every directory on PATH, then where installers put it. `undefined` when
 * there is none.
 */
export function findCloudflared(configured: string | undefined, installDir: string, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string | undefined {
	const candidates: string[] = [];
	if (configured?.trim()) {
		candidates.push(configured.trim());
	}
	candidates.push(path.join(installDir, binaryName(platform)));
	for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
		if (dir) {
			candidates.push(path.join(dir, binaryName(platform)));
		}
	}
	candidates.push(...wellKnownPaths(platform));
	return candidates.find(candidate => exists(candidate));
}

/** The official release asset for this platform, or `undefined` where none is published. */
export function releaseAsset(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
	if (platform === 'win32') {
		// No native Windows ARM build is published; the amd64 one runs under emulation.
		return arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
	}
	if (platform === 'darwin') {
		return arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
	}
	if (platform === 'linux') {
		return { x64: 'cloudflared-linux-amd64', arm64: 'cloudflared-linux-arm64', arm: 'cloudflared-linux-arm', ia32: 'cloudflared-linux-386' }[arch];
	}
	return undefined;
}

/** Cloudflare's own release channel — the only place a binary is ever fetched from. */
const RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const RELEASE_DOWNLOAD_PREFIX = 'https://github.com/cloudflare/cloudflared/releases/download/';

/**
 * Reads the latest release's metadata and returns the download URL and SHA-256 it publishes for
 * `asset`. Throws when the release lists no checksum for it (fail closed).
 */
async function publishedDigest(asset: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ url: string; sha256: string }> {
	const response = await fetchImpl(RELEASE_API, { signal, headers: { Accept: 'application/vnd.github+json' } });
	if (!response.ok) {
		throw new Error(`Couldn't read the cloudflared release: HTTP ${response.status}.`);
	}
	let release: { assets?: { name?: unknown; digest?: unknown; browser_download_url?: unknown }[] };
	try {
		release = await response.json() as typeof release;
	} catch {
		throw new Error('Couldn\'t read the cloudflared release: the reply was not JSON.');
	}
	const entry = release.assets?.find(a => a.name === asset);
	const url = entry?.browser_download_url;
	const digest = entry?.digest;
	const match = typeof digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(digest) : null;
	if (typeof url !== 'string' || !url.startsWith(RELEASE_DOWNLOAD_PREFIX) || !match) {
		throw new Error(`The cloudflared release publishes no SHA-256 for ${asset}, so it was not downloaded. Install cloudflared yourself and set "stormcoder.remote.cloudflaredPath".`);
	}
	return { url, sha256: match[1].toLowerCase() };
}

/**
 * Downloads the official `cloudflared` release for this machine into `installDir` and returns
 * its path. The release's published SHA-256 for the asset (GitHub lists a `digest` on every
 * release asset) is read first and the download must match it; a release that publishes none,
 * or bytes that differ, fail closed rather than installing something unchecked. Written to a temp name and renamed into place, so an interrupted download never
 * leaves a truncated binary that {@link findCloudflared} would then pick up.
 */
export async function installCloudflared(
	installDir: string,
	fetchImpl: typeof fetch = fetch,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	signal?: AbortSignal,
): Promise<string> {
	const asset = releaseAsset(platform, arch);
	if (!asset) {
		throw new Error(`Cloudflare doesn't publish cloudflared for ${platform}/${arch}. Install it yourself and set "stormcoder.remote.cloudflaredPath".`);
	}
	const expected = await publishedDigest(asset, fetchImpl, signal);
	const response = await fetchImpl(expected.url, { signal, redirect: 'follow' });
	if (!response.ok) {
		throw new Error(`Downloading cloudflared failed: HTTP ${response.status}.`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256) {
		throw new Error('Downloading cloudflared failed: the file does not match the checksum Cloudflare published, so it was not installed.');
	}
	// A real cloudflared is tens of MB; anything tiny is an error page, not a binary.
	if (bytes.length < 1024 * 1024) {
		throw new Error('Downloading cloudflared failed: the file received is not a cloudflared binary.');
	}
	fs.mkdirSync(installDir, { recursive: true });
	const target = path.join(installDir, binaryName(platform));
	if (asset.endsWith('.tgz')) {
		const archive = path.join(installDir, `${asset}.part`);
		fs.writeFileSync(archive, bytes);
		try {
			await new Promise<void>((resolve, reject) => {
				execFile('tar', ['-xzf', archive, '-C', installDir], err => err ? reject(err) : resolve());
			});
		} finally {
			fs.rmSync(archive, { force: true });
		}
	} else {
		const temp = `${target}.part`;
		fs.writeFileSync(temp, bytes);
		fs.renameSync(temp, target);
	}
	if (platform !== 'win32') {
		fs.chmodSync(target, 0o755);
	}
	return target;
}

/** Spawns a child process — injected so tests can stand in a fake `cloudflared`. */
export type Spawner = (command: string, args: string[], env?: NodeJS.ProcessEnv) => ChildProcess;

const defaultSpawner: Spawner = (command, args, env) => spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: env ? { ...process.env, ...env } : process.env });

/** How long a tunnel may take to report its address before starting it counts as failed. */
const TUNNEL_READY_TIMEOUT_MS = 45_000;

const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
/** What cloudflared logs once a connector is up — the named tunnel's "ready" signal. */
const CONNECTED = /Registered tunnel connection|Connection [0-9a-f-]+ registered/i;

export interface TunnelOptions {
	readonly binary: string;
	/** The local relay's address, e.g. `http://127.0.0.1:52011`. */
	readonly localUrl: string;
	/** A named tunnel's connector token; a quick tunnel when absent. */
	readonly token?: string;
	/** The named tunnel's public hostname (required with `token`). */
	readonly hostname?: string;
	/** An empty config file for the quick tunnel — see {@link Tunnel.start}. */
	readonly configFile?: string;
	readonly spawner?: Spawner;
	readonly readyTimeoutMs?: number;
}

/** One running `cloudflared`. */
export class Tunnel {
	private child?: ChildProcess;
	private stopped = false;
	/** The last lines cloudflared logged — quoted back when it fails, since its own words say why. */
	private readonly tail: string[] = [];

	private constructor(private readonly options: TunnelOptions) { }

	/**
	 * Starts the tunnel; resolves with its public `https://` address once it can take traffic.
	 * `onExit` reports an exit that {@link stop} didn't ask for.
	 */
	static start(options: TunnelOptions, onExit: (code: number | null, log: string) => void): { tunnel: Tunnel; url: Promise<string> } {
		const tunnel = new Tunnel(options);
		return { tunnel, url: tunnel.run(onExit) };
	}

	private run(onExit: (code: number | null, log: string) => void): Promise<string> {
		const { binary, localUrl, token, hostname } = this.options;
		const args = token
			// The connector token goes in the environment, not argv: a command line is readable by
			// every user on the machine (`ps`), an environment block is not.
			? ['tunnel', '--no-autoupdate', 'run']
			// `--config` pointed at an empty file: a quick tunnel refuses to start while
			// ~/.cloudflared/config.yml exists, which any machine that ever ran a named tunnel has.
			: ['tunnel', '--no-autoupdate', ...(this.options.configFile ? ['--config', this.options.configFile] : []), '--url', localUrl];
		const child = (this.options.spawner ?? defaultSpawner)(binary, args, token ? { TUNNEL_TOKEN: token } : undefined);
		this.child = child;
		return new Promise<string>((resolve, reject) => {
			let settled = false;
			const settle = (fn: () => void) => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					fn();
				}
			};
			const timer = setTimeout(() => settle(() => {
				this.stop();
				reject(new Error(`Cloudflare Tunnel didn't come up within ${Math.round((this.options.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS) / 1000)}s.${this.logHint()}`));
			}), this.options.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS);
			let quickUrl: string | undefined;
			let connected = false;
			const onLine = (line: string) => {
				this.tail.push(line);
				if (this.tail.length > 20) {
					this.tail.shift();
				}
				if (token) {
					if (CONNECTED.test(line) && hostname) {
						settle(() => resolve(`https://${hostname.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`));
					}
					return;
				}
				// cloudflared prints the address *before* its connection to Cloudflare registers;
				// handed out that early, the first request (the phone opening the QR link) fails.
				const match = QUICK_URL.exec(line);
				if (match) {
					quickUrl = match[0];
				}
				if (CONNECTED.test(line)) {
					connected = true;
				}
				if (quickUrl && connected) {
					const ready = quickUrl;
					settle(() => resolve(ready));
				}
			};
			// cloudflared logs everything — the address included — to stderr.
			for (const stream of [child.stdout, child.stderr]) {
				let partial = '';
				stream?.setEncoding('utf8');
				stream?.on('data', (chunk: string) => {
					const lines = (partial + chunk).split(/\r?\n/);
					partial = lines.pop() ?? '';
					lines.forEach(onLine);
				});
			}
			child.on('error', err => settle(() => reject(new Error(`Couldn't start cloudflared: ${err.message}`))));
			child.on('exit', code => {
				settle(() => reject(new Error(`cloudflared exited (code ${code}) before the tunnel was up.${this.logHint()}`)));
				if (!this.stopped) {
					onExit(code, this.tail.join('\n'));
				}
			});
		});
	}

	/** The process id of the running `cloudflared`, if it started. */
	get pid(): number | undefined {
		return this.child?.pid;
	}

	private logHint(): string {
		const last = this.tail.filter(line => /ERR|error|failed/i.test(line)).slice(-2).join(' / ');
		return last ? ` cloudflared said: ${last}` : '';
	}

	/** Stops the tunnel. Idempotent. */
	stop(): void {
		this.stopped = true;
		const child = this.child;
		this.child = undefined;
		if (!child || child.exitCode !== null) {
			return;
		}
		if (process.platform === 'win32' && child.pid) {
			execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => { /* already gone is fine */ });
		} else {
			child.kill();
		}
	}
}

/**
 * Turns what went wrong with a tunnel into something the person at the screen can act on. The raw
 * text ("Failed to dial a quic connection") stays in the log.
 */
export function explainTunnelFailure(raw: string, binary: string): string {
	if (/429|too many requests|error code: 1015/i.test(raw)) {
		return 'Cloudflare is limiting new temporary addresses right now. It will be tried again in a moment.';
	}
	if (/unauthorized|invalid tunnel secret|provided tunnel token is not valid|tunnel not found/i.test(raw)) {
		return 'Cloudflare did not accept this tunnel\'s token. Run "Remote: Use My Cloudflare Tunnel" and paste the token again.';
	}
	if (/ENOENT/.test(raw)) {
		return `cloudflared is missing from ${binary}. Run "Remote: Install Cloudflare Tunnel".`;
	}
	if (/EPERM|EACCES|spawn UNKNOWN|contains a virus/i.test(raw)) {
		return `Security software or file permissions blocked cloudflared. Allow it at ${binary}.`;
	}
	if (/no such host|network is unreachable|server misbehaving|no route/i.test(raw)) {
		return 'This computer cannot reach Cloudflare. Check its internet connection.';
	}
	if (/quic|7844|dial tcp|i\/o timeout|deadline exceeded|connection refused|handshake/i.test(raw)) {
		return 'This network blocks Cloudflare Tunnel (port 7844). Try another network, or turn off the VPN.';
	}
	if (/didn't come up within/.test(raw)) {
		return 'Cloudflare Tunnel is taking too long to start. Check the internet connection and any VPN.';
	}
	return raw;
}

// ---- Leftovers of a crash ------------------------------------------------------------------------

/** What is written down about a running `cloudflared`, so a later start can recognise it. */
export interface TunnelRecord {
	readonly pid: number;
	/** When it was started, in milliseconds. */
	readonly startedAt: number;
	readonly binary: string;
	/** The app process it belongs to: while that is alive, the tunnel is not a leftover. */
	readonly owner: number;
}

/** What the OS says about a process: its command line (or program path) and when it started. */
export interface ProcessFacts {
	readonly command: string;
	readonly startedAt: number;
}

/** How far the recorded and the reported start time may be apart. */
const START_TOLERANCE_MS = 10_000;

/** Whether a process with this id exists. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Asks the OS about `pid`; `undefined` when it is gone or cannot be read. */
export function processFacts(pid: number, platform: NodeJS.Platform = process.platform): Promise<ProcessFacts | undefined> {
	const [command, args] = platform === 'win32'
		? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
			`$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.floor(pid)}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); $p.ExecutablePath }`]] as const
		: ['ps', ['-o', 'lstart=', '-o', 'args=', '-ww', '-p', String(Math.floor(pid))]] as const;
	return new Promise(resolve => {
		execFile(command, [...args], { timeout: 10_000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
			if (err) {
				resolve(undefined);
				return;
			}
			const text = stdout.trim();
			// Windows: the time on one line, the path on the next. Elsewhere `lstart` is 24 characters
			// ("Tue Dec 23 17:55:01 2026", local time), then the command line.
			const [time, rest] = platform === 'win32' ? [text.split(/\r?\n/)[0], text.split(/\r?\n/).slice(1).join('')] : [text.slice(0, 24), text.slice(24)];
			const startedAt = Date.parse(time);
			resolve(Number.isNaN(startedAt) ? undefined : { command: rest.trim(), startedAt });
		});
	});
}

/** Notes a started `cloudflared` in `file`. Best effort. */
export function recordTunnel(file: string, record: TunnelRecord): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(record));
	} catch { /* without the note a crash leaves the process behind, as before */ }
}

/** Forgets the note, if it is about `pid`. */
export function forgetTunnel(file: string, pid: number | undefined): void {
	try {
		if ((JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TunnelRecord>).pid === pid) {
			fs.rmSync(file, { force: true });
		}
	} catch { /* no note */ }
}

/**
 * Ends a `cloudflared` this app started and then crashed without stopping. It would otherwise keep
 * publishing a local port that another program may use next. It is ended only if everything matches:
 * the process id, the program, the start time, and that the app that started it is gone.
 * Resolves with whether one was ended.
 */
export async function endLeftoverTunnel(
	file: string,
	facts: (pid: number) => Promise<ProcessFacts | undefined> = processFacts,
	end: (pid: number) => void = pid => { process.kill(pid); },
): Promise<boolean> {
	let record: TunnelRecord;
	try {
		record = JSON.parse(fs.readFileSync(file, 'utf8')) as TunnelRecord;
	} catch {
		return false;
	}
	if (!Number.isInteger(record.pid) || record.pid <= 1 || typeof record.binary !== 'string' || !record.binary) {
		return false;
	}
	if (record.owner !== process.pid && Number.isInteger(record.owner) && isAlive(record.owner)) {
		return false; // another window's, and in use
	}
	const running = isAlive(record.pid) ? await facts(record.pid) : undefined;
	const same = (text: string) => process.platform === 'win32' ? text.toLowerCase() : text;
	const ours = !!running && same(running.command).includes(same(record.binary)) && Math.abs(running.startedAt - record.startedAt) <= START_TOLERANCE_MS;
	if (ours) {
		try {
			end(record.pid);
		} catch { /* it ended by itself */ }
	}
	fs.rmSync(file, { force: true });
	return ours;
}

/** Public resolvers used to tell "not published yet" apart from "this network blocks it". */
const PUBLIC_DNS = ['1.1.1.1', '8.8.8.8'];

/** Resolves `host` through public DNS (not this machine's resolver) — true once it has an address. */
function resolvesPublicly(host: string): Promise<boolean> {
	const resolver = new dns.Resolver({ timeout: 3000, tries: 1 });
	resolver.setServers(PUBLIC_DNS);
	return new Promise(resolve => resolver.resolve4(host, (err, addresses) => resolve(!err && addresses.length > 0)));
}

/** Resolves `host` the way every other program on this machine would. */
function resolvesLocally(host: string): Promise<boolean> {
	return new Promise(resolve => dns.lookup(host, err => resolve(!err)));
}

/** How long a fresh quick-tunnel hostname may take to appear in public DNS. */
const DNS_WAIT_MS = 30_000;

/**
 * Waits until a new tunnel hostname is actually published — a trycloudflare name registers
 * about ten seconds after cloudflared reports it, and a QR code handed out before that opens to
 * "site can't be reached". Then reports whether *this* machine's resolver can see it too: some
 * ISPs' DNS refuses trycloudflare.com names outright (seen on Reliance Jio), which a phone on
 * the same network or carrier will hit as well.
 */
export async function checkTunnelDns(
	url: string,
	publicLookup: (host: string) => Promise<boolean> = resolvesPublicly,
	localLookup: (host: string) => Promise<boolean> = resolvesLocally,
	waitMs: number = DNS_WAIT_MS,
): Promise<{ published: boolean; blockedLocally: boolean }> {
	const host = new URL(url).hostname;
	const deadline = Date.now() + waitMs;
	let published = false;
	while (!published && Date.now() < deadline) {
		published = await publicLookup(host);
		if (!published) {
			await new Promise(r => setTimeout(r, 1500));
		}
	}
	if (!published) {
		return { published, blockedLocally: false };
	}
	// Local resolvers can lag public ones by a few seconds too; give them the same grace.
	for (let i = 0; i < 4; i++) {
		if (await localLookup(host)) {
			return { published, blockedLocally: false };
		}
		await new Promise(r => setTimeout(r, 1500));
	}
	return { published, blockedLocally: true };
}

/** A scratch directory for the quick tunnel's empty config file. */
export function quickTunnelConfig(dir: string = os.tmpdir()): string {
	const file = path.join(dir, 'stormcoder-quick-tunnel.yml');
	if (!fs.existsSync(file)) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, '# Stormcoder quick tunnel: intentionally empty, see tunnel.ts\n');
	}
	return file;
}
