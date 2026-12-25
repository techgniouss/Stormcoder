# CLAUDE.md

Stormcoder is a standalone Electron desktop app. Its chat engine (`src/`) was written as a VS Code extension and runs unchanged on top of `host/vscode.ts`, a Node implementation of the slice of the `vscode` API it uses. Read `docs/ARCHITECTURE.md` first.

## Commands

- `npm run typecheck`: engine, host and Electron code (`tsc`), and the webview scripts (`tsconfig.webview.json`, `// @ts-check`, keep at zero errors).
- `npm run build`: bundles `dist/` (esbuild). `npx electron .` runs it. `npm run dev:web` serves the same engine and UI in a browser.
- `npm test`: typecheck, build, `scripts/test-*.mjs` unit tests, then every suite in `test/` through `test/run.mjs` (name some to run only those: `node test/run.mjs e2e`; a new suite must be added to its list). Run single unit tests with `node scripts/build-tests.mjs && node scripts/test-<name>.mjs`.
- `npm run gen`: regenerates `host/config-defaults.json` and `host/command-list.json` from `ext-package.reference.json`. Add a setting there, then regenerate.
- Always typecheck before running tests; do not run tests while there are compile errors.

## Rules that matter

- `host/` must not import `electron`. Electron-specific code goes in `electron/`, behind `HostEnvironment` or `ControllerOptions`.
- The engine calls `vscode.*`. If it needs an API the layer lacks, add it to `host/vscode.ts` with a test in `scripts/test-host.mjs`; do not fork engine code to avoid it.
- Editor-only features are out of scope (inline completions, code actions, active text editor). Code that reads `activeTextEditor` must handle `undefined`.
- Hard guardrails (`src/agent/guardrails.ts`) and the trust model are enforced in code. Do not weaken them for convenience.
- The chat UI (`media/`) is one IIFE with a static contract test (`scripts/test-webview.mjs`): ids and message types must match in both directions.
- UI is the "Stormcoder" look built on the taste-skill app style: every colour, border and duration comes from `shell/tokens.css` (dark and light themes share names), so never hard-code colours. No emoji and no icons in tinted squares on cards. Gradients, glows and shadows are used on purpose (accent fill, ambient light, floating surfaces) and carry a `taste-skill-ignore` comment that says why; give a new one the same.
- For any UI design or UI change, use the skill named `design-taste-frontend` (the "taste" skill, from https://github.com/Leonxlnx/taste-skill) when it is among your skills; if it is not, follow the rules here. Stormcoder's own tokens and rules in this file win where they differ.
- UI text is plain and short: sentence case for buttons and headings, no emoji, no dashes between clauses, and other screens named by their words ("Settings, Providers"), not by an icon.
- Motion must respect `prefers-reduced-motion` (tokens collapse the durations; entrance animations are switched off in `shell/theme.css`). `test/e2e.mjs` checks this.
- Menus and tooltips come from `shell/menu-kit.js` (`StormMenu.open`, `StormMenu.tooltips`), shared by the shell and both frames. Never use a native `<select>` popup or `title=` styling in new UI; give a picker a hidden `<select>` as its source of truth like `buildPicker` in `shell/frame.js`. Menu text is always written with `textContent`.
- The mode dropdown is replaced by a segmented control in `shell/frame.js`; tests click `.seg-btn`, not the hidden `#modeSelect`.
- The agent's "thinking" line is words (`PLAIN/ASGARD/STORM/DOOM/VILLAIN/SPIDER/QUEST_WORDS` in `media/main.js`) paired with drawings (`media/glyphs.js`, global `StormGlyphs`). A new glyph needs a gradient from the shared `<defs>` (no ids or clipPaths in the art, it appears twice on screen), a `.<kind>-glyph.<name>` rule in `media/main.css`, and at least two per set; a line that names what it shows gets that drawing in `GLYPH_LINES`, and every quest line has one. Drawings stay as small as the text beside them (16px on the strip, 14px on tool cards); `scripts/test-glyphs.mjs` enforces this. Tool cards use only the neutral Asgard and storm sets, and only running cards animate.
- Native modules load with `await import(...)`, never a bare `require`, in bundled code.
- Code style: tabs, single quotes, braces always, JSDoc on functions and classes, no `any` unless unavoidable.
