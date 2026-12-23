/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Which commands the Default policy runs without a card: src/agent/readOnlyCommands.ts against a
// real folder. The long lists are the ones that must go on asking.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';

const load = Module._load;
Module._load = function (request, ...rest) {
	return request === 'vscode' ? { workspace: {}, Uri: {} } : load.apply(this, [request, ...rest]);
};
const { isReadOnlyCommand, shellKind } = await import('../out/agent/readOnlyCommands.js');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-readonly-')));
const project = path.join(tmp, 'project');
const put = (rel, text = 'x\n') => { fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true }); fs.writeFileSync(path.join(project, rel), text); };
put('src/a.ts'); put('src/lib/b.ts'); put('README.md'); put('.env', 'SECRET=1\n'); put('.env.example'); put('config/server.pem'); put('conf/.env.local'); put('docs/a b.md');
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'x');
let links = true;
try {
	fs.symlinkSync(path.join(project, '.env'), path.join(project, 'src/harmless.txt'));
	fs.symlinkSync(tmp, path.join(project, 'src/up'));
} catch { links = false; }
const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
git('init', '-q');
const config = path.join(project, '.git', 'config');
const plainConfig = fs.readFileSync(config, 'utf8');
process.env.PATH = (process.env.PATH ?? '').split(path.delimiter).filter(p => p && path.isAbsolute(p)).join(path.delimiter);
delete process.env.CDPATH;

const scope = { cwd: project, roots: [project], protectedPaths: ['.git', '.env', '.env.*', '*.pem', '*.key', 'id_rsa', '.ssh'] };
const reads = (command, shell = 'posix', more = {}) => isReadOnlyCommand(command, { ...scope, shell, ...more });
const all = async (expected, shell, commands, more) => {
	const wrong = [];
	for (const command of commands) {
		if (await reads(command, shell, more) !== expected) { wrong.push(command); }
	}
	assert.deepEqual(wrong, [], `${expected ? 'these run without a card' : 'these must ask'} (${shell})`);
};

await all(true, 'posix', [
	'ls', 'ls -la', 'ls -la src', 'ls src/lib && ls docs', 'pwd', 'pwd; ls;', 'echo "--- files ---" && ls',
	'cat README.md', 'cat src/a.ts src/lib/b.ts', 'cat "docs/a b.md"', 'cat .env.example', 'head -20 src/a.ts', 'head -n 5 README.md', 'tail -n 20 README.md', 'wc -l src/a.ts',
	'sed -n \'1,50p\' src/a.ts', 'sed -n 5p src/a.ts', 'sed -n \'10,$p\' src/a.ts',
	'grep -n foo src/a.ts', 'grep -rn "foo bar" src', 'grep -rn --include="*.ts" foo src', 'grep -rnE \'a|b\' src/lib', 'grep -rn -A 3 foo src', 'grep -rn --exclude-dir=.git --exclude-dir=config --exclude-dir=conf --exclude=.env foo .',
	'rg foo src', 'rg -n "foo.*bar" src', 'rg -l foo src', 'rg foo src -g "*.ts"', 'rg --files src', 'rg -tjs foo src', 'rg -n foo src | head -20',
	'find . -name "*.ts"', 'find src -type f -name "*.ts" -not -path "*/lib/*"', 'find . -maxdepth 2 -type d', 'ls | wc -l', 'cat README.md | grep x | sort | uniq -c | sort -rn | head -5', 'cat README.md | cut -d: -f1 | tr a-z A-Z',
	'git status', 'git status --short', 'git status -sb && git diff', 'git diff', 'git diff --stat', 'git diff --cached src/a.ts', 'git diff HEAD~1 -- src', 'git log --oneline -10', 'git log -5 --format="%h %s"', 'git --no-pager log -n 3 -p src/a.ts',
	'git show HEAD', 'git show HEAD:src/a.ts', 'git show --stat HEAD~2', 'git branch', 'git branch -a', 'git branch --show-current', 'git remote -v', 'git rev-parse --abbrev-ref HEAD', 'git ls-files src', 'git blame -L 1,5 src/a.ts', 'git log main..feature --oneline', 'git log --grep="fix (all)" -i', 'git stash list',
	'node -v', 'npm --version', 'python3 --version', 'git --version', 'cd src && ls', 'cd src && cat a.ts && cd lib && cat b.ts', 'cd src && cat ../README.md', 'which node', 'du -sh src', 'stat README.md', 'diff src/a.ts src/lib/b.ts',
	`cat ${JSON.stringify(path.join(project, 'README.md')).replace(/\\\\/g, '/')}`,
]);

