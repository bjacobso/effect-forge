import { Effect, Layer, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionsService,
  ActionsServiceLive,
  InMemoryStepRunnerLive,
  makeActionsWebHandler,
  matchesWorkflowTrigger,
  parseWorkflowYaml,
  StepExecutionError,
  StepRunner,
  type StepLog,
  type WorkflowRun,
} from "../src/index.js";

const CI_WORKFLOW_YAML = `
# Continuous Integration workflow
name: CI Pipeline
on:
  - push
  - pull_request
  - workflow_dispatch

env:
  NODE_ENV: test

jobs:
  build:
    name: Build & Test
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v4
      - name: Run build
        run: |
          echo "Building project"
          pnpm build
      - name: Run tests
        run: echo "All tests passed"
  deploy:
    runs-on: ubuntu-latest
    needs: build
    steps:
      - name: Deploy artifact
        run: echo "Deployed successfully"
`;

const FAILING_WORKFLOW_YAML = `
name: Failing CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        run: echo "Setting up"
      - name: Failing test
        run: exit 2
      - name: Never runs
        run: echo "Should be skipped"
  after:
    runs-on: ubuntu-latest
    needs: test
    steps:
      - name: Dependent step
        run: echo "Should also be skipped"
`;

const CONTINUE_ON_ERROR_YAML = `
name: Resilient CI
on: [push, workflow_dispatch]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - name: Soft check
        run: fail "non-fatal warning"
        continue-on-error: true
      - name: Follow-up
        run: echo "Still ran after soft failure"
`;

const makeActionsLayer = () => ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive));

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

