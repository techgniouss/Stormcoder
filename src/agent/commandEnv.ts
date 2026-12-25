/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ENV_VARS } from '../providers/envKeys';

/** Variables this app itself takes a model provider's key or sign-in secret from. Nothing else is held back. */
export const WITHHELD_VARS: readonly string[] = [...Object.values(ENV_VARS).filter((name): name is string => !!name), 'ANTIGRAVITY_CLIENT_SECRET'];

/** Answers for programs that would otherwise open a pager, an editor or a sign-in question nobody can answer. */
const UNATTENDED = { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat', PAGER: 'cat' };

function isWithheld(name: string): boolean {
	return WITHHELD_VARS.includes(name.toUpperCase());
}

function keysAllowed(): boolean {
	return vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.passProviderKeys') === true;
}

/**
 * `parent` without the provider keys of {@link WITHHELD_VARS}, for the agent's commands and for
 * hooks. They belong to the app: a command the model wrote, or a script it was talked into
 * running, has no business reading them. `stormcoder.agent.passProviderKeys` turns this off for
 * someone whose own project needs them.
 */
export function withoutProviderKeys(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return keysAllowed() ? { ...parent } : Object.fromEntries(Object.entries(parent).filter(([name]) => !isWithheld(name)));
}

/** The environment of a command the agent runs. */
export function commandEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return { ...withoutProviderKeys(parent), ...UNATTENDED };
}

/** Said after a command that failed and names a key it was not given, so nobody hunts for a missing variable. */
export function withheldNote(text: string): string {
	const missing = keysAllowed() ? [] : WITHHELD_VARS.filter(name => process.env[name] && text.includes(name));
	return missing.length
		? `\n\n[${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} set on this computer but not passed to the agent's commands. If the project needs it, ask the user to set "stormcoder.agent.passProviderKeys" to true in settings.json.]`
		: '';
}
