import { Context } from "effect";

/**
 * Runtime-agnostic structural SQLite / D1 interfaces compatible with:
 * - Cloudflare D1 (`D1Database`)
 * - Cloudflare Durable Object SQLite (`SqlStorage`)
 * - Node.js `node:sqlite` (`DatabaseSync` adapters)
 */

export interface SqlPreparedStatementLike {
  bind(...values: ReadonlyArray<unknown>): SqlPreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ readonly results: ReadonlyArray<T> }>;
  run(): Promise<{ readonly success: boolean }>;
}

export interface SqlDatabaseLike {
  prepare(query: string): SqlPreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

export type D1PreparedStatementLike = SqlPreparedStatementLike;
export type D1DatabaseLike = SqlDatabaseLike;

export interface SqlStorageCursorLike<T = Record<string, unknown>> {
  toArray(): Array<T>;
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): SqlStorageCursorLike<T>;
}

export class SqlDatabase extends Context.Service<SqlDatabase, SqlDatabaseLike>()(
  "@effect-forge/sqlite/SqlDatabase",
) {}

/**
 * Executes a multi-statement DDL script against SQLite / Cloudflare D1
 * by preparing and running each semicolon-delimited statement individually.
 */
export const execSqlStatements = async (db: SqlDatabaseLike, sql: string): Promise<void> => {
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
};

export const execD1Statements = execSqlStatements;

/**
 * Safely adds a column to an existing SQLite / D1 table if it does not already exist.
 * Ignores "duplicate column name" errors so schema migrations stay idempotent on existing DBs.
 */
export const addColumnIfMissing = async (
  db: SqlDatabaseLike,
  table: string,
  columnDefinition: string,
): Promise<void> => {
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${columnDefinition}`).run();
  } catch (err) {
    const msg = String(err).toLowerCase();
    if (!msg.includes("duplicate column")) {
      throw err;
    }
  }
};
