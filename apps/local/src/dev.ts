import * as path from "node:path";
import {
  ActionsGitEventBusSubscriptionLive,
  ActionsRoutesLive,
  ActionsServiceLive,
} from "@effect-forge/actions";
import {
  AgentRunnerError,
  type AgentRunnerShape,
  AgentService,
  AgentServiceLive,
  defaultScriptedAgentRunner,
  makeAgentRunnerRegistryLayer,
  makeCloudflareAiGatewayAgentRunner,
  makeOpenRouterAgentRunner,
} from "@effect-forge/agents";
import {
  ForgeService,
  ForgeServiceLive,
  hashPassword,
  HttpWebhookDispatcherLive,
  InMemoryGitEventBusLive,
  LfsServiceLive,
  nowUnixSeconds,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FactoryApiRoutesLive } from "@effect-forge/factory-api";
import { FederationRoutesLive } from "@effect-forge/federation";
import { GitBackend, PureTsGitBackendLive } from "@effect-forge/git";
import {
  makeNodeAcpAgentRunner,
  makeNodeCliAgentRunnerLayer,
  makeNodeForgeServerScoped,
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeShellStepRunnerLayer,
  makeNodeSqliteD1Scoped,
  makeNodeSqliteSqlStorageScoped,
} from "@effect-forge/node";
import { RegistryRoutesLive } from "@effect-forge/registry";
import {
  makeSqlGitRefStoreLayer,
  makeSqliteActionsStoreLayer,
  makeSqliteAgentStoreLayer,
  makeSqliteAuditStoreLayer,
  makeSqliteCollaborationStoreLayer,
  makeSqliteCommitStatusStoreLayer,
  makeSqliteEnvironmentStoreLayer,
  makeSqliteFactoryEventStoreLayer,
  makeSqliteFederationStoreLayer,
  makeSqliteMetadataStoreLayer,
  makeSqliteMultiTenantStoreLayer,
  makeSqlitePackageIndexStoreLayer,
  makeSqliteSecretsStoreLayer,
  migrateAllSqliteSchemas,
} from "@effect-forge/sqlite";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Console, Effect, Layer } from "effect";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const dataDir = path.resolve(process.env.FORGE_DATA_DIR ?? ".effect-forge");

const bootstrapEnvUsers = Effect.gen(function* () {
  const forge = yield* ForgeService;

  const ensureUser = (username: string, password: string | undefined, isAdmin: boolean) =>
    Effect.gen(function* () {
      const passwordHash = password ? yield* hashPassword(password) : undefined;
      const existing = yield* forge.getUser(username).pipe(Effect.result);
      if (existing._tag === "Success") {
        if (passwordHash) {
          yield* forge.updateUser(username, { passwordHash }).pipe(Effect.ignore);
        }
      } else {
        yield* forge
          .createUser({
            username,
            email: `${username}@effect-forge.local`,
            displayName: username,
            isAdmin,
            ...(passwordHash ? { passwordHash } : {}),
          })
          .pipe(Effect.ignore);
      }
    });

  const adminUser = process.env.FORGE_ADMIN_USER;
  const adminPassword = process.env.FORGE_ADMIN_PASSWORD;
  if (adminUser) {
    yield* ensureUser(adminUser, adminPassword, true);
    if (process.env.FORGE_SERVICE_TOKEN === "auto") {
      const created = yield* forge
        .createServiceToken(adminUser, "local-service-token", ["all"])
        .pipe(Effect.result);
      if (created._tag === "Success") {
        yield* Console.log(`  Service token (${adminUser}): ${created.success.token}`);
      }
    }
  }

  const botUser = process.env.FORGE_BOT_USER;
  const botPassword = process.env.FORGE_BOT_PASSWORD;
  if (botUser) {
    yield* ensureUser(botUser, botPassword, false);
    if (process.env.FORGE_BOT_TOKEN === "auto") {
      const created = yield* forge
        .createAccessToken(botUser, "local-bot-token", ["all"])
        .pipe(Effect.result);
      if (created._tag === "Success") {
        yield* Console.log(`  Bot token (${botUser}): ${created.success.token}`);
      }
    }
  }
});

