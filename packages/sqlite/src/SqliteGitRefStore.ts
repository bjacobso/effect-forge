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
        repo_id TEXT NOT NULL,
        name TEXT NOT NULL,
        oid TEXT NOT NULL,
        PRIMARY KEY (repo_id, name)
      );
      CREATE TABLE IF NOT EXISTS git_meta (
        repo_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (repo_id, key)
      );
    `);

    const refColumns = sql.exec<{ name: string }>("PRAGMA table_info(git_refs)").toArray();
    if (!refColumns.some((col) => col.name === "repo_id")) {
      sql.exec(`
        ALTER TABLE git_refs RENAME TO git_refs_legacy;
        CREATE TABLE git_refs (
          repo_id TEXT NOT NULL,
          name TEXT NOT NULL,
          oid TEXT NOT NULL,
          PRIMARY KEY (repo_id, name)
        );
        INSERT INTO git_refs (repo_id, name, oid)
          SELECT '', name, oid FROM git_refs_legacy;
        DROP TABLE git_refs_legacy;
      `);
    }

    const metaColumns = sql.exec<{ name: string }>("PRAGMA table_info(git_meta)").toArray();
    if (!metaColumns.some((col) => col.name === "repo_id")) {
      sql.exec(`
        ALTER TABLE git_meta RENAME TO git_meta_legacy;
        CREATE TABLE git_meta (
          repo_id TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (repo_id, key)
        );
        INSERT INTO git_meta (repo_id, key, value)
          SELECT '', key, value FROM git_meta_legacy;
        DROP TABLE git_meta_legacy;
      `);
    }

    initialized = true;
  };

  return Layer.succeed(GitRefStore, {
    listRefs: (repoId) =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ name: string; oid: string }>(
              "SELECT name, oid FROM git_refs WHERE repo_id = ? ORDER BY name ASC",
              repoId,
            )
            .toArray();
          return rows.map((r) => ({ name: r.name, oid: r.oid }));
        },
        catch: (cause) => new GitStorageError({ message: "SQL listRefs failed", cause }),
      }),

    getRef: (repoId, name) =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ oid: string }>(
              "SELECT oid FROM git_refs WHERE repo_id = ? AND name = ?",
              repoId,
              name,
            )
            .toArray();
          return rows[0]?.oid;
        },
        catch: (cause) => new GitStorageError({ message: `SQL getRef(${name}) failed`, cause }),
      }),

    getHead: (repoId) =>
      Effect.try({
        try: () => {
          ensureSchema();
          const rows = sql
            .exec<{ value: string }>(
              "SELECT value FROM git_meta WHERE repo_id = ? AND key = 'HEAD'",
              repoId,
            )
            .toArray();
          return rows[0]?.value ?? "refs/heads/main";
        },
        catch: (cause) => new GitStorageError({ message: "SQL getHead failed", cause }),
      }),

    setHead: (repoId, targetRef) =>
      Effect.try({
        try: () => {
          ensureSchema();
          sql.exec(
            "INSERT INTO git_meta (repo_id, key, value) VALUES (?, 'HEAD', ?) ON CONFLICT(repo_id, key) DO UPDATE SET value = excluded.value",
            repoId,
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
            .exec<{ oid: string }>(
              "SELECT oid FROM git_refs WHERE repo_id = ? AND name = ?",
              repoId,
              name,
            )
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
            sql.exec("DELETE FROM git_refs WHERE repo_id = ? AND name = ?", repoId, name);
          } else {
            sql.exec(
              "INSERT INTO git_refs (repo_id, name, oid) VALUES (?, ?, ?) ON CONFLICT(repo_id, name) DO UPDATE SET oid = excluded.oid",
              repoId,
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
