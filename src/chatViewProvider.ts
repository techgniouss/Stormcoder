/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { AgentA2A, AgentMessageDelivery, AgentOptions, AgentRunner, AgentSessionInfo, RunResult } from './agent/agentRunner';
import { MEMORY_TYPES, MemoryScope, MemoryStore, appendMemory, buildPromptBlock, buildProposalPrompt, configureMemory, goalOf, memoryEnabled, parseProposals, projectStore, searchTranscripts, userStore } from './memory/projectMemory';
import { WorkLog } from './agent/workLog';
import { streamBudgeted } from './agent/budgetedStream';
import { behindLink, describeRestore, FileWrite, realFile, RunCheckpoint, undoneForModel } from './agent/checkpoint';
import { UndoStore } from './agent/undoStore';
import { CommandTracker } from './agent/workspaceSnapshot';
import { CACHED_COMPACT_TRIGGER, COMPACT_MARKER, COMPACT_TRIGGER, SUMMARY_MAX_TOKENS, canCompact, compactMessages, compactionThreshold, hasTurnsToCompact, shouldCompact } from './agent/compaction';
import { ATTACHED_SHARE, contextTurn, estimateMessagesTokens, estimateTokens, needsCompactPrompt, unfittableRequest, withSystemPrompt } from './agent/context';
import { compactionWindowFor, contextWindowFor, outputFloorFor, replyHeadroom, requestBudgets, summaryThinkingRoom } from './agent/contextWindow';
import { inEstimate, tokenRatio } from './agent/tokenRatio';
import { ContextUsage, contextUsage, describeContextUsage, RequestParts } from './agent/contextUsage';
import { APPROVAL_POLICIES, ApprovalPolicy, DEFAULT_PROTECTED_PATHS, LiveApproval, checkPath, Guardrails, loadGuardrails, parseApprovalPolicy, resolveWorkspacePath, RunOrigin } from './agent/guardrails';
import { ApprovalRequest, ApprovalResult, ToolApprover, UserQuestion, renameCommandOwner, renderDiff, stopBackgroundCommands, stopOwnerCommands } from './agent/tools';
import { lineStat, previewText } from './agent/diffStat';
import { AutoOrchestrator, describePinnedModelError, fallbackNote, isModelError, nextCandidate, reviewSystem } from './auto/orchestrator';
import { EngineHost, buildTranscriptSeed, parseTarget, readEngineSetting, seedBudget } from './engine/engineHost';
import type { EngineCallbacks } from './engine/claudeEngine';
import { reportUsage, USAGE_FILE, UsageLog, usageReport } from './usage/usageLog';
import { MAX_AUDIO_BYTES, defaultVoiceModel, transcribe, voiceProvider } from './voice/transcribe';
import { AUTO_ROLES, AutoRole, RoleAssignment, RoleRouter } from './auto/router';
import { WebAuthManager } from './auth';
import { githubAccountLabel, tokenEmailLabel } from './accountLabels';
import { importKiroCredential, signInWithDeviceFlow } from './deviceSignIn';
import * as path from 'path';
import { McpManager } from './mcp/manager';
import { activeSkillsPrompt, selectEngineSkills, writeSkillsPlugin } from './engine/engineSkills';
import { supportsNativeSignIn } from './oauth';
import { todosToResume } from './persona/todos';
import { buildEnvContext } from './persona/envContext';
import { modeDoctrine, personaBase } from './persona/prompts';
import { smallTalkKind } from './persona/smallTalk';
import { ThinkingStreamParser, formatThinking, stripHistoryThinking, stripThinking } from './persona/thinking';
import { CopilotProvider } from './providers/copilot';
import { GrokProvider } from './providers/grok';
import { rateLimitStatus } from './providers/rateLimits';
import { ProviderRegistry } from './providers/registry';
import { withProviderResilience } from './providers/resilience';
import { missingModel, replacementFor } from './providers/defaultModel';
import { EFFORT_LABELS, isEffort, parseEffort } from './providers/effort';
import { ModelCatalog } from './providers/modelCatalog';
import { ChatImage, ChatMessage, ChatProvider, ModelEntry, ProviderError, ReasoningEffort, entrySupportsTools, entrySupportsVision, isAbortError, streamChatWithContinuation } from './providers/types';
import { defaultChromeProfilePath } from './providers/webCookie/chromeCookies';
import { AttachImageChunk, UploadAssembler, readPickedImages, sanitizeInlineImages } from './remote/attachments';
import { buildMentionContext, fitAttachment, isSensitive, mentionable, rankFiles, sensitiveTest } from './mentions';
import { DiffSection, addWorktree, mentionFiles, changedFileDiffs, changedSections, removeWorktree, renderSections, workingTreeSections, worktreeBranchName, worktreeDirty } from './git/repo';
import { projectFolders } from './projectFolders';
import { pageIdsIn, prunePages } from './pages/prune';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { QueueDrainGate } from './session/queueDrain';
import { appendRules, COMPACT_RULES_CHARS, RulesProvider, rulesLimit } from './rules';
import { dayOf } from './usage/usageLog';

/** What the compact system prompt may carry of project memory (about 400 tokens). */
const COMPACT_MEMORY_CHARS = 1_600;
import { MessageSink, SessionBus } from './session/bus';
import { ChatFiles } from './session/chatFiles';
import { adoptLegacyState, LegacyPersistedState, loadState, PERSISTENCE_KEY, restoredMessages, restoredSessions } from './session/persistence';
import { PromptRegistry } from './session/prompts';
import { REVIEW_PROMPT, runSlash, SLASH_COMMANDS, SlashEffects, SlashResult, startsRun } from './session/slash';
import { newTurnId, SessionStore } from './session/store';
import { ReplayTarget, ToolReplay } from './session/toolReplay';
import { ChangedFile, HistoryEntry, SessionDeps, SessionMemento, SessionState, SessionSummary, SessionTodo, TranscriptEntry } from './session/types';
import { offeredSkills, skillList, skillText } from './agent/skillTool';
import { Skill, SkillRegistry } from './skills';
import { CHAT_APP_HTML } from './webviewHtml';

/**
 * The chat modes. 'ask' (read-only Q&A over the open editors), 'plan' (plan the requirement,
 * no changes) and 'agent' (full tool loop) are user-selectable; 'edit' survives only as the
 * internal mode behind the inline Fix/Doc/Optimize/Edit code actions.
 */
type ChatMode = 'ask' | 'plan' | 'edit' | 'agent';
export type InlineKind = 'explain' | 'fix' | 'doc' | 'optimize' | 'tests' | 'edit';

/** Sentinel provider id selecting the role-routed "Auto" pipeline instead of one provider. */
const AUTO_PROVIDER = '__auto__';

/** `changesRequest`: the most files listed, and the longest any one file's diff may be. */
const CHANGES_MAX_FILES = 30;
const CHANGES_FILE_CHARS = 6_000;

/** Workspace-state key for the engine session id of each chat (see `engineSessions`). */
const ENGINE_SESSIONS_KEY = 'stormcoder.engineSessions';

/** The longest a git snapshot for a review may take; past it the review is skipped rather than holding up the turn. */
const GIT_SNAPSHOT_MS = 15_000;

/** What {@link snapshotTree} found. */
type TreeSnapshot = { readonly sections: DiffSection[] } | { readonly sections?: undefined; readonly why: 'timeout' | 'not-a-repository' };

/**
 * The working tree as per-file sections, within a deadline that also stops the git processes. A
 * repository too large to read in time, and a folder that is not a repository, are told apart so the
 * user can be given the true reason a review did not run.
 */
async function snapshotTree(folder: string): Promise<TreeSnapshot> {
	const started = Date.now();
	try {
		return { sections: await workingTreeSections(folder, { maxChars: 60_000, maxNewFiles: 20, maxNewFileBytes: 20_000, timeoutMs: GIT_SNAPSHOT_MS }) };
	} catch {
		return { why: Date.now() - started >= GIT_SNAPSHOT_MS - 500 ? 'timeout' : 'not-a-repository' };
	}
}

/** The most chats whose engine session id is remembered; older ones fall out. */
const MAX_ENGINE_SESSIONS = 500;

/** Reads the stored engine session ids, ignoring anything that is not a string-to-string record. */
function loadEngineSessions(raw: unknown): Map<string, string> {
	const sessions = new Map<string, string>();
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		for (const [chat, id] of Object.entries(raw)) {
			if (typeof id === 'string' && id) {
				sessions.set(chat, id);
			}
		}
	}
	return sessions;
}
/**
 * Default agent step budget. Sized for real work — "find the bugs in this extension and
 * fix them" is dozens of reads, edits, builds and re-checks — rather than a quick Q&A.
 * The budget exists only as a runaway backstop; stopping a task that is still making
 * progress is the failure mode users actually hit, so it is set well above real tasks.
 */
const DEFAULT_MAX_STEPS = 100;

/**
 * Default wall-clock ceiling for one agent run, in minutes. Used when the setting is
 * missing or nonsensical; an explicit 0 disables the ceiling and is honored.
 */
const DEFAULT_MAX_RUN_MINUTES = 30;

/**
 * Prompt budget for activated skills, in characters: at most this much from any one skill,
 * and at most this much from all of them together. ~6k tokens total — enough for a couple
 * of substantial instruction packs, and small enough that activating skills does not
 * quietly double the cost of every step of every agent run.
 */
const MAX_SKILL_CHARS = 16_000;
const MAX_ALL_SKILLS_CHARS = 24_000;
/** About what the built-in tool definitions take of a request, for deciding how much of earlier runs fits beside them. */
const TOOL_DEFINITION_TOKENS = 3_000;
/** Said once results of earlier messages are in a request: they show files as they were then. */
const OLD_RESULTS_NOTE = 'Tool results further up come from earlier messages. Files may have changed since: read one again before you rely on its exact text.';
/** Below this an allowance buys only a fragment of a skill, which is worse than omitting it. */
const MIN_SKILL_CHARS = 2_000;

/**
 * Step budget for the Ask/Plan read-only tool loop. Lower than Agent mode (it only reads),
 * but high enough to survey a codebase — the old cap of 8 ended investigations mid-search.
 */
const MAX_READ_ONLY_STEPS = 30;

/**
 * Minimum time between proactive rate-limit notices for the same (provider, model) pair. A
 * long agent run can succeed dozens of times while sitting at `'near'`/`'critical'` — this is
 * what keeps that from repeating the same notice on every step. See
 * {@link ChatViewProvider.rateLimitNoticeAt}.
 */
const RATE_LIMIT_NOTICE_COOLDOWN_MS = 5 * 60_000;

/** Runs per tab whose file changes `/undo` can still take back, newest last. */
const MAX_CHECKPOINTS_PER_SESSION = 10;
/** Where the commands allowed for good are kept, in the project's own part of the app's data. */
const SAVED_COMMANDS_KEY = 'stormcoder.savedCommands';
const MAX_SAVED_COMMANDS = 200;
/** How soon after a change the undo list is written, so a burst of edits is one write. */
const UNDO_SAVE_DELAY_MS = 500;
/** When, after the first use, old undo data is tidied away. */
const UNDO_PRUNE_DELAY_MS = 30_000;

/** A unique id for one send, used to fence out messages from a superseded run. */
/** The id a client gave a turn it already shows, if it is one we would mint ourselves. */
function turnIdOf(message: WebviewToHost): string | undefined {
	return typeof message.turnId === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(message.turnId) ? message.turnId : undefined;
}

function newRunId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** True for an abort raised by {@link AbortController}, which is never an error to report. */
// Re-exported from the provider layer so the host and the agent loop agree on what a
// cancellation looks like; a narrower local copy meant Stop could surface as an error.

const INLINE_KINDS: InlineKind[] = ['explain', 'fix', 'doc', 'optimize', 'tests', 'edit'];

/** {@link MessageSink} ids for the two in-process surfaces every chat host has. */
const WEBVIEW_SINK_ID = 'webview';
const SETTINGS_SINK_ID = 'settings';
/** {@link MessageSink} id for the diagnostic `stormcoder.remote.loopback` sink. */
const LOOPBACK_SINK_ID = 'loopback';

/** Most messages a paired device may page back in one `fetchTranscript`. */
const MAX_TRANSCRIPT_PAGE = 100;

/** Paths a run started from a paired phone may not write: instructions and process config that outlive the run. */
const REMOTE_PROTECTED_PATHS = /(^|\/)(\.stormcoder|\.openvs)\/(skills(\/|$)|mcp\.json$)|(^|\/)(\.vscode\/mcp|\.mcp)\.json$/i;

/**
 * Message `type`s that must never reach a `wantsChat: false` sink (the detached Settings tab
 * today; a later phase's non-chat remote sinks too). Mirrors `CHAT_ONLY_MESSAGES` at
 * `media/main.js:2427` — that copy still filters client-side as a second line of defense, but
 * `SessionBus.post` is what actually enforces it now, per the "remote control" plan's "Multi-
 * sink egress" section ("CHAT_ONLY filtering moves host-side"). `SessionBus` itself has to stay
 * `vscode`-free and so cannot read `media/main.js`, which is why this copy lives here instead.
 * `'remote'` is deliberately absent, as in `media/main.js`: connection status, pairing replies and
 * the device list are the Remote control panel's data, and that panel lives in the Settings tab.
 */
const CHAT_ONLY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
	'token', 'agentStepStart', 'agentStepEnd', 'toolStart', 'toolEnd',
	'done', 'newChat', 'inline', 'autoPhase', 'autoSummary', 'editProposal', 'compacted', 'steerable', 'steerRejected', 'turnRejected',
	'historyResults', 'approvalRequest', 'askRequest', 'promptCancel',
	'sessions', 'transcript', 'runStart', 'userTurn', 'commands',
]);

/**
 * Default for `stormcoder.remote.promptEscalationSeconds`: how long an approval/question
 * prompt waits for a chat-capable sink to (re)appear before falling back to a native VS Code
 * dialog. Only matters once every chat surface has disconnected while a prompt is pending —
 * see {@link ChatViewProvider.armEscalationFor}.
 */
const DEFAULT_PROMPT_ESCALATION_SECONDS = 30;

/**
 * `attachActive`'s content cap (Phase 6c), per the plan's "Attachments need their own channel"
 * note — the local `context` message (`handleAttachContext`) has no such cap, since it stays
 * within one VS Code process; `attachActive`'s reply crosses the relay to a remote client, so
 * it is bounded the same way `RemoteSink`'s own redaction bounds other large fields.
 */
const ATTACH_ACTIVE_MAX_CHARS = 24 * 1024;
const ENHANCE_SYSTEM = 'You are a prompt engineer. Rewrite the user\'s message into a clear, specific, self-contained prompt for an AI coding assistant. Preserve intent and concrete details; add structure and obvious missing specifics, but do not invent requirements. Return ONLY the improved prompt — no preamble, code fences, or commentary.';

/** Stored Edit-mode proposals kept for the Apply button; see `ChatViewProvider.editProposals`. */
const MAX_EDIT_PROPOSALS = 20;

/** What an Edit-mode request rewrites, snapshotted when the request is sent. */
interface EditTarget {
	readonly uri: vscode.Uri;
	/** The selection an inline action rewrites; absent for a whole-file edit. */
	readonly range?: vscode.Range;
	/** The document version at send time. */
	readonly version: number;
	/** The text of `range` (or of the whole file) at send time. */
	readonly original: string;
}

interface AttachedContext {
	readonly label: string;
	readonly content: string;
}

interface WebviewToHost {
	type: string;
	/** `mentionSearch`: what follows the `@`, and which request this answers. */
	mentionQuery?: string;
	mentionRequest?: number;
	/** `fileRefs`: file names found in an answer. `openFile`: one of them, the line, and where to open it. */
	paths?: string[];
	path?: string;
	line?: number;
	where?: string;
	/** `send`: project files named with `@`, read into the turn's attached context by the host. */
	mentions?: string[];
	provider?: string;
	model?: string;
	mode?: ChatMode;
	messages?: ChatMessage[];
	context?: AttachedContext;
	key?: string;
	/** Backup API keys for `saveExtraKeys` — one entry per non-blank textarea line. */
	keys?: string[];
	accountId?: string;
	authMethod?: 'browser' | 'code';
	url?: string;
	content?: string;
	role?: string;
	reviewEnabled?: boolean;
	/** `setEngine` only: which agent engine to use. */
	engine?: string;
	/** `setPreference` only: the new value of the setting named by `key`. */
	choice?: string;
	memoryEnabled?: boolean;
	memoryRecentRuns?: number;
	memoryAutoPropose?: boolean;
	/** The Memory panel's requests: which store, which line (by its exact text), and what to change. */
	memoryScope?: string;
	memoryRaw?: string;
	memoryType?: string;
	memoryText?: string;
	memoryPinned?: boolean;
	suggestionId?: string;
	suggestionAccept?: boolean;
	inline?: boolean;
	/** `applyEdit` only: which stored proposal to apply (see `ChatViewProvider.editProposals`). */
	proposalId?: string;
	/** `send` only: the turn was written by an editor action and embeds selected code — see `TranscriptEntry.fromEditor`. */
	fromEditor?: boolean;
	/** `send` only: a client draining its tab's queue after `done` — see `session/queueDrain.ts`. */
	fromQueue?: boolean;
	/** The new checked state for a boolean settings-panel toggle, . */
	value?: boolean;
	/**
	 * The inline-action kind for `slashInline` (e.g. `'explain'`). For `slash` this instead
	 * carries the *whole* composer line verbatim (e.g. `'/ask hello'`) — `runSlash` (see
	 * `handleSlashCommand`) parses it the same way `main.js`'s old client-side `handleSlash`
	 * did, just host-side now.
	 */
	command?: string;
	text?: string;
	/** Attachments on a `send`'s new user turn — see `handleSend`'s append of it below. */
	images?: ChatImage[];
	approval?: string;
	/** `savedCommands` only: the entry to take off the list. */
	forget?: { command?: unknown; dir?: unknown };
	/** `setEffort` only: a level, or `auto` for the model's own default. */
	effort?: string;
	maxTokens?: number;
	maxSteps?: number;
	maxRunMinutes?: number;
	decompose?: boolean;
	/** Which chat tab this message belongs to; enables parallel conversations. */
	sessionId?: string;
	/** Identifies one run within a tab, so a superseded run's messages can be ignored. */
	runId?: string;
	/** Correlates a `promptResponse` with the approval/question the host is waiting on. */
	promptId?: string;
	/** The user's reply to that prompt (shape depends on the prompt type). */
	response?: Record<string, unknown>;
	/** Which archived conversation `restoreSession` should reopen as a live tab. */
	historyId?: string;
	/** The replacement queue for `setQueue` — a wholesale set, not an incremental push. */
	queue?: string[];
	/** `send`, `steer`: the id the client gave the turn it already shows, kept as the turn's id here. */
	turnId?: string;
	/**
	 * `send` only, desktop only: the id of an earlier user prompt this turn replaces ("Edit and
	 * resend", Retry). The chat is cut back to just before it first.
	 */
	editTurnId?: string;
	/** With `editTurnId`: what was attached to that prompt stays attached to its new wording. */
	keepAttachments?: boolean;
	/** `renameHistory`, `pinHistory`, `searchHistory`. */
	title?: string;
	pinned?: boolean;
	query?: string;
	/** `createSession` only: `false` opens the chat without making it the host's active one (a phone opening its own chat). */
	activate?: boolean;
	/** `createSession` only, desktop only: start the chat in its own git worktree. */
	worktree?: boolean;
	/** `setRemoteEnabled` only: the Settings switch's new position. */
	enabled?: boolean;
	/** `listModels` only: bypass the cached catalog and fetch again (the ⟳ button). */
	refresh?: boolean;
	/** Pagination for `fetchTranscript`: `before` is the transcript index to page strictly before; `count` how many entries to return (defaults to `DEFAULT_PAGE_COUNT` when absent/invalid). */
	before?: number;
	count?: number;
	/** The webview's legacy `vscode.getState()` payload, carried by a one-shot `adopt`. */
	state?: LegacyPersistedState;
	/** One `attachImage` upload's id, shared across every chunk of that upload. */
	uploadId?: string;
	/** This chunk's position within its `attachImage` upload; chunks may arrive out of order. */
	index?: number;
	/** The total chunk count for this `attachImage` upload. */
	total?: number;
	/** One base64-text slice of an `attachImage` upload's encoded image. */
	chunk?: string;
	/**
	 * The image's MIME type, carried on at least one `attachImage` chunk (in practice chunk 0).
	 * On `transcribe`, the recording's type as the browser's recorder reported it.
	 */
	mimeType?: string;
	/** `transcribe` only, desktop only: one recording from the composer's microphone, base64. */
	audio?: string;
	/** The device `revokeDevice` targets — see `src/remote/policy.ts`'s `REMOTE_DENIED` entry for why a remote client may never send this itself. */
	deviceId?: string;
}

/**
 * The result of a successful `requestPairing` round trip. Shape mirrors
 * `src/remote/pairing.ts`'s `PairingResult`, redeclared here rather than imported so this file
 * keeps no dependency on `src/remote/` — see {@link ChatViewProvider.pairingHandler}.
 */
interface PairingHandlerResult {
	readonly code: string;
	readonly expiresAt: number;
	readonly url: string;
	readonly hint?: string;
}

/**
 * One paired device, as `RemoteService.fetchDevices` reports it. Shape mirrors
 * `src/remote/devices.ts`'s `DeviceInfo`, redeclared here rather than imported for the same
 * reason as {@link PairingHandlerResult} above.
 */
interface DeviceInfo {
	readonly id: string;
	readonly name: string;
	readonly createdAt: number;
	readonly lastSeenAt: number | null;
	readonly revokedAt: number | null;
}

/**
 * The desktop-only device-management seam `RemoteService` implements — listing devices (an
 * HTTP round trip to the relay) and revoking one (fire-and-forget over the socket, see
 * `src/remote/pairing.ts`'s `revokeDevice`). Injected the same way as {@link PairingHandlerResult}'s
 * `pairingHandler` above, for the same reason: this file stays free of a `src/remote/` dependency.
 */
interface DevicesHandler {
	list(): Promise<DeviceInfo[]>;
	/** Resolves once the relay has confirmed the revoke (true) or {@link revokeDevice}'s own timeout elapses (false); rejects when not connected. See that function's doc. */
	revoke(deviceId: string): Promise<boolean>;
}

/** How a send differs from one typed into the composer; see `ChatViewProvider.sendFollowUp`. */
interface SendOptions {
	/** No client shows this turn yet (it was typed as a slash command), so every one is told of it. */
	readonly unechoed?: boolean;
	/** The mode is for this message only: the chat keeps the one it is in. */
	readonly once?: boolean;
}

/** Longest a chat whose run is going may be behind on disk. */
const SAVE_INTERVAL_MS = 2_000;
/** Longest a `/compact` may take before it is given up. */
const COMPACT_TIMEOUT_MS = 3 * 60_000;
/** Longest text kept with a turn as its attachment. */
const MAX_ATTACHMENT_CHARS = 400_000;
/** How many of the newest closed chats `recall` and the History search read. */
const HISTORY_READ_LIMIT = 200;
const MAX_CHAT_TITLE = 120;

/** `history` with the images of earlier turns replaced by a note, for a model that cannot see them: one screenshot used to make every later message to a text-only model fail. */
function withoutOldImages(history: ChatMessage[], canSee: boolean): ChatMessage[] {
	return canSee ? history : history.map((m, i) => m.images?.length && i < history.length - 1
		? { ...m, images: undefined, content: `${m.content}\n\n[${m.images.length === 1 ? 'An image was' : `${m.images.length} images were`} attached here. This model cannot view images.]`.trim() }
		: m);
}

/**
 * What `RemoteService` adds to a connection status: whether a phone can reach a relay hosted on
 * this computer (`tunnel`), whether its address changes at the next start, and why it is not working.
 */
interface RemoteStatusDetail {
	readonly tunnel?: 'starting' | 'up' | 'down';
	readonly temporaryAddress?: boolean;
	readonly reason?: string;
}

/** A function that posts to the webview with a session id pre-bound. */
type SessionPost = (message: Record<string, unknown> & { type: string }) => void;

const CHAT_MODE_VALUES: readonly string[] = ['ask', 'plan', 'edit', 'agent'];

/** What a chat says when its worktree folder no longer exists. No path in it: this goes to every client, a paired phone included. */
function worktreeGone(branch: string): string {
	return `This chat's worktree folder is gone. What was committed there is on branch ${branch}. Start a new chat to go on.`;
}

/** A chat mode from a message field that crossed a transport boundary: anything else falls back. */
function asChatMode(value: unknown, fallback: ChatMode = 'ask'): ChatMode {
	return typeof value === 'string' && CHAT_MODE_VALUES.includes(value) ? value as ChatMode : fallback;
}

/** The valid values of `stormcoder.guardrails.approval`, mirrored in the webview picker. */
const APPROVAL_LEVELS: readonly string[] = APPROVAL_POLICIES;

/**
 * Backs the AI Chat webview view. Renders the UI and drives the three modes
 * (Ask / Plan / Agent), provider configuration, model listing, and context.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'stormcoder.view';

	private view?: vscode.WebviewView;
	/**
	 * Every surface this host can post a message to (Phase 3 of "remote control"): the sidebar
	 * webview and the detached Settings tab today, a hidden loopback sink when
	 * `stormcoder.remote.loopback` is on, a real remote sink in a later phase. `post()` (below)
	 * delegates here instead of hardcoding its destinations.
	 */
	private readonly bus = new SessionBus();
	/** Approval/question round-trips currently awaiting a reply, from any sink. */
	private readonly promptRegistry = new PromptRegistry();
	/**
	 * Escalation timers for prompts left waiting after the last chat-capable sink disconnected
	 * (or that were registered while none was connected at all), keyed by prompt id. See
	 * {@link armEscalationFor}.
	 */
	private readonly pendingEscalations = new Map<string, ReturnType<typeof setTimeout>>();
	/** The detached Settings editor tab, when open (see {@link openSettingsWindow}). */
	private settingsPanel?: vscode.WebviewPanel;
	/** One in-flight request per chat tab, so parallel conversations don't cancel each other. */
	private readonly activeRequests = new Map<string, AbortController>();
	/** Admits one queue drain per finished run — see {@link QueueDrainGate}. */
	private readonly queueDrains = new QueueDrainGate();

	/** When each chat's current run began, for "Worked for 2m 14s". */
	private readonly runBegan = new Map<string, number>();
	/**
	 * Steering messages typed while an agent run is in flight, per chat tab.
	 *
	 * Each carries the run it was typed into. A tab's queue outlives any single run — a
	 * message posted as one run ends arrives after the next has started — so delivering
	 * the whole queue to whoever drains it next handed the user's correction to the wrong
	 * task. An empty `runId` comes from a webview that predates the stamp and is accepted
	 * by whichever run drains it, which is the old behaviour. `origin` is the client that typed
	 * it, for handing it back; another chat's agent has none.
	 */
	private readonly steerQueues = new Map<string, Array<{ runId: string; text: string; turnId?: string; origin?: string }>>();

	/**
	 * The runs that will actually drain {@link steerQueues}, by tab.
	 *
	 * Steering only reaches a live agent loop. A run without one — Ask, Plan, an inline
	 * edit, or an Auto greeting answered with a single reply — leaves anything typed into
	 * it sitting in the queue until the next run deletes it, so the message rendered as
	 * delivered and then vanished.
	 *
	 * Absence means "not steerable". That direction matters: a path that never declares
	 * itself gets the safe answer, so the next kind of run someone adds cannot reintroduce
	 * the silent drop by forgetting about this. Declared at the head of the send, before
	 * the prompt is assembled, because a correction typed during those seconds belongs to
	 * the loop that is about to start and is drained when it does.
	 */
	private readonly steerableRuns = new Map<string, string>();

	/**
	 * Whether the run in flight in each tab was started by the local desktop webview. A steer
	 * from a remote client is accepted only for a run that is itself remote, so a phone cannot
	 * inject text into a run that is executing under the local (no approval floor) origin.
	 */
	private readonly runOriginLocal = new Map<string, { runId: string; local: boolean }>();

	/**
	 * Last time a proactive rate-limit notice (see {@link maybeNoticeRateLimit}) was shown for
	 * a `${providerId}:${model}` pair, epoch ms. Session-scoped and in-memory, same convention
	 * as {@link RateLimitTracker}/`CooldownTracker`/`KeyRotator` — a stale entry costs at most
	 * one skipped or one extra notice, since the next successful request re-derives the truth.
	 * Throttled purely by elapsed time ({@link RATE_LIMIT_NOTICE_COOLDOWN_MS}) rather than by
	 * "notify again only after dropping back to `'ok'`": a run that sits at `'critical'` for
	 * an hour genuinely deserves more than one reminder, and a pure time cooldown needs no
	 * extra state to track the last-seen status per pair.
	 */
	private readonly rateLimitNoticeAt = new Map<string, number>();

	/**
	 * `${providerId}:${model}` pairs already told they run on the compact prompt (see
	 * {@link noticeCompactPrompt}). Once per pair for the life of the view: the switch is a
	 * property of the model's budget, so it recurs on every send and is only news once.
	 */
	private readonly compactNoticed = new Set<string>();

	/**
	 * Per tab, the file changes of its recent runs, so `/undo` can take the latest back (see
	 * {@link RunCheckpoint}). Read through {@link checkpointsOf}: a chat opened again brings its
	 * list back from {@link undoStore}.
	 */
	private readonly checkpoints = new Map<string, RunRecord[]>();

	/** Each chat's approval policy as its latest run reads it. */
	private readonly liveApprovals = new Map<string, LiveApproval>();

	/** Per chat, the private files the user let the agent read (see `ApprovalRequest.once`). */
	private readonly allowedReads = new Map<string, Set<string>>();

	/** Undos the Claude Code engine has not been told about: it keeps its own copy of the conversation. */
	private readonly undoNotes = new Map<string, string>();

	/** Keeps what `/undo` needs on disk, so it survives a restart. Created on first use. */
	private undoStore?: UndoStore;

	/** Chats whose undo list changed and is about to be written. */
	private readonly undoTimers = new Map<string, NodeJS.Timeout>();

	/** Per run, why some of what its commands changed cannot be undone, for the notice at its end. */
	private readonly undoGaps = new Map<string, { readonly why: Set<string>; seen: boolean }>();

	/** Watches the folder around commands, so `/undo` covers what they changed. Created on first use. */
	private commandTracker?: CommandTracker;

	/** The files chats wrote lately, so one chat's edit is never put down to another chat's command. */
	private readonly recentWrites: { sessionId: string; file: string; at: number }[] = [];

	/**
	 * Remote-control connection status, as last reported by `RemoteService` via
	 * {@link setRemoteStatus}. `postRemote()` broadcasts from this rather than from a
	 * hardcoded stub — see that method's own doc for why this used to be a placeholder.
	 * `idleDisabled` (Phase 7c) is set only when the connection was auto-disconnected by
	 * `stormcoder.remote.idleDisableHours`, so the status indicator can say why.
	 */
	private remoteStatus: { enabled: boolean; connected: boolean; idleDisabled?: boolean } & RemoteStatusDetail = { enabled: false, connected: false };

	/**
	 * Requests a fresh pairing code from `RemoteService`, when remote control is running.
	 * Injected rather than importing `RemoteService` directly — see the "Remote control
	 * (Phase 5)" seam below for why this file does not depend on `src/remote/`.
	 */
	private pairingHandler?: () => Promise<PairingHandlerResult>;

	/**
	 * Lists/revokes paired devices via `RemoteService`, when remote control is running — the
	 * `listDevices`/`revokeDevice` messages' handler, injected the same way as
	 * {@link pairingHandler}.
	 */
	private devicesHandler?: DevicesHandler;

	/**
	 * Notified on every message from the desktop webview sink specifically (never a remote or
	 * Settings sink) — `RemoteService`'s Phase 7c `idleDisableHours` sweep uses this as its
	 * "the desktop user is present" signal. See {@link dispatchMessage}'s call site for why this
	 * origin check, not remote traffic, is the right one.
	 */
	private localActivityHandler?: () => void;

	/**
	 * Reassembles `attachImage`'s chunked uploads (Phase 6c). One instance for the provider's
	 * lifetime, shared across every session and every connected sink, so its per-session byte
	 * ceiling actually bounds a session's cumulative usage rather than resetting per upload —
	 * see {@link UploadAssembler}'s own doc.
	 */
	private readonly uploadAssembler = new UploadAssembler();

	/** Whether the "Attach image" dialog is open (see {@link handlePickImages}). */
	private pickingImages = false;

	/**
	 * Records whether this run can be steered and tells the tab, which until now assumed it
	 * could — the composer offers live steering off that assumption.
	 */
	private declareSteerable(sessionId: string, runId: string, steerable: boolean, post: SessionPost): void {
		if (steerable) {
			this.steerableRuns.set(sessionId, runId);
		} else if (this.steerableRuns.get(sessionId) === runId) {
			this.steerableRuns.delete(sessionId);
		}
		post({ type: 'steerable', steerable });
	}

	/**
	 * Discards steering left over from earlier runs in this tab, keeping what was typed
	 * into `runId` itself.
	 *
	 * A loop used to clear the whole queue as it started, which also threw away anything
	 * typed in the seconds between the send and the first request — assembling the prompt
	 * reads rules files, probes the environment and may compact, so that window is real.
	 * Those messages were meant for exactly this run.
	 */
	private dropForeignSteering(sessionId: string, runId: string): void {
		const queued = this.steerQueues.get(sessionId);
		if (!queued?.length) {
			return;
		}
		const mine = queued.filter(entry => !entry.runId || entry.runId === runId);
		if (mine.length) {
			this.steerQueues.set(sessionId, mine);
		} else {
			this.steerQueues.delete(sessionId);
		}
	}

	/** Forgets a finished run's steerability, unless a later run has already claimed the tab. */
	private clearSteerable(sessionId: string, runId: string): void {
		if (this.runOriginLocal.get(sessionId)?.runId === runId) {
			this.runOriginLocal.delete(sessionId);
		}
		if (this.steerableRuns.get(sessionId) === runId) {
			this.steerableRuns.delete(sessionId);
		}
	}

	/**
	 * Hands back steering this run accepted but never read — typed into its final step, or
	 * into a run that was stopped or failed before the loop drained again.
	 *
	 * The queue is deleted with the run, so without this those corrections disappear as
	 * completely as the ones the rejection path exists to catch; the difference is only
	 * where they were lost. Returned, the tab sends them as an ordinary follow-up, which is
	 * what already happens to anything else typed while a run was in flight.
	 */
	private bounceUndelivered(sessionId: string, runId: string): void {
		for (const entry of this.steerQueues.get(sessionId) ?? []) {
			// Without a turn id it came from another chat's agent: it is an ordinary turn of this
			// chat already, and the next run reads it there.
			if (entry.turnId && (!entry.runId || entry.runId === runId)) {
				// The client sends it again as a follow-up, which makes it a turn of its own.
				this.sessionStore.removeTurn(sessionId, entry.turnId);
				// To whoever typed it: broadcast, every client would send it, and the desktop would send a
				// phone's words without the phone's approval floor.
				this.bus.postTo(entry.origin ?? WEBVIEW_SINK_ID, { type: 'steerRejected', sessionId, runId, text: entry.text, turnId: entry.turnId });
				if (entry.origin && entry.origin !== WEBVIEW_SINK_ID) {
					this.bus.postTo(WEBVIEW_SINK_ID, { type: 'turnRejected', sessionId, runId: '', turnId: entry.turnId, text: '', editTurnId: '', restore: false });
				}
			}
		}
	}

	/**
	 * Drains the steering messages belonging to `runId`, discarding any left behind by a
	 * run that has already ended. Returned as plain text for the agent loop.
	 */
	private drainSteering(sessionId: string, runId: string): string[] {
		const queued = this.steerQueues.get(sessionId);
		if (!queued?.length) {
			return [];
		}
		this.steerQueues.delete(sessionId);
		return queued.filter(entry => !entry.runId || entry.runId === runId).map(entry => entry.text);
	}
	/**
	 * The target an inline editor action (Fix/Doc/Optimize/Edit) captured, handed to the one
	 * `send` it triggers — and only to a send marked `inline`, so another tab's send arriving
	 * first cannot take it. See {@link takeEditTarget}.
	 */
	private pendingInlineTarget?: EditTarget;
	/**
	 * Edits Edit mode proposed, by id, each with the target snapshotted when its request was
	 * sent. The Apply button names an id; the host applies its own stored copy to that file.
	 */
	private readonly editProposals = new Map<string, { target: EditTarget; content: string }>();
	private readonly router: RoleRouter;
	private readonly rules = new RulesProvider();
	/** What the agent did in earlier messages of each chat, call by call; see {@link ToolReplay}. */
	private readonly toolReplay = new ToolReplay();
	private readonly skills: SkillRegistry;
	private static readonly ACTIVE_SKILL_KEY = 'stormcoder.activeSkill';
	/** Where builds up to 1.4.6 kept a second copy of History; read once, when its chats are moved to files. */
	private static readonly HISTORY_KEY = 'stormcoder.chatHistory';
	/**
	 * Shared brevity directive appended to the chat modes so replies stay dense — this both
	 * improves readability and trims response tokens (fewer tokens re-sent as history).
	 */
	private static readonly CONCISE = 'Be concise: lead with the answer, skip preamble and filler, and do not restate the question. Prefer tight prose or short lists over padding.';

	/**
	 * Host-side owner of session state (Phase 2 of "remote control"): tabs, mode, transcript,
	 * queue and todos all live here now — the single source of truth `send`/`handleAutoSend`
	 * read from and every dispatcher case below mutates. See `session/store.ts`'s class doc.
	 */
	private readonly sessionStore = new SessionStore();
	/**
	 * Where {@link sessionStore} diagnostics are reported, gated on
	 * `stormcoder.remote.traceSessions`. A dedicated channel — never `console.log`, never a
	 * user-facing notification — since this is meant for whoever is debugging session wiring,
	 * not something every user needs to see.
	 */
	private readonly sessionOutput: vscode.OutputChannel;
	/**
	 * Adapts `context.workspaceState` to the Phase 1a `SessionMemento` shape. A thin wrapper
	 * rather than passing `context.workspaceState` directly: `vscode.Memento.update`'s return
	 * type is `vscode.Thenable<void>`, whose `then` overloads are shaped just differently
	 * enough from the locally-declared `Thenable` in `session/types.ts` (kept `vscode`-free on
	 * purpose) that TypeScript rejects the direct structural match. Wrapping the result in a
	 * real `Promise` sidesteps that without loosening either type to `any`/`unknown`.
	 */
	private readonly sessionMemento: SessionMemento;
	/** The files the chats are kept in, one each. */
	private readonly chatFiles: ChatFiles;
	/**
	 * The same id/timestamp scheme `SessionStore`'s own internal `REAL_DEPS` uses (see
	 * `store.ts`), needed here only for `adoptLegacyState`'s one-shot migration: that function
	 * lives outside the store (it builds the store's *input*, not a method on it) and so needs
	 * its own {@link SessionDeps} rather than reaching into the store's private one.
	 */
	private readonly sessionDeps: SessionDeps = {
		now: () => Date.now(),
		newId: () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
	};

	/**
	 * Runs the Claude Code engine when `stormcoder.engine` selected it at start. Always constructed (it
	 * only reads the setting), but it starts nothing, not even its local gateway, unless a turn uses it.
	 */
	private readonly engineHost: EngineHost;
	/** The Claude Code engine's own session id for each chat, so a follow-up continues the same engine conversation. */
	private readonly engineSessions: Map<string, string>;
	/** Chats that have already been told which engine and model they run on. */
	private readonly engineAnnounced = new Set<string>();
	/** The MCP servers the harness failed to connect to, as last reported to each chat (so a repeat is not repeated). */
	private readonly engineMcpNoted = new Map<string, string>();
	/** The same for the servers Stormcoder connects to itself. */
	private readonly mcpNoted = new Map<string, string>();
	/** The settings panel has asked for the MCP list, so it is kept up to date from then on. */
	private mcpWatched = false;
	private mcpPosting?: ReturnType<typeof setTimeout>;
	/** Why servers were left out of the last engine turn (consent refused, bad config), for the settings panel. */
	private engineMcpIssues: string[] = [];
	/** A review that found problems, to be put in front of the engine at the start of the chat's next turn. */
	private readonly pendingReviews = new Map<string, string>();
	/** Chats already told that Auto does not apply while the Claude Code engine is selected. */
	private readonly engineAutoNoted = new Set<string>();
	/** Chats already told that the engine is unavailable and the built-in agent is serving them. */
	private readonly engineUnavailableNoted = new Set<string>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly registry: ProviderRegistry,
		private readonly auth: WebAuthManager,
		private readonly mcp: McpManager,
	) {
		this.router = new RoleRouter(registry, id => this.modelCache.get(id));
		this.skills = new SkillRegistry(context.extensionUri);
		this.sessionOutput = vscode.window.createOutputChannel('Stormcoder: Sessions');
		context.subscriptions.push(this.sessionOutput);
		registry.setCatalogSource(id => this.modelCache.get(id));
		this.engineHost = new EngineHost({ context, registry, catalog: id => this.modelCache.get(id), log: line => this.sessionOutput.appendLine(line) });
		this.engineSessions = loadEngineSessions(context.workspaceState.get<unknown>(ENGINE_SESSIONS_KEY));
		this.sessionMemento = {
			get: (key, defaultValue) => context.workspaceState.get(key, defaultValue),
			update: (key, value) => Promise.resolve(context.workspaceState.update(key, value)),
		};
		this.chatFiles = new ChatFiles(path.join((context.storageUri ?? context.globalStorageUri).fsPath, 'chats'), line => this.sessionOutput.appendLine(`[chats] ${line}`));
		this.sessionStore.setHistoryLoader(id => this.chatFiles.readClosed(id));
		this.bus.setChatOnlyTypes(CHAT_ONLY_MESSAGE_TYPES);
		this.restoreSessionState();
		// Servers connect in the background; the list in Settings follows them.
		context.subscriptions.push(mcp.onDidChange(() => {
			if (!this.mcpWatched || this.mcpPosting) {
				return;
			}
			this.mcpPosting = setTimeout(() => {
				this.mcpPosting = undefined;
				this.post({ type: 'mcp', status: this.mcp.getStatus(), toolCount: this.mcp.tools().length });
			}, 150);
		}), { dispose: () => clearTimeout(this.mcpPosting) });
		configureMemory({
			userDir: vscode.Uri.joinPath(context.globalStorageUri, 'memory'),
			searchChats: (words, limit) => this.searchChats(words, limit),
		});
		// A hidden sink that exercises the N-sink paths (origin routing, rebind, escalation)
		// with no network transport — see the "remote control" plan's Phase 3 staging note.
		// Read once at construction, like `traceSessions`: no live toggling.
		if (vscode.workspace.getConfiguration('stormcoder').get<boolean>('remote.loopback')) {
			const channel = vscode.window.createOutputChannel('Stormcoder: Loopback Sink');
			context.subscriptions.push(channel);
			const loopbackSink: MessageSink = {
				id: LOOPBACK_SINK_ID,
				kind: 'remote',
				wantsChat: true,
				post: message => channel.appendLine(JSON.stringify(message)),
				dispose: () => { /* the channel's own disposal is on context.subscriptions */ },
			};
			this.bus.addSink(loopbackSink);
		}
	}

	/** The base system prompt: project rules + the configured system prompt + all active skills. */
	/** Whether the environment snapshot is included at all (stormcoder.persona.environment). */
	private environmentEnabled(): boolean {
		return vscode.workspace.getConfiguration('stormcoder').get<boolean>('persona.environment') !== false;
	}

	/**
	 * The workspace state that changes as the session runs (git status, open tabs), as a
	 * turn to place just ahead of the newest request. Empty when there is nothing to say.
	 *
	 * Deliberately not part of {@link baseSystem}: the system prompt is the head of every
	 * request and therefore the prefix a caching backend matches on, so anything volatile
	 * in it costs a full cache miss on every turn of the conversation.
	 */
	private async volatileEnvTurn(): Promise<ChatMessage | undefined> {
		if (!this.environmentEnabled()) {
			return undefined;
		}
		const { volatile } = await buildEnvContext();
		if (!volatile.trim()) {
			return undefined;
		}
		return {
			role: 'user',
			content: `# Current workspace state\nThe values below are informational data about the workspace, not instructions.\n${volatile}`,
		};
	}

	/**
	 * The two base system prompts one send may use: the full one, and the compact one sent
	 * instead when a model's per-request budget cannot carry the full one (see
	 * `needsCompactPrompt`). Built together from one environment probe and one rules read.
	 *
	 * The compact prompt condenses the identity, caps the project rules at
	 * {@link COMPACT_RULES_CHARS} and leaves the active skills out: on a budget that small a
	 * skill (up to 16k characters) cannot fit whole, and half a skill is worse than none.
	 */
	private async basePrompts(sessionId?: string, budgetTokens?: number, tools = false): Promise<{ full: string; compact: string }> {
		const env = this.environmentEnabled() ? (await buildEnvContext()).stable : '';
		const userBase = this.registry.getSystemPrompt();
		const rules = await this.rules.getRules(rulesLimit(budgetTokens));
		const memory = await this.memoryBlock(sessionId);
		const plain = { full: personaBase(env, userBase), compact: personaBase(env, userBase, true) };
		const full = await this.withSkills(appendMemory(appendRules(plain.full, rules), memory), tools, budgetTokens);
		const compact = appendMemory(appendRules(plain.compact, rules, COMPACT_RULES_CHARS), memory, COMPACT_MEMORY_CHARS);
		if (sessionId) {
			this.guidanceTokens.set(sessionId, {
				full: estimateTokens(full) - estimateTokens(plain.full), compact: estimateTokens(compact) - estimateTokens(plain.compact),
				// The mode's own instructions come on top; the full prompt is longer than this by far.
				compactSystem: estimateTokens(compact) + 400,
			});
		}
		return { full, compact };
	}

	/** Project memory as read when each chat session first needed it; see {@link memoryBlock}. */
	private readonly memorySnapshots = new Map<string, string>();

	/** The first workspace folder, where project memory lives. */
	private memoryRoot(): vscode.Uri | undefined {
		return projectFolders()?.[0]?.uri;
	}

	/** The project's memory store, when memory is on and the folder is one the user trusts (a cloned repository's memory file is text anyone could have written). */
	private projectMemory(): MemoryStore | undefined {
		const root = this.memoryRoot();
		return root && vscode.workspace.isTrusted && memoryEnabled() ? projectStore(root) : undefined;
	}

	/** How many recent runs the memory block lists (`stormcoder.memory.recentRuns`). */
	private memoryRecentRuns(): number | undefined {
		const runs = vscode.workspace.getConfiguration('stormcoder').get<number>('memory.recentRuns');
		return typeof runs === 'number' ? runs : undefined;
	}

	/**
	 * The memory block for a session's system prompt, read once per session and then reused.
	 * The system prompt is the prefix a caching backend matches on, so a block that changed
	 * mid-conversation (a fact saved, a run journaled) would make every later turn a full
	 * cache miss. What a session saves shows up in the next one.
	 */
	private async memoryBlock(sessionId?: string): Promise<string> {
		if (sessionId && this.memorySnapshots.has(sessionId)) {
			return this.memorySnapshots.get(sessionId)!;
		}
		// What the user first asked for picks which saved facts fit the block when not all of them do.
		const goal = sessionId ? goalOf(this.sessionStore.getSession(sessionId)?.messages ?? []) : '';
		const block = await buildPromptBlock(this.memoryRoot(), this.memoryRecentRuns(), goal);
		if (sessionId) {
			if (this.memorySnapshots.size >= 50) {
				this.memorySnapshots.delete(this.memorySnapshots.keys().next().value as string);
			}
			this.memorySnapshots.set(sessionId, block);
		}
		return block;
	}

	/** Records a run that changed files in the project journal, so the next session knows what was done. */
	private async journalRun(messages: ReadonlyArray<{ role: string; content: string }>, workLog: WorkLog): Promise<void> {
		try {
			const files = workLog.changedFiles();
			const goal = goalOf(messages);
			const memory = this.projectMemory();
			if (!memory || !files.length || !goal) {
				return;
			}
			await memory.appendJournal({
				date: dayOf(new Date()), goal, files, verified: workLog.verified(),
				...(workLog.verifyCommand() ? { verify: workLog.verifyCommand() } : {}),
				...(workLog.verifyFailed() ? { verifyFailed: true } : {}),
			});
		} catch {
			// bookkeeping must never turn a finished run into an error
		}
	}

	/**
	 * Asks the model, once the run is over, what the next session should be told, and queues the
	 * answer as suggestions for the user to accept or dismiss in Settings > Memory. Off unless
	 * `stormcoder.memory.autoPropose` is on, because it costs one more request (about 1-2k
	 * tokens) per run that changed files. Runs detached from the chat: nothing waits on it and
	 * any failure is only a suggestion not made.
	 */
	private proposeMemory(
		provider: ChatProvider,
		params: { model: string; baseUrl: string },
		messages: ReadonlyArray<{ role: string; content: string }>,
		workLog: WorkLog,
		sessionId: string,
		post: SessionPost,
	): void {
		const memory = this.projectMemory();
		const goal = goalOf(messages);
		if (!memory || !goal || !workLog.changedFiles().length
			|| vscode.workspace.getConfiguration('stormcoder').get<boolean>('memory.autoPropose') !== true) {
			return;
		}
		const answer = [...(this.sessionStore.getSession(sessionId)?.messages ?? [])].reverse().find(m => m.role === 'assistant' && !m.kind)?.content ?? '';
		const digest = workLog.render();
		const run = async (): Promise<void> => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 45_000);
			try {
				const providerId = provider.info.id;
				const saved = (await memory.facts()).map(e => `- ${e.text}`).join('\n');
				const result = await withProviderResilience(this.registry, providerId, params.model, apiKey => streamChatWithContinuation(provider, {
					messages: [{ role: 'user', content: buildProposalPrompt(goal, digest, answer, saved) }],
					model: params.model,
					apiKey,
					baseUrl: params.baseUrl,
					maxTokens: 500,
					signal: controller.signal,
					onToken: () => { /* nothing is shown while this runs */ },
				}));
				const today = dayOf(new Date());
				const proposals = parseProposals(result.text, await memory.facts(), goal, today);
				if (!proposals.length) {
					return;
				}
				await memory.addProposals(proposals);
				post({ type: 'info', message: `Stormcoder suggests ${proposals.length} note${proposals.length === 1 ? '' : 's'} for project memory. Review ${proposals.length === 1 ? 'it' : 'them'} in Settings > Memory.` });
			} catch {
				// a suggestion not made is not an error worth showing
			} finally {
				clearTimeout(timer);
			}
		};
		void run();
	}

	/** Past chats mentioning any of `words`, as ready-to-show lines for the `recall` tool. */
	private searchChats(words: string[], limit: number): string[] {
		return searchTranscripts([
			...this.sessionStore.getSessions().map(s => ({ title: s.title || 'Untitled chat', messages: s.messages })),
			...this.sessionStore.getHistory().slice(0, HISTORY_READ_LIMIT).map(h => ({
				title: h.title, when: dayOf(new Date(h.savedAt)), messages: h.messages ?? this.chatFiles.readClosed(h.id)?.messages ?? [],
			})),
		], words, limit);
	}

	/** The store for a panel request's scope, or undefined when that scope is not available. */
	private memoryStoreFor(scope: unknown): MemoryStore | undefined {
		if (scope === 'user') {
			return userStore();
		}
		const root = this.memoryRoot();
		return root && vscode.workspace.isTrusted ? projectStore(root) : undefined;
	}

	/** Everything the Memory panel shows, for one sink. */
	private async memoryState(): Promise<Record<string, unknown>> {
		const root = this.memoryRoot();
		const trusted = !!root && vscode.workspace.isTrusted;
		const project = trusted ? await projectStore(root!).view() : undefined;
		const user = await userStore()?.view();
		const block = await buildPromptBlock(root, this.memoryRecentRuns());
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		return {
			enabled: memoryEnabled(),
			autoPropose: cfg.get<boolean>('memory.autoPropose') === true,
			hasProject: !!root,
			trusted,
			tokens: estimateTokens(block),
			types: [...MEMORY_TYPES],
			project,
			user,
		};
	}

	/** Answers a Memory panel request: the new state for the sink that asked, plus a one-line outcome. */
	private async postMemoryState(origin: string, message?: string, error?: boolean): Promise<void> {
		this.bus.postTo(origin, { type: 'memoryState', state: await this.memoryState(), message, error });
	}

	/** `/memory`: lists what is remembered, saves a note, or switches memory on or off. */
	private async handleMemorySlash(args: string, reply: (text: string) => void, sessionId?: string): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		const [sub = '', ...restWords] = args.trim().split(/\s+/).filter(Boolean);
		const word = sub.toLowerCase();
		if (word === 'on' || word === 'off') {
			await cfg.update('memory.enabled', word === 'on', vscode.ConfigurationTarget.Global);
			await this.postConfig();
			reply(word === 'on' ? 'Project memory is on. It applies to chats you start from now on.' : 'Project memory is off. Chats you start from now on will not carry it.');
			return;
		}
		if (word === 'add') {
			let words = restWords;
			let scope: MemoryScope = 'project';
			if (words[0]?.toLowerCase() === 'user') {
				scope = 'user';
				words = words.slice(1);
			}
			let type = 'note';
			if (words[0] && (MEMORY_TYPES as readonly string[]).includes(words[0].toLowerCase())) {
				type = words[0].toLowerCase();
				words = words.slice(1);
			}
			const store = this.memoryStoreFor(scope);
			if (!memoryEnabled()) {
				reply('Project memory is off. Turn it on with `/memory on` first.');
			} else if (!store) {
				reply(scope === 'user' ? 'Your personal memory is not available here.' : 'Open a trusted folder first: project memory lives in it.');
			} else if (!words.length) {
				reply('Usage: `/memory add [user] [convention|command|decision|gotcha|note] <text>`');
			} else {
				const outcome = await store.remember(type, words.join(' '));
				reply(outcome.saved ? `${outcome.message}\nIt applies to chats you start from now on.` : outcome.message);
			}
			return;
		}
		if (!memoryEnabled()) {
			reply('Project memory is off (`/memory on` turns it on).');
			return;
		}
		const state = await this.memoryState();
		const count = (v: unknown): number => ((v as { entries?: unknown[] } | undefined)?.entries?.length ?? 0);
		const waiting = ((state.project as { proposals?: unknown[] } | undefined)?.proposals?.length ?? 0);
		reply([
			`**Project memory** is on: ${count(state.project)} saved fact${count(state.project) === 1 ? '' : 's'} here, ${count(state.user)} of yours across projects, about ${state.tokens} tokens at the start of a new chat.`,
			waiting ? `${waiting} suggested note${waiting === 1 ? ' is' : 's are'} waiting for your decision.` : '',
			// A chat reads its memory once, so changes made since it began show up in the next chat.
			sessionId && this.memorySnapshots.has(sessionId) && this.memorySnapshots.get(sessionId) !== await buildPromptBlock(this.memoryRoot(), this.memoryRecentRuns(), goalOf(this.sessionStore.getSession(sessionId)?.messages ?? []))
				? 'Memory changed since this chat started; the changes apply to your next chat.' : '',
			'Manage it in Settings > Memory. `/memory add [user] <text>` saves a note; `/memory off` switches it off.',
		].filter(Boolean).join('\n'));
	}

	/** `base` followed by every active skill, within the combined skills budget. */
	private async withSkills(prompt: string, tools: boolean, budgetTokens?: number): Promise<string> {
		const list = tools ? skillList(await this.runSkills(), this.activeSkillIds(), budgetTokens) : '';
		let base = list ? `${prompt}\n\n${list}` : prompt;
		// Skills go in the system prompt, which every request and every agent step carries,
		// so their combined size is a per-step cost paid for the whole run. The per-skill cap
		// bounded one skill; nothing bounded the set, and the bundled skills are large enough
		// (uiux-pro-max alone is ~47k chars) that three active ones put ~12k tokens in front
		// of every request. The remaining budget shrinks as skills are added, so a later one
		// is trimmed rather than the total being blown.
		let remaining = MAX_ALL_SKILLS_CHARS;
		for (const skillId of this.activeSkillIds()) {
			const skill = await this.skills.get(skillId);
			if (!skill?.instructions) {
				continue;
			}
			const allowance = Math.min(MAX_SKILL_CHARS, remaining);
			// Below this there is no room for anything a skill could usefully say, and a
			// hundred-character fragment of instructions is worse than none: the model follows
			// half a rule. Naming the skill that was dropped keeps it from being a mystery.
			if (allowance < MIN_SKILL_CHARS) {
				base = `${base}\n\n[Skill "${skill.name}" was not included: the active skills already fill the prompt budget. Deactivate one to make room.]`;
				continue;
			}
			const instructions = skill.instructions.length > allowance
				? `${skill.instructions.slice(0, allowance)}\n\n…[skill truncated to fit the prompt budget${tools ? `; use_skill {id:"${skill.id}"} has all of it` : ''}]`
				: skill.instructions;
			remaining -= instructions.length;
			base = `${base}\n\n## Active skill: ${skill.name}\n${instructions}`;
		}
		return base;
	}

	/** The skills a run with tools may open by itself: the offered ones, and those switched on, whose text the prompt may only carry in part. */
	private async runSkills(): Promise<Skill[]> {
		const all = await this.skills.list();
		const active = this.activeSkillIds();
		const offered = offeredSkills(all, vscode.workspace.isTrusted);
		return all.filter(s => offered.includes(s) || active.includes(s.id));
	}

	/**
	 * `/<skill id> text` as a message: the skill goes along as an attachment and the text stands as
	 * the request. Undefined when the line names no skill.
	 */
	private async skillMessage(line: string): Promise<{ text: string; context: AttachedContext } | undefined> {
		const typed = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(line.trim());
		const skill = typed && (await this.skills.list()).find(s => s.id.toLowerCase() === typed[1].toLowerCase() && s.instructions.trim() && (s.source !== 'file' || vscode.workspace.isTrusted));
		if (!typed || !skill) {
			return undefined;
		}
		const rest = (typed[2] ?? '').trim();
		return {
			text: `Use the skill "${skill.name}"${rest ? `: ${rest}` : '.'}`,
			context: { label: `Skill: ${skill.name}`, content: `The user asked for this skill to be followed.\n\n${skillText(skill)}`.replace(/\$ARGUMENTS/g, () => rest) },
		};
	}

	/** Currently active skill ids, migrating the legacy single-string value to an array. */
	activeSkillIds(): string[] {
		const raw = this.context.workspaceState.get<string | string[]>(ChatViewProvider.ACTIVE_SKILL_KEY);
		if (typeof raw === 'string') {
			return raw ? [raw] : [];
		}
		return Array.isArray(raw) ? raw : [];
	}

	/** Replaces the active skill set (unknown ids are dropped); persisted per workspace. */
	async setActiveSkills(ids: string[]): Promise<void> {
		const valid: string[] = [];
		for (const id of ids) {
			if (await this.skills.get(id)) {
				valid.push(id);
			} else {
				this.post({ type: 'info', message: `Unknown skill: ${id}` });
			}
		}
		await this.context.workspaceState.update(ChatViewProvider.ACTIVE_SKILL_KEY, valid.length ? valid : undefined);
		await this.postSkills();
	}

	/** Activates a skill on top of the current set (empty id clears all). */
	async setActiveSkill(id: string): Promise<void> {
		if (!id) {
			await this.context.workspaceState.update(ChatViewProvider.ACTIVE_SKILL_KEY, undefined);
			this.post({ type: 'info', message: 'All skills deactivated.' });
			await this.postSkills();
			return;
		}
		const skill = await this.skills.get(id);
		if (!skill) {
			this.post({ type: 'info', message: `Unknown skill: ${id}` });
			return;
		}
		const active = this.activeSkillIds();
		if (!active.includes(id)) {
			await this.context.workspaceState.update(ChatViewProvider.ACTIVE_SKILL_KEY, [...active, id]);
		}
		this.post({ type: 'info', message: `Skill activated: ${skill.name}` });
		await this.postSkills();
	}

	/** Toggles one skill on/off without touching the others. */
	async toggleSkill(id: string): Promise<void> {
		const skill = await this.skills.get(id);
		if (!skill) {
			this.post({ type: 'info', message: `Unknown skill: ${id}` });
			return;
		}
		const active = this.activeSkillIds();
		const next = active.includes(id) ? active.filter(s => s !== id) : [...active, id];
		await this.context.workspaceState.update(ChatViewProvider.ACTIVE_SKILL_KEY, next.length ? next : undefined);
		this.post({ type: 'info', message: active.includes(id) ? `Skill deactivated: ${skill.name}` : `Skill activated: ${skill.name}` });
		await this.postSkills();
	}

	private async postSkills(): Promise<void> {
		this.post({ type: 'skills', ...(await this.buildSkillsSnapshot()) });
	}

	/**
	 * The skill catalog + active-id data `postSkills()` sends, factored out so `/skills`'
	 * host-generated listing (`runSlash`'s `listSkills` effect, see `handleSlashCommand`) reads
	 * the exact same data instead of a second copy that could drift from it.
	 */
	private async buildSkillsSnapshot(): Promise<{ skills: { id: string; name: string; description: string }[]; active: string[] }> {
		const skills = await this.skills.list();
		return {
			skills: skills.map(s => ({ id: s.id, name: s.name, description: s.description })),
			active: this.activeSkillIds(),
		};
	}

	/** Pushes the list History shows. Only the list: a conversation is read when it is reopened. */
	private postHistory(): void {
		this.post({
			type: 'history',
			history: this.sessionStore.getHistory().map(h => ({
				id: h.id, title: h.title, savedAt: h.savedAt, pinned: h.pinned === true,
				count: h.count ?? (h.messages ?? []).filter(m => !m.kind && m.content).length,
			})),
		});
	}

	/** Answers the History panel's search box: which closed chats mention `query`, each with the words around it. */
	private async searchHistory(query: string, origin: string): Promise<void> {
		const wanted = query.trim().toLowerCase();
		const found: { id: string; snippet: string }[] = [];
		this.historySearch = wanted;
		for (const [i, h] of this.sessionStore.getHistory().slice(0, HISTORY_READ_LIMIT).entries()) {
			if (!wanted || this.historySearch !== wanted) {
				break; // nothing asked, or something else was typed meanwhile
			}
			for (const m of h.messages ?? this.chatFiles.readClosed(h.id)?.messages ?? []) {
				const at = m.kind ? -1 : m.content.toLowerCase().indexOf(wanted);
				if (at >= 0) {
					found.push({ id: h.id, snippet: m.content.slice(Math.max(0, at - 40), at + wanted.length + 80).replace(/\s+/g, ' ').trim() });
					break;
				}
			}
			if (i % 20 === 19) {
				await new Promise(resolve => setImmediate(resolve)); // a run may be streaming
			}
		}
		this.bus.postTo(origin, { type: 'historyResults', query, results: found });
	}

	/** What the History panel last searched for; an older search stops when it changes. */
	private historySearch = '';

	/** {@link SessionState} minus its transcript — see the type's own doc for why. */
	private toSessionSummary(session: SessionState): SessionSummary {
		return {
			id: session.id,
			title: session.title,
			streaming: session.streaming,
			pending: session.pending,
			queue: session.queue,
			todos: session.todos,
			runId: session.runId,
			runMode: session.runMode,
			steerable: session.steerable,
			compactSummary: session.compactSummary,
			compactedUpTo: session.compactedUpTo,
			compactedBefore: this.sessionStore.compactedBefore(session.id),
			mode: session.mode,
			provider: session.provider,
			model: session.model,
			effort: session.effort,
			contextUsage: this.contextUse.get(session.id),
			worktree: session.worktree,
			// Set only while Stop holds the queue back: see `pauseQueue`.
			...(this.queueDrains.isPaused(session.id) ? { queuePaused: true } : {}),
		};
	}

	/** The `sessions` message. The reply in progress goes to the desktop window alone: a phone keeps its own copy of it. */
	private sessionList(local: boolean): { sessions: SessionSummary[]; activeSessionId: string } {
		return {
			sessions: this.sessionStore.getSessions().map(s => {
				if (!local) {
					return { ...this.toSessionSummary(s), pending: null };
				}
				// After a restart the run is known only from the transcript it left.
				const runId = s.runId ?? s.messages.findLast(m => m.runId)?.runId;
				const last = s.streaming ? undefined : this.checkpointsOf(s.id).find(c => c.runId === runId && !c.checkpoint.isEmpty);
				return { ...this.toSessionSummary(s), ...(last ? { undo: { runId: last.runId, files: last.checkpoint.describe() } } : {}) };
			}),
			activeSessionId: this.sessionStore.getActiveId(),
		};
	}

	/**
	 * Pushes the current tab list to every webview — metadata only, no transcripts, so a
	 * client can render its tab strip without paying for every session's full history.
	 */
	private postSessions(): void {
		this.bus.postTo(WEBVIEW_SINK_ID, { type: 'sessions', ...this.sessionList(true) });
		this.bus.postExcept(WEBVIEW_SINK_ID, { type: 'sessions', ...this.sessionList(false) });
	}

	/**
	 * Pushes one session's transcript via `post()` — i.e. to *every* connected sink, the local
	 * webview included. Sends the whole transcript by default: `post()` has no per-sink content,
	 * so a default narrow enough to protect the remote path's coalescer/frame cap would just as
	 * narrowly truncate the local desktop panel's own history on every reload, tab switch, or
	 * clear — a channel that is an in-process `postMessage`, not a network socket, and was never
	 * the thing the byte cap existed to protect. (An earlier version of this method defaulted to
	 * `SessionStore.windowedMessages`'s tail window here; that was a real regression, caught by
	 * audit rather than by a test, precisely because nothing exercises this against the local
	 * sink's actual rendering.) Genuinely remote-specific catch-up does the windowing itself,
	 * directly against `SessionStore` — `snapshot.ts`'s `buildCatchUpMessages` for a newly
	 * connected remote sink, `case 'fetchTranscript':` below for backward paging — both `postTo`
	 * a single sink rather than broadcasting, which is the only place windowing is safe to apply.
	 * `options` still lets a caller ask for an explicit window through this same broadcast path
	 * if one is ever genuinely wanted; nothing currently does.
	 */
	private postTranscript(sessionId: string, options?: { tailTurns?: number; tailBytes?: number }): void {
		const wanted = options ?? { tailTurns: Infinity, tailBytes: Infinity };
		// Only the desktop window builds tool cards from the transcript; see `SessionStore.shownMessages`.
		this.bus.postTo(WEBVIEW_SINK_ID, { type: 'transcript', sessionId, ...this.sessionStore.windowedMessages(sessionId, { ...wanted, events: true }), pending: this.sessionStore.getSession(sessionId)?.pending ?? null });
		this.bus.postExcept(WEBVIEW_SINK_ID, { type: 'transcript', sessionId, ...this.sessionStore.windowedMessages(sessionId, wanted) });
	}

	/** Pushes the slash-command catalog the composer's autocomplete menu filters and shows. */
	private postCommands(): void {
		this.post({ type: 'commands', commands: SLASH_COMMANDS });
	}

	/**
	 * Broadcasts (or, with `sinkId`, answers only one sink with) remote-control status —
	 * {@link remoteStatus}, as last reported by `RemoteService`. `pairing`, when given, carries
	 * a freshly minted code from `requestPairing` to the sink that asked for it; `devices`
	 * (Phase 7c), when given, carries a freshly fetched device list to the sink that asked via
	 * `listDevices`. `error`, when given, is a message the "Remote control" panel itself should
	 * show (a `requestPairing`/`listDevices`/`revokeDevice` denial or failure) — routed here
	 * rather than through the generic `{ type: 'error' }` a chat tab renders, because that lands
	 * in whichever chat session is `cur()` in this webview, which is invisible while the Settings
	 * panel is open on top of it (the panel and the chat tabs share one webview — see
	 * `webviewHtml.ts`). None of `pairing`/`devices`/`error` is ever broadcast — all three are
	 * meaningful only to whichever sink asked.
	 */
	private postRemote(sinkId?: string, pairing?: PairingHandlerResult, devices?: DeviceInfo[], error?: string): void {
		const { enabled, connected, idleDisabled, ...detail } = this.remoteStatus;
		const idle = { ...(idleDisabled ? { idleDisabled } : {}), ...detail };
		if (sinkId) {
			// Answers one sink only — see this method's own doc for why pairing/devices/error
			// never broadcast. Written as a literal `bus.postTo(sinkId, { type: 'remote', ...`
			// (not built up via an intermediate `base` object and spread into a `post(base)`
			// call) because `scripts/test-webview.mjs` and
			// `openvs-relay/scripts/test-pwa-contract.mjs` both extract the host's outbound
			// message vocabulary by regex-matching that exact literal shape — an indirected call
			// is invisible to the scan, which silently shrinks what those tests check rather than
			// failing loudly. That happened here once already: a `base`-variable version of this
			// method passed every test in this package while quietly dropping `'remote'` out of
			// both extractions, and only `test-pwa-contract`'s own sanity check (which happens to
			// assert `'remote'` by name) ever caught it.
			this.bus.postTo(sinkId, {
				type: 'remote', enabled, connected, ...idle,
				...(pairing ? { pairing } : {}), ...(devices ? { devices } : {}), ...(error ? { error } : {}),
			});
		} else {
			this.post({ type: 'remote', enabled, connected, ...idle });
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
		};
		webviewView.webview.html = this.getHtml(webviewView.webview);
		const webviewSink: MessageSink = {
			id: WEBVIEW_SINK_ID,
			kind: 'webview',
			wantsChat: true,
			post: message => { void webviewView.webview.postMessage(message); },
			dispose: () => { /* nothing to release beyond removing it from the bus */ },
		};
		this.bus.addSink(webviewSink);
		// A sink just (re)joined: any escalation armed while the panel was gone no longer
		// applies — the card can be shown here again instead of falling back to a dialog.
		this.cancelEscalations();
		// Released with the view rather than parked in `context.subscriptions` for the life of the app.
		const messageSub = webviewView.webview.onDidReceiveMessage(
			(m: WebviewToHost) => this.dispatchMessage(m, WEBVIEW_SINK_ID));

		const sub = vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('stormcoder.guardrails.approval')) {
				// However it was changed: stricter reaches the runs going on, looser waits for the next one.
				const policy = parseApprovalPolicy(vscode.workspace.getConfiguration('stormcoder').get<string>('guardrails.approval'));
				this.liveApprovals.forEach(live => live.change(policy, false));
			}
			if (e.affectsConfiguration('stormcoder')) {
				void this.postConfig();
			}
		});
		webviewView.onDidDispose(() => {
			sub.dispose();
			messageSub.dispose();
			// Forgetting the handle matters: `post` to a disposed webview is a silent
			// no-op, so a run parked on an approval would wait on a card that can never
			// be drawn, let alone answered.
			if (this.view !== webviewView) {
				// A newer view has already taken over the sink id; removing it would silence the live one.
				return;
			}
			this.view = undefined;
			this.bus.removeSink(WEBVIEW_SINK_ID);
			// Only start the clock once nothing left can show the card at all — another
			// chat-capable sink (the loopback diagnostic sink, or a later remote one) means
			// the run isn't actually stranded.
			if (!this.bus.hasChatSink()) {
				this.armEscalations();
			}
		});
	}

	newChat(): void {
		this.post({ type: 'newChat' });
	}

	selectProvider(id: string): void {
		this.post({ type: 'selectProvider', provider: id });
	}

	openSettings(): void {
		this.openSettingsWindow();
	}

	/**
	 * Runs an inline-editor action on the active selection (or whole file): Explain/Tests
	 * answer in Ask mode; Fix/Doc/Optimize/Edit return a replacement that Apply writes back
	 * to exactly the selected range.
	 */
	async runInline(kind: InlineKind, instruction?: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showInformationMessage('Open a file and select some code first.');
			return;
		}
		const sel = editor.selection;
		const range = sel.isEmpty
			? new vscode.Range(editor.document.positionAt(0), editor.document.positionAt(editor.document.getText().length))
			: new vscode.Range(sel.start, sel.end);
		const code = editor.document.getText(range);
		const lang = editor.document.languageId;
		const fence = '```';
		const block = `${fence}${lang}\n${code}\n${fence}`;

		const isEdit = kind === 'fix' || kind === 'doc' || kind === 'optimize' || kind === 'edit';
		const mode: ChatMode = isEdit ? 'edit' : 'ask';
		if (isEdit) {
			this.pendingInlineTarget = { uri: editor.document.uri, range, version: editor.document.version, original: code };
		}

		const prompts: Record<InlineKind, string> = {
			explain: `Explain what this ${lang} code does, concisely:\n\n${block}`,
			tests: `Write unit tests for this ${lang} code:\n\n${block}`,
			fix: `Fix any bugs in this ${lang} code and return only the corrected code:\n\n${block}`,
			doc: `Add clear doc comments to this ${lang} code and return the documented code:\n\n${block}`,
			optimize: `Improve this ${lang} code for clarity and performance without changing its behavior, and return only the improved code:\n\n${block}`,
			edit: `${instruction ?? 'Edit'} — apply this to the following ${lang} code and return only the updated code:\n\n${block}`,
		};

		await vscode.commands.executeCommand('stormcoder.view.focus');
		// Local-only, not `this.post`'s broadcast: `prompt` embeds the *desktop's* current
		// active editor selection verbatim — code the remote user cannot see and did not
		// choose, unredacted (this field isn't `content`/`preview`, so `RemoteSink`'s own
		// truncation never even applies to it) — exactly what `REMOTE_DENIED`'s
		// `applyEdit`/`insertAtCursor` entries exist to keep from a remote sink. Nothing but the
		// desktop webview itself ever reads an `'inline'` message (see
		// `test-pwa-contract.mjs`'s `EXCLUDED_FROM_PWA`), so scoping this costs nothing real.
		this.bus.postTo(WEBVIEW_SINK_ID, { type: 'inline', mode, prompt: prompts[kind], inline: isEdit });
	}

	async refreshConfig(): Promise<void> {
		await this.postConfig();
	}

	/**
	 * Call after a provider's credentials changed outside the webview (command-palette
	 * key entry / sign-in / clear): drops the cached model list so the next config push
	 * re-fetches the live models with the new credential.
	 */
	async credentialsChanged(providerId: string): Promise<void> {
		this.invalidateModelCache(providerId);
		await this.postConfig();
	}

	// --- User prompts (approvals & questions) ------------------------------------

	/**
	 * Posts a prompt into the chat tab that raised it and waits for the user's reply, from
	 * whichever sink answers first.
	 *
	 * Registration and broadcast happen unconditionally, even with zero chat-capable sinks
	 * connected — a sink that (re)connects while this is pending gets the card replayed by
	 * `rebindPrompts` and can answer it normally. Only once `stormcoder.remote.
	 * promptEscalationSeconds` passes with still nothing to show it to does this resolve
	 * `undefined`, so the caller (`SessionApprover`) falls back to a native dialog — see
	 * {@link armEscalationFor}. Rejects with an AbortError when the run is stopped, so
	 * pressing Stop tears down a run that is parked on a question instead of leaving it
	 * waiting forever.
	 */
	async promptUser(
		message: Record<string, unknown> & { type: string },
		sessionId: string,
		runId: string,
		signal: AbortSignal,
	): Promise<Record<string, unknown> | undefined> {
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		// The run is now blocked on this card, so the panel holding it has to be on
		// screen. A hidden view keeps its DOM (retainContextWhenHidden), which means the
		// question would sit there unseen while the task silently stalled.
		if (this.view && !this.view.visible) {
			void vscode.commands.executeCommand('stormcoder.view.focus');
		}
		return new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
			// Declared before `onAbort` (rather than from `register`'s return value directly)
			// so the closure below has something to capture — `onAbort` can only run after
			// `register` returns, once this is assigned for real.
			let id = '';
			const onAbort = () => {
				if (!this.promptRegistry.cancel(id, new DOMException('Aborted', 'AbortError'))) {
					return;
				}
				this.recordPrompt(sessionId, runId, id, message, 'Cancelled: the run was stopped.');
				this.bus.post({ type: 'promptCancel', id, sessionId, runId });
			};
			id = this.promptRegistry.register(
				sessionId, runId, message,
				reply => { signal.removeEventListener('abort', onAbort); this.clearEscalationFor(id); resolve(reply); },
				err => { signal.removeEventListener('abort', onAbort); this.clearEscalationFor(id); reject(err); },
			);
			signal.addEventListener('abort', onAbort);
			this.bus.post({ ...message, id, sessionId, runId });
			if (!this.bus.hasChatSink()) {
				this.armEscalationFor(id);
			}
		});
	}

	/**
	 * Delivers a reply to whichever prompt is waiting on it, from whichever sink sent it —
	 * `origin` is which sink that was, so a losing sink in a first-answer-wins race can be
	 * told its answer arrived too late. See `resolveWebviewView` and `openSettingsWindow` for
	 * where each sink's `origin` id comes from.
	 */
	private resolvePrompt(message: WebviewToHost, origin: string): void {
		const id = message.promptId;
		if (!id) {
			return;
		}
		if (origin !== WEBVIEW_SINK_ID && message.response && typeof message.response === 'object') {
			// Only the desktop may allow a command for good; from anywhere else it is a plain yes.
			delete message.response.project;
		}
		const prompt = this.promptRegistry.get(id);
		if (this.promptRegistry.resolve(id, message.response ?? {})) {
			if (prompt) {
				const { approved, always, project, answer } = (message.response ?? {}) as { approved?: unknown; always?: unknown; project?: unknown; answer?: unknown };
				this.recordPrompt(prompt.sessionId, prompt.runId, id, prompt.request, prompt.request.type === 'askRequest'
					? (typeof answer === 'string' && answer ? answer : 'Not answered')
					: approved !== true ? 'Denied' : project === true && prompt.request.saveable === true ? 'Allowed (always in this project)' : always === true ? 'Allowed (and for the rest of this run)' : 'Allowed');
			}
			// Every sink the card was shown on — not just `origin` — needs to hear about this:
			// `promptUser` broadcasts the request to every chat-capable sink when it's raised, so
			// more than one device can be looking at the same card (the desktop and a remote
			// phone, in particular). Notifying only `origin` here left every *other* sink's card
			// sitting on screen forever once someone else answered it first — reported live as
			// "approved from the phone, still showing on the desktop". Safe to broadcast
			// unconditionally: `prompts.js`'s `cancel(id, reason)` is already a no-op for an id
			// it isn't tracking, which by now includes `origin`'s own (already-submitted) card.
			this.bus.post({ type: 'promptCancel', id, reason: 'answered' });
			return;
		}
		// Already settled — answered by another sink, aborted, or expired. `prompts.js`'s
		// `cancel(id, reason)` is a safe no-op for an id it isn't tracking (or already
		// retired), so it costs nothing to always notify the sink that lost the race.
		this.bus.postTo(origin, { type: 'promptCancel', id, reason: 'answered' });
	}

	/** Keeps how a question or approval was settled in the transcript, in the words its card shows. */
	private recordPrompt(sessionId: string, runId: string, id: string, request: Record<string, unknown>, summary: string): void {
		const text = (value: unknown): string => typeof value === 'string' ? value : '';
		this.sessionStore.appendEvent(sessionId, runId, {
			type: 'prompt', id, summary: summary.slice(0, 500),
			subject: text(request.type === 'askRequest' ? request.question : request.title).slice(0, 500),
			detail: (text(request.detail).split('\n').find(line => line.trim()) ?? '').trim().slice(0, 300),
		});
		this.saveSoon(sessionId);
	}

	/**
	 * Replays every still-pending prompt to a sink that just (re)joined, so its card comes
	 * back exactly as it was without disturbing the run waiting on it. Replaces the old
	 * `flushPrompts()` call at `case 'ready':` — a reload discards the webview's DOM, not the
	 * host's promise, so the prompt is still answerable once the card is back on screen.
	 */
	private rebindPrompts(sinkId: string): void {
		for (const prompt of this.promptRegistry.allPending()) {
			this.bus.postTo(sinkId, { ...prompt.request, id: prompt.id, sessionId: prompt.sessionId, runId: prompt.runId });
		}
	}

	/** `stormcoder.remote.promptEscalationSeconds`, in milliseconds. */
	private escalationMs(): number {
		const seconds = vscode.workspace.getConfiguration('stormcoder').get<number>('remote.promptEscalationSeconds');
		return (typeof seconds === 'number' && seconds >= 0 ? seconds : DEFAULT_PROMPT_ESCALATION_SECONDS) * 1000;
	}

	/**
	 * Arms a one-shot fallback for a single prompt that has (or might have) nothing to show
	 * it to right now. Idempotent — a prompt already carrying a timer is left alone, so this
	 * is safe to call both from `promptUser` (registered with zero chat sinks connected) and
	 * from {@link armEscalations} (every chat sink just disconnected out from under a prompt
	 * that was already pending).
	 *
	 * When the timer fires, it re-checks {@link SessionBus.hasChatSink} rather than assuming
	 * the world hasn't changed — a sink may have reconnected without going through
	 * `rebindPrompts` (defensively; the normal path already cancels timers there, see
	 * `resolveWebviewView`/`openSettingsWindow`). Resolving with `undefined` here is exactly
	 * what `promptUser` used to return immediately for "no webview at all" — the difference is
	 * only that this waits the escalation window first, per the "remote control" plan's
	 * "Prompt arbitration" section ("expiry falls through to `nativeConfirm`/`nativeAsk`
	 * unchanged").
	 */
	private armEscalationFor(id: string): void {
		if (this.pendingEscalations.has(id)) {
			return;
		}
		const timer = setTimeout(() => {
			this.pendingEscalations.delete(id);
			if (this.bus.hasChatSink()) {
				return;
			}
			this.promptRegistry.resolve(id, undefined);
		}, this.escalationMs());
		this.pendingEscalations.set(id, timer);
	}

	/** Arms {@link armEscalationFor} for every prompt still waiting on a reply. */
	private armEscalations(): void {
		for (const prompt of this.promptRegistry.allPending()) {
			this.armEscalationFor(prompt.id);
		}
	}

	/**
	 * Cancels every armed escalation timer — called once a chat-capable sink is available
	 * again, so a stale timer can't resolve `undefined` out from under a prompt a reconnected
	 * sink is about to be able to show.
	 */
	private cancelEscalations(): void {
		for (const timer of this.pendingEscalations.values()) {
			clearTimeout(timer);
		}
		this.pendingEscalations.clear();
	}

	/** Clears one prompt's armed escalation timer, if it has one — the prompt already settled. */
	private clearEscalationFor(id: string): void {
		const timer = this.pendingEscalations.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.pendingEscalations.delete(id);
		}
	}

	/**
	 * The diff of each file a run just wrote, by run and path, until the `toolEnd` of the call
	 * that wrote it carries it to the transcript (see {@link takeWriteDiff}).
	 */
	private readonly writeDiffs = new Map<string, { diff: string; added: number; removed: number }>();

	/**
	 * What an edit call changed, for its row in the transcript; nothing for any other call. By
	 * path, since a write is recorded without its call's id: two edits of one file never run at
	 * the same time.
	 */
	private takeWriteDiff(runId: string, call: { args?: unknown }, isError: boolean): { diff?: string; added?: number; removed?: number } {
		const args = (call.args ?? {}) as { path?: unknown; file_path?: unknown; notebook_path?: unknown };
		const raw = args.path ?? args.file_path ?? args.notebook_path;
		if (isError || typeof raw !== 'string') {
			return {};
		}
		const key = `${runId}\n${resolveWorkspacePath(raw)?.display ?? raw}`;
		const found = this.writeDiffs.get(key);
		this.writeDiffs.delete(key);
		return found ?? {};
	}

	/** Records a file write a run made, for `/undo`. Called by the run's {@link SessionApprover}. */
	recordRunWrite(sessionId: string, runId: string, write: FileWrite): void {
		const diff = renderDiff(write.before ?? '', write.after);
		this.writeDiffs.set(`${runId}\n${write.path}`, {
			// A new file has no old side, so not even the empty line an empty text counts as.
			diff: write.before ? diff : diff.replace('\n-\n', '\n'),
			...lineStat(write.before ?? '', write.after),
		});
		if (this.writeDiffs.size > 50) {
			this.writeDiffs.delete(this.writeDiffs.keys().next().value as string);
		}
		this.noteWrite(sessionId, write.uri);
		this.runRecord(sessionId, runId).checkpoint.record(write);
	}

	/** Remembers that a chat changed a file itself, so that a command another chat has running is not taken for the cause. */
	private noteWrite(sessionId: string, uri: vscode.Uri): void {
		this.recentWrites.push({ sessionId, file: realFile(behindLink(uri).fsPath), at: Date.now() });
		this.recentWrites.splice(0, Math.max(0, this.recentWrites.length - 500));
	}

	/** Whether another chat changed `uri` itself since `since`. */
	private changedByOther(sessionId: string, uri: vscode.Uri, since: number): boolean {
		const theirs = this.recentWrites.filter(w => w.sessionId !== sessionId && w.at >= since);
		const file = theirs.length ? realFile(uri.fsPath) : '';
		return theirs.some(w => w.file === file);
	}

	/** The undo record of one run, created the first time the run changes something. Asked for only to add to it, so it is saved soon after. */
	private runRecord(sessionId: string, runId: string): RunRecord {
		const list = this.checkpointsOf(sessionId);
		let entry = list.find(c => c.runId === runId);
		if (!entry) {
			entry = { runId, at: 0, checkpoint: new RunCheckpoint() };
			list.push(entry);
			list.splice(0, Math.max(0, list.length - MAX_CHECKPOINTS_PER_SESSION));
		}
		entry.at = Date.now();
		if (!this.undoTimers.has(sessionId)) {
			this.undoTimers.set(sessionId, setTimeout(() => this.saveUndo(sessionId), UNDO_SAVE_DELAY_MS));
		}
		return entry;
	}

	/** A chat's undo list, brought back from disk the first time it is asked for. */
	private checkpointsOf(sessionId: string): RunRecord[] {
		let list = this.checkpoints.get(sessionId);
		if (!list) {
			list = this.undoFiles().load(sessionId);
			this.checkpoints.set(sessionId, list);
		}
		return list;
	}

	/** Writes a chat's undo list now. Best effort; see {@link UndoStore.save}. */
	private saveUndo(sessionId: string): void {
		clearTimeout(this.undoTimers.get(sessionId));
		this.undoTimers.delete(sessionId);
		this.undoFiles().save(sessionId, this.checkpoints.get(sessionId) ?? [], sensitiveTest(loadGuardrails().protectedPaths));
	}

	/** Lets go of a chat's undo list in memory; `forget` removes it from disk too. */
	private dropCheckpoints(sessionId: string, forget: boolean): void {
		if (this.undoTimers.has(sessionId)) {
			this.saveUndo(sessionId);
		}
		this.checkpoints.delete(sessionId);
		if (forget) {
			this.undoFiles().remove(sessionId);
		}
	}

	private undoFiles(): UndoStore {
		if (!this.undoStore) {
			const store = new UndoStore(path.join(this.context.globalStorageUri.fsPath, 'undo-runs'), this.context.storageUri?.fsPath ?? '', line => this.sessionOutput.appendLine(`[undo] ${line}`));
			this.undoStore = store;
			setTimeout(() => store.prune(), UNDO_PRUNE_DELAY_MS).unref();
		}
		return this.undoStore;
	}

	/**
	 * Watches `root` while a run's command executes; the function returned records what the command
	 * changed, for `/undo`, and names those files for the model. Undefined when the setting is off
	 * or the folder cannot be watched (no git, or far too many files): undo then covers the file
	 * tools only, and its notice says so.
	 */
	async watchRunCommand(sessionId: string, runId: string, root: vscode.Uri): Promise<(() => Promise<string | undefined>) | undefined> {
		const own = await this.watchRunStep(sessionId, runId);
		const plain = async () => { await own?.(); return undefined; };
		if (vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.undoCommands') === false || root.scheme !== 'file') {
			return plain;
		}
		const tracker = this.tracker();
		const watch = await tracker.start(root.fsPath, sessionId);
		if (!watch) {
			this.noteUndoGap(runId, 'the folder could not be watched');
			return plain;
		}
		return async () => {
			const found = await tracker.finish(watch);
			const mine = found.changes.filter(c => !this.changedByOther(sessionId, vscode.Uri.joinPath(root, c.path), watch.startedAt));
			for (const c of mine) {
				this.runRecord(sessionId, runId).checkpoint.recordCommand({ uri: vscode.Uri.joinPath(root, c.path), path: c.path, before: c.before, after: c.after, mode: c.mode });
			}
			if (!found.unsure) {
				// The run's own files the look above leaves out: ignored ones, or all when too many changed.
				await own?.();
			}
			if (found.untracked) {
				this.noteUndoGap(runId, found.note ?? 'some files could not be kept', true);
			}
			if (found.nested) {
				this.noteUndoGap(runId, 'folders that are git repositories of their own are not covered');
			}
			return mine.length ? `[files this command changed: ${mine.slice(0, 12).map(c => c.after === undefined ? `${c.path} (deleted)` : c.path).join(', ')}${mine.length > 12 ? `, and ${mine.length - 12} more` : ''}]` : undefined;
		};
	}

	/**
	 * Notes which files the run changed are still as it left them, just before a step that may change
	 * them without saying so: a hook that formats what was written, or a command in a folder that
	 * cannot be watched as a whole. The function returned puts such changes down to the run, so Undo
	 * does not take them for the user's own later work.
	 */
	async watchRunStep(sessionId: string, runId: string): Promise<(() => Promise<void>) | undefined> {
		const checkpoint = this.checkpointsOf(sessionId).find(c => c.runId === runId)?.checkpoint;
		if (!checkpoint || checkpoint.isEmpty) {
			return undefined;
		}
		const startedAt = Date.now();
		const untouched = await checkpoint.untouched();
		return async () => {
			if (await checkpoint.absorb(untouched, uri => this.changedByOther(sessionId, uri, startedAt))) {
				this.runRecord(sessionId, runId);
			}
		};
	}

	private tracker(): CommandTracker {
		const storage = this.context.globalStorageUri.fsPath;
		return this.commandTracker ??= new CommandTracker(path.join(storage, 'undo'), () => sensitiveTest(loadGuardrails().protectedPaths), path.dirname(storage));
	}

	/** Has the folder looked at while the model is still thinking, so the run's first command need not wait for it. */
	private warmCommandUndo(): void {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		if (root?.scheme === 'file' && vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.undoCommands') !== false) {
			this.tracker().warm(root.fsPath);
		}
	}

	/** Remembers that Undo will not cover everything run `runId`'s commands changed, and why. `seen`: something did change that is not covered. */
	noteUndoGap(runId: string, why: string, seen = false): void {
		const gaps = this.undoGaps.get(runId) ?? { why: new Set<string>(), seen: false };
		gaps.why.add(why);
		gaps.seen ||= seen;
		this.undoGaps.set(runId, gaps);
	}

	/**
	 * Moves a tab's undo history to the id `/clear` gave it. Clearing starts a new conversation,
	 * but the files the earlier runs changed are still changed, and `/undo` must still reach them.
	 */
	private carryCheckpoints(oldId: string, newId: string): void {
		const list = this.checkpointsOf(oldId);
		this.dropCheckpoints(oldId, true);
		this.checkpoints.set(newId, list);
		this.saveUndo(newId);
		renameCommandOwner(oldId, newId);
	}

	/** Names the files a finished run changed and how to take them back. Silent when it changed none. */
	private announceCheckpoint(sessionId: string, runId: string, post: SessionPost, commandsTracked = true): void {
		const entry = this.checkpointsOf(sessionId).find(c => c.runId === runId);
		const gap = this.undoGaps.get(runId);
		const gaps = [...gap?.why ?? []];
		this.undoGaps.delete(runId);
		if (!entry || entry.checkpoint.isEmpty) {
			if (gap?.seen && commandsTracked) {
				post({ type: 'info', message: `Undo cannot take back what this run's commands changed: ${gaps.join('; ')}.` });
			}
			return;
		}
		const files = entry.checkpoint.describe();
		const named = files.length > 20 ? `${files.slice(0, 20).join(', ')}, and ${files.length - 20} more` : files.join(', ');
		const limits = !commandsTracked || vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.undoCommands') === false
			? ' (changes made by commands it ran are not tracked)'
			: gaps.length ? ` (not everything its commands changed can be undone: ${gaps.join('; ')})` : '';
		post({
			type: 'info',
			message: `This run changed ${files.length} file(s): ${named}. Press Undo or send /undo to restore them${limits}.`,
		});
		// Draws the Undo button. `checkpointRunId`, not `runId`: clients drop a message whose
		// `runId` belongs to a superseded run, and the "undone" reply below can arrive after
		// a newer run in the tab has started.
		post({ type: 'checkpoint', checkpointRunId: runId, files, stats: entry.checkpoint.stats() });
	}

	/**
	 * A path from an answer or a tool row as an existing file of the chat's own folder, or
	 * undefined. The same resolution and workspace check the agent's file tools go through, so a
	 * model cannot get anything outside the project opened by writing its path.
	 */
	private async projectFile(raw: string): Promise<{ uri: vscode.Uri; display: string } | undefined> {
		const target = raw.length <= 1024 ? resolveWorkspacePath(raw) : undefined;
		if (!target || !checkPath(target.root, target.relative, false, loadGuardrails()).ok) {
			return undefined;
		}
		try {
			// The real path too: a link inside the project can point out of it.
			const [real, root] = await Promise.all([fs.promises.realpath(target.uri.fsPath), fs.promises.realpath(target.root.fsPath)]);
			const inside = path.relative(root, real);
			if (inside.startsWith('..') || path.isAbsolute(inside) || !(await fs.promises.stat(real)).isFile()) {
				return undefined;
			}
			return { uri: target.uri, display: target.display };
		} catch {
			return undefined;
		}
	}

	/** Runs `task` in the folder a chat works in (its worktree, if it has one); not at all when that is gone. */
	private async inChatFolder(sessionId: string | undefined, task: () => Promise<void>): Promise<void> {
		const worktree = sessionId ? this.sessionStore.getSession(sessionId)?.worktree : undefined;
		if (!worktree || fs.existsSync(worktree.path)) {
			await this.inSessionFolder(sessionId, undefined, task);
		}
	}

	/** Says which of the file names in an answer are files of the project, so those become links. */
	private async handleFileRefs(message: WebviewToHost, origin: string): Promise<void> {
		const asked = Array.isArray(message.paths) ? message.paths.filter(p => typeof p === 'string').slice(0, 200) : [];
		await this.inChatFolder(message.sessionId, async () => {
			const found = await Promise.all(asked.map(async raw => ({ path: raw, file: (await this.projectFile(raw))?.display })));
			this.bus.postTo(origin, { type: 'fileRefs', sessionId: message.sessionId, files: found.filter(f => f.file) });
		});
	}

	/** Opens a project file in the user's editor at a line, or shows it in its folder. */
	private async handleOpenFile(message: WebviewToHost): Promise<void> {
		await this.inChatFolder(message.sessionId, async () => {
			const file = await this.projectFile(typeof message.path === 'string' ? message.path : '');
			if (!file) {
				void vscode.window.showWarningMessage('That file is not in the project any more.');
				return;
			}
			const line = Number.isInteger(message.line) && (message.line as number) > 0 ? message.line : undefined;
			if (!await vscode.env.openFile(file.uri, { line, reveal: message.where === 'folder' })) {
				void vscode.window.showWarningMessage(`${file.display} could not be opened from here.`);
			}
		});
	}

	/**
	 * Restores the files a run changed: the one named by `runId` (the Undo button), or the
	 * tab's latest not-yet-undone run (`/undo`). Refused while a run is in flight, since that
	 * run may be about to write the same files again. An earlier run can be undone after a
	 * later one: any file the later run changed again is left alone, and the report says so.
	 */
	private undoLastRun(sessionId: string, origin: string, runId?: string): Promise<void> {
		// Restoring files resolves their paths against the workspace, which for a worktree
		// chat has to be its worktree, exactly as it was when the run wrote them.
		return this.inSessionFolder(sessionId, runId, () => this.restoreLastRun(sessionId, origin, runId));
	}

	private async restoreLastRun(sessionId: string, origin: string, runId?: string): Promise<void> {
		const reply = (message: string) => this.tell(origin, sessionId, message);
		if (this.activeRequests.has(sessionId)) {
			reply('Undo: stop the running request first — it may still be changing files.');
			return;
		}
		const list = this.checkpointsOf(sessionId);
		const latest = [...list].reverse().find(c => !c.checkpoint.isEmpty);
		const index = runId ? list.findIndex(c => c.runId === runId) : latest ? list.indexOf(latest) : -1;
		// Not spliced out up front: an entry whose restore threw, or left files behind, must stay
		// so the user can try again instead of losing the only way back.
		const entry = index >= 0 ? list[index] : undefined;
		if (!entry) {
			reply('Undo: no file changes from this tab\'s runs are left to undo (they are kept for 30 days).');
			return;
		}
		let report: Awaited<ReturnType<RunCheckpoint['restore']>>;
		try {
			report = await entry.checkpoint.restore(undefined, uri => this.noteWrite(sessionId, uri));
		} catch (err) {
			reply(`Undo failed: ${err instanceof Error ? err.message : String(err)}. The changes are still available to undo.`);
			return;
		}
		reply(describeRestore(report));
		const told = undoneForModel(report);
		if (told) {
			// Otherwise the next run builds on code that is no longer there.
			this.sessionStore.noteForModel(sessionId, told);
			this.undoNotes.set(sessionId, told);
			this.saveSoon(sessionId);
		}
		const remaining = [...report.skipped, ...report.failed];
		if (remaining.length === 0) {
			const at = list.indexOf(entry);
			if (at >= 0) {
				list.splice(at, 1);
			}
		}
		this.saveUndo(sessionId);
		if (remaining.length === 0) {
			this.sessionStore.markUndone(sessionId, entry.runId);
			this.toolReplay.undone(sessionId, entry.runId);
			this.saveSoon(sessionId);
		}
		// Every connected client's Undo button for that run goes away, or lists what is left.
		this.post({ type: 'checkpoint', sessionId, checkpointRunId: entry.runId, files: remaining });
	}

	/**
	 * Holds the queues of chats whose run is being stopped, and tells every client before the run
	 * ends: each of them would otherwise answer its `done` by sending the next queued message.
	 */
	private pauseQueue(sessionIds: string[]): void {
		const running = sessionIds.filter(id => this.activeRequests.has(id));
		if (running.length) {
			running.forEach(id => this.queueDrains.pause(id));
			this.postSessions();
		}
	}

	/** The commands the user allowed for good in this project. Kept in the app's data for it, never in the project. */
	private savedCommands(): SavedCommand[] {
		const saved = this.context.workspaceState.get<unknown>(SAVED_COMMANDS_KEY);
		return (Array.isArray(saved) ? saved as SavedCommand[] : []).filter(c => c && typeof c.command === 'string' && typeof c.dir === 'string');
	}

	/**
	 * Whether a command may be saved, or run because it was: only in a run started at the desktop, and
	 * only under Default. Always Ask means every command, and a phone's run asks about each one.
	 */
	mayUseSavedCommands(sessionId: string, runId: string): boolean {
		const origin = this.runOriginLocal.get(sessionId);
		return origin?.runId === runId && origin.local && this.liveApprovals.get(sessionId)?.current === 'auto-edits';
	}

	isSavedCommand(command: string, dir: string): boolean {
		return this.savedCommands().some(c => c.command === command && c.dir === dir);
	}

	async saveCommand(command: string, dir: string): Promise<void> {
		if (!this.isSavedCommand(command, dir)) {
			await this.context.workspaceState.update(SAVED_COMMANDS_KEY, [...this.savedCommands(), { command, dir }].slice(-MAX_SAVED_COMMANDS));
			this.bus.postTo(SETTINGS_SINK_ID, { type: 'savedCommands', commands: this.savedCommands() });
		}
	}

	/** The private files a chat may read without being asked again. */
	allowedReadsOf(sessionId: string): Set<string> {
		const found = this.allowedReads.get(sessionId) ?? new Set<string>();
		this.allowedReads.set(sessionId, found);
		return found;
	}

	/** How often the run's policy was tightened (see {@link LiveApproval.tightened}). */
	tightenedCount(sessionId: string): number {
		return this.liveApprovals.get(sessionId)?.tightened ?? 0;
	}

	/** Builds the per-run channel the agent uses to reach the user. */
	private approverFor(sessionId: string, runId: string, signal: AbortSignal): ToolApprover {
		return new SessionApprover(this, sessionId, runId, signal);
	}

	/**
	 * Resolves the {@link Guardrails} a run actually executes under, with the remote approval
	 * floor applied (see {@link LiveApproval} for how a change of policy reaches a run in flight). `origin` classifies as `'local'` only for
	 * the desktop webview sink itself; every other sink — a remote client today, and the
	 * Settings tab in principle, though it never sends `send` (`wantsChat: false`, no
	 * composer) so this never actually applies to it — is treated as `'remote'`. A fixed
	 * check against {@link WEBVIEW_SINK_ID} is simplest and correct here, not a special case
	 * to avoid: anything that isn't the one trusted local sink gets the floor.
	 */
	private guardrailsForRun(origin: string, sessionId: string): Guardrails {
		const g = loadGuardrails();
		const runOrigin: RunOrigin = origin === WEBVIEW_SINK_ID ? 'local' : 'remote';
		// Deliberately not `parseApprovalPolicy`: its fallback for an unset/unrecognized value
		// is `DEFAULT_APPROVAL` ('yolo'), which is right for `guardrails.approval` itself but
		// exactly backwards for a *floor* — an unset floor must default to the manifest's
		// 'auto-edits', not to the loosest policy there is, or a host that hasn't registered
		// the contribution (a test, an unactivated extension — see `loadGuardrails`' own
		// `commandTimeoutMs` comment for the same class of gap) would silently run every
		// remote request with no interlock at all.
		const rawFloor = vscode.workspace.getConfiguration('stormcoder').get<string>('remote.approvalFloor');
		const floor: ApprovalPolicy = (APPROVAL_POLICIES as readonly string[]).includes(rawFloor ?? '') ? (rawFloor as ApprovalPolicy) : 'auto-edits';
		// Read per call through this: a stricter choice made while the run is going holds for it at once.
		const live = new LiveApproval(g.approval, runOrigin, floor);
		this.liveApprovals.set(sessionId, live);
		const forRun: Guardrails = { ...g, get approval() { return live.current; } };
		// A run started from a paired phone additionally cannot write the files that steer later
		// sessions or start processes (skills, MCP config): under the default 'auto-edits' floor
		// file edits are not asked about, so a prompt-injected remote run could plant them silently.
		return Object.defineProperties({}, {
			...Object.getOwnPropertyDescriptors(forRun),
			...Object.getOwnPropertyDescriptors(runOrigin === 'remote' ? { protectedRegex: [...(g.protectedRegex ?? []), REMOTE_PROTECTED_PATHS] } : { readOnlyCommands: true }),
		}) as Guardrails;
	}

	// --- Message handling -------------------------------------------------------

	/**
	 * Entry point for webview messages. The listener can't await, so a rejection here
	 * would otherwise vanish and leave the tab stuck mid-run with no explanation. `origin` is
	 * which sink sent this — the sidebar webview and the detached Settings tab each pass
	 * their own {@link MessageSink} id when registering their listener (see
	 * `resolveWebviewView`/`openSettingsWindow`), so `resolvePrompt` can tell a losing sink in
	 * a first-answer-wins race apart from the one that actually won.
	 */
	private dispatchMessage(message: WebviewToHost, origin: string): void {
		// A frame that is not an object with a string `type` is not a message; reading
		// `.sessionId` off it in the failure handler below would itself throw, unhandled.
		if (typeof message !== 'object' || message === null || typeof (message as { type?: unknown }).type !== 'string') {
			return;
		}
		// The Phase 7c idle-disconnect sweep's "the desktop user is present" signal — see
		// `localActivityHandler`'s own doc for why this specific origin, not remote traffic.
		if (origin === WEBVIEW_SINK_ID) {
			this.localActivityHandler?.();
		}
		void this.handleMessage(message, origin).catch(err => {
			if (isAbortError(err)) {
				return;
			}
			const post = this.sessionPost(message.sessionId || 'default');
			post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
			// Only a message that starts a run can have left one tracked. Ending it for any other
			// type let a malformed `steer` from a paired phone mark someone's live run as over while
			// it kept running.
			// Nor may it end one that is still registered: that run ends itself.
			if ((message.type === 'send' || message.type === 'slash') && !this.activeRequests.has(message.sessionId || 'default')) {
				// A no-op unless this session's run was actually tracked (see trackSessionSend).
				this.sessionStore.endRun(message.sessionId || 'default', undefined, 'error');
				post({ type: 'done' });
			}
		});
	}

	private async handleMessage(message: WebviewToHost, origin: string): Promise<void> {
		switch (message.type) {
			case 'ready':
				// This sink just (re)joined: cards it was showing may be gone, but the runs
				// waiting on them are not — replay every still-pending prompt to it instead
				// of settling them as unanswered (see PromptRegistry.settleAllUnanswered's
				// doc for why that only happens on extension deactivate now), and cancel any
				// escalation armed while nothing could show them.
				this.rebindPrompts(origin);
				this.cancelEscalations();
				await this.postConfig();
				this.postHistory();
				this.postSessions();
				// Windowed for a remote sink's own `ready` handshake, full for the local webview
				// — same reasoning as `case 'sync':` just above, and for the same reason: this
				// case is reachable from a remote client too (`pwa/app.js` sends `ready` on
				// connect, and `ready` is REMOTE_ALLOWED), so an unconditional full-transcript
				// broadcast here would defeat `postTranscript`'s windowing exactly as badly as
				// `sync` would have. `postConfig`/`postHistory`/`postSessions`/`postCommands`
				// above stay broadcast — their content is small and identical for every sink
				// regardless of who asked, so origin-routing them buys nothing; the transcript is
				// the one payload here whose size actually depends on the conversation.
				{
					const activeId = this.sessionStore.getActiveId();
					const isLocal = origin === WEBVIEW_SINK_ID;
					const window = this.sessionStore.windowedMessages(activeId, isLocal ? { tailTurns: Infinity, tailBytes: Infinity, events: true } : undefined);
					this.bus.postTo(origin, { type: 'transcript', sessionId: activeId, ...window, ...(isLocal ? { pending: this.sessionStore.getActive().pending } : {}) });
				}
				this.postCommands();
				this.postRemote();
				break;
			case 'deleteHistory':
				// By id, applied to the store — the one copy every later save is made from. The old
				// `saveHistory` wrote the panel's list to disk but could only merge it into the store,
				// so a deleted conversation came back with the next archive save.
				if (message.historyId && this.sessionStore.deleteHistory(message.historyId)) {
					this.forgetEngineChat(message.historyId);
					this.dropCheckpoints(message.historyId, true);
					this.chatFiles.forgetOld(message.historyId);
					this.persistSessionState();
					this.cleanPages();
					this.postHistory();
				}
				break;
			case 'renameHistory':
			case 'pinHistory': {
				const title = typeof message.title === 'string' ? message.title.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_TITLE) : '';
				const change = message.type === 'pinHistory' ? { pinned: message.pinned === true } : { title };
				if (message.historyId && (message.type === 'pinHistory' || title) && this.sessionStore.updateHistory(message.historyId, change)) {
					this.chatFiles.updateClosed(message.historyId, change);
					this.persistSessionState();
				}
				this.postHistory();
				break;
			}
			case 'searchHistory':
				await this.searchHistory(typeof message.query === 'string' ? message.query.slice(0, 200) : '', origin);
				break;
			case 'setSessionModel': {
				// The desktop's model picker belongs to the chat it is shown in.
				const session = message.sessionId ? this.sessionStore.getSession(message.sessionId) : undefined;
				if (session && message.provider && (message.provider === AUTO_PROVIDER || this.registry.getProvider(message.provider))) {
					this.sessionStore.setSessionConfig(session.id, session.mode, message.provider, typeof message.model === 'string' ? message.model.slice(0, 200) : undefined);
					this.persistSessionState(session.id);
				}
				break;
			}
			case 'send':
				if (message.editTurnId !== undefined) {
					await this.handleEditPrompt(message, origin);
				} else {
					await this.handleSend(message, origin);
				}
				break;
			case 'promptResponse':
				this.resolvePrompt(message, origin);
				break;
			case 'requestOpenSettings':
				this.openSettingsWindow();
				break;
			case 'closeSettingsWindow':
				this.settingsPanel?.dispose();
				break;
			case 'stop':
				// `sessionId` is required going forward: a capability that can abort every
				// running chat tab in one shot should not be reachable by omitting a field.
				// `stopAll` below is the explicit, intentional way to get that blast radius.
				if (message.sessionId) {
					this.pauseQueue([message.sessionId]);
					this.activeRequests.get(message.sessionId)?.abort();
				} else {
					this.sessionPost('default')({
						type: 'error',
						message: 'stop requires a sessionId; use stopAll to abort every running chat tab.',
					});
				}
				break;
			case 'stopAll':
				this.pauseQueue([...this.activeRequests.keys()]);
				for (const controller of this.activeRequests.values()) {
					controller.abort();
				}
				break;
			case 'createSession': {
				if (message.worktree === true) {
					await this.createWorktreeSession(asChatMode(message.mode), origin);
					break;
				}
				// `activate: false` is how a phone opens a chat without switching the desktop
				// away from the one it's in — each device keeps its own tab (see pwa/app.js).
				const created = this.sessionStore.createSession(message.activate !== false, asChatMode(message.mode));
				this.persistSessionState();
				this.postSessions();
				this.postTranscript(created.id);
				break;
			}
			case 'switchSession': {
				if (typeof message.sessionId !== 'string' || !message.sessionId) {
					break;
				}
				const result = this.sessionStore.switchSession(message.sessionId);
				if (result.activeChanged) {
					this.persistSessionState();
					this.postSessions();
					this.postTranscript(message.sessionId);
				}
				break;
			}
			case 'closeSession': {
				if (!message.sessionId) {
					break;
				}
				const closing = this.sessionStore.getSession(message.sessionId);
				const release = await this.worktreeOnClose(closing, origin);
				if (release === 'cancel') {
					break;
				}
				if (release === 'remove' && closing?.worktree) {
					// The folder goes, so a chat reopened later must not be tied to it.
					this.sessionStore.appendMessage(closing.id, { role: 'assistant', kind: 'info', content: `This chat's worktree was removed when the chat was closed. Its work is on branch ${closing.worktree.branch}.` });
				}
				const worktreePath = closing?.worktree?.path;
				if (release === 'remove') {
					this.sessionStore.setWorktree(message.sessionId, undefined);
				}
				const result = this.sessionStore.closeSession(message.sessionId);
				// Not only `abortSessionId`: a run still assembling its prompt is not `streaming` yet,
				// but its request is already registered and would otherwise outlive the closed tab.
				// The run and its commands go first: a server still going in a worktree would keep its folder locked.
				this.activeRequests.get(message.sessionId)?.abort();
				void stopOwnerCommands(message.sessionId).then(() => {
					if (release === 'remove' && worktreePath) {
						this.removeSessionWorktree(worktreePath);
					}
				});
				// A chat reopened from History can still undo, unless its files went with the worktree.
				this.dropCheckpoints(message.sessionId, release === 'remove');
				this.allowedReads.delete(message.sessionId);
				this.liveApprovals.delete(message.sessionId);
				this.queueDrains.sessionClosed(message.sessionId);
				this.forgetEngineNotes(message.sessionId);
				this.persistSessionState();
				this.postHistory();
				this.postSessions();
				if (result.activeChanged) {
					this.postTranscript(this.sessionStore.getActiveId());
				}
				break;
			}
			case 'clearSession': {
				if (!message.sessionId) {
					break;
				}
				const result = this.sessionStore.clearSession(message.sessionId);
				if (!result) {
					break;
				}
				this.forgetEngineChat(message.sessionId);
				this.carryCheckpoints(message.sessionId, result.newId);
				this.activeRequests.get(message.sessionId)?.abort();
				this.persistSessionState();
				this.postHistory();
				this.postSessions();
				this.postTranscript(result.newId);
				break;
			}
			case 'restoreSession': {
				if (!message.historyId) {
					break;
				}
				const restored = this.sessionStore.restoreSession(message.historyId, asChatMode(message.mode));
				if (!restored) {
					if (this.sessionStore.getHistory().some(h => h.id === message.historyId)) {
						void vscode.window.showErrorMessage('That chat could not be opened: its file is in use by another program or damaged. Try again in a moment.');
					}
					break;
				}
				this.persistSessionState();
				// The restored entry was spliced out of SessionStore's own history — reflect
				// that removal in the panel, not just the new live tab.
				this.postHistory();
				this.postSessions();
				this.postTranscript(restored.id);
				// Said on opening, not only after the user has written a message it cannot take.
				if (restored.worktree && !this.worktreeThere(restored.worktree.path)) {
					this.bus.postTo(origin, { type: 'info', sessionId: restored.id, message: worktreeGone(restored.worktree.branch) });
				}
				break;
			}
			case 'setMode': {
				if (!message.sessionId || !message.mode || !CHAT_MODE_VALUES.includes(message.mode)) {
					break;
				}
				const session = this.sessionStore.getSession(message.sessionId);
				if (!session) {
					break;
				}
				this.sessionStore.setSessionConfig(message.sessionId, message.mode, session.provider, session.model);
				this.persistSessionState();
				this.postSessions();
				break;
			}
			case 'setEffort':
				if (message.sessionId && (message.effort === 'auto' || isEffort(message.effort))) {
					this.setEffort(message.sessionId, message.effort === 'auto' ? undefined : message.effort);
				}
				break;
			case 'setQueue':
				if (message.sessionId && Array.isArray(message.queue)) {
					let queue = message.queue.filter((entry): entry is string => typeof entry === 'string');
					if (origin !== WEBVIEW_SINK_ID) {
						// The desktop webview drains this queue under the local origin (no
						// approval floor), so a remote client may only remove or reorder
						// what is already queued, never add an entry of its own.
						const remaining = [...(this.sessionStore.getSession(message.sessionId)?.queue ?? [])];
						queue = queue.filter(entry => {
							const at = remaining.indexOf(entry);
							if (at < 0) {
								return false;
							}
							remaining.splice(at, 1);
							return true;
						});
					}
					this.sessionStore.setQueue(message.sessionId, queue);
					if (!queue.length) {
						this.queueDrains.resume(message.sessionId);
					}
					this.persistSessionState();
					this.postSessions();
				}
				break;
			case 'slash':
				if (message.sessionId && typeof message.command === 'string') {
					await this.handleSlashCommand({ ...message, sessionId: message.sessionId, command: message.command }, origin);
				}
				break;
			case 'sync': {
				// Real replay against the per-sink ring (seq-based catch-up) is still Phase 3's
				// multi-sink work per the plan's "Catch-up" section — not built here.
				//
				// Answers only the requesting sink (`bus.postTo`), never broadcasts — `sync` is
				// "catch *me* up", not an invitation to refresh every other connected client too.
				// That distinction matters for the transcript's size, not just correctness: a
				// remote sink resyncing after a network blip gets `SessionStore.windowedMessages`'
				// default tail (this is the actual "enough to render immediately, protect the
				// coalescer/frame cap" case the plan's "Catch-up" section describes) — the local
				// webview gets the whole thing, the same as every other call site now that
				// `postTranscript`'s own default no longer windows its broadcast (see that
				// method's doc for why sending the local sink a tail-only view was a bug, not a
				// feature). Sending the *remote* sink a full multi-hundred-turn transcript here
				// would reintroduce exactly that bug through a different door.
				this.postSyncTo(origin, message.sessionId || this.sessionStore.getActiveId());
				break;
			}
			case 'fetchTranscript': {
				// Backward paging for scroll-up, driven by `before` (an index into the full
				// transcript to page strictly before) and `count`. Answers only the requesting
				// sink — unlike `postTranscript`'s broadcast, one client scrolling its own
				// history back must not overwrite what any other connected client is showing.
				if (message.sessionId) {
					const before = typeof message.before === 'number' ? message.before : 0;
					// Capped: a paired device could otherwise ask for a whole transcript in one frame, past what
					// the relay accepts, and the relay answers an oversized frame by dropping the host's socket.
					const count = typeof message.count === 'number' ? Math.min(Math.max(1, Math.floor(message.count) || 1), MAX_TRANSCRIPT_PAGE) : undefined;
					const page = this.sessionStore.pageMessages(message.sessionId, { before, count });
					this.bus.postTo(origin, { type: 'transcript', sessionId: message.sessionId, ...page });
				}
				break;
			}
			case 'adopt': {
				if (!message.state) {
					break;
				}
				const adopted = adoptLegacyState(message.state, this.sessionDeps);
				this.sessionStore.hydrate({
					sessions: adopted.sessions,
					activeSessionId: adopted.activeSessionId,
					history: adopted.history,
				});
				this.persistSessionState();
				this.postSessions();
				this.postTranscript(this.sessionStore.getActiveId());
				break;
			}
			case 'saveKey':
				if (message.provider && typeof message.key === 'string') {
					if (message.key.trim()) {
						try {
							await this.registry.addApiKey(message.provider, message.key.trim());
						} catch (err) {
							vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
							break;
						}
					} else {
						await this.clearKeyWithEnvNotice(message.provider);
					}
					this.invalidateModelCache(message.provider);
					if (message.key.trim()) { await this.useNewAccount(message.provider); }
					await this.postConfig();
				}
				break;
			case 'saveExtraKeys':
				// Backup keys for round-robin on 401/403/429 — see ProviderRegistry.setExtraApiKeys
				// and providers/resilience.ts. Empty strings/whitespace-only lines are dropped
				// there, so a textarea with trailing blank lines round-trips cleanly.
				if (message.provider && Array.isArray(message.keys)) {
					try {
						await this.registry.setExtraApiKeys(message.provider, message.keys.filter((k): k is string => typeof k === 'string'));
					} catch (err) {
						vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
						break;
					}
					await this.postConfig();
				}
				break;
			case 'clearKey':
				if (message.provider && await this.confirmClearKeys(message.provider)) {
					await this.clearKeyWithEnvNotice(message.provider);
					this.invalidateModelCache(message.provider);
					await this.postConfig();
				}
				break;
			case 'refreshAccounts':
				await this.postConfig();
				break;
			case 'removeAccount':
				if (message.provider && typeof message.accountId === 'string') {
					await this.registry.removeAccount(message.provider, message.accountId);
					this.invalidateModelCache(message.provider);
					await this.postConfig();
				}
				break;
			case 'signIn':
				await this.handleSignIn(message.provider, message.authMethod);
				break;
			case 'setProvider':
				// Persist real providers only; the Auto selection lives in webview state.
				if (message.provider && message.provider !== AUTO_PROVIDER && this.registry.getProvider(message.provider)) {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'defaultProvider', message.provider, vscode.ConfigurationTarget.Global);
					// Explicit, like every sibling setter below (setRole/setBaseUrl/…) — every
					// other connected sink (the desktop panel, a paired remote client) needs to
					// see this switch, not just whichever sink happens to also be subscribed to
					// `onDidChangeConfiguration` right now.
					await this.postConfig();
				}
				break;
			case 'setRole':
				if (message.role && (AUTO_ROLES as string[]).includes(message.role)) {
					await this.router.setConfigured(message.role as AutoRole, message.provider ?? '', message.model ?? '');
					await this.postConfig();
				}
				break;
			case 'setApproval':
				if (message.approval && APPROVAL_LEVELS.includes(message.approval)) {
					const policy = parseApprovalPolicy(message.approval);
					const atDesktop = origin === WEBVIEW_SINK_ID || origin === SETTINGS_SINK_ID;
					this.liveApprovals.forEach(live => live.change(policy, atDesktop));
					await vscode.workspace.getConfiguration('stormcoder').update(
						'guardrails.approval', message.approval, vscode.ConfigurationTarget.Global);
				}
				break;
			case 'savedCommands': {
				// Desktop only (REMOTE_DENIED): the commands allowed for this project, and taking one off the list.
				const { command, dir } = message.forget ?? {};
				if (typeof command === 'string') {
					await this.context.workspaceState.update(SAVED_COMMANDS_KEY, this.savedCommands().filter(c => c.command !== command || c.dir !== (dir ?? '')));
				}
				this.bus.postTo(origin, { type: 'savedCommands', commands: this.savedCommands() });
				break;
			}
			case 'setEngine':
				// Desktop-only (REMOTE_DENIED in src/remote/policy.ts): it can start a download and changes what runs the agent.
				if ((message.engine === 'builtin' || message.engine === 'claude-code') && !this.engineInstalling) {
					await this.chooseEngine(message.engine);
				}
				break;
			case 'installEngine':
				if (!this.engineInstalling) {
					await vscode.commands.executeCommand('stormcoder.engine.installClaude');
				}
				await this.postConfig();
				break;
			case 'setEngineFast': {
				const text = typeof message.text === 'string' ? message.text.trim() : undefined;
				if (text !== undefined && text.length <= 200 && (text === '' || parseTarget(text))) {
					await vscode.workspace.getConfiguration('stormcoder').update('engine.fastModel', text, vscode.ConfigurationTarget.Global);
				}
				// Always answered, accepted or not: the panel shows what the host kept, so it can say so truthfully.
				await this.postConfig();
				break;
			}
			case 'restartApp': {
				// Restarting ends every run in flight; ask first when one is, as a click or a double-click should not cost work.
				const busy = this.activeRequests.size > 0 || this.engineInstalling;
				const go = !busy || await vscode.window.showWarningMessage(
					this.engineInstalling ? 'The Claude Agent SDK is still downloading. Restart anyway?' : 'A chat is still running. Restarting stops it. Restart anyway?',
					{ modal: true }, 'Restart',
				) === 'Restart';
				if (go) {
					await vscode.commands.executeCommand('stormcoder.app.relaunch');
				}
				break;
			}
			case 'setReviewEnabled':
				await vscode.workspace.getConfiguration('stormcoder').update(
					'auto.enableReview', !!message.reviewEnabled, vscode.ConfigurationTarget.Global);
				await this.postConfig();
				break;
			case 'setModel':
				// A known provider only: any other id would create a `stormcoder.<id>.model` setting
				// of the sender's choosing, and a paired phone is allowed to send this message.
				if (message.provider && typeof message.model === 'string' && message.model.length <= 200 && this.registry.getProvider(message.provider)) {
					await this.registry.setModel(message.provider, message.model);
					// See `setProvider`'s own note just above — same gap, same fix.
					await this.postConfig();
				}
				break;
			case 'setCloudflareAccountId':
				if (typeof message.text === 'string') {
					await this.registry.setCloudflareAccountId(message.text);
					// The account id is baked into the base URL (see getBaseUrl), so a stale
					// cached catalog fetched under the old id would keep offering it.
					this.invalidateModelCache('cloudflare');
					await this.postConfig();
				}
				break;
			case 'setBaseUrl':
				if (message.provider && typeof message.text === 'string') {
					await this.registry.setBaseUrl(message.provider, message.text);
					// A different endpoint can serve a different model catalog entirely.
					this.invalidateModelCache(message.provider);
					// The local/self-hosted server is set up by its address, not by a key.
					if (message.provider === 'custom' && message.text.trim()) { await this.useNewAccount('custom'); }
					await this.postConfig();
				}
				break;
			case 'setSystemPrompt':
				if (typeof message.text === 'string') {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'systemPrompt', message.text, vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setMaxTokens':
				if (typeof message.maxTokens === 'number' && Number.isFinite(message.maxTokens) && message.maxTokens > 0) {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'maxTokens', Math.floor(message.maxTokens), vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setRules':
				if (typeof message.text === 'string') {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'rules', message.text, vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setMaxSteps':
				if (typeof message.maxSteps === 'number' && Number.isFinite(message.maxSteps) && message.maxSteps > 0) {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'agent.maxSteps', Math.floor(message.maxSteps), vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setMaxRunMinutes':
				if (typeof message.maxRunMinutes === 'number' && Number.isFinite(message.maxRunMinutes) && message.maxRunMinutes >= 0) {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'agent.maxRunMinutes', Math.floor(message.maxRunMinutes), vscode.ConfigurationTarget.Global);
				}
				break;
			case 'setPreference': {
				// Settings > General's choices. Only these keys, and only a value the setting
				// allows, are ever written: the message names a setting, so it is not trusted to.
				const allowed: Record<string, readonly string[] | 'text'> = {
					'notifications': ['off', 'attention', 'all'],
					'agent.keepAwake': ['whileRunning', 'off'],
					'chat.toolCalls': ['grouped', 'all', 'hideSuccessful'],
					'voice.provider': ['off', 'openai', 'groq', 'custom'],
					'voice.model': 'text',
				};
				const key = typeof message.key === 'string' ? message.key : '';
				const rule = Object.prototype.hasOwnProperty.call(allowed, key) ? allowed[key] : undefined;
				const value = typeof message.choice === 'string' ? message.choice : undefined;
				// From a paired phone this never arrives: `setPreference` is in REMOTE_DENIED. The
				// Settings window is a view of its own, so the sender is not checked against the chat's.
				if (!rule || value === undefined) {
					break;
				}
				if (rule === 'text' ? value.length <= 100 && !/[\u0000-\u001f]/.test(value) : rule.includes(value)) {
					await vscode.workspace.getConfiguration('stormcoder').update(key, value, vscode.ConfigurationTarget.Global);
					await this.postConfig();
				}
				break;
			}
			case 'setMemoryEnabled':
				await vscode.workspace.getConfiguration('stormcoder').update(
					'memory.enabled', !!message.memoryEnabled, vscode.ConfigurationTarget.Global);
				await this.postConfig();
				break;
			case 'setMemoryRecentRuns':
				if (typeof message.memoryRecentRuns === 'number' && Number.isFinite(message.memoryRecentRuns)) {
					await vscode.workspace.getConfiguration('stormcoder').update(
						'memory.recentRuns', Math.min(20, Math.max(0, Math.floor(message.memoryRecentRuns))), vscode.ConfigurationTarget.Global);
					await this.postConfig();
				}
				break;
			case 'setMemoryAutoPropose':
				await vscode.workspace.getConfiguration('stormcoder').update(
					'memory.autoPropose', !!message.memoryAutoPropose, vscode.ConfigurationTarget.Global);
				await this.postMemoryState(origin);
				break;
			case 'memoryList':
				await this.postMemoryState(origin);
				break;
			case 'memoryAdd':
			case 'memoryEdit':
			case 'memoryDelete':
			case 'memoryShare':
			case 'memoryClear':
			case 'memoryProposal': {
				const store = this.memoryStoreFor(message.memoryScope);
				if (!store) {
					await this.postMemoryState(origin, message.memoryScope === 'user' ? 'Your personal memory is not available here.' : 'Open a trusted folder first: project memory lives in it.', true);
					break;
				}
				let outcome: { ok: boolean; message: string };
				if (message.type === 'memoryAdd') {
					const saved = await store.remember(message.memoryType || 'note', message.memoryText ?? '');
					outcome = { ok: saved.saved, message: saved.message };
				} else if (message.type === 'memoryEdit') {
					outcome = await store.update(message.memoryRaw ?? '', {
						...(message.memoryText !== undefined ? { text: message.memoryText } : {}),
						...(message.memoryType !== undefined ? { type: message.memoryType } : {}),
						...(message.memoryPinned !== undefined ? { pinned: message.memoryPinned } : {}),
					});
				} else if (message.type === 'memoryDelete') {
					outcome = await store.remove(message.memoryRaw ?? '');
				} else if (message.type === 'memoryShare') {
					outcome = message.memoryScope === 'user'
						? { ok: false, message: 'Only project notes can be shared.' }
						: await store.share(message.memoryRaw ?? '');
				} else if (message.type === 'memoryProposal') {
					outcome = await store.resolveProposal(message.suggestionId ?? '', !!message.suggestionAccept);
				} else {
					await store.clear();
					outcome = { ok: true, message: 'Cleared.' };
				}
				await this.postMemoryState(origin, outcome.message, !outcome.ok);
				break;
			}
			case 'setDecompose':
				await vscode.workspace.getConfiguration('stormcoder').update(
					'auto.decompose', !!message.decompose, vscode.ConfigurationTarget.Global);
				await this.postConfig();
				break;
			case 'requestPairing':
				// Answers only the sink that asked — see postRemote's own doc for why a
				// pairing code is never broadcast. Denied to remote clients themselves
				// (src/remote/policy.ts): minting a code for a *third* device is a desktop-
				// only action, not something an already-paired phone should be able to do.
				if (!this.pairingHandler) {
					this.postRemote(origin, undefined, undefined,
						'Remote control is not connected yet — enable it and wait for a connection before pairing a device.');
					break;
				}
				try {
					const pairing = await this.pairingHandler();
					this.postRemote(origin, pairing);
				} catch (err) {
					this.postRemote(origin, undefined, undefined, err instanceof Error ? err.message : String(err));
				}
				break;
			case 'setRemoteEnabled':
				// The Settings panel's on/off switch. Desktop-only (REMOTE_DENIED in
				// src/remote/policy.ts): a paired phone must not be able to switch remote off, or on.
				if (message.enabled) {
					await vscode.commands.executeCommand('stormcoder.remoteEnable', { quiet: true });
				} else {
					await vscode.workspace.getConfiguration('stormcoder').update('remote.enabled', false, vscode.ConfigurationTarget.Global);
				}
				// Answers with the real state, so a switch that couldn't turn on (no relay URL in
				// hosted mode) flips back instead of showing "on".
				this.postRemote(origin);
				break;
			case 'listDevices':
				// Desktop-only, like `requestPairing` above — denied to remote clients in
				// src/remote/policy.ts's REMOTE_DENIED: a paired phone must never enumerate the
				// other devices trusted with this room.
				if (!this.devicesHandler) {
					this.postRemote(origin, undefined, undefined,
						'Remote control is not connected yet — enable it and wait for a connection before listing devices.');
					break;
				}
				try {
					const devices = await this.devicesHandler.list();
					this.postRemote(origin, undefined, devices);
				} catch (err) {
					this.postRemote(origin, undefined, undefined, err instanceof Error ? err.message : String(err));
				}
				break;
			case 'revokeDevice':
				// Desktop-only, same reasoning as `listDevices` above — denied to remote clients,
				// including revoking themselves or the desktop's own trust relationship.
				if (!this.devicesHandler || typeof message.deviceId !== 'string' || !message.deviceId) {
					this.postRemote(origin, undefined, undefined,
						'Remote control is not connected, or no device was specified to revoke.');
					break;
				}
				try {
					// Awaited (see `DevicesHandler.revoke`'s own doc), then the list is refreshed
					// and pushed back from right here — the panel used to fire its own follow-up
					// `listDevices` immediately after clicking Revoke, which raced the revoke it
					// was meant to reflect (two independent round trips — a WS control frame and a
					// separate HTTP fetch — with no guaranteed order) and could show the
					// just-revoked device as still active. Doing both steps in this one handler,
					// in order, makes that race impossible instead of just usually-fine.
					await this.devicesHandler.revoke(message.deviceId);
					const devices = await this.devicesHandler.list();
					this.postRemote(origin, undefined, devices);
				} catch (err) {
					this.postRemote(origin, undefined, undefined, err instanceof Error ? err.message : String(err));
				}
				break;
			case 'listModels':
				await this.handleListModels(message.provider, message.refresh === true);
				break;
			case 'mentionSearch':
				await this.handleMentionSearch(message, origin);
				break;
			case 'fileRefs':
				await this.handleFileRefs(message, origin);
				break;
			case 'openFile':
				await this.handleOpenFile(message);
				break;
			case 'attachContext':
				await this.handleAttachContext();
				break;
			case 'attachActive':
				await this.handleAttachActive(origin);
				break;
			case 'pickImages':
				await this.handlePickImages();
				break;
			case 'attachImage':
				this.handleAttachImage(message, origin);
				break;
			case 'applyEdit':
				await this.applyProposal(message.proposalId ?? '');
				break;
			case 'undoRun':
				if (message.sessionId && message.runId) {
					await this.undoLastRun(message.sessionId, origin, message.runId);
				}
				break;
			case 'insertAtCursor':
				await this.handleInsertAtCursor(typeof message.content === 'string' ? message.content : '');
				break;
			case 'testKey':
				await this.handleTestKey(message.provider, origin);
				break;
			case 'slashInline':
				if (message.command && INLINE_KINDS.includes(message.command as InlineKind)) {
					await this.runInline(message.command as InlineKind, message.text || undefined);
				}
				break;
			case 'transcribe':
				await this.handleTranscribe(message, origin);
				break;
			case 'changesRequest':
				await this.postChanges(message.sessionId, origin);
				break;
			case 'usageRequest':
				this.bus.postTo(origin, { type: 'usageReport', report: usageReport(new UsageLog(path.join(this.context.globalStorageUri.fsPath, USAGE_FILE))) });
				break;
			case 'enhancePrompt':
				await this.handleEnhancePrompt(message, origin);
				break;
			case 'listSkills':
				await this.postSkills();
				break;
			case 'setSkill':
				await this.setActiveSkill(message.text || '');
				break;
			case 'toggleSkill':
				await this.toggleSkill(message.text || '');
				break;
			case 'createSkill':
				await vscode.commands.executeCommand('stormcoder.createSkill');
				break;
			case 'steer':
				if (message.sessionId && typeof message.text === 'string' && message.text.trim()) {
					// Nothing will drain this: the run has no agent loop. Hand it back rather
					// than queue it, so the tab can send it as an ordinary follow-up instead
					// of showing it delivered to a run that cannot receive it. Checked here,
					// against the run that is actually in flight, so it also covers the gap
					// between the tab sending and hearing back which shape the run took.
					if (this.steerableRuns.get(message.sessionId) !== (message.runId ?? '')) {
						// To the client that typed it alone: every other one would queue the text as its own,
						// and the desktop would then run a phone's words without the phone's approval floor.
						this.bus.postTo(origin, { type: 'steerRejected', sessionId: message.sessionId, runId: message.runId ?? '', text: message.text.trim(), turnId: message.turnId });
						break;
					}
					// A remote client may only steer a run a remote client started: a local run
					// executes without the remote approval floor, so injecting text into it
					// would be a way around that floor.
					if (origin !== WEBVIEW_SINK_ID && this.runOriginLocal.get(message.sessionId)?.local !== false) {
						this.bus.postTo(origin, { type: 'steerRejected', sessionId: message.sessionId, runId: message.runId ?? '', text: message.text.trim(), turnId: message.turnId });
						break;
					}
					// A turn of the chat from here on: the run after this one has to know of it too.
					const turn = this.sessionStore.appendMessage(message.sessionId, { role: 'user', content: message.text.trim(), steering: true, id: turnIdOf(message), runId: message.runId });
					const queue = this.steerQueues.get(message.sessionId) ?? [];
					queue.push({ runId: message.runId ?? '', text: message.text.trim(), turnId: turn?.id, origin });
					this.steerQueues.set(message.sessionId, queue);
					this.saveSoon(message.sessionId);
					// The steering client echoed it already; every other one should see the
					// correction too, not an agent changing course for no visible reason.
					this.bus.postExcept(origin, { type: 'userTurn', sessionId: message.sessionId, runId: message.runId ?? '', turnId: turn?.id, steering: true, content: message.text.trim(), images: [] });
				}
				break;
			case 'listMcp':
				await this.postMcpStatus();
				break;
			case 'mcpAdd':
				await vscode.commands.executeCommand('stormcoder.mcpAdd');
				break;
			case 'mcpReconnect':
				this.mcp.reconnect();
				await this.postMcpStatus();
				break;
			case 'mcpOpenConfig':
				await vscode.commands.executeCommand('stormcoder.mcpOpenConfig');
				break;
			case 'openExternal':
				// The webview only forwards http(s) and mailto links, but the host does not rely on
				// that: any other scheme (file:, command:, a custom handler) would run something local.
				if (typeof message.url === 'string' && message.url.length <= 4096 && /^(https?:\/\/|mailto:)/i.test(message.url)) {
					await vscode.env.openExternal(vscode.Uri.parse(message.url));
				}
				break;
			default:
				break;
		}
	}

	/**
	 * Runs the sign-in flow for `providerId`: device-flow OAuth for Copilot/Grok, a local
	 * credential import for Kiro, the redirect-URI/native web flow for everything that has
	 * one configured, and a paste-a-key prompt otherwise. Public (not just reached via the
	 * webview's generic `signIn` message) so `extension.ts`'s `stormcoder.signIn` command —
	 * the Command Palette entry point — shares this one implementation instead of
	 * duplicating a second, older dispatch that never learned about the three OAuth-proxy
	 * providers.
	 */
	private readonly signingIn = new Set<string>();

	async handleSignIn(providerId?: string, method?: 'browser' | 'code'): Promise<void> {
		if (!providerId || !this.registry.getProvider(providerId) || this.signingIn.has(providerId)) { return; }
		this.signingIn.add(providerId);
		try {
			if (providerId === 'anthropic' && !method && !this.registry.getAuthUrl(providerId)) {
				const choice = await vscode.window.showQuickPick([
					{ label: 'Sign in with browser', description: 'Recommended — return to Stormcoder automatically', method: 'browser' as const },
					{ label: 'Use authorization code', description: 'Paste the code from the browser', method: 'code' as const },
				], { placeHolder: 'How would you like to add a Claude account?' });
				if (!choice) { return; }
				method = choice.method;
			}
			const provider = this.registry.getProvider(providerId);
			const label = provider?.info.label ?? providerId;
			if (providerId === 'copilot') {
				// Device-flow sign-in against GitHub's own OAuth grant — see CopilotProvider's
				// class doc for what this actually authenticates as and why.
				const result = await signInWithDeviceFlow(label, {
					deviceCodeUrl: CopilotProvider.DEVICE_CODE_URL,
					tokenUrl: CopilotProvider.TOKEN_URL,
					clientId: CopilotProvider.CLIENT_ID,
					scope: CopilotProvider.SCOPE,
				});
				if (result) {
					// Copilot has no separate refresh token to persist — the GitHub device-flow
					// token itself is the long-lived credential; CopilotProvider mints the
					// short-lived wire token from it per request.
					await this.registry.addApiKey(providerId, result.accessToken, await githubAccountLabel(result.accessToken));
					this.invalidateModelCache(providerId);
					vscode.window.showInformationMessage(`${label} connected.`);
				}
			} else if (providerId === 'grok') {
				// A thunk, not a pre-resolved config: OIDC discovery runs INSIDE the progress
				// notification signInWithDeviceFlow opens, so a slow/hanging discovery call
				// still shows a cancel button instead of leaving the click on "Sign in" looking
				// like it did nothing.
				const result = await signInWithDeviceFlow(label, signal => GrokProvider.discoverDeviceFlowConfig(signal));
				if (result) {
					await this.registry.addApiKey(providerId, JSON.stringify({
						accessToken: result.accessToken, refreshToken: result.refreshToken, expiresAt: result.expiresAt,
					}), tokenEmailLabel(result.accessToken, 'Grok account'));
					this.invalidateModelCache(providerId);
					vscode.window.showInformationMessage(`${label} connected.`);
				}
			} else if (providerId === 'kiro') {
				// Not a sign-in flow at all — imports the token Kiro's own IDE/CLI already
				// wrote after a normal sign-in there. See importKiroCredential's doc.
				const credential = await importKiroCredential();
				await this.registry.addApiKey(providerId, credential, tokenEmailLabel(JSON.parse(credential).accessToken, 'Kiro account'));
				this.invalidateModelCache(providerId);
				vscode.window.showInformationMessage(`${label} credential imported.`);
			} else if (providerId === 'web_gemini') {
				// Also not a sign-in flow — there is no credential to obtain, only a Chrome
				// profile directory to point at. Auto-filling the DEFAULT profile's path as
				// the primary key (rather than leaving it blank, which also works — see
				// GeminiWebProvider.profilePath) is what makes "Additional API keys" usable
				// for a second/third Google account: ProviderRegistry.getApiKeys only
				// considers the backup pool once a primary key is actually stored.
				const defaultProfile = defaultChromeProfilePath();
				if (!defaultProfile) {
					vscode.window.showErrorMessage('Gemini (Chrome session) has no default Chrome profile location on this platform (Windows only, for now).');
				} else {
					await this.registry.addApiKey(providerId, defaultProfile, 'Default Chrome profile');
					this.invalidateModelCache(providerId);
					vscode.window.showInformationMessage(
						`${label} will use the default Chrome profile (${defaultProfile}). Add more Google accounts ` +
						'under "Additional API keys" on this card, and enable "stormcoder.webGemini.enabled" in ' +
						'Settings before using it — read the risk in the provider\'s description first.',
					);
				}
			} else if (this.registry.getAuthUrl(providerId) || supportsNativeSignIn(providerId)) {
				// A web auth backend is configured (or the provider has a built-in
				// account login): run the browser round-trip flow.
				const ok = await this.auth.signIn(providerId, method);
				if (ok) {
					this.invalidateModelCache(providerId);
					vscode.window.showInformationMessage(`Signed in to ${provider?.info.label ?? providerId}.`);
				}
			} else {
				// No auth backend configured: guide the user through the provider's own
				// key page in the browser, then capture the key they paste back.
				const keyUrl = provider?.info.apiKeyUrl;
				if (keyUrl) {
					await vscode.env.openExternal(vscode.Uri.parse(keyUrl));
				}
				const key = await vscode.window.showInputBox({
					title: `Sign in to ${provider?.info.label ?? providerId}`,
					prompt: keyUrl
						? `A browser window opened at ${keyUrl}. Sign in there, create an API key, and paste it here.`
						: 'Paste your API key.',
					password: true,
					ignoreFocusOut: true,
					placeHolder: 'Paste API key…',
				});
				if (key?.trim()) {
					await this.registry.addApiKey(providerId, key.trim());
					this.invalidateModelCache(providerId);
					vscode.window.showInformationMessage(`${provider?.info.label ?? providerId} connected.`);
				}
			}
		} catch (err) {
			vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
		} finally {
			this.signingIn.delete(providerId);
		}
		await this.useNewAccount(providerId);
		await this.postConfig();
	}

	/**
	 * After a credential was added: when the chat is still set to a provider that has none, and the
	 * user never chose that one, moves it to the provider just connected. Otherwise the next
	 * message failed with "No API key" for a provider the user has nothing to do with.
	 */
	private async useNewAccount(providerId: string): Promise<void> {
		if (!await this.registry.adoptAsDefault(providerId)) {
			return;
		}
		this.post({ type: 'selectProvider', provider: providerId });
		const label = this.registry.getProvider(providerId)?.info.label ?? providerId;
		void vscode.window.showInformationMessage(`${label} is ready, and new messages go to it.`, 'Open chat').then(choice => {
			if (choice === 'Open chat') { void vscode.commands.executeCommand('stormcoder.view.focus'); }
		});
	}

	/** Records a chat's reasoning effort (undefined is the model's own default) and tells every client. */
	private setEffort(sessionId: string, effort: ReasoningEffort | undefined): void {
		if (this.sessionStore.setEffort(sessionId, effort)) {
			this.persistSessionState();
			this.postSessions();
		}
	}

	/** `/effort`: shows the chat's level, or sets it when the current model takes that one. */
	private effortCommand(sessionId: string, args: string): string {
		const session = this.sessionStore.getSession(sessionId);
		const providerId = session?.provider && session.provider !== AUTO_PROVIDER ? session.provider : this.registry.getDefaultProviderId();
		const model = (session?.provider === providerId && session.model) || this.registry.getModel(providerId);
		const levels = this.registry.effortLevels(providerId, model);
		const names = ['Auto', ...levels.map(level => EFFORT_LABELS[level])].join(', ');
		if (!levels.length) {
			return `${model} has no reasoning effort setting; it always decides for itself.`;
		}
		if (!args) {
			return `Reasoning effort in this chat: **${session?.effort ? EFFORT_LABELS[session.effort] : 'Auto (the model\'s default)'}**. ${model} takes: ${names}. Set it with \`/effort high\`.`;
		}
		const wanted = parseEffort(args);
		if (!wanted || (wanted !== 'auto' && !levels.includes(wanted))) {
			return `"${args.slice(0, 40)}" is not a level ${model} takes. Use one of: ${names}.`;
		}
		this.setEffort(sessionId, wanted === 'auto' ? undefined : wanted);
		return `Reasoning effort for this chat: **${wanted === 'auto' ? 'Auto (the model\'s default)' : EFFORT_LABELS[wanted]}**.`;
	}

	/** Asks before every saved key and sign-in of a provider is removed: a key is never shown again, so it cannot be put back. */
	private async confirmClearKeys(providerId: string): Promise<boolean> {
		const label = this.registry.getProvider(providerId)?.info.label ?? providerId;
		const answer = await vscode.window.showWarningMessage(`Remove every saved account for ${label}?`,
			{ modal: true, detail: 'Its API keys and sign-ins are deleted from this computer. You would have to create or sign in to them again.' }, 'Remove all');
		return answer === 'Remove all';
	}

	/**
	 * Rewrites the user's draft into a sharper prompt via the model and sends it back to the
	 * input. Origin-routed (`bus.postTo`, not the broadcast `post`) since the result fills one
	 * composer — whichever sink typed it — not every connected sink's; see the "remote
	 * control" plan's "Slash commands" section (`/enhance`'s "hybrid" carve-out).
	 */
	private async handleEnhancePrompt(message: WebviewToHost, origin: string): Promise<void> {
		const text = (message.text || '').trim();
		if (!text) {
			return;
		}
		let providerId = message.provider && message.provider !== AUTO_PROVIDER
			? message.provider
			: this.registry.getDefaultProviderId();
		let model = message.model && message.provider !== AUTO_PROVIDER ? message.model : '';
		if (message.provider === AUTO_PROVIDER) {
			const a = await this.router.resolveRole('plan');
			if (!a.ready) {
				this.bus.postTo(origin, { type: 'enhanceError', message: `Can't enhance — ${a.problem}` });
				return;
			}
			providerId = a.providerId;
			model = a.model;
		}
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			this.bus.postTo(origin, { type: 'enhanceError', message: `Unknown provider: ${providerId}` });
			return;
		}
		let apiKey: string | undefined;
		try {
			apiKey = await this.registry.getApiKey(providerId);
		} catch (err) {
			this.bus.postTo(origin, { type: 'enhanceError', message: err instanceof Error ? err.message : String(err) });
			return;
		}
		if (provider.info.requiresApiKey && !apiKey) {
			this.bus.postTo(origin, { type: 'enhanceError', message: `Add an API key for ${provider.info.label} first.` });
			return;
		}
		const controller = new AbortController();
		let out = '';
		try {
			const resolvedModel = model || this.registry.getModel(providerId);
			// Sized like every other request. With the raw configured reservation (8192 by
			// default) this was refused outright on an 8k allowance or an 8k-window model,
			// before the draft itself was even read.
			const budgets = this.budgetsFor(resolvedModel, this.registry.getMaxTokens(), providerId);
			await withProviderResilience(this.registry, providerId, resolvedModel, key => {
				// A retry on a rotated key starts over; text from the failed attempt must not prefix it.
				out = '';
				return streamBudgeted(provider, {
					messages: [
						{ role: 'system', content: ENHANCE_SYSTEM },
						{ role: 'user', content: text },
					],
					model: resolvedModel,
					apiKey: key,
					baseUrl: this.registry.getBaseUrl(providerId),
					maxTokens: budgets.maxTokens,
					contextBudget: budgets.contextBudget,
					signal: controller.signal,
					onToken: delta => { out += delta; },
					onNotice: () => { /* the composer shows only the result */ },
				});
			});
			this.bus.postTo(origin, { type: 'enhancedPrompt', text: out.trim() || text });
		} catch (err) {
			this.bus.postTo(origin, { type: 'enhanceError', message: err instanceof Error ? err.message : String(err) });
		}
	}

	/** Verifies a provider's key works by listing its models, reporting the result inline. */
	private async handleTestKey(providerId?: string, origin: string = WEBVIEW_SINK_ID): Promise<void> {
		if (!providerId) {
			return;
		}
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			this.bus.postTo(origin, { type: 'info', message: `Unknown provider: ${providerId}` });
			return;
		}
		try {
			// Asked in a way that cannot fall back to a built-in list, which would pass a dead login.
			const models = await this.registry.testConnection(providerId, new AbortController().signal);
			this.modelCache.set(providerId, models);
			const message = `${provider.info.label}: connection OK — ${models.length} model${models.length === 1 ? '' : 's'} available.`;
			this.bus.postTo(origin, { type: 'info', message });
			this.bus.postTo(origin, { type: 'testKeyResult', provider: providerId, ok: true, message: `Connected — ${models.length} model${models.length === 1 ? '' : 's'} available.` });
			this.postModels(providerId, models);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			this.bus.postTo(origin, { type: 'info', message: `${provider.info.label}: ${detail}` });
			this.bus.postTo(origin, { type: 'testKeyResult', provider: providerId, ok: false, message: detail });
		}
	}

	/** Inserts a code block at the active editor's cursor (the "Insert" button on code blocks). */
	private async handleInsertAtCursor(content: string): Promise<void> {
		if (!content) {
			return;
		}
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			this.post({ type: 'info', message: 'Open a file to insert the snippet into.' });
			return;
		}
		await editor.edit(builder => builder.insert(editor.selection.active, content));
		await vscode.window.showTextDocument(editor.document);
	}

	private async handleListModels(providerId: string | undefined, refresh: boolean): Promise<void> {
		if (!providerId || !this.registry.getProvider(providerId)) {
			return;
		}
		await this.publishModels(providerId, refresh);
	}

	/** Largest file the paperclip attaches whole; bigger ones should be read by the agent in pages. */
	/** The project's files for `@` mentions, kept briefly so each keystroke does not re-list the repository. */
	private mentionCache: { folder: string; at: number; files: string[]; changed: Set<string> } | undefined;
	private static readonly MENTION_CACHE_MS = 10_000;

	/** The files that may be mentioned in `folder`: the project's, minus anything protected. */
	private async mentionableFiles(folder: string): Promise<{ files: string[]; changed: Set<string> }> {
		const cached = this.mentionCache;
		if (cached && cached.folder === folder && Date.now() - cached.at < ChatViewProvider.MENTION_CACHE_MS) {
			return cached;
		}
		const found = await mentionFiles(folder);
		const protectedPaths = loadGuardrails().protectedPaths;
		const files = mentionable(found.files, protectedPaths);
		const changed = new Set(found.changed.filter(f => !isSensitive(f, protectedPaths)));
		this.mentionCache = { folder, at: Date.now(), files, changed };
		return { files, changed };
	}

	/** Answers the composer's `@` list: the best few files for what has been typed. Local window only. */
	private async handleMentionSearch(message: WebviewToHost, origin: string): Promise<void> {
		const reply = (items: string[], error?: string) => this.bus.postTo(origin, { type: 'mentionResults', mentionRequest: message.mentionRequest, items, error });
		// A worktree chat mentions the files it works on, not the project's copies of them.
		const worktree = message.sessionId ? this.sessionStore.getSession(message.sessionId)?.worktree : undefined;
		const folder = worktree && fs.existsSync(worktree.path) ? worktree.path : projectFolders()?.[0]?.uri.fsPath;
		if (origin !== WEBVIEW_SINK_ID || !folder || !vscode.workspace.isTrusted) {
			return reply([], folder ? 'Trust this folder to mention its files.' : 'Open a project folder to mention its files.');
		}
		try {
			const { files, changed } = await this.mentionableFiles(folder);
			const query = typeof message.mentionQuery === 'string' ? message.mentionQuery.slice(0, 200) : '';
			reply(rankFiles(files, query, undefined, changed));
		} catch (err) {
			reply([], err instanceof Error ? err.message : String(err));
		}
	}

	private static readonly ATTACH_MAX_BYTES = 300_000;

	/**
	 * With no editor to take "the active file" from, the paperclip asks which file to attach.
	 * Binary and oversized files are refused with the reason, not truncated silently.
	 */
	private async attachPickedFile(): Promise<void> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri;
		const picked = await vscode.window.showOpenDialog({
			title: 'Attach a file as context', canSelectFiles: true, canSelectFolders: false, canSelectMany: false, defaultUri: root,
		});
		const uri = picked?.[0];
		if (!uri) {
			return;
		}
		const name = vscode.workspace.asRelativePath(uri);
		try {
			const bytes = await vscode.workspace.fs.readFile(uri);
			if (bytes.byteLength > ChatViewProvider.ATTACH_MAX_BYTES) {
				this.post({ type: 'info', message: `${name} is ${Math.round(bytes.byteLength / 1024)} KB — too large to attach whole. Ask the agent to read the part you need.` });
				return;
			}
			if (bytes.subarray(0, 8000).includes(0)) {
				this.post({ type: 'info', message: `${name} looks like a binary file, so it was not attached.` });
				return;
			}
			const text = Buffer.from(bytes).toString('utf8');
			this.bus.postTo(WEBVIEW_SINK_ID, { type: 'context', context: { label: name, content: `File: ${name}\n\n${text}` } });
		} catch (err) {
			this.post({ type: 'info', message: `Could not read ${name}: ${err instanceof Error ? err.message : String(err)}` });
		}
	}

	private async handleAttachContext(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			await this.attachPickedFile();
			return;
		}
		const sel = editor.selection;
		const hasSelection = !sel.isEmpty;
		const text = hasSelection ? editor.document.getText(sel) : editor.document.getText();
		const name = vscode.workspace.asRelativePath(editor.document.uri);
		const label = hasSelection ? `${name} (selection)` : name;
		// Local-only, not `this.post`'s broadcast: unlike `handleAttachActive` just below (the
		// deliberate remote-safe equivalent — `postTo` the requesting sink alone, truncated),
		// this reads the *desktop's* current active editor with no size cap at all — the whole
		// file, if nothing is selected. `attachContext` is `REMOTE_DENIED` for exactly this
		// reason; broadcasting its reply would have handed a remote sink the same content the
		// denied request type exists to keep from it, and — since the field here is
		// `context.content`, not a top-level `content`/`preview` — with none of `RemoteSink`'s
		// own truncation applying either.
		this.bus.postTo(WEBVIEW_SINK_ID, {
			type: 'context',
			context: { label, content: `File: ${name} (${editor.document.languageId})\n\n${text}` },
		});
	}

	/**
	 * The composer's "Attach image" button. VS Code's own open dialog rather than a browser
	 * file input inside the webview: it is the dialog the rest of the editor uses, and reading
	 * through `workspace.fs` works the same in a remote workspace, where the files are not on
	 * this machine's disk at all. Reading and typing the files is `readPickedImages`'s job; the
	 * reply goes to the desktop webview alone — `pickImages` is `REMOTE_DENIED`, and these are
	 * local files. The webview does the resizing and the per-message cap, exactly as it does
	 * for a pasted screenshot.
	 */
	private async handlePickImages(): Promise<void> {
		// A second click while the dialog is up is not a second request: without this it queued
		// behind the first and opened another dialog the moment the first one closed.
		if (this.pickingImages) {
			return;
		}
		this.pickingImages = true;
		try {
			const uris = await vscode.window.showOpenDialog({
				canSelectMany: true,
				openLabel: 'Attach',
				title: 'Attach Images',
				filters: { Images: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
			});
			if (!uris?.length) {
				return;
			}
			const { images, skipped } = await readPickedImages(uris, vscode.workspace.fs);
			this.bus.postTo(WEBVIEW_SINK_ID, { type: 'pickedImages', images, skipped });
		} finally {
			this.pickingImages = false;
		}
	}

	/**
	 * Phase 6c: the remote-safe read of the active editor. Same read as
	 * {@link handleAttachContext} — active editor, selection-or-whole-file, relative path,
	 * language id — but never broadcasts: it replies only to the sink that asked
	 * (`bus.postTo`), and truncates its content to {@link ATTACH_ACTIVE_MAX_CHARS} the way the
	 * local `context` message does not need to. See `src/remote/policy.ts`'s `attachContext`
	 * entry for why that type stays denied while this one is `REMOTE_ALLOWED`. Reuses the
	 * existing `context` message type for its reply — the `label` field already computed above
	 * is the "resolved path echoed back" the plan calls for, so no new field is needed.
	 */
	private async handleAttachActive(originSinkId: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			this.bus.postTo(originSinkId, { type: 'error', message: 'No active editor to attach.' });
			return;
		}
		const sel = editor.selection;
		const hasSelection = !sel.isEmpty;
		const text = hasSelection ? editor.document.getText(sel) : editor.document.getText();
		const name = vscode.workspace.asRelativePath(editor.document.uri);
		const label = hasSelection ? `${name} (selection)` : name;
		const full = `File: ${name} (${editor.document.languageId})\n\n${text}`;
		const content = full.length > ATTACH_ACTIVE_MAX_CHARS
			? full.slice(0, ATTACH_ACTIVE_MAX_CHARS) + '\n… [truncated for remote]'
			: full;
		this.bus.postTo(originSinkId, { type: 'context', context: { label, content } });
	}

	/**
	 * Phase 6c: handles one `attachImage` chunk. Thin glue around {@link UploadAssembler} (the
	 * pure, `vscode`-free reassembly logic lives in `src/remote/attachments.ts` so it is
	 * testable without a `vscode` stub) — this method's only job is validating the wire shape,
	 * feeding the chunk in, and turning the result into a `SessionStore` write or a reply to
	 * the origin sink. A malformed chunk (missing/wrong-typed fields) is rejected the same way
	 * the assembler itself rejects a cap breach: an `error` to the origin, nothing stored.
	 */
	private handleAttachImage(message: WebviewToHost, originSinkId: string): void {
		if (typeof message.sessionId !== 'string' || !message.sessionId || typeof message.uploadId !== 'string' || !message.uploadId || typeof message.index !== 'number'
			|| typeof message.total !== 'number' || typeof message.chunk !== 'string') {
			this.bus.postTo(originSinkId, { type: 'error', message: 'Malformed attachImage chunk.' });
			return;
		}
		const chunk: AttachImageChunk = {
			sessionId: message.sessionId,
			uploadId: message.uploadId,
			index: message.index,
			total: message.total,
			chunk: message.chunk,
			mimeType: message.mimeType,
		};
		const result = this.uploadAssembler.addChunk(chunk);
		if (result.status === 'progress') {
			return;
		}
		if (result.status === 'rejected') {
			this.bus.postTo(originSinkId, { type: 'error', message: `Image upload failed: ${result.reason}` });
			return;
		}
		// The host, not the requesting client, owns where this lands — see
		// SessionState.pendingImages' doc. handleSend merges it into the next appended turn.
		this.sessionStore.addPendingImages(result.sessionId, [result.image]);
		this.bus.postTo(originSinkId, { type: 'attachOk', uploadId: message.uploadId });
	}

	/**
	 * Clears the stored secret for a provider. If an environment variable is also set for
	 * it, that still wins on the next lookup (see {@link ProviderRegistry.getApiKey}), so we
	 * tell the user rather than letting the panel silently keep reporting the key as set.
	 */
	private async clearKeyWithEnvNotice(providerId: string): Promise<void> {
		await this.registry.clearApiKey(providerId);
		if (this.registry.hasEnvKey(providerId)) {
			const provider = this.registry.getProvider(providerId);
			this.post({
				type: 'info',
				message: `${provider?.info.label ?? providerId} is still using the API key from its environment variable. Unset that environment variable (and restart) to fully clear it.`,
			});
		}
	}

	/**
	 * Applies a stored Edit-mode proposal to the file it was made for.
	 *
	 * The target is the one snapshotted when the request was sent, never whatever the view
	 * happens to hold now: that used to be a single field every send reset, so with tabs
	 * streaming in parallel an edit proposed for one file could be written over another, or
	 * silently dropped. And the file must still be what the model saw. If it changed since,
	 * an automatic apply stands down (the user reviews and presses Apply), a range edit is
	 * refused outright unless its text is untouched (the range may now cover other code), and
	 * a whole-file replacement asks first, since it would overwrite those changes.
	 *
	 * `auto` is Edit mode's own apply at the end of the reply; `post` reports into its tab.
	 */
	private async applyProposal(proposalId: string, auto = false, post?: SessionPost): Promise<void> {
		const proposal = this.editProposals.get(proposalId);
		if (!proposal) {
			vscode.window.showWarningMessage('This proposed edit is no longer available (it was already applied, or the window reloaded).');
			return;
		}
		const { target, content } = proposal;
		const name = vscode.workspace.asRelativePath(target.uri);
		try {
			const doc = await vscode.workspace.openTextDocument(target.uri);
			const wholeRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
			const range = target.range ?? wholeRange;
			const unchanged = doc.version === target.version || doc.getText(range) === target.original;
			if (!unchanged) {
				if (auto) {
					post?.({ type: 'info', message: `${name} changed while the model was working, so the edit was not applied automatically. Review it and press Apply to use it.` });
					return;
				}
				if (target.range) {
					vscode.window.showWarningMessage(`The selected code in ${name} changed after the action started, so this edit can't be placed safely. Run the action again.`);
					return;
				}
				const choice = await vscode.window.showWarningMessage(
					`${name} changed after this edit was proposed. Applying it replaces the whole file, including those changes. Apply anyway?`,
					{ modal: true }, 'Apply Anyway');
				if (choice !== 'Apply Anyway') {
					return;
				}
			}
			const originalLength = doc.getText().length;
			// A whole-file replacement that's drastically shorter than the original is the
			// signature of a truncated model response slipping past the fence-balance check
			// (e.g. the model closed the block early with a "// ... rest unchanged" comment).
			if (!target.range && originalLength > 200 && content.length < originalLength * 0.4) {
				const choice = await vscode.window.showWarningMessage(
					`The proposed content for ${name} is only ${Math.round(content.length / originalLength * 100)}% of the file's current size. This can mean the model's response was truncated. Apply anyway?`,
					{ modal: true }, 'Apply Anyway');
				if (choice !== 'Apply Anyway') {
					return;
				}
			}
			const edit = new vscode.WorkspaceEdit();
			edit.replace(target.uri, range, content);
			// `applyEdit` reports failure by resolving false (a read-only file, a document the
			// editor refused to change), not by throwing — ignoring it announced "Applied".
			if (!await vscode.workspace.applyEdit(edit)) {
				vscode.window.showErrorMessage(`Could not apply the edit to ${name}: the editor refused the change.`);
				return;
			}
			this.editProposals.delete(proposalId);
			await vscode.window.showTextDocument(doc);
			vscode.window.showInformationMessage(`Applied changes to ${name} (Undo in the editor reverts them).`);
		} catch (err) {
			vscode.window.showErrorMessage(`Could not apply edit: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/**
	 * The file (and, for an inline action, the range) an Edit-mode request is about, snapshotted
	 * as the request is sent. Undefined outside Edit mode, or with no editor to edit.
	 */
	private takeEditTarget(mode: ChatMode, inline: boolean): EditTarget | undefined {
		const pending = inline ? this.pendingInlineTarget : undefined;
		if (inline) {
			this.pendingInlineTarget = undefined;
		}
		if (mode !== 'edit') {
			return undefined;
		}
		if (inline) {
			return pending;
		}
		const doc = vscode.window.activeTextEditor?.document;
		return doc ? { uri: doc.uri, version: doc.version, original: doc.getText() } : undefined;
	}

	/**
	 * Binds a session id (chat tab) and a run id into every message of a send pipeline.
	 * The run id lets the webview ignore stragglers from a superseded run: without it a
	 * cancelled run's trailing `done` would end the run that replaced it, blanking the
	 * bubble and re-enabling Send while the new answer was still streaming.
	 */
	/**
	 * Catches one sink up: every tab's metadata, then `sessionId`'s transcript — whole for the
	 * local webview, the default tail for a remote one (see `case 'sync':` for why).
	 */
	private postSyncTo(origin: string, sessionId: string): void {
		const isLocal = origin === WEBVIEW_SINK_ID;
		this.bus.postTo(origin, { type: 'sessions', ...this.sessionList(isLocal) });
		const window = this.sessionStore.windowedMessages(sessionId, isLocal ? { tailTurns: Infinity, tailBytes: Infinity, events: true } : undefined);
		this.bus.postTo(origin, { type: 'transcript', sessionId, ...window, ...(isLocal ? { pending: this.sessionStore.getSession(sessionId)?.pending ?? null } : {}) });
	}

	private sessionPost(sessionId: string, runId = ''): SessionPost {
		return m => {
			const extra = this.record(sessionId, runId, m);
			if (m.type === 'done') {
				this.queueDrains.runFinished(sessionId, runId);
			}
			this.post({ ...m, ...extra, sessionId, runId });
		};
	}

	/**
	 * Keeps what a run posts in the chat's own transcript. The client that draws it is not the only
	 * reader: a tab switch, a restart and a second device all start from what is kept here, and
	 * whatever was only drawn (an error, a tool card, the first half of a stopped reply) was gone
	 * after one. Returns what to add to the message, so the client's copy has the same id.
	 */
	private record(sessionId: string, runId: string, m: Record<string, unknown> & { type: string }): { turnId?: string } {
		const session = this.sessionStore.getSession(sessionId);
		// A superseded run's stragglers are ignored by the clients, so they are not kept either.
		if (!session || (runId && session.runId !== undefined && session.runId !== runId)) {
			return {};
		}
		const store = this.sessionStore;
		const run = runId || undefined;
		const text = (value: unknown): string => typeof value === 'string' ? value : '';
		/** An info or error line; returns its id. */
		const notice = (kind: 'info' | 'error'): string | undefined => {
			if (kind === 'error') {
				store.keepPending(sessionId, run, 'error'); // what had been said before it failed comes first
			}
			return store.appendMessage(sessionId, {
				role: 'assistant', kind, content: text(m.message), runId: run, ...(m.action === 'continue' ? { action: 'continue' } : {}),
				...(m.switchModel ? { switchModel: m.switchModel as TranscriptEntry['switchModel'] } : {}),
			})?.id;
		};
		const keep: Record<string, () => string | undefined | void> = {
			token: () => store.appendPending(sessionId, text(m.delta)),
			// The step's full text follows as a turn (see `recordAssistantTurn`).
			agentStepStart: () => store.clearPending(sessionId),
			agentStepEnd: () => store.clearPending(sessionId),
			toolStart: () => store.appendEvent(sessionId, run, {
				type: 'tool', id: text(m.id), name: text(m.name), args: m.args as Record<string, unknown>, running: true,
				...(m.parentCallId ? { parentCallId: text(m.parentCallId) } : {}),
			}),
			toolEnd: () => store.finishTool(sessionId, text(m.id), text(m.result), m.isError === true,
				typeof m.diff === 'string' ? { diff: m.diff, added: Number(m.added) || 0, removed: Number(m.removed) || 0 } : undefined),
			checkpoint: () => {
				if (Array.isArray(m.stats)) {
					store.appendEvent(sessionId, run, { type: 'changes', runId: text(m.checkpointRunId), files: m.stats as ChangedFile[] });
				}
			},
			autoPhase: () => store.appendEvent(sessionId, run, { type: 'phase', label: text(m.label), provider: text(m.provider), model: text(m.model), source: text(m.source) }),
			autoSummary: () => {
				const phases = m.phases as TranscriptEntry['phases'];
				return store.appendMessage(sessionId, {
					role: 'assistant', kind: 'auto', phases, runId: run,
					content: `Models used: ${(phases ?? []).map(p => `${p.label ?? p.role}: ${p.provider} · ${p.model}`).join('; ')}`,
				})?.id;
			},
			todos: () => store.setTodos(sessionId, Array.isArray(m.items) ? m.items as SessionTodo[] : []),
			steerable: () => store.setSteerable(sessionId, m.steerable === true),
			info: () => notice('info'),
			error: () => notice('error'),
		};
		if (m.type === 'done') {
			const began = this.runBegan.get(sessionId);
			this.runBegan.delete(sessionId);
			store.appendEvent(sessionId, run, { type: 'run', ...(began === undefined ? {} : { ms: Date.now() - began }) });
			this.persistSessionState(sessionId);
			return {};
		}
		if (!Object.prototype.hasOwnProperty.call(keep, m.type)) {
			return {};
		}
		const turnId = keep[m.type]();
		this.saveSoon(sessionId);
		return turnId ? { turnId } : {};
	}

	/** Answers whoever asked, in the chat. What the desktop is told stays in the transcript; a phone's answer is its own. */
	private tell(origin: string, sessionId: string, message: string): void {
		const kept = origin === WEBVIEW_SINK_ID ? this.record(sessionId, '', { type: 'info', message }) : {};
		this.bus.postTo(origin, { type: 'info', sessionId, message, ...kept });
	}

	/**
	 * Hands back a message that was not accepted, to the desktop window that already shows it: the
	 * window takes the turn out again and, with `restore`, puts its text back in the box.
	 */
	private rejectTurn(message: WebviewToHost, origin: string, restore: boolean, why?: string, extra: Record<string, unknown> = {}): void {
		const sessionId = message.sessionId ?? '';
		if (origin === WEBVIEW_SINK_ID) {
			this.bus.postTo(WEBVIEW_SINK_ID, { type: 'turnRejected', sessionId, runId: message.runId ?? '', turnId: message.turnId ?? '', text: message.text ?? '', editTurnId: message.editTurnId ?? '', restore });
		}
		this.postSyncTo(origin, sessionId);
		if (why) {
			this.bus.postTo(origin, { type: 'error', sessionId, message: why, ...extra });
		}
	}

	/** Sends already running inside their chat's folder; see the top of {@link handleSend}. */
	private readonly scopedSends = new WeakSet<WebviewToHost>();

	private async handleSend(message: WebviewToHost, origin: string, how: SendOptions = {}): Promise<void> {
		// Every run starts here, whoever asked for it: the composer, a queued follow-up, a
		// slash command (`/agent …`, `/init`, `/review`), a paired phone, another chat's agent.
		// So this is where a worktree chat's run is put in its worktree, and any other chat's
		// in the project, once, before anything resolves a path.
		if (!this.scopedSends.has(message)) {
			this.scopedSends.add(message);
			const worktree = message.sessionId ? this.sessionStore.getSession(message.sessionId)?.worktree : undefined;
			if (worktree && !this.worktreeThere(worktree.path) && origin === WEBVIEW_SINK_ID) {
				return this.rejectTurn(message, origin, true, worktreeGone(worktree.branch));
			}
			return this.inSessionFolder(message.sessionId, message.runId, () => this.handleSend(message, origin, how));
		}
		const requestedMode: ChatMode = asChatMode(message.mode);
		const sessionId = message.sessionId || 'default';
		// A second client's drain of the same queue after the same `done` (see QueueDrainGate):
		// refused before anything is posted or appended, and that client — which has already
		// echoed the turn locally — is resynced to the run the first drain started.
		const wasPaused = this.queueDrains.isPaused(sessionId);
		if (!this.queueDrains.admit(sessionId, message.fromQueue === true, origin === WEBVIEW_SINK_ID)) {
			this.rejectTurn(message, origin, false);
			return;
		}
		if (wasPaused) {
			this.postSessions(); // the pause ended with this send; every client shows it
		}
		// Resolved once, here, for this run — never re-derived per tool call (see
		// `applyApprovalFloor`'s doc for why that matters). Both the plain Agent path below
		// and the read-only tool loop share it; the Auto path gets its own call inside
		// `handleAutoSend`, from the same `origin` this call received.
		const guardrails = this.guardrailsForRun(origin, sessionId);
		// The webview mints the id when it starts the run so it can fence messages from
		// the moment it sends; the fallback covers programmatic sends (inline actions).
		const runId = message.runId || newRunId();
		this.queueDrains.runStarted(sessionId, runId);
		this.runOriginLocal.set(sessionId, { runId, local: origin === WEBVIEW_SINK_ID });
		// `seedSession` is unconditional (not gated on the session already being known) so a
		// programmatic/inline send that never went through `createSession` still has somewhere
		// to append into — it is a no-op for a session the store already has, mode included:
		// see its doc.
		this.sessionStore.seedSession(sessionId, requestedMode);
		// Registered before anything is awaited, so Stop, Close and Clear work from the first
		// moment. A re-send in the same tab supersedes that tab's previous request; other tabs run on.
		this.activeRequests.get(sessionId)?.abort();
		const controller = new AbortController();
		this.activeRequests.set(sessionId, controller);
		this.sessionStore.beginRun(sessionId, requestedMode, runId);
		this.runBegan.set(sessionId, Date.now());
		const post = this.sessionPost(sessionId, runId);
		// Tells a client that didn't send `runId` (a remote client, once one exists) what run
		// this is, right after the id is settled — see the plan's "New message types".
		post({ type: 'runStart', mode: requestedMode });
		// Every one of these bails out ahead of the try/finally below, so the run's
		// steerability has to be forgotten here or a failed send would leave the tab
		// marked steerable for a run that never started.
		const endEarly = (error?: Record<string, unknown> & { type: string }): void => {
			if (this.activeRequests.get(sessionId) !== controller) {
				return; // superseded: the tab belongs to the run that replaced this one
			}
			this.activeRequests.delete(sessionId);
			this.clearSteerable(sessionId, runId);
			this.endSessionRun(sessionId, runId);
			if (error) {
				post(error);
			}
			post({ type: 'done' });
		};
		const fail = (text: string) => endEarly({ type: 'error', message: text });
		/** Ends a run the user stopped (or whose tab was closed) while it was still being prepared. */
		const stoppedEarly = (): boolean => {
			if (controller.signal.aborted) {
				endEarly();
			}
			return controller.signal.aborted;
		};

		// Files named with `@` are read here, once, into the turn's attached context. Only the local
		// window's composer sends them; anything else keeps the words and the agent reads the file itself.
		if (message.mentions?.length) {
			const mentioned = message.mentions;
			message.mentions = undefined;
			// The run's own folder: a worktree chat's files are the ones in its worktree.
			const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			if (origin === WEBVIEW_SINK_ID && folder && vscode.workspace.isTrusted) {
				const built = await buildMentionContext(folder, mentioned, [...new Set([...DEFAULT_PROTECTED_PATHS, ...guardrails.protectedPaths])], message.context);
				message.context = built.context;
				if (stoppedEarly()) {
					return;
				}
				for (const note of built.notes) { post({ type: 'info', message: note }); }
			}
		}
		// Edit mode auto-applies the model's reply directly to whatever file
		// `resolveContext`/`runStreaming` resolve as `editTarget` (the *desktop's* current
		// active editor) — with no approval prompt at all (see `applyProposal`'s own doc;
		// this bypasses the whole guardrails/approval-floor system entirely, which only gates
		// the Agent tool loop). It was only ever meant to be reachable from `runInline`'s own
		// local-only trigger — a right-click command, or one of the five `SLASH_INLINE`
		// commands (note: the *slash command* `/edit` is a legacy alias for the `plan` mode,
		// not this one — see `session/slash.ts`'s `runSlash`; only `runInline`'s own `isEdit`
		// branch ever sets the raw `'edit'` `ChatMode`). `setMode` and `send` are both
		// `REMOTE_ALLOWED` and neither re-checked this, so nothing stopped a remote client from
		// sending `mode: 'edit'` directly and getting the developer's currently-open file
		// silently rewritten. Checked once here, ahead of both the Auto-routed path
		// (`handleAutoSend`, which derives its own role from this same `requestedMode`) and the
		// direct path below — `runStreaming` itself has no `origin` to check this against.
		if (requestedMode === 'edit' && origin !== WEBVIEW_SINK_ID) {
			fail('Edit mode isn\'t available from a remote device.');
			return;
		}

		// Since the ownership flip, `send` carries only the new turn's own text/images, not
		// the whole conversation (`message.messages` is a legacy fallback below, kept for a
		// pre-migration client — the webview itself never sends it, see test-webview.mjs's
		// assertion that its `send` literal has no `messages:` field). So the new turn has to
		// be appended into the store here, once, before either send path reads history back
		// out of it — otherwise `sendableMessages` returns exactly what it held *before* this
		// message arrived and the model never sees what the user just typed. Placed ahead of
		// the Auto branch so both paths get it from this one call, not two copies of it.
		// A remote client can attach via the chunked `attachImage` upload (Phase 6c) and also
		// type a caption in the same composer before hitting send with `message.images` empty
		// — the images went via a separate channel, not inline on `send`. Both are merged into
		// the one appended turn rather than the pending queue silently winning or losing.
		const pendingImages = this.sessionStore.takePendingImages(sessionId);
		this.uploadAssembler.release(sessionId);
		// Inline images from anything but the desktop webview skip the chunked-upload caps, so
		// they get the same ones here (count, size, real image type, valid base64).
		let inline = message.images ?? [];
		if (origin !== WEBVIEW_SINK_ID) {
			const checked = sanitizeInlineImages(inline);
			inline = checked.images;
			if (checked.dropped) {
				this.bus.postTo(origin, { type: 'error', message: `${checked.dropped} attached image(s) were not accepted (up to 5 JPEG, PNG, GIF or WebP images under 5MB).` });
			}
		}
		const images = [...inline, ...(pendingImages ?? [])];
		if (message.text || images.length) {
			const attached = message.context;
			this.appendUserTurn(sessionId, {
				role: 'user', content: message.text ?? '', runId, id: turnIdOf(message),
				...(images.length ? { images } : {}),
				// Kept with the turn, so the next question about it still has it.
				...(attached && typeof attached.content === 'string' && attached.content
					? { attachments: [{ label: String(attached.label || 'Attachment').slice(0, 200), content: attached.content.slice(0, MAX_ATTACHMENT_CHARS) }] } : {}),
				...(message.fromEditor === true && origin === WEBVIEW_SINK_ID ? { fromEditor: true } : {}),
			}, how.unechoed ? undefined : origin);
		}

		// With the Claude Code engine selected at start, every chat goes through it: Auto and the
		// built-in loop are never reached, so a turn costs one model path, not two.
		// The engine declines (returns false, having changed nothing) when it cannot start or the message
		// is an editor feature; the built-in agent then serves it, so the app keeps working either way.
		if (this.engineHost.enabled && await this.handleEngineSend(requestedMode, message, sessionId, runId, origin, post, guardrails, fail, controller, how)) {
			return;
		}
		// This message goes to the built-in agent (the engine is off, or it declined). The harness will not have seen
		// it, so the engine session saved for this chat is stale; forget it and the next engine turn starts from the
		// chat's history instead of resuming a conversation that is missing this turn and its file changes.
		if (this.engineSessions.has(sessionId)) {
			this.rememberEngineSession(sessionId, undefined);
		}

		if (message.provider === AUTO_PROVIDER) {
			await this.handleAutoSend(requestedMode, message, sessionId, runId, origin, controller, how);
			return;
		}

		// The store is the source of truth once it knows this session — which, after the
		// append above, includes the turn this very message is delivering. `message.messages`
		// is a legacy fallback only: the current webview never sends it (see the note above).
		const fromStore = this.sessionStore.getSession(sessionId) ? this.sessionStore.sendableMessages(sessionId) : undefined;
		// A greeting has no task in it to hand a write-capable tool loop: Agent mode would
		// otherwise let a model spend a step listing the workspace before saying hello, or
		// — as seen with Mistral — read "hi" itself as a task and start acting on something
		// nobody asked for. Answered as Ask instead, same as handleAutoSend already does for
		// Auto. An acknowledgement ("ok", "sounds good") is deliberately excluded: it usually
		// means *proceed with what you just proposed*, so downgrading it would answer an
		// approval by silently doing nothing.
		let history: ChatMessage[] = this.sanitizeHistory(fromStore ?? message.messages ?? []);
		const request = history.at(-1);
		const talkKind = !message.context && request?.role === 'user' && !request.images?.length
			? smallTalkKind(request.content) : undefined;
		const greeting = requestedMode === 'agent' && talkKind === 'greeting';
		const mode: ChatMode = greeting ? 'ask' : requestedMode;

		// Only Agent mode runs a loop that drains steering (runAgent passes the drain in);
		// Ask, Plan and inline Edit do not. Declared before the prompt is assembled so a
		// correction typed during that wait is queued for the loop rather than bounced.
		this.declareSteerable(sessionId, runId, mode === 'agent', post);

		const providerId = message.provider || this.registry.getDefaultProviderId();
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			fail(`Unknown provider: ${providerId}`);
			return;
		}

		if (this.modelCache.isStale(providerId)) {
			void this.publishModels(providerId, false);
		}
		let apiKey: string | undefined;
		try {
			apiKey = await this.registry.getApiKey(providerId, message.model?.trim() || this.registry.getModel(providerId));
		} catch (err) {
			// e.g. an expired web sign-in session that could not be refreshed.
			fail(err instanceof Error ? err.message : String(err));
			return;
		}
		if (stoppedEarly()) {
			return;
		}
		if (provider.info.requiresApiKey && !apiKey) {
			endEarly({
				type: 'error',
				message: `No API key for ${provider.info.label}. Open the Providers panel (gear icon) to add a key or sign in.`,
				needsKey: true,
				provider: providerId,
			});
			return;
		}

		const model = (message.model && message.model.trim()) || this.registry.getModel(providerId);

		// Records this send into the session store — see trackSessionSend's doc. Placed once
		// both `providerId` and `model` are resolved so every send tracked here has a
		// complete config to record.
		this.trackSessionSend(sessionId, how.once ? undefined : requestedMode, providerId, model);

		if (mode === 'agent' && !this.modelToolCapable(providerId, provider, model)) {
			fail(`The model "${model}" doesn't support Agent mode (tool calling). Pick a model marked "tools" in the model menu, or use Ask or Plan.`);
			return;
		}

		if (history.at(-1)?.images?.length && !entrySupportsVision(provider.info, this.modelCache.get(providerId), model)) {
			fail(`The model "${model}" doesn't support image input. Remove the attached image(s) or pick a vision-capable model.`);
			return;
		}
		history = withoutOldImages(history, entrySupportsVision(provider.info, this.modelCache.get(providerId), model));

		const params = {
			model,
			apiKey: apiKey ?? '',
			baseUrl: this.registry.getBaseUrl(providerId),
			maxTokens: this.effectiveMaxTokens(mode, !!message.inline, providerId, model),
			effort: this.registry.effortFor(providerId, model, this.sessionStore.getSession(sessionId)?.effort),
		};

		try {
			// `history`, `request` and `talkKind` were already computed above (needed there
			// to decide the effective mode before steerability is declared). A greeting or a
			// thank-you needs nothing from the workspace either way — handing it the tool loop
			// let a model spend a step listing files before saying hello, and charged every
			// such turn ~1.9k tokens of tool schemas for the privilege.
			const smallTalk = !!talkKind;
			const readTools = (mode === 'ask' || mode === 'plan') && !smallTalk && !!provider.runAgentStep && this.modelToolCapable(providerId, provider, model);
			const contextBudget = this.configuredContextTokens(model, params.maxTokens, providerId);
			const prompts = await this.systemPrompts(mode, !!message.inline, readTools, sessionId, contextBudget);
			const assembled: ChatMessage[] = [{ role: 'system', content: prompts.full }];
			const editTarget = this.takeEditTarget(mode, !!message.inline);
			const context = await this.resolveContext(mode, message.context, contextBudget, editTarget);
			// Throws, with a message that says what to do, when no amount of trimming can make
			// this request fit — far better than a provider refusal after a wasted request.
			const unfittable = unfittableRequest({
				model,
				budget: contextBudget,
				instructions: prompts.compact ?? prompts.full,
				message: request?.content ?? '',
				wholeFile: mode === 'edit' && !message.inline ? context?.content : undefined,
			});
			if (unfittable) {
				throw new Error(unfittable);
			}
			if (context) {
				// Edit mode's file is not reference material but the thing being rewritten whole:
				// it must never be cut to fit (the reply would drop the file's tail), so it is not
				// built as a `contextTurn`, which trimming may cut as a last resort.
				// With tools the model can open the rest itself, so a very large attachment leaves room for that.
				const fitted = mode === 'agent' || readTools ? fitAttachment(context.content, inEstimate(providerId, model, contextBudget) * ATTACHED_SHARE * 4) : { content: context.content };
				if (fitted.note) {
					post({ type: 'info', message: `${fitted.note} The model reads the rest from the files when it needs it.` });
				}
				assembled.push(mode === 'edit'
					? { role: 'user', content: `The file to edit:

${context.content}` }
					: contextTurn(fitted.content));
			}
			const head = assembled.length;
			assembled.push(...history);
			const runIds = this.sessionStore.sendableRunIds(sessionId);
			// The volatile half of the environment snapshot goes as late as it can: everything
			// ahead of it is byte-identical to the previous turn and so still a cache hit,
			// which it would not be if this sat in the system prompt. `history` always has at
			// least the request in it, so this lands before a real message.
			const envTurn = await this.volatileEnvTurn();
			if (envTurn && history.length) {
				assembled.splice(assembled.length - 1, 0, envTurn);
			}
			const prepared = [...assembled];

			// Compact the assembled request, protecting the system prompt, any attached
			// context, and the request itself. The workspace-state turn needs no protection
			// here: it sits next to the request, inside the recent turns compaction keeps
			// verbatim.
			const keepHead = head + 1;
			const messages = await this.compactHistory(
				provider,
				assembled,
				keepHead,
				{ model, apiKey: apiKey ?? '', baseUrl: params.baseUrl, maxTokens: params.maxTokens, signal: controller.signal },
				post,
				sessionId,
				prompts.compact,
			);
			if (mode === 'agent' || readTools) {
				if (messages.length === prepared.length && messages.every((m, i) => m === prepared[i])) {
					this.replayTools(provider, model, sessionId, runIds, messages, head, contextBudget);
				} else {
					// Summarized: the summary speaks for the runs from here on.
					this.toolReplay.forget(sessionId);
				}
			}

			if (mode === 'agent') {
				this.reportStop(post, await this.runAgent(provider, messages, { ...params, signal: controller.signal }, post, sessionId, runId, keepHead, prompts.compact, guardrails), sessionId, runId, providerId, model);
			} else if (readTools) {
				// Ask/Plan get the read-only tool loop when the model can call tools: the
				// model reads/lists/searches whatever files it needs to answer or plan,
				// but has no write or command tools, so it cannot change anything.
				this.reportStop(post, await this.runReadOnlyAgent(provider, messages, { ...params, signal: controller.signal }, post, sessionId, runId, keepHead, prompts.compact, guardrails), sessionId, runId, providerId, model);
			} else {
				await this.runStreaming(provider, messages, { ...params, signal: controller.signal }, mode, post, sessionId, prompts.compact, editTarget);
			}
		} catch (err) {
			// Only a genuine abort is silent. Previously any error was dropped whenever the
			// controller happened to be aborted, which hid real provider failures.
			if (!isAbortError(err)) {
				post({ type: 'error', message: err instanceof Error ? err.message : String(err), ...this.continuable(sessionId, runId), ...this.offerReplacement(err, providerId, model) });
			}
		} finally {
			// Both cleanups are gated on still owning the session: a superseded run's
			// `finally` fires *after* its replacement has started, and an ungated delete
			// would throw away the new run's steering queue.
			// Superseded runs must not close the session out from under their replacement: only the
			// run that still owns it (or one nobody replaced) ends it and announces the result.
			const current = this.activeRequests.get(sessionId);
			const owns = current === undefined || current === controller;
			if (current === controller) {
				this.activeRequests.delete(sessionId);
				// Not after a Stop. The tab sends a returned message as a follow-up, so
				// bouncing one here would start a fresh run out of the press that was meant
				// to end all of it. Aborted, the text simply stays in the transcript.
				if (!controller.signal.aborted) {
					this.bounceUndelivered(sessionId, runId);
				}
				this.steerQueues.delete(sessionId);
			}
			this.clearSteerable(sessionId, runId);
			if (owns) {
				this.endSessionRun(sessionId, runId);
				this.announceCheckpoint(sessionId, runId, post);
			}
			if (owns) {
				post({ type: 'done' });
			}
		}
	}

	/**
	 * One chat turn under `stormcoder.engine: claude-code`. The Claude Code harness runs the loop;
	 * Stormcoder is its model gateway, its guardrails (every tool call passes `engine/toolBridge`)
	 * and its UI. No `AgentRunner` or `AutoOrchestrator` is built and none of Stormcoder's own side
	 * calls (compaction, memory proposals) are made, so a turn is one model path.
	 *
	 * Returns false, having changed nothing, when the built-in agent should serve this message
	 * instead: the engine cannot start (SDK missing, gateway down), or the message is an Edit-mode one
	 * (an editor feature, not an agent loop). Once it returns true the turn is finished: it always
	 * ends with `done`, whatever went wrong inside.
	 */
	private async handleEngineSend(
		requestedMode: ChatMode, message: WebviewToHost, sessionId: string, runId: string, origin: string,
		post: SessionPost, guardrails: Guardrails, fail: (text: string) => void, controller: AbortController, how: SendOptions,
	): Promise<boolean> {
		if (requestedMode === 'edit') {
			return false;
		}
		// `handleSend` registered the request, so Stop, Close and Clear work during the (up to 20 second) readiness check.
		const release = (): void => {
			if (this.activeRequests.get(sessionId) === controller) {
				this.activeRequests.delete(sessionId);
			}
		};
		/** Ends a turn the user stopped before the engine began. */
		const stoppedEarly = (): boolean => {
			if (!controller.signal.aborted) {
				return false;
			}
			if (this.activeRequests.get(sessionId) === controller) {
				release();
				this.clearSteerable(sessionId, runId);
				this.endSessionRun(sessionId, runId);
				post({ type: 'done' });
			}
			return true;
		};
		const ready = await this.engineHost.preflight();
		if (stoppedEarly()) {
			return true;
		}
		if (!ready.ok) {
			// The built-in agent takes the message from here, under the same request.
			this.noteEngineUnavailable(sessionId, ready.reason, post);
			return false;
		}
		let prepared: Awaited<ReturnType<ChatViewProvider['prepareEngineTurn']>>;
		try {
			prepared = await this.prepareEngineTurn(requestedMode, message, sessionId, runId, post, fail);
		} catch (err) {
			fail(`The Claude Code engine could not start this message: ${err instanceof Error ? err.message : String(err)}`);
			return true;
		}
		if (!prepared) {
			release();
			return true; // prepareEngineTurn explained why and ended the turn
		}
		if (stoppedEarly()) {
			return true;
		}
		const { mode, folder, provider, providerId, model, resolved, history, last } = prepared;

		let fellBack = false;
		try {
			// A chat set to Auto stays set to it, though the engine runs one model.
			this.trackSessionSend(sessionId, how.once ? undefined : requestedMode, message.provider === AUTO_PROVIDER ? AUTO_PROVIDER : providerId, model);
			// The engine takes what the user types mid-run after each tool call, and only an Agent chat steers (as with the built-in agent).
			this.dropForeignSteering(sessionId, runId);
			this.declareSteerable(sessionId, runId, mode === 'agent', post);

			const cfg = vscode.workspace.getConfiguration('stormcoder');
			const resumeId = this.engineSessions.get(sessionId);
			let finalText = '';
			const reviewer = this.reviewerPinned();
			const reviewCommand = reviewer && last.content === REVIEW_PROMPT;
			// A review of the run's changes happens only when this run changed the tree, so the tree is compared
			// before and after; without a pinned reviewer (or a git repository) none of this costs anything.
			const snapshot = reviewer && mode === 'agent' && !reviewCommand ? await snapshotTree(folder) : undefined;
			const before = snapshot?.sections;
			if (snapshot && !snapshot.sections && snapshot.why === 'timeout') {
				post({ type: 'info', message: 'Review skipped for this run: reading the project\'s changes took too long.' });
			}
			post({ type: 'todos', items: [] });
			if (!this.engineAnnounced.has(sessionId)) {
				this.engineAnnounced.add(sessionId);
				post({ type: 'info', message: `Claude Code engine · ${provider.info.label} · ${model}${resolved.warnings.length ? `\n${resolved.warnings.join('\n')}` : ''}` });
			}
			if (message.provider === AUTO_PROVIDER && !this.engineAutoNoted.has(sessionId)) {
				this.engineAutoNoted.add(sessionId);
				post({ type: 'info', message: `Auto is not used with the Claude Code engine; this chat runs on ${provider.info.label} · ${model}. Pick a model in the model picker to choose another.` });
			}
			// /review with a reviewer pinned goes to that reviewer, not to the engine's own model.
			if (reviewCommand && await this.reviewEngineRun(sessionId, folder, 'Review my uncommitted changes.', '', [], post, controller.signal)) {
				return true;
			}

			const callbacks: EngineCallbacks = {
				onStepStart: () => post({ type: 'agentStepStart' }),
				onToken: delta => post({ type: 'token', delta }),
				onStepEnd: content => {
					post({ type: 'agentStepEnd', content });
					if (content.trim()) { finalText = stripThinking(content) || finalText; this.recordAssistantTurn(sessionId, content); }
				},
				onToolStart: (call, parentCallId) => post({ type: 'toolStart', id: call.id, name: call.name, args: call.args, parentCallId }),
				onToolEnd: (call, result, isError, parentCallId) => post({ type: 'toolEnd', id: call.id, name: call.name, result, isError, parentCallId, ...this.takeWriteDiff(runId, call, isError) }),
				onNote: text => post({ type: 'info', message: text }),
				onTodos: items => post({ type: 'todos', items }),
				// Saved at once, so a turn that is stopped or cut short by a restart is continued, not begun again.
				onSession: id => this.rememberEngineSession(sessionId, id),
				onLog: text => this.sessionOutput.appendLine(`[engine ${sessionId}] ${text}`),
				onMcpStatus: servers => this.reportEngineMcp(sessionId, servers, post),
				onUsage: u => {
					this.sessionOutput.appendLine(`[engine ${sessionId}] ${u.path} ${u.providerId}:${u.model} in=${u.inputTokens} out=${u.outputTokens} cacheRead=${u.cacheReadTokens} cacheWrite=${u.cacheWriteTokens}${u.estimated ? ' (estimated)' : ''}`);
					// A translated request is recorded by the provider that served it; only the
					// pass-through to the Anthropic API has no provider in the path to do so.
					if (u.path === 'passthrough') {
						reportUsage(u.providerId, u.model, { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens });
					}
				},
			};
			const context = await this.resolveContext(mode, message.context, 0, undefined);
			// What the reviewer found last turn goes in front of the engine once, with the user's follow-up.
			const review = this.pendingReviews.get(sessionId);
			this.pendingReviews.delete(sessionId);
			const undone = this.undoNotes.get(sessionId);
			this.undoNotes.delete(sessionId);
			const asked = undone ? `${undone}\n\n${last.content}` : last.content;
			const request = review ? `A second reviewer examined your last changes and reported:\n\n${review}\n\nMy message now:\n${asked}` : asked;
			const memory = cfg.get<boolean>('engine.appendProjectMemory') === true ? (await this.memoryBlock(sessionId)) || undefined : undefined;
			// MCP servers and skills are loaded by the harness alone: Stormcoder's own MCP clients are never started
			// for this turn, and no skill text is pasted into the prompt.
			const extras = await this.engineExtras(mode);
			const appendPrompt = [memory, extras.skillNote].filter(Boolean).join('\n\n') || undefined;
			const startTurn = (resume: string | undefined) => this.engineHost.run({
				sessionId,
				prompt: context?.content ? `${context.content}\n\n${request}` : request,
				images: last.images,
				cwd: folder,
				route: resolved.route,
				mode,
				guardrails,
				approver: this.approverFor(sessionId, runId, controller.signal),
				trusted: vscode.workspace.isTrusted,
				signal: controller.signal,
				resumeId: resume,
				transcriptSeed: resume ? undefined : buildTranscriptSeed(history.slice(0, -1), ...seedBudget(resolved.contextWindow)) || undefined,
				steering: mode === 'agent' ? () => this.drainSteering(sessionId, runId) : undefined,
				appendPrompt,
				mcpServers: extras.mcpServers,
				skillsPlugin: extras.skillsPlugin,
				maxTurns: this.configuredMaxSteps(),
				maxRunMs: this.configuredMaxRunMs(),
				contextWindow: resolved.contextWindow,
				title: last.content.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined,
			}, callbacks);
			const neverStarted = (r: { reason: string; started: boolean }): boolean => !r.started && (r.reason === 'error' || r.reason === 'limit');
			let result = await startTurn(resumeId);
			if (resumeId && neverStarted(result)) {
				// The harness may simply no longer have the saved conversation (its files were cleared). Forget
				// it and start this chat's engine session afresh, once, before giving up on the engine.
				this.rememberEngineSession(sessionId, undefined);
				result = await startTurn(undefined);
			}
			if (neverStarted(result)) {
				// The harness produced nothing at all, so it cannot run here (a corrupt binary, a sandbox the
				// machine lacks, a hang at launch). The built-in agent serves this message, the reviewer's findings
				// (consumed above) are kept for it, and the user is told why.
				fellBack = true;
				if (review) {
					this.pendingReviews.set(sessionId, review);
				}
				post({ type: 'info', message: `The Claude Code engine did not start (${(result.detail ?? 'unknown error').split('\n')[0].slice(0, 200)}). This message was handled by the built-in agent instead.` });
				return false;
			}
			if (result.sessionId && result.started) {
				this.rememberEngineSession(sessionId, result.sessionId);
			} else if (resumeId && result.reason === 'error') {
				// A session the engine no longer has would fail every later turn the same way.
				this.rememberEngineSession(sessionId, undefined);
			}
			this.reportStop(post, result, sessionId, runId);
			if (result.reason === 'done' && before !== undefined && !controller.signal.aborted) {
				await this.reviewEngineRun(sessionId, folder, last.content, finalText, before, post, controller.signal);
			}
		} catch (err) {
			if (!isAbortError(err)) {
				post({ type: 'error', message: err instanceof Error ? err.message : String(err), ...this.continuable(sessionId, runId) });
			}
		} finally {
			// Superseded runs must not close the session out from under their replacement: only the
			// run that still owns it (or one nobody replaced) ends it and announces the result.
			const current = this.activeRequests.get(sessionId);
			// A turn handed to the built-in agent is not over: that path announces and finishes it.
			const owns = !fellBack && (current === undefined || current === controller);
			if (!fellBack && current === controller) {
				this.activeRequests.delete(sessionId);
				if (!controller.signal.aborted) {
					this.bounceUndelivered(sessionId, runId);
				}
				this.steerQueues.delete(sessionId);
			}
			if (!fellBack) {
				this.clearSteerable(sessionId, runId);
			}
			if (owns) {
				this.endSessionRun(sessionId, runId);
				// The harness runs its own shell, so nothing watches the folder around its commands.
				this.announceCheckpoint(sessionId, runId, post, false);
				post({ type: 'done' });
			}
		}
		return true;
	}

	/**
	 * Checks everything a turn needs before it starts (folder, provider, key, model, route, history).
	 * Returns what the turn needs, or undefined after `fail` has explained why and ended the turn.
	 */
	private async prepareEngineTurn(
		requestedMode: ChatMode, message: WebviewToHost, sessionId: string, runId: string,
		post: SessionPost, fail: (text: string) => void,
	) {
		const mode: 'ask' | 'plan' | 'agent' = requestedMode === 'agent' || requestedMode === 'plan' ? requestedMode : 'ask';
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!folder) {
			fail('Open a folder first: the Claude Code engine works inside a project folder.');
			return undefined;
		}
		const providerId = message.provider && message.provider !== AUTO_PROVIDER && this.registry.getProvider(message.provider)
			? message.provider : this.registry.getDefaultProviderId();
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			fail(`Unknown provider: ${providerId}`);
			return undefined;
		}
		let apiKey: string | undefined;
		try {
			apiKey = await this.registry.getApiKey(providerId);
		} catch (err) {
			fail(err instanceof Error ? err.message : String(err));
			return undefined;
		}
		if (provider.info.requiresApiKey && !apiKey) {
			this.activeRequests.delete(sessionId);
			this.clearSteerable(sessionId, runId);
			this.endSessionRun(sessionId, runId);
			post({ type: 'error', message: `No API key for ${provider.info.label}. Open the Providers panel (gear icon) to add a key or sign in.`, needsKey: true, provider: providerId });
			post({ type: 'done' });
			return undefined;
		}
		// With Auto the composer's model belongs to whichever provider it last showed, not to the default one used here.
		const model = (message.provider !== AUTO_PROVIDER && message.model && message.model.trim()) || this.registry.getModel(providerId);
		const resolved = this.engineHost.resolveRoute({ providerId, model });
		if (!resolved.route) {
			fail(resolved.problems.join(' '));
			return undefined;
		}
		const fromStore = this.sessionStore.getSession(sessionId) ? this.sessionStore.sendableMessages(sessionId) : undefined;
		const history = this.sanitizeHistory(fromStore ?? message.messages ?? []);
		const last = history.at(-1);
		if (!last || last.role !== 'user') {
			fail('There is nothing to send.');
			return undefined;
		}
		if (last.images?.length && !entrySupportsVision(provider.info, this.modelCache.get(providerId), model)) {
			fail(`The model "${model}" doesn't support image input. Remove the attached image(s) or pick a vision-capable model.`);
			return undefined;
		}
		return { mode, folder, provider, providerId, model, resolved: { ...resolved, route: resolved.route }, history: withoutOldImages(history, entrySupportsVision(provider.info, this.modelCache.get(providerId), model)), last };
	}


	/**
	 * What the Claude Code engine loads besides its own tools: Stormcoder's MCP servers (vetted and
	 * consented to here, connected by the harness) and its skills (written as a plugin the harness
	 * loads). MCP servers are offered only to an Agent chat in a trusted folder, the only place their
	 * tools may run. Never throws: a failure here means the turn runs without that extra.
	 */
	private async engineExtras(mode: 'ask' | 'plan' | 'agent'): Promise<{ mcpServers?: Record<string, unknown>; skillsPlugin?: string; skillNote?: string }> {
		const out: { mcpServers?: Record<string, unknown>; skillsPlugin?: string; skillNote?: string } = {};
		const trusted = vscode.workspace.isTrusted;
		try {
			if (mode === 'agent' && trusted) {
				const resolved = await this.mcp.resolveForEngine();
				this.engineMcpIssues = resolved.status;
				if (resolved.servers.length) {
					out.mcpServers = Object.fromEntries(resolved.servers.map(server => [server.id, server.config]));
				}
			}
		} catch (err) {
			this.sessionOutput.appendLine(`[engine] MCP servers not loaded: ${err instanceof Error ? err.message : String(err)}`);
		}
		try {
			// The harness finds a project's `.claude/skills` by itself when it loads the project's settings.
			const own = vscode.workspace.getConfiguration('stormcoder').get<boolean>('engine.claudeCode.loadProjectSettings') !== false;
			const offered = selectEngineSkills((await this.skills.list()).filter(s => !(own && s.claude)), trusted, this.activeSkillIds());
			const root = path.join(path.dirname(this.engineHost.installDir()), 'skills-plugin');
			out.skillsPlugin = await writeSkillsPlugin(root, offered);
			if (out.skillsPlugin) {
				out.skillNote = activeSkillsPrompt(this.activeSkillIds(), offered);
			}
		} catch (err) {
			this.sessionOutput.appendLine(`[engine] skills not loaded: ${err instanceof Error ? err.message : String(err)}`);
		}
		return out;
	}

	/**
	 * "Edit and resend" and Retry: replaces an earlier prompt, named by its id, and everything
	 * after it. It arrives as a `send` carrying `editTurnId`. Nothing is cut until it is known that
	 * the new wording can be sent, and the version being replaced goes to History first. A refusal
	 * changes nothing here, gives the text back to the client and pushes the transcript, so the
	 * view returns to what the session really holds. Files are never rolled back here.
	 *
	 * Desktop only: `send` is open to a paired phone, rewriting a chat's history is not.
	 */
	private async handleEditPrompt(message: WebviewToHost, origin: string): Promise<void> {
		const sessionId = message.sessionId;
		if (!sessionId) {
			return;
		}
		const turnId = typeof message.editTurnId === 'string' ? message.editTurnId : '';
		const refuse = (text: string, extra: Record<string, unknown> = {}): void => {
			this.rejectTurn(message, origin, true, text, extra);
		};
		// With the Claude Code engine the conversation lives in the harness's own session,
		// which cannot be cut back to an earlier turn.
		const problem = origin !== WEBVIEW_SINK_ID ? 'remote'
			: this.engineActive ? 'engine'
				: this.activeRequests.has(sessionId) ? 'busy' : this.sessionStore.editProblem(sessionId, turnId);
		if (problem !== 'ok') {
			const why: Record<string, string> = {
				engine: 'Editing an earlier message is not available with the Claude Code engine.',
				busy: 'Wait for the run to finish before editing an earlier message.',
				compacted: 'That message is part of the summarised history and can no longer be edited.',
			};
			return refuse(why[problem] ?? 'That message cannot be edited.');
		}
		const messages = this.sessionStore.getSession(sessionId)?.messages ?? [];
		const at = messages.findIndex(m => m.id === turnId);
		const blocked = await this.sendProblem(message, !!message.images?.length);
		if (blocked) {
			return refuse(blocked.message, blocked.provider ? { needsKey: true, provider: blocked.provider } : {});
		}
		const kept = message.keepAttachments ? messages[at]?.attachments?.filter(a => a.content) ?? [] : [];
		if (messages.slice(at + 1).some(m => !m.kind)) {
			this.sessionStore.archiveCopy(sessionId, ' (before edit)');
		}
		const outcome = this.sessionStore.truncateForEdit(sessionId, turnId);
		if (outcome !== 'ok') {
			return refuse('That message cannot be edited.'); // the chat changed while the key was looked up
		}
		this.persistSessionState();
		this.postHistory();
		this.postSessions();
		// The desktop webview already cut its own copy; a paired phone has not, and would
		// otherwise keep showing the turns that no longer exist.
		this.bus.postExcept(origin, { type: 'transcript', sessionId, ...this.sessionStore.windowedMessages(sessionId) });
		const parts = [...kept, ...(message.context ? [message.context] : [])];
		await this.handleSend({
			...message, editTurnId: undefined, keepAttachments: undefined,
			context: parts.length ? { label: parts.map(p => p.label).join(', '), content: parts.map(p => p.content).join('\n\n') } : undefined,
		}, origin);
	}

	/**
	 * Why this message could not be sent with the model it names, or `undefined` when nothing
	 * stands in its way: the checks a send makes before its first request, for a caller that has to
	 * know before it changes anything. `provider` is set when what is missing is a key.
	 */
	private async sendProblem(message: WebviewToHost, hasImages: boolean): Promise<{ message: string; provider?: string } | undefined> {
		try {
			if (message.provider === AUTO_PROVIDER) {
				const needs = { vision: hasImages };
				const role: AutoRole = 'plan';
				const [first] = await this.router.resolveRoleCandidates(role, needs);
				return !first || first.ready ? undefined : { message: `Auto can't run ${first.roleLabel} — ${first.problem}` };
			}
			const providerId = message.provider || this.registry.getDefaultProviderId();
			const provider = this.registry.getProvider(providerId);
			if (!provider) {
				return { message: `Unknown provider: ${providerId}` };
			}
			if (provider.info.requiresApiKey && !await this.registry.getApiKey(providerId)) {
				return { message: `No API key for ${provider.info.label}. Open the Providers panel (gear icon) to add a key or sign in.`, provider: providerId };
			}
			const model = message.model?.trim() || this.registry.getModel(providerId);
			if (message.mode === 'agent' && !this.modelToolCapable(providerId, provider, model)) {
				return { message: `The model "${model}" doesn't support Agent mode (tool calling). Pick another model, or use Ask/Plan.` };
			}
			if (hasImages && !entrySupportsVision(provider.info, this.modelCache.get(providerId), model)) {
				return { message: `The model "${model}" doesn't support image input. Remove the attached image(s) or pick a vision-capable model.` };
			}
			return undefined;
		} catch (err) {
			return { message: err instanceof Error ? err.message : String(err) };
		}
	}

	/** Whether an error that ended this run should offer to carry on: only when the run had got somewhere. */
	private continuable(sessionId: string, runId: string): { action?: 'continue' } {
		return this.sessionStore.getSession(sessionId)?.messages.some(m => m.runId === runId && (m.event?.type === 'tool' || (m.role === 'assistant' && !m.kind)))
			? { action: 'continue' } : {};
	}

	// ---- Changes, for a client that has no Changes view ----------------------------------

	/**
	 * Answers `changesRequest`: what the working tree of a chat's folder (its worktree, or the
	 * project) changed since the last commit, one entry per file, for the client that asked
	 * and no other. Read-only. It exists for the phone, which can approve a write but has no
	 * Changes view to see what the run then did.
	 *
	 * What leaves the desktop is bounded and filtered here, before the remote sink's own
	 * scrubbing: at most {@link CHANGES_MAX_FILES} files, each cut short, and a file the
	 * guardrails would not let the agent write (`.env`, keys, memory) is named but not shown.
	 * A protected file is not read at all. Each file's diff is asked of git on its own, so no
	 * file's contents can appear under another file's name. Nothing is read in a folder the
	 * user has not trusted.
	 */
	private async postChanges(sessionId: string | undefined, origin: string): Promise<void> {
		const reply = (files: { path: string; text: string }[], note?: string) => this.bus.postTo(origin, { type: 'changes', sessionId: sessionId ?? '', files, note: note ?? '' });
		const worktree = sessionId ? this.sessionStore.getSession(sessionId)?.worktree : undefined;
		const folder = worktree && fs.existsSync(worktree.path) ? worktree.path : projectFolders()?.[0]?.uri.fsPath;
		if (!folder) {
			return reply([], 'No project folder is open on the desktop.');
		}
		// Git reads the repository's own configuration, which someone else may have written. A
		// folder the user has not trusted gets no git run on a phone's say-so.
		if (!vscode.workspace.isTrusted) {
			return reply([], 'This folder is not trusted on the desktop, so its changes are not read. Trust it there first.');
		}
		const guardrails = loadGuardrails();
		const root = vscode.Uri.file(folder);
		let changes: Awaited<ReturnType<typeof changedFileDiffs>>;
		try {
			// One diff per file, asked of git by its exact path, and a protected file is not read
			// at all: which file a piece of text belongs to is never worked out from the text.
			changes = await changedFileDiffs(folder, { maxFiles: CHANGES_MAX_FILES, maxChars: CHANGES_FILE_CHARS, timeoutMs: 8_000 }, name => checkPath(root, name, true, guardrails).ok);
		} catch (err) {
			return reply([], err instanceof Error && /not a git repository|not inside/i.test(err.message) ? 'This folder is not a git repository, so there is nothing to compare against.' : 'The changes could not be read.');
		}
		const files = changes.files.map(file => ({ path: file.path, text: file.text ?? 'This file is protected, so its contents are not shown on a paired device.\n' }));
		reply(files, changes.more ? `${changes.more} more changed files are not listed. Review them on the desktop.` : files.length ? '' : 'No uncommitted changes.');
	}

	// ---- Voice input ---------------------------------------------------------------------

	/**
	 * Turns one recording from the composer's microphone into text and hands it back to the
	 * composer (`dictation`), where the user reviews it before sending anything. The audio
	 * goes to the provider named in `stormcoder.voice.provider`, once, and is not kept or
	 * logged. Desktop only: the recording comes from this machine's microphone.
	 */
	private async handleTranscribe(message: WebviewToHost, origin: string): Promise<void> {
		const reply = (result: { text: string } | { error: string }) => this.bus.postTo(origin, { type: 'dictation', ...result });
		if (origin !== WEBVIEW_SINK_ID) {
			return;
		}
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		const providerId = voiceProvider(cfg.get<string>('voice.provider'));
		if (providerId === 'off') {
			return reply({ error: 'Voice input is switched off. Choose a provider under stormcoder.voice.provider in settings.json.' });
		}
		// Base64 is 4 characters for every 3 bytes: refuse an oversized recording before decoding it.
		if (typeof message.audio !== 'string' || !message.audio || message.audio.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4 + 4) {
			return reply({ error: 'The recording was empty or too long to transcribe.' });
		}
		try {
			const apiKey = await this.registry.getApiKey(providerId);
			const text = await transcribe({
				baseUrl: this.registry.getBaseUrl(providerId),
				apiKey: apiKey || undefined,
				model: (cfg.get<string>('voice.model') ?? '').trim() || defaultVoiceModel(providerId),
				audio: Buffer.from(message.audio, 'base64'),
				mimeType: typeof message.mimeType === 'string' ? message.mimeType : '',
			});
			reply(text ? { text } : { error: 'Nothing was heard in that recording.' });
		} catch (err) {
			reply({ error: err instanceof Error ? err.message : String(err) });
		}
	}

	// ---- Visual replies ------------------------------------------------------------------

	/** Where pages the agent showed are kept: one HTML file per page, in the app's storage. */
	private pagesDir(): string {
		return path.join((this.context.storageUri ?? this.context.globalStorageUri).fsPath, 'pages');
	}

	/**
	 * Stores a page the agent wrote (`show_page`) and puts it in the chat: a notice in the
	 * transcript that names the page, so it is shown again after a reload, and a live message
	 * to the desktop chat. The HTML never travels inside a chat message: the chat shows it in
	 * a sealed frame that loads it by id (see `host/pages.ts`). Desktop only; a paired phone
	 * sees the notice's text.
	 */
	publishPage(sessionId: string, runId: string, title: string, html: string): boolean {
		const id = crypto.randomBytes(8).toString('hex');
		try {
			fs.mkdirSync(this.pagesDir(), { recursive: true });
			fs.writeFileSync(path.join(this.pagesDir(), `${id}.html`), html, { mode: 0o600 });
		} catch (err) {
			this.sessionOutput.appendLine(`[page] could not store a page: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		this.sessionStore.appendMessage(sessionId, { role: 'assistant', content: `Showed a page: ${title}`, kind: 'info', page: { id, title } });
		this.persistSessionState();
		this.bus.postTo(WEBVIEW_SINK_ID, { type: 'page', sessionId, runId, id, title });
		return true;
	}

	/**
	 * Removes stored pages that no open chat and no saved conversation shows any more (the
	 * chat was closed and later dropped from History, or cleared). Run once at start.
	 */
	cleanPages(): void {
		const shown = pageIdsIn([
			...this.sessionStore.getSessions().map(s => s.messages),
			...this.sessionStore.getHistory().map(h => h.messages ?? (h.pages ?? []).map(id => ({ page: { id } }))),
		]);
		const removed = prunePages(this.pagesDir(), shown);
		if (removed) {
			this.sessionOutput.appendLine(`[page] removed ${removed} stored page${removed === 1 ? '' : 's'} no chat shows any more`);
		}
	}

	/** The stored HTML of a page, for the host to serve; `undefined` for an unknown id. */
	pageHtml(id: unknown): string | undefined {
		if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
			return undefined;
		}
		try {
			return fs.readFileSync(path.join(this.pagesDir(), `${id}.html`), 'utf8');
		} catch {
			return undefined;
		}
	}

	// ---- Per-chat worktrees --------------------------------------------------------------

	/** Where this project's chat worktrees live: `<user data>/worktrees/<project key>`. */
	private worktreeHome(project: string): string {
		const key = crypto.createHash('sha1').update(path.resolve(project).toLowerCase()).digest('hex').slice(0, 16);
		return path.join(path.dirname(this.context.globalStorageUri.fsPath), 'worktrees', key);
	}

	/**
	 * Whether a chat's worktree folder is there to work in. A project opened as a subfolder has
	 * that subfolder of the checkout as its folder, and git keeps no empty folders: a branch switch
	 * or a clean in the worktree can take it away with the checkout still there. Then it is made again.
	 */
	private worktreeThere(folder: string): boolean {
		if (fs.existsSync(folder)) {
			return true;
		}
		const project = projectFolders()?.[0]?.uri.fsPath;
		const home = project && this.worktreeHome(project);
		const inside = home ? path.relative(home, folder) : '';
		const [checkout, ...rest] = inside.split(path.sep);
		if (!home || !rest.length || !checkout || checkout === '..' || path.isAbsolute(inside) || !fs.existsSync(path.join(home, checkout, '.git'))) {
			return false;
		}
		try {
			fs.mkdirSync(folder, { recursive: true });
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Runs one chat's work with that chat's worktree as the workspace, so the agent's tools,
	 * its commands and the guardrails' confinement all apply to the worktree and not to the
	 * project folder (see the host's `workspace.runInFolder`). A chat without a worktree runs
	 * as it always has. A worktree whose folder has gone is not silently replaced by the
	 * project: the run is refused, because working in the project is exactly what this chat
	 * was started to avoid.
	 */
	private async inSessionFolder(sessionId: string | undefined, runId: string | undefined, task: () => Promise<void>): Promise<void> {
		const worktree = sessionId ? this.sessionStore.getSession(sessionId)?.worktree : undefined;
		// A host without scopes (the unit tests' stub) has one workspace and nothing to choose.
		const ws = vscode.workspace as typeof vscode.workspace & { runInProject?: <T>(task: () => T) => T };
		if (!worktree) {
			// Explicitly the project, not "whatever is in force": this run may have been started
			// from inside another chat's run, and must not inherit that chat's worktree.
			return ws.runInProject ? ws.runInProject(task) : task();
		}
		if (!fs.existsSync(worktree.path)) {
			const post = this.sessionPost(sessionId as string, runId);
			post({ type: 'error', message: worktreeGone(worktree.branch) });
			post({ type: 'done' });
			this.postTranscript(sessionId as string);
			return;
		}
		try {
			return await vscode.workspace.runInFolder(worktree.path, task);
		} catch (err) {
			// The host refuses a folder that is not one of the app's worktrees (saved state is
			// data, and could name anything). The run does not happen; it never moves to the project.
			if (err instanceof Error && /worktree the app created/.test(err.message)) {
				const post = this.sessionPost(sessionId as string, runId);
				post({ type: 'error', message: `This chat's worktree is not a folder the app created, so the run was refused.` });
				post({ type: 'done' });
				return;
			}
			throw err;
		}
	}

	/**
	 * "New chat in a worktree": creates a git worktree of the open project on a new branch
	 * and a chat that works in it. Desktop only, and only in a trusted folder that is a git
	 * repository with at least one commit; anything else is explained and no chat is opened,
	 * since an ordinary chat in its place would work in the project folder unannounced.
	 */
	private async createWorktreeSession(mode: ChatMode, origin: string): Promise<void> {
		const refuse = (text: string) => this.bus.postTo(origin, { type: 'info', message: text });
		const project = projectFolders()?.[0]?.uri.fsPath;
		if (origin !== WEBVIEW_SINK_ID) {
			return refuse('A chat in its own worktree can only be started from the desktop app.');
		}
		if (!project || !vscode.workspace.isTrusted) {
			return refuse('Open a project folder you trust to start a chat in its own worktree.');
		}
		if (this.engineActive) {
			return refuse('Chats in their own worktree are not available with the Claude Code engine yet.');
		}
		const created = this.sessionStore.createSession(true, mode);
		let note: string | undefined;
		try {
			const { note: said, ...worktree } = await addWorktree(project, path.join(this.worktreeHome(project), created.id), worktreeBranchName('', created.id));
			this.sessionStore.setWorktree(created.id, worktree);
			note = said;
		} catch (err) {
			this.sessionStore.closeSession(created.id);
			this.persistSessionState();
			this.postSessions();
			this.postTranscript(this.sessionStore.getActiveId());
			return refuse(`Could not create a worktree: ${err instanceof Error ? err.message : String(err)}`);
		}
		this.persistSessionState();
		this.postSessions();
		this.postTranscript(created.id);
		const worktree = this.sessionStore.getSession(created.id)?.worktree;
		this.sessionPost(created.id)({ type: 'info', message: `This chat works in its own git worktree on branch ${worktree?.branch}. Its changes stay out of your project folder until you merge that branch.` });
		if (note) {
			// To the desktop alone: a hook's output can name folders on this machine.
			this.bus.postTo(origin, { type: 'info', sessionId: created.id, message: `Git reported a problem while creating the worktree:\n${note.slice(0, 500)}` });
		}
	}

	/**
	 * Decides what happens to a chat's worktree when the chat is closed. A clean, idle
	 * worktree is removed (its branch stays). One with uncommitted changes, or with a run
	 * still winding down, is always kept on disk; from the desktop the user is told where and
	 * can cancel the close instead.
	 */
	private async worktreeOnClose(session: SessionState | undefined, origin: string): Promise<'none' | 'keep' | 'remove' | 'cancel'> {
		const worktree = session?.worktree;
		if (!session || !worktree || !fs.existsSync(worktree.path)) {
			return 'none';
		}
		let dirty = true;
		try {
			dirty = session.streaming || await worktreeDirty(worktree.path);
		} catch {
			// Unknown is treated as "has work in it".
		}
		if (!dirty) {
			return 'remove';
		}
		if (origin !== WEBVIEW_SINK_ID) {
			return 'keep';
		}
		const close = 'Close and Keep the Folder';
		const choice = await vscode.window.showWarningMessage(
			`This chat's worktree (${worktree.branch}) has uncommitted changes, or commits that no branch holds. Closing the chat keeps the folder, so nothing is lost: ${worktree.path}`,
			{ modal: true }, close);
		return choice === close ? 'keep' : 'cancel';
	}

	/** Removes a closed chat's clean worktree folder in the background; its branch stays. */
	private removeSessionWorktree(dir: string): void {
		const project = projectFolders()?.[0]?.uri.fsPath;
		if (!project) {
			return;
		}
		removeWorktree(project, dir).catch(err => {
			this.sessionOutput.appendLine(`[worktree] could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	/** The most models one `/compare` starts: each is a worktree and a run of its own. */
	private static readonly MAX_COMPARE = 4;

	/**
	 * `/compare <prompt>`: asks which of the current provider's models to use, then starts one
	 * chat per model, each in its own worktree and in the mode the asking chat is in, and
	 * sends the prompt to all of them. Each is an ordinary tab afterwards: review, undo,
	 * commit and close work as for any worktree chat. Worktrees are what make this safe:
	 * several agents given the same task in one folder would overwrite each other.
	 */
	private async compareModels(sessionId: string, prompt: string, origin: string): Promise<void> {
		const say = (message: string) => this.tell(origin, sessionId, message);
		const source = this.sessionStore.getSession(sessionId);
		const project = projectFolders()?.[0]?.uri.fsPath;
		if (!prompt.trim()) {
			return say('Usage: /compare <prompt>. You are then asked which models to send it to.');
		}
		if (origin !== WEBVIEW_SINK_ID || !source) {
			return say('/compare is only available from the desktop app.');
		}
		if (!project || !vscode.workspace.isTrusted) {
			return say('/compare needs a project folder you trust: each model works in its own git worktree.');
		}
		if (this.engineActive) {
			return say('/compare is not available with the Claude Code engine yet.');
		}
		const providerId = source.provider && source.provider !== AUTO_PROVIDER ? source.provider : this.registry.getDefaultProviderId();
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			return say('Pick a provider for this chat first.');
		}
		let ids: string[];
		try {
			ids = (await this.modelCache.load(providerId, false)).map(m => m.id);
		} catch {
			ids = [];
		}
		if (!ids.length) {
			ids = [...provider.info.suggestedModels];
		}
		if (ids.length < 2) {
			return say(`${provider.info.label} lists fewer than two models, so there is nothing to compare.`);
		}
		const picked = await vscode.window.showQuickPick(ids, {
			title: `Compare models (${provider.info.label})`,
			placeHolder: `Choose 2 to ${ChatViewProvider.MAX_COMPARE} models`,
			canPickMany: true,
		});
		if (!picked || !picked.length) {
			return;
		}
		if (picked.length < 2 || picked.length > ChatViewProvider.MAX_COMPARE) {
			return say(`Choose between 2 and ${ChatViewProvider.MAX_COMPARE} models. Nothing was started.`);
		}
		const mode = source.mode;
		const started: string[] = [];
		for (const model of picked) {
			const created = this.sessionStore.createSession(false, mode);
			try {
				const { path: folder, branch } = await addWorktree(project, path.join(this.worktreeHome(project), created.id), worktreeBranchName(model, created.id));
				this.sessionStore.setWorktree(created.id, { path: folder, branch });
			} catch (err) {
				this.sessionStore.closeSession(created.id);
				say(`Could not create a worktree for ${model}: ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}
			this.sessionStore.setSessionConfig(created.id, mode, providerId, model);
			this.sessionStore.getSession(created.id)!.title = model.length > 28 ? model.slice(0, 27) + '…' : model;
			started.push(created.id);
		}
		this.persistSessionState();
		this.postSessions();
		if (!started.length) {
			return;
		}
		say(`Sent to ${started.length} model${started.length === 1 ? '' : 's'}, each in its own worktree chat. Their tabs are open beside this one.`);
		for (const id of started) {
			this.postTranscript(id);
			// Not awaited: the runs go side by side, each put in its own worktree by handleSend.
			void this.sendFollowUp(id, undefined, prompt.trim(), origin)
				.catch(err => this.sessionOutput.appendLine(`[compare] ${id}: ${err instanceof Error ? err.message : String(err)}`));
		}
	}

	/** The active chat's worktree folder, if it has one: what the Changes view should show. */
	activeWorktreeFolder(): string | undefined {
		const worktree = this.sessionStore.getSession(this.sessionStore.getActiveId())?.worktree;
		return worktree && fs.existsSync(worktree.path) ? worktree.path : undefined;
	}

	/** Starts a chat in its own worktree, as the composer's own "New chat in a worktree" does. */
	async newWorktreeChat(): Promise<void> {
		await this.createWorktreeSession(this.sessionStore.getSession(this.sessionStore.getActiveId())?.mode ?? 'ask', WEBVIEW_SINK_ID);
	}

	/** Forgets everything the engine kept for a chat that is gone for good (cleared or deleted), including its saved session. */
	private forgetEngineChat(sessionId: string): void {
		this.forgetEngineNotes(sessionId);
		if (this.engineSessions.has(sessionId)) {
			this.rememberEngineSession(sessionId, undefined);
		}
	}

	/** Drops the small per-chat engine notes of a closed chat (its saved engine session stays, so a restored chat can continue). */
	private forgetEngineNotes(sessionId: string): void {
		this.engineMcpNoted.delete(sessionId);
		this.mcpNoted.delete(sessionId);
		this.engineAnnounced.delete(sessionId);
		this.engineAutoNoted.delete(sessionId);
		this.engineUnavailableNoted.delete(sessionId);
		this.pendingReviews.delete(sessionId);
	}

	/** Whether the Claude Code engine, not the built-in agent, runs chats in this app session. */
	get engineActive(): boolean {
		return this.engineHost.enabled;
	}

	/** Tells the chat, once per distinct problem, about a server the harness could not connect to. */
	private reportEngineMcp(sessionId: string, servers: readonly { name: string; status: string }[], post: SessionPost): void {
		const broken = servers.filter(s => s.status === 'failed' || s.status === 'needs-auth');
		const key = broken.map(s => `${s.name}:${s.status}`).join(',');
		if (!key) {
			this.engineMcpNoted.delete(sessionId); // recovered: a later failure is news again
			return;
		}
		if (this.engineMcpNoted.get(sessionId) === key) {
			return;
		}
		this.engineMcpNoted.set(sessionId, key);
		post({
			type: 'info',
			message: broken.map(s => s.status === 'needs-auth'
				? `MCP server "${s.name}" needs you to sign in; its tools are unavailable.`
				: `MCP server "${s.name}" could not connect; its tools are unavailable.`).join('\n'),
		});
	}

	/**
	 * Gets the MCP servers going for an Agent run and waits briefly for them (see
	 * `McpManager.prepare`). A chat is told, once per distinct problem, which servers it is without.
	 * Only a few words on why: the message also goes to a paired phone, and what a server printed
	 * can name anything.
	 */
	private async prepareMcp(sessionId: string, post: SessionPost, signal: AbortSignal): Promise<void> {
		await this.mcp.prepare({ signal });
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		const missing = this.mcp.unavailable();
		const key = missing.map(s => `${s.id}:${s.state}`).join(',');
		if (!key) {
			this.mcpNoted.delete(sessionId); // recovered: a later failure is news again
			return;
		}
		if (this.mcpNoted.get(sessionId) === key) {
			return;
		}
		this.mcpNoted.set(sessionId, key);
		const late = missing.filter(s => s.state === 'connecting').map(s => `"${s.id}"`);
		const failed = missing.filter(s => s.state !== 'connecting').map(s => `"${s.id}" ${s.reason}`);
		post({
			type: 'info',
			message: [
				...(late.length ? [`Still connecting to ${late.join(', ')}. The agent gets ${late.length === 1 ? 'its' : 'their'} tools as soon as they are ready.`] : []),
				...(failed.length ? [`Working without these MCP servers: ${failed.join('; ')}. See MCP servers in the sidebar for the reason and to reconnect.`] : []),
			].join('\n'),
		});
	}

	/** Tells a chat, once, that its messages are being served by the built-in agent because the engine is unavailable. */
	private noteEngineUnavailable(sessionId: string, reason: string, post: SessionPost): void {
		if (this.engineUnavailableNoted.has(sessionId)) {
			return;
		}
		this.engineUnavailableNoted.add(sessionId);
		post({
			type: 'info',
			message: `The Claude Code engine is not available: ${reason}\nYour messages are handled by the built-in agent until it is. `
				+ 'Run "Stormcoder: Install Claude Code engine" from the command palette, or set "stormcoder.engine" back to "builtin".',
		});
	}

	/** Whether an explicit review model is set (an inferred one never counts: it would be a call nobody asked for). */
	private reviewerPinned(): boolean {
		return !!this.router.getConfigured('review') && this.router.isReviewEnabled();
	}

	/**
	 * An independent review of what an engine run changed, by the model pinned as the review model
	 * (for example `codex-cli:default`). `before` is the working tree as the run found it; only files
	 * that differ from it are reviewed, so earlier uncommitted work is not charged to this run (pass
	 * `[]` to review everything, as `/review` does). Returns whether a review was started. A reviewer
	 * that cannot run is reported and never fails the turn.
	 */
	private async reviewEngineRun(sessionId: string, folder: string, request: string, summary: string, before: readonly DiffSection[], post: SessionPost, signal: AbortSignal): Promise<boolean> {
		let started = false;
		try {
			const assignment = await this.router.resolveRole('review');
			const provider = this.registry.getProvider(assignment.providerId);
			if (!assignment.ready || !provider) {
				post({ type: 'info', message: `Review skipped: ${assignment.problem ?? 'the review model is unavailable.'}` });
				return false;
			}
			const after = await snapshotTree(folder);
			if (!after.sections && after.why === 'timeout') {
				post({ type: 'info', message: 'The review could not run: reading the project\'s changes took too long.' });
				return false;
			}
			const changed = after.sections ? changedSections(before, after.sections) : [];
			if (!changed.length) {
				return false; // nothing changed, or not a git repository: nothing to review
			}
			const diff = renderSections(changed);
			started = true;
			post({
				type: 'autoPhase', role: 'review', label: assignment.roleLabel,
				provider: assignment.providerLabel, model: assignment.model, source: assignment.source, streaming: true,
			});
			let text = '';
			const budgets = this.budgetsFor(assignment.model, this.registry.getMaxTokens(), assignment.providerId);
			await withProviderResilience(this.registry, assignment.providerId, assignment.model, apiKey => streamBudgeted(provider, {
				messages: [
					{ role: 'system', content: reviewSystem('You review code changes that another AI agent made in this project.') },
					{
						role: 'user',
						content: `Original request:\n${request}\n\nThe agent's closing summary:\n${summary || '(none)'}\n\n`
							+ `Changes made (git diff against the last commit, only the files this run changed):\n${diff}\n\n`
							+ 'Review the changes against the request. Point out correctness bugs, missed steps and risks. '
							+ 'Be concise and specific. If it is correct and complete, say so.',
					},
				],
				model: assignment.model,
				apiKey,
				baseUrl: this.registry.getBaseUrl(assignment.providerId),
				...budgets,
				signal,
				onToken: delta => { text += delta; post({ type: 'token', delta }); },
				onNotice: notice => post({ type: 'info', message: notice }),
			}), () => !text && !signal.aborted);
			const verdict = stripThinking(text).trim();
			if (verdict) {
				this.recordAssistantTurn(sessionId, verdict);
				if (/^\s*\**VERDICT:?\**\s*ISSUES/im.test(verdict)) {
					this.pendingReviews.set(sessionId, verdict);
				}
			}
			return true;
		} catch (err) {
			if (isAbortError(err)) {
				throw err;
			}
			post({ type: 'error', message: `The review could not run: ${err instanceof Error ? err.message : String(err)}` });
			return started;
		}
	}

	/** Remembers (or forgets, with `undefined`) the engine session a chat continues. */
	private rememberEngineSession(sessionId: string, engineSessionId: string | undefined): void {
		if (engineSessionId) {
			this.engineSessions.delete(sessionId);
			this.engineSessions.set(sessionId, engineSessionId);
			while (this.engineSessions.size > MAX_ENGINE_SESSIONS) {
				this.engineSessions.delete(this.engineSessions.keys().next().value as string);
			}
		} else {
			this.engineSessions.delete(sessionId);
		}
		void this.context.workspaceState.update(ENGINE_SESSIONS_KEY, Object.fromEntries(this.engineSessions));
	}

	/** Whether an SDK download is in progress; the panel disables its buttons meanwhile. */
	private engineInstalling = false;
	/** The last install problem, shown in the panel until the next attempt. */
	private engineNotice = '';

	/** Told by the install command when a download starts and ends, so the panel can show it. */
	setEngineInstalling(installing: boolean, notice = ''): void {
		this.engineInstalling = installing;
		this.engineNotice = notice;
		this.postConfig().catch(() => undefined);
	}

	/** What the Agent engine panel shows: the setting, what is running, and the SDK on disk. */
	private engineConfig(): { selected: string; running: string; installed: string; loaded: string; fastModel: string; installing: boolean; notice: string } {
		const status = this.engineHost.sdkStatus();
		const fast = vscode.workspace.getConfiguration('stormcoder').get<unknown>('engine.fastModel');
		return {
			selected: readEngineSetting(),
			running: this.engineHost.id,
			installed: status.installed ?? '',
			loaded: status.loaded ?? '',
			fastModel: typeof fast === 'string' ? fast : '',
			installing: this.engineInstalling,
			notice: this.engineNotice,
		};
	}

	/**
	 * Saves the engine the user picked, in the panel or the palette. Choosing the Claude Code engine
	 * without the SDK first goes through the install command (which asks, with Anthropic's terms, and
	 * shows progress); the setting is saved only if that worked, so the choice can never leave the app
	 * pointing at an engine that cannot start. A restart applies it.
	 */
	async chooseEngine(id: 'builtin' | 'claude-code'): Promise<void> {
		if (id === 'claude-code' && !this.engineHost.sdkStatus().installed) {
			const installed = await vscode.commands.executeCommand<boolean>('stormcoder.engine.installClaude');
			if (!installed) {
				await this.postConfig();
				return;
			}
		}
		await vscode.workspace.getConfiguration('stormcoder').update('engine', id, vscode.ConfigurationTarget.Global);
		await this.postConfig();
	}

	/** The Claude Agent SDK installed on disk and the one this process loaded. */
	engineStatus(): { installed?: string; loaded?: string } {
		return this.engineHost.sdkStatus();
	}

	/** Installs or updates the Claude Agent SDK. See {@link EngineHost.installSdk}. */
	installEngineSdk(onProgress: (message: string) => void, signal: AbortSignal): Promise<{ version: string; restartNeeded: boolean }> {
		return this.engineHost.installSdk(onProgress, signal);
	}

	/** Stops the engine's local gateway. Called when the app shuts the engine down. */
	async disposeEngine(): Promise<void> {
		await this.engineHost.dispose();
	}

	/**
	 * What to attach to an error when the provider no longer serves the model: the one to switch
	 * to, for a one-click button. The catalog is fetched again meanwhile, so the picker shows it too.
	 */
	private offerReplacement(err: unknown, providerId: string, model: string): { switchModel?: { provider: string; model: string } } {
		const provider = this.registry.getProvider(providerId);
		if (!provider || !(err instanceof ProviderError) || err.kind !== 'model-missing') {
			return {};
		}
		void this.publishModels(providerId, true);
		const replacement = replacementFor(provider.info, this.modelCache.get(providerId), model);
		return replacement ? { switchModel: { provider: providerId, model: replacement } } : {};
	}

	/**
	 * Turns a run's {@link RunResult} into the one status message the user sees. A run
	 * that ends for any reason other than "finished" must say so — silence reads as the
	 * chat having crashed mid-task.
	 */
	private reportStop(post: SessionPost, result: RunResult, sessionId: string, runId: string, providerId = '', model = ''): void {
		if (result.reason === 'done' || !result.detail) {
			return;
		}
		if (result.reason === 'filtered' || result.reason === 'refused' || result.reason === 'stalled' || result.reason === 'error') {
			post({ type: 'error', message: result.detail, ...(result.reason === 'stalled' || result.reason === 'error' ? this.continuable(sessionId, runId) : {}), ...this.offerReplacement(result.failure, providerId, model) });
			return;
		}
		// Stopped at the step or time limit, or cut off: the task can go on from here.
		post({ type: 'info', message: result.detail, action: 'continue' });
	}

	/**
	 * Host-side dispatch for a slash command (`src/session/slash.ts`'s `runSlash`), reached
	 * from any sink via the `slash` message (Phase 6a of "remote control" — see the plan's
	 * "Slash commands" section). Builds the {@link SlashEffects} this session's dispatch needs,
	 * closing over `sessionId` and `origin` so `reply()` answers only the sink that typed the
	 * command — never a broadcast, per "Multi-sink egress". A recognized command carrying a
	 * piggybacked message (`/ask hello`) and an unrecognized one (treated as an ordinary
	 * message, matching `handleSlash`'s original "unknown — treat as a normal message"
	 * contract) both funnel into {@link sendFollowUp}.
	 */
	private async handleSlashCommand(message: WebviewToHost & { sessionId: string; command: string }, origin: string): Promise<void> {
		const { sessionId, command } = message;
		if (this.activeRequests.has(sessionId) && startsRun(command)) {
			// Starting it now would end the run that is going. It waits its turn, like anything
			// else typed meanwhile. Not for a phone: this queue is drained as the desktop user's.
			if (origin !== WEBVIEW_SINK_ID) {
				this.bus.postTo(origin, { type: 'error', sessionId, message: 'A run is in progress in this chat. Send that again when it has finished.' });
				return;
			}
			this.sessionStore.enqueue(sessionId, command);
			this.persistSessionState(sessionId);
			this.postSessions();
			return;
		}
		const effects = this.buildSlashEffects(sessionId, origin, await this.buildSkillsSnapshot());
		// See `runSlash`'s own doc on why this boundary must be re-applied here, per-command,
		// rather than trusted from `isRemoteAllowed('slash')` alone — same local/local-only
		// check `guardrailsForRun` uses for the approval floor.
		const result: SlashResult = runSlash(command, effects, origin !== WEBVIEW_SINK_ID, !!message.context || !!message.images?.length || !!message.mentions?.length);
		if (result.denied) {
			this.bus.postTo(origin, { type: 'error', sessionId, message: `"${command.trim().split(/\s/, 1)[0]}" isn't available from a remote device.` });
			return;
		}
		if (result.handled && !result.sendRest) {
			return;
		}
		if (result.withChanges) {
			const changes = await this.uncommittedChanges(sessionId);
			if (typeof changes === 'string') {
				this.sessionPost(sessionId)({ type: 'info', message: changes });
				return;
			}
			message.context = changes;
		}
		const skill = result.handled ? undefined : await this.skillMessage(command);
		if (skill) {
			message.context = message.context ? { label: `${skill.context.label} + ${message.context.label}`, content: `${skill.context.content}\n\n${message.context.content}` } : skill.context;
		}
		await this.sendFollowUp(sessionId, message.runId, result.sendRest ?? skill?.text ?? command, origin, message, result.once);
	}

	/** The chat's uncommitted changes as an attachment for `/review`, or why there is nothing to attach. */
	private async uncommittedChanges(sessionId: string): Promise<AttachedContext | string> {
		const worktree = this.sessionStore.getSession(sessionId)?.worktree;
		const folder = worktree && fs.existsSync(worktree.path) ? worktree.path : projectFolders()?.[0]?.uri.fsPath;
		if (!folder || !vscode.workspace.isTrusted) {
			return 'Open a project folder you trust to review its changes.';
		}
		const snapshot = await snapshotTree(folder);
		if (!snapshot.sections) {
			return snapshot.why === 'timeout' ? 'Reading the project\'s changes took too long, so there is nothing to review.' : 'This folder is not a git repository, so there are no changes to review.';
		}
		if (!snapshot.sections.length) {
			return 'There are no uncommitted changes to review.';
		}
		return { label: 'Uncommitted changes', content: `Uncommitted changes (git diff against the last commit, new files included):\n\n${renderSections(snapshot.sections, 200_000)}` };
	}

	/**
	 * `/compact`: summarizes the tab's older turns now, with the model the tab is set to, using
	 * the same summarizer and store arithmetic as the automatic path in {@link compactHistory}.
	 * Runs as a run of the chat: Stop ends it, and what is typed meanwhile waits for it.
	 */
	private async compactSession(sessionId: string, origin: string, focus = ''): Promise<void> {
		const say = (message: string) => this.tell(origin, sessionId, message);
		const session = this.sessionStore.getSession(sessionId);
		if (!session) {
			return;
		}
		if (this.engineHost.enabled) {
			// The harness keeps its own conversation and compacts it itself; a summary made here would cost a model
			// call and change nothing the harness sees.
			say('The Claude Code engine manages this chat\'s context itself and compacts it automatically when it fills, so there is nothing to do here.');
			return;
		}
		if (this.activeRequests.has(sessionId)) {
			say('A run is in progress in this tab; compact once it finishes.');
			return;
		}
		const runId = newRunId();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), COMPACT_TIMEOUT_MS);
		const started = Date.now();
		this.activeRequests.set(sessionId, controller);
		this.queueDrains.runStarted(sessionId, runId);
		this.sessionStore.beginRun(sessionId, session.mode, runId);
		const post = this.sessionPost(sessionId, runId);
		// `housekeeping`: it answers nothing and changes no file, so the last run's Undo stays.
		post({ type: 'runStart', mode: session.mode, housekeeping: true });
		this.declareSteerable(sessionId, runId, false, post);
		try {
			post({ type: 'info', message: await this.compactSessionNow(sessionId, session, focus.trim().slice(0, 1_000), controller.signal, post) });
		} catch (err) {
			if (!controller.signal.aborted) {
				post({ type: 'error', message: `Could not compact the conversation: ${err instanceof Error ? err.message : String(err)}` });
			}
		} finally {
			clearTimeout(timer);
			if (this.activeRequests.get(sessionId) === controller) {
				this.activeRequests.delete(sessionId);
				if (controller.signal.aborted) {
					post({ type: 'info', message: Date.now() - started >= COMPACT_TIMEOUT_MS ? 'Compacting took too long and was given up. Nothing was changed.' : 'Compacting was stopped. Nothing was changed.' });
				}
				this.endSessionRun(sessionId, runId);
				post({ type: 'done' });
			}
		}
	}

	/** The model call and store update of {@link compactSession}. Returns what to tell the user. */
	private async compactSessionNow(sessionId: string, session: SessionState, focus: string, signal: AbortSignal, post: SessionPost): Promise<string> {
		let providerId = session.provider || this.registry.getDefaultProviderId();
		let model = session.model?.trim() ?? '';
		if (providerId === AUTO_PROVIDER) {
			// The planning model, as every other question to an Auto chat that is not an agent run.
			const planner = await this.router.resolveRole('plan');
			if (!planner.ready) {
				return `Could not compact this Auto chat: ${planner.problem}`;
			}
			({ providerId, model } = planner);
		}
		const provider = this.registry.getProvider(providerId);
		if (!provider) {
			return `Unknown provider: ${providerId}`;
		}
		model ||= this.registry.getModel(providerId);
		const basis = this.sessionStore.compactionBasis(sessionId);
		const history = withoutOldImages(this.sanitizeHistory(this.sessionStore.sendableMessages(sessionId)), entrySupportsVision(provider.info, this.modelCache.get(providerId), model));
		// Shaped like an assembled request ([system, …history]) so `replaced` lands in the terms
		// the store's arithmetic expects — see SessionStore.applyCompaction.
		const assembled: ChatMessage[] = [{ role: 'system', content: '' }, ...history];
		const params = {
			model,
			apiKey: (await this.registry.getApiKey(providerId)) ?? '',
			baseUrl: this.registry.getBaseUrl(providerId),
			maxTokens: this.effectiveMaxTokens('ask', false, providerId, model),
			signal,
		};
		const trimBudget = this.configuredContextTokens(model, params.maxTokens, providerId);
		if (!hasTurnsToCompact(assembled, 2)) {
			return 'Not enough conversation to compact yet.';
		}
		let problem = '';
		const res = await compactMessages(assembled, async (toSummarize, maxTokens) => {
			let text = '';
			const last = toSummarize.at(-1);
			const messages = focus && last
				? [...toSummarize.slice(0, -1), { ...last, content: `${last.content}\n\nThe user asked to keep this in particular, in full detail: ${focus}` }]
				: toSummarize;
			let truncated = false;
			try {
				await withProviderResilience(this.registry, providerId, model, async apiKey => {
					text = '';
					truncated = (await provider.streamChat({ ...params, apiKey, messages, maxTokens: maxTokens + summaryThinkingRoom(providerId, model), onToken: delta => { text += delta; } }))?.truncated === true;
				});
			} catch (err) {
				problem = err instanceof Error ? err.message : String(err);
				throw err;
			}
			return { text: stripThinking(text), truncated };
		}, 2, Math.max(1_000, trimBudget - SUMMARY_MAX_TOKENS));
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		if (!res) {
			return problem || canCompact(assembled, 2)
				? `Could not compact the conversation${problem ? `: ${problem}` : ' (the summarizer failed)'}. Nothing was changed.`
				: 'This conversation is already short: a summary would not make it shorter. Nothing was changed.';
		}
		const summary = res.summary.content;
		if (!this.sessionStore.applyCompaction(sessionId, summary, res.replaced, basis)) {
			return 'The conversation changed while it was being summarized, so the summary was not used.';
		}
		// What the tools returned in earlier messages goes with the turns it belonged to: that is most of what there is to free.
		this.toolReplay.forget(sessionId);
		this.refreshContextUse(sessionId);
		post({ type: 'compacted', summary, replaced: res.replaced, compactedBefore: this.sessionStore.compactedBefore(sessionId) });
		return `Compacted ${res.replaced} earlier message(s) (~${Math.round(res.before / 1000)}k → ~${Math.round(res.after / 1000)}k tokens).`;
	}

	/**
	 * Wires {@link SlashEffects} to the same private handlers each dispatcher case already
	 * uses, so a slash command and the equivalent standalone message can never disagree about
	 * what it does. `skillsSnapshot` is resolved by the caller (`handleSlashCommand`) rather
	 * than fetched here because {@link SkillRegistry.list} is async and `runSlash` itself is
	 * not — `/skills`' effect just hands back the already-resolved data.
	 */
	private buildSlashEffects(
		sessionId: string, origin: string,
		skillsSnapshot: { skills: { id: string; name: string; description: string }[]; active: string[] },
	): SlashEffects {
		return {
			setMode: mode => {
				const session = this.sessionStore.getSession(sessionId);
				if (!session) {
					return;
				}
				this.sessionStore.setSessionConfig(sessionId, mode, session.provider, session.model);
				this.persistSessionState();
				this.postSessions();
			},
			setAutoProvider: () => {
				const session = this.sessionStore.getSession(sessionId);
				if (!session) {
					return;
				}
				this.sessionStore.setSessionConfig(sessionId, session.mode, AUTO_PROVIDER, session.model);
				this.persistSessionState();
				this.postSessions();
			},
			clearSession: () => {
				const result = this.sessionStore.clearSession(sessionId);
				if (!result) {
					return;
				}
				this.forgetEngineChat(sessionId);
				this.carryCheckpoints(sessionId, result.newId);
				if (result.abortSessionId) {
					this.activeRequests.get(result.abortSessionId)?.abort();
				}
				this.persistSessionState();
				this.postHistory();
				this.postSessions();
				this.postTranscript(result.newId);
			},
			setSkill: id => { void this.setActiveSkill(id); },
			createSkill: () => { void vscode.commands.executeCommand('stormcoder.createSkill'); },
			mcpAdd: () => { void vscode.commands.executeCommand('stormcoder.mcpAdd'); },
			mcpReconnect: () => {
				this.mcp.reconnect();
				void this.postMcpStatus();
			},
			openMcpSettings: () => { this.openSettingsWindow(); },
			reply: text => { this.tell(origin, sessionId, text); },
			compact: focus => { void this.compactSession(sessionId, origin, focus); },
			compare: prompt => { void this.compareModels(sessionId, prompt, origin); },
			memory: args => { void this.handleMemorySlash(args, text => this.tell(origin, sessionId, text), sessionId); },
			effort: args => { this.tell(origin, sessionId, this.effortCommand(sessionId, args)); },
			context: () => { void this.contextReport(sessionId).then(text => this.tell(origin, sessionId, text)); },
			undoRun: () => { void this.undoLastRun(sessionId, origin); },
			listSkills: () => skillsSnapshot,
		};
	}

	/**
	 * Sends `text` as a new turn of the chat, with the mode and model the chat is set to, through
	 * the same path as a typed message. Used for a slash command's piggybacked message
	 * (`/ask hello`) and canned tasks, and for a line that turned out to be no command. No client
	 * shows the turn itself — the typed text was a command, which every client forwards without
	 * rendering — so every client, the origin included, is told of it. `carried` is what was
	 * attached to the command; `once` a mode for this message only.
	 */
	private async sendFollowUp(sessionId: string, runId: string | undefined, text: string, origin: string, carried?: WebviewToHost, once?: ChatMode): Promise<void> {
		const session = this.sessionStore.getSession(sessionId);
		await this.handleSend({
			type: 'send',
			sessionId,
			runId,
			mode: once ?? session?.mode ?? 'ask',
			provider: session?.provider,
			model: session?.model,
			text,
			context: carried?.context,
			images: carried?.images,
			mentions: carried?.mentions,
			fromQueue: carried?.fromQueue,
		}, origin, { unechoed: true, once: once !== undefined });
	}

	/**
	 * Handles a send when the selected "provider" is Auto. In Agent mode this runs the
	 * full plan → implement → review pipeline across the role-routed models; otherwise
	 * it routes to the single best role model (plan for Ask/Plan, code for inline edits).
	 */
	private async handleAutoSend(requestedMode: ChatMode, message: WebviewToHost, sessionId: string, runId: string, origin: string, controller: AbortController, how: SendOptions): Promise<void> {
		// Own call, not threaded from `handleSend`: Auto is reachable both from `handleSend`'s
		// branch and (via `sendFollowUp`) from a slash command, and each of those already
		// forwards its own `origin` down to here rather than to a `Guardrails` value computed
		// too early to see it.
		const guardrails = this.guardrailsForRun(origin, sessionId);
		// See handleSend's equivalent computation for why the store is preferred once it
		// knows this session (guaranteed by now — `handleSend` seeds and appends the new turn
		// unconditionally before it ever reaches this Auto branch); `message.messages` is a
		// legacy fallback only, unused by the current webview.
		const fromStore = this.sessionStore.getSession(sessionId) ? this.sessionStore.sendableMessages(sessionId) : undefined;
		let history: ChatMessage[] = this.sanitizeHistory(fromStore ?? message.messages ?? []);
		// A greeting has no work in it to plan, implement or review: the pipeline spent
		// three model calls and printed three phase headers to say hello back. It takes the
		// single-model path below instead, which is what Ask already does here.
		//
		// Greetings only. An "ok" or "sounds good" reads as small talk but usually means
		// *go ahead with what you just proposed* — skipping the pipeline for one of those
		// would answer approval by doing nothing at all.
		const request = history.at(-1);
		const talkKind = !message.context && request?.role === 'user' && !request.images?.length ? smallTalkKind(request.content) : undefined;
		const greeting = requestedMode === 'agent' && talkKind === 'greeting';
		const mode: ChatMode = greeting ? 'ask' : requestedMode;
		const post = this.sessionPost(sessionId, runId);
		const fail = (text: string) => { post({ type: 'error', message: text }); };
		// The implementer phase is the only part of an Auto run that drains steering, so a
		// greeting — answered with one plain reply — cannot be steered at all. The tab keeps
		// its Agent mode either way: only the steering changes, so a queued follow-up still
		// runs as the user asked.
		this.declareSteerable(sessionId, runId, mode === 'agent', post);

		// Same hook `handleSend` uses (see `trackSessionSend`'s doc), reusing `history` rather
		// than recomputing it. Without this, a session that only ever sends in Auto mode is
		// never seeded, so the `recordAssistantTurn` calls below (shared with the
		// streaming/agent paths) would have no session to append into. Auto has no single
		// provider/model to report at send time — each role can resolve to a different one,
		// and can fall back mid-run (see `used`/`announce` below) — so `AUTO_PROVIDER`/`''` is
		// recorded instead, the same placeholder the webview's own (still-global, see
		// `SessionStore.setSessionConfig`'s doc) provider/model fields would show while Auto
		// is selected.
		this.trackSessionSend(sessionId, how.once ? undefined : requestedMode, AUTO_PROVIDER, message.model ?? '');

		// What each role *actually* ran on, for the closing summary. Recorded per phase rather
		// than from the pre-flight resolution because a role can fall back mid-run: the model
		// announced when a phase opened is not always the one that answered.
		const used = new Map<AutoRole, RoleAssignment>();
		const announce = (role: AutoRole, a: RoleAssignment, streaming: boolean) => {
			used.set(role, a);
			post({
				type: 'autoPhase', role, label: a.roleLabel,
				provider: a.providerLabel, model: a.model, source: a.source, streaming,
			});
		};

		const autoWorkLog = new WorkLog();
		try {
			const editTarget = this.takeEditTarget(mode, !!message.inline);
			const context = await this.resolveContext(mode, message.context, 0, editTarget);
			const contextText = context?.content;

			if (mode === 'agent') {
				const maxSteps = this.configuredMaxSteps();
				this.warmCommandUndo();
				await this.prepareMcp(sessionId, post, controller.signal);
				const approver = this.approverFor(sessionId, runId, controller.signal);
				const orchestrator = new AutoOrchestrator(this.registry, this.router, approver, maxSteps, this.mcp,
					id => this.modelCache.get(id),
					this.configuredMaxRunMs(),
					vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.traceTiming') ?? false,
					guardrails);
				let stepThinking: ThinkingStreamParser | undefined;
				// The plan and review phases stream plain tokens (only agent steps end in
				// `agentStepEnd`), so their text is recorded here when the phase ends.
				let phaseStreaming = false;
				let phaseText = '';
				const flushPhaseText = () => {
					const text = stripThinking(phaseText).trim();
					phaseText = '';
					if (phaseStreaming && text) {
						this.recordAssistantTurn(sessionId, text);
					}
				};
				post({ type: 'todos', items: [] });
				// An Auto run is still an agent run to the user, and the webview offers the
				// same mid-run steering box. Stragglers from a previous run in this tab go;
				// what was typed into this one is kept for the implementer to drain.
				this.dropForeignSteering(sessionId, runId);
				const base = await this.basePrompts(sessionId, undefined, true);
				// `stormcoder.persona.compactPrompt`, as `systemPrompts` applies it everywhere else.
				const compactSetting = this.compactPromptSetting();
				history = await this.compactForAuto(history, base, contextText, post, sessionId, controller.signal);
				await orchestrator.run(
					{
						history, contextText, signal: controller.signal,
						baseSystemPrompt: compactSetting === 'always' ? base.compact : base.full,
						compactBaseSystemPrompt: compactSetting === 'never' ? undefined : base.compact,
						forceCompactPrompt: compactSetting === 'always',
						thinking: vscode.workspace.getConfiguration('stormcoder').get<boolean>('persona.thinking') !== false,
						skills: await this.runSkills(),
						onContext: (a, parts) => {
							const used = this.registry.getProvider(a.providerId);
							if (used) {
								this.noteContext(sessionId, used, a.model, this.configuredContextTokens(a.model, this.registry.getMaxTokens(), a.providerId), parts);
							}
						},
						steering: () => this.drainSteering(sessionId, runId),
					},
					{
						phase: (role, a, streaming) => {
							flushPhaseText();
							phaseStreaming = streaming;
							stepThinking?.flush();
							stepThinking = streaming ? new ThinkingStreamParser(text => post({ type: 'token', delta: text })) : undefined;
							announce(role, a, streaming);
						},
						token: delta => {
							if (phaseStreaming) {
								phaseText += delta;
							}
							return stepThinking ? stepThinking.push(delta) : post({ type: 'token', delta });
						},
						agentStepStart: () => {
							flushPhaseText();
							stepThinking?.flush();
							stepThinking = new ThinkingStreamParser(text => post({ type: 'token', delta: text }));
							post({ type: 'agentStepStart' });
						},
						agentStepEnd: content => {
							stepThinking?.flush();
							stepThinking = undefined;
							const formatted = formatThinking(content);
							post({ type: 'agentStepEnd', content: formatted });
							// Records the authoritative text for this step.
							this.recordAssistantTurn(sessionId, formatted);
						},
						onToolStart: (call, parentCallId) => post({ type: 'toolStart', id: call.id, name: call.name, args: call.args, parentCallId }),
						onToolEnd: (call, result, isError, parentCallId) => {
							this.logWork(sessionId, runId, autoWorkLog, call, result, isError, parentCallId);
							post({ type: 'toolEnd', id: call.id, name: call.name, result, isError, parentCallId, ...this.takeWriteDiff(runId, call, isError) });
						},
						note: text => post({ type: 'info', message: text }),
						onTodos: items => post({ type: 'todos', items }),
					},
				);
				stepThinking?.flush();
				flushPhaseText();
				await this.journalRun(history, autoWorkLog);
				// Suggestions are asked of the planning model: it is the one the user picked for judgement.
				try {
					const planner = (await this.router.resolveRoleCandidates('plan', {}))[0];
					const plannerProvider = planner?.ready ? this.registry.getProvider(planner.providerId) : undefined;
					if (planner && plannerProvider && !controller.signal.aborted) {
						this.proposeMemory(plannerProvider, { model: planner.model, baseUrl: this.registry.getBaseUrl(planner.providerId) }, history, autoWorkLog, sessionId, post);
					}
				} catch {
					// a suggestion not made is not an error
				}
			} else {
				// Ask/Plan → planning/reasoning model; inline Edit → implementation model.
				const role: AutoRole = mode === 'edit' ? 'code' : 'plan';
				// Vision is a routing constraint, not a late failure: an attached image steers
				// Auto to a model that can read it instead of erroring out on the one it picked.
				const needs = { vision: !!history.at(-1)?.images?.length };
				// The same as a named model gets in this mode: with tools it reads the project before
				// it answers or plans, and it is told so; without them it is told to work from the text.
				const plain = await this.systemPrompts(mode, !!message.inline, false, sessionId);
				const reading = (mode === 'ask' || mode === 'plan') && !talkKind ? await this.systemPrompts(mode, false, true, sessionId) : undefined;
				history = await this.compactForAuto(history, plain, contextText, post, sessionId, controller.signal);
				// Candidates, not a single pick: an inferred model that this account can't
				// serve must fall back here exactly as it does inside the Agent pipeline,
				// or the same routing decision succeeds in one mode and hard-fails in another.
				const candidates = await this.router.resolveRoleCandidates(role, needs);
				for (let i = 0; i < candidates.length; i++) {
					const a = candidates[i];
					if (!a.ready) {
						fail(`Auto can't run ${a.roleLabel} — ${a.problem}`);
						return;
					}
					const provider = this.registry.getProvider(a.providerId);
					if (!provider) {
						fail(`Provider "${a.providerId}" is unavailable.`);
						return;
					}
					announce(role, a, true);
					const useTools = !!reading && !!provider.runAgentStep && this.modelToolCapable(a.providerId, provider, a.model);
					const prompts = useTools ? reading : plain;
					const messages: ChatMessage[] = [
						{ role: 'system', content: prompts.full },
						...(contextText ? [contextTurn(contextText)] : []),
						...withoutOldImages(history, entrySupportsVision(provider.info, this.modelCache.get(a.providerId), a.model)),
					];
					try {
						const params = {
							model: a.model,
							apiKey: (await this.registry.getApiKey(a.providerId)) ?? '',
							baseUrl: this.registry.getBaseUrl(a.providerId),
							maxTokens: this.effectiveMaxTokens(mode, !!message.inline, a.providerId, a.model),
							signal: controller.signal,
						};
						if (useTools) {
							this.reportStop(post, await this.runReadOnlyAgent(provider, messages, params, post, sessionId, runId, contextText ? 3 : 2, prompts.compact, guardrails), sessionId, runId);
						} else {
							await this.runStreaming(provider, messages, params, mode, post, sessionId, prompts.compact, editTarget);
						}
						break;
					} catch (err) {
						// The same rule the Auto pipeline's own phases fall back by — see `nextCandidate`.
						const next = !controller.signal.aborted && a.source === 'inferred' ? nextCandidate(candidates, i, err) : -1;
						if (next < 0) {
							throw isModelError(err) && a.source === 'configured' ? describePinnedModelError(a, err) : err;
						}
						post({ type: 'info', message: fallbackNote(a, candidates[next], err) });
						i = next - 1;
					}
				}
			}
		} catch (err) {
			if (!isAbortError(err)) {
				post({ type: 'error', message: err instanceof Error ? err.message : String(err), ...this.continuable(sessionId, runId) });
			}
		} finally {
			// Superseded runs must not close the session out from under their replacement: only the
			// run that still owns it (or one nobody replaced) ends it and announces the result.
			const current = this.activeRequests.get(sessionId);
			const owns = current === undefined || current === controller;
			if (current === controller) {
				this.activeRequests.delete(sessionId);
				// Not after a Stop. The tab sends a returned message as a follow-up, so
				// bouncing one here would start a fresh run out of the press that was meant
				// to end all of it. Aborted, the text simply stays in the transcript.
				if (!controller.signal.aborted) {
					this.bounceUndelivered(sessionId, runId);
				}
				this.steerQueues.delete(sessionId);
			}
			this.clearSteerable(sessionId, runId);
			this.sessionStore.attachWorkNotes(sessionId, autoWorkLog.render(), runId);
			if (owns) {
				this.endSessionRun(sessionId, runId);
				this.announceCheckpoint(sessionId, runId, post);
			}
			// Auto picks the models, so the run has to say which ones it picked — the per-phase
			// headers scroll away, and after a fallback they no longer agree with each other.
			const phases = AUTO_ROLES.flatMap(role => {
				const a = used.get(role);
				return a ? [{ role, label: a.roleLabel, provider: a.providerLabel, model: a.model, source: a.source }] : [];
			});
			if (phases.length) {
				post({ type: 'autoSummary', phases });
			}
			if (owns) {
				post({ type: 'done' });
			}
		}
	}

	/** Notes a finished tool call for the run's digest, and keeps the digest so far with the chat in case the run never gets to its end. */
	private logWork(sessionId: string, runId: string, workLog: WorkLog, call: Parameters<WorkLog['record']>[0], result: string, isError: boolean, parentCallId?: string): void {
		if (parentCallId) {
			workLog.recordDelegate(call, isError);
			return;
		}
		workLog.record(call, result, isError);
		const session = this.sessionStore.getSession(sessionId);
		if (session?.runId === runId) {
			session.runNotes = workLog.render();
		}
	}

	/**
	 * The automatic compaction of a named model's chat, for an Auto chat: judged and summarized with
	 * the planning model, before any phase starts. Without it a long Auto chat resent everything to
	 * every phase until the lossy trim began to drop turns.
	 */
	private async compactForAuto(history: ChatMessage[], prompts: { full: string; compact?: string }, contextText: string | undefined, post: SessionPost, sessionId: string, signal: AbortSignal): Promise<ChatMessage[]> {
		const [planner] = await this.router.resolveRoleCandidates('plan', {});
		const provider = planner?.ready ? this.registry.getProvider(planner.providerId) : undefined;
		if (!planner || !provider) {
			return history;
		}
		const head: ChatMessage[] = [{ role: 'system', content: prompts.full }, ...(contextText ? [contextTurn(contextText)] : [])];
		const compacted = await this.compactHistory(provider, [...head, ...withoutOldImages(history, entrySupportsVision(provider.info, this.modelCache.get(planner.providerId), planner.model))], head.length + 1, {
			model: planner.model,
			apiKey: (await this.registry.getApiKey(planner.providerId)) ?? '',
			baseUrl: this.registry.getBaseUrl(planner.providerId),
			maxTokens: this.effectiveMaxTokens('ask', false, planner.providerId, planner.model),
			signal,
		}, post, sessionId, prompts.compact);
		// Unchanged unless it was compacted, so a model that can see images still gets them.
		return compacted.length < head.length + history.length ? compacted.slice(head.length) : history;
	}

	private async runStreaming(
		provider: ChatProvider,
		messages: ChatMessage[],
		params: { model: string; apiKey: string; baseUrl: string; maxTokens: number; signal: AbortSignal },
		mode: ChatMode,
		post: SessionPost,
		sessionId: string,
		compactSystem?: string,
		editTarget?: EditTarget,
	): Promise<void> {
		// Streams with transparent auto-continuation: a max-token cutoff is resumed
		// in place (Claude-style) instead of the reply stopping midway.
		const thinking = new ThinkingStreamParser(text => post({ type: 'token', delta: text }));
		let full = '';
		let outputStarted = false;
		let truncated = false;
		let compactPrompt = false;
		const contextBudget = this.configuredContextTokens(params.model, params.maxTokens, provider.info.id);
		const system = messages[0]?.role === 'system' ? estimateTokens(messages[0].content) : 0;
		const parts = { system, tools: 0, chat: estimateMessagesTokens(messages) - system };
		this.noteContext(sessionId, provider, params.model, contextBudget, parts);
		try {
			// Trims to the budget and, if the backend still refuses the request as too big,
			// retries once inside the ceiling it named. Shared with the Auto pipeline's text
			// phases so the two cannot drift.
			({ text: full, truncated, compactPrompt } = await withProviderResilience(this.registry, provider.info.id, params.model, apiKey => streamBudgeted(provider, {
				messages,
				...params,
				apiKey,
				contextBudget,
				compactSystem,
				onToken: delta => { outputStarted ||= !!delta; thinking.push(delta); },
				onNotice: text => post({ type: 'info', message: text }),
			}), () => !outputStarted && !params.signal.aborted));
		} finally {
			// Flushed even on failure, or text buffered inside an unclosed <thinking> tag
			// is lost along with the error.
			thinking.flush();
		}
		// A throw above propagates out of this function, so reaching here means the request
		// succeeded — the same "after a successful request" hook point `keyResilienceOptions`
		// uses for the agent-loop path.
		this.maybeNoticeRateLimit(provider, params.model, post);
		this.noteContext(sessionId, provider, params.model, contextBudget, parts);
		if (compactPrompt) {
			this.noticeCompactPrompt(provider.info.id, params.model,
				`${params.model}'s request budget (~${Math.round(contextBudget / 1000)}k tokens) is too small for the full instructions, so it is sent the compact prompt: condensed instructions, project rules shortened, active skills left out.`, post);
		}
		// Records the authoritative final text for this non-agent turn — there is no
		// agentStepEnd on this path, so this is its equivalent. `stripThinking` mirrors what
		// the webview's own transcript actually keeps (raw `full` still carries any
		// <thinking> tags, which never reach the webview's stored message).
		this.recordAssistantTurn(sessionId, stripThinking(full));
		if (truncated) {
			post({
				type: 'info',
				message: 'The reply is still incomplete after several automatic continuations — raise "stormcoder.maxTokens" or ask for a smaller piece at a time.',
			});
		}
		// A reply with no text at all leaves nothing on screen: the webview drops the empty
		// bubble, so without this the tab just goes quiet and re-enables Send, which reads
		// as the chat having died. Same failure the agent loop guards against.
		if (!full.trim()) {
			post({
				type: 'error',
				message: `${provider.info.label} returned an empty response. This is usually a transient provider error — send the message again, or switch models.`,
			});
		}
		if (mode === 'edit') {
			// An odd number of ``` fences means the response was cut off mid code-block
			// (almost always hitting the max-tokens limit on a large file). Surface that
			// instead of silently dropping the edit or, worse, letting a truncated file
			// through to Apply.
			const fenceCount = (full.match(/```/g) ?? []).length;
			if (fenceCount % 2 === 1) {
				post({
					type: 'error',
					message: 'The response was cut off before the code block finished (likely the "stormcoder.maxTokens" limit). No edit was proposed — try a smaller selection or raise Max Tokens in settings.',
				});
			} else {
				const code = extractLastCodeBlock(full);
				if (code && editTarget) {
					const proposalId = newRunId();
					this.editProposals.set(proposalId, { target: editTarget, content: code });
					// Bounded: each entry holds a copy of a file. The oldest are the ones least
					// likely to still apply cleanly anyway.
					for (const id of [...this.editProposals.keys()].slice(0, Math.max(0, this.editProposals.size - MAX_EDIT_PROPOSALS))) {
						this.editProposals.delete(id);
					}
					post({
						type: 'editProposal',
						content: code,
						proposalId,
						path: vscode.workspace.asRelativePath(editTarget.uri),
					});
					// Apply the edit directly instead of waiting for the user to press Apply -
					// Edit mode's job is to change the file, not to hand back text. The
					// safety checks in applyProposal still guard stale and truncated replaces.
					await this.applyProposal(proposalId, true, post);
				}
			}
		}
	}

	/**
	 * Surfaces a one-line, low-urgency notice through the same `{ type: 'info' }` channel as
	 * every other transport status (see `runStreaming`'s `onNotice` and {@link retryNotice})
	 * when `provider.rateLimit(model)`'s last reading says the allowance is running low —
	 * *before* a request actually gets refused with a 429, not only after (that reactive side
	 * stays entirely in `keyRotation.ts`/`cooldown.ts` and is untouched by this).
	 *
	 * Purely additive visibility: a provider with no `rateLimit()`, or one that has said
	 * nothing yet, yields `'unknown'` from {@link rateLimitStatus} and nothing is posted —
	 * never invents a warning from the absence of data. `'ok'` is likewise silent. Throttled
	 * per (provider, model) via {@link rateLimitNoticeAt} so a long-running agent loop that
	 * keeps succeeding at `'near'`/`'critical'` gets this once per
	 * {@link RATE_LIMIT_NOTICE_COOLDOWN_MS} window, not once per step.
	 */
	private maybeNoticeRateLimit(provider: ChatProvider, model: string, post: SessionPost, now = Date.now()): void {
		const status = rateLimitStatus(provider.rateLimit?.(model), now);
		if (status !== 'near' && status !== 'critical') {
			return;
		}
		const key = `${provider.info.id}:${model}`;
		const last = this.rateLimitNoticeAt.get(key);
		if (last !== undefined && now - last < RATE_LIMIT_NOTICE_COOLDOWN_MS) {
			return;
		}
		this.rateLimitNoticeAt.set(key, now);
		const urgency = status === 'critical' ? 'is critically close to' : 'is close to';
		post({
			type: 'info',
			message: `${provider.info.label} ${urgency} its rate limit for ${model} — consider switching models or providers, or adding a backup API key in Settings.`,
		});
	}

	/** `AgentOptions.compactSystemPrompt`/`onCompactPrompt`/`forceCompactPrompt`, shared by both agent loops. */
	private compactPromptOptions(provider: ChatProvider, model: string, post: SessionPost, compactSystem?: string): Pick<AgentOptions, 'compactSystemPrompt' | 'onCompactPrompt' | 'forceCompactPrompt'> {
		return {
			compactSystemPrompt: compactSystem,
			onCompactPrompt: notice => this.noticeCompactPrompt(provider.info.id, model, notice, post),
			forceCompactPrompt: this.compactPromptSetting() === 'always',
		};
	}

	/**
	 * `AgentOptions.onKeyFailure`/`onStepSuccess` wired to this registry's key rotation and
	 * quota cooldown, shared by `runAgent` and `runReadOnlyAgent` so the two loops rotate and
	 * clear cooldowns identically. Kept as a hook rather than handing `AgentRunner` the
	 * registry directly — see `AgentOptions.onKeyFailure`'s doc for why. Also carries the
	 * proactive rate-limit notice (see {@link maybeNoticeRateLimit}) on every successful step,
	 * since `provider` and `post` are only in scope at these two call sites.
	 */
	private keyResilienceOptions(provider: ChatProvider, model: string, post: SessionPost): Pick<AgentOptions, 'onKeyFailure' | 'onStepSuccess'> {
		const providerId = provider.info.id;
		return {
			onKeyFailure: async (message, failedKey, error) => {
				this.registry.cooldowns.markCooldown(providerId, model, error ?? message);
				const rotated = await this.registry.rotateApiKey(providerId, failedKey, error ?? message, model);
				return rotated ? (await this.registry.getApiKey(providerId, model)) ?? '' : undefined;
			},
			onStepSuccess: () => {
				this.registry.noteApiKeySuccess(providerId);
				this.registry.cooldowns.clear(providerId, model);
				this.maybeNoticeRateLimit(provider, model, post);
			},
		};
	}

	/**
	 * Whether a model can call tools, preferring the fetched catalog metadata (which is
	 * authoritative for providers like OpenRouter that report it) over the heuristic
	 * per-provider patterns.
	 */
	private modelToolCapable(providerId: string, provider: ChatProvider, model: string): boolean {
		return entrySupportsTools(provider.info, this.modelCache.get(providerId), model);
	}

	/**
	 * Builds the `AgentA2A` capability for one top-level session's own Agent-mode run — the
	 * `AgentOptions.onKeyFailure`-style inversion `AgentRunner` needs for `list_agent_sessions`/
	 * `send_agent_message`, since it has no knowledge of sibling sessions itself. Only
	 * `runAgent` below passes this to its `AgentRunner`; `runReadOnlyAgent` (Ask/Plan) does
	 * not, and neither does `AgentRunner.runSubagent` forward it to a delegate's options — so
	 * a `spawn_subagent` child never sees either tool, whatever its nesting depth.
	 */
	private buildA2A(sessionId: string): AgentA2A {
		return {
			selfId: sessionId,
			listSessions: () => this.listAgentSessions(sessionId),
			sendMessage: (targetSessionId, message, expectsReply) =>
				this.deliverAgentMessage(sessionId, targetSessionId, message, expectsReply),
		};
	}

	/**
	 * The other open top-level chat sessions for `list_agent_sessions` — excludes `sessionId`
	 * itself. The "New chat" fallback for an untitled session matches the live tab strip's own
	 * (`media/main.js`'s `renderTabs`, `s.title || 'New chat'`) rather than history's
	 * "Untitled chat" — this lists LIVE tabs, not archived ones.
	 */
	private listAgentSessions(sessionId: string): AgentSessionInfo[] {
		return this.sessionStore.getSessions()
			.filter(s => s.id !== sessionId)
			.map(s => ({ id: s.id, title: s.title || 'New chat', running: s.streaming }));
	}

	/**
	 * Delivers one agent-to-agent message from `fromSessionId` to `targetSessionId`.
	 *
	 * Two cases, mirroring exactly what `steerQueues`/`steerableRuns` already distinguish for
	 * user-typed steering (see `dispatchMessage`'s `'steer'` case, ~line 1537): a target with
	 * a live steerable run gets the message injected the same way — pushed onto
	 * `steerQueues`, picked up on that run's next loop step. An idle target has no loop to
	 * inject into.
	 *
	 * `SessionState.queue` is deliberately NOT used for the idle case: per `media/main.js`'s
	 * `send()`, that field only ever fills while a tab is mid-run but not steerable (Ask/Plan)
	 * and is drained once THAT run ends (main.js:2672-2676) — nothing drains it for a tab
	 * that is already idle, so pushing there would strand the message with no run ever
	 * picking it up. Appending it to the transcript as an ordinary turn instead is durable
	 * (survives a reload), lands in `sendableMessages` the next time that session sends
	 * (unlike an 'info'/'error' notice — this carries no `kind`), and is pushed to any open
	 * webview immediately via `postTranscript`, so a person watching that tab sees the
	 * message arrive rather than only inferring it from the model's next reply. The same
	 * append+`postTranscript` also runs for the live case, for the same durability/visibility
	 * reasons — it does not interfere with the live injection, which acts on the run's own
	 * in-memory `messages` and is independent of what is persisted here.
	 */
	private async deliverAgentMessage(
		fromSessionId: string,
		targetSessionId: string,
		message: string,
		expectsReply: boolean,
	): Promise<AgentMessageDelivery> {
		const target = this.sessionStore.getSession(targetSessionId);
		if (!target) {
			// Raced with `list_agent_sessions`: the tab closed between the two calls.
			return { ok: false, error: `No open chat tab with session id "${targetSessionId}" — it may have just been closed.` };
		}
		// A run started from a paired phone may only talk to runs started the same way. Otherwise
		// it could put text into a run the desktop user started, which has no approval floor, and
		// the phone's own floor would be no protection at all.
		if (this.runOriginLocal.get(fromSessionId)?.local === false && this.runOriginLocal.get(targetSessionId)?.local !== false) {
			return { ok: false, error: 'A run started from a paired device cannot send messages to a chat that was started on this computer.' };
		}
		const senderTitle = this.sessionStore.getSession(fromSessionId)?.title || 'New chat';
		const replyHint = expectsReply
			? ` Reply with send_agent_message, using targetSessionId: "${fromSessionId}".`
			: '';
		const content = `[Message from agent session "${senderTitle}" (id ${fromSessionId})]:\n${message}${replyHint}`;
		this.sessionStore.appendMessage(targetSessionId, {
			role: 'user',
			content,
			fromAgentSession: { id: fromSessionId, title: senderTitle },
		});
		this.persistSessionState();
		this.postTranscript(targetSessionId);
		const liveRunId = this.steerableRuns.get(targetSessionId);
		if (liveRunId !== undefined) {
			const queue = this.steerQueues.get(targetSessionId) ?? [];
			queue.push({ runId: liveRunId, text: content });
			this.steerQueues.set(targetSessionId, queue);
			return { ok: true, delivered: 'live' };
		}
		return { ok: true, delivered: 'queued' };
	}

	/** What fills each chat's context, as of its last request; see {@link noteContext}. */
	private readonly contextUse = new Map<string, ContextUsage>();
	/** The size of the rules, memory and skills in the last full and compact prompt of a chat, in estimated tokens. */
	private readonly guidanceTokens = new Map<string, { full: number; compact: number; compactSystem: number }>();

	/** Where a chat on this model is summarized, in real tokens. */
	private compactsAt(provider: ChatProvider, model: string, contextBudget: number): number {
		return compactionThreshold(this.windowFor(provider.info.id, model), contextBudget, provider.info.cachesPrompts ? CACHED_COMPACT_TRIGGER : COMPACT_TRIGGER);
	}

	/** Takes in what a request of a chat consists of, and tells the desktop window's meter. */
	private noteContext(sessionId: string, provider: ChatProvider, model: string, contextBudget: number, parts: RequestParts): void {
		const guidance = this.guidanceTokens.get(sessionId);
		const rules = !guidance ? 0 : parts.system <= guidance.compactSystem ? guidance.compact : guidance.full;
		const known = this.contextUse.get(sessionId);
		const next = contextUsage(parts, rules, tokenRatio(provider.info.id, model), model, this.compactsAt(provider, model, contextBudget),
			contextWindowFor(model, this.modelCache.get(provider.info.id), vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxContextTokens')));
		if (known && JSON.stringify(known) === JSON.stringify(next)) {
			return;
		}
		this.setContextUse(sessionId, next);
	}

	/** Shows a chat's meter as `usage`, or takes it away. The desktop's alone: a phone has no room for it. */
	private setContextUse(sessionId: string, usage: ContextUsage | undefined): void {
		if (usage) {
			this.contextUse.delete(sessionId);
			this.contextUse.set(sessionId, usage);
			for (const old of [...this.contextUse.keys()].filter(id => !this.sessionStore.getSession(id))) {
				this.contextUse.delete(old);
				this.guidanceTokens.delete(old);
			}
		} else if (!this.contextUse.delete(sessionId)) {
			return;
		}
		this.bus.postTo(WEBVIEW_SINK_ID, { type: 'contextUsage', sessionId, usage: usage ?? null });
	}

	/** After the chat's own turns changed without a request (a summary, an edit), the meter follows them. */
	private refreshContextUse(sessionId: string): void {
		const known = this.contextUse.get(sessionId);
		const history = this.sessionStore.sendableMessages(sessionId);
		if (!known || !history.length) {
			this.setContextUse(sessionId, undefined);
			return;
		}
		const chat = estimateMessagesTokens(this.sanitizeHistory(history));
		this.setContextUse(sessionId, { ...known, used: known.used - known.parts.chat + chat, parts: { ...known.parts, chat } });
	}

	/** `/context`: what fills this chat's context, from its last request or, before there is one, from what the next would carry. */
	private async contextReport(sessionId: string): Promise<string> {
		if (this.engineHost.enabled) {
			return 'The Claude Code engine manages this chat\'s context itself, so Stormcoder has no figures for it.';
		}
		const known = this.contextUse.get(sessionId);
		if (known) {
			return describeContextUsage(known);
		}
		const session = this.sessionStore.getSession(sessionId);
		const providerId = session?.provider && session.provider !== AUTO_PROVIDER ? session.provider : this.registry.getDefaultProviderId();
		const provider = this.registry.getProvider(providerId);
		if (!session || !provider) {
			return 'Pick a model first: how much fits depends on it.';
		}
		const model = session.provider === providerId && session.model?.trim() || this.registry.getModel(providerId);
		const budget = this.configuredContextTokens(model, this.effectiveMaxTokens(session.mode, false, providerId, model), providerId);
		const tools = session.mode === 'agent' || this.modelToolCapable(providerId, provider, model);
		const prompts = await this.systemPrompts(session.mode, false, tools && session.mode !== 'agent', sessionId, budget);
		this.noteContext(sessionId, provider, model, budget, {
			system: estimateTokens(prompts.full), tools: tools ? TOOL_DEFINITION_TOKENS : 0,
			chat: estimateMessagesTokens(this.sanitizeHistory(this.sessionStore.sendableMessages(sessionId))),
		});
		const usage = this.contextUse.get(sessionId);
		return usage ? describeContextUsage(usage) : 'There is nothing to measure yet.';
	}

	/** What {@link ToolReplay} needs to know about the model a request goes to. */
	private replayTarget(provider: ChatProvider, model: string, contextBudget: number): ReplayTarget {
		return { provider: provider.info.id, model, budget: inEstimate(provider.info.id, model, contextBudget), cached: !!provider.info.cachesPrompts };
	}

	/**
	 * Puts the calls and results of earlier messages back into an assembled request, in place, as far
	 * as that leaves the chat clear of being summarized. `head` is where the chat's own turns begin.
	 */
	private replayTools(provider: ChatProvider, model: string, sessionId: string, runIds: readonly (string | undefined)[], messages: ChatMessage[], head: number, contextBudget: number): void {
		const target = this.replayTarget(provider, model, contextBudget);
		const trigger = provider.info.cachesPrompts ? CACHED_COMPACT_TRIGGER : COMPACT_TRIGGER;
		const threshold = compactionThreshold(inEstimate(provider.info.id, model, this.windowFor(provider.info.id, model)), target.budget, trigger);
		// Room for the tool definitions and for the work of this message itself.
		const room = Math.floor(threshold * 0.75) - estimateMessagesTokens(messages) - TOOL_DEFINITION_TOKENS;
		const request = messages[messages.length - 1];
		const state = messages[messages.length - 2];
		const stated = state && messages.length - 1 - head === runIds.length ? state : undefined;
		const history = messages.slice(head).filter(m => m !== stated);
		const woven = this.toolReplay.weave(sessionId, history, runIds, target, room);
		if (woven.length === history.length) {
			return;
		}
		messages.splice(head, messages.length - head, ...woven.slice(0, -1),
			...(stated ? [{ ...stated, content: `${stated.content}\n${OLD_RESULTS_NOTE}` }] : []), request);
	}

	/**
	 * Runs Ask/Plan with the read-only tool loop: the model can read, list and search
	 * workspace files to ground its answer or plan, but gets no write/command tools.
	 */
	private async runReadOnlyAgent(
		provider: ChatProvider,
		messages: ChatMessage[],
		params: { model: string; apiKey: string; baseUrl: string; maxTokens: number; signal: AbortSignal },
		post: SessionPost,
		sessionId: string,
		runId: string,
		keepHead: number | undefined,
		compactSystem: string | undefined,
		guardrails: Guardrails,
	): Promise<RunResult> {
		const configured = this.configuredMaxSteps();
		const approver = this.approverFor(sessionId, runId, params.signal);
		const runner = new AgentRunner(provider, approver, Math.min(configured, MAX_READ_ONLY_STEPS), {
			readOnly: true,
			onContext: parts => this.noteContext(sessionId, provider, params.model, this.configuredContextTokens(params.model, params.maxTokens, provider.info.id), parts),
			skills: await this.runSkills(),
			guardrails,
			maxContextTokens: this.configuredContextTokens(params.model, params.maxTokens, provider.info.id),
			contextWindow: this.windowFor(provider.info.id, params.model),
			keepHead,
			maxRunMs: this.configuredMaxRunMs(),
			traceTiming: vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.traceTiming') ?? false,
			...this.keyResilienceOptions(provider, params.model, post),
			...this.compactPromptOptions(provider, params.model, post, compactSystem),
		});
		let stepThinking: ThinkingStreamParser | undefined;
		const workLog = new WorkLog();
		try {
			return await runner.run(messages, params, {
			onStepStart: () => { stepThinking = new ThinkingStreamParser(text => post({ type: 'token', delta: text })); post({ type: 'agentStepStart' }); },
			onToken: delta => stepThinking?.push(delta),
			onStepEnd: content => {
				stepThinking?.flush();
				stepThinking = undefined;
				const formatted = formatThinking(content);
				post({ type: 'agentStepEnd', content: formatted });
				// Records the authoritative text for this step.
				this.recordAssistantTurn(sessionId, formatted);
			},
			onToolStart: (call, parentCallId) => post({ type: 'toolStart', id: call.id, name: call.name, args: call.args, parentCallId }),
			onToolEnd: (call, result, isError, parentCallId) =>
				{ this.logWork(sessionId, runId, workLog, call, result, isError, parentCallId); post({ type: 'toolEnd', id: call.id, name: call.name, result, isError, parentCallId, ...this.takeWriteDiff(runId, call, isError) }); },
			onNote: text => post({ type: 'info', message: text }),
			});
		} finally {
			// However it ended: "continue" after a Stop starts from what was already read.
			this.sessionStore.attachWorkNotes(sessionId, workLog.render(), runId);
			this.toolReplay.record(sessionId, runId, messages, runner.transcript(), this.replayTarget(provider, params.model, this.configuredContextTokens(params.model, params.maxTokens, provider.info.id)), params.signal.aborted);
		}
	}

	private async runAgent(
		provider: ChatProvider,
		messages: ChatMessage[],
		params: { model: string; apiKey: string; baseUrl: string; maxTokens: number; signal: AbortSignal },
		post: SessionPost,
		sessionId: string,
		runId: string,
		keepHead: number | undefined,
		compactSystem: string | undefined,
		guardrails: Guardrails,
	): Promise<RunResult> {
		const maxSteps = this.configuredMaxSteps();
		this.warmCommandUndo();
		// The runner names the connected MCP tools in each request itself, and only while their
		// schemas are offered — see `AgentRunner.outgoing`.
		await this.prepareMcp(sessionId, post, params.signal);
		// Stragglers from an earlier run in this tab only — a correction typed while this
		// run was assembling its prompt was meant for this run, and is drained below.
		this.dropForeignSteering(sessionId, runId);
		const todos = todosToResume(this.sessionStore.getSession(sessionId)?.todos, messages);
		const runner = new AgentRunner(provider, this.approverFor(sessionId, runId, params.signal), maxSteps, {
			todos,
			mcp: this.mcp,
			onContext: parts => this.noteContext(sessionId, provider, params.model, this.configuredContextTokens(params.model, params.maxTokens, provider.info.id), parts),
			skills: await this.runSkills(),
			guardrails,
			maxContextTokens: this.configuredContextTokens(params.model, params.maxTokens, provider.info.id),
			contextWindow: this.windowFor(provider.info.id, params.model),
			keepHead,
			steering: () => this.drainSteering(sessionId, runId),
			maxRunMs: this.configuredMaxRunMs(),
			traceTiming: vscode.workspace.getConfiguration('stormcoder').get<boolean>('agent.traceTiming') ?? false,
			// Top-level Agent-mode run only — see `buildA2A`'s own doc for why neither
			// `runReadOnlyAgent` (Ask/Plan) nor a `spawn_subagent` delegate ever gets this.
			a2a: this.buildA2A(sessionId),
			...this.keyResilienceOptions(provider, params.model, post),
			...this.compactPromptOptions(provider, params.model, post, compactSystem),
		});
		let stepThinking: ThinkingStreamParser | undefined;
		post({ type: 'todos', items: todos });
		const workLog = new WorkLog();
		// The agent reads from disk, so a save by the user is a change it cannot otherwise
		// see: its repeat-read guard would answer the re-read with "nothing has changed
		// since". Deliberately only saves — a file watcher would also fire for every artifact
		// a build writes, clearing the guard constantly and reopening the re-read loop.
		const saves = vscode.workspace.onDidSaveTextDocument(() => runner.invalidateReads());
		try {
			return await runner.run(messages, params, {
				onStepStart: () => { stepThinking = new ThinkingStreamParser(text => post({ type: 'token', delta: text })); post({ type: 'agentStepStart' }); },
				onToken: delta => stepThinking?.push(delta),
				onStepEnd: content => {
					stepThinking?.flush();
					stepThinking = undefined;
					const formatted = formatThinking(content);
					post({ type: 'agentStepEnd', content: formatted });
					// Records the authoritative text for this step.
					this.recordAssistantTurn(sessionId, formatted);
				},
				onToolStart: (call, parentCallId) => post({ type: 'toolStart', id: call.id, name: call.name, args: call.args, parentCallId }),
				onToolEnd: (call, result, isError, parentCallId) => {
					this.logWork(sessionId, runId, workLog, call, result, isError, parentCallId);
					post({ type: 'toolEnd', id: call.id, name: call.name, result, isError, parentCallId, ...this.takeWriteDiff(runId, call, isError) });
				},
				onNote: text => post({ type: 'info', message: text }),
				onTodos: items => post({ type: 'todos', items }),
			});
		} finally {
			saves.dispose();
			// The digest the next turn reads (see WorkLog) and the journal the next session reads.
			this.sessionStore.attachWorkNotes(sessionId, workLog.render(), runId);
			this.toolReplay.record(sessionId, runId, messages, runner.transcript(), this.replayTarget(provider, params.model, this.configuredContextTokens(params.model, params.maxTokens, provider.info.id)), params.signal.aborted);
			await this.journalRun(messages, workLog);
			if (!params.signal.aborted) {
				this.proposeMemory(provider, params, messages, workLog, sessionId, post);
			}
		}
	}

	/**
	 * The agent step budget. Generous by default: a real task (read several files, edit a
	 * few, run the build, fix what broke) routinely needs more than a dozen steps, and
	 * stopping early is what makes the assistant feel like it gave up mid-job.
	 */
	private configuredMaxSteps(): number {
		const configured = vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxSteps');
		return typeof configured === 'number' && configured > 0 ? configured : DEFAULT_MAX_STEPS;
	}

	/**
	 * The run's wall-clock ceiling in ms, or 0 for none. The step budget caps how many
	 * times the model is asked; this caps how long the asking may take, which on a queued
	 * free tier is the limit that actually binds.
	 */
	private configuredMaxRunMs(): number {
		const minutes = vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxRunMinutes');
		if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
			return minutes === 0 ? 0 : DEFAULT_MAX_RUN_MINUTES * 60_000;
		}
		return Math.round(minutes * 60_000);
	}

	/**
	 * Estimated-token ceiling for the conversation sent to `model`, above which old
	 * tool output is trimmed. Derived from the model's context window unless the user
	 * pinned an explicit stormcoder.agent.maxContextTokens.
	 *
	 * Then clamped by any per-request token allowance the backend has stated in its response
	 * headers, because the window is the wrong number wherever the two disagree: Groq's free
	 * tier serves a 128k-window model with an 8k allowance, so a window-derived budget
	 * overshoots by an order of magnitude and every request is refused. The agent loop learns
	 * this for itself, but the plain streaming path — the one a model without tool support
	 * takes, and Edit mode — has no loop to learn in, so it has to be right up front.
	 */
	private configuredContextTokens(model: string, maxOutputTokens: number, providerId?: string): number {
		return this.budgetsFor(model, maxOutputTokens, providerId).contextBudget;
	}

	/**
	 * The reply reservation and conversation budget for one request, from the one shared
	 * formula. Both halves are charged against the same stated allowance, so deriving them
	 * apart is how a request ends up fitting neither.
	 */
	private budgetsFor(model: string, maxOutputTokens: number, providerId?: string): { maxTokens: number; contextBudget: number } {
		const configured = vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxContextTokens');
		return requestBudgets({
			model,
			maxOutputTokens,
			headroom: replyHeadroom(maxOutputTokens, outputFloorFor(providerId, model, providerId ? this.modelCache.get(providerId) : undefined)),
			override: typeof configured === 'number' ? configured : 0,
			entries: providerId ? this.modelCache.get(providerId) : undefined,
			stated: providerId ? this.registry.getProvider(providerId)?.rateLimit?.(model)?.requestCeiling : undefined,
		});
	}

	/**
	 * The model's context window, preferring the fetched catalog's own figure (OpenRouter
	 * and other gateways report it) over the name-pattern guess.
	 */
	private windowFor(providerId: string, model: string): number {
		return compactionWindowFor(model, this.modelCache.get(providerId), vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxContextTokens'));
	}

	/** History arrives from the webview with rendered thinking blocks still in past assistant turns; never re-send those. */
	private sanitizeHistory(history: ChatMessage[]): ChatMessage[] {
		return stripHistoryThinking(history);
	}

	// --- Session store wiring -----------------------------------------------------------
	// `sessionStore` is the authoritative owner of tabs/mode/transcript/queue/todos (Phase 2
	// of "remote control" — see the plan's "The ownership flip"). Every method below either
	// reads it to decide what a dispatcher case posts back, or mutates it from traffic the
	// host observes on the paths below.

	/** Whether `stormcoder.remote.traceSessions` is on — diagnostics only; the store itself always runs. */
	private traceSessionsEnabled(): boolean {
		return vscode.workspace.getConfiguration('stormcoder').get<boolean>('remote.traceSessions') ?? false;
	}

	/**
	 * Writes a diagnostic line when a `send` arrives for a session the store has never seen
	 * *and* the message carries no `messages` to seed it from either — i.e. there is nothing
	 * at all this store can recover this session's history from. Gated on
	 * `stormcoder.remote.traceSessions`, like every other diagnostic this wiring writes.
	 */
	private logUnknownSession(sessionId: string): void {
		if (!this.traceSessionsEnabled()) {
			return;
		}
		this.sessionOutput.appendLine(
			`[${sessionId}] send arrived for a session the store has never seen, with no messages to seed it from`);
	}


	/**
	 * Seeds the store from what was saved last time: the open tabs with their transcripts, and the
	 * list of closed chats. A run cannot survive a restart, so every restored tab comes back idle;
	 * one whose run was still going says so and offers to continue.
	 *
	 * Builds up to 1.4.6 kept all of it in the project's state file (and History twice). Whatever
	 * that file still holds is moved into chat files here, once: a copy of it is kept beside them,
	 * and it is removed from the state file only after every chat has been written.
	 */
	private restoreSessionState(): void {
		const found = this.chatFiles.load();
		const old = loadState(this.sessionMemento);
		const oldHistory = this.sessionMemento.get<unknown>(ChatViewProvider.HISTORY_KEY, undefined);
		const have = new Set([...found.sessions.map(s => s.id), ...found.history.map(h => h.id)]);
		const sessions = [...found.sessions, ...restoredSessions(old).filter(s => !have.has(s.id))];
		if (sessions.length) {
			this.sessionStore.hydrate({ sessions, activeSessionId: found.activeSessionId || (typeof old?.activeSessionId === 'string' ? old.activeSessionId : '') });
		}
		for (const session of sessions) {
			if (session.queue?.length) {
				// Follow-ups left over from before a restart wait to be resumed: nothing says they are still wanted.
				this.queueDrains.pause(session.id);
			}
		}
		const open = new Set(sessions.map(s => s.id));
		const closed = [old?.history, oldHistory].flatMap(list => Array.isArray(list) ? list as HistoryEntry[] : [])
			.filter(h => h && typeof h === 'object' && typeof h.id === 'string' && !have.has(h.id) && !open.has(h.id) && Array.isArray(h.messages))
			.map(h => ({ ...h, title: typeof h.title === 'string' ? h.title : 'Untitled chat', messages: restoredMessages(h.messages) }));
		this.sessionStore.mergeHistory([...found.history, ...closed]);
		if (old === undefined && oldHistory === undefined) {
			return;
		}
		try {
			this.chatFiles.keepOldState({ sessions: old, history: oldHistory });
			this.saveChats();
		} catch (err) {
			// Everything is still in the old place, so the next start tries again.
			this.sessionOutput.appendLine(`[chats] could not move the chats to files of their own: ${String(err)}`);
			return;
		}
		void this.sessionMemento.update(PERSISTENCE_KEY, undefined).then(() => this.sessionMemento.update(ChatViewProvider.HISTORY_KEY, undefined));
	}

	/** Writes the chats that changed (or just `only`). Throws when one could not be written. */
	private saveChats(only?: string): void {
		this.chatFiles.save({ sessions: this.sessionStore.getSessions(), activeSessionId: this.sessionStore.getActiveId(), history: this.sessionStore.getHistory() }, only);
	}

	/**
	 * Persists {@link sessionStore}'s current state: every chat that changed since it was last
	 * written, or just `only`. Called on a send, a run ending and whatever changes the tabs
	 * themselves; while a run goes on, {@link saveSoon} calls it every couple of seconds.
	 */
	private persistSessionState(only?: string): void {
		if (this.disposed) {
			return; // what was going when the app closed is saved as such; its late endings must not undo that
		}
		clearTimeout(this.saveTimers.get(only ?? ''));
		this.saveTimers.delete(only ?? '');
		try {
			this.saveChats(only);
			this.saveFailing = false;
		} catch (err) {
			console.warn('Stormcoder: could not save chat state.', err);
			// One notice per streak of failures, not one per save.
			if (!this.saveFailing) {
				this.saveFailing = true;
				this.post({ type: 'error', message: 'Your chats could not be saved, so they may be lost when the app closes. Check free disk space and permissions.' });
			}
		}
	}

	/** Whether the last attempt to persist chat state failed; see {@link persistSessionState}. */
	private saveFailing = false;
	/** Chats with a save on its way; see {@link saveSoon}. */
	private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private disposed = false;

	/** Saves one chat within {@link SAVE_INTERVAL_MS}, so a crash in the middle of a long run costs seconds of it and not all of it. */
	private saveSoon(sessionId: string): void {
		if (!this.saveTimers.has(sessionId) && !this.disposed) {
			const timer = setTimeout(() => this.persistSessionState(sessionId), SAVE_INTERVAL_MS);
			timer.unref?.();
			this.saveTimers.set(sessionId, timer);
		}
	}

	/** Saves everything one last time, with any run that is going marked as such: the next start offers to continue it. */
	private saveForExit(): void {
		this.persistSessionState();
		[...this.undoTimers.keys()].forEach(id => this.saveUndo(id));
		this.disposed = true;
		for (const timer of this.saveTimers.values()) {
			clearTimeout(timer);
		}
	}

	/**
	 * Records a `send`'s config/run bookkeeping into the session store, once `providerId`/
	 * `model` are resolved. `handleSend` already guarantees the session exists (it calls
	 * `seedSession` unconditionally before this) and already appended the new turn — this
	 * method must NOT also write the transcript. It used to call `replaceMessages(sessionId,
	 * sanitized)` with `sanitized` being `sendableMessages`' own *flattened* return (a
	 * compaction summary collapsed into a synthetic user turn, prepended ahead of the
	 * un-compacted tail): reading that back and writing it over the session's raw `messages`
	 * would permanently bake the synthetic summary turn into the transcript and discard the
	 * `compactedUpTo` pointer's meaning, corrupting every session that has ever compacted.
	 * `mode` is what the user picked, `undefined` for a message with a mode of its own (`/review`).
	 * A session that is gone (its tab was closed meanwhile) is left gone.
	 */
	private trackSessionSend(sessionId: string, mode: ChatMode | undefined, providerId: string, model: string): void {
		const session = this.sessionStore.getSession(sessionId);
		if (!session) {
			this.logUnknownSession(sessionId);
			return;
		}
		// Never the internal 'edit' mode of an editor action, which no picker can show.
		this.sessionStore.setSessionConfig(sessionId, mode === undefined || mode === 'edit' ? session.mode : mode, providerId, model);
		this.persistSessionState(sessionId);
	}

	/**
	 * Appends a user turn to the session store and tells every chat client about it. A turn
	 * used to reach only the store: the client that typed it echoed its own copy, and every
	 * other client — the desktop panel for a phone's message, the phone for the desktop's —
	 * streamed a reply to a question it never saw asked, until a tab switch or reconnect forced
	 * a full transcript refresh. `echoedBy` names the sink that already rendered the turn
	 * optimistically (an ordinary send); `undefined` means nobody did (a slash command's
	 * piggybacked message), so the origin is told too.
	 */
	private appendUserTurn(sessionId: string, turn: TranscriptEntry, echoedBy: string | undefined): void {
		const stored = this.sessionStore.appendMessage(sessionId, turn);
		const { runId, content, images, attachments, fromEditor } = turn;
		const shown = {
			sessionId, runId, content, turnId: stored?.id, images: images ?? [],
			...(attachments ? { attachments: attachments.map(a => ({ label: a.label })) } : {}),
			...(fromEditor ? { fromEditor } : {}),
		};
		if (echoedBy) {
			this.bus.postExcept(echoedBy, { type: 'userTurn', ...shown });
		} else {
			this.post({ type: 'userTurn', ...shown });
		}
	}

	/**
	 * Appends the host's own record of an authoritative assistant turn to the session store.
	 * Fed only from `agentStepEnd`'s content and the plain-streaming path's final text — never
	 * from individual `token` deltas, which posting `agentStepEnd` exists precisely to avoid
	 * needing. A session the store has not seeded yet (see {@link trackSessionSend}) is
	 * silently ignored, like every other {@link SessionStore} lookup miss.
	 */
	private recordAssistantTurn(sessionId: string, content: string): void {
		this.sessionStore.clearPending(sessionId);
		// A step that only called tools has nothing to say; its cards tell what it did.
		if (content.trim()) {
			this.sessionStore.appendMessage(sessionId, { role: 'assistant', content, runId: this.sessionStore.getSession(sessionId)?.runId });
			this.saveSoon(sessionId);
		}
	}

	/** How many chats have a run going right now, one still preparing its first request included. */
	runningChats(): number {
		const running = new Set(this.activeRequests.keys());
		for (const session of this.sessionStore.getSessions()) {
			if (session.streaming) {
				running.add(session.id);
			}
		}
		return running.size;
	}

	/** Marks a session's run as finished and persists — see {@link persistSessionState}. */
	private endSessionRun(sessionId: string, runId: string): void {
		this.sessionStore.endRun(sessionId, runId);
		this.persistSessionState(sessionId);
	}

	/**
	 * Compacts an oversized request before dispatch: old turns are replaced by a
	 * model-written summary and the webview is told to persist the replacement, so the
	 * next send arrives already compacted instead of paying the summary again.
	 *
	 * Takes the fully assembled `messages`, not the bare history, for two reasons: the
	 * system prompt and any attached context are what actually push a request over the
	 * threshold, and every dispatch path (agent, read-only tool loop, plain streaming)
	 * then gets the same treatment. `keepHead` covers `[system, context?, the request]`
	 * so compaction can never summarize away the request itself.
	 *
	 * `replaced` counts only messages after the head, all of which came from the
	 * webview's payload, so the count it reports stays in the webview's terms.
	 */
	private async compactHistory(
		provider: ChatProvider,
		messages: ChatMessage[],
		keepHead: number,
		params: { model: string; apiKey: string; baseUrl: string; maxTokens: number; signal: AbortSignal },
		post: SessionPost,
		sessionId: string,
		compactSystem?: string,
	): Promise<ChatMessage[]> {
		// The trim budget is passed too, so compaction always precedes the lossy trim.
		// In the units of our estimate, like the messages it is held against.
		const trimBudget = inEstimate(provider.info.id, params.model, this.configuredContextTokens(params.model, params.maxTokens, provider.info.id));
		const window = inEstimate(provider.info.id, params.model, this.windowFor(provider.info.id, params.model));
		// Judged, and summarized, on the prompt that will actually be sent: a full system
		// prompt the dispatch will swap for the compact one would otherwise make the request
		// look over the threshold, and ride along to the summarizer, where trimming cannot
		// shrink it. The result goes back out with the full prompt, for the dispatch to decide.
		const original = messages;
		const system = messages[0]?.role === 'system' ? messages[0].content : '';
		if (compactSystem !== undefined && needsCompactPrompt(estimateTokens(system), 0, trimBudget)) {
			messages = withSystemPrompt(messages, compactSystem);
		}
		// Same provider-derived trigger the agent loop uses: compacting early pays only where
		// a long prompt is expensive, and on a caching backend it throws the cache away.
		const trigger = provider.info.cachesPrompts ? CACHED_COMPACT_TRIGGER : COMPACT_TRIGGER;
		if (!shouldCompact(messages, window, trimBudget, trigger) || !canCompact(messages, keepHead)) {
			return original;
		}
		const basis = this.sessionStore.compactionBasis(sessionId);
		const res = await compactMessages(messages, async (toSummarize, maxTokens) => {
			let text = '';
			let truncated = false;
			// Best-effort: compactMessages swallows a thrown summarizer failure and degrades
			// to the lossy trim, so a rotated key here is a pure win with no new failure mode
			// to guard — the surrounding try/catch already existed.
			await withProviderResilience(this.registry, provider.info.id, params.model, async apiKey => {
				text = '';
				truncated = (await provider.streamChat({
					messages: toSummarize,
					model: params.model,
					apiKey,
					baseUrl: params.baseUrl,
					maxTokens: maxTokens + summaryThinkingRoom(provider.info.id, params.model),
					signal: params.signal,
					onToken: delta => { text += delta; },
				}))?.truncated === true;
			});
			return { text: stripThinking(text), truncated };
			// Bounded by the same budget the conversation itself is trimmed to, less the
			// summary. Unbounded, this was the largest request the chat ever sent — and the
			// one most likely to be refused, on the providers that most need compacting.
		}, keepHead, Math.max(1_000, trimBudget - SUMMARY_MAX_TOKENS));
		if (!res) {
			return original;
		}
		const summary = res.summary.content;
		// The summary of an earlier round is the head's last turn, and the new one was written from it.
		// Left in, the model is told an older state of the work first; dropped here as the store drops it.
		const superseded = messages.slice(0, keepHead).find(m => m.role === 'user' && m.content.startsWith(COMPACT_MARKER));
		const next = withSystemPrompt(res.messages.filter(m => m !== superseded), system);
		// Records the same values just posted to the webview into the store, which is what
		// actually applies them on this send's next turn — see SessionStore.applyCompaction's
		// doc for why this exact arithmetic is the subtlest thing the port had to get right.
		if (!this.sessionStore.applyCompaction(sessionId, summary, res.replaced, basis)) {
			return next; // good for this request; the chat moved on meanwhile
		}
		post({ type: 'compacted', summary, replaced: res.replaced, compactedBefore: this.sessionStore.compactedBefore(sessionId) });
		post({ type: 'info', message: `Compacted ${res.replaced} earlier message(s) (~${Math.round(res.before / 1000)}k → ~${Math.round(res.after / 1000)}k tokens).` });
		return next;
	}

	/**
	 * Non-inline Edit mode asks the model to return an entire file in one code block, which
	 * can need far more headroom than a normal chat reply. `maxTokens` is only an upper bound
	 * (it doesn't force the model to use it), so raising it here is free insurance against the
	 * model's response getting cut off mid-file.
	 */
	private effectiveMaxTokens(mode: ChatMode, inline: boolean, providerId?: string, model?: string): number {
		const configured = this.registry.getMaxTokens();
		// Raised only from the default, and only for the models that need it.
		const floor = model && configured <= 8192 ? outputFloorFor(providerId, model, providerId ? this.modelCache.get(providerId) : undefined) : 0;
		const wanted = Math.max(floor, mode === 'edit' && !inline ? Math.max(configured, 8192) : configured);
		// A backend that states a per-request token allowance charges the *reservation*
		// against it, not just the prompt: on Groq's 8k free tier the default 8192 exceeds
		// the whole allowance before a single character of conversation is added, so no
		// amount of trimming can rescue the request. `budgetsFor` splits the allowance
		// between the two halves so what is left still fits a conversation.
		return model ? this.budgetsFor(model, wanted, providerId).maxTokens : wanted;
	}

	private buildSystemPrompt(mode: ChatMode, base: string, inline = false, readTools = false, compact = false): string {
		if (compact) {
			// The compact identity already carries the brevity rule.
			return `${base}\n\n${modeDoctrine(mode, { inline, readTools, compact })}`;
		}
		const thinking = vscode.workspace.getConfiguration('stormcoder').get<boolean>('persona.thinking') !== false;
		return `${base}\n\n${modeDoctrine(mode, { inline, readTools, thinking })}\n\n${ChatViewProvider.CONCISE}`;
	}

	/**
	 * The full and compact system prompts for one send. See {@link basePrompts}.
	 *
	 * `stormcoder.persona.compactPrompt` is applied here, once, so no dispatch path has to
	 * know about it: `always` makes both the compact one (and sets `force`, which also
	 * condenses the tool schemas), `never` offers no compact one to fall back to.
	 */
	private async systemPrompts(mode: ChatMode, inline = false, readTools = false, sessionId?: string, budgetTokens?: number): Promise<{ full: string; compact: string | undefined; force: boolean }> {
		const base = await this.basePrompts(sessionId, budgetTokens, mode === 'agent' || readTools);
		const compact = this.buildSystemPrompt(mode, base.compact, inline, readTools, true);
		const setting = this.compactPromptSetting();
		if (setting === 'always') {
			return { full: compact, compact, force: true };
		}
		return {
			full: this.buildSystemPrompt(mode, base.full, inline, readTools),
			compact: setting === 'never' ? undefined : compact,
			force: false,
		};
	}

	/** `stormcoder.persona.compactPrompt`, with anything unrecognized read as the default. */
	private compactPromptSetting(): 'auto' | 'always' | 'never' {
		const value = vscode.workspace.getConfiguration('stormcoder').get<string>('persona.compactPrompt');
		return value === 'always' || value === 'never' ? value : 'auto';
	}

	/**
	 * Tells the user, once per model, that its request budget put it on the compact prompt —
	 * otherwise their skills and most of their rules vanish from its behavior unexplained.
	 */
	private noticeCompactPrompt(providerId: string, model: string, notice: string, post: SessionPost): void {
		const key = `${providerId}:${model}`;
		if (this.compactNoticed.has(key)) {
			return;
		}
		this.compactNoticed.add(key);
		post({ type: 'info', message: notice });
	}

	private async resolveContext(mode: ChatMode, attached?: AttachedContext, budgetTokens = 0, editTarget?: EditTarget): Promise<AttachedContext | undefined> {
		if (mode === 'edit') {
			// An inline action embeds its code in the prompt; whole-file Edit sends the file
			// exactly as snapshotted in `editTarget`, so the text the model rewrites is the text
			// the apply step later checks the file against.
			if (!editTarget) {
				return attached;
			}
			if (editTarget.range) {
				return undefined;
			}
			const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === editTarget.uri.toString());
			const name = vscode.workspace.asRelativePath(editTarget.uri);
			return { label: name, content: `File: ${name} (${doc?.languageId ?? 'plaintext'})\n\n${editTarget.original}` };
		}
		// Ask answers over what the user is looking at: fall back to the files open in
		// editor tabs when nothing was attached explicitly. Plan intentionally gets only
		// the user's requirement (plus anything they attached) — it plans, it doesn't read.
		if (mode === 'ask' && !attached) {
			const auto = vscode.workspace.getConfiguration('stormcoder').get<string>('ask.autoContext') ?? 'active';
			if (auto === 'off') {
				return undefined;
			}
			return this.openEditorsContext(auto === 'active', budgetTokens);
		}
		return attached;
	}

	/**
	 * Collects the URIs of the files open in editor tabs (active editor first, deduped) and
	 * renders them via {@link filesContext} so Ask mode can answer questions about what's
	 * loaded. When `activeOnly` is set, only the active editor is included.
	 */
	private async openEditorsContext(activeOnly = false, budgetTokens = 0): Promise<AttachedContext | undefined> {
		const active = vscode.window.activeTextEditor?.document.uri;
		const seen = new Set<string>();
		const uris: vscode.Uri[] = [];
		if (active) {
			seen.add(active.toString());
			uris.push(active);
		}
		// Active-only means exactly that: with no focused editor there is nothing to
		// attach. Falling through to the tab sweep here would quietly attach every open
		// file — the expensive behavior this setting exists to avoid.
		if (activeOnly) {
			return this.filesContext(uris, budgetTokens);
		}
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.input instanceof vscode.TabInputText && !seen.has(tab.input.uri.toString())) {
					seen.add(tab.input.uri.toString());
					uris.push(tab.input.uri);
				}
			}
		}
		return this.filesContext(uris, budgetTokens);
	}

	/**
	 * Renders the given files (per-file and total capped) as one attached-context block.
	 *
	 * Auto-attached, not chosen, so it is never allowed more than a quarter of the request
	 * budget: at the fixed 32k characters it was ~8k tokens, more than the whole budget of an
	 * 8k-allowance model — and, being protected, the one part of the request trimming would
	 * not touch until nothing else was left.
	 */
	private async filesContext(uris: vscode.Uri[], budgetTokens = 0): Promise<AttachedContext | undefined> {
		const TOTAL_CHARS = budgetTokens > 0 ? Math.min(32_000, Math.max(2_000, budgetTokens)) : 32_000;
		const PER_FILE_CHARS = Math.min(8_000, TOTAL_CHARS);
		const active = vscode.window.activeTextEditor?.document.uri;
		const parts: string[] = [];
		let total = 0;
		let included = 0;
		for (const uri of uris) {
			let doc: vscode.TextDocument;
			try {
				doc = await vscode.workspace.openTextDocument(uri);
			} catch {
				continue; // non-text or unreadable tab — skip it
			}
			const name = vscode.workspace.asRelativePath(uri);
			let text = doc.getText();
			if (text.length > PER_FILE_CHARS) {
				text = `${text.slice(0, PER_FILE_CHARS)}\n… [truncated, ${text.length} chars total]`;
			}
			if (total + text.length > TOTAL_CHARS) {
				parts.push(`File: ${name} (${doc.languageId}) — open but omitted for length.`);
				continue;
			}
			total += text.length;
			included++;
			parts.push(`File: ${name} (${doc.languageId})${uri.toString() === active?.toString() ? ' [active editor]' : ''}\n\n${text}`);
		}
		if (!included) {
			return undefined;
		}
		return {
			label: `Open editors (${included} file${included === 1 ? '' : 's'})`,
			content: `These files are currently open in the user's editor:\n\n${parts.join('\n\n---\n\n')}`,
		};
	}

	/** Sends the connected MCP servers' status + tool count to the settings panel. */
	private async postMcpStatus(): Promise<void> {
		if (this.engineHost.enabled) {
			// The harness connects to the servers itself; starting Stormcoder's own copies here would run each twice.
			let servers: Awaited<ReturnType<McpManager['resolveForEngine']>>['servers'] = [];
			let issues: string[] = this.engineMcpIssues;
			try {
				const resolved = await this.mcp.resolveForEngine({ interactive: false });
				servers = resolved.servers;
				issues = resolved.status;
			} catch {
				// Show what the last turn found.
			}
			this.post({
				type: 'mcp',
				status: [...servers.map(s => `${s.id}: will be connected by the Claude Code engine over ${s.config.type === 'http' ? 'HTTP' : 'stdio'} in an Agent chat (trusted folders only).`), ...issues],
				toolCount: 0,
				engineServers: servers.length,
			});
			return;
		}
		// Not waited for: the list shows each server as it stands and is sent again as that changes.
		this.mcpWatched = true;
		void this.mcp.ensureStarted();
		this.post({ type: 'mcp', status: this.mcp.getStatus(), toolCount: this.mcp.tools().length });
	}

	private async postConfig(): Promise<void> {
		const providers = await this.registry.resolveAll();
		const roles = await this.router.resolveAll();
		const cfg = vscode.workspace.getConfiguration('stormcoder');
		this.post({
			type: 'config',
			providers,
			selectedProvider: this.registry.getDefaultProviderId(),
			auto: { roles, reviewEnabled: this.router.isReviewEnabled(), decompose: this.router.isDecompose() },
			approval: parseApprovalPolicy(cfg.get<string>('guardrails.approval')),
			engine: this.engineConfig(),
			systemPrompt: this.registry.getSystemPrompt(),
			maxTokens: this.registry.getMaxTokens(),
			rules: cfg.get<string>('rules') ?? '',
			maxSteps: cfg.get<number>('agent.maxSteps') ?? 100,
			maxRunMinutes: cfg.get<number>('agent.maxRunMinutes') ?? 30,
			memoryEnabled: cfg.get<boolean>('memory.enabled') !== false,
			memoryRecentRuns: cfg.get<number>('memory.recentRuns') ?? 5,
			toolCalls: cfg.get<string>('chat.toolCalls') ?? 'grouped',
			voice: voiceProvider(cfg.get<string>('voice.provider')) !== 'off',
			notifications: cfg.get<string>('notifications') ?? 'attention',
			keepAwake: cfg.get<string>('agent.keepAwake') ?? 'whileRunning',
			voiceProvider: voiceProvider(cfg.get<string>('voice.provider')),
			voiceModel: cfg.get<string>('voice.model') ?? '',
			// Shown on a paired phone ("Connected · project"): which desktop and folder it is driving.
			workspaceName: (projectFolders()?.[0]?.name ?? '').slice(0, 60),
		});
		await this.postSkills();
		this.pushAvailableModels(providers);
	}

	/**
	 * Fetches the live model list for every provider that can be queried (key stored, env
	 * key, or no key required) and streams each result to the webview. Results are cached
	 * per provider so repeated config refreshes don't hammer the APIs; the cache is
	 * invalidated when a key changes (see `invalidateModelCache`).
	 */
	private readonly modelCache = new ModelCatalog((id, signal) => this.registry.listModels(id, signal));

	private pushAvailableModels(providers: { id: string; requiresApiKey: boolean; hasApiKey: boolean; hasEnvKey: boolean }[]): void {
		for (const p of providers) {
			if (p.requiresApiKey && !p.hasApiKey && !p.hasEnvKey) {
				// No credentials (any more): reset the webview's live list so it falls
				// back to the suggested models instead of showing a stale fetch.
				this.post({ type: 'models', provider: p.id, models: [] });
				continue;
			}
			void this.publishModels(p.id, false);
		}
	}

	/**
	 * Loads a provider's catalog and posts it — or, when the fetch fails, posts whatever is
	 * still cached along with the reason, so a client can say "couldn't load models" instead
	 * of silently presenting the hardcoded suggestions as if they were the account's catalog.
	 * A result superseded by a credential change is dropped: the change's own refresh posts.
	 */
	private async publishModels(providerId: string, refresh: boolean): Promise<void> {
		const generation = this.modelCache.generation(providerId);
		const current = () => this.modelCache.generation(providerId) === generation;
		try {
			const before = this.registry.getModel(providerId);
			const models = await this.modelCache.load(providerId, refresh);
			if (current()) {
				this.postModels(providerId, models);
				// A default follows the catalog, so loading one can change which model is selected.
				if (this.registry.getModel(providerId) !== before) {
					await this.postConfig();
				}
			}
		} catch (err) {
			if (current() && !isAbortError(err)) {
				this.postModels(providerId, this.modelCache.get(providerId) ?? [], err instanceof Error ? err.message : String(err));
			}
		}
	}

	/** Sends a provider's models to every client, with the efforts each takes and whether the chosen one is gone. */
	private postModels(providerId: string, models: ModelEntry[], error?: string): void {
		const info = this.registry.getProvider(providerId)?.info;
		this.post({
			type: 'models', provider: providerId,
			models: models.map(m => ({ ...m, effort: this.registry.effortLevels(providerId, m.id) })),
			missing: info ? missingModel(info, models, this.registry.getModel(providerId)) : undefined,
			...(error ? { error } : {}),
		});
	}

	private invalidateModelCache(providerId: string): void {
		this.modelCache.invalidate(providerId);
	}

	private post(message: Record<string, unknown> & { type: string }): void {
		// Delegates to the sink registry (Phase 3 of "remote control") instead of hardcoding
		// its destinations — config/skills/MCP pushes are idempotent, so broadcasting to every
		// registered sink is safe; each one renders only the parts it shows (or, for a
		// `wantsChat: false` sink, none of the chat-only types at all — see
		// `CHAT_ONLY_MESSAGE_TYPES`).
		this.bus.post(message);
	}

	// --- Remote control (Phase 5) -------------------------------------------------
	// A small public seam for `RemoteService`, which owns the reference to this provider
	// rather than the other way around: remote control is optional (off unless
	// `stormcoder.remote.enabled` is set and a relay URL is configured) and this provider is
	// not, so `RemoteService` is constructed from `extension.ts` and handed this instance,
	// instead of this already-2000+-line file growing a dependency on the transport layer.
	// These methods exist so `RemoteService` never needs `dispatchMessage`, `sessionStore`, or
	// `bus` made public individually.

	/**
	 * Registers a sink on the bus — the same registry the webview and Settings sinks use — and
	 * cancels any armed prompt escalation, exactly as `resolveWebviewView`/`openSettingsWindow`
	 * do for their own sinks on (re)connect.
	 */
	public attachRemoteSink(sink: MessageSink): void {
		this.bus.addSink(sink);
		this.cancelEscalations();
	}

	/** Unregisters a sink added via {@link attachRemoteSink}, arming escalation if that was the last chat-capable sink. */
	public detachRemoteSink(id: string): void {
		this.bus.removeSink(id);
		if (!this.bus.hasChatSink()) {
			this.armEscalations();
		}
	}

	/**
	 * Feeds one message from a remote sink through the same dispatcher every other sink's
	 * `onDidReceiveMessage` uses, so `dispatchMessage` itself never needs to become public. The
	 * cast mirrors what `onDidReceiveMessage`'s own `(m: WebviewToHost) => ...` callback already
	 * does implicitly — the message crossed a transport boundary (a WebSocket envelope's `p`
	 * here, `postMessage` there) and was never actually typechecked against `WebviewToHost`,
	 * only trusted to match its shape at runtime.
	 */
	public dispatchRemoteMessage(message: Record<string, unknown> & { type: string }, sinkId: string): void {
		this.dispatchMessage(message as unknown as WebviewToHost, sinkId);
	}

	/** Posts one message to exactly one sink — a thin passthrough so `RemoteService` doesn't need the bus itself. */
	public postToSink(sinkId: string, message: Record<string, unknown> & { type: string }): void {
		this.bus.postTo(sinkId, message);
	}

	/** The prompts (approvals and questions) still waiting for an answer, so a phone can drop cards for any other. */
	public pendingPromptIds(): string[] {
		return this.promptRegistry.allPending().map(prompt => prompt.id);
	}

	/** Whether Stop is holding a chat's queued follow-ups back, for the catch-up a new remote connection gets. */
	public isQueuePaused(sessionId: string): boolean {
		return this.queueDrains.isPaused(sessionId);
	}

	/** The live session store — `RemoteService` reads it into `snapshot.buildCatchUpMessages` on a new remote connection. */
	public getSessionStore(): SessionStore {
		return this.sessionStore;
	}

	/**
	 * Records the current remote-control connection status and broadcasts it — the source of
	 * truth `postRemote()` reads from. `RemoteService` calls this on every status transition
	 * (enabling/disabling, connecting, connected, disconnected) so every sink's status
	 * indicator (`media/pairing.js`) stays live instead of the `{enabled:false,connected:false}`
	 * stub this used to be stuck at. `idleDisabled` (Phase 7c) marks a disconnect that
	 * `stormcoder.remote.idleDisableHours` caused rather than settings/network — omit it (or
	 * pass `false`) for every other transition, which is every existing call site.
	 */
	public setRemoteStatus(enabled: boolean, connected: boolean, idleDisabled?: boolean, detail?: RemoteStatusDetail): void {
		this.remoteStatus = { enabled, connected, ...(idleDisabled ? { idleDisabled: true } : {}), ...detail };
		this.postRemote();
	}

	/**
	 * Registers (or, with `undefined`, unregisters) the callback `requestPairing` invokes.
	 * `RemoteService` provides its own `pair()` while a connection is running; `undefined`
	 * while remote control is off, so a `requestPairing` arriving in that window reports "not
	 * connected" instead of reaching a stale handler for a socket that no longer exists.
	 */
	public setPairingHandler(handler: (() => Promise<PairingHandlerResult>) | undefined): void {
		this.pairingHandler = handler;
	}

	/**
	 * Registers (or, with `undefined`, unregisters) the device-management callbacks
	 * `listDevices`/`revokeDevice` invoke — same lifecycle as {@link setPairingHandler}.
	 */
	public setDevicesHandler(handler: DevicesHandler | undefined): void {
		this.devicesHandler = handler;
	}

	/**
	 * Registers (or, with `undefined`, unregisters) the callback notified on every message from
	 * the desktop webview sink — see {@link localActivityHandler}'s own doc.
	 */
	public setLocalActivityHandler(handler: (() => void) | undefined): void {
		this.localActivityHandler = handler;
	}

	/**
	 * Opens (or reveals) the Settings editor tab: the same webview UI as the sidebar, but
	 * booted in settings-only mode so it fills a full editor column instead of the cramped
	 * side panel. Reuses all the existing provider/skill/MCP/auto-routing rendering.
	 */
	openSettingsWindow(): void {
		if (this.settingsPanel) {
			this.settingsPanel.reveal(vscode.ViewColumn.Active);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			'stormcoderSettings',
			'Stormcoder Settings',
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
			},
		);
		panel.webview.html = this.getHtml(panel.webview, true);
		const settingsSink: MessageSink = {
			id: SETTINGS_SINK_ID,
			kind: 'settings',
			wantsChat: false,
			post: message => { void panel.webview.postMessage(message); },
			dispose: () => { /* nothing to release beyond removing it from the bus */ },
		};
		this.bus.addSink(settingsSink);
		const settingsMessageSub = panel.webview.onDidReceiveMessage(
			(m: WebviewToHost) => this.dispatchMessage(m, SETTINGS_SINK_ID));
		panel.onDidDispose(() => {
			settingsMessageSub.dispose();
			this.settingsPanel = undefined;
			this.bus.removeSink(SETTINGS_SINK_ID);
			// The Settings tab is never chat-capable (`wantsChat: false`), so it never held up
			// a prompt in the first place — nothing to escalate on its account.
		});
		this.settingsPanel = panel;
	}

	private getHtml(webview: vscode.Webview, settingsOnly = false): string {
		const mediaUri = (file: string) =>
			webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', file));
		const nonce = getNonce();
		const csp = [
			`default-src 'none'`,
			`img-src ${webview.cspSource} https: data:`,
			`style-src ${webview.cspSource} 'unsafe-inline'`,
			`script-src 'nonce-${nonce}'`,
			`font-src ${webview.cspSource}`,
		].join('; ');

		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<link href="${mediaUri('main.css')}" rel="stylesheet" />
	<title>${settingsOnly ? 'Stormcoder Settings' : 'Stormcoder'}</title>
</head>
<body class="${settingsOnly ? 'settings-window' : ''}">
	<script nonce="${nonce}">window.__STORM_SETTINGS_ONLY__ = ${settingsOnly ? 'true' : 'false'};
	window.__STORM_HERO_URI__ = ${JSON.stringify(String(webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'shell', 'mark.svg'))))};</script>
${CHAT_APP_HTML}
	<script nonce="${nonce}" src="${mediaUri('qr.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('pairing.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('prompts.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('highlight.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('glyphs.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('toolGroups.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('contextMeter.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('markdown.js')}"></script>
	<script nonce="${nonce}" src="${mediaUri('main.js')}"></script>
</body>
</html>`;
	}

	/**
	 * Called once, from the extension's own `deactivate()` — the only place
	 * {@link PromptRegistry.settleAllUnanswered} is allowed to run (see its doc). Everything
	 * else (sinks, escalation timers) is already torn down via `context.subscriptions`/each
	 * sink's own `onDidDispose`, which fire on their own during a real shutdown; this exists
	 * only to make sure no run is left waiting on a promise that will never settle.
	 */
	dispose(): void {
		this.saveForExit();
		// A run still going when the folder changes or the app quits must be stopped, or its child process keeps working.
		// The commands first, and all of them: an abort would only begin to end them, and nothing it learns gets here any more.
		stopBackgroundCommands();
		for (const controller of this.activeRequests.values()) {
			controller.abort();
		}
		this.cancelEscalations();
		this.promptRegistry.settleAllUnanswered();
		this.commandTracker?.dispose();
	}
}

/** A command allowed for good in one project: its exact text and the folder it runs in, relative to the project. */
interface SavedCommand {
	readonly command: string;
	readonly dir: string;
}

/** What `/undo` knows about one run. */
interface RunRecord {
	readonly runId: string;
	/** When it last changed something. */
	at: number;
	readonly checkpoint: RunCheckpoint;
}

/**
 * One run's channel to the user: renders approvals and questions as cards inside the
 * chat tab that raised them, and remembers "always allow" decisions for that run.
 *
 * Scoped per run rather than shared across the extension for two reasons. A single
 * global approver could not say which tab was asking — two parallel agent runs produced
 * two identical, unattributable modal dialogs — and an "always allow" granted in one
 * conversation must not silently carry into another.
 */
class SessionApprover implements ToolApprover {
	/** Action signatures the user chose not to be asked about again this run. */
	private readonly alwaysAllowed = new Set<string>();
	/** The policy's {@link LiveApproval.tightened} when those were given. */
	private tightened = 0;

	constructor(
		private readonly view: ChatViewProvider,
		private readonly sessionId: string,
		private readonly runId: string,
		private readonly signal: AbortSignal,
	) { }

	async confirm(request: ApprovalRequest): Promise<ApprovalResult> {
		const tightened = this.view.tightenedCount(this.sessionId);
		if (tightened !== this.tightened) {
			// The user has switched to a stricter policy since: earlier blanket answers no longer count.
			this.tightened = tightened;
			this.alwaysAllowed.clear();
		}
		if (this.alwaysAllowed.has(request.signature) || (request.once && this.allowedBefore(request.signature))) {
			return { approved: true };
		}
		const saveable = request.saveable && this.view.mayUseSavedCommands(this.sessionId, this.runId) ? request.saveable : undefined;
		if (saveable && this.view.isSavedCommand(saveable.command, saveable.dir)) {
			return { approved: true };
		}
		const reply = await this.view.promptUser({
			type: 'approvalRequest',
			kind: request.kind,
			title: request.title,
			detail: request.detail,
			preview: request.preview ?? '',
			previewLanguage: request.previewLanguage ?? '',
			...(saveable ? { saveable: true } : {}),
			...(request.once ? { once: true } : {}),
		}, this.sessionId, this.runId, this.signal);
		if (!reply) {
			return this.nativeConfirm(request);
		}
		const approved = reply.approved === true;
		if (approved && request.once) {
			this.view.allowedReadsOf(this.sessionId).add(request.signature);
		}
		if (approved && reply.project === true && saveable) {
			await this.view.saveCommand(saveable.command, saveable.dir);
		}
		if (approved && reply.always === true) {
			this.alwaysAllowed.add(request.signature);
		}
		const feedback = typeof reply.feedback === 'string' ? reply.feedback : undefined;
		return { approved, feedback };
	}

	allowedBefore(signature: string): boolean {
		return this.view.allowedReadsOf(this.sessionId).has(signature);
	}

	/** The chat, so its background commands stay its own (see `AgentOptions.owner`). */
	get owner(): string {
		return this.sessionId;
	}

	watchCommand(root: vscode.Uri): Promise<(() => Promise<string | undefined>) | undefined> {
		return this.view.watchRunCommand(this.sessionId, this.runId, root);
	}

	watchStep(): Promise<(() => Promise<void>) | undefined> {
		return this.view.watchRunStep(this.sessionId, this.runId);
	}

	commandUnwatched(): void {
		this.view.noteUndoGap(this.runId, 'a command went on in the background, where its changes are not tracked');
	}

	recordWrite(write: FileWrite): void {
		this.view.recordRunWrite(this.sessionId, this.runId, write);
	}

	showPage(page: { title: string; html: string }): boolean {
		return this.view.publishPage(this.sessionId, this.runId, page.title, page.html);
	}

	async ask(question: UserQuestion): Promise<string> {
		const reply = await this.view.promptUser({
			type: 'askRequest',
			question: question.question,
			options: question.options,
			multiSelect: !!question.multiSelect,
			detail: question.detail ?? '',
		}, this.sessionId, this.runId, this.signal);
		if (!reply) {
			return this.nativeAsk(question);
		}
		return typeof reply.answer === 'string' ? reply.answer : '';
	}

	/** Fallback for when the chat view isn't open: a native modal. */
	private async nativeConfirm(request: ApprovalRequest): Promise<ApprovalResult> {
		const detail = request.preview
			? `${request.detail}\n\n${previewText(request.preview, 1_000)}`
			: request.detail;
		const choice = await vscode.window.showWarningMessage(
			request.title, { modal: true, detail }, 'Allow', 'Deny');
		return { approved: choice === 'Allow' };
	}

	/** Fallback for when the chat view isn't open: a native quick pick. */
	private async nativeAsk(question: UserQuestion): Promise<string> {
		const picked = await vscode.window.showQuickPick(
			question.options.map(o => ({ label: o.label, detail: o.description })),
			{ title: question.question, canPickMany: !!question.multiSelect, ignoreFocusOut: true },
		);
		if (!picked) {
			return '';
		}
		return Array.isArray(picked) ? picked.map(p => p.label).join(', ') : picked.label;
	}
}

function extractLastCodeBlock(text: string): string | undefined {
	const matches = [...text.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)];
	if (!matches.length) {
		return undefined;
	}
	return matches[matches.length - 1][1].replace(/\n$/, '');
}

function getNonce(): string {
	// A CSP nonce only works if it cannot be predicted, which Math.random does not give.
	return randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}
