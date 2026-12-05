import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { ActionsGitEventBusSubscriptionLive, ActionsServiceLive } from "@effect-forge/actions";
import {
  ForgeService,
  ForgeServiceLive,
  hashPassword,
  InMemoryGitEventBusLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FactoryApiRoutesLive } from "@effect-forge/factory-api";
import { PureTsGitBackendLive } from "@effect-forge/git";
import {
  makeSqlGitRefStoreLayer,
  makeSqliteActionsStoreLayer,
  makeSqliteAuditStoreLayer,
  makeSqliteCollaborationStoreLayer,
  makeSqliteCommitStatusStoreLayer,
  makeSqliteEnvironmentStoreLayer,
  makeSqliteFactoryEventStoreLayer,
  makeSqliteMetadataStoreLayer,
  makeSqliteMultiTenantStoreLayer,
  makeSqliteSecretsStoreLayer,
  migrateAllSqliteSchemas,
} from "@effect-forge/sqlite";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeShellStepRunnerLayer,
  makeNodeSqliteD1,
  makeNodeSqliteSqlStorage,
  type RunningForgeServer,
  startNodeForgeServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: Array<string> = [];

const makeTempDir = async (prefix: string) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const basicHeader = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

const parseSseEvents = (
  body: string,
): ReadonlyArray<{ readonly id: number; readonly event: string; readonly data: unknown }> => {
  const results: Array<{ readonly id: number; readonly event: string; readonly data: unknown }> =
    [];
  for (const block of body.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let id = 0;
    let event = "";
    let data = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("id: ")) id = Number.parseInt(line.slice(4).trim(), 10);
      else if (line.startsWith("event: ")) event = line.slice(7).trim();
      else if (line.startsWith("data: ")) data = line.slice(6).trim();
    }
    if (id > 0 && data) {
      results.push({ id, event, data: JSON.parse(data) });
    }
  }
  return results;
};

const CI_WORKFLOW_YAML = `name: ci
on: [pull_request]
jobs:
  validate:
    runs-on: host
    steps:
      - uses: actions/checkout@v4
      - name: Validate account.json and produce build artifact
        run: |
          node -e "JSON.parse(require('fs').readFileSync('account.json', 'utf8'))"
          echo "built-ok" > .build-marker.txt
      - name: Verify shared job workspace artifact
        run: |
          test -d .git
          grep -q "built-ok" .build-marker.txt
`;

interface FactoryServerBoot {
  readonly server: RunningForgeServer;
  readonly serviceToken: string;
  readonly botToken: string;
  readonly shutdown: () => Promise<void>;
}

const bootFactoryServer = async (
  dataDir: string,
  options?: { readonly bootstrapUsers?: boolean },
): Promise<FactoryServerBoot> => {
  const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(migrateAllSqliteSchemas(d1.db));

  const metadataLayer = makeSqliteMetadataStoreLayer(d1.db);
  const collabLayer = makeSqliteCollaborationStoreLayer(d1.db);
  const multiTenantLayer = makeSqliteMultiTenantStoreLayer(d1.db);
  const commitStatusLayer = makeSqliteCommitStatusStoreLayer(d1.db);
  const actionsStoreLayer = makeSqliteActionsStoreLayer(d1.db);
  const secretsStoreLayer = makeSqliteSecretsStoreLayer(d1.db);
  const environmentStoreLayer = makeSqliteEnvironmentStoreLayer(d1.db);
  const auditStoreLayer = makeSqliteAuditStoreLayer(d1.db);
  const factoryEventStoreLayer = makeSqliteFactoryEventStoreLayer(d1.db);
  const blobLayer = makeNodeFsBlobStoreLayer(path.join(dataDir, "blobs"));
  const gitBackendLayer = PureTsGitBackendLive.pipe(
    Layer.provide(
      Layer.merge(
        makeNodeFsGitObjectStoreLayer(path.join(dataDir, "objects")),
        makeSqlGitRefStoreLayer(refs.storage),
      ),
    ),
  );
  const authLayer = TokenAuthServiceLive.pipe(Layer.provide(metadataLayer));
  const eventBusLayer = InMemoryGitEventBusLive;
  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(makeNodeShellStepRunnerLayer(), actionsStoreLayer, factoryEventStoreLayer),
    ),
  );

  const forgeLayer = ForgeServiceLive.pipe(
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
        NoopWebhookDispatcherLive,
        authLayer,
        blobLayer,
      ),
    ),
  );

  let serviceToken = "";
  let botToken = "";

  const baseAppLayer = Layer.mergeAll(
    forgeLayer,
    actionsLayer,
    eventBusLayer,
    gitBackendLayer,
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
      options?.bootstrapUsers
        ? Effect.gen(function* () {
            const forge = yield* ForgeService;
            const botHash = yield* hashPassword("bot-pass-456");

            yield* forge.createUser({
              username: "service",
              email: "service@example.test",
              displayName: "Factory Service",
              isAdmin: true,
            });
            yield* forge.createUser({
              username: "bot",
              email: "bot@example.test",
              displayName: "Agent Bot",
              isAdmin: false,
              passwordHash: botHash,
            });
            yield* forge.createUser({
              username: "reviewer",
              email: "reviewer@example.test",
              displayName: "Reviewer",
              isAdmin: false,
            });

            const svcTok = yield* forge.createServiceToken("service", "factory-service", ["all"]);
            const bTok = yield* forge.createAccessToken("bot", "bot-git", ["all"]);
            serviceToken = svcTok.token;
            botToken = bTok.token;
          }).pipe(Effect.provide(ctx))
        : Effect.void,
    ),
  );

  const server = await startNodeForgeServer(appLayer, { extraRoutes: FactoryApiRoutesLive });

  return {
    server,
    serviceToken,
    botToken,
    shutdown: async () => {
      await server.close();
      d1.close();
      refs.close();
    },
  };
};

