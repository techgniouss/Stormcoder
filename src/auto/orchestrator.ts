/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { AgentCallbacks, AgentOptions, AgentRunner, RunResult } from '../agent/agentRunner';
import { streamBudgeted } from '../agent/budgetedStream';
import { contextTurn } from '../agent/context';
import type { RequestParts } from '../agent/contextUsage';
import { compactionWindowFor, requestBudgets } from '../agent/contextWindow';
import { Guardrails } from '../agent/guardrails';
import { ToolApprover, asString, commandTextOf, normalizeToolCall } from '../agent/tools';
import { McpToolset } from '../mcp/manager';
import { modeDoctrine } from '../persona/prompts';
import { TodoItem } from '../persona/todos';
import type { Skill } from '../skills';
import { ProviderRegistry } from '../providers/registry';
import { isKeyFailure, withProviderResilience } from '../providers/resilience';
import { ChatMessage, ChatProvider, ModelEntry, ToolCall, isAbortError, isTransientProviderError, modelSupportsTools } from '../providers/types';
import { AutoRole, CredentialMemo, RoleAssignment, RoleRouter } from './router';

/** Events the orchestrator emits as it moves through the plan → code → review phases. */
export interface AutoCallbacks {
	/** A new phase is starting. `streaming` is true for text phases (plan/review). */
	phase(role: AutoRole, assignment: RoleAssignment, streaming: boolean): void;
	/** A streamed text delta (plan/review text, or implementer narration). */
	token(delta: string): void;
	/** The implementer is beginning a new model step (open a fresh bubble). */
	agentStepStart(): void;
	/** The implementer's current step finished (authoritative full text). */
	agentStepEnd(content: string): void;
	/** `parentCallId` mirrors `AgentCallbacks.onToolStart`'s — set only for a sub-agent's own nested tool activity. */
	onToolStart(call: ToolCall, parentCallId?: string): void;
	/** `parentCallId` mirrors `AgentCallbacks.onToolEnd`'s. */
	onToolEnd(call: ToolCall, result: string, isError: boolean, parentCallId?: string): void;
	/** An informational note (skipped review, model fallback, step limit, …). */
	note(text: string): void;
	/** The implementer's visible checklist changed. */
	onTodos?(items: TodoItem[]): void;
}

export interface AutoRunParams {
	readonly history: ChatMessage[];
	readonly contextText?: string;
	readonly baseSystemPrompt: string;
	/**
	 * The condensed base prompt, sent in place of {@link baseSystemPrompt} to a phase whose
	 * model's request budget cannot carry it (see `needsCompactPrompt`).
	 */
	readonly compactBaseSystemPrompt?: string;
	/** `stormcoder.persona.thinking`: whether the implementer gets the <thinking> scaffold. */
	readonly thinking?: boolean;
	/** `stormcoder.persona.compactPrompt` is `always`: the implementer starts on the compact prompt and condensed schemas. */
	readonly forceCompactPrompt?: boolean;
	/** Told what each request of the implementer consists of; see `AgentOptions.onContext`. */
	readonly onContext?: (assignment: RoleAssignment, parts: RequestParts) => void;
	/** The skills the base prompt lists, for the planner and the implementer to open. */
	readonly skills?: readonly Skill[];
	readonly signal: AbortSignal;
	/**
	 * Drains course corrections the user typed while the run was in flight, so the
	 * implementer picks them up between steps exactly as a plain Agent run does.
	 */
	readonly steering?: () => string[];
}

/** Words that mark work big enough to be worth planning first. */
const BIG_WORK = /\b(refactor|migrat\w*|redesign|rewrite|architect\w*|overhaul|from scratch|across (the )?(app|codebase|project|repo)|entire|every (file|screen|page)|several|multiple|end[- ]to[- ]end|new feature|implement (a|the) .{25,}|build|create|add|set ?up|integrat\w*|auth\w*|database|\bdb\b|schema|app|website|site|api|backend|frontend|service|pipeline|dashboard|feature|system|module|support for|convert|port|upgrade|install)\b/i;

/** Signs of several separate asks in one message. */
const MULTI_ASK = /(^|\s)\d\s*[.)]\s|\b(and also|and then|also|then|after that|afterwards|as well as|plus|additionally|first|second|finally|next)\b|;/i;

