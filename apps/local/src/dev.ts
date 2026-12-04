import * as http from "node:http";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryBlobStoreLive,
  InMemoryCollaborationStoreLive,
  InMemoryMetadataStoreLive,
  LfsServiceLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import {
  GitBackend,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { makeForgeWebHandler } from "@effect-forge/http";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);

const seedDemoData = Effect.gen(function* () {
  const forge = yield* ForgeService;
  const git = yield* GitBackend;

  const nowSec = Math.floor(Date.now() / 1000);
  const author = {
    name: "Ben Jacobson",
    email: "ben@effect-forge.local",
    timestamp: nowSec,
    timezone: "+0000",
  };

  yield* forge.createUser({
    username: "ben",
    email: "ben@effect-forge.local",
    displayName: "Ben Jacobson",
    isAdmin: true,
  });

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

const metadataLayer = InMemoryMetadataStoreLive;
const collabLayer = InMemoryCollaborationStoreLive;
const blobLayer = InMemoryBlobStoreLive;
const gitBackendLayer = PureTsGitBackendLive.pipe(
  Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
);
const authLayer = TokenAuthServiceLive.pipe(Layer.provide(metadataLayer));
const lfsLayer = LfsServiceLive.pipe(Layer.provide(blobLayer));

const forgeServiceLayer = ForgeServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      metadataLayer,
      collabLayer,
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
).pipe(
  Layer.tap((ctx) =>
    Effect.provide(seedDemoData, ctx).pipe(
      Effect.catch((err) => Effect.sync(() => console.error("Failed to seed demo data:", err))),
    ),
  ),
);

const start = async () => {
  const web = makeForgeWebHandler(appLayer, ForgeUiRoutesLive);
  await web.ready();

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${port}`}`;
      const url = new URL(req.url ?? "/", origin);
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const method = req.method ?? "GET";
      const init: RequestInit = { method, headers };
      if (method !== "GET" && method !== "HEAD" && rawBody.byteLength > 0) {
        init.body = new Uint8Array(rawBody);
      }

      const response = await web.handler(new Request(url.toString(), init));
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const out = Buffer.from(await response.arrayBuffer());
      res.end(out);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const baseUrl = `http://${host}:${port}`;
  console.log("");
  console.log("Effect Forge local dev server is running!");
  console.log(`  Web UI:     ${baseUrl}`);
  console.log(`  Demo repo:  ${baseUrl}/ben/effect-forge-demo`);
  console.log(`  REST API:   ${baseUrl}/api/v1/version`);
  console.log(`  Git clone:  git clone ${baseUrl}/ben/effect-forge-demo.git`);
  console.log("");

  const shutdown = async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await web.dispose();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
};

await start();
