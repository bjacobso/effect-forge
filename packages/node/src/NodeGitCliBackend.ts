import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  concatBytes,
  encodePktLine,
  FLUSH_PKT,
  GitBackend,
  type GitBackendShape,
  type GitCommit,
  type GitError,
  GitObjectNotFoundError,
  type GitRef,
  GitRefNotFoundError,
  GitStorageError,
  type GitTreeEntry,
  ZERO_OID,
} from "@effect-forge/git";
import { Effect, Layer } from "effect";

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: Uint8Array,
): Effect.Effect<Uint8Array, GitStorageError> =>
  Effect.callback<Uint8Array, GitStorageError>((resume) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;

    child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d));
    child.stderr.on("data", (d: Buffer) => stderrChunks.push(d));

    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(new GitStorageError({ message: `git ${args.join(" ")} failed`, cause })));
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resume(Effect.succeed(new Uint8Array(Buffer.concat(stdoutChunks))));
      } else {
        resume(
          Effect.fail(
            new GitStorageError({
              message: `git ${args.join(" ")} failed`,
              cause: new Error(
                `git ${args.join(" ")} exited with ${code}: ${Buffer.concat(stderrChunks).toString("utf8")}`,
              ),
            }),
          ),
        );
      }
    });

    if (stdin && stdin.byteLength > 0) {
      child.stdin.write(stdin);
    }
    child.stdin.end();

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
      }
    });
  });

/**
 * Native `git` CLI-backed `GitBackend` layer for Node.js deployments.
 * Proves that `@effect-forge/core` and `@effect-forge/http` are completely
 * agnostic between the pure-TS Cloudflare Git engine and native bare repos.
 */
