import { Context, Effect, Layer } from "effect";
import {
  type GitError,
  GitObjectNotFoundError,
  GitRefConflictError,
  type GitStorageError,
} from "./Errors.js";
import { type Oid, type RawGitObject, ZERO_OID } from "./Object.js";

export interface GitRef {
  readonly name: string; // e.g. "refs/heads/main"
  readonly oid: Oid;
}

export interface GitObjectStoreShape {
  readonly has: (repoId: string, oid: Oid) => Effect.Effect<boolean, GitStorageError>;
  readonly get: (repoId: string, oid: Oid) => Effect.Effect<RawGitObject, GitError>;
  readonly put: (repoId: string, obj: RawGitObject) => Effect.Effect<void, GitStorageError>;
}

export class GitObjectStore extends Context.Service<GitObjectStore, GitObjectStoreShape>()(
  "@effect-forge/git/GitObjectStore",
) {}

export interface GitRefStoreShape {
  readonly listRefs: (repoId: string) => Effect.Effect<ReadonlyArray<GitRef>, GitStorageError>;
  readonly getRef: (
    repoId: string,
    name: string,
  ) => Effect.Effect<Oid | undefined, GitStorageError>;
  readonly getHead: (repoId: string) => Effect.Effect<string, GitStorageError>;
  readonly setHead: (repoId: string, targetRef: string) => Effect.Effect<void, GitStorageError>;
  /**
   * Atomic Compare-And-Swap ref update.
   * - `oldOid === ZERO_OID`: create ref only if it does not exist.
   * - `newOid === ZERO_OID`: delete ref if current OID matches `oldOid`.
   */
  readonly compareAndSwapRef: (
    repoId: string,
    name: string,
    oldOid: Oid,
    newOid: Oid,
  ) => Effect.Effect<void, GitRefConflictError | GitStorageError>;
}

export class GitRefStore extends Context.Service<GitRefStore, GitRefStoreShape>()(
  "@effect-forge/git/GitRefStore",
) {}

export interface GitPackCacheShape {
  readonly get: (
    repoId: string,
    cacheKey: string,
  ) => Effect.Effect<Uint8Array | undefined, GitStorageError>;
  readonly put: (
    repoId: string,
    cacheKey: string,
    pack: Uint8Array,
  ) => Effect.Effect<void, GitStorageError>;
}

export class GitPackCache extends Context.Service<GitPackCache, GitPackCacheShape>()(
  "@effect-forge/git/GitPackCache",
) {}

export const InMemoryGitObjectStoreLive: Layer.Layer<GitObjectStore> = Layer.sync(
  GitObjectStore,
  () => {
    const repos = new Map<string, Map<Oid, RawGitObject>>();
    const getRepo = (repoId: string) => {
      let map = repos.get(repoId);
      if (!map) {
        map = new Map();
        repos.set(repoId, map);
      }
      return map;
    };

    return {
      has: (repoId, oid) => Effect.sync(() => getRepo(repoId).has(oid)),
      get: (repoId, oid) =>
        Effect.suspend(() => {
          const obj = getRepo(repoId).get(oid);
          return obj
            ? Effect.succeed(obj)
            : Effect.fail(new GitObjectNotFoundError({ repoId, oid }));
        }),
      put: (repoId, obj) =>
        Effect.sync(() => {
          getRepo(repoId).set(obj.oid, obj);
        }),
    };
  },
);

export const InMemoryGitRefStoreLive: Layer.Layer<GitRefStore> = Layer.sync(GitRefStore, () => {
  const refsByRepo = new Map<string, Map<string, Oid>>();
  const headByRepo = new Map<string, string>();

  const getRepoRefs = (repoId: string) => {
    let map = refsByRepo.get(repoId);
    if (!map) {
      map = new Map();
      refsByRepo.set(repoId, map);
    }
    return map;
  };

  return {
    listRefs: (repoId) =>
      Effect.sync(() =>
        Array.from(getRepoRefs(repoId).entries())
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, oid]) => ({ name, oid })),
      ),
    getRef: (repoId, name) => Effect.sync(() => getRepoRefs(repoId).get(name)),
    getHead: (repoId) => Effect.sync(() => headByRepo.get(repoId) ?? "refs/heads/main"),
    setHead: (repoId, targetRef) =>
      Effect.sync(() => {
        headByRepo.set(repoId, targetRef);
      }),
    compareAndSwapRef: (repoId, name, oldOid, newOid) =>
      Effect.suspend(() => {
        const refs = getRepoRefs(repoId);
        const current = refs.get(name) ?? ZERO_OID;
        if (current !== oldOid) {
          return Effect.fail(
            new GitRefConflictError({
              repoId,
              ref: name,
              expected: oldOid,
              actual: current,
            }),
          );
        }
        if (newOid === ZERO_OID) {
          refs.delete(name);
        } else {
          refs.set(name, newOid);
        }
        return Effect.void;
      }),
  };
});

export const InMemoryGitPackCacheLive: Layer.Layer<GitPackCache> = Layer.sync(GitPackCache, () => {
  const repos = new Map<string, Map<string, Uint8Array>>();
  const getRepo = (repoId: string) => {
    let map = repos.get(repoId);
    if (!map) {
      map = new Map();
      repos.set(repoId, map);
    }
    return map;
  };

  return {
    get: (repoId, cacheKey) => Effect.sync(() => getRepo(repoId).get(cacheKey)),
    put: (repoId, cacheKey, pack) =>
      Effect.sync(() => {
        getRepo(repoId).set(cacheKey, pack);
      }),
  };
});
