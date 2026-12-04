import * as path from "node:path";
import {
  ActionsRoutesLive,
  ActionsServiceLive,
  InMemoryStepRunnerLive,
} from "@effect-forge/actions";
import {
  makeD1CollaborationStoreLayer,
  makeD1MetadataStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateD1CollabSchema,
  migrateD1Schema,
} from "@effect-forge/cloudflare";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryMultiTenantStoreLive,
  LfsServiceLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FederationRoutesLive } from "@effect-forge/federation";
import { GitBackend, PureTsGitBackendLive } from "@effect-forge/git";
import {
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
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

  const repo = yield* forge.createRepo({
    owner: "ben",
    name: "effect-forge-demo",
    description: "Turnkey local Effect Forge demo repository",
    defaultBranch: "main",
  });

  const mainOid = yield* forge.commitFiles("ben", "effect-forge-demo", {
    branch: "main",
    author,
    message: "Initial commit: add README and sample Effect program",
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
});

const start = async () => {
  const d1Handle = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refsHandle = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(
    Effect.all([migrateD1Schema(d1Handle.db), migrateD1CollabSchema(d1Handle.db)]),
  );

  const metadataLayer = makeD1MetadataStoreLayer(d1Handle.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1Handle.db);
  const multiTenantLayer = InMemoryMultiTenantStoreLive;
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
  const actionsLayer = ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive));

  const forgeServiceLayer = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        metadataLayer,
        collabLayer,
        multiTenantLayer,
        gitBackendLayer,
        NoopWebhookDispatcherLive,
        authLayer,
        blobLayer,
      ),
    ),
  );

  const appLayer = Layer.mergeAll(
    forgeServiceLayer,
    gitBackendLayer,
    lfsLayer,
    authLayer,
    blobLayer,
    multiTenantLayer,
  ).pipe(
    Layer.tap((ctx) =>
      Effect.provide(seedDemoData, ctx).pipe(
        Effect.catch((err) => Effect.sync(() => console.error("Failed to seed demo data:", err))),
      ),
    ),
  );

  const extraRoutes = Layer.mergeAll(
    ForgeUiRoutesLive,
    ActionsRoutesLive.pipe(Layer.provide(actionsLayer)),
    RegistryRoutesLive.pipe(Layer.provide(blobLayer)),
    FederationRoutesLive,
  );

  const server = await startNodeForgeServer(appLayer, { host, port, extraRoutes });

  console.log("");
  console.log("Effect Forge local dev server is running (persistent on disk)!");
  console.log(`  Data dir:   ${dataDir}`);
  console.log(`  Web UI:     ${server.url}`);
  console.log(`  Demo repo:  ${server.url}/ben/effect-forge-demo`);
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
