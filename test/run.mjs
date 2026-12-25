// Runs the end-to-end suites one after another, on any system: `node test/run.mjs` for all of
// them, or with names (`node test/run.mjs e2e update-e2e`). Suites that open a real window get a
// virtual display on Linux when there is none. Everything runs even after a failure, and the
// exit code says whether anything failed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
/** In the order they run; `display` marks the ones that open Electron. */
const SUITES = [
	['e2e'], ['chat-e2e'], ['chat-ui-e2e'], ['shell-e2e'], ['commands-e2e'], ['worktree-e2e'],
	['engine-e2e'], ['engine-commands-e2e'], ['engine-panel-e2e'], ['engine-switchback-e2e'],
	['multi-account-e2e'], ['update-e2e'], ['progress-cancel-e2e'], ['working-strip-e2e'], ['custom-e2e'], ['memory-e2e'],
	['remote-e2e'], ['android-shell'],
	['electron-smoke', 'display'], ['bench-appkeys', 'display'],
];
// A suite that nobody listed would never run anywhere: CI skipped seven of them that way.
const helpers = new Set(['browser', 'electron-browser', 'fake-registry', 'harness', 'run']);
const unlisted = fs.readdirSync(here).filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4)).filter(n => !helpers.has(n) && !SUITES.some(([name]) => name === n));
if (unlisted.length) { console.error(`Not listed in test/run.mjs: ${unlisted.join(', ')}`); process.exit(1); }

const wanted = process.argv.slice(2);
const unknown = wanted.filter(n => !SUITES.some(([name]) => name === n));
if (unknown.length) { console.error(`No such suite: ${unknown.join(', ')}. There are: ${SUITES.map(([n]) => n).join(', ')}`); process.exit(1); }

const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
const failed = [];
for (const [name, display] of SUITES.filter(([n]) => !wanted.length || wanted.includes(n))) {
	const script = path.join(here, `${name}.mjs`);
	const virtual = noDisplay && (display || process.env.MJ_BROWSER === 'electron');
	const started = Date.now();
	console.log(`\n=== ${name}`);
	const run = virtual
		? spawnSync('xvfb-run', ['-a', process.execPath, script], { stdio: 'inherit' })
		: spawnSync(process.execPath, [script], { stdio: 'inherit' });
	if (run.error) { console.error(run.error.message); }
	if (run.status !== 0) { failed.push(name); }
	console.log(`=== ${name}: ${run.status === 0 ? 'passed' : 'FAILED'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll end-to-end suites passed.');
process.exit(failed.length ? 1 : 0);
