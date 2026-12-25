/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { geminiEfforts } from './effort';
import { OpenAICompatibleProvider } from './openaiCompatible';
import { ModelEntry, ProviderInfo, ReasoningEffort, ToolCall } from './types';

/**
 * Google's `/v1beta/openai/models` catalog mixes chat models in with embedding, Imagen,
 * Veo and TTS models that all fail (confusingly) if picked in a chat — the same problem
 * NVIDIA's catalog has; see `NON_CHAT_MODEL` in nvidia.ts. `imagen` (Google's dedicated
 * image-gen line) is distinct from `-image` chat models like `gemini-3-pro-image-preview`
 * ("nano banana"), which stay in the list — the pattern below only matches the former.
 */
const NON_CHAT_MODEL = /(embed|imagen|veo-|-tts\b|^aqa$|-live|robotics|lyria)/i;

/** Google's documented stand-in for a signature that is not known (ai.google.dev thought signatures FAQ). */
const SKIP_SIGNATURE = 'skip_thought_signature_validator';

/**
 * Provider for Google's Gemini models via the official OpenAI-compatibility endpoint at
 * `generativelanguage.googleapis.com/v1beta/openai` — a real `AIza...` API key from
 * Google AI Studio, not the OAuth-proxy route. Google itself directs third-party coding
 * tools to this endpoint: since 2026-06-18 Gemini Code Assist for individuals no longer
 * serves the Gemini CLI / Antigravity OAuth clients outside Google's own Antigravity
 * suite, and using an Antigravity-authenticated session from a third-party agent violates
 * Antigravity's ToS (confirmed account-ban risk, including on paid tiers) — see
 * `docs/superpowers/specs/2026-07-18-antigravity-provider-design.md` for the closed
 * OAuth attempt this provider deliberately avoids repeating.
 */
export class GeminiProvider extends OpenAICompatibleProvider {
	readonly info: ProviderInfo = {
		id: 'gemini',
		label: 'Google Gemini',
		// From ai.google.dev/gemini-api/docs/models. The Gemini 2.5 models are left out because
		// Google serves them only to accounts that already used them. `listModels()` replaces this
		// with the live, per-key catalog once a key is set; this is only the fallback before that.
		suggestedModels: [
			'gemini-3.8-flash',
			'gemini-4-argon',
			'gemini-3.5-flash-lite',
			'gemini-flash-latest',
		],
		apiKeyUrl: 'https://aistudio.google.com/apikey',
		requiresApiKey: true,
		supportsTools: true,
		// All current Gemini chat models support function calling via the compat endpoint.
		toolModelPatterns: [],
		// Every current Gemini chat model accepts image input; none are text-only.
		visionModelPatterns: [],
		// Gemini 2.5+ models cache a repeated prompt prefix automatically (implicit caching,
		// ~90% off cached tokens) — no breakpoints to send, same shape as OpenAI's automatic
		// caching. See openai.ts for the identical reasoning.
		cachesPrompts: true,
	};

	protected override extraBody(): Record<string, unknown> {
		return { temperature: 0.3 };
	}

	override effortLevels(model: string): ReasoningEffort[] {
		return [...geminiEfforts(model)];
	}

	/**
	 * Gemini 3 and later sign each function call and refuse the next request (HTTP 400, "missing a
	 * thought_signature") unless the signature comes back with it. Only the first of several
	 * parallel calls carries one, so only a first call without one (history from another provider,
	 * a call recovered from text) gets Google's documented placeholder.
	 */
	protected override toolCallExtra(call: ToolCall, index: number, model: string): Record<string, unknown> {
		const signature = call.signature ?? (index === 0 && !/gemini-[12]\b/i.test(model) ? SKIP_SIGNATURE : undefined);
		return signature ? { extra_content: { google: { thought_signature: signature } } } : {};
	}

	override async listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		// This endpoint names each model by its resource path, `models/gemini-…`; requests take either form.
		const entries = (await super.listModels(apiKey, baseUrl, signal)).map(e => ({ ...e, id: e.id.replace(/^models\//, '') }));
		const chat = entries.filter(e => !NON_CHAT_MODEL.test(e.id));
		// If the filter ever gets too aggressive, showing everything beats showing nothing.
		return chat.length ? chat : entries;
	}
}
