import { ForgeStorageError, nowIso } from "@effect-forge/core";
import { type NpmPackument, PackageIndexStore } from "@effect-forge/registry";
import { Effect, Layer } from "effect";
import { execSqlStatements, type SqlDatabaseLike } from "./SqlDatabase.js";

export const SQLITE_PACKAGE_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS npm_packages (
  owner TEXT NOT NULL COLLATE NOCASE,
  pkg_name TEXT NOT NULL,
  packument_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, pkg_name)
);
`;

export const D1_PACKAGE_INDEX_SCHEMA_SQL = SQLITE_PACKAGE_INDEX_SCHEMA_SQL;

export const migrateSqlitePackageIndexSchema = (
  db: SqlDatabaseLike,
): Effect.Effect<void, ForgeStorageError> =>
  Effect.tryPromise({
    try: () => execSqlStatements(db, SQLITE_PACKAGE_INDEX_SCHEMA_SQL),
    catch: (cause) =>
      new ForgeStorageError({ message: "Failed to migrate SQLite package index schema", cause }),
  });

export const migrateD1PackageIndexSchema = migrateSqlitePackageIndexSchema;

export const makeSqlitePackageIndexStoreLayer = (
  db: SqlDatabaseLike,
): Layer.Layer<PackageIndexStore> => {
  const query = <A>(op: string, fn: () => Promise<A>): Effect.Effect<A, ForgeStorageError> =>
    Effect.tryPromise({
      try: fn,
      catch: (cause) =>
        new ForgeStorageError({ message: `SQLite package index ${op} failed`, cause }),
    });

  return Layer.succeed(PackageIndexStore, {
    getPackument: (owner, pkgName) =>
      query("getPackument", async () => {
        const row = await db
          .prepare(
            "SELECT packument_json FROM npm_packages WHERE owner = ? COLLATE NOCASE AND pkg_name = ?",
          )
          .bind(owner, pkgName)
          .first<{ packument_json: string }>();
        if (!row) return undefined;
        return JSON.parse(String(row.packument_json)) as NpmPackument;
      }),

    putPackument: (owner, pkgName, packument) =>
      Effect.gen(function* () {
        const updatedAt = yield* nowIso;
        yield* query("putPackument", async () => {
          await db
            .prepare(
              `INSERT INTO npm_packages (owner, pkg_name, packument_json, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(owner, pkg_name) DO UPDATE SET
                 packument_json = excluded.packument_json,
                 updated_at = excluded.updated_at`,
            )
            .bind(owner, pkgName, JSON.stringify(packument), updatedAt)
            .run();
        });
      }),

    listPackages: (owner) =>
      query("listPackages", async () => {
        const res = await db
          .prepare(
            "SELECT pkg_name FROM npm_packages WHERE owner = ? COLLATE NOCASE ORDER BY pkg_name ASC",
          )
          .bind(owner)
          .all<{ pkg_name: string }>();
        return res.results.map((r) => String(r.pkg_name));
      }),
  });
};

export const makeD1PackageIndexStoreLayer = makeSqlitePackageIndexStoreLayer;
