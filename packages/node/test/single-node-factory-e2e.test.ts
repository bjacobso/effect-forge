import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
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
  makeD1MetadataStoreLayer,
  makeD1SecretsStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateAllD1Schemas,
} from "@effect-forge/cloudflare";
import {
  ForgeService,
  ForgeServiceLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { PureTsGitBackendLive } from "@effect-forge/git";
import { ForgeUiRoutesLive } from "@effect-forge/ui";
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

const SECRETS_KEY = "test-single-node-factory-key-2026";
const SECRET_VALUE = "super-secret-token-123";

interface FactoryInstance {
  readonly server: RunningForgeServer;
  readonly shutdown: () => Promise<void>;
}

const startFactoryServer = async (dataDir: string): Promise<FactoryInstance> => {
  const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(migrateAllD1Schemas(d1.db));

  const metadataLayer = makeD1MetadataStoreLayer(d1.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1.db);
  const commitStatusLayer = makeD1CommitStatusStoreLayer(d1.db);
  const actionsStoreLayer = makeD1ActionsStoreLayer(d1.db);
  const secretsStoreLayer = makeD1SecretsStoreLayer(d1.db, SECRETS_KEY);
  const environmentStoreLayer = makeD1EnvironmentStoreLayer(d1.db);
  const auditStoreLayer = makeD1AuditStoreLayer(d1.db);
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
  const actionsLayer = ActionsServiceLive.pipe(
    Layer.provide(Layer.merge(makeNodeShellStepRunnerLayer(), actionsStoreLayer)),
  );

  const mutableDispatcher = makeMutableGitEventDispatcher();

  const forgeLayer = ForgeServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        metadataLayer,
        collabLayer,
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
    forgeLayer,
    actionsLayer,
    gitBackendLayer,
    authLayer,
    blobLayer,
  ).pipe(
    Layer.tap((ctx) =>
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));
      }).pipe(Effect.provide(ctx)),
    ),
  );

  const extraRoutes = Layer.mergeAll(
    ForgeUiRoutesLive,
    ActionsRoutesLive.pipe(Layer.provide(actionsLayer)),
  );

  const server = await startNodeForgeServer(appLayer, { extraRoutes });

  return {
    server,
    shutdown: async () => {
      await server.close();
      d1.close();
      refs.close();
    },
  };
};

const DEPLOY_WORKFLOW_YAML = `name: Deploy Production Config
on: [push]
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - name: Validate JSON
        uses: effect/validate-json
      - name: Deploy with token
        run: echo "Deploying with $SF_API_TOKEN"
`;

