// @ mentions (src/mentions.ts): ranking, the token rule, protected files, and every refusal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const m = require('../out/mentions.js');
const PROTECTED = ['.git', '.env', '.env.*', '*.pem', '*.key', 'id_rsa', '.ssh'];

// Ranking: the file name beats the folders before it, a prefix beats a substring, shorter paths win.
const files = ['src/oauth.ts', 'src/providers/openai.ts', 'media/main.js', 'electron/main.ts', 'docs/main-notes.md', 'src/deep/er/path/oauthUtil.ts', 'README.md'];
assert.deepEqual(m.rankFiles(files, 'main').slice(0, 3), ['media/main.js', 'electron/main.ts', 'docs/main-notes.md'], 'prefix matches, shortest path first');
assert.equal(m.rankFiles(files, 'oauth')[0], 'src/oauth.ts', 'prefix and shorter path first');
assert.equal(m.rankFiles(files, 'openai')[0], 'src/providers/openai.ts');
assert.equal(m.rankFiles(files, 'mn')[0], 'media/main.js', 'letters in order still find a file');
assert.deepEqual(m.rankFiles(files, 'zzz'), []);
assert.equal(m.rankFiles(files, 'main', 1).length, 1, 'the limit applies');
// With nothing typed, files git sees changed lead.
assert.equal(m.rankFiles(files, '', 3, new Set(['README.md']))[0], 'README.md');
// A changed file edges ahead of an otherwise equal match.
assert.equal(m.rankFiles(['a/x.ts', 'b/x.ts'], 'x', 2, new Set(['b/x.ts']))[0], 'b/x.ts');

// The token rule: `@` at the start or after whitespace; an address is not a mention.
assert.deepEqual(m.mentionAtCaret('look at @src/o'), { query: 'src/o', start: 8 });
assert.deepEqual(m.mentionAtCaret('@'), { query: '', start: 0 });
assert.equal(m.mentionAtCaret('mail me@example.com'), undefined);
assert.equal(m.mentionAtCaret('@done and more'), undefined, 'a space ends it');

// Protected files are never offered.
for (const rel of ['.env', '.env.local', 'config/server.pem', 'keys/my.key', 'id_rsa', '.ssh/config', '.git/config', 'a/.git/HEAD']) {
	assert.equal(m.isSensitive(rel, PROTECTED), true, rel);
}
for (const rel of ['.npmrc', 'certs/app.p12', 'android/release.jks', 'secrets.json', 'credentials.json', 'id_ed25519', 'gcp/service-account-prod.json']) {
	assert.equal(m.isSensitive(rel, []), true, `${rel} is sensitive even with no protected paths`);
}
for (const rel of ['src/environment.ts', 'docs/keys.md', 'env.example', 'README.md']) {
	assert.equal(m.isSensitive(rel, PROTECTED), false, rel);
}
assert.deepEqual(m.mentionable(['a.ts', '.env', 'k.pem'], PROTECTED), ['a.ts']);

// Reading.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mention-'));
const root = path.join(tmp, 'project');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
fs.writeFileSync(path.join(root, 'src/b.ts'), 'const fence = "```";\n');
fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
fs.writeFileSync(path.join(root, '.env'), 'TOKEN=abc\n');
fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(m.MENTION_FILE_MAX_BYTES + 1));
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'secret outside\n');
let linked = false;
try { fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(root, 'link.txt')); linked = true; } catch { /* Windows without the privilege */ }

