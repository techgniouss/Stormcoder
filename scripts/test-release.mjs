// The release workflow's completeness check, and that the workflow and packaging still use it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { releaseProblems } from './check-release.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const V = '1.5.0';
const assets = ['Stormcoder-Setup-1.5.0.exe', 'Stormcoder-Setup-1.5.0.exe.blockmap', 'Stormcoder-1.5.0.dmg', 'Stormcoder-1.5.0-arm64.dmg', 'Stormcoder-1.5.0-mac.zip', 'Stormcoder-1.5.0-arm64-mac.zip', 'Stormcoder-1.5.0.AppImage', 'stormcoder_1.5.0_amd64.deb', 'latest.yml', 'latest-mac.yml', 'latest-linux.yml'];
const feed = (...files) => `version: ${V}\nfiles:\n${files.map(f => `  - url: ${f}\n    sha512: x==\n    size: 1\n`).join('')}path: ${files[0]}\nreleaseDate: '2026-12-23T00:00:00.000Z'\n`;
const feeds = {
	'latest.yml': feed('Stormcoder-Setup-1.5.0.exe'),
	'latest-mac.yml': feed('Stormcoder-1.5.0-mac.zip', 'Stormcoder-1.5.0-arm64-mac.zip', 'Stormcoder-1.5.0.dmg'),
	'latest-linux.yml': feed('Stormcoder-1.5.0.AppImage'),
};
assert.deepEqual(releaseProblems(V, assets, feeds), []);
assert.match(releaseProblems(V, assets, { ...feeds, 'latest.yml': undefined }).join(), /latest\.yml is missing/);
assert.match(releaseProblems(V, assets.filter(a => !a.endsWith('.exe')), feeds).join(), /names Stormcoder-Setup-1\.5\.0\.exe, which was not uploaded.*Windows installer: 0 of 1/);
assert.match(releaseProblems(V, assets.filter(a => a !== 'Stormcoder-1.5.0-arm64.dmg'), feeds).join(), /disk image.*1 of 2/);
assert.match(releaseProblems('1.6.0', assets, feeds).join(), /for 1\.5\.0, not 1\.6\.0/);
assert.match(releaseProblems('1.6.0-beta.2', [], {}).join(), /beta-mac\.yml is missing/);

// Nothing is public before the tests passed and every file is there.
const workflow = read('.github/workflows/release.yml');
assert.match(workflow, /\n {2}draft:\n {4}needs: test\n/);
assert.match(workflow, /\n {2}dist:\n {4}needs: draft\n/);
assert.match(workflow, /\n {2}publish:\n {4}needs: \[draft, dist\]\n/);
assert.ok(workflow.indexOf('scripts/check-release.mjs') < workflow.indexOf('--draft=false') && workflow.includes('scripts/check-release.mjs'));
assert.match(read('electron-builder.yml'), /releaseType: draft/);
assert.match(read('electron-builder.yml'), /"!dist\/dev-host\.js"/, 'the dev host is not shipped');
assert.match(read('.github/workflows/ci.yml'), /node test\/run\.mjs\n/, 'CI runs every end-to-end suite');
console.log('test-release: all assertions passed');
