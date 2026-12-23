/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { effortsFromCatalog, gatewayEfforts } from './effort';
import { OpenAICompatibleProvider, ReasoningForm } from './openaiCompatible';
import { ModelEntry, ProviderInfo, ReasoningEffort, apiFetch, httpError } from './types';

/** The subset of OpenRouter's `/models` catalog entry we read. */
interface OpenRouterCatalogModel {
	readonly id?: string;
	readonly pricing?: { readonly prompt?: string | number; readonly completion?: string | number };
	readonly supported_parameters?: readonly string[];
	readonly context_length?: number;
	readonly created?: number;
	readonly architecture?: { readonly input_modalities?: readonly string[] };
	readonly top_provider?: { readonly max_completion_tokens?: number | null };
	readonly supported_efforts?: unknown;
	readonly reasoning?: { readonly supported_efforts?: unknown };
}

/**
 * Provider for OpenRouter (openrouter.ai), a gateway that exposes hundreds of models
 * (Claude, GPT, Gemini, Llama, Kimi, Qwen, DeepSeek, …) behind one OpenAI-compatible
 * API and one key. Many models have a `:free` variant. Besides pasting a key
 * (openrouter.ai/settings/keys), users can log in with one click via OpenRouter's
 * PKCE flow (see `signInOpenRouter` in oauth.ts), which mints a key for them.
 */
export class OpenRouterProvider extends OpenAICompatibleProvider {
	readonly info: ProviderInfo = {
		id: 'openrouter',
		label: 'OpenRouter (all models)',
		suggestedModels: [
			// Only what is shown before the catalog has loaded, which needs no key and takes a moment.
			'openai/gpt-oss-120b:free',
			'qwen/qwen3-coder:free',
			'anthropic/claude-sonnet-5.6',
			'openai/gpt-6.2-sol',
			'google/gemini-3.8-flash',
		],
		apiKeyUrl: 'https://openrouter.ai/settings/keys',
		requiresApiKey: true,
		supportsTools: true,
		// Tool calling varies per underlying model; allowlist the known function-calling families.
		toolModelPatterns: [
			'claude', 'gpt-', '^openai/o[0-9]', 'gemini', 'deepseek',
			'kimi', 'qwen', 'llama-3\\.[13]', 'llama-4', 'mistral', 'grok', 'command', 'glm', 'minimax',
		],
		visionModelPatterns: [
			'claude', 'gpt-4o', 'gpt-4\\.1', 'gpt-(?:[5-9]|\\d\\d)', '^openai/o[0-9]',
			'gemini', 'pixtral', '-vl', 'vision', 'omni', 'llama-3\\.2',
		],
		// OpenAI/Grok/DeepSeek models behind OpenRouter are cached automatically; Anthropic
		// and Gemini ones are cached from the breakpoints below. Either way a long agent
		// conversation is not the per-step cost it would be on an uncached gateway.
		cachesPrompts: true,
	};

	protected override extraHeaders(): Record<string, string> {
		// App attribution headers recommended by OpenRouter (shown on their rankings).
		return { 'HTTP-Referer': 'https://github.com/techgniouss/stormcoder', 'X-Title': 'Stormcoder' };
	}

	/**
	 * Anthropic and Gemini cache only what they are told to; every other upstream OpenRouter
	 * fronts caches a repeated prefix on its own. Sending breakpoints to those would be
	 * harmless but pointless, so the conversion is spent only where it buys something.
	 */
	protected override wantsCacheBreakpoints(model: string): boolean {
		return /^(anthropic|google)\//i.test(model);
	}

	/** Offered wherever the catalog says the model reasons, or its family is known to. */
	override effortLevels(model: string, entry?: ModelEntry): ReasoningEffort[] {
		return [...gatewayEfforts(model, entry)];
	}

	protected override effortBody(effort: ReasoningEffort): Record<string, unknown> {
		return { reasoning: { effort } };
	}

	/** Claude, Gemini and OpenAI models behind OpenRouter get their (signed or encrypted) reasoning back in this form. */
	protected override reasoningForm(): ReasoningForm {
		return 'reasoning_details';
	}

	/**
	 * The model list is public, so listing it proves nothing about a key. `/key` answers only for
	 * a valid one.
	 */
	async testConnection(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		const response = await apiFetch(this.url(baseUrl, '/key'), { method: 'GET', headers: this.authHeaders(apiKey) }, signal);
		if (!response.ok) {
			throw await httpError(this.info.label, response, 'key');
		}
		await response.body?.cancel().catch(() => { /* already closed */ });
		return this.listModels(apiKey, baseUrl, signal);
	}

	/**
	 * OpenRouter's `/models` catalog reports per-model pricing and supported parameters,
	 * so free models and tool-calling capability come from the API itself instead of the
	 * heuristic patterns: zero prompt+completion pricing (or a `:free` id) marks a model
	 * free, and `supported_parameters` containing "tools" marks it Agent-capable.
	 */
	override async listModels(apiKey: string, baseUrl: string, signal: AbortSignal): Promise<ModelEntry[]> {
		const response = await apiFetch(this.url(baseUrl, '/models'), {
			method: 'GET',
			headers: this.authHeaders(apiKey),
		}, signal);
		if (!response.ok) {
			throw await httpError(this.info.label, response);
		}
		const json = await response.json();
		const data: OpenRouterCatalogModel[] = Array.isArray(json?.data) ? json.data : [];
		return data
			.filter((m): m is OpenRouterCatalogModel & { id: string } => typeof m?.id === 'string')
			.map(m => {
				const prompt = Number(m.pricing?.prompt ?? NaN);
				const completion = Number(m.pricing?.completion ?? NaN);
				const free = m.id.endsWith(':free') || (prompt === 0 && completion === 0);
				const contextLength = typeof m.context_length === 'number' && m.context_length > 0
					? m.context_length
					: undefined;
				const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : undefined;
				const inputs = m.architecture?.input_modalities;
				const maxOutput = m.top_provider?.max_completion_tokens;
				// Levels as listed; a reasoning model without a list takes them all, mapped to its nearest.
				const effort = effortsFromCatalog(m.supported_efforts ?? m.reasoning?.supported_efforts)
					?? (params && !params.includes('reasoning') ? [] : undefined);
				const entry: ModelEntry = {
					id: m.id, free, contextLength,
					...(params ? { toolCapable: params.includes('tools') } : {}),
					...(Array.isArray(inputs) ? { visionCapable: inputs.includes('image') } : {}),
					...(typeof maxOutput === 'number' && maxOutput > 0 ? { maxOutput } : {}),
					...(effort ? { effort } : {}),
					...(typeof m.created === 'number' ? { created: m.created } : {}),
				};
				return entry;
			})
			.sort((a, b) => a.id.localeCompare(b.id));
	}
}
