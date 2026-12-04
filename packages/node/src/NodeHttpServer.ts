import * as http from "node:http";
import type { ForgeService } from "@effect-forge/core";
import { makeForgeWebHandler } from "@effect-forge/http";
import type { Layer } from "effect";
import type { HttpRouter } from "effect/http";

export interface RunningForgeServer {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

/**
 * Runs an `@effect-forge/http` Web Fetch handler on a `node:http` server.
 * Useful for local development and real `git clone` / `git push` E2E tests.
 */
export const startNodeForgeServer = async <E>(
  forgeLayer: Layer.Layer<ForgeService, E>,
  options?: {
    readonly port?: number;
    readonly host?: string;
    readonly extraRoutes?: Layer.Layer<never, E, HttpRouter.HttpRouter | ForgeService>;
  },
): Promise<RunningForgeServer> => {
  const host = options?.host ?? "127.0.0.1";
  const port = options?.port ?? 0;
  const web = makeForgeWebHandler(forgeLayer, options?.extraRoutes);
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
