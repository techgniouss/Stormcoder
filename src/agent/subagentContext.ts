/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { buildEnvContext } from '../persona/envContext';
import { RulesProvider, appendRules } from '../rules';

/** Most characters of the project's rules a delegate is given; it is there for one step, not the whole task. */
const DELEGATE_RULES_CHARS = 6_000;

const rules = new RulesProvider();

/**
 * What a sub-agent has to know about where it works: the folder, the platform and the shell its
 * commands go to, and, when it may change files, the project's own rules. It does not see its
 * parent's prompt, so without this it wrote `&&` for a shell that has none and ignored "use pnpm".
 */
export async function subagentContext(readOnly: boolean): Promise<string> {
	let text = '';
	try {
		if (vscode.workspace.getConfiguration('stormcoder').get<boolean>('persona.environment') !== false) {
			const { stable } = await buildEnvContext();
			text = stable && `\n\n## Environment\n${stable}`;
		}
		return readOnly ? text : appendRules(text, await rules.getRules(), DELEGATE_RULES_CHARS);
	} catch {
		// Context is a help, not a condition: the delegate can do without.
		return text;
	}
}
