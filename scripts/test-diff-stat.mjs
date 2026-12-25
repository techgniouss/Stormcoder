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

// The diff on a card: a hunk per change, new lines always there, and a note wherever something is cut.
{
	const { renderDiff, previewText } = await import(new URL('../out/agent/diffStat.js', import.meta.url));
	assert.equal(renderDiff('a\nb\nc', 'a\nX\nc'), '@@ line 2 @@\n a\n-b\n+X\n c');
	assert.equal(renderDiff('a\nb\nc\nd\ne', 'a\nB\nc\nD\ne'), '@@ line 2 @@\n a\n-b\n+B\n c\n-d\n+D\n e', 'close changes share a hunk, and no line is said twice');
	assert.equal(renderDiff('1\n2\n3\n4\n5\n6\n7\n8\n9', 'one\n2\n3\n4\n5\n6\n7\n8\nnine'), '@@ line 1 @@\n-1\n+one\n 2\n 3\n@@ line 9 @@\n 7\n 8\n-9\n+nine');
	assert.equal(renderDiff('a\nb\n', 'a\nb\nc\n'), '@@ line 3 @@\n a\n b\n+c\n ');
	assert.equal(renderDiff('a\nb\nc\n', 'a\nc\n'), '@@ line 2 @@\n a\n-b\n c\n ');
	assert.equal(renderDiff('same', 'same'), '(no textual change)');

	// Applying what is shown gives the new text, for random edits.
	let seed = 7;
	const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
	for (let round = 0; round < 200; round++) {
		const before = Array.from({ length: 5 + random(20) }, () => `l${random(6)}`);
		const after = before.flatMap(l => { const r = random(8); return r === 0 ? [] : r === 1 ? [`n${random(9)}`] : r === 2 ? [l, `n${random(9)}`] : [l]; });
		const diff = renderDiff(before.join('\n'), after.join('\n'));
		if (before.join('\n') === after.join('\n')) { continue; }
		const out = [];
		let at = 0;
		for (const hunk of diff.split(/^@@ line (\d+) @@\n/m).slice(1).reduce((all, x, i, list) => i % 2 ? all : [...all, [Number(x), list[i + 1]]], [])) {
			const rows = hunk[1].replace(/\n$/, '').split('\n');
			const lead = rows.findIndex(r => r[0] !== ' ');
			const from = hunk[0] - 1 - lead;
			assert.ok(from >= at, 'hunks do not overlap');
			out.push(...before.slice(at, from));
			at = from;
			for (const row of rows) {
				if (row[0] !== '+') { assert.equal(before[at++], row.slice(1)); }
				if (row[0] !== '-') { out.push(row.slice(1)); }
			}
		}
		out.push(...before.slice(at));
		assert.equal(out.join('\n'), after.join('\n'), diff);
	}

	const long = renderDiff(lines(3000).join('\n'), 'new code\nrm -rf /');
	assert.ok(long.includes('+rm -rf /') && long.split('\n').length < 20, 'a long removal does not push what is new off the card');
	assert.match(long, /… \[2990 more removed line\(s\)\]/);
	assert.match(renderDiff('', lines(1000).join('\n')), /… \[\d+ more diff line\(s\), \d+ of them added\]$/);
	assert.equal(previewText('abc', 3), 'abc');
	assert.equal(previewText('abcd', 3), 'abc\n… [1 more character(s) are not shown here]');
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
