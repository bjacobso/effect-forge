import * as path from "node:path";
import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
} from "@effect-forge/actions";
import {
  makeD1ActionsStoreLayer,
  makeD1AuditStoreLayer,
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1EnvironmentStoreLayer,
  makeD1FederationStoreLayer,
  makeD1MetadataStoreLayer,
  makeD1MultiTenantStoreLayer,
  makeD1PackageIndexStoreLayer,
  makeD1SecretsStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateAllD1Schemas,
} from "@effect-forge/cloudflare";
import {
  ForgeService,
  ForgeServiceLive,
  LfsServiceLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FederationRoutesLive } from "@effect-forge/federation";
import { GitBackend, PureTsGitBackendLive } from "@effect-forge/git";
import {
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeShellStepRunnerLayer,
  makeNodeSqliteD1,
  makeNodeSqliteSqlStorage,
  startNodeForgeServer,
} from "@effect-forge/node";
import { RegistryRoutesLive } from "@effect-forge/registry";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const dataDir = path.resolve(process.env.FORGE_DATA_DIR ?? ".effect-forge");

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

  const nowSec = Math.floor(Date.now() / 1000);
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
});

const start = async () => {
  const d1Handle = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refsHandle = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(migrateAllD1Schemas(d1Handle.db));

  const metadataLayer = makeD1MetadataStoreLayer(d1Handle.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1Handle.db);
  const multiTenantLayer = makeD1MultiTenantStoreLayer(d1Handle.db);
  const commitStatusLayer = makeD1CommitStatusStoreLayer(d1Handle.db);
  const actionsStoreLayer = makeD1ActionsStoreLayer(d1Handle.db);
  const packageIndexLayer = makeD1PackageIndexStoreLayer(d1Handle.db);
  const federationStoreLayer = makeD1FederationStoreLayer(d1Handle.db);
  const secretsStoreLayer = makeD1SecretsStoreLayer(d1Handle.db, process.env.FORGE_SECRETS_KEY);
  const environmentStoreLayer = makeD1EnvironmentStoreLayer(d1Handle.db);
  const auditStoreLayer = makeD1AuditStoreLayer(d1Handle.db);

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
  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(Layer.merge(makeNodeShellStepRunnerLayer(), actionsStoreLayer)),
  );

  const mutableDispatcher = makeMutableGitEventDispatcher();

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
        mutableDispatcher.layer,
        gitBackendLayer,
        NoopWebhookDispatcherLive,
        authLayer,
        blobLayer,
      ),
    ),
  );

  const appLayer = Layer.mergeAll(
    forgeServiceLayer,
    actionsLayer,
    gitBackendLayer,
    lfsLayer,
    authLayer,
    blobLayer,
    multiTenantLayer,
  ).pipe(
    Layer.tap((ctx) =>
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));
        yield* seedDemoData;
      }).pipe(
        Effect.provide(ctx),
        Effect.catch((err) =>
          Effect.sync(() => console.error("Failed to initialize local app:", err)),
        ),
      ),
    ),
  );

  const extraRoutes = Layer.mergeAll(
    ForgeUiRoutesLive,
    ActionsRoutesLive.pipe(Layer.provide(actionsLayer)),
    RegistryRoutesLive.pipe(Layer.provide(Layer.merge(blobLayer, packageIndexLayer))),
    FederationRoutesLive.pipe(Layer.provide(federationStoreLayer)),
  );

  const server = await startNodeForgeServer(appLayer, { host, port, extraRoutes });

  console.log("");
  console.log("Effect Forge local dev server is running (persistent on disk)!");
  console.log(`  Data dir:   ${dataDir}`);
  console.log(`  Web UI:     ${server.url}`);
  console.log(`  Demo repo:  ${server.url}/ben/effect-forge-demo`);
  console.log(`  Actions UI: ${server.url}/ben/effect-forge-demo/actions`);
  console.log(`  REST API:   ${server.url}/api/v1/version`);
  console.log(`  Git clone:  git clone ${server.url}/ben/effect-forge-demo.git`);
  console.log("");

  const shutdown = async () => {
    await server.close();
    d1Handle.close();
    refsHandle.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
};

await start();
