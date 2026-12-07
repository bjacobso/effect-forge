import {
  ForgeService,
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { LanguageModel } from "effect/ai";
import { describe, expect, it } from "vitest";
import {
  AgentService,
  AgentServiceLive,
  makeAgentRunnerRegistryLayer,
  makeCloudflareAiGatewayAgentRunner,
  makeCloudflareAiGatewayAgentRunnerLayer,
  makeCloudflareAiGatewayLanguageModelLayer,
} from "../src/index.js";

const makeForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

describe("@effect-forge/agents — Cloudflare AI Gateway", () => {
  it("sends exact default endpoint URL, Bearer token, and all cf-aig-* headers", async () => {
    let capturedUrl = "";
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};

    const mockFetcher: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "Cloudflare AI Gateway ready." },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const lmLayer = makeCloudflareAiGatewayLanguageModelLayer({
      accountId: "acct_12345",
      apiToken: "cf-secret-token",
      model: "anthropic/claude-sonnet-4-5",
      gatewayId: "forge-gw",
      allowedProviders: ["anthropic", "openai"],
      collectLogPayload: true,
      noWholesale: false,
      metadata: { app: "effect-forge", env: "prod", retries: 2, beta: true },
      fetcher: mockFetcher,
    });

    const response = await Effect.runPromise(
      Effect.provide(
        LanguageModel.generateText({
          prompt: "Hello from Cloudflare AI Gateway",
        }),
        lmLayer,
      ),
    );

    expect(capturedUrl).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct_12345/ai/v1/chat/completions",
    );
    expect(capturedHeaders.get("authorization")).toBe("Bearer cf-secret-token");
    expect(capturedHeaders.get("cf-aig-gateway-id")).toBe("forge-gw");
    expect(capturedHeaders.get("cf-aig-allowed-providers")).toBe("anthropic,openai");
    expect(capturedHeaders.get("cf-aig-collect-log-payload")).toBe("true");
    expect(capturedHeaders.get("cf-aig-no-wholesale")).toBe("false");
    expect(JSON.parse(capturedHeaders.get("cf-aig-metadata") ?? "{}")).toEqual({
      app: "effect-forge",
      env: "prod",
      retries: 2,
      beta: true,
    });
    expect(capturedBody.model).toBe("anthropic/claude-sonnet-4-5");
    expect(response.text).toBe("Cloudflare AI Gateway ready.");
  });

  it("runs a full tool-calling turn (read_file + commit_files) via makeCloudflareAiGatewayAgentRunnerLayer", async () => {
    const forgeLayer = makeForgeLayer();
    let callCount = 0;

    const mockFetcher: typeof globalThis.fetch = async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: ReadonlyArray<{ role?: string; content?: string }>;
      };

      // Return tool calls on first turn, or if Effect AI invokes once with tool_calls
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Inspecting README and committing Cloudflare AI Gateway config.",
                  tool_calls: [
                    {
                      id: "cf-call-1",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({ path: "README.md" }),
                      },
                    },
                    {
                      id: "cf-call-2",
                      type: "function",
                      function: {
                        name: "commit_files",
                        arguments: JSON.stringify({
                          message: "cloudflare-ai: add gateway config",
                          files: {
                            "config/ai.json": '{"provider":"cloudflare-ai","gateway":"forge-gw"}\n',
                          },
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: `Done after ${body.messages?.length ?? 0} messages.`,
              },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const runnerLayer = makeCloudflareAiGatewayAgentRunnerLayer({
      accountId: "acct_999",
      apiToken: "cf-token",
      model: "openai/gpt-4.1-mini",
      gatewayId: "forge-gw",
      fetcher: mockFetcher,
    });
    const agentLayer = AgentServiceLive.pipe(Layer.provide(Layer.merge(forgeLayer, runnerLayer)));
    const fullLayer = Layer.merge(forgeLayer, agentLayer);

    const { session, events, committedFile } = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ben", email: "ben@example.com" });
        yield* forge.provisionRepo({
          owner: "ben",
          name: "cf-ai-demo",
          files: { "README.md": "# Cloudflare AI Demo\n" },
        });

        const res = yield* agents.startSession({
          owner: "ben",
          repo: "cf-ai-demo",
          prompt: "Read README.md and add config/ai.json",
          actor: "ben",
        });

        const bytes = yield* forge.readFile(
          "ben",
          "cf-ai-demo",
          res.session.branch,
          "config/ai.json",
        );
        return {
          session: res.session,
          events: res.events,
          committedFile: new TextDecoder().decode(bytes),
        };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(session.runner).toBe("cloudflare-ai");
    expect(session.model).toBe("openai/gpt-4.1-mini");
    expect(session.status).toBe("completed");
    expect(events.some((e) => e.type === "tool_call" && e.payload.tool === "read_file")).toBe(true);
    expect(events.some((e) => e.type === "tool_call" && e.payload.tool === "commit_files")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "tool_result" && e.payload.tool === "read_file")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "commit_created")).toBe(true);
    expect(committedFile).toContain('"provider":"cloudflare-ai"');
  });

  it("constructs an AgentRunnerShape via makeCloudflareAiGatewayAgentRunner for AgentRunnerRegistry", async () => {
    const runner = await Effect.runPromise(
      makeCloudflareAiGatewayAgentRunner({
        accountId: "acct_reg",
        apiToken: "cf-token",
        model: "google-ai-studio/gemini-2.5-flash",
      }),
    );

    expect(runner.name).toBe("cloudflare-ai");
    expect(runner.model).toBe("google-ai-studio/gemini-2.5-flash");

    const registryLayer = makeAgentRunnerRegistryLayer({
      defaultRunnerId: "cloudflare-ai",
      runners: [
        {
          id: "cloudflare-ai",
          label: "Cloudflare AI Gateway",
          kind: "effect-ai",
          available: true,
          model: runner.model,
          runner,
        },
      ],
    });
    expect(registryLayer).toBeDefined();
  });
});
