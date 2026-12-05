import {
  ActionsStorageError,
  ActionsStore,
  type StepLog,
  type WorkflowRun,
} from "@effect-forge/actions";
import {
  type CommitStatus,
  type CommitStatusState,
  CommitStatusStore,
  ForgeStorageError,
  nextId,
  nowIso,
} from "@effect-forge/core";
import { Effect, Layer } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_ACTIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS action_runs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL COLLATE NOCASE,
  status TEXT NOT NULL,
  run_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  log_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS commit_statuses (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  context TEXT NOT NULL,
  state TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  target_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repo_id, commit_oid, context)
);
`;

export const D1_ACTIONS_SCHEMA_SQL = SQLITE_ACTIONS_SCHEMA_SQL;

const mapCommitStatus = (row: Record<string, unknown>): CommitStatus => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  commitOid: String(row.commit_oid),
  context: String(row.context),
  state: String(row.state) as CommitStatusState,
  description: String(row.description),
  targetUrl:
    row.target_url === null || row.target_url === undefined ? null : String(row.target_url),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

export const migrateSqliteActionsSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_ACTIONS_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite actions schema", cause }),
  });

export const migrateD1ActionsSchema = migrateSqliteActionsSchema;

export const makeSqliteActionsStoreLayer = (db: SqlDatabaseLike): Layer.Layer<ActionsStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ActionsStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ActionsStorageError({ message: `SQLite actions ${op} failed`, cause }),
    });

  return Layer.succeed(ActionsStore, {
    saveRun: (run) =>
      query("saveRun", async () => {
        const repoId = `${run.owner}/${run.repo}`;
        await db
          .prepare(
            `INSERT INTO action_runs (id, repo_id, status, run_json, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               run_json = excluded.run_json`,
          )
          .bind(run.id, repoId, run.status, JSON.stringify(run), run.createdAt)
          .run();
      }),

    getRun: (runId) =>
      query("getRun", async () => {
        const row = await db
          .prepare("SELECT run_json FROM action_runs WHERE id = ?")
          .bind(runId)
          .first<{ run_json: string }>();
        if (!row) return undefined;
        return JSON.parse(String(row.run_json)) as WorkflowRun;
      }),

    listRuns: (repoId) =>
      query("listRuns", async () => {
        const res = await db
          .prepare(
            "SELECT run_json FROM action_runs WHERE repo_id = ? COLLATE NOCASE ORDER BY created_at DESC",
          )
          .bind(repoId)
          .all<{ run_json: string }>();
        return res.results.map((r) => JSON.parse(String(r.run_json)) as WorkflowRun);
      }),

    appendLogs: (runId, logs) =>
      query("appendLogs", async () => {
        for (const entry of logs) {
          await db
            .prepare("INSERT INTO action_logs (run_id, log_json) VALUES (?, ?)")
            .bind(runId, JSON.stringify(entry))
            .run();
        }
      }),

    getLogs: (runId) =>
      query("getLogs", async () => {
        const res = await db
          .prepare("SELECT log_json FROM action_logs WHERE run_id = ? ORDER BY seq ASC")
          .bind(runId)
          .all<{ log_json: string }>();
        return res.results.map((r) => JSON.parse(String(r.log_json)) as StepLog);
      }),
  });
};

export const makeD1ActionsStoreLayer = makeSqliteActionsStoreLayer;

export const makeSqliteCommitStatusStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<CommitStatusStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) =>
        new ForgeStorageError({ message: `SQLite commit status ${op} failed`, cause }),
    });

  return Layer.succeed(CommitStatusStore, {
    setStatus: (input) =>
      Effect.gen(function* () {
        const existingRow = yield* query("getStatusForUpsert", () =>
          db
            .prepare(
              "SELECT * FROM commit_statuses WHERE repo_id = ? AND commit_oid = ? AND context = ?",
            )
            .bind(input.repoId, input.commitOid, input.context)
            .first(),
        );
        const existing = existingRow ? mapCommitStatus(existingRow) : undefined;
        const id = existing?.id ?? (yield* nextId);
        const now = yield* nowIso;
        const status: CommitStatus = {
          id,
          repoId: input.repoId,
          commitOid: input.commitOid,
          context: input.context,
          state: input.state,
          description: input.description ?? existing?.description ?? "",
          targetUrl:
            input.targetUrl !== undefined ? input.targetUrl : (existing?.targetUrl ?? null),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        yield* query("setStatus", () =>
          db
            .prepare(
              `INSERT INTO commit_statuses (id, repo_id, commit_oid, context, state, description, target_url, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(repo_id, commit_oid, context) DO UPDATE SET
                 state = excluded.state,
                 description = excluded.description,
                 target_url = excluded.target_url,
                 updated_at = excluded.updated_at`,
            )
            .bind(
              status.id,
              status.repoId,
              status.commitOid,
              status.context,
              status.state,
              status.description,
              status.targetUrl,
              status.createdAt,
              status.updatedAt,
            )
            .run(),
        );
        return status;
      }),

    listStatuses: (repoId, commitOid) =>
      query("listStatuses", async () => {
        const res = await db
          .prepare(
            "SELECT * FROM commit_statuses WHERE repo_id = ? AND commit_oid = ? ORDER BY context ASC",
          )
          .bind(repoId, commitOid)
          .all();
        return res.results.map(mapCommitStatus);
      }),
  });
};

export const makeD1CommitStatusStoreLayer = makeSqliteCommitStatusStoreLayer;
