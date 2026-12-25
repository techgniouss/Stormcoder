// The vscode compatibility layer: URIs, globs, settings, secrets, files and edits, driven
// against a real temp directory through the same entry points the engine calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-host-'));
// One bundle holds both modules, so the shim and the environment it reads share an instance.
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(root, 'host/vscode.ts'))};\nexport { configureHost } from ${JSON.stringify(path.join(root, 'host/env.ts'))};\nexport * as editorLink from ${JSON.stringify(path.join(root, 'host/editorLink.ts'))};\n`);
await esbuild.build({ entryPoints: [entry], outfile: path.join(tmp, 'host.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' });
const { createRequire } = await import('node:module');
const vs = createRequire(import.meta.url)(path.join(tmp, 'host.cjs'));
const env = vs;

const project = path.join(tmp, 'project');
const data = path.join(tmp, 'data');
fs.mkdirSync(path.join(project, 'src/deep'), { recursive: true });
fs.mkdirSync(path.join(project, 'node_modules/x'), { recursive: true });
fs.writeFileSync(path.join(project, 'src/a.ts'), 'one\ntwo\nthree\n');
fs.writeFileSync(path.join(project, 'src/deep/b.ts'), 'b');
fs.writeFileSync(path.join(project, 'node_modules/x/c.ts'), 'c');
const notices = [];
const requests = [];
const opened = [];
const trashed = [];
const baseEnv = {
	appRoot: root, userDataDir: data, workspaceFolder: project, workspaceTrusted: true, uriScheme: 'stormcoder', appVersion: 't',
	request: async r => { requests.push(r); return r.kind === 'message' ? r.actions[0] : r.kind === 'pick' ? 1 : r.kind === 'input' ? 'typed' : undefined; },
	notify: e => notices.push(e), postToView: () => undefined, setViewHtml: () => undefined,
	openExternal: async u => { opened.push(u); return true; }, readClipboard: async () => '', writeClipboard: async () => undefined,
	encrypt: s => Buffer.from(s.split('').reverse().join('')), decrypt: b => String(b).split('').reverse().join(''),
};
env.configureHost(baseEnv);

// Uri: file round trip, joinPath, parse of an app link, with().
const f = vs.Uri.file('/a/b c/d.txt');
assert.equal(f.fsPath, process.platform === 'win32' ? '\\a\\b c\\d.txt' : '/a/b c/d.txt');
assert.equal(vs.Uri.joinPath(vs.Uri.file('/a'), 'b', '..', 'c').path, '/a/c');
const link = vs.Uri.parse('stormcoder://openvs.openvs-chat/auth-callback?state=ab%3D&token=t');
assert.deepEqual([link.scheme, link.authority, link.path, link.query], ['stormcoder', 'openvs.openvs-chat', '/auth-callback', 'state=ab=&token=t']);

// Globs, the way the search tools write them.
const g = vs.globToRegExp;
assert.ok(g('**/*.ts').test('a.ts') && g('**/*.ts').test('x/y/a.ts') && !g('**/*.ts').test('a.js'));
assert.ok(g('src/*.ts').test('src/a.ts') && !g('src/*.ts').test('src/deep/a.ts'));
assert.ok(g('**/{node_modules,.git}/**').test('x/node_modules/y/z.ts'));

// Settings: defaults from the manifest, user overrides, change events, persistence.
const ctx = vs.createContext();
const cfg = vs.workspace.getConfiguration('stormcoder');
assert.equal(cfg.get('agent.maxSteps') > 0, true);
assert.equal(cfg.get('does.not.exist', 7), 7);
const events = [];
vs.workspace.onDidChangeConfiguration(e => events.push(e.affectsConfiguration('stormcoder.agent')));
await cfg.update('agent.maxSteps', 12, vs.ConfigurationTarget.Global);
assert.equal(vs.workspace.getConfiguration('stormcoder').get('agent.maxSteps'), 12);
assert.deepEqual(events, [true]);
assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'))['stormcoder.agent.maxSteps'], 12);
await cfg.update('agent.maxSteps', undefined);
assert.notEqual(vs.workspace.getConfiguration('stormcoder').get('agent.maxSteps'), 12);

// Secrets are encrypted at rest and readable back; state survives a new context.
await ctx.secrets.store('k', 'sk-secret');
assert.equal(await ctx.secrets.get('k'), 'sk-secret');
assert.ok(!fs.readFileSync(path.join(data, 'secrets.json'), 'utf8').includes('sk-secret'));
await ctx.workspaceState.update('x', { n: 1 });
assert.deepEqual(vs.createContext().workspaceState.get('x'), { n: 1 });
assert.equal(vs.createContext().workspaceState.get('missing', 'dflt'), 'dflt');

// Files: findFiles honours include/exclude and the cap; fs wraps ENOENT as FileNotFound.
const found = (await vs.workspace.findFiles('**/*.ts', '**/node_modules/**', 10)).map(u => vs.workspace.asRelativePath(u)).sort();
assert.deepEqual(found, ['src/a.ts', 'src/deep/b.ts']);
assert.equal((await vs.workspace.findFiles('**/*.ts', undefined, 1)).length, 1);
await assert.rejects(vs.workspace.fs.stat(vs.Uri.file(path.join(project, 'nope'))), /not found|ENOENT/i);
const dir = await vs.workspace.fs.readDirectory(vs.Uri.file(path.join(project, 'src')));
assert.deepEqual(dir.map(([n, t]) => [n, t]).sort(), [['a.ts', vs.FileType.File], ['deep', vs.FileType.Directory]]);

// Edits: ranges are applied back to front, so offsets stay valid.
const doc = await vs.workspace.openTextDocument(vs.Uri.file(path.join(project, 'src/a.ts')));
assert.equal(doc.lineCount, 4);
const edit = new vs.WorkspaceEdit();
edit.replace(doc.uri, new vs.Range(0, 0, 0, 3), 'ONE');
edit.replace(doc.uri, new vs.Range(2, 0, 2, 5), '3');
assert.equal(await vs.workspace.applyEdit(edit), true);
assert.equal(fs.readFileSync(path.join(project, 'src/a.ts'), 'utf8'), 'ONE\ntwo\n3\n');

// Window: messages answer with the chosen action, quick picks map back to items, inputs return text.
assert.equal(await vs.window.showInformationMessage('hi', 'Yes', 'No'), 'Yes');
assert.deepEqual(await vs.window.showQuickPick([{ label: 'a' }, { label: 'b' }]), { label: 'b' });
assert.equal(await vs.window.showInputBox({ prompt: 'p' }), 'typed');
let progressed = 0;
await vs.window.withProgress({ location: vs.ProgressLocation.Notification, title: 't' }, async () => { progressed++; });
assert.equal(progressed, 1);
assert.deepEqual(notices.filter(n => n.kind === 'progress').map(n => n.done), [false, true]);

// Commands and URI handlers.
let ran;
vs.commands.registerCommand('t.cmd', x => { ran = x; return 5; });
assert.equal(await vs.commands.executeCommand('t.cmd', 'arg'), 5);
assert.equal(ran, 'arg');
assert.equal(await vs.commands.executeCommand('editor.action.unknown'), undefined);
let got;
vs.window.registerUriHandler({ handleUri: u => { got = u.path; } });
vs.deliverUri('stormcoder://x/auth-callback?token=1');
assert.equal(got, '/auth-callback');

// --- Regression tests for audited host bugs -------------------------------------------------

// A settings.json that stops parsing keeps the settings in memory and is never overwritten.
{
	const settingsPath = path.join(data, 'settings.json');
	await cfg.update('agent.maxSteps', 33);
	const good = fs.readFileSync(settingsPath, 'utf8');
	fs.writeFileSync(settingsPath, '{ "stormcoder.agent.maxSteps": 33, oops');
	vs.reloadSettings();
	assert.equal(vs.workspace.getConfiguration('stormcoder').get('agent.maxSteps'), 33, 'previous settings survive a parse error');
	await assert.rejects(cfg.update('agent.maxSteps', 5), /not valid JSON/);
	assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{ "stormcoder.agent.maxSteps": 33, oops', 'the broken file is not overwritten');
	fs.writeFileSync(settingsPath, good);
	vs.reloadSettings();
	await cfg.update('agent.maxSteps', 34);
	assert.equal(vs.workspace.getConfiguration('stormcoder').get('agent.maxSteps'), 34);
	await cfg.update('agent.maxSteps', undefined);
}

// Settings saved before the rename (openvsChat.*) are carried over, and a key already set under the
// new name wins.
{
	const settingsPath = path.join(data, 'settings.json');
	const good = fs.readFileSync(settingsPath, 'utf8');
	fs.writeFileSync(settingsPath, JSON.stringify({
		'openvsChat.agent.maxSteps': 21,
		'openvsChat.defaultProvider': 'groq',
		'stormcoder.defaultProvider': 'openai',
		'editor.fontSize': 14,
	}));
	vs.reloadSettings();
	const migrated = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
	assert.equal(migrated['stormcoder.agent.maxSteps'], 21, 'a legacy key is moved to the new namespace');
	assert.equal(migrated['stormcoder.defaultProvider'], 'openai', 'a key already set under the new name wins');
	assert.equal(migrated['editor.fontSize'], 14, 'unrelated keys are untouched');
	assert.ok(!Object.keys(migrated).some(k => k.startsWith('openvsChat.')), 'no legacy keys remain');
	assert.equal(vs.workspace.getConfiguration('stormcoder').get('agent.maxSteps'), 21);
	fs.writeFileSync(settingsPath, good);
	vs.reloadSettings();
}

// A corrupt state file is moved aside, not silently reset in place.
{
	const stateFile = path.join(data, 'state', 'global.json');
	fs.writeFileSync(stateFile, '{not json');
	const fresh = vs.createContext().globalState;
	assert.deepEqual(fresh.keys(), []);
	assert.ok(fs.readdirSync(path.join(data, 'state')).some(n => n.startsWith('global.json.corrupt-')), 'corrupt file kept for recovery');
	await fresh.update('k', 1);
	assert.equal(vs.createContext().globalState.get('k'), 1);
}

// A state or key file another program holds open is waited for, and never written over while it
// cannot be read: starting empty and then saving used to replace every chat and every key.
{
	const { default: realFs } = await import('node:fs');
	const busy = file => Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
	const secretsFile = path.join(data, 'secrets.json');
	const before = vs.createContext();
	await before.secrets.store('stormcoder.openai.key', 'keep me');
	const onDisk = fs.readFileSync(secretsFile, 'utf8');
	const read = realFs.readFileSync;
	let locked = 3;
	realFs.readFileSync = function (file, ...rest) {
		if (String(file) === secretsFile && locked > 0) { locked--; throw busy(file); }
		return read.call(this, file, ...rest);
	};
	try {
		assert.equal(await vs.createContext().secrets.get('stormcoder.openai.key'), 'keep me', 'a momentary lock is waited out');
		locked = Infinity;
		requests.length = 0;
		const blind = vs.createContext().secrets;
		await blind.store('stormcoder.other.key', 'new');
		assert.equal(read.call(realFs, secretsFile, 'utf8'), onDisk, 'a file that could not be read is not replaced');
		assert.equal(await blind.get('stormcoder.other.key'), 'new', 'the change is kept in memory');
		assert.equal(requests.filter(r => r.kind === 'message' && /secrets\.json/.test(r.text)).length, 1, 'and the user is told once');
		locked = 0;
		await new Promise(r => setTimeout(r, 1100));
		assert.equal(await blind.get('stormcoder.openai.key'), 'keep me', 'the old keys are back once the file opens');
		assert.deepEqual(Object.keys(JSON.parse(read.call(realFs, secretsFile, 'utf8'))).filter(k => /openai|other/.test(k)).sort(), ['stormcoder.openai.key', 'stormcoder.other.key'], 'and the waiting change was saved with them');
	} finally {
		realFs.readFileSync = read;
	}
	assert.ok(!fs.readdirSync(data).some(n => n.startsWith('secrets.json.')), 'nothing was moved aside');

	// Saving over a file a scanner holds: the rename is tried again, then written in place with a backup.
	const rename = realFs.renameSync;
	let refusals = 2;
	realFs.renameSync = function (from, to) {
		if (String(to) === secretsFile && refusals > 0) { refusals--; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }
		return rename.call(this, from, to);
	};
	try {
		await vs.createContext().secrets.store('stormcoder.a.key', '1');
		assert.equal(refusals, 0);
		assert.ok(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))['stormcoder.a.key'], 'saved after two refusals');
		refusals = Infinity;
		await vs.createContext().secrets.store('stormcoder.b.key', '2');
		assert.ok(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))['stormcoder.b.key'], 'saved in place when the rename never works');
		assert.ok(!JSON.parse(fs.readFileSync(secretsFile + '.bak', 'utf8'))['stormcoder.b.key'], 'the previous contents are kept beside it');
		assert.deepEqual(fs.readdirSync(data).filter(n => n.endsWith('.tmp')), []);
	} finally {
		realFs.renameSync = rename;
		fs.rmSync(secretsFile + '.bak', { force: true });
	}

	// Two engines on the same files (a sign-in finishing after a folder switch): neither loses the other's keys.
	const older = vs.createContext();
	const newer = vs.createContext();
	await newer.secrets.store('stormcoder.newer.key', 'n');
	await older.secrets.store('stormcoder.older.key', 'o');
	assert.equal(await newer.secrets.get('stormcoder.older.key'), 'o', 'the new engine sees the late sign-in');
	assert.ok(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))['stormcoder.newer.key'], 'which did not drop the key saved since');
}

// openExternal keeps an OAuth redirect_uri intact (%26 must not turn into &).
{
	const url = 'https://auth.example/authorize?client_id=a&redirect_uri=http%3A%2F%2F127.0.0.1%3A5%2Fcb%3Fx%3D1%26y%3D2&scope=a%20b';
	await vs.env.openExternal(vs.Uri.parse(url));
	assert.equal(opened.at(-1), url);
	await vs.env.openExternal(url);
	assert.equal(opened.at(-1), url);
	await vs.env.openExternal(vs.Uri.parse('https://e.example/p').with({ query: 'a=b' }));
	assert.equal(opened.at(-1), 'https://e.example/p?a=b');
}

// openFile hands a file to the embedder with its line; a host without that says no, and nothing
// but a file is ever passed on.
{
	assert.equal(await vs.env.openFile(vs.Uri.file(path.join(project, 'src/a.ts')), { line: 3 }), false, 'no embedder support');
	const asked = [];
	env.configureHost({ ...baseEnv, openFile: async (file, how) => { asked.push([file, how]); return true; } });
	assert.equal(await vs.env.openFile(vs.Uri.file(path.join(project, 'src/a.ts')), { line: 3 }), true);
	assert.equal(await vs.env.openFile(vs.Uri.parse('https://e.example/p')), false);
	assert.deepEqual(asked, [[vs.Uri.file(path.join(project, 'src/a.ts')).fsPath, { line: 3 }]]);
	env.configureHost(baseEnv);
}

// The link an editor is given keeps odd characters inside the file's name, and the fallback
// shows a file as text: nothing here may run it.
{
	const { editorUrl, textEditorCommand } = vs.editorLink;
	assert.equal(editorUrl('vscode', 'C:\\my proj\\a#b.ts', 42), 'vscode://file/C:/my%20proj/a%23b.ts:42');
	assert.equal(editorUrl('cursor', '/home/me/100%/x?.js'), 'cursor://file/home/me/100%25/x%3F.js');
	assert.deepEqual(textEditorCommand('win32', 'C:\\p\\run.bat'), { program: 'notepad.exe', args: ['C:\\p\\run.bat'] });
	assert.deepEqual(textEditorCommand('darwin', '/p/run.command'), { program: 'open', args: ['-t', '/p/run.command'] });
	assert.equal(textEditorCommand('linux', '/p/x.desktop'), undefined);
}

// The input box re-prompts with what was typed after a validation failure.
{
	requests.length = 0;
	let tries = 0;
	const got = await vs.window.showInputBox({ value: 'orig', validateInput: () => (++tries < 2 ? 'bad' : undefined) });
	assert.equal(got, 'typed');
	const inputs = requests.filter(r => r.kind === 'input');
	assert.deepEqual(inputs.map(r => r.value), ['orig', 'typed']);
	assert.equal(inputs[0].sticky, false, 'an ordinary prompt closes on a click outside it');
	// "Paste the key you just copied": the shell is told to keep the box when the window is clicked.
	requests.length = 0;
	await vs.window.showInputBox({ prompt: 'paste', ignoreFocusOut: true });
	await vs.window.showQuickPick([{ label: 'a' }, { label: 'b' }], { ignoreFocusOut: true });
	assert.deepEqual(requests.map(r => [r.kind, r.sticky]), [['input', true], ['pick', true]]);
}

// Status bar items push text, tooltip and command changes made after show().
{
	notices.length = 0;
	const item = vs.window.createStatusBarItem(vs.StatusBarAlignment.Left, 1);
	item.text = 'before';
	assert.equal(notices.length, 0, 'nothing is shown before show()');
	item.show();
	item.text = 'after';
	item.tooltip = 'tip';
	const status = notices.filter(n => n.kind === 'status');
	assert.deepEqual(status.map(n => [n.text, n.tooltip, n.visible]), [['before', undefined, true], ['after', undefined, true], ['after', 'tip', true]]);
	item.hide();
	item.text = 'hidden';
	assert.equal(notices.filter(n => n.kind === 'status').length, 4, 'a hidden item stays quiet');
}

// withProgress: Cancel reaches the task's token.
{
	notices.length = 0;
	let cancelled = false;
	const task = vs.window.withProgress({ location: vs.ProgressLocation.Notification, title: 'c', cancellable: true }, (_p, token) => new Promise(resolve => {
		token.onCancellationRequested(() => { cancelled = true; resolve('x'); });
	}));
	const start = notices.find(n => n.kind === 'progress');
	assert.equal(start.cancellable, true);
	vs.cancelProgress(start.id);
	await task;
	assert.equal(cancelled, true);
}

// Same-position inserts keep call order.
{
	const file = path.join(project, 'ins.txt');
	fs.writeFileSync(file, 'ab');
	const e = new vs.WorkspaceEdit();
	e.insert(vs.Uri.file(file), new vs.Position(0, 1), '1');
	e.insert(vs.Uri.file(file), new vs.Position(0, 1), '2');
	e.insert(vs.Uri.file(file), new vs.Position(0, 1), '3');
	assert.equal(await vs.workspace.applyEdit(e), true);
	assert.equal(fs.readFileSync(file, 'utf8'), 'a123b');
}

// Globs: character classes, and a comma is literal outside braces.
assert.ok(g('src/[ab].ts').test('src/a.ts') && g('src/[ab].ts').test('src/b.ts') && !g('src/[ab].ts').test('src/c.ts'));
assert.ok(g('[!a].ts').test('b.ts') && !g('[!a].ts').test('a.ts'));
assert.ok(g('a,b.txt').test('a,b.txt') && !g('a,b.txt').test('a') && !g('a,b.txt').test('b.txt'));
assert.ok(g('*.{ts,js}').test('x.js') && g('*.{ts,js}').test('x.ts') && !g('*.{ts,js}').test('x.md'));

// getWorkspaceFolder: a sibling named "..foo" inside the folder is inside; "../x" is not.
fs.mkdirSync(path.join(project, '..foo'), { recursive: true });
assert.ok(vs.workspace.getWorkspaceFolder(vs.Uri.file(path.join(project, '..foo', 'x.txt'))));
assert.equal(vs.workspace.getWorkspaceFolder(vs.Uri.file(path.join(project, '..', 'other.txt'))), undefined);
assert.equal(vs.workspace.asRelativePath(path.join(project, '..foo', 'x.txt')), '..foo/x.txt');

// Symlinks: reported as links, linked files are found, linked folders are not entered.
if (process.platform !== 'win32') {
	fs.symlinkSync(path.join(project, 'src/a.ts'), path.join(project, 'link.ts'));
	fs.symlinkSync(path.join(project, 'src'), path.join(project, 'dirlink'));
	fs.symlinkSync(path.join(project, 'missing'), path.join(project, 'dangling'));
	const entries = Object.fromEntries(await vs.workspace.fs.readDirectory(vs.Uri.file(project)));
	assert.equal(entries['link.ts'], vs.FileType.File | vs.FileType.SymbolicLink);
	assert.equal(entries['dirlink'], vs.FileType.Directory | vs.FileType.SymbolicLink);
	assert.equal(entries['dangling'], vs.FileType.Unknown | vs.FileType.SymbolicLink);
	const all = (await vs.workspace.findFiles('**/*.ts', '**/node_modules/**')).map(u => vs.workspace.asRelativePath(u));
	assert.ok(all.includes('link.ts'), 'a symlinked file is a result');
	assert.ok(!all.some(f => f.startsWith('dirlink/')), 'a symlinked folder is not entered');
}

// fs.delete honours useTrash through the optional hook, else deletes permanently; ENOENT maps to FileNotFound.
{
	const victim = path.join(project, 'victim.txt');
	fs.writeFileSync(victim, 'x');
	env.configureHost({ ...baseEnv, trash: async f => { trashed.push(f); } });
	await vs.workspace.fs.delete(vs.Uri.file(victim), { useTrash: true });
	assert.deepEqual(trashed, [victim]);
	assert.ok(fs.existsSync(victim), 'the hook decides what happens to the file');
	env.configureHost(baseEnv);
	await vs.workspace.fs.delete(vs.Uri.file(victim), { useTrash: true });
	assert.ok(!fs.existsSync(victim), 'no hook: permanent delete');
	const missing = vs.Uri.file(path.join(project, 'nope.txt'));
	for (const op of [() => vs.workspace.fs.delete(missing), () => vs.workspace.fs.rename(missing, vs.Uri.file(path.join(project, 'n2.txt'))), () => vs.workspace.fs.copy(missing, vs.Uri.file(path.join(project, 'n3.txt')))]) {
		await assert.rejects(op(), e => e instanceof vs.FileSystemError && e.code === 'FileNotFound');
	}
}

// A run scoped to a worktree: inside it the worktree is the workspace, for everything the
// task awaits and for parallel runs independently; outside it, and for `projectFolders`
// always, the project is. Only a folder under the app's own worktrees root is accepted.
{
	env.configureHost(baseEnv);
	const root = vs.worktreesRoot();
	assert.equal(root, path.join(data, 'worktrees'));
	const wtA = path.join(root, 'k', 'a');
	const wtB = path.join(root, 'k', 'b');
	fs.mkdirSync(path.join(wtA, 'src'), { recursive: true });
	fs.mkdirSync(wtB, { recursive: true });
	fs.writeFileSync(path.join(wtA, 'src', 'only-in-a.ts'), 'a');
	const folder = () => vs.workspace.workspaceFolders?.[0]?.uri.fsPath;
	const tick = () => new Promise(r => setTimeout(r, 5));

	assert.equal(folder(), project);
	const seen = await Promise.all([
		vs.workspace.runInFolder(wtA, async () => {
			const before = folder();
			await tick();
			const files = (await vs.workspace.findFiles('**/*.ts')).map(u => vs.workspace.asRelativePath(u));
			// A callback scheduled inside the run still belongs to it.
			const later = await new Promise(r => setTimeout(() => r(folder()), 5));
			return { before, after: folder(), later, files, project: vs.workspace.projectFolders[0].uri.fsPath, name: vs.workspace.name };
		}),
		vs.workspace.runInFolder(wtB, async () => { await tick(); await tick(); return folder(); }),
		(async () => { await tick(); return folder(); })(),
	]);
	assert.deepEqual(seen[0], { before: wtA, after: wtA, later: wtA, files: ['src/only-in-a.ts'], project, name: 'a' });
	assert.equal(seen[1], wtB);
	assert.equal(seen[2], project, 'code outside a run is not affected by runs in flight');
	assert.equal(folder(), project);
	// The project's own files are outside the workspace during a scoped run.
	vs.workspace.runInFolder(wtA, () => {
		assert.equal(vs.workspace.getWorkspaceFolder(vs.Uri.file(path.join(project, 'src', 'a.ts'))), undefined);
		assert.equal(vs.workspace.asRelativePath(path.join(project, 'src', 'a.ts')), path.join(project, 'src', 'a.ts'));
	});
	// Work started from inside one chat's run for a chat that has no worktree is put back in the
	// project, for itself and everything it awaits, without disturbing the run it came from.
	const nested = await vs.workspace.runInFolder(wtA, async () => {
		const other = vs.workspace.runInProject(async () => { await tick(); return folder(); });
		const inner = vs.workspace.runInFolder(wtB, async () => { await tick(); return folder(); });
		return { mine: folder(), other: await other, inner: await inner, after: folder() };
	});
	assert.deepEqual(nested, { mine: wtA, other: project, inner: wtB, after: wtA });
	assert.equal(vs.workspace.runInProject(() => folder()), project, 'outside any run it is a plain call');
	// A throw inside the task leaves no scope behind.
	assert.throws(() => vs.workspace.runInFolder(wtA, () => { throw new Error('inner'); }), /inner/);
	assert.equal(folder(), project);

	// Anything that is not a folder inside the worktrees root is refused.
	for (const bad of [root, project, tmp, path.join(root, '..', 'project'), path.join(root, '..'), path.join(data, 'worktrees-evil', 'x'), '/', '']) {
		assert.throws(() => vs.workspace.runInFolder(bad, () => 1), /worktree the app created/, `refuses ${bad}`);
	}
	// And so is any scope at all when no project is open.
	env.configureHost({ ...baseEnv, workspaceFolder: undefined });
	assert.throws(() => vs.workspace.runInFolder(wtA, () => 1), /worktree the app created/);
	assert.equal(vs.workspace.projectFolders, undefined);
	env.configureHost(baseEnv);
}

// A backwards range is normalised, as in VS Code.
{
	const r = new vs.Range(new vs.Position(3, 4), new vs.Position(1, 2));
	assert.deepEqual([r.start.line, r.start.character, r.end.line, r.end.character], [1, 2, 3, 4]);
	assert.equal(new vs.Range(0, 5, 0, 1).start.character, 1);
}

// A listener added after cancellation still hears about it.
{
	const src = new vs.CancellationTokenSource();
	src.cancel();
	let heard = 0;
	src.token.onCancellationRequested(() => { heard++; });
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(heard, 1, 'late listener is called once');
	const live = new vs.CancellationTokenSource();
	let liveHeard = 0;
	live.token.onCancellationRequested(() => { liveHeard++; });
	live.cancel();
	live.cancel();
	assert.equal(liveHeard, 1);
}

// A configuration value is a copy: mutating it never changes the stored setting.
{
	await vs.workspace.getConfiguration('stormcoder').update('test.list', ['a']);
	const got = vs.workspace.getConfiguration('stormcoder').get('test.list');
	got.push('b');
	assert.deepEqual(vs.workspace.getConfiguration('stormcoder').get('test.list'), ['a']);
	await vs.workspace.getConfiguration('stormcoder').update('test.list', undefined);
}

// A webview view disposed twice, or after a newer one took its id, does not unregister the newer one.
{
	let delivered = 0;
	const providerFor = () => ({ resolveWebviewView: view => { view.webview.onDidReceiveMessage(() => { delivered++; }); } });
	const first = vs.window.registerWebviewViewProvider('x', providerFor());
	const second = vs.window.registerWebviewViewProvider('x', providerFor());
	first.dispose();
	first.dispose();
	vs.deliverToView('chat', { type: 'ping' });
	assert.equal(delivered, 1, 'the newer view still receives messages');
	second.dispose();
	vs.deliverToView('chat', { type: 'ping' });
	assert.equal(delivered, 1, 'a disposed view no longer does');
}

// settings.json changed in another program: the next change made in the app keeps that edit, and
// the app also notices by itself.
const settingsPath = path.join(data, 'settings.json');
const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const conf = () => vs.workspace.getConfiguration('stormcoder');
const until = async (check, what) => {
	const deadline = Date.now() + 8000;
	while (!check()) {
		assert.ok(Date.now() < deadline, `timed out: ${what}`);
		await new Promise(r => setTimeout(r, 50));
	}
};
{
	await conf().update('maxTokens', 5);
	fs.writeFileSync(settingsPath, JSON.stringify({ ...readSettings(), 'stormcoder.guardrails.approval': 'always', 'stormcoder.hooks': { x: 1 } }));
	await conf().update('defaultProvider', 'openai');
	assert.equal(readSettings()['stormcoder.guardrails.approval'], 'always', 'the outside edit survives a change made in the app');
	assert.deepEqual(readSettings()['stormcoder.hooks'], { x: 1 });
	assert.equal(readSettings()['stormcoder.defaultProvider'], 'openai');
	assert.equal(conf().get('guardrails.approval'), 'always', 'and is in force');
	let heard = 0;
	const sub = vs.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('stormcoder.maxTokens')) { heard++; } });
	fs.writeFileSync(settingsPath, JSON.stringify({ ...readSettings(), 'stormcoder.maxTokens': 777 }));
	await until(() => conf().get('maxTokens') === 777, 'an outside edit is noticed');
	assert.equal(heard, 1);
	sub.dispose();
	// An editor that empties the file before writing it does not switch the guardrails off meanwhile.
	const text = fs.readFileSync(settingsPath, 'utf8');
	fs.writeFileSync(settingsPath, '');
	await new Promise(r => setTimeout(r, 1300));
	assert.equal(conf().get('guardrails.approval'), 'always');
	fs.writeFileSync(settingsPath, text);
}
// Broken outside the app: changes are refused, and accepted again as soon as the file is repaired.
{
	const good = fs.readFileSync(settingsPath, 'utf8');
	fs.writeFileSync(settingsPath, '{ "stormcoder.maxTokens": 5, ');
	await assert.rejects(conf().update('maxTokens', 6), /not valid JSON/);
	assert.equal(conf().get('guardrails.approval'), 'always', 'the settings in memory stay');
	fs.writeFileSync(settingsPath, good);
	await conf().update('maxTokens', 6);
	assert.equal(readSettings()['stormcoder.maxTokens'], 6);
}
// A byte order mark (PowerShell 5, some editors) is not a syntax error.
{
	const other = path.join(tmp, 'bom');
	fs.mkdirSync(other, { recursive: true });
	fs.writeFileSync(path.join(other, 'settings.json'), '\uFEFF' + JSON.stringify({ 'stormcoder.guardrails.approval': 'always' }));
	env.configureHost({ ...baseEnv, userDataDir: other });
	vs.createContext();
	assert.equal(conf().get('guardrails.approval'), 'always');
	await conf().update('maxTokens', 9);
	assert.equal(conf().get('maxTokens'), 9);
}
// Unreadable at the start, with nothing in memory: the strictest approval policy until it is fixed.
{
	const other = path.join(tmp, 'broken');
	fs.mkdirSync(other, { recursive: true });
	fs.writeFileSync(path.join(other, 'settings.json'), '{ nope');
	env.configureHost({ ...baseEnv, userDataDir: other });
	requests.length = 0;
	vs.createContext();
	assert.equal(conf().get('guardrails.approval'), 'always', 'the looser default does not stand in for a file nobody could read');
	assert.equal(requests.length, 1);
	assert.match(requests[0].text, /asks before every edit and command/);
	fs.writeFileSync(path.join(other, 'settings.json'), '{}');
	await until(() => conf().get('guardrails.approval') === 'auto-edits', 'the repaired file is picked up');
	env.configureHost(baseEnv);
	vs.createContext();
}

// Output logs rotate while the app runs, not only when it starts.
{
	const channel = vs.window.createOutputChannel('big');
	const log = path.join(data, 'logs', 'big.log');
	for (let i = 0; i < 7; i++) { channel.appendLine(String(i).repeat(1024 * 1024)); }
	channel.appendLine('last');
	await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').endsWith('last\n'), 'the log is written');
	assert.ok(fs.existsSync(`${log}.1`) && fs.statSync(log).size < 5 * 1024 * 1024);
}

// Opening one package of a repository applies the ignore rules that live above it.
{
	const repo = path.join(tmp, 'mono');
	const put = (rel, text = '') => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
	put('.gitignore', '\uFEFFgenerated/\n*.log\n/packages/app/only-here.txt\nbuild/*\n');
	put('.git/info/exclude', 'private.txt\n');
	put('packages/.gitignore', '!keep.log\n');
	for (const f of ['a.ts', 'generated/a.ts', 'x.log', 'keep.log', 'only-here.txt', 'sub/only-here.txt', 'private.txt', 'big.dat']) { put(`packages/app/${f}`, 'needle'); }
	put('build/copy/x.ts');
	const names = async () => (await vs.workspace.findFiles('**/*')).map(u => vs.workspace.asRelativePath(u)).sort();
	env.configureHost({ ...baseEnv, workspaceFolder: path.join(repo, 'packages/app') });
	assert.deepEqual(await names(), ['a.ts', 'big.dat', 'keep.log', 'sub/only-here.txt']);
	// A folder the repository ignores as a whole was opened on purpose: its files are not all hidden.
	env.configureHost({ ...baseEnv, workspaceFolder: path.join(repo, 'build/copy') });
	assert.deepEqual(await names(), ['x.ts']);
	// A worktree's `.git` is a file; its excludes are those of the main repository.
	const wt = path.join(tmp, 'mono-wt');
	fs.mkdirSync(path.join(repo, '.git/worktrees/wt'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.git/worktrees/wt/commondir'), '../..\n');
	fs.mkdirSync(path.join(wt, 'pkg'), { recursive: true });
	fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git/worktrees/wt')}\n`);
	for (const f of ['private.txt', 'b.ts']) { fs.writeFileSync(path.join(wt, 'pkg', f), ''); }
	env.configureHost({ ...baseEnv, workspaceFolder: path.join(wt, 'pkg') });
	assert.deepEqual(await names(), ['b.ts']);
	env.configureHost(baseEnv);
}

