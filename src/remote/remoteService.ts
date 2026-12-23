/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ChatViewProvider } from '../chatViewProvider';
import { RunActivityLog } from './activity';
import {
	deriveHostToken, derivePublicRoomId, getDeviceTokenDays, getIdleDisableHours, getOrCreateRoomSecret, getRelayUrl,
	getWorkspaceKey, isRemoteEnabled,
} from './config';
import { DeviceInfo, fetchDevices, shouldDisconnectForIdle, shouldRevokeForTokenAge } from './devices';
import { getRelayMode, LocalHosting } from './local/localHosting';
import { groupSecret, HostE2E } from './e2e';
import { buildPairingUrl, PairingResult, requestPairing, revokeDevice } from './pairing';
import { isRemoteAllowed } from './policy';
import { APP_PROTOCOL_VERSION, Envelope, isControlFrame } from './protocol';
import { asMessageId, ReceivedMessages } from './received';
import { RemoteSink } from './remoteSink';
import { buildCatchUpMessages } from './snapshot';
import { normalizeRelayUrl, RemoteSocket, RemoteSocketStatus, Unsubscribe } from './socket';

/** {@link import('../session/bus').MessageSink} id this service registers its one relay-backed sink under. */
const REMOTE_SINK_ID = 'remote';

/**
 * How often the Phase 7c hygiene sweep (`deviceTokenDays` revocation + `idleDisableHours`
 * auto-disconnect) runs. Both settings are day/hour-granularity, so an hourly cadence is far
 * more than enough resolution while staying well clear of "poll aggressively" — see
 * {@link RemoteService.runSweep}'s own doc for why the same interval covers both checks.
 */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** How long to wait before trying a start again after it failed for a reason that can pass (a busy port). */
const START_RETRY_MS = [10_000, 30_000, 60_000, 300_000];

/**
 * Phase 5 of "remote control": the lifecycle owner tying `config.ts`, `socket.ts`,
 * `remoteSink.ts`, `pairing.ts` and `snapshot.ts` together into one running (or not-running)
 * connection to a relay. Constructed in `extension.ts` beside `McpManager`, and — per the
 * plan's own framing of the choice — **owns the reference to {@link ChatViewProvider}, not the
 * other way around**: remote control is optional (off unless `stormcoder.remote.enabled` is
 * set), the chat panel is not, and `ChatViewProvider` is already
 * this extension's largest file. `ChatViewProvider` exposes a small public seam
 * (`attachRemoteSink`/`detachRemoteSink`/`dispatchRemoteMessage`/`postToSink`/
 * `getSessionStore`) instead of growing a dependency on the transport layer itself.
 *
 * Two ways to reach a relay (`stormcoder.remote.relayMode`): *hosted* dials the Cloudflare
 * Worker at `relayUrl`; *local* runs the relay inside this extension (`local/relayServer.ts`),
 * dials it on loopback, and publishes it through Cloudflare Tunnel (`local/tunnel.ts`) for the
 * phone — see {@link LocalHosting}.
 *
 * Watches `stormcoder.remote.enabled`/`relayUrl` and starts or stops the connection to match —
 * so flipping the setting (including via the `stormcoder.remoteEnable` command) takes effect
 * without a reload.
 */
