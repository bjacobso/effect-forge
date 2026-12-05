import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { D1DatabaseLike, D1PreparedStatementLike, SqlStorageLike } from "@effect-forge/sqlite";
import { Effect, type Scope } from "effect";

export interface NodeSqliteD1Handle {
  readonly db: D1DatabaseLike;
  readonly close: () => void;
}

export interface NodeSqliteSqlStorageHandle extends SqlStorageLike {
  readonly storage: SqlStorageLike;
  readonly close: () => void;
}

const toSqlParams = (values: ReadonlyArray<unknown>): Array<SQLInputValue> =>
  values.map((v) => (v === undefined ? null : (v as SQLInputValue)));

const openSqlite = (dbPath: string): DatabaseSync => {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  }
  return sqlite;
};

/**
 * Creates a Cloudflare `D1DatabaseLike` adapter backed by Node's built-in `node:sqlite`
 * `DatabaseSync`, enabling local on-disk reuse of all D1 schemas and stores.
 */
export const makeNodeSqliteD1 = (dbPath: string): NodeSqliteD1Handle => {
  const sqlite = openSqlite(dbPath);

  const makeStmt = (query: string, bound: ReadonlyArray<unknown>): D1PreparedStatementLike => ({
    bind: (...values) => makeStmt(query, values),
    first: async <T = Record<string, unknown>>(colName?: string): Promise<T | null> => {
      const row = sqlite.prepare(query).get(...toSqlParams(bound)) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) return null;
      if (colName !== undefined) return (row[colName] ?? null) as T | null;
      return row as T;
    },
    all: async <T = Record<string, unknown>>() => {
      const rows = sqlite.prepare(query).all(...toSqlParams(bound)) as Array<T>;
      return { results: rows };
    },
    run: async () => {
      sqlite.prepare(query).run(...toSqlParams(bound));
      return { success: true };
    },
  });

  return {
    db: {
      prepare: (query) => makeStmt(query, []),
      exec: async (query) => {
        sqlite.exec(query);
      },
    },
    close: () => {
      sqlite.close();
    },
  };
};

/**
 * Creates a Cloudflare Durable Object `SqlStorageLike` adapter backed by Node's built-in
 * `node:sqlite` `DatabaseSync`, enabling local on-disk reuse of `makeSqlGitRefStoreLayer`.
 */
export const makeNodeSqliteSqlStorage = (dbPath: string): NodeSqliteSqlStorageHandle => {
  const sqlite = openSqlite(dbPath);

  const exec: SqlStorageLike["exec"] = <T = Record<string, unknown>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ) => {
    const trimmed = query.trim();
    if (bindings.length === 0 && !/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
      sqlite.exec(query);
      return { toArray: () => [] as Array<T> };
    }
    const stmt = sqlite.prepare(query);
    if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
      const rows = stmt.all(...toSqlParams(bindings)) as Array<T>;
      return { toArray: () => rows };
    }
    stmt.run(...toSqlParams(bindings));
    return { toArray: () => [] as Array<T> };
  };

  const storage: SqlStorageLike = { exec };

  return {
    exec,
    storage,
    close: () => {
      sqlite.close();
    },
  };
};

/**
 * Scoped Effect resource wrapping `makeNodeSqliteD1`.
 * Automatically closes the underlying `DatabaseSync` handle when the enclosing `Scope` closes.
 */
export const makeNodeSqliteD1Scoped = (
  dbPath: string,
): Effect.Effect<NodeSqliteD1Handle, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => makeNodeSqliteD1(dbPath)),
    (handle) => Effect.sync(() => handle.close()),
  );

/**
 * Scoped Effect resource wrapping `makeNodeSqliteSqlStorage`.
 * Automatically closes the underlying `DatabaseSync` handle when the enclosing `Scope` closes.
 */
export const makeNodeSqliteSqlStorageScoped = (
  dbPath: string,
): Effect.Effect<NodeSqliteSqlStorageHandle, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => makeNodeSqliteSqlStorage(dbPath)),
    (handle) => Effect.sync(() => handle.close()),
  );
