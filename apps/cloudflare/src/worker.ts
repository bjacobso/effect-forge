import {
  type D1DatabaseLike,
  type DurableObjectNamespaceLike,
  handleRepoDurableObjectRequest,
  makeD1MetadataStoreLayer,
  makeDurableObjectGitBackendLayer,
  migrateD1Schema,
  type R2BucketLike,
  type SqlStorageLike,
} from "@effect-forge/cloudflare";
import { ForgeServiceLive, NoopWebhookDispatcherLive } from "@effect-forge/core";
import { makeForgeWebHandler } from "@effect-forge/http";
import { Effect, Layer } from "effect";

export interface ForgeWorkerEnv {
  readonly FORGE_DB: D1DatabaseLike;
  readonly FORGE_OBJECTS: R2BucketLike;
  readonly REPO_DO: DurableObjectNamespaceLike;
}

interface DurableObjectStateLike {
  readonly storage: {
    readonly sql: SqlStorageLike;
  };
}

/**
 * Per-repository SQLite Durable Object.
 * Serializes atomic Git ref updates (`git-receive-pack`, merges) in SQLite
 * and stores content-addressed Git objects in R2.
 */
export class RepoDurableObject {
  constructor(
    private readonly ctx: DurableObjectStateLike,
    private readonly env: ForgeWorkerEnv,
  ) {}

  fetch(request: Request): Promise<Response> {
    return handleRepoDurableObjectRequest(this.ctx.storage.sql, this.env.FORGE_OBJECTS, request);
  }
}

let migrated = false;

export default {
  async fetch(request: Request, env: ForgeWorkerEnv): Promise<Response> {
    if (!migrated) {
      await Effect.runPromise(migrateD1Schema(env.FORGE_DB));
      migrated = true;
    }

    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          makeD1MetadataStoreLayer(env.FORGE_DB),
          makeDurableObjectGitBackendLayer(env.REPO_DO, env.FORGE_OBJECTS),
          NoopWebhookDispatcherLive,
        ),
      ),
    );

    const web = makeForgeWebHandler(forgeLayer);
    try {
      return await web.handler(request);
    } finally {
      await web.dispose();
    }
  },
};
