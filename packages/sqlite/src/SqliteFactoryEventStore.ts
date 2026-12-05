import {
  type FactoryEvent,
  type FactoryEventHandler,
  FactoryEventStore,
  ForgeStorageError,
  nowIso,
  type SequencedFactoryEvent,
} from "@effect-forge/core";
import { Effect, Layer, Ref } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_FACTORY_EVENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS factory_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const D1_FACTORY_EVENTS_SCHEMA_SQL = SQLITE_FACTORY_EVENTS_SCHEMA_SQL;

export const migrateSqliteFactoryEventsSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_FACTORY_EVENTS_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite factory_events schema", cause }),
  });

export const migrateD1FactoryEventsSchema = migrateSqliteFactoryEventsSchema;

const mapSequencedEvent = (row: Record<string, unknown>): SequencedFactoryEvent => ({
  seq: Number(row.seq),
  event: JSON.parse(String(row.payload_json)) as FactoryEvent,
  createdAt: String(row.created_at),
});

export const makeSqliteFactoryEventStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<FactoryEventStore> =>
  Layer.effect(
    FactoryEventStore,
    Effect.gen(function* () {
      const handlersRef = yield* Ref.make<ReadonlyArray<FactoryEventHandler>>([]);

      const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
        Effect.tryPromise({
          try: fn,
          catch: (cause) =>
            new ForgeStorageError({ message: `SQLite factory_events ${op} failed`, cause }),
        });

      return {
        append: (event) =>
          Effect.gen(function* () {
            const createdAt = yield* nowIso;
            const seq = yield* query("append", async () => {
              await db
                .prepare(
                  "INSERT INTO factory_events (type, payload_json, created_at) VALUES (?, ?, ?)",
                )
                .bind(event.type, JSON.stringify(event), createdAt)
                .run();
              const row = await db
                .prepare("SELECT seq FROM factory_events ORDER BY seq DESC LIMIT 1")
                .first<{ seq: number }>();
              return Number(row?.seq ?? 1);
            });
            const sequenced: SequencedFactoryEvent = { seq, event, createdAt };
            const handlers = yield* Ref.get(handlersRef);
            yield* Effect.forEach(handlers, (h) => h(sequenced), { discard: true });
            return sequenced;
          }),

        listSince: (lastSeq) =>
          query("listSince", async () => {
            const res = await db
              .prepare(
                "SELECT seq, payload_json, created_at FROM factory_events WHERE seq > ? ORDER BY seq ASC",
              )
              .bind(lastSeq)
              .all();
            return res.results.map(mapSequencedEvent);
          }),

        subscribe: (handler) =>
          Effect.gen(function* () {
            yield* Ref.update(handlersRef, (list) => [...list, handler]);
            yield* Effect.addFinalizer(() =>
              Ref.update(handlersRef, (list) => list.filter((h) => h !== handler)),
            );
          }),
      };
    }),
  );

export const makeD1FactoryEventStoreLayer = makeSqliteFactoryEventStoreLayer;
