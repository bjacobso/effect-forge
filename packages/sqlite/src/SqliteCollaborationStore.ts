import {
  type BranchProtectionRule,
  CollaborationStore,
  ForgeStorageError,
  nextId,
  nowIso,
  type PullRequestReview,
  type PullRequestReviewState,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { addColumnIfMissing, execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_COLLAB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pull_request_reviews (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  author_username TEXT NOT NULL,
  state TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  commit_oid TEXT,
  official INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branch_protections (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  branch_pattern TEXT NOT NULL,
  require_approvals INTEGER NOT NULL DEFAULT 0,
  allow_force_push INTEGER NOT NULL DEFAULT 0,
  enable_push INTEGER NOT NULL DEFAULT 1,
  enable_status_check INTEGER NOT NULL DEFAULT 0,
  status_check_contexts_json TEXT NOT NULL DEFAULT '[]',
  block_on_rejected_reviews INTEGER NOT NULL DEFAULT 1,
  dismiss_stale_approvals INTEGER NOT NULL DEFAULT 0,
  enable_merge_whitelist INTEGER NOT NULL DEFAULT 0,
  merge_whitelist_usernames_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, branch_pattern)
);
`;

export const D1_COLLAB_SCHEMA_SQL = SQLITE_COLLAB_SCHEMA_SQL;

const mapReview = (row: Record<string, unknown>): PullRequestReview => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  pullNumber: Number(row.pull_number),
  authorUsername: String(row.author_username),
  state: String(row.state) as PullRequestReviewState,
  body: String(row.body),
  commitOid:
    row.commit_oid === null || row.commit_oid === undefined ? null : String(row.commit_oid),
  official: Number(row.official ?? 0) === 1,
  dismissed: Number(row.dismissed ?? 0) === 1,
  createdAt: String(row.created_at),
});

const parseStringArray = (val: unknown): ReadonlyArray<string> => {
  if (typeof val !== "string" || val.length === 0) return [];
  try {
    const parsed = JSON.parse(val) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const mapBranchProtection = (row: Record<string, unknown>): BranchProtectionRule => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  branchPattern: String(row.branch_pattern),
  requireApprovals: Number(row.require_approvals),
  allowForcePush: Number(row.allow_force_push) === 1,
  enablePush: row.enable_push === undefined ? true : Number(row.enable_push) === 1,
  enableStatusCheck: Number(row.enable_status_check ?? 0) === 1,
  statusCheckContexts: parseStringArray(row.status_check_contexts_json),
  blockOnRejectedReviews:
    row.block_on_rejected_reviews === undefined
      ? true
      : Number(row.block_on_rejected_reviews) === 1,
  dismissStaleApprovals: Number(row.dismiss_stale_approvals ?? 0) === 1,
  enableMergeWhitelist: Number(row.enable_merge_whitelist ?? 0) === 1,
  mergeWhitelistUsernames: parseStringArray(row.merge_whitelist_usernames_json),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

export const migrateSqliteCollabSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: async () => {
      await execSqlStatements(db, SQLITE_COLLAB_SCHEMA_SQL);
      await addColumnIfMissing(db, "pull_request_reviews", "commit_oid TEXT");
      await addColumnIfMissing(db, "pull_request_reviews", "official INTEGER NOT NULL DEFAULT 0");
      await addColumnIfMissing(db, "pull_request_reviews", "dismissed INTEGER NOT NULL DEFAULT 0");
      await addColumnIfMissing(db, "branch_protections", "enable_push INTEGER NOT NULL DEFAULT 1");
      await addColumnIfMissing(
        db,
        "branch_protections",
        "enable_status_check INTEGER NOT NULL DEFAULT 0",
      );
      await addColumnIfMissing(
        db,
        "branch_protections",
        "status_check_contexts_json TEXT NOT NULL DEFAULT '[]'",
      );
      await addColumnIfMissing(
        db,
        "branch_protections",
        "block_on_rejected_reviews INTEGER NOT NULL DEFAULT 1",
      );
      await addColumnIfMissing(
        db,
        "branch_protections",
        "dismiss_stale_approvals INTEGER NOT NULL DEFAULT 0",
      );
      await addColumnIfMissing(
        db,
        "branch_protections",
        "enable_merge_whitelist INTEGER NOT NULL DEFAULT 0",
      );
      await addColumnIfMissing(
        db,
        "branch_protections",
        "merge_whitelist_usernames_json TEXT NOT NULL DEFAULT '[]'",
      );
    },
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite collaboration schema", cause }),
  });

export const migrateD1CollabSchema = migrateSqliteCollabSchema;

export const makeSqliteCollaborationStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<CollaborationStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `SQLite collab ${op} failed`, cause }),
    });

  return Layer.succeed(CollaborationStore, {
    addPullRequestReview: (input) =>
      Effect.gen(function* () {
        const id = yield* nextId;
        const createdAt = yield* nowIso;
        const review: PullRequestReview = {
          id,
          repoId: input.repoId,
          pullNumber: input.pullNumber,
          authorUsername: input.authorUsername,
          state: input.state,
          body: input.body ?? "",
          commitOid: input.commitOid ?? null,
          official: input.official ?? false,
          dismissed: input.dismissed ?? false,
          createdAt,
        };
        yield* query("addPullRequestReview", () =>
          db
            .prepare(
              "INSERT INTO pull_request_reviews (id, repo_id, pull_number, author_username, state, body, commit_oid, official, dismissed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              review.id,
              review.repoId,
              review.pullNumber,
              review.authorUsername,
              review.state,
              review.body,
              review.commitOid ?? null,
              review.official ? 1 : 0,
              review.dismissed ? 1 : 0,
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

    dismissStaleReviews: (repoId, pullNumber) =>
      query("dismissStaleReviews", async () => {
        await db
          .prepare(
            "UPDATE pull_request_reviews SET dismissed = 1 WHERE repo_id = ? AND pull_number = ? AND state = 'approved'",
          )
          .bind(repoId, pullNumber)
          .run();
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
        const id = existing?.id ?? (yield* nextId);
        const now = yield* nowIso;
        const rule: BranchProtectionRule = {
          id,
          repoId: input.repoId,
          branchPattern: input.branchPattern,
          requireApprovals: input.requireApprovals ?? existing?.requireApprovals ?? 0,
          allowForcePush: input.allowForcePush ?? existing?.allowForcePush ?? false,
          enablePush: input.enablePush ?? existing?.enablePush ?? true,
          enableStatusCheck: input.enableStatusCheck ?? existing?.enableStatusCheck ?? false,
          statusCheckContexts: input.statusCheckContexts
            ? [...input.statusCheckContexts]
            : (existing?.statusCheckContexts ?? []),
          blockOnRejectedReviews:
            input.blockOnRejectedReviews ?? existing?.blockOnRejectedReviews ?? true,
          dismissStaleApprovals:
            input.dismissStaleApprovals ?? existing?.dismissStaleApprovals ?? false,
          enableMergeWhitelist:
            input.enableMergeWhitelist ?? existing?.enableMergeWhitelist ?? false,
          mergeWhitelistUsernames: input.mergeWhitelistUsernames
            ? [...input.mergeWhitelistUsernames]
            : (existing?.mergeWhitelistUsernames ?? []),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        yield* query("upsertBranchProtection", () =>
          db
            .prepare(
              `INSERT INTO branch_protections (
                 id, repo_id, branch_pattern, require_approvals, allow_force_push,
                 enable_push, enable_status_check, status_check_contexts_json,
                 block_on_rejected_reviews, dismiss_stale_approvals,
                 enable_merge_whitelist, merge_whitelist_usernames_json,
                 created_at, updated_at
               )
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(repo_id, branch_pattern) DO UPDATE SET
                 require_approvals = excluded.require_approvals,
                 allow_force_push = excluded.allow_force_push,
                 enable_push = excluded.enable_push,
                 enable_status_check = excluded.enable_status_check,
                 status_check_contexts_json = excluded.status_check_contexts_json,
                 block_on_rejected_reviews = excluded.block_on_rejected_reviews,
                 dismiss_stale_approvals = excluded.dismiss_stale_approvals,
                 enable_merge_whitelist = excluded.enable_merge_whitelist,
                 merge_whitelist_usernames_json = excluded.merge_whitelist_usernames_json,
                 updated_at = excluded.updated_at`,
            )
            .bind(
              rule.id,
              rule.repoId,
              rule.branchPattern,
              rule.requireApprovals,
              rule.allowForcePush ? 1 : 0,
              rule.enablePush ? 1 : 0,
              rule.enableStatusCheck ? 1 : 0,
              JSON.stringify(rule.statusCheckContexts ?? []),
              rule.blockOnRejectedReviews ? 1 : 0,
              rule.dismissStaleApprovals ? 1 : 0,
              rule.enableMergeWhitelist ? 1 : 0,
              JSON.stringify(rule.mergeWhitelistUsernames ?? []),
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

export const makeD1CollaborationStoreLayer = makeSqliteCollaborationStoreLayer;
