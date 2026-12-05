import { AgentService, AgentServiceLive } from "@effect-forge/agents";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryBlobStoreLive,
  InMemoryCollaborationStoreLive,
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
import { ACP_PROVIDER_PRESETS, makeNodeAcpAgentRunnerLayer } from "../src/index.js";

/**
 * Real child-process mock ACP server speaking newline-delimited JSON-RPC 2.0
 * over stdin/stdout: handles `initialize`, `session/new`, `session/prompt`,
 * emits `session/update` notifications (`tool_call`, `agent_message_chunk`),
 * and invokes reverse client requests (`session/request_permission`, `fs/write_text_file`).
 */
const MOCK_ACP_SERVER_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const pending = new Map();
let reqSeq = 1;
const callClient = (method, params) =>
  new Promise((resolve, reject) => {
    const id = "srv-" + reqSeq++;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  // Response to one of our reverse requests
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || "RPC error"));
      else waiter.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-stdio-1" } });
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = (msg.params && msg.params.sessionId) || "acp-stdio-1";
    const promptText =
      Array.isArray(msg.params && msg.params.prompt) && msg.params.prompt[0]
        ? msg.params.prompt[0].text || ""
        : "";

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Write config/acp-generated.json",
          status: "in_progress",
        },
      },
    });

    await callClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-1", title: "Write config/acp-generated.json" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    await callClient("fs/write_text_file", {
      sessionId,
      path: "config/acp-generated.json",
      content: JSON.stringify({ generatedBy: "acp-stdio-mock", prompt: promptText }, null, 2) + "\\n",
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Generated config/acp-generated.json via ACP stdio." },
        },
      },
    });

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

describe("Node stdio ACP transport E2E", () => {
  it("exports built-in ACP provider presets", () => {
    expect(ACP_PROVIDER_PRESETS.claude?.command).toBe("claude-code-acp");
    expect(ACP_PROVIDER_PRESETS.gemini?.args).toContain("--experimental-acp");
    expect(ACP_PROVIDER_PRESETS.codex?.command).toBe("codex-acp");
    expect(ACP_PROVIDER_PRESETS.opencode?.args).toContain("acp");
  });

  it("runs a real child-process ACP stdio server, streams normalized AgentEvents, and commits written files to Git", async () => {
    const gitBackendLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );

    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          InMemoryMetadataStoreLive,
          InMemoryCollaborationStoreLive,
          gitBackendLayer,
          NoopWebhookDispatcherLive,
          InMemoryBlobStoreLive,
        ),
      ),
    );

    const acpRunnerLayer = makeNodeAcpAgentRunnerLayer({
      name: "ACP (Node Stdio Mock)",
      model: "acp-mock-v1",
      command: process.execPath,
      args: ["-e", MOCK_ACP_SERVER_SCRIPT],
    });

    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(Layer.merge(forgeLayer, acpRunnerLayer)),
    );

    const fullLayer = Layer.mergeAll(forgeLayer, agentLayer, gitBackendLayer);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const agents = yield* AgentService;

        yield* forge.createUser({
          username: "acme",
          email: "acme@example.test",
          displayName: "Acme",
          isAdmin: true,
        });

        yield* forge.provisionRepo({
          owner: "acme",
          name: "acp-demo",
          files: {
            "README.md": "# ACP Demo\n",
          },
        });

        const started = yield* agents.startSession({
          owner: "acme",
          repo: "acp-demo",
          title: "Generate ACP config",
          prompt: "Create config/acp-generated.json over stdio ACP",
          baseBranch: "main",
          actor: "acme",
        });

        const committedBytes = yield* forge.readFile(
          "acme",
          "acp-demo",
          started.session.branch,
          "config/acp-generated.json",
        );

        return {
          session: started.session,
          events: started.events,
          committedText: new TextDecoder().decode(committedBytes),
        };
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(result.session.status).toBe("completed");
    expect(result.session.runner).toBe("ACP (Node Stdio Mock)");
    expect(result.session.headSha).toMatch(/^[0-9a-f]{40}$/);

    const eventTypes = result.events.map((e) => e.type);
    expect(eventTypes).toContain("tool_call");
    expect(eventTypes).toContain("tool_result");
    expect(eventTypes).toContain("commit_created");
    expect(eventTypes).toContain("assistant_message");

    const parsedJson = JSON.parse(result.committedText) as {
      generatedBy: string;
      prompt: string;
    };
    expect(parsedJson.generatedBy).toBe("acp-stdio-mock");
    expect(parsedJson.prompt).toBe("Create config/acp-generated.json over stdio ACP");
  });
});
