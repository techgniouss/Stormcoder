// The login shell's PATH on macOS and Linux: read past banners, given up on when the shell hangs
// or fails, and merged ahead of the PATH the app was started with.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-path-'));
await esbuild.build({ entryPoints: [path.join(root, 'host/loginPath.ts')], outfile: path.join(tmp, 'p.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const { createRequire } = await import('node:module');
const { mergePath, loginShellPath, adoptLoginShellPath } = createRequire(import.meta.url)(path.join(tmp, 'p.cjs'));
const D = path.delimiter;

assert.equal(mergePath(['/a', '/b'].join(D), ['/b', '/c', '', '/a'].join(D)), ['/a', '/b', '/c'].join(D));
assert.equal(mergePath('/a', undefined), '/a');

if (process.platform === 'win32') {
	assert.equal(await adoptLoginShellPath('C:\\x\\bash.exe'), false, 'Windows apps already get the whole PATH');
	console.log('test-login-path: the shell itself is not used on Windows');
} else {
	/** A shell whose startup does `rc` and which then runs its `-c` command. */
	const fakeShell = (name, rc) => {
		const file = path.join(tmp, name);
		fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = -ilc ] || exit 9\n${rc}\neval "$2"\n`, { mode: 0o755 });
		return file;
	};
	const good = fakeShell('good', 'echo "Welcome back! PATH=/not/this"\nPATH="/opt/homebrew/bin:/usr/bin:/bin"; export PATH');
	assert.equal(await loginShellPath(good), '/opt/homebrew/bin:/usr/bin:/bin');
	const before = process.env.PATH;
	process.env.PATH = '/usr/bin:/only/here';
	assert.equal(await adoptLoginShellPath(good), true);
	assert.equal(process.env.PATH, '/opt/homebrew/bin:/usr/bin:/bin:/only/here');
	// A shell that hangs costs the time limit and no more, and nothing it started is left behind.
	const pidFile = path.join(tmp, 'pid');
	const slow = fakeShell('slow', `sleep 60 &\necho $! > ${pidFile}\nwait`);
	const started = Date.now();
	assert.equal(await adoptLoginShellPath(slow, 400), false);
	assert.ok(Date.now() - started < 3000);
	assert.equal(process.env.PATH, '/opt/homebrew/bin:/usr/bin:/bin:/only/here', 'the PATH is left alone');
	await new Promise(r => setTimeout(r, 200));
	const stat = `/proc/${fs.readFileSync(pidFile, 'utf8').trim()}/stat`;
	assert.ok(!fs.existsSync(stat) || / Z /.test(fs.readFileSync(stat, 'utf8')), 'what the shell started is stopped');
	assert.equal(await loginShellPath(fakeShell('fails', 'exit 1')), undefined);
	assert.equal(await loginShellPath(path.join(tmp, 'missing')), undefined);
	assert.equal(await adoptLoginShellPath('zsh'), false, 'only an absolute path is run');
	assert.equal(await adoptLoginShellPath(undefined), false);
	process.env.PATH = before;
	// The real thing, where there is one.
	if (fs.existsSync('/bin/bash')) { assert.match(await loginShellPath('/bin/bash') ?? '', /\/bin/); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-login-path: all assertions passed');