export class RemoteService implements vscode.Disposable {
	private socket?: RemoteSocket;
	private sink?: RemoteSink;
	private messageSubscription?: Unsubscribe;
	private readonly configListener: vscode.Disposable;
	/** Guards the "remote control isn't available" message so a flapping connection doesn't spam it. */
	private reportedUnavailable = false;
	/** This room's relay URL, public id and host bearer token, set for the lifetime of {@link socket} — {@link pair} needs the first two to build the QR code's URL, and the device sweep below needs all three to call {@link fetchDevices}. */
	private relayUrl?: string;
	private publicRoomId?: string;
	private hostToken?: string;
	/** The Phase 7c hygiene sweep's timer — see {@link runSweep}. */
	private sweepTimer?: ReturnType<typeof setInterval>;
	/**
	 * The last time *local* host activity was observed — any message from the desktop webview
	 * sink reaching `ChatViewProvider`, via {@link onLocalActivity}. Seeded at construction (extension activation), not left at 0/
	 * `undefined`, so a freshly started connection is never immediately flagged idle because no
	 * activity has been recorded yet.
	 */
	private lastHostActivityAt = Date.now();
	/**
	 * The last time a paired phone sent a message that authenticated. `idleDisableHours` guards
	 * against a connection nobody remembers, and a sealed message from a phone is proof that this
	 * one is remembered: without counting it, a phone in daily use was cut off after half a day away
	 * from the desk and could not get back in.
	 */
	private lastPhoneActivityAt = 0;
	/** Set by {@link disconnectForIdle}: the next thing done at the desktop brings the connection back. */
	private idlePaused = false;
	/** Which relay {@link socket} was started for; see {@link relayTarget}. */
	private runningTarget = '';
	/** Why the last start failed, shown in Settings until one works. Said in a notification once. */
	private startFailure?: string;
	private startRetries = 0;
	private startRetryTimer?: ReturnType<typeof setTimeout>;
	/** What each chat's latest run did, for a phone that catches up. Outlives a reconnect. */
	private readonly activity = new RunActivityLog();
	/** The messages already taken from each phone, so none is acted on twice. */
	private readonly received: ReceivedMessages;
	/** Whether a tunnel failure was already said in a notification, over this connection. */
	private warnedTunnel = false;
	/** Phones told, over this connection, that their copy of the app is older than the desktop. */
	private readonly toldOutdated = new Set<string>();
	/** Set while running in local-hosting mode (`stormcoder.remote.relayMode`): the relay and tunnel this machine runs itself. */
	private local?: LocalHosting;
	/**
	 * Whether the next {@link start} may install `cloudflared` without asking — true only right
	 * after the user turned remote on themselves (see {@link enableRequested}).
	 */
	private installConsent = false;
	/** Guards {@link start} against overlapping calls. */
	private starting = false;
	/** Set by {@link dispose}: a start still under way must not connect afterwards. */
	private disposed = false;
	/** The keys and stream counters of the paired phones; alive while a connection is. */
	private e2e?: HostE2E;
	/** Inbound frames are opened one at a time, so they reach the host in the order they arrived. */
	private inbound: Promise<void> = Promise.resolve();
	/** Claims being verified, by device id: a phone's first connection must wait for its own claim. */
	private readonly claims = new Map<string, Promise<boolean>>();
	/** Said once per connection: a device paired before encryption existed, or an unsealed frame, was turned away. */
	private warnedLegacy = false;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly view: ChatViewProvider,
	) {
		this.received = new ReceivedMessages(context.workspaceState);
		this.configListener = vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('stormcoder.remote.enabled') || e.affectsConfiguration('stormcoder.remote.relayUrl')) {
				void this.sync();
			} else if (['relayMode', 'tunnelHostname', 'localPort', 'cloudflaredPath'].some(key => e.affectsConfiguration(`stormcoder.remote.${key}`))) {
				// How the relay is hosted changed: rebuild the connection (or start one, when the
				// switch to local hosting is what makes it runnable at all).
				this.restart();
			}
		});
		// Registered once, for the service's whole lifetime — not per connection — so a resume
		// after an idle-disconnect (see `onLocalActivity`) can be triggered by the very activity
		// that ends the idle period, not just by a later settings change.
		this.view.setLocalActivityHandler(() => this.onLocalActivity());
		void this.sync();
	}

	/**
	 * Records local host activity and, per the plan's "a later resume shouldn't require the
	 * user to re-discover a setting they never touched", opportunistically resumes a connection
	 * that {@link disconnectForIdle} tore down — `enabled`/`relayUrl` are still configured (idle
	 * disconnect never touches them), so the only thing missing is the live socket.
	 */
	private onLocalActivity(): void {
		this.lastHostActivityAt = Date.now();
		// Only an idle pause ends here. A start that failed (no folder open, the port taken) has its
		// own retry; trying again on every message from the window repeated its error on each click.
		if (this.idlePaused && !this.socket && this.canRun()) {
			this.idlePaused = false;
			void this.start();
		}
	}

	/** Tries the tunnel again now: called once `cloudflared` has been installed. */
	retryTunnel(): void {
		this.local?.retry();
	}

	/**
	 * Requests a fresh pairing code — the in-panel pairing card's `requestPairing` message
	 * resolves through this (`ChatViewProvider.pairingHandler`, set below). Throws if not
	 * currently connected.
	 */
	async pair(): Promise<PairingResult> {
		if (!this.socket || !this.relayUrl || !this.publicRoomId) {
			throw new Error('Remote control is not connected yet. Enable it (stormcoder.remoteEnable) and wait for a connection first.');
		}
		const socket = this.socket;
		const publicRoomId = this.publicRoomId;
		const e2e = this.e2e;
		if (!e2e) {
			throw new Error('Remote control is not connected yet.');
		}
		// Local hosting: the host talks to the relay on loopback, but the phone needs the
		// tunnel's public address — wait for the tunnel if it's still coming up.
		const base = this.local ? await this.local.publicUrl() : this.relayUrl;
		// The secret is made here and shown only to the person at this screen (in the link's
		// fragment, which no server receives). The relay is given just a code derived from it.
		const pairing = await e2e.completePairing(e2e.beginPairing());
		const { expiresAt } = await requestPairing(socket, pairing.code);
		return { code: groupSecret(pairing.secret), expiresAt, url: buildPairingUrl(base, publicRoomId, pairing.secret), hint: this.pairingHint() };
	}

	/**
	 * Help for when the pairing link won't open on the phone. Only quick tunnels need it: their
	 * trycloudflare.com addresses are refused by some ISPs' DNS (Reliance Jio among them), and
	 * the phone itself just says "site can't be reached" with no reason given.
	 */
	private pairingHint(): string | undefined {
		if (!this.local?.quickTunnel) {
			return undefined;
		}
		const fix = 'On the phone, set Private DNS to one.one.one.one (Android: Settings → Network & internet → Private DNS; '
			+ 'iPhone: install Cloudflare’s 1.1.1.1 app), then scan again — or run "Remote: Use My Cloudflare Tunnel" '
			+ 'for your own address that isn’t blocked and never changes.';
		return this.local.dnsBlocked
			? `This network blocks Cloudflare quick-tunnel addresses, so the link probably won’t open on a phone on the same Wi-Fi or carrier. ${fix}`
			: `Link won’t open on your phone? Some networks and carriers block Cloudflare quick-tunnel addresses (*.trycloudflare.com). ${fix}`;
	}

	/**
	 * Called by `stormcoder.remoteEnable` right before it turns the setting on: the user asked
	 * for remote, so local hosting may install `cloudflared` without a second prompt.
	 */
	enableRequested(): void {
		this.installConsent = true;
	}

	/** Whether settings allow a connection: enabled, and either local hosting or a relay URL to dial. */
	private canRun(): boolean {
		return isRemoteEnabled() && (getRelayMode() === 'local' || !!getRelayUrl());
	}

	/** The relay the current settings point at: a changed one means the running connection is to the wrong place. */
	private relayTarget(): string {
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		return getRelayMode() === 'local'
			? ['local', ...['tunnelHostname', 'localPort', 'cloudflaredPath'].map(key => String(cfg.get(`remote.${key}`) ?? ''))].join(' ')
			: `hosted ${getRelayUrl()}`;
	}

	/** Tears the connection down and starts it again with the current settings. */
	private restart(): void {
		this.stop();
		void this.sync();
	}

	/** Human-readable connection status — `stormcoder.remoteStatus`'s implementation. */
	status(): string {
		if (!isRemoteEnabled()) {
			return 'disabled';
		}
		if (getRelayMode() === 'hosted' && !getRelayUrl()) {
			return 'enabled, but no relay URL is configured (set stormcoder.remote.relayUrl)';
		}
		if (!this.socket && this.startFailure) {
			return `not connected: ${this.startFailure}`;
		}
		const connection = this.socket?.getStatus() ?? 'not connected';
		return this.local ? `${connection} — ${this.local.status()}` : connection;
	}

	dispose(): void {
		this.disposed = true;
		this.configListener.dispose();
		this.view.setLocalActivityHandler(undefined);
		this.stop();
	}

	/** Starts or stops the relay connection to match current settings. Idempotent — safe to call whenever settings might have changed. */
	private async sync(): Promise<void> {
		const shouldRun = this.canRun();
		if (shouldRun && this.socket && this.runningTarget !== this.relayTarget()) {
			// "Deploy Your Own Relay" and an edited address: the old connection would go on, and
			// pairing would keep handing out the old address.
			this.stop();
		}
		if (!this.socket) {
			this.clearStartFailure();
		}
		if (shouldRun && !this.socket) {
			await this.start();
		} else if (!shouldRun) {
			this.stop();
		}
	}

	/**
	 * A start that could not even get as far as dialling. Says why once, keeps it on show in
	 * Settings, and tries again by itself when `retry` says the reason can pass.
	 */
	private failStart(reason: string, retry: boolean): void {
		if (this.startFailure !== reason) {
			this.startFailure = reason;
			void vscode.window.showWarningMessage(`Remote control could not start. ${reason}`);
		}
		this.view.setRemoteStatus(true, false, false, { reason });
		if (retry && this.startRetryTimer === undefined) {
			const delay = START_RETRY_MS[Math.min(this.startRetries, START_RETRY_MS.length - 1)];
			this.startRetries++;
			this.startRetryTimer = setTimeout(() => {
				this.startRetryTimer = undefined;
				if (!this.socket && this.canRun()) {
					void this.start();
				}
			}, delay);
			this.startRetryTimer.unref?.();
		}
	}

	private clearStartFailure(): void {
		if (this.startRetryTimer !== undefined) {
			clearTimeout(this.startRetryTimer);
			this.startRetryTimer = undefined;
		}
		this.startFailure = undefined;
		this.startRetries = 0;
	}

	private async start(): Promise<void> {
		// Settings changes and local activity can both ask for a start while one is still
		// awaiting the local relay; a second would race it for the relay's port.
		if (this.starting) {
			return;
		}
		this.starting = true;
		try {
			for (;;) {
				const target = this.relayTarget();
				await this.startConnection();
				if (this.disposed || target === this.relayTarget() || !this.canRun()) {
					break;
				}
				// The settings changed while it was starting: this went to the wrong relay.
				if (this.socket) {
					this.stop();
				}
			}
		} finally {
			this.starting = false;
		}
	}

	private async startConnection(): Promise<void> {
		const workspaceKey = getWorkspaceKey();
		if (!workspaceKey) {
			this.failStart('Open a project folder first: a phone is paired to a project.', false);
			return;
		}
		const roomSecret = await getOrCreateRoomSecret(this.context, workspaceKey);
		const publicRoomId = derivePublicRoomId(roomSecret);
		const hostToken = deriveHostToken(roomSecret);
		let relayUrl = getRelayUrl();
		const target = this.relayTarget();
		if (getRelayMode() !== 'local' && !normalizeRelayUrl(relayUrl)) {
			this.failStart(`The relay address must start with https:// (it is set to "${relayUrl.slice(0, 120)}").`, false);
			return;
		}
		if (getRelayMode() === 'local') {
			const local = new LocalHosting(this.context, () => {
				void vscode.window.showWarningMessage(
					'The Stormcoder Remote public address changed (the Cloudflare quick tunnel restarted), so paired phones need to pair again. Set up a named tunnel ("Remote: Use My Cloudflare Tunnel") for an address that never changes.',
					'Pair a Device').then(choice => {
					if (choice) {
						void vscode.commands.executeCommand('stormcoder.openSettings');
					}
				});
			}, () => {
				if (this.local === local) {
					this.pushStatus();
				}
				const { tunnel, reason } = local.getState();
				if (tunnel === 'down' && reason && !this.warnedTunnel) {
					// Once: it is tried again by itself, and Settings shows how that is going.
					this.warnedTunnel = true;
					void vscode.window.showWarningMessage(`Your phone cannot reach Stormcoder yet. ${reason}`);
				}
			});
			this.warnedTunnel = false;
			const askFirst = !this.installConsent;
			this.installConsent = false;
			try {
				await local.start(publicRoomId, hostToken, askFirst);
			} catch (err) {
				local.dispose();
				const busy = (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE';
				const port = vscode.workspace.getConfiguration('stormcoder').get<number>('remote.localPort') || 8787;
				this.failStart(busy
					? `Port ${port} on this computer is used by another program. Close that program, or set "stormcoder.remote.localPort" to a free port.`
					: `The local relay did not start: ${err instanceof Error ? err.message : String(err)}`, true);
				return;
			}
			if (this.disposed || this.socket || !this.canRun() || target !== this.relayTarget()) {
				// Settings flipped while the relay was starting: either another start won, or
				// remote control was turned off — which must not be answered by connecting anyway.
				local.dispose();
				return;
			}
			this.local = local;
			relayUrl = local.localUrl;
		}

		if (this.disposed || !this.canRun()) {
			this.local?.dispose();
			this.local = undefined;
			return; // turned off while the room secret was being read
		}
		const socket = new RemoteSocket({ relayUrl, publicRoomId, hostToken });
		const e2e = new HostE2E(this.context.secrets, this.context.workspaceState);
		const sink = new RemoteSink(REMOTE_SINK_ID, socket, e2e, {
			log: this.activity,
			count: sessionId => this.view.getSessionStore().getSession(sessionId)?.messages.length ?? 0,
		});
		this.e2e = e2e;
		this.socket = socket;
		this.sink = sink;
		this.relayUrl = relayUrl;
		this.publicRoomId = publicRoomId;
		this.hostToken = hostToken;
		this.reportedUnavailable = false;
		this.runningTarget = target;
		this.idlePaused = false;
		this.clearStartFailure();
		// A freshly (re)started connection should not be judged idle against activity recorded
		// hours or days ago (e.g. remote control was off overnight) — see the field's own doc.
		this.lastHostActivityAt = Date.now();

		socket.onStatusChange(status => this.handleStatus(status));
		this.messageSubscription = socket.onMessage(envelope => this.handleEnvelope(envelope));
		this.view.attachRemoteSink(sink);
		this.view.setPairingHandler(() => this.pair());
		this.view.setDevicesHandler({
			list: () => fetchDevices(relayUrl, publicRoomId, hostToken),
			revoke: async deviceId => {
				const confirmed = await revokeDevice(socket, deviceId);
				await e2e.remove(deviceId);
				return confirmed;
			},
		});
		this.pushStatus();
		socket.connect();

		// Catch up immediately rather than waiting a full SWEEP_INTERVAL_MS — a long-idle
		// extension (or one that was just enabled) shouldn't have a stale device sit unrevoked
		// for up to an hour before the first sweep notices it.
		void this.runSweep();
		this.sweepTimer = setInterval(() => void this.runSweep(), SWEEP_INTERVAL_MS);
	}

	/** Tears down the socket/sink and every seam registered on `this.view` for it, without touching remote-control status — {@link stop} and {@link disconnectForIdle} each report status differently afterwards. */
	private teardownConnection(): void {
		if (this.sweepTimer !== undefined) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = undefined;
		}
		this.messageSubscription?.dispose();
		this.messageSubscription = undefined;
		// The socket finishes closing a moment later and reports it. Nobody must be listening by then:
		// that late "disconnected" used to flip Settings back to "on, connecting…" after a switch-off.
		this.socket?.onStatusChange(() => { /* torn down on purpose */ });
		if (this.sink) {
			this.view.detachRemoteSink(this.sink.id);
			// RemoteSink.dispose() also disposes the RemoteSocket it wraps.
			this.sink.dispose();
		}
		this.sink = undefined;
		this.socket = undefined;
		this.e2e = undefined;
		this.claims.clear();
		this.warnedLegacy = false;
		this.toldOutdated.clear();
		this.runningTarget = '';
		this.relayUrl = undefined;
		this.publicRoomId = undefined;
		this.hostToken = undefined;
		this.view.setPairingHandler(undefined);
		this.view.setDevicesHandler(undefined);
		this.local?.dispose();
		this.local = undefined;
	}

	private stop(): void {
		this.idlePaused = false;
		this.clearStartFailure();
		this.teardownConnection();
		this.view.setRemoteStatus(false, false);
	}

	/**
	 * Phase 7c's `idleDisableHours` enforcement: tears down the live connection without
	 * flipping `stormcoder.remote.enabled` — that setting is the user's own toggle, and per the
	 * plan a later resume should not require them to re-discover a setting they never touched
	 * (see `onLocalActivity`, which is what actually resumes it). Reports `enabled: true`
	 * (unlike {@link stop}, which reports `false`) with `idleDisabled: true` so the status
	 * indicator can say *why* it disconnected instead of looking like an ordinary drop.
	 *
	 * Safe against `sync()`'s reactive re-enable: `sync()` only runs from the constructor and
	 * the `remote.enabled`/`remote.relayUrl` config-change listener, neither of which this method
	 * touches, so nothing re-invokes it to undo this disconnect until the user actually changes
	 * one of those two settings (at which point re-establishing the connection is exactly what
	 * should happen anyway).
	 */
	private disconnectForIdle(): void {
		const hours = getIdleDisableHours();
		console.log(`Stormcoder remote: auto-disconnecting — nothing from the desktop or a phone for over ${hours}h.`);
		this.idlePaused = true;
		this.teardownConnection();
		this.view.setRemoteStatus(true, false, true);
	}

	/**
	 * Tells Settings how things are: connected to the relay, and, when this computer hosts it,
	 * whether a phone can reach it (the tunnel), since the first says nothing about the second.
	 */
	private pushStatus(reason?: string): void {
		const local = this.local;
		this.view.setRemoteStatus(true, this.socket?.getStatus() === 'connected', false, {
			...(local ? { ...local.getState(), temporaryAddress: local.quickTunnel } : {}),
			...(reason ? { reason } : {}),
		});
	}

	/**
	 * Reacts to a connection status change. Written as `if`/`else` rather than a `switch` on
	 * purpose: `scripts/test-remote-policy.mjs` (and `test-webview.mjs`) statically scan every
	 * `.ts` file directly under `src/remote` for `case '<word>':` to extract the host↔webview
	 * message vocabulary — a `switch` here would put connection-status labels like `'connected'`
	 * into that scan by accident, since the regex can't tell a status switch from a message
	 * dispatcher by shape alone.
	 */
	private handleStatus(status: RemoteSocketStatus): void {
		// Every branch feeds the same status indicator (`media/pairing.js`, via
		// `ChatViewProvider.setRemoteStatus`): "connected" is the only status that reports
		// `connected: true`; everything else — including a *displaced* or *unavailable* socket,
		// which are technically still "enabled" — reports not-connected, since none of them can
		// currently carry chat traffic.
		this.pushStatus(status === 'displaced' ? 'Another Stormcoder window took over remote control for this project. Turn Remote off and on to take it back.'
			: status === 'unavailable' ? 'This version of Stormcoder cannot open the connection to the relay.' : undefined);
		if (status === 'connected') {
			this.sendCatchUp();
			void this.reconcileDevices();
		} else if (status === 'unavailable') {
			if (!this.reportedUnavailable) {
				this.reportedUnavailable = true;
				vscode.window.showErrorMessage(
					'Remote control isn\'t available: this version of Stormcoder has no way to open the connection to the relay. Update Stormcoder and try again.');
			}
		} else if (status === 'displaced') {
			vscode.window.showWarningMessage(
				'Remote control was disconnected here: another Stormcoder window took over this project\'s connection.');
		}
		// 'connecting' / 'disconnected': nothing to do beyond what the status getter already reports.
	}

	/** Posts the newly-connected sink's catch-up frames (see `snapshot.ts`) so it starts with real state instead of nothing. */
	private sendCatchUp(): void {
		if (!this.sink) {
			return;
		}
		for (const message of buildCatchUpMessages(this.view.getSessionStore(), id => this.view.isQueuePaused(id))) {
			this.view.postToSink(this.sink.id, message);
		}
	}

	/**
	 * Handles one incoming envelope from the relay. This is the security boundary the plan calls
	 * out explicitly: a `t: 'm'` payload is dispatched into the host only when
	 * {@link isRemoteAllowed} accepts its `type` — anything else is dropped and answered with an
	 * `error` to the originating sink alone, never reaching `dispatchMessage`. `t: 'c'` frames
	 * are the DO's own business, handled separately by {@link handleControlFrame} — most of them
	 * (`paired`, `pong`, …) are answered by `pairing.ts`'s/`socket.ts`'s own subscriptions to the
	 * same `onMessage` stream (it supports more than one subscriber, see `socket.ts`'s doc); this
	 * method only reacts to the one this phase adds, `deviceConnected`.
	 */
	private handleEnvelope(envelope: Envelope): void {
		if (envelope.t === 'c') {
			this.handleControlFrame(envelope);
			return;
		}
		if (envelope.t !== 'm' || !this.sink || !this.e2e) {
			return;
		}
		const payload = envelope.p;
		this.inbound = this.inbound.then(() => this.handleSealed(payload)).catch(() => { /* one bad frame never stops the next */ });
	}

	/**
	 * Opens one `t: 'm'` payload and, if it is a fresh frame from a device the desktop holds keys
	 * for, dispatches the message it carried. Anything else is dropped without a reply: a frame
	 * that is not sealed (the key-agreement reply is the only unsealed frame, and it goes the other
	 * way), is for an unknown device, fails authentication or repeats an old one gets nothing back,
	 * so the relay learns nothing from probing.
	 */
	private async handleSealed(payload: unknown): Promise<void> {
		const e2e = this.e2e;
		const sink = this.sink;
		if (!e2e || !sink) {
			return;
		}
		const opened = await e2e.openFrom(payload);
		if (!opened) {
			return;
		}
		const message = opened.message;
		if (typeof message !== 'object' || message === null || typeof (message as Record<string, unknown>).type !== 'string') {
			return;
		}
		this.lastPhoneActivityAt = Date.now();
		// `cid`, `unacked` and `protocol` are between the phone and this service; the rest goes on.
		const { cid, unacked, protocol, ...rest } = message as Record<string, unknown> & { type: string };
		const typed = rest as Record<string, unknown> & { type: string };
		if (!isRemoteAllowed(typed.type)) {
			this.view.postToSink(sink.id, { type: 'error', message: `"${typed.type}" is not permitted from a remote client.` });
			return;
		}
		if (typed.type === 'ready' || typed.type === 'sync') {
			this.answerCatchUp(sink, opened.deviceId, typed.type, unacked, protocol);
		}
		if (!this.acknowledge(sink, opened.deviceId, typed, asMessageId(cid))) {
			return;
		}
		this.view.dispatchRemoteMessage(typed, sink.id);
	}

	/**
	 * What a phone that is catching up needs to know before the chats themselves: which version this
	 * desktop speaks, which of the messages it is unsure about arrived, and which prompts still wait
	 * for an answer (a card for any other one is out of date).
	 */
	private answerCatchUp(sink: RemoteSink, deviceId: string, type: string, unacked: unknown, protocol: unknown): void {
		sink.postToDevice(deviceId, {
			type: 'remoteState',
			protocol: APP_PROTOCOL_VERSION,
			prompts: this.view.pendingPromptIds(),
			...this.received.answer(deviceId, unacked),
		});
		const version = typeof protocol === 'number' ? protocol : 1;
		if (type === 'ready' && version < APP_PROTOCOL_VERSION && !this.toldOutdated.has(deviceId)) {
			this.toldOutdated.add(deviceId);
			sink.postToDevice(deviceId, {
				type: 'info',
				message: 'This phone is running an older copy of the Stormcoder app than your computer, so it cannot tell you when a message is lost. '
					+ 'Reload the page (or close the app and open it again). If you installed the Android app, update it.',
			});
		}
	}

	/**
	 * Confirms a message that carries an id, before acting on it, and answers whether to act: not
	 * when the same id was already taken. For an approval or answer the confirmation also says whether
	 * it counted, since the prompt may have been settled elsewhere first.
	 */
	private acknowledge(sink: RemoteSink, deviceId: string, message: Record<string, unknown> & { type: string }, id: string | undefined): boolean {
		if (!id) {
			return true;
		}
		const earlier = this.received.find(deviceId, id);
		const applied = earlier ? earlier.applied
			: message.type !== 'promptResponse' || this.view.pendingPromptIds().includes(String(message.promptId ?? ''));
		if (!earlier) {
			this.received.add(deviceId, id, applied);
		}
		sink.postToDevice(deviceId, { type: 'ack', id, applied });
		return !earlier;
	}

	/**
	 * Auth step 6's "new device notice" (Phase 7c): a `firstConnect` raises a desktop
	 * notification with a Revoke action, exactly as the plan describes — a device the host
	 * doesn't recognize connecting for the first time is the one moment worth interrupting for.
	 * An ordinary reconnect (`firstConnect: false`, e.g. a paired phone's PWA resuming from
	 * background) is deliberately silent, per the frame's own doc on spam avoidance.
	 */
	private handleControlFrame(envelope: Envelope): void {
		if (!isControlFrame(envelope.p)) {
			return;
		}
		if (envelope.p.c === 'deviceClaimed') {
			const { deviceId, name, pub, mac } = envelope.p;
			void this.claimDevice(deviceId, name, pub, mac);
			return;
		}
		if (envelope.p.c !== 'deviceConnected') {
			return;
		}
		void this.deviceConnected(envelope.p.deviceId);
		if (!envelope.p.firstConnect) {
			return;
		}
		const { deviceId, name } = envelope.p;
		void vscode.window.showInformationMessage(`${name} connected`, 'Revoke').then(choice => {
			if (choice === 'Revoke' && this.socket) {
				// Someone revoking a device they did not expect to see needs to know it worked.
				revokeDevice(this.socket, deviceId).then(
					async confirmed => {
						await this.e2e?.remove(deviceId);
						return confirmed;
					}).then(
					confirmed => confirmed
						? vscode.window.showInformationMessage(`${name} was revoked.`)
						: vscode.window.showWarningMessage(`The relay did not confirm revoking ${name}. Check the device list in Stormcoder settings.`),
					err => vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err)));
			}
		});
	}

	/**
	 * A phone has claimed a pairing: checks its proof against the pairings on screen and, if it
	 * matches, derives its keys and sends the key-agreement reply. A device that cannot prove it
	 * saw the pairing secret (someone who got the code from the relay, or a relay trying its own
	 * key) is revoked on the spot.
	 */
	private claimDevice(deviceId: string, name: string, pub: string, mac: string): Promise<boolean> {
		const e2e = this.e2e;
		if (!e2e) {
			return Promise.resolve(false);
		}
		// One verdict per device. A second look at the same claim (the relay repeating it, or the
		// list read after reconnecting) must not run again: the pairing secret is spent by the first,
		// so the second would find no match and revoke a phone that had just paired properly.
		const earlier = this.claims.get(deviceId);
		if (earlier) {
			return earlier;
		}
		const claim = (async () => {
			const accepted = await e2e.acceptDevice(deviceId, name, pub, mac);
			if (accepted) {
				this.sendHandshakes(deviceId);
			} else {
				void this.rejectDevice(deviceId, `"${name}" tried to pair without the key shown on this screen, so it was removed.`);
			}
			return accepted;
		})().catch(() => false);
		this.claims.set(deviceId, claim);
		return claim;
	}

	/** Revokes a device that cannot be trusted, forgets any keys, and says why. */
	private async rejectDevice(deviceId: string, why: string): Promise<void> {
		await this.e2e?.remove(deviceId);
		if (this.socket) {
			revokeDevice(this.socket, deviceId).catch(() => undefined);
		}
		void vscode.window.showWarningMessage(why);
	}

	/**
	 * A phone connected. One that pairs but has no keys (it was paired before encryption, or never
	 * finished) is revoked; one with keys gets a new outgoing stream and, until it proves it holds
	 * the keys by sending its first sealed frame, the key-agreement reply (repeated a few times:
	 * the first can arrive before the phone has attached).
	 */
	private async deviceConnected(deviceId: string): Promise<void> {
		const e2e = this.e2e;
		if (!e2e) {
			return;
		}
		await this.claims.get(deviceId);
		if (!e2e.has(deviceId)) {
			if (!this.warnedLegacy) {
				this.warnedLegacy = true;
				void vscode.window.showWarningMessage('A phone that was paired before remote control was encrypted tried to connect. It was removed: pair it again from Settings > Remote control.');
			}
			await this.rejectDeviceQuietly(deviceId);
			return;
		}
		await e2e.newStream(deviceId);
		this.sendHandshakes(deviceId);
	}

	private async rejectDeviceQuietly(deviceId: string): Promise<void> {
		await this.e2e?.remove(deviceId);
		if (this.socket) {
			revokeDevice(this.socket, deviceId).catch(() => undefined);
		}
	}

	/** Sends the key-agreement reply to a device now and a few times over the next seconds, until it has answered with a sealed frame. */
	private sendHandshakes(deviceId: string): void {
		for (const delay of [0, 1500, 4000, 9000]) {
			setTimeout(() => {
				const handshake = this.e2e?.handshakeFor(deviceId);
				if (handshake && this.sink) {
					this.sink.sendHandshake(handshake);
				}
			}, delay).unref?.();
		}
	}

	/**
	 * After connecting: any device the relay lists that the desktop holds no keys for either
	 * claimed a pairing while the desktop was away (verified now, if its pairing is still on
	 * screen) or was paired before encryption. The first may be completed; everything else is revoked.
	 */
	private async reconcileDevices(): Promise<void> {
		const e2e = this.e2e;
		if (!e2e || !this.relayUrl || !this.publicRoomId || !this.hostToken) {
			return;
		}
		let devices: DeviceInfo[];
		try {
			devices = await fetchDevices(this.relayUrl, this.publicRoomId, this.hostToken);
		} catch {
			return;
		}
		for (const device of devices) {
			if (device.revokedAt !== null || e2e.has(device.id) || this.claims.has(device.id)) {
				continue;
			}
			if (device.pub && device.mac && await this.claimDevice(device.id, device.name, device.pub, device.mac)) {
				continue;
			}
			await this.rejectDeviceQuietly(device.id);
		}
	}

	/**
	 * Phase 7c's periodic hygiene sweep: `deviceTokenDays` age-based revocation and
	 * `idleDisableHours` idle-disconnect share one interval (see `SWEEP_INTERVAL_MS`'s doc)
	 * rather than each getting its own timer — both are day/hour-granularity settings that
	 * don't need separate cadences, and a run that finds nothing to do costs one HTTP request.
	 * Device-age revocation runs first: if it also disconnects for idleness, there is no
	 * connection left afterwards to check.
	 */
	private async runSweep(): Promise<void> {
		await this.sweepDeviceAge();
		this.sweepIdle();
	}

	/** Revokes every device whose token has aged past `stormcoder.remote.deviceTokenDays`. Errors fetching the list are logged and otherwise swallowed — a background hygiene pass failing once must not surface as a user-facing error on an unrelated action. */
	private async sweepDeviceAge(): Promise<void> {
		if (!this.socket || !this.relayUrl || !this.publicRoomId || !this.hostToken) {
			return;
		}
		const socket = this.socket;
		let devices: DeviceInfo[];
		try {
			devices = await fetchDevices(this.relayUrl, this.publicRoomId, this.hostToken);
		} catch (err) {
			console.warn('Stormcoder remote: device sweep could not fetch the device list.', err);
			return;
		}
		const deviceTokenDays = getDeviceTokenDays();
		const now = Date.now();
		for (const device of devices) {
			if (device.revokedAt !== null) {
				continue;
			}
			if (shouldRevokeForTokenAge(Math.max(device.createdAt, device.lastSeenAt ?? 0), deviceTokenDays, now)) {
				console.log(`Stormcoder remote: revoking device "${device.name}" (${device.id}) — it has not connected for over ${deviceTokenDays}d.`);
				// The next sweep retries whatever this one could not revoke.
				revokeDevice(socket, device.id).then(() => this.e2e?.remove(device.id), err => console.warn(`Stormcoder remote: could not revoke "${device.name}".`, err));
			}
		}
	}

	/**
	 * Disconnects (see {@link disconnectForIdle}) once neither the desktop nor a phone has been used for
	 * over `stormcoder.remote.idleDisableHours`. Never while an agent is working: that is when a
	 * phone is most likely to be picked up.
	 */
	private sweepIdle(): void {
		if (!this.socket || this.view.getSessionStore().getSessions().some(s => s.streaming)) {
			return;
		}
		if (shouldDisconnectForIdle(Math.max(this.lastHostActivityAt, this.lastPhoneActivityAt), getIdleDisableHours(), Date.now())) {
			this.disconnectForIdle();
		}
	}
}
