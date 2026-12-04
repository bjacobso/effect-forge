import { bytesToHex } from "@effect-forge/git";
import { Context, Effect, Layer } from "effect";
import { ForgeNotFoundError, type ForgeStorageError, ForgeValidationError } from "./Errors.js";
import { BlobStore } from "./Services.js";

export type LfsOperation = "download" | "upload";

export interface LfsObjectSpec {
  readonly oid: string;
  readonly size: number;
}

export interface LfsBatchRequest {
  readonly repoId: string;
  readonly operation: LfsOperation;
  readonly objects: ReadonlyArray<LfsObjectSpec>;
  readonly baseUrl: string;
}

export interface LfsAction {
  readonly href: string;
  readonly header?: Readonly<Record<string, string>> | undefined;
  readonly expires_in?: number | undefined;
}

export interface LfsBatchObjectResponse {
  readonly oid: string;
  readonly size: number;
  readonly authenticated?: boolean | undefined;
  readonly actions?:
    | {
        readonly download?: LfsAction | undefined;
        readonly upload?: LfsAction | undefined;
      }
    | undefined;
  readonly error?:
    | {
        readonly code: number;
        readonly message: string;
      }
    | undefined;
}

export interface LfsBatchResponse {
  readonly transfer: "basic";
  readonly objects: ReadonlyArray<LfsBatchObjectResponse>;
}

export interface LfsServiceShape {
  readonly batch: (
    request: LfsBatchRequest,
  ) => Effect.Effect<LfsBatchResponse, ForgeStorageError | ForgeValidationError>;
  readonly putObject: (
    repoId: string,
    oid: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, ForgeStorageError | ForgeValidationError>;
  readonly getObject: (
    repoId: string,
    oid: string,
  ) => Effect.Effect<Uint8Array, ForgeNotFoundError | ForgeStorageError | ForgeValidationError>;
}

export class LfsService extends Context.Service<LfsService, LfsServiceShape>()(
  "@effect-forge/core/LfsService",
) {}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const isValidOid = (oid: string): boolean => SHA256_HEX_RE.test(oid);

const lfsBlobKey = (repoId: string, oid: string): string => `lfs/${repoId}/${oid}`;

const sha256BytesHex = (bytes: Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", owned);
    return bytesToHex(new Uint8Array(digest));
  });

export const LfsServiceLive: Layer.Layer<LfsService, never, BlobStore> = Layer.effect(
  LfsService,
  Effect.gen(function* () {
    const blobs = yield* BlobStore;

    return {
      batch: (request) =>
        Effect.gen(function* () {
          if (request.operation !== "download" && request.operation !== "upload") {
            return yield* new ForgeValidationError({
              message: `Unsupported LFS operation: ${String(request.operation)}`,
            });
          }

          const cleanBaseUrl = request.baseUrl.replace(/\/+$/, "");
          const results: Array<LfsBatchObjectResponse> = [];

          for (const obj of request.objects) {
            if (!isValidOid(obj.oid) || obj.size < 0) {
              results.push({
                oid: obj.oid,
                size: obj.size,
                error: { code: 422, message: "Invalid LFS object oid or size" },
              });
              continue;
            }

            const existing = yield* blobs.get(lfsBlobKey(request.repoId, obj.oid));
            const href = `${cleanBaseUrl}/${obj.oid}`;

            if (request.operation === "download") {
              if (!existing) {
                results.push({
                  oid: obj.oid,
                  size: obj.size,
                  error: { code: 404, message: "Object does not exist" },
                });
              } else {
                results.push({
                  oid: obj.oid,
                  size: existing.data.byteLength,
                  authenticated: true,
                  actions: {
                    download: { href },
                  },
                });
              }
            } else {
              if (existing) {
                // Object already exists on server; omit upload action per Git LFS spec
                results.push({
                  oid: obj.oid,
                  size: obj.size,
                  authenticated: true,
                });
              } else {
                results.push({
                  oid: obj.oid,
                  size: obj.size,
                  authenticated: true,
                  actions: {
                    upload: { href },
                  },
                });
              }
            }
          }

          return {
            transfer: "basic" as const,
            objects: results,
          };
        }),

      putObject: (repoId, oid, bytes) =>
        Effect.gen(function* () {
          if (!isValidOid(oid)) {
            return yield* new ForgeValidationError({
              message: `Invalid LFS OID "${oid}": expected 64-char lowercase hex SHA-256`,
            });
          }
          const actualHash = yield* sha256BytesHex(bytes);
          if (actualHash !== oid) {
            return yield* new ForgeValidationError({
              message: `LFS object digest mismatch: expected ${oid}, got ${actualHash}`,
            });
          }
          yield* blobs.put(lfsBlobKey(repoId, oid), bytes, "application/octet-stream");
        }),

      getObject: (repoId, oid) =>
        Effect.gen(function* () {
          if (!isValidOid(oid)) {
            return yield* new ForgeValidationError({
              message: `Invalid LFS OID "${oid}": expected 64-char lowercase hex SHA-256`,
            });
          }
          const stored = yield* blobs.get(lfsBlobKey(repoId, oid));
          if (!stored) {
            return yield* new ForgeNotFoundError({
              entity: "LfsObject",
              key: `${repoId}/${oid}`,
            });
          }
          return stored.data;
        }),
    };
  }),
);
