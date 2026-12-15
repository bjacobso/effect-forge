import { Effect, Layer } from "effect";
import type { LanguageModel } from "effect/ai";
import { makeOpenAiCompatLanguageModelLayer } from "./OpenAiCompat.js";
import {
  AgentRunner,
  type AgentRunnerShape,
  type EffectAiAgentRunnerOptions,
  makeEffectAiAgentRunnerLayer,
} from "./Runners.js";

export interface CloudflareAiGatewayOptions {
  readonly accountId: string;
  readonly apiToken: string;
  readonly model: string;
  readonly gatewayId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowedProviders?: ReadonlyArray<string> | undefined;
  readonly collectLogPayload?: boolean | undefined;
  readonly noWholesale?: boolean | undefined;
  readonly metadata?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

const buildCloudflareAiGatewayHeaders = (
  options: CloudflareAiGatewayOptions,
): Record<string, string> => ({
  ...(options.gatewayId !== undefined ? { "cf-aig-gateway-id": options.gatewayId } : {}),
  ...(options.allowedProviders !== undefined && options.allowedProviders.length > 0
    ? { "cf-aig-allowed-providers": options.allowedProviders.join(",") }
    : {}),
  ...(options.collectLogPayload !== undefined
    ? { "cf-aig-collect-log-payload": String(options.collectLogPayload) }
    : {}),
  ...(options.noWholesale !== undefined
    ? { "cf-aig-no-wholesale": String(options.noWholesale) }
    : {}),
  ...(options.metadata !== undefined
    ? { "cf-aig-metadata": JSON.stringify(options.metadata) }
    : {}),
});

/**
 * Effect `LanguageModel` layer backed by Cloudflare AI Gateway's
 * OpenAI-compatible `/chat/completions` endpoint with full tool-calling
 * support. Works natively on both Cloudflare Workers and Node.
 */
export const makeCloudflareAiGatewayLanguageModelLayer = (
  options: CloudflareAiGatewayOptions,
): Layer.Layer<LanguageModel.LanguageModel> =>
  makeOpenAiCompatLanguageModelLayer({
    baseUrl:
      options.baseUrl ?? `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/v1`,
    apiKey: options.apiToken,
    model: options.model,
    providerName: "CloudflareAiGateway",
    headers: buildCloudflareAiGatewayHeaders(options),
    fetcher: options.fetcher,
  });

export interface CloudflareAiGatewayAgentRunnerOptions
  extends CloudflareAiGatewayOptions, Omit<EffectAiAgentRunnerOptions, "modelName"> {}

/**
 * Convenience `AgentRunner` layer combining
 * `makeCloudflareAiGatewayLanguageModelLayer` and `makeEffectAiAgentRunnerLayer`.
 */
export const makeCloudflareAiGatewayAgentRunnerLayer = (
  options: CloudflareAiGatewayAgentRunnerOptions,
): Layer.Layer<AgentRunner> =>
  makeEffectAiAgentRunnerLayer({
    name: options.name ?? "cloudflare-ai",
    modelName: options.model,
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
  }).pipe(Layer.provide(makeCloudflareAiGatewayLanguageModelLayer(options)));

/**
 * Builds an `AgentRunnerShape` directly for registration inside
 * `makeAgentRunnerRegistryLayer`.
 */
export const makeCloudflareAiGatewayAgentRunner = (
  options: CloudflareAiGatewayAgentRunnerOptions,
): Effect.Effect<AgentRunnerShape> =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* AgentRunner;
    }),
    makeCloudflareAiGatewayAgentRunnerLayer(options),
  );