export const makeNodeGitCliBackendLayer = (reposRootDir: string): Layer.Layer<GitBackend> => {
  const repoDir = (repoId: string) => path.join(reposRootDir, `${repoId}.git`);
  const decoder = new TextDecoder();

  return Layer.succeed(GitBackend, {
    initRepo: (repoId, defaultBranch = "main") =>
      Effect.gen(function* () {
        const dir = repoDir(repoId);
        yield* Effect.tryPromise({
          try: () => fs.mkdir(dir, { recursive: true }),
          catch: (cause) => new GitStorageError({ message: `mkdir ${dir} failed`, cause }),
        });
        yield* runGit(dir, ["init", "--bare", `--initial-branch=${defaultBranch}`]);
      }),

    getObject: (repoId, oid) =>
      Effect.gen(function* () {
        const dir = repoDir(repoId);
        const typeBytes = yield* runGit(dir, ["cat-file", "-t", oid]).pipe(
          Effect.mapError(() => new GitObjectNotFoundError({ repoId, oid })),
        );
        const type = decoder.decode(typeBytes).trim() as "blob" | "tree" | "commit" | "tag";
        const content = yield* runGit(dir, ["cat-file", type, oid]);
        return { oid, type, content };
      }),

    putObject: (repoId, type, content) =>
      Effect.map(
        runGit(repoDir(repoId), ["hash-object", "-w", "-t", type, "--stdin"], content),
        (out) => decoder.decode(out).trim(),
      ),

    listRefs: (repoId) =>
      Effect.map(
        runGit(repoDir(repoId), ["show-ref"]).pipe(
          Effect.catch(() => Effect.succeed(new Uint8Array(0))),
        ),
        (out) => {
          const text = decoder.decode(out).trim();
          if (!text) return [] as ReadonlyArray<GitRef>;
          return text.split("\n").map((line) => {
            const [oid, name] = line.split(" ");
            return { name: name ?? "", oid: oid ?? ZERO_OID };
          });
        },
      ),

    resolveRef: (repoId, refOrOid) =>
      runGit(repoDir(repoId), ["rev-parse", "--verify", refOrOid]).pipe(
        Effect.map((out) => decoder.decode(out).trim()),
        Effect.mapError(() => new GitRefNotFoundError({ repoId, ref: refOrOid })),
      ),

    getHead: (repoId) =>
      runGit(repoDir(repoId), ["symbolic-ref", "HEAD"]).pipe(
        Effect.map((out) => decoder.decode(out).trim()),
        Effect.catch(() => Effect.succeed("refs/heads/main")),
      ),

    updateRef: (repoId, ref, oldOid, newOid) =>
      newOid === ZERO_OID
        ? Effect.asVoid(runGit(repoDir(repoId), ["update-ref", "-d", ref, oldOid]))
        : Effect.asVoid(runGit(repoDir(repoId), ["update-ref", ref, newOid, oldOid])),

    listTree: (repoId, refOrOid, subpath) =>
      Effect.map(
        runGit(repoDir(repoId), ["ls-tree", subpath ? `${refOrOid}:${subpath}` : refOrOid]),
        (out) => {
          const text = decoder.decode(out).trim();
          if (!text) return [] as ReadonlyArray<GitTreeEntry>;
          return text.split("\n").map((line) => {
            const [meta, name] = line.split("\t");
            const [mode, type, oid] = (meta ?? "").split(" ");
            return {
              mode: mode ?? "100644",
              name: name ?? "",
              oid: oid ?? ZERO_OID,
              kind: (type === "tree" ? "tree" : "blob") as GitTreeEntry["kind"],
            };
          });
        },
      ),

    readBlob: (repoId, refOrOid, filePath) =>
      runGit(repoDir(repoId), ["show", `${refOrOid}:${filePath}`]),

    logCommits: (repoId, refOrOid, limit = 50) =>
      Effect.map(
        runGit(repoDir(repoId), [
          "log",
          `-n${limit}`,
          "--format=%H%x1f%T%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
          refOrOid,
        ]),
        (out) => {
          const text = decoder.decode(out).trim();
          if (!text) return [] as ReadonlyArray<GitCommit>;
          return text.split("\n").map((line) => {
            const [oid, tree, parentsStr, name, email, ts, message] = line.split("\x1f");
            const author = {
              name: name ?? "",
              email: email ?? "",
              timestamp: Number.parseInt(ts ?? "0", 10),
              timezone: "+0000",
            };
            return {
              oid: oid ?? ZERO_OID,
              tree: tree ?? ZERO_OID,
              parents: parentsStr ? parentsStr.split(" ").filter(Boolean) : [],
              author,
              committer: author,
              message: `${message ?? ""}\n`,
            };
          });
        },
      ),

    createCommit: (_repoId, _input): Effect.Effect<string, GitError> =>
      Effect.fail(
        new GitStorageError({
          message: "Use PureTsGitBackendLive for programmatic commits without a worktree",
        }),
      ),

    mergeRefs: (_repoId, _input) =>
      Effect.fail(
        new GitStorageError({
          message: "Use PureTsGitBackendLive for programmatic worktree-less merges",
        }),
      ),

    infoRefs: (repoId, service) =>
      Effect.map(
        runGit(repoDir(repoId), [
          service.replace("git-", ""),
          "--stateless-rpc",
          "--advertise-refs",
          ".",
        ]),
        (advertised) => ({
          contentType: `application/x-${service}-advertisement`,
          body: concatBytes([encodePktLine(`# service=${service}\n`), FLUSH_PKT, advertised]),
        }),
      ),

    uploadPack: (repoId, requestBody) =>
      Effect.map(
        runGit(repoDir(repoId), ["upload-pack", "--stateless-rpc", "."], requestBody),
        (body) => ({
          contentType: "application/x-git-upload-pack-result",
          body,
        }),
      ),

    receivePack: (repoId, requestBody) =>
      Effect.map(
        runGit(repoDir(repoId), ["receive-pack", "--stateless-rpc", "."], requestBody),
        (body) => ({
          contentType: "application/x-git-receive-pack-result",
          body,
        }),
      ),
  } satisfies GitBackendShape);
};
