import { Deferred, Effect } from "effect";
import {
  AcpError,
  type AcpJsonRpcNotification,
  type AcpJsonRpcRequest,
  type AcpSessionUpdate,
  isAcpJsonRpcRequest,
  isAcpJsonRpcResponse,
} from "./Schema.js";
import type { AcpTransportShape } from "./Transport.js";

export interface AcpPermissionOption {
  readonly optionId?: string | undefined;
  readonly kind?: string | undefined;
  readonly name?: string | undefined;
}

export interface AcpPermissionDecision {
  readonly outcome: "selected" | "cancelled";
  readonly optionId?: string | undefined;
}

export interface AcpClientHandlers {
  readonly readTextFile?: (path: string) => Effect.Effect<string | undefined>;
  readonly writeTextFile?: (path: string, content: string) => Effect.Effect<void>;
  readonly requestPermission?: (
    params: Readonly<Record<string, unknown>>,
    options: ReadonlyArray<AcpPermissionOption>,
  ) => Effect.Effect<AcpPermissionDecision>;
  readonly onSessionUpdate?: (update: AcpSessionUpdate) => Effect.Effect<void>;
}

export interface AcpInitializeParams {
  readonly protocolVersion?: number | undefined;
  readonly clientName?: string | undefined;
  readonly clientVersion?: string | undefined;
}

export interface AcpClientShape {
  readonly initialize: (params?: AcpInitializeParams) => Effect.Effect<unknown, AcpError>;
  readonly newSession: (params: {
    readonly cwd: string;
    readonly mcpServers?: ReadonlyArray<unknown> | undefined;
  }) => Effect.Effect<{ readonly sessionId: string }, AcpError>;
  readonly prompt: (params: {
    readonly sessionId: string;
    readonly prompt: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  }) => Effect.Effect<unknown, AcpError>;
  readonly cancel: (sessionId: string) => Effect.Effect<void>;
}

/**
 * Creates an Effect-native ACP JSON-RPC 2.0 client over any `AcpTransportShape`,
 * handling bidirectional reverse requests (`fs/read_text_file`,
 * `fs/write_text_file`, `session/request_permission`), `session/update`
 * notifications, and `session/cancel` on fiber interruption.
 */
export const makeAcpClient = (
  transport: AcpTransportShape,
  handlers: AcpClientHandlers = {},
): AcpClientShape => {
  const pending = new Map<string | number, Deferred.Deferred<unknown, AcpError>>();
  let rpcSeq = 0;

  const sendRequest = (
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<unknown, AcpError> =>
    Effect.gen(function* () {
      rpcSeq += 1;
      const id = rpcSeq;
      const deferred = yield* Deferred.make<unknown, AcpError>();
      pending.set(id, deferred);
      yield* transport.send({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      return yield* Deferred.await(deferred);
    });

  const handleReverseRequest = (req: AcpJsonRpcRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const params = req.params ?? {};

      if (req.method === "fs/read_text_file" && handlers.readTextFile) {
        const path = String(params["path"] ?? "");
        const content = yield* handlers.readTextFile(path);
        if (content === undefined) {
          yield* transport
            .send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32002, message: `File not found: ${path}` },
            })
            .pipe(Effect.ignore);
        } else {
          yield* transport
            .send({ jsonrpc: "2.0", id: req.id, result: { content } })
            .pipe(Effect.ignore);
        }
        return;
      }

      if (req.method === "fs/write_text_file" && handlers.writeTextFile) {
        const path = String(params["path"] ?? "");
        const content = String(params["content"] ?? "");
        yield* handlers.writeTextFile(path, content);
        yield* transport.send({ jsonrpc: "2.0", id: req.id, result: {} }).pipe(Effect.ignore);
        return;
      }

      if (req.method === "session/request_permission") {
        const permOptions = Array.isArray(params["options"])
          ? (params["options"] as ReadonlyArray<AcpPermissionOption>)
          : [];
        const decision: AcpPermissionDecision = handlers.requestPermission
          ? yield* handlers.requestPermission(params, permOptions)
          : {
              outcome: "selected",
              optionId:
                permOptions.find((o) => o.kind === "allow_once" || o.kind === "allow_always")
                  ?.optionId ??
                permOptions[0]?.optionId ??
                "allow_once",
            };
        yield* transport
          .send({ jsonrpc: "2.0", id: req.id, result: { outcome: decision } })
          .pipe(Effect.ignore);
        return;
      }

      yield* transport
        .send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Unsupported client method: ${req.method}` },
        })
        .pipe(Effect.ignore);
    });

  const handleNotification = (note: AcpJsonRpcNotification): Effect.Effect<void> => {
    if (note.method !== "session/update" || !handlers.onSessionUpdate) {
      return Effect.void;
    }
    const update = (note.params?.["update"] ?? note.params) as AcpSessionUpdate | undefined;
    if (!update || typeof update !== "object") {
      return Effect.void;
    }
    return handlers.onSessionUpdate(update);
  };

  transport.onMessage((msg) => {
    if (isAcpJsonRpcResponse(msg)) {
      const deferred = pending.get(msg.id);
      if (!deferred) {
        return Effect.void;
      }
      pending.delete(msg.id);
      if (msg.error) {
        return Deferred.fail(
          deferred,
          new AcpError({
            message: `ACP RPC error ${msg.error.code}: ${msg.error.message}`,
            code: msg.error.code,
          }),
        ).pipe(Effect.asVoid);
      }
      return Deferred.succeed(deferred, msg.result).pipe(Effect.asVoid);
    }
    if (isAcpJsonRpcRequest(msg)) {
      return handleReverseRequest(msg);
    }
    return handleNotification(msg);
  });

  const cancel = (sessionId: string): Effect.Effect<void> =>
    transport
      .send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      })
      .pipe(Effect.ignore);

  return {
    initialize: (params) =>
      sendRequest("initialize", {
        protocolVersion: params?.protocolVersion ?? 1,
        clientCapabilities: {
          fs: {
            readTextFile: handlers.readTextFile !== undefined,
            writeTextFile: handlers.writeTextFile !== undefined,
          },
        },
        clientInfo: {
          name: params?.clientName ?? "effect-forge",
          version: params?.clientVersion ?? "0.1.0",
        },
      }),

    newSession: (params) =>
      sendRequest("session/new", {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      }).pipe(
        Effect.map((res) => {
          const obj = (typeof res === "object" && res !== null ? res : {}) as {
            readonly sessionId?: string | undefined;
          };
          return { sessionId: obj.sessionId ?? "acp-session" };
        }),
      ),

    prompt: (params) =>
      sendRequest("session/prompt", {
        sessionId: params.sessionId,
        prompt: params.prompt,
      }).pipe(Effect.onInterrupt(() => cancel(params.sessionId))),

    cancel,
  };
};
