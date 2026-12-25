// The update service: background download, ready/install, manual checks, and the fallback for
// installs that cannot replace themselves. A fake backend stands in for electron-updater.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-updater-'));
await esbuild.build({ entryPoints: [path.join(root, 'host/updater.ts')], outfile: path.join(tmp, 'updater.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const { createRequire } = await import('node:module');
const { UpdateService, compareVersions } = createRequire(import.meta.url)(path.join(tmp, 'updater.cjs'));

/** A stand-in for `autoUpdater`: `script` runs inside checkForUpdates and may emit events or throw. */
function fakeBackend(script) {
	const listeners = {};
	const calls = { checks: 0, installs: [] };
	const backend = {
		autoDownload: false, autoInstallOnAppQuit: false,
		on(event, l) { (listeners[event] ??= []).push(l); },
		emit(event, ...args) { (listeners[event] ?? []).forEach(l => l(...args)); },
		async checkForUpdates() { calls.checks++; await script(backend); },
		quitAndInstall(...args) { calls.installs.push(args); },
	};
	return { backend, calls };
}
const make = (script, extra = {}) => {
	const fake = fakeBackend(script);
	const log = [];
	const service = new UpdateService({ backend: async () => fake.backend, version: '1.3.6', canSelfUpdate: true, repo: 'o/r', initialDelayMs: 0, log: (l, m) => log.push(`${l}: ${m}`), ...extra });
	const seen = [];
	service.onChange(s => seen.push(s.status));
	return { service, fake, seen, log };
};

try {
	// Versions order numerically, and a pre-release sorts below its release.
	assert.equal(compareVersions('1.10.0', '1.9.2'), 1);
	assert.equal(compareVersions('v1.3.6', '1.3.6'), 0);
	assert.equal(compareVersions('1.3.6-beta.1', '1.3.6'), -1);
	assert.equal(compareVersions('1.3', '1.3.1'), -1);
	assert.equal(compareVersions('1.0.0-rc.10', '1.0.0-rc.9'), 1, 'numeric identifiers compare numerically');
	assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
	assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1);
	assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1, 'a longer list wins a tie');
	assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1, 'numeric sorts below alphanumeric');
	assert.equal(compareVersions('1.0.0+build5', '1.0.0'), 0, 'build metadata is ignored');

	// An updater that will not load (autoUpdater missing) does not end in a bare error: the release is still reported.
	{
		const service = new UpdateService({ backend: async () => { throw new Error('autoUpdater missing'); }, version: '1.4.1', canSelfUpdate: true, repo: 'o/r', initialDelayMs: 0, latestRelease: async () => ({ version: '1.4.2', url: 'https://example.test/r' }) });
		await service.check(true);
		const s = service.state();
		assert.equal(s.status, 'available');
		assert.equal(s.version, '1.4.2');
		assert.equal(s.releaseUrl, 'https://example.test/r');
		assert.equal(s.error, undefined);
	}

	// A newer release downloads by itself, reports progress, and waits to be installed.
	{
		const { service, fake, seen } = make(async b => {
			b.emit('update-available', { version: '1.4.0' });
			b.emit('download-progress', { percent: 41.6 });
			b.emit('update-downloaded', { version: '1.4.0' });
		});
		await service.check(false);
		assert.deepEqual(seen, ['checking', 'downloading', 'downloading', 'ready']);
		assert.equal(fake.backend.autoDownload, true);
		assert.equal(fake.backend.autoInstallOnAppQuit, true);
		const s = service.state();
		assert.equal(s.status, 'ready');
		assert.equal(s.version, '1.4.0');
		assert.equal(s.percent, 100);
		assert.equal(s.manual, false);
		assert.equal(s.releaseUrl, 'https://github.com/o/r/releases/tag/v1.4.0');
		// Checking again while an update waits does not ask GitHub again.
		await service.check(true);
		assert.equal(fake.calls.checks, 1);
		assert.equal(service.state().status, 'ready');
		assert.equal(service.state().manual, true);
		await service.install();
		assert.deepEqual(fake.calls.installs, [[false, true]]);
	}

	// install() is a no-op unless something is ready, and runs beforeInstall first.
	{
		const order = [];
		const { service, fake } = make(async b => { b.emit('update-not-available'); }, { beforeInstall: async () => { order.push('shutdown'); } });
		await service.check(true);
		await service.install();
		assert.deepEqual(fake.calls.installs, []);
		const again = make(async b => { b.emit('update-downloaded', { version: '2.0.0' }); }, { beforeInstall: async () => { order.push('shutdown'); } });
		again.fake.backend.quitAndInstall = () => order.push('install');
		await again.service.check(false);
		await again.service.install();
		assert.deepEqual(order, ['shutdown', 'install']);
	}

	// A manual check that finds nothing says so; a background one stays quiet (manual is false).
	{
		const manual = make(async b => { b.emit('update-not-available'); });
		await manual.service.check(true);
		assert.equal(manual.service.state().status, 'uptodate');
		assert.equal(manual.service.state().manual, true);
		const background = make(async b => { b.emit('update-not-available'); });
		await background.service.check(false);
		assert.equal(background.service.state().manual, false);
	}

	// A failed check is an error once, even though the backend both emits and rejects.
	{
		const { service, log } = make(async b => { const err = new Error('net down'); b.emit('error', err); throw err; });
		await service.check(true);
		assert.equal(service.state().status, 'error');
		assert.equal(service.state().error, 'net down');
		assert.equal(log.length, 1);
		// The next check can still succeed.
	}

	// A download that fails after a version was found falls back to the release page.
	{
		const { service } = make(async b => { b.emit('update-available', { version: '1.5.0' }); b.emit('error', new Error('signature mismatch')); });
		await service.check(false);
		const s = service.state();
		assert.equal(s.status, 'available');
		assert.equal(s.version, '1.5.0');
		assert.match(s.releaseUrl, /releases/);
		assert.equal(s.why, 'download');
	}

	// That failure is not final: the next check tries again, in the background too, and soon.
	{
		let online = false;
		const { service, fake } = make(async b => {
			b.emit('update-available', { version: '1.5.0' });
			if (!online) { const err = new Error('net::ERR_CONNECTION_RESET'); b.emit('error', err); throw err; }
			b.emit('update-downloaded', { version: '1.5.0' });
		}, { initialDelayMs: 5, intervalMs: 60_000, retryMs: 20 });
		service.start();
		await new Promise(r => setTimeout(r, 15));
		assert.equal(service.state().status, 'available');
		await new Promise(r => setTimeout(r, 200));
		assert.ok(fake.calls.checks >= 2 && fake.calls.checks <= 4, `the wait grows each time (${fake.calls.checks} checks)`);
		online = true;
		await service.check(true);
		assert.equal(service.state().status, 'ready');
		assert.equal(service.state().why, undefined);
		assert.equal(service.state().error, undefined);
		service.stop();
	}

	// With an update waiting, a background check finds a release newer still, and nothing else changes it.
	{
		let answer = async () => undefined;
		const { service, fake, seen } = make(b => answer(b));
		const offer = version => async b => { b.emit('update-available', { version }); b.emit('download-progress', { percent: 50 }); b.emit('update-downloaded', { version }); };
		answer = offer('1.5.0');
		await service.check(false);
		seen.length = 0;
		await service.check(false);
		answer = async b => { b.emit('update-not-available'); };
		await service.check(false);
		answer = async b => { const err = new Error('offline'); b.emit('error', err); throw err; };
		await service.check(false);
		assert.deepEqual([service.state().status, service.state().version, seen], ['ready', '1.5.0', []], 'the same release, none and no network leave it as it was');
		answer = offer('1.6.0');
		await service.check(false);
		assert.deepEqual([service.state().status, service.state().version], ['ready', '1.6.0']);
		assert.equal(fake.calls.checks, 5);
		// The OS refusing the downloaded update afterwards (an unsigned macOS build) ends in the release page.
		fake.backend.emit('error', new Error('Could not get code signature'));
		assert.deepEqual([service.state().status, service.state().why], ['available', 'install']);
		await service.check(false);
		assert.equal(fake.calls.checks, 5, 'and is not downloaded over and over in the background');
	}

	// An installer that does not start gives the app back: by an error, by throwing, or by nothing happening.
	for (const how of [b => b.emit('error', new Error('EROFS')), () => { throw new Error('EROFS'); }, () => undefined]) {
		const order = [];
		const { service, fake } = make(async b => { b.emit('update-downloaded', { version: '2.0.0' }); }, {
			installTimeoutMs: 30, beforeInstall: async () => { order.push('stopped'); }, installFailed: () => { order.push('started'); },
		});
		fake.backend.quitAndInstall = () => how(fake.backend);
		await service.check(false);
		await service.install();
		await new Promise(r => setTimeout(r, 80));
		assert.deepEqual(order, ['stopped', 'started']);
		const s = service.state();
		assert.deepEqual([s.status, s.why, s.manual, s.version], ['available', 'install', true, '2.0.0'], 'and says so');
		assert.match(s.releaseUrl, /releases/);
	}

	// An install that cannot update itself still learns about newer releases from GitHub.
	{
		const newer = make(async () => { throw new Error('must not be used'); }, { canSelfUpdate: false, latestRelease: async () => ({ version: '1.4.0', url: 'https://github.com/o/r/releases/tag/v1.4.0' }) });
		await newer.service.check(true);
		assert.equal(newer.service.state().status, 'available');
		assert.equal(newer.service.state().version, '1.4.0');
		assert.equal(newer.service.state().why, 'unsupported');
		assert.equal(newer.fake.calls.checks, 0);
		// Offline at the next background check: the release that was found stays on offer.
		let calls = 0;
		const later = make(async () => undefined, { canSelfUpdate: false, latestRelease: async () => { if (calls++) { throw new Error('offline'); } return { version: '1.4.0', url: 'u' }; } });
		await later.service.check(false);
		await later.service.check(false);
		assert.deepEqual([calls, later.service.state().status, later.service.state().version], [2, 'available', '1.4.0']);
		const same = make(async () => undefined, { canSelfUpdate: false, latestRelease: async () => ({ version: '1.3.6', url: 'x' }) });
		await same.service.check(true);
		assert.equal(same.service.state().status, 'uptodate');
		const broken = make(async () => undefined, { canSelfUpdate: false, latestRelease: async () => { throw new Error('GitHub answered 403'); } });
		await broken.service.check(true);
		assert.equal(broken.service.state().status, 'error');
	}

	// Overlapping checks share one run.
	{
		let release;
		const { service, fake } = make(async b => { await new Promise(r => { release = r; }); b.emit('update-not-available'); });
		const a = service.check(false);
		const b = service.check(true);
		await new Promise(r => setTimeout(r, 10));
		release();
		await Promise.all([a, b]);
		assert.equal(fake.calls.checks, 1);
	}

	// The background schedule checks once after its delay and stops when asked.
	{
		const { service, fake } = make(async b => { b.emit('update-not-available'); }, { initialDelayMs: 20, intervalMs: 0 });
		service.start();
		await new Promise(r => setTimeout(r, 120));
		assert.equal(fake.calls.checks, 1);
		service.stop();
	}
	console.log('All updater assertions passed.');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
