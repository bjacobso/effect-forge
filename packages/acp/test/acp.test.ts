import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AcpSessionUpdate,
  isAcpJsonRpcRequest,
  isAcpJsonRpcResponse,
  makeAcpClient,
  makeHttpAcpTransportFactory,
  makeInMemoryAcpTransport,
} from "../src/index.js";

describe("@effect-forge/acp", () => {
  it("runs bidirectional initialize -> newSession -> prompt with reverse fs/read, fs/write, permission, and session/update over makeInMemoryAcpTransport", async () => {
    const { client: clientTransport, server: serverTransport } = makeInMemoryAcpTransport();
    const files: Record<string, string> = { "README.md": "# Hello ACP\n" };
    const updates: Array<AcpSessionUpdate> = [];
    let readResult = "";
    let permOutcome = "";
    let pendingPromptId: string | number | undefined;

    serverTransport.onMessage((msg) =>
      Effect.gen(function* () {
        if (isAcpJsonRpcResponse(msg)) {
          if (msg.id === "r-1") {
            readResult = String((msg.result as { content?: string })?.content ?? "");
            yield* serverTransport.send({
              jsonrpc: "2.0",
              id: "r-2",
              method: "session/request_permission",
              params: { options: [{ optionId: "allow_once", kind: "allow_once" }] },
            });
          } else if (msg.id === "r-2") {
            permOutcome = String(
              (msg.result as { outcome?: { outcome?: string } })?.outcome?.outcome ?? "",
            );
            yield* serverTransport.send({
              jsonrpc: "2.0",
              id: "r-3",
              method: "fs/write_text_file",
              params: { path: "out.txt", content: "acp-written" },
            });
          } else if (msg.id === "r-3" && pendingPromptId !== undefined) {
            yield* serverTransport.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Done!" },
                },
              },
            });
            yield* serverTransport.send({
              jsonrpc: "2.0",
              id: pendingPromptId,
              result: { stopReason: "end_turn" },
            });
          }
          return;
        }
        if (!isAcpJsonRpcRequest(msg)) return;
        if (msg.method === "initialize") {
          yield* serverTransport.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1 },
          });
        } else if (msg.method === "session/new") {
          yield* serverTransport.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "sess-1" },
          });
        } else if (msg.method === "session/prompt") {
          pendingPromptId = msg.id;
          yield* serverTransport.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "edit_file",
                status: "in_progress",
              },
            },
          });
          yield* serverTransport.send({
            jsonrpc: "2.0",
            id: "r-1",
            method: "fs/read_text_file",
            params: { path: "README.md" },
          });
        }
      }),
    );

    const acpClient = makeAcpClient(clientTransport, {
      readTextFile: (path) => Effect.succeed(files[path]),
      writeTextFile: (path, content) =>
        Effect.sync(() => {
          files[path] = content;
        }),
      onSessionUpdate: (update) =>
        Effect.sync(() => {
          updates.push(update);
        }),
    });

    const session = await Effect.runPromise(
      Effect.gen(function* () {
        yield* acpClient.initialize();
        const created = yield* acpClient.newSession({ cwd: "/repo" });
        yield* acpClient.prompt({
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Write out.txt" }],
        });
        return created;
      }),
    );

    expect(session.sessionId).toBe("sess-1");
    expect(readResult).toBe("# Hello ACP\n");
    expect(permOutcome).toBe("selected");
    expect(files["out.txt"]).toBe("acp-written");
    expect(updates).toHaveLength(2);
    expect(updates[0]?.sessionUpdate).toBe("tool_call");
    expect(updates[1]?.sessionUpdate).toBe("agent_message_chunk");
  });

  it("communicates with a remote HTTP ACP harness via makeHttpAcpTransportFactory", async () => {
    const factory = makeHttpAcpTransportFactory({
      endpoint: "https://acp-harness.example.test/rpc",
      fetcher: async (_input, init) => {
        const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }),
            { status: 200 },
          );
        }
        if (msg.method === "session/new") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "http-1" } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }),
          { status: 200 },
        );
      },
    });

    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const transport = yield* factory({ cwd: "/repo" });
          const client = makeAcpClient(transport);
          yield* client.initialize();
          const s = yield* client.newSession({ cwd: "/repo" });
          const p = yield* client.prompt({
            sessionId: s.sessionId,
            prompt: [{ type: "text", text: "hi" }],
          });
          return { s, p };
        }),
      ),
    );

    expect(res.s.sessionId).toBe("http-1");
    expect(res.p).toEqual({ stopReason: "end_turn" });
  });
});