/** A message that asks about the code rather than asking for a change, question mark or not. */
const QUESTION_START = /^(why|what|how|who|does|did|explain|tell me|show me|describe|summari[sz]e)\b/i;
/** A request for a change, which is work even when phrased as a question. */
const REQUEST_START = /^(please|can|could|would|will|should|do|go ahead|let's|lets|how about|what about|why don't|why not|what if (?:we|you))\b/i;
/** A change asked for on top of the question: "explain this and fix it", "why does it fail? fix it". */
const CHANGE_TOO = /(?:\b(?:and|then|also|please|so)\s+|[?？؟.;,]\s*)(?:please\s+|then\s+)?(?:fix|change|update|add|remove|delete|rename|make|write|create|refactor|replace|implement|correct|clean up|move)\b/i;
/** A question mark in any script, at the very end. */
const ENDS_ASKING = /[?？؟⁇]["')\]」\s]*$/;
/** Thanks and praise with nothing asked for. */
const THANKS = /^(?:(?:ok(?:ay)?|great|perfect|awesome|cool|nice|wow)[,.! ]*)*(?:(?:many |big )?(?:thanks|thank you|thx|ty|cheers)|(?:great|nice|good|excellent) (?:work|job)|well done|gracias|merci|danke|obrigad[oa]|grazie|धन्यवाद|शुक्रिया|谢谢|ありがとう)/i;
/** Words that ask for something more after the thanks. */
const MORE_THAN_THANKS = /\b(now|next|but|also|please|can|could|then|add|fix|change|make|run|do|remove|update|write|create|rename|use|try|let's|continue|go)\b/i;
/** A short answer that only makes sense against what the assistant just proposed. */
const FOLLOWS_PROPOSAL = /\b(yes|yep|sure|ok|okay|proceed|go ahead|do (?:it|that|this|so|all|both)|sounds good|continue|implement (?:it|this|that)|the plan|your plan|option|as you (?:said|suggested|proposed)|step \d)\b/i;

/** A letter from any script other than Latin (CJK, Devanagari, Cyrillic, Arabic, ...). */
const NON_LATIN_LETTER = /(?![\p{Script=Latin}])\p{L}/u;

/**
 * Common English function words and request verbs. At least one must appear in a message
 * for the English-keyword triage (BIG_WORK, MULTI_ASK, QUESTION_START) to be trusted.
 */
const ENGLISH_HINT = /\b(the|this|that|these|those|to|is|are|be|my|your|it|its|of|for|with|at|from|into|and|or|not|fix|rename|change|remove|delete|update|show|move|why|what|how|where|when|which|who|yes|ok|okay|continue|go|please|can|could|would|should|you|we)\b/i;
// Words shared with other languages are left out on purpose (a, an, no, me, in, on, was, do, i).

/** Several sentences: terminator (Latin, CJK, Devanagari, Arabic, Armenian) followed by more text. */
const SENTENCE_BREAK = /[.!?。！？।؟]+["')\]」]*(?:\s+\S|[。！？]\S)/u;

/** Code fences, or two or more file-like paths: signs of a multi-file job in any language. */
const CODE_OR_PATHS = /```|(?:[\w.-]+[\\/]){1,}[\w.-]+\.\w+[\s\S]*(?:[\w.-]+[\\/]){1,}[\w.-]+\.\w+/;

/**
 * Whether the message is plausibly English. The triage keyword lists are English only, so for
 * any other language they prove nothing: no BIG_WORK hit does not mean the request is small.
 * Language-independent heuristic, no model call: a letter from a non-Latin script means not
 * English, and Latin-script text (Spanish, German, French, ...) is English only if it carries
 * at least one common English word. Wrong in the safe direction: terse English with no such
 * word ("fix typo") merely plans, whereas a foreign big job is never called simple.
 */
export function looksEnglish(text: string): boolean {
	return !NON_LATIN_LETTER.test(text) && ENGLISH_HINT.test(text);
}

/** What {@link isSimpleRequest} needs to know beyond the message itself. */
export interface TriageContext {
	/** Editor or file context text was attached to the request. */
	readonly hasContext?: boolean;
	/** The conversation carries image attachments. */
	readonly hasImages?: boolean;
	/** The previous assistant turn, when there is one. */
	readonly previousAssistant?: string;
	/** Number of messages in the conversation. */
	readonly historyLength?: number;
}

/** Whether an assistant reply looks like a plan or proposal awaiting a go-ahead. */
function looksLikePlan(text: string | undefined): boolean {
	if (!text) {
		return false;
	}
	return text.length > 600 || /(^|\n)\s*\d+[.)]\s/.test(text) || /\b(plan|proposal|proceed|shall i|should i|want me to)\b/i.test(text);
}

/**
 * Whether a message only asks a question about the code (no change requested), so the
 * implementer should answer it rather than be handed a plan to carry out. Thanks count: there is
 * nothing to do about them either.
 */
export function isQuestionOnly(text: string): boolean {
	const t = text.trim();
	if (!t) {
		return false;
	}
	if (t.length < 80 && THANKS.test(t) && !MORE_THAN_THANKS.test(t)) {
		return true;
	}
	if (REQUEST_START.test(t) || CHANGE_TOO.test(t)) {
		return false;
	}
	// Over several lines an opening "what" may head anything; only a closing question mark settles it.
	return ENDS_ASKING.test(t) || (!t.includes('\n') && QUESTION_START.test(t));
}

/**
 * Whether a request is small enough to skip the plan and review phases. A question always is,
 * whatever is attached and whatever came before it: it is answered, not carried out. For a change
 * this is an allow-list: simple only when short, a single paragraph, free of multi-step or big-work
 * wording, carrying no attached context or images, and not answering a plan the assistant just put
 * forward (a bare "yes" or "do it" after a large plan must still plan and review). Anything else plans.
 */
export function isSimpleRequest(text: string, ctx: TriageContext = {}): boolean {
	const t = text.trim();
	if (isQuestionOnly(t)) {
		return true;
	}
	if (!t || t.length > 200 || t.includes('\n')) {
		return false;
	}
	if (ctx.hasContext || ctx.hasImages || ((t.length < 25 || FOLLOWS_PROPOSAL.test(t)) && looksLikePlan(ctx.previousAssistant))) {
		return false;
	}
	// Language-independent signals first: they hold whatever language the request is in.
	if (CODE_OR_PATHS.test(t) || SENTENCE_BREAK.test(t)) {
		return false;
	}
	// The keyword checks below are English only. A message that does not look English cannot be
	// vouched for by them, so it plans (the safe default: a plan costs a call, a misjudged big
	// job costs an unplanned, unreviewed change).
	if (!looksEnglish(t)) {
		return false;
	}
	if (BIG_WORK.test(t) || MULTI_ASK.test(t)) {
		return false;
	}
	// A terse follow-up ("yes", "continue") deep into a conversation refers to earlier, possibly large work.
	if (t.length < 25 && (ctx.historyLength ?? 0) > 4) {
		return false;
	}
	return true;
}

/** Collects what the implementer did, so the reviewer can critique the real changes. */
export interface ChangeSink {
	readonly narration: string[];
	readonly changes: string[];
	/** write_file/edit_file renderings awaiting their result, by tool call id; only a successful call is committed. */
	readonly pending?: Map<string, string>;
	/**
	 * How the implementation phase ended, when it ended for any reason other than
	 * finishing. The reviewer is told: reviewing a half-applied change as though it were
	 * the finished article is how an Auto run reports "correct and complete" over work
	 * that stopped at the step limit.
	 */
	unfinished?: string;
}

/** How many of the implementer's last narrations the reviewer's brief carries. */
const REVIEW_NARRATIONS = 6;

/** Step ceiling for the single post-review fix round. */
const FIX_ROUND_MAX_STEPS = 20;

/** Whether a review ends with an ISSUES verdict; tolerant of case, bold and punctuation, read from the last lines. */
export function reviewVerdictIsIssues(text: string): boolean {
	const tail = text.trim().split('\n').slice(-3).join('\n');
	const m = /verdict\W*(issues|pass)/i.exec(tail);
	return !!m && m[1].toLowerCase() === 'issues';
}

/** Keeps the end of a long text (the most recent work), marking the cut. */
function capTail(text: string, max: number): string {
	return text.length > max ? `… [earlier output omitted, ${text.length} chars total]\n` + text.slice(text.length - max) : text;
}

/** Step budget for the planner's read-only exploration; a plan needs a handful of reads, not a run. */
const PLAN_MAX_STEPS = 20;

/**
 * Orchestrates an "Auto" run: it plans with one model, implements with another (driving
 * the agent tool-loop), and reviews with a third — each chosen by the {@link RoleRouter}.
 *
 * Consistency guarantees: each phase uses exactly the model resolved for its role. A role
 * the user *explicitly configured* is never substituted — if it can't run, the run stops
 * with a clear message. Only *inferred* roles fall back to the next best model, and only
 * when the first fails with a model-not-found-style error before any side effects.
 */
export class AutoOrchestrator {
	constructor(
		private readonly registry: ProviderRegistry,
		private readonly router: RoleRouter,
		private readonly approver: ToolApprover,
		private readonly maxSteps: number,
		private readonly mcp?: McpToolset,
		/**
		 * The host's cached model catalog for a provider, when it has been fetched. Without
		 * it every Auto run sized its context window from the model *name* alone, so any
		 * model the name table doesn't know fell back to the conservative default — which
		 * made compaction fire after the first few file reads and summarize away the working
		 * state the implementer still needed. The plain Agent path has always used it.
		 */
		private readonly catalog?: (providerId: string) => ModelEntry[] | undefined,
		/**
		 * Wall-clock ceiling for the whole Auto run, in ms; 0 for none. Shared across the
		 * phases rather than granted to each: three phases with a 30-minute ceiling apiece
		 * is a 90-minute run, which is not what the setting says.
		 */
		private readonly maxRunMs = 0,
		/** Per-step timing notes, forwarded to every runner this orchestrates. */
		private readonly traceTiming = false,
		/**
		 * The run's already-resolved {@link Guardrails} (the remote approval floor already
		 * applied, per "Phase 7a" — see `chatViewProvider.ts`'s `guardrailsForRun`). Forwarded
		 * to every `AgentRunner` this orchestrates, most importantly the implementer phase
		 * (`runCode`/`runCodeDecomposed`), which is a real write/command-capable tool loop and
		 * would otherwise fall back to `AgentRunner`'s own `loadGuardrails()` default —
		 * silently re-reading the unfloored, possibly `yolo`, desktop setting for a run that
		 * may have been triggered remotely. Optional only so a caller that has no `Guardrails`
		 * value on hand yet (none exist today) still compiles; `AgentRunner` supplies its own
		 * default in that case, same as before this parameter existed.
		 */
		private readonly guardrails?: Guardrails,
	) { }

	/** When this Auto run started, so each phase gets what is left rather than a fresh budget. */
	private startedAt = Date.now();

	/** See {@link AutoRunParams.skills}; set when the run starts. */
	private skills: readonly Skill[] = [];
	/** See {@link AutoRunParams.onContext}. */
	private onContext: AutoRunParams['onContext'];

	/** Whether this run already said it uses the compact prompt; once covers every phase. */
	private compactNoted = false;

	/** See {@link AutoRunParams.forceCompactPrompt}; set when the run starts. */
	private forceCompactPrompt = false;

	/** Relays a phase's switch to the compact prompt, once per run. */
	private noteCompactPrompt(cb: AutoCallbacks, notice: string): void {
		if (!this.compactNoted) {
			this.compactNoted = true;
			cb.note(notice);
		}
	}

	/** The wall-clock allowance to hand the next runner, floored so a late phase still runs. */
	private remainingRunMs(): number {
		if (this.maxRunMs <= 0) {
			return 0;
		}
		return Math.max(60_000, this.maxRunMs - (Date.now() - this.startedAt));
	}

	/** `stormcoder.agent.maxContextTokens`, which bounds every phase here as it does a named model's run. */
	private pinnedTokens(): number | undefined {
		const pinned = vscode.workspace.getConfiguration('stormcoder').get<number>('agent.maxContextTokens');
		return typeof pinned === 'number' && pinned > 0 ? pinned : undefined;
	}

	/** The options every runner in this pipeline shares. */
	private runLimits(): Pick<AgentOptions, 'maxRunMs' | 'traceTiming' | 'skills'> {
		return { maxRunMs: this.remainingRunMs(), traceTiming: this.traceTiming, skills: this.skills };
	}

	/**
	 * Reply reservation and conversation budget for a text phase, clamped by any per-request
	 * allowance the backend has already stated in its response headers.
	 */
	private textBudgets(provider: ChatProvider, assignment: RoleAssignment, maxTokens: number): { maxTokens: number; contextBudget: number } {
		return requestBudgets({
			model: assignment.model,
			maxOutputTokens: maxTokens,
			override: this.pinnedTokens(),
			entries: this.catalog?.(assignment.providerId),
			stated: provider.rateLimit?.(assignment.model)?.requestCeiling,
		});
	}

	/**
	 * Context window, trim budget and reply cap for the implementer's model, from the same
	 * {@link requestBudgets} every other path sizes its requests with. Derived from the window
	 * alone, an 8k-window model was handed an 8k conversation *and* the full reply reservation,
	 * and an allowance the backend had already stated was ignored until the run re-learned it.
	 */
	private budgetFor(provider: ChatProvider, assignment: RoleAssignment, maxTokens: number): Pick<AgentOptions, 'contextWindow' | 'maxContextTokens' | 'maxOutputTokens'> {
		const entries = this.catalog?.(assignment.providerId);
		const budgets = requestBudgets({
			model: assignment.model,
			maxOutputTokens: maxTokens,
			override: this.pinnedTokens(),
			entries,
			stated: provider.rateLimit?.(assignment.model)?.requestCeiling,
		});
		return {
			contextWindow: compactionWindowFor(assignment.model, entries, this.pinnedTokens()),
			maxContextTokens: budgets.contextBudget,
			// Only when the request had to be split: the option also lowers the run's budget
			// floor, which is right for a derived ceiling and wrong for a roomy window.
			maxOutputTokens: budgets.maxTokens < maxTokens ? budgets.maxTokens : undefined,
		};
	}

	async run(params: AutoRunParams, cb: AutoCallbacks): Promise<void> {
		this.startedAt = Date.now();
		this.forceCompactPrompt = !!params.forceCompactPrompt;
		this.skills = params.skills ?? [];
		this.onContext = params.onContext;
		// One credential sweep for all three roles rather than one per role.
		const memo: CredentialMemo = new Map();
		// The planner and the implementer are both handed the conversation, so if it carries
		// image attachments they must be able to read them; the reviewer is given a text-only
		// brief and is not constrained. Routing on this beats discovering it as a provider 400
		// several phases in, and it means an image simply steers Auto to a model that can see.
		const needs = { vision: params.history.some(m => !!m.images?.length) };
		const codeCandidates = await this.router.resolveRoleCandidates('code', needs, memo);
		const maxTokens = this.registry.getMaxTokens();
		const ctxMessages: ChatMessage[] = params.contextText
			? [contextTurn(params.contextText)]
			: [];
		const lastUser = [...params.history].reverse().find(m => m.role === 'user')?.content ?? '';
		const previousAssistant = [...params.history].reverse().find(m => m.role === 'assistant')?.content;

		// --- 0. TRIAGE ----------------------------------------------------------
		// A small, self-contained request does not need a planning model, a plan to follow and a
		// reviewer on top: each phase is a full model round trip, so a one-line fix cost minutes.
		// Resolved before the plan and review roles so an unavailable planner cannot fail it. A
		// user who pinned a plan or review model asked for that pipeline, so it is not skipped.
		const pinned = (await this.router.resolveRoleCandidates('plan', needs, memo))[0]?.source === 'configured'
			|| (this.router.isReviewEnabled() && (await this.router.resolveRoleCandidates('review', {}, memo))[0]?.source === 'configured');
		if (!pinned && isSimpleRequest(lastUser, {
			hasContext: !!params.contextText?.trim(),
			hasImages: !!params.history.at(-1)?.images?.length,
			previousAssistant,
			historyLength: params.history.length,
		})) {
			requireReady(codeCandidates[0]);
			const question = isQuestionOnly(lastUser);
			cb.note(question ? 'Question — answering directly, no separate plan or review.' : 'Small request — implementing directly, no separate plan or review.');
			const sink: ChangeSink = { narration: [], changes: [], pending: new Map() };
			await this.runCode(codeCandidates, [
				{ role: 'system', content: codeSystem(params.baseSystemPrompt, false, params.thinking, false) },
				...ctxMessages,
				...params.history,
			], maxTokens, params.signal, cb, sink, params.steering, compactOf(params, (base, compact) => codeSystem(base, compact, params.thinking, false)));
			return;
		}

		const planCandidates = await this.router.resolveRoleCandidates('plan', needs, memo);
		const reviewEnabled = this.router.isReviewEnabled();
		let reviewCandidates = reviewEnabled ? await this.router.resolveRoleCandidates('review', {}, memo) : [];

		// Pre-flight. Plan and code are required; a broken *configured* role hard-stops.
		requireReady(planCandidates[0]);
		requireReady(codeCandidates[0]);
		if (reviewCandidates.length && !reviewCandidates[0].ready) {
			if (reviewCandidates[0].source === 'configured') {
				requireReady(reviewCandidates[0]); // user pinned a model we can't run — surface it
			} else {
				cb.note(`Skipping review — ${reviewCandidates[0].problem}`);
				reviewCandidates = [];
			}
		}

		// --- 1. PLAN ------------------------------------------------------------
		// A planner that can read the repository names real files; one that cannot invents them.
		// Text-only streaming remains the fallback for a model without tool calling.
		const planSeed: ChatMessage[] = [
			{ role: 'system', content: planSystem(params.baseSystemPrompt, true) },
			...ctxMessages,
			...params.history,
		];
		const toolPlan = await this.planWithTools(planCandidates, planSeed, maxTokens, params.signal, cb);
		let planText = toolPlan.plan;
		if (planText === undefined) {
			// Never repeat the request on a provider that just failed it.
			const textCandidates = planCandidates.filter(c => !toolPlan.failedProviders.has(c.providerId));
			if (!textCandidates.some(c => c.ready)) {
				throw toolPlan.failure instanceof Error ? toolPlan.failure : new Error('No planning model is available.');
			}
			planText = await this.streamWithFallback('plan', textCandidates, [
				{ role: 'system', content: planSystem(params.baseSystemPrompt) },
				...ctxMessages,
				...params.history,
			], maxTokens, params.signal, cb, compactOf(params, planSystem));
		}

		if (params.signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}

		// --- 2. IMPLEMENT (agent tool-loop) -------------------------------------
		const sink: ChangeSink = { narration: [], changes: [], pending: new Map() };
		const steps = this.router.isDecompose() ? extractSteps(planText) : [];
		if (steps.length >= MIN_DECOMPOSED_STEPS) {
			await this.runCodeDecomposed(codeCandidates, steps, planText, ctxMessages, params, maxTokens, cb, sink);
		} else {
			await this.runCode(codeCandidates, [
				{ role: 'system', content: codeSystem(params.baseSystemPrompt, false, params.thinking) },
				...ctxMessages,
				...params.history,
				{ role: 'assistant', content: `Here is the plan to follow:\n\n${planText}` },
				{ role: 'user', content: 'Implement this plan now using the tools.' },
			], maxTokens, params.signal, cb, sink, params.steering, compactOf(params, (base, compact) => codeSystem(base, compact, params.thinking)));
		}

		if (!reviewCandidates.length || params.signal.aborted) {
			return;
		}

		// --- 3. REVIEW ----------------------------------------------------------
		// The brief is capped: the last few narrations and truncated changes, about 40% of the
		// review model's request budget, so a long implementation cannot overflow the reviewer.
		const reviewBudgetChars = Math.max(6000, Math.floor(this.reviewBudgetTokens(reviewCandidates[0], maxTokens) * 4 * 0.4));
		const changesText = capTail(sink.changes.join('\n\n') || '(no file or command changes were recorded)', Math.floor(reviewBudgetChars * 0.7));
		const narrationText = capTail(sink.narration.slice(-REVIEW_NARRATIONS).join('\n') || '(none)', Math.floor(reviewBudgetChars * 0.2));
		let reviewText: string;
		try {
			reviewText = await this.streamWithFallback('review', reviewCandidates, [
				{ role: 'system', content: reviewSystem(params.baseSystemPrompt) },
				{
					role: 'user',
					content:
						`Original request:
${truncate(lastUser, Math.floor(reviewBudgetChars * 0.1))}

` +
						`Plan that was followed:
${truncate(planText, Math.floor(reviewBudgetChars * 0.2))}

` +
						`Implementer's summary:
${narrationText}

` +
						`Actual changes made:
${changesText}

` +
						(sink.unfinished
							? `IMPORTANT — the implementation did NOT run to completion:
${sink.unfinished}
` +
							`Treat the changes above as partial. Say explicitly what is still missing; do not report the work complete.

`
							: '') +
						`Review the changes above against the request and plan. Point out correctness bugs, ` +
						`missed steps and risks. Be concise and specific. If it is correct and complete, say so.`,
				},
			], maxTokens, params.signal, cb, compactOf(params, reviewSystem));
		} catch (err) {
			// The implementation is finished and on disk; a reviewer that cannot run must not turn it into a failed run.
			if (params.signal.aborted || isAbortError(err)) {
				throw err;
			}
			cb.note(`Review skipped: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}

		// One fix round, not a loop: the reviewer has no tools and can be wrong, so what it
		// reports is handed to the implementer as claims to verify, and the run ends after.
		// A partial implementation is not retried here — it already says why it stopped.
		if (!reviewVerdictIsIssues(reviewText) || params.signal.aborted || sink.unfinished) {
			return;
		}
		cb.note('The review found problems — running one fix round.');
		await this.runCode(codeCandidates, [
			{ role: 'system', content: codeSystem(params.baseSystemPrompt, false, params.thinking) },
			...ctxMessages,
			...params.history,
			{ role: 'assistant', content: `Plan that was followed:

${truncate(planText, 6000)}

What I implemented:
${sink.narration.slice(-3).join('\n') || '(see the changes above)'}` },
			{ role: 'user', content: `An independent reviewer, who could not run anything, reported these problems:

${truncate(reviewText, 8000)}

Check each one against the actual code. Fix the ones that are real using your tools, ignore any that are wrong and say why, then re-run the project's build or tests.` },
		], maxTokens, params.signal, cb, sink, params.steering, compactOf(params, (base, compact) => codeSystem(base, compact, params.thinking)), FIX_ROUND_MAX_STEPS);
	}

	/** Request budget in tokens of a role's first candidate, for sizing the review brief. */
	private reviewBudgetTokens(a: RoleAssignment | undefined, maxTokens: number): number {
		const provider = a ? this.registry.getProvider(a.providerId) : undefined;
		if (!a || !provider) {
			return 16000;
		}
		return this.textBudgets(provider, a, maxTokens).contextBudget;
	}

	/**
	 * Plans with read-only tools so the plan is grounded in files the planner actually opened.
	 * A candidate's text counts as the plan only when its run finished (`reason === 'done'`);
	 * otherwise the next candidate is tried. `plan` is undefined when no candidate produced one
	 * (no tool calling, or every attempt ended early), and `failedProviders` names providers
	 * that failed outright so the text-only fallback does not repeat the request on them.
	 */
	private async planWithTools(
		candidates: RoleAssignment[],
		seed: ChatMessage[],
		maxTokens: number,
		signal: AbortSignal,
		cb: AutoCallbacks,
	): Promise<{ plan?: string; failedProviders: Set<string>; failure?: unknown }> {
		const failedProviders = new Set<string>();
		let failure: unknown;
		for (let i = 0; i < candidates.length; i++) {
			const a = candidates[i];
			if (!a.ready || failedProviders.has(a.providerId)) {
				continue;
			}
			const provider = this.registry.getProvider(a.providerId);
			if (!provider?.runAgentStep || !modelSupportsTools(provider.info, a.model)) {
				continue;
			}
			cb.phase('plan', a, false);
			const runner = new AgentRunner(provider, this.approver, Math.min(this.maxSteps, PLAN_MAX_STEPS), {
				readOnly: true,
				guardrails: this.guardrails,
				fastFailRateLimit: candidates.slice(i + 1).some(c => c.ready),
				...this.budgetFor(provider, a, maxTokens),
				keepHead: seed.length,
				...this.runLimits(),
				...this.keyResilienceOptions(a.providerId, a.model),
			});
			let plan = '';
			try {
				const outcome = await runner.run(seed, {
					model: a.model,
					apiKey: await this.apiKey(a.providerId),
					baseUrl: this.registry.getBaseUrl(a.providerId),
					maxTokens,
					signal,
				}, {
					onStepStart: () => cb.agentStepStart(),
					onToken: delta => cb.token(delta),
					onStepEnd: content => { if (content.trim()) { plan = content; } cb.agentStepEnd(content); },
					onToolStart: (call, parentCallId) => cb.onToolStart(call, parentCallId),
					onToolEnd: (call, result, isError, parentCallId) => cb.onToolEnd(call, result, isError, parentCallId),
					onNote: text => cb.note(text),
				});
				if (outcome.reason === 'done') {
					if (plan.trim()) {
						return { plan, failedProviders };
					}
					continue;
				}
				// An unfinished planning run's last message is a fragment, not a plan.
				if (outcome.detail) {
					cb.note(`Planning: ${outcome.detail}`);
				}
				if (outcome.failure) {
					failure = outcome.failure;
					failedProviders.add(a.providerId);
				}
				if (outcome.reason === 'limit') {
					// It explored for as long as it may. Another model would explore as long again from nothing.
					break;
				}
			} catch (err) {
				if (signal.aborted || isAbortError(err)) {
					throw err;
				}
				cb.note(`Planning with tools failed (${err instanceof Error ? err.message : String(err)}).`);
				failure = err;
				failedProviders.add(a.providerId);
			}
		}
		return { failedProviders, failure };
	}



	/**
	 * The candidate the implementer falls back to after candidate `i` failed with `err`, or -1.
	 * Only an inferred role, and only while nothing has happened yet: a second model picking up
	 * half-applied work it never saw would redo or contradict it.
	 */
	private implementerFallback(candidates: readonly RoleAssignment[], i: number, err: unknown, sink: ChangeSink): number {
		const untouched = sink.narration.length === 0 && sink.changes.length === 0;
		return candidates[i].source === 'inferred' && untouched ? nextCandidate(candidates, i, err) : -1;
	}

	/** Streams a text phase (plan/review), falling back to the next inferred candidate when it fails. */
	private async streamWithFallback(
		role: AutoRole,
		candidates: RoleAssignment[],
		messages: ChatMessage[],
		maxTokens: number,
		signal: AbortSignal,
		cb: AutoCallbacks,
		compactSystem?: string,
	): Promise<string> {
		let lastError: unknown;
		for (let i = 0; i < candidates.length; i++) {
			const a = candidates[i];
			if (!a.ready) {
				lastError = new Error(`${a.roleLabel} model is unavailable — ${a.problem ?? 'not configured.'}`);
				continue;
			}
			cb.phase(role, a, true);
			try {
				return await this.streamOnce(a, messages, maxTokens, signal, cb, compactSystem);
			} catch (err) {
				if (signal.aborted) {
					throw err;
				}
				const next = a.source === 'inferred' ? nextCandidate(candidates, i, err) : -1;
				if (next >= 0) {
					cb.note(fallbackNote(a, candidates[next], err));
					lastError = err;
					i = next - 1;
					continue;
				}
				throw a.source === 'configured' && isModelError(err) ? describePinnedModelError(a, err) : err;
			}
		}
		throw lastError instanceof Error ? lastError : new Error(`No model available for ${role}.`);
	}

	private async streamOnce(
		assignment: RoleAssignment,
		messages: ChatMessage[],
		maxTokens: number,
		signal: AbortSignal,
		cb: AutoCallbacks,
		compactSystem?: string,
	): Promise<string> {
		const provider = this.registry.getProvider(assignment.providerId);
		if (!provider) {
			throw new Error(`${assignment.roleLabel} provider "${assignment.providerId}" is unavailable.`);
		}
		// Sized exactly as the plain streaming path sizes a request. These phases used to send
		// the conversation untrimmed with the full configured reservation, so on a backend with
		// a small per-request allowance the planner was refused before the implementer — which
		// does learn its ceiling — ever got to run.
		const budgets = this.textBudgets(provider, assignment, maxTokens);
		let outputStarted = false;
		const { text, truncated, compactPrompt } = await withProviderResilience(this.registry, assignment.providerId, assignment.model, apiKey => streamBudgeted(provider, {
			messages,
			model: assignment.model,
			apiKey,
			baseUrl: this.registry.getBaseUrl(assignment.providerId),
			...budgets,
			compactSystem,
			signal,
			onToken: delta => { outputStarted ||= !!delta; cb.token(delta); },
			onNotice: text => cb.note(text),
		}), () => !outputStarted && !signal.aborted);
		if (compactPrompt) {
			this.noteCompactPrompt(cb, `${assignment.model}'s request budget is too small for the full instructions, so the ${assignment.roleLabel} phase was sent the compact prompt: condensed instructions, project rules shortened, active skills left out.`);
		}
		if (truncated) {
			// A cut-off plan or review feeds the next phase; say so rather than passing a
			// half-finished document downstream silently.
			cb.note(`The ${assignment.roleLabel} output is still incomplete after several continuations — raise "stormcoder.maxTokens" for a fuller result.`);
		}
		return text;
	}

	/** Runs the implementation tool-loop, falling back to the next inferred model on an early model error. */
	private async runCode(
		candidates: RoleAssignment[],
		seed: ChatMessage[],
		maxTokens: number,
		signal: AbortSignal,
		cb: AutoCallbacks,
		sink: ChangeSink,
		steering?: () => string[],
		compactSystem?: string,
		maxSteps = this.maxSteps,
	): Promise<void> {
		let lastError: unknown;
		for (let i = 0; i < candidates.length; i++) {
			const a = candidates[i];
			if (!a.ready) {
				lastError = new Error(`${a.roleLabel} model is unavailable — ${a.problem ?? 'not configured.'}`);
				continue;
			}
			const provider = this.registry.getProvider(a.providerId);
			if (!provider) {
				lastError = new Error(`Implementation provider "${a.providerId}" is unavailable.`);
				continue;
			}
			cb.phase('code', a, false);
			// The whole seed is the task definition (system prompt, context, plan, the
			// instruction); only what the agent produces during the run may be compacted.
			const runner = new AgentRunner(provider, this.approver, Math.min(maxSteps, this.maxSteps), {
				mcp: this.mcp,
				guardrails: this.guardrails,
				fastFailRateLimit: candidates.slice(i + 1).some(c => c.ready),
				...this.budgetFor(provider, a, maxTokens),
				keepHead: seed.length,
				onContext: parts => this.onContext?.(a, parts),
				steering,
				...this.runLimits(),
				...this.keyResilienceOptions(a.providerId, a.model),
				compactSystemPrompt: compactSystem,
				onCompactPrompt: notice => this.noteCompactPrompt(cb, notice),
				forceCompactPrompt: this.forceCompactPrompt,
			});
			try {
				const outcome = await runner.run(
					seed,
					{
						model: a.model,
						apiKey: await this.apiKey(a.providerId),
						baseUrl: this.registry.getBaseUrl(a.providerId),
						maxTokens,
						signal,
					},
					agentCallbacks(cb, sink),
				);
				// A provider failure comes back as a result, not a throw — decided here by the
				// same rule as a thrown one below.
				const next = outcome.failure ? this.implementerFallback(candidates, i, outcome.failure, sink) : -1;
				if (next >= 0) {
					cb.note(fallbackNote(a, candidates[next], outcome.failure));
					lastError = outcome.failure;
					i = next - 1;
					continue;
				}
				noteOutcome(cb, sink, outcome);
				return;
			} catch (err) {
				if (signal.aborted) {
					throw err;
				}
				const next = this.implementerFallback(candidates, i, err, sink);
				if (next >= 0) {
					cb.note(fallbackNote(a, candidates[next], err));
					lastError = err;
					i = next - 1;
					continue;
				}
				throw a.source === 'configured' && isModelError(err) ? describePinnedModelError(a, err) : err;
			}
		}
		throw lastError instanceof Error ? lastError : new Error('No implementation model available.');
	}

	/** Planner-decomposition path: run a fresh sub-agent for each numbered plan step, in order. */
	private async runCodeDecomposed(
		candidates: RoleAssignment[],
		steps: string[],
		planText: string,
		ctxMessages: ChatMessage[],
		params: AutoRunParams,
		maxTokens: number,
		cb: AutoCallbacks,
		sink: ChangeSink,
	): Promise<void> {
		let index = candidates.findIndex(c => c.ready);
		let a = candidates[index] ?? candidates[0];
		requireReady(a);
		let provider = this.registry.getProvider(a.providerId);
		if (!provider) {
			throw new Error(`Implementation provider "${a.providerId}" is unavailable.`);
		}
		cb.phase('code', a, false);
		cb.note(`Decomposed the plan into ${steps.length} steps; running a sub-agent per step.`);

		const budget = { spawned: 0 }; // shared cap across every step's sub-agents
		let runParams = {
			model: a.model,
			apiKey: await this.apiKey(a.providerId),
			baseUrl: this.registry.getBaseUrl(a.providerId),
			maxTokens,
			signal: params.signal,
		};
		for (let i = 0; i < steps.length; i++) {
			if (params.signal.aborted) {
				throw new DOMException('Aborted', 'AbortError');
			}
			cb.note(`Step ${i + 1}/${steps.length}: ${steps[i]}`);
			const stepSeed: ChatMessage[] = [
				{ role: 'system', content: codeSystem(params.baseSystemPrompt, false, params.thinking) },
				...ctxMessages,
				...params.history,
				{ role: 'assistant', content: `Overall plan:\n\n${planText}` },
				{ role: 'user', content: `Complete ONLY this step of the plan, using the tools:\n\n${steps[i]}` },
			];
			// Protect the whole seed: compacting away "Complete ONLY this step" would let
			// the agent drift onto the rest of the plan.
			const runner = new AgentRunner(provider, this.approver, this.maxSteps, {
				budget,
				mcp: this.mcp,
				guardrails: this.guardrails,
				...this.budgetFor(provider, a, maxTokens),
				keepHead: stepSeed.length,
				steering: params.steering,
				...this.keyResilienceOptions(a.providerId, a.model),
				...this.runLimits(),
				compactSystemPrompt: compactOf(params, (base, compact) => codeSystem(base, compact, params.thinking)),
				onCompactPrompt: notice => this.noteCompactPrompt(cb, notice),
				forceCompactPrompt: this.forceCompactPrompt,
			});
			// What this step had done when it failed decides whether another model may redo it.
			const before = { narration: sink.narration.length, changes: sink.changes.length };
			let outcome: RunResult | undefined;
			let failure: unknown;
			try {
				outcome = await runner.run(stepSeed, runParams, agentCallbacks(cb, sink));
				// A provider failure is reported, not thrown; it falls back by the same rule.
				failure = outcome.failure;
			} catch (err) {
				failure = err;
			}
			if (failure !== undefined) {
				const untouched = sink.narration.length === before.narration && sink.changes.length === before.changes;
				const next = !params.signal.aborted && a.source === 'inferred' && untouched ? nextCandidate(candidates, index, failure) : -1;
				const nextProvider = next >= 0 ? this.registry.getProvider(candidates[next].providerId) : undefined;
				if (!nextProvider) {
					if (!outcome) {
						throw a.source === 'configured' && isModelError(failure) ? describePinnedModelError(a, failure) : failure;
					}
					noteOutcome(cb, sink, outcome, `Step ${i + 1}/${steps.length}`);
					// The provider is dead and nothing can take over: the later steps would
					// fail the same way. noteOutcome recorded the step as unfinished.
					break;
				}
				// The rest of the steps move to the next candidate too: the one that failed
				// would most likely fail them the same way.
				cb.note(fallbackNote(a, candidates[next], failure));
				index = next;
				a = candidates[next];
				provider = nextProvider;
				runParams = { ...runParams, model: a.model, apiKey: await this.apiKey(a.providerId), baseUrl: this.registry.getBaseUrl(a.providerId) };
				cb.phase('code', a, false);
				i--;
				continue;
			}
			noteOutcome(cb, sink, outcome!, `Step ${i + 1}/${steps.length}`);
			if (outcome!.reason !== 'done') {
				// A step that hit its limit or stalled leaves later steps building on half a change.
				break;
			}
		}
	}

	private async apiKey(providerId: string): Promise<string> {
		return (await this.registry.getApiKey(providerId)) ?? '';
	}

	/** Same shape as `chatViewProvider.ts`'s `keyResilienceOptions` — wired to this
	 * orchestrator's own registry so a phase's `AgentRunner` rotates keys and clears
	 * cooldowns identically to a plain Agent-mode run. */
	private keyResilienceOptions(providerId: string, model: string): Pick<AgentOptions, 'onKeyFailure' | 'onStepSuccess'> {
		return {
			onKeyFailure: async (message, failedKey, error) => {
				this.registry.cooldowns.markCooldown(providerId, model, error ?? message);
				const rotated = await this.registry.rotateApiKey(providerId, failedKey, error ?? message, model);
				return rotated ? (await this.registry.getApiKey(providerId, model)) ?? '' : undefined;
			},
			onStepSuccess: () => {
				this.registry.noteApiKeySuccess(providerId);
				this.registry.cooldowns.clear(providerId, model);
			},
		};
	}
}

