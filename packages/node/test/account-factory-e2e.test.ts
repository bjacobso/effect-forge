import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { ActionsGitEventBusSubscriptionLive, ActionsServiceLive } from "@effect-forge/actions";
import {
  ForgeService,
  ForgeServiceLive,
  hashPassword,
  HttpWebhookDispatcherLive,
  InMemoryGitEventBusLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { PureTsGitBackendLive } from "@effect-forge/git";
import { makeForgePublicUrlLayer } from "@effect-forge/http";
import {
  makeSqlGitRefStoreLayer,
  makeSqliteActionsStoreLayer,
  makeSqliteAuditStoreLayer,
  makeSqliteCollaborationStoreLayer,
  makeSqliteCommitStatusStoreLayer,
  makeSqliteEnvironmentStoreLayer,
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

interface RecordedWebhook {
  readonly event: string;
  readonly signature: string;
  readonly rawBody: string;
}

const startLoopbackWebhookReceiver = async (): Promise<{
  readonly url: string;
  readonly deliveries: Array<RecordedWebhook>;
  readonly close: () => Promise<void>;
}> => {
  const deliveries: Array<RecordedWebhook> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    deliveries.push({
      event: String(req.headers["x-forge-event"] ?? ""),
      signature: String(req.headers["x-forge-signature"] ?? ""),
      rawBody,
    });
    res.statusCode = 200;
    res.end("ok");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/hooks/forge`,
    deliveries,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
};

const basicHeader = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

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

describe("Account Factory full E2E conformance (Git Basic auth, branch protection, shared job CI, Sudo review, loopback webhooks)", () => {
  it("runs complete PR lifecycle with real git, branch protection, actions/checkout@v4 shared job workspace, approval, merge keeping branch, and signed system webhooks", async () => {
    const dataDir = await makeTempDir("ef-account-factory-");
    const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
    const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));
    const webhookReceiver = await startLoopbackWebhookReceiver();
    const webhookSecret = "loopback-hmac-secret-2026";

    await Effect.runPromise(migrateAllSqliteSchemas(d1.db));

    const metadataLayer = makeSqliteMetadataStoreLayer(d1.db);
    const collabLayer = makeSqliteCollaborationStoreLayer(d1.db);
    const multiTenantLayer = makeSqliteMultiTenantStoreLayer(d1.db);
    const commitStatusLayer = makeSqliteCommitStatusStoreLayer(d1.db);
    const actionsStoreLayer = makeSqliteActionsStoreLayer(d1.db);
    const secretsStoreLayer = makeSqliteSecretsStoreLayer(d1.db);
    const environmentStoreLayer = makeSqliteEnvironmentStoreLayer(d1.db);
    const auditStoreLayer = makeSqliteAuditStoreLayer(d1.db);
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
    const webhookLayer = HttpWebhookDispatcherLive.pipe(Layer.provide(metadataLayer));
    const eventBusLayer = InMemoryGitEventBusLive;
    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(makeNodeShellStepRunnerLayer(), actionsStoreLayer, webhookLayer),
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
          eventBusLayer,
          gitBackendLayer,
          webhookLayer,
          authLayer,
          blobLayer,
        ),
      ),
    );

    const baseAppLayer = Layer.mergeAll(
      forgeLayer,
      actionsLayer,
      eventBusLayer,
      gitBackendLayer,
      authLayer,
      blobLayer,
      multiTenantLayer,
      makeForgePublicUrlLayer("https://forge.example.test"),
    );

    const appLayer = Layer.merge(
      baseAppLayer,
      ActionsGitEventBusSubscriptionLive.pipe(Layer.provide(baseAppLayer)),
    ).pipe(
      Layer.tap((ctx) =>
        Effect.gen(function* () {
          const forge = yield* ForgeService;
          const adminHash = yield* hashPassword("admin-pass-123");
          const botHash = yield* hashPassword("bot-pass-456");
          const revHash = yield* hashPassword("rev-pass-789");

          yield* forge.createUser({
            username: "admin",
            email: "admin@example.test",
            displayName: "Admin",
            isAdmin: true,
            passwordHash: adminHash,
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
            passwordHash: revHash,
          });
        }).pipe(Effect.provide(ctx)),
      ),
    );

    const server = await startNodeForgeServer(appLayer, { useFactoryApi: true });

    try {
      const baseUrl = server.url;

      // 1. Mint admin token via Basic auth
      const tokenRes = await fetch(`${baseUrl}/api/v1/users/admin/tokens`, {
        method: "POST",
        headers: {
          authorization: basicHeader("admin", "admin-pass-123"),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "factory-admin", scopes: ["all"] }),
      });
      expect(tokenRes.status).toBe(201);
      const { sha1: adminToken } = (await tokenRes.json()) as { sha1: string };
      expect(adminToken.length).toBeGreaterThan(10);

      const adminHeaders = {
        authorization: `token ${adminToken}`,
        "content-type": "application/json",
      };

      // 2. Register loopback system webhook
      const hookRes = await fetch(`${baseUrl}/api/v1/admin/hooks`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          type: "forge",
          active: true,
          events: [
            "push",
            "pull_request",
            "pull_request_review_approved",
            "action_run_success",
            "action_run_failure",
          ],
          config: {
            url: webhookReceiver.url,
            content_type: "json",
            secret: webhookSecret,
            is_system_webhook: "true",
          },
        }),
      });
      expect(hookRes.status).toBe(201);

      // 3. Create private repo and add bot + reviewer collaborators
      const repoRes = await fetch(`${baseUrl}/api/v1/user/repos`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "acme-account",
          description: "Account config repository",
          auto_init: true,
          default_branch: "main",
          private: true,
        }),
      });
      expect(repoRes.status).toBe(201);

      for (const login of ["bot", "reviewer"]) {
        const collabRes = await fetch(
          `${baseUrl}/api/v1/repos/admin/acme-account/collaborators/${login}`,
          {
            method: "PUT",
            headers: adminHeaders,
            body: JSON.stringify({ permission: "write" }),
          },
        );
        expect(collabRes.status).toBe(204);
      }

      // 4. Commit CI workflow to unprotected main before enabling branch protection
      const commitCiRes = await fetch(`${baseUrl}/api/v1/repos/admin/acme-account/contents`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          branch: "main",
          message: "Add CI workflow",
          files: [
            {
              operation: "create",
              path: ".forge/workflows/ci.yml",
              content: Buffer.from(CI_WORKFLOW_YAML, "utf8").toString("base64"),
            },
          ],
        }),
      });
      expect(commitCiRes.status).toBe(201);

      // 5. Enable strict branch protection on `main`
      const protRes = await fetch(`${baseUrl}/api/v1/repos/admin/acme-account/branch_protections`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          rule_name: "main",
          enable_push: false,
          enable_status_check: true,
          status_check_contexts: ["ci / *"],
          required_approvals: 1,
          block_on_rejected_reviews: true,
          dismiss_stale_approvals: true,
          enable_merge_whitelist: true,
          merge_whitelist_usernames: ["reviewer"],
        }),
      });
      expect(protRes.status).toBe(201);

      // 6. Real `git clone` with Basic auth header against `.git` URL
      const workDir = await makeTempDir("ef-af-clone-");
      const botAuthExtra = `Authorization: ${basicHeader("bot", "bot-pass-456")}`;
      const remoteUrl = `${baseUrl}/admin/acme-account.git`;

      await execFileAsync("git", [
        "-c",
        `http.extraHeader=${botAuthExtra}`,
        "clone",
        remoteUrl,
        workDir,
      ]);
      await execFileAsync("git", ["config", "user.name", "Agent Bot"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "bot@example.test"], { cwd: workDir });

      // 7. Direct push to protected `main` must be rejected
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

      // 8. Push to feature branch succeeds
      await execFileAsync("git", ["checkout", "-b", "feat/account-update"], { cwd: workDir });
      await execFileAsync(
        "git",
        ["-c", `http.extraHeader=${botAuthExtra}`, "push", "origin", "feat/account-update"],
        { cwd: workDir },
      );

      // 9. Open PR as `bot` (via Sudo) -> triggers `.forge/workflows/ci.yml` with actions/checkout@v4 + shared job workspace
      const prRes = await fetch(`${baseUrl}/api/v1/repos/admin/acme-account/pulls`, {
        method: "POST",
        headers: { ...adminHeaders, sudo: "bot" },
        body: JSON.stringify({
          head: "feat/account-update",
          base: "main",
          title: "Configure acme account",
          body: "Adds account.json",
        }),
      });
      expect(prRes.status).toBe(201);
      const pr = (await prRes.json()) as { number: number; head: { ref: string; sha: string } };
      expect(pr.head.ref).toBe("feat/account-update");
      expect(pr.head.sha).toBe(featureSha);

      // 10. Combined commit status should be `success` with context `ci / validate (pull_request)`
      const statusRes = await fetch(
        `${baseUrl}/api/v1/repos/admin/acme-account/commits/${featureSha}/status`,
        { headers: adminHeaders },
      );
      expect(statusRes.status).toBe(200);
      const combined = (await statusRes.json()) as {
        state: string;
        statuses: ReadonlyArray<{ context?: string; status: string; target_url: string }>;
      };
      expect(combined.state).toBe("success");
      expect(combined.statuses.some((s) => s.status === "success")).toBe(true);

      // Verify actions runs & per-job logs
      const runsRes = await fetch(
        `${baseUrl}/api/v1/repos/admin/acme-account/actions/runs?head_sha=${featureSha}`,
        { headers: adminHeaders },
      );
      expect(runsRes.status).toBe(200);
      const { workflow_runs: runs } = (await runsRes.json()) as {
        workflow_runs: ReadonlyArray<{ id: string; workflow_id: string }>;
      };
      expect(runs.length).toBeGreaterThanOrEqual(1);
      expect(runs[0]?.workflow_id).toBe("ci.yml");

      // 11. Approve PR as `reviewer` via Sudo and merge keeping head branch
      const reviewRes = await fetch(
        `${baseUrl}/api/v1/repos/admin/acme-account/pulls/${pr.number}/reviews`,
        {
          method: "POST",
          headers: { ...adminHeaders, sudo: "reviewer" },
          body: JSON.stringify({ event: "APPROVED", body: "Verified account config" }),
        },
      );
      expect(reviewRes.status).toBe(201);

      const mergeRes = await fetch(
        `${baseUrl}/api/v1/repos/admin/acme-account/pulls/${pr.number}/merge`,
        {
          method: "POST",
          headers: { ...adminHeaders, sudo: "reviewer" },
          body: JSON.stringify({ Do: "merge" }),
        },
      );
      expect(mergeRes.status).toBe(200);

      // Verify head branch is kept intact after merge
      const headRefRes = await fetch(
        `${baseUrl}/api/v1/repos/admin/acme-account/git/commits/feat/account-update`,
        { headers: adminHeaders },
      );
      expect(headRefRes.status).toBe(200);
      const headRefJson = (await headRefRes.json()) as { sha: string };
      expect(headRefJson.sha).toBe(featureSha);

      // 12. Verify loopback system webhook deliveries with valid HMAC-SHA256 signature
      expect(webhookReceiver.deliveries.length).toBeGreaterThan(0);
      for (const delivery of webhookReceiver.deliveries) {
        expect(delivery.event.length).toBeGreaterThan(0);
        const expectedSig = crypto
          .createHmac("sha256", webhookSecret)
          .update(delivery.rawBody)
          .digest("hex");
        expect(delivery.signature).toBe(expectedSig);
      }
      expect(webhookReceiver.deliveries.some((d) => d.event === "action_run_success")).toBe(true);
    } finally {
      await server.close();
      await webhookReceiver.close();
      d1.close();
      refs.close();
    }
  });
});
