import { Context, Effect, Layer, Option } from "effect";
import { concatBytes, sha1Hex } from "./Crypto.js";
import {
  GitCorruptObjectError,
  type GitError,
  GitProtocolError,
  GitRefNotFoundError,
} from "./Errors.js";
import {
  encodeCommit,
  encodeTree,
  type GitCommit,
  type GitIdentity,
  type GitObjectType,
  type GitTreeEntry,
  hashGitObject,
  type Oid,
  parseCommit,
  parseTree,
  type RawGitObject,
  ZERO_OID,
} from "./Object.js";
import { buildPack, parsePack } from "./Pack.js";
import { encodePktLine, encodeSidebandPktLine, FLUSH_PKT, parsePktLines } from "./PktLine.js";
import {
  encodeProtocolV2InfoRefs,
  executeProtocolV2,
  type GitProtocolOptions,
  parseTagObjectTarget,
} from "./ProtocolV2.js";
import { GitObjectStore, GitPackCache, type GitRef, GitRefStore } from "./Storage.js";

export type GitSmartService = "git-upload-pack" | "git-receive-pack";

export interface CreateCommitInput {
  readonly ref: string; // e.g. "refs/heads/main"
  readonly files: Readonly<Record<string, Uint8Array | string>>;
  readonly author: GitIdentity;
  readonly committer?: GitIdentity | undefined;
  readonly message: string;
  readonly parents?: ReadonlyArray<Oid> | undefined;
}

export interface MergeRefsInput {
  readonly baseRef: string;
  readonly headRef: string;
  readonly author: GitIdentity;
  readonly message: string;
}

export interface MergeResult {
  readonly commitOid: Oid;
  readonly fastForward: boolean;
}

export interface SmartHttpResponse {
  readonly contentType: string;
  readonly body: Uint8Array;
}

export interface GitBackendShape {
  readonly initRepo: (repoId: string, defaultBranch?: string) => Effect.Effect<void, GitError>;
  readonly getObject: (repoId: string, oid: Oid) => Effect.Effect<RawGitObject, GitError>;
  readonly putObject: (
    repoId: string,
    type: GitObjectType,
    content: Uint8Array,
  ) => Effect.Effect<Oid, GitError>;
  readonly listRefs: (repoId: string) => Effect.Effect<ReadonlyArray<GitRef>, GitError>;
  readonly resolveRef: (repoId: string, refOrOid: string) => Effect.Effect<Oid, GitError>;
  readonly getHead: (repoId: string) => Effect.Effect<string, GitError>;
  readonly updateRef: (
    repoId: string,
    ref: string,
    oldOid: Oid,
    newOid: Oid,
  ) => Effect.Effect<void, GitError>;
  readonly listTree: (
    repoId: string,
    refOrOid: string,
    subpath?: string,
  ) => Effect.Effect<ReadonlyArray<GitTreeEntry>, GitError>;
  readonly readBlob: (
    repoId: string,
    refOrOid: string,
    filePath: string,
  ) => Effect.Effect<Uint8Array, GitError>;
  readonly logCommits: (
    repoId: string,
    refOrOid: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<GitCommit>, GitError>;
  readonly createCommit: (repoId: string, input: CreateCommitInput) => Effect.Effect<Oid, GitError>;
  readonly mergeRefs: (
    repoId: string,
    input: MergeRefsInput,
  ) => Effect.Effect<MergeResult, GitError>;
  readonly infoRefs: (
    repoId: string,
    service: GitSmartService,
    options?: GitProtocolOptions,
  ) => Effect.Effect<SmartHttpResponse, GitError>;
  readonly uploadPack: (
    repoId: string,
    requestBody: Uint8Array,
    options?: GitProtocolOptions,
  ) => Effect.Effect<SmartHttpResponse, GitError>;
  readonly receivePack: (
    repoId: string,
    requestBody: Uint8Array,
  ) => Effect.Effect<SmartHttpResponse, GitError>;
  readonly handleProtocolV2?:
    | ((
        repoId: string,
        service: GitSmartService,
        requestBody: Uint8Array,
      ) => Effect.Effect<SmartHttpResponse, GitError>)
    | undefined;
}

export class GitBackend extends Context.Service<GitBackend, GitBackendShape>()(
  "@effect-forge/git/GitBackend",
) {}

const textEncoder = new TextEncoder();
const OID_RE = /^[0-9a-f]{40}$/;

interface TreeNode {
  readonly files: Map<string, { readonly mode: string; readonly oid: Oid }>;
  readonly dirs: Map<string, TreeNode>;
}

const emptyTreeNode = (): TreeNode => ({ files: new Map(), dirs: new Map() });

const insertPathIntoTreeNode = (
  root: TreeNode,
  relPath: string,
  oid: Oid,
  mode = "100644",
): void => {
  const parts = relPath.split("/").filter((p) => p.length > 0 && p !== ".");
  let node = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = parts[i]!;
    let next = node.dirs.get(dir);
    if (!next) {
      next = emptyTreeNode();
      node.dirs.set(dir, next);
    }
    node = next;
  }
  const fileName = parts[parts.length - 1];
  if (fileName) {
    node.files.set(fileName, { mode, oid });
  }
};

