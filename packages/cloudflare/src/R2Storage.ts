import { BlobStore, ForgeStorageError } from "@effect-forge/core";
import {
  GitObjectNotFoundError,
  GitObjectStore,
  type GitObjectType,
  GitStorageError,
  type RawGitObject,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";
import type { R2BucketLike } from "./Bindings.js";

export const makeR2BlobStoreLayer = (
  bucket: R2BucketLike,
  prefix = "blobs",
): Layer.Layer<BlobStore> =>
  Layer.succeed(BlobStore, {
    get: (key) =>
      Effect.tryPromise({
        try: async () => {
          const obj = await bucket.get(`${prefix}/${key}`);
          if (!obj) return undefined;
          const buf = await obj.arrayBuffer();
          return {
            data: new Uint8Array(buf),
            contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
          };
        },
        catch: (cause) => new ForgeStorageError({ message: `R2 get failed for ${key}`, cause }),
      }),
    put: (key, data, contentType = "application/octet-stream") =>
      Effect.tryPromise({
        try: async () => {
          await bucket.put(`${prefix}/${key}`, data, {
            httpMetadata: { contentType },
          });
        },
        catch: (cause) => new ForgeStorageError({ message: `R2 put failed for ${key}`, cause }),
      }),
    delete: (key) =>
      Effect.tryPromise({
        try: () => bucket.delete(`${prefix}/${key}`),
        catch: (cause) => new ForgeStorageError({ message: `R2 delete failed for ${key}`, cause }),
      }),
  });

const objectKey = (prefix: string, repoId: string, oid: string): string =>
  `${prefix}/${repoId}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;

export const makeR2GitObjectStoreLayer = (
  bucket: R2BucketLike,
  prefix = "repos",
): Layer.Layer<GitObjectStore> =>
  Layer.succeed(GitObjectStore, {
    has: (repoId, oid) =>
      Effect.tryPromise({
        try: async () => (await bucket.head(objectKey(prefix, repoId, oid))) !== null,
        catch: (cause) =>
          new GitStorageError({ message: `R2 head failed for ${repoId}:${oid}`, cause }),
      }),
    get: (repoId, oid) =>
      Effect.gen(function* () {
        const obj = yield* Effect.tryPromise({
          try: () => bucket.get(objectKey(prefix, repoId, oid)),
          catch: (cause) =>
            new GitStorageError({ message: `R2 get failed for ${repoId}:${oid}`, cause }),
        });
        if (!obj) {
          return yield* new GitObjectNotFoundError({ repoId, oid });
        }
        const buf = yield* Effect.tryPromise({
          try: () => obj.arrayBuffer(),
          catch: (cause) =>
            new GitStorageError({ message: `R2 body read failed for ${repoId}:${oid}`, cause }),
        });
        const gitType = (obj.customMetadata?.gitType ?? "blob") as GitObjectType;
        return {
          oid,
          type: gitType,
          content: new Uint8Array(buf),
        } satisfies RawGitObject;
      }),
    put: (repoId, obj) =>
      Effect.tryPromise({
        try: async () => {
          await bucket.put(objectKey(prefix, repoId, obj.oid), obj.content, {
            customMetadata: { gitType: obj.type },
          });
        },
        catch: (cause) =>
          new GitStorageError({ message: `R2 put failed for ${repoId}:${obj.oid}`, cause }),
      }),
  });