await all(false, 'posix', [
	'', ' ', '&& ls', 'ls &&', 'ls || ', 'ls | ', 'ls;;', '; ls',
	// Writing, in every way a shell has.
	'ls > out.txt', 'ls >> out.txt', 'ls 2> err', 'ls 2>/dev/null', 'ls &> x', 'ls >| x', 'cat < README.md', 'cat <<EOF\nx\nEOF', 'cat <<< x', 'ls | tee x', 'touch x', 'rm x', 'mkdir x', 'cp a b',
	// Anything worked out by the shell.
	'ls $(rm x)', 'ls `rm x`', 'ls "$(rm x)"', 'ls "`rm x`"', 'echo $HOME', 'echo "$HOME"', 'cat ${x}', 'cat <(rm x)', 'ls {a,b}', 'cat *', 'ls *.ts', 'cat .e?v', 'cat [.]env', 'cat ~/.ssh/id_rsa', 'ls ~', 'ls !x', 'ls # x', 'ls \\\n-la',
	// More than one thing, or something in the background.
	'ls\nrm x', 'ls\r\nrm x', 'ls & rm x', 'ls &', '(ls)', '{ ls; }', '! ls', 'if ls; then ls; fi', 'ls && rm x', 'ls; node x.js', 'ls || node x.js', 'ls | xargs rm', 'ls | sh', 'cat x | bash', 'ls | node', 'ls | git status',
	// Quotes that do not say what they seem to.
	'cat "a', 'cat \'a', 'cat "a\\"; rm x; "', 'cat .e"n"v', 'cat \'.env\'', 'cat ".env"', 'cat .en\\v', '"ls"', "l's'", 'ls\u00a0x', 'cat “.env”', 'cat "a\u201d b"',
	// Another program behind a word.
	'FOO=1 ls', 'env ls', 'command ls', 'sudo ls', './ls', '/bin/ls', 'bash -c ls', 'eval ls', 'exec ls', 'time ls', 'xargs ls', 'busybox ls', 'LS', 'sh', 'node x.js', 'node -e 1', 'node -v x.js', 'node --version -e 1', 'npm test', 'npm ls', 'yarn -v', 'pnpm -v', 'cargo --version', 'go version', 'make', 'awk 1 README.md',
	// Options that write or run something, spelled out, shortened, glued on or hidden in a group.
	'sort -o README.md src/a.ts', 'sort --output=x src/a.ts', 'sort -ro x src/a.ts', 'sort --compress-program=./x src/a.ts', 'sort -T . src/a.ts', 'uniq README.md out', 'ls | uniq - out', 'tree -o x', 'file -C -m x', 'file -m x README.md',
	'find . -delete', 'find . -exec rm {} +', 'find . -execdir ls', 'find . -ok ls', 'find . -fprint x', 'find . -fprintf x y', 'find . -fls x', 'find -L . -name x', 'find .. -name x', 'find / -name x', 'find . -newerXY x', 'find . -files0-from x',
	'rg --pre ./x foo src', 'rg --pre=./x foo src', 'rg --pre-glob "*" foo src', 'rg -z foo src', 'rg --search-zip foo src', 'rg --hostname-bin ./x foo', 'rg -f .env src', 'rg --file=x src', 'rg --ignore-file x foo', 'rg --debug foo', 'rg -L foo src', 'rg --config x',
	'grep -f .env src/a.ts', 'grep --file=.env src/a.ts', 'grep -Rn foo src', 'grep --dereference-recursive foo src', 'grep --devices=read foo', 'head --files0-from=x', 'wc --files0-from=.env', 'tail -f README.md', 'cat --help',
	'sed -i s/a/b/ src/a.ts', 'sed -n "w x" src/a.ts', 'sed -n \'1e rm x\' src/a.ts', 'sed s/a/b/ src/a.ts', 'sed -n \'1,5p;w x\' src/a.ts', 'sed -n -i 1p src/a.ts', 'sed -n -f x src/a.ts', 'sed 1p -n -e x src/a.ts', 'sed -n src/a.ts 1p',
	// Git: options that write, run or read elsewhere, and commands that change something.
	'git diff --output=x', 'git diff --outpu=x', 'git diff --output x', 'git diff --ext-diff', 'git diff --textconv', 'git diff --no-index README.md .env', 'git diff -Oorder', 'git log --output=x', 'git log --ext-diff -p', 'git log --show-signature', 'git log --textconv', 'git show --textconv HEAD',
	'git -c core.pager=./x log', 'git -c alias.status=!x status', 'git --exec-path=. status', 'git --git-dir=x status', 'git -C .. status', 'git --work-tree=/ status', 'git -p log', 'git --paginate log', 'git --config-env=a=b status',
	'git', 'git branch new', 'git branch -d x', 'git branch -D x', 'git branch -m x', 'git branch --edit-description', 'git branch --list x', 'git remote add x y', 'git remote show origin', 'git remote update', 'git tag x', 'git stash', 'git stash pop', 'git stash list -p', 'git checkout x', 'git fetch', 'git pull', 'git commit', 'git add .', 'git config -l', 'git help log', 'git grep foo', 'git archive HEAD', 'git ls-remote', 'git st',
	'git blame --contents .env README.md', 'git status --porcelain=v2 --x', 'git log --exec=x', 'git show :/fix', 'git diff ":(top)*"', 'git diff "*.env"', 'git rev-parse --parseopt', 'git ls-files -X x', 'git log -L 1,5:.env',
	// Protected files and places outside the project.
	'cat .env', 'cat ./.env', 'cat src/../.env', 'cat .ENV', 'cat conf/.env.local', 'cat config/server.pem', 'head -1 .env', 'grep SECRET .env', 'grep -n "" .env', 'grep -e SECRET .env', 'grep -eA .env', 'grep -neA .env', 'grep -A .env README.md .env', 'rg SECRET .env', 'rg -eA .env', 'rg -tg foo .env', 'rg -e x -tjsg .env', 'rg --files .env', 'cat README.md .env', 'cd src && cat ../.env', 'cd conf && cat .env.local', 'cat .git/config', 'ls .git', 'ls .ssh', 'cd .git && ls',
	'git show HEAD:.env', 'git show HEAD:conf/.env.local', 'git diff -- .env', 'git log -p .env', 'git log -p -- .env', 'git blame .env', 'cat /etc/passwd', 'ls /', 'ls ..', 'cat ../outside.txt', 'cd .. && ls', 'cd / && ls', 'cd && ls', 'cd - && ls', 'cd nowhere && ls', 'cd src; cat ../../outside.txt', 'cd src; ls', 'cd src || ls', 'ls | cd src && ls', 'cd src lib && ls', 'cat //server/share/x', 'cat =x', 'cat a:b',
	// A search through folders that would show a protected file.
	'grep -rn foo .', 'grep -r foo', 'ls | grep -r foo', 'grep -rn foo conf', 'grep -rn foo config', 'rg foo config', 'rg foo', 'rg foo .', 'rg --hidden foo src', 'rg -. foo src', 'rg -u foo src', 'rg -uu foo src', 'rg --no-ignore foo src', 'rg -g ".*" foo src', 'rg -g ".env" foo', 'rg foo conf -g "*.local"', 'rg --glob="*" foo src', 'rg foo config -g "*.pem"', 'grep -rn --include="*" foo conf', 'diff src config', 'diff -r src config',
	'grep foo', 'x'.repeat(5_000),
].filter(c => c !== 'grep foo'));

