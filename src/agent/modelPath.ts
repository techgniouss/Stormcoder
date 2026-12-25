/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { WorkspacePath, resolveWorkspacePath } from './guardrails';

/** Top-level folders of a computer. `/tmp/x` means that folder, even in a project that has its own `tmp`. */
const SYSTEM_FOLDERS = /^\/(bin|boot|cygdrive|dev|etc|home|lib|lib64|media|mnt|opt|private|proc|root|run|sbin|srv|sys|tmp|usr|var|Users|Applications|Library|System|Volumes|[a-zA-Z])(\/|$)/;

/**
 * {@link resolveWorkspacePath} for a path a model wrote. An absolute path outside the workspace is
 * not resolved, with one exception: `/src/a.ts` for `src/a.ts` is a common slip, and is accepted
 * when the project really has that top-level entry.
 */
export async function resolveModelPath(raw: string): Promise<WorkspacePath | undefined> {
	const target = resolveWorkspacePath(raw);
	const clean = raw.trim().replace(/\\/g, '/');
	const root = vscode.workspace.workspaceFolders?.[0]?.uri;
	if (target || !root || !/^\/[^/]/.test(clean) || SYSTEM_FOLDERS.test(clean)) {
		return target;
	}
	try {
		await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, clean.split('/')[1]));
		return resolveWorkspacePath(clean.slice(1));
	} catch {
		return undefined;
	}
}

/** What to tell the model about a path {@link resolveModelPath} did not resolve. */
export function outsideMessage(raw: string): string {
	const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath).join(', ');
	return `"${raw}" is outside the workspace (${folders}). Use a path relative to it; file tools cannot reach anything else.`;
}
