/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolSpec } from '../providers/types';

/**
 * Keeps many MCP tools from filling every request. Tool definitions ride along with each step, so a
 * few large servers can cost more than the conversation. Past a share of the budget, or a number of
 * tools, the model is given their names only, plus {@link FIND_TOOLS_TOOL} to load the few it
 * needs. Pure functions; `AgentRunner` holds the state.
 */

/** Share of the request budget the MCP definitions may take before they are held back. */
const MAX_SHARE = 0.1;
/** Most MCP tools sent in full. Models choose worse from long lists, and some endpoints refuse more than 128 tools. */
const MAX_FULL_TOOLS = 40;
/** Share of the request budget that loaded definitions may take together. */
const MAX_LOADED_SHARE = 0.25;
/** Share of the request budget the list of names may take, and its bounds in characters. */
const MAX_DIRECTORY_SHARE = 0.04;
const MIN_DIRECTORY_CHARS = 600;
const MAX_DIRECTORY_CHARS = 16_000;
/** Most tools one search loads, and how many when the model does not say. */
const MAX_FOUND = 15;
const DEFAULT_FOUND = 5;

/** Loads the definitions of MCP tools whose names alone were sent. Handled by `AgentRunner` itself. */
export const FIND_TOOLS_TOOL: ToolSpec = {
	name: 'find_tools',
	description: 'Load tools of the connected MCP servers so that you can call them. The system prompt lists their names; their definitions are not sent until you ask. Search with a few keywords, or load tools by name with "select:name,name". The tools found can be called from your next step on, for the rest of this run.',
	parameters: {
		type: 'object',
		properties: {
			query: { type: 'string', description: 'Keywords, e.g. "create issue", or "select:" followed by exact tool names separated by commas.' },
			max: { type: 'integer', description: `Most tools to load (default ${DEFAULT_FOUND}, at most ${MAX_FOUND}).` },
		},
		required: ['query'],
	},
};

/** Whether these MCP tools should be held back. `tokens` is what their definitions cost; a budget of 0 means it is not known. */
export function shouldDefer(count: number, tokens: number, budget: number): boolean {
	return count > MAX_FULL_TOOLS || (budget > 0 && tokens > budget * MAX_SHARE);
}

/** How many tokens of loaded definitions a run may carry; unlimited when the budget is not known. */
export function loadedLimit(budget: number): number {
	return budget > 0 ? budget * MAX_LOADED_SHARE : Infinity;
}

/** The server a tool belongs to, as its description or its name says. */
function serverOf(tool: ToolSpec): string {
	return /^\[MCP:([^\]]+)\]/.exec(tool.description)?.[1] ?? tool.name.split('__')[1] ?? 'mcp';
}

/** A tool's description without the server label, cut to its first sentence and `max` characters. */
function gist(tool: ToolSpec, max: number): string {
	const text = tool.description.replace(/^\[MCP:[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z])/)[0];
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * The list of held-back tools for the system prompt, one server at a time: with a few words on each
 * while that fits, the names alone when it does not, and just how many a server has when even those
 * are too many. Every server is always named.
 */
export function toolDirectory(tools: readonly ToolSpec[], budget: number): string {
	const max = budget > 0 ? Math.min(MAX_DIRECTORY_CHARS, Math.max(MIN_DIRECTORY_CHARS, budget * MAX_DIRECTORY_SHARE * 4)) : MAX_DIRECTORY_CHARS;
	const servers = new Map<string, ToolSpec[]>();
	for (const tool of tools) {
		const id = serverOf(tool);
		servers.set(id, [...(servers.get(id) ?? []), tool]);
	}
	const full = [...servers].map(([id, own]) => `${id}:\n${own.map(t => `- ${t.name}: ${gist(t, 90)}`).join('\n')}`).join('\n');
	if (full.length <= max) {
		return full;
	}
	// The smallest servers are listed first, so one huge server cannot hide the rest.
	const lines = new Map([...servers].map(([id, own]) => [id, `${id}: ${own.length} tools`]));
	let used = [...lines.values()].join('\n').length;
	for (const [id, own] of [...servers].sort((a, b) => a[1].length - b[1].length)) {
		const names = `${id}: ${own.map(t => t.name).join(', ')}`;
		const extra = names.length - lines.get(id)!.length;
		if (used + extra > max) {
			break;
		}
		used += extra;
		lines.set(id, names);
	}
	return [...lines.values()].join('\n');
}

/** Lower-case words of a text; `createIssue` and `create_issue` both give `create`, `issue`. */
function words(text: string): string[] {
	return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * The held-back tools a {@link FIND_TOOLS_TOOL} call asks for, best match first. A word counts most
 * in the tool's own name, then as part of it, then in its description.
 */
export function findTools(tools: readonly ToolSpec[], query: string, max?: number): ToolSpec[] {
	const limit = Math.min(MAX_FOUND, Math.max(1, Math.floor(max && Number.isFinite(max) ? max : DEFAULT_FOUND)));
	const select = /^\s*select:(.*)$/is.exec(query);
	if (select) {
		const wanted = select[1].split(',').map(name => name.trim()).filter(Boolean);
		const found = wanted.map(name => tools.find(t => t.name === name) ?? tools.find(t => t.name.endsWith(`__${name}`)));
		return [...new Set(found.filter((t): t is ToolSpec => !!t))].slice(0, MAX_FOUND);
	}
	const terms = [...new Set(words(query))];
	const scored = tools.map((tool, index) => {
		const name = words(tool.name.replace(/^mcp__/, ''));
		const about = new Set(words(tool.description));
		let score = 0;
		for (const term of terms) {
			score += name.includes(term) ? 4 : name.some(w => w.includes(term) || (w.length > 3 && term.includes(w))) ? 2 : about.has(term) ? 1 : 0;
		}
		return { tool, index, score };
	});
	return scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, limit).map(s => s.tool);
}

/** What a {@link FIND_TOOLS_TOOL} call answers. */
export function describeFound(found: readonly ToolSpec[], all: readonly ToolSpec[], unloaded: readonly string[]): string {
	if (!found.length) {
		const servers = [...new Set(all.map(serverOf))];
		return `No MCP tool matches. Try other keywords, or "select:" with a name from the list in the system prompt. Connected servers: ${servers.join(', ') || 'none'}.`;
	}
	return `Loaded ${found.length} tool${found.length === 1 ? '' : 's'}; call ${found.length === 1 ? 'it' : 'them'} from your next step on:\n${found.map(t => `- ${t.name}: ${gist(t, 200)}`).join('\n')}`
		+ (unloaded.length ? `\nTo make room, these were put away again (find them again if you need them): ${unloaded.join(', ')}.` : '');
}