/** Builds the agent callbacks that forward to the UI and capture changes for review. */
function agentCallbacks(cb: AutoCallbacks, sink: ChangeSink): AgentCallbacks {
	return {
		onStepStart: () => cb.agentStepStart(),
		onToken: delta => cb.token(delta),
		onStepEnd: content => { if (content) { sink.narration.push(content); } cb.agentStepEnd(content); },
		onToolStart: (call, parentCallId) => { recordChangeStart(sink, call); cb.onToolStart(call, parentCallId); },
		onToolEnd: (call, result, isError, parentCallId) => { recordChangeEnd(sink, call, result, isError); cb.onToolEnd(call, result, isError, parentCallId); },
		onNote: text => cb.note(text),
		onTodos: items => cb.onTodos?.(items),
	};
}

/**
 * Surfaces an implementation outcome to the user and, when it is not "done", records it
 * for the reviewer. A run that hit the step limit, was cut short by the provider or gave
 * up on a stalled model has produced a *partial* change; the reviewer must be told, or it
 * reviews half a change against the whole plan and signs it off.
 */
function noteOutcome(cb: AutoCallbacks, sink: ChangeSink, outcome: RunResult, label?: string): void {
	if (outcome.reason === 'done') {
		return;
	}
	const detail = outcome.detail ?? outcome.reason;
	cb.note(label ? `${label} stopped early — ${detail}` : detail);
	sink.unfinished = sink.unfinished
		? `${sink.unfinished}\n${label ?? 'Implementation'}: ${detail}`
		: `${label ?? 'Implementation'}: ${detail}`;
}

