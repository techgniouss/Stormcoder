/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ToolCall } from '../providers/types';

/** Argument names the patch text arrives under. */
const PATCH_KEYS = ['input', 'patch', 'diff', 'patch_text', 'patchText', 'content', 'command', 'cmd'];
/** The same patch run through the shell: `apply_patch <<'EOF' … EOF`. */
const HEREDOC = /^\s*(?:apply_patch|applypatch)\s*<<-?\s*(['"]?)(\w+)\1[ \t]*\r?\n([\s\S]*?)\r?\n\2\s*$/;
const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

/** The patch a call carries, or undefined when it is an ordinary call. */
function patchOf(call: ToolCall): string | undefined {
	const named = /^(functions\.)?apply_?patch$/i.test(call.name.trim());
	for (const key of PATCH_KEYS) {
		const value = call.args[key];
		const isCommand = key === 'command' || key === 'cmd';
		if (Array.isArray(value) && isCommand) {
			// `["apply_patch", "<patch>"]`, or the heredoc behind `bash -lc`.
			const last = String(value[value.length - 1] ?? '');
			const patch = value.length === 2 && /^apply_?patch$/.test(String(value[0])) ? last : HEREDOC.exec(last)?.[3];
			if (patch?.trimStart().startsWith(BEGIN)) {
				return patch;
			}
		} else if (typeof value === 'string') {
			const patch = isCommand && !named ? HEREDOC.exec(value)?.[3] : HEREDOC.exec(value)?.[3] ?? value;
			// A `content` that merely holds a patch is somebody's file, unless the tool is the patch tool.
			if (patch?.trimStart().startsWith(BEGIN) && (named || isCommand || key === 'patch' || key === 'input')) {
				return patch;
			}
		}
	}
	return undefined;
}

/**
 * Rewrites a call in OpenAI's `apply_patch` format as the file calls it stands for: `edit_file`
 * for each updated file and `write_file` for each added one. Any other call comes back alone and
 * unchanged.
 *
 * Models trained on Codex write this format whatever tools they are given. Translating it before
 * anything runs means that a patch has no path of its own to the disk: every file goes through the
 * same guardrails, approval, diff and Undo as a call the model had written the usual way. What has
 * no such equivalent (deleting or moving a file, a patch that was cut off) is answered with what to
 * do instead.
 */
export function expandPatch(call: ToolCall): ToolCall[] {
	const patch = patchOf(call);
	if (patch === undefined) {
		return [call];
	}
	const lines = patch.trim().split(/\r?\n/);
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const refuse = (path: string, patchError: string) => calls.push({ name: 'edit_file', args: { path, patchError } });
	const ended = lines.findIndex(line => line.trim() === END);
	const last = ended < 0 ? lines.length : ended;
	for (let i = 1; i < last;) {
		const head = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(lines[i]);
		if (!head) {
			if (lines[i].trim()) {
				refuse('', `"${lines[i].slice(0, 120)}" is not a line a patch can have outside a file section.`);
				break;
			}
			i++;
			continue;
		}
		const [, kind, path] = head;
		let to = i + 1;
		while (to < last && !/^\*\*\* (Add|Update|Delete) File:/.test(lines[to])) {
			to++;
		}
		const body = lines.slice(i + 1, to);
		while (body[body.length - 1] === '') {
			body.pop(); // space between two sections, not a line of the file
		}
		i = to;
		if (ended < 0 && to >= last) {
			refuse(path, `The patch has no "${END}" line, so it may have been cut off. The part for ${path} was not applied; send it again.`);
		} else if (kind === 'Delete') {
			refuse(path, `Deleting ${path} through a patch is not supported. Use run_command to delete it.`);
		} else if (kind === 'Add') {
			calls.push(addedFile(path, body));
		} else {
			calls.push(updatedFile(path, body));
		}
	}
	if (!calls.length) {
		refuse('', `The patch names no file. It needs "*** Update File: <path>" or "*** Add File: <path>" sections between "${BEGIN}" and "${END}".`);
	}
	const { signature, ...rest } = call;
	return calls.map((c, n) => ({ ...rest, ...(n === 0 && signature !== undefined ? { signature } : {}), ...c }));
}

function addedFile(path: string, body: string[]): { name: string; args: Record<string, unknown> } {
	const wrong = body.find(line => !line.startsWith('+') && line.trim());
	return wrong !== undefined
		? { name: 'edit_file', args: { path, patchError: `Every line of an added file starts with "+"; this one does not: "${wrong.slice(0, 120)}".` } }
		: { name: 'write_file', args: { path, content: body.filter(line => line.startsWith('+')).map(line => `${line.slice(1)}\n`).join('') } };
}

/** One updated file: each `@@` part becomes a replacement of whole lines. */
function updatedFile(path: string, body: string[]): { name: string; args: Record<string, unknown> } {
	const fail = (patchError: string) => ({ name: 'edit_file', args: { path, patchError } });
	const edits: Array<{ oldText: string; newText: string; wholeLines: true }> = [];
	let before: string[] = [];
	let after: string[] = [];
	let changed = false;
	let problem = '';
	const close = () => {
		if (changed && !before.length) {
			problem ||= 'A part of the patch only adds lines, with nothing to say where. Include at least one unchanged line next to them.';
		} else if (changed) {
			// With nothing put in their place, the lines go together with their line breaks.
			edits.push({ oldText: before.join('\n') + (after.length ? '' : '\n'), newText: after.join('\n'), wholeLines: true });
		}
		before = [];
		after = [];
		changed = false;
	};
	for (const line of body) {
		if (/^\*\*\* Move to:/.test(line)) {
			return fail(`Moving ${path} through a patch is not supported. Move it with run_command first, then edit it under its new name.`);
		}
		if (line.startsWith('@@')) {
			close();
		} else if (line === '*** End of File') {
			continue;
		} else if (line.startsWith('+')) {
			after.push(line.slice(1));
			changed = true;
		} else if (line.startsWith('-')) {
			before.push(line.slice(1));
			changed = true;
		} else if (line === '' || line.startsWith(' ')) {
			before.push(line.slice(1));
			after.push(line.slice(1));
		} else {
			return fail(`"${line.slice(0, 120)}" is not a patch line: each one starts with a space, "+" or "-".`);
		}
	}
	close();
	return problem ? fail(problem) : edits.length ? { name: 'edit_file', args: { path, edits } } : fail(`The patch changes nothing in ${path}.`);
}
