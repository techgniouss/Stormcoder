/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { glmEfforts } from './effort';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { ProviderInfo, ReasoningEffort } from './types';

/**
 * Provider for Z.AI (Zhipu)'s GLM models at `api.z.ai/api/paas/v4`, which speaks the OpenAI
 * Chat Completions shape. The `-flash` line (`glm-4.7-flash`, `glm-4.5-flash`) is free
 * (docs.z.ai/guides/overview/pricing), but metered by *concurrency* rather than a token budget — roughly one request in
 * flight at a time before the next earns a 429, which {@link apiFetch}'s rate-limit retry
 * absorbs the same way it does for every other free tier here. Z.AI's own `/models` catalog
 * lists only its paid line; the free `-flash` variants are undocumented
 * there, so `suggestedModels` names them explicitly rather than relying on `listModels`
 * to surface them. Create a key at z.ai (console -> API keys).
 */
export class ZaiProvider extends OpenAICompatibleProvider {
	readonly info: ProviderInfo = {
		id: 'zai',
		label: 'Z.AI (GLM)',
		suggestedModels: ['glm-4.7-flash', 'glm-4.5-flash', 'glm-4.6v-flash', 'glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
		apiKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
		requiresApiKey: true,
		supportsTools: true,
		// The catalog also serves non-chat GLM variants (embedding/vision-only checkpoints)
		// under names that don't share a common prefix with the chat line, so an empty list
		// (meaning "every model from this provider is assumed tool-capable") is the honest
		// default here rather than a pattern likely to exclude a valid chat model.
		toolModelPatterns: [],
		// The V line, GLM-5.3-Flash, and GLM-5.4 and later; plain GLM-5 to 5.3 are text only
		// (docs.z.ai/api-reference/llm/chat-completion).
		visionModelPatterns: ['glm-[4-9](?:\\.\\d+)?v', 'glm-5\\.3-flash', 'glm-5\\.[4-9]', 'glm-[6-9]'],
		partialCatalog: true,
	};

	override effortLevels(model: string): ReasoningEffort[] {
		return [...glmEfforts(model)];
	}

	// Z.AI's endpoint does not reliably honour `response_format: json_schema`, so this stays
	// on the base class's default request body rather than opting into a stricter ask the
	// backend might ignore anyway.
}
