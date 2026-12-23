// Is a draft release complete? Every platform's update feed must be there, be for this version,
// and name only files that were uploaded; and every installer people download must be there.
// Usage: node scripts/check-release.mjs <version> <file listing the assets> <folder with the .yml feeds>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The update feeds electron-builder writes: `latest*.yml`, or `beta*.yml` for 1.2.3-beta.1. */
const feedNames = version => { const channel = /-([A-Za-z]+)/.exec(version)?.[1] ?? 'latest'; return [`${channel}.yml`, `${channel}-mac.yml`, `${channel}-linux.yml`]; };
const INSTALLERS = [['Windows installer', /\.exe$/, 1], ['macOS disk image (Intel and Apple silicon)', /\.dmg$/, 2], ['macOS update archive (both)', /\.zip$/, 2], ['Linux AppImage', /\.AppImage$/, 1], ['Linux .deb', /\.deb$/, 1]];

/** Returns what is wrong, or an empty list. `feeds` maps a feed's name to its text. */
export function releaseProblems(version, assets, feeds) {
	const problems = [];
	for (const name of feedNames(version)) {
		const text = feeds[name];
		if (!text) { problems.push(`${name} is missing`); continue; }
		const stated = /^version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1];
		if (stated !== version) { problems.push(`${name} is for ${stated ?? 'no version'}, not ${version}`); }
		const files = [...text.matchAll(/^\s*-?\s*url:\s*['"]?(.+?)['"]?\s*$/gm)].map(m => m[1]);
		if (!files.length) { problems.push(`${name} names no file`); }
		for (const file of files) {
			if (!assets.includes(file)) { problems.push(`${name} names ${file}, which was not uploaded`); }
		}
	}
	for (const [what, pattern, count] of INSTALLERS) {
		const found = assets.filter(a => pattern.test(a) && a.includes(version)).length;
		if (found < count) { problems.push(`${what}: ${found} of ${count} uploaded`); }
	}
	return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [version, assetsFile, feedsDir] = process.argv.slice(2);
	const assets = fs.readFileSync(assetsFile, 'utf8').split(/\r?\n/).filter(Boolean);
	const feeds = Object.fromEntries(feedNames(version).map(f => [f, path.join(feedsDir, f)]).filter(([, p]) => fs.existsSync(p)).map(([f, p]) => [f, fs.readFileSync(p, 'utf8')]));
	const problems = releaseProblems(version, assets, feeds);
	for (const p of problems) { console.error(`::error::${p}`); }
	if (problems.length) { console.error('The release stays a draft.'); process.exit(1); }
	console.log(`v${version}: ${assets.length} files, complete.`);
}
