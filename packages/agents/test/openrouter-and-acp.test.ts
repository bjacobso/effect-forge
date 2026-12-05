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
import { describe, expect, it } from "vitest";
import {
  type AcpJsonRpcMessage,
  type AcpTransportFactory,
  AgentService,
  AgentServiceLive,
  defaultScriptedAgentRunner,
  makeAcpAgentRunner,
  makeAcpAgentRunnerLayer,
  makeAgentRunnerRegistryLayer,
  makeHttpAcpTransportFactory,
  makeOpenRouterAgentRunnerLayer,
} from "../src/index.js";

const makeForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

describe("@effect-forge/agents — OpenRouter, ACP & Multi-Runner Registry", () => {
  it("runs OpenRouter tool-calling loop via makeOpenRouterAgentRunnerLayer and commits to Git", async () => {
    const forgeLayer = makeForgeLayer();
    const capturedHeaders: Array<{
      auth: string | null;
      referer: string | null;
      title: string | null;
    }> = [];
    const capturedTools: Array<string> = [];

    const mockFetcher: typeof globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedHeaders.push({
        auth: headers.get("authorization"),
        referer: headers.get("http-referer"),
        title: headers.get("x-title"),
      });
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        tools?: ReadonlyArray<{ function?: { name?: string } }>;
      };
      for (const tool of body.tools ?? []) {
        if (tool.function?.name) capturedTools.push(tool.function.name);
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Committed OpenRouter config update.",
                tool_calls: [
                  {
                    id: "or-call-1",
                    type: "function",
                    function: { name: "list_files", arguments: "{}" },
                  },
                  {
                    id: "or-call-2",
                    type: "function",
                    function: {
                      name: "commit_files",
                      arguments: JSON.stringify({
                        message: "openrouter: add model config",
                        files: { "config/model.json": '{"provider":"openrouter"}\n' },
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
    };

    const runnerLayer = makeOpenRouterAgentRunnerLayer({
      apiKey: "or-test-key",
      model: "anthropic/claude-sonnet-4",
      appName: "effect-forge",
      siteUrl: "https://effect-forge.dev",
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
          name: "or-demo",
          files: { "README.md": "# OpenRouter Demo\n" },
        });

        const res = yield* agents.startSession({
          owner: "ben",
          repo: "or-demo",
          prompt: "Add OpenRouter model config",
          actor: "ben",
        });

        const bytes = yield* forge.readFile(
          "ben",
          "or-demo",
          res.session.branch,
          "config/model.json",
        );
        return {
          ...res,
          committedFile: new TextDecoder().decode(bytes),
        };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(capturedHeaders[0]).toEqual({
      auth: "Bearer or-test-key",
      referer: "https://effect-forge.dev",
      title: "effect-forge",
    });
    expect(capturedTools).toContain("list_files");
    expect(capturedTools).toContain("commit_files");
    expect(session.status).toBe("completed");
    expect(session.runner).toBe("openrouter");
    expect(session.model).toBe("anthropic/claude-sonnet-4");
    expect(session.headSha).toBeTruthy();
    expect(JSON.parse(committedFile)).toEqual({ provider: "openrouter" });
    expect(events.some((e) => e.type === "commit_created")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "assistant_message" &&
          String(e.payload["content"]).includes("Committed OpenRouter config update"),
      ),
    ).toBe(true);
  });

  it("executes full bidirectional ACP handshake, reverse fs/write_text_file + permission approval, and commits to Git", async () => {
    const forgeLayer = makeForgeLayer();
    let permissionApproved = false;
    let readFileContent = "";

    const mockAcpTransportFactory: AcpTransportFactory = () =>
      Effect.sync(() => {
        let handler: ((msg: AcpJsonRpcMessage) => Effect.Effect<void>) | undefined;
        let pendingPromptId: string | number | undefined;

        return {
          onMessage: (fn) => {
            handler = fn;
          },
          send: (msg) =>
            Effect.gen(function* () {
              if (!handler) return;

              // Handle responses to our reverse requests
              if ("id" in msg && !("method" in msg)) {
                if (msg.id === "rev-read") {
                  readFileContent = String((msg.result as { content?: string })?.content ?? "");
                  // Ask permission before writing
                  yield* handler({
                    jsonrpc: "2.0",
                    id: "rev-perm",
                    method: "session/request_permission",
                    params: {
                      options: [{ optionId: "allow_once", kind: "allow_once" }],
                    },
                  });
                } else if (msg.id === "rev-perm") {
                  const outcome = (msg.result as { outcome?: { outcome?: string } })?.outcome;
                  permissionApproved = outcome?.outcome === "selected";
                  // Write file via reverse fs/write_text_file
                  yield* handler({
                    jsonrpc: "2.0",
                    id: "rev-write",
                    method: "fs/write_text_file",
                    params: {
                      path: "config/acp-output.json",
                      content: '{"writtenBy":"acp","ok":true}\n',
                    },
                  });
                } else if (msg.id === "rev-write") {
                  // Emit tool_call_update + agent_message_chunk, then resolve session/prompt
                  yield* handler({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tc-1",
                        title: "write_file",
                        status: "completed",
                        rawOutput: { path: "config/acp-output.json" },
                      },
                    },
                  });
                  yield* handler({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: {
                          type: "text",
                          text: "ACP harness wrote config/acp-output.json.",
                        },
                      },
                    },
                  });
                  if (pendingPromptId !== undefined) {
                    yield* handler({
                      jsonrpc: "2.0",
                      id: pendingPromptId,
                      result: { stopReason: "end_turn" },
                    });
                  }
                }
                return;
              }

              if (!("id" in msg)) return;

              if (msg.method === "initialize") {
                yield* handler({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { protocolVersion: 1, agentInfo: { name: "mock-acp" } },
                });
              } else if (msg.method === "session/new") {
                yield* handler({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { sessionId: "acp-sess-1" },
                });
              } else if (msg.method === "session/prompt") {
                pendingPromptId = msg.id;
                yield* handler({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc-1",
                      title: "read_and_write",
                      status: "in_progress",
                    },
                  },
                });
                yield* handler({
                  jsonrpc: "2.0",
                  id: "rev-read",
                  method: "fs/read_text_file",
                  params: { path: "README.md" },
                });
              }
            }),
          close: () => Effect.void,
        };
      });

    const acpLayer = makeAcpAgentRunnerLayer({
      name: "acp:claude",
      model: "claude-sonnet-4",
      transportFactory: mockAcpTransportFactory,
      autoApprovePermissions: true,
    });
    const agentLayer = AgentServiceLive.pipe(Layer.provide(Layer.merge(forgeLayer, acpLayer)));
    const fullLayer = Layer.merge(forgeLayer, agentLayer);

    const { session, events, writtenContent } = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ada", email: "ada@example.com" });
        yield* forge.provisionRepo({
          owner: "ada",
          name: "acp-repo",
          files: { "README.md": "# Hello ACP\n" },
        });

        const res = yield* agents.startSession({
          owner: "ada",
          repo: "acp-repo",
          prompt: "Generate ACP output config",
          actor: "ada",
        });

        const bytes = yield* forge.readFile(
          "ada",
          "acp-repo",
          res.session.branch,
          "config/acp-output.json",
        );
        return { ...res, writtenContent: new TextDecoder().decode(bytes) };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(readFileContent).toBe("# Hello ACP\n");
    expect(permissionApproved).toBe(true);
    expect(session.status).toBe("completed");
    expect(session.headSha).toBeTruthy();
    expect(JSON.parse(writtenContent)).toEqual({ writtenBy: "acp", ok: true });
    expect(events.some((e) => e.type === "tool_call")).toBe(true);
    expect(events.some((e) => e.type === "tool_result")).toBe(true);
    expect(events.some((e) => e.type === "commit_created")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "assistant_message" &&
          String(e.payload["content"]).includes("ACP harness wrote config/acp-output.json"),
      ),
    ).toBe(true);
  });

  it("supports makeHttpAcpTransportFactory and AgentRunnerRegistry selection", async () => {
    const forgeLayer = makeForgeLayer();

    const httpAcpFetcher: typeof globalThis.fetch = async (_input, init) => {
      const msg = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
      };
      if (msg.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }),
          { status: 200 },
        );
      }
      if (msg.method === "session/new") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "http-acp-1" } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Hello from HTTP ACP container!" },
              },
            },
          },
          { jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } },
        ]),
        { status: 200 },
      );
    };

    const httpAcpRunner = makeAcpAgentRunner({
      name: "acp-remote",
      model: "remote-acp-v1",
      transportFactory: makeHttpAcpTransportFactory({
        endpoint: "https://acp.example.test/rpc",
        fetcher: httpAcpFetcher,
      }),
    });

    const registryLayer = makeAgentRunnerRegistryLayer(
      {
        scripted: defaultScriptedAgentRunner,
        "acp-remote": httpAcpRunner,
      },
      "scripted",
    );

    const agentLayer = AgentServiceLive.pipe(Layer.provide(Layer.merge(forgeLayer, registryLayer)));
    const fullLayer = Layer.merge(forgeLayer, agentLayer);

    const { runners, remoteRes, unknownErr } = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;
        yield* forge.createUser({ username: "ops", email: "ops@example.com" });
        yield* forge.provisionRepo({
          owner: "ops",
          name: "multi-runner",
          files: { "README.md": "# Multi\n" },
        });

        const runners = yield* agents.listRunners();
        const remoteRes = yield* agents.startSession({
          owner: "ops",
          repo: "multi-runner",
          prompt: "Check remote ACP",
          runner: "acp-remote",
          actor: "ops",
        });
        const unknownErr = yield* agents
          .startSession({
            owner: "ops",
            repo: "multi-runner",
            prompt: "Fail unknown",
            runner: "does-not-exist",
            actor: "ops",
          })
          .pipe(Effect.flip);

        return { runners, remoteRes, unknownErr };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(runners.map((r) => r.id)).toEqual(["scripted", "acp-remote"]);
    expect(remoteRes.session.runner).toBe("acp-remote");
    expect(remoteRes.session.status).toBe("completed");
    expect(
      remoteRes.events.some(
        (e) =>
          e.type === "assistant_message" &&
          String(e.payload["content"]).includes("Hello from HTTP ACP container!"),
      ),
    ).toBe(true);
    expect(unknownErr._tag).toBe("AgentValidationError");
  });
});
