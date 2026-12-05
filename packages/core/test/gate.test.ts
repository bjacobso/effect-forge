import {
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  type Check,
  evaluateGate,
  FactoryEventStore,
  type FactoryReview,
  ForgeService,
  ForgeServiceLive,
  InMemoryCollaborationStoreLive,
  InMemoryCommitStatusStoreLive,
  InMemoryFactoryEventStoreLive,
  InMemoryMetadataStoreLive,
  InMemoryMultiTenantStoreLive,
  type MergePolicy,
  NoopWebhookDispatcherLive,
  resolveDelegatedActor,
  type SequencedFactoryEvent,
  TokenAuthServiceLive,
} from "../src/index.js";

const basePolicy: MergePolicy = {
  branch: "main",
  directPush: "nobody",
  requiredChecks: ["ci/*"],
  requiredApprovals: 1,
  changesRequestedBlocks: true,
  approvalsResetOnPush: true,
  mergers: "writers",
};

const passCheck: Check = {
  name: "ci/validate",
  status: "completed",
  conclusion: "success",
  startedAt: "2026-01-01T00:00:00.000Z",
  durationMs: 1200,
  runId: "run-1",
  jobId: "job-1",
};

const makeReview = (overrides: Partial<FactoryReview> = {}): FactoryReview => ({
  id: "rev-1",
  author: "alice",
  verdict: "approve",
  body: "LGTM",
  onCommit: "sha-head",
  at: "2026-01-01T00:01:00.000Z",
  ...overrides,
});

