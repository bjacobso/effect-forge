import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
} from "@effect-forge/actions";
import {
  AgentRunnerError,
  type AgentRunnerRegistry,
  type AgentRunnerShape,
  AgentService,
  AgentServiceLive,
  DEFAULT_OPENROUTER_MODEL,
  defaultScriptedAgentRunner,
  makeAcpAgentRunner,
  makeAgentRunnerRegistryLayer,
  makeCloudflareAiGatewayAgentRunner,
  makeCloudflareAiGatewayLanguageModelLayer,
  makeHttpAcpTransportFactory,
  makeOpenRouterAgentRunner,
  makeOpenRouterLanguageModelLayer,
} from "@effect-forge/agents";
import {
  makeArchilAgentRunner,
  makeArchilClientLayer,
  makeArchilStepRunnerLayer,
  makeMockArchilClientLayer,
} from "@effect-forge/archil";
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
import { FormaUiRoutesLive, makeFormaStepRunnerLayerFromLayer } from "@effect-forge/forma";
import { ForgeRoutesLive } from "@effect-forge/http";
import { RegistryRoutesLive } from "@effect-forge/registry";
import { makeForgeUiRoutes, renderPage, ZooPageComponent } from "@effect-forge/ui";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { LandingPageComponent } from "./LandingPage.js";
import { seedDemoForge } from "./seed.js";

export interface AssetsFetcher {
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface ForgeWorkerEnv {
  readonly ASSETS?: AssetsFetcher | undefined;
  readonly FORGE_DB: D1DatabaseLike;
  readonly FORGE_OBJECTS: R2BucketLike;
  readonly REPO_DO: DurableObjectNamespaceLike;
  readonly ACTION_RUNNER_DO?: DurableObjectNamespaceLike | undefined;
  readonly AGENT_SESSION_DO?: DurableObjectNamespaceLike | undefined;
  readonly ACTIONS_QUEUE?: CloudflareQueueLike | undefined;
  readonly FORGE_SECRETS_KEY?: string | undefined;
  readonly CLOUDFLARE_ACCOUNT_ID?: string | undefined;
  readonly CLOUDFLARE_AI_API_TOKEN?: string | undefined;
  readonly CLOUDFLARE_AI_GATEWAY_ID?: string | undefined;
  readonly CLOUDFLARE_AI_MODEL?: string | undefined;
  readonly OPENROUTER_API_KEY?: string | undefined;
  readonly OPENROUTER_MODEL?: string | undefined;
  readonly FORGE_ACP_URL?: string | undefined;
  readonly ARCHIL_API_KEY?: string | undefined;
  readonly ARCHIL_REGION?: string | undefined;
  readonly ARCHIL_BASE_URL?: string | undefined;
  readonly ARCHIL_BASE_DISK_ID?: string | undefined;
  readonly ARCHIL_MOCK?: string | undefined;
}

interface DurableObjectStateLike {
  readonly storage: {
    readonly sql: SqlStorageLike;
  };
}

let migrated = false;
let seeded = false;

const ensureMigrated = async (db: D1DatabaseLike): Promise<void> => {
  if (!migrated) {
    await Effect.runPromise(migrateAllD1Schemas(db));
    migrated = true;
  }
};

const SiteFastRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add("GET", "/", () =>
      renderPage(LandingPageComponent, {}).pipe(
        Effect.map((html) =>
          HttpServerResponse.text(html, {
            status: 200,
            contentType: "text/html; charset=utf-8",
          }),
        ),
      ),
    );

    yield* router.add("GET", "/ui", () =>
      renderPage(ZooPageComponent, {}).pipe(
        Effect.map((html) =>
          HttpServerResponse.text(html, {
            status: 200,
            contentType: "text/html; charset=utf-8",
          }),
        ),
      ),
    );

    yield* router.add("GET", "/healthz", () =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({
          status: "ok",
          site: "effect-forge.dev",
          runtime: "cloudflare-workers",
        }),
      ),
    );
  }),
);

const siteFastWeb = HttpRouter.toWebHandler(SiteFastRoutesLive, { disableLogger: true });

const buildArchilClientLayer = (env: ForgeWorkerEnv) =>
  env.ARCHIL_API_KEY
    ? makeArchilClientLayer({
        apiKey: env.ARCHIL_API_KEY,
        ...(env.ARCHIL_REGION ? { region: env.ARCHIL_REGION } : {}),
        ...(env.ARCHIL_BASE_URL ? { baseUrl: env.ARCHIL_BASE_URL } : {}),
      }).pipe(Layer.orDie)
    : env.ARCHIL_MOCK === "1"
      ? makeMockArchilClientLayer(env.ARCHIL_REGION ? { region: env.ARCHIL_REGION } : undefined)
      : undefined;

