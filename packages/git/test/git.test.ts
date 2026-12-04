import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildPack,
  GitBackend,
  hashGitObject,
  InMemoryGitObjectStoreLive,
  InMemoryGitRefStoreLive,
  parsePack,
  PureTsGitBackendLive,
} from "../src/index.js";

const testLayer = PureTsGitBackendLive.pipe(
  Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
);

const runGit = <A, E>(eff: Effect.Effect<A, E, GitBackend>) =>
  Effect.runPromise(Effect.provide(eff, testLayer));

describe("@effect-forge/git", () => {
  it("computes exact Git SHA-1 OID for blob objects", async () => {
    const obj = await Effect.runPromise(
      hashGitObject("blob", new TextEncoder().encode("hello world\n")),
    );
    // Standard `printf 'hello world\n' | git hash-object --stdin`
    expect(obj.oid).toBe("3b18e512dba79e4c8300dd08aeb37f8e728b8dad");
  });

  it("round-trips objects through packfile v2 buildPack and parsePack", async () => {
    const b1 = await Effect.runPromise(
      hashGitObject("blob", new TextEncoder().encode("Hello Effect Forge!\n".repeat(40))),
    );
    const b2 = await Effect.runPromise(
      hashGitObject("blob", new TextEncoder().encode("Second blob payload")),
    );
    const pack = await Effect.runPromise(buildPack([b1, b2]));
    const parsed = await Effect.runPromise(parsePack(pack));

    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.oid).toBe(b1.oid);
    expect(parsed[1]?.oid).toBe(b2.oid);
    expect(new TextDecoder().decode(parsed[0]!.content)).toBe("Hello Effect Forge!\n".repeat(40));
  });

  it("creates commits, browses trees/blobs, logs history, and merges branches", async () => {
    const author = {
      name: "Ben",
      email: "ben@example.com",
      timestamp: 1733260800,
      timezone: "+0000",
    };

    const result = await runGit(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");

        const c1 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: {
            "README.md": "# Hello\n",
            "src/index.ts": "export const x = 1;\n",
          },
          author,
          message: "Initial commit\n",
        });

        // Create feature branch from c1
        yield* git.updateRef("r1", "refs/heads/feat", "0".repeat(40), c1);
        yield* git.createCommit("r1", {
          ref: "refs/heads/feat",
          files: { "src/feat.ts": "export const feat = true;\n" },
          author,
          message: "Add feat\n",
        });

        // Advance main independently so merge creates a real 2-parent merge commit
        yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: { "NOTES.md": "Main note\n" },
          author,
          message: "Main note\n",
        });

        const merge = yield* git.mergeRefs("r1", {
          baseRef: "refs/heads/main",
          headRef: "refs/heads/feat",
          author,
          message: "Merge feat into main\n",
        });

        const tree = yield* git.listTree("r1", "main");
        const featContent = yield* git.readBlob("r1", "main", "src/feat.ts");
        const log = yield* git.logCommits("r1", "main", 10);

        return { merge, tree, featContent: new TextDecoder().decode(featContent), log };
      }),
    );

    expect(result.merge.fastForward).toBe(false);
    expect(result.tree.map((e) => e.name)).toContain("README.md");
    expect(result.tree.map((e) => e.name)).toContain("NOTES.md");
    expect(result.featContent).toBe("export const feat = true;\n");
    expect(result.log.length).toBeGreaterThanOrEqual(3);
  });
});