/** Extracts numbered steps ("1. …", "2) …") from a plan for decomposition. */
export function extractSteps(plan: string): string[] {
	const steps: string[] = [];
	let inRisks = false;
	for (const raw of plan.split('\n')) {
		// A heading or bold label such as "Risks:" opens a list that is not work to do.
		const heading = /^\s{0,3}(?:#{1,6}\s+|\*\*)?\s*([A-Za-z][A-Za-z ]*?)\s*(?:\*\*)?:?\s*$/.exec(raw);
		if (heading) {
			inRisks = /^(risks?|unknowns?|open questions?|assumptions?|notes?)\b/i.test(heading[1]);
			continue;
		}
		const match = /^\d+[.)]\s+(.*)$/.exec(raw);
		if (!inRisks && match && match[1].trim()) {
			steps.push(match[1].trim());
			if (steps.length >= MAX_DECOMPOSED_STEPS) {
				break;
			}
		}
	}
	return steps;
}

/** The most steps a plan is split into; a longer list is more likely prose than a work breakdown. */
const MAX_DECOMPOSED_STEPS = 12;

/** Fewer steps than this run as one implementer pass: a sub-agent per step costs more than it saves. */
const MIN_DECOMPOSED_STEPS = 4;

function requireReady(a: RoleAssignment): void {
	if (!a.ready) {
		throw new Error(`${a.roleLabel} model is unavailable — ${a.problem ?? 'not configured.'}`);
	}
}

