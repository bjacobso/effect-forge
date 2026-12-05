import { Context, Effect, Layer, Ref, Schema, type Scope } from "effect";
import { ForgeForbiddenError, type ForgeStorageError } from "./Errors.js";
import { nowIso } from "./Runtime.js";
import type {
  BranchProtectionRule,
  CommitStatus,
  PermissionLevel,
  PullRequestReview,
} from "./Schema.js";
import type { UpsertBranchProtectionInput } from "./Services.js";

export const FactoryRoleSchema = Schema.Literals(["admin", "writer", "reader"]);
export type FactoryRole = typeof FactoryRoleSchema.Type;

export const factoryRoleToPermission = (role: FactoryRole): PermissionLevel => {
  switch (role) {
    case "admin":
      return "admin";
    case "writer":
      return "write";
    case "reader":
      return "read";
  }
};

export const permissionToFactoryRole = (permission: PermissionLevel): FactoryRole => {
  switch (permission) {
    case "admin":
      return "admin";
    case "write":
      return "writer";
    case "read":
      return "reader";
  }
};

export const DirectPushPolicySchema = Schema.Literals(["nobody", "writers"]);
export type DirectPushPolicy = typeof DirectPushPolicySchema.Type;

export const MergersPolicySchema = Schema.Union([
  Schema.Literals(["writers", "admins"]),
  Schema.Array(Schema.String),
]);
export type MergersPolicy = typeof MergersPolicySchema.Type;

export const MergePolicySchema = Schema.Struct({
  branch: Schema.String,
  directPush: DirectPushPolicySchema,
  requiredChecks: Schema.Array(Schema.String),
  requiredApprovals: Schema.Number,
  changesRequestedBlocks: Schema.Boolean,
  approvalsResetOnPush: Schema.Boolean,
  mergers: MergersPolicySchema,
});
export type MergePolicy = typeof MergePolicySchema.Type;

export const mergePolicyToBranchProtectionInput = (
  repoId: string,
  policy: MergePolicy,
): UpsertBranchProtectionInput => ({
  repoId,
  branchPattern: policy.branch,
  requireApprovals: policy.requiredApprovals,
  allowForcePush: false,
  enablePush: policy.directPush !== "nobody",
  enableStatusCheck: policy.requiredChecks.length > 0,
  statusCheckContexts: [...policy.requiredChecks],
  blockOnRejectedReviews: policy.changesRequestedBlocks,
  dismissStaleApprovals: policy.approvalsResetOnPush,
  enableMergeWhitelist: Array.isArray(policy.mergers) || policy.mergers === "admins",
  mergeWhitelistUsernames: Array.isArray(policy.mergers)
    ? [...policy.mergers]
    : policy.mergers === "admins"
      ? ["__admins__"]
      : [],
});

export const branchProtectionToMergePolicy = (rule: BranchProtectionRule): MergePolicy => {
  const whitelist = rule.mergeWhitelistUsernames ?? [];
  const mergers: MergersPolicy =
    rule.enableMergeWhitelist === true
      ? whitelist.length === 1 && whitelist[0] === "__admins__"
        ? "admins"
        : [...whitelist]
      : "writers";
  return {
    branch: rule.branchPattern,
    directPush: rule.enablePush === false ? "nobody" : "writers",
    requiredChecks: rule.enableStatusCheck === true ? [...(rule.statusCheckContexts ?? [])] : [],
    requiredApprovals: rule.requireApprovals,
    changesRequestedBlocks: rule.blockOnRejectedReviews !== false,
    approvalsResetOnPush: rule.dismissStaleApprovals === true,
    mergers,
  };
};

export const CheckStatusSchema = Schema.Literals(["queued", "running", "completed"]);
export type CheckStatus = typeof CheckStatusSchema.Type;

export const CheckConclusionSchema = Schema.Literals(["success", "failure", "cancelled"]);
export type CheckConclusion = typeof CheckConclusionSchema.Type;

