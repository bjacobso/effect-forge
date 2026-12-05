import {
  type AgentEvent,
  type AgentEventHandler,
  type AgentEventType,
  type AgentSession,
  type AgentSessionStatus,
  AgentStorageError,
  AgentStore,
} from "@effect-forge/agents";
import { ForgeStorageError, nextId, nowIso } from "@effect-forge/core";
import { Effect, Layer, Ref } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_AGENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  owner TEXT NOT NULL COLLATE NOCASE,
  repo TEXT NOT NULL COLLATE NOCASE,
  branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  runner TEXT NOT NULL,
  model TEXT,
  change_number INTEGER,
  head_sha TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
`;

export const D1_AGENT_SCHEMA_SQL = SQLITE_AGENT_SCHEMA_SQL;

const mapSession = (row: Record<string, unknown>): AgentSession => ({
  id: String(row.id),
  repoId: String(row.repo_id),
  owner: String(row.owner),
  repo: String(row.repo),
  branch: String(row.branch),
  baseBranch: String(row.base_branch),
  title: String(row.title),
  status: String(row.status) as AgentSessionStatus,
  runner: String(row.runner),
  model: row.model === null || row.model === undefined ? null : String(row.model),
  changeNumber:
    row.change_number === null || row.change_number === undefined
      ? null
      : Number(row.change_number),
  headSha: row.head_sha === null || row.head_sha === undefined ? null : String(row.head_sha),
  createdBy: String(row.created_by),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const mapEvent = (row: Record<string, unknown>): AgentEvent => ({
  seq: Number(row.seq),
  sessionId: String(row.session_id),
  type: String(row.type) as AgentEventType,
  payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
  createdAt: String(row.created_at),
});

export const migrateSqliteAgentSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_AGENT_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite agent schema", cause }),
  });

export const migrateD1AgentSchema = migrateSqliteAgentSchema;

export const makeSqliteAgentStoreLayer = (db: SqlDatabaseLike): Layer.Layer<AgentStore> =>
  Layer.effect(
    AgentStore,
    Effect.gen(function* () {
      const subscribersRef = yield* Ref.make(new Map<string, Set<AgentEventHandler>>());

      const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, AgentStorageError> =>
        Effect.tryPromise({
          try: fn,
          catch: (cause) => new AgentStorageError({ message: `SQLite agent ${op} failed`, cause }),
        });

      return {
        createSession: (input) =>
          Effect.gen(function* () {
            const id = input.id ?? (yield* nextId);
            const now = yield* nowIso;
            const session: AgentSession = {
              id,
              repoId: input.repoId,
              owner: input.owner,
              repo: input.repo,
              branch: input.branch,
              baseBranch: input.baseBranch,
              title: input.title,
              status: input.status ?? "idle",
              runner: input.runner,
              model: input.model ?? null,
              changeNumber: input.changeNumber ?? null,
              headSha: input.headSha ?? null,
              createdBy: input.createdBy,
              createdAt: now,
              updatedAt: now,
            };
            yield* query("createSession", () =>
              db
                .prepare(
                  `INSERT INTO agent_sessions (
                     id, repo_id, owner, repo, branch, base_branch, title, status,
                     runner, model, change_number, head_sha, created_by, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .bind(
                  session.id,
                  session.repoId,
                  session.owner,
                  session.repo,
                  session.branch,
                  session.baseBranch,
                  session.title,
                  session.status,
                  session.runner,
                  session.model,
                  session.changeNumber,
                  session.headSha,
                  session.createdBy,
                  session.createdAt,
                  session.updatedAt,
                )
                .run(),
            );
            return session;
          }),

        updateSession: (sessionId, patch) =>
          Effect.gen(function* () {
            const row = yield* query("getSessionForUpdate", () =>
              db.prepare("SELECT * FROM agent_sessions WHERE id = ?").bind(sessionId).first(),
            );
            if (!row) return undefined;
            const existing = mapSession(row);
            const updatedAt = yield* nowIso;
            const updated: AgentSession = {
              ...existing,
              title: patch.title ?? existing.title,
              status: patch.status ?? existing.status,
              runner: patch.runner ?? existing.runner,
              model: patch.model !== undefined ? patch.model : existing.model,
              changeNumber:
                patch.changeNumber !== undefined ? patch.changeNumber : existing.changeNumber,
              headSha: patch.headSha !== undefined ? patch.headSha : existing.headSha,
              updatedAt,
            };
            yield* query("updateSession", () =>
              db
                .prepare(
                  `UPDATE agent_sessions
                   SET title = ?, status = ?, runner = ?, model = ?, change_number = ?, head_sha = ?, updated_at = ?
                   WHERE id = ?`,
                )
                .bind(
                  updated.title,
                  updated.status,
                  updated.runner,
                  updated.model,
                  updated.changeNumber,
                  updated.headSha,
                  updated.updatedAt,
                  sessionId,
                )
                .run(),
            );
            return updated;
          }),

        getSession: (sessionId) =>
          query("getSession", async () => {
            const row = await db
              .prepare("SELECT * FROM agent_sessions WHERE id = ?")
              .bind(sessionId)
              .first();
            return row ? mapSession(row) : undefined;
          }),

        listSessions: (repoId) =>
          query("listSessions", async () => {
            const res = await db
              .prepare("SELECT * FROM agent_sessions WHERE repo_id = ? ORDER BY updated_at DESC")
              .bind(repoId)
              .all();
            return res.results.map(mapSession);
          }),

        appendEvent: (sessionId, type, payload) =>
          Effect.gen(function* () {
            const createdAt = yield* nowIso;
            const seq = yield* query("appendEvent", async () => {
              await db
                .prepare(
                  "INSERT INTO agent_events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)",
                )
                .bind(sessionId, type, JSON.stringify(payload), createdAt)
                .run();
              const row = await db
                .prepare("SELECT seq FROM agent_events ORDER BY seq DESC LIMIT 1")
                .first<{ seq: number }>();
              return Number(row?.seq ?? 1);
            });
            const event: AgentEvent = { seq, sessionId, type, payload: { ...payload }, createdAt };
            const subsMap = yield* Ref.get(subscribersRef);
            const handlers = Array.from(subsMap.get(sessionId) ?? []);
            yield* Effect.forEach(handlers, (h) => h(event), { discard: true });
            return event;
          }),

        listEvents: (sessionId, afterSeq = 0) =>
          query("listEvents", async () => {
            const since = typeof afterSeq === "number" ? afterSeq : 0;
            const res = await db
              .prepare(
                "SELECT * FROM agent_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
              )
              .bind(sessionId, since)
              .all();
            return res.results.map(mapEvent);
          }),

        subscribe: (sessionId, handler) =>
          Effect.gen(function* () {
            yield* Ref.update(subscribersRef, (prev) => {
              const next = new Map(prev);
              const set = new Set(next.get(sessionId) ?? []);
              set.add(handler);
              next.set(sessionId, set);
              return next;
            });
            yield* Effect.addFinalizer(() =>
              Ref.update(subscribersRef, (prev) => {
                const next = new Map(prev);
                const existing = next.get(sessionId);
                if (existing) {
                  const set = new Set(existing);
                  set.delete(handler);
                  if (set.size === 0) next.delete(sessionId);
                  else next.set(sessionId, set);
                }
                return next;
              }),
            );
          }),
      };
    }),
  );

export const makeD1AgentStoreLayer = makeSqliteAgentStoreLayer;
