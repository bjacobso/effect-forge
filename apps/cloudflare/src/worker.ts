import {
  type D1DatabaseLike,
  type DurableObjectNamespaceLike,
  handleRepoDurableObjectRequest,
  makeD1CollaborationStoreLayer,
  makeD1MetadataStoreLayer,
  makeDurableObjectGitBackendLayer,
  makeR2BlobStoreLayer,
  migrateD1CollabSchema,
  migrateD1Schema,
  type R2BucketLike,
  type SqlStorageLike,
} from "@effect-forge/cloudflare";
import {
  ForgeServiceLive,
  HttpWebhookDispatcherLive,
  LfsServiceLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { makeForgeWebHandler } from "@effect-forge/http";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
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
      await Effect.runPromise(
        Effect.all([migrateD1Schema(env.FORGE_DB), migrateD1CollabSchema(env.FORGE_DB)]),
      );
      migrated = true;
    }

    const d1MetadataLayer = makeD1MetadataStoreLayer(env.FORGE_DB);
    const d1CollabLayer = makeD1CollaborationStoreLayer(env.FORGE_DB);
    const r2BlobLayer = makeR2BlobStoreLayer(env.FORGE_OBJECTS);
    const gitBackendLayer = makeDurableObjectGitBackendLayer(env.REPO_DO, env.FORGE_OBJECTS);
    const authLayer = TokenAuthServiceLive.pipe(Layer.provide(d1MetadataLayer));
    const lfsLayer = LfsServiceLive.pipe(Layer.provide(r2BlobLayer));
    const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(d1MetadataLayer));

    const forgeServiceLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          d1MetadataLayer,
          d1CollabLayer,
          gitBackendLayer,
          webhookLayer,
          authLayer,
          r2BlobLayer,
        ),
      ),
    );

    const appLayer = Layer.mergeAll(
      forgeServiceLayer,
      gitBackendLayer,
      lfsLayer,
      authLayer,
      r2BlobLayer,
    );

    const web = makeForgeWebHandler(appLayer, ForgeUiRoutesLive);
    try {
      return await web.handler(request);
    } finally {
      await web.dispose();
    }
  },
};
