import {
  FactoryEventStore,
  ForgeService,
  ForgeServiceLive,
  GitEventDispatcher,
  InMemoryFactoryEventStoreLive,
  InMemoryGitEventBusLive,
  InMemoryMetadataStoreLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
  WebhookDispatcher,
  type WebhookEvent,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  ActionsGitEventDispatcherLive,
  ActionsService,
  ActionsServiceLive,
  ActionsStore,
  makeActionsConcurrencyLayer,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
  makeHttpSandboxStepRunnerLayer,
  makeInMemoryActionsStore,
  StepRunner,
  subscribeActionsToGitEventBus,
} from "../src/index.js";

const VALIDATE_JSON_WORKFLOW = `
name: Validate JSON
on:
  - push
  - pull_request
jobs:
  validate:
    runs-on: effect-isolate
    steps:
      - name: Validate repository JSON files
        uses: effect/validate-json
`;

describe("@effect-forge/actions Phase 5 — Coding Factory", () => {
  it("persists runs and logs through pluggable ActionsStore across service instances", async () => {
    const sharedStore = makeInMemoryActionsStore();
    const storeLayer = Layer.succeed(ActionsStore, sharedStore);
    const runnerLayer = makeEffectStepRunnerLayer();

    const firstLayer = ActionsServiceLive.pipe(Layer.provide(Layer.merge(runnerLayer, storeLayer)));

    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        return yield* actions.dispatch({
          owner: "acme",
          repo: "configs",
          yaml: VALIDATE_JSON_WORKFLOW,
          files: { "config/app.json": '{"ok":true}' },
        });
      }).pipe(Effect.provide(firstLayer)),
    );

    expect(created.status).toBe("success");

    // Brand new ActionsService instance backed by the same ActionsStore (simulating restart)
    const secondLayer = ActionsServiceLive.pipe(
      Layer.provide(Layer.merge(runnerLayer, storeLayer)),
    );

    const { runs, fetched, logs } = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const runs = yield* actions.listRuns("acme", "configs");
        const fetched = yield* actions.getRun("acme", "configs", created.id);
        const logs = yield* actions.getRunLogs("acme", "configs", created.id);
        return { runs, fetched, logs };
      }).pipe(Effect.provide(secondLayer)),
    );

    expect(runs).toHaveLength(1);
    expect(fetched.id).toBe(created.id);
    expect(fetched.status).toBe("success");
    expect(logs.some((l) => l.message.includes("Valid JSON: config/app.json"))).toBe(true);
  });

  it("runs built-in effect/validate-json and custom in-isolate Effect step handlers", async () => {
    const runnerLayer = makeEffectStepRunnerLayer({
      "effect/check-schema": (ctx) =>
        Effect.gen(function* () {
          const raw = ctx.files?.["config/account.json"];
          if (!raw) {
            yield* ctx.log("Missing config/account.json", "stderr");
            return { exitCode: 1 };
          }
          const parsed = JSON.parse(raw) as { name?: string };
          yield* ctx.log(`Checked account: ${parsed.name ?? "unknown"} (${ctx.sha ?? "no-sha"})`);
          return { exitCode: 0 };
        }),
    });
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(runnerLayer));

    const { passRun, failRun, failLogs } = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const passRun = yield* actions.dispatch({
          owner: "acme",
          repo: "sf-config",
          sha: "1111111",
          yaml: `
name: Custom & Builtin
on: push
jobs:
  check:
    runs-on: effect-isolate
    steps:
      - name: Validate JSON
        uses: effect/validate-json
      - name: Check account schema
        uses: effect/check-schema
`,
          files: {
            "config/account.json": '{"name":"Acme Corp"}',
          },
        });

        const failRun = yield* actions.dispatch({
          owner: "acme",
          repo: "sf-config",
          sha: "2222222",
          yaml: VALIDATE_JSON_WORKFLOW,
          files: {
            "config/broken.json": '{ "unterminated": ',
          },
        });
        const failLogs = yield* actions.getRunLogs("acme", "sf-config", failRun.id);
        return { passRun, failRun, failLogs };
      }).pipe(Effect.provide(actionsLayer)),
    );

    expect(passRun.status).toBe("success");
    expect(passRun.jobs[0]?.steps[0]?.status).toBe("success");
    expect(passRun.jobs[0]?.steps[1]?.status).toBe("success");

    expect(failRun.status).toBe("failure");
    expect(failRun.jobs[0]?.steps[0]?.exitCode).toBe(1);
    expect(
      failLogs.some(
        (l) => l.stream === "stderr" && l.message.includes("Invalid JSON in config/broken.json"),
      ),
    ).toBe(true);
  });

  it("executes steps remotely via makeHttpSandboxStepRunnerLayer", async () => {
    const receivedRequests: Array<{
      url: string;
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];
    const mockFetcher: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      receivedRequests.push({ url, auth: headers.get("authorization"), body });

      const step = body["step"] as { run?: string };
      if (step?.run === "fail-remote") {
        return new Response(
          JSON.stringify({
            exitCode: 1,
            logs: [{ message: "remote test failed", stream: "stderr" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          exitCode: 0,
          logs: ["sandbox booted", { message: "all checks green", stream: "stdout" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const sandboxLayer = makeHttpSandboxStepRunnerLayer({
      endpoint: "https://sandbox.example.test/run",
      headers: { authorization: "Bearer secret-token" },
      fetcher: mockFetcher,
    });
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(sandboxLayer));

    const { okRun, okLogs, badRun } = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const okRun = yield* actions.dispatch({
          owner: "acme",
          repo: "app",
          sha: "abcdef0",
          ref: "refs/heads/main",
          files: { "README.md": "# App" },
          yaml: `
name: Sandbox CI
on: push
jobs:
  test:
    runs-on: cf-sandbox
    steps:
      - name: Run remote
        run: npm test
`,
        });
        const okLogs = yield* actions.getRunLogs("acme", "app", okRun.id);

        const badRun = yield* actions.dispatch({
          owner: "acme",
          repo: "app",
          yaml: `
name: Sandbox Fail
on: push
jobs:
  test:
    runs-on: cf-sandbox
    steps:
      - name: Fail remote
        run: fail-remote
`,
        });
        return { okRun, okLogs, badRun };
      }).pipe(Effect.provide(actionsLayer)),
    );

    expect(okRun.status).toBe("success");
    expect(okLogs.some((l) => l.message === "sandbox booted")).toBe(true);
    expect(okLogs.some((l) => l.message === "all checks green")).toBe(true);
    expect(receivedRequests[0]?.url).toBe("https://sandbox.example.test/run");
    expect(receivedRequests[0]?.auth).toBe("Bearer secret-token");
    expect(receivedRequests[0]?.body["repoId"]).toBe("acme/app");
    expect(receivedRequests[0]?.body["sha"]).toBe("abcdef0");
    expect(receivedRequests[0]?.body["files"]).toEqual({ "README.md": "# App" });

    expect(badRun.status).toBe("failure");
    expect(badRun.jobs[0]?.steps[0]?.exitCode).toBe(1);
  });

  it("runs the full Git -> Workflow Discovery -> Commit Status loop on provisionRepo and commitFiles", async () => {
    const mutableDispatcher = makeMutableGitEventDispatcher();
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          InMemoryMetadataStoreLive,
          gitLayer,
          NoopWebhookDispatcherLive,
          mutableDispatcher.layer,
        ),
      ),
    );
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(makeEffectStepRunnerLayer()));
    const appLayer = Layer.merge(forgeLayer, actionsLayer);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;

        // Wire the Actions GitEventDispatcher into ForgeService
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));

        yield* forge.createUser({
          username: "acme",
          email: "acme@example.com",
        });

        // 1. Provision repo with valid JSON + .forge/workflows/validate.yml
        const provisioned = yield* forge.provisionRepo({
          owner: "acme",
          name: "sf-config",
          files: {
            "config/account.json": JSON.stringify({ object: "Account", fields: ["Name"] }),
            ".forge/workflows/validate.yml": VALIDATE_JSON_WORKFLOW,
          },
        });

        const runsAfterProvision = yield* actions.listRuns("acme", "sf-config");
        const statusesAfterProvision = yield* forge.listCommitStatuses(
          "acme",
          "sf-config",
          provisioned.commitOid,
        );

        // 2. Commit broken JSON -> should auto-trigger workflow and record failure status
        const brokenCommitOid = yield* forge.commitFiles("acme", "sf-config", {
          branch: "main",
          message: "Break account.json",
          author: { name: "Acme", email: "acme@example.com" },
          files: {
            "config/account.json": "{ invalid json",
          },
        });

        const runsAfterBreak = yield* actions.listRuns("acme", "sf-config");
        const statusesAfterBreak = yield* forge.listCommitStatuses(
          "acme",
          "sf-config",
          brokenCommitOid,
        );

        return {
          runsAfterProvision,
          statusesAfterProvision,
          runsAfterBreak,
          statusesAfterBreak,
        };
      }).pipe(Effect.provide(appLayer)),
    );

    expect(result.runsAfterProvision).toHaveLength(1);
    const firstRun = result.runsAfterProvision[0]!;
    expect(firstRun.status).toBe("success");
    expect(firstRun.workflowId).toBe("validate.yml");
    expect(typeof firstRun.durationNs).toBe("number");
    expect(firstRun.jobs[0]?.id).toBeTruthy();
    expect(result.statusesAfterProvision).toHaveLength(1);
    expect(result.statusesAfterProvision[0]?.context).toBe("Validate JSON/validate");
    expect(result.statusesAfterProvision[0]?.state).toBe("success");
    expect(result.statusesAfterProvision[0]?.targetUrl).toBe(
      `/acme/sf-config/actions/runs/${firstRun.id}`,
    );

    expect(result.runsAfterBreak).toHaveLength(2);
    const secondRun = result.runsAfterBreak.find((r) => r.id !== firstRun.id)!;
    expect(secondRun.status).toBe("failure");
    expect(result.statusesAfterBreak).toHaveLength(1);
    expect(result.statusesAfterBreak[0]?.state).toBe("failure");
    expect(result.statusesAfterBreak[0]?.targetUrl).toBe(
      `/acme/sf-config/actions/runs/${secondRun.id}`,
    );
  });

  it("exposes ActionsGitEventDispatcherLive layer for direct GitEventDispatcher composition", async () => {
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
    );
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(makeEffectStepRunnerLayer()));
    const dispatcherLayer = ActionsGitEventDispatcherLive.pipe(
      Layer.provide(Layer.merge(forgeLayer, actionsLayer)),
    );
    const fullLayer = Layer.mergeAll(forgeLayer, actionsLayer, dispatcherLayer);

    const statuses = await Effect.runPromise(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const dispatcher = yield* GitEventDispatcher;
        yield* forge.createUser({ username: "org", email: "org@example.com" });
        const { repo, commitOid } = yield* forge.provisionRepo({
          owner: "org",
          name: "proj",
          files: {
            "data.json": '{"hello":"world"}',
            ".forgejo/workflows/check.yml": VALIDATE_JSON_WORKFLOW,
          },
        });
        yield* dispatcher.emit({
          _tag: "Push",
          repoId: repo.id,
          owner: "org",
          name: "proj",
          ref: "refs/heads/main",
          commitOid,
        });
        return yield* forge.listCommitStatuses("org", "proj", commitOid);
      }).pipe(Effect.provide(fullLayer)),
    );

    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.state).toBe("success");
  });

  it("supports workflow/job status contexts, pull_request_sync, getJobLogs, listRunsByHeadSha, shared job workspaceId, concurrency, and action_run webhooks", async () => {
    const webhooks: Array<WebhookEvent> = [];
    const seenWorkspaceIds: Array<string> = [];
    const completedWorkspaces: Array<string> = [];

    const webhookLayer = Layer.succeed(WebhookDispatcher, {
      dispatch: (evt) =>
        Effect.sync(() => {
          webhooks.push(evt);
        }),
    });

    const trackingRunner = Layer.succeed(StepRunner, {
      runStep: (ctx) =>
        Effect.gen(function* () {
          if (ctx.workspaceId) {
            seenWorkspaceIds.push(ctx.workspaceId);
          }
          yield* ctx.log(`step:${ctx.step.uses ?? ctx.step.run ?? ""}`);
          return { exitCode: 0 };
        }),
      onJobComplete: (ctx) =>
        Effect.sync(() => {
          completedWorkspaces.push(ctx.workspaceId);
        }),
    });

    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const busLayer = InMemoryGitEventBusLive;
    const eventStoreLayer = InMemoryFactoryEventStoreLive;
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          InMemoryMetadataStoreLive,
          gitLayer,
          webhookLayer,
          busLayer,
          eventStoreLayer,
        ),
      ),
    );
    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          trackingRunner,
          webhookLayer,
          forgeLayer,
          eventStoreLayer,
          makeActionsConcurrencyLayer(2),
        ),
      ),
    );
    const fullLayer = Layer.mergeAll(forgeLayer, actionsLayer, busLayer, eventStoreLayer);

    const CI_PR_ONLY_YAML = `
name: ci
on: [pull_request]
jobs:
  validate:
    runs-on: host
    steps:
      - uses: actions/checkout@v4
      - name: Check account
        run: echo ok
`;

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* subscribeActionsToGitEventBus;
          const forge = yield* ForgeService;
          const actions = yield* ActionsService;

          yield* forge.createUser({ username: "acme", email: "acme@example.com" });
          yield* forge.provisionRepo({
            owner: "acme",
            name: "acct",
            files: {
              ".forgejo/workflows/ci.yml": CI_PR_ONLY_YAML,
              "account.json": '{"ok":true}',
            },
          });

          // Create feature branch via commitFiles + open PR
          const prCommit1 = yield* forge.commitFiles("acme", "acct", {
            branch: "feat/update",
            message: "Initial PR change",
            author: { name: "Acme", email: "acme@example.com" },
            files: {
              ".forgejo/workflows/ci.yml": CI_PR_ONLY_YAML,
              "account.json": '{"ok":true,"v":1}',
            },
          });
          yield* forge.createPullRequest("acme", "acct", {
            title: "Update account",
            headRef: "feat/update",
            baseRef: "main",
            authorUsername: "acme",
          });

          // Push a second commit to the open PR branch -> pull_request_sync!
          const prCommit2 = yield* forge.commitFiles("acme", "acct", {
            branch: "feat/update",
            message: "Second PR change",
            author: { name: "Acme", email: "acme@example.com" },
            files: { "account.json": '{"ok":true,"v":2}' },
          });

          const runsForCommit2 = yield* actions.listRunsByHeadSha("acme", "acct", prCommit2);
          const statusesForCommit2 = yield* forge.listCommitStatuses("acme", "acct", prCommit2);
          const jobId = runsForCommit2[0]?.jobs[0]?.id ?? "";
          const jobLogs = yield* actions.getJobLogs(jobId);
          const eventStore = yield* FactoryEventStore;
          const factoryEvents = yield* eventStore.listSince(0);

          return {
            prCommit1,
            prCommit2,
            runsForCommit2,
            statusesForCommit2,
            jobLogs,
            factoryEvents,
          };
        }),
      ).pipe(Effect.provide(fullLayer)),
    );

    expect(result.runsForCommit2).toHaveLength(1);
    const run = result.runsForCommit2[0]!;
    expect(run.workflowId).toBe("ci.yml");
    expect(run.event).toBe("pull_request");
    expect(typeof run.durationNs).toBe("number");
    expect(result.statusesForCommit2[0]?.context).toBe("ci/validate");
    expect(result.statusesForCommit2[0]?.state).toBe("success");
    expect(result.jobLogs.some((l) => l.message === "step:actions/checkout@v4")).toBe(true);
    expect(result.jobLogs.some((l) => l.message === "step:echo ok")).toBe(true);
    expect(
      result.factoryEvents.some(
        (e) =>
          e.event.type === "checks.updated" &&
          e.event.repo === "acme/acct" &&
          e.event.sha === result.prCommit2 &&
          e.event.conclusion === "success",
      ),
    ).toBe(true);

    // Both steps in a job received the exact same workspaceId, and onJobComplete fired
    expect(seenWorkspaceIds.length).toBeGreaterThanOrEqual(4);
    expect(seenWorkspaceIds[0]).toBe(seenWorkspaceIds[1]);
    expect(completedWorkspaces.length).toBeGreaterThanOrEqual(2);

    // Webhook action_run_success emitted with run.repository.name and run.event_payload string
    const actionHooks = webhooks.filter((w) => w.event === "action_run_success");
    expect(actionHooks.length).toBeGreaterThanOrEqual(2);
    const runPayload = actionHooks[0]?.payload["run"] as {
      repository?: { name?: string };
      event_payload?: string;
    };
    expect(runPayload?.repository?.name).toBe("acct");
    expect(typeof runPayload?.event_payload).toBe("string");
    expect(JSON.parse(runPayload.event_payload ?? "{}")).toMatchObject({
      repository: { name: "acct" },
    });
  });
});