describe("Account Factory /api/factory/v1 E2E (atomic repo, git push, shared host runner, gate, SSE resume across restart)", () => {
  it("runs complete lifecycle on /api/factory/v1 and resumes SSE events across SQLite restart", async () => {
    const dataDir = await makeTempDir("ef-factory-v1-e2e-");
    let serviceToken = "";
    let lastSeqBeforeRestart = 0;

    // --- Boot #1 ---
    const boot1 = await bootFactoryServer(dataDir, { bootstrapUsers: true });
    serviceToken = boot1.serviceToken;

    try {
      const baseUrl = boot1.server.url;
      const serviceHeaders = {
        authorization: `Bearer ${serviceToken}`,
        "content-type": "application/json",
      };

      // 1. Atomic repo create with initialCommit, roles, and MergePolicy
      const createRes = await fetch(`${baseUrl}/api/factory/v1/repos`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({
          owner: "service",
          name: "acme-account",
          description: "Account config repository",
          private: true,
          initialCommit: {
            message: "Initial repo setup with CI workflow",
            files: {
              ".forge/workflows/ci.yml": CI_WORKFLOW_YAML,
              "README.md": "# acme-account\n",
            },
          },
          roles: {
            bot: "writer",
            reviewer: "writer",
          },
          policy: {
            branch: "main",
            directPush: "nobody",
            requiredChecks: ["ci/*"],
            requiredApprovals: 1,
            changesRequestedBlocks: true,
            approvalsResetOnPush: true,
            mergers: ["reviewer"],
          },
        }),
      });
      expect(createRes.status).toBe(201);

      // 2. Real `git clone` with Basic auth using bot token against `.git` URL
      const workDir = await makeTempDir("ef-fv1-clone-");
      const botAuthExtra = `Authorization: ${basicHeader("bot", boot1.botToken)}`;
      const remoteUrl = `${baseUrl}/service/acme-account.git`;

      await execFileAsync("git", [
        "-c",
        `http.extraHeader=${botAuthExtra}`,
        "clone",
        remoteUrl,
        workDir,
      ]);
      await execFileAsync("git", ["config", "user.name", "Agent Bot"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "bot@example.test"], { cwd: workDir });

      // 3. Direct push to protected `main` must be rejected
      await fs.writeFile(
        path.join(workDir, "account.json"),
        JSON.stringify({ account: "acme", tier: "enterprise" }, null, 2),
      );
      await execFileAsync("git", ["add", "account.json"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "Add account.json"], { cwd: workDir });
      const { stdout: headShaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: workDir,
      });
      const featureSha = headShaOut.trim();

      let directPushFailed = false;
      try {
        await execFileAsync(
          "git",
          ["-c", `http.extraHeader=${botAuthExtra}`, "push", "origin", "main"],
          { cwd: workDir },
        );
      } catch {
        directPushFailed = true;
      }
      expect(directPushFailed).toBe(true);

      // 4. Push to feature branch succeeds
      await execFileAsync("git", ["checkout", "-b", "feat/account-update"], { cwd: workDir });
      await execFileAsync(
        "git",
        ["-c", `http.extraHeader=${botAuthExtra}`, "push", "origin", "feat/account-update"],
        { cwd: workDir },
      );

      // 5. Open change via POST /api/factory/v1/repos/service/acme-account/changes (delegated as bot)
      const changeRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/changes`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "bot" },
          body: JSON.stringify({
            head: "feat/account-update",
            base: "main",
            title: "Configure acme account",
            body: "Adds account.json",
          }),
        },
      );
      expect(changeRes.status).toBe(201);
      const opened = (await changeRes.json()) as {
        number: number;
        head: { branch: string; sha: string };
      };
      expect(opened.number).toBe(1);
      expect(opened.head.branch).toContain("feat/account-update");
      expect(opened.head.sha).toBe(featureSha);

      // 6. Single-call GET /changes/1 returns commits, checks (ci/validate), reviews, and gate
      const detailRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/changes/1`,
        {
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
        },
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        commits: ReadonlyArray<{ oid: string }>;
        checks: ReadonlyArray<{ name: string; conclusion: string | null }>;
        reviews: ReadonlyArray<unknown>;
        gate: {
          canMerge: boolean;
          canReview: boolean;
          blockers: ReadonlyArray<{ _tag: string }>;
        };
      };
      expect(detail.commits.some((c) => c.oid === featureSha)).toBe(true);
      expect(
        detail.checks.some((c) => c.name === "ci/validate" && c.conclusion === "success"),
      ).toBe(true);
      expect(detail.gate.canMerge).toBe(false);
      expect(detail.gate.canReview).toBe(true);
      expect(detail.gate.blockers.some((b) => b._tag === "NeedsApproval")).toBe(true);

      // 7. Approve change as `reviewer` via X-Forge-On-Behalf-Of
      const reviewRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/changes/1/reviews`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
          body: JSON.stringify({ verdict: "approve", body: "Verified account config" }),
        },
      );
      expect(reviewRes.status).toBe(201);

      // 8. Merge change as `reviewer` -> succeeds and keeps head branch intact
      const mergeRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/changes/1/merge`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
          body: JSON.stringify({}),
        },
      );
      expect(mergeRes.status).toBe(200);

      const branchRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/branches/${encodeURIComponent("feat/account-update")}`,
        { headers: serviceHeaders },
      );
      expect(branchRes.status).toBe(200);
      const branchJson = (await branchRes.json()) as { sha: string };
      expect(branchJson.sha).toBe(featureSha);

      // 9. Read SSE events before restart and capture last sequence ID
      const eventsRes1 = await fetch(`${baseUrl}/api/factory/v1/events`, {
        headers: serviceHeaders,
      });
      expect(eventsRes1.status).toBe(200);
      const sse1 = parseSseEvents(await eventsRes1.text());
      expect(sse1.length).toBeGreaterThanOrEqual(4);
      expect(sse1.some((e) => e.event === "repo.created")).toBe(true);
      expect(sse1.some((e) => e.event === "checks.updated")).toBe(true);
      expect(sse1.some((e) => e.event === "change.updated")).toBe(true);
      lastSeqBeforeRestart = sse1[sse1.length - 1]!.id;
    } finally {
      await boot1.shutdown();
    }

    // --- Boot #2 on the exact same SQLite dir -> verify Last-Event-ID SSE resume across restart ---
    const boot2 = await bootFactoryServer(dataDir, { bootstrapUsers: false });
    try {
      const baseUrl = boot2.server.url;
      const serviceHeaders = {
        authorization: `Bearer ${serviceToken}`,
        "content-type": "application/json",
      };

      // Emit a post-restart event (comment on change #1)
      const commentRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/acme-account/changes/1/comments`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
          body: JSON.stringify({ body: "Post-restart verification comment" }),
        },
      );
      expect(commentRes.status).toBe(201);

      // Resume SSE stream with Last-Event-ID from before restart
      const eventsRes2 = await fetch(`${baseUrl}/api/factory/v1/events`, {
        headers: {
          ...serviceHeaders,
          "last-event-id": String(lastSeqBeforeRestart),
        },
      });
      expect(eventsRes2.status).toBe(200);
      const sse2 = parseSseEvents(await eventsRes2.text());
      expect(sse2).toHaveLength(1);
      expect(sse2[0]!.id).toBeGreaterThan(lastSeqBeforeRestart);
      expect(sse2[0]!.event).toBe("change.updated");
    } finally {
      await boot2.shutdown();
    }
  });
});
