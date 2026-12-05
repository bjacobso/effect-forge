import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "@playwright/test";
import { Effect, Layer } from "effect";
import {
  ActionsRoutesLive,
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
} from "../packages/actions/dist/index.js";
import {
  AgentService,
  AgentServiceLive,
  makeScriptedAgentRunnerLayer,
} from "../packages/agents/dist/index.js";
import {
  makeD1ActionsStoreLayer,
  makeD1CollaborationStoreLayer,
  makeD1CommitStatusStoreLayer,
  makeD1MetadataStoreLayer,
  makeSqlGitRefStoreLayer,
  migrateAllD1Schemas,
} from "../packages/cloudflare/dist/index.js";
import {
  makeSqliteAgentStoreLayer,
  makeSqliteFactoryEventStoreLayer,
} from "../packages/sqlite/dist/index.js";
import {
  ForgeService,
  ForgeServiceLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "../packages/core/dist/index.js";
import { PureTsGitBackendLive } from "../packages/git/dist/index.js";
import {
  makeNodeFsBlobStoreLayer,
  makeNodeFsGitObjectStoreLayer,
  makeNodeShellStepRunnerLayer,
  makeNodeSqliteD1,
  makeNodeSqliteSqlStorage,
  type RunningForgeServer,
  startNodeForgeServer,
} from "../packages/node/dist/index.js";
import { ForgeUiRoutesLive } from "../packages/ui/dist/index.js";

const SCREENSHOT_DIR = path.resolve(process.cwd(), "e2e/screenshots");

interface CodingFactoryHarness {
  readonly server: RunningForgeServer;
  readonly baseUrl: string;
  readonly successRunId: string;
  readonly prNumber: number;
  readonly issueNumber: number;
  readonly agentSessionId: string;
  readonly shutdown: () => Promise<void>;
}

const startHarness = async (): Promise<CodingFactoryHarness> => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "effect-forge-pw-"));
  const d1 = makeNodeSqliteD1(path.join(dataDir, "forge.db"));
  const refs = makeNodeSqliteSqlStorage(path.join(dataDir, "refs.db"));

  await Effect.runPromise(migrateAllD1Schemas(d1.db));

  const metadataLayer = makeD1MetadataStoreLayer(d1.db);
  const collabLayer = makeD1CollaborationStoreLayer(d1.db);
  const commitStatusLayer = makeD1CommitStatusStoreLayer(d1.db);
  const actionsStoreLayer = makeD1ActionsStoreLayer(d1.db);
  const agentStoreLayer = makeSqliteAgentStoreLayer(d1.db);
  const factoryEventsLayer = makeSqliteFactoryEventStoreLayer(d1.db);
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
        factoryEventsLayer,
        mutableDispatcher.layer,
        gitBackendLayer,
        NoopWebhookDispatcherLive,
        authLayer,
        blobLayer,
      ),
    ),
  );

  const agentLayer = AgentServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        forgeLayer,
        actionsLayer,
        agentStoreLayer,
        factoryEventsLayer,
        makeScriptedAgentRunnerLayer(),
      ),
    ),
  );

  let forgeRef: ForgeService["Service"] | undefined;
  let agentRef: AgentService["Service"] | undefined;
  const appLayer = Layer.mergeAll(
    forgeLayer,
    actionsLayer,
    agentLayer,
    gitBackendLayer,
    authLayer,
    blobLayer,
  ).pipe(
    Layer.tap((ctx) =>
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        const agents = yield* AgentService;
        forgeRef = forge;
        agentRef = agents;
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));
      }).pipe(Effect.provide(ctx)),
    ),
  );

  const extraRoutes = Layer.mergeAll(
    ForgeUiRoutesLive,
    ActionsRoutesLive.pipe(Layer.provide(actionsLayer)),
  );

  const server = await startNodeForgeServer(appLayer, { extraRoutes });
  const baseUrl = server.url;

  const createUserRes = await fetch(`${baseUrl}/api/v1/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "acme",
      email: "ops@acme.example",
      displayName: "Acme Corp",
      isAdmin: true,
    }),
  });
  if (!createUserRes.ok) {
    throw new Error(`Failed to create user: ${createUserRes.status}`);
  }

  const workflowYaml = `name: Validate Config
on: [push, pull_request, workflow_dispatch]
jobs:
  validate:
    runs-on: effect-worker
    steps:
      - name: Validate JSON schema
        uses: effect/validate-json
      - name: Verify config layout
        run: test -f config/account.json && echo "Verified $FORGE_REPO at $FORGE_REF"
`;

  const provisionRes = await fetch(`${baseUrl}/api/v1/repos/provision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner: "acme",
      name: "salesforce-config",
      description: "Declarative Salesforce metadata & automated Coding Factory checks",
      defaultBranch: "main",
      files: {
        "README.md":
          "# salesforce-config\n\nManaged by **effect-forge** Coding Factory.\n\n- Every push runs `.forge/workflows/validate.yml`\n- Runs in-isolate `effect/validate-json` + shell checks\n",
        "config/account.json": `${JSON.stringify(
          {
            object: "Account",
            apiVersion: "61.0",
            fields: ["Name", "Industry", "AnnualRevenue"],
            owner: "acme",
          },
          null,
          2,
        )}\n`,
        ".forge/workflows/validate.yml": workflowYaml,
      },
      commitMessage: "Provision Salesforce config repository",
    }),
  });
  if (!provisionRes.ok) {
    throw new Error(`Failed to provision repo: ${provisionRes.status}`);
  }

  const forge = forgeRef!;
  const author = {
    name: "Acme Ops",
    email: "ops@acme.example",
    timestamp: Math.floor(Date.now() / 1000),
    timezone: "+0000",
  };

  // Feature branch with valid JSON -> triggers passing workflow + PR #1
  await Effect.runPromise(
    forge.commitFiles("acme", "salesforce-config", {
      branch: "feat/lead-scoring",
      files: {
        "README.md":
          "# salesforce-config\n\nManaged by **effect-forge** Coding Factory.\n\n- Every push runs `.forge/workflows/validate.yml`\n- Runs in-isolate `effect/validate-json` + shell checks\n",
        "config/account.json": `${JSON.stringify(
          {
            object: "Account",
            apiVersion: "61.0",
            fields: ["Name", "Industry", "AnnualRevenue", "LeadScore__c"],
            owner: "acme",
          },
          null,
          2,
        )}\n`,
        "config/lead.json": `${JSON.stringify(
          {
            object: "Lead",
            scoringEnabled: true,
            thresholds: { hot: 80, warm: 50 },
          },
          null,
          2,
        )}\n`,
        ".forge/workflows/validate.yml": workflowYaml,
      },
      author,
      message: "Add lead scoring configuration\n",
    }),
  );

  const pr = await Effect.runPromise(
    forge.createPullRequest("acme", "salesforce-config", {
      title: "Add lead scoring metadata config",
      body: "Adds `config/lead.json` and adds `LeadScore__c` to `config/account.json`.",
      authorUsername: "acme",
      headRef: "feat/lead-scoring",
      baseRef: "main",
    }),
  );
  await Effect.runPromise(
    forge.addComment(
      "acme",
      "salesforce-config",
      "pull",
      pr.number,
      "acme",
      "Automated JSON validation passed cleanly.",
    ),
  );
  await Effect.runPromise(
    forge.createUser({
      username: "reviewer",
      email: "reviewer@acme.example",
      displayName: "Acme Reviewer",
    }),
  );
  await Effect.runPromise(
    forge.addPullRequestReview("acme", "salesforce-config", pr.number, {
      authorUsername: "reviewer",
      state: "approved",
      body: "Schema and thresholds look good to merge.",
    }),
  );

  // Branch with broken JSON -> triggers a red failure workflow run so both green & red runs show in Actions
  await Effect.runPromise(
    forge.commitFiles("acme", "salesforce-config", {
      branch: "chore/broken-json",
      files: {
        "config/account.json": '{"object": "Account"}\n',
        "config/broken.json": '{"invalid": [true, }\n',
        ".forge/workflows/validate.yml": workflowYaml,
      },
      author,
      message: "Introduce malformed JSON to verify failure reporting\n",
    }),
  );

  // Open an issue + comment
  const issue = await Effect.runPromise(
    forge.createIssue("acme", "salesforce-config", {
      title: "Add opportunity stage validation",
      body: "Track Opportunity stages in `config/opportunity.json`.",
      authorUsername: "acme",
      labels: ["enhancement", "salesforce"],
    }),
  );
  await Effect.runPromise(
    forge.addComment(
      "acme",
      "salesforce-config",
      "issue",
      issue.number,
      "acme",
      "Scheduled for next sprint.",
    ),
  );

  const runsRes = await fetch(`${baseUrl}/api/v1/repos/acme/salesforce-config/actions/runs`);
  const runs = (await runsRes.json()) as ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly ref: string;
  }>;
  const successRun = runs.find((r) => r.status === "success");
  if (!successRun) {
    throw new Error(`Expected at least one successful workflow run, got: ${JSON.stringify(runs)}`);
  }

  // Start a multi-turn Coding Agent session on acme/salesforce-config
  const agents = agentRef!;
  const agentStarted = await Effect.runPromise(
    agents.startSession({
      owner: "acme",
      repo: "salesforce-config",
      prompt: "Add validation metadata config for Opportunity stages",
      title: "Add Opportunity stage config",
      autoOpenChange: true,
      actor: "acme",
    }),
  );
  await Effect.runPromise(
    agents.sendMessage(
      agentStarted.session.id,
      "Document the new stage rules in the summary",
      "acme",
    ),
  );

  return {
    server,
    baseUrl,
    successRunId: successRun.id,
    prNumber: pr.number,
    issueNumber: issue.number,
    agentSessionId: agentStarted.session.id,
    shutdown: async () => {
      await server.close();
      d1.close();
      refs.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
};

let harness: CodingFactoryHarness;

test.beforeAll(async () => {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  harness = await startHarness();
});

test.afterAll(async () => {
  if (harness) {
    await harness.shutdown();
  }
});

test("Coding Factory full visual E2E walkthrough and screenshots", async ({ page }) => {
  const pageErrors: Array<string> = [];
  const consoleErrors: Array<string> = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  const snap = async (filename: string) => {
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, filename),
      fullPage: true,
    });
  };

  // 00. Design System Zoo (/ui)
  await page.goto(`${harness.baseUrl}/ui`, { waitUntil: "networkidle" });
  await expect(page.locator("#theme-toggle")).toBeVisible();
  await expect(page.locator(".rune-split-pane").first()).toBeVisible();
  await expect(page.locator(".rune-diff-view").first()).toBeVisible();
  await expect(page.getByText("Checks").first()).toBeVisible();
  await expect(page.getByText("Git changes").first()).toBeVisible();
  await expect(page.locator("svg").first()).toBeVisible();
  await snap("00-ui-zoo.png");

  // 01. Home / Explore
  await page.goto(`${harness.baseUrl}/`, { waitUntil: "networkidle" });
  await expect(page.getByText("effect-forge", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "acme / salesforce-config" })).toBeVisible();
  await snap("01-home.png");

  // 02. Repo Overview
  await page.goto(`${harness.baseUrl}/acme/salesforce-config`, { waitUntil: "networkidle" });
  await expect(page.getByRole("link", { name: "Actions" })).toBeVisible();
  await expect(page.getByRole("link", { name: "config/" })).toBeVisible();
  await expect(page.getByText("Managed by")).toBeVisible();
  await snap("02-repo-overview.png");

  // 03. File Viewer
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/blob/main?path=config/account.json`, {
    waitUntil: "networkidle",
  });
  await expect(page.locator("#L1")).toBeVisible();
  await expect(page.getByRole("link", { name: "Edit File" })).toBeVisible();
  await expect(page.getByText('"AnnualRevenue"')).toBeVisible();
  await snap("03-file-viewer.png");

  // 04. File Editor
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/edit/main?path=config/account.json`, {
    waitUntil: "networkidle",
  });
  await expect(page.getByText("Editing config/account.json on main")).toBeVisible();
  await expect(page.getByRole("button", { name: "Commit Changes" })).toBeVisible();
  await snap("04-file-editor.png");

  // 05. Commits & Commit Statuses
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/commits/main`, {
    waitUntil: "networkidle",
  });
  await expect(page.getByText("Provision Salesforce config repository")).toBeVisible();
  await expect(page.locator('[data-status="success"]').first()).toBeVisible();
  await snap("05-commits-status.png");

  // 06. Actions Runs (both green success & red failure runs)
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/actions`, {
    waitUntil: "networkidle",
  });
  await expect(page.getByRole("button", { name: "Dispatch Workflow" })).toBeVisible();
  await expect(page.locator('[data-tone="success"]', { hasText: "success" }).first()).toBeVisible();
  await expect(page.locator('[data-tone="danger"]', { hasText: "failure" }).first()).toBeVisible();
  await snap("06-actions-runs.png");

  // 07. Actions Run Detail & Step Logs
  await page.goto(
    `${harness.baseUrl}/acme/salesforce-config/actions/runs/${encodeURIComponent(harness.successRunId)}`,
    { waitUntil: "networkidle" },
  );
  await expect(page.getByText("1. Validate JSON schema").first()).toBeVisible();
  await expect(page.getByText("2. Verify config layout").first()).toBeVisible();
  await expect(page.locator("#action-log-terminal")).toBeVisible();
  await expect(page.locator("#action-log-terminal")).toContainText(
    "Verified acme/salesforce-config",
  );
  await snap("07-actions-run-detail.png");

  // 08. Pull Request Detail (Checks, Diff, Review, Comment, Merge)
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/pulls/${harness.prNumber}`, {
    waitUntil: "networkidle",
  });
  await expect(page.getByText("Add lead scoring metadata config")).toBeVisible();
  await expect(page.locator('[data-status="success"]').first()).toBeVisible();
  await expect(page.locator('.rune-diff-view[data-diff-mode="split"]').first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Merge Pull Request" })).toBeVisible();
  await snap("08-pull-request.png");

  // 09. Coding Agent Workspace (direct chat workspace entry + tabbed Code & Diff)
  await page.goto(`${harness.baseUrl}/acme/salesforce-config/agents`, {
    waitUntil: "networkidle",
  });
  await expect(page.getByRole("heading", { name: "Add Opportunity stage config" })).toBeVisible();
  await page.goto(
    `${harness.baseUrl}/acme/salesforce-config/agents/${encodeURIComponent(harness.agentSessionId)}`,
    { waitUntil: "networkidle" },
  );
  await expect(page.locator("#agent-transcript")).toBeVisible();
  await expect(page.locator(".ef-chat-assistant").first()).toBeVisible();
  await snap("09-agent-workspace.png");
  await page.locator('[data-agent-tab="code"]').click();
  await expect(page.locator('.rune-diff-view[data-diff-mode="split"]').first()).toBeVisible();
  await page.locator('[data-agent-tab="chat"]').click();

  // 10-12. Light theme: the toggle pins data-theme and persists across navigations.
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await snap("09-pull-request-light.png");
  await page.goto(`${harness.baseUrl}/acme/salesforce-config`, { waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await snap("10-repo-overview-light.png");
  await page.goto(`${harness.baseUrl}/ui`, { waitUntil: "networkidle" });
  await snap("11-ui-zoo-light.png");

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("Mobile walkthrough: every page fits a phone viewport without horizontal scroll", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const base = `${harness.baseUrl}/acme/salesforce-config`;
  const pages: ReadonlyArray<readonly [string, string]> = [
    ["m01-home.png", `${harness.baseUrl}/`],
    ["m02-repo-overview.png", base],
    ["m03-file-viewer.png", `${base}/blob/main?path=config/account.json`],
    ["m04-file-editor.png", `${base}/edit/main?path=config/account.json`],
    ["m05-commits.png", `${base}/commits/main`],
    ["m06-actions-runs.png", `${base}/actions`],
    [
      "m07-actions-run-detail.png",
      `${base}/actions/runs/${encodeURIComponent(harness.successRunId)}`,
    ],
    ["m08-pull-request.png", `${base}/pulls/${harness.prNumber}`],
    ["m09-pulls.png", `${base}/pulls`],
    ["m10-issues.png", `${base}/issues`],
    ["m11-issue-detail.png", `${base}/issues/${harness.issueNumber}`],
    ["m12-ui-zoo.png", `${harness.baseUrl}/ui`],
    ["m13-new-repo.png", `${harness.baseUrl}/new`],
  ];

  const overflowing: Array<string> = [];
  for (const [filename, url] of pages) {
    await page.goto(url, { waitUntil: "networkidle" });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    if (overflow > 1) overflowing.push(`${filename}: +${overflow}px`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: true });
  }
  expect(overflowing).toEqual([]);
});
