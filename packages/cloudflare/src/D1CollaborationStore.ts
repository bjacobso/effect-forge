import {
  type BranchProtectionRule,
  CollaborationStore,
  ForgeStorageError,
  type PullRequestReview,
  type PullRequestReviewState,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { type D1DatabaseLike, execD1Statements } from "./Bindings.js";

export const D1_COLLAB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pull_request_reviews (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  author_username TEXT NOT NULL,
  state TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branch_protections (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  branch_pattern TEXT NOT NULL,
  require_approvals INTEGER NOT NULL DEFAULT 0,
  allow_force_push INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, branch_pattern)
);
`;

const nowIso = () => new Date().toISOString();
const newId = () => globalThis.crypto.randomUUID();

const mapReview = (row: Record<string, unknown>): PullRequestReview => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  pullNumber: Number(row.pull_number),
  authorUsername: String(row.author_username),
  state: String(row.state) as PullRequestReviewState,
  body: String(row.body),
  createdAt: String(row.created_at),
});

const mapBranchProtection = (row: Record<string, unknown>): BranchProtectionRule => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  branchPattern: String(row.branch_pattern),
  requireApprovals: Number(row.require_approvals),
  allowForcePush: Number(row.allow_force_push) === 1,
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

export const migrateD1CollabSchema = (db: D1DatabaseLike): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execD1Statements(db, D1_COLLAB_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate D1 collaboration schema", cause }),
  });

export const makeD1CollaborationStoreLayer = (
  db: D1DatabaseLike,
): Layer.Layer<CollaborationStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `D1 collab ${op} failed`, cause }),
    });

  return Layer.succeed(CollaborationStore, {
    addPullRequestReview: (input) =>
      Effect.gen(function* () {
        const review: PullRequestReview = {
          id: newId(),
          repoId: input.repoId,
          pullNumber: input.pullNumber,
          authorUsername: input.authorUsername,
          state: input.state,
          body: input.body ?? "",
          createdAt: nowIso(),
        };
        yield* query("addPullRequestReview", () =>
          db
            .prepare(
              "INSERT INTO pull_request_reviews (id, repo_id, pull_number, author_username, state, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              review.id,
              review.repoId,
              review.pullNumber,
              review.authorUsername,
              review.state,
              review.body,
              review.createdAt,
            )
            .run(),
        );
        return review;
      }),

    listPullRequestReviews: (repoId, pullNumber) =>
      query("listPullRequestReviews", async () => {
        const res = await db
          .prepare(
            "SELECT * FROM pull_request_reviews WHERE repo_id = ? AND pull_number = ? ORDER BY created_at ASC",
          )
          .bind(repoId, pullNumber)
          .all();
        return res.results.map(mapReview);
      }),

    upsertBranchProtection: (input) =>
      Effect.gen(function* () {
        const existingRow = yield* query("getBranchProtectionForUpsert", () =>
          db
            .prepare("SELECT * FROM branch_protections WHERE repo_id = ? AND branch_pattern = ?")
            .bind(input.repoId, input.branchPattern)
            .first(),
        );
        const existing = existingRow ? mapBranchProtection(existingRow) : undefined;
        const now = nowIso();
        const rule: BranchProtectionRule = {
          id: existing?.id ?? newId(),
          repoId: input.repoId,
          branchPattern: input.branchPattern,
          requireApprovals: input.requireApprovals ?? existing?.requireApprovals ?? 0,
          allowForcePush: input.allowForcePush ?? existing?.allowForcePush ?? false,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        yield* query("upsertBranchProtection", () =>
          db
            .prepare(
              `INSERT INTO branch_protections (id, repo_id, branch_pattern, require_approvals, allow_force_push, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(repo_id, branch_pattern) DO UPDATE SET
                 require_approvals = excluded.require_approvals,
                 allow_force_push = excluded.allow_force_push,
                 updated_at = excluded.updated_at`,
            )
            .bind(
              rule.id,
              rule.repoId,
              rule.branchPattern,
              rule.requireApprovals,
              rule.allowForcePush ? 1 : 0,
              rule.createdAt,
              rule.updatedAt,
            )
            .run(),
        );
        return rule;
      }),

    listBranchProtections: (repoId) =>
      query("listBranchProtections", async () => {
        const res = await db
          .prepare("SELECT * FROM branch_protections WHERE repo_id = ? ORDER BY branch_pattern ASC")
          .bind(repoId)
          .all();
        return res.results.map(mapBranchProtection);
      }),

    deleteBranchProtection: (repoId, branchPattern) =>
      query("deleteBranchProtection", async () => {
        await db
          .prepare("DELETE FROM branch_protections WHERE repo_id = ? AND branch_pattern = ?")
          .bind(repoId, branchPattern)
          .run();
      }),
  });
};