export const CheckSchema = Schema.Struct({
  name: Schema.String,
  status: CheckStatusSchema,
  conclusion: Schema.NullOr(CheckConclusionSchema),
  startedAt: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
  runId: Schema.NullOr(Schema.String),
  jobId: Schema.NullOr(Schema.String),
});
export type Check = typeof CheckSchema.Type;

export const commitStatusToCheck = (status: CommitStatus): Check => ({
  name: status.context,
  status: status.state === "pending" ? "running" : "completed",
  conclusion:
    status.state === "success"
      ? "success"
      : status.state === "failure" || status.state === "error"
        ? "failure"
        : null,
  startedAt: status.createdAt,
  durationMs: null,
  runId: null,
  jobId: null,
});

export const FactoryReviewVerdictSchema = Schema.Literals([
  "approve",
  "request_changes",
  "comment",
]);
export type FactoryReviewVerdict = typeof FactoryReviewVerdictSchema.Type;

export const FactoryReviewSchema = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  verdict: FactoryReviewVerdictSchema,
  body: Schema.String,
  onCommit: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type FactoryReview = typeof FactoryReviewSchema.Type;

export const pullRequestReviewToFactoryReview = (review: PullRequestReview): FactoryReview => ({
  id: review.id,
  author: review.authorUsername,
  verdict:
    review.state === "approved"
      ? "approve"
      : review.state === "changes_requested"
        ? "request_changes"
        : "comment",
  body: review.body,
  onCommit: review.commitOid ?? null,
  at: review.createdAt,
});

export const GateBlockerSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("NeedsApproval"),
    have: Schema.Number,
    need: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal("ChecksFailing"),
    checks: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal("ChecksPending"),
    checks: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal("ChangesRequested"),
    reviewers: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal("NotAMerger"),
    viewer: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Conflicts"),
  }),
]);
export type GateBlocker = typeof GateBlockerSchema.Type;

export const GateSchema = Schema.Struct({
  canMerge: Schema.Boolean,
  canReview: Schema.Boolean,
  reviewBlockedReason: Schema.NullOr(Schema.String),
  approvals: Schema.Struct({
    have: Schema.Number,
    need: Schema.Number,
  }),
  checks: Schema.Struct({
    required: Schema.Array(Schema.String),
    passing: Schema.Boolean,
    pending: Schema.Boolean,
  }),
  blockers: Schema.Array(GateBlockerSchema),
});
export type Gate = typeof GateSchema.Type;

export interface EvaluateGateInput {
  readonly policy: MergePolicy | undefined;
  readonly change: {
    readonly author: string;
    readonly headSha: string;
    readonly mergeable?: boolean | undefined;
  };
  readonly checks: ReadonlyArray<Check>;
  readonly reviews: ReadonlyArray<FactoryReview>;
  readonly viewer: string | undefined;
  readonly roles: Readonly<Record<string, FactoryRole>>;
}

const matchesGlobPattern = (pattern: string, value: string): boolean => {
  if (pattern === "*" || pattern === value) return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
};

