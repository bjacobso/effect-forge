import * as fs from "node:fs/promises";
import * as path from "node:path";
import { BlobStore, ForgeStorageError } from "@effect-forge/core";
import { Effect, Layer } from "effect";

export const makeNodeFsBlobStoreLayer = (rootDir: string): Layer.Layer<BlobStore> => {
  const resolveSafe = (key: string) => {
    const clean = key.replace(/^\/+/, "").replace(/\.\./g, "_");
    return path.join(rootDir, clean);
  };

  return Layer.succeed(BlobStore, {
    get: (key) =>
      Effect.tryPromise({
        try: async () => {
          try {
            const data = await fs.readFile(resolveSafe(key));
            return { data: new Uint8Array(data), contentType: "application/octet-stream" };
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw err;
          }
        },
        catch: (cause) => new ForgeStorageError({ message: `FS blob get failed: ${key}`, cause }),
      }),

    put: (key, data) =>
      Effect.tryPromise({
        try: async () => {
          const filePath = resolveSafe(key);
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await fs.writeFile(filePath, data);
        },
        catch: (cause) => new ForgeStorageError({ message: `FS blob put failed: ${key}`, cause }),
      }),

    delete: (key) =>
      Effect.tryPromise({
        try: async () => {
          await fs.rm(resolveSafe(key), { force: true });
        },
        catch: (cause) =>
          new ForgeStorageError({ message: `FS blob delete failed: ${key}`, cause }),
      }),
  });
};