// The lazy walk has no cap, and reads nothing more once the caller stops.
{
	const wide = path.join(tmp, 'wide');
	for (let d = 0; d < 30; d++) {
		fs.mkdirSync(path.join(wide, `d${d}`), { recursive: true });
		for (let i = 0; i < 100; i++) { fs.writeFileSync(path.join(wide, `d${d}`, `f${i}.ts`), d === 29 && i === 99 ? 'const needleFn = 1;\r\n' : ''); }
	}
	env.configureHost({ ...baseEnv, workspaceFolder: wide });
	let seen = 0;
	for await (const _uri of vs.workspace.findFilesLazily('**/*.ts')) { seen++; }
	assert.equal(seen, 3000);
	seen = 0;
	for await (const _uri of vs.workspace.findFilesLazily('**/*.ts')) { if (++seen === 5) { break; } }
	assert.equal(seen, 5);

	// Text search is offered only with ripgrep on the PATH, and never one that lives in the project.
	const savedPath = process.env.PATH;
	process.env.PATH = '';
	assert.equal(vs.workspace.findTextInFiles, undefined, 'no ripgrep: the engine uses its own scan');
	if (process.platform !== 'win32') {
		fs.mkdirSync(path.join(wide, 'bin'));
		fs.writeFileSync(path.join(wide, 'bin/rg'), '#!/bin/sh\n', { mode: 0o755 });
		process.env.PATH = ['bin', path.join(wide, 'bin')].join(path.delimiter);
		assert.equal(vs.workspace.findTextInFiles, undefined, 'a program in the project is not taken for ripgrep');
		fs.rmSync(path.join(wide, 'bin'), { recursive: true });
	}
	process.env.PATH = savedPath;
	if (vs.workspace.findTextInFiles) {
		const search = async (query, options = {}) => {
			const out = [];
			const { limitHit } = await vs.workspace.findTextInFiles(query, options, m => out.push(m));
			return { limitHit, out, rows: out.map(m => m.preview ? `${vs.workspace.asRelativePath(m.uri)}:${m.ranges[0].start.line + 1}:${m.ranges[0].start.character}: ${m.preview.text}` : `${vs.workspace.asRelativePath(m.uri)}-${m.lineNumber}- ${m.text}`) };
		};
		assert.deepEqual((await search({ pattern: 'needleFn', isCaseSensitive: true })).rows, ['d29/f99.ts:1:6: const needleFn = 1;'], 'a match past the first 2,000 files is found');
		assert.deepEqual((await search({ pattern: 'NEEDLEfn = \\d;$', isRegExp: true })).rows.length, 1, 'regular expressions, any case, and `$` before a CRLF');
		assert.deepEqual((await search({ pattern: 'NEEDLEfn', isCaseSensitive: true })).rows, []);
		assert.deepEqual((await search({ pattern: 'needleFn' }, { include: 'd1/**' })).rows, []);
		assert.deepEqual((await search({ pattern: 'needleFn' }, { exclude: '**/{d29,x}/**' })).rows, []);
		await assert.rejects(search({ pattern: '(?=needle)x', isRegExp: true }), /ripgrep/, 'a pattern ripgrep cannot run is an error, so the caller can scan instead');
		// Ignore rules hold even for files an include glob names, non-ASCII columns count characters, and results are ordered and capped.
		const small = path.join(tmp, 'small');
		fs.mkdirSync(path.join(small, '.github'), { recursive: true });
		fs.writeFileSync(path.join(small, '.gitignore'), '*.gen.ts\n');
		fs.writeFileSync(path.join(small, 'x.gen.ts'), 'hit');
		fs.writeFileSync(path.join(small, 'a.ts'), 'one\ntwo\nпривет hit\nfour\n');
		fs.writeFileSync(path.join(small, 'b.ts'), 'hit\nhit\nhit\n');
		fs.writeFileSync(path.join(small, '.github/ci.yml'), 'hit');
		env.configureHost({ ...baseEnv, workspaceFolder: small });
		assert.deepEqual((await search({ pattern: 'hit' }, { include: '**/*.ts' })).rows, ['a.ts:3:7: привет hit', 'b.ts:1:0: hit', 'b.ts:2:0: hit', 'b.ts:3:0: hit']);
		assert.equal((await search({ pattern: 'hit' }, { include: '.github/*' })).rows.length, 1, 'dotfiles are searched');
		const capped = await search({ pattern: 'hit' }, { include: 'b.ts', maxResults: 2 });
		assert.deepEqual([capped.rows.length, capped.limitHit], [2, true]);
		assert.deepEqual((await search({ pattern: 'привет' }, { include: 'a.ts', beforeContext: 1, afterContext: 1 })).rows, ['a.ts-2- two', 'a.ts:3:0: привет hit', 'a.ts-4- four']);
		await assert.rejects(search({ pattern: 'hit' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
	} else {
		console.log('test-host: ripgrep is not installed, so the search through it was not tested');
	}
	env.configureHost(baseEnv);
}

// The embedder's `fetch` becomes the engine's.
{
	const own = globalThis.fetch;
	const theirs = async () => new Response('theirs');
	env.configureHost({ ...baseEnv, fetch: theirs });
	assert.equal(globalThis.fetch, theirs);
	globalThis.fetch = own;
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-host: all assertions passed');
