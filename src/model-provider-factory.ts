import type { ModelProvider } from "./agent/runtime.js";
import {
  AnthropicProvider,
  GeminiProvider,
  OpenAICompatibleProvider,
} from "./agent/providers.js";
import { resolveModelApiKey } from "./secret-reference.js";

type ModelConfig = Readonly<{
  ai: Readonly<{
    provider: string;
    model: string;
    baseUrl?: string;
    apiKey?: string;
  }>;
}>;

export async function createConfiguredProvider(
  home: string,
  config: ModelConfig,
  fetcher: typeof fetch = fetch,
): Promise<ModelProvider> {
  const apiKey = await resolveModelApiKey(home, config.ai.apiKey);
  const baseUrl =
    config.ai.baseUrl ??
    (config.ai.provider === "anthropic"
      ? "https://api.anthropic.com"
      : config.ai.provider === "gemini"
        ? "https://generativelanguage.googleapis.com/v1beta"
        : undefined);
  if (!baseUrl)
    throw new Error(`base URL is required for ${config.ai.provider}`);
  const options = { baseUrl, model: config.ai.model, apiKey, fetch: fetcher };
  if (config.ai.provider === "openai-compatible")
    return new OpenAICompatibleProvider(options);
  if (config.ai.provider === "anthropic") return new AnthropicProvider(options);
  if (config.ai.provider === "gemini") return new GeminiProvider(options);
  throw new Error(`unsupported model provider: ${config.ai.provider}`);
}
