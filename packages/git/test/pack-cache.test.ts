import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  concatBytes,
  DELIM_PKT,
  encodePktLine,
  FLUSH_PKT,
  GitBackend,
  GitPackCache,
  InMemoryGitObjectStoreLive,
  InMemoryGitPackCacheLive,
  InMemoryGitRefStoreLive,
  PureTsGitBackendLive,
} from "../src/index.js";

const author = {
  name: "Ben",
  email: "ben@example.com",
  timestamp: 1733260800,
  timezone: "+0000",
};

describe("GitPackCache", () => {
  it("opportunistically caches and serves packs in uploadPack (v1 and v2) when GitPackCache is provided", async () => {
    const store = new Map<string, Uint8Array>();
    let gets = 0;
    let hits = 0;
    let puts = 0;

    const spyCacheLayer = Layer.succeed(GitPackCache, {
      get: (repoId, cacheKey) =>
        Effect.sync(() => {
          gets++;
          const val = store.get(`${repoId}:${cacheKey}`);
          if (val) hits++;
          return val;
        }),
      put: (repoId, cacheKey, pack) =>
        Effect.sync(() => {
          puts++;
          store.set(`${repoId}:${cacheKey}`, pack);
        }),
    });

    const layer = PureTsGitBackendLive.pipe(
      Layer.provide(
        Layer.mergeAll(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive, spyCacheLayer),
      ),
    );

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* GitBackend;
        yield* git.initRepo("r1", "main");
        const c1 = yield* git.createCommit("r1", {
          ref: "refs/heads/main",
          files: { "hello.txt": "cached pack content\n" },
          author,
          message: "init\n",
        });

        const v1Req = concatBytes([
          encodePktLine(`want ${c1} side-band-64k\n`),
          FLUSH_PKT,
          encodePktLine("done\n"),
        ]);

        const first = yield* git.uploadPack("r1", v1Req);
        const second = yield* git.uploadPack("r1", v1Req);

        // Protocol v2 fetch for the same wants/haves should hit the exact same cache key
        const v2Req = concatBytes([
          encodePktLine("command=fetch\n"),
          DELIM_PKT,
          encodePktLine(`want ${c1}\n`),
          encodePktLine("done\n"),
          FLUSH_PKT,
        ]);
        const v2Resp = yield* git.uploadPack("r1", v2Req, { protocolVersion: 2 });

        return { first, second, v2Resp };
      }).pipe(Effect.provide(layer)),
    );

    expect(res.first.body).toEqual(res.second.body);
    expect(res.v2Resp.body.byteLength).toBeGreaterThan(0);
    expect(gets).toBe(3);
    expect(hits).toBe(2);
    expect(puts).toBe(1);
  });

  it("works with InMemoryGitPackCacheLive and also when GitPackCache is omitted", async () => {
    const withCache = PureTsGitBackendLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          InMemoryGitObjectStoreLive,
          InMemoryGitRefStoreLive,
          InMemoryGitPackCacheLive,
        ),
      ),
    );
    const withoutCache = PureTsGitBackendLive.pipe(
      Layer.provide(Layer.merge(InMemoryGitObjectStoreLive, InMemoryGitRefStoreLive)),
    );

    const program = Effect.gen(function* () {
      const git = yield* GitBackend;
      yield* git.initRepo("r1", "main");
      const c1 = yield* git.createCommit("r1", {
        ref: "refs/heads/main",
        files: { "a.txt": "hello\n" },
        author,
        message: "init\n",
      });
      const req = concatBytes([encodePktLine(`want ${c1}\n`), FLUSH_PKT, encodePktLine("done\n")]);
      const r1 = yield* git.uploadPack("r1", req);
      const r2 = yield* git.uploadPack("r1", req);
      return { r1, r2 };
    });

    const a = await Effect.runPromise(program.pipe(Effect.provide(withCache)));
    const b = await Effect.runPromise(program.pipe(Effect.provide(withoutCache)));

    expect(a.r1.body).toEqual(a.r2.body);
    expect(a.r1.body).toEqual(b.r1.body);
  });
});