export const evaluateGate = (input: EvaluateGateInput): Gate => {
  const rolesByLower = new Map<string, FactoryRole>();
  for (const [login, role] of Object.entries(input.roles)) {
    rolesByLower.set(login.toLowerCase(), role);
  }
  const roleOf = (login: string | undefined): FactoryRole | undefined =>
    login ? rolesByLower.get(login.toLowerCase()) : undefined;

  const isWriterOrAdmin = (login: string | undefined): boolean => {
    const r = roleOf(login);
    return r === "writer" || r === "admin";
  };

  // Review eligibility
  let canReview = true;
  let reviewBlockedReason: string | null = null;
  if (!input.viewer) {
    canReview = false;
    reviewBlockedReason = "Authentication required to review";
  } else if (input.viewer.toLowerCase() === input.change.author.toLowerCase()) {
    canReview = false;
    reviewBlockedReason = "Authors cannot approve their own change";
  } else if (!isWriterOrAdmin(input.viewer)) {
    canReview = false;
    reviewBlockedReason = "Write access is required to review";
  }

  const blockers: Array<GateBlocker> = [];
  if (input.change.mergeable === false) {
    blockers.push({ _tag: "Conflicts" });
  }

  const policy = input.policy;
  if (!policy) {
    return {
      canMerge: blockers.length === 0,
      canReview,
      reviewBlockedReason,
      approvals: { have: 0, need: 0 },
      checks: { required: [], passing: true, pending: false },
      blockers,
    };
  }

  // 1. Required checks
  const failingChecks: Array<string> = [];
  const pendingChecks: Array<string> = [];
  for (const pattern of policy.requiredChecks) {
    const matched = input.checks.filter((c) => matchesGlobPattern(pattern, c.name));
    if (matched.length === 0) {
      pendingChecks.push(pattern);
      continue;
    }
    if (matched.some((c) => c.status !== "completed")) {
      pendingChecks.push(pattern);
      continue;
    }
    if (matched.some((c) => c.conclusion !== "success")) {
      failingChecks.push(pattern);
    }
  }
  if (failingChecks.length > 0) {
    blockers.push({ _tag: "ChecksFailing", checks: failingChecks });
  }
  if (pendingChecks.length > 0) {
    blockers.push({ _tag: "ChecksPending", checks: pendingChecks });
  }

  // 2. Reviews: derive counts from reviewer role and commit binding at evaluation time
  const authorLower = input.change.author.toLowerCase();
  const latestDecisionByReviewer = new Map<string, FactoryReview>();
  for (const review of input.reviews) {
    if (review.verdict === "comment") continue;
    const reviewerLower = review.author.toLowerCase();
    if (reviewerLower === authorLower) continue;
    if (!isWriterOrAdmin(review.author)) continue;
    latestDecisionByReviewer.set(reviewerLower, review);
  }

  let approvalsHave = 0;
  const changesRequestedBy: Array<string> = [];
  for (const review of latestDecisionByReviewer.values()) {
    if (review.verdict === "request_changes") {
      changesRequestedBy.push(review.author);
    } else if (review.verdict === "approve") {
      const isStale =
        policy.approvalsResetOnPush &&
        review.onCommit !== null &&
        review.onCommit !== input.change.headSha;
      if (!isStale) {
        approvalsHave += 1;
      }
    }
  }

  if (policy.changesRequestedBlocks && changesRequestedBy.length > 0) {
    blockers.push({ _tag: "ChangesRequested", reviewers: changesRequestedBy });
  }
  if (approvalsHave < policy.requiredApprovals) {
    blockers.push({
      _tag: "NeedsApproval",
      have: approvalsHave,
      need: policy.requiredApprovals,
    });
  }

  // 3. Merger permission
  let allowedToMerge = false;
  if (input.viewer) {
    if (policy.mergers === "writers") {
      allowedToMerge = isWriterOrAdmin(input.viewer);
    } else if (policy.mergers === "admins") {
      allowedToMerge = roleOf(input.viewer) === "admin";
    } else {
      const lower = input.viewer.toLowerCase();
      allowedToMerge = policy.mergers.some((u) => u.toLowerCase() === lower);
    }
  }
  if (!allowedToMerge) {
    blockers.push({ _tag: "NotAMerger", viewer: input.viewer ?? "" });
  }

  return {
    canMerge: blockers.length === 0,
    canReview,
    reviewBlockedReason,
    approvals: { have: approvalsHave, need: policy.requiredApprovals },
    checks: {
      required: [...policy.requiredChecks],
      passing: failingChecks.length === 0 && pendingChecks.length === 0,
      pending: pendingChecks.length > 0,
    },
    blockers,
  };
};

export const formatGateBlocker = (blocker: GateBlocker): string => {
  switch (blocker._tag) {
    case "NeedsApproval":
      return `Requires at least ${blocker.need} approval(s) from writers (have ${blocker.have})`;
    case "ChecksFailing":
      return `Required check(s) failing: ${blocker.checks.join(", ")}`;
    case "ChecksPending":
      return `Required check(s) pending: ${blocker.checks.join(", ")}`;
    case "ChangesRequested":
      return `Changes requested by: ${blocker.reviewers.join(", ")}`;
    case "NotAMerger":
      return blocker.viewer
        ? `User "${blocker.viewer}" is not allowed to merge into this branch`
        : "Authentication required to merge into this branch";
    case "Conflicts":
      return "Change has merge conflicts";
  }
};

