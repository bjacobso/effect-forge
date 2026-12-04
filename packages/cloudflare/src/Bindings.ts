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
