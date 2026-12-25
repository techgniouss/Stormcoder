/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Standalone unit test for the host-side slash-command dispatch in src/session/slash.ts. Run:
//   npx tsc -p extensions/openvs-chat/tsconfig.json
//   node extensions/openvs-chat/scripts/test-slash.mjs
//
// src/session/ imports nothing from `vscode`, so — like test-session-store.mjs — this needs no
// Module._load stub: the compiled module is imported directly, and a fake SlashEffects (a real
// implementation of the interface, not a mocked-out `any`) records what runSlash calls.
import assert from 'node:assert/strict';
import { SLASH_COMMANDS, SLASH_INLINE, buildSkillsText, parseSlash, runSlash, startsRun } from '../out/session/slash.js';

/** A real SlashEffects implementation that records every call instead of acting on it. */
function makeEffects(skillsSnapshot) {
	const calls = [];
	const effects = {
		setMode: mode => calls.push({ fn: 'setMode', mode }),
		setAutoProvider: () => calls.push({ fn: 'setAutoProvider' }),
		clearSession: () => calls.push({ fn: 'clearSession' }),
		setSkill: id => calls.push({ fn: 'setSkill', id }),
		createSkill: () => calls.push({ fn: 'createSkill' }),
		mcpAdd: () => calls.push({ fn: 'mcpAdd' }),
		mcpReconnect: () => calls.push({ fn: 'mcpReconnect' }),
		openMcpSettings: () => calls.push({ fn: 'openMcpSettings' }),
		reply: text => calls.push({ fn: 'reply', text }),
		compact: focus => calls.push({ fn: 'compact', focus }),
		compare: prompt => calls.push({ fn: 'compare', prompt }),
		memory: args => calls.push({ fn: 'memory', args }),
		undoRun: () => calls.push({ fn: 'undoRun' }),
		effort: args => calls.push({ fn: 'effort', args }),
		context: () => calls.push({ fn: 'context' }),
		listSkills: () => skillsSnapshot ?? { skills: [], active: [] },
	};
	return { effects, calls };
}

/** Names every command SLASH_COMMANDS carries only for the composer's autocomplete menu — never
 * dispatched by `runSlash` because the action is inherently client-owned (see slash.ts's own doc
 * on `runSlash`: opening a UI panel, or filling a composer whose result already round-trips
 * through `enhancePrompt`). Kept as an explicit, named exception set — rather than silently
 * excluding whatever `runSlash` happens not to recognize — so a *new* catalog entry that
 * `runSlash` doesn't dispatch fails loudly here instead of quietly joining this list. */
const CLIENT_ONLY_COMMANDS = new Set(['history', 'enhance']);

// 1. parseSlash: the regex, ported verbatim.
{
	assert.deepStrictEqual(parseSlash('/ask hello'), { cmd: 'ask', rest: 'hello' });
	assert.deepStrictEqual(parseSlash('/ASK   Hello there  '), { cmd: 'ask', rest: 'Hello there' },
		'the command is lowercased, the rest is trimmed but keeps its own case');
	assert.deepStrictEqual(parseSlash('/help'), { cmd: 'help', rest: '' });
	assert.strictEqual(parseSlash('not a command'), undefined);
	assert.strictEqual(parseSlash(''), undefined);
}

// /effort passes its argument on, from the desktop and from a phone alike.
for (const remote of [false, true]) {
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/effort high', effects, remote), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'effort', args: 'high' }]);
}

