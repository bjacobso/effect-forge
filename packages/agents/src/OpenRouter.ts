import { Effect, Layer } from "effect";
import type { LanguageModel } from "effect/ai";
import { makeOpenAiCompatLanguageModelLayer } from "./OpenAiCompat.js";
import {
  AgentRunner,
  type AgentRunnerShape,
  type EffectAiAgentRunnerOptions,
  makeEffectAiAgentRunnerLayer,
} from "./Runners.js";

export const DEFAULT_OPENROUTER_MODEL = "google/gemini-4-hydrogen";

export interface OpenRouterOptions {
  readonly apiKey: string;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly appName?: string | undefined;
  readonly siteUrl?: string | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

/**
 * Effect `LanguageModel` layer backed by OpenRouter's OpenAI-compatible
 * `/chat/completions` API with full tool-calling support. Works on both Node
 * and Cloudflare Workers.
 */
export const makeOpenRouterLanguageModelLayer = (
  options: OpenRouterOptions,
): Layer.Layer<LanguageModel.LanguageModel> =>
  makeOpenAiCompatLanguageModelLayer({
    baseUrl: options.baseUrl ?? "https://openrouter.ai/api/v1",
    apiKey: options.apiKey,
    model: options.model ?? DEFAULT_OPENROUTER_MODEL,
    providerName: "OpenRouter",
    headers: {
      ...(options.siteUrl !== undefined ? { "http-referer": options.siteUrl } : {}),
      ...(options.appName !== undefined ? { "x-title": options.appName } : {}),
    },
    fetcher: options.fetcher,
  });

export interface OpenRouterAgentRunnerOptions
  extends OpenRouterOptions, Omit<EffectAiAgentRunnerOptions, "modelName"> {}

/**
 * Convenience `AgentRunner` layer combining `makeOpenRouterLanguageModelLayer`
 * and `makeEffectAiAgentRunnerLayer`.
 */
export const makeOpenRouterAgentRunnerLayer = (
  options: OpenRouterAgentRunnerOptions,
): Layer.Layer<AgentRunner> =>
  makeEffectAiAgentRunnerLayer({
    name: options.name ?? "openrouter",
    modelName: options.model ?? DEFAULT_OPENROUTER_MODEL,
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
  }).pipe(Layer.provide(makeOpenRouterLanguageModelLayer(options)));

/**
 * Builds an `AgentRunnerShape` directly for registration inside
 * `makeAgentRunnerRegistryLayer`.
 */
export const makeOpenRouterAgentRunner = (
  options: OpenRouterAgentRunnerOptions,
): Effect.Effect<AgentRunnerShape> =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* AgentRunner;
    }),
    makeOpenRouterAgentRunnerLayer(options),
  );
