import {
  GitBackend,
  type GitBackendShape,
  type GitError,
  type GitProtocolOptions,
  GitRefConflictError,
  GitRefStore,
  GitStorageError,
  PureTsGitBackendLive,
  type SmartHttpResponse,
  ZERO_OID,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import type { DurableObjectNamespaceLike, R2BucketLike, SqlStorageLike } from "./Bindings.js";
import { makeR2GitObjectStoreLayer } from "./R2Storage.js";

/**
 * Durable Object SQLite-backed `GitRefStore`.
 * Each repository gets its own single-threaded Durable Object, giving
 * linearizable atomic Compare-And-Swap semantics for Git ref updates.
 */
export const makeSqlGitRefStoreLayer = (sql: SqlStorageLike): Layer.Layer<GitRefStore> => {
  let initialized = false;
  const ensureSchema = () => {
    if (initialized) return;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS git_refs (
        name TEXT PRIMARY KEY,
        oid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    initialized = true;
  };

  return Layer.succeed(GitRefStore, {
    listRefs: () =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ name: string; oid: string }>("SELECT name, oid FROM git_refs ORDER BY name ASC")
            .toArray();
          return rows.map((r) => ({ name: r.name, oid: r.oid }));
        },
        catch: (cause) => new GitStorageError({ message: "DO SQL listRefs failed", cause }),
      }),

    getRef: (_repoId, name) =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ oid: string }>("SELECT oid FROM git_refs WHERE name = ?", name)
            .toArray();
          return rows[0]?.oid;
        },
        catch: (cause) => new GitStorageError({ message: `DO SQL getRef(${name}) failed`, cause }),
      }),

    getHead: () =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ value: string }>("SELECT value FROM git_meta WHERE key = 'HEAD'")
            .toArray();
          return rows[0]?.value ?? "refs/heads/main";
        },
        catch: (cause) => new GitStorageError({ message: "DO SQL getHead failed", cause }),
      }),

    setHead: (_repoId, targetRef) =>
      Effect.try({
        try: () => {
          ensureSchema();
          sql.exec(
            "INSERT INTO git_meta (key, value) VALUES ('HEAD', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            targetRef,
          );
        },
        catch: (cause) => new GitStorageError({ message: "DO SQL setHead failed", cause }),
      }),

    compareAndSwapRef: (repoId, name, oldOid, newOid) =>
      Effect.suspend((): Effect.Effect<void, GitRefConflictError | GitStorageError> => {
        try {
          ensureSchema();
          const rows = sql
            .exec<{ oid: string }>("SELECT oid FROM git_refs WHERE name = ?", name)
            .toArray();
          const current = rows[0]?.oid ?? ZERO_OID;
          if (current !== oldOid) {
            return Effect.fail(
              new GitRefConflictError({
                repoId,
                ref: name,
                expected: oldOid,
                actual: current,
              }),
            );
          }
          if (newOid === ZERO_OID) {
            sql.exec("DELETE FROM git_refs WHERE name = ?", name);
          } else {
            sql.exec(
              "INSERT INTO git_refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid",
              name,
              newOid,
            );
          }
          return Effect.void;
        } catch (cause) {
          return Effect.fail(
            new GitStorageError({ message: `DO SQL CAS ref ${name} failed`, cause }),
          );
        }
      }),
  });
};

/**
 * Inside `RepoDurableObject.fetch(request)`: dispatches RPC & Smart HTTP calls
 * against `PureTsGitBackendLive` backed by DO SQLite (refs) + R2 (objects).
 */
