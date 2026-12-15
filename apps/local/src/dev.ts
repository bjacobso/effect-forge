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
  DEFAULT_OPENROUTER_MODEL,
  defaultScriptedAgentRunner,
  makeAgentRunnerRegistryLayer,
  makeCloudflareAiGatewayAgentRunner,
  makeCloudflareAiGatewayLanguageModelLayer,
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
import {
  FORMA_TEMPLATES,
  FormaUiRoutesLive,
  makeFormaStepRunnerLayerFromLayer,
  provisionFormaTemplate,
} from "@effect-forge/forma";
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
    runner: "scripted",
    autoOpenChange: true,
    actor: "ben",
  });
});

const seedFormaDemoData = Effect.gen(function* () {
  const forge = yield* ForgeService;
  const git = yield* GitBackend;

  // Skip seeding if ben/forma-demo already exists on disk from a previous run
  const existing = yield* forge.getRepo("ben", "forma-demo").pipe(Effect.result);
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

  const { repo, commitOid: mainOid } = yield* provisionFormaTemplate(forge, {
    owner: "ben",
    name: "forma-demo",
    templateId: "forma-forms",
    description:
      "Forma Forms demo — typed interactive forms, Effect contracts, live preview & forma/check CI",
    defaultBranch: "main",
    author,
    commitMessage: "Initial commit: Forma Forms template with forma/check CI",
  });

  const baseFiles = FORMA_TEMPLATES["forma-forms"].files;
  const baseFormsSource = baseFiles["src/forms.lisp"] ?? "";
  const updatedFormsSource = baseFormsSource
    .replace(
      '     (field "security_ack" "I agree to the Acme Security & Acceptable Use Policy" "checkbox" true "" [] "" 0 "Required before provisioning workspace access.")',
      [
        '     (field "emergency_contact" "Emergency Contact" "text" true "Grace Hopper (+1 555-0199)" [] "" 3 "Name and phone number for urgent HR contact.")',
        '     (field "security_ack" "I agree to the Acme Security & Acceptable Use Policy" "checkbox" true "" [] "" 0 "Required before provisioning workspace access.")',
      ].join("\n"),
    )
    .replace(
      '     (field "shipping_notes" "Shipping Instructions" "textarea" false "Gate code or delivery window" [] "" 0 "Optional courier instructions.")',
      [
        '     (field "cost_center" "Cost Center" "select" true "" ["ENG-100" "DES-200" "PRD-300" "OPS-400"] "" 0 "Department billing code for hardware approval.")',
        '     (field "shipping_notes" "Shipping Instructions" "textarea" false "Gate code or delivery window" [] "" 0 "Optional courier instructions.")',
      ].join("\n"),
    );

  const formaManifest = (() => {
    try {
      const parsed = JSON.parse(baseFiles["forma.json"] ?? "{}") as Record<string, unknown>;
      parsed.name = "forma-demo";
      return `${JSON.stringify(parsed, null, 2)}\n`;
    } catch {
      return baseFiles["forma.json"] ?? "";
    }
  })();

  yield* git.createCommit(repo.id, {
    ref: "refs/heads/feat/emergency-contact-field",
    parents: [mainOid],
    author: { ...author, timestamp: nowSec + 10 },
    message: "Add emergency contact and cost center fields to Forma forms",
    files: {
      ...baseFiles,
      "forma.json": formaManifest,
      "src/forms.lisp": updatedFormsSource,
    },
  });

  yield* forge.createPullRequest("ben", "forma-demo", {
    title: "Add emergency contact & cost center fields",
    body: [
      "Adds two typed form fields to `src/forms.lisp`:",
      "- `emergency_contact` on `Employee Onboarding`",
      "- `cost_center` on `Workstation & Equipment Request`",
      "",
      "Open the **Forma Preview** panel below to inspect the live interactive form preview and semantic diff, or check the `forma/check` CI run.",
    ].join("\n"),
    authorUsername: "ben",
    headRef: "feat/emergency-contact-field",
    baseRef: "main",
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
    const archilClientLayer = process.env.ARCHIL_API_KEY
      ? makeArchilClientLayer({
          apiKey: process.env.ARCHIL_API_KEY,
          ...(process.env.ARCHIL_REGION ? { region: process.env.ARCHIL_REGION } : {}),
          ...(process.env.ARCHIL_BASE_URL ? { baseUrl: process.env.ARCHIL_BASE_URL } : {}),
        }).pipe(Layer.orDie)
      : process.env.ARCHIL_MOCK === "1"
        ? makeMockArchilClientLayer(
            process.env.ARCHIL_REGION ? { region: process.env.ARCHIL_REGION } : undefined,
          )
        : undefined;

    const baseStepRunnerLayer =
      process.env.FORGE_ACTIONS_RUNNER === "archil"
        ? makeArchilStepRunnerLayer({
            ...(process.env.ARCHIL_BASE_DISK_ID
              ? { baseDiskId: process.env.ARCHIL_BASE_DISK_ID }
              : {}),
            ...(process.env.ARCHIL_REGION ? { region: process.env.ARCHIL_REGION } : {}),
          }).pipe(Layer.provide(archilClientLayer ?? makeMockArchilClientLayer()))
        : makeNodeShellStepRunnerLayer();
    const stepRunnerLayer = makeFormaStepRunnerLayerFromLayer(baseStepRunnerLayer);

    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(stepRunnerLayer, actionsStoreLayer, webhookLayer, factoryEventStoreLayer),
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

    const openRouterModel = process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL;
    if (process.env.OPENROUTER_API_KEY) {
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

    const archilLlmLayer =
      process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AI_API_TOKEN
        ? makeCloudflareAiGatewayLanguageModelLayer({
            accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
            apiToken: process.env.CLOUDFLARE_AI_API_TOKEN,
            model: cfAiModel,
            ...(process.env.CLOUDFLARE_AI_GATEWAY_ID
              ? { gatewayId: process.env.CLOUDFLARE_AI_GATEWAY_ID }
              : {}),
            metadata: { app: "effect-forge", runtime: "node", workspace: "archil" },
          })
        : process.env.OPENROUTER_API_KEY
          ? makeOpenRouterLanguageModelLayer({
              apiKey: process.env.OPENROUTER_API_KEY,
              model: openRouterModel,
              appName: "effect-forge",
            })
          : undefined;
    const archilLlmModel =
      process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AI_API_TOKEN
        ? cfAiModel
        : process.env.OPENROUTER_API_KEY
          ? openRouterModel
          : "archil-language-model";

    if (archilClientLayer !== undefined && archilLlmLayer !== undefined) {
      runners.archil = yield* makeArchilAgentRunner({
        name: process.env.ARCHIL_API_KEY
          ? "Archil Workspace Agent"
          : "Archil Workspace Agent (Mock CoW)",
        modelName: archilLlmModel,
        ...(process.env.ARCHIL_BASE_DISK_ID ? { baseDiskId: process.env.ARCHIL_BASE_DISK_ID } : {}),
        ...(process.env.ARCHIL_REGION ? { region: process.env.ARCHIL_REGION } : {}),
      }).pipe(Effect.provide(Layer.merge(archilClientLayer, archilLlmLayer)));
      defaultRunnerId = "archil";
    } else if (archilClientLayer !== undefined) {
      runners.archil = {
        name: process.env.ARCHIL_API_KEY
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
      runners.archil = {
        name: "Archil Workspace Agent (set ARCHIL_API_KEY or ARCHIL_MOCK=1)",
        model: archilLlmModel,
        runTurn: () =>
          Effect.fail(
            new AgentRunnerError({
              message:
                "Archil agent runner is unavailable: set ARCHIL_API_KEY (or ARCHIL_MOCK=1 for local CoW mock) along with an LLM provider.",
            }),
          ),
      };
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
          yield* seedFormaDemoData;
        }).pipe(
          Effect.provide(ctx),
          Effect.catch((err) => Console.error("Failed to bootstrap/seed local app:", err)),
        ),
      ),
    );

    const extraRoutes = Layer.mergeAll(
      ForgeUiRoutesLive,
      FormaUiRoutesLive,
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
    yield* Console.log(`  Forma demo: ${server.url}/ben/forma-demo`);
    yield* Console.log(`  Forma IDE:  ${server.url}/ben/forma-demo/forma/ide`);
    yield* Console.log(`  Actions UI: ${server.url}/ben/effect-forge-demo/actions`);
    yield* Console.log(`  REST API:   ${server.url}/api/v1/version`);
    yield* Console.log(`  Git clone:  git clone ${server.url}/ben/effect-forge-demo.git`);
    yield* Console.log("");

    yield* waitForShutdownSignal;
  }),
);

await Effect.runPromise(main);