/**
 * Re-frames a model-not-found failure on a **pinned** role.
 *
 * A pin is never substituted, so this ends the run — and the raw provider body ("model:
 * meta/llama-3.3-70b-instruct" from Anthropic) says nothing about *why* a run the user
 * never configured that way is asking Anthropic for an NVIDIA model. Naming the role and
 * the pair points at the setting that is actually wrong.
 */
export function describePinnedModelError(a: RoleAssignment, err: unknown): Error {
	const detail = err instanceof Error ? err.message : String(err);
	return new Error(
		`The model pinned for ${a.roleLabel.toLowerCase()} — ${a.providerLabel} "${a.model}" — was rejected by the provider. ` +
		`Check that this model belongs to ${a.providerLabel} (⚙ Providers → Auto routing), or set the role back to Auto-select. ${detail}`,
	);
}

/**
 * Heuristic: did a failure come from an invalid/unknown model id (vs. a real runtime error)?
 * Exported because the single-model Auto paths (Ask/Plan/Edit) fall back on exactly the same
 * signal as the pipeline does — one rule, so the two modes can't disagree about what is
 * recoverable.
 */
export function isModelError(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	return msg.includes('404')
		|| msg.includes('not found')
		|| msg.includes('does not exist')
		|| msg.includes('not_found')
		|| msg.includes('model_not_found')
		|| msg.includes('invalid model')
		|| (msg.includes('model') && msg.includes('invalid'));
}

