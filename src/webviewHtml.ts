/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The static markup of the chat webview, lifted out of {@link ChatViewProvider.getHtml}
 * so it can be checked without an extension host.
 *
 * `media/main.js` looks every one of these elements up by id at load time and caches the
 * result in its `els` table; a typo or a deleted element yields `null`, and the failure
 * only surfaces later as an unrelated TypeError deep inside a render path.
 * `scripts/test-webview.mjs` asserts that this markup and that lookup list still agree,
 * which is only possible while both sides read from here.
 */
export const CHAT_APP_HTML = `
	<div id="app">
		<div id="tabs"></div>
		<section id="settingsPanel" class="hidden">
			<div class="settings-header panel-header">
				<h2>Settings</h2>
				<button id="closeSettings" class="panel-close" title="Close settings (Esc)"><svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>Close</button>
			</div>
<div class="area" data-area="providers">
						<div class="settings-header"><h2>Providers</h2></div>
			<p class="hint">Sign in with a subscription you already have, or paste an API key. One provider is enough to start.</p>
			<div id="providerList"></div>
			<p class="hint">Keys are stored in the OS secret store. You can also set <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>, <code>NVIDIA_API_KEY</code>, <code>OPENROUTER_API_KEY</code>, <code>MOONSHOT_API_KEY</code> or <code>DASHSCOPE_API_KEY</code>, or configure a web sign-in URL via <code>stormcoder.&lt;provider&gt;.authUrl</code>.</p>
			</div>

			<div class="area" data-area="general">
						<div class="settings-header"><h2>General</h2></div>
			<div class="general-settings">
				<div class="set-row">
					<div class="set-text">
						<span class="field-label" id="themeLabel">Theme</span>
						<p class="hint">System follows your computer, also while Stormcoder is open.</p>
					</div>
					<div class="set-control">
						<div id="themeChoice" class="choice" role="radiogroup" aria-labelledby="themeLabel">
							<button type="button" role="radio" data-theme-choice="system">System</button>
							<button type="button" role="radio" data-theme-choice="light">Light</button>
							<button type="button" role="radio" data-theme-choice="dark">Dark</button>
						</div>
					</div>
				</div>
				<div class="set-row wide">
					<div class="set-text">
						<label class="field-label" for="systemPromptInput">System prompt</label>
						<p class="hint">Sent with every conversation.</p>
					</div>
					<div class="set-control">
						<textarea id="systemPromptInput" rows="3" class="settings-textarea"
							placeholder="You are a helpful AI coding assistant…"></textarea>
					<span class="save-state" id="systemPromptState" role="status"></span></div>
				</div>
				<div class="set-row wide">
					<div class="set-text">
						<label class="field-label" for="rulesInput">Rules</label>
						<p class="hint">Always-on guidance, combined with the rule files in the project (<code>AGENTS.md</code>, <code>.stormcoder/rules.md</code>, …). The model weighs it; the hard guardrails are enforced separately.</p>
					</div>
					<div class="set-control">
						<textarea id="rulesInput" rows="3" class="settings-textarea"
							placeholder="e.g. Always write tests first. Prefer named exports."></textarea>
					<span class="save-state" id="rulesState" role="status"></span></div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="maxTokensInput">Max reply tokens</label>
						<p class="hint">The reply length asked of the model. A provider's own limit may cap it further.</p>
					</div>
					<div class="set-control"><input id="maxTokensInput" type="number" min="1" step="1" class="settings-number" /><span class="save-state" id="maxTokensState" role="status"></span></div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="maxStepsInput">Max agent steps</label>
						<p class="hint">How many model steps one Agent run may take before it stops.</p>
					</div>
					<div class="set-control"><input id="maxStepsInput" type="number" min="1" step="1" class="settings-number" /><span class="save-state" id="maxStepsState" role="status"></span></div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="maxRunMinutesInput">Max agent run time</label>
						<p class="hint">In minutes; 0 means no limit.</p>
					</div>
					<div class="set-control"><input id="maxRunMinutesInput" type="number" min="0" step="1" class="settings-number" /><span class="save-state" id="maxRunMinutesState" role="status"></span></div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="keepAwakeSelect">Sleep during a run</label>
						<p class="hint">A computer that goes to sleep stops the run.</p>
					</div>
					<div class="set-control">
						<select id="keepAwakeSelect" class="settings-select" title="Whether the computer may sleep while a chat is running">
							<option value="whileRunning">Stay awake while a chat is running</option>
							<option value="off">Let the computer sleep</option>
						</select>
					</div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="notificationsSelect">Desktop notifications</label>
						<p class="hint">Only while the window is not in front. A notification never includes commands, file names or message text.</p>
					</div>
					<div class="set-control">
						<select id="notificationsSelect" class="settings-select" title="When to show a desktop notification">
							<option value="off">Never</option>
							<option value="attention">When a run waits for me, or a long one ends</option>
							<option value="all">When a run waits for me, or any run ends</option>
						</select>
					</div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="toolCallsSelect">Tool calls in chat</label>
						<p class="hint">How finished calls are shown. One that is running or that failed always is.</p>
					</div>
					<div class="set-control">
						<select id="toolCallsSelect" class="settings-select" title="How the agent's tool calls appear">
							<option value="grouped">Fold three or more into one line</option>
							<option value="all">Show every call</option>
							<option value="hideSuccessful">Keep only calls that fail</option>
						</select>
					</div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="voiceProviderSelect">Voice input</label>
						<p class="hint">Adds a microphone button to the message box. The recording goes to the provider chosen here to be turned into text and is not kept; the text waits in the box until you press Send. Needs an API key: a subscription sign-in does not cover it.</p>
					</div>
					<div class="set-control">
						<select id="voiceProviderSelect" class="settings-select" title="Who turns your recording into text">
							<option value="off">Off</option>
							<option value="openai">OpenAI</option>
							<option value="groq">Groq</option>
							<option value="custom">Custom (Local / Self-hosted) server</option>
						</select>
					</div>
				</div>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="voiceModelSelect">Speech-to-text model</label>
					</div>
					<div class="set-control">
						<select id="voiceModelSelect" class="settings-select" title="Which model turns your recording into text"></select>
					</div>
				</div>
			</div>
			</div>

			<div class="area" data-area="permissions">
						<div class="settings-header"><h2>Agent permissions</h2></div>
			<p class="hint">Controls when Agent mode pauses for your approval. A stricter choice also counts for runs that are going on. Whatever you choose, blocked commands stay blocked, protected files cannot be written, and the file tools stay inside the project; commands can reach the rest of your computer unless the sandbox is on.</p>
			<div id="approvalList"></div>
			<div class="settings-header"><h2>Always allowed commands</h2></div>
			<p class="hint">These exact commands run without asking in this project under Default. Runs started from a phone still ask.</p>
			<div id="savedCommands"></div>
			</div>

			<div class="area" data-area="memory">
						<div class="settings-header"><h2>Memory</h2></div>
			<p class="hint">New chats start with what Stormcoder remembers: notes you keep for every project, facts saved for this project (<code>.stormcoder/memory.md</code>, git-ignored by default) and the last few runs that changed files. The agent saves facts with <code>remember</code> and searches the rest with <code>recall</code>. Changes apply to chats you start afterwards. Nothing from a project is read until you trust its folder.</p>
			<div class="general-settings">
				<label class="review-toggle"><input type="checkbox" id="enableMemory" /> Remember between chats</label>
				<label class="review-toggle" title="One extra request after each run that changed files. You approve every suggestion."><input type="checkbox" id="memoryAutoPropose" /> Suggest notes after runs (about 1-2k tokens each; you approve them)</label>
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="memoryRecentRunsInput">Recent runs</label>
						<p class="hint">How many finished runs are listed at the start of a new chat, 0 to 20.</p>
					</div>
					<div class="set-control"><input id="memoryRecentRunsInput" type="number" min="0" max="20" step="1" class="settings-number" /><span class="save-state" id="memoryRecentRunsState" role="status"></span></div>
				</div>
			</div>
			<p class="hint" id="memoryStatus"></p>
			<p class="hint" id="memoryNotice" role="status"></p>
			<div id="memorySuggestions"></div>
			<div class="settings-header"><h2 id="memoryProjectTitle">This project</h2>
				<button id="memoryClearProject" class="mini-button">Clear</button>
			</div>
			<div id="memoryProject"></div>
			<div class="settings-header"><h2>You, in every project</h2>
				<button id="memoryClearUser" class="mini-button">Clear</button>
			</div>
			<div id="memoryUser"></div>
			<div class="settings-header"><h2>Add a note</h2></div>
			<div class="general-settings">
				<div class="header-actions" id="memoryNewScope" role="group" aria-label="Where to save"></div>
				<div class="header-actions" id="memoryNewType" role="group" aria-label="Kind of note"></div>
				<div class="settings-row">
					<input id="memoryNewText" type="text" aria-label="Note" class="settings-textarea" maxlength="300" placeholder="e.g. Run the linter with npm run lint before committing." />
					<button id="memoryAddBtn" class="mini-button">Add</button>
				</div>
			</div>
			</div>

			<div class="area" data-area="skills">
						<div class="settings-header"><h2>Skills</h2>
				<button id="newSkill" class="mini-button" title="Create a new skill file in this workspace (.stormcoder/skills)">New skill</button>
			</div>
			<p class="hint">Skills are named instruction packs that steer every message while active. Activate as many as you like: they combine. A skill you create opens as a Markdown file you can edit any time.</p>
			<div id="skillList"></div>
			</div>

			<div class="area" data-area="mcp">
						<div class="settings-header"><h2>MCP servers</h2>
				<span class="header-actions">
					<button id="mcpAdd" class="mini-button" title="Register a new MCP server">Add server</button>
					<button id="mcpReconnectBtn" class="mini-button" title="Restart all MCP connections">Reconnect</button>
					<button id="mcpOpenConfig" class="mini-button" title="Open .stormcoder/mcp.json">Open config</button>
				</span>
			</div>
			<p class="hint">MCP (Model Context Protocol) servers add extra tools the agent can call (databases, browsers, APIs…). Tools appear to the agent as <code>mcp__&lt;server&gt;__&lt;tool&gt;</code>.</p>
			<div id="mcpList" class="hint">Loading…</div>
			</div>

			<div class="area" data-area="engine">
						<div class="settings-header"><h2>Agent engine</h2></div>
			<p class="hint">Who runs the agent. The <strong>built-in agent</strong> is Stormcoder's own loop, tools and Auto mode. The <strong>Claude Code engine</strong> runs the Claude Code harness for every chat, with any provider and model you pick in the model picker; a Claude model on the Anthropic API behaves and costs exactly as it does in Claude Code. The engine is chosen when Stormcoder starts, so a change applies after a restart.</p>
			<div id="engineList" role="radiogroup" aria-label="Agent engine"></div>
			<p class="hint" id="engineStatus" role="status"></p>
			<div class="header-actions">
				<button id="engineInstall" class="mini-button">Install Claude Agent SDK</button>
				<button id="engineRestart" class="mini-button hidden">Restart now</button>
			</div>
			<div class="general-settings">
				<div class="set-row">
					<div class="set-text">
						<label class="field-label" for="engineFastSelect">Fast model for the engine's background requests</label>
						<p class="hint"><strong>Automatic</strong> uses the cheapest model among the providers you have linked. The list is what they offer right now.</p>
					</div>
					<div class="set-control">
						<select id="engineFastSelect" class="settings-select" title="Model for the engine's background requests"></select>
					</div>
				</div>
			</div>
			<p class="hint">Second opinion: in <strong>Auto routing</strong>, pick a model for the <strong>Review</strong> role, for example <strong>Codex CLI</strong> (install it and run <code>codex login</code> first). With either engine it then reviews each Agent run that changed files, and <code>/review</code> goes straight to it. It reads your project but cannot change it.</p>
			<p class="hint" id="engineNotice" role="status"></p>
			</div>

			<div class="area" data-area="auto">
						<div class="settings-header"><h2>Auto routing</h2></div>
			<p class="hint">When the provider is set to <strong>Auto</strong>, each phase runs on its own model: <strong>Ask</strong> and <strong>Plan</strong> use the planning model, inline edits use the implementation model, and <strong>Agent</strong> runs the full <em>plan → implement → review</em> pipeline. Leave a role on <em>Auto-select</em> to pick the best model from the keys you've configured.</p>
			<div id="autoRoutingList"></div>
			<label class="review-toggle"><input type="checkbox" id="enableReview" /> Run a review pass after Agent runs</label>
			<label class="review-toggle" title="Splits the plan into steps and runs a sub-agent per step instead of one continuous Agent run.">
				<input type="checkbox" id="enableDecompose" /> Decompose Agent runs into per-step sub-agents</label>
			</div>

			<div class="area" data-area="remote">
						<div class="settings-header"><h2>Remote control</h2></div>
			<p class="hint">Drive Stormcoder from your phone: send messages, steer runs and answer approvals. Messages are end-to-end encrypted, so the relay only passes them along.</p>
			<div id="remotePanel"></div>
			<details class="provider-advanced">
				<summary>Which relay is used?</summary>
				<p class="hint">By default Stormcoder runs the relay on this computer and reaches your phone through Cloudflare Tunnel (installed for you if needed), so there is nothing to deploy. To use a relay you deployed to Cloudflare instead, set <code>stormcoder.remote.relayUrl</code>.</p>
			</details>
			</div>
		</section>

		<p id="settingsNotice" class="settings-notice hidden"><span id="settingsNoticeText" role="status"></span><button type="button" id="settingsNoticeClose" aria-label="Dismiss">×</button></p>

		<section id="historyPanel" class="hidden" role="dialog" aria-modal="true" aria-label="Chat history">
			<div class="settings-header panel-header">
				<h2>Chat history</h2>
				<button id="closeHistory" class="panel-close" title="Close history (Esc)"><svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>Close</button>
			</div>
			<p class="hint" id="historyHint">Closed chats are saved here. Click one to reopen it in a tab.</p>
			<input id="historySearch" type="search" placeholder="Search titles and messages" aria-label="Search saved chats" autocomplete="off" spellcheck="false" />
			<div id="historyList"></div>
		</section>

		<main id="messages" role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation"></main>

		<footer id="composer">
			<div id="slashMenu" class="slash-menu hidden" role="listbox" aria-label="Slash commands"></div>
			<div id="mentionMenu" class="slash-menu mention-menu hidden" role="listbox" aria-label="Project files"></div>
			<div id="contextPopover" class="context-popover hidden" role="dialog" aria-label="What fills the context" tabindex="-1"></div>
			<div class="composer-box">
				<div id="skillChip" class="context-chip hidden"></div>
				<div id="contextChip" class="context-chip hidden"></div>
				<div id="queueChips" class="queue-chips hidden"></div>
				<div id="imageChips" class="image-chips hidden"></div>
				<div class="composer-input-row">
					<textarea id="input" rows="1" aria-label="Message" aria-controls="slashMenu mentionMenu" placeholder="Ask anything about this project…"></textarea>
					<button id="sendButton" class="send-button" title="Send">
						<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 2l12 6-12 6 3-6-3-6z"/></svg>
					</button>
					<button id="stopButton" class="send-button hidden" title="Stop">
						<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1"/></svg>
					</button>
				</div>
				<div class="composer-bar">
					<select id="modeSelect" class="mode-pill" title="Chat mode">
						<option value="ask">Ask</option>
						<option value="plan">Plan</option>
						<option value="agent">Agent</option>
					</select>
					<select id="approvalSelect" class="approval-pill hidden" aria-label="Agent permissions" title="Agent permissions: when the agent must ask before acting">
						<option value="always">Always Ask</option>
						<option value="auto-edits">Default</option>
						<option value="yolo">Full Auto</option>
					</select>
					<span class="composer-models">
					<select id="providerSelect" title="Provider" aria-label="Provider"></select>
					<span class="model-picker">
						<select id="modelSelect" title="Model" aria-label="Model"></select>
						<button id="refreshModels" class="icon-button" title="Refresh models from provider">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.5 2.5v4h-4l1.62-1.62A4.98 4.98 0 0 0 3 8a5 5 0 0 0 9.9 1h1.02A6 6 0 1 1 11.83 4.17L13.5 2.5z"/></svg>
						</button>
					</span>
					<select id="effortSelect" class="effort-pill hidden" data-prefix="Effort" aria-label="Reasoning effort" title="Reasoning effort: how hard the model thinks in this chat"></select>
					<span id="autoSummary" class="auto-summary hidden" title="Auto routing: change it under Settings, Auto routing"></span>
					</span>
					<span class="spacer"></span>
					<span class="composer-actions">
						<button id="contextMeter" class="icon-button context-meter hidden" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="contextPopover"></button>
						<button id="attachButton" class="icon-button" title="Attach a file as context">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10.57 2.27a2.75 2.75 0 0 1 3.89 3.89l-6.72 6.72a4.25 4.25 0 0 1-6.01-6.01l6.01-6.01.71.71-6.01 6.01a3.25 3.25 0 1 0 4.6 4.6l6.72-6.72a1.75 1.75 0 1 0-2.48-2.48L4.92 9.34a.75.75 0 0 0 1.06 1.06l5.66-5.66.71.71-5.66 5.66a1.75 1.75 0 0 1-2.48-2.48l6.36-6.36z"/></svg>
						</button>
						<button id="imageButton" class="icon-button" title="Attach images (or paste a screenshot)">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 11.5l3.5-3.5 3 3 2-2 4.5 4.5"/><circle cx="11" cy="5.8" r="1.2"/></svg>
						</button>
						<button id="micButton" class="icon-button hidden" title="Dictate (click to start, click again to finish)" aria-pressed="false">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2"/></svg>
						</button>
						<button id="enhanceButton" class="icon-button" title="Enhance prompt with AI">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1l1.5 4L14 6.5 9.5 8 8 12 6.5 8 2 6.5 6.5 5 8 1zm5 9l.75 2 2 .75-2 .75L13 15.5l-.75-2-2-.75 2-.75L13 10z"/></svg>
						</button>
						<button id="historyButton" class="icon-button" title="Chat history">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 1.3a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 8 2.8zm.65 1.7v3.23l2.55 1.53-.67 1.11L7.35 8.6V4.5h1.3z"/></svg>
						</button>
						<button id="settingsButton" class="icon-button" title="Providers & settings">
							<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M9.1 1l.35 1.79c.47.16.91.4 1.31.69l1.72-.6 1.1 1.9-1.37 1.19a5.6 5.6 0 0 1 0 1.56l1.37 1.19-1.1 1.9-1.72-.6c-.4.29-.84.53-1.31.69L9.1 15H6.9l-.35-1.79a5.5 5.5 0 0 1-1.31-.69l-1.72.6-1.1-1.9 1.37-1.19a5.6 5.6 0 0 1 0-1.56L2.42 7.28l1.1-1.9 1.72.6c.4-.29.84-.53 1.31-.69L6.9 1h2.2zM8 5.5A2.5 2.5 0 1 0 8 10.5 2.5 2.5 0 0 0 8 5.5z"/></svg>
						</button>
					</span>
				</div>
				<button id="modelGone" class="model-gone hidden" type="button"></button>
			</div>
		</footer>
	</div>
`;