export const handleRepoDurableObjectRequest = async (
  sql: SqlStorageLike,
  bucket: R2BucketLike,
  request: Request,
): Promise<Response> => {
  const backendLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(makeSqlGitRefStoreLayer(sql), makeR2GitObjectStoreLayer(bucket))),
  );

  const url = new URL(request.url);
  const repoId = request.headers.get("x-repo-id") ?? "default";
  const op = url.pathname.replace(/^\/+/, "");

  const run = <A>(eff: Effect.Effect<A, GitError, GitBackend>) =>
    Effect.runPromise(Effect.provide(eff, backendLayer));

  try {
    switch (op) {
      case "info-refs": {
        const service = (url.searchParams.get("service") ?? "git-upload-pack") as
          | "git-upload-pack"
          | "git-receive-pack";
        const versionHeader = request.headers.get("x-git-protocol-version");
        const options: GitProtocolOptions | undefined =
          versionHeader === "2" ? { protocolVersion: 2 } : undefined;
        const res = await run(
          Effect.flatMap(GitBackend, (g) => g.infoRefs(repoId, service, options)),
        );
        return new Response(new Uint8Array(res.body), {
          headers: { "content-type": res.contentType },
        });
      }
      case "upload-pack": {
        const body = new Uint8Array(await request.arrayBuffer());
        const versionHeader = request.headers.get("x-git-protocol-version");
        const options: GitProtocolOptions | undefined =
          versionHeader === "2" ? { protocolVersion: 2 } : undefined;
        const res = await run(
          Effect.flatMap(GitBackend, (g) => g.uploadPack(repoId, body, options)),
        );
        return new Response(new Uint8Array(res.body), {
          headers: { "content-type": res.contentType },
        });
      }
      case "receive-pack": {
        const body = new Uint8Array(await request.arrayBuffer());
        const res = await run(Effect.flatMap(GitBackend, (g) => g.receivePack(repoId, body)));
        return new Response(new Uint8Array(res.body), {
          headers: { "content-type": res.contentType },
        });
      }
      case "rpc": {
        const payload = (await request.json()) as {
          readonly method: string;
          readonly args: ReadonlyArray<unknown>;
        };
        const result = await run(
          Effect.flatMap(GitBackend, (g) => {
            switch (payload.method) {
              case "initRepo":
                return g.initRepo(repoId, payload.args[0] as string | undefined);
              case "listRefs":
                return g.listRefs(repoId);
              case "resolveRef":
                return g.resolveRef(repoId, payload.args[0] as string);
              case "getHead":
                return g.getHead(repoId);
              case "updateRef":
                return g.updateRef(
                  repoId,
                  payload.args[0] as string,
                  payload.args[1] as string,
                  payload.args[2] as string,
                );
              case "listTree":
                return g.listTree(
                  repoId,
                  payload.args[0] as string,
                  payload.args[1] as string | undefined,
                );
              case "readBlob":
                return Effect.map(
                  g.readBlob(repoId, payload.args[0] as string, payload.args[1] as string),
                  (bytes) => Array.from(bytes),
                );
              case "logCommits":
                return g.logCommits(
                  repoId,
                  payload.args[0] as string,
                  payload.args[1] as number | undefined,
                );
              case "createCommit":
                return g.createCommit(
                  repoId,
                  payload.args[0] as Parameters<GitBackendShape["createCommit"]>[1],
                );
              case "mergeRefs":
                return g.mergeRefs(
                  repoId,
                  payload.args[0] as Parameters<GitBackendShape["mergeRefs"]>[1],
                );
              default:
                return Effect.fail(
                  new GitStorageError({ message: `Unknown RepoDO RPC method: ${payload.method}` }),
                );
            }
          }),
        );
        return Response.json({ ok: true, result });
      }
      default:
        return new Response("Not Found", { status: 404 });
    }
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 500 });
  }
};

/**
 * Worker-side `GitBackend` layer that routes all per-repo Git operations
 * to the repository's `RepoDurableObject`.
 */
