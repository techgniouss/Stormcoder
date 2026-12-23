/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Facts about the window that no browser test can see: what the operating system treats as title
// bar, and what the native menu binds to the keyboard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = p => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');

// The header and the rail drag the window. The system decides that by area, whatever is painted
// there, so everything that can open over them must opt out or its top rows cannot be clicked.
{
	const css = read('shell/shell.css') + '\n' + read('shell/menu.css');
	const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
	const optedOut = rules.filter(r => /-webkit-app-region:\s*no-drag/.test(r[2])).flatMap(r => r[1].split(',').map(s => s.trim()));
	for (const selector of ['.sc-menu', '.sc-tip', '.overlay', '.toast']) { assert.ok(optedOut.includes(selector), `${selector} opts out of dragging the window`); }
}

// Ctrl+W closes a chat. Electron's `windowMenu` role would bind it to closing the window, and with
// it every running chat; `close` is for macOS only, under another key.
{
	const menu = read('electron/menu.ts').replace(/\/\/.*$/gm, '');
	assert.doesNotMatch(menu, /role: 'windowMenu'/);
	assert.match(menu, /accelerator: 'CmdOrCtrl\+W', click: \(\) => a\.navigate\('closeChat'\)/);
	assert.match(menu, /isMac \? \{ role: 'close', label: 'Close Window', accelerator: 'Shift\+Cmd\+W' \} : \{ role: 'quit' \}/);
}

// Every colour in the shell's own stylesheets comes from a token.
for (const file of ['shell/shell.css', 'shell/menu.css', 'shell/theme.css']) {
	// A mask's black is "keep this", not a colour.
	const raw = read(file).replace(/(-webkit-)?mask-image:[^;]*;/g, '').replace(/url\("data:[^"]*"\)/g, '').replace(/\/\*[\s\S]*?\*\//g, '').match(/:[^;{}]*#[0-9a-f]{3,8}\b[^;{}]*;/gi) || [];
	assert.deepEqual(raw, [], `${file} hard-codes a colour`);
}
console.log('shell: all assertions passed');
