/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
/**
 * The "Remote control" panel in Settings: a persistent connection-status indicator plus a
 * "Pair a device" card (QR code + manually-typeable code + expiry countdown). Phase 5b of
 * "remote control" — see `i-need-your-help-unified-scott.md`'s "Auth" section — replacing the
 * `stormcoder.remotePair` command-palette stopgap.
 *
 * Follows `media/prompts.js`'s house rules exactly, for the same reasons that file states:
 * every node is built with createElement/createElementNS + textContent — no `innerHTML`, no
 * `querySelector` — and dependencies are injected via a `create(deps)` factory, which is what
 * lets `scripts/test-pairing-card.mjs` drive this against a small DOM stand-in with no real
 * browser.
 *
 * Phase 7c adds the device-management section this file used to placeholder: a `listDevices`
 * request fires on load (and on demand via "Refresh"), each row shows a device's name, a
 * relative "last seen" time and a "Revoke" button, and a `revokeDevice { deviceId }` fires on
 * click. Both message types are desktop-only — see `src/remote/policy.ts`'s `REMOTE_DENIED`.
 */
(function () {
	'use strict';

	/**
	 * @typedef {{ code: string, expiresAt: number, url: string, hint?: string }} PairingResult
	 * @typedef {{ id: string, name: string, createdAt: number, lastSeenAt: number|null, revokedAt: number|null }} DeviceInfo
	 * @typedef {{ enabled: boolean, connected: boolean, idleDisabled?: boolean, tunnel?: 'starting' | 'up' | 'down', temporaryAddress?: boolean, reason?: string, pairing?: PairingResult, devices?: DeviceInfo[], error?: string }} RemoteStatusPayload
	 */

	/**
	 * @param {string} tag
	 * @param {string} [className]
	 * @param {string} [text]
	 */
	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) { node.className = className; }
		if (text !== undefined) { node.textContent = text; }
		return node;
	}

	/**
	 * Builds an inline SVG rendering of `text`'s QR code (via `media/qr.js`, loaded before this
	 * file — see the script order in `chatViewProvider.ts`'s `getHtml`). One `<rect>` per dark
	 * module plus a white background `<rect>`; no `<image>`, no data URI, no innerHTML.
	 * @param {string} text
	 */
	function buildQrSvg(text) {
		const { size, modules } = StormQr.encode(text);
		const MODULE_PX = 4;
		const QUIET_ZONE_MODULES = 4; // the spec's minimum quiet zone, so a phone camera can find the finder patterns
		const dim = (size + QUIET_ZONE_MODULES * 2) * MODULE_PX;

		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
		svg.setAttribute('width', String(dim));
		svg.setAttribute('height', String(dim));
		svg.setAttribute('class', 'remote-pairing-qr');
		svg.setAttribute('role', 'img');
		svg.setAttribute('aria-label', 'Pairing QR code');

		const background = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
		background.setAttribute('x', '0');
		background.setAttribute('y', '0');
		background.setAttribute('width', String(dim));
		background.setAttribute('height', String(dim));
		background.setAttribute('fill', '#fff');
		svg.appendChild(background);

		for (let row = 0; row < size; row++) {
			for (let col = 0; col < size; col++) {
				if (!modules[row][col]) {
					continue;
				}
				const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
				rect.setAttribute('x', String((col + QUIET_ZONE_MODULES) * MODULE_PX));
				rect.setAttribute('y', String((row + QUIET_ZONE_MODULES) * MODULE_PX));
				rect.setAttribute('width', String(MODULE_PX));
				rect.setAttribute('height', String(MODULE_PX));
				rect.setAttribute('fill', '#000');
				svg.appendChild(rect);
			}
		}
		return svg;
	}

	/**
	 * Creates the remote-control panel controller.
	 *
	 * @param {{
	 *   container: { appendChild(node: any): void },
	 *   post: (message: any) => void,
	 *   now?: () => number,
	 *   copy?: (text: string) => Promise<void>,
	 * }} deps
	 */
	function create(deps) {
		const now = deps.now || (() => Date.now());
		/** Puts text on the clipboard; injected so tests need no browser. */
		const copyText = deps.copy || (text => navigator.clipboard.writeText(text));

		/**
		 * `tunnel` is there only when this computer hosts the relay: `connected` then says that the app
		 * reached its own relay, and `tunnel` whether a phone can reach it.
		 * @type {{ enabled: boolean, connected: boolean, idleDisabled?: boolean, tunnel?: 'starting' | 'up' | 'down', temporaryAddress?: boolean, reason?: string }}
		 */
		let status = { enabled: false, connected: false };
		/** @type {ReturnType<typeof setInterval> | undefined} */
		let countdownTimer;

		// ---- Persistent status indicator: a dot + label, not a card, never dismissed. ----
		const statusRow = el('div', 'remote-status-row');
		const statusDot = el('span', 'remote-status-dot remote-status-off');
		const statusLabel = el('span', 'remote-status-label', 'Remote: off');
		// Announced when it changes (off, connecting, connected, paused), so a screen reader hears the outcome of the switch.
		statusLabel.setAttribute('role', 'status');
		statusLabel.setAttribute('aria-live', 'polite');
		statusRow.appendChild(statusDot);
		statusRow.appendChild(statusLabel);
		// The on/off switch for `stormcoder.remote.enabled` — so turning remote on doesn't mean
		// finding a Command Palette entry. The host answers with the real state (see
		// `setRemoteEnabled` in chatViewProvider.ts), which is what finally sets `checked`: a
		// switch that couldn't turn on flips back rather than claiming to be on.
		const toggle = el('label', 'remote-toggle');
		const toggleInput = /** @type {HTMLInputElement} */ (el('input', 'remote-toggle-input'));
		toggleInput.setAttribute('type', 'checkbox');
		toggleInput.setAttribute('aria-label', 'Remote control');
		toggleInput.addEventListener('change', () => {
			deps.post({ type: 'setRemoteEnabled', enabled: !!toggleInput.checked });
		});
		toggle.appendChild(toggleInput);
		toggle.appendChild(el('span', 'remote-toggle-text', 'On'));
		// Drawn first (`order` in main.css): the switch, then the state it controls.
		statusRow.appendChild(toggle);
		// The switch and the one action share a row: state on the left, what to do about it on the right.
		const controls = el('div', 'remote-controls');
		controls.appendChild(statusRow);
		deps.container.appendChild(controls);

		// Why it is not working and what to do, or that the address will not last. Quiet when all is well.
		const statusNote = el('div', 'hint remote-status-note hidden');
		deps.container.appendChild(statusNote);

		/** Whether a phone can get through: the relay is reached, and so is the tunnel to it where there is one. */
		function reachable() {
			return status.connected && (!status.tunnel || status.tunnel === 'up');
		}

		function renderStatus() {
			statusDot.className = 'remote-status-dot ' + (
				!status.enabled ? 'remote-status-off' : reachable() ? 'remote-status-connected' : 'remote-status-connecting');
			const note = !status.enabled ? ''
				: status.reason && !reachable() ? status.reason
				: reachable() && status.temporaryAddress ? 'The address is temporary: it changes when Stormcoder restarts, and phones then have to pair again. The command "Remote: Use My Cloudflare Tunnel" gives you one that stays.'
				: '';
			statusNote.textContent = note;
			statusNote.classList.toggle('hidden', !note);
			statusLabel.textContent = !status.enabled ? 'Remote: off'
				: reachable() ? 'Remote: connected'
				: status.connected && status.tunnel === 'down' ? 'Remote: your phone cannot reach this computer'
				: status.connected ? 'Remote: getting a public address…'
				// Phase 7c: `stormcoder.remote.idleDisableHours` tore the connection down without
				// touching the `enabled` setting — say so, rather than looking like an ordinary drop.
				: status.idleDisabled ? 'Remote: paused (idle)'
				: status.reason ? 'Remote: not connected'
				: 'Remote: connecting…';
			toggleInput.checked = status.enabled;
		}
		renderStatus();

		// ---- Inline error line: denials/failures from requestPairing, listDevices and
		// revokeDevice (see chatViewProvider.ts's postRemote doc for why these route here
		// instead of the generic chat-tab error notice, which is invisible while this panel is
		// open on top of it). Empty and unrendered until the first error arrives. ----
		const errorLine = el('div', 'remote-error hidden');
		errorLine.setAttribute('role', 'alert');
		deps.container.appendChild(errorLine);

		// ---- "Pair a device" trigger. ----
		const actions = el('div', 'remote-actions');
		const pairButton = /** @type {HTMLButtonElement} */ (el('button', 'mini-button', 'Pair a device'));
		pairButton.addEventListener('click', () => {
			if (!status.connected) { return; }
			deps.post({ type: 'requestPairing' });
		});
		actions.appendChild(pairButton);
		// Why the button is off, instead of letting it fail with an error on a fresh install.
		const pairHint = el('span', 'hint remote-pair-hint', '');
		actions.appendChild(pairHint);
		controls.appendChild(actions);

		const cardMount = el('div', 'remote-card-mount');
		deps.container.appendChild(cardMount);

		// ---- Paired-device list (Phase 7c): name, relative last-seen, revoke. ----
		const deviceHeader = el('div', 'remote-device-header');
		deviceHeader.appendChild(el('span', 'remote-pairing-title', 'Paired devices'));
		const refreshButton = /** @type {HTMLButtonElement} */ (el('button', 'mini-button', 'Refresh'));
		refreshButton.addEventListener('click', () => { if (status.connected) { deps.post({ type: 'listDevices' }); } });
		deviceHeader.appendChild(refreshButton);
		deps.container.appendChild(deviceHeader);

		const deviceList = el('div', 'remote-device-list');
		deps.container.appendChild(deviceList);

		/**
		 * Pairing and the device list need a live connection to the relay. Without one the button
		 * and Refresh are off and say why, and the list shows a note instead of asking the host
		 * for something it can only refuse: a fresh install used to open this panel on a red
		 * "not connected yet" error for doing nothing wrong.
		 */
		function renderGate() {
			const on = status.connected;
			pairButton.disabled = !on;
			refreshButton.disabled = !on;
			pairHint.textContent = on ? '' : status.enabled ? 'Waiting for the relay to connect…' : 'Turn Remote on to pair a device.';
			if (!on) {
				deviceList.textContent = '';
				deviceList.appendChild(el('div', 'hint remote-device-empty', status.enabled ? 'Paired devices appear once Remote is connected.' : 'Turn Remote on to see paired devices.'));
			}
		}
		renderGate();

		/** Relative last-seen time, mirroring `main.js`'s own `relTime` helper — duplicated, not shared, since this is a separate script with no module boundary between the two. */
		function relDeviceTime(ts) {
			if (!ts) { return 'never'; }
			const min = Math.floor((now() - ts) / 60000);
			if (min < 1) { return 'just now'; }
			if (min < 60) { return `${min}m ago`; }
			const hr = Math.floor(min / 60);
			if (hr < 24) { return `${hr}h ago`; }
			const day = Math.floor(hr / 24);
			if (day < 7) { return `${day}d ago`; }
			return new Date(ts).toLocaleDateString();
		}

		/** @param {DeviceInfo[]} devices */
		function renderDevices(devices) {
			deviceList.textContent = ''; // textContent assignment, not innerHTML — drops any previous rows
			const active = devices.filter(d => d.revokedAt === null);
			if (active.length === 0) {
				deviceList.appendChild(el('div', 'hint remote-device-empty', 'No paired devices yet.'));
				return;
			}
			for (const device of active) {
				const row = el('div', 'remote-device-row');
				// The name, then when it was paired and last seen, stacked: a list of phones is
				// told apart by those two facts, not by a bare name and a time.
				const info = el('div', 'remote-device-info');
				info.appendChild(el('span', 'remote-device-name', device.name.replace(/ \(Stormcoder (?:PWA|app)\)$/, '')));
				const meta = el('div', 'remote-device-meta');
				if (device.createdAt) { meta.appendChild(el('span', undefined, `Paired ${relDeviceTime(device.createdAt)} · `)); }
				meta.appendChild(el('span', undefined, 'last seen '));
				meta.appendChild(el('span', 'remote-device-lastseen', relDeviceTime(device.lastSeenAt)));
				info.appendChild(meta);
				row.appendChild(info);
				const revokeButton = el('button', 'mini-button remote-revoke', 'Revoke');
				revokeButton.addEventListener('click', () => {
					// No follow-up `listDevices` here: `chatViewProvider.ts`'s `case
					// 'revokeDevice':` now awaits the relay's confirmation and pushes the
					// refreshed list back itself. Firing our own `listDevices` immediately after
					// used to race the revoke it was meant to reflect — two independent round
					// trips with no guaranteed order — and could show this device as still active
					// right after clicking Revoke.
					deps.post({ type: 'revokeDevice', deviceId: device.id });
				});
				row.appendChild(revokeButton);
				deviceList.appendChild(row);
			}
		}

		function clearCountdown() {
			if (countdownTimer !== undefined) {
				clearInterval(countdownTimer);
				countdownTimer = undefined;
			}
		}

		/** @param {PairingResult} pairing */
		function renderPairingCard(pairing) {
			clearCountdown();
			cardMount.textContent = ''; // drops any previous card; textContent assignment, not innerHTML

			const card = el('div', 'remote-pairing-card');
			card.appendChild(el('div', 'remote-pairing-title', 'Pair a device'));
			card.appendChild(el('div', 'hint', 'Scan the code with the Stormcoder app, or open the link on your phone. The pairing key never leaves the link.'));

			// The code on the left, the key and the clock on the right; they stack when the panel is narrow.
			const body = el('div', 'remote-pairing-body');
			try {
				body.appendChild(buildQrSvg(pairing.url));
			} catch {
				// A long tunnel address can outgrow the small QR encoder: the link below still works.
				body.appendChild(el('div', 'hint', 'The link is too long for a QR code. Copy the link below instead.'));
			}
			const side = el('div', 'remote-pairing-side');
			side.appendChild(el('div', 'hint', 'Pairing key'));
			const codeRow = el('div', 'remote-pairing-code', pairing.code);
			side.appendChild(codeRow);
			const expiry = el('div', 'remote-pairing-expiry');
			side.appendChild(expiry);
			// The time left as a line that shortens, so it can be read without reading the number.
			const timer = el('div', 'remote-pairing-timer');
			const timerFill = el('div', 'remote-pairing-timer-fill');
			timer.appendChild(timerFill);
			side.appendChild(timer);
			body.appendChild(side);
			card.appendChild(body);

			// The link as text too: the QR needs a camera, and a phone that cannot scan (or a
			// code read off another screen) needs the address to type or paste.
			const linkRow = el('div', 'remote-pairing-link');
			const linkInput = /** @type {HTMLInputElement} */ (el('input', 'remote-pairing-link-input'));
			linkInput.setAttribute('type', 'text');
			linkInput.setAttribute('readonly', 'readonly');
			linkInput.setAttribute('aria-label', 'Pairing link');
			linkInput.value = pairing.url;
			linkInput.addEventListener('focus', () => { if (typeof linkInput.select === 'function') { linkInput.select(); } });
			const copyButton = el('button', 'mini-button', 'Copy link');
			copyButton.addEventListener('click', () => {
				copyText(pairing.url).then(() => {
					copyButton.textContent = 'Copied';
					setTimeout(() => { copyButton.textContent = 'Copy link'; }, 1500);
				}, () => {
					// No clipboard access (a locked-down webview): leave the link selected to copy by hand.
					if (typeof linkInput.select === 'function') { linkInput.select(); }
					copyButton.textContent = 'Press Ctrl+C';
				});
			});
			linkRow.appendChild(linkInput);
			linkRow.appendChild(copyButton);
			card.appendChild(linkRow);

			if (pairing.hint) {
				card.appendChild(el('div', 'hint remote-pairing-hint', pairing.hint));
			}

			const totalMs = Math.max(1, pairing.expiresAt - now());
			function tick() {
				const remainingMs = pairing.expiresAt - now();
				if (remainingMs <= 0) {
					expiry.textContent = 'Expired — request a new pairing key.';
					timerFill.style.transform = 'scaleX(0)';
					clearCountdown();
					return;
				}
				expiry.textContent = `Expires in ${Math.ceil(remainingMs / 1000)}s`;
				timerFill.style.transform = `scaleX(${Math.min(1, remainingMs / totalMs)})`;
			}
			tick();
			countdownTimer = setInterval(tick, 1000);
			// Node's timer has `.unref()` so a lingering interval never keeps a test process
			// alive; a browser's numeric timer id has no such method, hence the guard.
			if (countdownTimer && typeof (/** @type {any} */ (countdownTimer)).unref === 'function') {
				(/** @type {any} */ (countdownTimer)).unref();
			}

			const doneButton = el('button', 'mini-button', 'Done');
			doneButton.addEventListener('click', () => {
				clearCountdown();
				cardMount.textContent = '';
			});
			card.appendChild(doneButton);

			cardMount.appendChild(card);
		}

		return {
			/**
			 * Applies the host's `remote` message: connection status, and — when this reply is
			 * answering a `requestPairing`/`listDevices` — a freshly minted pairing code or
			 * device list to show.
			 * @param {RemoteStatusPayload} payload
			 */
			update(payload) {
				const wasConnected = status.connected;
				status = {
					enabled: !!payload.enabled, connected: !!payload.connected, idleDisabled: !!payload.idleDisabled,
					tunnel: payload.tunnel, temporaryAddress: !!payload.temporaryAddress, reason: payload.reason,
				};
				renderStatus();
				renderGate();
				if (!wasConnected && status.connected && !payload.devices) {
					// Just connected: now there is a list to ask for.
					deps.post({ type: 'listDevices' });
				}
				// Cleared on every update that doesn't carry one — a stale denial ("not
				// connected yet") must not keep showing once a request actually succeeds.
				errorLine.textContent = payload.error || '';
				errorLine.classList.toggle('hidden', !payload.error);
				if (payload.pairing) {
					renderPairingCard(payload.pairing);
				}
				if (payload.devices) {
					renderDevices(payload.devices);
				}
			},
		};
	}

	// @ts-ignore — the webview's own namespace, consumed by main.js and the pairing-card tests.
	globalThis.StormPairing = { create };
}());
