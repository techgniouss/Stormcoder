/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { isSensitive } from '../mentions';
import type { ToolSpec } from '../providers/types';
import type { Skill } from '../skills';

/**
 * Skills on demand. The prompt carries one line per skill; the model opens the one that fits with
 * {@link USE_SKILL_TOOL} and gets its text and the folder it lives in. A skill that is never needed
 * costs its line instead of its thousands of tokens. `AgentRunner` answers the tool.
 */

/** Reads one skill, or a file that belongs to it. It changes nothing, so it is offered in every mode with tools. */
export const USE_SKILL_TOOL: ToolSpec = {
	name: 'use_skill',
	description: 'Open one of the skills listed in the system prompt: written instructions for a kind of work. Returns its text and the folder it is in. Open it before you start work it fits, then follow it. A skill can bring more files; read one with "file".',
	parameters: {
		type: 'object',
		properties: {
			id: { type: 'string', description: 'The skill\'s id, as listed.' },
			file: { type: 'string', description: 'A file inside the skill\'s folder that its text refers to, e.g. "references/checklist.md". Leave out to open the skill itself.' },
		},
		required: ['id'],
	},
};

/** Longest description given for one skill, and the most the whole list may take, in characters. */
const MAX_LINE_CHARS = 240;
const MAX_LIST_CHARS = 4_000;
/** Share of a request's budget the list may take, at four characters a token. */
const LIST_SHARE = 0.02;
/** Largest file of a skill that is read, and how many are named. */
const MAX_FILE_BYTES = 300_000;
const MAX_FILES_LISTED = 40;

/**
 * The skills the model may open by itself. The bundled ones are opt-in, and switched on they are in
 * the prompt already; a project's are text from a repository, so only in a folder the user trusts;
 * and a skill can ask to be started by hand only.
 */
export function offeredSkills(skills: readonly Skill[], trusted: boolean): Skill[] {
	return skills.filter(s => s.instructions.trim() && s.source !== 'built-in' && (s.source !== 'file' || trusted) && !s.manualOnly);
}

/** The list for the system prompt; '' when there is nothing to list. `active` are in the prompt whole. */
export function skillList(skills: readonly Skill[], active: readonly string[], budgetTokens?: number): string {
	// The project's own first: with many personal ones the list is full before it gets to them.
	const listed = skills.filter(s => !active.includes(s.id)).sort((a, b) => Number(b.source === 'file') - Number(a.source === 'file'));
	if (!listed.length) {
		return '';
	}
	const limit = budgetTokens && budgetTokens > 0 ? Math.min(MAX_LIST_CHARS, Math.floor(budgetTokens * 4 * LIST_SHARE)) : MAX_LIST_CHARS;
	const lines: string[] = [];
	let used = 0;
	let left = 0;
	for (const s of listed) {
		const what = (s.description || s.name).replace(/\s+/g, ' ').trim();
		const line = `- ${s.id}: ${what.length > MAX_LINE_CHARS ? `${what.slice(0, MAX_LINE_CHARS - 1)}…` : what}`;
		if (used + line.length > limit && lines.length) {
			left++;
			continue;
		}
		lines.push(line);
		used += line.length + 1;
	}
	return '## Skills you can open\nInstructions for particular kinds of work, set up by the user. When one fits the request, call use_skill with its id before you start, and follow it. Otherwise leave them alone.\n'
		+ lines.join('\n') + (left ? `\n(${left} more did not fit here.)` : '');
}

/** The text a skill is given to the model as: whole, with where its other files are. */
export function skillText(skill: Skill): string {
	const files = skill.folder ? filesOf(skill.folder) : [];
	const where = skill.folder
		? `Its folder: ${skill.folder}${files.length ? `\nOther files there (read one with use_skill and "file"): ${files.join(', ')}` : ''}\n`
		: '';
	return `Skill "${skill.name}" (${skill.id})\n${where}\n${skill.instructions}`;
}

/** Answers a {@link USE_SKILL_TOOL} call. */
export function openSkill(skills: readonly Skill[], id: string, file?: string): { result: string; isError: boolean } {
	const wanted = id.trim().toLowerCase();
	const skill = skills.find(s => s.id.toLowerCase() === wanted) ?? skills.find(s => s.name.toLowerCase() === wanted);
	if (!skill) {
		return { result: `There is no skill "${id}". ${skills.length ? `There are: ${skills.map(s => s.id).join(', ')}.` : 'None is set up.'}`, isError: true };
	}
	if (!file?.trim()) {
		return { result: skillText(skill), isError: false };
	}
	const refuse = (why: string) => ({ result: `"${file}" of the skill "${skill.id}" ${why}`, isError: true });
	if (!skill.folder) {
		return refuse('cannot be read: this skill is a single text, without a folder.');
	}
	try {
		// Both ends resolved: neither ".." nor a link may lead out of the skill's own folder.
		const root = fs.realpathSync(skill.folder);
		const target = fs.realpathSync(path.resolve(root, file.trim()));
		const relative = path.relative(root, target);
		if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
			return refuse('is not inside its folder.');
		}
		if (isSensitive(relative, []) || isSensitive(file, [])) {
			return refuse('looks like a key or credentials file, so it is not read.');
		}
		const stat = fs.statSync(target);
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
			return refuse(stat.isFile() ? 'is too large to read here.' : `is a folder. The skill has: ${filesOf(skill.folder).join(', ')}`);
		}
		const bytes = fs.readFileSync(target);
		return bytes.subarray(0, 8_000).includes(0) ? refuse('is not a text file.') : { result: bytes.toString('utf8') || '(empty file)', isError: false };
	} catch {
		return refuse(`could not be read. The skill has: ${filesOf(skill.folder).join(', ') || 'no other files'}`);
	}
}

/** The files beside a SKILL.md, two folders deep; hidden ones and packages left out. */
function filesOf(folder: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, prefix: string, depth: number): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (out.length >= MAX_FILES_LISTED || e.name.startsWith('.') || e.name === 'node_modules' || (!prefix && e.name === 'SKILL.md')) {
				continue;
			}
			if (e.isDirectory()) {
				if (depth < 2) { walk(path.join(dir, e.name), `${prefix}${e.name}/`, depth + 1); }
			} else {
				out.push(prefix + e.name);
			}
		}
	};
	walk(folder, '', 0);
	return out;
}