/**
 * How far an inferred role may fall back after `err`: `'model'` when this model is the
 * problem (not found, not entitled) and a sibling from the same provider may still serve;
 * `'provider'` when the provider itself failed (quota, a rejected key, an outage, the network)
 * and its other models would fail alike; undefined when no other model would do better (a
 * cancellation, a malformed request).
 *
 * Only a model-not-found used to fall back at all, so a 429 on the first-ranked provider
 * ended the whole Auto run while the user held keys for others ranked right behind it.
 */
export function fallbackScope(err: unknown): 'model' | 'provider' | undefined {
	if (isAbortError(err)) {
		return undefined;
	}
	if (isModelError(err)) {
		return 'model';
	}
	return isKeyFailure(err) || isTransientProviderError(err) ? 'provider' : undefined;
}

/**
 * The index of the candidate to fall back to after candidate `from` failed with `err`, or -1.
 * A provider-wide failure skips that provider's remaining models.
 */
export function nextCandidate(candidates: readonly RoleAssignment[], from: number, err: unknown): number {
	const scope = fallbackScope(err);
	if (!scope) {
		return -1;
	}
	const failed = candidates[from];
	for (let j = from + 1; j < candidates.length; j++) {
		if (candidates[j].ready && (scope === 'model' || candidates[j].providerId !== failed.providerId)) {
			return j;
		}
	}
	return -1;
}

