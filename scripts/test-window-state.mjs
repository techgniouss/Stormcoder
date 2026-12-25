// Where the window comes back, and which argument of a command line is a project folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-win-'));
await esbuild.build({ entryPoints: ['windowState', 'launchArgs'].map(f => path.join(root, `electron/${f}.ts`)), outdir: tmp, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);
const { restoreWindowState, captureWindowState } = require(path.join(tmp, 'windowState.cjs'));
const { folderArgument } = require(path.join(tmp, 'launchArgs.cjs'));

const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }];
const window = (over = {}) => ({ isMaximized: () => false, isFullScreen: () => false, isMinimized: () => false, getNormalBounds: () => ({ x: 100, y: 80, width: 1300, height: 900 }), ...over });

// A round trip keeps the size, the position and how the window was shown.
const plain = restoreWindowState(captureWindowState(window(), { theme: 'light' }), screens);
assert.deepEqual(plain, { x: 100, y: 80, width: 1300, height: 900, maximized: false, fullscreen: false, theme: 'light' });
assert.equal(restoreWindowState(captureWindowState(window({ isFullScreen: () => true }), undefined), screens).fullscreen, true, 'full screen comes back');
const max = restoreWindowState(captureWindowState(window({ isMaximized: () => true }), undefined), screens);
assert.deepEqual([max.maximized, max.width], [true, 1300], 'maximised comes back, with the size to return to');
// Closed while minimised: the position is kept, and so is the fact that it was maximised before.
const min = captureWindowState(window({ isMinimized: () => true }), { maximized: true });
assert.deepEqual([min.maximized, min.width], [true, 1300]);
// A file from an earlier version may say maximised and nothing about a size.
assert.deepEqual(restoreWindowState({ theme: 'dark', maximized: true }, screens), { maximized: true, fullscreen: false, theme: 'dark' });
// On a scaled display a window opens a little larger than asked. Left alone it is saved as asked, so it
// does not grow from start to start; a side the user changed is saved as it is.
const asked = { x: 100, y: 80, width: 1297, height: 897 };
const got = { x: 100, y: 80, width: 1300, height: 900 };
const size = (now, placed) => { const s = captureWindowState(window({ getNormalBounds: () => now }), undefined, placed); return [s.x, s.y, s.width, s.height]; };
assert.deepEqual(size(got, { asked, got }), [100, 80, 1297, 897]);
assert.deepEqual(size({ ...got, width: 1301 }, { asked, got }), [100, 80, 1297, 897], 'rounding once more is no change');
assert.deepEqual(size({ ...got, x: 400, width: 1100 }, { asked, got }), [400, 80, 1100, 897]);
assert.deepEqual(size(got, { asked: { width: 1297, height: 897 }, got }), [100, 80, 1297, 897], 'a window opened without a position');
// Nonsense and unplugged displays.
for (const raw of [undefined, null, 7, [], {}, { width: 'x', height: 3 }, { width: 100, height: 100 }, { width: 1e9, height: 900 }]) {
	assert.equal(restoreWindowState(raw, screens).width, undefined);
}
const away = restoreWindowState({ x: 5000, y: 100, width: 1300, height: 900 }, screens);
assert.deepEqual([away.x, away.y, away.width], [undefined, undefined, 1300]);

// Command lines: a folder, however it is given, and nothing that is not one.
const project = path.join(tmp, 'my project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(tmp, 'file.txt'), '');
const app = path.join(tmp, 'app.asar');
const find = (...argv) => folderArgument(['/opt/stormcoder', ...argv], tmp, app);
assert.equal(find('my project'), project);
assert.equal(find('--allow-file-access-from-files', '--user-data-dir=/x', project), project, 'switches are skipped');
assert.equal(find('.'), tmp);
assert.equal(find('stormcoder://openvs.openvs-chat/auth-callback?x=1', 'file.txt', 'missing', ''), undefined);
assert.equal(find(), undefined);
assert.equal(folderArgument(['electron', '.', project], app, app), project, 'the app itself, run from source, is not a project');
assert.equal(find(`${tmp}${path.sep}"`), tmp, 'a closing quote the shell left behind');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-window-state: all assertions passed');