const DEMO_WORKFLOW_YAML = `name: Validate Repo
on: [push, pull_request]
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - name: Validate JSON files
        uses: effect/validate-json
      - name: Check package.json exists
        run: test -f package.json && echo "Checked $FORGE_REPO @ $FORGE_REF"
`;

const seedDemoData = Effect.gen(function* () {
  const forge = yield* ForgeService;
  const git = yield* GitBackend;

  // Skip seeding if demo repo already exists on disk from a previous run
  const existing = yield* forge.getRepo("ben", "effect-forge-demo").pipe(Effect.result);
  if (existing._tag === "Success") {
    return;
  }

  const nowSec = yield* nowUnixSeconds;
  const author = {
    name: "Ben Jacobson",
    email: "ben@effect-forge.local",
    timestamp: nowSec,
    timezone: "+0000",
  };

  yield* forge
    .createUser({
      username: "ben",
      email: "ben@effect-forge.local",
      displayName: "Ben Jacobson",
      isAdmin: true,
    })
    .pipe(Effect.ignore);

  const { repo, commitOid: mainOid } = yield* forge.provisionRepo({
    owner: "ben",
    name: "effect-forge-demo",
    description: "Turnkey local Effect Forge demo repository",
    defaultBranch: "main",
    author,
    commitMessage: "Initial commit: add README, workflow, and sample Effect program",
    files: {
      "README.md": [
        "# effect-forge-demo",
        "",
        "Welcome to your local **effect-forge** instance!",
        "",
        "## Quickstart",
        "",
        "```bash",
        `git clone http://${host}:${port}/ben/effect-forge-demo.git`,
        "```",
        "",
      ].join("\n"),
      "src/index.ts": [
        'import { Effect } from "effect";',
        "",
        'export const main = Effect.succeed("Hello from effect-forge!");',
        "",
      ].join("\n"),
      "package.json": JSON.stringify(
        {
          name: "effect-forge-demo",
          version: "0.1.0",
          type: "module",
        },
        null,
        2,
      ),
      ".forge/workflows/validate.yml": DEMO_WORKFLOW_YAML,
    },
  });

  // Create a feature branch from main with a sample PR change
  yield* git.createCommit(repo.id, {
    ref: "refs/heads/feat/greeting-helper",
    parents: [mainOid],
    author: { ...author, timestamp: nowSec + 10 },
    message: "Add greet helper in src/index.ts",
    files: {
      "README.md": [
        "# effect-forge-demo",
        "",
        "Welcome to your local **effect-forge** instance!",
        "",
        "## Quickstart",
        "",
        "```bash",
        `git clone http://${host}:${port}/ben/effect-forge-demo.git`,
        "```",
        "",
      ].join("\n"),
      "src/index.ts": [
        'import { Effect } from "effect";',
        "",
        "export const greet = (name: string) => Effect.succeed(`Hello, ${name}!`);",
        'export const main = greet("effect-forge");',
        "",
      ].join("\n"),
      "package.json": JSON.stringify(
        {
          name: "effect-forge-demo",
          version: "0.1.0",
          type: "module",
        },
        null,
        2,
      ),
      ".forge/workflows/validate.yml": DEMO_WORKFLOW_YAML,
    },
  });

  const issue = yield* forge.createIssue("ben", "effect-forge-demo", {
    title: "Explore local Effect Forge dev server",
    body: "Try browsing files, inspecting diffs, cloning via Smart HTTP, and merging the open PR!",
    authorUsername: "ben",
    labels: ["good first issue", "demo"],
  });

  yield* forge.addComment(
    "ben",
    "effect-forge-demo",
    "issue",
    issue.number,
    "ben",
    "Seeded automatically by `@effect-forge/local-app`.",
  );

  yield* forge.createPullRequest("ben", "effect-forge-demo", {
    title: "Add Effect greeting helper",
    body: "Extracts a reusable `greet(name)` helper in `src/index.ts`.",
    authorUsername: "ben",
    headRef: "feat/greeting-helper",
    baseRef: "main",
  });

  yield* forge.upsertEnvironment("ben", "effect-forge-demo", {
    name: "sandbox",
    requireApproval: false,
  });

  yield* forge.upsertEnvironment("ben", "effect-forge-demo", {
    name: "production",
    requireApproval: true,
    reviewers: ["ben"],
  });

  const agents = yield* AgentService;
  yield* agents.startSession({
    owner: "ben",
    repo: "effect-forge-demo",
    title: "Add healthcheck helper module",
    prompt: "Add a typed healthcheck helper and config snippet for local demos",
    baseBranch: "main",
    autoOpenChange: true,
    actor: "ben",
  });
});

