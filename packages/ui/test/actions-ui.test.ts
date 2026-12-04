import { ActionsService, ActionsServiceLive, InMemoryStepRunnerLive } from "@effect-forge/actions";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryMetadataStoreLive,
  NoopWebhookDispatcherLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";
import { ActionRunDetailPageComponent, ForgeUiRoutesLive, renderPage } from "../src/index.js";

const makeBaseForgeLayer = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  return ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
};

describe("@effect-forge/ui Actions & Commit Status UI", () => {
  it("gracefully renders Actions tab and unavailable notice when ActionsService is not provided", async () => {
    const forgeLayer = makeBaseForgeLayer();
    const seededLayer = Layer.effect(
      ForgeService,
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        yield* forge.createUser({ username: "alice", email: "alice@example.com" });
        yield* forge.createRepo({ owner: "alice", name: "no-actions", autoInit: true });
        return forge;
      }),
    ).pipe(Layer.provide(forgeLayer));

    const { dispose, handler } = HttpRouter.toWebHandler(
      ForgeUiRoutesLive.pipe(Layer.provide(seededLayer)),
      { disableLogger: true },
    );

    try {
      const repoRes = await handler(new Request("http://localhost/alice/no-actions"));
      expect(repoRes.status).toBe(200);
      expect(await repoRes.text()).toContain('href="/alice/no-actions/actions"');

      const actionsRes = await handler(new Request("http://localhost/alice/no-actions/actions"));
      expect(actionsRes.status).toBe(200);
      expect(await actionsRes.text()).toContain("ActionsService is not enabled");
    } finally {
      await dispose();
    }
  });

  it("dispatches workflows, renders run detail with jobs/steps/logs, and shows commit status badges on commits & PRs", async () => {
    const forgeLayer = makeBaseForgeLayer();
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive));

    const seededLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;

        yield* forge.createUser({ username: "alice", email: "alice@example.com" });
        yield* forge.createRepo({ owner: "alice", name: "factory", autoInit: true });

        const mainCommitOid = yield* forge.commitFiles("alice", "factory", {
          branch: "main",
          files: { "config/app.json": '{"ok":true}\n' },
          author: {
            name: "Alice",
            email: "alice@example.com",
            timestamp: 1_700_000_000,
            timezone: "+0000",
          },
          message: "Add config/app.json\n",
        });

        const featCommitOid = yield* forge.commitFiles("alice", "factory", {
          branch: "feat-check",
          files: { "config/app.json": '{"ok":true,"env":"prod"}\n' },
          author: {
            name: "Alice",
            email: "alice@example.com",
            timestamp: 1_700_000_100,
            timezone: "+0000",
          },
          message: "Set prod env\n",
        });

        yield* forge.createPullRequest("alice", "factory", {
          title: "Enable prod env",
          body: "Adds prod flag.",
          authorUsername: "alice",
          headRef: "feat-check",
          baseRef: "main",
        });

        yield* forge.setCommitStatus("alice", "factory", mainCommitOid, {
          context: "ci/validate",
          state: "success",
          description: "All checks passed",
          targetUrl: "/alice/factory/actions/runs/run-1",
        });

        yield* forge.setCommitStatus("alice", "factory", featCommitOid, {
          context: "ci/validate",
          state: "failure",
          description: "Validation failed",
          targetUrl: "/alice/factory/actions/runs/run-2",
        });

        yield* forge.setCommitStatus("alice", "factory", featCommitOid, {
          context: "ci/deploy-preview",
          state: "pending",
          description: "Deploying preview",
          targetUrl: null,
        });

        yield* actions.registerWorkflow({
          owner: "alice",
          repo: "factory",
          path: ".forge/workflows/ci.yml",
          yaml: `name: CI
on: [push, workflow_dispatch]
jobs:
  build:
    runs-on: effect-worker
    steps:
      - name: Greet
        run: echo "hello from effect actions"
      - name: Check
        uses: effect/noop
`,
        });

        yield* actions.registerWorkflow({
          owner: "alice",
          repo: "factory",
          path: ".forge/workflows/fail.yml",
          yaml: `name: FailingCheck
on: workflow_dispatch
jobs:
  lint:
    runs-on: effect-worker
    steps:
      - name: Boom
        run: fail "intentional test failure"
`,
        });
      }),
    );

    const servicesLayer = Layer.mergeAll(forgeLayer, actionsLayer);
    const appLayer = Layer.mergeAll(ForgeUiRoutesLive, seededLayer).pipe(
      Layer.provide(servicesLayer),
    );

    const { dispose, handler } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });

    try {
      // 1. Actions list page shows Dispatch form
      const listRes = await handler(new Request("http://localhost/alice/factory/actions"));
      expect(listRes.status).toBe(200);
      const listHtml = await listRes.text();
      expect(listHtml).toContain("Dispatch Workflow");
      expect(listHtml).toContain('action="/alice/factory/actions/dispatch"');

      // 2. Dispatch passing workflow via POST form
      const dispatchRes = await handler(
        new Request("http://localhost/alice/factory/actions/dispatch", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ workflow: "CI", ref: "main" }).toString(),
        }),
      );
      expect(dispatchRes.status).toBe(303);
      const runLocation = dispatchRes.headers.get("location");
      expect(runLocation).toMatch(/^\/alice\/factory\/actions\/runs\/.+/);

      // 3. Run detail page renders job, steps, exit code, and terminal step logs
      const runRes = await handler(new Request(`http://localhost${runLocation}`));
      expect(runRes.status).toBe(200);
      const runHtml = await runRes.text();
      expect(runHtml).toContain("CI");
      expect(runHtml).toContain('data-tone="success"');
      expect(runHtml).toContain("effect-worker");
      expect(runHtml).toContain("1. Greet");
      expect(runHtml).toContain("2. Check");
      expect(runHtml).toContain("hello from effect actions");
      expect(runHtml).toContain('id="action-log-terminal"');

      // 4. Dispatch failing workflow and verify failure badge + stderr log styling
      const failDispatchRes = await handler(
        new Request("http://localhost/alice/factory/actions/dispatch", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ workflow: "FailingCheck", ref: "main" }).toString(),
        }),
      );
      expect(failDispatchRes.status).toBe(303);
      const failRunLocation = failDispatchRes.headers.get("location")!;
      const failRunRes = await handler(new Request(`http://localhost${failRunLocation}`));
      expect(failRunRes.status).toBe(200);
      const failRunHtml = await failRunRes.text();
      expect(failRunHtml).toContain('data-tone="danger"');
      expect(failRunHtml).toContain('data-stream="stderr"');
      expect(failRunHtml).toContain("intentional test failure");

      // 5. Actions list page now displays both runs
      const listAfterRes = await handler(new Request("http://localhost/alice/factory/actions"));
      expect(listAfterRes.status).toBe(200);
      const listAfterHtml = await listAfterRes.text();
      expect(listAfterHtml).toContain("CI");
      expect(listAfterHtml).toContain("FailingCheck");
      expect(listAfterHtml).toContain("View Logs");

      // 6. Unknown runId returns 404
      const missingRunRes = await handler(
        new Request("http://localhost/alice/factory/actions/runs/does-not-exist"),
      );
      expect(missingRunRes.status).toBe(404);

      // 7. Commits page shows green commit status badge with targetUrl link
      const commitsRes = await handler(new Request("http://localhost/alice/factory/commits/main"));
      expect(commitsRes.status).toBe(200);
      const commitsHtml = await commitsRes.text();
      expect(commitsHtml).toContain('data-status="success"');
      expect(commitsHtml).toContain("ci/validate: success");
      expect(commitsHtml).toContain('href="/alice/factory/actions/runs/run-1"');

      // 8. PR detail page shows failure + pending commit status badges
      const prRes = await handler(new Request("http://localhost/alice/factory/pulls/1"));
      expect(prRes.status).toBe(200);
      const prHtml = await prRes.text();
      expect(prHtml).toContain("Checks");
      expect(prHtml).toContain('data-status="failure"');
      expect(prHtml).toContain("ci/validate");
      expect(prHtml).toContain('href="/alice/factory/actions/runs/run-2"');
      expect(prHtml).toContain('data-status="pending"');
      expect(prHtml).toContain("ci/deploy-preview");
    } finally {
      await dispose();
    }
  });

  it("renders SSE EventSource live streaming hook for active runs and raw log link on run detail", async () => {
    const repo = {
      id: "r1",
      owner: "alice",
      name: "factory",
      description: "Factory repo",
      defaultBranch: "main",
      isPrivate: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const runningHtml = await Effect.runPromise(
      renderPage(ActionRunDetailPageComponent, {
        repo,
        run: {
          id: "run-live-1",
          executionId: "exec-1",
          owner: "alice",
          repo: "factory",
          workflowName: "Validate Config",
          event: "push",
          ref: "main",
          status: "running",
          jobs: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
        logs: [],
      }),
    );

    expect(runningHtml).toContain('id="live-log-badge"');
    expect(runningHtml).toContain(">Live<");
    expect(runningHtml).toContain('id="action-log-terminal"');
    expect(runningHtml).toContain(
      'new EventSource("/api/v1/repos/alice/factory/actions/runs/run-live-1/logs/stream")',
    );
    expect(runningHtml).toContain('addEventListener("done"');
    expect(runningHtml).toContain(
      'href="/api/v1/repos/alice/factory/actions/runs/run-live-1/logs?format=text"',
    );

    const queuedHtml = await Effect.runPromise(
      renderPage(ActionRunDetailPageComponent, {
        repo,
        run: {
          id: "run-queued-2",
          executionId: "exec-2",
          owner: "alice",
          repo: "factory",
          workflowName: "Validate Config",
          event: "push",
          ref: "main",
          status: "queued",
          jobs: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
        logs: [],
      }),
    );

    expect(queuedHtml).toContain(
      'new EventSource("/api/v1/repos/alice/factory/actions/runs/run-queued-2/logs/stream")',
    );

    const completedHtml = await Effect.runPromise(
      renderPage(ActionRunDetailPageComponent, {
        repo,
        run: {
          id: "run-done-3",
          executionId: "exec-3",
          owner: "alice",
          repo: "factory",
          workflowName: "Validate Config",
          event: "push",
          ref: "main",
          status: "success",
          jobs: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
        logs: [],
      }),
    );

    expect(completedHtml).toContain(
      'href="/api/v1/repos/alice/factory/actions/runs/run-done-3/logs?format=text"',
    );
    expect(completedHtml).not.toContain("new EventSource(");
    expect(completedHtml).not.toContain('id="live-log-badge"');
  });
});
