/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Unit test for src/session/toolReplay.ts: earlier runs' calls and results go into the next
// request. Run: node scripts/build-tests.mjs && node scripts/test-tool-replay.mjs
import assert from 'node:assert/strict';

const { ToolReplay } = await import(new URL('../out/session/toolReplay.js', import.meta.url));

const claude = { provider: 'anthropic', model: 'claude-x', budget: 140_000, cached: true };
const plain = { provider: 'nvidia', model: 'm', budget: 100_000, cached: false };
const sys = { role: 'system', content: 'S' };
const state = n => ({ role: 'user', content: `# Current workspace state\n${n}` });
const user = content => ({ role: 'user', content });
const says = content => ({ role: 'assistant', content });
const call = (id, path, extra) => ({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', args: { path } }], ...extra });
const result = (id, content) => ({ role: 'tool', content, toolCallId: id });

/** Every call answered right after it, no result alone, nothing empty. */
function valid(messages) {
	for (let i = 0; i < messages.length; i++) {
		const calls = messages[i].toolCalls ?? [];
		assert.deepEqual(messages.slice(i + 1, i + 1 + calls.length).map(m => m.toolCallId).sort(), calls.map(c => c.id).sort(), `calls of turn ${i} are answered`);
		if (messages[i].role === 'tool') {
			assert.ok(messages.slice(0, i).some(m => m.toolCalls?.some(c => c.id === messages[i].toolCallId)), `result ${i} has its call`);
			assert.notEqual(messages[i + 1]?.role, 'user', 'a result is followed by the assistant');
		}
		assert.ok(messages[i].content.trim() || calls.length, `turn ${i} says something`);
	}
}

// Two messages: the second request begins with exactly what the first one ended with.
{
	const replay = new ToolReplay();
	const signed = { thinkingBlocks: [{ type: 'thinking', thinking: 't', signature: 's' }] };
	const first = [sys, state(1), user('fix a')];
	const turns = [call('c1', 'a.ts', signed), result('c1', 'A'.repeat(5_000)), says('Fixed a.')];
	replay.record('chat', 'r1', first, turns, claude);
	const history = [user('fix a'), says('Fixed a.\n\n[Tool activity during that turn]\n- read a.ts'), user('same in b')];
	const second = replay.weave('chat', history, ['r1', 'r1', 'r2'], claude, 50_000);
	assert.deepEqual([sys, ...second.slice(0, -1)], [...first, ...turns], 'append-only: what was sent and answered, then the new request');
	assert.equal(second.at(-1).content, 'same in b');
	valid(second);

	// A third message keeps the first two runs where they were.
	const more = [call('c2', 'b.ts'), result('c2', 'B'), says('Fixed b.')];
	replay.record('chat', 'r2', [sys, ...second.slice(0, -1), state(2), second.at(-1)], more, claude);
	const third = replay.weave('chat', [...history, says('Fixed b.'), user('and c')], ['r1', 'r1', 'r2', 'r2', 'r3'], claude, 50_000);
	assert.deepEqual(third.slice(0, second.length - 1), second.slice(0, -1));
	valid(third);

	replay.undone('chat', 'r2');
	assert.match(replay.weave('chat', [...history, says('Fixed b.'), user('and c')], ['r1', 'r1', 'r2', 'r2', 'r3'], claude, 50_000).at(-2).content, /^Fixed b\.\n\n\[Afterwards the user undid/);

	// Another model of the same provider: no signed reasoning. Another provider: ids it accepts, too.
	const other = replay.weave('chat', history, ['r1', 'r1', 'r2'], { ...claude, model: 'claude-y' }, 50_000);
	assert.ok(!other.some(m => m.thinkingBlocks) && other.some(m => m.toolCallId === 'c1'));
	const foreign = replay.weave('chat', history, ['r1', 'r1', 'r2'], plain, 50_000);
	assert.ok(!foreign.some(m => m.thinkingBlocks) && foreign.filter(m => m.toolCallId).every(m => /^[a-z0-9]{9}$/.test(m.toolCallId)), JSON.stringify(foreign.map(m => m.toolCallId)));
	valid(foreign);
}

// A signature on a call is only for the model of the provider that made it; the rest of the call goes along.
{
	const gemini = { ...claude, provider: 'gemini', model: 'gemini-2.5-pro' };
	const replay = new ToolReplay();
	const turns = [{ ...call('c1', 'a.ts'), toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.ts' }, signature: 'SIG' }] }, result('c1', 'A'), says('ok')];
	replay.record('chat', 'r1', [sys, user('q')], turns, gemini);
	const callTo = target => replay.weave('chat', [user('q'), says('ok'), user('n')], ['r1', 'r1', 'r2'], target, 50_000).find(m => m.toolCalls).toolCalls[0];
	assert.equal(callTo(gemini).signature, 'SIG');
	for (const target of [{ ...gemini, model: 'gemini-3-pro-preview' }, { ...gemini, provider: 'antigravity' }]) {
		const { id: _id, ...sent } = callTo(target);
		assert.deepEqual(sent, { name: 'read_file', args: { path: 'a.ts' } }, `${target.provider} ${target.model}`);
	}
	assert.equal(callTo(gemini).signature, 'SIG', 'and back at the first one it is there again');
}

// A stopped run: the call that never came back is not replayed, and the transcript says how it ended.
{
	const replay = new ToolReplay();
	replay.record('chat', 'r1', [sys, user('go')], [
		{ ...call('c1', 'a.ts', { content: 'Reading.', thinkingBlocks: [{}] }), toolCalls: [{ id: 'c1', name: 'read_file', args: {} }, { id: 'c2', name: 'run_command', args: {} }] }, result('c1', 'A'),
		call('c3', 'b.ts'),
	], claude);
	const out = replay.weave('chat', [user('go'), says('Reading.\n\n[The user stopped this reply here.]\n\n[Tool activity during that turn]\n- read'), user('continue')], ['r1', 'r1', 'r2'], claude, 50_000);
	valid(out);
	assert.ok(!JSON.stringify(out).includes('"c2"') && !JSON.stringify(out).includes('"c3"'));
	assert.ok(!out.some(m => m.thinkingBlocks), 'reasoning signed for a turn that was changed is left out');
	assert.equal(out.at(-2).content, '[The user stopped this reply here.]');
}

// Bounds: one run is cut to its share, all of them to theirs, oldest first and well below the limit.
{
	const replay = new ToolReplay();
	const history = [];
	const ids = [];
	const size = messages => messages.reduce((n, m) => n + m.content.length / 4, 0);
	for (let r = 1; r <= 12; r++) {
		const turns = Array.from({ length: 6 }, (_, i) => [call(`c${r}_${i}`, `f${i}`), result(`c${r}_${i}`, 'x'.repeat(24_000))]).flat();
		replay.record('chat', `r${r}`, [sys, user(`q${r}`)], [...turns, says(`a${r}`)], claude);
		history.push(user(`q${r}`), says(`a${r}`));
		ids.push(`r${r}`, `r${r}`);
		const out = replay.weave('chat', [...history, user('next')], [...ids, 'n'], claude, 60_000);
		valid(out);
		assert.ok(size(out) < 50_000, `${size(out)}`);
		assert.ok(out.some(m => m.toolCallId?.startsWith(`c${r}_`)), 'the newest run is there');
	}
	assert.deepEqual(replay.weave('chat', [...history, user('next')], [...ids, 'n'], claude, 0).length, history.length + 1, 'no room, no replay');
	// Where every token is paid for again, only the last run.
	const small = new ToolReplay();
	for (const r of ['r1', 'r2']) { small.record('chat', r, [sys, user('q')], [call(r, 'a'), result(r, 'R'), says('ok')], plain); }
	const last = small.weave('chat', [user('q'), says('ok'), user('q'), says('ok'), user('n')], ['r1', 'r1', 'r2', 'r2', 'r3'], plain, 50_000);
	assert.deepEqual(last.filter(m => m.toolCallId).map(m => m.toolCallId), ['r2']);
	valid(last);
}

// Edited away, summarized or unknown: the words of the transcript stand, untouched.
{
	const replay = new ToolReplay();
	replay.record('chat', 'r1', [sys, user('q')], [call('c', 'a'), { ...result('c', 'R') }, { role: 'user', content: 'The image(s) you just asked to view:', images: [{ data: 'zz' }] }, says('ok')], claude);
	const seen = replay.weave('chat', [user('q'), says('ok'), user('n')], ['r1', 'r1', 'r2'], claude, 50_000);
	assert.ok(!seen.some(m => m.images) && seen.some(m => /shown at that point/.test(m.content)), 'pictures are not kept');
	const summary = [user('[Conversation summary]'), says('ok'), user('n')];
	assert.deepEqual(replay.weave('chat', summary, [undefined, 'r1', 'r2'], claude, 50_000), summary);
	assert.deepEqual(replay.weave('chat', [user('q'), says('ok'), user('n')], ['r1', 'r1', 'r2'], claude, 50_000).length, 3, 'and it is gone for good');
	replay.record('chat', 'r9', [sys, user('q')], [says('just words')], claude);
	assert.deepEqual(replay.weave('other', summary, [undefined, 'r1', 'r2'], claude, 50_000), summary);
}

console.log('test-tool-replay: all assertions passed');