export interface Actor {
  readonly login: string;
  readonly isAdmin: boolean;
  readonly isService: boolean;
  readonly delegatedBy?: string | undefined;
}

export const resolveDelegatedActor = (
  caller: Actor,
  onBehalfOf?: string | undefined,
): Effect.Effect<Actor, ForgeForbiddenError> => {
  const target = onBehalfOf?.trim();
  if (!target) {
    return Effect.succeed(caller);
  }
  if (!caller.isService && !caller.isAdmin) {
    return Effect.fail(
      new ForgeForbiddenError({
        message: "Only service or admin credentials may act on behalf of another user",
      }),
    );
  }
  return Effect.succeed({
    login: target,
    isAdmin: false,
    isService: false,
    delegatedBy: caller.login,
  });
};

export const ChangeUpdatedReasonSchema = Schema.Literals([
  "opened",
  "pushed",
  "reviewed",
  "merged",
  "commented",
]);
export type ChangeUpdatedReason = typeof ChangeUpdatedReasonSchema.Type;

export const FactoryEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("repo.created"),
    repo: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("branch.updated"),
    repo: Schema.String,
    branch: Schema.String,
    sha: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("change.updated"),
    repo: Schema.String,
    number: Schema.Number,
    reason: ChangeUpdatedReasonSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("checks.updated"),
    repo: Schema.String,
    sha: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
  }),
]);
export type FactoryEvent = typeof FactoryEventSchema.Type;

export const SequencedFactoryEventSchema = Schema.Struct({
  seq: Schema.Number,
  event: FactoryEventSchema,
  createdAt: Schema.String,
});
export type SequencedFactoryEvent = typeof SequencedFactoryEventSchema.Type;

export type FactoryEventHandler = (event: SequencedFactoryEvent) => Effect.Effect<void>;

export interface FactoryEventStoreShape {
  readonly append: (event: FactoryEvent) => Effect.Effect<SequencedFactoryEvent, ForgeStorageError>;
  readonly listSince: (
    lastSeq: number,
  ) => Effect.Effect<ReadonlyArray<SequencedFactoryEvent>, ForgeStorageError>;
  readonly subscribe: (handler: FactoryEventHandler) => Effect.Effect<void, never, Scope.Scope>;
}

export class FactoryEventStore extends Context.Service<FactoryEventStore, FactoryEventStoreShape>()(
  "@effect-forge/core/FactoryEventStore",
) {}

export const makeInMemoryFactoryEventStore: Effect.Effect<FactoryEventStoreShape> = Effect.gen(
  function* () {
    const eventsRef = yield* Ref.make<ReadonlyArray<SequencedFactoryEvent>>([]);
    const handlersRef = yield* Ref.make<ReadonlyArray<FactoryEventHandler>>([]);

    return {
      append: (event) =>
        Effect.gen(function* () {
          const createdAt = yield* nowIso;
          const sequenced = yield* Ref.modify(eventsRef, (list) => {
            const nextSeq = list.length + 1;
            const entry: SequencedFactoryEvent = { seq: nextSeq, event, createdAt };
            return [entry, [...list, entry]] as const;
          });
          const handlers = yield* Ref.get(handlersRef);
          yield* Effect.forEach(handlers, (h) => h(sequenced), { discard: true });
          return sequenced;
        }),

      listSince: (lastSeq) =>
        Effect.map(Ref.get(eventsRef), (list) => list.filter((e) => e.seq > lastSeq)),

      subscribe: (handler) =>
        Effect.gen(function* () {
          yield* Ref.update(handlersRef, (list) => [...list, handler]);
          yield* Effect.addFinalizer(() =>
            Ref.update(handlersRef, (list) => list.filter((h) => h !== handler)),
          );
        }),
    };
  },
);

export const InMemoryFactoryEventStoreLive: Layer.Layer<FactoryEventStore> = Layer.effect(
  FactoryEventStore,
  makeInMemoryFactoryEventStore,
);