try {
	const ok = await m.readMention(root, 'src/a.ts', PROTECTED);
	assert.deepEqual([ok.ok, ok.text], [true, 'export const a = 1;\n']);
	for (const [rel, why] of [['../outside.txt', /not a path inside/], ['/etc/passwd', /not a path inside/], ['.env', /protected/], ['bin.dat', /binary/], ['big.txt', /too large/], ['missing.ts', /could not be read/], ['src', /not a file/]]) {
		const r = await m.readMention(root, rel, PROTECTED);
		assert.equal(r.ok, false, rel);
		assert.match(r.reason, why, rel);
	}
	// A link onto a protected file or folder inside the project is refused by what it resolves to, not what it is called.
	fs.mkdirSync(path.join(root, '.ssh'), { recursive: true });
	fs.writeFileSync(path.join(root, '.ssh', 'config'), 'Host x\n');
	try {
		fs.symlinkSync(path.join(root, '.ssh'), path.join(root, 'shared'), 'junction');
		const viaFolder = await m.readMention(root, 'shared/config', PROTECTED);
		assert.equal(viaFolder.ok, false, 'a folder link onto the ssh folder');
		assert.match(viaFolder.reason, /resolves to a protected file/);
		fs.symlinkSync(path.join(root, ['.', 'env'].join('')), path.join(root, 'notes.txt'));
		const viaFile = await m.readMention(root, 'notes.txt', PROTECTED);
		assert.equal(viaFile.ok, false, 'a file link onto a protected file');
		assert.match(viaFile.reason, /resolves to a protected file/);
	} catch (err) {
		if (!err || err.code !== 'EPERM') { throw err; }
	}
	if (linked) {
		const r = await m.readMention(root, 'link.txt', PROTECTED);
		assert.match(r.reason, /outside the project/, 'a link out of the project is refused');
	}

	// The merged context: files in order, a fence that cannot be closed from inside, notes for what was left out.
	const built = await m.buildMentionContext(root, ['src/a.ts', 'src/b.ts', '.env', 'bin.dat', 'src/a.ts'], PROTECTED, { label: 'Pasted text', content: 'Pasted text:\n\nhello' });
	assert.equal(built.context.label, 'Pasted text + 2 files: src/a.ts, src/b.ts');
	assert.match(built.context.content, /^Pasted text:\n\nhello\n\nFile: src\/a\.ts\n```\nexport const a = 1;\n```\n\nFile: src\/b\.ts\n````\n/);
	assert.equal(built.notes.length, 2);
	assert.match(built.notes.join(' '), /@\.env .*protected/);
	assert.match(built.notes.join(' '), /@bin\.dat .*binary/);

	// Nothing readable leaves the earlier context alone.
	const none = await m.buildMentionContext(root, ['.env'], PROTECTED, { label: 'L', content: 'C' });
	assert.deepEqual(none.context, { label: 'L', content: 'C' });
	assert.equal((await m.buildMentionContext(root, [], PROTECTED)).context, undefined);

	// Limits: the count, and the total size.
	const many = Array.from({ length: m.MAX_MENTIONS + 3 }, (_, i) => `f${i}.txt`);
	for (const f of many) { fs.writeFileSync(path.join(root, f), 'x\n'); }
	const capped = await m.buildMentionContext(root, many, PROTECTED);
	assert.match(capped.notes[0], new RegExp(`first ${m.MAX_MENTIONS} mentioned files`));
	assert.equal((capped.context.content.match(/^File: /gm) || []).length, m.MAX_MENTIONS);
	const chunk = 'y'.repeat(m.MENTION_FILE_MAX_BYTES - 10);
	for (const f of ['p1.txt', 'p2.txt', 'p3.txt']) { fs.writeFileSync(path.join(root, f), chunk); }
	const total = await m.buildMentionContext(root, ['p1.txt', 'p2.txt', 'p3.txt'], PROTECTED);
	assert.equal((total.context.content.match(/^File: /gm) || []).length, 2, 'the third would pass the total limit');
	assert.match(total.notes.join(' '), /@p3\.txt was not attached/);
	// What a model cannot carry is cut between lines, and it is told where to read on.
	{
		const lines = Array.from({ length: 1_000 }, (_, i) => `line ${i + 1}`);
		fs.writeFileSync(path.join(root, 'long.txt'), lines.join('\n') + '\n');
		const both = await m.buildMentionContext(root, ['src/a.ts', 'long.txt', 'src/b.ts'], PROTECTED);
		const fit = m.fitAttachment(both.context.content, 3_000);
		const next = Number(/read_file \{path:"long\.txt", offset:(\d+)\}/.exec(fit.content)[1]);
		assert.ok(fit.content.includes(`line ${next - 1}\n`) && !fit.content.includes(`line ${next}\n`), `goes on at ${next}`);
		assert.match(fit.content, /not included: src\/b\.ts/);
		assert.match(fit.note, /first \d+%.*src\/b\.ts left out/);
		assert.deepEqual(m.fitAttachment('short', 3_000), { content: 'short' });
	}
	console.log('test-mentions: all assertions passed');
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