export const PureTsGitBackendLive: Layer.Layer<GitBackend, never, GitObjectStore | GitRefStore> =
  Layer.effect(
    GitBackend,
    Effect.gen(function* () {
      const objects = yield* GitObjectStore;
      const refs = yield* GitRefStore;
      const packCacheOption = yield* Effect.serviceOption(GitPackCache);

      const putObject = (
        repoId: string,
        type: GitObjectType,
        content: Uint8Array,
      ): Effect.Effect<Oid, GitError> =>
        Effect.gen(function* () {
          const obj = yield* hashGitObject(type, content);
          yield* objects.put(repoId, obj);
          return obj.oid;
        });

      const resolveRef = (repoId: string, refOrOid: string): Effect.Effect<Oid, GitError> =>
        Effect.gen(function* () {
          if (OID_RE.test(refOrOid)) {
            return refOrOid;
          }
          if (refOrOid === "HEAD") {
            const headTarget = yield* refs.getHead(repoId);
            const oid = yield* refs.getRef(repoId, headTarget);
            if (!oid) return yield* new GitRefNotFoundError({ repoId, ref: headTarget });
            return oid;
          }
          const direct = yield* refs.getRef(repoId, refOrOid);
          if (direct) return direct;
          const asBranch = yield* refs.getRef(repoId, `refs/heads/${refOrOid}`);
          if (asBranch) return asBranch;
          const asTag = yield* refs.getRef(repoId, `refs/tags/${refOrOid}`);
          if (asTag) return asTag;
          return yield* new GitRefNotFoundError({ repoId, ref: refOrOid });
        });

      const resolveCommitTree = (repoId: string, refOrOid: string): Effect.Effect<Oid, GitError> =>
        Effect.gen(function* () {
          const oid = yield* resolveRef(repoId, refOrOid);
          const obj = yield* objects.get(repoId, oid);
          if (obj.type === "tree") return obj.oid;
          if (obj.type === "commit") {
            const commit = yield* parseCommit(obj.oid, obj.content);
            return commit.tree;
          }
          return yield* new GitCorruptObjectError({
            message: `Object ${oid} is ${obj.type}, expected commit or tree`,
            oid,
          });
        });

      const listTree = (
        repoId: string,
        refOrOid: string,
        subpath?: string,
      ): Effect.Effect<ReadonlyArray<GitTreeEntry>, GitError> =>
        Effect.gen(function* () {
          let treeOid = yield* resolveCommitTree(repoId, refOrOid);
          const segments = (subpath ?? "").split("/").filter((s) => s.length > 0 && s !== ".");

          for (const seg of segments) {
            const treeObj = yield* objects.get(repoId, treeOid);
            const entries = yield* parseTree(treeObj.content);
            const match = entries.find((e) => e.name === seg && e.kind === "tree");
            if (!match) {
              return yield* new GitRefNotFoundError({
                repoId,
                ref: `${refOrOid}:${subpath}`,
              });
            }
            treeOid = match.oid;
          }

          const finalTree = yield* objects.get(repoId, treeOid);
          return yield* parseTree(finalTree.content);
        });

      const readBlob = (
        repoId: string,
        refOrOid: string,
        filePath: string,
      ): Effect.Effect<Uint8Array, GitError> =>
        Effect.gen(function* () {
          const parts = filePath.split("/").filter((s) => s.length > 0 && s !== ".");
          if (parts.length === 0) {
            return yield* new GitRefNotFoundError({ repoId, ref: `${refOrOid}:${filePath}` });
          }
          const dirParts = parts.slice(0, -1);
          const fileName = parts[parts.length - 1]!;
          const entries = yield* listTree(repoId, refOrOid, dirParts.join("/"));
          const entry = entries.find((e) => e.name === fileName && e.kind !== "tree");
          if (!entry) {
            return yield* new GitRefNotFoundError({ repoId, ref: `${refOrOid}:${filePath}` });
          }
          const blob = yield* objects.get(repoId, entry.oid);
          if (blob.type !== "blob") {
            return yield* new GitCorruptObjectError({
              message: `Expected blob at ${filePath}, got ${blob.type}`,
              oid: blob.oid,
            });
          }
          return blob.content;
        });

      const writeTreeNode = (repoId: string, node: TreeNode): Effect.Effect<Oid, GitError> =>
        Effect.gen(function* () {
          const entries: Array<Pick<GitTreeEntry, "mode" | "name" | "oid">> = [];
          for (const [name, file] of node.files) {
            entries.push({ mode: file.mode, name, oid: file.oid });
          }
          for (const [name, child] of node.dirs) {
            const childOid = yield* writeTreeNode(repoId, child);
            entries.push({ mode: "040000", name, oid: childOid });
          }
          return yield* putObject(repoId, "tree", encodeTree(entries));
        });

      const flattenTree = (
        repoId: string,
        treeOid: Oid,
        prefix = "",
      ): Effect.Effect<Map<string, { readonly mode: string; readonly oid: Oid }>, GitError> =>
        Effect.gen(function* () {
          const result = new Map<string, { readonly mode: string; readonly oid: Oid }>();
          const treeObj = yield* objects.get(repoId, treeOid);
          const entries = yield* parseTree(treeObj.content);
          for (const entry of entries) {
            const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.kind === "tree") {
              const sub = yield* flattenTree(repoId, entry.oid, fullPath);
              for (const [k, v] of sub) result.set(k, v);
            } else {
              result.set(fullPath, { mode: entry.mode, oid: entry.oid });
            }
          }
          return result;
        });

      const logCommits = (
        repoId: string,
        refOrOid: string,
        limit = 50,
      ): Effect.Effect<ReadonlyArray<GitCommit>, GitError> =>
        Effect.gen(function* () {
          const startOid = yield* resolveRef(repoId, refOrOid);
          const visited = new Set<Oid>();
          const queue: Array<Oid> = [startOid];
          const commits: Array<GitCommit> = [];

          while (queue.length > 0 && commits.length < limit) {
            const oid = queue.shift()!;
            if (visited.has(oid)) continue;
            visited.add(oid);
            const obj = yield* objects.get(repoId, oid);
            if (obj.type !== "commit") continue;
            const commit = yield* parseCommit(oid, obj.content);
            commits.push(commit);
            for (const p of commit.parents) {
              if (!visited.has(p)) queue.push(p);
            }
          }
          return commits;
        });

      const collectReachable = (
        repoId: string,
        wants: ReadonlyArray<Oid>,
        haves: ReadonlySet<Oid>,
      ): Effect.Effect<ReadonlyArray<RawGitObject>, GitError> =>
        Effect.gen(function* () {
          const seen = new Set<Oid>(haves);
          const queue: Array<Oid> = [...wants];
          const collected: Array<RawGitObject> = [];

          while (queue.length > 0) {
            const oid = queue.pop()!;
            if (seen.has(oid)) continue;
            seen.add(oid);
            const obj = yield* objects.get(repoId, oid);
            collected.push(obj);

            if (obj.type === "commit") {
              const commit = yield* parseCommit(oid, obj.content);
              if (!seen.has(commit.tree)) queue.push(commit.tree);
              for (const parent of commit.parents) {
                if (!seen.has(parent)) queue.push(parent);
              }
            } else if (obj.type === "tree") {
              const entries = yield* parseTree(obj.content);
              for (const entry of entries) {
                if (entry.kind !== "commit" && !seen.has(entry.oid)) {
                  queue.push(entry.oid);
                }
              }
            }
          }

          return collected;
        });

      const createCommit = (
        repoId: string,
        input: CreateCommitInput,
      ): Effect.Effect<Oid, GitError> =>
        Effect.gen(function* () {
          const existingOid = yield* refs.getRef(repoId, input.ref);
          const root = emptyTreeNode();

          // Preserve existing tree files unless overwritten
          if (existingOid) {
            const parentTreeOid = yield* resolveCommitTree(repoId, existingOid);
            const existingFiles = yield* flattenTree(repoId, parentTreeOid);
            for (const [path, entry] of existingFiles) {
              insertPathIntoTreeNode(root, path, entry.oid, entry.mode);
            }
          }

          for (const [filePath, data] of Object.entries(input.files)) {
            const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
            const blobOid = yield* putObject(repoId, "blob", bytes);
            insertPathIntoTreeNode(root, filePath, blobOid);
          }

          const treeOid = yield* writeTreeNode(repoId, root);
          const parents = input.parents ?? (existingOid ? [existingOid] : []);
          const commitBytes = encodeCommit({
            tree: treeOid,
            parents,
            author: input.author,
            committer: input.committer ?? input.author,
            message: input.message,
          });
          const commitOid = yield* putObject(repoId, "commit", commitBytes);
          yield* refs.compareAndSwapRef(repoId, input.ref, existingOid ?? ZERO_OID, commitOid);
          return commitOid;
        });

      const isAncestor = (
        repoId: string,
        candidate: Oid,
        tip: Oid,
      ): Effect.Effect<boolean, GitError> =>
        Effect.gen(function* () {
          const visited = new Set<Oid>();
          const stack: Array<Oid> = [tip];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (cur === candidate) return true;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const obj = yield* objects.get(repoId, cur);
            if (obj.type !== "commit") continue;
            const commit = yield* parseCommit(cur, obj.content);
            for (const p of commit.parents) stack.push(p);
          }
          return false;
        });

      const mergeRefs = (
        repoId: string,
        input: MergeRefsInput,
      ): Effect.Effect<MergeResult, GitError> =>
        Effect.gen(function* () {
          const baseOid = yield* resolveRef(repoId, input.baseRef);
          const headOid = yield* resolveRef(repoId, input.headRef);

          if (baseOid === headOid) {
            return { commitOid: baseOid, fastForward: true };
          }

          const canFastForward = yield* isAncestor(repoId, baseOid, headOid);
          if (canFastForward) {
            yield* refs.compareAndSwapRef(repoId, input.baseRef, baseOid, headOid);
            return { commitOid: headOid, fastForward: true };
          }

          // Overlay head tree onto base tree for merge commit
          const baseTreeOid = yield* resolveCommitTree(repoId, baseOid);
          const headTreeOid = yield* resolveCommitTree(repoId, headOid);
          const baseFiles = yield* flattenTree(repoId, baseTreeOid);
          const headFiles = yield* flattenTree(repoId, headTreeOid);

          const mergedRoot = emptyTreeNode();
          for (const [p, entry] of baseFiles) {
            insertPathIntoTreeNode(mergedRoot, p, entry.oid, entry.mode);
          }
          for (const [p, entry] of headFiles) {
            insertPathIntoTreeNode(mergedRoot, p, entry.oid, entry.mode);
          }

          const mergedTreeOid = yield* writeTreeNode(repoId, mergedRoot);
          const commitBytes = encodeCommit({
            tree: mergedTreeOid,
            parents: [baseOid, headOid],
            author: input.author,
            committer: input.author,
            message: input.message,
          });
          const mergeOid = yield* putObject(repoId, "commit", commitBytes);
          yield* refs.compareAndSwapRef(repoId, input.baseRef, baseOid, mergeOid);
          return { commitOid: mergeOid, fastForward: false };
        });

      const buildOrGetCachedPack = (
        repoId: string,
        wants: ReadonlyArray<Oid>,
        haves: ReadonlySet<Oid>,
      ): Effect.Effect<Uint8Array, GitError> =>
        Effect.gen(function* () {
          const sortedWants = [...new Set(wants)].sort();
          const sortedHaves = [...haves].sort();
          const cacheKey = yield* sha1Hex(
            textEncoder.encode(`wants:${sortedWants.join(",")}|haves:${sortedHaves.join(",")}`),
          );

          if (Option.isSome(packCacheOption)) {
            const cached = yield* packCacheOption.value
              .get(repoId, cacheKey)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (cached) {
              return cached;
            }
          }

          const reachable = yield* collectReachable(repoId, wants, haves);
          const pack = yield* buildPack(reachable);

          if (Option.isSome(packCacheOption)) {
            yield* packCacheOption.value.put(repoId, cacheKey, pack).pipe(Effect.ignore);
          }

          return pack;
        });

      const peelTag = (repoId: string, oid: Oid): Effect.Effect<Oid | undefined, GitError> =>
        Effect.gen(function* () {
          let currentOid = oid;
          const visited = new Set<Oid>();
          let peeled: Oid | undefined;

          while (!visited.has(currentOid)) {
            visited.add(currentOid);
            const obj = yield* objects
              .get(repoId, currentOid)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (!obj || obj.type !== "tag") {
              break;
            }
            const target = parseTagObjectTarget(obj.content);
            if (!target) break;
            peeled = target;
            currentOid = target;
          }

          return peeled;
        });

      const handleProtocolV2 = (
        repoId: string,
        service: GitSmartService,
        requestBody: Uint8Array,
      ): Effect.Effect<SmartHttpResponse, GitError> =>
        executeProtocolV2(
          {
            listRefs: (id) => refs.listRefs(id),
            getHead: (id) => refs.getHead(id),
            hasObject: (id, oid) => objects.has(id, oid),
            peelTag,
            buildPackForWants: buildOrGetCachedPack,
          },
          repoId,
          service,
          requestBody,
        );

      const infoRefs = (
        repoId: string,
        service: GitSmartService,
        options?: GitProtocolOptions,
      ): Effect.Effect<SmartHttpResponse, GitError> =>
        Effect.gen(function* () {
          if (options?.protocolVersion === 2 && service === "git-upload-pack") {
            return encodeProtocolV2InfoRefs(service);
          }

          const allRefs = yield* refs.listRefs(repoId);
          const headRef = yield* refs.getHead(repoId);
          const headOid = allRefs.find((r) => r.name === headRef)?.oid;

          const caps =
            service === "git-upload-pack"
              ? [
                  "multi_ack",
                  "multi_ack_detailed",
                  "side-band-64k",
                  "ofs-delta",
                  `symref=HEAD:${headRef}`,
                  "agent=effect-forge/0.1",
                ]
              : [
                  "report-status",
                  "delete-refs",
                  "side-band-64k",
                  "ofs-delta",
                  "agent=effect-forge/0.1",
                ];

          const chunks: Array<Uint8Array> = [encodePktLine(`# service=${service}\n`), FLUSH_PKT];

          const advertised: Array<{ readonly name: string; readonly oid: Oid }> = [];
          if (headOid) {
            advertised.push({ name: "HEAD", oid: headOid });
          }
          for (const ref of allRefs) {
            advertised.push(ref);
          }

          if (advertised.length === 0) {
            chunks.push(encodePktLine(`${ZERO_OID} capabilities^{}\0${caps.join(" ")}\n`));
          } else {
            const first = advertised[0]!;
            chunks.push(encodePktLine(`${first.oid} ${first.name}\0${caps.join(" ")}\n`));
            for (let i = 1; i < advertised.length; i++) {
              const r = advertised[i]!;
              chunks.push(encodePktLine(`${r.oid} ${r.name}\n`));
            }
          }
          chunks.push(FLUSH_PKT);

          return {
            contentType: `application/x-${service}-advertisement`,
            body: concatBytes(chunks),
          };
        });

      const uploadPack = (
        repoId: string,
        requestBody: Uint8Array,
        options?: GitProtocolOptions,
      ): Effect.Effect<SmartHttpResponse, GitError> =>
        Effect.gen(function* () {
          if (options?.protocolVersion === 2) {
            return yield* handleProtocolV2(repoId, "git-upload-pack", requestBody);
          }

          const { lines } = yield* parsePktLines(requestBody);
          const wants: Array<Oid> = [];
          const haves = new Set<Oid>();
          let useSideband64k = false;

          for (const line of lines) {
            if (line._tag !== "Data") continue;
            const trimmed = line.text.trim();
            if (trimmed.startsWith("want ")) {
              const parts = trimmed.slice(5).split(/\s+/);
              const oid = parts[0];
              if (oid && OID_RE.test(oid)) wants.push(oid);
              if (parts.includes("side-band-64k") || parts.includes("side-band")) {
                useSideband64k = true;
              }
            } else if (trimmed.startsWith("have ")) {
              const oid = trimmed.slice(5).trim();
              if (OID_RE.test(oid)) haves.add(oid);
            }
          }

          if (wants.length === 0) {
            return {
              contentType: "application/x-git-upload-pack-result",
              body: encodePktLine("NAK\n"),
            };
          }

          const pack = yield* buildOrGetCachedPack(repoId, wants, haves);

          const chunks: Array<Uint8Array> = [encodePktLine("NAK\n")];
          if (useSideband64k) {
            const maxChunk = 65_515;
            for (let off = 0; off < pack.byteLength; off += maxChunk) {
              const slice = pack.subarray(off, Math.min(off + maxChunk, pack.byteLength));
              chunks.push(encodeSidebandPktLine(1, slice));
            }
            chunks.push(FLUSH_PKT);
          } else {
            chunks.push(pack);
          }

          return {
            contentType: "application/x-git-upload-pack-result",
            body: concatBytes(chunks),
          };
        });

      const receivePack = (
        repoId: string,
        requestBody: Uint8Array,
      ): Effect.Effect<SmartHttpResponse, GitError> =>
        Effect.gen(function* () {
          const parsed = yield* parsePktLines(requestBody, { stopAtFlush: true });
          const commands: Array<{
            readonly oldOid: Oid;
            readonly newOid: Oid;
            readonly ref: string;
          }> = [];
          let reportStatus = false;
          let useSideband64k = false;

          for (const line of parsed.lines) {
            if (line._tag !== "Data") continue;
            const nulIdx = line.text.indexOf("\0");
            const cmdPart = (nulIdx >= 0 ? line.text.slice(0, nulIdx) : line.text).trim();
            if (nulIdx >= 0) {
              const caps = line.text
                .slice(nulIdx + 1)
                .trim()
                .split(/\s+/);
              if (caps.includes("report-status")) reportStatus = true;
              if (caps.includes("side-band-64k") || caps.includes("side-band")) {
                useSideband64k = true;
              }
            }
            const parts = cmdPart.split(" ");
            if (parts.length !== 3) {
              return yield* new GitProtocolError({
                message: `Malformed receive-pack command: ${cmdPart}`,
              });
            }
            commands.push({ oldOid: parts[0]!, newOid: parts[1]!, ref: parts[2]! });
          }

          // Parse packfile if any bytes remain after the flush packet
          const packSlice = requestBody.subarray(parsed.nextOffset);
          let unpackStatus = "unpack ok\n";
          if (packSlice.byteLength > 0) {
            const unpackResult = yield* parsePack(packSlice, (oid) =>
              objects.get(repoId, oid),
            ).pipe(
              Effect.tap((objs) =>
                Effect.forEach(objs, (obj) => objects.put(repoId, obj), { discard: true }),
              ),
              Effect.result,
            );
            if (unpackResult._tag === "Failure") {
              unpackStatus = `unpack ${unpackResult.failure._tag}\n`;
            }
          }

          const statusLines: Array<Uint8Array> = [encodePktLine(unpackStatus)];
          if (unpackStatus === "unpack ok\n") {
            for (const cmd of commands) {
              const res = yield* refs
                .compareAndSwapRef(repoId, cmd.ref, cmd.oldOid, cmd.newOid)
                .pipe(Effect.result);
              if (res._tag === "Success") {
                statusLines.push(encodePktLine(`ok ${cmd.ref}\n`));
              } else {
                statusLines.push(encodePktLine(`ng ${cmd.ref} ${res.failure._tag}\n`));
              }
            }
          }
          statusLines.push(FLUSH_PKT);

          if (!reportStatus) {
            return {
              contentType: "application/x-git-receive-pack-result",
              body: new Uint8Array(0),
            };
          }

          const reportBytes = concatBytes(statusLines);
          const body = useSideband64k
            ? concatBytes([encodeSidebandPktLine(1, reportBytes), FLUSH_PKT])
            : reportBytes;

          return {
            contentType: "application/x-git-receive-pack-result",
            body,
          };
        });

      return {
        initRepo: (repoId, defaultBranch = "main") =>
          refs.setHead(repoId, `refs/heads/${defaultBranch}`),
        getObject: (repoId, oid) => objects.get(repoId, oid),
        putObject,
        listRefs: (repoId) => refs.listRefs(repoId),
        resolveRef,
        getHead: (repoId) => refs.getHead(repoId),
        updateRef: (repoId, ref, oldOid, newOid) =>
          refs.compareAndSwapRef(repoId, ref, oldOid, newOid),
        listTree,
        readBlob,
        logCommits,
        createCommit,
        mergeRefs,
        infoRefs,
        uploadPack,
        receivePack,
        handleProtocolV2,
      };
    }),
  );
