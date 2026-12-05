/**
 * Structural interfaces matching Cloudflare Workers runtime bindings
 * (D1Database, R2Bucket, DurableObjectNamespace, SqlStorage, Queue) so adapters
 * typecheck cleanly across both Workers and Node/Vitest environments.
 */

export {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  execD1Statements,
  execSqlStatements,
  SqlDatabase,
  type SqlDatabaseLike,
  type SqlPreparedStatementLike,
  type SqlStorageCursorLike,
  type SqlStorageLike,
} from "@effect-forge/sqlite";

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
