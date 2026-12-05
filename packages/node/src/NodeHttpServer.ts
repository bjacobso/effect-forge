import * as http from "node:http";
import type { ForgeService } from "@effect-forge/core";
import { makeFactoryWebHandler, makeForgeWebHandler } from "@effect-forge/http";
import { Effect, type Layer, type Scope } from "effect";
import type { HttpRouter } from "effect/http";

export interface RunningForgeServer {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export interface NodeForgeServerOptions<E = never> {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly extraRoutes?: Layer.Layer<never, E, HttpRouter.HttpRouter | ForgeService> | undefined;
  readonly useFactoryApi?: boolean | undefined;
}

/**
 * Runs an `@effect-forge/http` Web Fetch handler on a `node:http` server.
 * Useful for local development and real `git clone` / `git push` E2E tests.
 */
export const startNodeForgeServer = async <E>(
  forgeLayer: Layer.Layer<ForgeService, E>,
  options?: NodeForgeServerOptions<E>,
): Promise<RunningForgeServer> => {
  const host = options?.host ?? "127.0.0.1";
  const port = options?.port ?? 0;
  const web = options?.useFactoryApi
    ? makeFactoryWebHandler(forgeLayer, options?.extraRoutes)
    : makeForgeWebHandler(forgeLayer, options?.extraRoutes);
  await web.ready();

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${port}`}`;
      const url = new URL(req.url ?? "/", origin);
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const method = req.method ?? "GET";
      const init: RequestInit = { method, headers };
      if (method !== "GET" && method !== "HEAD" && rawBody.byteLength > 0) {
        init.body = new Uint8Array(rawBody);
      }

      const response = await web.handler(new Request(url.toString(), init));
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const out = Buffer.from(await response.arrayBuffer());
      res.end(out);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await web.dispose();
    },
  };
};

/**
 * Scoped Effect resource wrapping `startNodeForgeServer`.
 * Automatically closes the `node:http` server and disposes the Effect Web handler
 * when the enclosing `Scope` exits.
 */
export const makeNodeForgeServerScoped = <E>(
  forgeLayer: Layer.Layer<ForgeService, E>,
  options?: NodeForgeServerOptions<E>,
): Effect.Effect<RunningForgeServer, Error, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startNodeForgeServer(forgeLayer, options),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(`Failed to start Node Forge server: ${cause}`),
    }),
    (server) => Effect.promise(() => server.close()),
  );
