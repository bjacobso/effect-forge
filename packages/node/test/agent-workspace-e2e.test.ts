import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ActionsGitEventBusSubscriptionLive, ActionsServiceLive } from "@effect-forge/actions";
import { AgentServiceLive } from "@effect-forge/agents";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryGitEventBusLive,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import { FactoryApiRoutesLive } from "@effect-forge/factory-api";
import { PureTsGitBackendLive } from "@effect-forge/git";
import {
  makeSqlGitRefStoreLayer,
  makeSqliteActionsStoreLayer,
  makeSqliteAgentStoreLayer,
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
import { ForgeUiRoutesLive } from "@effect-forge/ui";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeNodeCliAgentRunnerLayer,
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeShellStepRunnerLayer,
  makeNodeSqliteD1,
  makeNodeSqliteSqlStorage,
  type RunningForgeServer,
  startNodeForgeServer,
} from "../src/index.js";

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

const CI_WORKFLOW_YAML = `name: ci
on: [push, pull_request]
jobs:
  validate:
    runs-on: host
    steps:
      - name: Validate JSON
        uses: effect/validate-json
      - name: Verify agent config file
        run: test -f config/agent-turn.json
`;

// Deterministic local CLI agent script invoked by makeNodeCliAgentRunnerLayer
const CLI_AGENT_SCRIPT = `
mkdir -p config
node -e '
const fs = require("fs");
const prompt = process.env.FORGE_PROMPT || "";
let count = 1;
try { count = JSON.parse(fs.readFileSync("config/agent-turn.json", "utf8")).turn + 1; } catch {}
fs.writeFileSync("config/agent-turn.json", JSON.stringify({ turn: count, prompt, branch: process.env.FORGE_BRANCH }, null, 2) + "\\n");
console.log("CLI agent completed turn " + count + " for " + process.env.FORGE_REPO);
'
`;

interface AgentServerBoot {
  readonly server: RunningForgeServer;
  readonly serviceToken: string;
  readonly shutdown: () => Promise<void>;
}

const bootAgentWorkspaceServer = async (
  dataDir: string,
  options?: { readonly bootstrapUsers?: boolean },
): Promise<AgentServerBoot> => {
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
  const agentStoreLayer = makeSqliteAgentStoreLayer(d1.db);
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

  const agentRunnerLayer = makeNodeCliAgentRunnerLayer({
    command: "sh",
    args: ["-c", CLI_AGENT_SCRIPT],
    name: "node-cli:test-agent",
    model: "local-cli-v1",
  });

  const agentServiceLayer = AgentServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        forgeLayer,
        actionsLayer,
        agentStoreLayer,
        agentRunnerLayer,
        factoryEventStoreLayer,
      ),
    ),
  );

  let serviceToken = "";

  const baseAppLayer = Layer.mergeAll(
    forgeLayer,
    actionsLayer,
    agentServiceLayer,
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
            });
            yield* forge.createUser({
              username: "reviewer",
              email: "reviewer@example.test",
              displayName: "Reviewer",
              isAdmin: false,
            });
            const tok = yield* forge.createServiceToken("service", "agent-e2e", ["all"]);
            serviceToken = tok.token;
          }).pipe(Effect.provide(ctx))
        : Effect.void,
    ),
  );

  const extraRoutes = Layer.mergeAll(ForgeUiRoutesLive, FactoryApiRoutesLive);
  const server = await startNodeForgeServer(appLayer, { extraRoutes });

  return {
    server,
    serviceToken,
    shutdown: async () => {
      await server.close();
      d1.close();
      refs.close();
    },
  };
};

