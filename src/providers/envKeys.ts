/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Environment variables that can supply a provider's key, as a convenient escape hatch for
 * power users and CI. Each name is the one that provider's own SDK already reads, so an
 * environment set up for the vendor's CLI works here unchanged. Providers absent from this
 * map are configured through the panel only. The agent's commands do not get these: see
 * `src/agent/commandEnv.ts`.
 */
export const ENV_VARS: Record<string, string | undefined> = {
	openai: 'OPENAI_API_KEY',
	anthropic: 'ANTHROPIC_API_KEY',
	nvidia: 'NVIDIA_API_KEY',
	gemini: 'GEMINI_API_KEY',
	openrouter: 'OPENROUTER_API_KEY',
	kimi: 'MOONSHOT_API_KEY',
	qwen: 'DASHSCOPE_API_KEY',
	groq: 'GROQ_API_KEY',
	mistral: 'MISTRAL_API_KEY',
	cloudflare: 'CLOUDFLARE_API_TOKEN',
	custom: 'CUSTOM_API_KEY',
};
