import {
  ForgeService,
  ForgeServiceLive,
  InMemoryGitEventBusLive,
  InMemoryMetadataStoreLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Duration, Effect, Layer, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionsService,
  ActionsServiceLive,
  InMemoryStepRunnerLive,
  makeActionsGitEventDispatcher,
  makeActionsWebHandler,
  makeEffectStepRunnerLayer,
  parseWorkflowYaml,
  StepRunner,
  subscribeActionsToGitEventBus,
  type WorkflowRun,
} from "../src/index.js";

const SECRET_WORKFLOW = `
name: Deploy Prod
on: push
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    timeout-minutes: 5
    steps:
      - name: Print secret via expression
        run: echo "Using token \${{ secrets.SF_API_TOKEN }}"
      - name: Print secret via env
        run: echo "Env token $SF_API_TOKEN"
`;

const jsonRequest = (
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...init.headers,
  };
  return new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
};

describe("@effect-forge/actions Phase 8 — Approval Gates, Secrets Redaction, Timeout & Cancel", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  it("parses job environment and timeout-minutes in Parser.ts", async () => {
    const def = await Effect.runPromise(parseWorkflowYaml(SECRET_WORKFLOW));
    expect(def.jobs["deploy"]?.environment).toBe("production");
    expect(def.jobs["deploy"]?.timeoutMinutes).toBe(5);

    const objEnvDef = await Effect.runPromise(
      parseWorkflowYaml(`
name: Obj Env
on: workflow_dispatch
jobs:
  ship:
    runs-on: ubuntu-latest
    environment:
      name: staging
    steps:
      - name: Ship
        timeout-minutes: 2
        run: echo ok
`),
    );
    expect(objEnvDef.jobs["ship"]?.environment).toBe("staging");
    expect(objEnvDef.jobs["ship"]?.steps[0]?.timeoutMinutes).toBe(2);
  });

  it("injects ${{ secrets.KEY }} and env vars while redacting secret values from persisted and streamed logs", async () => {
    const layer = ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive));

    const { run, logs, streamed } = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const run = yield* actions.dispatch({
          owner: "acme",
          repo: "sf-factory",
          yaml: SECRET_WORKFLOW,
          secrets: { SF_API_TOKEN: "super-secret-token-999" },
        });
        const logs = yield* actions.getRunLogs("acme", "sf-factory", run.id);
        const streamed = yield* Stream.runCollect(
          actions.streamRunLogs("acme", "sf-factory", run.id),
        );
        return { run, logs, streamed };
      }).pipe(Effect.provide(layer)),
    );

    expect(run.status).toBe("success");
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const entry of [...logs, ...streamed]) {
      expect(entry.message).not.toContain("super-secret-token-999");
    }
    expect(logs.some((l) => l.message === "Using token ***")).toBe(true);
    expect(logs.some((l) => l.message === "Env token ***")).toBe(true);
  });

  it("pauses on approval gate (environment.requireApproval), resumes on approveRun, and updates commit status + redacts Forge secrets", async () => {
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
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));

        yield* forge.createUser({ username: "acme", email: "acme@example.com" });
        yield* forge.createRepo({ owner: "acme", name: "sf-factory", autoInit: true });
        yield* forge.upsertEnvironment("acme", "sf-factory", {
          name: "production",
          requireApproval: true,
          reviewers: ["alice"],
        });
        yield* forge.setSecret("acme", "sf-factory", "SF_API_TOKEN", "prod-secret-xyz", {
          environment: "production",
        });

        const commitOid = yield* forge.commitFiles("acme", "sf-factory", {
          branch: "main",
          message: "Add prod deploy workflow",
          author: { name: "Acme", email: "acme@example.com" },
          files: {
            ".forge/workflows/deploy.yml": SECRET_WORKFLOW,
          },
        });

        const runsBefore = yield* actions.listRuns("acme", "sf-factory");
        const statusesBefore = yield* forge.listCommitStatuses("acme", "sf-factory", commitOid);

        const pausedRun = runsBefore[0]!;
        const approvedRun = yield* actions.approveRun(pausedRun.id, "alice");
        const statusesAfter = yield* forge.listCommitStatuses("acme", "sf-factory", commitOid);
        const logs = yield* actions.getRunLogs("acme", "sf-factory", pausedRun.id);

        return { pausedRun, statusesBefore, approvedRun, statusesAfter, logs };
      }).pipe(Effect.provide(appLayer)),
    );

    expect(result.pausedRun.status).toBe("waiting_for_approval");
    expect(result.pausedRun.environment).toBe("production");
    expect(result.statusesBefore[0]?.state).toBe("pending");

    expect(result.approvedRun.status).toBe("success");
    expect(result.approvedRun.approvedBy).toBe("alice");
    expect(result.statusesAfter[0]?.state).toBe("success");

    expect(result.logs.some((l) => l.message === "Approved by alice")).toBe(true);
    expect(result.logs.some((l) => l.message === "Using token ***")).toBe(true);
    for (const entry of result.logs) {
      expect(entry.message).not.toContain("prod-secret-xyz");
    }
  });

  it("supports cancelRun and HTTP approve/cancel endpoints", async () => {
    const app = makeActionsWebHandler(
      ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive)),
    );
    disposers.push(app.dispose);
    const { handler } = app;

    // 1. Dispatch a gated run and approve via HTTP
    const dispatch1 = await handler(
      jsonRequest("/api/v1/repos/acme/app/actions/dispatch", {
        method: "POST",
        body: {
          yaml: SECRET_WORKFLOW,
          requireApproval: true,
          secrets: { SF_API_TOKEN: "http-secret-123" },
        },
      }),
    );
    expect(dispatch1.status).toBe(201);
    const gated1 = (await dispatch1.json()) as WorkflowRun;
    expect(gated1.status).toBe("waiting_for_approval");

    const approveRes = await handler(
      jsonRequest(`/api/v1/repos/acme/app/actions/runs/${gated1.id}/approve`, {
        method: "POST",
        body: { approver: "ben" },
      }),
    );
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as WorkflowRun;
    expect(approved.status).toBe("success");
    expect(approved.approvedBy).toBe("ben");

    // 2. Dispatch a second gated run and cancel via HTTP
    const dispatch2 = await handler(
      jsonRequest("/api/v1/repos/acme/app/actions/dispatch", {
        method: "POST",
        body: { yaml: SECRET_WORKFLOW, requireApproval: true },
      }),
    );
    const gated2 = (await dispatch2.json()) as WorkflowRun;
    expect(gated2.status).toBe("waiting_for_approval");

    const cancelRes = await handler(
      jsonRequest(`/api/v1/repos/acme/app/actions/runs/${gated2.id}/cancel`, {
        method: "POST",
      }),
    );
    expect(cancelRes.status).toBe(200);
    const cancelled = (await cancelRes.json()) as WorkflowRun;
    expect(cancelled.status).toBe("cancelled");

    // Approving a cancelled run returns 400
    const approveCancelled = await handler(
      jsonRequest(`/api/v1/repos/acme/app/actions/runs/${gated2.id}/approve`, {
        method: "POST",
        body: { approver: "ben" },
      }),
    );
    expect(approveCancelled.status).toBe(400);
  });

  it("enforces per-step timeoutMs and fails timed-out steps with exit code 124", async () => {
    const slowRunner = Layer.succeed(StepRunner, {
      runStep: () => Effect.sleep(Duration.millis(200)).pipe(Effect.as({ exitCode: 0 })),
    });
    const layer = ActionsServiceLive.pipe(Layer.provide(slowRunner));

    const { run, logs } = await Effect.runPromise(
      Effect.gen(function* () {
        const actions = yield* ActionsService;
        const run = yield* actions.dispatch({
          owner: "acme",
          repo: "slow",
          timeoutMs: 25,
          yaml: `
name: Slow CI
on: push
jobs:
  slow:
    runs-on: ubuntu-latest
    steps:
      - name: Hang step
        run: sleep 10
`,
        });
        const logs = yield* actions.getRunLogs("acme", "slow", run.id);
        return { run, logs };
      }).pipe(Effect.provide(layer)),
    );

    expect(run.status).toBe("failure");
    expect(run.jobs[0]?.steps[0]?.exitCode).toBe(124);
    expect(logs.some((l) => l.stream === "stderr" && l.message.includes("timed out"))).toBe(true);
  });

  it("subscribes ActionsService cleanly to GitEventBus within a Scope and validates router JSON payloads via Schema", async () => {
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const busLayer = InMemoryGitEventBusLive;
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive, busLayer),
      ),
    );
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(makeEffectStepRunnerLayer()));
    const fullLayer = Layer.mergeAll(forgeLayer, actionsLayer, busLayer);

    const runs = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* subscribeActionsToGitEventBus;
          const forge = yield* ForgeService;
          const actions = yield* ActionsService;
          yield* forge.createUser({ username: "bus", email: "bus@example.com" });
          yield* forge.provisionRepo({
            owner: "bus",
            name: "demo",
            files: {
              "config.json": '{"ok":true}',
              ".forge/workflows/validate.yml": `
name: Bus Validate
on: push
jobs:
  check:
    runs-on: effect-isolate
    steps:
      - uses: effect/validate-json
`,
            },
          });
          return yield* actions.listRuns("bus", "demo");
        }),
      ).pipe(Effect.provide(fullLayer)),
    );

    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("success");

    // Verify Schema validation rejects invalid types & malformed JSON with 400
    const app = makeActionsWebHandler(
      ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive)),
    );
    disposers.push(app.dispose);

    const badTypeRes = await app.handler(
      jsonRequest("/api/v1/repos/bus/demo/actions/dispatch", {
        method: "POST",
        body: { yaml: SECRET_WORKFLOW, timeoutMs: "not-a-number" },
      }),
    );
    expect(badTypeRes.status).toBe(400);

    const malformedJsonRes = await app.handler(
      new Request("http://localhost/api/v1/repos/bus/demo/actions/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      }),
    );
    expect(malformedJsonRes.status).toBe(400);
  });
});