describe("Coding Agent Workspace E2E (NodeCliAgentRunner, Actions, Change, SQLite restart, UI)", () => {
  it("runs full multi-turn agent session, triggers CI, merges change, and survives SQLite restart", async () => {
    const dataDir = await makeTempDir("ef-agent-workspace-e2e-");
    let serviceToken = "";
    let sessionId = "";
    let sessionBranch = "";
    let changeNumber = 0;

    // --- Boot #1 ---
    const boot1 = await bootAgentWorkspaceServer(dataDir, { bootstrapUsers: true });
    serviceToken = boot1.serviceToken;

    try {
      const baseUrl = boot1.server.url;
      const serviceHeaders = {
        authorization: `Bearer ${serviceToken}`,
        "content-type": "application/json",
      };

      // 1. Atomic repo creation with CI workflow and MergePolicy
      const repoRes = await fetch(`${baseUrl}/api/factory/v1/repos`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({
          owner: "service",
          name: "agent-demo",
          description: "Agent workspace E2E repo",
          initialCommit: {
            message: "Initial repo setup",
            files: {
              "README.md": "# agent-demo\n",
              ".forge/workflows/ci.yml": CI_WORKFLOW_YAML,
            },
          },
          roles: { bot: "writer", reviewer: "writer" },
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
      expect(repoRes.status).toBe(201);

      // 2. Start Agent session (delegated as bot, autoOpenChange: true)
      const startRes = await fetch(`${baseUrl}/api/factory/v1/repos/service/agent-demo/agents`, {
        method: "POST",
        headers: { ...serviceHeaders, "x-forge-on-behalf-of": "bot" },
        body: JSON.stringify({
          title: "Generate account config",
          prompt: "Create config/agent-turn.json for turn 1",
          baseBranch: "main",
          autoOpenChange: true,
        }),
      });
      expect(startRes.status).toBe(201);
      const started = (await startRes.json()) as {
        session: {
          id: string;
          branch: string;
          status: string;
          headSha: string | null;
          changeNumber: number | null;
        };
        events: ReadonlyArray<{ type: string }>;
      };
      sessionId = started.session.id;
      sessionBranch = started.session.branch;
      changeNumber = started.session.changeNumber ?? 0;

      expect(sessionBranch.startsWith("agent/")).toBe(true);
      expect(started.session.status).toBe("completed");
      expect(started.session.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(changeNumber).toBe(1);
      expect(started.events.some((e) => e.type === "commit_created")).toBe(true);
      expect(started.events.some((e) => e.type === "change_opened")).toBe(true);

      // 3. Multi-turn follow-up message on the SAME branch
      const turn2Res = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/agent-demo/agents/${sessionId}/messages`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "bot" },
          body: JSON.stringify({
            prompt: "Update config/agent-turn.json for turn 2",
          }),
        },
      );
      expect(turn2Res.status).toBe(200);
      const turn2 = (await turn2Res.json()) as {
        session: { headSha: string | null };
      };
      expect(turn2.session.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(turn2.session.headSha).not.toBe(started.session.headSha);

      // 4. Full workspace GET returns session, events, commits, CI checks, diff, and gate
      const workspaceRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/agent-demo/agents/${sessionId}`,
        {
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
        },
      );
      expect(workspaceRes.status).toBe(200);
      const workspace = (await workspaceRes.json()) as {
        session: { id: string; branch: string };
        events: ReadonlyArray<{ type: string }>;
        commits: ReadonlyArray<{ oid: string }>;
        checks: ReadonlyArray<{ name: string; conclusion: string | null }>;
        diff: { files: ReadonlyArray<{ path: string }> };
        gate: { canMerge: boolean; blockers: ReadonlyArray<{ _tag: string }> } | null;
      };
      expect(workspace.session.id).toBe(sessionId);
      expect(workspace.commits.length).toBeGreaterThanOrEqual(2);
      expect(workspace.checks).toContainEqual(
        expect.objectContaining({ name: "ci/validate", conclusion: "success" }),
      );
      expect(workspace.diff.files.some((f) => f.path === "config/agent-turn.json")).toBe(true);
      expect(workspace.gate?.canMerge).toBe(false);
      expect(workspace.gate?.blockers.some((b) => b._tag === "NeedsApproval")).toBe(true);

      // 5. Approve & merge Change #1 as `reviewer`
      const approveRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/agent-demo/changes/${changeNumber}/reviews`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
          body: JSON.stringify({ verdict: "approve", body: "Agent changes look great" }),
        },
      );
      expect(approveRes.status).toBe(201);

      const mergeRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/agent-demo/changes/${changeNumber}/merge`,
        {
          method: "POST",
          headers: { ...serviceHeaders, "x-forge-on-behalf-of": "reviewer" },
          body: JSON.stringify({}),
        },
      );
      expect(mergeRes.status).toBe(200);
    } finally {
      await boot1.shutdown();
    }

    // --- Boot #2 on the exact same SQLite directory ---
    const boot2 = await bootAgentWorkspaceServer(dataDir, { bootstrapUsers: false });
    try {
      const baseUrl = boot2.server.url;
      const serviceHeaders = {
        authorization: `Bearer ${serviceToken}`,
        "content-type": "application/json",
      };

      // 1. Session & transcript events survived SQLite restart
      const persistedRes = await fetch(
        `${baseUrl}/api/factory/v1/repos/service/agent-demo/agents/${sessionId}`,
        { headers: serviceHeaders },
      );
      expect(persistedRes.status).toBe(200);
      const persisted = (await persistedRes.json()) as {
        session: { id: string; branch: string; title: string };
        events: ReadonlyArray<{ type: string; payload: Record<string, unknown> }>;
      };
      expect(persisted.session.id).toBe(sessionId);
      expect(persisted.session.branch).toBe(sessionBranch);
      expect(persisted.session.title).toBe("Generate account config");
      expect(persisted.events.filter((e) => e.type === "user_message")).toHaveLength(2);
      expect(persisted.events.filter((e) => e.type === "commit_created")).toHaveLength(2);

      // 2. Agent Workspace UI renders persisted session after restart
      const listUiRes = await fetch(`${baseUrl}/service/agent-demo/agents`);
      expect(listUiRes.status).toBe(200);
      expect(listUiRes.headers.get("content-type")).toContain("text/html");
      expect(await listUiRes.text()).toContain("Generate account config");

      const detailUiRes = await fetch(`${baseUrl}/service/agent-demo/agents/${sessionId}`);
      expect(detailUiRes.status).toBe(200);
      expect(detailUiRes.headers.get("content-type")).toContain("text/html");
      const detailHtml = await detailUiRes.text();
      expect(detailHtml).toContain("Generate account config");
      expect(detailHtml).toContain("CLI agent completed turn 2");
    } finally {
      await boot2.shutdown();
    }
  });
});
