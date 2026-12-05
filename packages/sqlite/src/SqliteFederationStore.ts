import { ForgeStorageError, nowIso } from "@effect-forge/core";
import {
  type ActivityPayload,
  FederationStore,
  type StoredActivity,
  type SupportedActivityType,
} from "@effect-forge/federation";
import { Effect, Layer } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_FEDERATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS federation_inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  object_json TEXT NOT NULL,
  target TEXT,
  received_at TEXT NOT NULL,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS federation_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE,
  activity_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS federation_followers (
  target TEXT NOT NULL,
  follower TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target, follower)
);

CREATE TABLE IF NOT EXISTS federation_stars (
  repo_target TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_target, actor)
);

CREATE TABLE IF NOT EXISTS federation_actor_keys (
  username TEXT PRIMARY KEY COLLATE NOCASE,
  public_key_pem TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const D1_FEDERATION_SCHEMA_SQL = SQLITE_FEDERATION_SCHEMA_SQL;

export const migrateSqliteFederationSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_FEDERATION_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite federation schema", cause }),
  });

export const migrateD1FederationSchema = migrateSqliteFederationSchema;

export const makeSqliteFederationStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<FederationStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) => new ForgeStorageError({ message: `SQLite federation ${op} failed`, cause }),
    });

  return Layer.succeed(FederationStore, {
    recordInboxActivity: (activity) =>
      query("recordInboxActivity", async () => {
        await db
          .prepare(
            "INSERT INTO federation_inbox (id, type, actor, object_json, target, received_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            activity.id,
            activity.type,
            activity.actor,
            JSON.stringify(activity.object ?? null),
            activity.target ?? null,
            activity.receivedAt,
            JSON.stringify(activity.raw),
          )
          .run();
      }),

    listInboxActivities: () =>
      query("listInboxActivities", async () => {
        const res = await db.prepare("SELECT * FROM federation_inbox ORDER BY seq ASC").all();
        return res.results.map((row): StoredActivity => {
          const base: StoredActivity = {
            id: String(row.id),
            type: String(row.type) as SupportedActivityType,
            actor: String(row.actor),
            object: JSON.parse(String(row.object_json)) as unknown,
            receivedAt: String(row.received_at),
            raw: JSON.parse(String(row.raw_json)) as ActivityPayload,
          };
          if (row.target !== null && row.target !== undefined) {
            return { ...base, target: String(row.target) };
          }
          return base;
        });
      }),

    addOutboxActivity: (username, activity) =>
      Effect.gen(function* () {
        const createdAt = yield* nowIso;
        yield* query("addOutboxActivity", async () => {
          await db
            .prepare(
              "INSERT INTO federation_outbox (username, activity_json, created_at) VALUES (?, ?, ?)",
            )
            .bind(username, JSON.stringify(activity), createdAt)
            .run();
        });
      }),

    listOutboxActivities: (username) =>
      query("listOutboxActivities", async () => {
        const res = await db
          .prepare(
            "SELECT activity_json FROM federation_outbox WHERE username = ? COLLATE NOCASE ORDER BY seq ASC",
          )
          .bind(username)
          .all<{ activity_json: string }>();
        return res.results.map((r) => JSON.parse(String(r.activity_json)) as ActivityPayload);
      }),

    addFollower: (target, follower) =>
      Effect.gen(function* () {
        const createdAt = yield* nowIso;
        yield* query("addFollower", async () => {
          await db
            .prepare(
              "INSERT OR IGNORE INTO federation_followers (target, follower, created_at) VALUES (?, ?, ?)",
            )
            .bind(target, follower, createdAt)
            .run();
        });
      }),

    listFollowers: (target) =>
      query("listFollowers", async () => {
        const res = await db
          .prepare(
            "SELECT follower FROM federation_followers WHERE target = ? ORDER BY created_at ASC",
          )
          .bind(target)
          .all<{ follower: string }>();
        return res.results.map((r) => String(r.follower));
      }),

    addStar: (repoTarget, actor) =>
      Effect.gen(function* () {
        const createdAt = yield* nowIso;
        yield* query("addStar", async () => {
          await db
            .prepare(
              "INSERT OR IGNORE INTO federation_stars (repo_target, actor, created_at) VALUES (?, ?, ?)",
            )
            .bind(repoTarget, actor, createdAt)
            .run();
        });
      }),

    listStars: (repoTarget) =>
      query("listStars", async () => {
        const res = await db
          .prepare(
            "SELECT actor FROM federation_stars WHERE repo_target = ? ORDER BY created_at ASC",
          )
          .bind(repoTarget)
          .all<{ actor: string }>();
        return res.results.map((r) => String(r.actor));
      }),

    setActorPublicKey: (username, publicKeyPem) =>
      Effect.gen(function* () {
        const updatedAt = yield* nowIso;
        yield* query("setActorPublicKey", async () => {
          await db
            .prepare(
              `INSERT INTO federation_actor_keys (username, public_key_pem, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(username) DO UPDATE SET
                 public_key_pem = excluded.public_key_pem,
                 updated_at = excluded.updated_at`,
            )
            .bind(username, publicKeyPem, updatedAt)
            .run();
        });
      }),

    getActorPublicKey: (username) =>
      query("getActorPublicKey", async () => {
        const row = await db
          .prepare(
            "SELECT public_key_pem FROM federation_actor_keys WHERE username = ? COLLATE NOCASE",
          )
          .bind(username)
          .first<{ public_key_pem: string }>();
        return row ? String(row.public_key_pem) : undefined;
      }),
  });
};

export const makeD1FederationStoreLayer = makeSqliteFederationStoreLayer;
