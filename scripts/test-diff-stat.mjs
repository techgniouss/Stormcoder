// Counting the lines a change adds and removes (src/agent/diffStat.ts), and how the counts and
// the diff of an edit reach the chat (src/chatViewProvider.ts), checked against the source.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { lineStat } = await import(new URL('../out/agent/diffStat.js', import.meta.url));

const lines = n => Array.from({ length: n }, (_, i) => `line ${i}`);
assert.deepEqual(lineStat('a\nb\nc\n', 'a\nB\nc\n'), { added: 1, removed: 1 });
assert.deepEqual(lineStat('', 'a\nb\n'), { added: 2, removed: 0 }, 'a new file has no old line to remove');
assert.deepEqual(lineStat('a\nb\n', ''), { added: 0, removed: 2 });
assert.deepEqual(lineStat('same\n', 'same\n'), { added: 0, removed: 0 });
assert.deepEqual(lineStat('a\r\nb\r\n', 'a\nb\n'), { added: 0, removed: 0 }, 'line endings alone are not changed lines');

// Two small edits far apart count as themselves, not as everything between them.
{
	const before = lines(500);
	const after = before.slice();
	after[2] = 'changed';
	after.splice(490, 0, 'inserted');
	assert.deepEqual(lineStat(before.join('\n'), after.join('\n')), { added: 2, removed: 1 });
}
// Too large to compare: every line in between counts, and quickly.
{
	const started = Date.now();
	assert.deepEqual(lineStat(lines(5000).join('\n'), lines(5000).map(l => l + '!').join('\n')), { added: 5000, removed: 5000 });
	assert.ok(Date.now() - started < 1000);
}

// Every run that can write says what each edit changed, and a phone is not sent the diff.
{
	const host = fs.readFileSync(new URL('../src/chatViewProvider.ts', import.meta.url), 'utf8');
	const posts = host.match(/post\(\{ type: 'toolEnd',[^\n]*/g) ?? [];
	assert.ok(posts.length >= 4);
	for (const post of posts) { assert.match(post, /\.\.\.this\.takeWriteDiff\(runId, call, isError\)/); }
	const { redactForRemote } = await import(new URL('../out/remote/remoteSink.js', import.meta.url));
	const sent = redactForRemote({ type: 'toolEnd', id: '1', name: 'edit_file', result: 'ok', diff: '+secret', added: 1, removed: 0 });
	assert.equal('diff' in sent, false);
	assert.equal(sent.added, 1);
}

console.log('test-diff-stat: all assertions passed');