const waitForShutdownSignal = Effect.callback<void>((resume) => {
  const onSignal = () => {
    resume(Effect.void);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return Effect.sync(() => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  });
});

const main = Effect.scoped(
  Effect.gen(function* () {
    const dbHandle = yield* makeNodeSqliteD1Scoped(path.join(dataDir, "forge.db"));
    const refsHandle = yield* makeNodeSqliteSqlStorageScoped(path.join(dataDir, "refs.db"));

    yield* migrateAllSqliteSchemas(dbHandle.db);

    const metadataLayer = makeSqliteMetadataStoreLayer(dbHandle.db);
    const collabLayer = makeSqliteCollaborationStoreLayer(dbHandle.db);
    const multiTenantLayer = makeSqliteMultiTenantStoreLayer(dbHandle.db);
    const commitStatusLayer = makeSqliteCommitStatusStoreLayer(dbHandle.db);
    const actionsStoreLayer = makeSqliteActionsStoreLayer(dbHandle.db);
    const packageIndexLayer = makeSqlitePackageIndexStoreLayer(dbHandle.db);
    const federationStoreLayer = makeSqliteFederationStoreLayer(dbHandle.db);
    const secretsStoreLayer = makeSqliteSecretsStoreLayer(
      dbHandle.db,
      process.env.FORGE_SECRETS_KEY,
    );
    const environmentStoreLayer = makeSqliteEnvironmentStoreLayer(dbHandle.db);
    const auditStoreLayer = makeSqliteAuditStoreLayer(dbHandle.db);
    const factoryEventStoreLayer = makeSqliteFactoryEventStoreLayer(dbHandle.db);
    const agentStoreLayer = makeSqliteAgentStoreLayer(dbHandle.db);

    const blobLayer = makeNodeFsBlobStoreLayer(path.join(dataDir, "blobs"));
    const gitBackendLayer = PureTsGitBackendLive.pipe(
      Layer.provide(
        Layer.merge(
          makeNodeFsGitObjectStoreLayer(path.join(dataDir, "objects")),
          makeSqlGitRefStoreLayer(refsHandle.storage),
        ),
      ),
    );
    const authLayer = TokenAuthServiceLive.pipe(Layer.provide(metadataLayer));
    const lfsLayer = LfsServiceLive.pipe(Layer.provide(blobLayer));
    const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(metadataLayer));
    const eventBusLayer = InMemoryGitEventBusLive;
    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          makeNodeShellStepRunnerLayer(),
          actionsStoreLayer,
          webhookLayer,
          factoryEventStoreLayer,
        ),
      ),
    );

    const forgeServiceLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          metadataLayer,
          collabLayer,
          multiTenantLayer,
          commitStatusLayer,
          secretsStoreLayer,
          environmentStoreLayer,
          auditStoreLayer,
          factoryEventStoreLayer,
          eventBusLayer,
          gitBackendLayer,
          webhookLayer,
          authLayer,
          blobLayer,
        ),
      ),
    );

    const runners: Record<string, AgentRunnerShape> = {
      scripted: defaultScriptedAgentRunner,
    };
    let defaultRunnerId = "scripted";

    const cfAiModel = process.env.CLOUDFLARE_AI_MODEL || "anthropic/claude-sonnet-4-5";
    if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AI_API_TOKEN) {
      runners["cloudflare-ai"] = yield* makeCloudflareAiGatewayAgentRunner({
        name: "Cloudflare AI Gateway",
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
        apiToken: process.env.CLOUDFLARE_AI_API_TOKEN,
        model: cfAiModel,
        ...(process.env.CLOUDFLARE_AI_GATEWAY_ID
          ? { gatewayId: process.env.CLOUDFLARE_AI_GATEWAY_ID }
          : {}),
        metadata: { app: "effect-forge", runtime: "node" },
      });
      defaultRunnerId = "cloudflare-ai";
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

    if (process.env.OPENROUTER_API_KEY) {
      const openRouterModel = process.env.OPENROUTER_MODEL ?? "anthropic/claude-sonnet-4";
      runners.openrouter = yield* makeOpenRouterAgentRunner({
        apiKey: process.env.OPENROUTER_API_KEY,
        model: openRouterModel,
        appName: "effect-forge",
      });
      defaultRunnerId = "openrouter";
    }

    if (process.env.FORGE_ACP_COMMAND) {
      const acpArgs = process.env.FORGE_ACP_ARGS
        ? process.env.FORGE_ACP_ARGS.split(/\s+/).filter((arg) => arg.length > 0)
        : [];
      runners.acp = makeNodeAcpAgentRunner({
        name: `ACP (${path.basename(process.env.FORGE_ACP_COMMAND)})`,
        command: process.env.FORGE_ACP_COMMAND,
        args: acpArgs,
        model: process.env.FORGE_ACP_MODEL,
      });
      defaultRunnerId = "acp";
    }

    const runnerRegistryLayer = makeAgentRunnerRegistryLayer(runners, defaultRunnerId);
    const cliRunnerLayer = process.env.FORGE_AGENT_CLI
      ? makeNodeCliAgentRunnerLayer({ command: process.env.FORGE_AGENT_CLI })
      : undefined;

    const agentServiceLayer = AgentServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          forgeServiceLayer,
          actionsLayer,
          agentStoreLayer,
          runnerRegistryLayer,
          ...(cliRunnerLayer ? [cliRunnerLayer] : []),
          factoryEventStoreLayer,
        ),
      ),
    );

    const baseAppLayer = Layer.mergeAll(
      forgeServiceLayer,
      actionsLayer,
      agentServiceLayer,
      eventBusLayer,
      gitBackendLayer,
      lfsLayer,
      authLayer,
      blobLayer,
      multiTenantLayer,
      metadataLayer,
    );

    const appLayer = Layer.merge(
      baseAppLayer,
      ActionsGitEventBusSubscriptionLive.pipe(Layer.provide(baseAppLayer)),
    ).pipe(
      Layer.tap((ctx) =>
        Effect.gen(function* () {
          yield* bootstrapEnvUsers;
          yield* seedDemoData;
        }).pipe(
          Effect.provide(ctx),
          Effect.catch((err) => Console.error("Failed to bootstrap/seed local app:", err)),
        ),
      ),
    );

    const extraRoutes = Layer.mergeAll(
      ForgeUiRoutesLive,
      FactoryApiRoutesLive,
      ActionsRoutesLive.pipe(Layer.provide(actionsLayer)),
      RegistryRoutesLive.pipe(Layer.provide(Layer.merge(blobLayer, packageIndexLayer))),
      FederationRoutesLive.pipe(Layer.provide(federationStoreLayer)),
    );

    const server = yield* makeNodeForgeServerScoped(appLayer, {
      host,
      port,
      extraRoutes,
    });

    yield* Console.log("");
    yield* Console.log("Effect Forge local dev server is running (persistent on disk)!");
    yield* Console.log(`  Data dir:   ${dataDir}`);
    yield* Console.log(`  Web UI:     ${server.url}`);
    yield* Console.log(`  Demo repo:  ${server.url}/ben/effect-forge-demo`);
    yield* Console.log(`  Actions UI: ${server.url}/ben/effect-forge-demo/actions`);
    yield* Console.log(`  REST API:   ${server.url}/api/v1/version`);
    yield* Console.log(`  Git clone:  git clone ${server.url}/ben/effect-forge-demo.git`);
    yield* Console.log("");

    yield* waitForShutdownSignal;
  }),
);

await Effect.runPromise(main);