// 2. Catalog ⇄ dispatcher parity: every SLASH_COMMANDS entry not in CLIENT_ONLY_COMMANDS is
// recognized (handled: true) by runSlash, and every one of those is a real catalog entry. This
// is the check that keeps "one source of truth" real for the commands that actually moved
// host-side — see slash.ts's own doc on why /history and /enhance are the deliberate exceptions.
{
	for (const { cmd } of SLASH_COMMANDS) {
		const { effects } = makeEffects();
		const result = runSlash(`/${cmd}`, effects);
		if (CLIENT_ONLY_COMMANDS.has(cmd)) {
			assert.strictEqual(result.handled, false, `/${cmd} is client-only and must not be recognized by runSlash`);
		} else {
			assert.strictEqual(result.handled, true, `/${cmd} is in SLASH_COMMANDS but runSlash does not recognize it`);
		}
	}
	// ...and the reverse: nothing runSlash recognizes is absent from the catalog (the
	// autocomplete menu would otherwise offer a command it cannot actually complete to).
	const catalogCmds = new Set(SLASH_COMMANDS.map(c => c.cmd));
	for (const cmd of ['ask', 'plan', 'agent', 'auto', 'skills', 'skill', 'mcp', 'clear', 'help', ...SLASH_INLINE]) {
		assert.ok(catalogCmds.has(cmd), `runSlash recognizes /${cmd} but it is missing from SLASH_COMMANDS`);
	}
}

// 3. /ask, /plan, /agent — mode switch, with and without a piggybacked message. /edit is the
// legacy alias for the mode Plan replaced.
{
	for (const [cmd, mode] of [['ask', 'ask'], ['plan', 'plan'], ['agent', 'agent'], ['edit', 'plan']]) {
		const { effects, calls } = makeEffects();
		const result = runSlash(`/${cmd}`, effects);
		assert.deepStrictEqual(result, { handled: true });
		assert.deepStrictEqual(calls, [{ fn: 'setMode', mode }]);
	}
	const { effects, calls } = makeEffects();
	const result = runSlash('/ask hello', effects);
	assert.deepStrictEqual(result, { handled: true, sendRest: 'hello' });
	assert.deepStrictEqual(calls, [{ fn: 'setMode', mode: 'ask' }]);
}

// 4. /auto — Auto provider + Agent mode, with and without a piggybacked message.
{
	const { effects, calls } = makeEffects();
	const result = runSlash('/auto', effects);
	assert.deepStrictEqual(result, { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'setAutoProvider' }, { fn: 'setMode', mode: 'agent' }]);
}
{
	const { effects, calls } = makeEffects();
	const result = runSlash('/auto build the thing', effects);
	assert.deepStrictEqual(result, { handled: true, sendRest: 'build the thing' });
	assert.deepStrictEqual(calls, [{ fn: 'setAutoProvider' }, { fn: 'setMode', mode: 'agent' }]);
}

// 5. The five code commands: a canned task over an @file or pasted code, in a mode of its own for
// that one message. (They acted on an editor selection, which this app does not have.)
{
	for (const cmd of SLASH_INLINE) {
		const { effects, calls } = makeEffects();
		const result = runSlash(`/${cmd} @src/app.ts`, effects);
		assert.deepStrictEqual([result.handled, result.once], [true, cmd === 'explain' ? 'ask' : 'agent']);
		assert.match(result.sendRest, /^[\s\S]{20,}\n\n@src\/app\.ts$/);
		assert.deepStrictEqual(calls, [], 'the chat stays in the mode it is in');
		// With nothing to work on it says how to use it; with something attached that is enough.
		const bare = makeEffects();
		assert.deepStrictEqual(runSlash(`/${cmd}`, bare.effects), { handled: true });
		assert.deepStrictEqual(bare.calls.map(c => c.fn), ['reply']);
		assert.ok(runSlash(`/${cmd}`, makeEffects().effects, false, true).sendRest);
	}
}

// 5b. Which lines start a run, and so have to wait for one that is going.
{
	const starting = ['/src/app.ts has the wrong import', '/foo bar', 'plain text', '/review', '/init', '/tests @a.ts', '/ask why', '/agent do it', '/auto do it', '/edit x'];
	const not = ['/ask', '/agent', '/auto', '/help', '/clear', '/compact keep the API', '/undo', '/skill x', '/mcp', '/memory add x'];
	assert.deepStrictEqual(starting.filter(t => !startsRun(t)), []);
	assert.deepStrictEqual(not.filter(startsRun), []);
}

// 6. /skill — activate, deactivate-all, and scaffold a new one.
{
	{
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash('/skill impeccable', effects), { handled: true });
		assert.deepStrictEqual(calls, [{ fn: 'setSkill', id: 'impeccable' }]);
	}
	for (const off of ['off', 'none']) {
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash(`/skill ${off}`, effects), { handled: true });
		assert.deepStrictEqual(calls, [{ fn: 'setSkill', id: '' }]);
	}
	for (const create of ['new', 'create']) {
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash(`/skill ${create}`, effects), { handled: true });
		assert.deepStrictEqual(calls, [{ fn: 'createSkill' }]);
	}
}

