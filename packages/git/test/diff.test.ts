import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  diffCommit,
  diffTrees,
  encodeCommit,
  encodeTree,
  GitBackend,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "../src/index.js";

const makeTestLayer = () =>
  PureTsGitBackendLive.pipe(
    Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
  );

const author = {
  name: "Ben",
  email: "ben@example.com",
  timestamp: 1733260800,
  timezone: "+0000",
};

describe("Tree & Commit Diffing", () => {
  it("diffs root commit and subsequent modified/added commits via diffCommit", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");

        const c1 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: {
            "README.md": "# Title\nHello world\n",
            "src/app.ts": "export const a = 1;\nexport const b = 2;\n",
          },
          author,
          message: "Initial commit\n",
        });

        const c2 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: {
            "src/app.ts": "export const a = 1;\nexport const b = 42;\n",
            "src/new.ts": "export const added = true;\n",
          },
          author,
          message: "Update app and add new.ts\n",
        });

        const rootDiff = yield* diffCommit("r1", c1);
        const secondDiff = yield* diffCommit("r1", c2);

        return { rootDiff, secondDiff };
      }).pipe(Effect.provide(layer)),
    );

    expect(res.rootDiff).toHaveLength(2);
    expect(res.rootDiff.map((d) => [d.path, d.status])).toEqual([
      ["README.md", "added"],
      ["src/app.ts", "added"],
    ]);
    expect(res.rootDiff[0]?.oldOid).toBeUndefined();
    expect(res.rootDiff[0]?.newOid).toMatch(/^[0-9a-f]{40}$/);
    expect(res.rootDiff[0]?.unifiedDiff).toContain("--- /dev/null");
    expect(res.rootDiff[0]?.unifiedDiff).toContain("+++ b/README.md");
    expect(res.rootDiff[0]?.unifiedDiff).toContain("+# Title");

    // README.md is unchanged in c2, so only src/app.ts (modified) and src/new.ts (added) appear
    expect(res.secondDiff).toHaveLength(2);
    expect(res.secondDiff.map((d) => [d.path, d.status])).toEqual([
      ["src/app.ts", "modified"],
      ["src/new.ts", "added"],
    ]);

    const appDiff = res.secondDiff[0]!;
    expect(appDiff.oldOid).toMatch(/^[0-9a-f]{40}$/);
    expect(appDiff.newOid).toMatch(/^[0-9a-f]{40}$/);
    expect(appDiff.oldOid).not.toBe(appDiff.newOid);
    expect(appDiff.unifiedDiff).toContain("--- a/src/app.ts");
    expect(appDiff.unifiedDiff).toContain("+++ b/src/app.ts");
    expect(appDiff.unifiedDiff).toContain("-export const b = 2;");
    expect(appDiff.unifiedDiff).toContain("+export const b = 42;");
  });

  it("diffs added, modified, deleted, and binary files via diffTrees", async () => {
    const layer = makeTestLayer();
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");

        const enc = new TextEncoder();
        const keepBlob = yield* git.putObject("r1", "blob", enc.encode("keep\n"));
        const delBlob = yield* git.putObject("r1", "blob", enc.encode("goodbye\n"));
        const modOldBlob = yield* git.putObject("r1", "blob", enc.encode("line1\nold\n"));
        const modNewBlob = yield* git.putObject("r1", "blob", enc.encode("line1\nnew\n"));
        const addBlob = yield* git.putObject("r1", "blob", enc.encode("brand new\n"));
        const binBlob = yield* git.putObject(
          "r1",
          "blob",
          new Uint8Array([0x89, 0x50, 0x4e, 0x00]),
        );

        const baseTree = yield* git.putObject(
          "r1",
          "tree",
          encodeTree([
            { mode: "100644", name: "keep.txt", oid: keepBlob },
            { mode: "100644", name: "removed.txt", oid: delBlob },
            { mode: "100644", name: "changed.txt", oid: modOldBlob },
          ]),
        );
        const headTree = yield* git.putObject(
          "r1",
          "tree",
          encodeTree([
            { mode: "100644", name: "keep.txt", oid: keepBlob },
            { mode: "100644", name: "changed.txt", oid: modNewBlob },
            { mode: "100644", name: "added.txt", oid: addBlob },
            { mode: "100644", name: "image.bin", oid: binBlob },
          ]),
        );

        const baseCommit = yield* git.putObject(
          "r1",
          "commit",
          encodeCommit({
            tree: baseTree,
            parents: [],
            author,
            committer: author,
            message: "base\n",
          }),
        );
        const headCommit = yield* git.putObject(
          "r1",
          "commit",
          encodeCommit({
            tree: headTree,
            parents: [baseCommit],
            author,
            committer: author,
            message: "head\n",
          }),
        );

        yield* git.updateRef("r1", "refs/heads/base", "0".repeat(40), baseCommit);
        yield* git.updateRef("r1", "refs/heads/head", "0".repeat(40), headCommit);

        return yield* diffTrees("r1", "base", "head");
      }).pipe(Effect.provide(layer)),
    );

    expect(res.map((d) => [d.path, d.status])).toEqual([
      ["added.txt", "added"],
      ["changed.txt", "modified"],
      ["image.bin", "added"],
      ["removed.txt", "deleted"],
    ]);

    const removed = res.find((d) => d.path === "removed.txt")!;
    expect(removed.oldOid).toMatch(/^[0-9a-f]{40}$/);
    expect(removed.newOid).toBeUndefined();
    expect(removed.unifiedDiff).toContain("--- a/removed.txt");
    expect(removed.unifiedDiff).toContain("+++ /dev/null");
    expect(removed.unifiedDiff).toContain("-goodbye");

    const bin = res.find((d) => d.path === "image.bin")!;
    expect(bin.unifiedDiff).toBe("Binary files /dev/null and b/image.bin differ\n");
  });
});
