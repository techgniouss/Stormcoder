// @ts-check
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Every word a tool call is shown with: its row ("Read src/a.ts"), what the working line says
 * while it runs ("Reading src/a.ts"), the gist of its result ("12 matches"), and the line over a
 * folded run of rows ("Ran 2 commands, edited 3 files and 4 more"). Pure, no DOM: main.js owns
 * the drawing and folding, so the wording can be tested without a browser.
 */
(function (root) {
	'use strict';

	/** A run of finished cards folds into one group from this many cards up. */
	const MIN_GROUP = 3;

	/** Most telling first: what changed the project outranks what only looked at it. */
	const ORDER = /** @type {const} */ (['command', 'edit', 'read', 'search', 'other']);

	/** @type {Record<string, [string, string, string]>} verb, singular noun, plural noun */
	const WORDS = {
		command: ['ran', 'command', 'commands'],
		edit: ['edited', 'file', 'files'],
		read: ['read', 'file', 'files'],
		search: ['ran', 'search', 'searches'],
		other: ['made', 'other call', 'other calls'],
	};

	/**
	 * What kind of work a tool call is. MCP tools and anything unrecognised are `other`.
	 * @param {string} name
	 * @returns {'command' | 'edit' | 'read' | 'search' | 'other'}
	 */
	function category(name) {
		switch (name) {
			case 'run_command': case 'command_output': case 'Bash': return 'command';
			case 'write_file': case 'edit_file': case 'edit_notebook':
			case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'edit';
			case 'read_file': case 'list_dir': case 'read_output': case 'Read': return 'read';
			case 'search_files': case 'glob_files': case 'fetch_url': case 'web_search':
			case 'Glob': case 'Grep': case 'WebFetch': return 'search';
			default: return 'other';
		}
	}

	/** @param {unknown} value @param {number} max */
	function short(value, max) {
		const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
		return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
	}

	/** @param {any} args */
	function rawArgs(args) {
		try { return short(JSON.stringify(args), 80); } catch { return ''; }
	}

	/** `mcp__github__create_issue` as "github: create issue". @param {string} name */
	function mcpName(name) {
		const m = /^mcp__(.+?)__(.+)$/.exec(name);
		return m ? `${m[1]}: ${m[2].replace(/_/g, ' ')}` : name;
	}

	/**
	 * What a call does and to what: a verb for the finished row, its "-ing" form for the working
	 * line, and the object. `path` is set when the object is a file in the project, so the row can
	 * open it. The names in capitals are the Claude Code engine's.
	 * @param {string} name
	 * @param {any} args
	 * @returns {{ verb: string, doing: string, text: string, path?: string, line?: number }}
	 */
	function describe(name, args) {
		const a = args && typeof args === 'object' ? args : {};
		const path = String(a.path ?? a.file_path ?? a.notebook_path ?? '');
		/** @param {string} verb @param {string} doing @param {number} [line] */
		const file = (verb, doing, line) => ({ verb, doing, text: path, path: path || undefined, line });
		switch (name) {
			case 'read_file': case 'Read': return file('Read', 'Reading', Number(a.offset) > 1 ? Number(a.offset) : undefined);
			case 'write_file': case 'Write': return file('Write', 'Writing');
			case 'edit_file': case 'Edit': case 'MultiEdit': return file('Edit', 'Editing');
			case 'edit_notebook': case 'NotebookEdit': return file('Edit notebook', 'Editing');
			case 'list_dir': return { verb: 'List', doing: 'Listing', text: path || 'the project folder' };
			case 'search_files': case 'Grep': return { verb: 'Search', doing: 'Searching for', text: `“${short(a.query ?? a.pattern, 70)}”${a.glob ? ` in ${short(a.glob, 40)}` : ''}` };
			case 'glob_files': case 'Glob': return { verb: 'Find', doing: 'Finding', text: short(a.pattern, 80) };
			case 'run_command': case 'Bash': return { verb: 'Run', doing: 'Running', text: `${short(a.command, 120)}${a.cwd ? ` in ${short(a.cwd, 40)}` : ''}` };
			case 'command_output': return { verb: a.stop ? 'Stop command' : 'Check command', doing: a.stop ? 'Stopping command' : 'Checking command', text: short(a.id, 40) };
			case 'read_output': return a.query
				? { verb: 'Search earlier output for', doing: 'Searching earlier output for', text: `“${short(a.query, 70)}”` }
				: { verb: 'Read', doing: 'Reading', text: 'more of an earlier output' };
			case 'find_tools': return { verb: 'Look up tools for', doing: 'Looking up tools for', text: `“${short(a.query, 70)}”` };
			case 'fetch_url': case 'WebFetch': return { verb: 'Fetch', doing: 'Fetching', text: short(a.url, 90) };
			case 'web_search': return { verb: 'Search the web for', doing: 'Searching the web for', text: `“${short(a.query, 80)}”` };
			case 'recall': return { verb: 'Recall', doing: 'Recalling', text: a.query ? `“${short(a.query, 70)}”` : 'recent notes' };
			case 'remember': return { verb: 'Remember', doing: 'Remembering', text: short(a.text, 90) };
			case 'show_page': return { verb: 'Show page', doing: 'Drawing page', text: short(a.title, 80) };
			case 'update_todos': case 'TodoWrite': return { verb: 'Update', doing: 'Updating', text: 'the task list' };
			case 'ask_user': return { verb: 'Ask', doing: 'Asking', text: short(a.question, 90) };
			case 'spawn_subagent': case 'Agent': return { verb: 'Delegate', doing: 'Delegating', text: short(a.goal ?? a.description ?? a.prompt, 90) };
			case 'list_agent_sessions': return { verb: 'List', doing: 'Listing', text: 'the open chats' };
			case 'send_agent_message': return { verb: 'Message another chat', doing: 'Messaging another chat', text: short(a.message, 70) };
			case 'use_skill': return { verb: a.file ? 'Read skill file' : 'Use skill', doing: a.file ? 'Reading skill file' : 'Using skill', text: a.file ? `${short(a.id, 40)}/${short(a.file, 60)}` : short(a.id, 60) };
			case 'Skill': return { verb: 'Use skill', doing: 'Using skill', text: short(a.skill ?? a.name, 60) };
			case 'ExitPlanMode': return { verb: 'Finish', doing: 'Finishing', text: 'the plan' };
			default: return { verb: mcpName(String(name)), doing: `Using ${mcpName(String(name))}`, text: Object.keys(a).length ? rawArgs(a) : '' };
		}
	}

	/** The row's whole line, as text. @param {string} name @param {any} args */
	function label(name, args) {
		const d = describe(name, args);
		return d.text ? `${d.verb} ${d.text}` : d.verb;
	}

	/** What is happening while the call runs. @param {string} name @param {any} args */
	function activity(name, args) {
		const d = describe(name, args);
		return short(d.text ? `${d.doing} ${d.text}` : d.doing, 90);
	}

	/**
	 * The icon (a name in main.js's ICONS) for a call. A tool from a server gets the plug.
	 * @param {string} name
	 */
	function icon(name) {
		switch (name) {
			case 'read_file': case 'read_output': case 'Read': return 'file';
			case 'list_dir': case 'glob_files': case 'Glob': return 'folder';
			case 'search_files': case 'web_search': case 'find_tools': case 'Grep': return 'search';
			case 'fetch_url': case 'WebFetch': return 'globe';
			case 'write_file': case 'edit_file': case 'edit_notebook':
			case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'pencil';
			case 'run_command': case 'command_output': case 'Bash': return 'terminal';
			case 'update_todos': case 'TodoWrite': case 'ExitPlanMode': return 'checklist';
			case 'ask_user': return 'question';
			case 'spawn_subagent': case 'Agent': return 'branch';
			case 'list_agent_sessions': case 'send_agent_message': return 'chat';
			case 'recall': case 'remember': case 'Skill': return 'book';
			case 'show_page': return 'file';
			default: return 'plug';
		}
	}

	/** @param {number} n @param {string} one @param {string} many */
	const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

	/**
	 * One-line gist of a result; the full text stays one click away.
	 * @param {string} name
	 * @param {string} result
	 * @param {boolean} isError
	 */
	function result(name, result, isError) {
		const text = String(result ?? '');
		const firstLine = text.split('\n').find(l => l.trim()) || '';
		if (isError) {
			// A failed command's first line is rarely the reason; that it failed, and how, is at the end.
			const exit = /\[exit code ([^\]]+)\]\s*$/.exec(text);
			return exit ? `exit code ${exit[1]}`.replace('exit code killed', 'killed') : short(firstLine, 120);
		}
		if (!text.trim()) { return ''; }
		// "No matches for …", "No files match …": nothing found is not one thing found.
		const none = /^No (matches|files|results|entries)\b/i.test(firstLine);
		// Notes the tools add in brackets ("[stopped at 200 matches]") are not results.
		const lines = text.split('\n').filter(l => l.trim() && !/^\s*\[.*\]\s*$/.test(l)).length;
		switch (name) {
			case 'read_file': case 'Read': { const n = text.split('\n').length; return count(n, 'line', 'lines'); }
			// The first line is the "Contents of …" header, not an entry.
			case 'list_dir': return count(Math.max(0, lines - 1), 'entry', 'entries');
			case 'search_files': case 'Grep': return none ? 'no matches' : count(lines, 'match', 'matches');
			case 'glob_files': case 'Glob': return none ? 'no files' : count(lines, 'file', 'files');
			default: break;
		}
		const total = text.replace(/\n+$/, '').split('\n').length;
		return total === 1 && text.length <= 120 ? text.trim() : count(total, 'line', 'lines');
	}

	/** A length of time at a glance: "8s", "2m 14s", "1h 3m". @param {number} ms */
	function elapsed(ms) {
		const secs = Math.max(0, Math.round(ms / 1000));
		if (secs < 60) { return `${secs}s`; }
		if (secs < 3600) { return `${Math.floor(secs / 60)}m ${secs % 60}s`; }
		return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
	}

	/**
	 * The one line a finished run's work folds into.
	 * @param {number} steps tool calls made
	 * @param {number | undefined} ms how long the run took, when known
	 * @param {number} failed calls that ended in an error
	 */
	function workSummary(steps, ms, failed) {
		const parts = [];
		if (steps) { parts.push(count(steps, 'step', 'steps')); }
		if (failed) { parts.push(`${failed} failed`); }
		const head = ms !== undefined && ms >= 1000 ? `Worked for ${elapsed(ms)}` : 'Worked';
		return parts.length ? `${head}, ${parts.join(', ')}` : head;
	}

	/**
	 * One line for a folded run of calls: at most two kinds by name, the rest as a count.
	 * @param {readonly string[]} names tool names, one per card
	 * @returns {string}
	 */
	function summarize(names) {
		/** @type {Record<string, number>} */
		const counts = {};
		for (const name of names) {
			const kind = category(String(name));
			counts[kind] = (counts[kind] || 0) + 1;
		}
		const present = ORDER.filter(kind => counts[kind]);
		if (!present.length) {
			return 'No calls';
		}
		const named = present.slice(0, 2).map(kind => {
			const [verb, one, many] = WORDS[kind];
			return `${verb} ${counts[kind]} ${counts[kind] === 1 ? one : many}`;
		});
		const rest = present.slice(2).reduce((n, kind) => n + counts[kind], 0);
		let text = named.join(', ');
		if (rest) {
			text += ` and ${rest} more`;
		}
		return text.charAt(0).toUpperCase() + text.slice(1);
	}

	root.StormToolGroups = { MIN_GROUP, category, summarize, label, target: describe, activity, icon, result, elapsed, workSummary };
})(typeof globalThis !== 'undefined' ? globalThis : this);
