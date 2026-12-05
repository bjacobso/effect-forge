import {
  type AgentEvent,
  type AgentRunnerDescriptor,
  AgentService,
  type AgentServiceShape,
  type AgentSession,
  AgentStorageError,
  type StartAgentSessionInput,
} from "@effect-forge/agents";
import { Effect, Layer, Stream } from "effect";
import type { DurableObjectNamespaceLike } from "./Bindings.js";

/**
 * Inside `AgentSessionDurableObject.fetch(request)`: dispatches RPC calls
 * against an `AgentServiceShape` instance for actor-per-session execution.
 */
export const handleAgentSessionDurableObjectRequest = async (
  request: Request,
  agentService: AgentServiceShape,
): Promise<Response> => {
  const url = new URL(request.url);
  const op = url.pathname.replace(/^\/+/, "");
  if (op !== "rpc" || request.method !== "POST") {
    return new Response("Not Found", { status: 404 });
  }

  try {
    const payload = (await request.json()) as {
      readonly method: string;
      readonly args: ReadonlyArray<unknown>;
    };
    const result = await Effect.runPromise(
      Effect.suspend((): Effect.Effect<unknown, unknown> => {
        switch (payload.method) {
          case "startSession":
            return agentService.startSession(payload.args[0] as StartAgentSessionInput);
          case "sendMessage":
            return agentService.sendMessage(
              payload.args[0] as string,
              payload.args[1] as string,
              payload.args[2] as string,
            );
          case "cancelSession":
            return agentService.cancelSession(payload.args[0] as string);
          case "getSession":
            return agentService.getSession(payload.args[0] as string);
          case "listSessions":
            return agentService.listSessions(payload.args[0] as string, payload.args[1] as string);
          case "getEvents":
            return agentService.getEvents(
              payload.args[0] as string,
              typeof payload.args[1] === "number" ? payload.args[1] : undefined,
            );
          case "listRunners":
            return agentService.listRunners();
          default:
            return Effect.fail(
              new AgentStorageError({
                message: `Unknown AgentSessionDO RPC method: ${payload.method}`,
              }),
            );
        }
      }),
    );
    return Response.json({ ok: true, result });
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 500 });
  }
};

/**
 * Worker-side `AgentService` layer that routes per-session agent operations
 * to a dedicated `AgentSessionDurableObject`.
 */
export const makeAgentSessionDoLayer = (
  ns: DurableObjectNamespaceLike,
): Layer.Layer<AgentService> => {
  const callRpc = <A>(
    routingKey: string,
    method: string,
    args: ReadonlyArray<unknown>,
  ): Effect.Effect<A, AgentStorageError> =>
    Effect.tryPromise({
      try: async () => {
        const stub = ns.get(ns.idFromName(routingKey));
        const res = await stub.fetch("https://agent-session-do/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method, args }),
        });
        const json = (await res.json()) as { ok: boolean; result?: A; error?: string };
        if (!res.ok || !json.ok) {
          throw new Error(json.error ?? `AgentSessionDO RPC ${method} failed with ${res.status}`);
        }
        return json.result as A;
      },
      catch: (cause) =>
        new AgentStorageError({
          message: `AgentSessionDO RPC ${method}(${routingKey}) failed`,
          cause,
        }),
    });

  return Layer.succeed(AgentService, {
    listRunners: () =>
      callRpc<ReadonlyArray<AgentRunnerDescriptor>>("global", "listRunners", []).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<AgentRunnerDescriptor>),
      ),
    startSession: (input) =>
      callRpc<{ readonly session: AgentSession; readonly events: ReadonlyArray<AgentEvent> }>(
        `${input.owner}/${input.repo}`,
        "startSession",
        [input],
      ),
    sendMessage: (sessionId, prompt, actor) =>
      callRpc<{ readonly session: AgentSession; readonly events: ReadonlyArray<AgentEvent> }>(
        sessionId,
        "sendMessage",
        [sessionId, prompt, actor],
      ),
    cancelSession: (sessionId) => callRpc<AgentSession>(sessionId, "cancelSession", [sessionId]),
    getSession: (sessionId) => callRpc<AgentSession>(sessionId, "getSession", [sessionId]),
    listSessions: (owner, repo) =>
      callRpc<ReadonlyArray<AgentSession>>(`${owner}/${repo}`, "listSessions", [owner, repo]),
    getEvents: (sessionId, afterSeq) =>
      callRpc<ReadonlyArray<AgentEvent>>(sessionId, "getEvents", [sessionId, afterSeq]),
    streamEvents: (sessionId, afterSeq) =>
      Stream.unwrap(
        Effect.map(
          callRpc<ReadonlyArray<AgentEvent>>(sessionId, "getEvents", [sessionId, afterSeq]),
          (events) => Stream.fromIterable(events),
        ),
      ),
  } satisfies AgentServiceShape);
};
