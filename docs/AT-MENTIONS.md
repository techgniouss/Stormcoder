# @ mentions: attach project files by typing their name

Typing `@` in the chat box opens a list of the project's files. Typing narrows it; Enter or Tab inserts
`@path/to/file ` into the message, and when the message is sent the file's contents go to the model with it.

## Behaviour

- **Trigger.** `@` at the start of the box or after whitespace, followed by the characters typed so far
  (`foo@bar.com` is not a mention). The list closes on Escape, on a space, or when the caret leaves the token.
- **Search.** Fuzzy over the project's relative paths: the file name outranks the folders in front of it, a prefix
  outranks a gap match, shorter paths outrank longer ones. At most 8 results. With nothing typed, the files
  changed in git come first (what people usually mean), then the rest.
- **Keys.** Up/Down move, Enter or Tab insert, Escape closes. With the list open Enter never sends.
- **Insertion.** The token is replaced by `@relative/path ` so the transcript reads naturally and the agent can
  still find the file by name if the content was not attached.
- **Sending.** The webview sends `mentions: [paths]`, only the paths whose `@path` is still in the text, so deleting
  the text removes the attachment. Only the desktop composer's messages carry mentions. A message queued during a
  run keeps its own until it is sent, and text that names files, or has an attachment, is queued rather than steered.
- **Merging.** The host reads each file and adds it to the turn's attached context, after any context already
  attached (a pasted block, the active file).

## Limits and safety

| Rule | Why |
|---|---|
| At most 8 files per message, 300 KB per file, 600 KB in total. | A mention must not blow the context window. |
| A file over its limit is not attached; the message gets a note naming it, and the `@path` stays in the text so the agent reads the part it needs. | Truncating silently would mislead. |
| Binary files (a NUL byte in the first 8 KB) are refused with a note. | They are noise to a model. |
| Paths are relative, must stay inside the project, and are checked after resolving links (`realpath`). | No `..` and no link out of the project. |
| Keys and credentials (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.jks`, `id_*` keys, `.ssh`, `.git`, `.npmrc`, `.pypirc`, `.netrc`, `credentials*`, `secrets*.json`, service-account files) and the user's `protectedPaths` are never offered or attached. | The same files the agent may not write must not be pasted into a prompt by a stray keystroke. |
| Only the desktop window can search or attach. A paired phone cannot (`mentionSearch` is desktop only, and `send` ignores `mentions` from any other origin). | The file list and contents stay on the machine. |

## Design

- `src/mentions.ts` (no `vscode` import, so unit-testable): `rankFiles`, `isSensitive`, `readMention`,
  `buildMentionContext`.
- `src/chatViewProvider.ts`: `mentionSearch` (query, requestId) answers `mentionResults`; `handleSend` merges
  `mentions` into the attached context before `resolveContext`. The file list is `listFiles` from `src/git/repo.ts`
  (the Files tab's list), cached for 10 seconds per project.
- `media/main.js`, `media/main.css`, `src/webviewHtml.ts`: the popup (`#mentionMenu`), its keys, the `mentions` field.
- `src/remote/policy.ts`: `mentionSearch` is classified desktop only.

## Tests

- `scripts/test-mentions.mjs`: ranking order, the token rule, sensitive paths, size / binary / link-escape refusals,
  limits and the merged context.
- `scripts/test-webview.mjs`: the new ids and message types match in both directions.
- `test/e2e.mjs`: type `@`, pick a file with the keyboard, send, and the mock model receives its contents.

## Later

`@folder/` (a listing), `@git:diff` and `@git:staged`, a `/files` command that opens the same list, recent files
first, and mentioning a past commit.