/** The note shown when a phase moves to its next candidate, naming why. */
export function fallbackNote(failed: RoleAssignment, next: RoleAssignment, err: unknown): string {
	const why = fallbackScope(err) === 'provider' ? `${failed.providerLabel} failed` : `${failed.model} unavailable`;
	return `${why} — trying ${next.providerLabel} · ${next.model}.`;
}

function truncate(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) + `\n… [truncated, ${text.length} chars total]` : text;
}

/**
 * Records a change for the reviewer.
 *
 * The call is normalized first, exactly as the executor normalizes it. Reading the raw
 * arguments meant this saw nothing whenever the model used another product's vocabulary
 * (`old_string`/`new_string`, `file_path`) or `edit_file`'s batch form — and "nothing" was
 * recorded as an edit with empty before/after text. The reviewer was then handed a diff of
 * two empty strings and, having no changes to fault, reported the work correct and
 * complete. A reviewer that cannot see the change is worse than no reviewer at all.
 */
export function recordChangeStart(sink: ChangeSink, raw: ToolCall): void {
	const call = normalizeToolCall(raw);
	if (call.name === 'write_file') {
		const path = asString(call.args.path);
		sink.pending?.set(raw.id, `Wrote \`${path}\`:\n\`\`\`\n${truncate(asString(call.args.content), 2000)}\n\`\`\``);
	}
	if (call.name === 'edit_notebook') {
		const path = asString(call.args.path);
		sink.pending?.set(raw.id, `Edited notebook \`${path}\` (${asString(call.args.op) || 'replace'} cell ${asString(call.args.cell)}):\n\`\`\`\n${truncate(asString(call.args.source), 1500)}\n\`\`\``);
	}
	if (call.name === 'edit_file') {
		const path = asString(call.args.path);
		// `edits` is canonical after normalization; a single-edit call is the one-element case.
		const entries = Array.isArray(call.args.edits) ? call.args.edits : [call.args];
		const rendered = entries.map(entry => {
			const fields = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : {};
			return `Replaced:\n\`\`\`\n${truncate(asString(fields.oldText), 1000)}\n\`\`\`\nWith:\n\`\`\`\n${truncate(asString(fields.newText), 1000)}\n\`\`\``;
		}).join('\n');
		const count = entries.length > 1 ? ` (${entries.length} edits)` : '';
		sink.pending?.set(raw.id, `Edited \`${path}\`${count}:\n${rendered}`);
	}
}

