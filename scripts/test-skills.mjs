/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for src/skills.ts's workspace skill discovery. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-skills.mjs
//
// Skills are usually published as `<id>/SKILL.md` with `name:`/`description:` frontmatter.
// Only `<id>.md` files with a `> quote` description used to be understood, so a skill copied
// in from upstream appeared with no description, or not at all.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';

const FILE = 1;
const DIRECTORY = 2;
// The real bundled file, as the folded (`description: >`) case models actually meet.
const caveman = fs.readFileSync(new URL('../skills/caveman.md', import.meta.url), 'utf8');
const files = {
	'/repo/.openvs/skills/plain.md': '# Plain Skill\n> Says what it does.\n\nBody.',
	'/repo/.openvs/skills/quoted.md': '---\r\nname: "Quoted Name"\r\ndescription: \'single line\'\r\n---\r\n# A Heading\r\n> not this\r\n',
	'/repo/.openvs/skills/compress/SKILL.md': caveman,
	'/repo/.openvs/skills/UPPER.MD': '---\nname: Upper\ndescription: first part\n  second part\n---\nbody',
	'/repo/.openvs/skills/README.md': '# Readme\n> not a skill',
	'/repo/.openvs/skills/linked.md': '# Linked\n> via symlink',
	'/repo/.openvs/skills/bad.md': '---\nname: Bad\ndescription: "unclosed\n---\nbody',
};
const dirs = {
	'/repo/.openvs/skills': [['plain.md', FILE], ['quoted.md', FILE], ['compress', DIRECTORY], ['empty', DIRECTORY], ['notes.txt', FILE], ['UPPER.MD', FILE], ['README.md', FILE], ['linked.md', 0], ['bad.md', FILE]],
};
const vscodeStub = {
	FileType: { Unknown: 0, File: FILE, Directory: DIRECTORY, SymbolicLink: 64 },
	Uri: { joinPath: (base, ...parts) => ({ path: [base.path, ...parts].join('/') }) },
	workspace: {
		workspaceFolders: [{ uri: { path: '/repo' } }],
		getConfiguration: () => ({ get: () => [] }),
		fs: {
			async stat() { return { type: FILE | 64 }; },
			async readFile(uri) {
				if (!(uri.path in files)) { throw new Error(`ENOENT ${uri.path}`); }
				return new TextEncoder().encode(files[uri.path]);
			},
			async readDirectory(uri) {
				if (!(uri.path in dirs)) { throw new Error(`ENOENT ${uri.path}`); }
				return dirs[uri.path];
			},
		},
	},
};
const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
const { SkillRegistry } = await import(new URL('../out/skills.js', import.meta.url));

const found = (await new SkillRegistry(undefined, '').list())
	.filter(s => s.source === 'file')
	.map(s => ({ id: s.id, name: s.name, description: s.description.slice(0, 60) }));
assert.deepStrictEqual(found, [
	{ id: 'plain', name: 'Plain Skill', description: 'Says what it does.' },
	{ id: 'quoted', name: 'Quoted Name', description: 'single line' },
	{ id: 'compress', name: 'caveman-compress', description: 'Compress natural language memory files (CLAUDE.md, todos, pr' },
	{ id: 'UPPER', name: 'Upper', description: 'first part second part' },
	{ id: 'linked', name: 'Linked', description: 'via symlink' },
	{ id: 'bad', name: 'Bad', description: '"unclosed' },
]);

