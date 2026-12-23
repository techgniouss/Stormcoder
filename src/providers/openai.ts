/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { fetchChatGptModels, chatgptAgentStep, chatgptStreamChat, isChatGptToken, readChatGptModels } from './chatgptBackend';
import { clampEffort, openAiEfforts } from './effort';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { ResponsesTarget, runResponses } from './responses';
import { AgentRequest, AgentStep, ChatRequest, ModelEntry, ProviderInfo, ReasoningEffort, StreamChatResult } from './types';

/**
 * Whether a request should go to the ChatGPT backend: the credential looks like a ChatGPT
 * sign-in token AND the base URL is OpenAI's own. A JWT-shaped key sent to a custom
 * endpoint (a gateway, a proxy) is that endpoint's key and must not be rerouted away.
 */
export function usesChatGptBackend(apiKey: string, baseUrl: string): boolean {
	if (!isChatGptToken(apiKey)) {
		return false;
	}
	return !baseUrl.trim() || isOpenAiHost(baseUrl);
}

/** Whether `baseUrl` is OpenAI's own API rather than a gateway or proxy that speaks its format. */
function isOpenAiHost(baseUrl: string): boolean {
	try {
		return new URL(baseUrl).hostname === 'api.openai.com';
	} catch {
		return false;
	}
}

/** The models from before the Responses API, which Chat Completions serves in full. */
const CHAT_COMPLETIONS_MODEL = /^(?:ft:)?(?:gpt-(?:3|4)|chatgpt-4o)/i;

/**
 * Whether a request with an API key goes to `/v1/responses`. Everything newer than GPT-4 does:
 * GPT-6 calls tools only there (developers.openai.com/api/docs/guides/reasoning), and reasoning
 * carries over between steps only there. By exclusion, so a model released tomorrow is covered.
 * Never for a completion, or for a gateway, which may serve Chat Completions alone.
 */
export function usesResponsesApi(model: string, baseUrl: string): boolean {
	return isOpenAiHost(baseUrl) && !CHAT_COMPLETIONS_MODEL.test(model);
}

/**
 * Provider for OpenAI's models (and any OpenAI-compatible endpoint, configurable through the
 * base URL setting), over the Responses API or Chat Completions as the model needs. When the
 * stored credential is a ChatGPT web sign-in token instead of an API key, requests
 * are routed through the ChatGPT backend (see `chatgptBackend.ts`).
 */
export class OpenAIProvider extends OpenAICompatibleProvider {
	readonly info: ProviderInfo = {
		id: 'openai',
		label: 'OpenAI (ChatGPT)',
		// developers.openai.com/api/docs/models; the live list replaces it.
		suggestedModels: ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.3-astra'],
		apiKeyUrl: 'https://platform.openai.com/api-keys',
		requiresApiKey: true,
		supportsTools: true,
		// Every chat model but these few old or special ones, so a new generation works on its
		// first day: naming the known generations refused each new one until the app was updated.
		toolModelPatterns: ['^(?!.*(?:instruct|o1-mini|o1-preview|deep-research|search-preview|search-api|gpt-4-vision)).+'],
		visionModelPatterns: ['^(?!(?:ft:)?(?:gpt-3|gpt-4(?:$|-\\d|-32k|-turbo-preview)|o1-mini|o1-preview|o3-mini)|.*gpt-oss).+'],
		// OpenAI caches a repeated prompt prefix automatically past ~1k tokens — no
		// breakpoints to send, but it means an agent run's growing conversation is not the
		// cost the same run would be on an uncached gateway.
		cachesPrompts: true,
	};

	/** Which of the two APIs (or the ChatGPT backend) serves this request, when it is not Chat Completions. */
	private responsesTarget(request: ChatRequest | AgentRequest): ResponsesTarget | undefined {
		return usesResponsesApi(request.model, request.baseUrl) ? {
			url: this.url(request.baseUrl, '/responses'),
			headers: { ...this.authHeaders(request.apiKey), 'Accept': 'text/event-stream' },
			label: this.info.label, credential: 'key', limitsOutput: true,
			fetchOpts: this.rateLimits.fetchOpts(request.model, request.apiKey),
		} : undefined;
	}

	/** On OpenAI's own models every chat model takes `max_completion_tokens`; a gateway's others may not. */
	protected override tokenLimitField(model: string): string {
		return CHAT_COMPLETIONS_MODEL.test(model) ? 'max_tokens' : super.tokenLimitField(model);
	}

	/** Encrypted reasoning items, on the Responses API; the ChatGPT backend is one too. */
	override replaysReasoning(model: string): boolean {
		return usesResponsesApi(model, 'https://api.openai.com/v1') || super.replaysReasoning(model);
	}

	override effortLevels(model: string, entry?: ModelEntry): ReasoningEffort[] {
		return entry?.effort ?? [...openAiEfforts(model)];
	}

	override async streamChat(request: ChatRequest): Promise<StreamChatResult> {
		if (usesChatGptBackend(request.apiKey, request.baseUrl)) {
			return chatgptStreamChat(this.info.label, request);
		}
		const target = request.isCompletion ? undefined : this.responsesTarget(request);
		if (target) {
			const { truncated, finishReason } = await runResponses(target, request, request.model, clampEffort(openAiEfforts(request.model), request.effort));
			return { truncated: !!truncated, finishReason };
		}
		return super.streamChat(request);
	}

	override async runAgentStep(request: AgentRequest): Promise<AgentStep> {
		if (usesChatGptBackend(request.apiKey, request.baseUrl)) {
			return chatgptAgentStep(this.info.label, request);
		}
		const target = this.responsesTarget(request);
		return target
			? runResponses(target, request, request.model, clampEffort(openAiEfforts(request.model), request.effort), request.tools)
			: super.runAgentStep(request);
	}

	override async listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		if (usesChatGptBackend(apiKey, baseUrl)) {
			// Asked of the backend (so new models show up); the curated set is the fallback.
			return fetchChatGptModels(apiKey, signal);
		}
		return super.listModels(apiKey, baseUrl, signal);
	}

	/** For a ChatGPT sign-in, without the built-in fallback list: that would pass for a working login. */
	async testConnection(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		return usesChatGptBackend(apiKey, baseUrl) ? readChatGptModels(apiKey, signal) : super.listModels(apiKey, baseUrl, signal);
	}
}
