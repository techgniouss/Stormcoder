# Architecture

## Processes

- **Main process** (`electron/main.ts`) creates the window, registers the `stormcoder-asset://` protocol that serves the UI, and owns a `Controller` (`host/controller.ts`). The Controller runs the chat engine in the same process.
- **Shell page** (`shell/`) is the only renderer. It draws the rail, command palette, prompts, toasts and file editor, and hosts two iframes: `chat` and `settings`. The iframes load the chat UI (`media/`) exactly as it was written for an editor webview.
- **Preload** (`electron/preload.ts`) exposes a fixed set of named calls as `window.stormcoder`. The page has no Node access and cannot reach other IPC channels.

## Messages

A chat UI message goes iframe → `postMessage` → shell → preload → main → `Controller.handleCall('sendToView')` → the engine's `webview.onDidReceiveMessage`. Replies take the reverse path. `shell/bridge.js` gives each frame the `acquireVsCodeApi()` object the chat UI expects.

Engine requests for UI (`showInformationMessage`, `showQuickPick`, `showInputBox`, `showOpenDialog`, `showTextDocument`) become `ui:request` messages the shell answers; progress and status are `ui:event` notifications.

## The `vscode` layer

`host/vscode.ts` implements: `Uri`, `Range`/`Position`, `EventEmitter`, `Disposable`, `CancellationTokenSource`, configuration (defaults generated from the engine's manifest into `host/config-defaults.json`), `Memento` state, `SecretStorage`, `workspace` (fs, `findFiles`, `openTextDocument`, `applyEdit`, trust), `window` dialogs and output channels, `commands`, `env`, and webview objects. `workspace.findTextInFiles` exists only while the user has ripgrep (`rg`) on their PATH, outside the project (`host/ripgrep.ts`; nothing is bundled or downloaded): `agent/tools.ts` detects that and otherwise uses its own search, which is also the fallback for a query ripgrep cannot run. `workspace.findFilesLazily` walks files one at a time with no cap. Settings are re-read when `settings.json` changes on disk, and a file that cannot be read at the start means approval `always` until it is fixed.

`host/env.ts` is the injection point (`HostEnvironment`). `host/` never imports `electron`, which is why the same engine runs under the browser dev host (`electron/devHost.ts`) and in tests.

## Folders, trust and state

Opening a folder asks once whether to trust it. A trusted folder lets the agent write files and run commands and lets project MCP servers start; a read-only one does not. A folder can also be named on the command line, handed over by a second launch, or dropped on the window; the same question applies. Changing folder restarts the engine against the new folder (state such as chats is per project; settings and secrets are global). User data lives in Electron's `userData` directory: `settings.json`, `secrets.json`, `state/`, `logs/`.

## Leaving, updates and running chats

Anything that ends the engine (quit, closing the window except on macOS, an update restart, opening another folder, closing the project, a scratch chat) goes through `Controller.mayStopRuns`, which asks the engine how many chats are running (`stormcoder.runningChats`) and asks the user once when there are any. While runs are going `Controller` also has the main process hold a `powerSaveBlocker` (setting `stormcoder.agent.keepAwake`). `host/updater.ts` retries a failed download with growing waits, and if the installer does not start it hands the app back with its engine running.

## Network

The engine calls the global `fetch`. `HostEnvironment.fetch` replaces it at start: the app supplies `electron/netFetch.ts`, which uses Chromium's network stack in a session of its own, so the system's proxy settings and trusted certificates apply. It keeps the behaviour of Node's `fetch` otherwise (no cookies, no cache, the same errors, credentials dropped when a redirect changes origin), and addresses on this machine still go through Node's. WebSocket connections (phone remote control) do not use it. On macOS and Linux an app that was not started from a terminal takes its PATH from the user's login shell (`host/loginPath.ts`).

## Changes view and git

The rail's Changes view (`shell/changes.js`, `shell/changes.css`) is part of the shell page, not a frame. It lists what changed in the open folder (staged, not staged, conflicts), shows a diff or the whole file, drafts a commit message, and stages, commits and pushes. It reaches git through `git.*` app commands that `Controller.gitCall` answers with `{ ok, value }` or `{ ok: false, kind, error }`; the git work itself is `src/git/repo.ts`, which shells out to the `git` command line and imports nothing from `vscode`.

Rules enforced in `repo.ts` and the controller, not in the UI: reading needs an open folder, anything that changes the repository needs a trusted one; paths are relative to the repository and may not contain `..` or `.git`; there is no force push, no `--no-verify` and no branch or remote deletion. The one destructive call is `discard` (a file's working-tree changes, or deleting an untracked file); the UI asks first and the agent's own guardrails are unchanged. Stashes are named with the branch and time, listed in the view (view, apply, pop, drop with a confirmation), and always leave `.stormcoder/` and `.openvs/` behind; stash refs are validated as `stash@{n}`, and the view disables stashing and restoring while a chat run is in flight (a UI guard only). A hunk is staged by rebuilding the patch from git's own diff and checking the header the user saw (`stageHunk`), never from text the page sends. Push is a plain `git push`, or `--set-upstream` for a branch with no upstream; pull is `--ff-only`; "Undo commit" is a soft reset of an unpushed commit. The UI asks once before every push. A run's files get an `agent` tag from the chat's `checkpoint` message, and the chat's undo bar has a "Review changes" button that posts `openChanges` to the shell. "Open pull request" builds a compare link for GitHub, GitLab or Bitbucket and opens it in the system browser. The view can be docked beside the chat (`#views.split`, wide windows only; the choice is remembered). Commit messages come from `stormcoder.git.draftMessage`, an internal command in `src/git/commitMessage.ts`.

## Worktree chats

A chat can be started in its own git worktree ("New chat in a worktree" on the tab strip's menu, or the command palette). The worktree is `<user data>/worktrees/<project key>/<chat id>` on a new branch `stormcoder/chat-<id>` cut from `HEAD`; it needs a trusted folder that is a git repository with a commit, and the built-in engine.

The agent is still confined to exactly one folder. `host/vscode.ts` holds the workspace folder per async call chain (`workspace.runInFolder`, an `AsyncLocalStorage`): `ChatViewProvider.handleSend`, where every run starts whoever asked for it (the composer, a queued follow-up, a slash command, a paired phone, another chat's agent), puts a worktree chat's run in its worktree and any other chat's explicitly in the project (`runInProject`), and Undo does the same, so `workspaceFolders`, and with it every path check in `guardrails.ts`, every tool path, the command directory and the sandbox's writable roots, name the worktree for that run and treat the project folder as outside. Parallel runs each see their own folder. `runInFolder` refuses anything that is not a directory inside the worktrees root. What is not checked in and so does not exist in a worktree (memory, `.stormcoder/` rules, skills, MCP configuration) is read through `projectFolders()` (`src/projectFolders.ts`), which always names the open project.

The Changes view follows the active chat: `Controller.gitFolder` asks the engine (`stormcoder.activeFolder`) and accepts only a path inside the worktrees root. Closing a worktree chat removes the folder when it has nothing uncommitted and keeps the branch; with uncommitted changes, or a run still winding down, the folder is always kept and the desktop asks first. A worktree is never removed with `--force`. A chat whose worktree folder has gone refuses to run instead of falling back to the project. With the command sandbox on, the agent cannot commit from a worktree (the repository's `.git` is outside it); commit from the Changes view.

## Visual replies

The agent can answer with a page instead of text (`show_page`: a chart, a table, a mockup). The page is HTML a model wrote, possibly after reading something untrusted, so it is treated as hostile. It is a static document: markup, inline style and inline SVG. Scripts do not run, on purpose: a content policy does not cover every way script reaches the network (WebRTC is outside it), so a page that ran script could send out whatever the model was talked into putting in it. The page is stored under the app's storage folder by a random id and never travels inside a chat message; the chat shows it in an `<iframe sandbox="">` loaded from the asset protocol's `page/<id>` route, which serves it with the headers in `host/pages.ts`: an empty `sandbox` policy (no scripts and no origin, so no storage, cookies, forms, popups or top navigation, even if opened outside the frame) and `default-src 'none'` with inline style and `data:` images only, so nothing is fetched from anywhere. Behind that, Electron cancels every network request made from a page frame and every frame load that is not the app's own, and refuses frame navigation off the asset origin. The chat frame's own policy admits frames from the page route alone, and both `shell/bridge.js` and `media/main.js` ignore messages that a frame or another window posts. The tool is approved like a file write, capped at 512 KB, refused in an untrusted folder, and shown on the desktop only. The browser dev host has the policy but not Electron's network block; it is a development tool.

## Voice input

Off by default (`stormcoder.voice.provider`: `off`, `openai`, `groq` or `custom`). With a provider chosen, the composer shows a microphone button: click to record, click again to finish, Escape to discard. The recording goes to the host (`transcribe`, desktop only), which sends it once to that provider's OpenAI-style `/audio/transcriptions` endpoint on the key the user already holds (`src/voice/transcribe.ts`) and puts the text into the composer for review. Nothing is sent to a model until the user presses Send, and the audio is not kept or logged. A subscription sign-in does not cover speech-to-text; an API key does.

The app still refuses every permission request except this one. `allowsMicrophone` (same file) is the whole rule and is what `electron/main.ts` asks: the permission must be `media`, audio only, requested by the chat view itself, and voice input must be switched on. The camera, the settings view, a page the agent wrote and any other origin are refused.

## Engines

`stormcoder.engine` (`builtin` or `claude-code`, read once at start) decides who runs the agent loop; `docs/ENGINES.md` is the full design. With `claude-code`, `ChatViewProvider.handleEngineSend` hands the turn to `src/engine/` instead of `AgentRunner`/`AutoOrchestrator`: `claudeEngine.ts` drives the Claude Agent SDK and maps its messages onto the chat UI's existing message types; `gateway.ts` is the loopback Messages API server the harness talks to (byte-faithful pass-through for the Anthropic API, translation to a `ChatProvider` for everything else); `toolBridge.ts` judges each tool call the harness makes with `guardrails.ts`; `engineHost.ts` owns the gateway and reads the setting; `engineSkills.ts` writes Stormcoder's skills as a native plugin, and MCP servers are vetted by `McpManager.resolveForEngine` and connected by the harness itself. `host/` stays Electron-free; the restart goes through the existing `appCommand` (`app.relaunch`). The SDK is not a dependency of the app: it is found on disk at run time.

## Chats

The host owns every chat; a page only shows what `SessionStore` (`src/session/store.ts`) holds. Each transcript entry has an `id` that never changes and the `runId` it belongs to, so an edit, a retry or an undo names a turn, never a position, and is refused with the text given back when that turn is gone. Notices, errors, tool rows and answered cards are entries too, with a `kind`: they are shown and saved, and `sendable()` is the one filter that keeps them from the model.

`src/session/chatFiles.ts` keeps one file per chat in `chats/` in the project's storage folder, with `index.json` as a cache that is rebuilt from the files when it is missing. A chat is saved about every two seconds while it runs, with a mark that a run is going; one found with that mark at start gets an "interrupted" notice with Continue. The older single state is carried over once and left in `chats-before-upgrade.json`. A file that is locked is waited for (`src/session/jsonFile.ts`), and one that could not be read is never written over.

## Memory

`src/memory/projectMemory.ts` holds everything. A `MemoryStore` is a folder with `memory.md` (typed, dated one-line facts, `*` after the type marks a pin; written by the `remember` tool, the panel, `/memory add`, or by hand). A project's store (`<project>/.stormcoder`) also keeps `journal.jsonl` (one line per run that changed files: goal, files, whether a verification command passed afterwards, taken from `WorkLog`) and `proposals.json` (suggestions waiting for a yes or no). The user's own store lives under the app's data folder and is shared by every project. A legacy `.openvs/memory.md` is read, never written. Read-modify-writes are queued per folder so parallel chats cannot overwrite each other.

`buildPromptBlock` assembles the system-prompt block once per chat session (the user's notes, the project's facts with pins first, the last few journal lines) and `ChatViewProvider` reuses it for the whole session, so a fact saved mid-conversation does not change the prompt prefix a caching backend matches on; it appears in the next session. The block is capped at about 1,700 tokens, the compact prompt gets a smaller cut, and the project half is skipped in an untrusted folder (a cloned repository's memory file is text anyone could have written). `recall` (read-only, so Ask and Plan have it) searches both stores, the whole journal and past chats by keyword, which is how memory can outgrow the block. `remember` asks for approval unless the policy is full auto-approve (even `auto-edits` asks: what is saved steers every later session, so a fetched page must not be able to plant it silently), refuses anything that looks like a credential, skips repeats, and drops the oldest agent-written lines, never pinned or hand-written ones, when the file outgrows its budget. A request that contains a credential is not quoted in the journal or in a suggestion.

With `stormcoder.memory.autoPropose` on, `ChatViewProvider.proposeMemory` makes one detached model request after a run that changed files and queues what it suggests in `proposals.json`; nothing is saved until the user accepts it in Settings > Memory. The panel and `/memory` are desktop-only (`REMOTE_DENIED`).

## Security notes

- Secrets use `safeStorage` (OS keychain). Without one, AES-256-GCM with a random key in a `0600` file: protection against copying the file, not against another process running as you.
- The asset protocol serves only `media/`, `shell/`, `skills/`, `relay-pwa/` and generated view HTML, with path traversal refused.
- The built-in file editor only opens files inside the user data directory and the project's `.stormcoder/` and `.vscode/` folders.
- Windows, navigation and `window.open` from the page are blocked; links open in the system browser.
- The agent's guardrails (`src/agent/guardrails.ts`) are enforced in code and are unchanged.

## Tests

`scripts/test-*.mjs` drive the engine through the real modules with `vscode` stubbed. `scripts/test-host.mjs` covers the compatibility layer. `test/e2e.mjs` runs the real engine and UI in Chromium against a mock OpenAI-compatible server (a chat turn, an agent run that writes a file, settings, the palette). `test/electron-smoke.mjs` launches the real Electron app, or an installed build with `MJ_PACKAGED=<path to binary>`.
