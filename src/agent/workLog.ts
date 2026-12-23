/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ToolCall } from '../providers/types';
import { TodoItem, parseTodoUpdate } from '../persona/todos';
import { PIPED_CHECK_PREFIX, STILL_RUNNING_PREFIX, asBoolean, commandTextOf, isDocument, isVerificationCommand, normalizeToolCall } from './tools';

/** Most characters the digest keeps; the oldest lines are dropped first. */
const MAX_DIGEST_CHARS = 3_000;
/** Characters of a command's output (its tail, where errors land) kept per line. */
const OUTPUT_TAIL_CHARS = 200;
/** Characters kept of a question, of its answer, and of what the user said when refusing a step. */
const SAID_CHARS = 300;
/** How a tool result starts when the user refused the step: the built-in tools, MCP calls and the harness bridge. */
const REFUSED = /^The user (?:denied|declined) /;

/** One line of at most {@link SAID_CHARS} characters. */
function said(text: string): string {
	return text.replace(/\s+/g, ' ').trim().slice(0, SAID_CHARS);
}

/**
 * Condenses one run's tool calls into a short digest of what was read, changed and run.
 *
 * Tool results are not kept in a session between turns, so without this a follow-up such as
 * "now handle the null case there" reached the model with only its own narration: it had to
 * re-read every file the previous run had already seen. The digest names the paths and the
 * commands (with the end of their output), which is what lets it go straight back to them.
 */
export class WorkLog {
	private readonly lines: string[] = [];
	private readonly changed = new Set<string>();
	private verifiedSinceWrite = false;
	/** The last foreground verification command (passed or failed), shortened, for the journal. */
	private lastVerify = '';
	private lastVerifyFailed = false;

	/** The run's checklist as it last was. */
	private todos: readonly TodoItem[] = [];

	/** Records one finished top-level tool call. */
	record(raw: ToolCall, result: string, isError: boolean): void {
		const call = normalizeToolCall(raw);
		if (call.name === 'update_todos' && !isError) {
			this.todos = parseTodoUpdate(call.args).items ?? this.todos;
		}
		const path = typeof call.args.path === 'string' ? call.args.path : '';
		// What the user decided is a constraint on the work to come, so it is kept in their words.
		const refused = isError && REFUSED.test(result);
		const flag = refused ? ' (refused by the user)' : isError ? ' (failed)' : '';
		let line: string | undefined;
		// A check that went on in the background has not passed or failed yet, and one whose exit code was lost in a pipe never says.
		const check = call.name === 'run_command' && !asBoolean(call.args.background) && !result.startsWith(STILL_RUNNING_PREFIX) && !result.includes(PIPED_CHECK_PREFIX)
			&& isVerificationCommand(commandTextOf(call.args));
		if (check) {
			this.lastVerify = commandTextOf(call.args).replace(/\s+/g, ' ').trim().slice(0, 60);
			this.lastVerifyFailed = isError;
		}
		if (!isError) {
			if ((call.name === 'write_file' || call.name === 'edit_file' || call.name === 'edit_notebook') && path) {
				this.changed.add(path);
				if (!isDocument(path)) {
					this.verifiedSinceWrite = false;
					this.lastVerifyFailed = false;
				}
			} else if (check) {
				this.verifiedSinceWrite = true;
			}
		}
		switch (call.name) {
			case 'read_file':
				line = `read ${path}${call.args.offset ? ` from line ${String(call.args.offset)}` : ''}${flag}`;
				break;
			case 'list_dir':
				line = `listed ${path || '.'}${flag}`;
				break;
			case 'write_file':
				line = `wrote ${path}${flag}`;
				break;
			case 'edit_file':
				line = `edited ${path}${flag}`;
				break;
			case 'edit_notebook':
				line = `edited notebook ${path} (cell ${String(call.args.cell ?? '?')})${flag}`;
				break;
			case 'search_files':
				line = `searched for "${String(call.args.query ?? '').slice(0, 60)}"${flag}`;
				break;
			case 'glob_files':
				line = `globbed ${String(call.args.pattern ?? '').slice(0, 60)}${flag}`;
				break;
			case 'run_command': {
				const out = refused ? '' : result.trim().slice(-OUTPUT_TAIL_CHARS).replace(/\s+/g, ' ');
				line = `ran \`${commandTextOf(call.args).slice(0, 120)}\`${flag}${out ? ` → …${out}` : ''}`;
				break;
			}
			case 'fetch_url':
				line = `fetched ${String(call.args.url ?? '').slice(0, 100)}${flag}`;
				break;
			case 'ask_user':
				if (!isError) {
					line = `asked "${said(String(call.args.question ?? call.args.prompt ?? call.args.text ?? ''))}" → ${said(result.replace(/^The user answered: /, 'the user answered: '))}`;
				}
				break;
			default:
				if (refused) {
					line = `tried ${call.name}${flag}`;
				}
				break;
		}
		if (line) {
			const reason = refused ? /\bsaid: ("[\s\S]*"|[\s\S]*)/.exec(result)?.[1] : undefined;
			this.lines.push(`- ${line}${reason ? `, who said: ${said(reason)}` : ''}`);
		}
	}

	/** Takes in a call of a sub-agent: its report tells what it did, but the files it changed are this run's. */
	recordDelegate(raw: ToolCall, isError: boolean): void {
		const call = normalizeToolCall(raw);
		if (!isError && ['write_file', 'edit_file', 'edit_notebook'].includes(call.name) && typeof call.args.path === 'string' && call.args.path) {
			this.changed.add(call.args.path);
			this.verifiedSinceWrite = false;
		}
	}

	/** Paths this run wrote or edited successfully, in the order first changed. */
	changedFiles(): string[] {
		return [...this.changed];
	}

	/** Whether a verification command passed after the last successful write. */
	verified(): boolean {
		return this.verifiedSinceWrite;
	}

	/** The last verification command run, for the journal ("" when none ran). */
	verifyCommand(): string {
		return this.lastVerify;
	}

	/** Whether that last verification command failed and nothing has been written since. */
	verifyFailed(): boolean {
		return this.lastVerifyFailed;
	}

	/** The digest, newest activity kept when it has to be cut. Empty when nothing was recorded. */
	render(): string {
		let text = this.lines.join('\n');
		if (text.length > MAX_DIGEST_CHARS) {
			text = `- … earlier activity omitted\n${text.slice(text.length - MAX_DIGEST_CHARS).replace(/^[^\n]*\n/, '')}`;
		}
		// Items left open are what "continue" has to go on with.
		return this.todos.some(t => t.status !== 'completed')
			? `${text}${text ? '\n' : ''}- checklist when the run ended:\n${this.todos.map(t => `  - [${t.status}] ${t.content}`).join('\n')}`
			: text;
	}
}
