/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { fetchChatGptModels, chatgptAgentStep, chatgptStreamChat, isChatGptToken } from './chatgptBackend';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { AgentRequest, AgentStep, ChatRequest, ModelEntry, ProviderInfo, StreamChatResult } from './types';

/**
 * Whether a request should go to the ChatGPT backend: the credential looks like a ChatGPT
 * sign-in token AND the base URL is OpenAI's own. A JWT-shaped key sent to a custom
 * endpoint (a gateway, a proxy) is that endpoint's key and must not be rerouted away.
 */
export function usesChatGptBackend(apiKey: string, baseUrl: string): boolean {
	if (!isChatGptToken(apiKey)) {
		return false;
	}
	if (!baseUrl.trim()) {
		return true;
	}
	try {
		return new URL(baseUrl).hostname === 'api.openai.com';
	} catch {
		return false;
	}
}

/**
 * Provider for the OpenAI Chat Completions API (and any OpenAI-compatible endpoint,
 * configurable through the base URL setting). Used for ChatGPT models. When the
 * stored credential is a ChatGPT web sign-in token instead of an API key, requests
 * are routed through the ChatGPT backend (see `chatgptBackend.ts`).
 */
export class OpenAIProvider extends OpenAICompatibleProvider {
	/** This API ends a streamed reply with its token counts when asked. */
	protected override streamsUsage(): boolean {
		return true;
	}

	readonly info: ProviderInfo = {
		id: 'openai',
		label: 'OpenAI (ChatGPT)',
		suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini', 'gpt-5'],
		apiKeyUrl: 'https://platform.openai.com/api-keys',
		requiresApiKey: true,
		supportsTools: true,
		// All current chat models (gpt-3.5/4/4o/4.1/5 and the o-series) support tools.
		toolModelPatterns: ['gpt-3\\.5', 'gpt-4', 'gpt-5', '^o[0-9]', 'chatgpt', 'codex'],
		// gpt-4o/4.1/5 and the o-series are multimodal; bare gpt-4/gpt-3.5 are not.
		visionModelPatterns: ['gpt-4o', 'gpt-4\\.1', 'gpt-4-turbo', 'gpt-5', '^o[0-9]'],
		// OpenAI caches a repeated prompt prefix automatically past ~1k tokens — no
		// breakpoints to send, but it means an agent run's growing conversation is not the
		// cost the same run would be on an uncached gateway.
		cachesPrompts: true,
	};

	override async streamChat(request: ChatRequest): Promise<StreamChatResult> {
		if (usesChatGptBackend(request.apiKey, request.baseUrl)) {
			return chatgptStreamChat(this.info.label, request);
		}
		return super.streamChat(request);
	}

	override async runAgentStep(request: AgentRequest): Promise<AgentStep> {
		if (usesChatGptBackend(request.apiKey, request.baseUrl)) {
			return chatgptAgentStep(this.info.label, request);
		}
		return super.runAgentStep(request);
	}

	override async listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		if (usesChatGptBackend(apiKey, baseUrl)) {
			// Asked of the backend (so new models show up); the curated set is the fallback.
			return (await fetchChatGptModels(apiKey, signal)).map(id => ({ id }));
		}
		return super.listModels(apiKey, baseUrl, signal);
	}
}
