import {
  ActionsService,
  ActionsServiceLive,
  makeActionsGitEventDispatcher,
  makeEffectStepRunnerLayer,
} from "@effect-forge/actions";
import {
  ForgeService,
  ForgeServiceLive,
  InMemoryFactoryEventStoreLive,
  InMemoryMetadataStoreLive,
  makeMutableGitEventDispatcher,
  NoopWebhookDispatcherLive,
  TokenAuthServiceLive,
} from "@effect-forge/core";
import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BranchView,
  type ChangeDetail,
  type ChangeDiff,
  type CreateRepoResponse,
  type FactoryRepo,
  type FilesView,
  makeFactoryApiWebHandler,
  type MergeChangeResponse,
} from "../src/index.js";

const VALIDATE_WORKFLOW = `name: ci
on:
  - push
  - pull_request
jobs:
  validate:
    runs-on: effect-isolate
    steps:
      - name: Validate JSON
        uses: effect/validate-json
`;

const parseSseFrames = (
  raw: string,
): ReadonlyArray<{ readonly id: number; readonly event: string; readonly data: unknown }> =>
  raw
    .trim()
    .split(/\n\n+/)
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      let id = 0;
      let event = "";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) id = Number.parseInt(line.slice(4), 10);
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data = line.slice(6);
      }
      return { id, event, data: JSON.parse(data) };
    });