describe("@effect-forge/actions", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  describe("Workflow YAML Parser", () => {
    it("parses block sequence triggers, multiline run scripts, uses, env, and job needs", async () => {
      const def = await Effect.runPromise(parseWorkflowYaml(CI_WORKFLOW_YAML));

      expect(def.name).toBe("CI Pipeline");
      expect(def.on).toEqual(["push", "pull_request", "workflow_dispatch"]);
      expect(def.env).toEqual({ NODE_ENV: "test" });
      expect(matchesWorkflowTrigger(def, "push")).toBe(true);
      expect(matchesWorkflowTrigger(def, "release")).toBe(false);

      const build = def.jobs["build"];
      expect(build).toBeDefined();
      expect(build?.name).toBe("Build & Test");
      expect(build?.runsOn).toBe("ubuntu-latest");
      expect(build?.steps).toHaveLength(3);
      expect(build?.steps[0]).toMatchObject({
        name: "Checkout code",
        uses: "actions/checkout@v4",
      });
      expect(build?.steps[1]?.run).toBe('echo "Building project"\npnpm build');

      const deploy = def.jobs["deploy"];
      expect(deploy?.needs).toEqual(["build"]);
    });

    it("supports string, inline array, and mapping forms for `on`", async () => {
      const stringOn = await Effect.runPromise(
        parseWorkflowYaml(`
name: On String
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`),
      );
      expect(stringOn.on).toEqual(["push"]);

      const inlineOn = await Effect.runPromise(
        parseWorkflowYaml(`
on: [push, pull_request]
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`),
      );
      expect(inlineOn.name).toBe("Unnamed Workflow");
      expect(inlineOn.on).toEqual(["push", "pull_request"]);

      const mappingOn = await Effect.runPromise(
        parseWorkflowYaml(`
name: Mapping Trigger
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`),
      );
      expect(mappingOn.on).toEqual(["push", "workflow_dispatch"]);
    });

    it("fails with WorkflowParseError on invalid workflows", async () => {
      const missingOn = await Effect.runPromise(
        parseWorkflowYaml(`
name: Missing On
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`).pipe(Effect.flip),
      );
      expect(missingOn._tag).toBe("WorkflowParseError");

      const missingRunsOn = await Effect.runPromise(
        parseWorkflowYaml(`
name: Missing RunsOn
on: push
jobs:
  a:
    steps:
      - run: echo hi
`).pipe(Effect.flip),
      );
      expect(missingRunsOn._tag).toBe("WorkflowParseError");

      const invalidStep = await Effect.runPromise(
        parseWorkflowYaml(`
name: Invalid Step
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - name: Empty step
`).pipe(Effect.flip),
      );
      expect(invalidStep._tag).toBe("WorkflowParseError");
    });
  });

  describe("Actions Engine", () => {
    it("registers workflows, triggers matching events, and records job/step state and logs", async () => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const actions = yield* ActionsService;
          yield* actions.registerWorkflow({
            owner: "alice",
            repo: "demo",
            path: ".forgejo/workflows/ci.yml",
            yaml: CI_WORKFLOW_YAML,
          });

          const noMatch = yield* actions.triggerEvent({
            owner: "alice",
            repo: "demo",
            event: "release",
          });
          expect(noMatch).toHaveLength(0);

          const runs = yield* actions.triggerEvent({
            owner: "alice",
            repo: "demo",
            event: "push",
            ref: "refs/heads/main",
            sha: "abc1234",
          });
          expect(runs).toHaveLength(1);
          const run = runs[0]!;
          const logs = yield* actions.getRunLogs("alice", "demo", run.id);
          return { run, logs };
        }).pipe(Effect.provide(makeActionsLayer())),
      );

      expect(result.run.status).toBe("success");
      expect(result.run.executionId).toBeTruthy();
      expect(result.run.workflowName).toBe("CI Pipeline");
      expect(result.run.jobs).toHaveLength(2);
      expect(result.run.jobs[0]?.status).toBe("success");
      expect(result.run.jobs[1]?.status).toBe("success");
      expect(result.logs.some((l) => l.message === "Building project")).toBe(true);
      expect(result.logs.some((l) => l.message === "Deployed successfully")).toBe(true);
    });

    it("handles step failures, skips remaining steps and dependent jobs, and honors continue-on-error", async () => {
      const { failedRun, failedLogs, resilientRun } = await Effect.runPromise(
        Effect.gen(function* () {
          const actions = yield* ActionsService;
          const failedRun = yield* actions.dispatch({
            owner: "alice",
            repo: "demo",
            yaml: FAILING_WORKFLOW_YAML,
            event: "push",
          });
          const failedLogs = yield* actions.getRunLogs("alice", "demo", failedRun.id);

          const resilientRun = yield* actions.dispatch({
            owner: "alice",
            repo: "demo",
            yaml: CONTINUE_ON_ERROR_YAML,
          });
          return { failedRun, failedLogs, resilientRun };
        }).pipe(Effect.provide(makeActionsLayer())),
      );

      expect(failedRun.status).toBe("failure");
      const testJob = failedRun.jobs.find((j) => j.jobId === "test");
      expect(testJob?.status).toBe("failure");
      expect(testJob?.steps[0]?.status).toBe("success");
      expect(testJob?.steps[1]?.status).toBe("failure");
      expect(testJob?.steps[1]?.exitCode).toBe(2);
      expect(testJob?.steps[2]?.status).toBe("skipped");

      const afterJob = failedRun.jobs.find((j) => j.jobId === "after");
      expect(afterJob?.status).toBe("failure");
      expect(afterJob?.steps[0]?.status).toBe("skipped");
      expect(failedLogs.some((l) => l.stream === "stderr" && l.message.includes("code 2"))).toBe(
        true,
      );

      expect(resilientRun.status).toBe("success");
      expect(resilientRun.jobs[0]?.steps[0]?.status).toBe("failure");
      expect(resilientRun.jobs[0]?.steps[1]?.status).toBe("success");
    });

    it("supports custom pluggable StepRunner and live log streaming", async () => {
      const customRunner = Layer.succeed(StepRunner, {
        runStep: (ctx) =>
          Effect.gen(function* () {
            yield* ctx.log(`custom:${ctx.step.name ?? "unnamed"}:${ctx.env["INPUT_ENV"] ?? ""}`);
            if (ctx.step.run === "boom") {
              return yield* Effect.fail(
                new StepExecutionError({ message: "custom runner exploded", exitCode: 42 }),
              );
            }
            return { exitCode: 0 };
          }),
      });

      const layer = ActionsServiceLive.pipe(Layer.provide(customRunner));

      const { run, streamedLogs } = await Effect.runPromise(
        Effect.gen(function* () {
          const actions = yield* ActionsService;
          const run = yield* actions.dispatch({
            owner: "bob",
            repo: "app",
            yaml: `
name: Custom Runner Test
on: workflow_dispatch
jobs:
  run:
    runs-on: self-hosted
    steps:
      - name: First
        run: ok
      - name: Second
        run: boom
`,
            inputs: { env: "staging" },
          });

          const streamedLogs = yield* Stream.runCollect(
            actions.streamRunLogs("bob", "app", run.id),
          );
          return { run, streamedLogs };
        }).pipe(Effect.provide(layer)),
      );

      expect(run.status).toBe("failure");
      expect(run.jobs[0]?.steps[1]?.exitCode).toBe(42);
      expect(streamedLogs.some((l) => l.message === "custom:First:staging")).toBe(true);
      expect(streamedLogs.some((l) => l.message === "custom runner exploded")).toBe(true);
    });
  });

  describe("HTTP Routes (ActionsRoutesLive)", () => {
    const createHandler = () => {
      const app = makeActionsWebHandler(makeActionsLayer());
      disposers.push(app.dispose);
      return app.handler;
    };

    it("handles dispatch, list runs, get run, and get logs (JSON and text)", async () => {
      const handler = createHandler();

      const emptyRes = await handler(
        new Request("http://localhost/api/v1/repos/alice/demo/actions/runs"),
      );
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.json()).toEqual([]);

      const dispatchRes = await handler(
        jsonRequest("/api/v1/repos/alice/demo/actions/dispatch", {
          method: "POST",
          body: {
            yaml: CI_WORKFLOW_YAML,
            ref: "refs/heads/feature",
            sha: "deadbeef",
          },
        }),
      );
      expect(dispatchRes.status).toBe(201);
      const created = (await dispatchRes.json()) as WorkflowRun;
      expect(created.id).toBeTruthy();
      expect(created.status).toBe("success");
      expect(created.ref).toBe("refs/heads/feature");

      const listRes = await handler(
        new Request("http://localhost/api/v1/repos/alice/demo/actions/runs"),
      );
      expect(listRes.status).toBe(200);
      const runs = (await listRes.json()) as ReadonlyArray<WorkflowRun>;
      expect(runs).toHaveLength(1);
      expect(runs[0]?.id).toBe(created.id);

      const getRes = await handler(
        new Request(`http://localhost/api/v1/repos/alice/demo/actions/runs/${created.id}`),
      );
      expect(getRes.status).toBe(200);
      const fetched = (await getRes.json()) as WorkflowRun;
      expect(fetched.id).toBe(created.id);
      expect(fetched.jobs).toHaveLength(2);

      const logsJsonRes = await handler(
        new Request(`http://localhost/api/v1/repos/alice/demo/actions/runs/${created.id}/logs`),
      );
      expect(logsJsonRes.status).toBe(200);
      const logsPayload = (await logsJsonRes.json()) as {
        runId: string;
        logs: ReadonlyArray<StepLog>;
      };
      expect(logsPayload.runId).toBe(created.id);
      expect(logsPayload.logs.length).toBeGreaterThan(0);

      const logsTextRes = await handler(
        new Request(
          `http://localhost/api/v1/repos/alice/demo/actions/runs/${created.id}/logs?format=text`,
        ),
      );
      expect(logsTextRes.status).toBe(200);
      const logsText = await logsTextRes.text();
      expect(logsText).toContain("Building project");
      expect(logsText).toContain("Deployed successfully");
    });

    it("returns 400 on invalid workflow YAML and 404 on unknown runs or repos", async () => {
      const handler = createHandler();

      const badYamlRes = await handler(
        jsonRequest("/api/v1/repos/alice/demo/actions/dispatch", {
          method: "POST",
          body: { yaml: "name: Broken" },
        }),
      );
      expect(badYamlRes.status).toBe(400);

      const missingRunRes = await handler(
        new Request("http://localhost/api/v1/repos/alice/demo/actions/runs/run-999"),
      );
      expect(missingRunRes.status).toBe(404);

      const missingLogsRes = await handler(
        new Request("http://localhost/api/v1/repos/alice/demo/actions/runs/run-999/logs"),
      );
      expect(missingLogsRes.status).toBe(404);

      const missingStreamRes = await handler(
        new Request("http://localhost/api/v1/repos/alice/demo/actions/runs/run-999/logs/stream"),
      );
      expect(missingStreamRes.status).toBe(404);
    });

    it("streams live SSE log events and a done event on GET .../logs/stream", async () => {
      const handler = createHandler();

      const dispatchRes = await handler(
        jsonRequest("/api/v1/repos/alice/demo/actions/dispatch", {
          method: "POST",
          body: { yaml: CI_WORKFLOW_YAML },
        }),
      );
      expect(dispatchRes.status).toBe(201);
      const created = (await dispatchRes.json()) as WorkflowRun;

      const sseRes = await handler(
        new Request(
          `http://localhost/api/v1/repos/alice/demo/actions/runs/${created.id}/logs/stream`,
        ),
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      expect(sseRes.headers.get("cache-control")).toBe("no-cache");

      const body = await sseRes.text();
      const blocks = body
        .trim()
        .split("\n\n")
        .filter((b) => b.length > 0);
      expect(blocks.length).toBeGreaterThanOrEqual(2);

      const logBlocks = blocks.filter((b) => b.startsWith("data: "));
      expect(logBlocks.length).toBeGreaterThan(0);
      const parsedLogs = logBlocks.map((b) => JSON.parse(b.slice("data: ".length)) as StepLog);
      expect(parsedLogs.some((l) => l.message === "Building project")).toBe(true);
      expect(parsedLogs.some((l) => l.message === "Deployed successfully")).toBe(true);

      const lastBlock = blocks[blocks.length - 1] ?? "";
      expect(lastBlock).toContain("event: done");
      const doneDataLine = lastBlock.split("\n").find((line) => line.startsWith("data: ")) ?? "";
      expect(JSON.parse(doneDataLine.slice("data: ".length))).toEqual({ status: "success" });
    });
  });
});