const buildAgentRunnerRegistryLayer = (env: ForgeWorkerEnv): Layer.Layer<AgentRunnerRegistry> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const runners: Record<string, AgentRunnerShape> = {
        scripted: defaultScriptedAgentRunner,
      };
      const cfAiModel = env.CLOUDFLARE_AI_MODEL || "anthropic/claude-sonnet-4-5";
      const hasCloudflareAi = Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_AI_API_TOKEN);

      if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_AI_API_TOKEN) {
        runners["cloudflare-ai"] = yield* makeCloudflareAiGatewayAgentRunner({
          name: "Cloudflare AI Gateway",
          accountId: env.CLOUDFLARE_ACCOUNT_ID,
          apiToken: env.CLOUDFLARE_AI_API_TOKEN,
          model: cfAiModel,
          ...(env.CLOUDFLARE_AI_GATEWAY_ID ? { gatewayId: env.CLOUDFLARE_AI_GATEWAY_ID } : {}),
          metadata: { app: "effect-forge", runtime: "cloudflare-workers" },
        });
      } else {
        runners["cloudflare-ai"] = {
          name: "Cloudflare AI Gateway (set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_AI_API_TOKEN)",
          model: cfAiModel,
          runTurn: () =>
            Effect.fail(
              new AgentRunnerError({
                message:
                  "Cloudflare AI Gateway runner is unavailable: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_API_TOKEN.",
              }),
            ),
        };
      }

      const openRouterModel = env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL;
      if (env.OPENROUTER_API_KEY) {
        runners["openrouter"] = yield* makeOpenRouterAgentRunner({
          apiKey: env.OPENROUTER_API_KEY,
          model: openRouterModel,
        });
      }
      if (env.FORGE_ACP_URL) {
        runners["acp-remote"] = makeAcpAgentRunner({
          name: "acp-remote",
          transportFactory: makeHttpAcpTransportFactory({
            endpoint: env.FORGE_ACP_URL,
          }),
        });
      }

      const archilClientLayer = buildArchilClientLayer(env);
      const archilLlmLayer = hasCloudflareAi
        ? makeCloudflareAiGatewayLanguageModelLayer({
            accountId: env.CLOUDFLARE_ACCOUNT_ID!,
            apiToken: env.CLOUDFLARE_AI_API_TOKEN!,
            model: cfAiModel,
            ...(env.CLOUDFLARE_AI_GATEWAY_ID ? { gatewayId: env.CLOUDFLARE_AI_GATEWAY_ID } : {}),
            metadata: { app: "effect-forge", runtime: "cloudflare-workers", workspace: "archil" },
          })
        : env.OPENROUTER_API_KEY
          ? makeOpenRouterLanguageModelLayer({
              apiKey: env.OPENROUTER_API_KEY,
              model: openRouterModel,
            })
          : undefined;
      const archilLlmModel = hasCloudflareAi
        ? cfAiModel
        : env.OPENROUTER_API_KEY
          ? openRouterModel
          : "archil-language-model";

      if (archilClientLayer !== undefined && archilLlmLayer !== undefined) {
        runners["archil"] = yield* makeArchilAgentRunner({
          name: env.ARCHIL_API_KEY ? "Archil Workspace Agent" : "Archil Workspace Agent (Mock CoW)",
          modelName: archilLlmModel,
          ...(env.ARCHIL_BASE_DISK_ID ? { baseDiskId: env.ARCHIL_BASE_DISK_ID } : {}),
          ...(env.ARCHIL_REGION ? { region: env.ARCHIL_REGION } : {}),
        }).pipe(Effect.provide(Layer.merge(archilClientLayer, archilLlmLayer)));
      } else if (archilClientLayer !== undefined) {
        runners["archil"] = {
          name: env.ARCHIL_API_KEY
            ? "Archil Workspace Agent (set CLOUDFLARE_AI_* or OPENROUTER_API_KEY)"
            : "Archil Workspace Agent (Mock CoW — set CLOUDFLARE_AI_* or OPENROUTER_API_KEY)",
          model: archilLlmModel,
          runTurn: () =>
            Effect.fail(
              new AgentRunnerError({
                message:
                  "Archil agent runner requires an LLM provider: set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_AI_API_TOKEN or OPENROUTER_API_KEY.",
              }),
            ),
        };
      } else {
        runners["archil"] = {
          name: "Archil Workspace Agent (set ARCHIL_API_KEY or ARCHIL_MOCK=1)",
          model: archilLlmModel,
          runTurn: () =>
            Effect.fail(
              new AgentRunnerError({
                message:
                  "Archil agent runner is unavailable: set ARCHIL_API_KEY (or ARCHIL_MOCK=1 for mock CoW) along with an LLM provider.",
              }),
            ),
        };
      }

      const hasArchilReady = archilClientLayer !== undefined && archilLlmLayer !== undefined;
      const defaultRunnerId =
        hasArchilReady && env.ARCHIL_API_KEY
          ? "archil"
          : hasCloudflareAi
            ? "cloudflare-ai"
            : env.OPENROUTER_API_KEY
              ? "openrouter"
              : env.FORGE_ACP_URL
                ? "acp-remote"
                : "scripted";
      return makeAgentRunnerRegistryLayer(runners, defaultRunnerId);
    }),
  );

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
  const agentRunnerRegistryLayer = buildAgentRunnerRegistryLayer(env);
  const r2BlobLayer = makeR2BlobStoreLayer(env.FORGE_OBJECTS);
  const gitBackendLayer = makeDurableObjectGitBackendLayer(env.REPO_DO, env.FORGE_OBJECTS);
  const authLayer = TokenAuthServiceLive.pipe(Layer.provide(d1MetadataLayer));
  const lfsLayer = LfsServiceLive.pipe(Layer.provide(r2BlobLayer));
  const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(d1MetadataLayer));

  const archilClientLayer = buildArchilClientLayer(env);
  const baseStepRunnerLayer =
    env.ARCHIL_API_KEY && archilClientLayer !== undefined
      ? makeArchilStepRunnerLayer({
          ...(env.ARCHIL_BASE_DISK_ID ? { baseDiskId: env.ARCHIL_BASE_DISK_ID } : {}),
          ...(env.ARCHIL_REGION ? { region: env.ARCHIL_REGION } : {}),
        }).pipe(Layer.provide(archilClientLayer))
      : makeEffectStepRunnerLayer();
  const stepRunnerLayer = makeFormaStepRunnerLayerFromLayer(baseStepRunnerLayer);

  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(Layer.merge(stepRunnerLayer, d1ActionsStoreLayer)),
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
    agentRunnerRegistryLayer,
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
    const {
      actionsLayer,
      agentRunnerRegistryLayer,
      d1AgentStoreLayer,
      d1FactoryEventLayer,
      forgeBaseDeps,
    } = buildWorkerRuntimeServices(this.env);
    const forgeLayer = ForgeServiceLive.pipe(Layer.provide(forgeBaseDeps));
    const agentLayer = AgentServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          forgeLayer,
          actionsLayer,
          d1AgentStoreLayer,
          d1FactoryEventLayer,
          agentRunnerRegistryLayer,
        ),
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
    const url = new URL(request.url);
    const isReadMethod = request.method === "GET" || request.method === "HEAD";

    if (
      isReadMethod &&
      (url.pathname === "/" || url.pathname === "/ui" || url.pathname === "/healthz")
    ) {
      return siteFastWeb.handler(request);
    }

    if (
      isReadMethod &&
      env.ASSETS &&
      (url.pathname.startsWith("/screenshots/") ||
        url.pathname === "/favicon.svg" ||
        url.pathname === "/favicon.ico")
    ) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        return assetRes;
      }
    }

    await ensureMigrated(env.FORGE_DB);

    const {
      d1MetadataLayer,
      d1PackageIndexLayer,
      d1FederationLayer,
      d1FactoryEventLayer,
      d1AgentStoreLayer,
      agentRunnerRegistryLayer,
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
            Layer.mergeAll(
              forgeServiceLayer,
              actionsLayer,
              d1AgentStoreLayer,
              d1FactoryEventLayer,
              agentRunnerRegistryLayer,
            ),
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
      d1AgentStoreLayer,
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

    if (!seeded) {
      await Effect.runPromise(seedDemoForge.pipe(Effect.provide(appLayer)));
      seeded = true;
    }

    const allRoutes = Layer.mergeAll(
      ForgeRoutesLive,
      makeForgeUiRoutes({ homePath: "/explore" }),
      FormaUiRoutesLive,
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
