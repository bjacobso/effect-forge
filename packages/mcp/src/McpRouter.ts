import { ActionsService } from "@effect-forge/actions";
import { ForgeService } from "@effect-forge/core";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./McpServer.js";

const readJsonRpcBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<JsonRpcRequest | undefined> =>
  req.json.pipe(
    Effect.map((v) =>
      typeof v === "object" && v !== null && "method" in v
        ? (v as unknown as JsonRpcRequest)
        : undefined,
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );

/**
 * Registers the Model Context Protocol (MCP) JSON-RPC 2.0 endpoint (`POST /mcp`)
 * onto an Effect `HttpRouter`, backed by `ForgeService` and optional `ActionsService`.
 */
export const McpRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const forge = yield* ForgeService;
    const maybeActions = yield* Effect.serviceOption(ActionsService);
    const actions = Option.isSome(maybeActions) ? maybeActions.value : undefined;

    yield* router.add("POST", "/mcp", (req) =>
      Effect.gen(function* () {
        const rpcRequest = yield* readJsonRpcBody(req);
        if (!rpcRequest || typeof rpcRequest.method !== "string") {
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error: invalid JSON-RPC 2.0 request" },
            },
            { status: 400 },
          );
        }

        const response = yield* handleMcpJsonRpc(rpcRequest, forge, actions);
        if (response === undefined) {
          return HttpServerResponse.empty({ status: 202 });
        }
        return HttpServerResponse.jsonUnsafe(response, { status: 200 });
      }),
    );
  }),
);

/**
 * Convenience helper to turn `McpRoutesLive` + a `ForgeService` (and optional `ActionsService`) layer
 * into a standard Web `Request => Promise<Response>` handler.
 */
export const makeMcpWebHandler = <E>(layer: Layer.Layer<ForgeService, E>) =>
  HttpRouter.toWebHandler(McpRoutesLive.pipe(Layer.provide(layer)));
