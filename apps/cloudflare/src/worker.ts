import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
} from "@effect-forge/actions";
import { AgentService, AgentServiceLive } from "@effect-forge/agents";
import {
  type CloudflareQueueBatchLike,
  type CloudflareQueueLike,
  type D1DatabaseLike,
  type DurableObjectNamespaceLike,
  handleActionRunnerDurableObjectRequest,
  handleActionsQueueBatch,
  handleAgentSessionDurableObjectRequest,
  handleRepoDurableObjectRequest,
  makeActionRunnerDoGitEventDispatcherLayer,
  makeAgentSessionDoLayer,
  makeD1ActionsStoreLayer,
  makeD1AgentStoreLayer,
  makeD1AuditStoreLayer,
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1EnvironmentStoreLayer,
  makeD1FactoryEventStoreLayer,
  makeD1FederationStoreLayer,
  makeD1MetadataStoreLayer,
  makeD1MultiTenantStoreLayer,
  makeD1PackageIndexStoreLayer,
  makeD1SecretsStoreLayer,
  makeDurableObjectGitBackendLayer,
  makeQueueGitEventDispatcherLayer,
  makeR2BlobStoreLayer,
  migrateAllD1Schemas,
  type R2BucketLike,
  type SqlStorageLike,
} from "@effect-forge/cloudflare";
import {
  type ForgeGitEvent,
  ForgeService,
  ForgeServiceLive,
  HttpWebhookDispatcherLive,
  LfsServiceLive,
  makeMutableGitEventDispatcher,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FactoryApiRoutesLive } from "@effect-forge/factory-api";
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
  readonly ACTION_RUNNER_DO?: DurableObjectNamespaceLike | undefined;
  readonly AGENT_SESSION_DO?: DurableObjectNamespaceLike | undefined;
  readonly ACTIONS_QUEUE?: CloudflareQueueLike | undefined;
  readonly FORGE_SECRETS_KEY?: string | undefined;
}

interface DurableObjectStateLike {
  readonly storage: {
    readonly sql: SqlStorageLike;
  };
}

let migrated = false;

const ensureMigrated = async (db: D1DatabaseLike): Promise<void> => {
  if (!migrated) {
    await Effect.runPromise(migrateAllD1Schemas(db));
    migrated = true;
  }
};

const buildWorkerRuntimeServices = (env: ForgeWorkerEnv) => {
  const d1MetadataLayer = makeD1MetadataStoreLayer(env.FORGE_DB);
  const d1CollabLayer = makeD1CollaborationStoreLayer(env.FORGE_DB);
  const d1MultiTenantLayer = makeD1MultiTenantStoreLayer(env.FORGE_DB);
  const d1PackageIndexLayer = makeD1PackageIndexStoreLayer(env.FORGE_DB);
  const d1FederationLayer = makeD1FederationStoreLayer(env.FORGE_DB);
  const d1ActionsStoreLayer = makeD1ActionsStoreLayer(env.FORGE_DB);
  const d1CommitStatusLayer = makeD1CommitStatusStoreLayer(env.FORGE_DB);
  const d1SecretsLayer = makeD1SecretsStoreLayer(env.FORGE_DB, env.FORGE_SECRETS_KEY);
  const d1EnvironmentLayer = makeD1EnvironmentStoreLayer(env.FORGE_DB);
  const d1AuditLayer = makeD1AuditStoreLayer(env.FORGE_DB);
  const d1FactoryEventLayer = makeD1FactoryEventStoreLayer(env.FORGE_DB);
  const d1AgentStoreLayer = makeD1AgentStoreLayer(env.FORGE_DB);
  const r2BlobLayer = makeR2BlobStoreLayer(env.FORGE_OBJECTS);
  const gitBackendLayer = makeDurableObjectGitBackendLayer(env.REPO_DO, env.FORGE_OBJECTS);
  const authLayer = TokenAuthServiceLive.pipe(Layer.provide(d1MetadataLayer));
  const lfsLayer = LfsServiceLive.pipe(Layer.provide(r2BlobLayer));
  const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(d1MetadataLayer));

  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(Layer.merge(makeEffectStepRunnerLayer(), d1ActionsStoreLayer)),
  );

  const forgeBaseDeps = Layer.mergeAll(
    d1MetadataLayer,
    d1CollabLayer,
    d1MultiTenantLayer,
    d1CommitStatusLayer,
    d1SecretsLayer,
    d1EnvironmentLayer,
    d1AuditLayer,
    d1FactoryEventLayer,
    gitBackendLayer,
    webhookLayer,
    authLayer,
    r2BlobLayer,
  );

  return {
    d1MetadataLayer,
    d1PackageIndexLayer,
    d1FederationLayer,
    d1FactoryEventLayer,
    d1AgentStoreLayer,
    r2BlobLayer,
    gitBackendLayer,
    authLayer,
    lfsLayer,
    actionsLayer,
    forgeBaseDeps,
  };
};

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

/**
 * Dedicated Durable Object for asynchronous workflow execution.
 * Receives `POST https://action-runner-do/dispatch` with a `ForgeGitEvent`,
 * discovers `.forge/workflows/*.yml`, runs in-isolate Effect steps, and persists
 * runs, logs, and commit statuses in D1.
 */
