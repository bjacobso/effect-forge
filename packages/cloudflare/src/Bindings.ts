/**
 * Structural interfaces matching Cloudflare Workers runtime bindings
 * (D1Database, R2Bucket, DurableObjectNamespace, SqlStorage) so adapters
 * typecheck cleanly across both Workers and Node/Vitest environments.
 */

export interface D1PreparedStatementLike {
  bind(...values: ReadonlyArray<unknown>): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ readonly results: ReadonlyArray<T> }>;
  run(): Promise<{ readonly success: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

/**
 * Executes a multi-statement DDL script against Cloudflare D1 (and Miniflare D1)
 * by preparing and running each semicolon-delimited statement individually.
 * This avoids Miniflare/D1 `db.exec()` quirks with multi-line SQL statements.
 */
export const execD1Statements = async (db: D1DatabaseLike, sql: string): Promise<void> => {
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
};

export interface R2ObjectBodyLike {
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
  readonly httpMetadata?: { readonly contentType?: string | undefined } | undefined;
  readonly customMetadata?: Readonly<Record<string, string>> | undefined;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<{ readonly key: string } | null>;
  put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string | undefined } | undefined;
      readonly customMetadata?: Readonly<Record<string, string>> | undefined;
    },
  ): Promise<unknown>;
  delete(key: string): Promise<void>;
}

export interface SqlStorageCursorLike<T = Record<string, unknown>> {
  toArray(): Array<T>;
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): SqlStorageCursorLike<T>;
}

export interface DurableObjectStubLike {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface CloudflareQueueLike {
  send(body: unknown): Promise<void>;
}

export interface CloudflareQueueMessageLike<T = unknown> {
  readonly id?: string | undefined;
  readonly body: T;
  readonly ack?: (() => void) | undefined;
  readonly retry?: (() => void) | undefined;
}

export interface CloudflareQueueBatchLike<T = unknown> {
  readonly queue?: string | undefined;
  readonly messages: ReadonlyArray<CloudflareQueueMessageLike<T>>;
}