export function recordChangeEnd(sink: ChangeSink, raw: ToolCall, result: string, isError: boolean): void {
	// A write the tool refused or failed never happened; only a successful one reaches the reviewer.
	const staged = sink.pending?.get(raw.id);
	if (staged !== undefined) {
		sink.pending?.delete(raw.id);
		if (!isError) {
			sink.changes.push(staged);
		}
	}
	const call = normalizeToolCall(raw);
	if (call.name === 'run_command') {
		// `commandTextOf` joins the list form the same way the executor does; `String(...)`
		// on an array renders `a,b`, which is not what ran.
		sink.changes.push(`Ran \`${commandTextOf(call.args)}\`\nOutput:\n${truncate(result, 1500)}`);
	}
}

/** The compact variant of a phase's system prompt, when the host supplied a compact base. */
function compactOf(params: AutoRunParams, phaseSystem: (base: string, compact: boolean) => string): string | undefined {
	return params.compactBaseSystemPrompt === undefined ? undefined : phaseSystem(params.compactBaseSystemPrompt, true);
}

function planSystem(base: string, tools = false): string {
	return `${base}\n\nYou are the PLANNER in an automated plan→implement→review pipeline. ` +
		`Read the user's request and produce a clear, concise, numbered plan: the concrete steps, ` +
		`which files to touch, and any risks or unknowns. Do NOT write the full solution. ` +
		(tools
			? `You have read-only tools (read_file, list_dir, glob_files, search_files): use them briefly to find the real files and ` +
			`symbols involved, then name actual paths in the plan. When you have enough, reply with only the plan, as tightly as possible.`
			: `Do NOT call tools — output only the plan, as tightly as possible.`);
}

/**
 * The implementer's prompt: the same Agent-mode doctrine a plain Agent run gets — locate
 * before editing, never guess a path, verify before finishing — plus its role in the
 * pipeline. It used to get only the role line, so Auto's implementer ran with less guidance
 * than a plain Agent run on the same model, and was told writes need approval, which is
 * false under the default policy.
 */
function codeSystem(base: string, compact = false, thinking?: boolean, hasPlan = true): string {
	return `${base}\n\n${modeDoctrine('agent', { compact, thinking })}\n\n`
		+ (hasPlan
			? 'You are the IMPLEMENTER in an automated plan → implement → review pipeline. A plan has already been prepared — follow it, '
			: 'You are the IMPLEMENTER in an automated pipeline. No separate plan was prepared for this request; work from the request itself, ')
		+ 'using your tools to make and verify the changes. When finished, briefly summarize what you changed.';
}

/** The reviewer's instructions, ending in the `VERDICT:` line the callers read. */
export function reviewSystem(base: string): string {
	return `${base}\n\nYou are the REVIEWER in an automated plan→implement→review pipeline. You did NOT ` +
		`write this code. Critically review the implementation against the original request and plan: ` +
		`correctness, missed steps, bugs and risks. Be concise and specific. If it is correct and complete, ` +
		`say so plainly; otherwise list concrete issues and suggested fixes. ` +
		`End with exactly one final line: "VERDICT: PASS" if nothing needs fixing, or "VERDICT: ISSUES" if the implementer must fix something.`;
}
