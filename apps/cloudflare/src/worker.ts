import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
} from "@effect-forge/actions";
import {
  type D1DatabaseLike,
  type DurableObjectNamespaceLike,
  handleRepoDurableObjectRequest,
  makeD1ActionsStoreLayer,
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1FederationStoreLayer,
  makeD1MetadataStoreLayer,
  makeD1MultiTenantStoreLayer,
  makeD1PackageIndexStoreLayer,
  makeDurableObjectGitBackendLayer,
  makeR2BlobStoreLayer,
  migrateAllD1Schemas,
  type R2BucketLike,
  type SqlStorageLike,
} from "@effect-forge/cloudflare";
import {
  ForgeService,
  ForgeServiceLive,
  HttpWebhookDispatcherLive,
  LfsServiceLive,
  makeMutableGitEventDispatcher,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FederationRoutesLive } from "@effect-forge/federation";
import { ForgeRoutesLive } from "@effect-forge/http";
import { RegistryRoutesLive } from "@effect-forge/registry";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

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
      await Effect.runPromise(migrateAllD1Schemas(env.FORGE_DB));
      migrated = true;
    }

    const d1MetadataLayer = makeD1MetadataStoreLayer(env.FORGE_DB);
    const d1CollabLayer = makeD1CollaborationStoreLayer(env.FORGE_DB);
    const d1MultiTenantLayer = makeD1MultiTenantStoreLayer(env.FORGE_DB);
    const d1PackageIndexLayer = makeD1PackageIndexStoreLayer(env.FORGE_DB);
    const d1FederationLayer = makeD1FederationStoreLayer(env.FORGE_DB);
    const d1ActionsStoreLayer = makeD1ActionsStoreLayer(env.FORGE_DB);
    const d1CommitStatusLayer = makeD1CommitStatusStoreLayer(env.FORGE_DB);
    const r2BlobLayer = makeR2BlobStoreLayer(env.FORGE_OBJECTS);
    const gitBackendLayer = makeDurableObjectGitBackendLayer(env.REPO_DO, env.FORGE_OBJECTS);
    const authLayer = TokenAuthServiceLive.pipe(Layer.provide(d1MetadataLayer));
    const lfsLayer = LfsServiceLive.pipe(Layer.provide(r2BlobLayer));
    const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(d1MetadataLayer));
    const gitEventBridge = makeMutableGitEventDispatcher();

    const forgeServiceLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          d1MetadataLayer,
          d1CollabLayer,
          d1MultiTenantLayer,
          d1CommitStatusLayer,
          gitBackendLayer,
          webhookLayer,
          authLayer,
          r2BlobLayer,
          gitEventBridge.layer,
        ),
      ),
    );

    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(Layer.merge(makeEffectStepRunnerLayer(), d1ActionsStoreLayer)),
    );

    const appLayer = Layer.mergeAll(
      forgeServiceLayer,
      gitBackendLayer,
      lfsLayer,
      authLayer,
      r2BlobLayer,
      d1PackageIndexLayer,
      d1FederationLayer,
      actionsLayer,
    ).pipe(
      Layer.tap((ctx) =>
        Effect.provide(
          Effect.gen(function* () {
            const actions = yield* ActionsService;
            const forge = yield* ForgeService;
            gitEventBridge.setDispatcher(makeActionsGitEventDispatcher(actions, forge));
          }),
          ctx,
        ),
      ),
    );

    const allRoutes = Layer.mergeAll(
      ForgeRoutesLive,
      ForgeUiRoutesLive,
      ActionsRoutesLive,
      RegistryRoutesLive,
      FederationRoutesLive,
    );

    const web = HttpRouter.toWebHandler(allRoutes.pipe(Layer.provide(appLayer)));
    try {
      return await web.handler(request);
    } finally {
      await web.dispose();
    }
  },
};