// A filter with no file of its own reads what is piped to it, and nothing else.
await all(true, 'posix', ['cat README.md | rg foo', 'git log --oneline | grep fix', 'git diff --stat | tail -1']);

if (links) {
	await all(false, 'posix', ['cat src/harmless.txt', 'head src/harmless.txt', 'cat src/up/outside.txt', 'ls src/up', 'cd src/up && ls', 'grep x src/harmless.txt']);
}

// A repository whose settings start a program when it is read: from a zip, say.
for (const setting of ['[core]\n\tfsmonitor = ./x.sh', '[diff "a=b"] textconv = ./x', '[diff]\n\texternal = ./x', '[filter "f"]\n\tclean = ./x', '[include]\n\tpath = ../evil', '[includeIf "gitdir:/"]\n\tpath = x', '[CORE]\n\tFsMonitor=x', '[gpg]\n\tprogram = ./x', '[extensions]\n\tpartialClone = origin']) {
	fs.writeFileSync(config, `${plainConfig}${setting}\n`);
	assert.equal(await reads('git status'), false, `asks with ${JSON.stringify(setting)}`);
	assert.equal(await reads('ls'), true);
}
fs.writeFileSync(config, `${plainConfig}[remote "origin"]\n\turl = https://example.com/clean/external-program.git\n[user]\n\tname = include filter\n`);
assert.equal(await reads('git status'), true, 'the same words in an address or a name mean nothing');
fs.writeFileSync(config, plainConfig);
fs.mkdirSync(path.join(project, '.git/hooks'), { recursive: true });
fs.writeFileSync(path.join(project, '.git/hooks/post-index-change'), '');
assert.equal(await reads('git status'), false, 'a hook that reading runs');
fs.rmSync(path.join(project, '.git/hooks/post-index-change'));
fs.mkdirSync(path.join(project, '.git/modules/libs/a'), { recursive: true });
fs.writeFileSync(path.join(project, '.git/modules/libs/a/config'), '[core]\n\tfsmonitor = ./x\n');
assert.equal(await reads('git status'), false, 'a submodule\'s settings count');
fs.rmSync(path.join(project, '.git/modules'), { recursive: true });
for (const name of ['objects', 'refs']) { fs.mkdirSync(path.join(project, 'src/bare', name), { recursive: true }); }
put('src/bare/HEAD', 'ref: refs/heads/x\n'); put('src/bare/config', '[core]\n\tfsmonitor = ./x\n');
assert.equal(await reads('cd src/bare && git status'), false, 'a folder git takes for a repository');

