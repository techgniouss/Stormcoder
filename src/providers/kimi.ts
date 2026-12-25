/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { kimiEfforts } from './effort';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { ProviderInfo, ReasoningEffort } from './types';

/**
 * Provider for Moonshot AI's Kimi models, exposed through an OpenAI-compatible API at
 * `api.moonshot.ai`. Sign up at platform.moonshot.ai to create an `sk-...` key
 * (China-mainland accounts should switch the base URL to `https://api.moonshot.cn/v1`).
 * The K3 family is strong at agentic tool calling with up to 1M context.
 */
export class KimiProvider extends OpenAICompatibleProvider {
	readonly info: ProviderInfo = {
		id: 'kimi',
		label: 'Kimi (Moonshot AI)',
		suggestedModels: [
			// platform.kimi.ai/docs/api/models-overview; Moonshot lists its K2 models as deprecated.
			'kimi-k3.2-flash',
			'kimi-k3.1-pro',
			'kimi-k3',
			'kimi-k2.6',
		],
		apiKeyUrl: 'https://platform.moonshot.ai/console/api-keys',
		requiresApiKey: true,
		supportsTools: true,
		// All current Kimi / Moonshot chat models support function calling.
		toolModelPatterns: [],
		// Text and images from K2.5 on; by generation, so a later one is covered.
		visionModelPatterns: ['vision', 'kimi-latest', 'kimi-k2\\.[5-9]', 'kimi-k(?:[3-9]|\\d\\d)'],
	};

	protected override extraBody(): Record<string, unknown> {
		return { temperature: 0.3 };
	}

	override effortLevels(model: string): ReasoningEffort[] {
		return [...kimiEfforts(model)];
	}
}
