import { GitRefConflictError, GitRefStore, GitStorageError, ZERO_OID } from "@effect-forge/git";
import { Effect, Layer } from "effect";
import type { SqlStorageLike } from "./SqlDatabase.js";

/**
 * SQLite-backed `GitRefStore` providing atomic Compare-And-Swap semantics
 * for Git ref updates across both Durable Object SQLite and Node `node:sqlite`.
 */
export const makeSqlGitRefStoreLayer = (sql: SqlStorageLike): Layer.Layer<GitRefStore> => {
  let initialized = false;
  const ensureSchema = () => {
    if (initialized) return;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS git_refs (
        name TEXT PRIMARY KEY,
        oid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    initialized = true;
  };

  return Layer.succeed(GitRefStore, {
    listRefs: () =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ name: string; oid: string }>("SELECT name, oid FROM git_refs ORDER BY name ASC")
            .toArray();
          return rows.map((r) => ({ name: r.name, oid: r.oid }));
        },
        catch: (cause) => new GitStorageError({ message: "SQL listRefs failed", cause }),
      }),

    getRef: (_repoId, name) =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ oid: string }>("SELECT oid FROM git_refs WHERE name = ?", name)
            .toArray();
          return rows[0]?.oid;
        },
        catch: (cause) => new GitStorageError({ message: `SQL getRef(${name}) failed`, cause }),
      }),

    getHead: () =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ value: string }>("SELECT value FROM git_meta WHERE key = 'HEAD'")
            .toArray();
          return rows[0]?.value ?? "refs/heads/main";
        },
        catch: (cause) => new GitStorageError({ message: "SQL getHead failed", cause }),
      }),

    setHead: (_repoId, targetRef) =>
      Effect.try({
        try: () => {
          ensureSchema();
          sql.exec(
            "INSERT INTO git_meta (key, value) VALUES ('HEAD', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            targetRef,
          );
        },
        catch: (cause) => new GitStorageError({ message: "SQL setHead failed", cause }),
      }),

    compareAndSwapRef: (repoId, name, oldOid, newOid) =>
      Effect.suspend((): Effect.Effect<void, GitRefConflictError | GitStorageError> => {
        try {
          ensureSchema();
          const rows = sql
            .exec<{ oid: string }>("SELECT oid FROM git_refs WHERE name = ?", name)
            .toArray();
          const current = rows[0]?.oid ?? ZERO_OID;
          if (current !== oldOid) {
            return Effect.fail(
              new GitRefConflictError({
                repoId,
                ref: name,
                expected: oldOid,
                actual: current,
              }),
            );
          }
          if (newOid === ZERO_OID) {
            sql.exec("DELETE FROM git_refs WHERE name = ?", name);
          } else {
            sql.exec(
              "INSERT INTO git_refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid",
              name,
              newOid,
            );
          }
          return Effect.void;
        } catch (cause) {
          return Effect.fail(new GitStorageError({ message: `SQL CAS ref ${name} failed`, cause }));
        }
      }),
  });
};