// A program planted in the project under a known name, which Windows would start.
for (const planted of ['git.bat', 'rg.exe', 'LS.CMD', 'src/git.cmd']) {
	put(planted);
	const name = path.basename(planted).split('.')[0].toLowerCase();
	const command = `${name}${name === 'git' ? ' status' : name === 'rg' ? ' x src' : ''}`;
	assert.equal(await reads(planted.startsWith('src/') ? `cd src && ${command}` : command), false, `asks with ${planted} there`);
	fs.rmSync(path.join(project, planted));
}
{
	const { PATH } = process.env;
	for (const bad of [path.join(project, 'node_modules', '.bin'), './bin', ...(process.platform === 'win32' ? [] : [''])]) {
		process.env.PATH = `${bad}${path.delimiter}${PATH}`;
		assert.equal(await reads('ls'), false, `asks with ${JSON.stringify(bad)} on the search path`);
	}
	process.env.PATH = PATH;
	process.env.CDPATH = '/';
	assert.equal(await reads('cd src && ls'), false);
	delete process.env.CDPATH;
}

// PowerShell and cmd read the same text differently.
await all(true, 'powershell', [
	'Get-ChildItem', 'gci src -Recurse -File', 'Get-ChildItem -Path src -Filter "*.ts" -Recurse', 'ls src', 'dir', 'Get-Content README.md', 'cat src/a.ts', 'gc src\\a.ts -TotalCount 20', 'Get-Content "docs/a b.md" -Tail 5', 'type README.md', 'pwd', 'Get-Location',
	'Get-ChildItem src -Recurse | Select-Object -First 10', 'gci | Sort-Object LastWriteTime -Descending | Select-Object -First 5', 'Get-Content README.md | Measure-Object -Line', 'git status', 'git log --oneline -5; git status --short', 'rg foo src', 'cd src; ls'.replace('cd src; ls', 'cd src && ls'), 'Test-Path src/a.ts', 'node -v',
]);
await all(false, 'powershell', [
	'Get-Content .env', 'cat .env', 'gc .\\.env', 'Get-Content -Path .env', 'Get-Content -Path:.env', 'Get-Content -LiteralPath .env', 'gc .env::$DATA', 'Get-Content Env:PATH', 'ls Env:', 'gci Cert:', 'Get-Content "*"', 'Get-Content \'.en*\'', "Get-Content '.en`v'", 'Get-Content a,.env', 'gc README.md -Stream x', 'gc README.md -Wait', 'gc README.md -Tot 5',
	'cat "x".env', 'cat a"b"', 'cat "a""b"', "rg 'a\" --pre=./x \"b' src", 'gci | gc', 'ls | cat', 'gci -Recurse | Select-String x', 'gci | Remove-Item', 'gci | % { rm $_ }', 'gci | ForEach-Object Delete', 'gci | Where-Object x', 'Get-Content README.md | Out-File x', 'Get-Content README.md > x', 'Set-Content x y', 'Out-File x', 'iex ls', '& ls', '. ./x.ps1', 'gci (rm x)', 'gci $env:TEMP', 'gci @x', 'gci -OutVariable x -Filter $(rm x)',
	'ls -la', 'head README.md', 'ls | head', 'gci ..', 'gci \\\\server\\share', 'gc ../outside.txt', 'cat “.env”', 'powershell -c ls', 'Start-Process x', 'Get-Process', 'Invoke-WebRequest x', 'find "x" README.md', 'git diff --output=x', 'cd src; ls',
]);
if (process.platform === 'win32') { await all(false, 'posix', ['cat C:/x', 'cat /c/x']); await all(false, 'cmd', ['type C:\\x']); await all(false, 'powershell', ['gci C:\\']); }
await all(true, 'cmd', ['dir', 'dir /b /s src', 'dir src\\lib', 'type README.md', 'type src\\a.ts', 'type "docs\\a b.md"', 'git status', 'git log --oneline -5 && git status', 'type README.md | findstr /i foo', 'findstr /n /c:"foo bar" README.md', 'node -v', 'rg foo src']);
await all(false, 'cmd', [
	'type .env', 'type .\\.env', 'type *', 'type "*"', 'type .e?v', 'type a=.env', 'type a;.env', 'type a,.env', 'type .env.', 'type ".env "', 'type .env::$DATA', 'type %USERPROFILE%\\x', 'type "%X%"', 'type \\\\s\\x', 'type ..\\outside.txt', 'type a^.env', 'dir & del x', 'dir &del x', 'dir > x', 'del x', 'copy a b', 'cat README.md', 'ls', 'sort /o x README.md', 'more README.md',
	'findstr /s foo *.*', 'findstr /g:.env README.md', 'findstr /f:x foo', 'findstr /d:conf foo .env', 'findstr foo .env', 'for %f in (*) do type %f', 'cmd /c dir', 'dir /o:x"', "type 'README.md'", 'start x', 'git status; git status', 'type "a"b',
]);

// A path is judged as the disk sees it, in every folder that is open and no other.
await all(false, 'posix', ['ls'], { roots: [] });
await all(true, 'posix', ['cat ../project/README.md']);
assert.deepEqual([undefined, '/bin/zsh', 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\x\\pwsh.exe', '/usr/bin/fish', 'nu'].map(s => shellKind(s, 'linux')), ['posix', 'posix', 'posix', 'powershell', undefined, undefined]);
assert.equal(shellKind(undefined, 'win32'), 'cmd');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test-read-only-commands: all assertions passed');