// 7. /mcp — bare opens Settings, add/reconnect dispatch directly.
{
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/mcp', effects), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'openMcpSettings' }]);
}
{
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/mcp add', effects), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'mcpAdd' }]);
}
{
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/mcp reconnect', effects), { handled: true });
	assert.deepStrictEqual(calls.map(c => c.fn), ['reply', 'mcpReconnect'], 'reconnect tells the user it is happening');
}
for (const [text, fn] of [['/mcp ADD', 'mcpAdd'], ['/mcp Add foo', 'mcpAdd'], ['/mcp Reconnect', 'mcpReconnect']]) {
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash(text, effects), { handled: true });
	assert.ok(calls.some(c => c.fn === fn), `"${text}" dispatches ${fn}`);
}

// The command word ends at whitespace: "/ask-me" is a message, not "/ask" with "-me".
{
	assert.strictEqual(parseSlash('/ask-me'), undefined);
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/ask-me later', effects), { handled: false });
	assert.deepStrictEqual(calls, []);
}

// /skill matches ids without regard to case but resolves to the real (case-sensitive) id.
{
	const { effects, calls } = makeEffects({ skills: [{ id: 'MySkill', name: 'My', description: '' }], active: [] });
	assert.deepStrictEqual(runSlash('/skill myskill', effects), { handled: true });
	assert.deepStrictEqual(runSlash('/skill Unknown-One', effects), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'setSkill', id: 'MySkill' }, { fn: 'setSkill', id: 'Unknown-One' }]);
}

// 8. /clear — the same effect case 'clearSession' has.
{
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/clear', effects), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'clearSession' }]);
}

// 9. /help and /skills reply with non-empty, host-generated text — and /skills' text is built
// from exactly the data `listSkills()` (i.e. postSkills()) hands back, so it cannot drift.
{
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/help', effects), { handled: true });
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].fn, 'reply');
	assert.ok(calls[0].text.length > 0 && calls[0].text.includes('Slash commands'));
}
{
	const snapshot = { skills: [{ id: 'impeccable', name: 'Impeccable', description: 'UI polish' }], active: ['impeccable'] };
	const { effects, calls } = makeEffects(snapshot);
	assert.deepStrictEqual(runSlash('/skills', effects), { handled: true });
	assert.strictEqual(calls.length, 1);
	assert.strictEqual(calls[0].fn, 'reply');
	assert.strictEqual(calls[0].text, buildSkillsText(snapshot));
	assert.ok(calls[0].text.includes('impeccable') && calls[0].text.includes('✓ active'));
}

// 10. Unrecognized input — a typo, plain text, /history, and /enhance all report handled: false
// so the caller's own "treat as a normal message" fallback applies, and no effect is called.
{
	for (const text of ['/foo', '/foo bar', 'not a slash command at all', '/history', '/history reopen', '/enhance make this better']) {
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash(text, effects), { handled: false }, `"${text}" must not be handled`);
		assert.deepStrictEqual(calls, [], `"${text}" must not call any effect`);
	}
}

