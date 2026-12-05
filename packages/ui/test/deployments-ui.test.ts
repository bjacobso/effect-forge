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

const formPost = (url: string, fields: Record<string, string>) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

const makeSeededHandler = () => {
  const gitLayer = PureTsGitBackendLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );
  const forgeLayer = ForgeServiceLive.pipe(
    Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
  );
  const seededLayer = Layer.effect(
    ForgeService,
    Effect.gen(function* () {
      const forge = yield* ForgeService;
      yield* forge.createUser({ username: "acme", email: "ops@acme.example" });
      yield* forge.provisionRepo({
        owner: "acme",
        name: "sf-factory",
        description: "Config factory repo",
        files: {
          "README.md": "# sf-factory\n",
          "config/account.json": '{"ok":true}\n',
        },
      });
      yield* forge.upsertEnvironment("acme", "sf-factory", {
        name: "sandbox",
        requireApproval: false,
      });
      return forge;
    }),
  ).pipe(Layer.provide(forgeLayer));

  return HttpRouter.toWebHandler(ForgeUiRoutesLive.pipe(Layer.provide(seededLayer)), {
    disableLogger: true,
  });
};

describe("@effect-forge/ui Deployments, Secrets, Audit & Run Approval UI", () => {
  it("renders Deployments tab, environments, encrypted secrets (never plaintext), deployment approval/rollback, and audit log", async () => {
    const { dispose, handler } = makeSeededHandler();
    try {
      // Repo overview includes Deployments tab
      const repoRes = await handler(new Request("http://localhost/acme/sf-factory"));
      expect(repoRes.status).toBe(200);
      expect(await repoRes.text()).toContain('href="/acme/sf-factory/deployments"');

      // Configure gated production environment via form POST
      const envRes = await handler(
        formPost("http://localhost/acme/sf-factory/environments", {
          name: "production",
          requireApproval: "on",
        }),
      );
      expect(envRes.status).toBe(303);
      expect(envRes.headers.get("location")).toBe("/acme/sf-factory/deployments");

      // Add encrypted secret via form POST
      const secretPlaintext = "super-secret-sf-token-99999";
      const secretRes = await handler(
        formPost("http://localhost/acme/sf-factory/secrets", {
          name: "SF_API_TOKEN",
          value: secretPlaintext,
          environment: "production",
        }),
      );
      expect(secretRes.status).toBe(303);

      // Create gated production deployment via form POST
      const depRes = await handler(
        formPost("http://localhost/acme/sf-factory/deployments", {
          environment: "production",
          ref: "main",
          summary: "Deploy account config v1",
        }),
      );
      expect(depRes.status).toBe(303);

      // Inspect GET /deployments page
      const page1Res = await handler(new Request("http://localhost/acme/sf-factory/deployments"));
      expect(page1Res.status).toBe(200);
      const html1 = await page1Res.text();
      expect(html1).toContain("sandbox");
      expect(html1).toContain("production");
      expect(html1).toContain("Approval gate");
      expect(html1).toContain("SF_API_TOKEN");
      expect(html1).not.toContain(secretPlaintext);
      expect(html1).toContain("pending_approval");
      expect(html1).toContain("Deploy account config v1");
      expect(html1).toContain("Immutable Audit Log");
      expect(html1).toContain("repo.provision");
      expect(html1).toContain("secret.set");

      // Extract Approve form action and approve deployment
      const approveMatch = html1.match(
        /action="(\/acme\/sf-factory\/deployments\/[^"]+\/approve)"/,
      );
      expect(approveMatch).toBeTruthy();
      const approveRes = await handler(
        new Request(`http://localhost${approveMatch![1]}`, { method: "POST" }),
      );
      expect(approveRes.status).toBe(303);

      const page2Res = await handler(new Request("http://localhost/acme/sf-factory/deployments"));
      const html2 = await page2Res.text();
      expect(html2).toContain("success");
      expect(html2).toContain("deployment.approve");

      // Extract Rollback form action and rollback deployment
      const rollbackMatch = html2.match(
        /action="(\/acme\/sf-factory\/deployments\/[^"]+\/rollback)"/,
      );
      expect(rollbackMatch).toBeTruthy();
      const rollbackRes = await handler(
        new Request(`http://localhost${rollbackMatch![1]}`, { method: "POST" }),
      );
      expect(rollbackRes.status).toBe(303);

      const page3Res = await handler(new Request("http://localhost/acme/sf-factory/deployments"));
      const html3 = await page3Res.text();
      expect(html3).toContain("rolled_back");
      expect(html3).toContain("deployment.rolled_back");

      // Delete secret via form POST
      const delRes = await handler(
        formPost("http://localhost/acme/sf-factory/secrets/SF_API_TOKEN/delete", {
          environment: "production",
        }),
      );
      expect(delRes.status).toBe(303);

      const page4Res = await handler(new Request("http://localhost/acme/sf-factory/deployments"));
      expect(await page4Res.text()).not.toContain("AES-256-GCM");
    } finally {
      await dispose();
    }
  });

  it("renders Approve Run button on ActionRunDetailPageComponent when status is waiting_for_approval", async () => {
    const html = await Effect.runPromise(
      renderPage(ActionRunDetailPageComponent, {
        repo: {
          id: "r1",
          owner: "acme",
          name: "sf-factory",
          description: "",
          defaultBranch: "main",
          isPrivate: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        run: {
          id: "run-gated-1",
          executionId: "exec-1",
          owner: "acme",
          repo: "sf-factory",
          workflowName: "Deploy Production",
          event: "push",
          ref: "main",
          status: "waiting_for_approval",
          jobs: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
        logs: [],
      }),
    );

    expect(html).toContain("waiting_for_approval");
    expect(html).toContain('action="/acme/sf-factory/actions/runs/run-gated-1/approve"');
    expect(html).toContain("Approve Run");
  });

  it("approves a waiting_for_approval workflow run via POST /:owner/:repo/actions/runs/:runId/approve", async () => {
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(InMemoryMetadataStoreLive, gitLayer, NoopWebhookDispatcherLive)),
    );
    const actionsLayer = ActionsServiceLive.pipe(Layer.provide(InMemoryStepRunnerLive));

    let gatedRunId = "";
    const seedLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        yield* forge.createUser({ username: "acme", email: "ops@acme.example" });
        yield* forge.provisionRepo({
          owner: "acme",
          name: "sf-factory",
          files: { "README.md": "# sf-factory\n" },
        });
        const run = yield* actions.dispatch({
          owner: "acme",
          repo: "sf-factory",
          ref: "main",
          environment: "production",
          requireApproval: true,
          yaml: `name: Deploy Prod
on: workflow_dispatch
jobs:
  deploy:
    runs-on: effect-worker
    steps:
      - name: Deploy
        run: echo "deployed to prod"
`,
        });
        gatedRunId = run.id;
      }),
    );

    const services = Layer.mergeAll(forgeLayer, actionsLayer);
    const { dispose, handler } = HttpRouter.toWebHandler(
      Layer.mergeAll(ForgeUiRoutesLive, seedLayer).pipe(Layer.provide(services)),
      { disableLogger: true },
    );

    try {
      const listRes = await handler(new Request("http://localhost/acme/sf-factory/actions"));
      expect(listRes.status).toBe(200);
      expect(gatedRunId).toBeTruthy();

      const beforeRes = await handler(
        new Request(`http://localhost/acme/sf-factory/actions/runs/${gatedRunId}`),
      );
      expect(beforeRes.status).toBe(200);
      const beforeHtml = await beforeRes.text();
      expect(beforeHtml).toContain("waiting_for_approval");
      expect(beforeHtml).toContain("Approve Run");

      const approveRes = await handler(
        new Request(`http://localhost/acme/sf-factory/actions/runs/${gatedRunId}/approve`, {
          method: "POST",
        }),
      );
      expect(approveRes.status).toBe(303);
      expect(approveRes.headers.get("location")).toBe(
        `/acme/sf-factory/actions/runs/${gatedRunId}`,
      );

      const afterRes = await handler(
        new Request(`http://localhost/acme/sf-factory/actions/runs/${gatedRunId}`),
      );
      expect(afterRes.status).toBe(200);
      const afterHtml = await afterRes.text();
      expect(afterHtml).toContain("success");
      expect(afterHtml).toContain("deployed to prod");
    } finally {
      await dispose();
    }
  });
});
