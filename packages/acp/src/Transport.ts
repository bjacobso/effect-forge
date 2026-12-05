import { Context, Effect, Option, type Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { AcpError, type AcpJsonRpcMessage } from "./Schema.js";

export interface AcpTransportShape {
  readonly send: (message: AcpJsonRpcMessage) => Effect.Effect<void, AcpError>;
  readonly onMessage: (handler: (message: AcpJsonRpcMessage) => Effect.Effect<void>) => void;
  readonly close: () => Effect.Effect<void>;
}

export class AcpTransport extends Context.Service<AcpTransport, AcpTransportShape>()(
  "@effect-forge/acp/AcpTransport",
) {}

export interface AcpTransportFactoryContext {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export type AcpTransportFactory = (
  ctx: AcpTransportFactoryContext,
) => Effect.Effect<AcpTransportShape, AcpError, Scope.Scope>;

/**
 * Creates a paired in-memory `AcpTransportShape` (`client` <-> `server`) for
 * unit tests and in-process ACP harnesses.
 */
export const makeInMemoryAcpTransport = (): {
  readonly client: AcpTransportShape;
  readonly server: AcpTransportShape;
} => {
  let clientHandler: ((msg: AcpJsonRpcMessage) => Effect.Effect<void>) | undefined;
  let serverHandler: ((msg: AcpJsonRpcMessage) => Effect.Effect<void>) | undefined;
  let closed = false;

  const client: AcpTransportShape = {
    onMessage: (handler) => {
      clientHandler = handler;
    },
    send: (msg) =>
      closed
        ? Effect.fail(new AcpError({ message: "ACP transport is closed" }))
        : serverHandler
          ? serverHandler(msg)
          : Effect.void,
    close: () =>
      Effect.sync(() => {
        closed = true;
      }),
  };

  const server: AcpTransportShape = {
    onMessage: (handler) => {
      serverHandler = handler;
    },
    send: (msg) =>
      closed
        ? Effect.fail(new AcpError({ message: "ACP transport is closed" }))
        : clientHandler
          ? clientHandler(msg)
          : Effect.void,
    close: () =>
      Effect.sync(() => {
        closed = true;
      }),
  };

  return { client, server };
};

export interface HttpAcpTransportOptions {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

/**
 * Creates an HTTP-backed `AcpTransportFactory` that POSTs JSON-RPC 2.0
 * messages to a remote/containerized ACP harness endpoint and dispatches any
 * returned JSON-RPC response(s) or notifications to `onMessage`. Works on both
 * Node and Cloudflare Workers.
 */
export const makeHttpAcpTransportFactory = (
  options: HttpAcpTransportOptions,
): AcpTransportFactory => {
  return (ctx) =>
    Effect.gen(function* () {
      const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
      const getFetchClient = Effect.gen(function* () {
        return yield* HttpClient.HttpClient;
      }).pipe(Effect.provide(FetchHttpClient.layer));

      const client =
        options.fetcher !== undefined
          ? yield* getFetchClient.pipe(
              Effect.provideService(FetchHttpClient.Fetch, options.fetcher),
            )
          : Option.isSome(maybeClient)
            ? maybeClient.value
            : yield* getFetchClient;

      let messageHandler: ((msg: AcpJsonRpcMessage) => Effect.Effect<void>) | undefined;

      return {
        onMessage: (handler) => {
          messageHandler = handler;
        },
        send: (message) =>
          Effect.gen(function* () {
            const req = HttpClientRequest.post(options.endpoint).pipe(
              HttpClientRequest.setHeaders({
                "content-type": "application/json",
                "x-acp-cwd": ctx.cwd,
                ...options.headers,
              }),
              HttpClientRequest.bodyJsonUnsafe(message),
            );

            const res = yield* client.execute(req).pipe(
              Effect.mapError(
                (err) =>
                  new AcpError({
                    message: `HTTP ACP request failed: ${String(err)}`,
                    cause: err,
                  }),
              ),
            );

            if (res.status < 200 || res.status >= 300) {
              const errText = yield* res.text.pipe(Effect.catch(() => Effect.succeed("")));
              return yield* Effect.fail(
                new AcpError({
                  message: `HTTP ACP harness returned status ${res.status}${errText ? `: ${errText}` : ""}`,
                }),
              );
            }

            const rawText = yield* res.text.pipe(Effect.catch(() => Effect.succeed("")));
            if (rawText.trim().length === 0 || !messageHandler) {
              return;
            }

            const parsed = yield* Effect.try({
              try: () => JSON.parse(rawText) as unknown,
              catch: (err) =>
                new AcpError({
                  message: `Invalid JSON from HTTP ACP harness: ${String(err)}`,
                  cause: err,
                }),
            });

            const replies: ReadonlyArray<AcpJsonRpcMessage> = Array.isArray(parsed)
              ? (parsed as ReadonlyArray<AcpJsonRpcMessage>)
              : [parsed as AcpJsonRpcMessage];

            for (const reply of replies) {
              yield* messageHandler(reply);
            }
          }),
        close: () => Effect.void,
      };
    });
};