export const makeDurableObjectGitBackendLayer = (
  ns: DurableObjectNamespaceLike,
  bucket: R2BucketLike,
): Layer.Layer<GitBackend> => {
  const stubFor = (repoId: string) => ns.get(ns.idFromName(repoId));

  const callRpc = <A>(
    repoId: string,
    method: string,
    args: ReadonlyArray<unknown> = [],
  ): Effect.Effect<A, GitError> =>
    Effect.tryPromise({
      try: async () => {
        const res = await stubFor(repoId).fetch("https://repo-do/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-repo-id": repoId,
          },
          body: JSON.stringify({ method, args }),
        });
        const json = (await res.json()) as { ok: boolean; result?: A; error?: string };
        if (!res.ok || !json.ok) {
          throw new Error(json.error ?? `RepoDO RPC ${method} failed with ${res.status}`);
        }
        return json.result as A;
      },
      catch: (cause) =>
        new GitStorageError({ message: `RepoDO RPC ${method}(${repoId}) failed`, cause }),
    });

  const callSmartHttp = (
    repoId: string,
    path: string,
    method: "GET" | "POST",
    body?: Uint8Array,
    options?: GitProtocolOptions,
  ): Effect.Effect<SmartHttpResponse, GitError> =>
    Effect.tryPromise({
      try: async () => {
        const headers: Record<string, string> = { "x-repo-id": repoId };
        if (options?.protocolVersion === 2) {
          headers["x-git-protocol-version"] = "2";
        }
        const init: RequestInit = {
          method,
          headers,
        };
        if (body !== undefined) {
          init.body = new Uint8Array(body);
        }
        const res = await stubFor(repoId).fetch(`https://repo-do/${path}`, init);
        const bytes = new Uint8Array(await res.arrayBuffer());
        return {
          contentType: res.headers.get("content-type") ?? "application/octet-stream",
          body: bytes,
        };
      },
      catch: (cause) => new GitStorageError({ message: `RepoDO Smart HTTP ${path} failed`, cause }),
    });

  const r2Objects = makeR2GitObjectStoreLayer(bucket);
  const directObjectLayer = PureTsGitBackendLive.pipe(
    Layer.provide(
      Layer.merge(
        r2Objects,
        Layer.succeed(GitRefStore, {
          listRefs: () => Effect.succeed([]),
          getRef: () => Effect.succeed(undefined),
          getHead: () => Effect.succeed("refs/heads/main"),
          setHead: () => Effect.void,
          compareAndSwapRef: () => Effect.void,
        }),
      ),
    ),
  );

  // Direct immutable object reads/writes can hit R2 directly; all ref/pack ops serialize through the DO
  return Layer.succeed(GitBackend, {
    initRepo: (repoId, defaultBranch) => callRpc(repoId, "initRepo", [defaultBranch]),
    getObject: (repoId, oid) =>
      Effect.provide(
        Effect.flatMap(GitBackend, (g) => g.getObject(repoId, oid)),
        directObjectLayer,
      ),
    putObject: (repoId, type, content) =>
      Effect.provide(
        Effect.flatMap(GitBackend, (g) => g.putObject(repoId, type, content)),
        directObjectLayer,
      ),
    listRefs: (repoId) => callRpc(repoId, "listRefs"),
    resolveRef: (repoId, refOrOid) => callRpc(repoId, "resolveRef", [refOrOid]),
    getHead: (repoId) => callRpc(repoId, "getHead"),
    updateRef: (repoId, ref, oldOid, newOid) => callRpc(repoId, "updateRef", [ref, oldOid, newOid]),
    listTree: (repoId, refOrOid, subpath) => callRpc(repoId, "listTree", [refOrOid, subpath]),
    readBlob: (repoId, refOrOid, filePath) =>
      Effect.map(
        callRpc<Array<number>>(repoId, "readBlob", [refOrOid, filePath]),
        (arr) => new Uint8Array(arr),
      ),
    logCommits: (repoId, refOrOid, limit) => callRpc(repoId, "logCommits", [refOrOid, limit]),
    createCommit: (repoId, input) => callRpc(repoId, "createCommit", [input]),
    mergeRefs: (repoId, input) => callRpc(repoId, "mergeRefs", [input]),
    infoRefs: (repoId, service, options) =>
      callSmartHttp(
        repoId,
        `info-refs?service=${encodeURIComponent(service)}`,
        "GET",
        undefined,
        options,
      ),
    uploadPack: (repoId, requestBody, options) =>
      callSmartHttp(repoId, "upload-pack", "POST", requestBody, options),
    receivePack: (repoId, requestBody) =>
      callSmartHttp(repoId, "receive-pack", "POST", requestBody),
  } satisfies GitBackendShape);
};
