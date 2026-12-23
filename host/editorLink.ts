/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Editors that open `<scheme>://file/<path>:<line>`, in the order they are tried. */
export const EDITOR_SCHEMES = ['vscode', 'cursor', 'windsurf', 'vscode-insiders', 'vscodium', 'zed'] as const;

/**
 * The link that opens a file in one of {@link EDITOR_SCHEMES}. Each path segment is escaped, so
 * a `#`, `?` or space in a file name stays part of the name; a Windows drive keeps its colon.
 */
export function editorUrl(scheme: string, file: string, line?: number): string {
	const parts = file.replace(/\\/g, '/').replace(/^\/+/, '').split('/');
	const path = parts.map((part, i) => i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
	return `${scheme}://file/${path}${line ? `:${line}` : ''}`;
}

/**
 * The program that shows a file as text without ever running it, for a machine with no known
 * editor; undefined where there is none to rely on (the caller shows the folder instead).
 */
export function textEditorCommand(platform: NodeJS.Platform, file: string): { program: string; args: string[] } | undefined {
	if (platform === 'win32') {
		return { program: 'notepad.exe', args: [file] };
	}
	// -t is "the default text editor", whatever the file's own type would open.
	return platform === 'darwin' ? { program: 'open', args: ['-t', file] } : undefined;
}
