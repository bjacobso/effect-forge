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
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1MetadataStoreLayer,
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

interface CodingFactoryInstance {
  readonly server: RunningForgeServer;
  readonly shutdown: () => Promise<void>;
}

const startCodingFactoryServer = async (dataDir: string): Promise<CodingFactoryInstance> => {
  const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(migrateAllD1Schemas(d1.db));

  const metadataLayer = makeD1MetadataStoreLayer(d1.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1.db);
  const commitStatusLayer = makeD1CommitStatusStoreLayer(d1.db);
  const actionsStoreLayer = makeD1ActionsStoreLayer(d1.db);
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

interface RunSummary {
  readonly id: string;
  readonly workflowName: string;
  readonly status: string;
  readonly sha?: string;
  readonly jobs: ReadonlyArray<{
    readonly status: string;
    readonly steps: ReadonlyArray<{
      readonly name: string;
      readonly status: string;
      readonly exitCode?: number;
    }>;
  }>;
}

interface CommitStatusResponse {
  readonly context: string;
  readonly state: string;
  readonly targetUrl: string | null;
}

const VALIDATE_WORKFLOW_YAML = `name: Validate Salesforce Config
on: [push]
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - name: Validate JSON
        uses: effect/validate-json
      - name: Verify account config exists
        run: test -f config/account.json && echo "shell-check-ok $FORGE_REPO"
`;

describe("Coding Factory end-to-end persistence & shell/effect workflow loop", () => {
  it("provisions repo, auto-runs effect + shell steps on git push, and survives full restart", async () => {
    const dataDir = await makeTempDir("ef-coding-factory-");
    let pushedSha = "";
    let pushedRunId = "";

    // --- Boot #1 ---
    const instance1 = await startCodingFactoryServer(dataDir);
    try {
      const baseUrl = instance1.server.url;

      // 1. Provision customer repo in a single API call
      const provisionRes = await fetch(`${baseUrl}/api/v1/repos/provision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: "acme",
          name: "salesforce-config",
          description: "Salesforce metadata config",
          files: {
            "config/account.json": JSON.stringify({ object: "Account", active: true }, null, 2),
            ".forge/workflows/validate.yml": VALIDATE_WORKFLOW_YAML,
          },
        }),
      });
      expect(provisionRes.status).toBe(201);
      const provisioned = (await provisionRes.json()) as {
        repo: { name: string };
        commitOid: string;
      };
      expect(provisioned.repo.name).toBe("salesforce-config");

      // Provisioning should have auto-triggered the workflow
      const provStatusRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/salesforce-config/commits/${provisioned.commitOid}/statuses`,
      );
      expect(provStatusRes.status).toBe(200);
      const provStatuses = (await provStatusRes.json()) as ReadonlyArray<CommitStatusResponse>;
      expect(provStatuses.some((s) => s.state === "success")).toBe(true);

      // 2. Real git clone -> add valid config/lead.json -> git commit -> git push
      const workDir = await makeTempDir("ef-cf-clone-");
      const remoteUrl = `${baseUrl}/acme/salesforce-config.git`;
      await execFileAsync("git", ["clone", remoteUrl, workDir]);
      await execFileAsync("git", ["config", "user.name", "Acme Bot"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "bot@acme.test"], { cwd: workDir });

      await fs.writeFile(
        path.join(workDir, "config/lead.json"),
        JSON.stringify({ object: "Lead", scoring: "enabled" }, null, 2),
      );
      await execFileAsync("git", ["add", "config/lead.json"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "Add lead config"], { cwd: workDir });
      const { stdout: revOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: workDir,
      });
      pushedSha = revOut.trim();

      await execFileAsync("git", ["push", "origin", "main"], { cwd: workDir });

      // 3. Verify workflow auto-triggered on push & both steps succeeded
      const runsRes = await fetch(`${baseUrl}/api/v1/repos/acme/salesforce-config/actions/runs`);
      expect(runsRes.status).toBe(200);
      const runs = (await runsRes.json()) as ReadonlyArray<RunSummary>;
      expect(runs.length).toBeGreaterThanOrEqual(2);

      const pushRun = runs.find((r) => r.sha === pushedSha);
      expect(pushRun).toBeDefined();
      expect(pushRun?.status).toBe("success");
      const steps = pushRun?.jobs[0]?.steps ?? [];
      expect(steps).toHaveLength(2);
      expect(steps[0]?.status).toBe("success");
      expect(steps[0]?.exitCode).toBe(0);
      expect(steps[1]?.status).toBe("success");
      expect(steps[1]?.exitCode).toBe(0);
      pushedRunId = pushRun!.id;

      // Verify commit status on pushed commit
      const statusRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/salesforce-config/commits/${pushedSha}/statuses`,
      );
      expect(statusRes.status).toBe(200);
      const statuses = (await statusRes.json()) as ReadonlyArray<CommitStatusResponse>;
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.state).toBe("success");
      expect(statuses[0]?.targetUrl).toBe(`/acme/salesforce-config/actions/runs/${pushedRunId}`);

      // Verify Actions UI returns 200 HTML
      const uiRes = await fetch(`${baseUrl}/acme/salesforce-config/actions`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("content-type")).toContain("text/html");
      const uiHtml = await uiRes.text();
      expect(uiHtml).toContain("Validate Salesforce Config");
    } finally {
      await instance1.shutdown();
    }

    // --- Boot #2 on the exact same on-disk dataDir ---
    const instance2 = await startCodingFactoryServer(dataDir);
    try {
      const baseUrl = instance2.server.url;

      // 1. Persisted runs survived restart
      const runsRes = await fetch(`${baseUrl}/api/v1/repos/acme/salesforce-config/actions/runs`);
      expect(runsRes.status).toBe(200);
      const runs = (await runsRes.json()) as ReadonlyArray<RunSummary>;
      const persistedRun = runs.find((r) => r.id === pushedRunId);
      expect(persistedRun).toBeDefined();
      expect(persistedRun?.status).toBe("success");
      expect(persistedRun?.sha).toBe(pushedSha);

      // 2. Persisted step logs survived restart (both effect/validate-json and shell output)
      const logsRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/salesforce-config/actions/runs/${pushedRunId}/logs`,
      );
      expect(logsRes.status).toBe(200);
      const logsText = await logsRes.text();
      expect(logsText).toContain("Validated 2 JSON file(s) successfully");
      expect(logsText).toContain("shell-check-ok acme/salesforce-config");

      // 3. Persisted commit statuses survived restart
      const statusRes = await fetch(
        `${baseUrl}/api/v1/repos/acme/salesforce-config/commits/${pushedSha}/statuses`,
      );
      expect(statusRes.status).toBe(200);
      const statuses = (await statusRes.json()) as ReadonlyArray<CommitStatusResponse>;
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.state).toBe("success");

      // 4. Actions run detail UI renders persisted run after restart
      const runUiRes = await fetch(`${baseUrl}/acme/salesforce-config/actions/runs/${pushedRunId}`);
      expect(runUiRes.status).toBe(200);
      expect(await runUiRes.text()).toContain("shell-check-ok acme/salesforce-config");
    } finally {
      await instance2.shutdown();
    }
  });
});
