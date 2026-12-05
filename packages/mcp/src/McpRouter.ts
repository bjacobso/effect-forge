import { ActionsService } from "@effect-forge/actions";
import { ForgeService } from "@effect-forge/core";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { decodeJsonRpcRequest, handleMcpJsonRpc, type JsonRpcRequest } from "./McpServer.js";

const readJsonRpcBody = (
  req: HttpServerRequest.HttpServerRequest,
): Effect.Effect<
  | { readonly ok: true; readonly value: JsonRpcRequest }
  | { readonly ok: false; readonly code: number; readonly message: string }
> =>
  req.json.pipe(
    Effect.flatMap((raw) =>
      decodeJsonRpcRequest(raw).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            code: -32600,
            message: "Invalid Request: malformed JSON-RPC 2.0 envelope",
          }),
        ),
      ),
    ),
    Effect.catch(() =>
      Effect.succeed({
        ok: false as const,
        code: -32700,
        message: "Parse error: invalid JSON body",
      }),
    ),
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
        const parsed = yield* readJsonRpcBody(req);
        if (!parsed.ok) {
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: parsed.code, message: parsed.message },
            },
            { status: 400 },
          );
        }

        const response = yield* handleMcpJsonRpc(parsed.value, forge, actions);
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