export class ActionRunnerDurableObject {
  constructor(
    private readonly _ctx: DurableObjectStateLike,
    private readonly env: ForgeWorkerEnv,
  ) {}

  async fetch(request: Request): Promise<Response> {
    await ensureMigrated(this.env.FORGE_DB);
    const { actionsLayer, forgeBaseDeps } = buildWorkerRuntimeServices(this.env);
    const forgeLayer = ForgeServiceLive.pipe(Layer.provide(forgeBaseDeps));
    const runtimeLayer = Layer.merge(actionsLayer, forgeLayer);
    return Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const forge = yield* ForgeService;
        return yield* Effect.promise(() =>
          handleActionRunnerDurableObjectRequest(request, actions, forge),
        );
      }).pipe(Effect.provide(runtimeLayer)),
    );
  }
}

/**
 * Actor-per-session Durable Object for Coding Agent sessions.
 * Executes agent turns with D1-backed `AgentStore` and `ForgeService`.
 */
export class AgentSessionDurableObject {
  constructor(
    private readonly _ctx: DurableObjectStateLike,
    private readonly env: ForgeWorkerEnv,
  ) {}

  async fetch(request: Request): Promise<Response> {
    await ensureMigrated(this.env.FORGE_DB);
    const { actionsLayer, d1AgentStoreLayer, d1FactoryEventLayer, forgeBaseDeps } =
      buildWorkerRuntimeServices(this.env);
    const forgeLayer = ForgeServiceLive.pipe(Layer.provide(forgeBaseDeps));
    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(forgeLayer, actionsLayer, d1AgentStoreLayer, d1FactoryEventLayer),
      ),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const agentService = yield* AgentService;
        return yield* Effect.promise(() =>
          handleAgentSessionDurableObjectRequest(request, agentService),
        );
      }).pipe(Effect.provide(agentLayer)),
    );
  }
}

export default {
  async fetch(request: Request, env: ForgeWorkerEnv): Promise<Response> {
    await ensureMigrated(env.FORGE_DB);

    const {
      d1MetadataLayer,
      d1PackageIndexLayer,
      d1FederationLayer,
      d1FactoryEventLayer,
      d1AgentStoreLayer,
      r2BlobLayer,
      gitBackendLayer,
      authLayer,
      lfsLayer,
      actionsLayer,
      forgeBaseDeps,
    } = buildWorkerRuntimeServices(env);

    const gitEventBridge = makeMutableGitEventDispatcher();
    const dispatcherLayer = env.ACTIONS_QUEUE
      ? makeQueueGitEventDispatcherLayer(env.ACTIONS_QUEUE)
      : env.ACTION_RUNNER_DO
        ? makeActionRunnerDoGitEventDispatcherLayer(env.ACTION_RUNNER_DO)
        : gitEventBridge.layer;

    const forgeServiceLayer = ForgeServiceLive.pipe(
      Layer.provide(Layer.merge(forgeBaseDeps, dispatcherLayer)),
    );

    const useInlineFallback = !env.ACTIONS_QUEUE && !env.ACTION_RUNNER_DO;

    const agentServiceLayer = env.AGENT_SESSION_DO
      ? makeAgentSessionDoLayer(env.AGENT_SESSION_DO)
      : AgentServiceLive.pipe(
          Layer.provide(
            Layer.mergeAll(forgeServiceLayer, actionsLayer, d1AgentStoreLayer, d1FactoryEventLayer),
          ),
        );

    const appLayer = Layer.mergeAll(
      forgeServiceLayer,
      d1MetadataLayer,
      gitBackendLayer,
      lfsLayer,
      authLayer,
      r2BlobLayer,
      d1PackageIndexLayer,
      d1FederationLayer,
      actionsLayer,
      agentServiceLayer,
    ).pipe(
      Layer.tap((ctx) =>
        useInlineFallback
          ? Effect.provide(
              Effect.gen(function* () {
                const actions = yield* ActionsService;
                const forge = yield* ForgeService;
                gitEventBridge.setDispatcher(makeActionsGitEventDispatcher(actions, forge));
              }),
              ctx,
            )
          : Effect.void,
      ),
    );

    const allRoutes = Layer.mergeAll(
      ForgeRoutesLive,
      ForgeUiRoutesLive,
      ActionsRoutesLive,
      RegistryRoutesLive,
      FederationRoutesLive,
      FactoryApiRoutesLive,
    );

    const web = HttpRouter.toWebHandler(allRoutes.pipe(Layer.provide(appLayer)));
    try {
      return await web.handler(request);
    } finally {
      await web.dispose();
    }
  },

  async queue(batch: CloudflareQueueBatchLike<ForgeGitEvent>, env: ForgeWorkerEnv): Promise<void> {
    await ensureMigrated(env.FORGE_DB);
    const { actionsLayer, forgeBaseDeps } = buildWorkerRuntimeServices(env);
    const forgeLayer = ForgeServiceLive.pipe(Layer.provide(forgeBaseDeps));
    const runtimeLayer = Layer.merge(actionsLayer, forgeLayer);
    await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const forge = yield* ForgeService;
        yield* Effect.promise(() => handleActionsQueueBatch(batch, actions, forge));
      }).pipe(Effect.provide(runtimeLayer)),
    );
  },
};
