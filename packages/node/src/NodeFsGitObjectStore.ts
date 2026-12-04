import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  GitObjectNotFoundError,
  GitObjectStore,
  GitStorageError,
  type Oid,
  parseLooseObject,
  serializeLooseObject,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";

const sanitizeRepoId = (repoId: string): string => repoId.replace(/[^a-zA-Z0-9._-]/g, "_");

/**
 * Content-addressed loose Git object store backed by the local filesystem.
 * Stores objects at `{objectsDir}/{repoId}/{oid[0..2]}/{oid[2..]}` with the
 * standard Git loose object header (`"{type} {size}\0{content}"`).
 */
export const makeNodeFsGitObjectStoreLayer = (objectsDir: string): Layer.Layer<GitObjectStore> => {
  const objectPath = (repoId: string, oid: Oid): string =>
    path.join(objectsDir, sanitizeRepoId(repoId), oid.slice(0, 2), oid.slice(2));

  return Layer.succeed(GitObjectStore, {
    has: (repoId, oid) =>
      Effect.tryPromise({
        try: async () => {
          try {
            await fs.access(objectPath(repoId, oid));
            return true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw err;
          }
        },
        catch: (cause) =>
          new GitStorageError({ message: `FS git object has failed: ${repoId}/${oid}`, cause }),
      }),

    get: (repoId, oid) =>
      Effect.gen(function* () {
        const raw = yield* Effect.tryPromise({
          try: async () => {
            try {
              const data = await fs.readFile(objectPath(repoId, oid));
              return new Uint8Array(data);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
              throw err;
            }
          },
          catch: (cause) =>
            new GitStorageError({ message: `FS git object get failed: ${repoId}/${oid}`, cause }),
        });
        if (!raw) {
          return yield* new GitObjectNotFoundError({ repoId, oid });
        }
        return yield* parseLooseObject(raw);
      }),

    put: (repoId, obj) =>
      Effect.tryPromise({
        try: async () => {
          const target = objectPath(repoId, obj.oid);
          try {
            await fs.access(target);
            return;
          } catch {
            // Object does not exist yet
          }
          await fs.mkdir(path.dirname(target), { recursive: true });
          const raw = serializeLooseObject(obj.type, obj.content);
          const tmp = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
          await fs.writeFile(tmp, raw);
          await fs.rename(tmp, target);
        },
        catch: (cause) =>
          new GitStorageError({
            message: `FS git object put failed: ${repoId}/${obj.oid}`,
            cause,
          }),
      }),
  });
};