describe("Single-Node Config Factory E2E (secrets, approval gates, audit log, restart survival)", () => {
  it("encrypts secrets, redacts logs, enforces approval gates, records audit log, and survives restart", async () => {
    const dataDir = await makeTempDir("ef-single-node-factory-");
    let gatedRunId = "";
    let deploymentId = "";
    let pushedSha = "";

    // --- Boot #1 ---
    const instance1 = await startFactoryServer(dataDir);
    try {
      const baseUrl = instance1.server.url;

      // 1. Health check endpoint
      const healthRes = await fetch(`${baseUrl}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { status: string; service: string };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.service).toBe("effect-forge");

      // 2. Provision repo
      const provRes = await fetch(`${baseUrl}/api/v1/repos/provision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "acme",
          name: "sf-factory",
          description: "Single-node Config Factory repo",
          files: {
            "config/account.json": JSON.stringify({ object: "Account", version: 1 }, null, 2),
            ".forge/workflows/deploy.yml": DEPLOY_WORKFLOW_YAML,
          },
        }),
      });
      expect(provRes.status).toBe(201);

      // 3. Store encrypted secret SF_API_TOKEN and confirm GET never leaks plaintext
      const putSecretRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/secrets/SF_API_TOKEN`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value: SECRET_VALUE, actor: "alice" }),
        },
      );
      expect(putSecretRes.status).toBe(200);

      const listSecretsRes = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/secrets`);
      expect(listSecretsRes.status).toBe(200);
      const secretsRaw = await listSecretsRes.text();
      expect(secretsRaw).toContain("SF_API_TOKEN");
      expect(secretsRaw).not.toContain(SECRET_VALUE);

      // 4. Create `production` environment with requireApproval: true
      const envRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/environments/production`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requireApproval: true, reviewers: ["alice"] }),
        },
      );
      expect(envRes.status).toBe(200);

      // 5. Push a commit via real git -> triggers workflow targeting `production` -> pauses in waiting_for_approval
      const workDir = await makeTempDir("ef-factory-clone-");
      await execFileAsync("git", ["clone", `${baseUrl}/acme/sf-factory.git`, workDir]);
      await execFileAsync("git", ["config", "user.name", "Agent Bot"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "agent@acme.test"], { cwd: workDir });
      await fs.writeFile(
        path.join(workDir, "config/account.json"),
        JSON.stringify({ object: "Account", version: 2 }, null, 2),
      );
      await execFileAsync("git", ["add", "config/account.json"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "Bump account config to v2"], { cwd: workDir });
      const { stdout: shaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: workDir,
      });
      pushedSha = shaOut.trim();
      await execFileAsync("git", ["push", "origin", "main"], { cwd: workDir });

      // Workflow run should be paused in waiting_for_approval
      const runsRes1 = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/actions/runs`);
      expect(runsRes1.status).toBe(200);
      const runs1 = (await runsRes1.json()) as ReadonlyArray<{
        id: string;
        sha?: string;
        status: string;
      }>;
      const gatedRun = runs1.find((r) => r.sha === pushedSha);
      expect(gatedRun).toBeDefined();
      expect(gatedRun?.status).toBe("waiting_for_approval");
      gatedRunId = gatedRun!.id;

      // Approve the gated workflow run -> runs effect + shell steps and redacts $SF_API_TOKEN
      const approveRunRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/actions/runs/${gatedRunId}/approve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ approver: "alice" }),
        },
      );
      expect(approveRunRes.status).toBe(200);
      const approvedRun = (await approveRunRes.json()) as { status: string; approvedBy?: string };
      expect(approvedRun.status).toBe("success");
      expect(approvedRun.approvedBy).toBe("alice");

      // Verify persisted logs redact the secret with *** and NEVER contain plaintext
      const logsRes1 = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/actions/runs/${gatedRunId}/logs`,
      );
      expect(logsRes1.status).toBe(200);
      const logs1 = await logsRes1.text();
      expect(logs1).toContain("Deploying with ***");
      expect(logs1).not.toContain(SECRET_VALUE);

      // 6. Trigger gated deployment to production -> pending_approval -> approve -> success
      const createDeployRes = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/deployments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environment: "production",
          ref: "main",
          commitOid: pushedSha,
          requestedBy: "agent-bot",
          actorType: "agent",
          summary: "Deploy account v2 to production",
        }),
      });
      expect(createDeployRes.status).toBe(201);
      const depCreated = (await createDeployRes.json()) as { id: string; status: string };
      expect(depCreated.status).toBe("pending_approval");
      deploymentId = depCreated.id;

      const approveDeployRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/deployments/${deploymentId}/approve`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ approver: "alice", summary: "Approved for prod" }),
        },
      );
      expect(approveDeployRes.status).toBe(200);
      const depApproved = (await approveDeployRes.json()) as {
        status: string;
        approvedBy: string | null;
      };
      expect(depApproved.status).toBe("success");
      expect(depApproved.approvedBy).toBe("alice");

      // 7. Verify immutable audit log recorded secret + deployment + approval actions
      const auditRes1 = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/audit`);
      expect(auditRes1.status).toBe(200);
      const audit1 = (await auditRes1.json()) as ReadonlyArray<{ action: string }>;
      const actions1 = audit1.map((e) => e.action);
      expect(actions1).toContain("repo.provisioned");
      expect(actions1).toContain("secret.set");
      expect(actions1).toContain("deployment.created");
      expect(actions1).toContain("deployment.approved");
    } finally {
      await instance1.shutdown();
    }

    // --- Boot #2 on the exact same on-disk SQLite dataDir ---
    const instance2 = await startFactoryServer(dataDir);
    try {
      const baseUrl = instance2.server.url;

      // 1. Encrypted secret metadata survived restart (still no plaintext)
      const secretsRes2 = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/secrets`);
      expect(secretsRes2.status).toBe(200);
      const secretsText2 = await secretsRes2.text();
      expect(secretsText2).toContain("SF_API_TOKEN");
      expect(secretsText2).not.toContain(SECRET_VALUE);

      // 2. Persisted redacted logs survived restart
      const logsRes2 = await fetch(
        `${baseUrl}/api/v1/repos/acme/sf-factory/actions/runs/${gatedRunId}/logs`,
      );
      expect(logsRes2.status).toBe(200);
      const logs2 = await logsRes2.text();
      expect(logs2).toContain("Deploying with ***");
      expect(logs2).not.toContain(SECRET_VALUE);

      // 3. Persisted deployment survived restart
      const depsRes2 = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/deployments`);
      expect(depsRes2.status).toBe(200);
      const deps2 = (await depsRes2.json()) as ReadonlyArray<{
        id: string;
        status: string;
        approvedBy: string | null;
      }>;
      const persistedDep = deps2.find((d) => d.id === deploymentId);
      expect(persistedDep).toBeDefined();
      expect(persistedDep?.status).toBe("success");
      expect(persistedDep?.approvedBy).toBe("alice");

      // 4. Persisted audit log survived restart
      const auditRes2 = await fetch(`${baseUrl}/api/v1/repos/acme/sf-factory/audit`);
      expect(auditRes2.status).toBe(200);
      const audit2 = (await auditRes2.json()) as ReadonlyArray<{ action: string }>;
      expect(audit2.length).toBeGreaterThanOrEqual(3);

      // 5. Deployments UI page returns 200 HTML with persisted data
      const uiRes = await fetch(`${baseUrl}/acme/sf-factory/deployments`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("content-type")).toContain("text/html");
      const uiHtml = await uiRes.text();
      expect(uiHtml).toContain("production");
      expect(uiHtml).toContain("SF_API_TOKEN");
      expect(uiHtml).not.toContain(SECRET_VALUE);
    } finally {
      await instance2.shutdown();
    }
  });
});