// 11. `remote: true` — the local/remote boundary `chatViewProvider.ts`'s `handleSlashCommand`
// threads through for exactly the commands whose *effect* reaches outside the chat session
// itself (the desktop's own active editor selection, the local filesystem, local MCP config —
// see `runSlash`'s own doc). Each must report `{ handled: true, denied: true }` and call no
// effect at all; every other command must be entirely unaffected by `remote`.
{
	for (const create of ['new', 'create']) {
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash(`/skill ${create}`, effects, true), { handled: true, denied: true });
		assert.deepStrictEqual(calls, [], `/skill ${create} must not call createSkill when remote`);
	}
	for (const mcp of ['/mcp', '/mcp add', '/mcp reconnect', '/mcp status']) {
		const { effects, calls } = makeEffects();
		assert.deepStrictEqual(runSlash(mcp, effects, true), { handled: true, denied: true });
		assert.deepStrictEqual(calls, [], `"${mcp}" must not call any mcp effect when remote`);
	}
	// Every other recognized command is unaffected: same result and same effect calls with
	// `remote: true` as with the default (`false`).
	for (const text of ['/help', '/clear', '/ask hello', '/auto build the thing', '/skill impeccable', '/skill off', '/skills', '/fix this code', '/explain x']) {
		const local = makeEffects();
		const remote = makeEffects();
		const localResult = runSlash(text, local.effects);
		const remoteResult = runSlash(text, remote.effects, true);
		assert.deepStrictEqual(remoteResult, localResult, `"${text}" must behave the same whether remote or not`);
		assert.deepStrictEqual(remote.calls, local.calls, `"${text}" must call the same effects whether remote or not`);
	}
}

// /undo restores the last run's files. Allowed remotely too: it can only take back what a run
// in this tab wrote, which is strictly less than the run itself could do.
for (const remote of [false, true]) {
	const { effects, calls } = makeEffects();
	assert.deepStrictEqual(runSlash('/undo', effects, remote), { handled: true });
	assert.deepStrictEqual(calls, [{ fn: 'undoRun' }], `remote=${remote}`);
}

// /init runs as an agent and /review as a reader, each for that one message (also from a remote
// client, which could have typed the same text); /compact is a plain effect.
for (const remote of [false, true]) {
	const { effects, calls } = makeEffects();
	const init = runSlash('/init', effects, remote);
	assert.deepStrictEqual([calls, init.once], [[], 'agent'], `remote=${remote}`);
	assert.match(init.sendRest, /AGENTS\.md/);
	const rev = makeEffects();
	const review = runSlash('/review auth only', rev.effects, remote);
	assert.match(review.sendRest, /git diff/);
	assert.match(review.sendRest, /Focus: auth only/);
	assert.match(review.sendRest, /Do not edit/);
	assert.deepStrictEqual([rev.calls, review.once, review.withChanges], [[], 'ask', true], 'no writing tools, and the diff comes with it');
	const c = makeEffects();
	assert.deepStrictEqual(runSlash('/compact', c.effects, remote), { handled: true });
	assert.deepStrictEqual(c.calls, [{ fn: 'compact', focus: '' }]);
	runSlash('/compact the API decisions', c.effects, remote);
	assert.deepStrictEqual(c.calls.at(-1), { fn: 'compact', focus: 'the API decisions' });
}

// /memory: handed to the host with its arguments; refused from a remote client, like the Memory panel.
{
	const local = makeEffects();
	assert.deepStrictEqual(runSlash('/memory add user I prefer tabs', local.effects), { handled: true });
	assert.deepStrictEqual(local.calls, [{ fn: 'memory', args: 'add user I prefer tabs' }]);
	const bare = makeEffects();
	runSlash('/memory', bare.effects);
	assert.deepStrictEqual(bare.calls, [{ fn: 'memory', args: '' }]);
	const remoteRun = makeEffects();
	assert.deepStrictEqual(runSlash('/memory off', remoteRun.effects, true), { handled: true, denied: true });
	assert.deepStrictEqual(remoteRun.calls, [], 'a remote client cannot read or change memory');
}

// /compare: hands the prompt to the host, which asks for the models; refused from a remote
// device, since it creates git worktrees and chats on the desktop.
{
	const local = makeEffects();
	assert.deepStrictEqual(runSlash('/compare fix the flaky test', local.effects, false), { handled: true });
	assert.deepStrictEqual(local.calls, [{ fn: 'compare', prompt: 'fix the flaky test' }]);
	const bare = makeEffects();
	assert.deepStrictEqual(runSlash('/compare', bare.effects, false), { handled: true });
	assert.deepStrictEqual(bare.calls, [{ fn: 'compare', prompt: '' }]);
	const remote = makeEffects();
	assert.deepStrictEqual(runSlash('/compare do it', remote.effects, true), { handled: true, denied: true });
	assert.deepStrictEqual(remote.calls, []);
}

console.log('test-slash: all assertions passed');