describe("@effect-forge/factory-api", () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  const createTestFixture = async () => {
    const mutableDispatcher = makeMutableGitEventDispatcher();
    const metadataLayer = InMemoryMetadataStoreLive;
    const authLayer = TokenAuthServiceLive.pipe(Layer.provide(metadataLayer));
    const gitLayer = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const eventStoreLayer = InMemoryFactoryEventStoreLive;
    const actionsLayer = ActionsServiceLive.pipe(
      Layer.provide(Layer.merge(makeEffectStepRunnerLayer(), eventStoreLayer)),
    );
    const forgeLayer = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          metadataLayer,
          gitLayer,
          authLayer,
          eventStoreLayer,
          NoopWebhookDispatcherLive,
          mutableDispatcher.layer,
        ),
      ),
    );

    let serviceToken = "";
    let aliceToken = "";
    let bobToken = "";
    let forgeRef!: ForgeService["Service"];

    const fullLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const forge = yield* ForgeService;
        const actions = yield* ActionsService;
        forgeRef = forge;
        mutableDispatcher.setDispatcher(makeActionsGitEventDispatcher(actions, forge));

        yield* forge.createUser({
          username: "factory-svc",
          email: "svc@factory.local",
          displayName: "Factory Service",
          isAdmin: false,
        });
        yield* forge.createUser({
          username: "alice",
          email: "alice@example.com",
          displayName: "Alice",
        });
        yield* forge.createUser({
          username: "bob",
          email: "bob@example.com",
          displayName: "Bob",
        });
        yield* forge.createUser({
          username: "carol",
          email: "carol@example.com",
          displayName: "Carol",
        });

        const svc = yield* forge.createServiceToken("factory-svc", "svc-key");
        const alice = yield* forge.createAccessToken("alice", "alice-key");
        const bob = yield* forge.createAccessToken("bob", "bob-key");
        serviceToken = svc.token;
        aliceToken = alice.token;
        bobToken = bob.token;
      }),
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(forgeLayer, actionsLayer, authLayer, gitLayer, metadataLayer),
      ),
    );

    const app = makeFactoryApiWebHandler(fullLayer);
    disposers.push(app.dispose);

    // Trigger layer initialization with a quick call
    await app.handler(new Request("http://localhost/api/factory/v1/repos"));

    return {
      handler: app.handler,
      serviceToken,
      aliceToken,
      bobToken,
      forge: forgeRef,
    };
  };

  it("exercises every /api/factory/v1 endpoint, delegation, evaluateGate refusal/merge, job log, and resumable SSE events", async () => {
    const { handler, serviceToken, aliceToken, bobToken, forge } = await createTestFixture();

    const api = (
      method: string,
      path: string,
      options?: {
        token?: string;
        onBehalfOf?: string;
        body?: unknown;
        headers?: Record<string, string>;
      },
    ) => {
      const headers: Record<string, string> = {
        ...(options?.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options?.onBehalfOf ? { "x-forge-on-behalf-of": options.onBehalfOf } : {}),
        ...(options?.body !== undefined ? { "content-type": "application/json" } : {}),
        ...options?.headers,
      };
      return handler(
        new Request(`http://localhost${path}`, {
          method,
          headers,
          ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        }),
      );
    };

    // 1. Auth checks: missing token -> 401; non-service X-Forge-On-Behalf-Of -> 403
    const unauth = await api("GET", "/api/factory/v1/repos");
    expect(unauth.status).toBe(401);

    const forbiddenDelegation = await api("GET", "/api/factory/v1/repos", {
      token: aliceToken,
      onBehalfOf: "bob",
    });
    expect(forbiddenDelegation.status).toBe(403);

    // 2. Atomic POST /api/factory/v1/repos (acting as alice via service delegation)
    const createRes = await api("POST", "/api/factory/v1/repos", {
      token: serviceToken,
      onBehalfOf: "alice",
      body: {
        name: "acme-001",
        description: "Acme Account Config",
        private: true,
        initialCommit: {
          message: "Initial account scaffold",
          files: {
            "account.json": JSON.stringify({ id: "acme-001", tier: "starter" }, null, 2),
            "snapshots/v1.json": JSON.stringify({ version: 1 }),
            ".forge/workflows/ci.yml": VALIDATE_WORKFLOW,
          },
        },
        roles: { bob: "writer" },
        policy: {
          branch: "main",
          directPush: "nobody",
          requiredChecks: ["ci/*"],
          requiredApprovals: 1,
          changesRequestedBlocks: true,
          approvalsResetOnPush: true,
          mergers: "writers",
        },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateRepoResponse;
    expect(created.repo.owner).toBe("alice");
    expect(created.repo.name).toBe("acme-001");
    expect(created.commitOid).toMatch(/^[0-9a-f]{40}$/);

    // 3. PUT role & PUT policy
    const roleRes = await api("PUT", "/api/factory/v1/repos/alice/acme-001/roles/carol", {
      token: serviceToken,
      onBehalfOf: "alice",
      body: { role: "reader" },
    });
    expect(roleRes.status).toBe(200);

    const policyRes = await api("PUT", "/api/factory/v1/repos/alice/acme-001/policy/main", {
      token: serviceToken,
      onBehalfOf: "alice",
      body: {
        branch: "main",
        directPush: "nobody",
        requiredChecks: ["ci/*"],
        requiredApprovals: 1,
        changesRequestedBlocks: true,
        approvalsResetOnPush: true,
        mergers: "writers",
      },
    });
    expect(policyRes.status).toBe(200);

    // 4. GET /api/factory/v1/repos (bob sees private repo because bob has writer role)
    const bobReposRes = await api("GET", "/api/factory/v1/repos", { token: bobToken });
    expect(bobReposRes.status).toBe(200);
    const bobRepos = (await bobReposRes.json()) as ReadonlyArray<FactoryRepo>;
    expect(bobRepos.some((r) => r.name === "acme-001")).toBe(true);

    // 5. GET branch & GET files with prefix filter
    const branchRes = await api("GET", "/api/factory/v1/repos/alice/acme-001/branches/main", {
      token: aliceToken,
    });
    expect(branchRes.status).toBe(200);
    const branch = (await branchRes.json()) as BranchView;
    expect(branch.sha).toBe(created.commitOid);
    expect(branch.files["account.json"]).toContain("starter");
    expect(branch.commits.length).toBeGreaterThan(0);

    const filesRes = await api(
      "GET",
      "/api/factory/v1/repos/alice/acme-001/files?ref=main&prefix=snapshots/",
      { token: aliceToken },
    );
    expect(filesRes.status).toBe(200);
    const filesView = (await filesRes.json()) as FilesView;
    expect(Object.keys(filesView.files)).toEqual(["snapshots/v1.json"]);

    // 6. Commit on feature branch agent/upgrade & open change attributed to alice
    await Effect.runPromise(
      forge.commitFiles("alice", "acme-001", {
        branch: "agent/upgrade",
        message: "Upgrade tier to enterprise",
        author: {
          name: "agent-bot",
          email: "bot@factory.local",
          timestamp: Math.floor(Date.now() / 1000),
          timezone: "+0000",
        },
        files: {
          "account.json": JSON.stringify({ id: "acme-001", tier: "enterprise" }, null, 2),
          "snapshots/v1.json": JSON.stringify({ version: 1 }),
          ".forge/workflows/ci.yml": VALIDATE_WORKFLOW,
        },
      }),
    );

    const openChangeRes = await api("POST", "/api/factory/v1/repos/alice/acme-001/changes", {
      token: serviceToken,
      onBehalfOf: "alice",
      body: {
        head: "agent/upgrade",
        base: "main",
        title: "Upgrade acme-001 to enterprise",
        body: "Automated config change",
      },
    });
    expect(openChangeRes.status).toBe(201);
    const openedChange = (await openChangeRes.json()) as { number: number };
    expect(openedChange.number).toBe(1);

    // 7. GET change detail (commits, checks, reviews, gate in ONE call)
    const detailBeforeRes = await api("GET", "/api/factory/v1/repos/alice/acme-001/changes/1", {
      token: bobToken,
    });
    expect(detailBeforeRes.status).toBe(200);
    const detailBefore = (await detailBeforeRes.json()) as ChangeDetail;
    expect(detailBefore.change.state).toBe("open");
    expect(detailBefore.checks.some((c) => c.conclusion === "success")).toBe(true);
    expect(detailBefore.gate.canMerge).toBe(false);
    expect(detailBefore.gate.blockers.some((b) => b._tag === "NeedsApproval")).toBe(true);

    // 8. GET change diff
    const diffRes = await api("GET", "/api/factory/v1/repos/alice/acme-001/changes/1/diff", {
      token: bobToken,
    });
    expect(diffRes.status).toBe(200);
    const diff = (await diffRes.json()) as ChangeDiff;
    expect(diff.files.some((f) => f.path === "account.json")).toBe(true);

    // 9. GET job log (plain text)
    const jobId = detailBefore.checks.find((c) => c.jobId !== null)?.jobId;
    expect(jobId).toBeTruthy();
    const jobLogRes = await api(
      "GET",
      `/api/factory/v1/repos/alice/acme-001/jobs/${encodeURIComponent(jobId ?? "")}/log`,
      { token: bobToken },
    );
    expect(jobLogRes.status).toBe(200);
    expect(await jobLogRes.text()).toContain("Valid JSON: account.json");

    // 10. POST merge while blocked -> 409 with { message, gate }
    const blockedMerge = await api("POST", "/api/factory/v1/repos/alice/acme-001/changes/1/merge", {
      token: bobToken,
      body: {},
    });
    expect(blockedMerge.status).toBe(409);
    const blockedBody = (await blockedMerge.json()) as {
      message: string;
      gate?: { canMerge: boolean };
    };
    expect(blockedBody.gate?.canMerge).toBe(false);

    // 11. Comment & Approve via service delegation on behalf of bob
    const commentRes = await api(
      "POST",
      "/api/factory/v1/repos/alice/acme-001/changes/1/comments",
      {
        token: serviceToken,
        onBehalfOf: "bob",
        body: { body: "Looks good!" },
      },
    );
    expect(commentRes.status).toBe(201);

    const reviewRes = await api("POST", "/api/factory/v1/repos/alice/acme-001/changes/1/reviews", {
      token: serviceToken,
      onBehalfOf: "bob",
      body: { verdict: "approve", body: "Approved for enterprise tier" },
    });
    expect(reviewRes.status).toBe(201);

    // 12. Snapshot SSE events before merge to test Last-Event-ID resume
    const eventsBeforeRes = await api("GET", "/api/factory/v1/events", { token: serviceToken });
    expect(eventsBeforeRes.status).toBe(200);
    expect(eventsBeforeRes.headers.get("content-type")).toContain("text/event-stream");
    const framesBefore = parseSseFrames(await eventsBeforeRes.text());
    expect(framesBefore.length).toBeGreaterThan(0);
    expect(framesBefore.some((f) => f.event === "repo.created")).toBe(true);
    const lastSeq = framesBefore[framesBefore.length - 1]?.id ?? 0;

    // 13. Merge succeeds & keeps head branch agent/upgrade
    const mergeRes = await api("POST", "/api/factory/v1/repos/alice/acme-001/changes/1/merge", {
      token: serviceToken,
      onBehalfOf: "bob",
      body: {},
    });
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as MergeChangeResponse;
    expect(merged.change.state).toBe("merged");
    expect(merged.mergeCommitOid).toMatch(/^[0-9a-f]{40}$/);

    const branchesAfterMerge = await Effect.runPromise(forge.listBranches("alice", "acme-001"));
    expect(branchesAfterMerge.some((b) => b.name === "refs/heads/agent/upgrade")).toBe(true);

    // 14. Resume SSE with Last-Event-ID -> only events strictly after lastSeq!
    const eventsAfterRes = await api("GET", "/api/factory/v1/events", {
      token: serviceToken,
      headers: { "last-event-id": String(lastSeq) },
    });
    expect(eventsAfterRes.status).toBe(200);
    const framesAfter = parseSseFrames(await eventsAfterRes.text());
    expect(framesAfter.length).toBeGreaterThan(0);
    expect(framesAfter.every((f) => f.id > lastSeq)).toBe(true);
    expect(framesAfter.some((f) => f.event === "change.updated")).toBe(true);
  });
});