// Skills in the formats and folders other agents use, on real folders: the home folder's always, a
// project's shared ones only when it is trusted, the project's own for this app over all of them.
{
	const os = await import('node:os');
	const path = await import('node:path');
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-skills-'));
	const home = path.join(tmp, 'home');
	const repo = path.join(tmp, 'repo');
	const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
	const skill = (name, description, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\nBody of ${name}.`;
	put(path.join(home, '.claude/skills/release/SKILL.md'), skill('Release', 'Cut a release'));
	put(path.join(home, '.claude/skills/shared/SKILL.md'), skill('Shared', 'from home'));
	put(path.join(repo, '.agents/skills/deploy/SKILL.md'), skill('Deploy', 'Deploy the app', 'disable-model-invocation: true\n'));
	put(path.join(repo, '.claude/skills/review/SKILL.md'), skill('Review', 'House review'));
	put(path.join(repo, '.claude/skills/review/references/list.md'), 'the checklist');
	put(path.join(repo, '.claude/skills/review/.env'), 'KEY=1');
	put(path.join(repo, '.claude/skills/shared/SKILL.md'), skill('Shared', 'from the project'));
	put(path.join(repo, '.stormcoder/skills/shared.md'), skill('Shared', 'for this app'));
	put(path.join(repo, 'secret.txt'), 'outside');
	const uri = p => ({ path: p, fsPath: p });
	vscodeStub.Uri = { file: uri, joinPath: (base, ...parts) => uri(path.join(base.path, ...parts)) };
	vscodeStub.workspace.workspaceFolders = [{ uri: uri(repo) }];
	vscodeStub.workspace.fs = {
		async stat(u) { return { type: fs.statSync(u.path).isDirectory() ? DIRECTORY : FILE }; },
		async readFile(u) { return fs.readFileSync(u.path); },
		async readDirectory(u) { return fs.readdirSync(u.path, { withFileTypes: true }).map(e => [e.name, e.isDirectory() ? DIRECTORY : FILE]); },
	};
	const registry = new SkillRegistry(undefined, home);
	const ids = async () => (await registry.list()).filter(s => s.source !== 'built-in').map(s => `${s.id}:${s.source}:${s.description}`).sort();
	vscodeStub.workspace.isTrusted = false;
	assert.deepStrictEqual(await ids(), ['release:user:Cut a release', 'shared:file:for this app']);
	vscodeStub.workspace.isTrusted = true;
	assert.deepStrictEqual(await ids(), ['deploy:file:Deploy the app', 'release:user:Cut a release', 'review:file:House review', 'shared:file:for this app']);

	const { offeredSkills, openSkill, skillList } = await import(new URL('../out/agent/skillTool.js', import.meta.url));
	const all = await registry.list();
	assert.deepStrictEqual(offeredSkills(all, true).map(s => s.id).sort(), ['release', 'review', 'shared'], 'not the bundled ones, nor one that is started by hand');
	assert.deepStrictEqual(offeredSkills(all, false).map(s => s.id), ['release'], 'a project the user does not trust offers none');
	const offered = offeredSkills(all, true);
	const list = skillList(offered, ['shared']);
	assert.match(list, /- review: House review/);
	assert.ok(!list.includes('shared'), 'one that is switched on is in the prompt already');
	assert.strictEqual(skillList([], []), '');
	const many = Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, name: 'n', description: 'd'.repeat(300), instructions: 'x', source: 'user' }));
	assert.match(skillList([...many, { ...many[0], id: 'house', source: 'file' }], []), /- house: /, 'the project\'s own come first, however many personal ones there are');
	assert.ok(skillList(many, []).length < 4_600 && /\(\d+ more did not fit here\.\)/.test(skillList(many, [])));

	const opened = openSkill(offered, 'REVIEW');
	assert.ok(!opened.isError && opened.result.includes('Body of Review.') && opened.result.includes('references/list.md') && opened.result.includes(path.join('.claude', 'skills', 'review')), opened.result);
	assert.ok(!opened.result.includes('.env'));
	assert.deepStrictEqual(openSkill(offered, 'review', 'references/list.md'), { result: 'the checklist', isError: false });
	let links = [];
	try {
		fs.symlinkSync(path.join(repo, 'secret.txt'), path.join(repo, '.claude/skills/review/link.md'));
		links = ['link.md'];
	} catch { /* Windows allows links to files only with a permission most accounts do not have */ }
	for (const bad of ['../../../secret.txt', path.join(repo, 'secret.txt'), ...links, '.env', 'nope.md', 'references', '.']) {
		assert.strictEqual(openSkill(offered, 'review', bad).isError, true, bad);
	}
	assert.match(openSkill(offered, 'nope').result, /There are: /);
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('test-skills: all assertions passed');