describe("@effect-forge/core First-Principles Factory Domain (Gate, Delegation, Events)", () => {
  it("evaluates every gate blocker cleanly (ChecksPending, ChecksFailing, NeedsApproval, ChangesRequested, NotAMerger, Conflicts)", () => {
    const roles = { owner: "admin", alice: "writer", bob: "reader" } as const;

    // 1. Missing required check + missing approval + conflicts + reader viewer
    const blockedAll = evaluateGate({
      policy: basePolicy,
      change: { author: "owner", headSha: "sha-head", mergeable: false },
      checks: [],
      reviews: [],
      viewer: "bob",
      roles,
    });
    expect(blockedAll.canMerge).toBe(false);
    expect(blockedAll.canReview).toBe(false);
    expect(blockedAll.reviewBlockedReason).toContain("Write access");
    expect(blockedAll.blockers.map((b) => b._tag).sort()).toEqual([
      "ChecksPending",
      "Conflicts",
      "NeedsApproval",
      "NotAMerger",
    ]);

    // 2. Failing check + changes requested
    const failing = evaluateGate({
      policy: basePolicy,
      change: { author: "owner", headSha: "sha-head", mergeable: true },
      checks: [{ ...passCheck, conclusion: "failure" }],
      reviews: [makeReview({ verdict: "request_changes", body: "Fix schema" })],
      viewer: "alice",
      roles,
    });
    expect(failing.canMerge).toBe(false);
    expect(failing.canReview).toBe(true);
    expect(failing.reviewBlockedReason).toBeNull();
    expect(failing.checks.passing).toBe(false);
    expect(failing.blockers.map((b) => b._tag)).toContain("ChecksFailing");
    expect(failing.blockers.map((b) => b._tag)).toContain("ChangesRequested");

    // 3. Author cannot review own change
    const authorView = evaluateGate({
      policy: basePolicy,
      change: { author: "owner", headSha: "sha-head", mergeable: true },
      checks: [passCheck],
      reviews: [makeReview({ author: "alice" })],
      viewer: "owner",
      roles,
    });
    expect(authorView.canMerge).toBe(true);
    expect(authorView.canReview).toBe(false);
    expect(authorView.reviewBlockedReason).toContain("own change");

    // 4. Admins-only merger policy blocks writer
    const adminsOnly = evaluateGate({
      policy: { ...basePolicy, mergers: "admins" },
      change: { author: "owner", headSha: "sha-head", mergeable: true },
      checks: [passCheck],
      reviews: [makeReview({ author: "alice" })],
      viewer: "alice",
      roles,
    });
    expect(adminsOnly.canMerge).toBe(false);
    expect(adminsOnly.blockers).toEqual([{ _tag: "NotAMerger", viewer: "alice" }]);

    // 5. Explicit merger list
    const listMergers = evaluateGate({
      policy: { ...basePolicy, mergers: ["alice"] },
      change: { author: "owner", headSha: "sha-head", mergeable: true },
      checks: [passCheck],
      reviews: [makeReview({ author: "alice" })],
      viewer: "alice",
      roles,
    });
    expect(listMergers.canMerge).toBe(true);
    expect(listMergers.blockers).toEqual([]);
  });

  it("derives stale approvals and role-based counting at evaluation time", () => {
    const roles = { owner: "admin", alice: "writer", bob: "reader" } as const;

    // Reader approval does not count; author self-approval does not count
    const nonCounting = evaluateGate({
      policy: basePolicy,
      change: { author: "owner", headSha: "sha-2", mergeable: true },
      checks: [passCheck],
      reviews: [
        makeReview({ id: "r1", author: "bob", onCommit: "sha-2" }),
        makeReview({ id: "r2", author: "owner", onCommit: "sha-2" }),
      ],
      viewer: "alice",
      roles,
    });
    expect(nonCounting.approvals).toEqual({ have: 0, need: 1 });
    expect(nonCounting.canMerge).toBe(false);

    // Writer approval on older commit is stale when approvalsResetOnPush = true
    const stale = evaluateGate({
      policy: basePolicy,
      change: { author: "owner", headSha: "sha-2", mergeable: true },
      checks: [passCheck],
      reviews: [makeReview({ id: "r3", author: "alice", onCommit: "sha-1" })],
      viewer: "alice",
      roles,
    });
    expect(stale.approvals).toEqual({ have: 0, need: 1 });
    expect(stale.canMerge).toBe(false);

    // Same approval counts when approvalsResetOnPush = false
    const sticky = evaluateGate({
      policy: { ...basePolicy, approvalsResetOnPush: false },
      change: { author: "owner", headSha: "sha-2", mergeable: true },
      checks: [passCheck],
      reviews: [makeReview({ id: "r3", author: "alice", onCommit: "sha-1" })],
      viewer: "alice",
      roles,
    });
    expect(sticky.approvals).toEqual({ have: 1, need: 1 });
    expect(sticky.canMerge).toBe(true);
  });

  it("enforces onBehalfOf service delegation and authenticates service tokens", async () => {
    const metadata = InMemoryMetadataStoreLive;
    const auth = TokenAuthServiceLive.pipe(Layer.provide(metadata));
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forge = ForgeServiceLive.pipe(
      Layer.provide(Layer.mergeAll(metadata, git, NoopWebhookDispatcherLive, auth)),
    );
    const layer = Layer.merge(forge, auth);

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* ForgeService;
          const authSvc = yield* AuthService;

          yield* svc.createUser({ username: "factory-svc", email: "svc@example.com" });
          yield* svc.createUser({ username: "human", email: "human@example.com" });

          const svcTok = yield* svc.createServiceToken("factory-svc", "account-factory");
          const humanTok = yield* svc.createAccessToken("human", "cli");

          const svcActor = yield* authSvc.authenticateActor(`Bearer ${svcTok.token}`);
          const humanActor = yield* authSvc.authenticateActor(`Bearer ${humanTok.token}`);

          const delegated = yield* resolveDelegatedActor(svcActor, "alice");
          const forbidden = yield* Effect.exit(resolveDelegatedActor(humanActor, "alice"));
          const selfActor = yield* resolveDelegatedActor(humanActor, undefined);

          return { svcActor, humanActor, delegated, forbidden, selfActor };
        }),
        layer,
      ),
    );

    expect(res.svcActor.isService).toBe(true);
    expect(res.humanActor.isService).toBe(false);
    expect(res.delegated).toEqual({
      login: "alice",
      isAdmin: false,
      isService: false,
      delegatedBy: "factory-svc",
    });
    expect(res.forbidden._tag).toBe("Failure");
    expect(res.selfActor.login).toBe("human");
  });

  it("emits sequenced FactoryEvents on ForgeService operations and supports listSince resume + scoped subscribe", async () => {
    const metadata = InMemoryMetadataStoreLive;
    const collab = InMemoryCollaborationStoreLive;
    const multiTenant = InMemoryMultiTenantStoreLive;
    const commitStatuses = InMemoryCommitStatusStoreLive;
    const eventStore = InMemoryFactoryEventStoreLive;
    const git = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );
    const forge = ForgeServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          metadata,
          git,
          NoopWebhookDispatcherLive,
          collab,
          multiTenant,
          commitStatuses,
          eventStore,
        ),
      ),
    );
    const layer = Layer.merge(forge, eventStore);

    const streamed: Array<SequencedFactoryEvent> = [];
    const author = {
      name: "owner",
      email: "owner@example.com",
      timestamp: 1733260800,
      timezone: "+0000",
    };

    const res = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* ForgeService;
          const store = yield* FactoryEventStore;

          yield* svc.createUser({ username: "owner", email: "owner@example.com" });
          yield* svc.createUser({ username: "alice", email: "alice@example.com" });

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* store.subscribe((ev) =>
                Effect.sync(() => {
                  streamed.push(ev);
                }),
              );

              yield* svc.provisionRepo({
                owner: "owner",
                name: "acct-1",
                files: { "account.json": '{"id":"acct-1"}\n' },
                author,
              });
              yield* svc.addCollaborator("owner", "acct-1", "alice", "write");
              yield* svc.setMergePolicy("owner", "acct-1", basePolicy);

              const headSha = yield* svc.commitFiles("owner", "acct-1", {
                branch: "agent/t1",
                files: { "account.json": '{"id":"acct-1","v":2}\n' },
                author,
                message: "Update account\n",
              });
              const pr = yield* svc.createPullRequest("owner", "acct-1", {
                title: "Update account",
                authorUsername: "owner",
                headRef: "agent/t1",
                baseRef: "main",
              });

              const gateBefore = yield* svc.evaluateChangeGate(
                "owner",
                "acct-1",
                pr.number,
                "alice",
              );

              yield* svc.setCommitStatus("owner", "acct-1", headSha, {
                context: "ci/validate",
                state: "success",
              });
              yield* svc.addPullRequestReview("owner", "acct-1", pr.number, {
                authorUsername: "alice",
                state: "approved",
              });

              const gateAfter = yield* svc.evaluateChangeGate(
                "owner",
                "acct-1",
                pr.number,
                "alice",
              );
              yield* svc.mergePullRequest("owner", "acct-1", pr.number, author, {
                mergedBy: "alice",
              });

              return { gateBefore, gateAfter };
            }),
          );

          const allEvents = yield* store.listSince(0);
          const resumed = yield* store.listSince(allEvents[2]?.seq ?? 0);
          return { allEvents, resumed };
        }),
        layer,
      ),
    );

    expect(streamed.length).toBe(res.allEvents.length);
    const types = res.allEvents.map((e) => e.event.type);
    expect(types).toContain("repo.created");
    expect(types).toContain("branch.updated");
    expect(types).toContain("change.updated");
    expect(types).toContain("checks.updated");
    expect(res.resumed.length).toBe(res.allEvents.length - 3);
    expect(res.resumed[0]?.seq).toBe(4);
  });
});
