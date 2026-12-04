import { Effect, TextDiff } from "effect";
import { GitBackend, type GitBackendShape } from "./Backend.js";
import { GitCorruptObjectError, type GitError } from "./Errors.js";
import { type Oid, parseCommit, parseTree } from "./Object.js";
import { parseTagObjectTarget } from "./ProtocolV2.js";

export type FileDiffStatus = "added" | "modified" | "deleted";

export interface FileDiff {
  readonly path: string;
  readonly status: FileDiffStatus;
  readonly oldOid: Oid | undefined;
  readonly newOid: Oid | undefined;
  readonly unifiedDiff: string;
}

const textDecoder = new TextDecoder();
const BINARY_SNIFF_BYTES = 8000;

const isBinary = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const resolveToTreeOid = (
  git: GitBackendShape,
  repoId: string,
  refOrOid: string,
): Effect.Effect<Oid, GitError> =>
  Effect.gen(function* () {
    let oid = yield* git.resolveRef(repoId, refOrOid);
    const visited = new Set<Oid>();

    while (!visited.has(oid)) {
      visited.add(oid);
      const obj = yield* git.getObject(repoId, oid);
      if (obj.type === "tree") {
        return obj.oid;
      }
      if (obj.type === "commit") {
        const commit = yield* parseCommit(obj.oid, obj.content);
        return commit.tree;
      }
      if (obj.type === "tag") {
        const target = parseTagObjectTarget(obj.content);
        if (!target) {
          return yield* new GitCorruptObjectError({
            message: `Tag ${oid} has no valid target object`,
            oid,
          });
        }
        oid = target;
        continue;
      }
      return yield* new GitCorruptObjectError({
        message: `Object ${oid} is ${obj.type}, expected commit, tree, or tag`,
        oid,
      });
    }

    return yield* new GitCorruptObjectError({
      message: `Cycle detected while resolving tree for ${refOrOid}`,
      oid,
    });
  });

const flattenTreeEntries = (
  git: GitBackendShape,
  repoId: string,
  treeOid: Oid,
  prefix = "",
): Effect.Effect<Map<string, Oid>, GitError> =>
  Effect.gen(function* () {
    const result = new Map<string, Oid>();
    const treeObj = yield* git.getObject(repoId, treeOid);
    if (treeObj.type !== "tree") {
      return yield* new GitCorruptObjectError({
        message: `Expected tree object at ${treeOid}, got ${treeObj.type}`,
        oid: treeOid,
      });
    }
    const entries = yield* parseTree(treeObj.content);
    for (const entry of entries) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "tree") {
        const sub = yield* flattenTreeEntries(git, repoId, entry.oid, fullPath);
        for (const [k, v] of sub) {
          result.set(k, v);
        }
      } else if (entry.kind !== "commit") {
        result.set(fullPath, entry.oid);
      }
    }
    return result;
  });

const readBlobBytes = (
  git: GitBackendShape,
  repoId: string,
  oid: Oid,
): Effect.Effect<Uint8Array, GitError> =>
  Effect.gen(function* () {
    const obj = yield* git.getObject(repoId, oid);
    if (obj.type !== "blob") {
      return yield* new GitCorruptObjectError({
        message: `Expected blob object at ${oid}, got ${obj.type}`,
        oid,
      });
    }
    return obj.content;
  });

const formatFileDiff = (
  path: string,
  status: FileDiffStatus,
  oldBytes: Uint8Array | undefined,
  newBytes: Uint8Array | undefined,
): string => {
  const fromFile = status === "added" ? "/dev/null" : `a/${path}`;
  const toFile = status === "deleted" ? "/dev/null" : `b/${path}`;

  if ((oldBytes && isBinary(oldBytes)) || (newBytes && isBinary(newBytes))) {
    return `Binary files ${fromFile} and ${toFile} differ\n`;
  }

  const oldText = oldBytes ? textDecoder.decode(oldBytes) : "";
  const newText = newBytes ? textDecoder.decode(newBytes) : "";
  const edits = TextDiff.lines(oldText, newText);
  return TextDiff.unified(edits, { fromFile, toFile });
};

/**
 * Computes structured file diffs (with unified diffs via `effect/TextDiff`)
 * between two trees, commits, or refs. Pass `undefined` for `baseRefOrOid` to diff
 * against an empty tree (e.g. for root commits).
 */
export const diffTrees = (
  repoId: string,
  baseRefOrOid: string | undefined,
  headRefOrOid: string,
): Effect.Effect<ReadonlyArray<FileDiff>, GitError, GitBackend> =>
  Effect.gen(function* () {
    const git = yield* GitBackend;
    const baseFiles = baseRefOrOid
      ? yield* flattenTreeEntries(git, repoId, yield* resolveToTreeOid(git, repoId, baseRefOrOid))
      : new Map<string, Oid>();
    const headTreeOid = yield* resolveToTreeOid(git, repoId, headRefOrOid);
    const headFiles = yield* flattenTreeEntries(git, repoId, headTreeOid);

    const allPaths = Array.from(new Set([...baseFiles.keys(), ...headFiles.keys()])).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    const diffs: Array<FileDiff> = [];

    for (const path of allPaths) {
      const oldOid = baseFiles.get(path);
      const newOid = headFiles.get(path);

      if (oldOid === newOid) continue;

      const status: FileDiffStatus =
        oldOid === undefined ? "added" : newOid === undefined ? "deleted" : "modified";
      const oldBytes = oldOid !== undefined ? yield* readBlobBytes(git, repoId, oldOid) : undefined;
      const newBytes = newOid !== undefined ? yield* readBlobBytes(git, repoId, newOid) : undefined;

      diffs.push({
        path,
        status,
        oldOid,
        newOid,
        unifiedDiff: formatFileDiff(path, status, oldBytes, newBytes),
      });
    }

    return diffs;
  });

/**
 * Computes structured file diffs for a single commit relative to its first parent
 * (or an empty tree if the commit is a root commit with no parents).
 */
export const diffCommit = (
  repoId: string,
  oidOrRef: string,
): Effect.Effect<ReadonlyArray<FileDiff>, GitError, GitBackend> =>
  Effect.gen(function* () {
    const git = yield* GitBackend;
    const commitOid = yield* git.resolveRef(repoId, oidOrRef);
    const obj = yield* git.getObject(repoId, commitOid);
    if (obj.type !== "commit") {
      return yield* new GitCorruptObjectError({
        message: `Object ${commitOid} is ${obj.type}, expected commit`,
        oid: commitOid,
      });
    }
    const commit = yield* parseCommit(obj.oid, obj.content);
    const parentOid = commit.parents[0];
    return yield* diffTrees(repoId, parentOid, commit.tree);
  });
